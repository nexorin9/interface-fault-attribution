/**
 * 纯 Node 的归档解包：ZIP（本地头 + 中央目录）与 tar.gz。
 *
 * 为什么不用第三方解压库：
 *   数据准备脚本要能在任何一台装好 Node 的机器上跑（信息科的机器往往没有全局包管理器权限），
 *   而这两个格式的读取都只需要 `node:zlib` 的 `inflateRaw` / `gunzip`，
 *   自己写一百来行比拉一个依赖更可控，也少一个供应链面。
 *
 * 边界：只读，不写归档；只支持 ZIP 的 stored(0) 与 deflate(8) 两种压缩方式，
 * 这是官方 FHIR 样例包与 GitHub tarball 的实际用法；遇到其它方式明确报错，不静默跳过。
 */
import { gunzipSync, inflateRawSync } from 'node:zlib';

/** ZIP 本地文件头签名。 */
const LOCAL_FILE_HEADER = 0x04034b50;
/** ZIP 中央目录条目签名。 */
const CENTRAL_DIRECTORY = 0x02014b50;
/** ZIP 中央目录结束记录签名。 */
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;

/**
 * 从尾部反查 ZIP 中央目录结束记录（EOCD）。
 *
 * EOCD 在文件末尾，注释最长 65535 字节，所以从尾部最多回看 65557 字节足够。
 *
 * @param buf 归档字节
 * @returns EOCD 在 buf 中的起始偏移；找不到返回 -1
 */
function findEndOfCentralDirectory(buf: Buffer): number {
  const maxLookback = Math.min(buf.length, 65_557);
  for (let i = buf.length - 22; i >= buf.length - maxLookback; i -= 1) {
    if (i < 0) break;
    if (buf.readUInt32LE(i) === END_OF_CENTRAL_DIRECTORY) return i;
  }
  return -1;
}

/**
 * 解开一个 ZIP 归档。
 *
 * @param buf 归档字节
 * @returns 文件名 → 内容 的映射（目录条目自动跳过）
 */
export function extractZip(buf: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const eocd = findEndOfCentralDirectory(buf);
  if (eocd < 0) throw new Error('不是有效的 ZIP：找不到中央目录结束记录');

  const entryCount = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);

  for (let i = 0; i < entryCount; i += 1) {
    if (buf.readUInt32LE(offset) !== CENTRAL_DIRECTORY) {
      throw new Error(`ZIP 中央目录条目 ${i + 1} 签名不正确`);
    }
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLength = buf.readUInt16LE(offset + 28);
    const extraLength = buf.readUInt16LE(offset + 30);
    const commentLength = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    offset += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) continue;

    if (buf.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) {
      throw new Error(`ZIP 条目 ${name} 的本地文件头签名不正确`);
    }
    const localNameLength = buf.readUInt16LE(localOffset + 26);
    const localExtraLength = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) files.set(name, Buffer.from(raw));
    else if (method === 8) files.set(name, inflateRawSync(raw));
    else throw new Error(`ZIP 条目 ${name} 使用了不支持的压缩方式 ${method}（只支持 0 与 8）`);
  }

  return files;
}

/**
 * 解开一个 tar.gz 归档。
 *
 * tar 的结构很朴素：512 字节头 + 内容（按 512 字节补齐），直到两个空块结束。
 *
 * @param buf 归档字节
 * @returns 文件名 → 内容 的映射（目录与链接条目自动跳过）
 */
export function extractTarGz(buf: Buffer): Map<string, Buffer> {
  const tar = gunzipSync(buf);
  const files = new Map<string, Buffer>();
  let offset = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    // 连续两个空块表示归档结束
    if (header.every((byte) => byte === 0)) break;

    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const sizeRaw = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
    const size = sizeRaw === '' ? 0 : Number.parseInt(sizeRaw, 8);
    const typeFlag = String.fromCharCode(header[156] ?? 0);

    offset += 512;
    if (typeFlag === '0' || typeFlag === '\0' || typeFlag === '') {
      files.set(name, Buffer.from(tar.subarray(offset, offset + size)));
    }
    offset += Math.ceil(size / 512) * 512;
  }

  return files;
}
