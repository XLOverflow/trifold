**English** | [简体中文](./README-zh-CN.md)

# Trifold

> **A bootloader for silicon life.**

[![MIT License](https://img.shields.io/badge/license-MIT-171717.svg)](./LICENSE)
[![CI](https://github.com/liubf21/trifold/actions/workflows/ci.yml/badge.svg)](https://github.com/liubf21/trifold/actions/workflows/ci.yml)

**Split a goal into steps, let AI work in parallel, and bring the results together.** For a book club invitation, you pick a theme. Two agents draft a title and an agenda independently, then a third step uses both to write the invitation. Open any card to inspect the work or change the brief without copying between chats.

![Billing v2 demo: inspect a migration runbook, follow a cross-session read to the checkout benchmark, then revise the webhook audit](./docs/assets/trifold-demo-en.gif)

*Sample project · Billing v2.* Add a 24-hour retry case to the webhook audit. The migration runbook becomes stale, but the independent checkout benchmark still stands.

## Quick Start

With **Node.js 24+**, run the npm release without cloning or building anything:

```bash
npx trifold
```

Your browser opens [the local app](http://127.0.0.1:4319). Keep the terminal running; press Ctrl+C to stop. Click **Make a choice**, pick a book club theme and click **Save decision**. **Run ready (2)** means two steps can now use your choice. No AI tool or model call is needed to get this far.

The interface follows your browser language (English or Simplified Chinese). Use the selector beside **Trifold** to override it on this device, or choose **Auto** to follow the browser again.

[**Illustrated guide: finish the example, start your own project and troubleshoot setup**](./docs/getting-started.md) · [Run a checkout](./CONTRIBUTING.md#run-a-local-checkout)

To plan or run work with AI, configure one local CLI: Codex, Antigravity (AGY), Claude Code or DeepSeek Harness (DSH). Previews and runs may use paid credits. Choose a trusted folder: agents can run commands and edit files.

### Setup and options

- `npx trifold doctor` checks local prerequisites without starting a server or testing login. Add `--json` for agents.
- `npx trifold install-skill` writes the optional Skill to `~/.agents/skills/trifold/SKILL.md`, replacing any previous copy. Use `--dir <directory>` to choose the folder containing `SKILL.md`.
- `npx trifold --no-open --host 127.0.0.1 --port 0 --data-dir ./demo-data` skips the browser, picks a free port and prints the URL. The default data directory is `~/.trifold`. Keep the server on loopback; don't expose it to the public internet.

For regular use, `npm install -g trifold` gives you `trifold`, `trifold doctor` and `trifold install-skill`. The explicit `trifold serve` command stays headless.

## Antigravity → Codex: a 45-second README fact-check

Antigravity wrote about cache reuse in a draft introduction to Trifold. Codex used `read-session` to find the exact message, checked the token counts in [Issue #1](https://github.com/liubf21/trifold/issues/1), and checked the figures in both READMEs. The distinction matters: **89.7% less uncached input doesn’t mean an 89.7% smaller bill.**

![45-second CLI recording: Codex reads Antigravity’s earlier draft, checks the published counts and verifies both READMEs](./docs/assets/trifold-cache-review.gif)

### KV cache: same lookup, different session

In the published `lookup-v1` example, appending to the original session reused **32,128 of 33,008 input tokens (97.3% hit rate)**. That left 880 tokens to prefill, **89.7% fewer** than a fresh session.

```text
Uncached input tokens
fresh            ████████████████████████████████  8,535
append_upstream  ███▎                                880
```

**Reproduce the comparison** with an authenticated Codex CLI. This makes potentially billable calls, including a warmup:

```bash
node scripts/bench-kv-cache.mjs --harness codex --trials 3 --effort low --json
```

Compare trials where all three strategies passed and reported token counts. For each strategy, uncached input is `inputTokens − cachedInputTokens`. The reduction is `1 − uncached_append / uncached_fresh` (here, `1 − 880 / 8,535`). The [benchmark](./docs/agent-playbook.md#14-kv-cache-comparison) runs fresh → fork → append. A new session doesn’t guarantee a cold cache, so results vary.

## Why *Trifold*

The name and core mechanics borrow three ideas from Liu Cixin’s *The Three-Body Problem*:

- **Dimensional unfolding (*Fold*).** Each node stays a compact **Point** on the canvas, keeping raw tokens folded away; when you or an agent need details, Trifold unfolds the underlying live **Session** on demand.
- **Transparent thought.** Trisolarans do not separate *thinking* from *speaking*—their thoughts are directly readable. Instead of relaying lossy chat summaries between agents, Trifold lets agents read upstream raw sessions directly via `read-session`.
- **Three-layer control & mental seal (*Tri*).** Complex work runs as a coupled **Goal → Task → Point** hierarchy. Humans lock key Points (a *mental seal* that planners never silently overwrite) while agents advance independent branches in parallel.

## Core Mechanics

### One Edge, Four Primitives

A **Goal** defines the outcome and workspace. A **Task** groups related work. A **Point** represents one agent run or human decision. An **Edge** has a single meaning: `A → B` means B depends on A.

### Context Assembly: KV Cache Reuse vs. Cross-Session Reading

- **Fork or append (KV Cache reuse).** A Point can inherit one same-harness upstream session prefix to reuse **KV Cache** (actual cache hits depend on the model provider). By default, all four can append to an unclaimed session on a single path within a Task. At a split or across Tasks, Codex and Claude Code fork; Antigravity and DSH start fresh with upstream summaries. Automatic inheritance also starts fresh after detected context compaction.
- **Cross-harness reading.** Start with a summary card, search the event index, then fetch one event by index. The agents don’t need to share a native session.
- **Inline human decisions.** Decisions without a session (such as “roll back if p99 exceeds 400 ms”) go directly into the compiled prompt.

### What if the inputs change mid-run? (V0.4)

Suppose you change the book club theme while the invitation is being written. Completed work that depends on the old choice becomes `stale`, even across pending steps. Before accepting the invitation, Trifold checks the Point version, direct dependencies, their versions and their completion status against the launch snapshot. If they no longer match, you can inspect the draft, but it cannot unblock the next step. A human lock keeps the planner from rewriting the Point’s title or brief.

### Auto-advance and the portable Skill (V0.5)

[Auto-advance](./docs/agent-playbook.md#13-operator-execution-pattern-parallel-waves--gates) is **off by default**. Enabling it can immediately start paid work. It fills up to three slots per Goal with ready `pending` Points, without a planner call. A failure or an active human gate pauses new automatic starts across the Goal. Running agents continue.

The [portable Skill](./skills/trifold/SKILL.md) teaches workers how to read evidence, ask a human and report results. See [per-harness paths](./docs/agent-playbook.md#21-worker-skill-and-injected-environment-variables).

### Native Session Import

If an investigation is already underway, select **Import sessions** in the sidebar to import an eligible local Codex, Antigravity, Claude Code or DSH transcript as a Point, inspect past tool calls, and continue the work.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/trifold-hero-dark-en.png">
  <img src="./docs/assets/trifold-hero-en.png" alt="The Billing v2 graph connects a webhook audit, a checkout benchmark, and a rollout decision to one migration runbook">
</picture>

## Research Directions

Trifold is both a usable local tool and an open testbed for graph-native agent orchestration. Active research tracks live in GitHub Issues:

| Track | Focus | Status |
| --- | --- | --- |
| [KV Cache vs. Compaction](https://github.com/liubf21/trifold/issues/1) | When is a fresh session more accurate than continuing a compacted thread? | Measuring |
| [Causal DAGs & Human Sovereignty](https://github.com/liubf21/trifold/issues/2) | Snapshot-checked parallel commits, human locks, and conflict handling across concurrent branches | Shipped V0.4 / Exploring |
| [Universal Multi-Harness](https://github.com/liubf21/trifold/issues/3) | Extending beyond Codex, Antigravity, Claude Code & DSH to Cursor and other local CLIs via portable `SKILL.md` | Active |
| [Trajectory Diagnostics & Safe RSI](https://github.com/liubf21/trifold/issues/4) | Zero-token telemetry diagnostics and safe self-bootstrapping workflows | Active |

## Contributing

[Development setup and checks](./CONTRIBUTING.md) · [Report a bug or propose a feature](https://github.com/liubf21/trifold/issues/new/choose)

## For AI Agents

Start with [AGENTS.md](./AGENTS.md) for repository invariants and the [Agent Playbook](./docs/agent-playbook.md) for the HTTP API, CLI, MCP, and RSI (self-bootstrapping) workflow.

## License

[MIT](./LICENSE)
