import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
