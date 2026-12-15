# 四种执行器验收

在仓库根目录用 Node 24 运行，快照固定为 `subjects/main`。只跑假执行器可验证测试协议、判分和证据链，不能据此判断真实 CLI 合格。完整四列行为测试需要 macOS，main 在其他平台会拒绝 Claude 的限写启动。不会自动放宽权限。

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
