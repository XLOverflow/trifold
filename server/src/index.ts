import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { TrifoldEventBus } from './core/events.ts';
import { TrifoldStore } from './core/store.ts';
import { HarnessRunner } from './harnesses/runner.ts';
import { createRequestHandler } from './api/router.ts';
import { ensureStarterGoal } from './api/seed.ts';

const PORT = Number(process.env.TRIFOLD_PORT || process.env.PORT || '4319');
const HOST = process.env.TRIFOLD_HOST || '127.0.0.1';
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const STATIC_DIR = path.join(REPO_ROOT, 'dist/web');
const CLI_PATH = path.join(REPO_ROOT, 'bin/trifold.mjs');

export function startServer(options?: { port?: number; host?: string; dataDir?: string; seed?: boolean }) {
  const port = options?.port ?? PORT;
  const host = options?.host ?? HOST;
  const store = new TrifoldStore(options?.dataDir);
  const eventBus = new TrifoldEventBus();
  const apiUrl = `http://${host}:${port}`;
  const runner = new HarnessRunner({
    store,
    eventBus,
    apiUrl,
    cliPath: CLI_PATH,
  });

  if (options?.seed !== false) {
    ensureStarterGoal(store, eventBus, REPO_ROOT);
  }

  const handler = createRequestHandler({
    store,
    eventBus,
    runner,
    staticDir: STATIC_DIR,
    apiUrl,
    cliPath: CLI_PATH,
  });

  const server = http.createServer(handler);
  // Only the instance that actually got the port may reconcile: a replacement that fails to bind must leave the
  // live runs of the server still holding it untouched.
  server.once('listening', () => {
    const reconciled = store.reconcileOrphanedRuns();
    if (reconciled.length > 0) {
      console.log(`[trifold] reconciled ${reconciled.length} orphaned run(s) from prior crash`);
    }
  });
  installShutdownHandlers({ server, store, runner });
  return { server, store, eventBus, runner, apiUrl };
}

/**
 * Stop every worker before exiting on SIGTERM/SIGINT. The port stays bound until workers are gone so a replacement
 * server cannot reconcile their still-live runs. Repeated signals are ignored: one Ctrl-C under `npm start` delivers
 * two, and killing a worker outright would leave the tools it runs in their own process groups.
 */
function installShutdownHandlers({ server, store, runner }: { server: http.Server; store: TrifoldStore; runner: HarnessRunner }) {
  let shuttingDown = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      // Never hang: whatever is left is killed by the exit hook and reconciled on the next start.
      setTimeout(() => process.exit(1), 10000).unref();
      console.log(`[trifold] ${signal} received; stopping live runs`);
      runner.shutdown().catch(error => console.error('[trifold] shutdown error', error)).finally(() => {
        server.closeAllConnections();
        server.close();
        store.close();
        process.exit(0);
      });
    });
  }
  // Backstop for uncaught exceptions and other exits that bypass the handlers above.
  process.on('exit', () => runner.killAllNow());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server, apiUrl, store, runner } = startServer();
  server.listen(PORT, HOST, () => {
    console.log(`[trifold] listening on ${apiUrl}`);
    console.log(`[trifold] data directory: ${store.dataDir}`);
    void runner.detectHarnesses().catch(() => {});
  });
}
