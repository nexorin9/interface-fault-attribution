import { For, Show, createMemo } from 'solid-js';
import { Badge, type BadgeTone } from '../components/Badge';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { ErrorState } from '../components/ErrorState';
import { Icon } from '../components/Icon';
import { LoadingState } from '../components/LoadingState';
import { Table, type TableColumn } from '../components/Table';
import { formatConfidence, paginateImpactRows, type ImpactRowView, type Verdict } from '../impact-view';
import { EMPTY_LABEL, ERROR_LABEL, LOADING_LABEL } from '../state-feedback';

/**
 * 中部影响面清单：整个工作台的**视觉主角**。
 *
 * 核查类产品第一界面是表：每行一笔受影响业务单据，
 * 判定、置信度、失败步、证据锚点、状态五列一眼可扫；
 * 锚点列能直接点回原始日志行（任务 36 的证据面板接这个动作）。
 *
 * ── 表格硬约束（uis/UI_BASELINE.md §五）────────────────────────────────
 *
 * 1. 表头粘性固定（`.table__th` sticky）；
 * 2. 行悬停高亮、选中态与悬停态可区分；
 * 3. 数值列右对齐 + `tabular-nums`（置信度按百分比看）；
 * 4. 长文本截断 + `title` 全量；
 * 5. **超过 200 行分页**并显示总条数 —— 一屏铺几千行没法核查；
 * 6. 空态给文案与下一步动作，不给一张空白页。
 */
export interface ImpactTableProps {
  /** 全部影响面行（与导出 CSV 同序） */
  rows: ImpactRowView[];
  /** 当前页（从 1 开始） */
  page: number;
  /** 翻页 */
  onPageChange?: (page: number) => void;
  /** 当前选中的行主键（事件指纹） */
  selectedKey?: string;
  /** 点一行 */
  onSelect?: (row: ImpactRowView) => void;
  /** 重新归因 */
  onRefresh?: () => void;
  /** 加载中（先出骨架，不出空白页） */
  loading?: boolean;
  /** 取数失败时的错误说明 */
  error?: string;
}

/** 判定 → 徽标色调与文案。 */
const VERDICT_META: Record<Verdict, { label: string; tone: BadgeTone }> = {
  settled: { label: '已了结', tone: 'success' },
  queued: { label: '待处理', tone: 'info' },
  needs_resend: { label: '需补发', tone: 'warning' },
  orphan: { label: '无主', tone: 'danger' },
  reject: { label: '拒判', tone: 'neutral' },
  ambiguous: { label: '歧义', tone: 'warning' },
  pending_review: { label: '待复核', tone: 'neutral' },
};

/** 处置状态 → 徽标色调。 */
const STATUS_TONE: Record<string, BadgeTone> = {
  dispatched: 'success',
  reviewed: 'info',
  manual_pending: 'warning',
  no_action: 'neutral',
  pending_review: 'neutral',
};

/** 加载中的骨架行（静态占位，不做循环装饰动画）。 */
export function ImpactTable(props: ImpactTableProps) {
  const paged = createMemo(() => paginateImpactRows(props.rows, props.page));

  const columns: Array<TableColumn<ImpactRowView>> = [
    {
      key: 'businessKey',
      header: '业务单号',
      width: '24%',
      render: (row) => (
        <span class="table__key" title={row.businessKey || '未归属业务单号'}>
          {row.businessKey || '未归属业务单号'}
        </span>
      ),
    },
    {
      key: 'verdict',
      header: '判定',
      width: '12%',
      render: (row) => (
        <Badge
          tone={VERDICT_META[row.verdict].tone}
          label={VERDICT_META[row.verdict].label}
          title={row.degraded ? '模型不可达时的规则对账结论，需人工判读' : undefined}
        />
      ),
    },
    {
      key: 'confidence',
      header: '置信度',
      numeric: true,
      width: '9%',
      render: (row) => (
        <span class="tabular">{formatConfidence(row.confidence)}</span>
      ),
    },
    {
      key: 'failedStep',
      header: '失败步',
      width: '13%',
      render: (row) => (
        <span title={row.failedStep || '未定位失败步'}>{row.failedStep || '未定位'}</span>
      ),
    },
    {
      key: 'evidenceRef',
      header: '证据锚点',
      width: '30%',
      render: (row) => (
        <span class="table__anchor" title={row.evidenceRef || '无证据行'}>
          {row.evidenceRefLabel || '无证据行'}
        </span>
      ),
    },
    {
      key: 'status',
      header: '状态',
      width: '13%',
      render: (row) => (
        <Badge
          tone={STATUS_TONE[row.status] ?? 'neutral'}
          label={row.statusLabel}
          title={`处置状态：${row.status}`}
        />
      ),
    },
  ];

  return (
    <section class="zone app__content" aria-label="影响面清单">
      <div class="zone__head">
        <Icon name="list-checks" size="md" />
        <h2 class="zone__title">影响面清单</h2>
        <div class="zone__head-spacer" />
        <span class="zone__hint">逐笔挂原始日志行号</span>
        <Button size="sm" variant="ghost" icon="refresh-cw" onClick={() => props.onRefresh?.()}>
          重新归因
        </Button>
      </div>

      <div class="zone__body impact">
        <Show when={props.error}>
          {(error) => (
            <ErrorState
              code="LEDGER_UNAVAILABLE"
              title={ERROR_LABEL.ledger}
              description={error()}
              remedy={[
                '1. 确认 data/attribution.sqlite 存在且当前用户可读写；',
                '2. 或先在终端跑一次 npm run slice 生成台账；',
                '3. 再点右上角「重新归因」重试。',
              ].join('\n')}
              action={
                <Button size="sm" variant="secondary" icon="refresh-cw" onClick={() => props.onRefresh?.()}>
                  重试
                </Button>
              }
            />
          )}
        </Show>

        <Show when={!props.error && props.loading}>
          <LoadingState label={LOADING_LABEL.ledger} bars={4} />
        </Show>

        <Show when={!props.error && !props.loading}>
          <Table
            columns={columns}
            rows={paged().rows}
            rowKey={(row) => row.eventFp}
            selectedKey={props.selectedKey}
            onRowClick={(row) => props.onSelect?.(row)}
            caption="受影响业务单据逐笔列出；「证据锚点」列的 文件:行号 可直接回查原始日志"
            empty={
              <EmptyState
                icon="inbox"
                title={EMPTY_LABEL.noLogs}
                description="确认 CF_GW_LOG_DIR 指向的网关日志目录存在，并已有失败记录写入。"
                action={
                  <Button size="sm" variant="secondary" icon="folder-open" onClick={() => props.onRefresh?.()}>
                    检查投递目录
                  </Button>
                }
              />
            }
          />

          <div class="table__pager">
            <span class="tabular">共 {paged().total} 笔</span>
            <Show when={paged().pageCount > 1}>
              <span class="tabular">
                第 {paged().page} / {paged().pageCount} 页
              </span>
            </Show>
            <div class="table__pager-spacer" />
            <Show when={paged().pageCount > 1}>
              <Button
                size="sm"
                variant="ghost"
                icon="chevron-left"
                disabled={paged().page <= 1}
                title="上一页"
                onClick={() => props.onPageChange?.(paged().page - 1)}
              >
                上一页
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon="chevron-right"
                iconPosition="trailing"
                disabled={paged().page >= paged().pageCount}
                title="下一页"
                onClick={() => props.onPageChange?.(paged().page + 1)}
              >
                下一页
              </Button>
            </Show>
          </div>
        </Show>
      </div>
    </section>
  );
}
