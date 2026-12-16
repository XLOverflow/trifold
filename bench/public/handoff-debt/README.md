# Handoff Debt 单题试接

从仓库根目录运行 `node bench/public/handoff-debt/run.mjs --stub`。默认写入新的 `runs/handoff-debt-stub-*/`。也可传 `--out` 指定尚不存在的目录。假 agent 的动作和用量是测试输入，不能用于比较优劣。

题目取自 `reference/public/agent-handoff-debt` 的 `astropy__astropy-12907`。仓库没有冻结现场，脚本按题目配置的提交从 GitHub 只读取得 `astropy/modeling/separable.py`，校验 SHA-256，在内存里构造一次仍会填满整个矩阵块的未完成修改。需要能访问 raw.githubusercontent.com。

每轮启动一个调查 Point，检查后不改文件。三个接手 Point 按顺序恢复同一文件并核对哈希。普通卡片和加清单的卡片各开新会话，清单由脚本补在同一份摘要前面。恢复原摘要后，最后一组通过 `append_upstream` 接原会话。两轮共 8 次调用。脚本断言实际会话 ID、卡片投递、无跨读和四项假用量。每批用独立临时 HOME、新数据库和随机端口。

- `results.jsonl` 每行记录一次调用，按 `repeat` 和 `arm` 配对。每轮 `seed` 单独记一次。原始提示词见 `<pointId>.prompt`，事件见 `eventsPath`。未测的用量为 null。
- `referenceMatch` 仅判与 SWE-bench Verified 同题参考补丁应用后的单文件 SHA-256 是否完全一致。参考补丁来自 [SWE-bench Verified](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified)，不下发给 agent。空文件、未修改文件和半成品均须判错。假 agent 从现场表达式提取操作数，六次接手都须匹配参考哈希。
- `repeatedSteps` 数接手后第一次 file_change 之前，与调查阶段命令完全相同的 command_execution 完成事件。没有 file_change 时统计全段。换写命令、用 shell 改文件都可能使这个近似值失准。

仅供图外操作窗口的入口为 `node bench/public/handoff-debt/run.mjs --real --model "$MODEL" --config-dir "$BENCH_CODEX_DIR"`，检查关卡 A 和计划哈希，复用隔离的 Codex 包装器。真实调用未验证。

**限制**　本机未跑原版 OpenHands 轨迹、完整 Astropy 仓库或 SWE-bench Docker 测试。其他等价修法可能不匹配。这里只能验证交接通路和参考文件匹配，不能报官方修复率或论文的 rediscovery cost。
