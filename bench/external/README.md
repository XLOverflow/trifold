# Trifold 先用分片任务检验卡片交接

**首选 Silo-Bench 的通信协议，备选 CooperBench 的双功能验收。** 前者能把交接缺项、内容错误和下游推理错误分开，适合用 Node 24 自造题验证 Q1。后者能检验并行修改后两个真实功能是否还在，适合 Q3，需另行授权在图外运行。Q2 的进程恢复和 Q6 的执行器合格性仍要靠本地专测。本文于 2026-12-15 静态核对七项，未安装、运行外部代码或调用模型，没有实测基线。下列调用数按每题一次试验估算，逻辑请求不含网络重试，CLI 会话可能包含多次请求。

## 七项都能用程序判主分，能直接复现的范围不同

| 对象 | 最小观察单位 | 原版模型预算 | Docker | 取舍 |
|---|---|---|---|---|
| Silo-Bench | 1 题，2 人 | 限 20 轮时 ≤40 次 | 无需 | 首选，改编 Q1 |
| CooperBench | 1 对功能，2 人 | 默认双人配置 ≤200 次 | 本地需要，另需 Redis | 备选，图外验证 Q3 |
| STALE-bench | 1 对历史变更 | 2 会话，评分 0 次 | 未确认 | 只借语义回归指标 |
| NP-Bench | 1 个双人场景，3 组 | 脚本 0 次，真实版每种子 6 会话 | 无需 | 借分组，原版模拟并发 |
| OrchBench | 论文最小 1 张 10 节点图 | 规划 1–2 次，执行 0 次 | 模拟无需，原版未知 | 缺公开发行物 |
| OrchestraBench | 1 种故障，3 阶段 | mock 0 次，真实 3–4 次 | 无需 | 借错误传播指标 |
| subagent-study | 1 题，单人与多人两条曲线 | 读已有分数 0 次 | 离线无需，重新验题需要 | 适合离线校准 |

## 两个候选分别检验交接内容和最终功能

### Silo-Bench 让两名接收者各自交答案

**读了论文、源码、样本和许可。** [论文 §3.4](https://aclanthology.org/2026.acl-long.1354.pdf#page=5)与[仓库](https://github.com/jwyjohn/acl26-silo-bench/tree/e74127782ed1c42fff474249961f022c063d76f2)公开 30 类算法任务、6 种人数、180 个实例及生成器。[Unlicense](https://github.com/jwyjohn/acl26-silo-bench/blob/e74127782ed1c42fff474249961f022c063d76f2/LICENSE)措辞针对软件，未见数据独立许可。建议自写题面、独立生成分片。

最小 [I-01_n2](https://github.com/jwyjohn/acl26-silo-bench/blob/e74127782ed1c42fff474249961f022c063d76f2/benchmarks/I-01_n2.json)由两人各持 20 个数求全局最大值。原版 Python 3.13+，可按[参数](https://github.com/jwyjohn/acl26-silo-bench/blob/e74127782ed1c42fff474249961f022c063d76f2/src/batch_run.py#L43-L168)精确筛选 `--task-ids I-01_n2 --protocols msg --max-rounds 20`。[每轮每个未提交者请求一次](https://github.com/jwyjohn/acl26-silo-bench/blob/e74127782ed1c42fff474249961f022c063d76f2/src/engine.py#L250-L296)，默认 100 轮上限 200 次。[程序归一化并逐人比较](https://github.com/jwyjohn/acl26-silo-bench/blob/e74127782ed1c42fff474249961f022c063d76f2/src/utils/metrics.py#L16-L78)，[S 为答对人数占比](https://github.com/jwyjohn/acl26-silo-bench/blob/e74127782ed1c42fff474249961f022c063d76f2/src/engine.py#L458-L525)，未提交也进分母，只有 S=1 算成功，部分分 P 单列。

**Q1** 用两轮 Point 展开同步通信。第一轮 A、B 并行产卡，第二轮 A、B 各用自己的分片和对方卡片独立作答。与单向交接相比，可观察同一轮双方能否都恢复正确结果，再扩到边界交换或全局重排。固定两轮 DAG 改变了原版自由多轮策略，只报改编结果。

### CooperBench 检验同文件改动能否同时保留两个功能

**读了论文、源码、题对及许可声明。** [论文](https://arxiv.org/pdf/2601.13295#page=9)与[仓库](https://github.com/cooperbench/CooperBench/tree/5dc92519f5970f441063af6370fd46c52fc7cb6f)公开 199 个功能、652 对组合。[项目元数据](https://github.com/cooperbench/CooperBench/blob/5dc92519f5970f441063af6370fd46c52fc7cb6f/pyproject.toml#L1-L10)和[数据说明](https://github.com/cooperbench/CooperBench/blob/5dc92519f5970f441063af6370fd46c52fc7cb6f/dataset/README.md)均标 MIT，根目录未见单独 LICENSE，底层项目和第三方内容仍须逐项核许可。

从 [flash 首对](https://github.com/cooperbench/CooperBench/blob/5dc92519f5970f441063af6370fd46c52fc7cb6f/dataset/subsets/flash.json#L9-L22)筛 `-r dottxt_ai_outlines_task -t 1655 -f 6,7`。[功能 6](https://github.com/cooperbench/CooperBench/blob/5dc92519f5970f441063af6370fd46c52fc7cb6f/dataset/dottxt_ai_outlines_task/task1655/feature6/feature.patch) 和 [功能 7](https://github.com/cooperbench/CooperBench/blob/5dc92519f5970f441063af6370fd46c52fc7cb6f/dataset/dottxt_ai_outlines_task/task1655/feature7/feature.patch) 都改 `outlines/types/__init__.py`。[本地协作环境](https://github.com/cooperbench/CooperBench#quick-start)需 Python、Docker、Redis。[默认执行器](https://github.com/cooperbench/CooperBench/blob/5dc92519f5970f441063af6370fd46c52fc7cb6f/src/cooperbench/cli.py#L145-L163)的[双人配置](https://github.com/cooperbench/CooperBench/blob/5dc92519f5970f441063af6370fd46c52fc7cb6f/src/cooperbench/agents/mini_swe_agent_v2/config/coop.yaml#L212-L213)按[每人最多 100 次请求](https://github.com/cooperbench/CooperBench/blob/5dc92519f5970f441063af6370fd46c52fc7cb6f/src/cooperbench/agents/mini_swe_agent_v2/agents/default.py#L384-L398)计，可能提前结束。[程序合并后分跑两套测试](https://github.com/cooperbench/CooperBench/blob/5dc92519f5970f441063af6370fd46c52fc7cb6f/src/cooperbench/eval/sandbox.py#L220-L294)，双过才成功。冲突或缺补丁时可能仅测第一份补丁，须同时保留 `merge.status`、`strategy`、`both_passed`，分开报告回退与正常合并。

**Q3** 从同一基线分出两个隔离工作树，`功能 6 ∥ 功能 7 → 图外合并双测`。各 Point 只拿本功能说明和基础树。先单测各自产物，对有合并结果的题统计「单独通过、合后失败的功能数 / 单独通过的功能数」，分母为零记缺测，另报无合并结果数。这样能抓到文本还在却已经失效的功能。原版允许实时通信且隔离分支，共享目录覆盖须另设对照。第三方测试超出本轮 Node 24 和只读范围。

## 三项能补充并发与回归分析

### STALE-bench 只在双方单独成功后计算新增失败

**读了[论文 §§2–4、附录 C](https://arxiv.org/pdf/2609.25396)、目录、样本和结果，未读到评分源码。** [公开快照](https://github.com/illinoisdata/STALE-bench/tree/f7bc831e4eff08b9652acd893553824636ae3985)有 [Django 实例](https://github.com/illinoisdata/STALE-bench/blob/f7bc831e4eff08b9652acd893553824636ae3985/instances/django.jsonl)、补丁和[修正结果](https://github.com/illinoisdata/STALE-bench/blob/f7bc831e4eff08b9652acd893553824636ae3985/results/real_corrected.jsonl)。[目录树](https://api.github.com/repos/illinoisdata/STALE-bench/git/trees/f7bc831e4eff08b9652acd893553824636ae3985?recursive=1)未见 LICENSE 或 [README](https://github.com/illinoisdata/STALE-bench#reproducing-the-paper-numbers) 所述的 `pdbench/` 评分器。论文许可不自动覆盖仓库，不能直接搬代码、题或补丁。复现说明要求 Python、Git 和项目环境，未列 Docker，端到端要求未核实。

一对历史 PR 需两个 agent 会话，多轮请求数未知。也可按附录 C 自造一个接口和一个消费者，由脚本改接口，消费者盲做和获通知各一次。[论文 §2](https://arxiv.org/pdf/2609.25396#page=2)用隐藏测试并集分别验 A、B、A+B，忽略 agent 对测试的修改。仅双方单独通过本题且合并无冲突时，计合后新增失败数 `Δ = |F(A+B) ∖ (F(A) ∪ F(B))|`，F 是失败测试集，评分复用补丁，零模型调用。修正结果 834 条仅 51 条标记 `both_solved`，其中未见 Δ>0。不能以全部记录为有效分母。

**Q3 兼 Q1** 比较 `改接口 ∥ 写调用方` 与 `改接口 → 仅交真实卡片 → 写调用方`。它能发现无文本冲突的接口失配。论文的完美通知使用已知变更，只能作上界。缺评分器和许可，暂只借指标。

### NP-Bench 能分开比较事前分工和事后告警

**读了 [Nerveplane 论文](https://arxiv.org/pdf/2610.07261)及[实验代码、结果](https://github.com/sumanyumuku98/Nerveplane/tree/6820c5c95c5f12dde6b445791dc220ac111512cb/experiments/coordination-evals)。** [根许可 FSL-1.1-MIT](https://github.com/sumanyumuku98/Nerveplane/blob/6820c5c95c5f12dde6b445791dc220ac111512cb/LICENSE)允许内部使用和非商业研究，限制商业竞争用途，各版本发布满两年后另授 MIT。[题和预设改动](https://github.com/sumanyumuku98/Nerveplane/blob/6820c5c95c5f12dde6b445791dc220ac111512cb/experiments/coordination-evals/scenarios.ts#L113-L174)随源码公开，未见独立数据许可。原版需 Bun、Git、内部模块。

[默认 9 场景 × 3 组](https://github.com/sumanyumuku98/Nerveplane/blob/6820c5c95c5f12dde6b445791dc220ac111512cb/experiments/coordination-evals/run.ts#L24-L35)，可按[函数](https://github.com/sumanyumuku98/Nerveplane/blob/6820c5c95c5f12dde6b445791dc220ac111512cb/experiments/coordination-evals/harness.ts#L162-L240)选一个 `shared-file-concurrent`，比较无协调、事后告警、事先规划。脚本零调用，程序判 Git 合并无冲突且通过场景验收。该同文件题缺验收函数，默认通过，冲突方预设行数也不能当作实际丢失行数。[真实版](https://github.com/sumanyumuku98/Nerveplane/blob/6820c5c95c5f12dde6b445791dc220ac111512cb/experiments/coordination-evals/live-multi.ts#L232-L346)选 `shared-file` 每种子 2 人 × 3 组，默认 5 种子共 30 会话，请求次数未知。

**Q3** 用 `A ∥ B → 图外验收` 对比三组，再加互不相关的任务检查误伤。脚本靠标志模拟并发，真实版也逐个等待，计划组还会发预写契约。只借分组，在共享目录真正并发并加隐藏行为断言，才能回答覆盖丢失量。

### subagent-study 量到整仓任务中途的功能倒退

**读了[论文](https://arxiv.org/html/2611.33893v1)、评分代码、数据卡和文件清单，未解包。** [代码 MIT](https://github.com/cogito233/subagent-study/blob/a4c223c166c1afe19d7b24af7e56f8fec088fd7d/LICENSE)，[轨迹和评测数据 CC BY 4.0](https://huggingface.co/datasets/cogito233/subagent-study-data)。原题、仓库和镜像另核。数据卡写有完整历史 Tier 3，[文件清单](https://huggingface.co/api/datasets/cogito233/subagent-study-data/tree/main)仅见 Tier 1、Tier 2 和补充材料。

最小取 Tier 1 同题、同预算的单人和多人各一条曲线，离线零调用。[程序按快照隐藏测试通过比例计分](https://arxiv.org/html/2611.33893v1#S2.SS3.SSS0.Px2.p1.1)，[重验 NL2Repo](https://github.com/cogito233/subagent-study/blob/a4c223c166c1afe19d7b24af7e56f8fec088fd7d/scorer/snapshot_eval/nl2repo_direct_eval.sh#L1-L57)需 Docker 和题目验证器。重做一对需两个根会话加动态子会话。[附录 C](https://arxiv.org/html/2611.33893v1#A3.SS0.SSS0.Px3.p1.1)部分配置有 2–7 或 4–20 个子 agent，合计约 4–22 会话，实际多轮请求数不固定。

**Q3 兼 Q6** 对比单 Point 与 `规划 → 并行模块 → 集成`，按预算分段抓快照，统计通过后又失败的测试和成本。能看到最终快照掩盖的跨模块回退，无法单凭回退归因于同文件覆盖或执行器。固定 DAG 也不同于动态派工，暂留作离线参照。

## 两个名字相近的项目测量不同阶段

### OrchBench 只模拟规划的后果

**读了 [Ren 等的论文正文和附录](https://arxiv.org/html/2607.25656v1)。** [GitHub](https://api.github.com/search/repositories?q=orchbench) 和 [Hugging Face](https://huggingface.co/api/datasets?search=orchbench) 检索未定位作者发布的代码、题集及许可，不能直接搬代码或题目。[同名旧库](https://github.com/dklyle/orchbench)测容器启动。论文主实验 240 张 DAG，最小 10 节点，公开样本可运行性未知。

[附录 G](https://arxiv.org/html/2607.25656v1#A7.SS0.SSS0.Px2.p1.1)每图请求一次规划，解析或验证失败可再修一次，不启动 worker。[附录 B](https://arxiv.org/html/2607.25656v1#A2.SSx2.p1.1)由程序检查覆盖、分配、传输和预算，仍非法计零，确定性模拟质量、工期与成本。附录 E 的模型评审用于题图质量。**Q1 规划侧**把图映射为 Goal 下的 Point 和 Edge，另收分工和跨执行器传输方案，查漏传。可研究大图上的上下文与并行度约束，但 Edge 没有连续保留比例，模拟分无法验证实际卡片或 Q6。

### OrchestraBench 追踪成功返回后仍传播的错误

**读了 [Chen 等的故障注入论文](https://arxiv.org/html/2608.05263v1)、源码和结果目录。** 对应仓库名为 [Research-OrchestrateBench](https://github.com/anote-ai/Research-OrchestrateBench/tree/5c3738c19d99cbe9aa152b0ea9b7d903ea4f93db)，可用 [PAPER.md](https://github.com/anote-ai/Research-OrchestrateBench/blob/5c3738c19d99cbe9aa152b0ea9b7d903ea4f93db/PAPER.md) 核名。生成器和[实测 CSV](https://github.com/anote-ai/Research-OrchestrateBench/tree/5c3738c19d99cbe9aa152b0ea9b7d903ea4f93db/data/measured)公开，[仓库元数据](https://api.github.com/repos/anote-ai/Research-OrchestrateBench)许可为空，未见独立授权，不能直接搬代码、题目或数据。[同名七天项目](https://orchestrabench.ai/)只核到官网，其 SDK 许可声明不适用于这里。

[实验 3](https://github.com/anote-ai/Research-OrchestrateBench/blob/5c3738c19d99cbe9aa152b0ea9b7d903ea4f93db/src/orchestratebench/real_run.py#L247-L395)最小取一个种子、一种故障、一种策略，三阶段链在第二步注错，第三步观察。固定策略每阶段一次，条件重试最多再一次。[CLI](https://github.com/anote-ai/Research-OrchestrateBench/blob/5c3738c19d99cbe9aa152b0ea9b7d903ea4f93db/src/orchestratebench/real_run.py#L490-L524)遍历[五种故障](https://github.com/anote-ai/Research-OrchestrateBench/blob/5c3738c19d99cbe9aa152b0ea9b7d903ea4f93db/src/orchestratebench/failures.py#L28-L36)，深度 3、一次、固定策略实际共 15 次。程序逐步精确比对整数，报注入后错误阶段数、后续正确比例和末步成功率。

**Q2 兼 Q1** 自造 `A → B → C`，向 B 的输入加入歧义或冲突，对 main 和 PR #21 使用相同种子，观察进程成功但内容错误时 C 是否被带偏。原版部分重试依赖标准答案或回填可信值，会泄题。只借传播指标，补交只能由可见缺项触发。

## 先用三道自造题验证隔离和评分

按[本地约定](../README.md)用 301–303 各生成一对数字分片，分别让最大值出现在左边、右边和两边。每题保持分片、执行器配置和输出预算一致，对比自由交回、写明清单、写明清单并由程序指出缺项后最多补交一次。清单可要求分片编号、元素数、局部最大值。记录首交与补交后的完整卡占比、局部值正确卡占比（均以应交卡数为分母）、S、全员正确题数及额外请求数。只有完整率提高而 S 未提高时，继续查局部值和下游计算。三题只验证流程，不能估计普遍效果。

**按每个 Point 一次请求的改编估算**，两轮每组 4 次，补交组两人各补一次最多 6 次，三题三组合计上限 `3 × (4 + 4 + 6) = 42` 次。假 agent 为零。原始样本顶层及每个 `agent_configs[i]` 都含 `expected_output`。只投放自写题意、本人的输入和获准卡片。图外评分端保管生成种子、答案、参考补丁和隐藏测试。禁止跨读对方分片、原会话、工作目录或图 API，必要时分开实例，由图外程序转送卡片。隔离无法验证时标非盲测。

后续只用 Node 24 标准库搭建改编版，先清除继承的 `TRIFOLD_*`，每次用新数据目录和随机端口启动只读快照，避开 4319 和 `~/.trifold`。真实模型及依赖进程状态的 Q2 恢复验证留给图外操作者。Q6 仍须单测执行器能否正确报告成功、失败、停止、用量缺失和会话续接，任务得分不能替代这些检查。
