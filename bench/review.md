# 基准脚本独立评审

**可以试跑。试跑前必须修 1 条：执行器检查的真实命令没有指定模型，会悄悄用本机 Codex 配置里的默认模型。** 其余问题不挡试跑，但有两条会影响怎么读试跑结果（下文“以后再说”的第 1、2 条），分析试跑的人要先看。

评审范围：`bench/handoff/`、`bench/fault/`、`bench/conflict/`、`bench/harness/` 和 `bench/record.mjs`，快照 main `57adb8f`、PR #21 `52d117f`。四套假 agent 版本都实际跑过，全部跑通。没有调用真实模型，没有改 `bench/` 下的脚本。

## 试跑前必须修

### 1. 执行器检查的真实命令不指定模型

`bench/harness/README.md` 给的真实命令是 `node bench/harness/run.mjs --live --effort medium`。不带 `--model` 时，`run.mjs` 用 `known.defaultModel`，也就是本机 Codex 配置文件里的默认模型。开始计费前只打印“计划发起 N 次执行器调用”，不打印模型名。

复现：

1. 运行 `node bench/harness/run.mjs`（免费档），输出里没有任何一行说明真实运行会用哪个模型。
2. 读 `bench/harness/run.mjs` 中 `model = opt.model ?? known.defaultModel` 一行。
3. 我在本机调用快照的 `discoverCodexModels()` 核对：配置里有默认模型，并且不是用户当天为 Trifold 的 Codex worker 指定的那个（模型名不写进仓库）。

修法：试跑命令加 `--model <要测的模型>`，README 的命令同步改；“计划发起”那一行顺带打印模型名。交接基准的真实命令已经强制要求 `--model`，没有这个问题。

## 试跑前要做的免费核对

这两件不是脚本缺陷，是图内做不了的验证，都不花模型费用。

1. **故障注入在图外重跑。** 图内 `uptime()` 被拒，`hang`、`daemon`、`killserver` 三个场景被标为 `sandboxAffected` 并排除（我这次重跑也是如此）。两个版本的恢复率目前各只剩 `transient` 一个场景。
2. **Codex 只读权限配置在图外验一次。** `bench/handoff/agent.mjs` 给调查步骤的权限配置，图内只能确认到“配置能被解析”：只给配置名、不给权限表会报错，但把 `:minimal` 换成一个不存在的键不报错，而嵌套沙箱在图内无法启动（`sandbox_apply: Operation not permitted`）。图外可以用下面的命令在不调用模型的情况下看它是否真的挡住工作区外的读和所有写：

   ```sh
   cd "$(mktemp -d)" && echo ok > in.txt
   P='permissions={bench={filesystem={":minimal"="read",":workspace_roots"="read"},network={enabled=false}}}'
   codex sandbox -c 'default_permissions="bench"' -c "$P" -- /bin/cat in.txt                  # 应成功
   codex sandbox -c 'default_permissions="bench"' -c "$P" -- /bin/cat "$OLDPWD/bench/handoff/score.mjs"  # 应被拒
   codex sandbox -c 'default_permissions="bench"' -c "$P" -- /usr/bin/touch x                 # 应被拒
   ```

   `codex sandbox` 和 `codex exec` 是否用同一套方式套用这份配置，我没法在图内确认，所以这只是一个便宜的预检，不能替代下面“以后再说”第 3 条的事后检查。

## 可以以后再说

按对结论的影响排序。前三条请分析试跑结果的人先读。

### 交接基准

**1. 补救问的是下游，卡片本身缺项时补不回来。需要用户决定补救该问谁。**
`repair` 续跑的是第二步的答题会话（`run.mjs` 中 `execute('repair', id, { mode: 'resume', … })`），第一步的调查 Point 从不重跑。第二步没有证据，题面又写明不许猜，所以卡片里缺的项它没有正当途径补上。脚本符合原要求（“续跑自己，并指出缺哪几项”），但问题 1 关心的“指出缺什么再补一次”，在卡片缺项这种情况下测不到。假 agent 的“补好了”场景是下游自己漏写了卡片里有的字段，真实模型很少这样错。

复现：把 `bench/` 复制到临时目录，`subjects` 用软链接；把副本 `handoff/stub.mjs` 里 `if (!prompt.includes('HANDOFF')) delete notes.canary_port;` 的条件改成恒真（上游即使拿到清单也漏一项），运行 `node <副本>/handoff/run.mjs --stub --trials 1 --out <临时目录>`。结果 contract、repair、retry 三组全错，`calls.jsonl` 里 `contract-seed` 只出现一次，而它的会话里其实有那个值。

试跑时请统计：每次触发补救，缺项是卡片里就没有，还是卡片里有而下游漏了。前者占多数的话，repair 和 retry 两组的数字说明不了这个机制有没有用。

**2. “显示完成但其实不对”把如实写 null 和编出来的错值算在一起。**
`wrongDoneRate` 的分子是 `status === 'done' && !pass`。card 组的下游按题面对不知道的字段写 null，也算进去。复现：`node bench/handoff/run.mjs --stub --out <临时目录>`，card 组每行 `wrongKeys` 和 `issues` 都是 `["canary_port"]`，`wrongDoneRate` 为 1。对“可信”来说两者不一样：前者是缺，后者才是悄悄错。`results.jsonl` 里已有区分所需的数据：`wrongKeys` 中不在 `issues` 里的键才是格式合规的错值。试跑分析请单独报这个数。

**3. 脚本不检查答题步骤有没有用工具。**
隔离靠的是给真实 CLI 的参数（Codex 关 shell，Claude 不给工具），图内无法验证这些参数真的生效；`run.mjs` 也没有在事后核对。如果参数没生效，答题步骤能读到 `runs/handoff/<批次>/data/` 里调查步骤的完整事件，五组对比全部作废。试跑后请对 `calls.jsonl` 中 `step` 为 `card`、`fork`、`contract`、`repair`、`retry` 的每一行，打开 `eventsPath`，确认没有任何工具调用事件。以后可以把这一步做成脚本里的断言。

**4. 评分不认代码围栏和前后缀文字，会把对的算成错的。**
复现：

```sh
node -e "import('./bench/handoff/score.mjs').then(({score,workload})=>console.log(score(301,'\`\`\`json\n'+JSON.stringify(workload(301).facts)+'\n\`\`\`')))"
```

输出 `pass: false`，八个键全错。题面写了“no markdown”，按格式违规处理说得通，但 3 轮里出现一次就是 33 个百分点。试跑结果里凡是 `wrongKeys` 有 8 个的行，请人工看原文再判断是题难还是格式问题。

**5. 评分对千位分隔符的宽容会放过一种错值。**
答案里在某三位数字前多一个逗号（例如把五位端口写成 `3,1234` 的样子）会被当成对的。我构造的其余 10 种错答（填成主机端口、填成已释放的锁、前后值对调、全 null、空对象、数组包一层、嵌套一层、值为数组、布尔值、时间少前导零）都判错。这一种真实模型几乎不会写出来，不急。

**6. 用量超限中断后，各组条数不等。**
复现：`node bench/handoff/run.mjs --stub --max-tokens 100 --out <临时目录>`，第 9 次调用后停止，card 和 fork 各 2 条，其余三组各 1 条。`summary.json` 仍按各自的条数算 `passRate`。`halt` 非空的批次不要跨组比较。

**7. Ctrl-C 中断后退出码是 0，也没有 `summary.json`。**
README 说“中断时保留已完成的行和 summary.json 的 halt”，这只对超限成立。快照的 `startServer` 自己装了 SIGINT 处理并调用 `process.exit(0)`，`run.mjs` 的 `finally` 不会执行。复现：让假 agent 在某一步停 20 秒，期间向 `run.mjs` 发 SIGINT。结果退出码 0，没有 `summary.json`，`results.jsonl` 和 `calls.jsonl` 保留已完成的行。好的一面是正在跑的执行器确实被停掉了，不会继续计费。

**8. `agent.mjs` 改写 Claude 参数时假设一定有 `--permission-mode`。**
复现：`isolatedArgs('claude', ['-p', '--input-format', 'stream-json'], false)` 返回的第一个参数从 `-p` 变成了 `dontAsk`。快照里 Claude 的模型发现调用就没有这个参数。交接脚本显式传了思考强度，目前不会走到模型发现，所以是隐患不是故障。

### 故障注入

**9. `pass` 列只表示“和写死的预期一致且不是已知缺口”，产品变好也会记成意外。**
复现：取一批 main 的 `gaveup/graph.json`，把 B、C 改成未启动、A 改成 `needs_human`（即产品拦住了未完成的结果），再喂给 `score()`，判定为“意外”，`pass=false`。README 写明了这一点。换第三个版本来测时，只能看 `unrelatedRate`、`recovered`、`errorDepth` 这些从观察值算出的指标，不能看 `pass`。我做的另外五种改动（两版数据互换、续跑换了会话、多出一次调用、对照组结论被改）都被判为意外，没有发现把异常判成符合预期的情况。

**10. “无关工作完成率”是规定出来的最坏情况。**
崩溃、限流、空输出三个场景里，脚本故意扣住 X1，等 A 失败后才放行，所以 X 链固定只完成 1/4。README 解释了原因（避免调度快慢影响结果）。引用 62.5% 和 75% 时要带上这个前提：两版的差距全部来自限流场景，其余是脚本定的。

### 并行冲突

**11. 没有真实模式；丢失数是脚本规定的写法决定的。**
`--stub` 参数被解析但不起作用，这套脚本只能接假 agent。假 agent 的做法是读一份旧内容，改完整份写回（`conflict/stub.mjs` 末尾的 `writeFileSync(target, after)`）。真实执行器的编辑工具多数按补丁改，或在文件变过后拒绝写入，同文件不同段落的那一题很可能不丢。“工作树”一组的工作树是基准脚本自己建的，合并用的是 `git merge-file`，量的是 Git 的行为，不是 Trifold 的功能。

这套脚本能可靠得出的结论只有一条：两个 Point 在同一目录里先后覆盖同一文件时，Trifold 不提示。“丢了 2/4”不能当作真实发生率，README 已说明。试跑阶段这一套没有可花钱跑的内容。

### 执行器检查

**12. 真实运行用的是个人配置和登录态。**
`--live` 不替换 HOME，`trace.mjs` 把完整环境变量（去掉 `TRIFOLD_*` 和 `PROBE_*`）传给真实 Codex。本机 Codex 目录下有全局规则文件和钩子配置，都会被加载；最多 6 个原生会话会留在个人会话目录。这和 Trifold 平时启动 Codex 的方式一致，README 也写了，属于知情即可。但它和交接基准（专用配置目录、忽略个人配置）不是同一种条件，两边的用量不能直接比。

**13. 只有次数和时间上限，没有 token 上限。**
最多 6 次启动，每次 120 秒后强制停止，`trace.mjs` 用独占写文件挡住同一 Run 的第二次启动。没有按 token 或金额停的逻辑。任务很小，风险低。

**14. 免费档也会执行真实的 `codex` 并把本机模型列表写进 `runs/`。**
`node bench/harness/run.mjs` 会运行 `codex --version`、`codex exec --help`、`codex features list`，读本机模型缓存，写出 `runs/harness/codex-*/models.json`。不调用模型，`runs/` 也不进 Git，但把这些文件贴进报告前要先去掉模型名。

### 文档

**15. 顶层 `bench/README.md` 的四条命令有两条路径不存在。**
复现：`node bench/faults/run.mjs --stub` 和 `node bench/parallel/run.mjs --stub` 都报找不到模块。实际入口是 `node bench/fault/run.mjs --subject subjects/main --stub`（PR 版换成 `subjects/pr21`）和 `node bench/conflict/run.mjs --stub`。同一段里“待对应脚本接入后验证”也已过时。

## 六个重点逐项结果

| 重点 | 交接 | 故障注入 | 并行冲突 | 执行器检查 |
|---|---|---|---|---|
| 1 能否拿到标准答案 | 假 agent 路径上没有。检查程序在独立权限进程里只收到答卷，读评分文件被拒（测试通过）。补救提示只含字段名。真实路径靠 CLI 参数，未验证，见第 3 条 | 不适用：被测的是 Trifold，假 agent 是注入器，预期只在父进程 | 同左 | 样本是工具运行时随机生成的；提示词里若出现样本，判“测不了” |
| 2 错的会不会算成对 | 11 种错答里 1 种算对（第 5 条）；反方向有 1 种对的算成错（第 4 条） | 6 种改动都判为意外 | 评分逻辑很短，读过未发现问题 | 我另做了 7 个不合格的假执行器（报错模型、报错强度、答案顺序反了、复制时沿用原线程、回忆错、续接时又调工具、工具进程逃出进程组），对应检查项全部判不通过 |
| 3 对照条件是否一致 | card 和 contract 第二步的提示词除编号、目录名和卡片行外逐字相同；retry 的提示词和首次作答逐字相同；card 与 fork 共用调查，contract、repair、retry 共用调查和首次作答。card 和 contract 的调查是两次独立运行，真实模型下会带入调查本身的波动 | 两版用同一假 agent 和同一超时参数；PR 版把自动续跑的等待从 60/300 秒改成 200/500 毫秒，只缩短时间 | 两组用同一假 agent 和同一写入顺序 | 不适用 |
| 4 假的和真的差在哪 | 假 agent 调查永远全对，不会编值，不会加围栏；“补好了”只模拟下游漏写（第 1 条） | 限流的错误文字是照 PR 的识别规则写的，真实 Codex 限流时是否发出能匹配的文字没有验证 | 见第 11 条 | 假执行器用 Node 权限模型模拟沙箱，子进程始终留在同一进程组；真实 Codex 两者都可能不同，这正是要测的 |
| 5 会不会碰到在用的东西 | 不会。启动前删掉 `TRIFOLD_*`，HOME 换成临时目录，端口随机；真实模式只把 HOME、PATH 和专用配置目录传给 CLI | 不会。子进程环境是白名单，另检查端口不是 4319 | 不会。Git 操作在临时目录，环境是白名单 | 假 agent 档不会。免费档和真实档会用到个人 Codex 配置（第 12、14 条） |
| 6 用量上限是否真停 | 会。`--max-tokens 100` 在第 9 次调用后停，`--max-tokens 60` 在第 5 次后停，Claude 的 `--max-usd 0.0045` 在第 5 次后停；缺用量数字也会停。检查在两次调用之间，单次调用只有 240 秒的时间上限，所以最后一次可能超 | 不调用模型 | 不调用模型 | 次数和时间有上限，token 没有（第 13 条） |

旁证：四套脚本运行时我所在的沙箱只允许写仓库目录和临时目录，全部跑通，说明假 agent 路径没有往 `~/.trifold`、个人 Codex 或 Claude 目录写东西。

## 这次实际跑了什么

- `node bench/handoff/run.mjs --stub`，Codex 和 Claude 各一遍：各 19 次调用、15 条结果，card 0/3，fork 3/3，contract 1/3，repair 和 retry 各 2/3。输出写在临时目录，已不保留。`node --test bench/handoff/run.test.mjs` 5 项通过。
- `node bench/fault/run.mjs --subject subjects/main --stub` 和 `--subject subjects/pr21 --stub`：去掉时间字段后，11 行记录分别和 `runs/fault/main-jdtZvI`、`runs/fault/pr21-0kj5wH` 逐字段相同。新批次在 `runs/fault/main-BICVec`、`runs/fault/pr21-kO23ey`。
- `node bench/conflict/run.mjs --stub`：8 行记录和 `runs/conflict/batch-WiTTj3` 逐字段相同。新批次在 `runs/conflict/batch-ovwONs`。
- `node bench/harness/run.mjs --stub`（14 项全过）、`--bad-stub`（退出码 1）和免费档。新批次在 `runs/harness/stub-KZ3rOD`、`bad-stub-oGqwQd`、`codex-bsJRBq`。
- `node --test bench/record.mjs` 2 项通过。
- 用 `--help` 核对了真实 CLI 的参数名（不调用模型）：`agent.mjs` 用到的 Codex 参数和 12 个功能开关名在本机 Codex 0.175.0 里都存在，`exec fork` 和 `exec resume` 也接受这些参数；Claude Code 2.1.341 有 `--restricted`、`--safe-mode`、`--strict-mcp-config`、`--disable-slash-commands`、`--tools`。

这 6 个新批次是评审重跑，结果和基线一致，不要再计入统计。

## 没有验证的

- 真实模型的任何行为，包括会不会遵守“只回 JSON”、会不会在被追问时编值。
- 真实 CLI 的隔离参数是否生效（第 3 条和免费核对第 2 条）。
- 专用配置目录登录后是否会自动生成 `config.toml` 或 `settings.json`。会的话，`run.mjs` 的检查会拒绝这个目录。
- Claude 在 HOME 指向临时目录时能否读到登录信息。
- 所有和进程存活有关的结论：故障注入的 `hang`、`daemon`、`killserver`，以及执行器检查的“整组停止”。图内的通过结果不算数，以图外重跑为准。
