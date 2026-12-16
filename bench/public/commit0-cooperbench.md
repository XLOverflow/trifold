# Commit0 和 CooperBench · 阶段 0.4

从仓库根目录运行。离线自检用真实的题面、测试 ID、只读快照和假 CLI，不用 Docker 或账号，也不产生正式成绩。

```sh
node --test bench/public/run.test.mjs
```

## 操作窗口准备题目

需要 Node 24、Git、tar、bzip2 和本地 Docker。脚本只使用本地镜像，不拉取，不安装。Commit0 评分容器断网。CooperBench 的官方 runner 每次要装测试依赖，只有它的评分容器联网。

把选题 JSON 放在 `reference/public/` 下。顶层为 `{"stage":"0.4-pilot","cases":[...]}`，每个库或功能对对应一项。

- **Commit0** 从 `reference/public/commit0/commit0/configs/base.yaml` 指定的 test split 取原始记录，保留 `repo`、`base_commit`、`reference_commit`、`src_dir` 和 `test`（含 `test_cmd`、`test_dir`），另加 `image`，值为该库的本地 Commit0 镜像名。镜像按官方 `Commit0Spec` 构建，须在 `/testbed` 有两个提交、已装好依赖的 `.venv` 和 pytest JSON 插件。仅下载框架仓库不包含这些记录或镜像。
- **CooperBench** 从 `reference/public/CooperBench/dataset/subsets/all.json` 选一对。例如 `{"repo":"dottxt_ai_outlines_task","task_id":1655,"pair":[6,7],"image":"local-outlines:task1655"}`。把示例镜像名换成对应任务的实际本地镜像名。镜像内应有 `/workspace/repo` 和官方 `/usr/local/bin/runner.sh`。

试跑每套限一题。正式选题另开批次，写 `"stage":"0.4"` 及关卡 B 确认的正数 `multiple`，每套题量为偶数。按各题库内的输入顺序交替分配 Codex → Claude 和 Claude → Codex，同一题两遍方向固定。试跑时 Commit0 用前者，CooperBench 用后者。

## 先冻结再执行

```sh
node bench/public/run.mjs freeze pilot reference/public/selection.json
node bench/public/run.mjs run pilot main --stub
```

冻结时只导出基础提交。Commit0 用源码差异作标准答案。CooperBench 没有合并后的标准答案，两份官方功能补丁分别对自己的测试校准。候选代码连导入都失败、pytest 没有报告时记 0 分。标准答案满分、空白零分才写出 `runs/public/pilot/plan.json` 和校验值。复用同一批次时核对图、分工、题面、基础树、镜像 ID、测试和参考补丁。已存在的输出目录不会覆盖。

真实运行仅限图外操作窗口。沿用 `runs/preflight.json` 的强档和 Claude 配置以及独立登录目录环境变量 `BENCH_CODEX_DIR`、`BENCH_CLAUDE_DIR`。入口和执行器按 `bench/plan/check.mjs` 校验计划与关卡。试跑 main 需要 A，正式 main 需要 B，after 需要 D 和同批完整的 main 结果。

```sh
node bench/public/run.mjs run pilot main --real
# 正式批次在关卡 B 后单独冻结，关卡 D 后仍用相同批次名
node bench/public/run.mjs freeze formal reference/public/formal-selection.json
node bench/public/run.mjs run formal main --real
node bench/public/run.mjs run formal after --real
```

## 读结果

每题每组两遍。单人组直接运行 CLI。Trifold 三组在同一工作树串行做两个 Point。Commit0 先实现再复核，CooperBench 先做第一项再集成第二项。比较的是最终交付物，未复现 CooperBench 的实时通信协议。每次从无 Git 历史的基础树开始，标准答案、隐藏补丁、评分日志均留在工作树外。after 复用 main 的单人组。

- 每个 `stub-main`、`real-main` 或对应的 after 目录保存 `results.jsonl` 和 `summary.json`。逐次目录有提示、事件、执行记录、候选补丁和评分日志。假数据只验流程。
- Commit0 以官方压缩清单中的非空测试 ID 为分母，缺失 ID 算失败，按库等权平均。CooperBench 同一补丁分别接受两个功能的官方测试，退出成功且有通过记录才算单项过。按遍报告双过对数。
- 四项为 `inputTokens`、`cachedInputTokens`、`cacheWriteTokens`、`outputTokens`。输入已含缓存，倍数只用输入加输出。未报告的计数记 null，`countersComplete=false` 时试跑不能验收。混用组记录相对两个单人的倍数。正式封顶按同题同遍适用单人用量中较小者乘 `multiple`，在 CLI 回报用量后检查。超额计未完成并停止后续 Point，单次 CLI 内可能超额。
