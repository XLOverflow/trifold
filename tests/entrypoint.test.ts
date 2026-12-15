import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'trifold #entry-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  for (const path of ['package.json', 'server/src', 'shared']) {
    cpSync(join(import.meta.dirname, '..', path), join(cwd, path), { recursive: true });
  }
  const env = {
    ...process.env,
    TRIFOLD_HOST: '127.0.0.1',
    TRIFOLD_PORT: '0',
    TRIFOLD_DATA_DIR: join(cwd, 'data'),
    CODEX_HOME: join(cwd, 'codex'),
  };
  return { cwd, env };
}

test('direct execution serves /api/health from a path containing spaces and #', async t => {
  const options = fixture(t);
  // Observe the port assigned by the OS without closing and rebinding a test socket.
  writeFileSync(join(options.cwd, 'port.mjs'), `
    import { Server } from 'node:http';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once('listening', () => process.send(this.address().port));
      return listen.apply(this, args);
    };
  `);
  const child = fork('server/src/index.ts', [], {
    ...options,
    execArgv: ['--experimental-strip-types', '--import', './port.mjs'],
    timeout: 15000,
  });
  const exited = once(child, 'exit');
  try {
    const port = await Promise.race([
      once(child, 'message').then(([port]) => port),
      exited.then(([code, signal]) => assert.fail(`Exited before listening: ${code ?? signal}`)),
    ]);
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

test('importing the server entry point does not start a listener', t => {
  const options = fixture(t);
  writeFileSync(join(options.cwd, 'import.mjs'), `
    import assert from 'node:assert/strict';
    import { Server } from 'node:net';
    import { mock } from 'node:test';
    const listen = mock.method(Server.prototype, 'listen', () => {});
    const { startServer } = await import('./server/src/index.ts');
    assert.equal(typeof startServer, 'function');
    assert.equal(listen.mock.callCount(), 0);
  `);
  const result = spawnSync(process.execPath, ['--experimental-strip-types', 'import.mjs'], {
    ...options, encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
