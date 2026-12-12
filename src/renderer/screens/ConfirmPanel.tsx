import { For, Show } from 'solid-js';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import {
  CONFIRM_DECISIONS,
  computeConfirmAvailability,
  type ConfirmDecision,
  type ConfirmEntryView,
  type DecisionMap,
} from '../confirm-view';

/**
 * 「确认并派单」面板（右栏底部）。
 *
 * ── 面板要做的三件事 ─────────────────────────────────────────────────────
 *
 * 1. **逐条表态** —— 每笔受影响业务单据都要表态「确认」或「排除误报」；
 *    没表态的条目，主进程闸门会判 `SELECTION_INCOMPLETE` 拒掉整单。
 * 2. **现算许可** —— 按**当前**勾选状态算出「可写回 N 笔 / 排除 M 笔 /
 *    未表态 K 笔」；勾选一变，数字与按钮立刻跟着变（不缓存过期许可）。
 * 3. **拦住不该提交的** —— 缺确认人、结论处于降级态、这件事已经派过单，
 *    三种情况按钮**禁用**并写清原因（不是点了才报错）。
 *
 * 提交成功后回填工单号与提交时间：主进程拿到回执号就落台账，
 * 面板上同步显示「工单 X · 派单于 YYYY-MM-DD HH:mm:ss」。
 */
export interface ConfirmPanelProps {
  /** 待表态条目（一条 = 一笔受影响业务单据）。 */
  entries: readonly ConfirmEntryView[];
  /** 当前勾选状态。 */
  decisions: DecisionMap;
  /** 人工确认人姓名。 */
  confirmedBy: string;
  /** 是否处于降级态（降级不出可执行动作）。 */
  degraded?: boolean;
  /** 降级原因（中文说明）。 */
  degradeReason?: string;
  /** 是否已经派过单（幂等命中，不再出站）。 */
  dispatched?: boolean;
  /** 已派单的工单号。 */
  ticketId?: string;
  /** 已提交成功时的工单号（回填）。 */
  submittedTicketId?: string;
  /** 已提交成功时的提交时间（回填，`YYYY-MM-DD HH:mm:ss`）。 */
  submittedAt?: string;
  /** 提交中（按钮转圈，不可重复点）。 */
  submitting?: boolean;
  /** 快照查看模式（浏览器台架）：派单要走桌面程序。 */
  readOnly?: boolean;
  /** 确认人变更。 */
  onConfirmedByChange?: (value: string) => void;
  /** 某一条的表态变更。 */
  onDecisionChange?: (businessKey: string, decision: ConfirmDecision) => void;
  /** 提交。 */
  onSubmit?: () => void;
}

export function ConfirmPanel(props: ConfirmPanelProps) {
  const availability = () =>
    computeConfirmAvailability({
      entries: props.entries,
      decisions: props.decisions,
      confirmedBy: props.confirmedBy,
      degraded: props.degraded,
      degradeReason: props.degradeReason,
      dispatched: props.dispatched,
      ticketId: props.ticketId,
    });

  const decisionOf = (businessKey: string): ConfirmDecision | '' =>
    props.decisions[businessKey] ?? '';

  return (
    <section class="zone app__rail__confirm" aria-label="确认并派单">
      <div class="zone__head">
        <Icon name="send" size="md" />
        <h2 class="zone__title">确认并派单</h2>
        <div class="zone__head-spacer" />
        <span class="zone__hint">
          可写回 {availability().allowedCount} · 排除 {availability().excludedCount} · 未表态{' '}
          {availability().undecidedCount}
        </span>
      </div>

      <div class="zone__body">
        <Show
          when={props.entries.length > 0}
          fallback={
            <p class="confirm__hint">
              这一条事件没有可表态的业务单据（无主或已排除误报）：先在左侧选一条已定位的事件。
            </p>
          }
        >
          <ul class="confirm__entries">
            <For each={props.entries}>
              {(entry) => (
                <li class="confirm__entry" data-decision={decisionOf(entry.businessKey) || 'none'}>
                  <div class="confirm__entry-main">
                    <label class="confirm__check">
                      <input
                        type="checkbox"
                        class="confirm__box"
                        checked={decisionOf(entry.businessKey) === CONFIRM_DECISIONS.CHECKED}
                        disabled={props.degraded === true}
                        onChange={() =>
                          props.onDecisionChange?.(entry.businessKey, CONFIRM_DECISIONS.CHECKED)
                        }
                      />
                      <span class="confirm__key tabular">{entry.businessKey}</span>
                    </label>
                    <span class="confirm__verdict">{entry.verdictLabel}</span>
                    <button
                      type="button"
                      class="confirm__exclude"
                      title={
                        decisionOf(entry.businessKey) === CONFIRM_DECISIONS.EXCLUDED
                          ? '取消排除：这笔重新回到待表态'
                          : '排除这笔（误报）：不写进工单，但留在留痕里'
                      }
                      aria-pressed={
                        decisionOf(entry.businessKey) === CONFIRM_DECISIONS.EXCLUDED
                      }
                      disabled={props.degraded === true}
                      onClick={() =>
                        props.onDecisionChange?.(entry.businessKey, CONFIRM_DECISIONS.EXCLUDED)
                      }
                    >
                      <Icon name="circle-slash" size="sm" />
                      排除误报
                    </button>
                  </div>
                  <Show when={entry.evidenceRef !== ''}>
                    <span class="confirm__evidence tabular" title={entry.evidenceRef}>
                      {entry.evidenceRef}
                    </span>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <div class="confirm__field">
          <label class="confirm__label" for="confirm-confirmed-by">
            确认人姓名
          </label>
          <input
            id="confirm-confirmed-by"
            class="confirm__input"
            type="text"
            value={props.confirmedBy}
            placeholder="例：值班工程师张三"
            disabled={props.degraded === true}
            aria-describedby="confirm-submit-reason"
            onInput={(e) => props.onConfirmedByChange?.(e.currentTarget.value)}
          />
        </div>

        <p id="confirm-submit-reason" class="confirm__reason" data-state={availability().canSubmit ? 'ok' : 'blocked'}>
          <Icon
            name={availability().canSubmit ? 'circle-check' : 'circle-alert'}
            size="sm"
          />
          <span>{availability().reason}</span>
        </p>

        <Show when={props.submittedTicketId !== undefined && props.submittedTicketId !== ''}>
          <p class="confirm__receipt">
            <Icon name="circle-check" size="sm" />
            <span class="tabular">
              工单 {props.submittedTicketId}
              {props.submittedAt ? ` · 派单于 ${props.submittedAt}` : ''}
            </span>
          </p>
        </Show>
      </div>

      <div class="actionbar">
        <span class="actionbar__note">
          {props.readOnly === true
            ? '快照查看模式：派单请在桌面程序里执行'
            : '提交后写回院内工单系统；同一事件只产生一张工单'}
        </span>
        <div class="actionbar__spacer" />
        <Button
          variant="primary"
          size="md"
          icon="send"
          loading={props.submitting === true}
          disabled={props.readOnly === true || !availability().canSubmit}
          title={
            props.readOnly === true ? '快照查看模式：派单请在桌面程序里执行' : availability().reason
          }
          onClick={() => props.onSubmit?.()}
        >
          确认并派单
        </Button>
      </div>
    </section>
  );
}
