#!/usr/bin/env node
/**
 * 生成 tests/samples/ 下的真实形态网关日志夹具。
 *
 * 为什么需要脚本而不是手写文件：日志是**混编编码**的，
 * GBK 那几行在文本编辑器里是乱码，手写文件存不进真正的 GBK 字节。
 * 这里用 iconv-lite（仅开发期依赖）把指定行按 GBK 编码写进字节流，
 * 其余行按 UTF-8 写，拼成一份「同一文件里 UTF-8 与 GBK 行混排」的真实投递文件。
 *
 * 跑法：node tests/samples/gateway/make-fixture.mjs
 * 幂等：同一份输入产出同一份字节（无随机量）。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';

const HERE = dirname(fileURLToPath(import.meta.url));
const SAMPLES = join(HERE, '..');

/** 投递目录里的主文件：UTF-8 与 GBK 行混排。 */
const MIXED = [
  ['utf-8', '2026-12-09 22:14:05.001 [INFO ] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001173 msg="开始上传结算清单"'],
  ['utf-8', '2026-12-09 22:14:07.331 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001173 code=ORA-12541 biz=JS20261209000042 msg="结算清单上传失败：目标库连接被拒绝" retry=0'],
  ['utf-8', '    at com.his.esb.adapter.SettleUpload.invoke(SettleUpload.java:142)'],
  ['utf-8', '    at com.his.esb.core.Gateway.dispatch(Gateway.java:88)'],
  ['utf-8', 'Caused by: java.sql.SQLException: ORA-12541: TNS:no listener currently available'],
  ['utf-8', '    ... 3 more'],
  ['utf-8', ''],
  ['utf-8', '2026-12-09 22:14:19.004 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001173 code=ORA-12541 biz=JS20261209000042 msg="结算清单上传重试失败" retry=1'],
  ['utf-8', ''],
  ['utf-8', '2026-12-09 22:15:02.771 [ERROR] gw=esb-gw-01 iface=IF_LIS_RESULT_CALLBACK serial=REQ20261209001180 code=HTTP-502 biz=JY20261209000317 msg="检验结果回传失败：上游服务返回网关错误" retry=0'],
  ['utf-8', '    at com.his.esb.adapter.LisCallback.post(LisCallback.java:96)'],
  ['utf-8', '    at com.his.esb.core.Gateway.dispatch(Gateway.java:88)'],
  ['utf-8', ''],
  ['utf-8', '2026-12-09 22:16:44.918 [ERROR] gw=esb-gw-01 iface=IF_HIS_SYNTAX serial=REQ20261209001204 code=TIMEOUT msg="请求超时" retry=0'],
  ['utf-8', '    at com.his.esb.core.client.HttpClient.execute(HttpClient.java:205)'],
  ['utf-8', ''],
  ['utf-8', '2026-12-09 22:18:12.330 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001255 code=ORA-00942 biz=JS20261209000077 ref=JY20261209000391 msg="上传结算清单失败：目标表缺失" retry=0'],
  ['utf-8', ''],
  ['gbk', '2026-12-09 22:19:40.512 [ERROR] gw=esb-gw-01 iface=IF_MIS_PRINT serial=REQ20261209001302 code=PRINT_DEVICE_OFFLINE biz=DY20261209000012 msg="自助機打印失敗：票據打印機未連接，請檢查電源與網路" retry=0'],
  ['utf-8', '    at com.his.esb.adapter.PrintDispatch.send(PrintDispatch.java:57)'],
  ['utf-8', ''],
  ['utf-8', '2026-12-09 22:20:31.664 [ERROR] gw=esb-gw-01 iface=IF_PHARMACY_DISPENSE code=HTTP-500 biz=JS20261209000101 msg="药房发药回执推送失败" retry=0'],
  ['utf-8', ''],
  // 最后一行故意只写一半、且没有行尾换行：模拟进程被杀时日志被截断
  ['utf-8', '2026-12-09 22:21:07.882 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001377 biz=JS2026'],
];

/** 纯 GBK 文件：整份都是 GBK 字节，含 GB2312 之外的繁体字。 */
const PURE_GBK = [
  ['gbk', '2026-12-09 21:02:11.004 [ERROR] gw=esb-gw-02 iface=IF_MIS_PRINT serial=REQ20261209000901 code=PRINT_DEVICE_OFFLINE biz=DY20261209000008 msg="自助機打印失敗：紙張耗盡" retry=0'],
  ['gbk', '    at com.his.esb.adapter.PrintDispatch.send(PrintDispatch.java:57)'],
];

/** 纯 UTF-8 文件：对照用，验证同一份内容换编码后解析结果一致。 */
const PURE_UTF8 = [
  ['utf-8', '2026-12-09 21:02:11.004 [ERROR] gw=esb-gw-02 iface=IF_MIS_PRINT serial=REQ20261209000901 code=PRINT_DEVICE_OFFLINE biz=DY20261209000008 msg="自助机打印失败：纸张耗尽" retry=0'],
  ['utf-8', '    at com.his.esb.adapter.PrintDispatch.send(PrintDispatch.java:57)'],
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

mkdirSync(join(SAMPLES, 'encoding'), { recursive: true });
// 主文件末尾那行是半行截断，**不能**补行尾换行，否则就不算截断了
writeFileSync(join(HERE, 'gateway-2026-12-09.log'), encodeLines(MIXED, { trailingNewline: false }));
writeFileSync(join(SAMPLES, 'encoding', 'gateway-gbk.log'), encodeLines(PURE_GBK));
writeFileSync(join(SAMPLES, 'encoding', 'gateway-utf8.log'), encodeLines(PURE_UTF8));

process.stdout.write('已生成:\n');
process.stdout.write(`  ${join(SAMPLES, 'gateway', 'gateway-2026-12-09.log')}（UTF-8 + GBK 混编）\n`);
process.stdout.write(`  ${join(SAMPLES, 'encoding', 'gateway-gbk.log')}（纯 GBK）\n`);
process.stdout.write(`  ${join(SAMPLES, 'encoding', 'gateway-utf8.log')}（纯 UTF-8）\n`);
