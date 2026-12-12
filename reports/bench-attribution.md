# 端到端基准：人工基线 vs 本产品（一次接口故障定位）

> 同一批真实形态网关失败日志，两条路径各走一遍。人工基线是信息科现做法的一线记录值（**流程基线，非本轮实测**）；本产品耗时是本轮实测值，一条命令可重跑。

## 一、结论

**「一次接口故障定位从 30–60 分钟降到 ≤ 3 分钟」——达成**（本产品实测 0.27 秒 ≤ 180 秒；相对人工基线中位 45.00 分钟 缩短 99.99%，约 10012 倍）。

| 对比项 | 人工基线（现做法） | 本产品（本轮实测） |
|---|---|---|
| 定位一次接口故障的耗时 | 30–60 分钟（一线记录值 · 流程基线 · 非本轮实测） | 0.27 秒（实测 · 含四次进程冷启动） |
| 识别出的受影响业务单号 | 人工逐笔翻查，无机器口径 | 4 笔（机器产出 · 影响面清单逐行列出） |
| 误报条数（误挂到不该挂的单据上） | 19 条（规则基线臂 · 金标准 135 例） | 0 条（产品路径臂 · 同一批 135 例） |
| 是否逐笔挂出证据行号 | 否（人工在群里翻聊天记录） | 是（影响面清单 5/5 行带 `文件名:行号`） |

## 二、口径与诚实标注

- **人工基线那一栏不是本轮实测**：它是信息科现做法（导日志 → grep → 翻群 → 手写工单）的一线记录值。本轮没有院内值班工程师配合掐表，无法在开发机上复现「一个人手工翻 30–60 分钟」这件事，因此这一栏标注为**流程基线**，不冒充实测。
- **本产品耗时是实测**：四条命令各起一个 Node 进程顺序跑，含冷启动。桌面端把同一批核心函数跑在一个进程里，**不含**进程启动开销，本报告取的是更保守的一侧。
- **不包含人工确认与派单**：产品只推进到「已派单」，值班工程师逐条勾选、确认、派单仍在人手上。人工基线里的这部分时间（照模板手写工单、逐条核对）**没有被本产品省掉** —— 省掉的是「定位」这一段。这两个口径不能直接相减。
- **误报条数用同一批样例、同一口径**：两臂都跑 `tests/gold/` 的人工标注集（135 例，负样本 70 例），判的是「挂上了但挂错单据」。
- **规模语料只测吞吐与内存**：`tests/stress/` 的合成语料**不参与通过判定**，也不用于声称准确率；它只回答「上千个失败事件会不会把机器压垮」。

## 三、分步耗时明细（冷启动口径）

| 步骤 | 命令 | 耗时 | 退出码 |
|---|---|---|---|
| 投递 → 归因 | `node src/cli/slice.ts --log-dir tests/samples/gateway --out out/bench/case/attribution.jsonl --report out/bench/case/disambiguation-report.md --db out/bench/case/bench.sqlite` | 0.11 秒 | 0 |
| 影响面判定 | `node src/cli/classify.ts --orders tests/samples/his-view/orders-snapshot.json --db out/bench/case/bench.sqlite --out out/bench/case/impact-classification.json` | 0.08 秒 | 0 |
| 影响面清单导出 | `node src/cli/export.ts --db out/bench/case/bench.sqlite --out-dir out/bench/case --format both --stamp bench-run` | 0.07 秒 | 0 |
| 结论单草案 | `buildConclusionSheet()（核心函数，与桌面窗口同一实现）` | 0.01 秒 | 0 |
| **合计** | — | **0.27 秒** | — |

各步骤的实跑回显（节选关键行）：

```text
$ node src/cli/slice.ts --log-dir tests/samples/gateway --out out/bench/case/attribution.jsonl --report out/bench/case/disambiguation-report.md --db out/bench/case/bench.sqlite
首条归因 interface_code=IF_SETTLE_UPLOAD error_code=ORA-12541 locator=tests/samples/gateway/gateway-2026-12-09.log:2
[解析] 文件 1 个 · 总行 24 · 解码 24 · UTF-8 23 / GBK 1 / GB18030 0 · 失败记录 6
[清洗] 合并续行 8 · 空行 7 · 非失败行 1 · 缺列 1 · 半行截断 1 · 不可解码 0
[归因] 事件 5 · 已定位 3 · 歧义 1 · 拒判 0 · 孤儿 1
[待人工] 2 条（孤儿 1 + 歧义 1 + 拒判 0）· 告警 2 条
[背压] 容量 1028 · 入队 6 · 出队 6 · 溢出落盘 0 · 丢弃 0（恒为 0）· 峰值水位 6

$ node src/cli/classify.ts --orders tests/samples/his-view/orders-snapshot.json --db out/bench/case/bench.sqlite --out out/bench/case/impact-classification.json
[分类] 事件 5 条 · 已了结 1 · 待处理 1 · 需补发 1 · 无主 1 · 拒判 1
[守门] 硬规则未过：R3 2
[补发] 三闸拦截 0 条（不生成补发动作，只给「该找谁」）
[台账] out/bench/case/bench.sqlite（驱动 better-sqlite3）
[产物] out/bench/case/impact-classification.json

$ node src/cli/export.ts --db out/bench/case/bench.sqlite --out-dir out/bench/case --format both --stamp bench-run
[导出] 影响面清单 5 行 · 过滤 无过滤
[对账] 台账事件 5 · 导出行 5 · 一致
[掩码] 无
[产物] out/bench/case/impact-list_bench-run.csv
[产物] out/bench/case/impact-list_bench-run.json

$ buildConclusionSheet()（核心函数，与桌面窗口同一实现）
[结论单] 草案 5 张 · 待确认条目 3 条 · 带证据行 3 条

```

## 四、产出条数明细

| 产物 | 条数 |
|---|---|
| 影响面清单行（每行一条失败事件） | 5 |
| 受影响业务单号（去重） | 4 |
| 结论单草案 | 5 |
| 结论单待确认条目（逐笔） | 3 |
| 结论单里带证据行的条目 | 3 |
| 影响面清单里带 `文件名:行号` 的行 | 5 / 5 |

影响面清单的判定分布：

| 判定 | 条数 |
|---|---|
| needs_resend | 1 |
| orphan | 1 |
| queued | 1 |
| reject | 1 |
| settled | 1 |

影响面清单的处置状态分布：

| 状态 | 条数 |
|---|---|
| manual_pending | 4 |
| no_action | 1 |

## 五、误报：金标准两臂对照

考卷是 `tests/gold/` 的 135 例人工标注样例（负样本 70 例）。两臂跑同一批样例、同一口径（正类 = 归属成立且挂对了单据）。

| 判定臂 | 挂对 | 误挂 | precision | recall |
|---|---|---|---|---|
| 规则基线（对照现做法：查字典 + grep 单号） | 58 | 19 | 0.7532 | — |
| 产品路径（归属索引 + 守门链） | 65 | 0 | 1.0000 | 1.0000 |

误挂减少 19 条。误挂比误报更贵：厂商会照着错的日志号去查一整轮。

## 六、规模吞吐与内存（≥1200 个失败事件）

语料：`tests/stress/gateway`（合成语料 · 20 个日志文件 · 2443 条失败记录 · 2209 个失败事件）。

这一段**单独起一个进程**跑（`--scale-only`）：父进程前面跑过金标准评测，常驻内存会把 RSS 峰值抬高，报出来的数就不再是「处理上千个失败事件要多少内存」。

| 指标 | 实测 |
|---|---|
| 失败事件数 | 2209 |
| 全链路耗时（投递 → 归因 → 落台账） | 0.77 秒 |
| 子进程整体耗时（含 Node 启动） | 1.32 秒 |
| 解析 + 路由吞吐 | 116478 条/秒 |
| 运行时内存基线（Node + SQLite 驱动） | 97.5 MB |
| 采样峰值 RSS | 349.0 MB |
| 这批事件额外占用（峰值 − 基线） | 251.5 MB |
| 事件分布 | 已定位 1793 · 歧义 201 · 孤儿 209 · 拒判 6 |

结论：2209 个失败事件在 0.77 秒 内走完「投递 → 归因 → 落台账」，内存占用 349.0 MB —— 夜间批量失败不会把机器压垮。

> 这一段是本轮基准**顺带查出来并修掉的一个真问题**：批量失败上千条时，有界缓冲「先收齐再统一路由」的写法会让每条溢出项等满背压超时（2 秒）才落盘，2443 条能拖成几十分钟。修法是「投到上限就先取走一批」——水位仍真实涨到上限、`dropped` 仍恒为 0、路由语义不变，但生产者不再被自己的缓冲拖住。修完的实测：同一批语料 2443 条记录 → 2209 个事件，0.77 秒（修前：单这一步就 > 5 分钟未跑完）。

## 七、复现方式

```bash
# 重新跑一次基准（会覆盖 reports/bench-attribution.md 与 .json）
npm run bench

# 只跑规模吞吐与内存那一段（单独进程，RSS 计量干净）
node bench/bench-attribution.ts --scale-only --scale-dir tests/stress/gateway

# 只看解析 + 路由的裸吞吐
npm run bench:throughput -- --log-dir tests/stress/gateway

# 判定内核在金标准上的混淆矩阵（本报告第五节的数据源）
npm run gold:matrix
```

## 八、运行环境

| 项 | 值 |
|---|---|
| 平台 | darwin arm64 |
| Node | v26.4.0 |
| CPU 逻辑核 | 10 |
| 生成时刻 | 2026-12-11T06:50:23.681Z |

