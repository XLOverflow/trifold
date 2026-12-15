import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { here, lines, prepare, publish, readBundle, redact, scan, sha256 } from './export.mjs';
import { verify } from './verify.mjs';

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'evidence-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('recompute every published claim without runs, snapshots, a server or a CLI', () => {
  const results = new Map(verify().map(([id, , result]) => [id, result]));
  assert.equal(results.get('H3').pass.ask, 2);
  assert.equal(results.get('H4').pass.retry, 2);
  assert.equal(results.get('E2').resume.tools, 0);
  assert.equal(results.get('F2').xDone - results.get('F1').xDone, 3);
  assert.deepEqual(results.get('C2').lost, ['B','B']);
});

test('file URLs in stack traces lose their path', () => {
  assert.equal(redact('at run (file:///Users/someone/.local/x.js:3:1)'), 'at run (<PATH>:3:1)');
});

test('stub with isolated HOME, redaction, allowlist, read-back, refusal to overwrite or follow links', t => {
  const root = temp(t), id = 'handoff/stub-test', source = join(root, id), out = join(root, 'out');
  mkdirSync(dirname(source));
  execFileSync(process.execPath, [join(here, '../handoff/run.mjs'), '--stub', '--out', source, '--trials', '1'], {
    env: { HOME: root, PATH: process.env.PATH, TMPDIR: root }, cwd: root, timeout: 30000,
  });
  writeFileSync(join(source, 'auth.json'), '{"password":"discard"}');
  const prompt = join(source, '1/1/card.txt');
  writeFileSync(prompt, '\nusername=fixture account_id=98765 fixture@example.invalid\n', { flag: 'a' });
  const files = prepare(root, id);
  assert(![...files.keys()].some(name => /sqlite|auth/.test(name)));
  assert(!/fixture|98765/.test(files.get('1/1/card.txt')));
  assert.equal(lines(files.get('calls.jsonl')).length, 5);
  publish(out, id, files);
  publish(out, id, files);
  assert.deepEqual(readBundle(join(out, id)), files);
  writeFileSync(prompt, 'authorization: test-value');
  assert.throws(() => prepare(root, id), /credential/);
  writeFileSync(prompt, 'changed');
  assert.throws(() => publish(out, id, prepare(root, id)), /refusing/);
  rmSync(prompt);
  symlinkSync(join(source, 'auth.json'), prompt);
  assert.throws(() => prepare(root, id), /Symlink/);
  assert.throws(() => prepare(root, 'handoff/../stub-test'));
});

test('no output on sensitive content, escaped secrets, or post-write contamination', t => {
  const root = temp(t);
  for (const secret of ['Bearer abcdefgh','api_key=fake','-----BEGIN PRIVATE KEY-----','token=abc']) {
    assert.throws(() => redact(secret), /credential/);
  }
  assert.throws(() => scan('events.jsonl', '{"text":"api\\u005fkey=oops"}\n'), /credential/);
  assert.equal(redact('~/sessions/rollout-example.jsonl'), '<PATH>');
  const files = new Map([['prompt.txt', 'person@example.invalid']]);
  assert.throws(() => publish(root, 'handoff/fake', files), /Sensitive/);
  assert(!existsSync(join(root,'handoff/fake')));
});

test('changed hash, missing file, changed expectation and rehashed wrong grade each fail', t => {
  const dir = temp(t);
  const catalog = JSON.parse(readFileSync(join(here, 'claims.json')));
  const claim = catalog.claims.find(c => c.id === 'H1'), id = claim.batches[0];
  catalog.claims = [claim];
  catalog.batches = { [id]: catalog.batches[id] };
  const batch = join(dir, 'batches', id);
  cpSync(join(here, 'batches', id), batch, { recursive: true });
  verify(dir, catalog);
  claim.expected.tokens++;
  assert.throws(() => verify(dir, catalog), /H1/);
  claim.expected.tokens--;
  const result = join(batch, 'results.jsonl'), manifest = join(batch,'manifest.json');
  const original = readFileSync(result, 'utf8');
  rmSync(result);
  assert.throws(() => verify(dir,catalog));
  writeFileSync(result, original.replace('"pass":false','"pass":true'));
  assert.throws(() => verify(dir, catalog), /SHA-256/);
  const data = JSON.parse(readFileSync(manifest));
  data.sha256['results.jsonl'] = sha256(readFileSync(result));
  writeFileSync(manifest, JSON.stringify(data,null,2) + '\n');
  assert.throws(() => verify(dir, catalog), /manifest SHA-256/);
  catalog.batches[id].manifestSha256 = sha256(readFileSync(manifest));
  assert.throws(() => verify(dir,catalog), /pass/);
  // Exercise the actual command exit code with only the portable evidence and offline scorers.
  const parent = join(dir,'bench');
  for (const file of ['record.mjs','handoff/check.mjs','handoff/score.mjs','fault/score.mjs','evidence/export.mjs','evidence/verify.mjs']) {
    cpSync(join(here,'..',file), join(parent,file));
  }
  writeFileSync(join(parent,'evidence/claims.json'), JSON.stringify(catalog));
  cpSync(batch,join(parent,'evidence/batches',id),{recursive:true});
  const run = spawnSync(process.execPath, [join(parent,'evidence/verify.mjs')], { encoding: 'utf8' });
  assert.equal(run.status,1);
  assert.match(run.stderr,/AssertionError.*pass/);
});

const methodOf = { handoff: 'handoff-replay', silo: 'silo', harness: 'harness-replay', conflict: 'conflict-replay' };
const node = (root, script, ...args) => execFileSync(process.execPath, [join(here, '..', script), ...args], {
  env: { HOME: root, PATH: process.env.PATH, TMPDIR: root }, cwd: root, encoding: 'utf8', timeout: 120000, stdio: ['ignore','pipe','ignore'],
}).trim();
const catalogFor = (id, files, n, expected, method = methodOf[id.split('/')[0]]) => ({ excluded: [],
  batches: { [id]: { repositoryCommit: null, manifestSha256: sha256(files.get('manifest.json')) } },
  claims: [{ id: 'T', text: 'text', limit: 'limit', batches: [id], n, method, expected }] });

// Rewrite one published file and make every hash agree again, as a careful forger would.
function tamper(out, id, catalog, name, edit) {
  const batch = join(out, 'batches', id), file = join(batch, name), manifest = join(batch, 'manifest.json');
  const before = [readFileSync(file, 'utf8'), readFileSync(manifest, 'utf8')], text = edit(before[0]);
  assert.notEqual(text, before[0]);
  writeFileSync(file, text);
  const data = JSON.parse(before[1]);
  data.sha256[name] = sha256(text);
  writeFileSync(manifest, JSON.stringify(data, null, 2) + '\n');
  const copy = structuredClone(catalog);
  copy.batches[id].manifestSha256 = sha256(readFileSync(manifest));
  return { copy, restore: () => { writeFileSync(file, before[0]); writeFileSync(manifest, before[1]); } };
}

test('every model named anywhere in a batch is replaced, and a leftover one is a leak', t => {
  const root = temp(t), id = 'handoff/two';
  mkdirSync(join(root, 'handoff'));
  node(root, 'handoff/run.mjs', '--stub', '--trials', '1', '--model', 'zz-investigator', '--answer-model', 'zz-answer', '--out', join(root, id));
  // A CLI can also report a helper model nobody asked for, as an object key.
  const stream = join(root, id, '1/1/card.jsonl');
  writeFileSync(stream, readFileSync(stream, 'utf8') + JSON.stringify({ type: 'result', modelUsage: { 'zz-helper': { inputTokens: 1 } } }) + '\n');
  const files = prepare(root, id);
  for (const [name, text] of files) assert(!/zz-/.test(text), name);
  assert.equal(new Set(lines(files.get('calls.jsonl')).map(c => c.model)).size, 2);
  assert.match(files.get('1/1/card.jsonl'), /<MODEL(-\d)?>":\{"inputTokens"/);
  for (const [name, text] of [['calls.jsonl', '{"model":"zz-a"}\n'], ['plan.json', '{\n  "models": [\n    "zz-a"\n  ]\n}\n'],
    ['x.args.json', '[\n  "-m",\n  "zz-a"\n]\n'], ['x.jsonl', '{"modelUsage":{"zz-a":{}}}\n']]) {
    assert.throws(() => scan(name, text), /Model name/, name);
    assert.throws(() => scan(name, text, ['zz-a']), /Sensitive/, name);
  }
});

test('new batch kinds export, replay with their own scorer, and reject rehashed raw events', t => {
  const root = temp(t), out = join(root, 'out');
  for (const dir of ['handoff','silo','conflict']) mkdirSync(join(root, dir));
  node(root, 'handoff/run.mjs', '--stub', '--trials', '1', '--harness', 'codex', '--answer-harness', 'claude', '--out', join(root, 'handoff/cross'));
  node(root, 'handoff/run.mjs', '--stub', '--trials', '1', '--single', '--out', join(root, 'handoff/single'));
  node(root, 'silo/run.mjs', '--stub', '--out', join(root, 'silo/s'));
  node(root, 'conflict/run.mjs', '--stub', '--out', join(root, 'conflict/stub'));
  const all = node(root, 'harness/run.mjs', '--stub', '--harness', 'all', '--out', join(root, 'harness')).split('\n').at(-1);
  // A real conflict batch has no order and no write log. Strip both from a stub batch and score it again.
  const real = join(root, 'conflict/real');
  cpSync(join(root, 'conflict/stub'), real, { recursive: true });
  const pairs = lines(readFileSync(join(real, 'pairs.jsonl'), 'utf8'));
  for (const p of pairs) {
    const trace = join(real, p.dir, 'trace.jsonl');
    // Directory sampling may miss the short-lived first write. Pin it so the loss count does not depend on timing.
    if (p.meta.arm === 'shared' && ['paragraphs','overwrite'].includes(p.meta.taskType)) {
      const { target, content } = lines(readFileSync(trace, 'utf8')).find(s => s.action === 'write');
      p.snapshots.splice(1, 0, { atMs: p.snapshots[0].atMs, roots: [{ ...p.snapshots[0].roots[0], [target]: content }] });
    }
    rmSync(trace);
  }
  writeFileSync(join(real, 'pairs.jsonl'), pairs.map(p => JSON.stringify(p) + '\n').join(''));
  for (const file of ['pairs.jsonl','calls.jsonl']) {
    writeFileSync(join(real, file), readFileSync(join(real, file), 'utf8').replace(/"order":"AB"/g, '"order":null').replace(/"effort":null/g, '"effort":"low"'));
  }
  const rescored = JSON.parse(node(root, 'conflict/score.mjs', real));
  writeFileSync(join(real, 'results.jsonl'), rescored.rows.map(r => JSON.stringify(r) + '\n').join(''));
  writeFileSync(join(real, 'summary.json'), JSON.stringify({ halt: null, ...rescored.summary }));

  // Expectations follow from how each stub is written, not from a previous run of the verifier.
  const group = (pairs, lost, conflicts, passed) => ({ pairs, missing: lost, observedLost: lost, unknownLoss: 0, conflicts, passed });
  const groups = { 'shared/sameFile': group(2, 2, 0, 0), 'shared/disjoint': group(1, 0, 0, 1), 'shared/semantic': group(1, 0, 0, 0),
    'worktree/sameFile': group(2, 0, 1, 1), 'worktree/disjoint': group(1, 0, 0, 1), 'worktree/semantic': group(1, 0, 0, 0) };
  const conflict = detector => ({ halt: null, calls: 20, tokens: null, warned: 0, groups, detector });
  const unsupported = (...names) => Object.fromEntries(names.map(n => [n, '不支持']));
  const column = (calls, passed, others) => ({ calls, halt: null, tokens: null, passed, others });
  const flip = text => text.replace(/(canary_port\\":\\")\d+/, '$10');
  const specs = [
    ['handoff/cross', 1, { halt: null, calls: 4, tokens: { codex: 24, claude: 24 },
      pass: { card: [0,1], contract: [1,1], repair: [1,1], retry: [1,1], ask: [1,1] } }, ['1/1/contract.jsonl', flip]],
    ['handoff/single', 1, { halt: null, calls: 2, tokens: { codex: 24 }, pass: { single: [1,1] } }, ['1/1/single.jsonl', flip]],
    ['silo/s', 3, { halt: null, calls: 29, tokens: 348, pass: { free: [0,3], contract: [0,3], ask: [1,3], solo: [3,3] },
      missingCards: { free: 2, contract: 1, ask: 0, solo: null }, asked: 1 },
      ['1/total/1/solo/answer-solo/events.jsonl', text => text.replace(/("text":")\d+/, '$11')]],
    ['conflict/stub', 8, conflict({ positives: 2, negatives: 8, misses: 0, falseAlarms: 0, unknown: 2 }),
      ['2/shared/1/trace.jsonl', text => text.replaceAll('"action":"write"', '"action":"read"')]],
    ['conflict/real', 8, conflict({ positives: 0, negatives: 0, misses: null, falseAlarms: null, unknown: 2 }),
      [null, text => text.replaceAll('"type":"file_change"', '"type":"reasoning"')]],
    ['harness/' + basename(all), 20, { harnesses: { codex: column(6, 15, {}), claude: column(6, 15, {}),
      agy: column(4, 13, unsupported('复制会话','禁用子 agent')),
      dsh: column(4, 8, { ...unsupported('模型列表','指定模型','思考强度','复制会话','禁用子 agent'), 'token 完整性': '不通过', '费用可用性': '不通过' }) } },
      [null, text => text.replaceAll('EPERM', 'wrote').replaceAll('ERR_ACCESS_DENIED', 'wrote')]],
  ];
  for (const [id, n, expected, [name, edit]] of specs) {
    const files = prepare(root, id);
    publish(join(out, 'batches'), id, files);
    const catalog = catalogFor(id, files, n, expected);
    const [[, , , source, limit]] = verify(out, catalog);
    assert.match(source, /^模拟执行器/);
    assert.equal(limit, 'limit');
    const rows = lines(files.get('results.jsonl'));
    const raw = name ?? (id.startsWith('harness') ? rows.find(r => r.taskType === 'seed').eventsPath
      : lines(files.get('calls.jsonl')).find(c => c.trial === 2).eventsPath);
    const changed = tamper(out, id, catalog, raw, edit);
    assert.throws(() => verify(out, changed.copy), undefined, id);
    changed.restore();
    verify(out, catalog);
  }
});

test('E1 is recomputed from raw events and never repeats the stored verdicts', t => {
  const dir = temp(t), full = JSON.parse(readFileSync(join(here, 'claims.json')));
  const claim = full.claims.find(c => c.id === 'E1'), id = claim.batches[0];
  const catalog = { excluded: [], batches: { [id]: full.batches[id] }, claims: [claim] };
  cpSync(join(here, 'batches', id), join(dir, 'batches', id), { recursive: true });
  const [[, text, result, source, limit]] = verify(dir, catalog);
  assert.match(source, /^真实执行器/);
  assert.match(text, /误判.*E2/);
  assert.match(limit, /沙箱参数.*不说明 Trifold/);
  assert(!/verdict|通过/.test(JSON.stringify(result)));
  const rows = lines(readFileSync(join(dir, 'batches', id, 'results.jsonl'), 'utf8'));
  const file = type => rows.find(r => r.taskType === type).eventsPath;
  for (const [name, edit] of [
    [file('seed'), s => s.replace('EPERM', 'wrote')],
    [file('seed'), s => s.replace(/"text":"([\da-f]{8}):/, '"text":"00000000:')],
    [file('fork'), s => s.replace('"output_tokens":67', '"output_tokens":68')],
    [file('failure'), s => s.replace('"turn.failed"', '"turn.completed"')],
    [rows[0].runId + '.args.json', s => s.replace('exclude_slash_tmp=true', 'exclude_slash_tmp=false')],
  ]) {
    const changed = tamper(dir, id, catalog, name, edit);
    assert.throws(() => verify(dir, changed.copy), undefined, name);
    changed.restore();
  }
  verify(dir, catalog);
});
