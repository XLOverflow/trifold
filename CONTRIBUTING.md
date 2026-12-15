# Contributing to Trifold

For a bug, start with the smallest graph that reproduces it. For a feature, describe the workflow you cannot complete today. [Open an issue](https://github.com/liubf21/trifold/issues/new/choose) before changing a public contract, storage format or agent permissions.

## Run a local checkout

Use Node.js 24+, npm and Chrome or Chromium. From your clone:

```bash
npm ci
npm run build:web
TRIFOLD_DATA_DIR="$(mktemp -d)" TRIFOLD_PORT=14319 npm start
```

Open [the local UI](http://127.0.0.1:14319). The last command uses a disposable store in a POSIX shell. Stop with Ctrl+C. A separate store does **not** isolate your installed CLIs or their native sessions. Use a scratch workspace, leave auto-advance off and avoid planning or starting workers unless you intend to spend credits.

## Before opening a pull request

- Read the [engineering contract](./AGENTS.md). Keep the server, shared code, CLI and tests on the Node standard library. Frontend dependencies belong under `web/` in the source tree.
- Add a regression test for behavior changes. Keep test data synthetic and isolated. The regular test suite does not require paid model calls. The [live cache benchmark](./docs/agent-playbook.md#14-kv-cache-comparison) does.
- Update both READMEs when changing onboarding and the [playbook](./docs/agent-playbook.md) when changing agent contracts.
- Run the [CI checks](./.github/workflows/ci.yml) in order:

```bash
npm run typecheck
npm test
npm run build:web
npm run verify:ui
node --check bin/trifold.mjs
```

Set `CHROME_PATH` if the [browser gate](./docs/agent-playbook.md#browser-gate) cannot locate Chrome. A blocked check is not a pass.

Keep the diff focused. Link the issue, explain what changes for users and list the checks you ran. Include redacted before/after screenshots for UI changes. Never post credentials, private model IDs, local paths, raw sessions or database dumps. Keep lockfile URLs on the public npm registry.
