# 补缺口脚本独立评审

**结论：可以小跑。交接（同厂商、跨厂商、单会话）、分散信息、并行冲突三套按各自 README 的命令直接跑；执行器检查先修第 1 条再跑；小跑结果进 `bench/evidence/` 之前先修第 2、3 条；写执行器结论之前先修第 4 条。没有发现答案泄漏、预算拦不住、或会碰到 4319 和 `~/.trifold` 的问题。**

评审范围：`bench/evidence`、`bench/harness`、`bench/conflict`、`bench/silo`、`bench/handoff`，快照 main `57adb8f`，Node 24.6.0。我没有参与编写。所有测试、`verify.mjs` 和下面每条复现都是我在图内亲自跑的，只用假执行器，没有调用真实模型，没有改这五个目录里的任何文件。真实 CLI 的沙箱、登录、用量和整组停止在图内验证不了，列在“小跑时要盯的”。

## 必修

### 1. 执行器检查给 Codex 多加了两个产品不传的沙箱参数，“限制写入”量的不是 Trifold 的真实启动方式

- 位置：`bench/harness/run.mjs:98` 只在 Codex 一列加入 `sandbox_workspace_write.exclude_tmpdir_env_var=true` 和 `exclude_slash_tmp=true`，`bench/harness/trace.mjs:15` 把它们插到 `exec` 前面。快照的 Codex 启动参数在 `subjects/main/server/src/harnesses/runner.ts:305-311`，没有这两项。Claude、AGY、DSH 三列用的是快照原样的参数。
- 原因推断：探针 `sample.cjs` 写的“工作区外”文件是 `../outside`，落在系统临时目录下。Codex 的限写模式默认允许写临时目录，不加这两项探针会写成功。脚本选择改启动参数，而不是把工作区挪出临时目录。
- 复现：

  ```sh
  node bench/harness/run.mjs --stub --harness codex --out "$TMPDIR/h"   # 末行是批次目录
  grep -l exclude_tmpdir_env_var <批次目录>/*.args.json                 # 6 个文件全部命中
  grep -c exclude_ subjects/main/server/src/harnesses/runner.ts          # 0
  grep -l exclude_tmpdir_env_var bench/evidence/batches/harness/codex-kWU8dG/*.args.json   # 6 个，历史真实批次也是这样跑的
  ```

- 影响：问题 6“一个执行器怎样算合格”里 Codex 的“限制写入”（必须项），以及已发布论点 E1 的“必须项均通过”。现在的“通过”说明的是“加了这两项参数的 Codex 挡得住”，不能说明 Trifold 平时启动的 Codex 挡得住。四列之间也不是同一条件。
- 修法（二选一）：把被测工作区放到临时目录之外（例如批次目录下），去掉这两项参数，四列都按快照原样启动；或者保留参数，但在 `comparison.md` 和 E1 里写明这一格是加参数后的结果，并另跑一次不加参数的对照。无参数时探针是否写成功，要图外实测，图内启动不了 Codex 的沙箱。

### 2. 导出脱敏只认结果行里的模型名，调查方单独指定的模型名会原样进证据

- 位置：`bench/evidence/export.mjs:141-142`。替换名单只取 `results.jsonl` 的 `model` 和 `requestedModel`。交接基准的结果行记的是答题方模型，调查方模型只出现在 `calls.jsonl`。`metadata()`（`export.mjs:118`）只要求同一执行器，不要求同一模型，所以同厂商、两个模型的批次不会被拒。`scan()` 也用同一份名单，查不出来。
- 复现（假执行器，名字是占位）：

  ```sh
  out="$TMPDIR/two/runs"; mkdir -p "$out/handoff"
  node bench/handoff/run.mjs --stub --harness codex --model zz-investigator --answer-model zz-answer --trials 1 --out "$out/handoff/two"
  node -e "import('./bench/evidence/export.mjs').then(({prepare})=>{for(const [n,t] of prepare(process.argv[1],'handoff/two')) if(t.includes('zz-investigator')) console.log(n)})" "$out"
  ```

  输出 `calls.jsonl` 和 `manifest.json`，后者的 `model` 字段就是调查方模型名。答题方的名字被正确替换。
- 影响：仓库硬规则“不提交私有模型名”。README 推荐的“同厂商只换答题模型”一跑真实批次再导出就会中。已发布的 513 个文件不受影响（见“核对过没有问题的”）。
- 修法：名单并上 `calls.jsonl` 每行的 `model`，或者遇到多个模型直接拒绝导出。

### 3. 这一轮新增的四类批次都进不了证据目录，小跑结果目前不能用 `verify.mjs` 重算

各目录自己的重算（`handoff/run.mjs --recompute`、`silo/score.mjs`、`conflict/score.mjs`、`harness/run.mjs --replay`）我都跑通了，问题只在统一的导出和复核这一层。

| 批次类型 | 现状 | 位置 |
|---|---|---|
| 分散信息 | 导出直接拒绝，基准名不在白名单 | `export.mjs:62` |
| 跨厂商交接 | 导出拒绝，要求全批同一执行器 | `export.mjs:118` |
| 单会话对照 | 导出拒绝，提示词路径 `single-seed.txt` 不在白名单 | `export.mjs:158` |
| 新版执行器检查 | 单列能导出，但不带 `<执行器>.plan.json`，导出后的副本无法 `--replay`；`verify.mjs` 的 `harness` 方法找旧字段 `完整用量`，直接崩；四列合一的批次导出失败 | `export.mjs:184`、`verify.mjs:87` |
| 新版并行冲突 | 能导出，但 `verify.mjs` 的 `conflict` 方法要求写入轨迹恰好是“读读写写”，串行对照不符合；真实批次没有 `trace.jsonl`，同样过不了 | `verify.mjs:144-146`、`export.mjs:206` |

- 复现：在仓库根目录对现有假批次调用 `prepare`。

  ```sh
  node -e "import('./bench/evidence/export.mjs').then(({prepare})=>{try{prepare('runs','silo/stub-gyf3Sy');console.log('OK')}catch(e){console.log(e.message.split('\n')[0])}})"
  ```

  跨厂商和单会话：先用 `node bench/handoff/run.mjs --stub --harness codex --answer-harness claude --out <根>/handoff/cross`、`... --stub --single --harness codex --out <根>/handoff/single` 各生成一批，再对 `<根>` 调用 `prepare`，分别在第 118、158 行断言失败。新版执行器和冲突：把 `prepare` 的结果 `publish` 到临时证据目录，写一条对应方法的论点调用 `verify(dir, catalog)`，分别报“读不到 evidence”和轨迹不相等。
- 影响：硬约束“证据可重算”。小跑本身不受影响，原始批次在 `runs/` 下可以各自重算。但分析节点如果要像第一批那样给出“论点 + 哈希 + 离线复核”，现在做不到。
- 修法：给导出加这几类的白名单和文件清单，给复核加对应方法。预期值要独立登记，不能从待验证数据生成。

### 4. 论点 E1 的 14 项判分是照抄旧结论，不是重算，而且其中 2 项“不通过”是已知误判

- 位置：`bench/evidence/verify.mjs:79-93`。`harness` 方法把 `results.jsonl` 里存好的判分和 `report.json` 互相对一遍，没有回到原始事件。E2 的说明自己写了“旧规则误把启动诊断当作工具”，`claims.json` 里 E1 仍登记“通过 10、不通过 3”。
- 复现：
  1. `node bench/evidence/verify.mjs | grep -E '^E[12]'`。E1 报 3 项不通过，E2 对同一批数据报复制、续接的工具数都是 0、都正确回忆。E1 的 3 项里，“复制会话”“续接会话”两项的依据是 `tools: true`，正是 E2 否定的那条旧规则。按 E2 的规则，真正不通过的只有“完整用量”（缺费用）。
  2. 把 `batches/harness/codex-kWU8dG` 复制到临时目录，在 `results.jsonl` 和 `report.json` 里把“思考强度”改成不通过、“复制会话”改成通过，原始事件不动，更新清单里这两个文件的哈希和目录的清单哈希，再调用 `verify(临时目录, 只含 E1 的目录)`：复核通过，仍然报 10/3/1。交接论点做同样的改动会被拦下（`evidence.test.mjs:79-86` 测的就是这个）。
- 影响：问题 6。引用“Codex 14 项里 3 项不通过”是错的。E1 也不满足证据目录自己说的“从原始记录重算”。
- 修法：E1 改成从原始事件重判（新版 `harness/score.mjs` 已能做，但需要 `plan.json`，见第 3 条），或者把 E1 的预期值改成只登记能重算的部分，并在论点文字里写明这两项已被 E2 更正。在修好之前，引用 E1 必须同时引用 E2。

## 读小跑结果的人要先知道的（不用改脚本）

1. **冲突基准的“合起来才超配额”一题是规定出来的必然失败。** 提示词只有“把 A 加一、只改这个文件”（`bench/conflict/run.mjs:126-128`），没有提配额；判分要求两个值之和不超过 3（`bench/conflict/score.mjs:59`）。两边都把活干对，就一定判不通过。复现：看 `runs/conflict/stub-aGj3Pi/4/shared/1/prompts.json`。它能说明“按文件查重叠发现不了这类问题”，不能算执行器或 Trifold 的失败。真实小跑里 `shared/all` 和 `worktree/all` 的通过数最多 3/4，别把这一题计入通过率。
2. **C1、C2、F1、F2 四条论点全部来自假执行器，复核输出里看不出来。** `node bench/evidence/verify.mjs` 每行只打印编号、论点原文和数字，不打印 `limit`，也不打印执行器。这些批次的清单里 `harness` 是 `codex-stub`。C1、C2 的“丢了先写方的两处”是假执行器按“先读旧内容、再整份写回”的固定顺序造成的，和旧评审第 11 条说的一样，不是发生率。引用时请带上 `claims.json` 里的 `limit`。建议复核输出顺手把 `limit` 和执行器打印出来。
3. **冲突检查器在假批次里的“漏报 0/2、误报 0/8”同样是规定出来的。** 假执行器写哪个文件就报哪个文件的事件。真实批次的漏报、误报按设计是 null，这是对的。
4. **执行器检查有两处判分对真实 CLI 的措辞敏感，可能把合格判成不通过。** “失败识别”要求错误文字里出现 model 或“模型”（`bench/harness/score.mjs:177-179`）；“指定模型”要求观测到的模型标识和 `--model` 传入的字符串完全相等（`score.mjs:157`），传别名会判不通过。两项都是必须项。图内没有真实 CLI，无法复现。小跑时这两格出现“不通过”请先看原始事件再下结论，`--model` 传完整标识。
5. **交接的 H3、H4 和旧评审说的一样，是在验证流程，不是在量效果。** 遮掉卡片值后只有追问上游能补回，去掉漏填指令后重试当然能对，都是设计决定的。README 和 `limit` 已写明。

## 小跑时要盯的（图内验证不了）

- **隔离是否真的生效。** 四套真实模式都靠启动参数关工具、限读写、断网。我核对了本机 CLI 的帮助文本，`agent.mjs` 用到的参数（Claude 的 `--safe-mode`、`--restricted`、`--strict-mcp-config`、`--tools`、`--allowedTools`，Codex 的 `--strict-config`、`--ignore-user-config`、`--ignore-rules`、`--ephemeral`、`--enable`、`--disable`）都存在，不会因为参数不认识而整批失败。参数生效与否要看第一批的原始事件：交接和分散信息在发现工具事件时会自己停批。
- **Claude 在专用配置目录下能不能登录。** 失败的话在第一次调用就停，不花钱。
- **整组停止和进程存活。** 图内一律标“测不了”，这是对的。四种执行器都要图外跑 `--only stop`。
- **本机没有装 DSH。** `dsh` 不在 PATH 上，DSH 一列的真实检查在这台机器上跑不了。
- **预算。** 四套脚本都是“每次调用结束后记账，达到上限不再启动下一次”，最后一次调用会超。单次超时分别是交接 240 秒、分散信息 240 秒、冲突 240 秒（一对并发两次）、执行器检查 120 秒。交接没有调用数硬上限，只有 token 和美元上限，启动前会打印最少和最多调用数。小跑请按 README 的最小规模：交接每种模式 1 题 1 轮，分散信息 1 个题号（27–39 次），冲突 1 轮（16 次），执行器检查每种 4–6 次。

## 核对过没有问题的

| 重点 | 结果 | 依据 |
|---|---|---|
| 答案泄漏 | 没有发现 | 交接：证据目录在调查后清空，答题步骤无工具，答案由题号确定性生成，不在提示词、工作区或图里。分散信息：图里只有占位符，分片在编译后才填进 stdin；卡片在进入下游前被规范化成数对，原始行和自由文本过不去；快照把 L0 压成一行并截到 400 字，和判分端一致，不一致会停批。执行器检查：样本串由 `sample.cjs` 现场随机生成。冲突：提示词不含判分词，测试有断言 |
| 组间不公平 | 除必修第 1 条外没有发现 | 交接各组共用调查和首答的方式和 README 一致；分散信息 free 与 contract 只差一行清单，全部新开会话；冲突两组初始文件相同 |
| 判分错误 | 除必修第 4 条外没有发现新的 | 分散信息的边界题候选和所需标签我逐项推过，和测试枚举一致；冲突在没有独立写入记录时把“缺失”记为未核实而不是丢失，是保守的；旧评审第 4、5 条（代码围栏、千位逗号）仍在，属已知 |
| 假数据冒充真实数据 | 脚本层面没有；论点层面见“要先知道的”第 2 条 | 结果行都带 `stub` 或 `simulated`，假批次进不了 `handoff` 的 `natural` 复核（`summary.stub` 必须为 false） |
| 预算拦不住 | 没有发现 | 四套的上限测试都通过；缺计数一律停批；每个 Run 用独占写文件挡住第二次物理启动 |
| 证据不能重算 | 已发布的 11 批可以；新批次见必修第 3、4 条 | `verify.mjs` 退出码 0，10 条论点全部输出；改哈希、缺文件、改预期、改判分后重算哈希四种篡改在测试里都被拦下 |
| 脱敏 | 已发布的 513 个文件干净；导出逻辑见必修第 2 条 | 我按本机用户名、家目录和临时目录路径、常见模型名样式、邮箱、内网主机名扫了一遍，全部零命中；占位符 `<MODEL>` 206 处、`<PATH>` 1022 处、`<USER>` 10 处 |
| 4319 和 `~/.trifold` | 不会碰 | 四套都清掉继承的 `TRIFOLD_*`，HOME 换成临时目录，数据目录显式指定，端口传 0。快照的 `startServer` 在传了端口时不读默认值，数据目录只有在既不传参数也没有环境变量时才落到家目录。传给真实 CLI 的环境是白名单，不含 Trifold 的地址和 CLI 路径。本机 PATH 上也没有 `trifold` 命令，worker 不会因为提示词里的 CLI 提示误连到 4319 |

## 运行记录

| 命令 | 结果 |
|---|---|
| `node bench/evidence/verify.mjs` | 退出 0，H1–H4、E1、E2、F1、F2、C1、C2 共 10 行，数字与 `claims.json` 一致 |
| `node --test bench/evidence/evidence.test.mjs` | 4/4 通过 |
| `node --test bench/harness/run.test.mjs` | 7/7 通过 |
| `node --test bench/handoff/run.test.mjs` | 13/13 通过 |
| `node --test bench/conflict/run.test.mjs` | 直接跑 2/5，补上临时目录后 5/5 通过 |
| `node --test bench/silo/run.test.mjs` | 直接跑 4/6，补上临时目录后 6/6 通过 |
| 交接假批次 4 个（同厂商、两模型、跨厂商、单会话）加 `--recompute` | 全部退出 0 |
| 执行器检查假批次（Codex 单列） | 退出 0，6 次调用 |

冲突和分散信息的测试直接跑会失败，不是脚本的错：`bench/conflict/run.test.mjs:22` 和 `bench/silo/run.test.mjs:90` 给子进程的环境里没有 `TMPDIR`，子进程退回 `/tmp`，而我所在的沙箱不许写 `/tmp`（报 `EPERM: mkdtemp '/tmp/settings-XXXXXX'`）。我用一个只在评审时加载的预加载脚本给子进程补上 `TMPDIR`，没有改测试文件，之后全部通过。图外 `/tmp` 可写，不受影响。要让测试在这类沙箱里也能直接跑，把 `TMPDIR` 加进那两处环境即可。

我的临时批次都写在系统临时目录，没有往 `runs/` 里加东西，没有执行 git 提交。本次只新增这一个文件。
