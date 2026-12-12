import { Show, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import type { ImpactDatasetEvidence } from '../core/impact-dataset.ts';
import { DEGRADE_REASON_LABELS, type DegradeReason } from '../core/rules/degrade-reasons.ts';
import type { RuntimeStatus } from '../core/runtime-status.ts';
import { loadImpactDataset, loadRuntimeStatus } from './data-source';
import {
  browserPanelStorage,
  readPanelCollapsed,
  writePanelCollapsed,
  type EvidenceContext,
} from './evidence-view';
import {
  toEventNodes,
  toImpactRows,
  type EventNodeView,
  type EventStateFilter,
  type ImpactRowView,
} from './impact-view';
import {
  buildConfirmEntries,
  toSelectionPayload,
  toggleDecision,
  type ConfirmDecision,
  type DecisionMap,
} from './confirm-view';
import { ConclusionDraft } from './screens/ConclusionDraft';
import { ConfirmPanel } from './screens/ConfirmPanel';
import { EvidencePanel } from './screens/EvidencePanel';
import { EventTree } from './screens/EventTree';
import { ImpactTable } from './screens/ImpactTable';
import { StateGallery } from './screens/StateGallery';
import { StatusBar } from './screens/StatusBar';
import { TopBar } from './screens/TopBar';
import { Toast } from './components/Toast';
import { describeSubmitError, describeSubmitOutcome, type FeedbackMessage } from './state-feedback';
import type { ConclusionDraftView, SourceHealthView } from './view-models';

/**
 * 桌面工作台主屏（五区布局）。
 *
 * ── 数据从哪儿来 ────────────────────────────────────────────────────────
 *
 * 界面**不造假数据**。取数只有一条路：
 *
 * ```
 *   桌面程序：渲染层 → IPC → 主进程 → 本机 SQLite 台账
 *   浏览器台架：渲染层 → fetch('./impact-view.json') ← 同一份台账的快照
 * ```
 *
 * 拿到的数据包与导出 CSV **逐字段同值** —— 界面显示几笔，导出清单也是几笔。
 *
 * ── 一屏一个主角 ────────────────────────────────────────────────────────
 *
 * 中部影响面清单是视觉重心，左侧事件树与右侧结论单草稿都是次级导航。
 * 底部运行态状态条是**背景信息**（后台还在干什么），不抢主角。
 */

/**
 * 运行态刷新间隔（毫秒）。
 *
 * 队列深度在夜间接到失败事件时会动，状态条得能看出「后台在动」；
 * 5 秒一次足够看清变化，又不至于把 IPC 打成日志。
 */
const RUNTIME_REFRESH_MS = 5000;

/**
 * 提交确认的快捷键：Ctrl / Cmd + Enter。
 *
 * 值班工程师逐条表态后，鼠标要挪到右下角点「确认并派单」；
 * 这个键让「表态完直接提交」不用离开键盘。
 */
export const SUBMIT_SHORTCUT = 'Ctrl / Cmd + Enter';
export default function App() {
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | undefined>(undefined);
  const [dataset, setDataset] = createSignal<Awaited<ReturnType<typeof loadImpactDataset>>['dataset']>();
  const [channel, setChannel] = createSignal<'ipc' | 'snapshot' | undefined>(undefined);

  // 过滤与选中状态：界面自己的状态，不落台账。
  const [stateFilter, setStateFilter] = createSignal<EventStateFilter>('all');
  const [interfaceFilter, setInterfaceFilter] = createSignal('');
  const [selectedEventId, setSelectedEventId] = createSignal<string | undefined>();
  const [page, setPage] = createSignal(1);
  // 证据面板折叠状态：**界面自己的状态**，切事件不清空、重开程序也还在。
  const [evidenceCollapsed, setEvidenceCollapsed] = createSignal(false);

  // 确认并派单面板的状态：逐条表态 + 确认人（界面自己的状态，不落台账）。
  const [decisions, setDecisions] = createSignal<DecisionMap>({});
  const [confirmedBy, setConfirmedBy] = createSignal('');
  const [submitting, setSubmitting] = createSignal(false);
  const [toast, setToast] = createSignal<FeedbackMessage | undefined>(undefined);
  // 派单成功后回填的工单号与提交时间（键是事件指纹）。
  const [receipts, setReceipts] = createSignal<Record<string, { ticketId: string; at: string }>>({});

  // 运行态（后台还在干什么）：与托盘角标**同一份快照**。
  const [runtimeStatus, setRuntimeStatus] = createSignal<RuntimeStatus | undefined>(undefined);
  const [runtimeError, setRuntimeError] = createSignal<string | undefined>(undefined);

  const load = async (): Promise<void> => {
    setLoading(true);
    setError(undefined);
    const result = await loadImpactDataset();
    setChannel(result.channel);
    if (result.ok && result.dataset) {
      setDataset(result.dataset);
      setError(undefined);
      // 打开工作台先落在**最新一条事件**上：结论单与证据面板立刻有内容，
      // 值班工程师不用先点一行才知道「现在出什么事了」。
      if (selectedEventId() === undefined) {
        const newest = toEventNodes(result.dataset)[0];
        if (newest) setSelectedEventId(newest.id);
      }
    } else {
      setDataset(undefined);
      setError(result.error ?? '未知取数失败');
    }
    setLoading(false);
  };

  /**
   * 读一次运行态（底部状态条用）。
   *
   * 与影响面数据包分开取：数据包是「有哪些事件」，运行态是「后台还在干什么」。
   * 运行态取不到时**明说取不到**（浏览器台架没有后台进程），
   * 不用台账里的旧数据冒充后台心跳。
   */
  const loadRuntime = async (): Promise<void> => {
    const result = await loadRuntimeStatus();
    if (result.ok && result.status) {
      setRuntimeStatus(result.status);
      setRuntimeError(undefined);
    } else {
      setRuntimeStatus(undefined);
      setRuntimeError(result.error);
    }
  };

  onMount(() => {
    // 折叠是个人习惯：先从本地存储读回来，再开始取数。
    setEvidenceCollapsed(readPanelCollapsed(browserPanelStorage()));
    void load();
    void loadRuntime();

    // 运行态轮询：队列深度是会动的（夜间接到的失败事件一条条进来），
    // 状态条得能看出「后台在动」。5 秒一次足够，不做秒级刷新。
    const timer = setInterval(() => {
      void loadRuntime();
    }, RUNTIME_REFRESH_MS);

    // 托盘「查看待人工」⇒ 切到待人工总集，并落到第一条待人工事件上。
    const bridge = typeof window === 'undefined' ? undefined : window.attributionBridge;
    const unsubscribe = bridge?.onFocusPending?.(() => {
      setStateFilter('pending');
      setPage(1);
      const firstPending = events().find((event) => event.state !== 'located');
      if (firstPending) setSelectedEventId(firstPending.id);
    });

    // 托盘「立即归因」跑完 ⇒ 重新取数（后台归因的结果要立刻出现在清单里）。
    const unsubscribeRefresh = bridge?.onRefresh?.(() => {
      void load();
      void loadRuntime();
    });

    onCleanup(() => {
      clearInterval(timer);
      unsubscribe?.();
      unsubscribeRefresh?.();
    });
  });

  const events = createMemo<EventNodeView[]>(() => {
    const data = dataset();
    return data ? toEventNodes(data) : [];
  });

  const rows = createMemo<ImpactRowView[]>(() => {
    const data = dataset();
    return data ? toImpactRows(data) : [];
  });

  const sources = createMemo<SourceHealthView[]>(() => dataset()?.sources ?? []);

  /**
   * 当前选中的清单行（**由事件指纹派生**）。
   *
   * 派生而不是另存一份：派单成功后要回填工单号并刷新数据包，
   * 派生的话刷新完自动跟上，不会出现「界面还拿着旧行」。
   */
  const selectedRow = createMemo<ImpactRowView | undefined>(() => {
    const id = selectedEventId();
    if (id === undefined) return undefined;
    return rows().find((row) => row.eventFp === id);
  });

  /** 待人工条目数：孤儿 + 歧义 + 降级（这三类都不产出影响面结论）。 */
  const pendingCount = createMemo(
    () => events().filter((event) => event.state !== 'located').length,
  );

  const lastAttributionAt = createMemo(() => {
    const first = events()[0];
    return first?.occurredAt ?? '尚无';
  });

  /** 降级原因的中文说明（台账里存的是原因码，界面说人话）。 */
  const degradeReasonText = createMemo<string>(() => {
    const code = selectedRow()?.degradeReason ?? '';
    if (code === '') return '';
    const label = DEGRADE_REASON_LABELS[code as DegradeReason];
    return label ?? code;
  });

  /** 结论单草稿：选中哪一行就给哪一行的草稿。 */
  const draft = createMemo<ConclusionDraftView | undefined>(() => {
    const row = selectedRow();
    if (!row) return undefined;
    const data = dataset();
    const index = data?.rows.findIndex((item) => item.event_fp === row.eventFp) ?? -1;
    const detail = index >= 0 ? data?.details[index] : undefined;
    const locators = row.evidenceRef === '' ? [] : row.evidenceRef.split('；').filter((item) => item !== '');
    return {
      conclusion: `${row.interfaceCode} 于 ${row.occurredAt} 失败在「${row.failedStep || '未定位'}」环节，影响 ${row.businessKey || '未归属业务单号'}。`,
      affectedKeys: row.businessKey === '' ? [] : [row.businessKey],
      failedStep: row.failedStep || '未定位',
      basis: detail?.review?.review_comment
        ? `人工复核意见：${detail.review.review_comment}`
        : `判定 ${row.verdictLabel}（置信度 ${Math.round(row.confidence * 100)}%）`,
      evidenceRefs: locators,
      suggestedAction: row.suggestedAction || '按人工判读结论处理。',
      ownerRole: row.ownerRole || '接口集成岗',
      dueAt: '待值班工程师确认',
      degradeReason: degradeReasonText(),
    };
  });

  /** 待表态条目：一条 = 一笔受影响业务单据。 */
  const confirmEntries = createMemo(() => {
    const row = selectedRow();
    if (!row) return [];
    const data = dataset();
    const index = data?.rows.findIndex((item) => item.event_fp === row.eventFp) ?? -1;
    const detail = index >= 0 ? data?.details[index] : undefined;
    const locators = (detail?.evidence ?? []).map((item) => item.locator).join('；');
    return buildConfirmEntries(
      row.businessKey,
      row.verdict,
      row.verdictLabel,
      row.basis,
      locators,
    );
  });

  /** 选中事件的证据行（从数据包明细里按事件指纹取）。 */
  const selectedEvidence = createMemo<ImpactDatasetEvidence[]>(() => {
    const data = dataset();
    const row = selectedRow();
    if (!data || !row) return [];
    const index = data.rows.findIndex((item) => item.event_fp === row.eventFp);
    if (index < 0) return [];
    return data.details[index]?.evidence ?? [];
  });

  /** 高亮上下文：这一条结论里的关键字（业务单号 / 错误码 / 接口编码）。 */
  const evidenceContext = createMemo<EvidenceContext>(() => {
    const row = selectedRow();
    if (!row) return {};
    const data = dataset();
    const index = data?.rows.findIndex((item) => item.event_fp === row.eventFp) ?? -1;
    const detail = index >= 0 ? data?.details[index] : undefined;
    return {
      businessKeys: row.businessKey
        .split(' | ')
        .map((item) => item.trim())
        .filter((item) => item !== ''),
      errorCode: detail?.error_code ?? undefined,
      interfaceCode: row.interfaceCode,
    };
  });

  /** 折叠状态变化：写回本地存储（切事件、重开程序都保持）。 */
  const updateEvidenceCollapsed = (next: boolean): void => {
    setEvidenceCollapsed(next);
    writePanelCollapsed(browserPanelStorage(), next);
  };

  /** 换事件：表态与确认人重置（表态是针对具体一张单的）。 */
  const selectEvent = (eventFp: string): void => {
    setSelectedEventId(eventFp);
    setDecisions({});
  };

  /** 某一条的表态变更。 */
  const changeDecision = (businessKey: string, decision: ConfirmDecision): void => {
    setDecisions((current) => toggleDecision(current, businessKey, decision));
  };

  /** 派单成功后回填：工单号 + 提交时间落到台账视图。 */
  const backfillReceipt = (eventFp: string, ticketId: string, at: string): void => {
    setReceipts((current) => ({ ...current, [eventFp]: { ticketId, at } }));
    // 台账里已经落了幂等映射与迁移留痕，刷新一次让界面与台账对得上。
    void load();
  };

  /** 提交结论单：渲染层只递载荷，放行与出站在主进程。 */
  const submit = async (): Promise<void> => {
    const row = selectedRow();
    const bridge = typeof window === 'undefined' ? undefined : window.attributionBridge;
    if (!row || !bridge) return;
    setSubmitting(true);
    try {
      const result = await bridge.submitConclusion({
        event_fp: row.eventFp,
        selection: toSelectionPayload(confirmEntries(), decisions()),
        confirmed_by: confirmedBy(),
      });
      // 四类反馈的分支与文案口径统一在 state-feedback.ts，界面不自己判断。
      setToast(describeSubmitOutcome(result, confirmedBy()));
      if (result.ok && result.ticket_id) {
        backfillReceipt(row.eventFp, result.ticket_id, result.submitted_at ?? '');
        setDecisions({});
      }
    } catch (error) {
      setToast(describeSubmitError(error));
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * 键盘可达：Esc 收起证据面板，Ctrl / Cmd + Enter 提交确认。
   *
   * 两条都挂在窗口级 keydown 上（不是挂在按钮上）：
   * 值班工程师逐条表态时手一直在键盘上，Esc 收起面板、Ctrl+Enter 提交，
   * 全程不用去够鼠标。
   *
   * Esc 只在**证据面板展开时**才拦截 —— 已经收起了就别再抢按键，
   * 否则用户按 Esc 想关别的弹层时会被我们吃掉。
   */
  onMount(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (!evidenceCollapsed()) {
          event.preventDefault();
          updateEvidenceCollapsed(true);
        }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault();
        void submit();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  // 七态样例区用 ?gallery=1 进入：截图与视觉回归对照用，不占主屏。
  const isGallery =
    typeof window !== 'undefined' && window.location.search.includes('gallery');

  if (isGallery) {
    return <StateGallery />;
  }

  return (
    <div class="app">
      <TopBar
        sources={sources()}
        lastAttributionAt={lastAttributionAt()}
        pendingCount={pendingCount()}
        channel={channel()}
        generatedAt={dataset()?.generated_at}
      />
      <div class="app__body">
        <EventTree
          events={events()}
          selectedId={selectedEventId()}
          loading={loading()}
          onSelect={(event) => selectEvent(event.id)}
          stateFilter={stateFilter()}
          onStateFilterChange={(next) => {
            setStateFilter(next);
            setPage(1);
          }}
          interfaceFilter={interfaceFilter()}
          onInterfaceFilterChange={(next) => {
            setInterfaceFilter(next);
            setPage(1);
          }}
          onResetFilters={() => {
            setStateFilter('all');
            setInterfaceFilter('');
            setPage(1);
          }}
        />
        <ImpactTable
          rows={rows()}
          page={page()}
          onPageChange={(next) => setPage(next)}
          selectedKey={selectedRow()?.eventFp}
          onSelect={(row) => selectEvent(row.eventFp)}
          onRefresh={() => void load()}
          loading={loading()}
          error={error()}
        />
        <div class="app__rail">
          {/* 右侧栏的顺序：**证据在上、结论单在中、确认面板在底**。
              理由是工作顺序：点一行 → 先看当时的原始日志行（地真）→
              再看机器给的结论单草稿（待核）→ 最后逐条表态并派单。
              把证据压在草稿下面，等于让人先读结论再看依据，
              顺序反了。右栏整体可滚，三块都不被裁。 */}
          <EvidencePanel
            evidence={selectedEvidence()}
            context={evidenceContext()}
            collapsed={evidenceCollapsed()}
            onCollapsedChange={updateEvidenceCollapsed}
          />
          <ConclusionDraft draft={draft()} degraded={selectedRow()?.degraded === true} />
          <ConfirmPanel
            entries={confirmEntries()}
            decisions={decisions()}
            confirmedBy={confirmedBy()}
            degraded={selectedRow()?.degraded === true}
            degradeReason={degradeReasonText()}
            dispatched={(receipts()[selectedRow()?.eventFp ?? '']?.ticketId ?? selectedRow()?.ticketId ?? '') !== ''}
            ticketId={receipts()[selectedRow()?.eventFp ?? '']?.ticketId ?? selectedRow()?.ticketId ?? ''}
            submittedTicketId={receipts()[selectedRow()?.eventFp ?? '']?.ticketId}
            submittedAt={receipts()[selectedRow()?.eventFp ?? '']?.at}
            submitting={submitting()}
            readOnly={channel() !== 'ipc'}
            onConfirmedByChange={(value) => setConfirmedBy(value)}
            onDecisionChange={changeDecision}
            onSubmit={() => void submit()}
          />
        </div>
      </div>
      <Show when={toast()}>
        {(current) => (
          <Toast
            kind={current().kind}
            message={current().message}
            detail={current().detail}
            onDismiss={() => setToast(undefined)}
          />
        )}
      </Show>
      <StatusBar
        status={runtimeStatus()}
        error={runtimeError()}
        lastAttributionAt={lastAttributionAt()}
      />
    </div>
  );
}
