# Trifold Desktop for Apple silicon

V1 ships an unsigned macOS DMG. One Electron main process owns one window, one menu bar icon and one backend child. The backend serves the existing UI on a private desktop instance. Closing the window keeps runs alive. Quitting stops them.

## What goes in the app

Use the root **npm tarball**. Run `npm pack` from a clean, isolated build checkout with the root dependencies installed. Extract the tarball without its `package/` prefix into `Contents/Resources/trifold/`. Build the shell separately from the locked dependencies under `desktop/`. Target macOS arm64 only. Keep the build local, with publishing, identity discovery and notarization disabled.

- [package.json](../package.json) already selects the CLI, compiled server and shared modules, Skill and built UI. Its `prepack` runs [tsconfig.pack.json](../tsconfig.pack.json) with relative import rewriting, then Vite. Preserve the root package metadata for ESM and the CLI version. Copying a working tree can accidentally include `shared/types.ts`, which makes [the CLI](../bin/trifold.mjs) select source even after compilation.
- [The server](../server/src/index.ts) resolves two levels up from `server/src/index.js` to find `dist/web` and `bin/trifold.mjs`. Keep these siblings. The proposed path has no `node_modules` component, and the payload has no TS to strip even if installed under one. [Node's dependency restriction](https://nodejs.org/api/typescript.html#type-stripping-in-dependencies) therefore cannot break this layout.
- Set **`asar: false`** for v1. Put the shell and its child entry in `Contents/Resources/app/` and an executable `node` launcher beside the app executable in `Contents/MacOS/`. The launcher and CLI must be ordinary files for POSIX execution and external readers. [ASAR](https://www.electronjs.org/docs/latest/tutorial/asar-archives) is virtual and restricts spawning. Only the shell itself could safely be archived separately. One unpacked layout makes the installed paths easy to verify.

## One owner per store

1. Use a stable application name and acquire [Electron's single-instance lock](https://www.electronjs.org/docs/latest/api/app#apprequestsingleinstancelockadditionaldata) before probing PATH or spawning. A second process exits immediately. On `second-instance` or Dock `activate`, restore, show and focus the original window. Remember the request during startup. During shutdown, show progress and keep the lock until exit.
2. Always pass **`app.getPath('userData')/backend`** as an absolute `dataDir`. Ignore inherited backend location, port and worker identity variables. Tests redirect the entire userData root before locking. Existing `npx trifold` users keep their CLI Goals, settings and history in `~/.trifold`. Desktop starts with its own starter Goal. Explain this on first launch. Never silently migrate data or point a CLI server at the desktop directory. Agent credentials, native sessions and files in a shared workspace can still overlap.
3. Have the child create the directory and hold `BEGIN EXCLUSIVE` on a separate `owner.sqlite` for its lifetime, before opening the store. Keep the connection reachable. Fail closed on contention and tell the user to retry after shutdown. This also covers a relaunch while a crashed main process's child is still stopping. Never lock the application database this way. [TrifoldStore](../server/src/core/store.ts) initializes schema before binding, and `reconcileOrphanedRuns()` marks **all** running records interrupted after binding. Two successful binds on different ports against one store could invalidate live work and trigger unattended recovery.
4. Always bind **`127.0.0.1`, port `0`**. Leave any existing server on 4319 alone. Never probe, attach to or signal it. [The CLI client](../server/src/cli/client.ts) defaults to 4319 only without `TRIFOLD_API_URL`. The server's `apiUrl` getter reads the bound address and [HarnessRunner](../server/src/harnesses/runner.ts) injects it together with the absolute `TRIFOLD_CLI` and run IDs. A terminal CLI needs the current URL explicitly to address Desktop. Offer **Copy Server URL** in the tray. Changing origins can reset web-only preferences such as [theme](../web/src/App.tsx) and [language](../web/src/lib/i18n.ts) across launches.

## Launch and readiness

Spawn Electron's absolute `process.execPath` with the unpacked desktop child entry, an [IPC channel](https://nodejs.org/api/child_process.html#optionsstdio) and [`ELECTRON_RUN_AS_NODE=1`](https://www.electronjs.org/docs/latest/api/environment-variables#electron_run_as_node) in the child's environment only. Keep the `runAsNode` fuse enabled. Pin an Electron release whose Node satisfies the CLI guard (22.18+ within 22.x or 24+) and includes `node:sqlite`. The Goal reports a raw Electron Node run. Using the same mode for the backend and worker CLI gives both the same runtime and ordinary Node signal handling. [utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process) also supports SIGTERM on macOS but would add a different child messaging interface and still leave the worker CLI needing Node.

The desktop child clears the Electron flag before starting harnesses. Watch for IPC disconnect and self-signal SIGTERM if the parent disappears. Import the packed entry by file URL, await `listen({ host, port, dataDir })`, then send the returned URL over IPC. This avoids parsing logs and avoids waiting on `/api/health`, which [awaits harness probes](../server/src/api/router.ts). Accept one HTTP origin with literal IPv4 loopback and a nonzero port from that child only. Reject credentials, extra paths, query and fragment. Drain any piped output throughout the child's lifetime.

Load that origin into a sandboxed, context-isolated BrowserWindow with Node integration off and no preload. Deny popups, foreign navigation and redirects. On spawn failure, invalid readiness, a 15-second readiness timeout, failed UI load or unexpected exit, stop displaying the origin, report the failure and shut down any surviving child. Never reconnect to a recycled port or automatically restart. Startup can resume billable work for Goals with auto-advance enabled.

**Backend changes required — none.** Reuse `listen`, `bind` and `installShutdownHandlers` in [server/src/index.ts](../server/src/index.ts) unchanged. All IPC, environment, ownership and lifecycle logic belongs under `desktop/`.

## Dock launches and worker commands

[Issue #9](https://github.com/liubf21/trifold/issues/9) reported a missing CLI and a different executable under launchd. Its measurements predate today's [detector](../server/src/harnesses/detect.ts). Preserve explicit executable `TRIFOLD_*_BIN` overrides and its existing PATH and installation-directory search.

- Before spawning, run the user's absolute login shell from `os.userInfo().shell` once, asynchronously, as an interactive login shell (`-ilc`) in the home directory with stdin closed. Use a fixed command to print only exported PATH between markers. This loads interactive version managers too. Never interpolate workspace input, evaluate output, import other variables or log startup text.
- Cap output at 64 KiB and wall time at 3 seconds. On timeout terminate the probe group and stop waiting on pipes. On failure, ambiguous output or no usable entries, use inherited PATH plus standard macOS system directories and show a nonblocking warning in the tray. Keep absolute, nonempty entries in order, deduplicate and preserve spaces. Resolve PATH before the initial detection in `bind`.
- [`harnessPath`](../server/src/harnesses/detect.ts) puts the backend executable directory **before** the agent directory, the user's local bin and the supplied PATH. Hence the adjacent `Contents/MacOS/node` launcher wins even against an older Node next to the agent. For `node "$TRIFOLD_CLI"`, exec the sibling app binary in Node mode, forwarding argv unchanged, including spaces. Resolve the sibling relative to the launcher so moving the app works. A symlink alone would launch the GUI. Scope the flag to this invocation.
- For other Node commands prefer the real Node found on the resolved PATH before adding the launcher, avoiding recursion. Fall back to bundled Node if absent. This limits interference with project tooling. Electron's Node has crypto flag differences, and shells that replace PATH can bypass the launcher. Test the inherited worker environment explicitly. Never install a global shim.

## Close and Quit

Keep a strong tray reference and a **Show Trifold** action. Intercept window close, including Cmd-W, and hide it. Leave the backend and tray alive. Cmd-Q, the application menu and tray **Quit Trifold** converge on [`before-quit`](https://www.electronjs.org/docs/latest/api/app#event-before-quit).

1. Prevent the first quit and coalesce repeats. Cancel pending startup, ignore late readiness and prevent further UI actions. Even if hidden, show a small local progress view saying **Stopping live runs…** and disable tray actions. Send SIGTERM once to the owned backend child. If it never spawned, finish directly.
2. Await child **exit**. [The shutdown handler](../server/src/index.ts) keeps the port bound while [`HarnessRunner.shutdown()`](../server/src/harnesses/runner.ts) refuses work, kills planners and stops worker groups with SIGTERM and a 3-second SIGKILL fallback. It finalizes runs, closes connections and storage, and normally exits zero. The backend has a 10-second exit backstop and an exit hook. The missing handler described in #9 has since been added. Do not send individual Stop requests, which change unattended resume semantics.
3. After 12 seconds without exit, explain that shutdown is stalled. Offer **Keep Waiting** by default and **Force Quit** with a warning that workers may survive. Only an explicit force choice may SIGKILL the child. Report a signal, nonzero exit or known shutdown error as unclean. After exit, destroy the tray, permit window closure and finish quitting once. Never claim all workers stopped from signal delivery alone.

## Evidence and release checks

On macOS arm64 with Node 24.24.0, a temporary checkout copy ran `npm pack --offline --json` (106 entries). In both a simulated `Contents/Resources/trifold` and `node_modules/trifold` under an app path containing spaces and `#`, the CLI printed 0.11.0 and importing the compiled server exposed `listen`. Neither tree contained TS. A separate typed probe ran in Resources and failed under `node_modules` with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`. Vite failed resolving the HTML entry when the **build source** path itself contained `#`. A plain build path worked. A second Node process could acquire the SQLite guard only after the owner closed it. These probes started no server and did not exercise Electron.

Before release, run [the package checks](../CONTRIBUTING.md) including `npm run test:pack` in isolation. Mount the actual DMG, copy the app to a temporary path with spaces, eject and launch the copy. Start its executable directly with a clean environment, temporary userData, HOME, agent homes and workspace, minimal PATH and loopback port 0. Use a disposable macOS account with controlled login files or inject a fixture shell into the probe for tests. Changing `SHELL` alone cannot override `os.userInfo().shell`.

As in [the package fixture](../tests/package.test.ts), set absolute executable overrides for **every** harness before discovery. Verify them before launching because a missing override can fall through to a real installation. Have the stub check for a marker directory supplied only by the login profile. Test PATH-only executable selection separately with the detector's system search disabled. Fail before launch if isolation is incomplete. Never contact the default server or run paid agents.

Verify the UI renders, PATH recovery and timeout work, a second launch focuses the same instance, and a stub worker with no system Node reads its own Goal via `node "$TRIFOLD_CLI" graph`. Check the actual API URL and data directory. Close and reopen during the run. Quit with a slow stub and check progress, backend exit, worker group disappearance, port release and persisted run state on relaunch. Also exercise parent loss and immediate reopen. An unverified installed app remains a release blocker.

## Proposed ownership for later Points

All paths below are relative to `desktop/`. Each row has one writer. Integrate after the other files exist.

| Point | Files | Responsibility |
| --- | --- | --- |
| Dock PATH and worker Node | `environment.mjs`, `node`, `environment.test.mjs` | Probe and fallback, launcher and mode bits, noisy shell and Node precedence tests |
| Backend lifecycle | `backend.mjs`, `child.mjs` | Parent spawn, readiness and stop contract, child ownership and disconnect handling |
| Window and tray | `main.mjs`, `trayTemplate.png`, `trayTemplate@2x.png` | Instance lock, window, menu bar, safe navigation and quit progress |
| DMG build and integration | `package.json`, `package-lock.json`, `build.mjs` | Sole manifest writer, public registry, shell entry, scripts, tarball staging, launcher placement and arm64 image |
| Packaged smoke test | `smoke.mjs`, `fixtures/agent.mjs` | Isolated install and lifecycle assertions with a stub executable |

## Questions for the maintainer

- Should v1 ship with a separate, initially empty desktop library plus the starter Goal, or is migration of existing CLI Goals a release requirement? Migration would need a separate design before enabling it.
- Which stable app name and bundle identifier should the DMG use? The name affects the default userData path and lock across upgrades.
- Is the proposed explicit Force Quit option acceptable after the shutdown deadline, given that it can leave billable workers alive?
