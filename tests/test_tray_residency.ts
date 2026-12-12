import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildTrayMenu,
  formatBadge,
  nextUnseenCount,
  resolveCloseAction,
  shouldHideToTray,
  TRAY_BADGE_LIMIT,
  trayTooltip,
  type TrayActionId,
} from '../src/main/tray-core';
import { RuntimeStatusProvider } from '../src/main/runtime-status';
import {
  buildRuntimeStatus,
  describeQueue,
  runtimeStatusAlerts,
  WATCHER_STATE_LABEL,
  type RuntimeStatus,
} from '../src/core/runtime-status';
import {
  countPendingEvents,
  filterEventNodes,
  type EventNodeView,
} from '../src/renderer/impact-view';
import {
  directoryName,
  formatMoment,
  summarizeSources,
  toStatusSegments,
} from '../src/renderer/status-view';

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));

/**
 * 桌面常驻形态的机检：托盘 · 常驻语义 · 运行态 · 状态条。
 *
 * 本产品的形态是「桌面常驻小工具」——**窗口不是唯一形态**。
 * 这份测试守的就是这件事：托盘菜单、角标、关窗口退不退、
 * 后台队列看不看得见，四样都必须有明确口径，不能靠肉眼验。
 */

describe('托盘菜单：四项，顺序按值班工程师的动作排', () => {
  it('菜单项固定为「打开主窗 / 查看待人工 / 立即归因 / 退出」', () => {
    const menu = buildTrayMenu({
      unseen_events: 0,
      pending_manual: 0,
      watcher_state: 'listening',
    });
    expect(menu.map((entry) => entry.id)).toEqual<TrayActionId[]>([
      'open',
      'pending',
      'attribute',
      'quit',
    ]);
    expect(menu.map((entry) => entry.label)).toEqual([
      '打开主窗',
      '查看待人工',
      '立即归因',
      '退出',
    ]);
  });

  it('「查看待人工」永远可点，附注写明条数（0 条也不置灰）', () => {
    const menu = buildTrayMenu({
      unseen_events: 0,
      pending_manual: 0,
      watcher_state: 'listening',
    });
    const pending = menu.find((entry) => entry.id === 'pending');
    expect(pending?.enabled).toBe(true);
    expect(pending?.detail).toBe('0 条');

    const busy = buildTrayMenu({
      unseen_events: 3,
      pending_manual: 7,
      watcher_state: 'listening',
    });
    expect(busy.find((entry) => entry.id === 'pending')?.detail).toBe('7 条');
  });

  it('「立即归因」在投递目录未配置时不可点，并写明原因', () => {
    const menu = buildTrayMenu({
      unseen_events: 0,
      pending_manual: 0,
      watcher_state: 'unconfigured',
    });
    const attribute = menu.find((entry) => entry.id === 'attribute');
    expect(attribute?.enabled).toBe(false);
    expect(attribute?.detail).toBe('未配置投递目录');
  });

  it('投递目录已配置时「立即归因」可点', () => {
    for (const state of ['listening', 'error', 'stopped'] as const) {
      const menu = buildTrayMenu({
        unseen_events: 0,
        pending_manual: 0,
        watcher_state: state,
      });
      expect(
        menu.find((entry) => entry.id === 'attribute')?.enabled,
        `${state} 状态下不该禁用立即归因`,
      ).toBe(true);
    }
  });
});

describe('托盘角标：只增不减，清零靠「人看见了」', () => {
  it('角标数字：0 不显示，超过上限显示 99+', () => {
    expect(formatBadge(0)).toBe('');
    expect(formatBadge(-3)).toBe('');
    expect(formatBadge(3)).toBe('3');
    expect(formatBadge(TRAY_BADGE_LIMIT)).toBe(String(TRAY_BADGE_LIMIT));
    expect(formatBadge(TRAY_BADGE_LIMIT + 1)).toBe('99+');
  });

  it('未读事件数累加，不因新事件到来而清零', () => {
    expect(nextUnseenCount(0, 3)).toBe(3);
    expect(nextUnseenCount(3, 2)).toBe(5);
    expect(nextUnseenCount(3, 0)).toBe(3);
    expect(nextUnseenCount(Number.NaN, 2)).toBe(2);
  });

  it('tooltip 说清三件事：程序在干什么、积压多少、新事件多少', () => {
    const tip = trayTooltip({
      unseen_events: 4,
      pending_manual: 2,
      watcher_state: 'listening',
    });
    expect(tip).toContain('接口故障归因');
    expect(tip).toContain('待人工 2 条');
    expect(tip).toContain('新事件 4 条');
  });

  it('监听异常与未配置目录在 tooltip 里说人话', () => {
    expect(
      trayTooltip({ unseen_events: 0, pending_manual: 0, watcher_state: 'error' }),
    ).toContain('监听异常');
    expect(
      trayTooltip({ unseen_events: 0, pending_manual: 0, watcher_state: 'unconfigured' }),
    ).toContain('未配置投递目录');
  });
});

describe('关窗口语义：关窗口 ≠ 退出', () => {
  it('三平台都退到托盘（macOS / Windows / Linux）', () => {
    expect(shouldHideToTray('darwin')).toBe(true);
    expect(shouldHideToTray('win32')).toBe(true);
    expect(shouldHideToTray('linux')).toBe(true);
  });

  it('正在退出时关窗口 ⇒ 直接退出（托盘「退出」这条路）', () => {
    expect(resolveCloseAction('darwin', true)).toBe('quit');
    expect(resolveCloseAction('win32', true)).toBe('quit');
  });

  it('没在退出时关窗口 ⇒ 退到托盘，程序继续监听', () => {
    expect(resolveCloseAction('darwin', false)).toBe('hide-to-tray');
    expect(resolveCloseAction('win32', false)).toBe('hide-to-tray');
    expect(resolveCloseAction('linux', false)).toBe('hide-to-tray');
  });
});

describe('运行态提供器：托盘与状态条取同一份', () => {
  it('排到一条工作 ⇒ 批次与记录数累加，状态转「监听中」', () => {
    const provider = new RuntimeStatusProvider();
    expect(provider.getStatus().watcher.state).toBe('unconfigured');
    provider.noteBatch({ files: 1, records: 12, at: '2026-12-10T07:36:58.305Z' });
    const status = provider.getStatus();
    expect(status.watcher.state).toBe('listening');
    expect(status.watcher.batches).toBe(1);
    expect(status.watcher.records).toBe(12);
    expect(status.watcher.last_batch_at).toBe('2026-12-10T07:36:58.305Z');
  });

  it('出错 ⇒ 状态转异常并记下原因（界面上要能看到为什么）', () => {
    const provider = new RuntimeStatusProvider();
    provider.noteError('投递目录不存在：/var/log/esb');
    const status = provider.getStatus();
    expect(status.watcher.state).toBe('error');
    expect(status.watcher.last_error).toBe('投递目录不存在：/var/log/esb');
    expect(status.watcher.errors).toBe(1);
    expect(runtimeStatusAlerts(status)).toContain('投递目录不存在：/var/log/esb');
  });

  it('队列水位不接受负数；丢弃数被显式摆出来（契约恒为 0）', () => {
    const provider = new RuntimeStatusProvider();
    provider.setQueue({ pending: -5, capacity: 1028, dropped: 0 });
    const status = provider.getStatus();
    expect(status.queue.pending).toBe(0);
    expect(status.queue.capacity).toBe(1028);
    expect(status.queue.dropped).toBe(0);
    // 丢弃数为 0 ⇒ 不报丢弃告警（未配置目录那条另算，见下条）。
    expect(runtimeStatusAlerts(status)).not.toContain('队列丢弃 0 条（契约上应为 0，请查背压实现）');
  });

  it('丢弃数不为 0 ⇒ 报警（契约上不该发生，发生就必须被看见）', () => {
    const provider = new RuntimeStatusProvider();
    provider.setWatcherState('listening', '/var/log/esb');
    provider.setQueue({ pending: 0, capacity: 1028, dropped: 2 });
    expect(runtimeStatusAlerts(provider.getStatus())).toContain(
      '队列丢弃 2 条（契约上应为 0，请查背压实现）',
    );
  });

  it('未配置投递目录也要说清（后台没在监听 ≠ 一切正常）', () => {
    const provider = new RuntimeStatusProvider();
    expect(runtimeStatusAlerts(provider.getStatus())).toContain(
      '未配置网关日志投递目录，程序没有在监听任何东西',
    );
  });

  it('归因完成 ⇒ 记下时刻，未读事件数增加；看过之后清零', () => {
    const provider = new RuntimeStatusProvider();
    provider.noteAttribution(3, '2026-12-10T08:00:00.000Z');
    expect(provider.getUnseenEvents()).toBe(3);
    expect(provider.getStatus().last_attribution_at).toBe('2026-12-10T08:00:00.000Z');
    provider.markSeen();
    expect(provider.getUnseenEvents()).toBe(0);
  });

  it('常驻标志由主进程写入（托盘建不起来时为 false）', () => {
    const provider = new RuntimeStatusProvider();
    expect(provider.getStatus().resident).toBe(false);
    provider.setResident(true);
    expect(provider.getStatus().resident).toBe(true);
  });

  it('空运行态也可构造，四段状态齐全（不返回 undefined）', () => {
    const status = buildRuntimeStatus();
    expect(status.watcher.state).toBe('unconfigured');
    expect(status.queue).toEqual({ pending: 0, capacity: 0, dropped: 0 });
    expect(status.last_attribution_at).toBeNull();
    expect(status.sources).toEqual([]);
    expect(status.resident).toBe(false);
  });

  it('监听状态都有中文短名（状态不靠颜色单打独斗）', () => {
    for (const state of ['unconfigured', 'listening', 'error', 'stopped'] as const) {
      expect(WATCHER_STATE_LABEL[state].length).toBeGreaterThan(0);
    }
  });

  it('队列深度的中文说法给出容量', () => {
    expect(describeQueue({ pending: 3, capacity: 1028, dropped: 0 })).toBe('待处理 3 / 容量 1028');
    expect(describeQueue({ pending: 3, capacity: 0, dropped: 0 })).toBe('待处理 3');
  });
});

describe('底部状态条：把运行态摊成人话', () => {
  const status: RuntimeStatus = buildRuntimeStatus({
    watcher: { state: 'listening', dir: '/var/log/esb/gateway', batches: 4, records: 120 },
    queue: { pending: 2, capacity: 1028, dropped: 0 },
    last_attribution_at: '2026-12-10T08:00:00.000Z',
    sources: [
      { id: 'file-drop', label: '网关日志', state: 'ready', available: true },
      { id: 'sql-view', label: 'HIS 只读视图', state: 'configured', available: true },
      { id: 'http-itsm', label: '院内 ITSM', state: 'unavailable', available: false, reason: '未配置 CF_ITSM_TOKEN' },
    ],
    resident: true,
  });

  it('五段齐全：常驻 / 投递目录 / 队列 / 数据源 / 最近归因', () => {
    const segments = toStatusSegments({ status });
    expect(segments.map((segment) => segment.key)).toEqual([
      'resident',
      'watcher',
      'queue',
      'sources',
      'last-attribution',
    ]);
  });

  it('投递目录段给目录名与监听状态（完整路径在 title 里）', () => {
    const segment = toStatusSegments({ status }).find((item) => item.key === 'watcher');
    expect(segment?.value).toBe('gateway · 监听中');
    expect(segment?.title).toBe('/var/log/esb/gateway');
    expect(segment?.tone).toBe('success');
  });

  it('队列段给出待处理与容量', () => {
    const segment = toStatusSegments({ status }).find((item) => item.key === 'queue');
    expect(segment?.value).toBe('待处理 2 / 容量 1028');
  });

  it('数据源段：就绪数与每个源的说法都在（title 里逐源列清）', () => {
    const segment = toStatusSegments({ status }).find((item) => item.key === 'sources');
    expect(segment?.value).toBe('1/3 就绪');
    expect(segment?.title).toContain('网关日志 已接入');
    expect(segment?.title).toContain('HIS 只读视图 已配置');
    expect(segment?.title).toContain('院内 ITSM 未配置 CF_ITSM_TOKEN');
    // 有源不可用 ⇒ 色调要提示，但颜色不是唯一承载（文字已经写清）。
    expect(segment?.tone).toBe('warning');
  });

  it('最近归因段用院内看表习惯的格式', () => {
    const segment = toStatusSegments({ status }).find((item) => item.key === 'last-attribution');
    expect(segment?.value).toBe('2026-12-10 08:00:00');
  });

  it('运行态取不到 ⇒ 明说不可用，不拿旧值充数，也不整条隐藏', () => {
    const segments = toStatusSegments({ error: '当前环境没有运行态通道' });
    expect(segments).toHaveLength(1);
    expect(segments[0]?.key).toBe('runtime');
    expect(segments[0]?.value).toBe('不可用');
    expect(segments[0]?.title).toContain('当前环境没有运行态通道');
  });

  it('时刻与目录名的口径固定', () => {
    expect(formatMoment(null)).toBe('尚无');
    expect(formatMoment('')).toBe('尚无');
    expect(formatMoment('2026-12-10T08:00:00.000Z')).toBe('2026-12-10 08:00:00');
    expect(directoryName('/var/log/esb/gateway')).toBe('gateway');
    expect(directoryName(null)).toBe('未配置');
  });

  it('源摘要：三源全通时说 3/3 就绪', () => {
    const summary = summarizeSources([
      { id: 'a', label: 'A', state: 'ready', available: true },
      { id: 'b', label: 'B', state: 'ready', available: true },
      { id: 'c', label: 'C', state: 'ready', available: true },
    ]);
    expect(summary.summary).toBe('3/3 就绪');
    expect(summary.tone).toBe('success');
  });
});

describe('待人工总集：托盘「查看待人工」要能落到界面上', () => {
  const nodes: EventNodeView[] = [
    { id: 'a', state: 'located', interfaceCode: 'IF_A', errorCode: 'E1', businessKey: 'JS1', occurredAt: '2026-12-10 01:00:00', verdict: 'settled', evidenceCount: 1 },
    { id: 'b', state: 'orphan', interfaceCode: 'IF_B', errorCode: 'E2', occurredAt: '2026-12-10 01:00:00', verdict: 'orphan', evidenceCount: 1 },
    { id: 'c', state: 'ambiguous', interfaceCode: 'IF_C', errorCode: 'E3', businessKey: 'JS2 | JS3', occurredAt: '2026-12-10 01:00:00', verdict: 'ambiguous', evidenceCount: 2 },
    { id: 'd', state: 'degraded', interfaceCode: 'IF_D', errorCode: 'E4', businessKey: 'JS4', occurredAt: '2026-12-10 01:00:00', verdict: 'queued', evidenceCount: 1 },
  ];

  it('pending 过滤 ⇒ 孤儿 + 歧义 + 降级（已定位的不在内）', () => {
    const filtered = filterEventNodes(nodes, { state: 'pending' });
    expect(filtered.map((node) => node.id)).toEqual(['b', 'c', 'd']);
  });

  it('待人工条数与过滤结果一致', () => {
    expect(countPendingEvents(nodes)).toBe(3);
    expect(countPendingEvents(filterEventNodes(nodes, { state: 'pending' }))).toBe(3);
  });

  it('单态过滤仍然照旧（不回归）', () => {
    expect(filterEventNodes(nodes, { state: 'orphan' }).map((node) => node.id)).toEqual(['b']);
    expect(filterEventNodes(nodes, { state: 'all' })).toHaveLength(4);
  });
});

describe('界面装配：状态条真的挂上了，键真的能按', () => {
  const appSource = readFileSync(join(PROJECT_ROOT, 'src/renderer/App.tsx'), 'utf-8');
  const statusBarSource = readFileSync(
    join(PROJECT_ROOT, 'src/renderer/screens/StatusBar.tsx'),
    'utf-8',
  );
  const css = readFileSync(join(PROJECT_ROOT, 'src/renderer/styles/app.css'), 'utf-8');

  it('主屏挂了 <StatusBar />，且在右栏之后（Tab 顺序：顶栏 → 树 → 清单 → 右栏 → 状态条）', () => {
    expect(appSource).toMatch(/<StatusBar/);
    const confirmAt = appSource.indexOf('<ConfirmPanel');
    const statusAt = appSource.indexOf('<StatusBar');
    expect(confirmAt).toBeGreaterThan(-1);
    expect(statusAt).toBeGreaterThan(confirmAt);
  });

  it('状态条有 aria-label（读屏能定位到这一条）', () => {
    expect(statusBarSource).toMatch(/aria-label="运行状态"/);
  });

  it('状态条用图标库，不用 emoji 当图标', () => {
    expect(statusBarSource).toMatch(/<Icon /);
    expect(statusBarSource).not.toMatch(/[\u{1F300}-\u{1FAFF}☀-➿]/u);
  });

  it('样式只引用令牌，不写裸色值与裸字号', () => {
    const block = css.slice(css.indexOf('.runtimebar'), css.indexOf('=== 16. 响应式'));
    expect(block).not.toMatch(/#[0-9A-Fa-f]{3,8}\b/);
    expect(block).not.toMatch(/font-size:\s*\d+px/);
    expect(block).toMatch(/var\(--space-2\)/);
    expect(block).toMatch(/var\(--color-border\)/);
  });

  it('应用骨架是三行：顶栏 / 主区 / 底部状态条', () => {
    expect(css).toMatch(/grid-template-rows:\s*auto minmax\(0, 1fr\) auto/);
  });

  it('Esc 收起证据面板，Ctrl / Cmd + Enter 提交确认（键盘可达）', () => {
    expect(appSource).toMatch(/event\.key === 'Escape'/);
    expect(appSource).toMatch(/\(event\.ctrlKey \|\| event\.metaKey\) && event\.key === 'Enter'/);
    expect(appSource).toMatch(/addEventListener\('keydown'/);
    expect(appSource).toMatch(/removeEventListener\('keydown'/);
  });

  it('托盘「查看待人工」「立即归因」两条动作在渲染层有落点', () => {
    expect(appSource).toMatch(/onFocusPending/);
    expect(appSource).toMatch(/onRefresh/);
    expect(appSource).toMatch(/setStateFilter\('pending'\)/);
  });
});

describe('托盘图标：PNG 真实存在且形状合法', () => {
  it('图标文件在位，且是 32×32 的 PNG', () => {
    const png = readFileSync(join(PROJECT_ROOT, 'assets/tray-icon.png'));
    // PNG 签名
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // IHDR：宽高
    expect(png.readUInt32BE(16)).toBe(32);
    expect(png.readUInt32BE(20)).toBe(32);
    // 位深 8、颜色类型 6（RGBA）
    expect(png.readUInt8(24)).toBe(8);
    expect(png.readUInt8(25)).toBe(6);
  });

  it('生成脚本可重跑（同样的输入 ⇒ 同样的字节）', () => {
    const script = readFileSync(join(PROJECT_ROOT, 'scripts/gen-tray-icon.ts'), 'utf-8');
    // 脚本里没有随机数与时间戳 ⇒ 输出确定
    expect(script).not.toMatch(/Math\.random/);
    expect(script).not.toMatch(/Date\.now/);
    expect(script).not.toMatch(/new Date\(/);
  });
});

describe('四视口机检与文档：这两样都得在位', () => {
  it('四视口机检脚本存在，且覆盖 1440 / 1024 / 768 / 390 四档', () => {
    const script = readFileSync(join(PROJECT_ROOT, 'scripts/check-viewports.ts'), 'utf-8');
    for (const width of [1440, 1024, 768, 390]) {
      expect(script, `机检没覆盖 ${width} 宽`).toContain(`width: ${width}`);
    }
    // 量的是「横向溢出 / 越界 / 重叠」三件事，不是截个图看看
    expect(script).toMatch(/pageOverflow/);
    expect(script).toMatch(/overlaps\(/);
    // 不合格要非零退出
    expect(script).toMatch(/process\.exitCode = 1/);
  });

  it('npm 脚本已挂上（四视口机检与托盘图标生成）', () => {
    const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf-8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['check:viewports']).toContain('check-viewports.ts');
    expect(pkg.scripts['icons:tray']).toContain('gen-tray-icon.ts');
  });

  it('README 里写清了托盘常驻与运行态状态条（用户看得懂的那部分）', () => {
    const readme = readFileSync(join(PROJECT_ROOT, 'README.md'), 'utf-8');
    expect(readme).toContain('打开主窗');
    expect(readme).toContain('查看待人工');
    expect(readme).toContain('立即归因');
    expect(readme).toContain('托盘常驻');
    expect(readme).toContain('npm run check:viewports');
    // README 不得出现上游开源项目名（github-seed 硬约束）
    expect(readme).not.toMatch(/macro\/|agent_session|block-agent/i);
  });
});
