import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ENTRY_DECISIONS,
  SUBMIT_REJECT_CODES,
  SUBMIT_REJECT_LABELS,
  buildConclusionSheet,
  computePermit,
  computePermitFingerprint,
  computeStateFingerprint,
  describeDrift,
  isDegradeReason,
  readStateSnapshot,
  submitConclusionSheet,
  type ConclusionEntry,
  type ConclusionSheet,
  type EntryDecision,
  type SelectionState,
  type SubmitLedgerLike,
  type SubmitStateSnapshot,
} from '../src/core/workflow/submit.ts';
import { DEGRADE_REASONS, DEGRADE_STATES } from '../src/core/rules/degrade.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import type { FailureEvent } from '../src/core/types.ts';

/**
 * 人工确认闸门 + 许可现算 + 状态指纹比对（写回与闭环② · 任务 31）。
 *
 * 本文件锁住的四条纪律：
 *
 * 1. **逐条表态**：每条都要「确认」或「排除误报」，缺一条就不许提交；
 * 2. **确认人是前提**：没填确认人 ⇒ 一律不发；
 * 3. **许可现算**：许可按当前勾选现算，不吃上一秒算出来的缓存；
 * 4. **状态漂移不覆盖**：期间已被别人处理过 ⇒ 要求重新复核。
 *
 * 另有一组用**真实 SQLite 台账**跑通端到端（`buildConclusionSheet` → 闸门 → 请求体），
 * 证明这套闸门与台账里的实际字段对得上。
 */

const NOW = '2026-12-10T09:00:00.000Z';
const EVENT_FP = '0b8d322e0fa8fe17';
const KEY_A = 'JS20261209000042';
const KEY_B = 'JS20261209000077';
const LOCATOR = 'tests/samples/gateway/gateway-2026-12-09.log:2';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// ── 内存台账替身（只在本测试文件内）─────────────────────────────────────

/**
 * 台账替身：只实现提交闸门用到的窄接口，状态可随手改（模拟「期间被别人处理了」）。
 */
class FakeLedger implements SubmitLedgerLike {
  event: FailureEvent | undefined;
  verdict:
    | {
        verdict: string;
        verdict_source: string;
        basis: string;
        evidence: string;
        reason: string;
        failed_step: string;
        suggested_action: string;
        resend_allowed: number;
        resend_token: string | null;
        business_key: string | null;
      }
    | undefined;
  businessKeys: string[] = [];
  review: { reviewed_by: string; reviewed_at: string } | undefined;
  dispatch: { ticket_id: string } | undefined;
  degradation: { state: string; degrade_reason: string } | undefined;

  getEvent(event_fp: string): FailureEvent | undefined {
    return this.event?.event_fp === event_fp ? this.event : undefined;
  }

  getVerdict(event_fp: string): ReturnType<SubmitLedgerLike['getVerdict']> {
    return this.verdict;
  }

  listBusinessKeysByEventFp(event_fp: string): string[] {
    return this.event?.event_fp === event_fp ? [...this.businessKeys] : [];
  }

  getLatestManualReview(): { reviewed_by: string; reviewed_at: string } | undefined {
    return this.review;
  }

  getOutboundDispatch(): { ticket_id: string } | undefined {
    return this.dispatch;
  }

  getDegradation(): { state: string; degrade_reason: string } | undefined {
    return this.degradation;
  }
}

/** 一条真实形态的网关失败事件。 */
function makeEvent(overrides: Partial<FailureEvent> = {}): FailureEvent {
  return {
    event_fp: EVENT_FP,
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261209001173',
    error_code: 'ORA-12541',
    occurred_at: '2026-12-09T22:14:07.331+08:00',
    business_keys: [KEY_A],
    evidence_refs: [
      {
        source: 'gateway-log',
        locator: LOCATOR,
        snippet:
          '2026-12-09 22:14:07.331 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD ' +
          'serial=REQ20261209001173 code=ORA-12541 biz=JS20261209000042 ' +
          'msg="结算清单上传失败：目标库连接被拒绝" retry=0',
        encoding: 'utf-8',
      },
    ],
    ...overrides,
  };
}

/** 造一个台账替身：一条事件 + 一条影响面判定。 */
function makeLedger(overrides: Partial<FakeLedger> = {}): FakeLedger {
  const ledger = new FakeLedger();
  ledger.event = makeEvent();
  ledger.verdict = {
    verdict: 'needs_resend',
    verdict_source: 'machine',
    basis: JSON.stringify(['R1 接口传输失败必须可定位到具体调用并留证']),
    evidence: JSON.stringify([LOCATOR]),
    reason: '结算清单尚未落地且无已成功投递证据',
    failed_step: '连接',
    suggested_action: '派单修复并在修复后补发结算清单',
    resend_allowed: 1,
    resend_token: 'RESEND-20261209-000042',
    business_key: KEY_A,
  };
  ledger.businessKeys = [KEY_A];
  Object.assign(ledger, overrides);
  return ledger;
}

/** 造一张两条目的结论单。 */
function makeSheet(overrides: Partial<ConclusionSheet> = {}): ConclusionSheet {
  const entries: ConclusionEntry[] = [
    { business_key: KEY_A, verdict: 'needs_resend', basis: ['R1'], evidence_ref: [LOCATOR] },
    { business_key: KEY_B, verdict: 'needs_resend', basis: ['R1'], evidence_ref: [LOCATOR] },
  ];
  return {
    event_fp: EVENT_FP,
    interface_code: 'IF_SETTLE_UPLOAD',
    entries,
    conclusion: '【接口故障归因】IF_SETTLE_UPLOAD · 判定 needs_resend',
    suggested_action: '派单修复',
    resend_token: 'RESEND-20261209-000042',
    draft_fingerprint: 'draft0000000000',
    drafted_at: NOW,
    ...overrides,
  };
}

/** 一条勾选状态。 */
function pick(business_key: string, decision: EntryDecision = ENTRY_DECISIONS.CHECKED): SelectionState {
  return { business_key, decision };
}

// ── ① 人工确认闸门 ───────────────────────────────────────────────────────

describe('提交闸门 · 人工确认', () => {
  it('缺确认人一律拒绝：不出站，也不给请求体', () => {
    const ledger = makeLedger();
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW);
    expect(sheet).toBeDefined();

    const outcome = submitConclusionSheet({
      ledger,
      sheet: sheet as ConclusionSheet,
      selection: [pick(KEY_A)],
      confirmed_by: '   ',
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.MISSING_CONFIRMED_BY);
    expect(outcome.request).toBeUndefined();
    expect(outcome.message).toContain('确认人');
  });

  it('一条都没勾选一律拒绝', () => {
    const ledger = makeLedger();
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.NOTHING_SELECTED);
    expect(outcome.request).toBeUndefined();
  });

  it('逐条表态没表态完一律拒绝：漏一条就不许提交', () => {
    const ledger = makeLedger();
    ledger.businessKeys = [KEY_A, KEY_B];
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;
    expect(sheet.entries).toHaveLength(2);

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)], // KEY_B 既没勾、也没排除
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.SELECTION_INCOMPLETE);
    expect(outcome.message).toContain(KEY_B);
    expect(outcome.request).toBeUndefined();
  });

  it('每条都表态（勾一条 + 排除一条误报）才放行，且排除的不进请求体', () => {
    const ledger = makeLedger();
    ledger.businessKeys = [KEY_A, KEY_B];
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;
    expect(sheet.entries).toHaveLength(2);

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A), pick(KEY_B, ENTRY_DECISIONS.EXCLUDED)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.request?.affected_business_keys).toEqual([KEY_A]);
    expect(outcome.request?.verdicts.map((v) => v.business_key)).toEqual([KEY_A]);
    expect(outcome.permit.excluded.map((e) => e.business_key)).toEqual([KEY_B]);
    expect(outcome.request?.confirmed_by).toBe('值班工程师张三');
  });

  it('勾到本单范围外一律拒绝', () => {
    const ledger = makeLedger();
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A), pick('JS99999999999999')],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.SELECTED_OUT_OF_SCOPE);
    expect(outcome.request).toBeUndefined();
  });

  it('全排除（一条都没勾）按「什么都没勾」拒绝，不放行空单', () => {
    const ledger = makeLedger();
    ledger.businessKeys = [KEY_A, KEY_B];
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A, ENTRY_DECISIONS.EXCLUDED), pick(KEY_B, ENTRY_DECISIONS.EXCLUDED)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.NOTHING_SELECTED);
  });
});

// ── ② 许可现算 ───────────────────────────────────────────────────────────

describe('提交闸门 · 许可现算', () => {
  it('许可按当前勾选现算：勾几条就允许几条', () => {
    const ledger = makeLedger();
    ledger.businessKeys = [KEY_A, KEY_B];
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const permit = computePermit(sheet, [pick(KEY_A)], '值班工程师张三', NOW);
    expect(permit.allowed.map((e) => e.business_key)).toEqual([KEY_A]);
    expect(permit.undecided.map((e) => e.business_key)).toEqual([KEY_B]);
    expect(permit.confirmed_by).toBe('值班工程师张三');
    expect(permit.computed_at).toBe(NOW);
  });

  it('许可随勾选变化即时变化：同一张单，两次勾选给出两个许可', () => {
    const ledger = makeLedger();
    ledger.businessKeys = [KEY_A, KEY_B];
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const first = computePermit(sheet, [pick(KEY_A)], '值班工程师张三', NOW);
    const second = computePermit(sheet, [pick(KEY_A), pick(KEY_B)], '值班工程师张三', NOW);

    expect(first.allowed).toHaveLength(1);
    expect(second.allowed).toHaveLength(2);
    expect(first.permit_fingerprint).not.toBe(second.permit_fingerprint);
  });

  it('许可不缓存：两次提交之间改勾选，第二次出站请求跟着变', () => {
    const ledger = makeLedger();
    ledger.businessKeys = [KEY_A, KEY_B];
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const first = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A), pick(KEY_B)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });
    expect(first.ok).toBe(true);
    expect(first.request?.affected_business_keys).toEqual([KEY_A, KEY_B]);

    // 界面上把第二条改成了「排除误报」⇒ 第二次提交必须按新勾选现算，
    // 不能吃上一次算出来的许可。
    const second = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A), pick(KEY_B, ENTRY_DECISIONS.EXCLUDED)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });
    expect(second.ok).toBe(true);
    expect(second.request?.affected_business_keys).toEqual([KEY_A]);
  });

  it('确认之后勾选又变了 ⇒ 许可作废（PERMIT_STALE），要求重新确认', () => {
    const ledger = makeLedger();
    ledger.businessKeys = [KEY_A, KEY_B];
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const permit = computePermit(sheet, [pick(KEY_A)], '值班工程师张三', NOW);
    expect(permit.permit_fingerprint).toBeTruthy();

    // 界面拿着放开按钮时的许可指纹来提交，但勾选已经变了。
    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A), pick(KEY_B)],
      confirmed_by: '值班工程师张三',
      permit_fingerprint: permit.permit_fingerprint,
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.PERMIT_STALE);
    expect(outcome.request).toBeUndefined();
  });

  it('许可指纹只覆盖勾选侧材料：与事件状态无关', () => {
    const entries: ConclusionEntry[] = [
      { business_key: KEY_A, verdict: 'needs_resend', basis: [], evidence_ref: [] },
    ];
    const fingerprint = computePermitFingerprint('值班工程师张三', entries, []);
    expect(fingerprint).toHaveLength(16);
    expect(computePermitFingerprint('值班工程师李四', entries, [])).not.toBe(fingerprint);
    expect(computePermitFingerprint('值班工程师张三', entries, [])).toBe(fingerprint);
  });
});

// ── ③ 状态指纹比对 ───────────────────────────────────────────────────────

describe('提交闸门 · 状态指纹比对', () => {
  it('事件状态漂移（别人复核过）⇒ 拒绝提交并要求重新复核', () => {
    const ledger = makeLedger();
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    // 起草之后，别人复核了这条事件。
    ledger.review = { reviewed_by: '值班工程师李四', reviewed_at: '2026-12-10T09:30:00.000Z' };

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.STATE_DRIFTED);
    expect(outcome.requires_re_review).toBe(true);
    expect(outcome.drift?.reviewed_by).toBe('值班工程师李四');
    expect(outcome.drift?.draft_fingerprint).not.toBe(outcome.drift?.current_fingerprint);
    expect(outcome.request).toBeUndefined();
  });

  it('事件已派单 ⇒ 拒绝覆盖，要求重新复核（不产生第二张工单）', () => {
    const ledger = makeLedger();
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    ledger.dispatch = { ticket_id: 'ITSM-20261210-0007' };

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.STATE_DRIFTED);
    expect(outcome.drift?.dispatched).toBe(true);
    expect(outcome.drift?.ticket_id).toBe('ITSM-20261210-0007');
  });

  it('重新复核后重新起草 ⇒ 状态指纹对上了，放行', () => {
    const ledger = makeLedger();
    ledger.review = { reviewed_by: '值班工程师李四', reviewed_at: '2026-12-10T09:30:00.000Z' };

    // 重新起草：指纹取的是**此刻**的台账状态。
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.requires_re_review).toBe(false);
  });

  it('状态没变 ⇒ 指纹一致，放行', () => {
    const ledger = makeLedger();
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const before = readStateSnapshot(ledger, EVENT_FP) as SubmitStateSnapshot;
    const after = readStateSnapshot(ledger, EVENT_FP) as SubmitStateSnapshot;
    expect(computeStateFingerprint(before)).toBe(computeStateFingerprint(after));

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });
    expect(outcome.ok).toBe(true);
  });

  it('台账里没这个事件 ⇒ 明确拒绝，不静默放过', () => {
    const ledger = makeLedger();
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;
    ledger.event = undefined;

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.EVENT_NOT_FOUND);
  });

  it('漂移说明能说清是谁处理的', () => {
    expect(
      describeDrift({
        draft_fingerprint: 'a',
        current_fingerprint: 'b',
        reviewed_by: '值班工程师李四',
        reviewed_at: '2026-12-10T09:30:00.000Z',
        dispatched: false,
        ticket_id: '',
        current_verdict: 'queued',
      }),
    ).toContain('值班工程师李四');

    expect(
      describeDrift({
        draft_fingerprint: 'a',
        current_fingerprint: 'b',
        reviewed_by: '',
        reviewed_at: '',
        dispatched: true,
        ticket_id: 'ITSM-1',
        current_verdict: 'queued',
      }),
    ).toContain('ITSM-1');

    expect(
      describeDrift({
        draft_fingerprint: 'a',
        current_fingerprint: 'b',
        reviewed_by: '',
        reviewed_at: '',
        dispatched: false,
        ticket_id: '',
        current_verdict: 'queued',
      }),
    ).toContain('queued');
  });
});

// ── ④ 拒判码结构化 ───────────────────────────────────────────────────────

describe('提交闸门 · 拒判码结构化', () => {
  it('每种拒判都有中文标签与下一步动作', () => {
    for (const code of Object.values(SUBMIT_REJECT_CODES)) {
      expect(SUBMIT_REJECT_LABELS[code]).toBeTruthy();
      expect(SUBMIT_REJECT_LABELS[code].length).toBeGreaterThan(4);
    }
  });

  it('不同场景给出不同拒判码（界面能给不同提示）', () => {
    const ledger = makeLedger();
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const missing = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)],
      confirmed_by: '',
      now: NOW,
    });
    const nothing = submitConclusionSheet({
      ledger,
      sheet,
      selection: [],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(missing.code).not.toBe(nothing.code);
    expect(missing.code).toBe(SUBMIT_REJECT_CODES.MISSING_CONFIRMED_BY);
    expect(nothing.code).toBe(SUBMIT_REJECT_CODES.NOTHING_SELECTED);
  });

  it('降级态事件禁止进入提交路径（服务端二次拦截）', () => {
    const ledger = makeLedger();
    ledger.degradation = {
      state: DEGRADE_STATES.DEGRADED,
      degrade_reason: DEGRADE_REASONS.MODEL_TIMEOUT,
    };
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.DEGRADED_BLOCKED);
    expect(outcome.request).toBeUndefined();
  });

  it('判定无主 / 拒判 ⇒ 不产出影响面结论，不许写回', () => {
    for (const verdict of ['orphan', 'reject']) {
      const ledger = makeLedger();
      ledger.verdict = {
        ...(ledger.verdict as NonNullable<FakeLedger['verdict']>),
        verdict,
      };
      const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

      const outcome = submitConclusionSheet({
        ledger,
        sheet,
        selection: [pick(KEY_A)],
        confirmed_by: '值班工程师张三',
        now: NOW,
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe(SUBMIT_REJECT_CODES.VERDICT_NOT_WRITABLE);
    }
  });

  it('还没有影响面判定 ⇒ 明确拒绝并指下一步', () => {
    const ledger = makeLedger();
    // 判定从一开始就没有（还没跑 classify）。
    ledger.verdict = undefined;
    const sheet = buildConclusionSheet(ledger, EVENT_FP, NOW) as ConclusionSheet;

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe(SUBMIT_REJECT_CODES.NO_VERDICT);
    expect(outcome.message).toContain('classify');
  });

  it('降级原因码认得出来，认不出的不当成合法原因', () => {
    expect(isDegradeReason(DEGRADE_REASONS.MODEL_TIMEOUT)).toBe(true);
    expect(isDegradeReason('NOT_A_REASON')).toBe(false);
    expect(isDegradeReason(undefined)).toBe(false);
  });
});

// ── ⑤ 真实台账端到端 ─────────────────────────────────────────────────────

describe('提交闸门 · 真实台账端到端', () => {
  it('台账里的事件 + 判定 ⇒ 结论单 ⇒ 闸门 ⇒ 出站请求体（字段与 spec §2.3 一致）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ifa-submit-'));
    tempDirs.push(dir);
    const { driver, driverName } = await openLedger(join(dir, 'attribution.sqlite'));
    const ledger = new Ledger(driver, driverName);

    const event = makeEvent();
    ledger.writeEvent(event, NOW);
    ledger.writeEvidenceRefs(event.event_fp, event.evidence_refs);
    ledger.writeBusinessKey(KEY_A, 'settle', NOW);
    ledger.writeAttribution(event.event_fp, KEY_A, 'settled', NOW);
    ledger.writeVerdict({
      event_fp: event.event_fp,
      business_key: KEY_A,
      verdict: 'needs_resend',
      confidence: 0.92,
      basis: ['R1 接口传输失败必须可定位到具体调用并留证'],
      evidence: [LOCATOR],
      reason: '结算清单尚未落地且无已成功投递证据',
      failed_step: '连接',
      suggested_action: '派单修复并在修复后补发结算清单',
      owner_role: '集成岗',
      resend_allowed: true,
      resend_token: 'RESEND-20261209-000042',
      now: NOW,
    });

    const sheet = buildConclusionSheet(ledger, event.event_fp, NOW) as ConclusionSheet;
    expect(sheet.entries.map((entry) => entry.business_key)).toEqual([KEY_A]);
    expect(sheet.draft_fingerprint).toHaveLength(16);

    const outcome = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });

    expect(outcome.ok).toBe(true);
    const request = outcome.request;
    expect(request?.event_fp).toBe(event.event_fp);
    expect(request?.interface_code).toBe('IF_SETTLE_UPLOAD');
    expect(request?.affected_business_keys).toEqual([KEY_A]);
    expect(request?.verdicts[0]?.evidence_ref).toEqual([LOCATOR]);
    expect(request?.confirmed_by).toBe('值班工程师张三');
    expect(request?.resend_token).toBe('RESEND-20261209-000042');
    expect(request?.conclusion).toContain('IF_SETTLE_UPLOAD');

    // 复核之后 ⇒ 同一张旧结论单不再能提交（状态漂移）。
    ledger.recordManualReview({
      event_fp: event.event_fp,
      machine_verdict: 'needs_resend',
      reviewed_verdict: 'queued',
      review_comment: '科室说单据已经补过了，转人工跟进',
      reviewed_by: '值班工程师李四',
      reviewed_at: '2026-12-10T09:30:00.000Z',
      now: NOW,
    });

    const drifted = submitConclusionSheet({
      ledger,
      sheet,
      selection: [pick(KEY_A)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });
    expect(drifted.ok).toBe(false);
    expect(drifted.code).toBe(SUBMIT_REJECT_CODES.STATE_DRIFTED);
    expect(drifted.requires_re_review).toBe(true);
    expect(drifted.drift?.reviewed_by).toBe('值班工程师李四');

    // 重新起草（指纹取此刻状态）⇒ 放行。
    const redrafted = buildConclusionSheet(ledger, event.event_fp, NOW) as ConclusionSheet;
    const ok = submitConclusionSheet({
      ledger,
      sheet: redrafted,
      selection: [pick(KEY_A)],
      confirmed_by: '值班工程师张三',
      now: NOW,
    });
    expect(ok.ok).toBe(true);
    expect(ok.request?.confirmed_by).toBe('值班工程师张三');

    ledger.close();
  });
});
