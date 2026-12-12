#!/usr/bin/env node
/**
 * 生成 tests/samples/drop/ 下的**文件投递形态**夹具。
 *
 * 为什么用脚本而不是手写：投递目录里的日志是**混编编码**的，
 * GBK 那几行在文本编辑器里是乱码，手写文件存不进真正的 GBK 字节。
 * 这里用 iconv-lite（仅开发期依赖）把指定行按 GBK 编码写进字节流，
 * 其余行按 UTF-8 写，拼成一份「同一文件里 UTF-8 与 GBK 行混排」的真实投递文件。
 *
 * 跑法：node tests/samples/drop/make-fixture.mjs
 * 幂等：同一份输入产出同一份字节（无随机量）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 投递目录主文件：把文件投递形态会遇到的脏形态一次凑齐。
 *
 * - 第 1–3 行：正常失败记录 + 两行堆栈续行；
 * - 第 5 行：INFO 行（非失败级别，不进归因）；
 * - 第 6–7 行：缺 biz（无主事件，只计数）；
 * - 第 9 行：缺 serial（缺关键字段，跳过并计数）；
 * - 第 11–12 行：GBK 行 + 续行；
 * - 第 14 行：正常失败记录；
 * - 末行：只写一半且没有行尾换行（进程被杀时的日志截断）。
 */
const MIXED = [
  ['utf-8', '2026-12-09 23:02:11.004 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230011 code=ORA-12541 biz=JS20261209000042 msg="结算清单上传失败：目标库连接被拒绝" retry=0'],
  ['utf-8', '    at com.his.esb.adapter.SettleUpload.invoke(SettleUpload.java:142)'],
  ['utf-8', '    at com.his.esb.core.Gateway.dispatch(Gateway.java:88)'],
  ['utf-8', ''],
  ['utf-8', '2026-12-09 23:02:12.100 [INFO ] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230012 msg="开始上传结算清单"'],
  ['utf-8', '2026-12-09 23:02:15.220 [ERROR] gw=esb-gw-01 iface=IF_LIS_RESULT_CALLBACK serial=REQ20261209230013 code=HTTP-502 msg="检验结果回传失败：上游服务返回网关错误" retry=0'],
  ['utf-8', '    at com.his.esb.adapter.LisCallback.post(LisCallback.java:96)'],
  ['utf-8', ''],
  ['utf-8', '2026-12-09 23:02:18.900 [ERROR] gw=esb-gw-01 iface=IF_PHARMACY_DISPENSE code=HTTP-500 biz=JS20261209000101 msg="药房发药回执推送失败" retry=0'],
  ['utf-8', ''],
  ['gbk', '2026-12-09 23:02:20.330 [ERROR] gw=esb-gw-01 iface=IF_MIS_PRINT serial=REQ20261209230014 code=PRINT_DEVICE_OFFLINE biz=DY20261209000012 msg="自助機打印失敗：紙張耗盡" retry=0'],
  ['utf-8', '    at com.his.esb.adapter.PrintDispatch.send(PrintDispatch.java:57)'],
  ['utf-8', ''],
  ['utf-8', '2026-12-09 23:02:22.001 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230015 code=ORA-00942 biz=JS20261209000077 msg="上传结算清单失败：目标表缺失" retry=0'],
  // 最后一行故意只写一半、且没有行尾换行：模拟进程被杀时日志被截断
  ['utf-8', '2026-12-09 23:02:24.700 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230016 biz=JS2026'],
];

/** 把带编码标记的行数组写成一个字节流。 */
function encodeLines(lines, { trailingNewline = true } = {}) {
  const chunks = [];
  lines.forEach(([encoding, text], index) => {
    const isLast = index === lines.length - 1;
    const body = encoding === 'gbk' ? iconv.encode(text, 'gbk') : Buffer.from(text, 'utf8');
    chunks.push(body);
    if (!isLast || trailingNewline) chunks.push(Buffer.from('\n', 'utf8'));
  });
  return Buffer.concat(chunks);
}

mkdirSync(HERE, { recursive: true });
// 末行是半行截断，**不能**补行尾换行，否则就不算截断了
writeFileSync(join(HERE, 'gateway-dirty-mix.log'), encodeLines(MIXED, { trailingNewline: false }));

// 整份文件一行都解不开：0x81 是 GB18030 的双字节前导字节，但后随 0x20 不是合法后继字节；
// 这串字节在 UTF-8 与 GB18030 下都非法 ⇒ 编码探测失败。
writeFileSync(join(HERE, 'undecodable.log'), Buffer.from([0x81, 0x20, 0x0a]));

process.stdout.write('已生成:\n');
process.stdout.write(`  ${join(HERE, 'gateway-dirty-mix.log')}（UTF-8 + GBK 混编 · 含堆栈续行 / 空行 / 缺列 / 半行截断）\n`);
process.stdout.write(`  ${join(HERE, 'undecodable.log')}（整份编码探测失败）\n`);
