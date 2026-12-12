/**
 * 摘要与稳定树摘要。
 *
 * 为什么要「树摘要」：数据准备脚本的可重跑性验收标准是
 * 「连续两次运行生成脚本，产出的 sha256 必须一致」。
 * 单文件 sha256 不够 —— 文件数量、文件名、每个文件的内容都得一致，
 * 所以再加一个**覆盖全目录的稳定摘要**：把 `相对路径 + 该文件 sha256` 按路径排序后
 * 再哈希一次。任何文件名改动、增删文件、内容改动都会体现在这一个数上。
 */
import { createHash } from 'node:crypto';

/**
 * 字节的 sha256（十六进制）。
 *
 * @param data 待哈希内容
 */
export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * 一棵文件树的稳定摘要。
 *
 * 路径用 `/` 分隔并按字典序排序，保证不同平台的目录遍历顺序不影响结果。
 *
 * @param files 相对路径 → 内容
 */
export function sha256Tree(files: ReadonlyMap<string, Buffer>): string {
  const hash = createHash('sha256');
  const paths = [...files.keys()].sort();
  for (const path of paths) {
    hash.update(path, 'utf8');
    hash.update('\0');
    hash.update(sha256(files.get(path) as Buffer), 'utf8');
    hash.update('\n');
  }
  return hash.digest('hex');
}
