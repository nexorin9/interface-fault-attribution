/**
 * 脱敏与合规（写回与闭环⑤ · 任务 34）。
 *
 * 覆盖任务 steps 点名的四组：
 *
 * 1. **规则齐备** —— 姓名 / 住院号 / 证件号 / 手机号 / 银行卡号五类各有掩码口径，
 *    保留可核对的前后缀；
 * 2. **落库前生效** —— 患者明细在**写进 SQLite 之前**就被掩掉
 *    （不是导出时才做），证据行片段同样处理；
 * 3. **定位串保真** —— 掩码后 `locator`（`文件名:行号`）逐字不变，
 *    仍能点回原始日志的同一行；
 * 4. **掩码审计留痕** —— 台账记下「掩了什么类别、掩了几条」，
 *    **不记原值**。
 *
 * ── 这套测试在防什么 ────────────────────────────────────────────────────
 *
 * 最坏的情况不是「掩码规则写错了」，而是**「掩码规则是对的，但只在一处生效」**：
 * 导出物掩了、台账里躺着明文；或者台账掩了、审计流水里又抄了一遍原文。
 * 所以这里不只测规则，还**逐个落点**验：证据行、机器理由、复核意见、
 * 降级结论、消解报告、审计流水、导出物，一个都不放过。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportImpactList } from '../src/ledger/export.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import { ItsmTicketClient } from '../src/outbound/itsm-client.ts';
import { toOutboundStore } from '../src/outbound/store.ts';
import type { OutboundTicketRequest } from '../src/outbound/itsm-client.ts';
import {
  MASK_CATEGORIES,
  MASK_RULES,
  REQUIRED_MASK_CATEGORIES,
  containsPatientIdentifier,
  hasResidualIdentifier,
  isPatientCarrierField,
  maskAuditHits,
  maskEvidenceRefs,
  maskFieldValueByName,
  maskJsonStrings,
  maskOutboundRequest,
  maskText,
  scanResidualIdentifiers,
} from '../src/masking.ts';

const NOW = '2026-12-10T08:00:00.000Z';

let workDir: string;
let dbFile: string;
let ledger: Ledger;

async function open(path: string): Promise<Ledger> {
  const { driver, driverName } = await openLedger(path);
  return new Ledger(driver, driverName);
}

/**
 * 一条带患者明细的真实形态网关失败日志。
 *
 * 五个字段分别对应五类患者可识别明细；`biz=JS20261209000042` 是业务单号，
 * 掩码**不许**碰它（碰了这条结论就追不回原始单据）。
 */
const RAW_LINE =
  '2026-12-09 22:14:07.331 [ERROR] iface=IF_SETTLE_UPLOAD serial=REQ20261209001173 ' +
  'biz=JS20261209000042 err=ORA-12541 患者姓名：张三 住院号：ZY00001234 ' +
  '证件号=110101199003078888 联系方式=13812345678 银行卡=6222021234567890123';

const EVENT_FP = 'mask0000000000001';

/** 落一笔带证据行的事件。 */
function seedEvent(target: Ledger, snippet = RAW_LINE): void {
  target.transaction(() => {
    target.writeEvent(
      {
        event_fp: EVENT_FP,
        interface_code: 'IF_SETTLE_UPLOAD',
        request_serial: 'REQ20261209001173',
        error_code: 'ORA-12541',
        occurred_at: '2026-12-09T22:14:07.331+08:00',
        business_keys: ['JS20261209000042'],
        evidence_refs: [],
      },
      NOW,
    );
    target.writeEvidenceRefs(
      EVENT_FP,
      [
        {
          source: 'gateway-log',
          locator: 'gateway-2026-12-09.log:2',
          snippet,
          encoding: 'utf-8',
        },
      ],
      NOW,
    );
  });
}

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'ifa-mask-'));
  dbFile = join(workDir, 'attribution.sqlite');
  ledger = await open(dbFile);
});

afterEach(() => {
  try {
    ledger.close();
  } catch {
    // 台账可能已在用例里关掉。
  }
  rmSync(workDir, { recursive: true, force: true });
});

describe('掩码规则', () => {
  it('五类患者可识别明细都有掩码规则', () => {
    const categories = MASK_RULES.map((rule) => rule.category);
    for (const required of REQUIRED_MASK_CATEGORIES) {
      expect(categories).toContain(required);
    }
    expect(REQUIRED_MASK_CATEGORIES).toHaveLength(5);
  });

  it('姓名只留姓，其余打码', () => {
    const masked = maskText('患者姓名：张三');
    expect(masked.text).toBe('患者姓名：张*');
    expect(masked.text).not.toContain('张三');
    expect(masked.hits[0]?.category).toBe(MASK_CATEGORIES.PATIENT_NAME);
  });

  it('证件号 / 手机号 / 住院号 / 银行卡号各自保留可核对的前后缀', () => {
    expect(maskText('证件号=110101199003078888').text).toBe('证件号=110101********8888');
    expect(maskText('联系方式=13812345678').text).toBe('联系方式=138****5678');
    expect(maskText('住院号：ZY00001234').text).toBe('住院号：ZY******34');
    expect(maskText('银行卡=6222021234567890123').text).toBe('银行卡=6222***********0123');
  });

  it('没有标签的「姓名校验失败」不被误当成姓名', () => {
    const masked = maskText('姓名校验失败');
    expect(masked.text).toBe('姓名校验失败');
    expect(masked.hits.length).toBe(0);
  });

  it('业务单号不被银行卡规则误伤', () => {
    // 16 位纯数字单号与银行卡号形状一样 —— 保护规则必须先于掩码规则生效。
    const masked = maskText('biz=JS2026121234567890');
    expect(masked.text).toBe('biz=JS2026121234567890');
    expect(masked.hits.length).toBe(0);
  });

  it('带字母的十六进制指纹不被误伤', () => {
    const masked = maskText('event_fp=0b8d322e0fa8fe17');
    expect(masked.text).toBe('event_fp=0b8d322e0fa8fe17');
    expect(masked.hits.length).toBe(0);
  });

  it('掩码前后长度不变（等长替换，位置不会漂）', () => {
    const masked = maskText(RAW_LINE);
    expect(masked.text.length).toBe(RAW_LINE.length);
  });

  it('掩两次结果相同（幂等）', () => {
    const once = maskText(RAW_LINE);
    const twice = maskText(once.text);
    expect(twice.text).toBe(once.text);
    expect(twice.hits.length).toBe(0);
  });

  it('命中只报类别与条数，不带原值', () => {
    const masked = maskText(RAW_LINE);
    const serialized = JSON.stringify(masked.hits);
    expect(serialized).not.toContain('张三');
    expect(serialized).not.toContain('110101199003078888');
    expect(serialized).not.toContain('13812345678');
    expect(serialized).not.toContain('ZY00001234');
    expect(masked.hits.length).toBeGreaterThanOrEqual(5);
  });

  it('判断文本里含不含患者明细', () => {
    expect(containsPatientIdentifier(RAW_LINE)).toBe(true);
    expect(containsPatientIdentifier('ORA-12541 TNS:no listener')).toBe(false);
  });
});

describe('落库前掩码', () => {
  it('证据行落库后查不到姓名 / 住院号 / 证件号 / 手机号原值', () => {
    seedEvent(ledger);
    const rows = ledger.listEvidenceRows();
    expect(rows).toHaveLength(1);
    const stored = rows[0]!.snippet;
    expect(stored).not.toContain('张三');
    expect(stored).not.toContain('ZY00001234');
    expect(stored).not.toContain('110101199003078888');
    expect(stored).not.toContain('13812345678');
    expect(stored).not.toContain('6222021234567890123');
    // 可核对的前后缀留着。
    expect(stored).toContain('张*');
    expect(stored).toContain('110101********8888');
    expect(stored).toContain('138****5678');
  });

  it('定位串逐字不变，掩码后仍能点回同一行', () => {
    seedEvent(ledger);
    const row = ledger.listEvidenceRows()[0]!;
    expect(row.locator).toBe('gateway-2026-12-09.log:2');
    // 同一行的非掩码内容仍在（时间戳、接口编码、错误码），说明还是那一行。
    expect(row.snippet).toContain('2026-12-09 22:14:07.331');
    expect(row.snippet).toContain('iface=IF_SETTLE_UPLOAD');
    expect(row.snippet).toContain('ORA-12541');
  });

  it('业务单号在证据行里原样保留（掩码不能碰归属键）', () => {
    seedEvent(ledger);
    expect(ledger.listEvidenceRows()[0]!.snippet).toContain('biz=JS20261209000042');
  });

  it('机器理由落库前被掩', () => {
    ledger.writeVerdict({
      event_fp: EVENT_FP,
      business_key: 'JS20261209000042',
      verdict: 'queued',
      confidence: 0.8,
      basis: ['R1'],
      evidence: ['gateway-2026-12-09.log:2'],
      reason: '结算清单上传失败，患者姓名：张三 证件号=110101199003078888',
      failed_step: '连接',
      suggested_action: '联系集成岗',
      resend_allowed: false,
      now: NOW,
    });
    const stored = ledger.getVerdict(EVENT_FP)!.reason;
    expect(stored).not.toContain('张三');
    expect(stored).not.toContain('110101199003078888');
    expect(stored).toContain('结算清单上传失败');
  });

  it('人工复核意见落库前被掩，审计流水里也不留原值', () => {
    ledger.recordManualReview({
      event_fp: EVENT_FP,
      machine_verdict: 'needs_resend',
      reviewed_verdict: 'queued',
      review_comment: '已联系家属，电话 13812345678，姓名 李四',
      reviewed_by: '值班工程师张三',
      reviewed_at: NOW,
      now: NOW,
    });
    const stored = ledger.listManualReviews(EVENT_FP)[0]!.review_comment;
    expect(stored).not.toContain('13812345678');
    expect(stored).not.toContain('李四');
    const auditText = JSON.stringify(ledger.listAuditEntries({ event_fp: EVENT_FP }));
    expect(auditText).not.toContain('13812345678');
    expect(auditText).not.toContain('李四');
  });

  it('降级结论与差异清单落库前被掩', () => {
    ledger.writeDegradation({
      event_fp: EVENT_FP,
      interface_code: 'IF_SETTLE_UPLOAD',
      business_key: 'JS20261209000042',
      degrade_reason: 'MODEL_TIMEOUT',
      matched_code: 'ORA-12541',
      matched_fields: '["patient_name","id_card"]',
      diff_count: 2,
      diffs: JSON.stringify([
        { field: 'patient_name', gateway: '张三', his: '张三' },
        { field: 'id_card', gateway: '110101199003078888', his: '110101199003078888' },
      ]),
      conclusion: '两侧字段对不上，患者姓名：张三',
      basis: '["gateway-2026-12-09.log:2"]',
      created_at: NOW,
      updated_at: NOW,
    });
    const row = ledger.getDegradation(EVENT_FP)!;
    expect(row.conclusion).not.toContain('张三');
    expect(row.diffs).not.toContain('110101199003078888');
    // 结构仍是合法 JSON，条数不变。
    const diffs = JSON.parse(row.diffs) as Array<Record<string, string>>;
    expect(diffs).toHaveLength(2);
    expect(diffs[0]?.gateway).toBe('张*');
  });

  it('消解报告落库前被掩', () => {
    ledger.writeDisambiguationReview({
      event_fp: EVENT_FP,
      interface_code: 'IF_SETTLE_UPLOAD',
      occurred_at: '2026-12-09T22:14:07.331+08:00',
      verdict: 'ambiguous',
      report: '# 歧义消解报告\n候选一：住院号 ZY00001234',
      candidates: '[]',
      created_at: NOW,
      updated_at: NOW,
    });
    const row = ledger.getDisambiguationReview(EVENT_FP)!;
    expect(row.report).not.toContain('ZY00001234');
    expect(row.report).toContain('# 歧义消解报告');
  });

  it('JSON 结构里的字符串叶子被掩，数字叶子不动（结构仍合法）', () => {
    const masked = maskJsonStrings({
      amount: 1234567890123456789,
      who: { patient_name: '张三', id_card: '110101199003078888' },
      list: ['李四'],
    });
    expect(masked.value).toEqual({
      amount: 1234567890123456789,
      who: { patient_name: '张*', id_card: '110101********8888' },
      // 没有字段依据的裸姓名**不臆造**：中文姓名没有通用形态，认不准就不动。
      list: ['李四'],
    });
    expect(masked.hits.length).toBeGreaterThanOrEqual(2);
  });
});

describe('掩码审计留痕', () => {
  it('台账记下掩了什么类别、掩了几条、在哪个字段上', () => {
    seedEvent(ledger);
    const rows = ledger.listMaskAudits();
    expect(rows.length).toBeGreaterThanOrEqual(4);
    const evidenceRows = rows.filter((row) => row.source === 'evidence_refs.snippet');
    expect(evidenceRows.length).toBeGreaterThanOrEqual(4);
    expect(evidenceRows[0]!.event_fp).toBe(EVENT_FP);
    expect(evidenceRows[0]!.masked_at).toBe(NOW);
    // 每个类别一行，条数是该类别被掩掉的条数。
    expect(evidenceRows.reduce((sum, row) => sum + row.count, 0)).toBeGreaterThanOrEqual(5);
    const categories = rows.map((row) => row.category);
    expect(categories).toContain(MASK_CATEGORIES.ID_CARD);
    expect(categories).toContain(MASK_CATEGORIES.PHONE);
    expect(categories).toContain(MASK_CATEGORIES.INPATIENT_NO);
    expect(categories).toContain(MASK_CATEGORIES.PATIENT_NAME);
  });

  it('审计里查不到任何原值', () => {
    seedEvent(ledger);
    const serialized = JSON.stringify(ledger.listMaskAudits());
    expect(serialized).not.toContain('张三');
    expect(serialized).not.toContain('110101199003078888');
    expect(serialized).not.toContain('13812345678');
    expect(serialized).not.toContain('ZY00001234');
    expect(serialized).not.toContain('6222021234567890123');
  });

  it('按类别汇总的条数正确', () => {
    seedEvent(ledger);
    const totals = ledger.maskAuditTotals();
    expect(totals[MASK_CATEGORIES.ID_CARD]?.count).toBe(1);
    expect(totals[MASK_CATEGORIES.PHONE]?.count).toBe(1);
    expect(totals[MASK_CATEGORIES.INPATIENT_NO]?.count).toBe(1);
    expect(totals[MASK_CATEGORIES.PATIENT_NAME]?.count).toBe(1);
    expect(totals[MASK_CATEGORIES.BANK_CARD]?.count).toBe(1);
    expect(ledger.countMaskAudits()).toBeGreaterThanOrEqual(5);
  });

  it('审计可按事件与字段来源过滤', () => {
    seedEvent(ledger);
    expect(ledger.listMaskAudits({ event_fp: EVENT_FP }).length).toBeGreaterThan(0);
    expect(ledger.listMaskAudits({ source: 'evidence_refs.snippet' }).length).toBeGreaterThan(0);
    expect(ledger.listMaskAudits({ source: '不存在的字段' })).toHaveLength(0);
  });

  it('审计只增不改：重复写同一行证据，审计累加但证据行不重复', () => {
    seedEvent(ledger);
    const before = ledger.countMaskAudits();
    ledger.writeEvidenceRefs(EVENT_FP, [
      {
        source: 'gateway-log',
        locator: 'gateway-2026-12-09.log:2',
        snippet: RAW_LINE,
        encoding: 'utf-8',
      },
    ]);
    expect(ledger.countMaskAudits()).toBeGreaterThan(before);
    expect(ledger.countEvidenceRefs()).toBe(1);
  });

  it('审计能被还原成命中列表（写台账用的形态）', () => {
    const hits = maskAuditHits({
      counts: { id_card: { label: '身份证号', count: 3 } },
    });
    expect(hits).toEqual([{ category: 'id_card', label: '身份证号', count: 3 }]);
  });
});

describe('导出物同样掩码', () => {
  it('导出 CSV / JSON 里查不到原值，定位串不变', () => {
    seedEvent(ledger);
    const outDir = join(workDir, 'out');
    const result = exportImpactList(ledger, { out_dir: outDir, now: NOW });
    expect(result.rows).toBe(1);
    const csv = readFileSync(result.csv_path!, 'utf8');
    const json = readFileSync(result.json_path!, 'utf8');
    for (const text of [csv, json]) {
      expect(text).not.toContain('张三');
      expect(text).not.toContain('110101199003078888');
      expect(text).not.toContain('13812345678');
      expect(text).not.toContain('ZY00001234');
      expect(text).toContain('gateway-2026-12-09.log:2');
    }
    expect(json).toContain('110101********8888');
  });

  it('导出层是第二道防线：台账里若已有明文，导出时仍被掩并留痕', async () => {
    // 另起一个库：先走写入路径（证明写入路径是干净的），
    // 再**绕过写入路径**直接塞一条明文复核意见 —— 模拟旧库或手工插入的情况。
    const rawDb = join(workDir, 'raw.sqlite');
    const { driver, driverName } = await openLedger(rawDb);
    const rawLedger = new Ledger(driver, driverName);
    try {
      rawLedger.writeEvent(
        {
          event_fp: EVENT_FP,
          interface_code: 'IF_SETTLE_UPLOAD',
          request_serial: 'REQ20261209001173',
          error_code: 'ORA-12541',
          occurred_at: '2026-12-09T22:14:07.331+08:00',
          business_keys: ['JS20261209000042'],
          evidence_refs: [],
        },
        NOW,
      );
      driver.run(
        `INSERT INTO manual_reviews
           (event_fp, business_key, machine_verdict, reviewed_verdict,
            review_comment, reviewed_by, reviewed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          EVENT_FP,
          'JS20261209000042',
          'needs_resend',
          'queued',
          '已联系家属，电话 13812345678',
          '值班工程师张三',
          NOW,
          NOW,
        ],
      );

      const outDir = join(workDir, 'out');
      const result = exportImpactList(rawLedger, { out_dir: outDir, now: NOW });
      const json = readFileSync(result.json_path!, 'utf8');
      expect(json).not.toContain('13812345678');
      expect(json).toContain('138****5678');

      const rows = rawLedger.listMaskAudits({ source: 'export.impact_list' });
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0]!.event_fp).toBe('');
      expect(rows[0]!.category).toBe(MASK_CATEGORIES.PHONE);
    } finally {
      rawLedger.close();
    }
  });
});

describe('残留复检（独立于写入方自证）', () => {
  it('原始文本能扫出患者明细，掩码后扫不出来', () => {
    expect(scanResidualIdentifiers(RAW_LINE).length).toBeGreaterThanOrEqual(5);
    expect(hasResidualIdentifier(RAW_LINE)).toBe(true);
    const masked = maskText(RAW_LINE);
    expect(hasResidualIdentifier(masked.text)).toBe(false);
  });

  it('导出物目录复检：残留 0 处', () => {
    seedEvent(ledger);
    const outDir = join(workDir, 'out');
    const result = exportImpactList(ledger, { out_dir: outDir, now: NOW });
    const csv = readFileSync(result.csv_path!, 'utf8');
    const json = readFileSync(result.json_path!, 'utf8');
    expect(scanResidualIdentifiers(csv)).toHaveLength(0);
    expect(scanResidualIdentifiers(json)).toHaveLength(0);
  });

  it('证据行掩码只动内容，不动锚点（掩码前后 locator 一致）', () => {
    const refs = [
      {
        source: 'gateway-log',
        locator: 'gateway-2026-12-09.log:2',
        snippet: RAW_LINE,
        encoding: 'utf-8',
      },
    ];
    const masked = maskEvidenceRefs(refs);
    expect(masked.refs[0]!.locator).toBe(refs[0]!.locator);
    expect(masked.refs[0]!.source).toBe(refs[0]!.source);
    expect(masked.refs[0]!.snippet).not.toContain('张三');
    expect(masked.hits.length).toBeGreaterThanOrEqual(5);
  });
});

// ── 出站工单（本产品唯一离开本机的产物）──────────────────────────────────

/**
 * 一条**人工改写过**的结论单。
 *
 * 关键点：`conclusion` / `suggested_action` 是人工在界面上敲进去的自由文本，
 * **从来没进过台账** —— 落库前那一层掩码压根没机会碰它。
 *
 * 姓名用的是**带标签**的写法（`患者姓名：张三`）：中文姓名没有通用形态，
 * 掩码规则按标签认（见 `src/masking.ts` 的 `NAME_RULE`），
 * 没有标签的「家属张三」**不认** —— 这是刻意的，宁可漏掉也不误伤正常词。
 */
function outboundRequest(overrides: Partial<OutboundTicketRequest> = {}): OutboundTicketRequest {
  return {
    event_fp: '0b8d322e0fa8fe17',
    interface_code: 'IF_SETTLE_UPLOAD',
    affected_business_keys: ['JS20261209000042'],
    verdicts: [
      {
        business_key: 'JS20261209000042',
        verdict: 'needs_resend',
        basis: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
        evidence_ref: ['tests/samples/gateway/gateway-2026-12-09.log:2'],
      },
    ],
    conclusion:
      '结算清单上传失败，已联系患者姓名：张三，电话 13812345678，住院号 ZY00001234',
    suggested_action: '厂商侧补发；联系人证件号 110101199003078888',
    confirmed_by: '值班工程师张三',
    ...overrides,
  };
}

describe('出站工单掩码（唯一离开本机的产物）', () => {
  it('自由文本在出站前被掩码：结论正文与建议动作都查不到原值', () => {
    const { request, hits } = maskOutboundRequest(outboundRequest());
    expect(request.conclusion).not.toContain('13812345678');
    expect(request.conclusion).not.toContain('ZY00001234');
    expect(request.conclusion).not.toContain('张三');
    expect(request.suggested_action).not.toContain('110101199003078888');
    // 可核对的前后缀留着。
    expect(request.conclusion).toContain('138****5678');
    expect(request.suggested_action).toContain('110101********8888');
    expect(hits.length).toBeGreaterThanOrEqual(3);
  });

  it('掩码只动自由文本：幂等键 / 业务单号 / 证据锚点 / 确认人一律不动', () => {
    const original = outboundRequest();
    const { request } = maskOutboundRequest(original);
    // 幂等键与业务单号：掩了就追不回原单据。
    expect(request.event_fp).toBe(original.event_fp);
    expect(request.affected_business_keys).toEqual(original.affected_business_keys);
    expect(request.verdicts[0]!.business_key).toBe(original.verdicts[0]!.business_key);
    // 证据锚点：掩了就点不回原始日志行。
    expect(request.verdicts[0]!.basis).toEqual(original.verdicts[0]!.basis);
    expect(request.verdicts[0]!.evidence_ref).toEqual(original.verdicts[0]!.evidence_ref);
    // 确认人：问责锚点，掩了就查不到谁点的。
    expect(request.confirmed_by).toBe(original.confirmed_by);
    expect(request.interface_code).toBe(original.interface_code);
  });

  it('原对象不被就地改写（调用方的工单仍是原样）', () => {
    const original = outboundRequest();
    maskOutboundRequest(original);
    expect(original.conclusion).toContain('13812345678');
  });

  it('没有患者明细时不动一个字（掩码不产生噪音）', () => {
    const clean = outboundRequest({
      conclusion: '结算清单上传失败，连接被拒',
      suggested_action: '厂商侧补发',
    });
    const { request, hits } = maskOutboundRequest(clean);
    expect(request.conclusion).toBe(clean.conclusion);
    expect(request.suggested_action).toBe(clean.suggested_action);
    expect(hits).toHaveLength(0);
  });

  it('出站报文里查不到患者明细原值（真出站，真实 HTTP）', async () => {
    const received: string[] = [];
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        received.push(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: '0', data: { ticket_id: 'TK-MASK-0001' } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const client = new ItsmTicketClient({
      base_url: `http://127.0.0.1:${port}`,
      token: 'real-token-123',
      store: toOutboundStore(ledger),
    });
    try {
      const outcome = await client.submit(outboundRequest());
      expect(outcome.ok).toBe(true);
      expect(outcome.ticket_id).toBe('TK-MASK-0001');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const body = received[0]!;
    expect(body).not.toContain('13812345678');
    expect(body).not.toContain('ZY00001234');
    expect(body).not.toContain('110101199003078888');
    // 可核对的后缀留着，业务单号与锚点也留着。
    expect(body).toContain('138****5678');
    expect(body).toContain('JS20261209000042');
    expect(body).toContain('gateway-2026-12-09.log:2');
  });

  it('出站掩码留痕：只记类别与条数，不记原值', async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: '0', data: { ticket_id: 'TK-MASK-0002' } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const client = new ItsmTicketClient({
      base_url: `http://127.0.0.1:${port}`,
      token: 'real-token-123',
      store: toOutboundStore(ledger),
    });
    try {
      await client.submit(outboundRequest());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const rows = ledger.listMaskAudits({ source: 'outbound.conclusion' });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.event_fp).toBe('0b8d322e0fa8fe17');
    // 只记类别与条数。
    expect(rows.map((row) => row.category).sort()).toContain(MASK_CATEGORIES.PHONE);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('13812345678');
    expect(serialized).not.toContain('张三');
    expect(serialized).not.toContain('110101199003078888');
  });

  it('待重投队列里存的是掩码后的请求体（本机磁盘不留明文）', async () => {
    const client = new ItsmTicketClient({
      base_url: 'http://127.0.0.1:1',
      token: 'real-token-123',
      timeout_ms: 300,
      max_retries: 0,
      store: toOutboundStore(ledger),
    });
    const outcome = await client.submit(outboundRequest());
    expect(outcome.status).toBe('queued_for_retry');
    const pending = ledger.listPendingOutbound('pending');
    expect(pending).toHaveLength(1);
    const payload = pending[0]!.payload;
    expect(payload).not.toContain('13812345678');
    expect(payload).not.toContain('110101199003078888');
    expect(payload).toContain('138****5678');
  });
});

// ── 按字段名掩码（任务 42 · 日志层复用的同一套规则）────────────────────────

describe('按字段名掩码 · 光秃秃的姓名', () => {
  it('字段名指向患者 + 值是 2–4 个汉字 ⇒ 按姓名类别掩掉', () => {
    const masked = maskFieldValueByName('patients', '张三');
    expect(masked.text).not.toContain('张三');
    expect(masked.text).toBe('张*');
    expect(masked.hits.map((hit) => hit.category)).toContain(MASK_CATEGORIES.PATIENT_NAME);
  });

  it('字段名指向患者的各种写法都认得', () => {
    for (const key of ['patient', 'patients', 'patient_name', 'patientName', '患者姓名', '病人姓名']) {
      expect(isPatientCarrierField(key)).toBe(true);
      expect(maskFieldValueByName(key, '李四').text).not.toContain('李四');
    }
  });

  it('不指向患者的字段名不误伤', () => {
    for (const key of ['file_name', 'host_name', 'interface_name', 'events', 'reason']) {
      expect(isPatientCarrierField(key)).toBe(false);
      expect(maskFieldValueByName(key, '参数错误').text).toBe('参数错误');
    }
  });

  it('业务单号不受影响（受保护，不被姓名规则误伤）', () => {
    const key = 'JS20261209000042';
    expect(maskFieldValueByName('patients', key).text).toBe(key);
  });

  it('值里已经带形状的（手机号/证件号）走内容掩码，结果不变', () => {
    const phone = maskFieldValueByName('patients', '13812345678');
    expect(phone.text).not.toContain('13812345678');
    expect(phone.hits.map((hit) => hit.category)).toContain(MASK_CATEGORIES.PHONE);

    const idCard = maskFieldValueByName('patient', '110101199003078888');
    expect(idCard.text).not.toContain('110101199003078888');
    expect(idCard.hits.map((hit) => hit.category)).toContain(MASK_CATEGORIES.ID_CARD);
  });

  it('长度不变（等长替换，下游可按位置对齐）', () => {
    expect(maskFieldValueByName('patients', '张三').text.length).toBe(2);
    expect(maskFieldValueByName('patient', '欧阳娜娜').text.length).toBe(4);
  });
});
