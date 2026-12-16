# Trifold 基准 · Node 24

标准档见[执行清单](DESIGN.md#执行)。从仓库根目录用同一个 `--formal` 批次跑校准、交接与并行，离线用 `node bench/analyze.mjs runs/formal/批次名` 复算。含替补最多 1,640 次，两家均不设费用或 token 停线，余额不够整题时在题间暂停。下文为旧批次和单套回归。

从仓库根目录运行。只读 `subjects/{main,pr21}/` 和 `reference/`，提交号取对应的 `subjects/<版本>.commit`。每批用新目录 `runs/<基准>/<批次>/`，内含 `results.jsonl` 和按题号、组别、轮次分开的证据。清除继承的 `TRIFOLD_*` 后用独立数据目录和随机端口启动快照。标准答案只留在评分端，禁止放进提示词、工作区和可查的图。

题号 **1–299** 调试（部分已用于旧试验），**301–303** 试跑，**401–460** 正式候选号，461–466 只作扩展保留号，标准档不启用扩展号。假 agent 与真实运行分批，进程恢复须在图外重测。

## 假 agent 重跑

以下是各基准的入口。记录模块可独立运行 `node --test bench/record.mjs`。

```sh
node bench/handoff/run.mjs --stub    # 卡片交接
node bench/fault/run.mjs --subject subjects/main --stub    # 故障注入，PR #21 换成 subjects/pr21
node bench/conflict/run.mjs --stub   # 并行改同一文件
node bench/harness/run.mjs --stub    # 执行器合格性
```

## 记录与汇总

`import { appendRecord, summarize } from '../record.mjs'`。调用 `appendRecord(file, row)` 校验后追加一行 JSON。沿用旧交接脚本的扁平字段，可加各基准的评分明细。

| 字段 | 约定 |
|---|---|
| `benchmark, trial, arm, repeat, taskType` | 基准名、整数题号、组别、从 1 开始的整数轮次、任务类型 |
| `pass, status, error` | 程序判分布尔值、Trifold 显示的 Point 状态、失败原因（成功可为 null）。可另记 `runStatus` |
| `commit, harness, harnessVersion, model, effort` | 快照提交号、执行器、版本、模型、实际生效的思考强度。未知版本、模型或强度填 null |
| `strategy, promptPath, eventsPath` | 实际启动方式、完整提示词和原始事件文件相对本批目录的路径 |
| `inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, costUsd, durationMs` | 非负数，token 为整数。未测填 null，实测为零才写 0 |
| `startedAt, endedAt` | UTC 时间，用 `toISOString()` |

`summarize(rows, k = 3)` 每批传入一组记录，按 `benchmark + arm` 返回数组。同组保持版本和执行器配置一致。

- `passRate = passed / runs`，只看 `pass`。同任务类型、同题的第 1 到 k 轮齐全才计入 `eligible`，重复轮次报错。全对比例 `passAllRate = allPassed / eligible`，无完整题时为 null。
- `usage` 每项给出已测合计 `total` 和已测次数 `measured`。全缺时合计为 null。缓存计数单列，不重复计入输入。
