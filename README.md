# Trifold

> **Stop managing AI work inside linear chat threads.**  
> **Trifold** unfolds your local **Codex** and **Antigravity (`agy`)** sessions into one live **`Goal → Task → Point`** graph — where agents reuse prefix KV cache or read each other's sessions directly, and you steer at any single point.

*(中文简介：告别线性聊天窗口。**Trifold** 将你本机的 **Codex** 与 **Antigravity (`agy`)** 会话升维为一张活的 `Goal → Task → Point` 任务图：同执行器主干自动继承前缀复用 KV Cache，异构/并行分支直接跨点 `read-session` 零传话损耗，人类只需在关键“点”上微调或拍板。)*

---

## Why Trifold?

Linear chat was designed for human speech, not parallel agent work. Flattening complex tasks into append-only chat logs causes context pollution, serial bottlenecks, and painful mid-flight edits.

Trifold does **not** rebuild an agent from scratch. It is a thin, local-first graph overlay built on top of the agent harnesses you already run, designed around three principles:

1. **First Principles — Four Primitives, One Edge**
   - `Goal` → `Task` → `Point` → `Edge` (`A → B`, meaning `B` builds on `A`).
   - Every `Point` has one unified brief (`prompt`) with a quiet human lock (`lockedByHuman`) and an append-only execution `Session`.
2. **Physics-Aware Context & KV Cache Economics**
   - **Same-harness trunk upstream** → automatically inherits the upstream prefix (`codex exec fork` without mutating the parent session, or same-task `agy --conversation`) for maximum **KV-cache reuse** (toggleable to a clean fresh session at any time).
   - **Pure human decision points** → inlined directly as text with zero cross-read overhead.
   - **Cross-harness (`Codex ↔ AGY`) or parallel branches** → injected as compact L0 cards with on-demand progressive **`read-session`** (`L0 card → L1 index → L2 slice`) instead of lossy multi-agent telephone games.
   - **Zero black box**: inspect every point's exact upstream delivery plan and compiled prompt right in the UI.
3. **Occam's Razor & Antifragility**
   - **Zero external backend runtime dependencies**: pure Node.js 24 (`node:sqlite` WAL + `node:http` + SSE + append-only JSONL).
   - **Zero config intrusion**: never modifies `~/.codex/config.toml` or `~/.gemini` settings; automatically discovers your local binaries and models at runtime.
   - **Causal invalidation**: editing an upstream point marks only affected downstream points `stale` for targeted incremental recomputation. Human-locked briefs are never silently overwritten by planners.

```text
Goal
 ├── Task A
 │    ├── Point 1 (Codex) ──┐
 │    └── Point 2 (AGY)   ──┼──▶ Point 4 (Synthesize: Fork Codex KV Cache + read-session AGY)
 └── Task B                 │
      └── Point 3 (Human) ──┘
```

---

## Quick Start

Requires **Node.js 24+** (for built-in `node:sqlite` and native TypeScript stripping) and at least one local harness (`codex` or `agy`).

```bash
git clone https://github.com/liubf21/trifold.git
cd trifold
npm install
npm run build:web
npm start
```

Open **http://127.0.0.1:4319** in your browser.

Or launch via the included CLI:

```bash
./bin/trifold.mjs serve
```

> **Native Session Import**: Click **Import Native Session** in the sidebar to pull existing local Codex (`~/.codex/sessions`) or Antigravity transcripts straight into any task as readable graph points.

---

## Agent Cross-Session Protocol (CLI & MCP)

When Trifold runs a `Point` on Codex or AGY, it injects `TRIFOLD_API_URL`, `TRIFOLD_POINT_ID`, `TRIFOLD_GOAL_ID`, and `TRIFOLD_CLI` into the subprocess environment:

```bash
node "$TRIFOLD_CLI" graph
node "$TRIFOLD_CLI" read-session <pointId> --level card|index|slice --from 0 --limit 30 [--query "..."]
node "$TRIFOLD_CLI" spawn-point --task <taskId> --title "..." --prompt "..." [--depends-on id1,id2]
node "$TRIFOLD_CLI" link <fromPointId> <toPointId>
node "$TRIFOLD_CLI" ask-human --question "..." --options "A|B|C"
node "$TRIFOLD_CLI" commit --summary "..." --artifacts "a,b"
```

An equivalent JSON-RPC 2.0 **MCP stdio server** wrapping the exact same local API is included:

```bash
./bin/trifold.mjs mcp
```

---

## Architecture

| Layer | Location | Responsibility |
| --- | --- | --- |
| Shared Contract | `shared/` | Canonical TypeScript types & module interfaces |
| Core Engine | `server/src/core/` | SQLite WAL store, DAG cycle/stale propagation, KV-cache context planner, SSE & JSONL session ledger |
| Harness Layer | `server/src/harnesses/` | Dynamic `codex` & `agy` binary/model detection, NDJSON stream parsers, native session discovery, concurrent runner |
| API & CLI / MCP | `server/src/api/`, `server/src/mcp/`, `bin/trifold.mjs` | Zero-dependency HTTP/SSE server, agent CLI, and MCP stdio bridge |
| Web UI | `web/` | Monochrome Geist React + Vite frontend (interactive DAG, attention inbox, point microscope, progressive session viewer) |

---

## Development & Verification

```bash
npm run typecheck
npm test
npm run build:web
```

Environment variables:
- `TRIFOLD_PORT` (default `4319`)
- `TRIFOLD_HOST` (default `127.0.0.1`)
- `TRIFOLD_DATA_DIR` (default `~/.trifold`)
- `TRIFOLD_CODEX_BIN` / `TRIFOLD_AGY_BIN` (optional explicit binary overrides)

## License

[MIT](./LICENSE)
