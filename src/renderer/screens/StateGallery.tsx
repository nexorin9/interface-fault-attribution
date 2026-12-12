import { For } from 'solid-js';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { ErrorState } from '../components/ErrorState';
import { Icon } from '../components/Icon';
import { LoadingState } from '../components/LoadingState';
import { Table, type TableColumn } from '../components/Table';
import { Toast } from '../components/Toast';
import {
  FEEDBACK_DURATION_MS,
  FEEDBACK_LABEL,
  FEEDBACK_ORDER,
  type FeedbackKind,
} from '../state-feedback';
import type { ImpactRowView } from '../view-models';

/**
 * 七态样例区：把每个交互元素的状态固定下来，供截图与视觉回归对照。
 *
 * 七态（uis/UI_BASELINE.md §一）：默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载 / 空与错。
 * 悬停、按下、焦点可见在静态截图里拍不到，用 force-* 强制类把状态钉住；
 * 强制类只影响外观，不改变交互行为。
 */

const SAMPLE_ROWS: ImpactRowView[] = [
  {
    eventFp: 'fp-gallery-1',
    businessKey: 'SS20261209001',
    verdict: 'needs_resend',
    verdictLabel: '需补发',
    confidence: 0.93,
    failedStep: '应答解析',
    evidenceRef: 'gateway-2026-12-09.log:2',
    evidenceRefLabel: 'gateway-2026-12-09.log:2',
    evidenceCount: 2,
    basis: 'R1 接口传输失败必须可定位到具体调用并留证',
    status: 'manual_pending',
    statusLabel: '待人工',
    occurredAt: '2026-12-09 02:14:07',
    interfaceCode: 'IF_SETTLE_UPLOAD',
    suggestedAction: '按幂等键补发',
    ownerRole: '接口集成岗',
    degraded: false,
    ticketId: '',
    degradeReason: '',
  },
];

const COLUMNS: Array<TableColumn<ImpactRowView>> = [
  { key: 'businessKey', header: '业务单号' },
  { key: 'verdict', header: '判定' },
  { key: 'confidence', header: '置信度', numeric: true },
  { key: 'failedStep', header: '失败步' },
  { key: 'evidenceRef', header: '证据锚点' },
  { key: 'status', header: '状态' },
];

export function StateGallery() {
  return (
    <div class="gallery">
      <section class="gallery__card">
        <h2 class="gallery__title">1 · 默认态</h2>
        <p class="gallery__note">主按钮每屏只有一个；次要动作降级为 secondary。</p>
        <div class="gallery__row">
          <Button variant="primary" size="md" icon="send">
            确认并派单
          </Button>
          <Button variant="secondary" size="md">
            复制结论
          </Button>
          <Button variant="ghost" size="md">
            重新归因
          </Button>
          <Button variant="danger" size="md" icon="ban">
            撤销
          </Button>
        </div>
        <div class="gallery__row">
          <Badge tone="primary" label="已定位" />
          <Badge tone="warning" icon="circle-dot" label="孤儿" />
          <Badge tone="danger" icon="circle-slash" label="不可判定" />
          <Badge tone="success" icon="circle-check" label="已派单" />
          <Badge tone="info" icon="circle-alert" label="待人工判读" />
        </div>
      </section>

      <section class="gallery__card">
        <h2 class="gallery__title">2 · 悬停态</h2>
        <p class="gallery__note">背景与描边用 --dur-2 过渡，文字与图标位置不动。</p>
        <div class="gallery__row">
          <Button variant="primary" size="md" class="force-hover">
            悬停
          </Button>
          <Button variant="secondary" size="md" class="force-hover">
            悬停
          </Button>
          <Button variant="ghost" size="md" class="force-hover">
            悬停
          </Button>
          <button type="button" class="chip force-hover">
            筛选：孤儿
          </button>
        </div>
      </section>

      <section class="gallery__card">
        <h2 class="gallery__title">3 · 按下态</h2>
        <p class="gallery__note">位移 1px 并收紧阴影，用 --dur-1。</p>
        <div class="gallery__row">
          <Button variant="primary" size="md" class="force-active">
            按下
          </Button>
          <Button variant="secondary" size="md" class="force-active">
            按下
          </Button>
        </div>
      </section>

      <section class="gallery__card">
        <h2 class="gallery__title">4 · 焦点可见</h2>
        <p class="gallery__note">outline 2px + offset 2px；主色底上用反色焦点环。</p>
        <div class="gallery__row">
          <Button variant="primary" size="md" class="force-focus">
            聚焦
          </Button>
          <Button variant="secondary" size="md" class="force-focus">
            聚焦
          </Button>
          <button type="button" class="chip force-focus">
            聚焦
          </button>
        </div>
      </section>

      <section class="gallery__card">
        <h2 class="gallery__title">5 · 禁用态</h2>
        <p class="gallery__note">禁用不是「变淡」就完事，要写清为什么不能点。</p>
        <div class="gallery__row">
          <Button variant="primary" size="md" disabled title="缺少确认人，不能派单">
            确认并派单
          </Button>
          <Button variant="secondary" size="md" disabled>
            复制结论
          </Button>
        </div>
        <p class="gallery__note">缺确认人 / 未勾选 / 状态漂移，三种原因给三种提示文案。</p>
      </section>

      <section class="gallery__card">
        <h2 class="gallery__title">6 · 加载态</h2>
        <p class="gallery__note">超过 400ms 的操作要给即时反馈；骨架不遮挡已有内容。</p>
        <div class="gallery__row">
          <Button variant="primary" size="md" loading>
            正在归因
          </Button>
          <Button variant="secondary" size="md" loading>
            正在读取投递目录
          </Button>
        </div>
        <LoadingState label="正在读取归因台账…" bars={4} />
      </section>

      <section class="gallery__card">
        <h2 class="gallery__title">7 · 空态与错态</h2>
        <p class="gallery__note">空态给下一步动作；错态给错误码与可复制的排查提示。</p>
        <EmptyState
          icon="inbox"
          title="投递目录暂无新失败日志"
          description="确认 CF_GW_LOG_DIR 指向的网关日志目录存在，并已有失败记录写入。"
          action={
            <Button size="sm" variant="secondary" icon="folder-open">
              检查投递目录
            </Button>
          }
        />
        <ErrorState
          code="HIS_DSN_UNREACHABLE"
          title="HIS 只读视图连不上"
          description="本轮取数失败，已归因的结论降权，不能出补发动作。"
          remedy={'检查 CF_HIS_DSN 是否变更；\n确认只读账号网络与权限；\n数据库可达后重新归因。'}
          onRetry={() => undefined}
        />
      </section>

      <section class="gallery__card">
        <h2 class="gallery__title">8 · 表格与提示</h2>
        <p class="gallery__note">粘性表头、数值右对齐等宽、空态给动作。</p>
        <Table
          columns={COLUMNS}
          rows={SAMPLE_ROWS}
          rowKey={(row) => row.eventFp}
          caption="影响面清单样例"
          empty={
            <EmptyState
              icon="inbox"
              title="没有待复核的失败事件"
              description="投递目录出现新的失败日志后，这里会逐笔列出受影响业务单据。"
            />
          }
        />
        <div class="gallery__row" style={{ 'flex-direction': 'column', 'align-items': 'stretch' }}>
          <For each={FEEDBACK_ORDER}>
            {(kind) => (
              <Toast
                class="toast--inline"
                kind={kind}
                message={`${FEEDBACK_LABEL[kind]}反馈样例`}
                detail={`自动消失 ${FEEDBACK_DURATION_MS[kind] / 1000} 秒`}
                duration={0}
              />
            )}
          </For>
        </div>
      </section>

      <section class="gallery__card">
        <h2 class="gallery__title">9 · 图标</h2>
        <p class="gallery__note">Lucide 线稿，尺寸跟字号走，禁止 emoji 当图标。</p>
        <div class="gallery__row">
          <For
            each={[
              'activity',
              'circle-check',
              'circle-alert',
              'circle-slash',
              'file-text',
              'list-tree',
              'list-checks',
              'clipboard-list',
              'send',
              'refresh-cw',
              'search',
              'filter',
              'hash',
              'clock',
              'copy',
              'inbox',
              'panel-right',
              'server',
              'wifi-off',
              'x',
            ] as const}
          >
            {(name) => (
              <span class="statusbar__item">
                <Icon name={name} size="lg" />
              </span>
            )}
          </For>
        </div>
      </section>
    </div>
  );
}
