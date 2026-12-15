// Separate process so SIGKILL exercises the snapshot's real startup reconciliation.
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const [subject, ...delays] = process.argv.slice(2);
const { startServer } = await import(pathToFileURL(join(subject, 'server/src/index.ts')));
const app = startServer({ host: '127.0.0.1', port: 0, seed: false });
if (delays.length) {
  // startServer doesn't expose HarnessRunner's autoResumeDelaysMs constructor option.
  const waits = app.runner.resumeDelays;
  if (waits?.join() !== '60000,300000') throw new Error('Unexpected PR #21 resume schedule');
  waits.splice(0, waits.length, ...delays.map(Number));
}
app.server.listen(0, app.host);
await once(app.server, 'listening');
process.send(app.apiUrl);
