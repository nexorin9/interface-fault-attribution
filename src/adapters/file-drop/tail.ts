import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { ADAPTER_ERROR_CODES, SourceAdapterError } from '../types.ts';

/**
 * 追加型文件的**增量读取**。
 *
 * 院里的网关日志是**边跑边写**的：进程一直往同一个文件尾部追加。
 * 桌面工具常驻监听这个目录时，如果每次都从头重读整个文件，
 * 一晚上能把磁盘读穿；如果每次都只读「最后一行」，又会漏掉中间的行。
 *
 * 这���只做三件事：
 *
 * 1. **记住读到哪了**（字节偏移 + 已消费行数）；
 * 2. **只把「写完了的行」交给上层**——写到一半的半行挂在原地等写完，
 *    绝不拿去猜业务单号（半行截断的另一种形态，见 spec.md §5.2 R26）；
 * 3. **认出文件被替换或被截断**（日志轮转），从��重读，不把两个文件的内容串成一条。
 *
 * 「同名文件多次追加只处理新增段」这条验收就落在这里。
 */

/** 一个文件的读取进度。 */
export interface TailState {
  /** 已消费的字节数（永远落在完整行的边界上）。 */
  offset: number;
  /** 已消费的行数。下一行的行号 = lines + 1。 */
  lines: number;
  /** 文件身份：inode + 设备号。变了说明文件被替换了。 */
  signature: string;
  /**
   * 已消费前缀的指纹（最多前 256 字节）。
   *
   * 为什么还要它：日志轮转有三种形态 ——
   * ① 改名（inode 变）② 截断重开（size 变小）③ **原地截断重写**（inode 不变、size 可能一样大）。
   * 只看 inode 与 size，③ 会被漏掉：读到的后半段其实是**另一个文件**的内容，
   * 两批记录会被串成一条日志。指纹一比就知道前面被改过了。
   */
  prefix_digest: string;
}

/** 一次增量读取的结果。 */
export interface TailChunk {
  /** 新增的**完整行**字节（一定以换行结束；没有新增时为空）。 */
  bytes: Uint8Array;
  /** 本次新增的行数。 */
  lines: number;
  /** 下一行的行号（增量解析时传给解析层，保证行号与原文件连续）。 */
  line_offset: number;
  /** 文件被替换或被截断 ⇒ 本次从头重读。 */
  reset: boolean;
  /** 挂起的半行字节数（还没写完，暂时不解析）。 */
  pending_bytes: number;
}

/** 文件身份：inode + 设备号。轮转后新文件即使同名也是另一个身份。 */
function signatureOf(path: string): string {
  const info = statSync(path);
  return `${info.dev}:${info.ino}`;
}

/** 参与前缀指纹的字节数上限。 */
const PREFIX_DIGEST_BYTES = 256;

/**
 * 计算已消费前缀的指纹。
 *
 * 只取前 256 字节：足够区分「两个不同的日志文件」，又不会因为文件长大而变化 ——
 * 追加写不会改动前缀，指纹保持不变。
 *
 * @param path 文件绝对路径
 * @param length 已消费字节数
 */
function prefixDigestOf(path: string, length: number): string {
  const span = Math.min(length, PREFIX_DIGEST_BYTES);
  if (span <= 0) return '';
  const buffer = Buffer.alloc(span);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buffer, 0, span, 0);
  } finally {
    closeSync(fd);
  }
  return createHash('sha256').update(buffer).digest('hex').slice(0, 16);
}

/**
 * 追加型文件的增量读取器。
 *
 * 一个实例管一个投递目录下的所有文件，按路径分别记进度。
 */
export class TailTracker {
  private readonly states = new Map<string, TailState>();

  /**
   * 读取某文件自上次以来的新增**完整行**。
   *
   * @param path 文件绝对路径
   * @throws {SourceAdapterError} 文件不存在（`LOG_FILE_MISSING`）
   */
  readSince(path: string): TailChunk {
    let size: number;
    let signature: string;
    try {
      const info = statSync(path);
      size = info.size;
      signature = signatureOf(path);
    } catch {
      throw new SourceAdapterError(
        ADAPTER_ERROR_CODES.LOG_FILE_MISSING,
        `日志文件不存在: ${path}`,
        { path },
      );
    }

    const previous = this.states.get(path);
    let offset = previous?.offset ?? 0;
    let lines = previous?.lines ?? 0;
    let reset = false;

    if (previous) {
      // 文件被截断（size 变小）、被替换（inode 变了）或被**原地重写**
      // （inode 与 size 都没变，但已读过的前缀内容变了）⇒ 从头重读。
      const prefixChanged =
        previous.prefix_digest !== '' &&
        previous.prefix_digest !== prefixDigestOf(path, previous.offset);
      if (size < previous.offset || previous.signature !== signature || prefixChanged) {
        offset = 0;
        lines = 0;
        reset = true;
      }
    } else {
      reset = true;
    }

    if (size <= offset) {
      const state: TailState = {
        offset,
        lines,
        signature,
        prefix_digest: prefixDigestOf(path, offset),
      };
      this.states.set(path, state);
      return { bytes: new Uint8Array(0), lines: 0, line_offset: lines, reset, pending_bytes: 0 };
    }

    const length = size - offset;
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    let read = 0;
    try {
      read = readSync(fd, buffer, 0, length, offset);
    } finally {
      closeSync(fd);
    }

    // 文件在读的过程中又被写了：只处理读到的这截，剩下的下次再来。
    const chunk = buffer.subarray(0, read);

    // 找到最后一个换行：它之前的都是**写完了的行**，它之后的是**半行**。
    let lastNewline = -1;
    for (let i = chunk.length - 1; i >= 0; i -= 1) {
      if (chunk[i] === 0x0a) {
        lastNewline = i;
        break;
      }
    }

    if (lastNewline < 0) {
      // 一个完整行都还没有：整段都是半行，原地等着。
      const state: TailState = {
        offset,
        lines,
        signature,
        prefix_digest: prefixDigestOf(path, offset),
      };
      this.states.set(path, state);
      return {
        bytes: new Uint8Array(0),
        lines: 0,
        line_offset: lines,
        reset,
        pending_bytes: chunk.length,
      };
    }

    const complete = chunk.subarray(0, lastNewline + 1);
    const pending = chunk.length - complete.length;

    let newLines = 0;
    for (let i = 0; i < complete.length; i += 1) {
      if (complete[i] === 0x0a) newLines += 1;
    }

    const nextOffset = offset + complete.length;
    const nextLines = lines + newLines;
    this.states.set(path, {
      offset: nextOffset,
      lines: nextLines,
      signature,
      prefix_digest: prefixDigestOf(path, nextOffset),
    });

    return {
      bytes: new Uint8Array(complete),
      lines: newLines,
      line_offset: lines,
      reset,
      pending_bytes: pending,
    };
  }

  /**
   * 取回挂起的半行（还没写完的那截）。
   *
   * 调用时机：确认文件不会再继续增长时（进程被杀、日志轮转、程序收尾），
   * 把这半行按「半行截断」处理 —— 跳过并计数，绝不据此产出归属。
   *
   * @param path 文件绝对路径
   */
  pending(path: string): Uint8Array {
    const state = this.states.get(path);
    if (!state) return new Uint8Array(0);
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return new Uint8Array(0);
    }
    if (size <= state.offset) return new Uint8Array(0);
    const length = size - state.offset;
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    try {
      readSync(fd, buffer, 0, length, state.offset);
    } finally {
      closeSync(fd);
    }
    return new Uint8Array(buffer);
  }

  /** 忘掉某个文件的进度（文件被删除）。同名文件再次出现时按新文件从头读。 */
  forget(path: string): void {
    this.states.delete(path);
  }

  /** 当前记录的进度快照（测试与运行指标用）。 */
  snapshot(): Record<string, TailState> {
    return Object.fromEntries([...this.states.entries()]);
  }
}
