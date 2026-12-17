// node --experimental-strip-types replay-cards.mjs <repo root> <main|after>
// Rebuild the downstream card for every recorded seed summary and count the answers that arrive whole.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const [root, subject] = process.argv.slice(2);
const { problem, solve } = await import(resolve(root, 'bench/handoff/problem.mjs'));
const { keys } = await import(resolve(root, 'bench/handoff/check.mjs'));
const { TrifoldStore } = await import(resolve(root, 'subjects', subject, 'server/src/core/store.ts'));
const { planPointContext } = await import(resolve(root, 'subjects', subject, 'server/src/core/context-compiler.ts'));
const dir = resolve(root, 'bench/evidence/batches/formal/late');
const load = file => JSON.parse(readFileSync(join(dir, file), 'utf8'));
const formats = ['dep-{hex:40}', '{uint}', '{uint}', '{HH:MM:SS}', 'lk-{hex:40}', '{uint}', 'ff-{hex:16}-fallback', '{uint}'];
const checklist = keys.map((k, i) => `[trifold:handoff] ${k} | ${formats[i]} | Needed downstream`).join('\n');
const listed = new Map(readFileSync(resolve(root, 'bench/evidence/old-answers.jsonl'), 'utf8').trimEnd().split('\n')
  .map(JSON.parse).filter(r => r.cut).map(r => [r.cut.runId, r]));

const data = mkdtempSync(join(tmpdir(), 'card-replay-'));
const store = new TrifoldStore(data);
const goal = store.createGoal({ title: 'Replay', description: '', cwd: data });
const task = store.createTask({ goalId: goal.id, title: 'Replay' });
const tally = { seeds: 0, stated: 0, whole: 0, lost: 0, maxCard: 0 };
const five = [];
for (const a of load('index.json').attempts) {
  if (a.phase !== 'formal') continue;
  const { facts } = solve(problem(a.phase, a.level, a.trial).files);
  for (const step of a.steps.filter(s => s.endsWith('-seed'))) {
    const [c] = load(a.key + '/' + step + '.json').calls;
    if (!c?.summary) continue;
    const up = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Investigate', prompt: 'Investigate.\n' + checklist }).point;
    store.updatePointRuntime(up.id, { status: 'done', nativeSessionId: 's-' + up.id, sessionVersion: 1,
      conclusion: { summary: c.summary, artifacts: [], highlights: [], updatedAt: '2026-01-01T00:00:00Z', source: 'stream_extract' } });
    const down = store.createPoint({ goalId: goal.id, taskId: task.id, title: 'Remediate', prompt: 'Remediate', dependsOn: [up.id] }).point;
    const { compiledPrompt } = planPointContext({ goal, task, point: down, allPoints: [store.getPoint(up.id), down],
      edges: store.listEdges(goal.id).filter(e => e.toPointId === down.id), previousRuns: [], apiUrl: 'http://127.0.0.1:1', cliPath: 'trifold', mode: 'fresh' });
    const card = compiledPrompt.split('\n').find(line => line.startsWith('upstream | ' + up.id));
    const stated = keys.filter(k => c.summary.includes(facts[k]));
    const lost = stated.filter(k => !card.includes(facts[k]));
    tally.seeds++; tally.stated += stated.length; tally.whole += stated.length - lost.length; tally.lost += lost.length ? 1 : 0;
    tally.maxCard = Math.max(tally.maxCard, card.length);
    const row = listed.get(c.runId);
    if (row) five.push({ trial: a.trial, arm: step, summaryChars: c.summary.length, cardChars: card.length,
      fields: row.cut.fields, received: row.cut.fields.filter(k => card.includes(facts[k])), named: /no key=value here for: ([^(]+)/.exec(card)?.[1].trim() ?? null });
  }
}
store.close();
rmSync(data, { recursive: true, force: true });
console.log(JSON.stringify({ subject, five, tally }, null, 1));
