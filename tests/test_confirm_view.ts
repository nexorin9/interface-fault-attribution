import { describe, expect, it } from 'vitest';
import {
  CONFIRM_DECISIONS,
  buildConfirmEntries,
  computeConfirmAvailability,
  splitBusinessKeys,
  toSelectionPayload,
  toggleDecision,
  type ConfirmEntryView,
} from '../src/renderer/confirm-view.ts';

/**
 * 确认并派单面板的视图模型（任务 37）。
 *
 * 本文件锁住的四条纪律：
 *
 * 1. **缺确认人 ⇒ 按钮禁用并说明原因**（不是点了才报错）；
 * 2. **逐条表态**：每条都要「确认」或「排除误报」，缺一条就不许提交；
 * 3. **许可现算**：勾选一变，笔数与可提交性立刻跟着变（不缓存过期许可）；
 * 4. **降级态与已派单一律拦住**：不出可执行动作。
 */

const KEY_A = 'JS20261209000042';
const KEY_B = 'JY20261209000317';

function entries(): ConfirmEntryView[] {
  return buildConfirmEntries(
    `${KEY_A} | ${KEY_B}`,
    'needs_resend',
    '需补发',
    'R1 接口传输失败必须可定位到具体调用并留证',
    'tests/samples/gateway/gateway-2026-12-09.log:2',
  );
}

describe('确认面板 · 业务单号拆分', () => {
  it('多笔业务单号逐条拆开，空位丢掉', () => {
    expect(splitBusinessKeys(`${KEY_A} | ${KEY_B}`)).toEqual([KEY_A, KEY_B]);
    expect(splitBusinessKeys('  ')).toEqual([]);
    expect(splitBusinessKeys(`${KEY_A} |  | ${KEY_B}`)).toEqual([KEY_A, KEY_B]);
  });

  it('条目逐笔带上判定、依据与证据定位串', () => {
    const list = entries();
    expect(list).toHaveLength(2);
    expect(list[0]!.businessKey).toBe(KEY_A);
    expect(list[1]!.businessKey).toBe(KEY_B);
    expect(list[0]!.verdictLabel).toBe('需补发');
    expect(list[0]!.basis).toContain('R1');
    expect(list[0]!.evidenceRef).toContain('gateway-2026-12-09.log:2');
    expect(list[0]!.decision).toBe('');
  });
});

describe('确认面板 · 许可现算', () => {
  it('缺确认人：不可提交并写明原因', () => {
    const result = computeConfirmAvailability({
      entries: entries(),
      decisions: { [KEY_A]: CONFIRM_DECISIONS.CHECKED, [KEY_B]: CONFIRM_DECISIONS.EXCLUDED },
      confirmedBy: '   ',
    });
    expect(result.canSubmit).toBe(false);
    expect(result.reason).toContain('确认人');
  });

  it('一条都没勾：不可提交（不算「已排除」）', () => {
    const result = computeConfirmAvailability({
      entries: entries(),
      decisions: { [KEY_A]: CONFIRM_DECISIONS.EXCLUDED, [KEY_B]: CONFIRM_DECISIONS.EXCLUDED },
      confirmedBy: '值班工程师张三',
    });
    expect(result.canSubmit).toBe(false);
    expect(result.reason).toContain('一条都没勾选');
    expect(result.allowedCount).toBe(0);
    expect(result.excludedCount).toBe(2);
  });

  it('还有条目没表态：不可提交并说清还有几条', () => {
    const result = computeConfirmAvailability({
      entries: entries(),
      decisions: { [KEY_A]: CONFIRM_DECISIONS.CHECKED },
      confirmedBy: '值班工程师张三',
    });
    expect(result.canSubmit).toBe(false);
    expect(result.undecidedCount).toBe(1);
    expect(result.reason).toContain('1 条没表态');
  });

  it('全部表态且有确认人：可提交，笔数按当前勾选现算', () => {
    const result = computeConfirmAvailability({
      entries: entries(),
      decisions: { [KEY_A]: CONFIRM_DECISIONS.CHECKED, [KEY_B]: CONFIRM_DECISIONS.EXCLUDED },
      confirmedBy: '值班工程师张三',
    });
    expect(result.canSubmit).toBe(true);
    expect(result.allowedCount).toBe(1);
    expect(result.excludedCount).toBe(1);
    expect(result.undecidedCount).toBe(0);
    expect(result.reason).toContain('可提交');
  });

  it('勾选一变，笔数与可提交性立刻跟着变（不缓存过期许可）', () => {
    const first = computeConfirmAvailability({
      entries: entries(),
      decisions: { [KEY_A]: CONFIRM_DECISIONS.CHECKED },
      confirmedBy: '值班工程师张三',
    });
    expect(first.canSubmit).toBe(false);

    const second = computeConfirmAvailability({
      entries: entries(),
      decisions: { [KEY_A]: CONFIRM_DECISIONS.CHECKED, [KEY_B]: CONFIRM_DECISIONS.CHECKED },
      confirmedBy: '值班工程师张三',
    });
    expect(second.canSubmit).toBe(true);
    expect(second.allowedCount).toBe(2);
  });

  it('降级态：整体禁用并说明降级原因', () => {
    const result = computeConfirmAvailability({
      entries: entries(),
      decisions: { [KEY_A]: CONFIRM_DECISIONS.CHECKED, [KEY_B]: CONFIRM_DECISIONS.CHECKED },
      confirmedBy: '值班工程师张三',
      degraded: true,
      degradeReason: '模型调用超时',
    });
    expect(result.canSubmit).toBe(false);
    expect(result.reason).toContain('待人工判读');
    expect(result.reason).toContain('模型调用超时');
  });

  it('降级态没给原因：也要说清为什么提交不了', () => {
    const result = computeConfirmAvailability({
      entries: entries(),
      decisions: { [KEY_A]: CONFIRM_DECISIONS.CHECKED },
      confirmedBy: '值班工程师张三',
      degraded: true,
    });
    expect(result.canSubmit).toBe(false);
    expect(result.reason).toContain('待人工判读');
  });

  it('已派单：幂等命中，不再出站', () => {
    const result = computeConfirmAvailability({
      entries: entries(),
      decisions: { [KEY_A]: CONFIRM_DECISIONS.CHECKED, [KEY_B]: CONFIRM_DECISIONS.CHECKED },
      confirmedBy: '值班工程师张三',
      dispatched: true,
      ticketId: 'ITSM-2026-00123',
    });
    expect(result.canSubmit).toBe(false);
    expect(result.reason).toContain('ITSM-2026-00123');
  });
});

describe('确认面板 · 提交载荷', () => {
  it('只带已表态的条目', () => {
    const payload = toSelectionPayload(entries(), { [KEY_A]: CONFIRM_DECISIONS.CHECKED });
    expect(payload).toEqual([{ business_key: KEY_A, decision: 'checked' }]);
  });

  it('排除的条目也在载荷里（带 excluded，交给主进程判）', () => {
    const payload = toSelectionPayload(entries(), {
      [KEY_A]: CONFIRM_DECISIONS.CHECKED,
      [KEY_B]: CONFIRM_DECISIONS.EXCLUDED,
    });
    expect(payload).toHaveLength(2);
    expect(payload[1]).toEqual({ business_key: KEY_B, decision: 'excluded' });
  });

  it('再点一次同一表态 = 取消表态（回到待表态）', () => {
    const once = toggleDecision({}, KEY_A, CONFIRM_DECISIONS.CHECKED);
    expect(once[KEY_A]).toBe(CONFIRM_DECISIONS.CHECKED);

    const twice = toggleDecision(once, KEY_A, CONFIRM_DECISIONS.CHECKED);
    expect(twice[KEY_A]).toBeUndefined();

    const switched = toggleDecision(once, KEY_A, CONFIRM_DECISIONS.EXCLUDED);
    expect(switched[KEY_A]).toBe(CONFIRM_DECISIONS.EXCLUDED);
  });

  it('toggleDecision 不改原对象', () => {
    const before: Record<string, 'checked' | 'excluded'> = { [KEY_A]: CONFIRM_DECISIONS.CHECKED };
    const after = toggleDecision(before, KEY_B, CONFIRM_DECISIONS.CHECKED);
    expect(Object.keys(before)).toEqual([KEY_A]);
    expect(Object.keys(after).sort()).toEqual([KEY_A, KEY_B].sort());
  });
});
