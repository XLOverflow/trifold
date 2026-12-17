// node --experimental-strip-types replay-conflicts.mjs <repo root> <main|after>
// Replay the recorded raw streams of every real two-step pair through the subject's runner, two at a time, and count
// the pairs in which Trifold left a conflict notice.
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
const [root, subject] = process.argv.slice(2);
for (const key of Object.keys(process.env)) if (/^(TRIFOLD_|BENCH_)/.test(key)) delete process.env[key];
const src = resolve(root, 'subjects', subject, 'server/src');
const { TrifoldStore } = await import(join(src, 'core/store.ts'));
const { TrifoldEventBus } = await import(join(src, 'core/events.ts'));
const { HarnessRunner } = await import(join(src, 'harnesses/runner.ts'));
const { detect } = await import(resolve(root, 'bench/conflict/score.mjs'));
const batches = resolve(root, 'bench/evidence/batches');
const read = file => readFileSync(file, 'utf8');
const rowsOf = text => text.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } });
const shellOf = rows => JSON.parse(JSON.stringify(rows).replaceAll('<PATH> -lc ', '/bin/zsh -lc '));

const pairs = [];
const old = join(batches, 'conflict/real-OLV6Le');
for (const pair of rowsOf(read(join(old, 'pairs.jsonl')))) {
  const clocks = pair.calls.map(c => JSON.parse(read(join(old, c.clockPath))));
  const streams = pair.calls.map(c => shellOf(rowsOf(read(join(old, c.eventsPath)))));
  pairs.push({ id: `early/${pair.meta.trial}/${pair.meta.arm}`, scene: pair.meta.taskType, clocks, streams, snapshots: pair.snapshots });
}
const formal = join(batches, 'formal/late/conflict');
for (const trial of readdirSync(formal)) for (const arm of ['shared', 'worktree']) {
  const step = JSON.parse(read(join(formal, trial, arm + '.json')));
  if (step.calls.length !== 2) continue;
  pairs.push({ id: `formal/${trial}/${arm}`, scene: 'pools', clocks: step.calls.map(c => c.clock), streams: step.calls.map(c => shellOf(c.raw)), snapshots: step.snapshots });
}

const data = mkdtempSync(join(tmpdir(), 'conflict-replay-'));
const bin = join(data, 'stub');
writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const job = JSON.parse(/JOB(\\{.*\\})/.exec(fs.readFileSync(0, 'utf8'))[1]);
const rows = fs.readFileSync(job.rows, 'utf8').split('\\n').filter(Boolean);
const last = rows.findLastIndex(line => line.includes('"agent_message"'));
const until = async file => { while (!fs.existsSync(job.sync + '/' + file)) await new Promise(done => setTimeout(done, 5)); };
(async () => {
  fs.writeFileSync(job.sync + '/' + job.name + '.started', '');
  await until(job.other + '.started');
  for (const line of rows.slice(0, last)) console.log(line);
  fs.writeFileSync(job.sync + '/' + job.name + '.wrote', '');
  await until(job.other + '.wrote');
  for (const line of rows.slice(last)) console.log(line);
})();
`);
chmodSync(bin, 0o755);
process.env.TRIFOLD_CODEX_BIN = bin;
process.env.HOME = data;
process.env.CODEX_HOME = join(data, 'codex');
const store = new TrifoldStore(join(data, 'db'));
const bus = new TrifoldEventBus();
const runner = new HarnessRunner({ store, eventBus: bus, apiUrl: 'http://127.0.0.1:1', cliPath: 'trifold' });
const out = [];
for (const [n, pair] of pairs.entries()) {
  const sync = join(data, 'sync-' + n);
  mkdirSync(sync);
  const shared = pair.clocks[0].cwd === pair.clocks[1].cwd;
  const dirs = (shared ? [0, 0] : [0, 1]).map(i => join(data, `work-${n}-${i}`));
  const ids = pair.streams.map((stream, i) => {
    mkdirSync(dirs[i], { recursive: true });
    for (const file of ['pools.json', 'A.json', 'B.json']) writeFileSync(join(dirs[i], file), '{}\n');
    const rows = join(sync, 'AB'[i] + '.jsonl');
    writeFileSync(rows, stream.map(row => pair.clocks[i].cwd.startsWith('<') ? JSON.stringify(row).replaceAll(pair.clocks[i].cwd, dirs[i]) : JSON.stringify(row)).join('\n'));
    const goal = shared && i ? store.getGoal(store.getPoint(first).goalId) : store.createGoal({ title: 'Pool settings', cwd: dirs[i] });
    const task = store.listTasks?.(goal.id)[0] ?? store.createTask({ goalId: goal.id, title: 'Maintenance' });
    const job = { name: 'AB'[i], other: 'AB'[1 - i], sync, rows };
    const id = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Edit ' + 'AB'[i], prompt: 'JOB' + JSON.stringify(job), harness: 'codex' }).point.id;
    if (!i) first = id;
    return id;
  });
  await Promise.all(ids.map(pointId => runner.startPointRun({ pointId, mode: 'fresh' })));
  while (runner.getLiveRunIds().length) await sleep(5);
  const notices = ids.map(id => rowsOf(read(store.listRunsForPoint(id)[0].eventsPath))
    .filter(e => e.kind === 'system' && /冲突/.test(e.title)).map(e => e.text.match(/都改了 (\S+?)。/)?.[1]));
  const prototype = detect(pair.clocks, pair.streams, pair.snapshots);
  out.push({ id: pair.id, scene: pair.scene, shared, statuses: ids.map(id => store.getPoint(id).status).join('/'),
    notices, prototype: prototype.alarm, common: prototype.common, cwd: pair.clocks.map(c => c.cwd) });
}
var first;
await runner.shutdown();
store.close();
rmSync(data, { recursive: true, force: true });
const told = r => r.notices.every(n => n.length > 0);
const group = (name, rows) => console.log(subject, name, rows.filter(told).length + '/' + rows.length, 'told;',
  'prototype', rows.filter(r => r.prototype).length + '/' + rows.length);
for (const r of out.filter(r => r.id.startsWith('early'))) console.log(subject, r.id, r.scene, r.statuses, 'notices=' + JSON.stringify(r.notices), 'prototype=' + r.prototype);
group('formal shared (both steps edit pools.json)', out.filter(r => r.id.startsWith('formal') && r.shared));
group('formal separate worktrees', out.filter(r => r.id.startsWith('formal') && !r.shared));
console.log(subject, 'cwd placeholders', [...new Set(out.flatMap(r => r.cwd.map(c => c.replace(/[0-9a-f]{6,}/g, '#'))))]);
console.log(subject, 'formal shared not told', out.filter(r => r.id.startsWith('formal') && r.shared && !told(r)).map(r => [r.id, r.notices]));
console.log(subject, 'disagreements with prototype', out.filter(r => told(r) !== !!r.prototype).map(r => r.id), 'statuses', [...new Set(out.map(r => r.statuses))]);
