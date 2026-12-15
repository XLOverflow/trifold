[English](./README.md) | **简体中文**

# Trifold

> **打造硅基生命的启动程序。**

[![MIT 许可证](https://img.shields.io/badge/license-MIT-171717.svg)](./LICENSE)
[![CI](https://github.com/liubf21/trifold/actions/workflows/ci.yml/badge.svg)](https://github.com/liubf21/trifold/actions/workflows/ci.yml)

**把一个目标拆成几步，让 AI 分头做，再把结果合在一起。** 例如，办一场读书会：你选主题，AI 同时取标题、排流程，再根据两份结果写邀请。点开任意卡片就能看过程、改要求，不必在多个聊天窗口之间复制粘贴。

![Billing v2 演示：查看迁移手册，跳转到压测会话，再修改 Webhook 审查要求](./docs/assets/trifold-demo.gif)

*示例项目 · Billing v2*：给 Webhook 审查补充「覆盖 24 小时后的重试」后，下游迁移手册自动标为待复核，独立的结账压测无需重跑。

## 快速开始

使用 **Node.js 24+**。npm 版无需克隆仓库或构建前端：

```bash
npx trifold
```

浏览器会自动打开 [本地界面](http://127.0.0.1:4319)。保持终端运行，按 Ctrl+C 停止服务。第一次用，点 **先做选择** → 选一个读书会主题 → **确认决定**。看到 **运行就绪步骤 (2)** 就说明两步都可以开始了。到这里不需要安装 AI 工具，也不会调用模型。

界面默认跟随浏览器语言。在侧栏顶部 **Trifold** 旁可切换 English / 简体中文，选择会保存在当前浏览器。选「跟随浏览器」可恢复自动识别。

[**图文上手：跑完示例、新建自己的目标、排查工具离线**](./docs/getting-started.zh-CN.md) · [从源码启动](./CONTRIBUTING.md#run-a-local-checkout)

要让 AI 规划或执行，先在本机配置 Codex、Antigravity (AGY)、Claude Code 或 DeepSeek Harness (DSH) 中的一种。预览和运行可能消耗额度；只选择可信的目录，AI 可以执行命令并修改文件。

### 自检与常用选项

- `npx trifold doctor` 检查本机环境，不启动服务、不验证账号。给 Agent 使用时加 `--json`。
- `npx trifold install-skill` 将可选的 Skill 写入 `~/.agents/skills/trifold/SKILL.md`，会替换同名文件。用 `--dir <目录>` 指定存放 `SKILL.md` 的目录。
- `npx trifold --no-open --host 127.0.0.1 --port 0 --data-dir ./demo-data` 不打开浏览器，自动分配端口并打印地址。默认数据目录为 `~/.trifold`。请保持本机访问，不要把服务暴露到公网。

常用时可执行 `npm install -g trifold`，之后直接用 `trifold`、`trifold doctor` 和 `trifold install-skill`。`trifold serve` 仍只启动服务，不打开浏览器。

## 45 秒实录：从 Antigravity 的草稿到 Codex 的核验

Antigravity 在 Trifold 的介绍稿里写了一组缓存数据。Codex 通过 `read-session` 定位到原消息，对照 [Issue #1](https://github.com/liubf21/trifold/issues/1) 的 token 计数复算，再检查中英文 README。关键区别是：**未命中的输入少了 89.7%，不等于账单少了 89.7%。**

![45 秒命令行实录：Codex 读取 Antigravity 的历史消息，核对公开数据并检查两份 README](./docs/assets/trifold-cache-review.gif)

### KV Cache 对比：同一道查表题，新开还是续接？

在已公开的 `lookup-v1` 样本中，续接原会话时，33,008 个输入 token 中有 32,128 个命中缓存（**命中率 97.3%**）。只剩 880 个需要预填充，比新开会话**少 89.7%**。

```text
未命中缓存的输入 token 数
fresh            ████████████████████████████████  8,535
append_upstream  ███▎                                880
```

**复现实验**需要已登录的 Codex CLI。以下命令会调用模型，包含预热，可能产生费用：

```bash
node scripts/bench-kv-cache.mjs --harness codex --trials 3 --effort low --json
```

只比较三组都通过且计数完整的轮次。每组的未命中量为 `inputTokens − cachedInputTokens`，降幅为 `1 − 续接未命中量 / 新开未命中量`（本例是 `1 − 880 / 8,535`）。[基准脚本](./docs/agent-playbook.md#14-kv-cache-comparison) 按新开 → 分叉 → 续接的顺序运行。新会话不代表服务端缓存为空，复跑结果会有差异。

## 为什么叫 Trifold

名字与核心机制借用了刘慈欣《三体》中的三个意象：

- **质子展开（Fold）**：画布上默认只呈现一个个简洁的探索点，把冗长 token 折叠起来；需要排查细节时，再按需展开对应的完整 Session。
- **思维透明**：三体人没有“想”与“说”的隔阂，思维直接可读。传统多 Agent 依赖消息摘要互相转述，容易丢失细节；Trifold 通过 `read-session` 让不同 Agent 直接读取上游原始 Session，减少传话损耗。
- **三层控点与思想钢印（Tri）**：复杂工作按 **目标 → 任务 → 探索点** 分层联动。人工只需在关键探索点落锁（类似“思想钢印”，规划器不会静默改写），其余分支由 Agent 并行推进。

## 核心机制

### 单一连线与四类元素

**目标（Goal）** 定义结果与工作目录，**任务（Task）** 归类相关工作，**探索点（Point）** 对应一次 Agent 执行或人工拍板。**连线（Edge）** 只有一种语义：`A → B` 表示 B 依赖 A。

### 上下文组织：按需复用缓存或跨点取证

- **分叉或续接（复用 KV Cache）**：探索点默认可继承一个同执行器上游的 Session 前缀，用于复用 **KV Cache**（实际命中率取决于模型服务端）。同一任务内的单线路径，四种工具都可以续写原会话。分支或跨任务时，Codex 与 Claude Code 可通过 `fork` 另开分支；Antigravity（`agy`）和 DSH 遇到分支或跨任务时默认新开会话。检测到有损压缩时，自动继承也会改用新会话。
- **跨执行器读 Session**：先看结论卡片，再检索事件索引，最后按编号读取单条事件。两个执行器不必共享原生会话。
- **内联人工决策**：没有独立 Session 的人工结论（如「p99 超过 400 ms 就回滚」）直接写入输入上下文。

### 写到一半，输入变了怎么办？（V0.4）

假设 AI 正在写邀请，你改了读书会主题。依赖旧主题的已完成结果会标为过期（`stale`），即使中间隔着未开始的步骤。提交邀请时，Trifold 会核对探索点版本、直接依赖列表、各依赖的版本和完成状态。若与启动时的快照不符，草稿仍可查阅，但不能放行下一步。人工锁定后，规划器也不能改写该点的标题和要求。

### 自动推进与可移植 Skill（V0.5）

[自动推进](./docs/agent-playbook.md#13-operator-execution-pattern-parallel-waves--gates)**默认关闭**，开启后可能立即产生费用。它无需调用规划模型，每个目标最多并发运行三个就绪的 `pending` 探索点。遇到失败或已生效的人工决策关卡，整个目标暂停自动启动新步骤，正在运行的步骤不受影响。

[可移植 Skill](./skills/trifold/SKILL.md) 指导 Agent 按需取证、请求人工决策和提交结果。不同工具的安装目录见[各执行器的安装路径](./docs/agent-playbook.md#21-worker-skill-and-injected-environment-variables)。

### 导入原生 Session

如果排查或开发已经进行到一半，可点击侧栏的 **导入本地会话**，把 Codex、Antigravity、Claude Code 或 DSH 的可用历史会话整理为目标，回看记录或接着做。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/trifold-hero-dark.png">
  <img src="./docs/assets/trifold-hero.png" alt="Billing v2 任务图：Webhook 审查、结账压测和灰度决策共同支撑一份迁移手册">
</picture>

## 研究方向

Trifold 既是可直接使用的本地工具，也是验证“图式 Agent 范式”的开放实验场。核心研究议题同步在 GitHub Issues 中公开讨论：

| 方向 | 关注问题 | 状态 |
| --- | --- | --- |
| [KV Cache 复用与防压缩](https://github.com/liubf21/trifold/issues/1) | 什么时候新开会话比继续使用已压缩的上下文更准确？ | 实测中 |
| [并行因果一致性与人类主权](https://github.com/liubf21/trifold/issues/2) | 依赖快照防漂移、人工思想钢印锁定，以及并行分支冲突检测与最小重算边界 | V0.4 已落地 / 探索中 |
| [多执行器通用编排](https://github.com/liubf21/trifold/issues/3) | 基于可移植 `SKILL.md` 与极简适配器，在 Codex、Antigravity、Claude Code、DSH 之外拓展 Cursor 等主流 CLI | 进行中 |
| [零成本轨迹诊断与安全自举（RSI）](https://github.com/liubf21/trifold/issues/4) | 基于确定性遥测诊断冗余循环，以及 Agent 团队安全自举迭代协议 | 进行中 |

## 参与贡献

[开发环境与检查清单](./CONTRIBUTING.md) · [报告问题或建议功能](https://github.com/liubf21/trifold/issues/new/choose)

## 面向 AI Agent

仓库约定见 [AGENTS.md](./AGENTS.md)，HTTP API、CLI、MCP 与自举迭代（RSI）操作流程见 [Agent 操作手册](./docs/agent-playbook.md)。

## 许可证

[MIT](./LICENSE)
