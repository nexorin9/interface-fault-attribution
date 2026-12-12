import { For, Show } from 'solid-js';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import type { ConclusionDraftView } from '../view-models';

/**
 * 右侧结论单草稿：六段结构，缺一段都算没写完。
 *
 * 结论 / 影响单据 / 失败步 / 依据 / 建议动作 / 责任岗位与时限。
 *
 * ── 为什么草稿不带「派单」按钮 ──────────────────────────────────────────
 *
 * 派单动作在下面的「确认并派单」面板里：那张单要**逐条表态 + 填确认人**
 * 才谈得上提交，条件多到不能塞进一个按钮的 disabled 里。
 * 这里只负责把结论**摆清楚**（结论正文、影响哪几笔、错在哪一步、
 * 依据是哪几行、建议做什么、谁在什么时候处理），
 * 摆清楚了才轮到下面那张确认面板。
 */
export interface ConclusionDraftProps {
  draft?: ConclusionDraftView;
  /** 是否处于降级态：降级态不出可执行动作。 */
  degraded?: boolean;
}

export function ConclusionDraft(props: ConclusionDraftProps) {
  return (
    <section class="zone app__rail__draft" aria-label="结论单草稿">
      <div class="zone__head">
        <Icon name="clipboard-list" size="md" />
        <h2 class="zone__title">结论单草稿</h2>
        <div class="zone__head-spacer" />
        <span class="zone__hint">人工确认后派单</span>
      </div>

      <div class="zone__body">
        <Show
          when={props.draft}
          fallback={
            <EmptyState
              icon="clipboard-list"
              title="尚未选中事件"
              description="在左侧事件树选一条失败事件，这里会生成可核对的结论单草稿。"
            />
          }
        >
          <div class="draft">
            <Show when={props.degraded === true}>
              <p class="draft__degraded">
                <Icon name="circle-alert" size="sm" />
                <span>
                  这条结论是模型不可达时由规则对账落下的「待人工判读」结论：
                  {props.draft!.degradeReason || '降级原因未标注'}
                  ，不产出可执行动作。
                </span>
              </p>
            </Show>

            <div class="draft__section">
              <span class="draft__label">
                <Icon name="circle-check" size="sm" />
                结论
              </span>
              <span class="draft__value">{props.draft!.conclusion}</span>
            </div>

            <div class="draft__section">
              <span class="draft__label">
                <Icon name="hash" size="sm" />
                影响单据
              </span>
              <Show
                when={props.draft!.affectedKeys.length > 0}
                fallback={<span class="draft__value draft__placeholder--wide">无主：没有归属到业务单据</span>}
              >
                <span class="draft__value tabular">
                  <For each={props.draft!.affectedKeys}>{(key) => <div>{key}</div>}</For>
                </span>
              </Show>
            </div>

            <div class="draft__section">
              <span class="draft__label">
                <Icon name="circle-alert" size="sm" />
                失败步
              </span>
              <span class="draft__value">{props.draft!.failedStep}</span>
            </div>

            <div class="draft__section">
              <span class="draft__label">
                <Icon name="file-text" size="sm" />
                依据
              </span>
              <span class="draft__value">{props.draft!.basis}</span>
              <Show when={props.draft!.evidenceRefs.length > 0}>
                <span class="draft__evidence tabular">
                  <For each={props.draft!.evidenceRefs}>
                    {(locator) => (
                      <span class="draft__evidence-item" title={locator}>
                        {locator}
                      </span>
                    )}
                  </For>
                </span>
              </Show>
            </div>

            <div class="draft__section">
              <span class="draft__label">
                <Icon name="send" size="sm" />
                建议动作
              </span>
              <span class="draft__value">{props.draft!.suggestedAction}</span>
            </div>

            <div class="draft__section">
              <span class="draft__label">
                <Icon name="circle-help" size="sm" />
                责任岗位与时限
              </span>
              <span class="draft__value tabular">
                {props.draft!.ownerRole} · {props.draft!.dueAt}
              </span>
            </div>
          </div>
        </Show>
      </div>
    </section>
  );
}
