import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildVerdictPrompt,
  PROMPT_VERSION,
  VERDICT_SYSTEM_PROMPT,
} from '../src/core/model/prompts.ts';
import { ModelGateway } from '../src/core/model/gateway.ts';
import {
  buildCrossSourcePrompt,
  CROSS_SOURCE_PROMPT_VERSION,
  CROSS_SOURCE_REQUIREMENT_LINES,
  CROSS_SOURCE_SLOTS,
  CrossSourceInputError,
  DEFAULT_SOURCE_NAMES,
  findEvidence,
  type CrossSourceGroup,
} from '../src/core/model/prompts/cross-source.ts';
import { assignEvidenceIds } from '../src/core/model/prompt-evidence.ts';

/**
 * 跨源拼接提示模板的边界用例（归因判定内核 M2 · 任务 18）。
 *
 * 任务书要求的四组覆盖：
 * ① 三段拼接结构完整；② 证据编号连续；③ 模板版本号存在；④ 无临床措辞。
 *
 * 另加：三条禁止逐条落到提示原文、源不可用不编造证据、源不齐当场报错、
 * 证据来源混用当场报错、跨源版式与平铺版式的输出契约不漂移、
 * 校验反馈回灌在跨源版式里也在。
 */

/** 判定分类枚举（两版模板共用，schema.ts 也按这一套校验）。 */
const VERDICT_ENUM = 'settled | queued | needs_resend | orphan | reject';

/** 临床措辞黑名单：提示里出现这些词，只允许出现在「禁止……」的行里。 */
const CLINICAL_WORDS = ['诊断', '治疗', '用药', '处方', '临床', '病情'];

/** 三类源的标准样例。 */
function makeSources(): CrossSourceGroup[] {
  return [
    {
      slot: 'A',
      name: DEFAULT_SOURCE_NAMES.A,
      evidence: [
        {
          source: '网关失败日志',
          locator: 'tests/samples/gateway/gateway-2026-12-09.log:2',
          text: '2026-12-09 03:14:22 ERROR iface=IF_SETTLE_UPLOAD biz=JS20261209000042 ORA-12541',
        },
        {
          source: '网关失败日志',
          locator: 'tests/samples/gateway/gateway-2026-12-09.log:8',
          text: 'Caused by: java.sql.SQLRecoverableException: IO Error: The connection was closed',
        },
      ],
    },
    {
      slot: 'B',
      name: DEFAULT_SOURCE_NAMES.B,
      evidence: [
        {
          source: 'HIS 只读视图',
          locator: 'v_biz_order:JS20261209000042',
          text: '业务单号 JS20261209000042 状态=待提交 科室=收费处 更新于 2026-12-09 03:20:11',
        },
      ],
    },
    {
      slot: 'C',
      name: DEFAULT_SOURCE_NAMES.C,
      evidence: [
        {
          source: '院内工单历史',
          locator: 'ITSM#20261208-0071',
          text: '结算清单上传接口夜间批量失败，已手工补传两笔，请接口组确认剩余单据。',
        },
      ],
    },
  ];
}

/** 一份完整的跨源输入。 */
function makeInput() {
  return {
    interface_code: 'IF_SETTLE_UPLOAD',
    error_code: 'ORA-12541',
    request_serial: 'REQ20261209000123',
    occurred_at: '2026-12-09T03:14:22.000Z',
    event_fp: '0b8d322e0fa8fe17',
    candidate_business_keys: ['JS20261209000042'],
    sources: makeSources(),
    dictionary: [{ name: '错误码语义', items: ['ORA-12541 → DB-UNREACHABLE（目标库不可达）'] }],
  };
}

/**
 * 把提示拆成「指令行」与「证据正文行」。
 *
 * 证据正文是**数据**，不是指令 —— 数据里出现「诊断」不算提示在要诊断。
 * 证据行的形态：`E3 | 来源：… | 定位：…` 与其下一行缩进正文。
 */
function splitInstructionLines(prompt: string): string[] {
  return prompt
    .split('\n')
    .filter((line) => line.trim() !== '')
    .filter((line) => !/^E\d+\s*\|/.test(line))
    .filter((line) => !/^\s{2,}\S/.test(line));
}

describe('跨源拼接提示模板（任务 18）', () => {
  it('三段拼接结构完整：事件 / 候选业务单据 / 源A / 源B / 源C / 已知字典 齐备', () => {
    const built = buildCrossSourcePrompt(makeInput());
    const user = built.user;

    // 六段标题各出现一次，顺序固定。
    expect(user).toContain('【事件】');
    expect(user).toContain('【候选业务单据】');
    expect(user).toContain('【源A · 网关失败日志】');
    expect(user).toContain('【源B · HIS 只读视图】');
    expect(user).toContain('【源C · 院内工单历史】');
    expect(user).toContain('【已知字典】');
    expect(user).toContain('【回答要求】');

    expect(user.indexOf('【事件】')).toBeLessThan(user.indexOf('【候选业务单据】'));
    expect(user.indexOf('【候选业务单据】')).toBeLessThan(user.indexOf('【源A'));
    expect(user.indexOf('【源A')).toBeLessThan(user.indexOf('【源B'));
    expect(user.indexOf('【源B')).toBeLessThan(user.indexOf('【源C'));
    expect(user.indexOf('【源C')).toBeLessThan(user.indexOf('【已知字典】'));

    // 事件段把接口编码、错误码、流水号、时间、指纹都带上了。
    expect(built.sections.event).toContain('接口编码：IF_SETTLE_UPLOAD');
    expect(built.sections.event).toContain('错误码：ORA-12541');
    expect(built.sections.event).toContain('请求流水号：REQ20261209000123');
    expect(built.sections.event).toContain('发生时间：2026-12-09T03:14:22.000Z');
    expect(built.sections.event).toContain('事件指纹：0b8d322e0fa8fe17');

    // 候选段列出候选单据；字典段带上本院口径。
    expect(built.sections.candidates).toContain('JS20261209000042');
    expect(built.sections.dictionary).toContain('ORA-12541 → DB-UNREACHABLE');

    // 三段源各自带自己的证据与定位串。
    const [sourceA, sourceB, sourceC] = built.sections.sources;
    expect(sourceA?.header).toBe('【源A · 网关失败日志】');
    expect(sourceA?.body).toContain('gateway-2026-12-09.log:2');
    expect(sourceA?.body).toContain('gateway-2026-12-09.log:8');
    expect(sourceB?.body).toContain('v_biz_order:JS20261209000042');
    expect(sourceC?.body).toContain('ITSM#20261208-0071');
  });

  it('证据编号连续：跨源不断号、不重号，编号 → 定位串可回查', () => {
    const built = buildCrossSourcePrompt(makeInput());

    // 三类源共 4 条证据 ⇒ 编号必须是 E1..E4，且严格递增。
    expect(built.evidence).toHaveLength(4);
    expect(built.evidence.map((item) => item.id)).toEqual(['E1', 'E2', 'E3', 'E4']);
    expect(built.evidence.map((item) => Number(item.id.slice(1)))).toEqual([1, 2, 3, 4]);

    // 编号 → 定位串一一对应：点回原始行靠的就是这张表。
    expect(findEvidence(built, 'E1')?.locator).toBe('tests/samples/gateway/gateway-2026-12-09.log:2');
    expect(findEvidence(built, 'E3')?.locator).toBe('v_biz_order:JS20261209000042');
    expect(findEvidence(built, 'E4')?.locator).toBe('ITSM#20261208-0071');

    // 模型引用一个不存在的编号 ⇒ 回查不到（守门环节据此拒判）。
    expect(findEvidence(built, 'E9')).toBeUndefined();
    expect(findEvidence(built, '')).toBeUndefined();
    expect(findEvidence(built, '  E1  ')).toBeDefined();

    // 编号只有一处实现：平铺版与跨源版共用同一套编号函数。
    const flat = assignEvidenceIds([
      { source: '网关失败日志', locator: 'a.log:1', text: 'x' },
      { source: 'HIS 只读视图', locator: 'v:2', text: 'y' },
    ]);
    expect(flat.map((item) => item.id)).toEqual(['E1', 'E2']);
  });

  it('模板版本号存在：常量格式固定，拼好的提示带上版本号', () => {
    expect(CROSS_SOURCE_PROMPT_VERSION).toMatch(/^cross-source\/\d{4}-\d{2}-\d{2}\.v\d+$/);

    const built = buildCrossSourcePrompt(makeInput());
    expect(built.prompt_version).toBe(CROSS_SOURCE_PROMPT_VERSION);

    // 两版模板各带各的版本号（不是同一个常量）。
    expect(PROMPT_VERSION).toMatch(/^attribution-verdict\/\d{4}-\d{2}-\d{2}\.v\d+$/);
    expect(CROSS_SOURCE_PROMPT_VERSION).not.toBe(PROMPT_VERSION);
  });

  it('无临床措辞：临床词只允许出现在「禁止……」的行里', () => {
    const built = buildCrossSourcePrompt(makeInput());

    for (const line of splitInstructionLines(built.system)) {
      const hit = CLINICAL_WORDS.some((word) => line.includes(word));
      if (hit) expect(line).toContain('禁止');
    }

    for (const line of splitInstructionLines(built.user)) {
      const hit = CLINICAL_WORDS.some((word) => line.includes(word));
      if (hit) expect(line).toContain('禁止');
    }

    // 提示里也不得出现「请给出诊断 / 建议用药 / 处方建议 / 临床建议」这类索求。
    const whole = `${built.system}\n${built.user}`;
    expect(whole).not.toMatch(/请给出诊断|建议用药|处方建议|临床建议|给出治疗方案/);
  });

  it('三条禁止逐条落到提示原文：临床建议 / 无关业务单号 / 编造日志行号', () => {
    const built = buildCrossSourcePrompt(makeInput());
    const system = built.system;

    // ① 禁止诊断与治疗建议。
    expect(system).toContain('禁止给出诊断、治疗、用药、处方方面的判断或建议');
    // ② 禁止输出与三段证据无关的业务单号。
    expect(system).toContain('禁止输出与三段证据无关的业务单号');
    expect(system).toContain('该单号必须在至少一段证据里出现过');
    // ③ 禁止编造日志行号。
    expect(system).toContain('禁止编造日志行号、证据编号或定位串');
    expect(system).toContain('证据编号只能引用本次列出的编号');

    // 用户提示里也留一份精简口径（防止模型只看用户消息）。
    const requirementText = CROSS_SOURCE_REQUIREMENT_LINES.join('\n');
    expect(requirementText).toContain('禁止编造日志行号与证据编号');
    expect(requirementText).toContain('禁止给出与三段证据无关的业务单号');
    expect(requirementText).toContain('禁止给出诊断、治疗、用药、处方方面的判断');
    expect(built.sections.requirements).toContain('【回答要求】');
  });

  it('源不可用：该段写明原因，不编造证据，编号不占位', () => {
    const sources = makeSources();
    const withDown = sources.map((group) =>
      group.slot === 'B'
        ? { ...group, evidence: [], unavailable: true, unavailable_reason: 'HIS 只读视图连接超时' }
        : group,
    );
    const built = buildCrossSourcePrompt({ ...makeInput(), sources: withDown });

    const sourceB = built.sections.sources.find((section) => section.slot === 'B');
    expect(sourceB?.body).toContain('该源本次不可用：HIS 只读视图连接超时');
    expect(sourceB?.body).not.toMatch(/E\d+/);

    // 源B 的证据没了 ⇒ 编号不占位：源C 的第一条证据仍是 E3。
    expect(built.evidence.map((item) => item.id)).toEqual(['E1', 'E2', 'E3']);
    expect(findEvidence(built, 'E3')?.locator).toBe('ITSM#20261208-0071');
  });

  it('三类源不齐 / 重复，当场报错（不静默拼出残缺的提示）', () => {
    const sources = makeSources();

    // 少一段。
    expect(() =>
      buildCrossSourcePrompt({
        ...makeInput(),
        sources: sources.filter((group) => group.slot !== 'C'),
      }),
    ).toThrow(CrossSourceInputError);

    // 同一槽位出现两次。
    expect(() =>
      buildCrossSourcePrompt({
        ...makeInput(),
        sources: [...sources, { slot: 'A', name: '网关失败日志', evidence: [] }],
      }),
    ).toThrow(CrossSourceInputError);

    // 报错信息要说清缺哪一段。
    let caught: unknown;
    try {
      buildCrossSourcePrompt({
        ...makeInput(),
        sources: sources.filter((group) => group.slot !== 'B'),
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).message).toContain('B');
    expect((caught as Error).message).toContain('unavailable');
  });

  it('跨源版式与平铺版式的输出契约不漂移：字段名与判定枚举一致', () => {
    const built = buildCrossSourcePrompt(makeInput());
    const flat = buildVerdictPrompt({
      interface_code: 'IF_SETTLE_UPLOAD',
      occurred_at: '2026-12-09T03:14:22.000Z',
      evidence: [{ source: '网关失败日志', locator: 'a.log:1', text: 'x' }],
    });

    for (const field of ['business_key', 'verdict', 'basis', 'evidence_ref', 'confidence', 'reason']) {
      expect(built.system).toContain(field);
      expect(flat.system).toContain(field);
    }
    expect(built.system).toContain(VERDICT_ENUM);
    expect(flat.system).toContain(VERDICT_ENUM);
    expect(VERDICT_SYSTEM_PROMPT).toContain(VERDICT_ENUM);
  });

  it('给了 sources 就走跨源版式；证据来源混用当场报错', () => {
    const input = makeInput();

    // 不给 sources ⇒ 平铺版。
    const flat = buildVerdictPrompt({
      interface_code: input.interface_code,
      occurred_at: input.occurred_at,
      evidence: [{ source: '网关失败日志', locator: 'a.log:1', text: 'x' }],
    });
    expect(flat.prompt_version).toBe(PROMPT_VERSION);
    expect(flat.user).toContain('【证据】');

    // 给了 sources ⇒ 跨源版。
    const cross = buildVerdictPrompt(input);
    expect(cross.prompt_version).toBe(CROSS_SOURCE_PROMPT_VERSION);
    expect(cross.user).toContain('【源A');
    expect(cross.user).not.toContain('【证据】');

    // 两处都给了 ⇒ 当场报错，不静默挑一份。
    expect(() => buildVerdictPrompt({ ...input, evidence: [{ source: 'x', locator: 'y:1', text: 'z' }] })).toThrow(
      CrossSourceInputError,
    );
  });

  it('重试路径的校验反馈回灌在跨源版式里也在', () => {
    const built = buildCrossSourcePrompt({
      ...makeInput(),
      validation_feedback: ['verdicts[0].confidence：置信度 1.7 越界：必须在 0 与 1 之间'],
    });

    expect(built.user).toContain('【上一轮输出的校验反馈】');
    expect(built.sections.feedback).toContain('置信度 1.7 越界');
    expect(built.prompt_version).toBe(CROSS_SOURCE_PROMPT_VERSION);
  });

  it('源槽位固定为 A / B / C 三段，源名缺失时用本院默认名', () => {
    expect(CROSS_SOURCE_SLOTS).toEqual(['A', 'B', 'C']);
    expect(DEFAULT_SOURCE_NAMES).toEqual({
      A: '网关失败日志',
      B: 'HIS 只读视图',
      C: '院内工单历史',
    });

    const sources = makeSources().map((group) => ({ ...group, name: '  ' }));
    const built = buildCrossSourcePrompt({ ...makeInput(), sources });
    expect(built.sections.sources.map((section) => section.header)).toEqual([
      '【源A · 网关失败日志】',
      '【源B · HIS 只读视图】',
      '【源C · 院内工单历史】',
    ]);
  });

  it('端到端：跨源版式真的出站（三段 + 编号进请求体），审计记跨源版本号', async () => {
    // 本地协议替身只在测试数据层：产品代码里没有任何指向它的开关或地址。
    const requests: string[] = [];
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        requests.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    verdicts: [
                      {
                        business_key: 'JS20261209000042',
                        verdict: 'needs_resend',
                        basis: ['E1', 'E3'],
                        evidence_ref: 'E1',
                        confidence: 0.8,
                        reason: '目标库不可达，单据尚未落地',
                      },
                    ],
                  }),
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const gateway = new ModelGateway({
        base_url: `http://127.0.0.1:${port}/v1`,
        api_key: 'test-key-not-a-real-credential',
        model: 'stub-model',
        timeout_ms: 5_000,
        max_tokens: 2048,
      });

      const outcome = await gateway.complete(makeInput());

      // 一次出站成功，拿到合规结论。
      expect(outcome.status).toBe('ok');
      expect(requests).toHaveLength(1);
      expect(outcome.verdicts[0]?.business_key).toBe('JS20261209000042');

      // 请求体里确实是跨源版式：三段标题 + 编号 + 定位串都在。
      const body = JSON.parse(requests[0] ?? '{}') as Record<string, any>;
      const userPrompt = body['messages'][1].content as string;
      expect(userPrompt).toContain('【源A · 网关失败日志】');
      expect(userPrompt).toContain('【源B · HIS 只读视图】');
      expect(userPrompt).toContain('【源C · 院内工单历史】');
      expect(userPrompt).toContain('E1 | 来源：网关失败日志');
      expect(userPrompt).toContain('E3 | 来源：HIS 只读视图');
      expect(userPrompt).toContain('E4 | 来源：院内工单历史');
      expect(userPrompt).toContain('v_biz_order:JS20261209000042');

      // 审计记的是跨源版式版本号（事后能查到「这条结论是哪一版版式出的」）。
      expect(outcome.audit.prompt_version).toBe(CROSS_SOURCE_PROMPT_VERSION);
      expect(outcome.audit.degraded).toBe(false);
      expect(outcome.audit.item_count).toBe(1);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
