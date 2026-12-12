import { For, Show, createMemo, createSignal } from 'solid-js';
import type { ImpactDatasetEvidence } from '../../core/impact-dataset.ts';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { Icon } from '../components/Icon';
import { copyToClipboard, COPY_FEEDBACK_MS } from '../clipboard';
import {
  buildEvidenceCards,
  visibleEvidenceLines,
  type EvidenceCardView,
  type EvidenceContext,
} from '../evidence-view';
import { EMPTY_LABEL } from '../state-feedback';

/**
 * 右侧证据行面板（次级栏）：把「当时的原始日志行」摆在结论旁边。
 *
 * ── 这块面板要解决的事 ──────────────────────────────────────────────────
 *
 * 归因结论说「这笔单受影响，依据是 `gateway-2026-12-09.log:2`」。
 * 值班工程师要真信这句话，得能**当场看到那行日志**；
 * 要把它写进工单，得能**一键复制定位串**，不必手敲、也不必截半句。
 * 所以面板只有三件事，其余一律不做：
 *
 * 1. 原始日志行逐字呈现（等宽字体），关键片段高亮；
 * 2. 堆栈续行拼接展示，可折叠可展开（**折叠不丢数据**）；
 * 3. 一键复制 `文件:行号`。
 *
 * ── 与源产品的语义对应（adapt 模式要求留痕）──────────────────────────
 *
 * 参考实现：`github_ref/macro/apps/web/src/features/block-agent/ui/index.ts`
 * L4-5 —— 源产品 UI 组件库的文件头写明纪律：「Everything here is
 * props-in, JSX-out — no contexts, no queries.」；L32-36 导出一族
 * `Folded*` 组件（`FoldedOutput` / `FoldedTerminal` / `FoldedPathList` /
 * `FoldedAnsiText`）专门负责**可折叠的输出块**。
 * 本组件照此办理：**只吃 props**（数据与折叠状态都由宿主给），
 * 折叠语义沿用 `Folded*` 的做法（折叠展示，不删数据）。
 */
export interface EvidencePanelProps {
  /** 当前选中事件的证据行 */
  evidence: readonly ImpactDatasetEvidence[];
  /** 高亮上下文（业务单号 / 错误码 / 接口编码） */
  context?: EvidenceContext;
  /** 面板整体是否折叠 */
  collapsed?: boolean;
  /** 折叠状态变化（宿主负责持久化，切换事件时保持不变） */
  onCollapsedChange?: (collapsed: boolean) => void;
  /** 复制到剪贴板；返回 false 表示没复制成功，界面要如实说 */
  onCopy?: (text: string) => boolean;
}

/** 单条证据卡片。 */
function EvidenceCard(props: {
  card: EvidenceCardView;
  expanded: boolean;
  onToggle: () => void;
  onCopy: (text: string) => boolean;
  copyState: { key: string; ok: boolean } | undefined;
}) {
  const card = () => props.card;
  const lines = createMemo(() => visibleEvidenceLines(card(), props.expanded));
  const hidden = createMemo(() => card().lines.length - lines().length);
  const copied = createMemo(() => props.copyState?.key === card().key);

  return (
    <article class="evidence__card">
      <header class="evidence__card-head">
        <Badge tone="info" icon="file-text" label={card().sourceLabel} />
        <div class="evidence__head-spacer" />
        <Button
          size="sm"
          variant="ghost"
          icon="copy"
          title={`复制定位串（${card().copyText}）`}
          onClick={() => props.onCopy(card().copyText)}
        >
          {copied() ? (props.copyState?.ok ? '已复制' : '复制失败') : '复制定位串'}
        </Button>
      </header>

      <div class="evidence__card-loc" title={card().locator}>
        <span class="evidence__locator">
          {card().fileName}
          {card().lineNo === null ? '' : `:${card().lineNo}`}
        </span>
      </div>

      <div class="evidence__meta">
        <Badge
          tone={card().encodingIsUtf8 ? 'neutral' : 'warning'}
          icon={card().encodingIsUtf8 ? 'circle-check' : 'triangle-alert'}
          label={`编码 ${card().encodingLabel}`}
          title={card().encodingNote}
        />
        <Show when={!card().encodingIsUtf8}>
          <span class="evidence__encoding-note">{card().encodingNote}</span>
        </Show>
      </div>

      <div class="evidence__lines" role="group" aria-label={`原始日志行 ${card().locator}`}>
        <For each={lines()}>
          {(line) => (
            <div class={`evidence__line${line.continuation ? ' evidence__line--continuation' : ''}`}>
              <span class="evidence__line-no" aria-label={line.continuation ? '堆栈续行' : '主行行号'}>
                {line.lineLabel}
              </span>
              <span class="evidence__text">
                <For each={line.segments}>
                  {(segment) =>
                    segment.hit ? (
                      <mark class="evidence__hit">{segment.text}</mark>
                    ) : (
                      <span>{segment.text}</span>
                    )
                  }
                </For>
              </span>
            </div>
          )}
        </For>
      </div>

      <Show when={card().continuationCount > 0}>
        <div class="evidence__fold">
          <Button
            size="sm"
            variant="ghost"
            icon={props.expanded ? 'chevron-down' : 'chevron-right'}
            iconPosition="trailing"
            onClick={props.onToggle}
          >
            {props.expanded
              ? '收起堆栈续行'
              : `展开堆栈续行（另有 ${hidden()} 行）`}
          </Button>
        </div>
      </Show>
    </article>
  );
}

export function EvidencePanel(props: EvidencePanelProps) {
  // 展开状态按定位串记：同一条证据再次被选中时，展开与否保持不变。
  const [expandedKeys, setExpandedKeys] = createSignal<ReadonlySet<string>>(new Set<string>());
  const [copyState, setCopyState] = createSignal<{ key: string; ok: boolean } | undefined>();

  const cards = createMemo(() =>
    buildEvidenceCards(props.evidence, props.context ?? {}),
  );

  const collapsed = () => props.collapsed === true;

  const toggleExpand = (key: string): void => {
    setExpandedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleCopy = (text: string): boolean => {
    const ok = props.onCopy ? props.onCopy(text) : copyToClipboard(text);
    setCopyState({ key: text, ok });
    setTimeout(() => {
      setCopyState((current) => (current?.key === text ? undefined : current));
    }, COPY_FEEDBACK_MS);
    return ok;
  };

  return (
    <section
      class={`zone app__rail__evidence${collapsed() ? ' is-collapsed' : ''}`}
      aria-label="证据行"
    >
      <div class="zone__head">
        <Icon name="file-text" size="md" />
        <h2 class="zone__title">证据行</h2>
        <div class="zone__head-spacer" />
        <span class="zone__hint">
          {cards().length > 0 ? `${cards().length} 条 · 定位串可复制` : '尚未选中事件'}
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={collapsed() ? 'chevron-right' : 'chevron-left'}
          title={collapsed() ? '展开证据面板' : '折叠证据面板'}
          onClick={() => props.onCollapsedChange?.(!collapsed())}
        >
          {collapsed() ? '展开' : '折叠'}
        </Button>
      </div>

      <Show when={!collapsed()}>
        <div class="zone__body evidence__body">
          <Show
            when={cards().length > 0}
            fallback={
              <EmptyState
                compact
                icon="file-search"
                title={EMPTY_LABEL.noEvidence}
                description="在中部影响面清单点一行，这里展开当时的原始日志行、命中片段与可复制的定位串。"
              />
            }
          >
            <For each={cards()}>
              {(card) => (
                <EvidenceCard
                  card={card}
                  expanded={expandedKeys().has(card.key)}
                  onToggle={() => toggleExpand(card.key)}
                  onCopy={handleCopy}
                  copyState={copyState()}
                />
              )}
            </For>
          </Show>
        </div>
      </Show>
    </section>
  );
}
