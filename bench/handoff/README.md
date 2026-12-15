# Q1 · 卡片交接

在仓库根目录用 Node 24 运行。脚本读取 `subjects/main.commit`，清掉继承的 `TRIFOLD_*` 后启动 `subjects/main`，使用新数据目录和回环随机端口。每批第一行打印新目录 `runs/handoff/{stub,real}-*/`。可用 `--out` 指定一个尚不存在的批次目录。

```sh
node --test bench/handoff/run.test.mjs
node bench/handoff/run.mjs --stub
node bench/handoff/run.mjs --stub --harness claude
```

假执行器从日志、部署记录和主机清单取值，四题依次模拟清单齐全、缺一项能补好、补一次仍缺项、卡片里本来就缺项。每个执行器共 32 次调用、24 条组别结果。假数据只能用来验证流程。

## 图外真实试跑（计费）

先由操作者分别准备独立、已登录的 CLI 目录，将路径和模型名设为下面四个 shell 变量。目录需可写，不能是个人配置目录或包含个人配置、技能与 hooks。脚本不读取或复制登录凭证，不转发环境变量里的密钥。CLI 会在指定目录留存原生会话。两个命令分别运行，可单选。

```sh
node bench/handoff/run.mjs --real --harness codex --config-dir "${BENCH_CODEX_DIR:?}" --model "${BENCH_CODEX_MODEL:?}" --effort low --first 301 --trials 3 --repeats 1 --max-tokens 1000000
node bench/handoff/run.mjs --real --harness claude --config-dir "${BENCH_CLAUDE_DIR:?}" --model "${BENCH_CLAUDE_MODEL:?}" --effort low --first 301 --trials 3 --repeats 1 --max-usd 2
```

311–320 是难题，321–324 是人为缺项题，分两批跑，`summary.json` 才不会把两类混在一起：

```sh
node bench/handoff/run.mjs --real --harness codex --config-dir "${BENCH_CODEX_DIR:?}" --model "${BENCH_CODEX_MODEL:?}" --effort low --first 311 --trials 10 --max-tokens 2400000
node bench/handoff/run.mjs --real --harness codex --config-dir "${BENCH_CODEX_DIR:?}" --model "${BENCH_CODEX_MODEL:?}" --effort low --first 321 --trials 4 --max-tokens 600000
```

正式题用 `--first 401 --trials 60`，难度和 311–320 相同，按实际预算设置上限。每次 Run 结束后按快照记账，Codex 累计输入和输出 token，Claude 累计美元。达到上限或缺少预算计数就不再发起调用。**最后一轮可能超出上限**。中断时保留已完成的行和 `summary.json` 的 `halt`，不把缺少的组记作通过。

每次调查用临时工作区，调查完清空它。实际子进程仅继承临时 HOME、PATH 和专用 CODEX_HOME 或 CLAUDE_CONFIG_DIR。Codex 忽略个人配置和规则，关闭应用、插件、MCP、子 agent 等，使用[只读权限配置](https://developers.openai.com/codex/permissions/)限制到运行时和当前工作区，禁止命令联网，答题时还关闭 shell。Claude 需 macOS 和支持 `--restricted`、`--safe-mode` 的版本，严格限制 MCP，调查只给 Read，答题不给工具。图内未验证真实 CLI 的登录、沙箱与计数。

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
- **311 起（含正式题 401–460）：** 编号和开关名更长，整行清单约 310–380 字符，接近卡片的 400 字上限。另有同名的预发布部署、持有很久但已释放的锁、定时任务开的开关、支付网关超时和退役的 canary。答案仍然唯一。
- **321、322：** 第一步交回后，把卡片里的一个值全部换成 `null`，原文存 `card-original.txt`。第一步的会话不动。repair 和 retry 看不到这个值，答不出是设计使然，用来和 ask 对照。
- **323、324：** 卡片齐全，首次作答时要求把一个值写成 `null`，带要求的原文存 `contract-injected.txt`。retry 重放的提示词去掉了这句。repair 续接的会话里仍有这句要求，所以它和自然漏填不完全一样。

321–324 只跑清单那四组，结果行带 `defect` 和 `defectKey`。它们只说明“缺了一项以后能不能补回来”，不能用来估计缺项有多常见。

- `results.jsonl` 每题每轮每组一行，`runIds` 列出整条路径，`initialRunId` 标识首次作答。各组用量包括共享步骤，不能跨组直接相加。
- `calls.jsonl` 每次物理调用一行，可按 Run ID 查实际提示词、快照事件、会话和用量。retry 的提示词文件记录实际送入 CLI 的原文。模型和强度以显式传给执行器的参数为准。
- `summary.json` 中 `passRate` 为全对数 / 该组结果数，`wrongDoneRate` 为显示 done 却答错数 / done 数，`falseBlockRate` 为全对却被格式检查拦下数 / 全对数。各组按最终答卷计算，查首次误拦看 contract。分母为零记 null。顶层 `usage` 按实际调用去重合计，缺测项为 null。
