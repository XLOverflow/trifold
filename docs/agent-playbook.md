# Trifold Agent Playbook — Operator, Worker & RSI Protocol

Operational specification for AI agents controlling Trifold as a Steward/Operator, executing inside a Point as a Worker, and performing Recursive Self-Improvement (RSI) on the Trifold repository itself.
Root architecture & invariants: `AGENTS.md`.

---

## 1. Steward / Operator Protocol (HTTP API)

Default control-plane base URL: `http://127.0.0.1:4319` (`TRIFOLD_HOST` / `TRIFOLD_PORT`).
Request bodies are JSON (max 4 MB). Error shape: `{ "error": "<message>" }`.
All IDs use prefixed 8-hex-char tokens: `g_` (Goal), `t_` (Task), `p_` (Point), `e_` (Edge), `r_` (Run), `cr_` (CrossRead).

### 1.1 Complete HTTP Endpoint Contract

#### Health, Events & Native Sessions
| Method & Path | Query / Body | Response & Semantics |
| --- | --- | --- |
| `GET /api/health` | — | `200 { ok: true, harnesses: HarnessStatus[], settings: TrifoldSettings, dataDir }` — live binary detection (`codex`, `agy`), discovered local models, and persisted default settings (`defaultEffort` defaults to `'high'`). |
| `GET /api/settings` | — | `200 { settings: TrifoldSettings }` (`defaultEffort: "low"\|"medium"\|"high"\|"xhigh"`, `defaultModels: { codex?, agy? }`). |
| `PATCH /api/settings` | `{ defaultEffort?, defaultModels?: { codex?: string\|null, agy?: string\|null } }` | `200 { settings, harnesses }`. Persists runtime defaults in SQLite (`null` clears a harness default model back to CLI auto-default). |
| `GET /api/events` | `?goalId=<id>` (optional) | `text/event-stream` SSE. Immediate `heartbeat` frame, then 15s keepalive. Event `type`: `graph.changed`, `run.started`, `run.event`, `run.completed`, `session.cross_read`, `heartbeat`. |
| `GET /api/native-sessions` | `?harness=all\|codex\|agy&limit=20` (`limit` clamped `1..100`) | `200 { sessions: NativeSessionSummary[] }` — local rollout/transcript metadata only. |

#### Goals, Tasks, Points & Edges
| Method & Path | Body / Params | Response & Side Effects |
| --- | --- | --- |
| `GET /api/goals` | — | `200 { goals: Goal[] }` ordered by `updatedAt DESC`. |
| `POST /api/goals` | `{ title, description?, cwd? }` | `201 { goal }`. Auto-creates one default Task (`主线任务`). `cwd` defaults to server `process.cwd()`. |
| `PATCH /api/goals/:goalId` | `{ title?, description?, cwd? }` | `200 { goal, staledPointIds }`. Changing `description` marks all `done`/`needs_human` points in the goal `stale`. |
| `DELETE /api/goals/:goalId` | — | `200 { ok: true }`. Cascades tasks, points, edges, runs, cross-reads. |
| `GET /api/goals/:goalId/graph` | — | `200 GoalGraphSnapshot` (`goal`, `tasks`, `points`, `edges`, `runsByPoint`, `crossReads`, `liveRunIds`). |
| `POST /api/goals/:goalId/tasks` | `{ title, description? }` | `201 { task }`. |
| `PATCH /api/tasks/:taskId` | `{ title?, description? }` | `200 { task }`. |
| `DELETE /api/tasks/:taskId` | — | `200 { ok: true }`. Cascades points in task. |
| `POST /api/goals/:goalId/points` | `{ title, prompt?, taskId?, harness?, model?, lockedByHuman?, dependsOn? }` | `201 { point, edges }`. `prompt` defaults to `title`; `harness` defaults to `'codex'`; `lockedByHuman` defaults to `false` (must be boolean if sent); `dependsOn` creates edges atomically (409 on cycle/duplicate). |
| `PATCH /api/points/:pointId` | `UpdatePointInput` (`title?`, `prompt?`, `lockedByHuman?`, `harness?`, `model?`, `status?`, `conclusion?`, `pendingQuestion?`, `staleReason?`, `taskId?`) | `200 { point, staledPointIds }`. Changing `prompt` auto-sets `lockedByHuman: true` (unless explicitly passed), marks `done` self `stale` (if conclusion/status not also changed), bumps `version`, and propagates `stale` downstream. Changing `conclusion` also bumps `version` and propagates `stale`. |
| `DELETE /api/points/:pointId` | — | Stops any active run first, then deletes point (`200 { ok: true }`). |
| `POST /api/goals/:goalId/edges` | `{ fromPointId, toPointId }` | `201 { edge }` ("`toPoint` builds on `fromPoint`"). Returns `409` on cycle, self-edge, or duplicate pair. |
| `DELETE /api/edges/:edgeId` | — | `200 { ok: true }`. |

#### Transactional Patching, Planning & Native Import
| Method & Path | Body | Response & Semantics |
| --- | --- | --- |
| `POST /api/goals/:goalId/apply-patch` | `{ ops: GraphPatchOp[], reason? }` | `200 { createdTaskIds, createdPointIds, staledPointIds, snapshot }`. Atomic SQLite transaction (`BEGIN IMMEDIATE`). Supports `tempId` forward-references within `ops`. |
| `POST /api/goals/:goalId/plan` | `{ instruction, harness?, apply? }` | `200 PlanResult`. Runs read-only sandboxed planner (default `codex`, 180s timeout, all `TRIFOLD_*` env vars stripped). Applies patch only when `apply: true`. |
| `POST /api/goals/:goalId/import-native-session` | `{ harness, sessionId, path, taskId?, title? }` | `201 { point, run }`. Verifies `path` matches canonical session file; rejects `.db` metadata-only files. |

Allowed `GraphPatchOp` union (`server/src/core/graph.ts`):
- `{ op: "create_task", title, tempId?, description? }`
- `{ op: "create_point", taskId, title, prompt, tempId?, harness?: "codex"|"agy", model?, dependsOn?: string[] }`
- `{ op: "update_point", pointId, title?, prompt?, harness?, model? }` — **human lock rule**: if `point.lockedByHuman === true`, `title` and `prompt` are silently ignored; `harness`/`model` updates still apply and trigger version bump + stale propagation.
- `{ op: "add_edge", fromPointId, toPointId }`

#### Execution, Context Inspection, Gates & Session Reading
| Method & Path | Query / Body | Response & Semantics |
| --- | --- | --- |
| `POST /api/goals/:goalId/run-ready` | `{ includeStale?: boolean, maxConcurrency?: number }` | `200 { startedRuns: Run[], skippedPointIds: string[] }`. Defaults: `includeStale: false`, `maxConcurrency: 3`. Starts ready points (`pending`, plus `stale` if `includeStale`) whose direct upstreams are ALL `done`, capped by `maxConcurrency - currentActiveInGoal`. |
| `POST /api/points/:pointId/fork` | `{ title?, prompt?, harness?, model? }` | `201 { point, edges }`. Copies `taskId`, incoming dependency edges, and `lockedByHuman`. Default title: `<title> (alternative)`. |
| `GET /api/points/:pointId/context` | `?mode=auto\|fresh\|resume&harness=codex\|agy&inheritFromPointId=<id>` | `200 PointContextPlan`. Dry-run preview of session inheritance strategy, KV-cache reuse, upstream delivery modes, and exact `compiledPrompt`. |
| `POST /api/points/:pointId/run` | `{ mode?: "auto"\|"fresh"\|"resume", harness?, model?, effort?, inheritFromPointId?, extraInstruction? }` | `200 { run, point }`. Fails if point is already running or if `mode: "resume"` has no matching `nativeSessionId` for the selected harness. `effort` defaults to `settings.defaultEffort` (`'high'`). |
| `POST /api/points/:pointId/stop` | — | `200 { ok: true, point }`. Sends `SIGTERM` to detached process group (`-pid`), escalates to `SIGKILL` after 3s. Marks run `stopped`; reverts `running` point to prior `stale` or `pending`. |
| `POST /api/points/:pointId/answer` | `{ answer, rerunPoint?: boolean }` | `200 { point, staledPointIds, run? }`. Appends decision to `prompt` and `conclusion` (`source: "human_edit"`), sets `lockedByHuman: true`, clears `pendingQuestion`/`staleReason`, bumps `version`, propagates `stale` downstream. If `rerunPoint: true`, immediately starts run (`resume` if `nativeSessionId` exists else `fresh`) with the decision as `extraInstruction`; else sets status `done`. |
| `GET /api/points/:pointId/session` | `?level=card\|index\|slice&from=0&limit=60&query=...&runId=...&callerPointId=...` | `200 SessionView`. `limit` clamped `1..200`. When `callerPointId` is provided and differs from `pointId`, persists a `CrossReadRecord`, appends a `cross_read` event to caller's active run, and emits `session.cross_read` SSE. |
| `POST /api/points/:pointId/agent/commit` | `{ summary, artifacts?, highlights? }` | `200 { point, staledPointIds }`. Marks `done`, clears `staleReason`/`pendingQuestion`, saves `conclusion` (`source: "agent_commit"`), bumps `version`, propagates `stale` downstream. |
| `POST /api/points/:pointId/agent/ask-human` | `{ question, options? }` | `200 { point }`. Marks `needs_human`, sets `pendingQuestion`, appends `graph_op` event. |

### 1.2 Context Compilation & KV-Cache Reuse (`GET /api/points/:id/context`)

Always inspect `GET /api/points/:id/context` before triggering sensitive or expensive runs to verify whether a point will inherit a warm KV-cache prefix or start fresh.

`planPointContext` (`server/src/core/context-compiler.ts`) selects `sessionStrategy` deterministically:

| Condition | `sessionStrategy` | `kvCacheReuse` | Underlying Harness Command |
| --- | --- | --- | --- |
| `mode === 'resume'` AND `point.nativeSessionId` exists AND same harness | `resume_self` | `true` | Codex: `codex exec resume <id> -` / AGY: `agy --conversation <id> ...` |
| `mode === 'auto'` AND matching upstream (`u.harness === harness && u.nativeSessionId`) AND `harness === 'codex'` | `fork_upstream` | `true` | Codex: `codex exec fork <upstreamId> -` (non-mutating prefix fork; works across Tasks) |
| `mode === 'auto'` AND matching upstream AND `harness === 'agy'` AND `upstream.taskId === point.taskId` | `append_upstream` | `true` | AGY: `agy --conversation <upstreamId> ...` (restricted to same Task to avoid cross-Task pollution) |
| `mode === 'fresh'` OR no eligible upstream | `fresh` | `false` | Codex: `codex exec ...` / AGY: `agy ...` |

Candidate ranking for `mode === 'auto'`:
1. Explicit `inheritFromPointId` if it is a direct upstream with matching `harness` and non-null `nativeSessionId`.
2. Otherwise, direct upstreams sorted by: same `taskId` first, then newest `updatedAt` descending.

Upstream delivery mode (`UpstreamContextItem.delivery`) for each direct upstream:
- `inherited_prefix`: the chosen `inheritFromPointId` base; already in session prefix, omitted from L0 cards.
- `inline_text`: upstream has no `nativeSessionId` (e.g., human-answered decision gate); inlined as `decision/inline` text (zero cross-read cost).
- `card_and_read`: all other upstreams with `nativeSessionId` (cross-harness `codex <-> agy`, parallel branches, or forced `fresh`); injected as compact L0 cards (`summary` capped at 400 chars + `artifacts` + `nativeSessionId`) with explicit instruction to call `read-session`.

Harness invocation flags (`server/src/harnesses/runner.ts`):
- **Codex worker**: `codex exec [fork|resume] [-m <model>] -c approval_policy="never" -c sandbox_mode="workspace-write" -c sandbox_workspace_write.network_access=true -c model_reasoning_effort="<effort>" --skip-git-repo-check --json [-C <cwd>] -` (prompt sent on stdin; omits `-m` when model is `'default'` or empty; `<effort>` defaults to `'high'`).
- **AGY worker**: `agy --output-format stream-json [--model <model>] [--effort <effort>] --mode auto --dangerously-skip-permissions [--conversation <id>] -p=<prompt>` (passes `--effort <effort>` by default unless the selected model already encodes a tier suffix and no explicit per-run `effort` override was given).

### 1.3 Operator Execution Pattern (Parallel Waves & Gates)

1. **Create graph**: Create Goal (`POST /api/goals`) -> Tasks (`POST /api/goals/:id/tasks`) -> Points with `lockedByHuman: true` and explicit `dependsOn` (or one atomic `POST /api/goals/:id/apply-patch`).
2. **Pre-flight context check**: Query `GET /api/points/:id/context` on join/downstream points to verify expected `sessionStrategy` and `upstreams`.
3. **Dispatch wave**: Call `POST /api/goals/:id/run-ready` with `{ "maxConcurrency": 3, "includeStale": false }`. Only points whose direct upstreams are all `done` will start.
4. **Monitor without busy-spinning**: Subscribe to `GET /api/events?goalId=<id>` (wait for `run.completed` / `graph.changed`), or poll `GET /api/goals/:id/graph` checking `liveRunIds` and per-point `status`.
5. **Resolve gates (`needs_human`)**:
   - Decision-only gate (point exists solely to collect a human choice): `POST /api/points/:id/answer` with `{ "answer": "...", "rerunPoint": false }` -> sets `done`, unblocks downstream for next `run-ready`.
   - Mid-execution worker question (worker paused to ask): `POST /api/points/:id/answer` with `{ "answer": "...", "rerunPoint": true }` -> resumes the worker's native session with the decision injected.
6. **Recover failures / stale nodes**:
   - Inspect failure logs via `GET /api/points/:id/session?level=slice&from=0&limit=60` and `runsByPoint[pointId]`.
   - Re-run single point via `POST /api/points/:id/run` (`mode: "fresh"` or `"resume"`, optional `extraInstruction`), or batch re-run stale wave via `POST /api/goals/:id/run-ready` with `{ "includeStale": true }`.

---

## 2. Worker Agent Protocol (Inside a Running Point)

### 2.1 Injected Environment Variables

Every Point subprocess started by `HarnessRunner` receives:
- `TRIFOLD_API_URL`: Control-plane HTTP base URL (e.g. `http://127.0.0.1:4319`)
- `TRIFOLD_GOAL_ID`: Current Goal ID (`g_...`)
- `TRIFOLD_POINT_ID`: Current Point ID (`p_...`) — automatically attached as `callerPointId` on `read-session` and target of `commit` / `ask-human`
- `TRIFOLD_RUN_ID`: Current Run ID (`r_...`)
- `TRIFOLD_CLI`: Absolute path to `bin/trifold.mjs`

### 2.2 `$TRIFOLD_CLI` Command Contract

Invoke every command via `node "$TRIFOLD_CLI" <command> ...`. Output is pretty-printed JSON on stdout; non-zero exit code with `trifold: <error>` on stderr on failure (30s HTTP timeout).

```bash
# 1. Inspect full GoalGraphSnapshot (tasks, points, edges, runsByPoint, crossReads, liveRunIds)
node "$TRIFOLD_CLI" graph [--goal <goalId>]

# 2. Progressive zoom into another Point's session (records CrossReadRecord when TRIFOLD_POINT_ID is set)
node "$TRIFOLD_CLI" read-session <pointId> [--level card|index|slice] [--from 0] [--limit 30] [--query '...']

# 3. Dynamically spawn a child/follow-up Point in a Task
#    --depends-on is COMMA-separated (id1,id2)
node "$TRIFOLD_CLI" spawn-point --task <taskId> --title '...' --prompt '...' [--harness codex|agy] [--depends-on id1,id2]

# 4. Add a directed dependency edge (toPoint builds on fromPoint; fails 409 on cycle/duplicate)
node "$TRIFOLD_CLI" link <fromPointId> <toPointId>

# 5. Pause current Point for a genuine human decision (requires TRIFOLD_POINT_ID)
#    --options is PIPE-separated (A|B|C)
node "$TRIFOLD_CLI" ask-human --question '...' [--options 'Option A|Option B']

# 6. Commit structured conclusion and mark current Point done (requires TRIFOLD_POINT_ID)
#    --artifacts is COMMA-separated (a,b); --highlights is PIPE-separated (h1|h2)
node "$TRIFOLD_CLI" commit --summary '...' [--artifacts 'file1,file2'] [--highlights 'point 1|point 2']

# 7. Run MCP stdio server or Trifold HTTP server directly
node "$TRIFOLD_CLI" mcp
node "$TRIFOLD_CLI" serve
```

Delimiter gotcha in CLI flags (`bin/trifold.mjs`):
- Comma `,`: `--depends-on`, `--artifacts`
- Pipe `|`: `--options`, `--highlights`

### 2.3 Progressive L0 / L1 / L2 Session Zoom

Read upstream sessions directly instead of guessing whenever details beyond L0 cards are needed. Start coarse and zoom in to minimize token cost:

| Level | Flag | Returned Payload (`server/src/core/events.ts`) | When to Use |
| --- | --- | --- | --- |
| **L0** | `--level card` | `SessionCard` (`conclusion`, `artifacts`, `highlights`, `pendingQuestion`, `staleReason`, `crossReads`) + `totalEvents` count; `events: []`. | Verify latest status/conclusion or check event count before paginating. |
| **L1** | `--level index` (default) | Filtered signal events only (`tool_call`, `cross_read`, `graph_op`, `message`, `error`, `usage`); `text` truncated to 220 chars; `raw` stripped. Supports `--query`, `--from`, `--limit` (default `30`, max `200`). | Scan what tools/files an upstream point touched and locate relevant event indices. |
| **L2** | `--level slice` | All `SessionEvent` kinds (`system`, `user`, `thinking`, `message`, `tool_call`, `tool_result`, `cross_read`, `graph_op`, `error`, `usage`) with full untruncated `text` and `raw`. Supports `--query` (case-insensitive substring match against `title`, `text`, `toolName`), `--from`, `--limit` (max `200`). | Extract exact diffs, error tracebacks, verification outputs, or decisions from specific indices. |

### 2.4 MCP Stdio Server Contract

Command: `node bin/trifold.mjs mcp` (or `node --experimental-strip-types server/src/mcp/stdio-server.ts`).
Transport: line-delimited JSON-RPC 2.0 over stdin/stdout (`server/src/mcp/stdio-server.ts`).
Supported methods: `initialize` (negotiates `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`), `ping`, `tools/list`, `tools/call`.

MCP shares the exact `tools` registry and `callTool` dispatcher in `bin/trifold.mjs`, using native JSON types (arrays are `string[]`, NOT delimited strings):

| MCP Tool Name | Required Args | Optional Args | Env Requirements |
| --- | --- | --- | --- |
| `trifold_graph` | — | `goalId: string` | `TRIFOLD_API_URL` (opt), `TRIFOLD_GOAL_ID` (opt) |
| `trifold_read_session` | `pointId: string` | `level: "card"\|"index"\|"slice"`, `from: int >= 0`, `limit: int 1..200`, `query: string` | `TRIFOLD_POINT_ID` (opt, records cross-read if set) |
| `trifold_spawn_point` | `taskId`, `title`, `prompt` | `goalId`, `harness: "codex"\|"agy"`, `dependsOn: string[]` | `TRIFOLD_GOAL_ID` (opt; auto-resolved via `taskId`) |
| `trifold_link_points` | `fromPointId`, `toPointId` | `goalId` | `TRIFOLD_GOAL_ID` (opt; auto-resolved via `fromPointId`) |
| `trifold_ask_human` | `question: string` | `options: string[]` | `TRIFOLD_POINT_ID` (**required**) |
| `trifold_commit` | `summary: string` | `artifacts: string[]`, `highlights: string[]` | `TRIFOLD_POINT_ID` (**required**) |

### 2.5 Worker Completion & Lock Rules

- Always terminate a successful Point with `commit` (or `trifold_commit`) so `conclusion.source === 'agent_commit'`, `artifacts`/`highlights` are persisted cleanly, and downstream stale propagation fires immediately.
- If a worker exits `0` without calling `commit` or `ask-human`, `HarnessRunner.finish` falls back to `stream_extract` using the last non-empty assistant message (loses structured `artifacts`/`highlights`; fails the point if empty).
- Call `ask-human` **only** when a genuine irreversible human decision or unresolvable ambiguity blocks progress.
- If the compiled prompt includes `[Human-locked]`, follow the brief literally; never silently weaken, drop, or reinterpret its requirements.
- If the compiled prompt includes a `Recovery: run ...` section, read the failed run's `slice` or diagnose the stated error before retrying.

---

## 3. RSI (Recursive Self-Improvement) Safety Protocol

When Trifold orchestrates agents that edit Trifold's own repository (`goal.cwd` = Trifold repo root), the control plane and target codebase are the same system. Enforce all four safeguards below.

### 3.1 Strict Disjoint File Ownership for Parallel Points

Parallel Points under one `goal.cwd` share a single git working tree (`codex --sandbox workspace-write` / `agy --dangerously-skip-permissions`). Concurrent edits to the same file cause silent overwrites and merge corruption.

1. Partition work across parallel Points by **strictly disjoint file/directory allowlists** (e.g., Point A owns `.github/workflows/**`; Point B owns `AGENTS.md` + `docs/agent-playbook.md`; Point C owns `web/**`).
2. State `EXCLUSIVE FILE OWNERSHIP: ONLY create/edit <paths> (do NOT touch <other paths>!)` explicitly in every parallel Point's `prompt`, and set `lockedByHuman: true`.
3. Serialize any cross-cutting integration Point (shared type changes, lockfile updates, full-app screenshot capture, README assembly, final verification, `git push`) behind explicit `dependsOn` edges from all upstream producer Points so `run-ready` starts it only after every producer is `done`.
4. Before `commit`, each worker MUST verify `git status --short` / `git diff --name-only` to confirm zero out-of-scope edits.

### 3.2 Control-Plane State Isolation (`TRIFOLD_DATA_DIR`)

Live RSI state lives in `~/.trifold/trifold.sqlite` and `~/.trifold/runs/`.

- **NEVER** execute tests, smoke servers, or ad-hoc CLI/API experiments against `~/.trifold` or live port `4319`.
- **ALWAYS** isolate test/smoke runs with a temporary directory and ephemeral port:
  ```bash
  TMP_DATA="$(mktemp -d)"
  TRIFOLD_DATA_DIR="$TMP_DATA" TRIFOLD_PORT=14319 node bin/trifold.mjs serve
  # ... run verification against http://127.0.0.1:14319 ...
  # clean up process and rm -rf "$TMP_DATA"
  ```
- Unit tests (`tests/core.test.ts`, `tests/harnesses.test.ts`) automatically use `mkdtempSync(join(tmpdir(), 'trifold-...'))` and never touch `~/.trifold`. Preserve this invariant in any new tests.
- Programmatic server startup in tests should pass `startServer({ dataDir: tmpDir, port: 0, seed: false })` unless explicitly testing `ensureStarterGoal`.

### 3.3 Safe Rebuild & Restart After Code Edits

Modifying `server/`, `shared/`, `bin/`, or `web/` does **not** hot-reload a running `npm start` / `trifold serve` instance. Restarting mid-run kills child processes and causes `reconcileOrphanedRuns()` to mark active runs `interrupted` and their Points `failed`.

Execute this exact sequence when updating the live RSI server:
1. **Drain live runs**: Check `GET http://127.0.0.1:4319/api/goals/<goalId>/graph` and confirm `liveRunIds` is `[]` (no active worker runs across any goal).
2. **Run all verification gates**:
   ```bash
   npm run typecheck && npm test && npm run build:web
   ```
   Do not restart the live server if any gate fails.
3. **Isolated smoke test**: Boot the updated code on a temp `TRIFOLD_DATA_DIR` and non-4319 `TRIFOLD_PORT`; verify `GET /api/health` returns `200 { ok: true, ... }`, `GET /` serves the rebuilt `dist/web/index.html`, and `POST /api/goals` + `GET /api/goals/:id/graph` succeed; then stop the smoke server and delete the temp dir.
4. **Graceful live swap**: Send `SIGTERM` to the live `:4319` Trifold server process, wait for port `4319` to release, and start the new instance (`npm start` or `node bin/trifold.mjs serve`).
5. **Post-restart integrity check**: Confirm `GET http://127.0.0.1:4319/api/health` is `ok: true` and `GET http://127.0.0.1:4319/api/goals/<goalId>/graph` shows intact Points with zero unexpected `failed`/`interrupted` transitions.

Note: Frontend-only edits (`web/**`) require `npm run build:web` to update `dist/web/`; because `serveStatic` reads `dist/web/` from disk per request, a server restart is only strictly required for `server/`, `shared/`, or `bin/` changes.

### 3.4 End-to-End Verification & Public-Safety Pre-Push Checklist

Before committing or pushing any RSI milestone to a public repository:

1. **Build & test gates**: `npm run typecheck && npm test && npm run build:web` all exit `0`.
2. **Git cleanliness**: `git status --short` contains only intended tracked deliverables; no temp files, logs, `.sqlite`, or unintended edits outside Point ownership.
3. **Public-safety grep audit** across tracked diff and `package-lock.json`:
   - Zero hardcoded private/internal model identifiers.
   - Zero machine-local absolute paths (OS user-home or local workspace roots), personal usernames, or private/internal URLs.
   - Zero non-`https://registry.npmjs.org/` `"resolved"` entries in `package-lock.json`.
   - Zero secrets, tokens, or `~/.trifold` dumps.
4. **Human approval gate**: Raise a `needs_human` gate (`ask-human` or dedicated decision Point) and wait for explicit human confirmation (`POST /api/points/:id/answer`) before pushing to a public remote or publishing releases.
