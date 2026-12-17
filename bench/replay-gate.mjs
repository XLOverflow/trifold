// node --experimental-strip-types replay-gate.mjs <repo root> <main|after>
// Finish a checklist Point with each of the 689 frozen answers and compare its status with the frozen verdict.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const [root, subject] = process.argv.slice(2);
const { keys } = await import(resolve(root, 'bench/handoff/check.mjs'));
const { TrifoldStore } = await import(resolve(root, 'subjects', subject, 'server/src/core/store.ts'));
const { runConclusionPatch } = await import(resolve(root, 'subjects', subject, 'server/src/core/graph.ts'));
const formats = {
  early: ['dep-{hex:6}', '{uint}', '{uint}', '{HH:MM:SS}', 'lk-{hex:6}', '{uint}', 'ff-{token}', '{uint}'],
  formal: ['dep-{hex:40}', '{uint}', '{uint}', '{HH:MM:SS}', 'lk-{hex:40}', '{uint}', 'ff-{hex:16}-fallback', '{uint}'],
};
const rows = readFileSync(resolve(root, 'bench/evidence/old-answers.jsonl'), 'utf8').trimEnd().split('\n').map(JSON.parse);
const data = mkdtempSync(join(tmpdir(), 'gate-replay-'));
const store = new TrifoldStore(data);
const goal = store.createGoal({ title: 'Replay', description: '', cwd: data });
const task = store.createTask({ goalId: goal.id, title: 'Replay' });
const tally = {}, mismatches = [], named = [];
for (const r of rows) {
  const summary = r.text ?? JSON.parse(readFileSync(resolve(root, r.source), 'utf8')).calls[0].summary;
  for (const listed of [true, false]) {
    const prompt = 'Remediate.' + (listed ? '\n' + keys.map((k, i) => `[trifold:handoff] ${k} | ${formats[r.batch][i]} | Needed`).join('\n') : '');
    const point = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Remediate', prompt }).point;
    const run = store.createRun({ goalId: goal.id, pointId: point.id, model: 'default', harness: point.harness, mode: 'fresh',
      eventsPath: join(store.runsDir, point.id, 'events.jsonl'), compiledPrompt: prompt });
    const running = store.updatePointRuntime(point.id, { status: 'running', activeRunId: run.id });
    const done = store.updatePointRuntime(point.id, runConclusionPatch(store, running, run,
      { summary, artifacts: [], highlights: [], updatedAt: '2026-01-01T00:00:00Z', source: 'stream_extract' }));
    const blocked = done.status === 'needs_human';
    const group = [listed ? 'checklist' : 'no-checklist', r.batch, r.reason, blocked ? 'held' : done.status].join('/');
    tally[group] = (tally[group] ?? 0) + 1;
    if (!listed) continue;
    if (blocked !== r.shouldBlock) mismatches.push([r.trial, r.arm, r.reason, done.status]);
    const said = keys.filter(k => done.pendingQuestion?.question.includes(k + ' '));
    if (blocked && JSON.stringify(said) !== JSON.stringify(r.issues)) named.push([r.trial, r.arm, said, r.issues]);
  }
}
store.close();
rmSync(data, { recursive: true, force: true });
console.log(JSON.stringify({ subject, rows: rows.length, tally, mismatches: mismatches.length, namedDifferently: named }, null, 1));
