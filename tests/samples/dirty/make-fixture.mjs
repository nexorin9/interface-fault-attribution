#!/usr/bin/env node
/**
 * 生成 tests/samples/dirty/ 下的**脏行矩阵**夹具。
 *
 * 为什么用脚本而不是手写：矩阵里有一行是 GBK 编码的（手写文件存不进真正的 GBK 字节），
 * 还有几行是全角字符（编辑器很容易把它们悄悄改成半角）。脚本把这些形态固定下来，
 * 任何人重跑都得到**逐字节相同**的语料。
 *
 * 跑法：node tests/samples/dirty/make-fixture.mjs
 * 幂等：同一份输入产出同一份字节（无随机量）。
 *
 * ── 这份矩阵测的是什么、不测什么 ──────────────────────────────────────
 *
 * 测的是**解析层行为**：每一类脏行被跳过还是被归一、被记到哪个脏形态计数上、
 * 行号定位串是否指回原文件。
 * **不测归属对不对** —— 归属对不对由 `tests/gold/` 的人工标注金标准负责。
 * 两者物理分开，不混用。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 一行规范的网关失败日志（各文件里的「正常行」，用来证明一条坏的不拖垮整批）。 */
const CLEAN =
  '2026-12-09 23:02:11.004 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230011 code=ORA-12541 biz=JS20261209000042 msg="结算清单上传失败：目标库连接被拒绝" retry=0';

/** 一行干净的 INFO 行（非失败级别）。 */
const INFO_LINE =
  '2026-12-09 23:02:12.100 [INFO ] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230012 msg="开始上传结算清单"';

/**
 * 脏行矩阵（真源）。
 *
 * 每条 = 一个文件 + 该文件期望解析出的结果。
 * `expect.records` 是期望产出的记录条数；`expect.dirty` 是期望命中的脏形态计数
 * （只列期望命中的形态，其余形态必须是 0）；`expect.notes` 是期望落在记录上的脏形态标记。
 */
const CASES = [
  {
    id: 'D-01',
    file: '01-empty-line.log',
    kind: 'empty_line',
    label: '空行',
    description: '日志中间夹了一行空行 —— 跳过并计数，不影响前后记录的行号。',
    lines: [
      ['utf-8', CLEAN],
      ['utf-8', ''],
      ['utf-8', '2026-12-09 23:02:20.330 [ERROR] gw=esb-gw-01 iface=IF_MIS_PRINT serial=REQ20261209230014 code=PRINT_DEVICE_OFFLINE biz=DY20261209000012 msg="自助机打印失败" retry=0'],
    ],
    expect: { records: 2, dirty: { empty_line: 1 }, notes: [] },
  },
  {
    id: 'D-02',
    file: '02-whitespace-only.log',
    kind: 'whitespace_only',
    label: '纯空白行',
    description: '整行只有空格与制表符 —— 与空行分开计数，值班工程师要能看出区别。',
    lines: [
      ['utf-8', CLEAN],
      ['utf-8', '   \t  '],
    ],
    expect: { records: 1, dirty: { whitespace_only: 1 }, notes: [] },
  },
  {
    id: 'D-03',
    file: '03-continuation-orphan.log',
    kind: 'continuation_orphan',
    label: '孤行续行',
    description: '堆栈续行出现在任何主行之前，没有主行可挂 —— 丢弃并计数。',
    lines: [
      ['utf-8', '    at com.his.esb.adapter.SettleUpload.invoke(SettleUpload.java:142)'],
      ['utf-8', CLEAN],
    ],
    expect: { records: 1, dirty: { continuation_orphan: 1 }, notes: [] },
  },
  {
    id: 'D-04',
    file: '04-missing-header.log',
    kind: 'missing_header',
    label: '无日志头',
    description: '一行完全不符合网关日志格式（采集器换了模板）—— 跳过并计数。',
    lines: [
      ['utf-8', CLEAN],
      ['utf-8', 'esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230099 code=ORA-12541 biz=JS20261209000042'],
    ],
    expect: { records: 1, dirty: { missing_header: 1 }, notes: [] },
  },
  {
    id: 'D-05',
    file: '05-missing-iface.log',
    kind: 'missing_interface_code',
    label: '缺接口编码',
    description: '缺接口编码 —— 这一行不构成一次可归因的调用，只计数与告警。',
    lines: [
      ['utf-8', CLEAN],
      ['utf-8', '2026-12-09 23:02:22.001 [ERROR] gw=esb-gw-01 serial=REQ20261209230021 code=ORA-12541 biz=JS20261209000042 msg="上传结算清单失败" retry=0'],
    ],
    expect: { records: 1, dirty: { missing_interface_code: 1 }, notes: [] },
  },
  {
    id: 'D-06',
    file: '06-missing-serial.log',
    kind: 'missing_request_serial',
    label: '缺请求流水号',
    description: '缺请求流水号 —— 幂等键算不出来，这一行不参与归因。',
    lines: [
      ['utf-8', CLEAN],
      ['utf-8', '2026-12-09 23:02:22.002 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD code=ORA-12541 biz=JS20261209000042 msg="上传结算清单失败" retry=0'],
    ],
    expect: { records: 1, dirty: { missing_request_serial: 1 }, notes: [] },
  },
  {
    id: 'D-07',
    file: '07-missing-code.log',
    kind: 'missing_error_code',
    label: '缺错误码',
    description: '缺错误码 —— 与「错误码写了但是空」分开计数。',
    lines: [
      ['utf-8', CLEAN],
      ['utf-8', '2026-12-09 23:02:22.003 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230022 biz=JS20261209000042 msg="上传结算清单失败" retry=0'],
    ],
    expect: { records: 1, dirty: { missing_error_code: 1 }, notes: [] },
  },
  {
    id: 'D-08',
    file: '08-null-code.log',
    kind: 'empty_error_code',
    label: '错误码是空值',
    description: '错误码位写了 null —— 业务上等于没写，跳过并单独计数。',
    lines: [
      ['utf-8', CLEAN],
      ['utf-8', '2026-12-09 23:02:22.004 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230023 code=null biz=JS20261209000042 msg="上传结算清单失败" retry=0'],
    ],
    expect: { records: 1, dirty: { empty_error_code: 1 }, notes: [] },
  },
  {
    id: 'D-09',
    file: '09-bad-timestamp.log',
    kind: 'unparsable_timestamp',
    label: '时间戳认不出',
    description: '时间戳存在但格式认不出 —— 归一后仍取不到，这一行不可信。',
    lines: [
      ['utf-8', CLEAN],
      ['utf-8', '2026年12月09日 23时02分22秒 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230024 code=ORA-12541 biz=JS20261209000042 msg="上传结算清单失败" retry=0'],
    ],
    expect: { records: 1, dirty: { unparsable_timestamp: 1 }, notes: [] },
  },
  {
    id: 'D-10',
    file: '10-truncated-quote.log',
    kind: 'truncated_quote',
    label: '引号未闭合',
    description: '字段值引号成对出现才说明写完了，落单数说明写到一半 —— 跳过并计数。',
    lines: [
      ['utf-8', CLEAN],
      ['utf-8', '2026-12-09 23:02:23.005 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230025 code=ORA-12541 biz=JS20261209000042 msg="上传结算清单失败：目标库连接被拒'],
    ],
    expect: { records: 1, dirty: { truncated_quote: 1 }, notes: [] },
  },
  {
    id: 'D-11',
    file: '11-truncated-tail.log',
    kind: 'truncated_tail',
    label: '末行截断',
    description: '文件末尾没有行尾换行，末行可能没写完 —— 跳过并计数。',
    lines: [
      ['utf-8', CLEAN],
      ['utf-8', '2026-12-09 23:02:24.006 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230026 code=ORA-12541 biz=JS2026'],
    ],
    trailingNewline: false,
    expect: { records: 1, dirty: { truncated_tail: 1 }, notes: [] },
  },
  {
    id: 'D-12',
    file: '12-undecodable.log',
    kind: 'undecodable_bytes',
    label: '编码解不开',
    description: '整份文件按 UTF-8 与 GB18030 都解不开 —— 整份跳过，其余文件照常产出。',
    raw: [0x81, 0x20, 0x0a],
    expect: { records: 0, dirty: { undecodable_bytes: 1 }, notes: [] },
  },
  {
    id: 'D-13',
    file: '13-colon-separator.log',
    kind: 'separator_oddity',
    label: '字段分隔符异常',
    description: '整行用冒号分隔而非等号（另一种采集模板）—— 归一后照常解析。',
    lines: [
      ['utf-8', '2026-12-09 23:02:25.007 [ERROR] gw: esb-gw-01 iface: IF_SETTLE_UPLOAD serial: REQ20261209230027 code: ORA-12541 biz: JS20261209000042 msg: 结算清单上传失败 retry: 0'],
    ],
    expect: { records: 1, dirty: { separator_oddity: 1 }, notes: [['separator_oddity']] },
  },
  {
    id: 'D-14',
    file: '14-field-order.log',
    kind: 'field_order_shuffled',
    label: '字段顺序颠倒',
    description: '字段顺序与规范顺序不一致（采集模板改过）—— 归一后照常解析。',
    lines: [
      ['utf-8', '2026-12-09 23:02:26.008 [ERROR] biz=JS20261209000042 code=ORA-12541 serial=REQ20261209230028 iface=IF_SETTLE_UPLOAD gw=esb-gw-01 msg="结算清单上传失败" retry=0'],
    ],
    expect: { records: 1, dirty: { field_order_shuffled: 1 }, notes: [['field_order_shuffled']] },
  },
  {
    id: 'D-15',
    file: '15-timestamp-variants.log',
    kind: 'timestamp_variant',
    label: '时间格式变体',
    description: '同一台网关，采集模板换过之后时间戳有四种写法 —— 全部归一到同一个 ISO8601。',
    lines: [
      ['utf-8', '2026-12-09 23:10:01.004 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209301001 code=ORA-12541 biz=JS20261209000042 msg="上传失败" retry=0'],
      ['utf-8', '2026-12-09T23:10:02.005 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209301002 code=ORA-12541 biz=JS20261209000043 msg="上传失败" retry=0'],
      ['utf-8', '2026/12/09 23:10:03.006 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209301003 code=ORA-12541 biz=JS20261209000044 msg="上传失败" retry=0'],
      ['utf-8', '2026-12-09 23:10:04,007 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209301004 code=ORA-12541 biz=JS20261209000045 msg="上传失败" retry=0'],
    ],
    expect: {
      records: 4,
      dirty: { timestamp_variant: 3 },
      notes: [[], ['timestamp_variant'], ['timestamp_variant'], ['timestamp_variant']],
    },
  },
  {
    id: 'D-16',
    file: '16-empty-biz.log',
    kind: 'empty_business_key',
    label: '业务单号位是空值',
    description:
      '单号位写成空，但消息正文里还留着上一笔单号 —— 这是最危险的一种假归属，必须挡住。',
    lines: [
      ['utf-8', '2026-12-09 23:02:27.009 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230029 code=ORA-12541 biz= msg="结算清单上传失败：单号 JS20261209000042 已重试" retry=0'],
    ],
    expect: { records: 1, dirty: { empty_business_key: 1, empty_field_value: 1 }, notes: [['empty_business_key', 'empty_field_value']] },
  },
  {
    id: 'D-17',
    file: '17-fullwidth-biz.log',
    kind: 'fullwidth_business_key',
    label: '单号含全角字符',
    description: '单号前缀是全角 —— 形状不合法，不得按半角猜回一个单号，进「待人工」。',
    lines: [
      ['utf-8', '2026-12-09 23:02:28.010 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230030 code=ORA-12541 biz=ＪＳ20261209000042 msg="结算清单上传失败" retry=0'],
    ],
    expect: { records: 1, dirty: { fullwidth_business_key: 1 }, notes: [['fullwidth_business_key']] },
  },
  {
    id: 'D-18',
    file: '18-fullwidth-fields.log',
    kind: 'fullwidth_mixed',
    label: '全角半角混排',
    description: '采集器切成中文标点模式，字段名与分隔符都变成全角 —— 结构层折半角后照常解析。',
    lines: [
      ['utf-8', '2026-12-09 23:02:29.011 [ERROR] gw＝esb-gw-01 ｉface＝IF_SETTLE_UPLOAD serial＝REQ20261209230031 code＝ORA-12541 biz＝JS20261209000042 msg="结算清单上传失败" retry=0'],
    ],
    expect: { records: 1, dirty: { fullwidth_mixed: 1 }, notes: [['fullwidth_mixed']] },
  },
  {
    id: 'D-19',
    file: '19-duplicate-field.log',
    kind: 'duplicate_field',
    label: '同名字段重复',
    description: '同一个字段名出现两次且值不同 —— 两个单号都被扫到 ⇒ 判歧义拒判，不替人挑一个。',
    lines: [
      ['utf-8', '2026-12-09 23:02:30.012 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209230032 code=ORA-12541 biz=JS20261209000042 biz=JS20261209000043 msg="结算清单上传失败" retry=0'],
    ],
    expect: { records: 1, dirty: { duplicate_field: 1 }, notes: [['duplicate_field']] },
  },
  {
    id: 'D-20',
    file: '20-info-level.log',
    kind: 'non_error_level',
    label: '非失败级别',
    description: 'INFO 行不是失败事件 —— 跳过并计数，不进归因。',
    lines: [
      ['utf-8', INFO_LINE],
    ],
    expect: { records: 0, dirty: { non_error_level: 1 }, notes: [] },
  },
  {
    id: 'D-21',
    file: '21-gbk-line.log',
    kind: 'encoding',
    label: 'GBK 编码行',
    description: '同一份投递目录里混着 GBK 文件 —— 按行探测编码，证据行带原编码标注。',
    lines: [
      ['gbk', '2026-12-09 23:02:31.013 [ERROR] gw=esb-gw-01 iface=IF_MIS_PRINT serial=REQ20261209230033 code=PRINT_DEVICE_OFFLINE biz=DY20261209000012 msg="自助機打印失敗：紙張耗盡" retry=0'],
    ],
    expect: { records: 1, dirty: {}, notes: [] },
  },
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

for (const item of CASES) {
  const bytes = item.raw
    ? Buffer.from(item.raw)
    : encodeLines(item.lines, { trailingNewline: item.trailingNewline !== false });
  writeFileSync(join(HERE, item.file), bytes);
}

/** 期望解析结果清单（机器可读）。 */
const manifest = {
  version: 'dirty-matrix/2026-12-10.v1',
  说明:
    '脏行矩阵：每类脏行一个文件 + 期望解析结果。本清单只锁定**解析层行为**（跳过/归一/计数/定位），不锁定归属对错 —— 归属由 tests/gold/ 的人工标注金标准负责，两者物理分开。',
  cases: CASES.map((item) => ({
    id: item.id,
    file: item.file,
    kind: item.kind,
    label: item.label,
    description: item.description,
    expect: {
      records: item.expect.records,
      dirty: item.expect.dirty,
      notes: item.expect.notes,
    },
  })),
};

writeFileSync(join(HERE, 'EXPECTED.json'), `${JSON.stringify(manifest, null, 2)}\n`);

process.stdout.write(`已生成脏行矩阵 ${CASES.length} 例:\n`);
for (const item of CASES) {
  process.stdout.write(`  ${item.file}  ${item.label}（${item.kind}）\n`);
}
process.stdout.write(`  EXPECTED.json  期望解析结果清单\n`);
