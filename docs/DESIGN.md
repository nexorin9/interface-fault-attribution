# 设计系统 · 接口故障归因系统

> **令牌真源**：`design-system/tokens.css`（CSS 变量，主）+ `design-system/tokens.json`（机器可读副本）
> **用法说明**：`design-system/MASTER.md`（组件规格、状态语义对照、禁止写法）
> **硬约束**：`uis/UI_BASELINE.md` ｜ **选型决策**：round 根 `docs/ui-stack.md` 决策二
> **一致性校验**：`tests/test_tokens.ts`（令牌 CSS ↔ JSON 逐值比对，CI 可跑）

---

## 一、为什么是这一套

信息科集成岗的工位场景：窗口非最大化、单显示器、每天用 3–10 次、每次 3–15 分钟。要的不是好看的 dashboard，而是**密集但看得清的核查台**——一行就是一笔业务单号，一条状态就是一条待办。因此：

- **浅底而不是深底**：白天办公、长时间盯表格，深底反而不适（生成器初稿给的深色 OLED 方向已弃用）。
- **单一主色深青 `#0F5C6B`**：只用于主按钮、选中态、关键数据，不铺大面积背景。
- **语义四色专职专用**：danger / warning / success / info 只表达状态，不作装饰，且**必须与图标、文字同时出现**。
- **系统中文字体栈**：不联网加载中文字体，院内网通常出不去。
- **字号基数 14 而非 16**：核查类表格一屏要多行，14px 正文 + 13px 表格正文是密度与可读性的平衡点。

## 二、令牌清单

### 2.1 颜色

| 组 | 令牌 | 值 | 用途 |
|---|---|---|---|
| 中性 | `--color-bg-page` | `#F7F8F8` | 页面背景 |
| 中性 | `--color-bg-card` | `#FFFFFF` | 卡片 / 表格面板 |
| 中性 | `--color-bg-subtle` | `#F1F3F4` | 表头、分组底色 |
| 中性 | `--color-bg-hover` | `#F4F6F7` | 表格行悬停 |
| 中性 | `--color-bg-selected` | `#E6F1F2` | 选中行、选中侧栏项 |
| 中性 | `--color-bg-disabled` | `#F1F3F4` | 禁用态底色 |
| 中性 | `--color-border` | `#E3E7EA` | 分隔线（1px hairline） |
| 中性 | `--color-border-strong` | `#CFD6DB` | 输入框边框 |
| 文字 | `--color-text-primary` | `#1A1F24` | 主文字 |
| 文字 | `--color-text-secondary` | `#5B6670` | 说明、时间、来源 |
| 文字 | `--color-text-tertiary` | `#98A2AC` | 仅 placeholder 与禁用态 |
| 主色 | `--color-primary` | `#0F5C6B` | 主按钮、选中态、关键数据 |
| 主色 | `--color-primary-hover` / `-active` | `#0C4B58` / `#0A3E49` | 主色悬停 / 按下 |
| 主色 | `--color-primary-subtle` | `#E6F1F2` | 主色浅底（标签、选中行） |
| 语义 | `--color-danger` | `#B42318` | 失败、必须处理 |
| 语义 | `--color-warning` | `#B54708` | 待确认、临界、孤儿与歧义 |
| 语义 | `--color-success` | `#067647` | 通过、已闭环、已派单 |
| 语义 | `--color-info` | `#175CD3` | 提示、说明、降级提示 |
| 焦点 | `--color-ring` / `--color-ring-inverse` | `#0F5C6B` / `#FFFFFF` | 浅底 / 主色底上的焦点环 |

每个语义色另有 `-hover` / `-active` / `-subtle` / `-border` 四档，见 `tokens.css` 第 3 节。

**对比度抽检（正文级 ≥ 4.5:1）**：`#1A1F24` / 白 = 16.5:1 ｜ `#5B6670` / 白 = 5.8:1 ｜ `#0F5C6B` / 白 = 7.6:1 ｜ danger = 6.6:1 ｜ warning = 5.5:1 ｜ success = 5.7:1 ｜ info = 6.0:1。`#98A2AC` 仅用于占位与禁用态（2.6:1），不承载正文信息。

### 2.2 字号与行高

| 令牌 | rem | 等价 px | 用途 |
|---|---|---|---|
| `--text-2xs` | 0.6875rem | 11px | 辅助标记、单位、图表轴标签 |
| `--text-xs` | 0.75rem | 12px | 表头、辅助说明、标签 |
| `--text-sm` | 0.8125rem | 13px | 表格正文、紧凑列表、等宽日志行 |
| `--text-base` | 0.875rem | 14px | 正文、表单、按钮（基数 14） |
| `--text-lg` | 1rem | 16px | 区块标题、强调正文 |
| `--text-xl` | 1.25rem | 20px | 页面内小节标题 |
| `--text-2xl` | 1.625rem | 26px | 页面主标题 |
| `--text-3xl` | 2rem | 32px | 概览数字 |

- 行高：标题 `1.25`、正文 `1.5`、表格 `1.35`、数字卡片 `1.1`。
- 字重只用 400 / 500 / 600（700 以上中文会糊）。
- 全部以 `rem` 声明，尊重浏览器字号偏好（WCAG 1.4.4）。
- 数值列、金额、计数、时间戳、耗时一律 `tabular-nums`（`.tabular` 已封装）。

### 2.3 间距

4 为基数、8 为主格：`--space-1 4px` / `-2 8px` / `-3 12px` / `-4 16px` / `-5 20px` / `-6 24px` / `-8 32px` / `-10 40px` / `-12 48px`。

布局：左侧栏 `--layout-sidebar-width 240px` 固定，内容区自适应，最大宽 `--layout-content-max 1280px` 居中，页面边距 `--layout-page-padding 24px`。
表格：表头 `--table-header-height 40px`，行高标准 `36px` / 紧凑 `32px` / 可点击行 `44px`。

### 2.4 圆角、阴影、层级、动效

- 圆角：`--radius-sm 4px` / `-md 6px`（按钮默认） / `-lg 8px`（卡片） / `-xl 12px`（对话框） / `-pill 999px`。
- 阴影**只有三级**：`--shadow-card` / `--shadow-overlay` / `--shadow-modal`，超过即视为层级失控。
- 层级：`--z-sticky 10`（粘性表头） / `-drawer 20` / `-modal 30` / `-toast 40`。
- 动效四档：`--dur-1 120ms` / `-2 180ms` / `-3 240ms` / `-4 320ms`；缓动 `--ease-enter` / `--ease-exit` / `--ease-move`。

## 三、语义色与业务判定的固定对应

界面上的颜色不是装饰，是业务判定的编码。**每个状态同时给图标与文字**（WCAG 1.4.1：不得只靠颜色传达信息）。

| 判定类别 | 颜色令牌 | 图标 | 文字 | 出现位置 |
|---|---|---|---|---|
| `needs_resend` 需补发 | `--color-danger` | ↻ | 需补发 | 影响面清单「判定」列 |
| `orphan` 孤儿（找不到业务单号） | `--color-warning` | ? | 孤儿 | 事件树徽标 + 待人工清单 |
| `ambiguous` 歧义（多笔候选） | `--color-warning` | ± | 歧义 | 事件树徽标 + 待人工清单 |
| `degrade` 降级（模型不可达，规则对账） | `--color-info` | ⌁ | 待人工判读 | 结论单顶部提示条 |
| `settled` 已成功投递 | `--color-success` | ✓ | 已投递 | 影响面清单「判定」列 |
| `queued` 已排队待重投 | `--color-info` | ⋯ | 待重投 | 底部状态条 |

> 上表中的图标列是**图标语义说明**（该用哪一类图形），交付时统一从 Lucide 取 SVG，不得用这些字符直接当图标渲染。

## 四、动效只在这三处用

1. `--dur-1 120ms` —— 按钮按下位移 `translateY(1px)` + 阴影收紧、勾选切换。
2. `--dur-3 240ms` —— 右侧证据面板 / 结论单草稿进出（位移 ≤ 24px + 透明度 0→1，`--ease-enter`）。
3. `--dur-4 320ms` —— 视图切换（事件树 ⇄ 影响面清单 ⇄ 结论单预览）。

其余全部静态。`--dur-2 180ms` 只用于悬停底色与 tooltip 淡入，不构成第四处结构性动效。

**唯一的循环动效**：按钮加载转圈（`.btn__spinner`，`--dur-4` linear infinite）。
骨架屏**不加**循环高光 —— 循环动画是最典型的「动效超过三处」来源，
而骨架要传达的只是「在读」，静态浅灰条加一句文案已经够。
`tests/test_state_feedback.ts` 断言全项目 `infinite` 动画恰好一处。

**禁止**：无限循环装饰动效、用动效掩盖加载慢、每个元素都加动效、动 `width` / `height` / `top` / `left`（改 `transform` 与 `opacity`）。

**降级**：`tokens.css` 与 `app.css` 末尾的 `@media (prefers-reduced-motion: reduce)` 把所有动画与过渡降到 `0.01ms`，只保留最终状态且不改变布局。
降级块另外把 `.btn__spinner` 的 `animation` 置 `none`（保留那道缺口形状，转圈不再转）与 `.toast` 的 `animation` 置 `none`（取消进场位移）。

## 四·一、三态与四类反馈（任务 38 落定）

### 三态互斥，判据分明

| 态 | 判据 | 界面给什么 | 组件 |
|---|---|---|---|
| 加载 | 数据还没到 | 静态骨架 + 一句在做什么 | `LoadingState` |
| 空 | 数据到了，确实没有 | 一句说明 + 一个下一步动作 | `EmptyState` |
| 错 | 取数 / 解析失败 | 错误码 + 可复制的排查提示 + 重试 | `ErrorState` |

**先判有没有数据，再判数据对不对**。顺序反了就会出现「正在读」时显示「暂无日志」这种骗人的界面 —— 事件树已按此分开（取数中出骨架，不出空态）。

### 四类反馈，一种形态

| 反馈 | 图标 | 语义 | 自动消失 | 朗读 |
|---|---|---|---|---|
| 成功 | `circle-check` | 已派单 | 4 秒 | polite |
| 失败 | `circle-x` | 没成，要人介入 | 8 秒 | **assertive** |
| 降级 | `circle-alert` | 模型不可达，规则对账结论 | 8 秒 | polite |
| 待重投 | `clock` | 出站没成功，已进队列 | 6 秒 | polite |

失败与降级停得久一点：值班工程师要把错误码抄走贴进工单。
四类的定义、时长、图标、朗读紧急度集中在 `src/renderer/state-feedback.ts`，**只有这一处**。

### 焦点纪律

- 焦点环统一 `var(--focus-ring-width)` + `var(--color-ring)`，主色底上用 `--color-ring-inverse`。
- 落在滚动容器里的可聚焦项（事件树条目、影响面清单行、Toast 关闭键）用 **inset** 焦点环
  （`outline-offset: calc(-1 * var(--focus-ring-width))`），否则会被容器裁掉一半。
- 自定义可点元素（非原生 `button`）必须带 `tabindex="0"` 与回车 / 空格处理，
  且 DOM 顺序与视觉顺序一致（顶栏 → 事件树 → 清单 → 证据 → 结论单 → 确认面板）。

### 状态不靠颜色单打独斗（WCAG 1.4.1）

每个 `Badge` 必须带文字标签（`label` 是必填属性，源码机检再扫一遍）；
四类反馈的图标形状互不相同；状态条同时给图标与文字。

## 五、禁用写法

| 禁止 | 正确做法 |
|---|---|
| 写死 `#0F5C6B`、`font-size: 14px`、`padding: 16px` | `var(--color-primary)`、`var(--text-base)`、`var(--space-4)` |
| 用 emoji 当图标 | Lucide SVG（14 / 16 / 20 三档） |
| `outline: none` 了事 | `var(--focus-ring-width) solid var(--color-ring)` + `--focus-ring-offset` |
| 用颜色单独表示状态 | 颜色 + 图标 + 文字三者齐备 |
| 一屏两个同权重主按钮 | 每屏一个主角，其余降级为次级按钮 |
| 给含文字元素设固定高度 | 用 min-height，让文字放大不溢出（WCAG 1.4.12） |
| 深色模式靠反相实现 | 深浅两套独立令牌（本轮只交付浅色一套） |
| 引入需要联网加载的字体 | 系统中文字体栈 |
| 在调用点自定反馈时长 / 文案 | 从 `state-feedback.ts` 取 |

**允许的例外**：`0`、`1px`（hairline）、`100%`。

## 六、机检

```bash
# UI 体检：令牌存在、裸色值、emoji 图标、焦点态、降级块、tabular-nums
python3 ../cf_ui_ref.py --audit .

# 令牌一致性：tokens.css ↔ tokens.json 逐值比对 + 必备规则块 + 无 px 字号
npm test -- tests/test_tokens.ts

# 三态与反馈契约：四类反馈、时长、朗读、焦点纪律、键盘可达、WCAG 1.4.1
npm test -- tests/test_state_feedback.ts
```

## 七、后续任务引用

- **任务 3（视觉骨架）**：用本套令牌搭主屏灰度骨架，七态齐备，**不接业务逻辑**。
- **任务 35–37（核心界面）**：事件树 / 影响面清单 / 证据面板 / 结论单 / 确认面板一律引用令牌。
- **任务 38（状态与打磨）**：已落 —— 三态与四类反馈统一到 `state-feedback.ts`，`:focus-visible` 补齐，图标全为 Lucide SVG，`--audit` 0 error。
- **任务 44（真实截图）**：按 1440 / 1024 / 768 / 390 四视口 + 空态 / 错态 / 加载态采集。
