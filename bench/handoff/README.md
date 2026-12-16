# Q1 · 卡片交接

标准档见[执行清单](../DESIGN.md#执行)。从仓库根目录用同一个 `--formal` 批次跑校准、交接与并行，离线用 `node bench/analyze.mjs runs/formal/批次名` 复算。含替补最多 1,640 次，两家均不设费用或 token 停线，余额不够整题时在题间暂停。下文为旧批次和单套回归。

在仓库根目录用 Node 24 运行。脚本读取 `subjects/main.commit`，清掉继承的 `TRIFOLD_*` 后启动 `subjects/main`，使用新数据目录和回环随机端口。每批第一行打印新目录 `runs/handoff/{stub,real}-*/`。可用 `--out` 指定一个尚不存在的批次目录。

```sh
node --test bench/handoff/run.test.mjs
node bench/handoff/run.mjs --stub
node bench/handoff/run.mjs --stub --harness claude
```

假执行器从日志、部署记录和主机清单取值，四题依次模拟清单齐全、缺一项能补好、补一次仍缺项、卡片里本来就缺项。每个执行器共 32 次调用、24 条组别结果。假数据只能用来验证流程。

## 跨厂商和单会话对照

```sh
node bench/handoff/run.mjs --stub --harness codex --answer-harness claude
node bench/handoff/run.mjs --stub --harness claude --answer-harness codex
node bench/handoff/run.mjs --stub --single --harness codex --single-model stub-single
```

- `--harness`、`--model`、`--config-dir` 给调查方，`--answer-harness`、`--answer-model`、`--answer-config-dir` 给答题方。省略后一组沿用调查方。同厂商可只换答题模型，沿用同一专用配置。两步共用 `--effort`。
- 跨厂商时，card、contract、retry 和 ask 的最终答题均新开会话，只收到 L0 卡片。repair 续接答题方，ask-source 续接调查方。`plan.json` 和 `summary.json` 的 `notApplicable.fork` 标明“不适用”，没有 fork 调用或结果行，不进通过率分母。
- `--single` 只跑单会话组。每题每轮新建独立图和一个 Point，使用原无清单调查题面，清空证据后用同一原生会话 `resume_self` 回答原八个问题，不传卡、不开放工具。两次调用都用 `--single-model`，缺省沿用 `--model`。单给 `--single-model` 也会选择这个组。321–324 仍用相同证据，但单会话没有交接，不注入缺项。这个组提供经验上限参考，换模型后差异也包含模型能力，不能全部归因于交接。
- 不加新参数时沿用原六组。测试用改动前 `13a7b13` 的题目和标准答案摘要，以及四个假场景中 32 份完整提示词的摘要做回归。提示词仅替换随机图 ID 和临时工作区路径。

## 图外真实试跑（计费）

先由操作者分别准备独立、已登录的 CLI 目录，将路径和模型名设为下面四个 shell 变量。目录需可写，不能是个人配置目录或包含个人配置、技能与 hooks。脚本不读取或复制登录凭证，不转发环境变量里的密钥。CLI 会在指定目录留存原生会话。两个命令分别运行，可单选。

```sh
node bench/handoff/run.mjs --real --harness codex --config-dir "${BENCH_CODEX_DIR:?}" --model "${BENCH_CODEX_MODEL:?}" --effort low --first 301 --trials 3 --repeats 1 --max-tokens 1000000
node bench/handoff/run.mjs --real --harness claude --config-dir "${BENCH_CLAUDE_DIR:?}" --model "${BENCH_CLAUDE_MODEL:?}" --effort low --first 301 --trials 3 --repeats 1 --max-usd 2
```

跨厂商时必须同时指定两个模型、两个不同的专用登录目录以及两种预算。以下每条命令是独立批次，预算按批重置。单会话可单独指定要测的强模型。真实模式拒绝空模型和会让 CLI 自选模型的 `default`。

```sh
node bench/handoff/run.mjs --real --first 301 --trials 1 \
  --harness codex --model "${BENCH_CODEX_MODEL:?}" --config-dir "${BENCH_CODEX_DIR:?}" \
  --answer-harness claude --answer-model "${BENCH_CLAUDE_MODEL:?}" --answer-config-dir "${BENCH_CLAUDE_DIR:?}" \
  --max-tokens "${BENCH_MAX_TOKENS:?}" --max-usd "${BENCH_MAX_USD:?}"
node bench/handoff/run.mjs --real --first 301 --trials 1 \
  --harness claude --model "${BENCH_CLAUDE_MODEL:?}" --config-dir "${BENCH_CLAUDE_DIR:?}" \
  --answer-harness codex --answer-model "${BENCH_CODEX_MODEL:?}" --answer-config-dir "${BENCH_CODEX_DIR:?}" \
  --max-tokens "${BENCH_MAX_TOKENS:?}" --max-usd "${BENCH_MAX_USD:?}"
node bench/handoff/run.mjs --real --first 301 --trials 1 --single --harness codex \
  --single-model "${BENCH_SINGLE_MODEL:?}" --config-dir "${BENCH_CODEX_DIR:?}" --max-tokens "${BENCH_MAX_TOKENS:?}"
```

启动前打印计划并写入 `plan.json`。下表为每题每轮的执行器调用数，按实际启动的答题或调查 Run 计，不含版本与设置探测，也不等同于供应商 API 请求数。下限假设清单首答不触发补救，上限假设每题都触发。

| 模式 | 调查方 | 答题方 | 合计 |
|---|---:|---:|---:|
| 原六组 | 2–3 | 3–6 | 5–9 |
| 跨厂商 | 2–3 | 2–5 | 4–8 |
| 人为缺项四组（含跨厂商） | 1–2 | 1–4 | 2–6 |
| 单会话 | 1 | 1 | 2 |

311–320 是难题，321–324 是人为缺项题，分两批跑，`summary.json` 才不会把两类混在一起：

```sh
node bench/handoff/run.mjs --real --harness codex --config-dir "${BENCH_CODEX_DIR:?}" --model "${BENCH_CODEX_MODEL:?}" --effort low --first 311 --trials 10 --max-tokens 2400000
node bench/handoff/run.mjs --real --harness codex --config-dir "${BENCH_CODEX_DIR:?}" --model "${BENCH_CODEX_MODEL:?}" --effort low --first 321 --trials 4 --max-tokens 600000
```

以下停线只适用于旧试跑。每次 Run 结束后按快照记账，Codex 累计输入和输出 token，Claude 累计美元。任何一家达到上限或缺少该家预算计数，就停止整批后续调用。**最后一次调用可能超限**。超限保留已完成的行和 `summary.json` 的 `halt`。有 halt 时各组可能不齐，不能直接比较。强制中断可能没有汇总文件。

每次调查用临时工作区，调查完清空它。实际子进程仅继承临时 HOME、PATH 和专用 CODEX_HOME 或 CLAUDE_CONFIG_DIR。Codex 忽略个人配置和规则，关闭应用、插件、MCP、子 agent 等，使用[只读权限配置](https://developers.openai.com/codex/permissions/)限制到运行时和当前工作区，禁止命令联网，答题时还关闭 shell。Claude 需 macOS 和支持 `--restricted`、`--safe-mode` 的版本，严格限制 MCP，调查只开放 Read 并将自动许可限定到 `evidence/`，答题不给工具。调查后若快照记录到工具调用，整批停止。图内未验证真实 CLI 的登录、沙箱、会话续接与计数，也不能从假执行器结果推断真实模型表现或进程恢复。

## 配对和判分

沿用旧脚本的题号生成器和八项事实。为免组间通过文件传答案，第二步直接回复 JSON。第一步已生成的卡片和原生会话是唯一交接材料。

| 组 | 输入及处理 |
|---|---|
| card / fork | 共用一次无清单调查。card 新开会话只拿 L0 卡片，fork 从原调查会话分叉。 |
| contract | 另开图，调查时明确要求在卡片前 400 字内交回清单。第二步用与 card 相同的题面首次作答。 |
| repair / retry | 共用 contract 的调查和首次作答。检查通过就复用结果。有缺项或格式问题才各补一次，先 resume 原答题会话并列出问题字段，再 fresh 重放首次完整提示词，避免 Point 版本号变化影响对照。 |
| ask | 同样共用首次作答，只在有缺项时触发。续跑第一步的会话，只告诉它缺哪些字段，由它重交整行清单，第二步再拿新卡片新开作答。一题多 2 次调用，排在最后，因为它会换掉其他组读的卡片。 |

`check.mjs` 在独立 Node 权限进程内只收到答卷，检查键、类型和格式，补救提示不含评分结果。`score.mjs` 另按题号重建事实并核对八个值，容忍数字类型、千位分隔符及 ms 后缀。格式合规的错值不触发补救。

## 题目难度和人为缺项

- **1–303：** 原题，内容未变。
- **旧模板 311 起：** 编号和开关名更长，整行清单约 310–380 字符，接近卡片的 400 字上限。另有同名的预发布部署、持有很久但已释放的锁、定时任务开的开关、支付网关超时和退役的 canary。答案仍然唯一。
- **321、322：** 第一步交回后，把卡片里的一个值全部换成 `null`，原文存 `card-original.txt`。第一步的会话不动。repair 和 retry 看不到这个值，答不出是设计使然，用来和 ask 对照。
- **323、324：** 卡片齐全，首次作答时要求把一个值写成 `null`，带要求的原文存 `contract-injected.txt`。retry 重放的提示词去掉了这句。repair 续接的会话里仍有这句要求，所以它和自然漏填不完全一样。

交接模式下，321–324 只跑清单那四组，结果行带 `defect` 和 `defectKey`。它们只说明“缺了一项以后能不能补回来”，不能用来估计缺项有多常见。

## 证据与离线重算

```sh
node bench/handoff/run.mjs --recompute "${BATCH_DIR:?}"
```

将 `BATCH_DIR` 设为本版脚本打印的批次目录。命令不启动服务或执行器，不改批次。用快照解析器从 CLI 原始事件重取末条非空答复，失败 Run 按空答卷处理。按题号运行 `score.mjs` 和 `check.mjs`，用结果行的 `runIds` 从调用记录重建各组路径、用量、通过率及汇总并打印。与原记录不符时退出非零。需要本版生成的计划、调用、结果、事件和汇总文件。预算在首答前耗尽时允许没有结果文件。

- `results.jsonl` 每题每轮每组一行，`runIds` 列出整条路径，`initialRunId` 标识首次作答。各组用量包括共享步骤，不能跨组直接相加。
- `calls.jsonl` 每次调用一行，含 Run ID、会话、执行器版本、参数指定的模型和强度、快照记账用量。答题的 `grade` 记录 `pass`、`wrongKeys`、`issues`，不要求 JSON 的调查和追问步骤不单独判分，记 null。只把格式检查发现的字段名反馈给执行器。
- `promptPath` 指向实际发送的完整提示词。323、324 的首答指向 `contract-injected.txt`，去掉注入句的 `contract.txt` 只用于重放。`argsPath`、`rawEventsPath`、`stderrPath` 分别保存启动参数、未经快照解析的 stdout 和 stderr。`eventsPath` 保留快照事件。原始文件可能含本机路径或会话信息，不要直接公开。
- `byHarness` 在结果行、各组和批次分别按执行器列出调用数及用量。批次按 `calls.jsonl` 每个 Run 只计一次。用量依据 `data/trifold.sqlite` 的 `runs.usage`，Codex 续接和复制计数已由快照按可用基线扣减，不能直接加原始累计数。任一调用缺费用，路径或批次总费用记 null，另看 Claude 分项。未测缓存也记 null。
- `summary.json` 中 `passRate` 为全对数 / 该组结果数，`wrongDoneRate` 为显示 done 却答错数 / done 数，`falseBlockRate` 为全对却被格式检查拦下数 / 全对数。各组按最终答卷计算，查首次误拦看 contract。分母为零记 null。顶层 `usage` 按实际调用去重合计，缺测项为 null。

### 本次假执行器核对

Node 24.6.0、main 快照 `57adb8f`，13 项测试通过。额外核对下列三批，逐次对照 SQLite 的执行器、模型和六项用量。除 retry 按原始提示词重放外，实际提示词与 Run 编译文本相同。三批均可离线重算，跨会话读取记录为 0。检查用临时批次，不计入真实基线。

| 调查 → 答题 | 题号 | 调用数 | 核对结果 |
|---|---|---:|---|
| Codex → Claude | 1–4 | 11 + 17 | 五组各 4 行，fork 不适用 |
| Claude → Codex | 321–324 | 8 + 16 | 四组各 4 行，ask-source 均回到 Claude |
| Codex → Codex，分别指定模型 | 1 | 5 | 六组各 1 行，保留 fork |
