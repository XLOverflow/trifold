**English** | [简体中文](./README.zh-CN.md)

# Trifold

> **A bootloader for silicon life.**

[![MIT License](https://img.shields.io/badge/license-MIT-171717.svg)](./LICENSE)
[![CI](https://github.com/liubf21/trifold/actions/workflows/ci.yml/badge.svg)](https://github.com/liubf21/trifold/actions/workflows/ci.yml)

**Linear chat is a UI built for single-threaded human speech—and the biggest bottleneck for AI tackling complex work.**

A parallel, traceable task graph—at its core, a topology for organizing tokens—turns isolated chat threads into one coordinated execution fabric: independent branches run concurrently, sequential steps reuse **KV Cache** prefixes, and cross-branch agents read each other’s raw sessions directly via `read-session`. Trifold orchestrates mainstream local agent CLIs inside one live **Goal → Task → Point** graph—shipping native support for **Codex**, **Antigravity** and **Claude Code** today, and extending to Cursor and other harnesses—so agents advance work as a single system while you unfold any point on demand and lock the decisions that matter.

![Billing v2 demo: inspect the runbook, jump to the Antigravity benchmark, then revise the Codex audit](./docs/assets/trifold-demo.gif)

*Billing v2 · Sample data* — Adding a 24-hour retry case to the webhook audit marks the downstream migration runbook `stale`, while the independent checkout benchmark still stands.

## Why *Trifold*

The name and core mechanics borrow three ideas from Liu Cixin’s *The Three-Body Problem*:

- **Dimensional unfolding (*Fold*).** Each node stays a compact **Point** on the canvas, keeping raw tokens folded away; when you or an agent need details, Trifold unfolds the underlying live **Session** on demand.
- **Transparent thought.** Trisolarans do not separate *thinking* from *speaking*—their thoughts are directly readable. Instead of relaying lossy chat summaries between agents, Trifold lets agents read upstream raw sessions directly via `read-session`.
- **Three-layer control & mental seal (*Tri*).** Complex work runs as a coupled **Goal → Task → Point** hierarchy. Humans lock key Points (a *mental seal* that planners never silently overwrite) while agents advance independent branches in parallel.

## Core Mechanics

### One Edge, Four Primitives

A **Goal** defines the outcome and workspace. A **Task** groups related work. A **Point** represents one agent run or human decision. An **Edge** has a single meaning: `A → B` means B depends on A.

### Context Assembly: KV Cache Reuse vs. Cross-Session Reading

- **Fork or append (KV Cache reuse).** A Point can inherit one same-harness upstream session prefix to reuse **KV Cache** (actual cache hits depend on the model provider). Codex and Claude Code fork a new branch without mutating the original session; Antigravity (`agy`) appends only within the same Task.
- **Cross-harness reading.** Parallel branches and other harnesses pass compact summaries by default. When writing the migration runbook, Codex uses `read-session` to scan Antigravity’s event index and fetch only the relevant benchmark output.
- **Inline human decisions.** Decisions without a session (such as “roll back if p99 exceeds 400 ms”) go directly into the compiled prompt.

### Human Lock & Stale Propagation

Locking a Point prevents the planner from rewriting its title or brief. Editing a completed Point’s brief marks that Point and its downstream dependents `stale`, letting you decide what to rerun.

### Native Session Import

If an investigation is already underway, select **导入原生 Session** (Import Native Session) in the sidebar to import a local Codex or Antigravity JSONL transcript as a Point, inspect past tool calls, and branch from it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/trifold-hero-dark.png">
  <img src="./docs/assets/trifold-hero.png" alt="The Billing v2 graph connects a webhook audit, a checkout benchmark, and a rollout decision to one migration runbook">
</picture>

## Quick Start

**Node.js 24+** is enough to browse the graph. To run agents today, install and sign in to the `codex`, `agy` or `claude` CLI locally (additional harness adapters are planned). For Claude Code workers in the default [workspace-write mode](docs/agent-playbook.md#12-context-compilation--kv-cache-reuse-get-apipointsidcontext), use macOS and Claude Code 2.1.314 or later.

```bash
git clone https://github.com/liubf21/trifold.git
cd trifold
npm install
npm run build:web
npm start
```

Open `http://127.0.0.1:4319` and select the final Point in the starter graph to inspect how its three upstream inputs are assembled. The web UI is currently in Simplified Chinese.

Switching Goals restores each canvas’s last position and zoom level. Refreshing the page clears these views.

Run agents only in a trusted workspace: they can execute shell commands and edit files without per-step confirmation prompts.

## Research Directions

Trifold is both a usable local tool and an open testbed for graph-native agent orchestration. Active research tracks live in GitHub Issues:

| Track | Focus | Status |
| --- | --- | --- |
| [KV Cache vs. Compaction](https://github.com/liubf21/trifold/issues/1) | Measured prefix reuse (97.3% hit / -89.7% uncached prefill on `append_upstream`) vs. lossy native compaction | Measuring |
| [Causal DAGs & Human Sovereignty](https://github.com/liubf21/trifold/issues/2) | Snapshot-checked parallel commits, human locks, and conflict handling across concurrent branches | Shipped V0.4 / Exploring |
| [Universal Multi-Harness](https://github.com/liubf21/trifold/issues/3) | Extending beyond Codex, Antigravity & Claude Code to Cursor and other local CLIs via portable `SKILL.md` | Active |
| [Trajectory Diagnostics & Safe RSI](https://github.com/liubf21/trifold/issues/4) | Zero-token telemetry diagnostics and safe self-bootstrapping workflows | Active |

## For AI Agents

Start with [AGENTS.md](./AGENTS.md) for repository invariants and the [Agent Playbook](./docs/agent-playbook.md) for the HTTP API, CLI, MCP, and RSI (self-bootstrapping) workflow.

Trifold also uses its own graph to iterate on itself: both versions of this README were authored by a single Point that read the upstream sessions for CI, agent docs, and demo assets via `read-session`.

## License

[MIT](./LICENSE)
