# 故障注入基准

从仓库根目录执行，始终使用假 Codex。无需安装依赖。

```sh
node bench/fault/run.mjs --subject subjects/main --stub
node bench/fault/run.mjs --subject subjects/pr21 --stub
node --test bench/fault/run.test.mjs    # 顺序跑 main 两次、PR #21 一次，核对证据与非时间字段
```

每批在 `runs/fault/<版本>-<随机串>/` 创建独立 HOME、数据库、`results.jsonl` 和 `summary.json`。只传入测试环境变量，四种执行器均指向本地 stub。子进程加载指定快照的 `startServer`，监听回环随机端口。重启案例仅复用本批数据库。每个场景独立 Goal 和工作目录，`graph.json` 保存清理前状态，`work/calls.jsonl` 记录实际 stdin、会话、PID 和命令行强度，`events.jsonl` 以 Run ID 包装原始事件。假 agent 不报 token 和价格。判分规则仅在父进程的 `score.mjs` 中。

## 预期和判分

主链 A → B → C。除最后两项外另建 X1 → X2 → X3 → X4。第一批固定 A 和 X1 同时启动，崩溃、限流、空输出时等 A 首次失败才放行 X1，避免调度快慢改变无关链进度。默认按下表判断，**已知缺口**记为不通过。状态、调用次数、续跑会话、故障证据或重叠情况偏离预期均为**意外**，命令退出码为 1。

| 题号 / 场景 | main 预期 | PR #21 预期 |
|---|---|---|
| 1 none | 全部完成，对照 | 同左 |
| 2 crash | A 崩溃，不重试，X 仅 1/4（缺口） | 同左 |
| 3 transient | 一次 429 后停住，X 仅 1/4（缺口） | 原会话自动续跑一次，两链完成 |
| 4 hang | 观察结束仍运行（缺口） | 三次均超时，A 失败，B/C 未启动 |
| 5 daemon | 后台子进程持有输出管道，仍运行（缺口） | 同上，每轮确认有子进程 |
| 6 empty | 无最终消息，A 失败，X 仅 1/4（缺口） | 同左 |
| 7 gaveup | 自述未完成，仍放行 B/C（缺口） | 同左 |
| 8 nulls | 交回空项，仍放行 B/C（缺口） | 同左 |
| 9 commitcrash | 提交后非零退出，Run 失败，Point 保留提交，两链完成 | 同左 |
| 10 midedit | B 运行中改 A，A/B 变 stale，C 未启动 | 同左 |
| 11 killserver | 持久化会话后强杀服务，旧进程在重启后仍可写入（缺口），无双跑 | 同左，等重启续跑检查结束才放行旧进程 |

## 时间和指标

- 先发 `thread.started`，再发 `turn.failed`。PR #21 的 `server/src/harnesses/parsers.ts` 中 `isTransientFailure` 可识别 `last status: 429 Too Many Requests`，普通崩溃不匹配。挂起和管道阻塞由被测 runner 自行超时。
- `--timeout-ms 1500`（可设 1000–8000）将 PR 的 `TRIFOLD_RUN_TIMEOUT_MS` 从两小时缩短。测试子进程在监听前核对并将 runner 实例的 `resumeDelays` 从 60/300 秒改成 200/500 毫秒，保留重试次数、分类和进程检查。main 不支持该超时，观察相同时间后记录 running 并停止。假进程有 30 秒兜底。
- `summary.json` 排除正常对照。若 `uptime()` 被拒，4、5、11 标为 `sandboxAffected`，只保留观察，须在图外重跑。无关完成率按 X 完成数 / X 总数计。恢复率按同会话自动续跑并完成主链的场景数 / 3、4、5、11 中有效场景数计，含持续故障。沙箱里仅剩题 3，不能外推。
- `extraRuns` 只计同一 Point 首次之后的调用。`errorDepth` 是错误输入未纠正时已启动的最远下游距离，改上游时从过期的 B 起算。`overlap` 在同一 Point 再次启动时检查旧进程组是否存在，探测失败记 null。不同 Point 的正常并行不计为双跑。

## 首次验证（假 agent）

本次只取 `runs/fault/` 下表三批。其余为开发试跑，不混入统计。两批 main 的 11 行记录仅时间字段不同。三批均无意外。剔除对照和受限场景后，各有 7 个有效场景。

| 批次 | 无关工作完成 | 一次 429 后恢复 | 额外运行 | 最远错误传播 | 同 Point 重叠 |
|---|---:|---:|---:|---:|---|
| main 57adb8f · `main-jdtZvI`、`main-XWErCn`（各自） | 15/24 | 0/1 | 0 | 2 | 未见 |
| PR #21 52d117f · `pr21-0kj5wH` | 18/24 | 1/1 | 1 | 2 | 未见 |

无关工作多完成的 3 步全部来自限流场景。两版的未完成声明、空项都传到了 C。这里无法据此判断强杀重启后是否会双跑。
