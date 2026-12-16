# AsynCodeBench 单题试接

**未接通 Trifold worker。** 选用本地 v0.4.2 的 `asyncodebench:cachetools` 和原生 `async_private` 协议。两个独立工作树、分工、合并和探针都归上游管理。

从仓库根目录运行以下命令。

- `node bench/public/asyncodebench/run.mjs --check` 校验发布清单中指标文件的 SHA-256，用合成探针检查全过、全错、部分失败、无最终检查点和缺探针。合成数据只验证读数逻辑。
- `node bench/public/asyncodebench/run.mjs --stub` 预检上游环境。缺条件时列出原因并退出 2。条件齐全时使用上游 DiagnosticAgentAdapter 跑两轮，写入新的 `runs/asyncodebench-stub-*/`。这个适配器只检查工作目录，不解题。
- `node bench/public/asyncodebench/run.mjs --score <单轮原版输出目录>` 核对任务、协议、场景和指标快照，读取最后一个 final_integrated 检查点。每条依赖的集成探针全部通过才算接上，分母为全部 5 条依赖，共 38 个不同集成探针。缺数据报错。此读数不能替代原版 validate-run 的完整有效性检查。

**本机阻塞**　当前是 macOS arm64。上游要求 Linux x86_64，Docker 守护进程不可用，原版 CLI 虚拟环境和锁定的 OpenHands SDK 均未就绪。未安装依赖或启动容器。未产生原版成绩，也未验证真实标准解、空解和用量。

**替换 worker 的阻塞**　见 `reference/public/AsynCodeBench/docs/AGENT_ADAPTER.md` 和 `reproductions/async-swe-agents/agents/loader.py`。加载器只接受 Python AgentAdapter 实例。它的 execute(request) 需要通过活的 request.workspace 在分配的容器目录里工作，返回 AgentRunResponse。仅用 Node 标准库无法直接注册这个类。继续接入需要上游提供外部进程接口，或允许一层 Python 适配代码并准备原生环境。未另写调度器，也没有把诊断适配器算成 Trifold。
