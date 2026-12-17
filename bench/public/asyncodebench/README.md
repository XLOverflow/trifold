# AsynCodeBench 接入

在 Apple 芯片的 Mac 上，用 Docker 跑 `asyncodebench:cachetools` 的原生 `async_private` 协议（两个 worker）。分工、工作树、合并、探针和判分都归上游。写代码的命令在容器外运行，由 `external_adapter.py` 接入。15 道 Python 题的 Claude 结果见 `bench/evidence/async-probe.json`。

## 安装

在 `reference/public/AsynCodeBench` 下运行，需要 uv、Python 3.12 和 Docker。这是上游 `scripts/setup_evaluation.sh` 的前半部分，省掉了它的测试和 `.env` 文件。

```bash
PY=$(uv python find 3.12)
$PY scripts/materialize_openhands_sdk.py --require-clean
uv sync --frozen --extra dev --python $PY --project reproductions/async-swe-agents
reproductions/async-swe-agents/.venv/bin/python scripts/check_openhands_runtime_consistency.py --require-clean
```

第一次运行会拉取任务镜像并构建约 4.7 GB 的 x86 运行镜像。

## 命令

先用 `node bench/public/asyncodebench/worker.mjs prepare 题名 镜像` 记下依赖版本，再用 `run.mjs --task 题名 --command '["node 的路径","worker.mjs 的路径"]'` 跑。`--task` 默认是 cachetools。

从仓库根目录运行。

- `node bench/public/asyncodebench/run.mjs --check` 用合成探针检查读数逻辑，不需要 Docker。
- `--stub` 用上游的诊断适配器跑两轮，不解题。
- `--command '<argv 的 JSON 数组>'` 用外部命令跑一轮，然后做上游的 `validate-run` 并读分。任一 worker 报错就失败。结果写入新的 `runs/asyncodebench-external-*/1/`。
- `--score <单轮输出目录>` 重新读分。5 条依赖、38 个不同的集成探针，一条依赖的探针全部通过才算接上。

## 外部命令的约定

- 两个 worker 同时各启动一次同一条命令。提示词从标准输入传入，其中的容器路径已换成本地路径。
- 当前目录是工作树的临时副本，是一个只有一次提交的 git 仓库。命令结束后删除。
- 标准输出是 JSON 行，至少有一行 `type` 为 `turn.completed` 或 `result`，且带 `usage.input_tokens` 和 `usage.output_tokens`。`codex exec --json` 和 `claude -p --output-format stream-json --verbose` 的输出就是这种格式。没有用量算失败，不记成 0。
- 退出码非 0 或超过 3600 秒算失败，改动不带回。
- 原始输出存为 `external_<worker>_r1.stdout` 和 `.stderr`。

## 和官方设置的差别

- 主机是 macOS arm64，容器是 x86 模拟。官方要求 Linux x86_64。
- 设了 `DOCKER_DEFAULT_PLATFORM=linux/amd64`。锁定的 SDK 在本地构建时不传平台参数（`build.py` 第 839 行），否则镜像会标成 arm64，无法启动。
- `LLM_API_KEY` 和 `LLM_BASE_URL` 是占位值，地址指向不可用的端口。运行记录里的模型名是 `test/no-model-call`，真实模型要看命令配置。
- 写范围外的改动不带回，只记在 `dropped_out_of_scope`。官方会因此拒收整份产物，所以这里更宽松。
- 官方的 100 次模型响应上限和禁网规则管不到外部命令。`iterations` 是命令自报的轮数或条目数，口径不同。
- 适配器在容器仓库里写入 git 身份。上游靠 agent 自己设置，没有身份时第二个合并会失败。
- 上游的 `official_aggregate: true` 不检查以上差别，不能据此当官方成绩引用。
- `runtime.txt` 含模拟环境里的探针时间。worker 用时看 `agent_adapter_executions.jsonl`。

**答案泄漏**　上游虚拟环境 `.venv` 里装了完整的 cachetools。不要把它放进外部命令的 PATH，外部命令也应只能读当前目录。

## 整题交付（计划第 12 节）

用官方的 `single` 协议，整道题交给一方：一个 Claude，或修复前后的 Trifold。步骤都在 `worker.mjs` 开头的注释里：`capture` 冻结输入，`gold` 验证参考答案，`propose` 拆步骤，最后用 `batch.mjs` 跑。

- 官方的单人做法不检查改动范围，这里带回除测试以外的全部改动。
- 提示词去掉了“完成后提交”那一句，仓库路径换成“当前目录”，其余是官方原文。
- 每次用量上限是同一题单个 Claude 的 3 倍，超过就停，按没做完算，原始判分保留。
- 每道题的运行镜像约 3.7 GB。`disk.mjs` 只删做完的题自己的镜像，可用空间不足 12 GB 时先等。
- `docker buildx` 偶尔在镜像存好后不退出，所以构建逐个进行，超过 7 分钟就中止并用已存好的镜像重来。
