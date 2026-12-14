# AGENTS.md — Trifold Engineering & Operational Contract

Machine-readable root contract for AI agents (Codex, Antigravity/AGY, Claude Code, Cursor) working in or operating Trifold.
Full HTTP API, CLI/MCP, context-compilation, and RSI self-iteration manual: `docs/agent-playbook.md`.

## 1. Design Invariants (Non-Negotiable)

### First Principles
- **Exactly 4 primitives** (`shared/types.ts`): `Goal`, `Task`, `Point`, `Edge`. Do not introduce parallel workflow/node/constraint models.
- **Single directed edge**: `fromPointId -> toPointId` ("`toPoint` builds on `fromPoint`"). Acyclic, unique per `(goal_id, from_point_id, to_point_id)`; cycle or duplicate throws `EdgeConflictError` (HTTP `409`).
- **Unified brief + human lock**: Instructions live in `Goal.description` and `Point.prompt` (no separate `constraints`/`pins` lists). Human authority is represented solely by `Point.lockedByHuman: boolean`.

### Occam's Razor
- **Zero external backend runtime dependencies**: `server/`, `shared/`, `bin/`, and `tests/` run strictly on **Node 24 stdlib** (`node:http`, `node:sqlite`, `node:child_process`, `node:test`, `node:util`, `--experimental-strip-types`). Never add npm runtime deps to backend/CLI/MCP.
- **Frontend isolation**: React 19, Tailwind CSS v4, Lucide, Geist fonts, and Vite 6 live strictly under `web/` and compile to `dist/web/` (`npm run build:web`), served statically by `server/src/api/router.ts`.

### Antifragility
- **Human lock sovereignty**: When `Point.lockedByHuman === true`, `applyGraphPatch` (`server/src/core/graph.ts`) silently ignores `title`/`prompt` changes and `planGraph` instructs planners not to alter them. Human `PATCH /api/points/:id` changing `prompt` auto-sets `lockedByHuman: true`; `POST /api/points/:id/answer` always sets `lockedByHuman: true`.
- **Transactional storage & crash safety**: SQLite (`server/src/core/store.ts`) runs `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;` with `STRICT` tables and `BEGIN IMMEDIATE` transactions. Cross-process JSONL session appends (`server/src/core/events.ts`) serialize index allocation via `.events-lock.sqlite` and recover from torn trailing lines.
- **Causal stale propagation**:
  - Changing `Goal.description` marks all `done`/`needs_human` points in that goal `stale` (`propagateGoalStale`).
  - Changing `Point.prompt`/`conclusion`, committing (`agent/commit`), answering (`answer`), `update_point` semantic patch, or stream-extracted run completion bumps `Point.version` and marks all transitive `done`/`needs_human` descendants `stale` (`propagateStale`).
- **Truthful liveness**: `GoalGraphSnapshot.liveRunIds` reflects only live entries in `HarnessRunner.activeProcesses`. Startup calls `store.reconcileOrphanedRuns()` to mark crashed `running` runs `interrupted` and their points `failed`. Subprocesses spawn in detached process groups (`-pid` termination: `SIGTERM` -> 3s -> `SIGKILL`).

### Canonical Enums & TypeScript Rules
- `HarnessKind`: `'codex' | 'agy'` (default `'codex'`).
- `ReasoningEffort`: `'low' | 'medium' | 'high' | 'xhigh'` (default `'high'`, configurable via `PATCH /api/settings` or `TRIFOLD_DEFAULT_EFFORT`).
- `PointStatus`: `'pending' | 'running' | 'needs_human' | 'done' | 'stale' | 'failed'`.
- `RunStatus`: `'running' | 'done' | 'failed' | 'stopped' | 'interrupted'`.
- `tsconfig.json`: `strict: true`, `allowImportingTsExtensions: true`, `verbatimModuleSyntax: true`, `isolatedModules: true`. Use explicit `.ts` extensions in `server/`, `shared/`, and `tests/` imports, and `import type` for type-only imports (required by Node `--experimental-strip-types`).

## 2. Codebase Ownership Map

| Path | Ownership & Responsibility |
| --- | --- |
| `shared/types.ts` | Canonical domain types (`Goal`, `Task`, `Point`, `Edge`, `Run`, `SessionEvent`, `CrossReadRecord`, `SessionView`, `GoalGraphSnapshot`, `GraphPatchOp`, `PointContextPlan`, `TrifoldSseEvent`). |
| `shared/interfaces.ts` | Internal contracts (`StoreLike`, `EventBusLike`, `HarnessRunnerLike`, CRUD input types). |
| `server/src/index.ts` | Server bootstrap (`startServer`), env bindings (`TRIFOLD_HOST`, `TRIFOLD_PORT`/`PORT`), orphan reconciliation, starter seeding, static `dist/web` mount. |
| `server/src/api/router.ts` | HTTP REST + SSE (`/api/events`) handler, static SPA fallback, stale triggers, human-answer and agent `commit`/`ask-human` endpoints. |
| `server/src/api/seed.ts` | `ensureStarterGoal`: seeds one runnable starter goal only when DB has zero goals. |
| `server/src/core/store.ts` | `TrifoldStore` over `node:sqlite` (`DatabaseSync`), V0.1->V0.2 migrations, transactions, snapshots. |
| `server/src/core/graph.ts` | DAG cycle detection, downstream BFS, `propagateStale`, `propagateGoalStale`, `getReadyPoints`, `forkPoint`, `isGraphPatchOp`, transactional `applyGraphPatch`. |
| `server/src/core/context-compiler.ts` | `planPointContext` / `compilePointPrompt`: session strategy (`fresh`, `fork_upstream`, `append_upstream`, `resume_self`) and upstream delivery (`inherited_prefix`, `inline_text`, `card_and_read`). |
| `server/src/core/events.ts` | `TrifoldEventBus`: SSE fan-out + 15s heartbeat, locked JSONL event append, progressive L0/L1/L2 `buildSessionView`. |
| `server/src/harnesses/runner.ts` | `HarnessRunner`: spawns `codex` / `agy`, streams events, `startPointRun`, `stopPointRun`, `runReadyPoints`, `planGraph`, `importNativeSession`. |
| `server/src/harnesses/detect.ts` | Resolves `codex`/`agy` binaries (`TRIFOLD_CODEX_BIN`, `TRIFOLD_AGY_BIN`, `PATH`) and dynamically discovers local models (`CODEX_HOME/config.toml`, `agy models`). |
| `server/src/harnesses/native-sessions.ts` | Safe local session scanner (`~/.codex/sessions`, `~/.gemini/antigravity/brain`, `~/.gemini/antigravity-cli/conversations`) with `realpathSync` containment. |
| `server/src/harnesses/parsers.ts` | Codex/AGY stream-JSON line parsers, native rollout/transcript parsers, `extractJsonFromText`. |
| `server/src/mcp/stdio-server.ts` | Zero-dep JSON-RPC 2.0 MCP stdio server wrapping `bin/trifold.mjs` `tools`/`callTool`. |
| `bin/trifold.mjs` | Unified CLI (`graph`, `read-session`, `spawn-point`, `link`, `ask-human`, `commit`, `mcp`, `serve`) and canonical MCP tool schemas (`trifold_*`). |
| `web/src/**`, `web/vite.config.ts` | React 19 + Tailwind v4 SPA (`App.tsx`, `lib/api.ts`, `lib/layout.ts`, `components/*`, `styles/trifold.css`). Dev server `:5179` proxies `/api` to `:4319`. |
| `tests/core.test.ts`, `tests/harnesses.test.ts` | `node:test` suites covering store, DAG, stale propagation, context compiler, events, router, parsers, runner, CLI, and MCP. |

## 3. Verification & Runtime Commands

Run all three verification gates after code changes (requires Node 24+):

```bash
npm run typecheck   # tsc --noEmit (strict, shared + server + web + tests)
npm test            # node --experimental-strip-types --test tests/*.test.ts
npm run build:web   # vite build --config web/vite.config.ts -> dist/web/
```

Runtime & dev:
- `npm start` or `node bin/trifold.mjs serve` — serve API + `dist/web/` on `http://127.0.0.1:4319`.
- `npm run dev:server` — watch-mode backend (`--experimental-strip-types --watch`).
- `npm run dev:web` — Vite dev server on `:5179` proxying `/api` to `:4319`.
- Key env vars: `TRIFOLD_DATA_DIR` (default `~/.trifold`), `TRIFOLD_HOST` (default `127.0.0.1`), `TRIFOLD_PORT` / `PORT` (default `4319`), `TRIFOLD_API_URL` (default `http://127.0.0.1:4319`), `TRIFOLD_DEFAULT_EFFORT` (default `high`), `TRIFOLD_CODEX_BIN`, `TRIFOLD_AGY_BIN`.

## 4. Public-Safety & Hygiene Rules (Hard Constraints)

1. **No hardcoded private model names**: Never embed proprietary, internal, or preview model IDs in code, tests, docs, or fixtures. Use `'default'`, `null`, or dynamic discovery via `server/src/harnesses/detect.ts`.
2. **No local paths or PII**: Never commit machine-local absolute paths (OS user-home or workspace roots), personal usernames, internal hostnames, credentials, or `~/.trifold` state.
3. **Public npm registry only**: Every `"resolved"` URL in `package-lock.json` MUST point to `https://registry.npmjs.org/`. Reject any internal mirror URLs before commit.
4. **Never mutate live `~/.trifold` in tests**: Always pass an isolated temp directory via `TRIFOLD_DATA_DIR` (or `new TrifoldStore(tmpDir)`) and use an ephemeral port for smoke tests.
5. **Respect file ownership in parallel runs**: When executing as a Point worker, edit ONLY files explicitly owned by your Point brief.

## 5. Deep Operational Protocol

Read `docs/agent-playbook.md` before:
- Acting as Steward/Operator driving Trifold over HTTP API (`run-ready`, `apply-patch`, `answer`, `/context` inspection).
- Executing inside a Point using `$TRIFOLD_CLI` or MCP stdio (`trifold_*` tools, L0/L1/L2 `read-session`).
- Running Recursive Self-Improvement (RSI) on the Trifold repository itself (disjoint ownership, safe rebuild/restart, pre-push audit).
