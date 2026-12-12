# 设计系统主文件 · 接口故障归因系统

> **初稿来源**：`python3 cf_ui_ref.py --design-system -p "接口故障归因系统" --query "hospital operations desktop incident triage" --stack electron`
> 生成器给出的通用方向（深底 OLED、Playfair 衬线正文、Google Fonts CDN、GSAP 波浪动效）**与 `uis/UI_BASELINE.md` 冲突，已按医院场景整体改写**。
> 改写依据：`uis/UI_BASELINE.md`（硬约束）+ `docs/ui-stack.md` 决策二。
> **权威令牌**：`design-system/tokens.css`（CSS 变量，主）与 `design-system/tokens.json`（机器可读副本）。本文件是**说明与用法**，数值一律以令牌文件为准。

**Design Dials**：Variance 5/10（克制） ｜ Motion 4/10（标准） ｜ Density 7/10（核查类偏密）

---

## 一、三条不可谈判

1. **令牌先行**：颜色 / 字号 / 间距 / 圆角 / 阴影 / 动效时长一律引用 `var(--…)`。代码里除 `0`、`1px`、`100%` 外不得出现裸值。
2. **一屏一个主角**：主屏主角是《影响面清单》。出现两个同权重主按钮即降级一个。
3. **七态齐备**：默认 / 悬停 / 按下 / 焦点可见 / 禁用 / 加载 / 空与错，一个交互元素缺一态即未做完。

## 二、色彩

| 角色 | 令牌 | 值 | 说明 |
|---|---|---|---|
| 页面背景 | `--color-bg-page` | `#F7F8F8` | 比纯白柔和，长时间看不刺眼 |
| 卡片背景 | `--color-bg-card` | `#FFFFFF` | 靠 hairline 与轻阴影分层 |
| 分隔线 | `--color-border` | `#E3E7EA` | 1px hairline |
| 主文字 | `--color-text-primary` | `#1A1F24` | 不用纯黑 |
| 次要文字 | `--color-text-secondary` | `#5B6670` | 说明、时间、来源 |
| 占位文字 | `--color-text-tertiary` | `#98A2AC` | 仅 placeholder 与禁用态 |
| **主色（唯一）** | `--color-primary` | `#0F5C6B` | 深青（医院识别色系），只用于主按钮 / 选中态 / 关键数据 |
| danger | `--color-danger` | `#B42318` | 失败、必须处理 |
| warning | `--color-warning` | `#B54708` | 待确认、临界、孤儿与歧义事件 |
| success | `--color-success` | `#067647` | 通过、已闭环、已派单 |
| info | `--color-info` | `#175CD3` | 提示、说明、降级提示 |

**语义四色与业务语义的固定对应**（本产品特有，改动前先看 `docs/ui-stack.md`）：

| 判定类别 | 颜色 | 必须同时给的图标 / 文字 |
|---|---|---|
| `needs_resend`（需补发） | danger | 图标「↻」+ 文字「需补发」 |
| `orphan`（孤儿，找不到业务单号） | warning | 图标「?」+ 文字「孤儿」 |
| `ambiguous`（歧义，多笔候选） | warning | 图标「±」+ 文字「歧义」 |
| `degrade`（模型不可达，规则对账） | info | 图标「⌁」+ 文字「待人工判读」 |
| `settled`（已成功投递） | success | 图标「✓」+ 文字「已投递」 |
| `queued`（已排队待重投） | info | 图标「⋯」+ 文字「待重投」 |

> **状态不得只靠颜色承载**（WCAG 1.4.1）：色盲用户分不出红绿，每处状态必须有图标或文字。

**禁止**：纯黑 `#000` 做正文、饱和原色（`#FF0000` 一类）、渐变页面背景、玻璃拟态、超过 5 个语义色、用颜色单独承载含义。

## 三、字体

- **正文**：`var(--font-sans)` —— 系统中文栈（PingFang SC / HarmonyOS Sans SC / Source Han Sans SC / Microsoft YaHei），**不联网加载**（院内网通常出不去）。
- **等宽**：`var(--font-mono)` —— 只用于原始日志行、单号、金额、文件路径。
- **不使用** Playfair Display 等西文衬线做中文正文。
- **字号阶梯**（基数 14，见令牌 `--text-*`）：11 / 12 / 13 / 14 / 16 / 20 / 26 / 32，全部以 `rem` 声明。
- **字重**：只用 400 / 500 / 600。
- **数字对齐**：表格数值列、金额、计数、时间戳、耗时一律 `font-variant-numeric: tabular-nums`（`.tabular` 类已封装）。

## 四、间距与栅格

- 4 为基数，8 为主格：`--space-1 4px` … `--space-12 48px`。
- 左侧栏 `--layout-sidebar-width 240px` 固定，内容区自适应，最大宽 `--layout-content-max 1280px` 居中。
- 表格：表头 `--table-header-height 40px`；行高标准 36px / 紧凑 32px / 可点击行 44px。

## 五、组件规格（全部走令牌）

```css
/* 主按钮 —— 每屏最多一个 */
.btn-primary {
  height: var(--control-height-sm);
  padding: 0 var(--space-4);
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: var(--color-primary);
  color: var(--color-on-primary);
  font-size: var(--text-base);
  font-weight: var(--weight-medium);
  transition: background var(--dur-2) var(--ease-move),
              transform var(--dur-1) var(--ease-move);
}
.btn-primary:hover { background: var(--color-primary-hover); }
.btn-primary:active {
  background: var(--color-primary-active);
  transform: translateY(1px);           /* 按下位移 1px：最低成本的「按下去有反应」 */
  box-shadow: var(--shadow-card);
}
.btn-primary:disabled {
  background: var(--color-bg-disabled);
  color: var(--color-text-tertiary);
  cursor: not-allowed;
}

/* 次级按钮 —— 描边，不与主按钮抢视觉权重 */
.btn-secondary {
  height: var(--control-height-sm);
  padding: 0 var(--space-4);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-md);
  background: var(--color-bg-card);
  color: var(--color-text-primary);
  font-size: var(--text-base);
  transition: border-color var(--dur-2) var(--ease-move);
}
.btn-secondary:hover { border-color: var(--color-primary); color: var(--color-primary); }

/* 输入框 —— label 常驻上方，不用 placeholder 当 label */
.input {
  height: var(--control-height-sm);
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-sm);
  background: var(--color-bg-card);
  color: var(--color-text-primary);
  font-size: var(--text-base);
  transition: border-color var(--dur-2) var(--ease-move);
}
.input:focus { border-color: var(--color-border-focus); }
.input[aria-invalid='true'] { border-color: var(--color-danger); }

/* 卡片 —— 靠 hairline + 轻阴影分层，不靠大色块 */
.card {
  background: var(--color-bg-card);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
  padding: var(--space-4);
}

/* 表格 —— 核查类产品的主界面 */
.table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-table);
}
.table thead th {
  position: sticky;
  top: 0;
  z-index: var(--z-sticky);
  height: var(--table-header-height);
  padding: 0 var(--space-3);
  background: var(--color-bg-subtle);
  border-bottom: 1px solid var(--color-border);
  color: var(--color-text-secondary);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
  text-align: left;
}
.table tbody td {
  height: var(--table-row-height);
  padding: 0 var(--space-3);
  border-bottom: 1px solid var(--color-border);
  color: var(--color-text-primary);
}
.table tbody tr:hover { background: var(--color-bg-hover); }
.table tbody tr[aria-selected='true'] { background: var(--color-bg-selected); }
.table .num { text-align: right; font-variant-numeric: tabular-nums; }

/* 状态徽标 —— 颜色 + 图标 + 文字，三者齐备 */
.badge {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: 0 var(--space-2);
  border-radius: var(--radius-pill);
  border: 1px solid var(--color-border);
  background: var(--color-bg-subtle);
  color: var(--color-text-secondary);
  font-size: var(--text-xs);
  line-height: 20px;
}
.badge-danger { background: var(--color-danger-subtle); border-color: var(--color-danger-border); color: var(--color-danger); }
.badge-warning { background: var(--color-warning-subtle); border-color: var(--color-warning-border); color: var(--color-warning); }
.badge-success { background: var(--color-success-subtle); border-color: var(--color-success-border); color: var(--color-success); }
.badge-info { background: var(--color-info-subtle); border-color: var(--color-info-border); color: var(--color-info); }
```

**焦点态**：全局 `:focus-visible { outline: var(--focus-ring-width) solid var(--color-ring); outline-offset: var(--focus-ring-offset); }`，主色底上用 `--color-ring-inverse`。**禁止 `outline: none` 了事。**

## 六、动效（四档，只在三处使用）

| 令牌 | 时长 | 用在哪 |
|---|---|---|
| `--dur-1` | 120ms | 按钮按下位移 1px、勾选切换 |
| `--dur-2` | 180ms | 悬停底色、tooltip 淡入 |
| `--dur-3` | 240ms | 右侧证据面板 / 结论单草稿进出（位移 ≤ 24px + 透明度 0→1） |
| `--dur-4` | 320ms | 视图切换（事件 ⇄ 影响面清单 ⇄ 结论单预览） |

- 缓动：入场 `--ease-enter`、出场 `--ease-exit`、位移 `--ease-move`。
- 其余**全部静态**。禁止无限循环装饰动效、禁止用动效掩盖加载慢、禁止动 `width` / `height` / `top` / `left`。
- 降级：`@media (prefers-reduced-motion: reduce)` 已写在 `tokens.css`，动效降到 0.01ms 且布局不变。

## 七、图标

- 一律 **Lucide SVG**，按 14 / 16 / 20 三档随字号走，源码打包进 `assets/icons/`（不引运行时字体图标，避免首屏闪与离线加载失败）。
- **禁止把 emoji 当图标** —— 这是「像 demo」的最强信号。
- 图标与文字并排留 `--space-1`（4px）。

## 八、数据可视化

- 结论单本身是表格，**第一界面是表不是图**。若确需一张图，只做「受影响单据按接口分布」横向条形（ECharts），导出 SVG。
- 图表标题写结论（「今晚 3 个接口的失败集中在结算清单上传」），不写主题（「失败趋势」）；配图例 / 标签 / 形状，颜色不单独承载含义。
- 表格：粘性表头、行悬停、数值列右对齐 + `tabular-nums`、长文本截断加 title、**>200 行分页**、支持导出 CSV（脱敏）。
- 空态给文案与下一步动作，不给空白页：
  - 空态：「还没有待复核事件。把网关日志文件拖进来，或把投递目录指到 `CF_GW_LOG_DIR`。」+ 主按钮「选择日志文件」。
  - 错态：「只读视图连不上（Oracle ORA-12541）→ 检查 `CF_HIS_DSN` 与数据库白名单，或在设置里改用文件投递。」
  - 降级态：「模型服务不可达（超时 30s）→ 已降级为规则对账，结论标『待人工判读』，本轮不写回工单。」

## 九、禁止写法

- ❌ 裸色值 / 裸字号 / 裸间距（除 `0`、`1px`、`100%`）
- ❌ emoji 当图标
- ❌ `outline: none` 而不补焦点样式
- ❌ 用颜色单独承载含义
- ❌ 两个同权重主按钮（每屏一个主角）
- ❌ 给含文字的元素设固定高度（文字放大即溢出，WCAG 1.4.12）
- ❌ 深色模式靠反相实现；本轮不设深色主题，深浅两套令牌仍须齐全（跟随系统）

## 十、交付前自检

- [ ] 令牌文件存在（`design-system/tokens.css` / `design-system/tokens.json`）
- [ ] 源码中裸色值 ≤ 5 处，且都在令牌文件内
- [ ] 没有 emoji 充当图标
- [ ] 每个可交互元素有 `:focus-visible`
- [ ] 有 `prefers-reduced-motion` 降级块
- [ ] 表格数值列 `tabular-nums`
- [ ] 截图齐备：1440 / 1024 / 768 / 390 四视口 + 空态 / 错态 / 加载态
- [ ] 对比度抽检：正文与按钮文字均达 4.5:1
- [ ] README「概念 / 实测对照」引用真实截图，不是设计稿

机检：

```bash
python3 ../cf_ui_ref.py --audit .
```

## 十一、医院场景覆盖（`uis/UI_BASELINE.md` 优先，覆盖上方通用建议）

| 项 | 通用生成 | 本项目取值 |
|---|---|---|
| 主色 | 常为 `#2563EB` 这类通用蓝 | `#0F5C6B` 深青；饱和度受控；只用于主按钮、选中态、关键数据 |
| 强调色 | 常为亮橙 `#EA580C` | 不设装饰性强调色；告警一律走语义四色 |
| 背景 | `#F8FAFC` 冷白 | `#F7F8F8`；卡片 `#FFFFFF`，靠 hairline + 轻阴影分层 |
| 正文色 | `#1E293B` | `#1A1F24`；次要 `#5B6670`；占位 `#98A2AC` |
| 字体 | Fira Code 一类技术感字体 | 中文落 PingFang SC / HarmonyOS Sans / Source Han Sans / Microsoft YaHei；等宽只用于编码与数字列 |
| 语义色 | 单一 destructive | 四色齐全，且与本产品判定类别一一对应（见第二节） |
| 字号 | 16px 起 | 基数 14px；阶梯 11/12/13/14/16/20/26/32；正文不小于 12px |
| 间距 | 4/8/16/24 | 保留；表格行高按 36/32/44 三档 |
| 动效 | 通用 300–450ms 波浪入场 | 120/180/240/320 四档，只在三处使用，不做波浪 stagger |

### 三条红线

1. 代码里除 `0`、`1px`、`100%` 外不得出现裸值，一律走令牌。
2. 每个可交互元素必须有焦点可见样式，`outline: none` 后必须补替代方案。
3. Web 端必须有 `prefers-reduced-motion` 降级（本栈非 Qt，故无 `theme.qss` 要求）。
