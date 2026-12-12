#!/usr/bin/env node
/**
 * 生成 tests/gold/sources/gw-gbk-2026-12-11.log（纯 GBK 字节 + 一条非法字节行）。
 *
 * 为什么需要脚本而不是手写文件：GBK 字节存不进 UTF-8 文本文件，
 * 「非法字节行」更是根本没法用文本编辑器写出来。
 * 这里用 iconv-lite（仅开发期依赖）把**手写内容**按 GBK 编码写进字节流；
 * 第 4 行的字节是手写的非法 GBK 序列（0x80 0xFE 0x41 不是合法 GB18030 组合），
 * 用来构造「这一行两种编码都解不开」的真实场景。
 *
 * 内容本身不是程序生成的随机语料，逐行固定，脚本可重跑、产出字节一致。
 *
 * 跑法：node tests/gold/sources/make-gbk-source.mjs
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 四行手写内容：
 * 1. 正常 GBK 行（繁体字），带合法业务单号 —— 正例，考察按行探测编码；
 * 2. GBK 行但报错文案被转成乱码（当初按 UTF-8 写、后来按 GBK 读），单号完好 —— 负例，考察乱码文案不产生假归属；
 * 3. 缺 serial 的 GBK 行 —— 负例，缺关键字段不参与归因；
 * 4. 字节流非法行 —— 负例，两种编码都解不开，该行必须被跳过而不是猜单号。
 */
const LINES = [
  '2026-12-11 16:02:11.006 [ERROR] gw=esb-gw-03 iface=IF_MIS_PRINT serial=REQ20261211000101 code=PRINT_DEVICE_OFFLINE biz=DY20261211000021 msg="自助機打印失敗：票據打印機未連接，請檢查電源與網路" retry=0',
  '2026-12-11 16:03:22.447 [ERROR] gw=esb-gw-03 iface=IF_MIS_PRINT serial=REQ20261211000102 code=PRINT_DEVICE_OFFLINE biz=DY20261211000022 msg="鎵€鍒板嵃鍒涘缓澶辫触锛氱嚎绾垮繛鎺ユけ锛屽崟鍙锋湁寮傚殑" retry=0',
  '2026-12-11 16:04:39.882 [ERROR] gw=esb-gw-03 iface=IF_MIS_PRINT code=PRINT_DEVICE_OFFLINE biz=DY20261211000023 msg="自助機打印失敗：缺請求流水號" retry=0',
];

const INVALID_BYTES = Buffer.from([0x80, 0xfe, 0x41, 0x3a, 0xff, 0xfe, 0x0a]);
const PREFIX = Buffer.from(
  '2026-12-11 16:05:47.331 [ERROR] gw=esb-gw-03 iface=IF_MIS_PRINT serial=REQ20261211000103 code=PRINT_DEVICE_OFFLINE biz=DY20261211000024 msg="',
  'utf8',
);

const body = Buffer.concat([
  Buffer.from(iconv.encode(LINES.join('\n') + '\n', 'gbk')),
  PREFIX,
  INVALID_BYTES,
]);

writeFileSync(join(HERE, 'gw-gbk-2026-12-11.log'), body);

process.stdout.write(`已生成: ${join(HERE, 'gw-gbk-2026-12-11.log')}（纯 GBK ${LINES.length} 行 + 1 条非法字节行）\n`);
