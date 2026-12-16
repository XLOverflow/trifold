# 并行写入与文件重叠检查

标准档见[执行清单](../DESIGN.md#执行)。从仓库根目录用同一个 `--formal` 批次跑校准、交接与并行，离线用 `node bench/analyze.mjs runs/formal/批次名` 复算。含替补最多 1,640 次，两家均不设费用或 token 停线，余额不够整题时在题间暂停。下文为旧批次和单套回归。 正式的假执行器分支只用两个临时目录和逐行模拟合并，不调用 Git。真实分支仍用系统 Git。

在仓库根目录用 Node 24 和支持 `git worktree add --orphan` 的 Git 运行。仅使用 `subjects/main`。每批清掉继承的 `TRIFOLD_*` 和 `BENCH_*`，新建临时 HOME、数据库和回环随机端口，启动独立 Trifold。每对 Point 新建临时 Git 仓库，无提交。退出时关闭服务、清理临时仓库与数据库，保留批次证据。

```sh
node --test bench/conflict/run.test.mjs
node bench/conflict/run.mjs --stub
node bench/conflict/run.mjs --stub --order BA --repeats 2
node bench/conflict/score.mjs runs/conflict/stub-aGj3Pi
```

首行输出新批次路径，默认在 `runs/conflict/`，也可用 `--out` 指定尚不存在的目录。最后一条用任意**新版**批次路径替换示例，输出 JSON 的 `summary` 和逐对 `rows`，不启动 Trifold、Git 或执行器，不读旧评分，不改批次。运行中断原因 `halt` 只看原始 `summary.json`。老批次缺少原始执行器时间与文件事件，不能补算。

## 图外真实试跑（计费）

由操作者准备专用、已登录的 Codex 目录，不含个人配置、规则、技能或钩子。以下示例要求显式提供模型和正整数 token 上限。

```sh
node bench/conflict/run.mjs --real --config-dir "${BENCH_CODEX_DIR:?}" \
  --model "${BENCH_CODEX_MODEL:?}" --effort low --repeats 1 \
  --max-tokens "${BENCH_MAX_TOKENS:?}" --max-calls 16
```

- 每轮 4 题 × 2 组 × 2 次调用。启动前打印计划、模型和预算。可选的 `--max-calls` 是硬上限，默认等于总计划数，余量不足 2 次不开下一对。每个 Point 只允许启动一次。每对最长 240 秒。
- 每对结束后合计 Trifold 的输入加输出 token，缓存读取已含在输入里。达到上限、缺计数、执行器失败或超时就停止后续调用。**已启动的一对可能超出 token 上限**。中止批次各组样本可能不齐，不直接横比。
- `agent.mjs` 复用交接基准的隔离参数，将工作区权限改为可写，保留最小运行时和 CLI 安装目录读取权限，工具禁网，禁用插件、MCP、hooks 和子 agent。实际 CLI 只继承 PATH、临时 HOME 和专用 CODEX_HOME，可能在专用目录留下会话。题面只交代自己的文件与操作，图里没有标准答案。真实权限生效情况、登录、原始事件格式、用量和自然丢失率均待图外验证。
- 共享组的两个无依赖 Point 在同一个 Goal 内。工作树组由脚本建立两个 Git 工作树，各用独立 Goal 指向自己的工作树，初始文件相同。两组均并发调用快照的 `startPointRun`，真实模式无读写屏障，不接受 `--order`。工作树组结束后由脚本按初始文件、两侧最终文本运行 `git merge-file` 三方合并。只合并题目文件，删除按空文本处理。合并行为归 Git，不能归因于 Trifold。

## 判分和分母

- `overlapMs` 用同机单调时钟计算两个执行器子进程从 spawn 到 exit 的交集，即较早结束减较晚开始，负值取 0。它不证明读写指令同时发生。零重叠、缺时间、执行未完成和两个额外对照列在 `excluded`，不进入各组并行指标。用量仍按全部实际调用计。无分母的比例和未测用量为 null。
- `groups` 按共享目录或工作树分组，另列同文件两题 `sameFile` 及每题。每对要求两处改动。按目标文件解析 JSON 验证两个字段各增加一次，语义题还要总配额不超过 3。冲突两侧保留的改动都计入，冲突块另计，未解决时 `mergedTestPassed=null`，整题不通过。工作树单独验收用两侧快照，假执行器共享组用各自写入内容回放。真实共享组无法还原每次独立写入，单独验收为 null。
- `missingRate` 是最终缺失数 / 要求改动数。`observedLost` 只统计快照或独立写入日志曾显示正确值、最终却缺失的改动。缺失但从未观测到正确值的列为 `unverified`，可能没写成，也可能采样遗漏。存在这种情况时 `lossRate` 为 null，否则为已观察丢失数 / 要求改动数。丢失不直接证明是谁覆盖。
- `detection` 为脚本离线报警。按 Point 从成功的 Codex `item.completed/file_change` 提取工作区内路径，用初始、约每 10 ms 和结束时的目录快照核对，仅保存变化，忽略 .git。事件有记录但未采样到变化的列在 `unconfirmed`，可能是短暂写入。独占工作树可用快照补归属。共享目录的未归属变化列在 `unknownFiles`，不从命令文本、答复或任务目标猜归属。共享组没有文件事件但见命令或目录变化的 Point 记 `unknown=true`，原始流损坏也记未知。快照可能漏掉采样间隔内写回又还原的内容。
- 运行时段重叠且确认改了同一工作区同一路径才报警。仅假执行器有独立 `trace.jsonl` 写入真值。漏报率为未报警正例 / 正例，误报率为报警负例 / 负例，未知率为归属未知 Point / Point。检查器统计额外纳入两个负对照，包括故意串行的一对。真实批次无独立写入真值，漏报、误报数和比例为 null。跨文件语义失败另列 `semanticFailures` 和 `semanticWithoutAlarm`，不算同文件漏报。`trifoldWarned` 单独检查 Point 非完成、过期、待答和会话错误或系统警告，不覆盖浏览器界面。
- `plan.json` 保存预算和配置。`calls.jsonl` 逐次指向完整 stdin、原始 stdout JSONL、stderr、实参和进程时间，含版本、Point/Run ID、状态与用量。`pairs.jsonl` 保存每对调用记录、目录快照和 Git 合并输出及冲突数。题号/组别/轮次目录另有 `prompts.json`、Trifold 事件 `events.json` 和最终文件。`results.jsonl` 保存逐对判分，`summary.json` 保存汇总。离线重算从每对记录及其指向的原始证据出发，复用保存的 Git 输出和 Trifold 用量。

## 假执行器基线

main `57adb8f`，新版批次 `runs/conflict/stub-aGj3Pi`，20 次调用，8 对主实验均有重叠。假执行器先让双方读初始内容，再按 AB 或 BA 整份写回。下面的丢失率只说明这种写法的结果。旧基线 `batch-WiTTj3`、`batch-daXo4h` 和反向 `batch-joZN6F` 的四题结论相同，反转顺序会交换丢失方。

| 题 | 共享丢失 | 共享验收 | 工作树丢失 | Git 冲突块 | 合并验收 | 原型报警 |
|---|---:|---|---:|---:|---|---|
| 1 分改两文件 | 0 | 通过 | 0 | 0 | 通过 | 无 |
| 2 同文件不同段 | 1 | 失败 | 0 | 0 | 通过 | 仅共享 |
| 3 覆盖单行 JSON | 1 | 失败 | 0 | 1 | 未运行 | 仅共享 |
| 4 合起来才超配额 | 0 | 失败 | 0 | 0 | 失败 | 无 |

共享同文件丢 2/4，工作树丢 0/4 但有一次未解决冲突。Trifold 本身未观察到提示。额外对照 5 先后改同一文件，6 同时改不同文件且只报命令事件，均未报警。原型漏报 0/2、误报 0/8、归属未知 2/20。两组各有一次单改通过、合起来超配额，均未被同文件检查捕获。样本由假执行器规定，不能外推真实执行器的精度或发生率。
