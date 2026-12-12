import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  buildHistorySamples,
  categoriesForScope,
  diceSimilarity,
  ERROR_CATEGORIES,
  errorSimilarity,
  findSimilarSamples,
  lookupErrorCategory,
  semanticCodeDomain,
  ZERO_SHOT_REASONS,
  ZeroShotClassifier,
  type HistoricalErrorSample,
  type ZeroShotOutcome,
} from '../src/core/attribution/zero-shot.ts';
import { InterfaceRegistry } from '../src/core/fingerprint/interface-registry.ts';
import {
  ERROR_CODE_SEMANTIC_MAP,
  isSemanticCode,
  normalizeErrorCode,
} from '../src/core/fingerprint/normalize.ts';
import { ModelGateway } from '../src/core/model/gateway.ts';
import { Ledger, openLedger } from '../src/ledger/repo.ts';

/**
 * 未知错误码零样本归类的测试（核心差异化模块 M2 · 任务 22）。
 *
 * ── 测的是什么 ──────────────────────────────────────────────────────────
 *
 * 字典外的错误码每天都在冒。本模块要把「查字典查不到」这件事变成
 * **一条可核对的链路**：接口目录给语义范围 → 历史相似错误给候选集 →
 * 模型在候选集内归类。三步各有各的闸门：
 *
 * 1. **字典内走短路**：已有类别就不检索、不调模型（省一次调用，也省一次出错机会）；
 * 2. **相似样本不足 ⇒ 转人工**：不硬归类，**连模型都不调**；
 * 3. **模型越界 ⇒ 拒答转人工**：类别不在候选集内、引用的样本编号不存在，
 *    一律不采信。
 *
 * 另外两条不可动的纪律：
 *
 * 4. **产出是建议**：未经人工确认，错误码字典**不被改写**，
 *    连事件指纹材料都不能变（否则历史事件对不上）；
 * 5. **沉淀可追溯**：人工确认写回候选字典，带来源与确认人。
 */

const UNKNOWN_CODE = 'ORA-20001';
const UNKNOWN_TEXT = '目标库连接被拒，请检查监听器与防火墙';
const REGISTRY_FILE = new URL('../config/interface-registry.json', import.meta.url).pathname;

/** 一条历史相似错误样本。 */
function sample(overrides: Partial<HistoricalErrorSample> = {}): HistoricalErrorSample {
  return {
    code: 'DB-UNREACHABLE',
    category: 'DB-UNREACHABLE',
    interface_code: 'IF_SETTLE_UPLOAD',
    text: '目标库连接被拒，请检查监听器',
    locator: 'tests/samples/gateway/gateway-2026-12-09.log:2',
    occurred_at: '2026-12-09T03:14:22.000Z',
    ...overrides,
  };
}

/** 三条历史样本：两条同族、一条异族。 */
function historySamples(): HistoricalErrorSample[] {
  return [
    sample(),
    sample({
      locator: 'tests/samples/gateway/gateway-2026-12-09.log:8',
      text: '目标库连接被拒：监听器未启动',
    }),
    sample({
      code: 'HTTP-SERVER-ERROR',
      category: 'HTTP-SERVER-ERROR',
      locator: 'tests/samples/gateway/gateway-2026-12-10.log:31',
      text: '对端返回 503，服务暂不可用',
    }),
  ];
}

/** 起一个本地协议替身，返回给定的模型正文。 */
async function startStub(
  content: string,
  status = 200,
): Promise<{ server: Server; port: number; requests: string[] }> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, port, requests };
}

/** 造一个只做「本产品这一件事」的网关。 */
function gatewayFor(port: number): ModelGateway {
  return new ModelGateway({
    base_url: `http://127.0.0.1:${port}/v1`,
    api_key: 'test-key-not-a-real-credential',
    model: 'stub-model',
    timeout_ms: 5_000,
    max_tokens: 2048,
  });
}

/** 关掉本地协议替身。 */
async function closeStub(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('未知错误码零样本归类 · 分类字典', () => {
  it('候选类别表覆盖语义码表的全部值域，不另起一套分类', () => {
    const domain = semanticCodeDomain();
    const covered = new Set(ERROR_CATEGORIES.map((category) => category.code));
    for (const code of domain) {
      expect(covered.has(code)).toBe(true);
    }
    // 类别表不得比语义码表多出「无处安放」的类别
    for (const category of ERROR_CATEGORIES) {
      expect(domain).toContain(category.code);
    }
  });

  it('按语义范围收窄候选；范围收窄不了时退回全集', () => {
    const printing = categoriesForScope('打印');
    expect(printing.narrowed).toBe(true);
    expect(printing.categories.map((c) => c.code)).toContain('DEVICE-OFFLINE');
    expect(printing.categories.map((c) => c.code)).not.toContain('DB-OBJECT-MISSING');

    const unknownScope = categoriesForScope(undefined);
    expect(unknownScope.narrowed).toBe(false);
    expect(unknownScope.categories.length).toBe(ERROR_CATEGORIES.length);

    const unmatched = categoriesForScope('不存在的范围');
    expect(unmatched.narrowed).toBe(false);
    expect(unmatched.categories.length).toBe(ERROR_CATEGORIES.length);
  });

  it('每个类别都有中文名、说明与适用范围', () => {
    for (const category of ERROR_CATEGORIES) {
      expect(category.label.length).toBeGreaterThan(0);
      expect(category.description.length).toBeGreaterThan(0);
      expect(Array.isArray(category.scopes)).toBe(true);
      expect(lookupErrorCategory(category.code)?.code).toBe(category.code);
    }
    expect(lookupErrorCategory('NOT-A-CATEGORY')).toBeUndefined();
  });
});

describe('未知错误码零样本归类 · 相似度', () => {
  it('相同文本相似度为 1，无关文本明显更低', () => {
    expect(diceSimilarity('目标库连接被拒', '目标库连接被拒')).toBe(1);
    expect(diceSimilarity('目标库连接被拒', '目标库连接被拒')).toBeGreaterThan(
      diceSimilarity('目标库连接被拒', '自助机缺纸，请补充打印纸'),
    );
  });

  it('语序变化不至于判成不像（用二元组而非编辑距离）', () => {
    expect(diceSimilarity('连接被拒', '被拒连接')).toBeGreaterThan(0.5);
  });

  it('错误码与正文加权，正文占大头', () => {
    const same = errorSimilarity('ORA-20001', '目标库连接被拒', 'ORA-20001', '目标库连接被拒');
    const codeOnly = errorSimilarity('ORA-20001', '完全不同的说法', 'ORA-20001', '目标库连接被拒');
    expect(same).toBeGreaterThan(codeOnly);
    expect(codeOnly).toBeLessThan(1);
  });

  it('检索只保留过门槛的样本，按相似度降序并编号', () => {
    const found = findSimilarSamples('ORA-20001', UNKNOWN_TEXT, historySamples(), {
      min_score: 0.3,
      max_samples: 5,
    });
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]?.id).toBe('S1');
    expect(found[0]?.score).toBeGreaterThanOrEqual(found[found.length - 1]?.score ?? 0);
    for (const item of found) {
      expect(item.locator).toContain(':');
    }
  });

  it('历史样本只收字典内的码或人工确认过的码', () => {
    const samples = buildHistorySamples(
      [
        {
          event_fp: 'e1',
          interface_code: 'IF_SETTLE_UPLOAD',
          error_code: 'ORA-12541',
          occurred_at: '2026-12-09T03:14:22.000Z',
        },
        {
          event_fp: 'e2',
          interface_code: 'IF_SETTLE_UPLOAD',
          error_code: 'ORA-20001',
          occurred_at: '2026-12-09T03:15:22.000Z',
        },
      ],
      [
        { event_fp: 'e1', locator: 'a.log:2', snippet: '目标库连接被拒' },
        { event_fp: 'e2', locator: 'a.log:3', snippet: '未知码的日志' },
      ],
    );
    expect(samples).toHaveLength(1);
    expect(samples[0]?.code).toBe('DB-UNREACHABLE');
    expect(samples[0]?.category).toBe('DB-UNREACHABLE');
  });
});

describe('未知错误码零样本归类 · 分类器', () => {
  it('字典内的码走短路：不检索相似样本、不调模型', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const classifier = new ZeroShotClassifier({ registry });
    const outcome = await classifier.classify(
      { code: 'ORA-12541', interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
      historySamples(),
    );
    expect(outcome.status).toBe('known');
    expect(outcome.category).toBe('DB-UNREACHABLE');
    expect(outcome.similar_samples).toHaveLength(0);
    expect(outcome.category_source).toBe('dictionary');
    expect(outcome.suggestion).toBe(true);
  });

  it('相似样本不足 ⇒ 转人工，且不调模型', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const stub = await startStub(JSON.stringify({ classification: { category: 'DB-UNREACHABLE', confidence: 0.9, reason: 'x', evidence_refs: ['S1'] } }));
    try {
      const classifier = new ZeroShotClassifier({ registry, gateway: gatewayFor(stub.port) });
      const outcome = await classifier.classify(
        { code: UNKNOWN_CODE, interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
        [sample()],
      );
      expect(outcome.status).toBe('needs_manual');
      expect(outcome.manual_reason).toBe(ZERO_SHOT_REASONS.INSUFFICIENT_SIMILAR_SAMPLES);
      expect(outcome.category).toBeUndefined();
      // 相似样本不足 ⇒ 连模型都不该调
      expect(stub.requests).toHaveLength(0);
    } finally {
      await closeStub(stub.server);
    }
  });

  it('字典外的码给出带引用的建议：类别、相似样本与定位串齐备', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const stub = await startStub(
      JSON.stringify({
        classification: {
          category: 'DB-UNREACHABLE',
          confidence: 0.82,
          reason: '与历史样本同族：目标库连接被拒',
          evidence_refs: ['S1', 'S2'],
        },
      }),
    );
    try {
      const classifier = new ZeroShotClassifier({ registry, gateway: gatewayFor(stub.port) });
      const outcome = await classifier.classify(
        { code: UNKNOWN_CODE, interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
        historySamples(),
      );
      expect(outcome.status).toBe('suggested');
      expect(outcome.category).toBe('DB-UNREACHABLE');
      expect(outcome.confidence).toBe(0.82);
      expect(outcome.evidence_refs).toEqual(['S1', 'S2']);
      expect(outcome.suggestion).toBe(true);
      expect(outcome.confirmed).toBe(false);
      expect(outcome.category_source).toBe('model_suggestion');
      // 相似样本带定位串，可点回原始日志行
      expect(outcome.similar_samples.length).toBeGreaterThan(0);
      for (const item of outcome.similar_samples) {
        expect(item.locator).toContain(':');
      }
      // 出站报文里带候选集合与样本编号
      const body = stub.requests[0] ?? '';
      expect(body).toContain('【候选类别】');
      expect(body).toContain('【相似样本】');
      expect(body).toContain('DB-UNREACHABLE');
      expect(body).toContain('S1');
    } finally {
      await closeStub(stub.server);
    }
  });

  it('模型给的类别不在候选集合内 ⇒ 拒答转人工', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const stub = await startStub(
      JSON.stringify({
        classification: {
          category: 'DEVICE-OFFLINE',
          confidence: 0.9,
          reason: '自造了一个类别',
          evidence_refs: ['S1'],
        },
      }),
    );
    try {
      const classifier = new ZeroShotClassifier({ registry, gateway: gatewayFor(stub.port) });
      const outcome = await classifier.classify(
        { code: UNKNOWN_CODE, interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
        historySamples(),
      );
      expect(outcome.status).toBe('needs_manual');
      expect(outcome.manual_reason).toBe(ZERO_SHOT_REASONS.CATEGORY_OUT_OF_RANGE);
      expect(outcome.category).toBeUndefined();
    } finally {
      await closeStub(stub.server);
    }
  });

  it('模型引用了不存在的样本编号 ⇒ 拒答转人工', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const stub = await startStub(
      JSON.stringify({
        classification: {
          category: 'DB-UNREACHABLE',
          confidence: 0.9,
          reason: '引用了不存在的编号',
          evidence_refs: ['S9'],
        },
      }),
    );
    try {
      const classifier = new ZeroShotClassifier({ registry, gateway: gatewayFor(stub.port) });
      const outcome = await classifier.classify(
        { code: UNKNOWN_CODE, interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
        historySamples(),
      );
      expect(outcome.status).toBe('needs_manual');
      expect(outcome.manual_reason).toBe(ZERO_SHOT_REASONS.EVIDENCE_REF_UNKNOWN);
    } finally {
      await closeStub(stub.server);
    }
  });

  it('模型明说判不出来 ⇒ 转人工，不硬归类', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const stub = await startStub(
      JSON.stringify({
        classification: {
          category: 'undecided',
          confidence: 0.1,
          reason: '现有候选都对不上',
          evidence_refs: ['S1'],
        },
      }),
    );
    try {
      const classifier = new ZeroShotClassifier({ registry, gateway: gatewayFor(stub.port) });
      const outcome = await classifier.classify(
        { code: UNKNOWN_CODE, interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
        historySamples(),
      );
      expect(outcome.status).toBe('needs_manual');
      expect(outcome.manual_reason).toBe(ZERO_SHOT_REASONS.MODEL_UNDECIDED);
    } finally {
      await closeStub(stub.server);
    }
  });

  it('模型不可达 ⇒ 转人工，不硬归类', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const stub = await startStub('{"oops":1}', 500);
    try {
      const classifier = new ZeroShotClassifier({ registry, gateway: gatewayFor(stub.port) });
      const outcome = await classifier.classify(
        { code: UNKNOWN_CODE, interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
        historySamples(),
      );
      expect(outcome.status).toBe('needs_manual');
      expect(outcome.manual_reason).toBe(ZERO_SHOT_REASONS.MODEL_UNAVAILABLE);
      expect(outcome.degrade_reason).toBe('MODEL_SERVER_ERROR');
    } finally {
      await closeStub(stub.server);
    }
  });

  it('没配模型端点 ⇒ 转人工（凭据位缺失就明说缺）', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const classifier = new ZeroShotClassifier({ registry });
    const outcome = await classifier.classify(
      { code: UNKNOWN_CODE, interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
      historySamples(),
    );
    expect(outcome.status).toBe('needs_manual');
    expect(outcome.manual_reason).toBe(ZERO_SHOT_REASONS.MODEL_NOT_CONFIGURED);
  });

  it('接口未登记 ⇒ 候选不按范围收窄，但接口照常标 unknown', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const stub = await startStub(
      JSON.stringify({
        classification: {
          category: 'DB-UNREACHABLE',
          confidence: 0.7,
          reason: '同族',
          evidence_refs: ['S1'],
        },
      }),
    );
    try {
      const classifier = new ZeroShotClassifier({ registry, gateway: gatewayFor(stub.port) });
      const outcome = await classifier.classify(
        { code: UNKNOWN_CODE, interface_code: 'IF_EXTERNAL_VENDOR_941', text: UNKNOWN_TEXT },
        historySamples(),
      );
      expect(outcome.interface_known).toBe(false);
      expect(outcome.scope).toBeUndefined();
      expect(outcome.scope_narrowed).toBe(false);
      expect(outcome.status).toBe('suggested');
    } finally {
      await closeStub(stub.server);
    }
  });

  it('已登记接口按语义范围收窄候选集合', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const classifier = new ZeroShotClassifier({ registry });
    const outcome = await classifier.classify(
      { code: UNKNOWN_CODE, interface_code: 'IF_MIS_PRINT', text: UNKNOWN_TEXT },
      historySamples(),
    );
    expect(outcome.scope).toBe('打印');
    expect(outcome.scope_narrowed).toBe(true);
    // 打印范围的候选里不该出现「数据库对象缺失」
    expect(outcome.candidate_categories.map((c) => c.code)).not.toContain('DB-OBJECT-MISSING');
  });

  it('人工确认过的码走短路（沉淀生效），标 confirmed', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const confirmed = new Map([[normalizeErrorCode(UNKNOWN_CODE), 'DB-UNREACHABLE']]);
    const classifier = new ZeroShotClassifier({ registry, confirmed });
    const outcome = await classifier.classify(
      { code: UNKNOWN_CODE, interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
      historySamples(),
    );
    expect(outcome.status).toBe('known');
    expect(outcome.category).toBe('DB-UNREACHABLE');
    expect(outcome.confirmed).toBe(true);
    expect(outcome.category_source).toBe('confirmed_candidate');
  });
});

describe('未知错误码零样本归类 · 沉淀不改写错误码字典', () => {
  it('确认写回候选字典后，归一表与事件指纹材料一字不变', async () => {
    const before = JSON.stringify(ERROR_CODE_SEMANTIC_MAP);
    const normalizedBefore = normalizeErrorCode(UNKNOWN_CODE);

    // 模拟「人工确认写回候选字典」这一步（候选字典在台账里，见 test_ledger 的对应用例）
    const confirmed = new Map([[normalizedBefore, 'DB-UNREACHABLE']]);
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const classifier = new ZeroShotClassifier({ registry, confirmed });
    const outcome = await classifier.classify(
      { code: UNKNOWN_CODE, interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
      historySamples(),
    );
    expect(outcome.status).toBe('known');

    // 归一表一字未改；该码仍不在语义码表的值域里
    expect(JSON.stringify(ERROR_CODE_SEMANTIC_MAP)).toBe(before);
    expect(normalizeErrorCode(UNKNOWN_CODE)).toBe(normalizedBefore);
    expect(isSemanticCode(normalizeErrorCode(UNKNOWN_CODE))).toBe(false);
  });

  it('确认前的建议不落进归一表 —— 建议永远只是建议', async () => {
    const registry = await InterfaceRegistry.load({ path: REGISTRY_FILE });
    const stub = await startStub(
      JSON.stringify({
        classification: {
          category: 'DB-UNREACHABLE',
          confidence: 0.9,
          reason: '同族',
          evidence_refs: ['S1'],
        },
      }),
    );
    try {
      const classifier = new ZeroShotClassifier({ registry, gateway: gatewayFor(stub.port) });
      const outcome: ZeroShotOutcome = await classifier.classify(
        { code: UNKNOWN_CODE, interface_code: 'IF_SETTLE_UPLOAD', text: UNKNOWN_TEXT },
        historySamples(),
      );
      expect(outcome.status).toBe('suggested');
      expect(outcome.confirmed).toBe(false);
      expect(isSemanticCode(normalizeErrorCode(UNKNOWN_CODE))).toBe(false);
      expect(ERROR_CODE_SEMANTIC_MAP[UNKNOWN_CODE]).toBeUndefined();
    } finally {
      await closeStub(stub.server);
    }
  });
});

describe('未知错误码零样本归类 · 沉淀写回候选字典', () => {
  /** 开一个临时台账。 */
  async function openTempLedger(): Promise<{ ledger: Ledger; path: string }> {
    const dir = mkdtempSync(join(tmpdir(), 'ifa-zeroshot-'));
    const path = join(dir, 'ledger.sqlite');
    const { driver, driverName } = await openLedger(path);
    return { ledger: new Ledger(driver, driverName), path };
  }

  it('建议落台账：状态 suggested，带相似样本与引用，但不参与判定', async () => {
    const { ledger, path } = await openTempLedger();
    try {
      const now = '2026-12-10T10:00:00.000Z';
      ledger.writeErrorCodeCandidate({
        code: 'ORA-20001',
        raw_code: 'ORA-20001',
        interface_code: 'IF_SETTLE_UPLOAD',
        scope: '数据接口',
        category: 'DB-UNREACHABLE',
        status: 'suggested',
        confidence: 0.82,
        reason: '与历史样本同族',
        similar_samples: JSON.stringify([
          { id: 'S1', code: 'DB-UNREACHABLE', category: 'DB-UNREACHABLE', locator: 'a.log:2', score: 0.81 },
        ]),
        evidence_refs: JSON.stringify(['S1']),
        source: 'zero_shot',
        created_at: now,
        updated_at: now,
      });

      const stored = ledger.getErrorCodeCandidate('ORA-20001');
      expect(stored?.status).toBe('suggested');
      expect(stored?.category).toBe('DB-UNREACHABLE');
      expect(stored?.source).toBe('zero_shot');
      expect(stored?.confirmed_by).toBeNull();
      expect(ledger.countErrorCodeCandidates()).toBe(1);
      // 建议不进叠加层（只有人工确认过才算）
      expect(ledger.confirmedCategoryMap().size).toBe(0);
    } finally {
      ledger.close();
      rmSync(join(path, '..'), { recursive: true, force: true });
    }
  });

  it('人工确认写回候选字典：带来源与确认人，确认后进叠加层', async () => {
    const { ledger, path } = await openTempLedger();
    try {
      const at = '2026-12-10T10:05:00.000Z';
      ledger.confirmErrorCodeCandidate('ORA-20001', 'DB-UNREACHABLE', '值班工程师张三', at, '人工确认');

      const stored = ledger.getErrorCodeCandidate('ORA-20001');
      expect(stored?.status).toBe('confirmed');
      expect(stored?.category).toBe('DB-UNREACHABLE');
      expect(stored?.confirmed_by).toBe('值班工程师张三');
      expect(stored?.confirmed_at).toBe(at);
      expect(stored?.source).toBe('manual_confirm');
      expect(ledger.countErrorCodeCandidates('confirmed')).toBe(1);
      expect(ledger.confirmedCategoryMap().get('ORA-20001')).toBe('DB-UNREACHABLE');
    } finally {
      ledger.close();
      rmSync(join(path, '..'), { recursive: true, force: true });
    }
  });

  it('没确认人 ⇒ 拒绝写回（匿名确认等于没确认）', async () => {
    const { ledger, path } = await openTempLedger();
    try {
      expect(() =>
        ledger.confirmErrorCodeCandidate('ORA-20001', 'DB-UNREACHABLE', '  ', '2026-12-10T10:05:00.000Z'),
      ).toThrow(/确认人/);
      expect(ledger.countErrorCodeCandidates()).toBe(0);
    } finally {
      ledger.close();
      rmSync(join(path, '..'), { recursive: true, force: true });
    }
  });

  it('已确认的记录不被后续建议覆盖（人工结论是事实）', async () => {
    const { ledger, path } = await openTempLedger();
    try {
      const at = '2026-12-10T10:05:00.000Z';
      ledger.confirmErrorCodeCandidate('ORA-20001', 'DB-UNREACHABLE', '值班工程师张三', at, '人工确认');
      const now = '2026-12-10T11:00:00.000Z';
      ledger.writeErrorCodeCandidate({
        code: 'ORA-20001',
        raw_code: 'ORA-20001',
        interface_code: 'IF_SETTLE_UPLOAD',
        scope: '数据接口',
        category: 'NET-RESET',
        status: 'suggested',
        confidence: 0.4,
        reason: '机器又跑了一遍',
        similar_samples: '[]',
        evidence_refs: '[]',
        source: 'zero_shot',
        created_at: now,
        updated_at: now,
      });

      const stored = ledger.getErrorCodeCandidate('ORA-20001');
      expect(stored?.status).toBe('confirmed');
      expect(stored?.category).toBe('DB-UNREACHABLE');
      expect(stored?.confirmed_by).toBe('值班工程师张三');
      // 已确认的记录**整行**不被机器建议碰到（归类、确认人、说明都不动）
      expect(stored?.reason).toBe('人工确认');
      expect(stored?.confidence).toBe(1);
      expect(stored?.source).toBe('manual_confirm');
    } finally {
      ledger.close();
      rmSync(join(path, '..'), { recursive: true, force: true });
    }
  });

  it('确认写回候选字典**不改写**错误码归一表 —— 事件指纹材料保持不变', async () => {
    const { ledger, path } = await openTempLedger();
    try {
      const before = JSON.stringify(ERROR_CODE_SEMANTIC_MAP);
      ledger.confirmErrorCodeCandidate(
        'ORA-20001',
        'DB-UNREACHABLE',
        '值班工程师张三',
        '2026-12-10T10:05:00.000Z',
        '人工确认',
      );
      expect(JSON.stringify(ERROR_CODE_SEMANTIC_MAP)).toBe(before);
      expect(normalizeErrorCode('ORA-20001')).toBe('ORA-20001');
      expect(isSemanticCode('ORA-20001')).toBe(false);
    } finally {
      ledger.close();
      rmSync(join(path, '..'), { recursive: true, force: true });
    }
  });
});
