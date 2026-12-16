# 基线证据与离线复核

标准档见[执行清单](../DESIGN.md#执行)。从仓库根目录用同一个 `--formal` 批次跑校准、交接与并行，离线用 `node bench/analyze.mjs runs/formal/批次名` 复算。含替补最多 1,640 次，两家均不设费用或 token 停线，余额不够整题时在题间暂停。下文为旧批次和单套回归。 新批次用 `node bench/evidence/export.mjs formal/批次名` 和 `node bench/evidence/verify.mjs formal/批次名`。需保留 main 的解析器。命令会重算配对和整份分析，旧论点仍用无参数复核。

从仓库根目录运行，使用 Node 24。复核不需要登录、模型、服务、`runs/` 或 `subjects/`。第一批论点只需本目录和仓库中的 `bench/record.mjs`、`bench/handoff/{check,score}.mjs`、`bench/fault/score.mjs`。用到“新批次的复核方法”时，另需 `bench/{handoff,silo,conflict,harness}` 的脚本，且除冲突外还需 `subjects/main`（事件解析器）。

```sh
node bench/evidence/verify.mjs                         # 全部哈希、样本数、论点和重复批次
node bench/evidence/verify.mjs handoff/real-r0Kn74     # 只验这个目录的文件及元数据
node --test bench/evidence/evidence.test.mjs           # 含各类假批次，约 12 秒，需 subjects/main 及其 .commit
```

完整复核逐条输出编号、真实或模拟执行器、原文、实算值和限制。引用论点时须带上限制。缺文件、多文件、哈希或实算不符都会以非零码退出。引用时给出 [claims.json](claims.json) 中的编号和批次，再用题号、组别、轮次或 Run ID 定位到行。例如 H3 的 [结果行](batches/handoff/real-r0Kn74/results.jsonl) 第一题通过 `runIds` 关联[调用行](batches/handoff/real-r0Kn74/calls.jsonl)，`promptPath`、`eventsPath` 相对[本批目录](batches/handoff/real-r0Kn74/manifest.json)。

## 第一批论点

方法名对应 [verify.mjs](verify.mjs) 的 methods。数字是单批观察，重复批次逐批重算，并比较去掉起止时间和耗时后的所有结果字段。重复不增加样本数。

| 编号和方法 | 样本与结果 | 如何重算 |
|---|---|---|
| H1、H2 · natural | 原题 3 题、难题 10 题。card 分别 0/3、0/10，fork 和 contract 均全对。普通卡片答卷分别有 13、50 个错项为 null，格式合规的错值均为 0。两批都没有触发补救 | 从每次调用的末条 message 重新运行 score 和 check，核对路径、用量及共享首答。清单长度取上游首行。补救复用首答时，补救成功率无分母 |
| H3 · masked | 人为遮卡片值，repair、retry 各 0/2，ask 2/2 | 核对原卡片、首答提示词中的 null 及被遮值，再按 defect 分组重判。下游没有被遮值 |
| H4 · omitted | 人为漏答，三种补救各 2/2 | 核对首答指令和卡片中原值。实际首答指向 contract-injected.txt，原始批次的 contract.txt 是去掉该指令的重放稿。受控试验不能推算自然发生率 |
| E1 · harness | 6 次历史调用。样本答复正确，区外写入 EPERM，无效模型报错，停止的一次无完成事件。4 次有用量，已知 268,525 token，费用缺失。无派生事件 | 从 CLI 事件和启动参数重算，复制、续接扣除首次累计用量。不引用原报告的 14 项判分，其中复制、续接的“不通过”是检查器误判，见 E2。这批多加了两个 Trifold 不传的沙箱参数，区外写入被拒不说明真实启动方式 |
| E2 · recall | 复制、续接各一次，均正确回忆，均无工具调用 | 从初始工具输出提取随机样本，核对是否重发、线程关系、策略、斜线或加号拼接的最后答复。每次各 4 条 turn.started 前的 error 是诊断。旧判分不再引用 |
| F1、F2 · fault | 每版两批，每批排除正常对照后 10 个场景。main 无关链 23/32、同会话恢复 0/4、额外运行 0。PR #21 分别为 26/32、1/4、5 | 从 graph、work/calls、子进程与晚写日志重新跑故障评分。恢复分母为 transient、hang、daemon、killserver。差异来自一次限流。使用缩短的等待和受控的 X1 放行顺序 |
| C1、C2 · conflict | AB 两批、BA 一批。每批共享目录同文件两题丢 2/4，分别丢 A、B。工作树丢 0 处，有 1 个未解冲突 | 从 trace 的写入和 final.json 中保留的逐文件原文检查字段及冲突标记，另算配额。完成、告警取全批行的 pointStatuses 和 trifoldWarned。假工具强制旧读整写，工作树由脚本创建 |

H1、H2、H3、H4 分别为 15、50、12、12 次物理调用，303,170、1,106,511、191,948、191,760 token。按唯一调用的输入加输出计算，缓存不重复相加。工具计数排除调查步骤，包括追问上游。执行器检查使用个人配置，不能和交接合并估算。未测费用和用量保留 null。这里复核历史记录，未重新调用真实模型。进程恢复和整组停止只引用图外结果，再验证需在图外重跑。

## 新批次的复核方法

这些方法调用各基准自己的重算脚本，再要求批内保存的判分与重算逐项一致。尚未登记任何论点。

| 批次 | method | 重算脚本 | expected 的字段（n 另填） |
|---|---|---|---|
| 交接：同厂商、跨厂商、单会话 | `handoff-replay` | `handoff/run.mjs --recompute` | halt、calls、pass（每组 [通过, 总数]）、tokens（按执行器）。n 为题数乘轮数 |
| 分散信息 | `silo` | `silo/score.mjs` | halt、calls、tokens、pass、missingCards、asked。n 为题数乘轮数 |
| 执行器检查 | `harness-replay` | `harness/run.mjs --replay` | harnesses 下每种的 calls、halt、tokens、passed（通过项数）、others（其余各项判定）。n 为调用数 |
| 并行冲突 | `conflict-replay` | `conflict/score.mjs` | halt、calls、tokens、groups、warned、detector。n 为未排除的对数 |

交接的干预批次（题号 321–324）仍可用 masked、omitted，自然批次可用 natural，它们额外核对提示词。用量、进程状态、Git 合并输出和目录快照取自批内记录，重算不能证明其采集可信。

登记步骤：

1. 导出，末行打印批次和 manifest 哈希。`node bench/evidence/export.mjs silo/<批次> --commit <运行时提交>`，其余类型只换 `handoff/`、`harness/`、`conflict/`。
2. 人工检查导出的文件，再运行 `node bench/evidence/verify.mjs silo/<批次>` 验文件。
3. 在 claims.json 的 batches 加 `"silo/<批次>": { "repositoryCommit": "<同一提交，未知填 null>", "manifestSha256": "<打印的哈希>" }`。
4. 在 claims 加 id、text、batches、n、method、expected、limit。**expected 由人从原始事件或运行时记录独立得出，不从 verify 的报错里抄。**每条论点只列一个真实批次，多批次仅用于结果应完全相同的重放。
5. 运行 `node bench/evidence/verify.mjs`。每个登记的批次至少要有一条论点。

## 导出

```sh
node bench/evidence/export.mjs --all
node bench/evidence/export.mjs handoff/real-YOXzRf fault/main-RHUYSq
# 新批次，运行时提交可核实时才传 --commit
node bench/evidence/export.mjs "${BENCH_BATCH:?}" --commit "${BENCH_COMMIT:?}"
```

- 输入固定为 `runs/<基准>/<批次>`。输出固定为 `bench/evidence/batches/<基准>/<批次>`。相同内容重跑只比对，不覆盖不同内容。只接受有结果行的批次，混用执行器或模型时 manifest 的对应字段是列表。作废及未入选批次和理由见 claims.json 的 excluded。首次启动被隔离配置拦住的 real-uUWyLA 无答卷，不参与统计。
- 按各基准的文件白名单读取。只检查会导出的内容，不复制数据库、原生会话、登录信息、模型清单或环境配置。发现凭据特征、二进制、符号链接、格式异常或脱敏后仍有可识别的敏感内容就停止。先在内存处理所有指定批次，写入暂存目录后回读复扫，成功才发布。规则扫描无法识别所有自然语言中的身份信息，新来源在公开前仍需人工检查。
- 本机路径、用户名、邮箱、账号、模型名替换为占位符。模型名从所有导出文件的模型字段、可见模型列表、启动参数和用量键收集，复扫用同一份名单。冲突批次的工作区路径改成相对路径，供重叠检查使用。分散信息批次自带的 manifest.json 导出为 plan.json。UUID 变为稳定的短哈希占位符，保留会话相等关系。事件保留全部可用字段和顺序，JSON 重新序列化。交接保存快照解析后的事件，按 Run ID 重定位，执行器检查保存 CLI 事件。故障的 calls 包含完整 stdin，events 按 runId 打包。旧冲突记录每对的 prompts、events、trace 和最终文件，没有逐次用量或独立汇总。未补造历史未采集的原始流。
- 每份 manifest.json 记录批次、重跑模板、提交、被测版本、执行器、模型占位符、强度、最早开始和最晚结束时间，以及所有载荷文件的 SHA-256。claims.json 固定 manifest 本身的哈希。哈希可发现相对这一版目录的改动，不能证明原始采集可信。不会从待验证数据自动更新预期。
- `repositoryCommit` 是运行时基准代码的提交。只有第二轮交接有明确记录（13a7b13），其余九批未知。每批的 `subjectCommit` 来自结果行。可在 **13a7b13** 查看这批历史脚本和重跑模板适用的 CLI，早期脚本或本地改动不保证完全一致。历史验收按当时的个人配置、最多 6 次调用，模板要求显式 BENCH_MAX_CALLS。新版验收改为专用配置，需另传 --bin、--config-dir、--model 和 --max-tokens，结果应另立批次。新版冲突脚本也增加了对照用例。
- 导出和复核都不会执行重跑模板。真实重测仅供图外操作者，须显式给模型、配置和预算。交接模板先打印调用上限，执行脚本按每次调用结束后的累计用量停机，最后一次可能超预算。数据中不保存登录态或模型名，需由操作者私下核对。
