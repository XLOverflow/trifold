[English](./README.md) | **简体中文**

# Trifold

> **打造硅基生命的启动程序。**

[![MIT 许可证](https://img.shields.io/badge/license-MIT-171717.svg)](./LICENSE)
[![CI](https://github.com/liubf21/trifold/actions/workflows/ci.yml/badge.svg)](https://github.com/liubf21/trifold/actions/workflows/ci.yml)

**线性会话（Chat）是为人类的“单线程口语交流”设计的 UI，却成了 AI 推进复杂工作的最大瓶颈。**

一张可并行、可溯源的任务图（本质是组织 token），能够把割裂的对话重组成可协同的执行拓扑：独立分支并发探索，顺序步骤复用 **KV Cache** 前缀，跨分支通过 `read-session` 直读上游原始会话。Trifold 直接编排本机主流 Agent CLI，将它们接入同一张本地 **目标（Goal）→ 任务（Task）→ 探索点（Point）** 活图（当前原生支持 **Codex**、**Antigravity** 与 **Claude Code**，后续持续扩展至 Cursor 等主流 Agent）：Agent 作为整体推进任务，人类在任意探索点检视细节并锁定关键决策。

![Billing v2 演示：查看迁移手册，跳转到 Antigravity 的压测会话，再修改 Codex 的审查要求](./docs/assets/trifold-demo.gif)

*Billing v2 · 模拟数据* — 给 Webhook 审查补充「覆盖 24 小时后的重试」后，下游迁移手册自动标为待复核，独立的结账压测无需重跑。

## 为什么叫 Trifold

名字与核心机制借用了刘慈欣《三体》中的三个意象：

- **质子展开（Fold）**：画布上默认只呈现一个个简洁的探索点，把冗长 token 折叠起来；需要排查细节时，再按需展开对应的完整 Session。
- **思维透明**：三体人没有“想”与“说”的隔阂，思维直接可读。传统多 Agent 依赖消息摘要互相转述，容易丢失细节；Trifold 通过 `read-session` 让不同 Agent 直接读取上游原始 Session，减少传话损耗。
- **三层控点与思想钢印（Tri）**：复杂工作按 **目标 → 任务 → 探索点** 分层联动。人工只需在关键探索点落锁（类似“思想钢印”，规划器不会静默改写），其余分支由 Agent 并行推进。

## 核心机制

### 单一连线与四类元素

**目标（Goal）** 定义结果与工作目录，**任务（Task）** 归类相关工作，**探索点（Point）** 对应一次 Agent 执行或人工拍板。**连线（Edge）** 只有一种语义：`A → B` 表示 B 依赖 A。

### 上下文组织：按需复用缓存或跨点取证

- **分叉或续接（复用 KV Cache）**：探索点默认可继承一个同执行器上游的 Session 前缀，用于复用 **KV Cache**（实际命中率取决于模型服务端）。Codex 与 Claude Code 通过 `fork` 另开分支，不改动原 Session；Antigravity（`agy`）仅在同一任务内续写原 Session。
- **跨执行器读 Session**：并行分支或异构执行器默认只注入结论摘要。例如 Codex 编写迁移手册时，通过 `read-session` 检索 Antigravity 的事件索引，按需拉取具体的压测输出。
- **内联人工决策**：没有独立 Session 的人工结论（如「p99 超过 400 ms 就回滚」）直接写入输入上下文。

### 人工锁定与过期传播

锁定探索点后，规划器不会改写它的标题与要求。修改已完成探索点的要求时，Trifold 会将该点及依赖它的下游结果标为过期（`stale`），由人工决定重跑范围。

### 导入原生 Session

如果排查或开发已经进行到一半，可点击侧栏的 **导入原生 Session**，将本机 Codex 或 Antigravity 的 JSONL 会话记录导入为探索点，回看工具调用记录并直接分叉继续。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/trifold-hero-dark.png">
  <img src="./docs/assets/trifold-hero.png" alt="Billing v2 任务图：Webhook 审查、结账压测和灰度决策共同支撑一份迁移手册">
</picture>

## 快速开始

仅浏览任务图只需 **Node.js 24+**；要让 Agent 实际执行工作，当前需在本机安装并登录 `codex`、`agy` 或 `claude` CLI（更多主流 Agent 适配器将持续接入）。默认[工作区写入模式](docs/agent-playbook.md#12-context-compilation--kv-cache-reuse-get-apipointsidcontext)下，运行 Claude Code 节点需要 macOS 和 Claude Code 2.1.314 或更高版本。

```bash
git clone https://github.com/liubf21/trifold.git
cd trifold
npm install
npm run build:web
npm start
```

打开 `http://127.0.0.1:4319`，点开内置示例图中最后一个探索点，查看它如何组织三个上游探索点的上下文。当前 Web 界面为简体中文。

切回某个目标时，画布会恢复上次的位置和缩放比例。刷新页面后，这些记录会清空。

请仅在可信的工作目录中运行 Agent：执行过程中 Agent 可直接运行命令并修改文件，不会逐次弹窗确认。

## 研究方向

Trifold 既是可直接使用的本地工具，也是验证“图式 Agent 范式”的开放实验场。核心研究议题同步在 GitHub Issues 中公开讨论：

| 方向 | 关注问题 | 状态 |
| --- | --- | --- |
| [KV Cache 复用与防压缩](https://github.com/liubf21/trifold/issues/1) | 实测同线继承（`append_upstream` 97.3% 缓存命中 / 未命中预填充 -89.7%）与原生有损压缩的边界对比 | 实测中 |
| [并行因果一致性与人类主权](https://github.com/liubf21/trifold/issues/2) | 依赖快照防漂移、人工思想钢印锁定，以及并行分支冲突检测与最小重算边界 | V0.4 已落地 / 探索中 |
| [多执行器通用编排](https://github.com/liubf21/trifold/issues/3) | 基于可移植 `SKILL.md` 与极简适配器，在 Codex、Antigravity、Claude Code 之外拓展 Cursor 等主流 CLI | 进行中 |
| [零成本轨迹诊断与安全自举（RSI）](https://github.com/liubf21/trifold/issues/4) | 基于确定性遥测诊断冗余循环，以及 Agent 团队安全自举迭代协议 | 进行中 |

## 面向 AI Agent

仓库约定见 [AGENTS.md](./AGENTS.md)，HTTP API、CLI、MCP 与自举迭代（RSI）操作流程见 [Agent 操作手册](./docs/agent-playbook.md)。

Trifold 也使用这套任务图推进自身迭代：本份中英文 README 由单个探索点生成，动笔前通过 `read-session` 读取了 CI、Agent 文档和演示素材三个上游探索点的 Session。

## 许可证

[MIT](./LICENSE)
