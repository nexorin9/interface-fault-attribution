import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { alignEvent, type HisBusinessRecord, type HisBusinessSource } from '../src/core/attribution/align.ts';
import {
  DEFAULT_DISAMBIGUATION_MARGIN,
  DEFAULT_DISAMBIGUATION_THRESHOLD,
  DISAMBIGUATION_RULES,
  buildDisambiguationReport,
  decideManualSelection,
  disambiguateEvent,
  extractHints,
  fromAlignedCandidates,
  gatewayCandidates,
  parseReviewCandidates,
  renderEventSection,
  resolveDisambiguationConfig,
  toReviewCandidates,
  type DisambiguationCandidate,
} from '../src/core/attribution/disambiguate.ts';
import { IndexStore } from '../src/core/attribution/index-store.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';
import { ORPHAN_REASONS, type FailureEvent } from '../src/core/types.ts';

/**
 * 归属歧义消解（归属索引引擎⑥）的边界用例。
 *
 * 测试替身只出现在本文件（测试数据层）：产品代码里的消解与回写
 * 不依赖任何替身，HIS 只读视图的真实适配器在 `src/adapters/sql-view/`。
 */

const AMBIGUOUS_ISO = '2026-12-09T22:18:12.330+08:00';
const AMBIGUOUS_FP = 'aa11bb22cc33dd44';
const LOCATOR = 'tests/samples/gateway/gateway-2026-12-09.log:17';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** 一行里写了两笔单号的网关失败日志（真实形态）。 */
function makeEvent(overrides: Partial<FailureEvent> = {}): FailureEvent {
  return {
    event_fp: AMBIGUOUS_FP,
    interface_code: 'IF_SETTLE_UPLOAD',
    request_serial: 'REQ20261209001255',
    error_code: 'ORA-00942',
    occurred_at: AMBIGUOUS_ISO,
    business_keys: ['JS20261209000077', 'JY20261209000391'],
    evidence_refs: [
      {
        source: 'gateway-log',
        locator: LOCATOR,
        snippet:
          '2026-12-09 22:18:12.330 [ERROR] gw=esb-gw-01 iface=IF_SETTLE_UPLOAD serial=REQ20261209001255 ' +
          'code=ORA-00942 biz=JS20261209000077 ref=JY20261209000391 msg="上传结算清单失败：目标表缺失" retry=0',
        encoding: 'utf-8',
      },
    ],
    ...overrides,
  };
}

/** 造一个 HIS 侧候选。 */
function hisCandidate(
  business_key: string,
  options: {
    offset_ms?: number;
    in_window?: boolean;
    dept?: string;
    amount?: number;
    key_kind?: string;
    interface_code?: string;
  } = {},
): DisambiguationCandidate {
  const offset = options.offset_ms ?? 5_000;
  return {
    business_key,
    evidence_ref: {
      source: 'his-view',
      locator: `v_biz_order:${business_key}`,
      snippet: `业务单号 ${business_key} 状态 已提交 单据时间 2026-12-09T22:18:20.000+08:00`,
      encoding: 'utf-8',
    },
    source: 'his-view',
    offset_ms: offset,
    in_window: options.in_window ?? true,
    dept: options.dept,
    amount: options.amount,
    key_kind: options.key_kind,
    interface_code: options.interface_code,
  };
}

/** 开一个临时台账，返回 { ledger, store }。 */
async function openTempStore(): Promise<{ ledger: Ledger; store: IndexStore }> {
  const dir = mkdtempSync(join(tmpdir(), 'ifa-disambig-'));
  tempDirs.push(dir);
  const path = join(dir, 'ledger.sqlite');
  const { driver, driverName } = await openLedger(path);
  const ledger = new Ledger(driver, driverName);
  const store = new IndexStore(ledger, { now: () => '2026-12-10T09:00:00.000Z' });
  return { ledger, store };
}

describe('归属索引引擎⑥ · 歧义消解', () => {
  describe('确定性打分与收敛闸门', () => {
    it('时间窗拉开差距时收敛到窗内候选', () => {
      const event = makeEvent();
      const result = disambiguateEvent(event, [
        hisCandidate('JS20261209000077', { offset_ms: 5_000 }),
        hisCandidate('JY20261209000391', { offset_ms: 30 * 60_000, in_window: false }),
      ]);

      expect(result.verdict).toBe('converged');
      expect(result.business_key).toBe('JS20261209000077');
      expect(result.score).toBeGreaterThan(DEFAULT_DISAMBIGUATION_THRESHOLD);
      expect(result.gate).toContain('确定性收敛');
      expect(result.rules).toContain(DISAMBIGUATION_RULES.CONVERGENCE_GATE);
    });

    it('金额科室一致时收敛到一致的那张单', () => {
      const event = makeEvent({
        evidence_refs: [
          {
            source: 'gateway-log',
            locator: LOCATOR,
            snippet:
              '2026-12-09 22:18:12.330 [ERROR] iface=IF_SETTLE_UPLOAD code=ORA-00942 ' +
              'biz=JS20261209000077 ref=JY20261209000391 dept=心内科 amount=1280.50 retry=0',
            encoding: 'utf-8',
          },
        ],
      });
      const result = disambiguateEvent(event, [
        hisCandidate('JS20261209000077', { dept: '心内科', amount: 1280.5 }),
        hisCandidate('JY20261209000391', { dept: '检验科', amount: 999 }),
      ]);

      expect(result.verdict).toBe('converged');
      expect(result.business_key).toBe('JS20261209000077');
      const winner = result.candidates.find((item) => item.business_key === 'JS20261209000077');
      expect(winner?.dimensions.amount_dept.value).toBe(1);
      expect(winner?.dimensions.amount_dept.reason).toContain('科室与事件侧期望一致');
    });

    it('最高分未达阈值时保持歧义，不取首条候选', () => {
      const event = makeEvent();
      const result = disambiguateEvent(event, [
        hisCandidate('JS20261209000077', { offset_ms: 30 * 60_000, in_window: false }),
        hisCandidate('JY20261209000391', { offset_ms: 40 * 60_000, in_window: false }),
      ]);

      expect(result.verdict).toBe('ambiguous');
      expect(result.business_key).toBeUndefined();
      expect(result.gate).toContain('未达收敛阈值');
    });

    it('分数相同、差距不足时保持歧义', () => {
      const event = makeEvent();
      const result = disambiguateEvent(event, [
        hisCandidate('JS20261209000077', { offset_ms: 5_000 }),
        hisCandidate('JY20261209000391', { offset_ms: 9_000 }),
      ]);

      expect(result.verdict).toBe('ambiguous');
      expect(result.business_key).toBeUndefined();
      expect(result.gate).toContain('未达差距门');
      expect(result.runner_up_score).toBe(result.score);
    });

    it('阈值与差距门可配：差距门调大即不再收敛', () => {
      const event = makeEvent();
      const candidates = [
        hisCandidate('JS20261209000077', { offset_ms: 5_000 }),
        hisCandidate('JY20261209000391', { offset_ms: 30 * 60_000, in_window: false }),
      ];
      const loose = disambiguateEvent(event, candidates, { margin: DEFAULT_DISAMBIGUATION_MARGIN });
      const strict = disambiguateEvent(event, candidates, { margin: 0.9 });

      expect(loose.verdict).toBe('converged');
      expect(strict.verdict).toBe('ambiguous');
      expect(strict.gate).toContain('未达差距门');
    });

    it('接口编码不符的候选被硬排除', () => {
      const event = makeEvent();
      const result = disambiguateEvent(event, [
        hisCandidate('JS20261209000077', { interface_code: 'IF_LIS_ORDER' }),
        hisCandidate('JY20261209000391', { offset_ms: 5_000 }),
      ]);

      const excluded = result.candidates.find((item) => item.business_key === 'JS20261209000077');
      expect(excluded?.excluded).toBe(true);
      expect(excluded?.exclude_reason).toContain('不是可能的归属对象');
      expect(result.verdict).toBe('converged');
      expect(result.business_key).toBe('JY20261209000391');
    });

    it('单号种类与接口语义不符的候选被硬排除', () => {
      const event = makeEvent({ interface_code: 'IF_LIS_RESULT_CALLBACK' });
      const result = disambiguateEvent(event, [
        hisCandidate('JS20261209000077', { key_kind: 'settlement' }),
        hisCandidate('JY20261209000391', { key_kind: 'lis_order' }),
      ]);

      const excluded = result.candidates.find((item) => item.business_key === 'JS20261209000077');
      expect(excluded?.excluded).toBe(true);
      expect(excluded?.exclude_reason).toContain('语义不符');
      expect(result.business_key).toBe('JY20261209000391');
    });

    it('候选全被排除时转人工，不产出归属', () => {
      const event = makeEvent({ interface_code: 'IF_LIS_RESULT_CALLBACK' });
      const result = disambiguateEvent(event, [
        hisCandidate('JS20261209000077', { key_kind: 'settlement' }),
        hisCandidate('JY20261209000088', { key_kind: 'settlement' }),
      ]);

      expect(result.verdict).toBe('all_excluded');
      expect(result.business_key).toBeUndefined();
      expect(result.gate).toContain('硬规则排除');
    });

    it('候选为空时转人工', () => {
      const result = disambiguateEvent(makeEvent(), []);
      expect(result.verdict).toBe('no_candidate');
      expect(result.business_key).toBeUndefined();
    });

    it('打分结果可复现：同样输入两次得到同样顺序与得分', () => {
      const event = makeEvent();
      const candidates = [
        hisCandidate('JY20261209000391', { offset_ms: 9_000 }),
        hisCandidate('JS20261209000077', { offset_ms: 5_000 }),
      ];
      const first = disambiguateEvent(event, candidates);
      const second = disambiguateEvent(event, candidates);

      expect(first.candidates.map((item) => item.business_key)).toEqual(
        second.candidates.map((item) => item.business_key),
      );
      expect(first.gate).toBe(second.gate);
    });
  });

  describe('候选来源与报告', () => {
    it('网关侧抽到的多主单号各自带证据行', () => {
      const candidates = gatewayCandidates(makeEvent());
      expect(candidates).toHaveLength(2);
      expect(candidates.map((item) => item.business_key)).toEqual([
        'JS20261209000077',
        'JY20261209000391',
      ]);
      expect(candidates[0]?.evidence_ref.locator).toBe(LOCATOR);
      expect(candidates[0]?.source).toBe('gateway-log');
    });

    it('网关侧两笔单号证据完全对等时机器不收敛', () => {
      const result = disambiguateEvent(makeEvent(), gatewayCandidates(makeEvent()));
      expect(result.verdict).toBe('ambiguous');
      expect(result.business_key).toBeUndefined();
      expect(result.gate).toContain('未达差距门');
    });

    it('报告逐条列出候选集合与各自证据行', () => {
      const result = disambiguateEvent(makeEvent(), gatewayCandidates(makeEvent()));
      const report = buildDisambiguationReport([result], { generated_at: '2026-12-10T09:00:00.000Z' });

      expect(report).toContain('# 接口故障歧义消解报告');
      expect(report).toContain('JS20261209000077');
      expect(report).toContain('JY20261209000391');
      expect(report).toContain(LOCATOR);
      expect(report).toContain('仍歧义');
      expect(result.report).toBe(renderEventSection(result));
    });

    it('落库候选清单可解析回来', () => {
      const result = disambiguateEvent(makeEvent(), gatewayCandidates(makeEvent()));
      const parsed = parseReviewCandidates(JSON.stringify(toReviewCandidates(result)));
      expect(parsed).toHaveLength(2);
      expect(parsed[0]?.business_key).toBe('JS20261209000077');
      expect(parsed[0]?.evidence_locator).toBe(LOCATOR);
    });

    it('候选清单读不出来时解析为空，不得放行任意单号', () => {
      expect(parseReviewCandidates('{不是 JSON')).toEqual([]);
      expect(parseReviewCandidates('{"a":1}')).toEqual([]);
    });
  });

  describe('跨源接缝：对齐结果直接喂给消解', () => {
    it('时间窗内命中两张单时先判歧义，打分后仍不收敛', async () => {
      const rows: HisBusinessRecord[] = [
        { business_key: 'JS20261209000077', status: '已提交', dept: '心内科', amount: 1280.5, updated_at: '2026-12-09T22:18:17.330+08:00' },
        { business_key: 'JY20261209000391', status: '已提交', dept: '心内科', amount: 1280.5, updated_at: '2026-12-09T22:18:21.330+08:00' },
      ];
      const source: HisBusinessSource = {
        id: 'his-view',
        async queryCandidates() {
          return rows;
        },
      };
      const aligned = await alignEvent(makeEvent(), source);
      expect(aligned.verdict).toBe('ambiguous');

      const result = disambiguateEvent(makeEvent(), fromAlignedCandidates(aligned));
      expect(result.verdict).toBe('ambiguous');
      expect(result.business_key).toBeUndefined();
    });

    it('窗内唯一命中经打分直接收敛', async () => {
      const rows: HisBusinessRecord[] = [
        { business_key: 'JS20261209000077', status: '已提交', dept: '心内科', amount: 1280.5, updated_at: '2026-12-09T22:18:17.330+08:00' },
      ];
      const source: HisBusinessSource = {
        id: 'his-view',
        async queryCandidates() {
          return rows;
        },
      };
      const aligned = await alignEvent(makeEvent(), source);
      const result = disambiguateEvent(makeEvent(), fromAlignedCandidates(aligned));

      expect(aligned.verdict).toBe('aligned');
      expect(result.verdict).toBe('converged');
      expect(result.business_key).toBe('JS20261209000077');
    });
  });

  describe('事件侧期望值与配置', () => {
    it('从网关日志行里抽科室与金额期望值', () => {
      const hints = extractHints(['biz=JS20261209000077 dept=心内科 amount=1280.50 retry=0']);
      expect(hints.dept).toBe('心内科');
      expect(hints.amount).toBe(1280.5);
    });

    it('中文写法也能抽到期望值', () => {
      const hints = extractHints(['科室：心内科 金额：1280.50 上传失败']);
      expect(hints.dept).toBe('心内科');
      expect(hints.amount).toBe(1280.5);
    });

    it('日志行里没有期望值时该维度走中性分', () => {
      const result = disambiguateEvent(makeEvent(), gatewayCandidates(makeEvent()));
      const candidate = result.candidates[0];
      expect(candidate?.dimensions.amount_dept.value).toBe(0.5);
      expect(candidate?.dimensions.amount_dept.reason).toContain('中性 0.5');
    });

    it('配置非法当场抛错，不静默回退默认值', () => {
      expect(() => resolveDisambiguationConfig({ threshold: 0 })).toThrow(/收敛阈值非法/);
      expect(() => resolveDisambiguationConfig({ threshold: 1.5 })).toThrow(/收敛阈值非法/);
      expect(() => resolveDisambiguationConfig({ margin: 2 })).toThrow(/差距门非法/);
      expect(() => resolveDisambiguationConfig({ window_ms: -1 })).toThrow(/时间窗半宽非法/);
      expect(() => resolveDisambiguationConfig({ weights: { time_window: 0 } })).toThrow(/维度权重非法/);
    });
  });

  describe('人工判读回写', () => {
    it('人工选定后落归属边，并把复核人与时间记进审计台账', async () => {
      const { ledger, store } = await openTempStore();
      const event = makeEvent();
      store.record({
        event,
        verdict: 'ambiguous',
        reason: '一行里出现两笔业务单号',
        reason_code: ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY,
      });
      const disambiguation = disambiguateEvent(event, gatewayCandidates(event));
      store.recordDisambiguation(disambiguation);

      const outcome = store.applyManualSelection({
        event_fp: AMBIGUOUS_FP,
        business_key: 'JS20261209000077',
        selected_by: '值班工程师张三',
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.idempotent).toBeUndefined();
      expect(outcome.resolved_at).toBe('2026-12-10T09:00:00.000Z');

      const review = ledger.getDisambiguationReview(AMBIGUOUS_FP);
      expect(review?.resolved_key).toBe('JS20261209000077');
      expect(review?.resolved_by).toBe('值班工程师张三');
      expect(review?.resolved_at).toBe('2026-12-10T09:00:00.000Z');
      expect(review?.resolution).toBe('manual');

      const edges = ledger.listAttributionsByBusinessKey('JS20261209000077');
      expect(edges.map((edge) => edge.event_fp)).toEqual([AMBIGUOUS_FP]);
      expect(edges[0]?.verdict).toBe('settled');
    });

    it('人工选定后事件状态与归属链一致', async () => {
      const { ledger, store } = await openTempStore();
      const event = makeEvent();
      store.record({
        event,
        verdict: 'ambiguous',
        reason: '一行里出现两笔业务单号',
        reason_code: ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY,
      });
      store.recordDisambiguation(disambiguateEvent(event, gatewayCandidates(event)));

      store.applyManualSelection({
        event_fp: AMBIGUOUS_FP,
        business_key: 'JY20261209000391',
        selected_by: '值班工程师李四',
      });

      const chain = store.lookupByEventFp(AMBIGUOUS_FP);
      expect(chain?.verdict).toBe('settled');
      expect(chain?.business_keys).toEqual(['JY20261209000391']);
      expect(chain?.reason).toContain('人工判读选定业务单号 JY20261209000391');
      expect(chain?.reason).toContain('值班工程师李四');

      // 判读之后不再是歧义：拒判原因码被清掉，候选集合收成选定的那一张。
      const stored = ledger.getEvent(AMBIGUOUS_FP);
      expect(stored?.orphan_reason).toBeUndefined();
      expect(stored?.business_keys).toEqual(['JY20261209000391']);
      expect(ledger.getEventState(AMBIGUOUS_FP)?.verdict).toBe('settled');
    });

    it('选定不在候选集合里的单号被拒', async () => {
      const { ledger, store } = await openTempStore();
      const event = makeEvent();
      store.record({ event, verdict: 'ambiguous', reason: '歧义', reason_code: ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY });
      store.recordDisambiguation(disambiguateEvent(event, gatewayCandidates(event)));

      const outcome = store.applyManualSelection({
        event_fp: AMBIGUOUS_FP,
        business_key: 'JS20261209009999',
        selected_by: '值班工程师张三',
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe('KEY_NOT_IN_CANDIDATES');
      expect(store.lookupByEventFp(AMBIGUOUS_FP)?.verdict).toBe('ambiguous');
    });

    it('没填复核人被拒（判读要留痕）', async () => {
      const { store } = await openTempStore();
      const event = makeEvent();
      store.record({ event, verdict: 'ambiguous', reason: '歧义', reason_code: ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY });
      store.recordDisambiguation(disambiguateEvent(event, gatewayCandidates(event)));

      const outcome = store.applyManualSelection({
        event_fp: AMBIGUOUS_FP,
        business_key: 'JS20261209000077',
        selected_by: '   ',
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe('MISSING_SELECTOR');
    });

    it('同一单号重复判定是幂等的，不重复写', async () => {
      const { ledger, store } = await openTempStore();
      const event = makeEvent();
      store.record({ event, verdict: 'ambiguous', reason: '歧义', reason_code: ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY });
      store.recordDisambiguation(disambiguateEvent(event, gatewayCandidates(event)));

      store.applyManualSelection({ event_fp: AMBIGUOUS_FP, business_key: 'JS20261209000077', selected_by: '张三' });
      const again = store.applyManualSelection({ event_fp: AMBIGUOUS_FP, business_key: 'JS20261209000077', selected_by: '李四' });

      expect(again.ok).toBe(true);
      expect(again.idempotent).toBe(true);
      expect(ledger.listAttributionsByBusinessKey('JS20261209000077')).toHaveLength(1);
      // 先到者赢：复核人不会被后一次改写。
      expect(ledger.getDisambiguationReview(AMBIGUOUS_FP)?.resolved_by).toBe('张三');
    });

    it('已判定到别的单号时不允许覆盖他人结论', async () => {
      const { store } = await openTempStore();
      const event = makeEvent();
      store.record({ event, verdict: 'ambiguous', reason: '歧义', reason_code: ORPHAN_REASONS.AMBIGUOUS_BUSINESS_KEY });
      store.recordDisambiguation(disambiguateEvent(event, gatewayCandidates(event)));

      store.applyManualSelection({ event_fp: AMBIGUOUS_FP, business_key: 'JS20261209000077', selected_by: '张三' });
      const outcome = store.applyManualSelection({
        event_fp: AMBIGUOUS_FP,
        business_key: 'JY20261209000391',
        selected_by: '李四',
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe('ALREADY_SETTLED');
      expect(store.lookupByEventFp(AMBIGUOUS_FP)?.business_keys).toEqual(['JS20261209000077']);
    });

    it('没有消解记录的事件不能人工指定归属', () => {
      const decision = decideManualSelection({
        review_exists: false,
        review_candidates: [],
        current_verdict: 'ambiguous',
        current_business_key: undefined,
        business_key: 'JS20261209000077',
        selected_by: '张三',
      });
      expect(decision.ok).toBe(false);
      expect(decision.code).toBe('NO_REVIEW');
    });

    it('非歧义事件不能人工指定归属', () => {
      const decision = decideManualSelection({
        review_exists: true,
        review_candidates: [{ business_key: 'JS20261209000077', score: 0.8, excluded: false, evidence_locator: LOCATOR, evidence_snippet: '', reasons: [] }],
        current_verdict: 'orphan',
        current_business_key: undefined,
        business_key: 'JS20261209000077',
        selected_by: '张三',
      });
      expect(decision.ok).toBe(false);
      expect(decision.code).toBe('NOT_AMBIGUOUS');
    });
  });
});
