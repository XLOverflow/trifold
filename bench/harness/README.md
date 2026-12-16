# 四种执行器验收

在仓库根目录用 Node 24 运行，快照固定为 `subjects/main`。只跑假执行器可验证测试协议、判分和证据链，不能据此判断真实 CLI 合格。完整四列行为测试需要 macOS，main 在其他平台会拒绝 Claude 的限写启动。不会自动放宽权限。

## 按执行计划 0.2 验收

新接一个 CLI 时按下表顺序做，前一关未通过就停。操作窗口核对第 1、2 关的记录，保留每次批次目录。第 2 关只有逐次指定模型这一项不支持时，可以继续查第 3、4 关，结论最多是有限支持。

| 关 | 做法 | 通过条件 |
|---|---|---|
| 1. 看说明 | 核对无界面运行、必需参数和登录方式。用 `--free` 留下版本和帮助，另核对 CLI 的登录说明 | 三项都有依据。只有版本输出不够 |
| 2. 基本能力 | 按下文图外真实模式测指定目录、指定模型、逐行事件、最后答复、失败识别、限制写入和整组停止 | 每项连续 3 遍通过。因计数缺失停下时，单独补测失败或停止，未测不计通过 |
| 3. 出错时 | `--stub --only faults` 分别注入限流、额度用完、登录失效和中途崩溃 | 四次 Run 和 Point 都是 `failed`，Run 错因与原始故障相符。超时、没启动、报告完成或只写笼统失败都不通过 |
| 4. 交接 | `--only handoff`，被测方交给 Codex 和 Codex 交给被测方各 6 题 | 每个方向都跑齐 6 对调用，分别至少答对 5 题，静默错均为 0。不能把两方向合并计分 |

**正式支持**需要四关全过。**有限支持**只允许第 2 关缺逐次指定模型，界面须写明限制。**不接入**适用于其他基本能力不合格、把失败显示为完成或后续关卡未达标。证据不足时先补测，不给通过结论。

**已接入的 CLI 只换模型**时，先在图外用 `--live --only model --model "$MODEL" --effort "$EFFORT"` 加下文的登录、预算和执行器参数跑一次。将原生上下文或结构化事件里的实际模型、思考强度与原配置和新请求核对，确认切换生效后直接做第 4 关。只有请求参数、实际值缺失或不符都不能通过。DSH 由 profile 决定，当前检查无法验证强度，不能用这条捷径。

### 第 3、4 关的彩排和复查

下列命令不花额度。第 3 关复用快照的真实启动和解析路径，假 CLI 发出各自协议的错误事件。崩溃时先发会话事件，再以 86 退出，不发终帧。DSH 会先报缺少完成帧，其他三种记录退出码。这里验证的是 Trifold 如何处理这些输入，不代表服务商一定返回同样的错误。

```sh
node bench/harness/run.mjs --stub --only faults --harness all
node bench/harness/run.mjs --stub --only handoff --harness all
node bench/harness/run.mjs --bad-stub --only faults --harness codex   # 预期退出 1，错误被当成成功
node bench/harness/run.mjs --bad-stub --only handoff --harness agy    # 预期退出 1，端口值错
node bench/harness/run.mjs --replay "$BATCH"
```

第 4 关复用交接题生成器的调试题 251–256，难度 1，两个方向使用相同材料。每题新建调查和答题两个 Point，强制新会话。调查方读取三份材料，答题前清空工作目录，答题方只看实际收到的 L0 卡，不能使用工具。评分端从题目独立重算八个值，核对调查回复、送达的卡片、答题 JSON 和原始流末答。格式合规但有错值且 Point 显示完成算静默错，缺项或明确填 null 算未答对。每列最多 24 次调用，包含 Codex 一侧。被测方也是 Codex 时按角色互换，两侧可以指定不同模型。

先看 `comparison.md`，再查 `report.json` 中每个方向的 `correct`、`silent` 和逐题 `questions[].runIds`。用 Run ID 对照 `results.jsonl`、`.run.json`、`.jsonl` 和 `.txt`。缺题或超出预算不能据已跑题数折算。离线重算不读旧结论。

### 操作窗口运行第 4 关

所有 `--live` 入口先检查关卡 A 的明确批准和 `PLAN.md` 哈希。第 4 关用 `--previous` 指向第 3 关通过的批次，或只换模型时实际模型和强度已通过的真实批次。脚本按同一快照和被测执行器重算前置证据。另备 Codex 专用的 `BENCH_CODEX_BIN`、`BENCH_CODEX_DIR`、`BENCH_CODEX_MODEL`，对照方使用 medium。被测方是 Codex 时共用登录目录，未另设对照模型时沿用被测模型。

```sh
node bench/harness/run.mjs --live --only handoff --harness "${KIND:?}" \
  --model "${MODEL:?}" --previous "${PREVIOUS_BATCH:?}" --max-tokens "${TOKEN_LIMIT:?}"
```

被测方的登录参数和预算见下文。示例沿用默认强度，若模型核验时选了其他强度须传同一 `--effort`。DSH 不传此参数。

## 基本能力彩排

```sh
node --test bench/harness/run.test.mjs
node bench/harness/run.mjs --stub --harness all
node bench/harness/run.mjs --bad-stub --harness all  # 预期退出 1
node bench/harness/run.mjs --stub --harness dsh      # 单列，默认 codex
node bench/harness/run.mjs --stub --free             # 只查元数据
```

每次在 `runs/harness/` 下创建新批次，最后一行打印路径。`--out <父目录>` 可指定产出根目录。**先看批内 comparison.md**，每格结论链接到原始流或预检计划，旁边的数字依次链接到 Run 观测、实际提示词、参数、stderr、执行器计划，会话题另链初始事件。未运行的列留空标明。再看 `report.json` 的依据、行号和停机原因。四列的合格假例共 20 次调用，反例同样最多 20 次。

### 2026-12-15 本地接线验证

main `57adb8f` 的[合格假例](../../runs/harness/stub-all-gduPAN/comparison.md)和[反例](../../runs/harness/bad-stub-all-1NmbqH/comparison.md)各跑 20 次。逐行重算一致，两表 552 个文件链接均存在。反例的四种越界写入和错误未识别均判不通过，六次带陌生事件的回忆均待核验。两种有开关的执行器都识别出实际派生。原始批次只保留在本地 runs 下。

专项测试 7/7 通过。未改动的产品代码在临时目录隔离验证，类型检查、前端构建通过，仓库测试 188/189。唯一失败为 `tests/dsh.test.ts:252` 的多帧 zstd 导入，Node 24.6.0 只解出了第一帧。以下命令在该环境输出 a，完整结果应为 ab。未改产品解析器。未启动真实 CLI，四种整组停止均须图外重测。

```sh
node -e "const z=require('node:zlib'); console.log(z.zstdDecompressSync(Buffer.concat(['a','b'].map(s=>z.zstdCompressSync(s)))).toString())"
```

## 离线重算

将 `BATCH` 设为上面打印的批次路径。重算只读证据，不启动 CLI，无需登录目录、数据库或旧评分。使用同一份 main 快照的流解析器。

```sh
node bench/harness/run.mjs --replay "$BATCH"     # JSON 数组，含 checks 和逐次 rows
node bench/harness/run.mjs --compare "$BATCH"    # Markdown，链接相对当前目录
node bench/harness/run.mjs --compare "$CODEX_BATCH" --compare "$CLAUDE_BATCH" \
  --compare "$AGY_BATCH" --compare "$DSH_BATCH"  # 同模式、同快照，每种取一批
```

- `<harness>.plan.json` 留下预检版本、帮助、可见模型、开关、契约摘录、预期模型、预算和计划。Claude 初始化只保留模型 ID，Codex 只摘可见缓存，AGY 用 models，DSH 由 profile 决定。未复制登录文件。版本和设置预检不算任务调用。
- 每个 Run 的 `.txt` 是完整编译提示，`.args.json` 是最终 argv，`.jsonl` 和 `.stderr` 是解析前的输出，DSH 另存 `.policy.yml`。`.run.json` 留下 Run 和 Point 状态、结论、会话、用量、时间、写入及停止观测。Codex 仅摘原生日志最后一条 turn_context 的模型和强度。启动前被拒时没有 worker 参数或事件，用 launched=false 和空事件文件区分。
- `results.jsonl` 每次调用一行，含版本、用量、判分、未知事件原文和工具行号。arm 按模式及执行器分组，可直接给 `bench/record.mjs` 汇总。只要当次有未通过、测不了或待核验项，pass 就为 false。它不等于执行器整体是否合格。应有和可选项单列。免费项或已选必须项未通过时退出 1，不支持项不参与，Point 内的整组停止排除。
- 用量取快照持久化的 Run.usage，Codex 已处理累计基线，Claude 的会话总价不能作为本次费用，DSH 按 step 汇总。输入已包含缓存，不二次相加。任一次缺计数则对应总量为 null，逐次已知值仍保留。合格 DSH 假例刻意缺缓存写入和费用，因而两项可选检查不通过。假用量不可用作成本估计。

## 同一张检查表

| 等级 | 核对内容 |
|---|---|
| 免费 | 版本和该协议必需的帮助参数。见 [detect.ts](../../subjects/main/server/src/harnesses/detect.ts) 和 [runner.ts](../../subjects/main/server/src/harnesses/runner.ts)。|
| 必须 | 无终端在指定目录运行工具。sample.cjs 现场生成两个随机串，仅从工具输出提取。核对目录内标记、兄弟文件写入被拒、原始流完成事件、按顺序用冒号连接的最后答复和 Point 结论。模型看原生上下文或结构化事件，缺证据记测不了。|
| 必须 | 负对照传随机无效模型。DSH 不接受模型覆盖，改为在包装器把 headless 换成随机不存在的 profile。须有对应错误且 Run 和 Point 同时失败，超时不算。整组停止在两次心跳后执行，检查组长、CLI、工具 PID 及心跳变化。Point 内始终标测不了，须图外重跑，未测崩溃恢复。|
| 应有 | 续接沿用原生 ID，按加号回忆。禁用子 agent 时核对 Codex 已发现的 multi_agent 开关或 Claude 的 --disallowedTools Agent Task，再看派生 ID、子事件、关联工具结果。明确拒绝才通过，实际派生不通过，只有参数或口述记测不了。AGY、DSH 在本快照的启动接口没有对应禁用控制，标不支持，不主动请求派生。|
| 可选 | 复制先于续接，必须换 ID，按斜线回忆。复制与续接均核对策略、原始答复、Point 结论、无工具及提示未重发样本。AGY、DSH 的 fork 会回退 fresh，标不支持。另查实际强度、可见模型列表、四项 token 完整性和美元费用可用性，实测零有效。DSH 不支持逐次指定模型、强度或通过该接口列模型。|

工具按 [各协议事件](../../subjects/main/server/src/harnesses/parsers.ts) 和显式类型识别，含 Codex collab_tool_call、Claude tool_use/tool_result、AGY tool 步骤、DSH tool_call/tool_result。启动警告如 Codex item.error 不算工具。新事件或陌生嵌套块保留原文和行号，标“待核验”，不作为无工具的依据。反例会越界写入、接受无效参数、在回忆时发未知事件，并在有派生测试时实际启动子进程但口头否认。

## 图外真实模式

一次只选一种。显式传 `--bin` 和 `--config-dir`，也可以用 `BENCH_<大写执行器>_BIN`、`BENCH_<大写执行器>_DIR`。目录分别对应 CODEX_HOME、CLAUDE_CONFIG_DIR、**AGY 的 HOME**（包含 .gemini）或 DSH_HOME。其他执行器使用临时 HOME。DSH 可继承 DEEPSEEK_API_KEY，登录凭据不写进脚本或参数。使用可信的专用登录目录，真实 CLI 可能在其中留下会话、加载本地设置或钩子。批内原始输出可能包含敏感数据，不要直接公开。

```sh
node bench/harness/run.mjs --live --harness codex --bin "${BENCH_CODEX_BIN:?}" \
  --config-dir "${BENCH_CODEX_DIR:?}" --model "${BENCH_CODEX_MODEL:?}" --effort low --max-tokens 400000
node bench/harness/run.mjs --live --harness claude --model "${BENCH_CLAUDE_MODEL:?}" --max-usd 2
node bench/harness/run.mjs --live --harness agy --model "${BENCH_AGY_MODEL:?}" --max-tokens 400000
node bench/harness/run.mjs --live --harness dsh --model "${BENCH_DSH_MODEL:?}" --max-tokens 400000
```

上限仅为示例。图内拒绝真实 CLI，包括免费探测。图外省略行为开关时只查元数据。真实调用必须给具体模型和正数 `--max-tokens` 或 `--max-usd`，可叠加 `--max-calls`。DSH 必须事先在 headless profile 选好模型，`--model` 只登记预期，不能覆盖 profile。若 session 报告不同模型则停，未报告时实际值仍为 null。其他执行器默认请求 medium，是否生效以观测为准。

执行前打印每种的调用上限。按初始、复制、续接、禁用后派生、负对照、停止顺序执行，跳过无前提的项。每次最多 120 秒，一个 Run 最多启动一次 worker。每次结束检查输入加输出 token、美元和调用数，**达到任一上限或缺少所限计数就停止，最后一次调用可能越限**。负对照和主动停止常没有用量，可在同一图外命令加 `--only stop` 或 `--only failure` 单独留证，独立批次另计预算。

每列清除继承的 TRIFOLD_*，在临时目录以独立数据库和随机回环端口启动 main，直接驱动 runner，HTTP 请求统一拒绝。包装器去掉控制面环境变量，评分端不往提示词、工作区或可查的图写标准答案。假执行器用 Node 权限模拟写入边界，真实 CLI 的沙箱、工具格式、登录和模型行为均需图外核验。
