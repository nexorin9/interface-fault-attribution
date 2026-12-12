import { Show, createSignal, type JSX } from 'solid-js';
import { Button } from './Button';
import { Icon } from './Icon';
import type { IconName } from './icons';
import { copyToClipboard, COPY_FEEDBACK_MS } from '../clipboard';

/**
 * 错态：错误码 + 可复制的排查提示 + 一个重试动作。
 *
 * ── 三态里的第三态 ────────────────────────────────────────────────────────
 *
 * 错态的判据是「**取数或解析失败**」，与空态严格分开。
 * 错态必须写清三件事：
 *
 * 1. **错在哪**（标题与说明）；
 * 2. **怎么改**（排查提示，能直接贴进工单或群里）；
 * 3. **现在能做什么**（重试按钮）。
 *
 * 排查提示给的是**可复制的纯文本**，不是图片、不是只能看的排版 ——
 * 值班工程师排查时要把这段话发给厂商工程师，抄一遍就够，不该再手打。
 */
export interface ErrorStateProps {
  icon?: IconName;
  /** 短标题 */
  title: string;
  /** 错误码，如 ITSM_TIMEOUT / HIS_DSN_UNREACHABLE */
  code?: string;
  /** 错在哪 */
  description: string;
  /** 怎么改：可复制的排查提示 */
  remedy?: string;
  /** 动作按钮 */
  action?: JSX.Element;
  /** 重试回调；给了就自带一个重试按钮 */
  onRetry?: () => void;
  /** 是否给排查提示加「复制」按钮（默认给） */
  copyable?: boolean;
  class?: string;
}

export function ErrorState(props: ErrorStateProps) {
  const [copied, setCopied] = createSignal<'idle' | 'ok' | 'failed'>('idle');

  /**
   * 复制排查提示（含错误码）。
   *
   * 复制失败要如实说「复制失败」，不能假装成功 —— 值班工程师会拿着
   * 一段空文本去贴工单。
   */
  const handleCopy = (): void => {
    const payload = [props.code ? `[${props.code}]` : '', props.description, props.remedy ?? '']
      .filter((part) => part !== '')
      .join('\n');
    const ok = copyToClipboard(payload);
    setCopied(ok ? 'ok' : 'failed');
    setTimeout(() => {
      setCopied('idle');
    }, COPY_FEEDBACK_MS);
  };

  return (
    <div class={`state state--error${props.class ? ` ${props.class}` : ''}`} role="alert">
      <div class="state__icon" aria-hidden="true">
        <Icon name={props.icon ?? 'triangle-alert'} size="lg" />
      </div>
      <p class="state__title">{props.title}</p>
      <Show when={props.code}>
        <p class="state__code tabular">{props.code}</p>
      </Show>
      <p class="state__desc">{props.description}</p>
      <Show when={props.remedy}>
        <div class="state__remedy-wrap">
          <pre class="state__remedy">{props.remedy}</pre>
          <Show when={props.copyable !== false}>
            <Button
              size="sm"
              variant="ghost"
              icon="copy"
              title="复制排查提示（含错误码），直接贴进工单或群消息"
              onClick={handleCopy}
            >
              {copied() === 'ok' ? '已复制' : copied() === 'failed' ? '复制失败' : '复制排查提示'}
            </Button>
          </Show>
        </div>
      </Show>
      <Show when={props.action}>
        <div class="state__action">{props.action}</div>
      </Show>
      <Show when={!props.action && props.onRetry}>
        <div class="state__action">
          <Button variant="secondary" icon="refresh-cw" onClick={() => props.onRetry?.()}>
            重试
          </Button>
        </div>
      </Show>
    </div>
  );
}
