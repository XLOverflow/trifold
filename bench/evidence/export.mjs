// Export sanitized benchmark batches with node bench/evidence/export.mjs --all or benchmark/batch.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { summarize } from '../record.mjs';

export const here = import.meta.dirname;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const lines = text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const pretty = value => JSON.stringify(value, null, 2) + '\n';
const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const uuid = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;
const mail = /[\w.+%-]+@[\w.-]+/gi;
const path = /(?<![\w./])(?:~?\/(?:Users|home|private|var|tmp|opt|usr|bin|etc|root|Volumes|Applications|Library|mnt|srv|workspace|data|System|\.codex|\.claude)\/|[a-z]:[\\/]|~\/|(?:[.\w-]+\/)*sessions\/)[^\s"'\x60,;:<>]+/gi;
const identity = /(?:\b(user(?:name|[_-]?id)?|login|account(?:[_-]?id)?|email)|(账号|用户名))\s*[:=：]\s*["']?[\w@.+%\p{L}-]+/giu;
const privateKey = /^(?:user(?:name|[_-]?id)?|login|account(?:[_-]?id)?|email|账号|用户名|(?:native)?session[_-]?(?:path|file(?:[_-]?path)?))$/i;
const secret = /\0|-----BEGIN [\w ]*PRIVATE KEY|\b(?:bearer|basic)\s+[\w+./=-]{6,}|(?:api[_-]?key|password|passwd|authorization|cookie|secret|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|\btoken)\\?["']?\s*[:=]|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{12,}|github_pat_\w+|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|:\/\/[^/\s]+:[^/\s]+@/i;
const username = userInfo().username;
const localUser = new RegExp('(?<![\\w-])' + RegExp.escape(username) + '(?![\\w-])', 'g');

function checkSecrets(text) {
  if (secret.test(text)) throw Error('Sensitive credential or binary data, export stopped');
}

// Decode JSON before inspecting strings, including escaped separators and Unicode.
export function redact(text, models = [], key = '') {
  checkSecrets(text);
  if (privateKey.test(key)) return '<PRIVATE>';
  for (const [i, model] of models.entries()) text = text.replaceAll(model, i ? '<MODEL-' + (i + 1) + '>' : '<MODEL>');
  return text.replace(/(Workspace cwd: )[^\n\\]+/g, '$1<PATH>').replace(mail, '<EMAIL>')
    .replace(path, '<PATH>').replace(identity, '$1$2=<PRIVATE>')
    .replace(/(logged in as|signed in as)\s+[\w@.+%-]+/gi, '$1 <USER>')
    .replace(uuid, id => '<ID-' + sha256(id).slice(0, 16) + '>');
}

function format(file, text, transform) {
  checkSecrets(text);
  const visit = (key, value) => {
    checkSecrets(key + '=');
    return typeof value === 'string' ? transform(value, key)
      : value !== null && privateKey.test(key) ? '<PRIVATE>' : value;
  };
  const parse = line => JSON.parse(line, visit);
  if (file.endsWith('.jsonl')) return jsonl(text.trim().split('\n').filter(Boolean).map(parse));
  if (file.endsWith('.json')) return pretty(parse(text));
  return transform(text);
}

export function scan(file, text, models = []) {
  checkSecrets(text);
  if (redact(text, models) !== text || /\brollout-[^\s"]+\.jsonl|(?:^|["'\s])\/(?:[^\s/"']+\/)+[^\s"']+/i.test(text))
    throw Error('Sensitive text in ' + file);
  const normalized = format(file, text, (value, key) => redact(value, models, key));
  if (normalized !== text) throw Error('Noncanonical or sensitive data in ' + file);
}

export function keyParts(id) {
  assert.match(id, /^(handoff|harness|fault|conflict)\/[A-Za-z0-9][A-Za-z0-9_-]*$/);
  return id.split('/');
}

function command(rows) {
  const { benchmark, harness, effort, arm, timeoutMs, order, stub, simulated } = rows[0];
  const run = 'node bench/' + benchmark + '/run.mjs ';
  if (benchmark === 'fault') {
    assert.match(arm, /^(main|pr21)$/);
    assert(Number.isSafeInteger(timeoutMs));
    return run + '--stub --subject subjects/' + arm + ' --timeout-ms ' + timeoutMs;
  }
  if (benchmark === 'conflict') {
    if (order === null) {
      assert.match(effort, /^(low|medium|high|xhigh|max)$/);
      return run + '--real --model "${BENCH_CODEX_MODEL:?}" --config-dir "${BENCH_CODEX_DIR:?}" '
        + '--max-tokens "${BENCH_MAX_TOKENS:?}" --effort ' + effort + ' --repeats ' + Math.max(...rows.map(r => r.repeat));
    }
    assert.match(order, /^(AB|BA)$/);
    const repeats = Math.max(...rows.map(r => r.repeat));
    return run + '--stub --order ' + order + (repeats > 1 ? ' --repeats ' + repeats : '');
  }
  if (benchmark === 'harness') {
    assert.match(harness, /^(codex(-stub)?|claude|agy|dsh)$/);
    if (simulated) return run + (arm === 'bad-stub' ? '--bad-stub' : '--stub') + (harness === 'codex-stub' ? '' : ' --harness ' + harness);
    if (arm === 'live') {
      const prefix = 'BENCH_' + harness.toUpperCase();
      const level = rows[0].requestedEffort;
      if (level != null) assert.match(level, /^(low|medium|high|xhigh|max)$/);
      return run + '--live --harness ' + harness + ' --model "${' + prefix + '_MODEL:?}" --bin "${' + prefix
        + '_BIN:?}" --config-dir "${' + prefix + '_DIR:?}" --max-tokens "${BENCH_MAX_TOKENS:?}"' + (level ? ' --effort ' + level : '');
    }
    assert.match(effort, /^(low|medium|high|xhigh|max)$/);
    return '[ "${BENCH_MAX_CALLS:?}" -ge 6 ] && ' + run + '--live --model "${BENCH_CODEX_MODEL:?}" --effort ' + effort;
  }
  assert.match(effort, /^(low|medium|high|xhigh|max)$/);
  assert.match(harness, /^(codex|claude)$/);
  const trials = new Set(rows.map(r => r.trial));
  const first = Math.min(...trials), repeats = Math.max(...rows.map(r => r.repeat));
  assert.equal(Math.max(...trials) - first + 1, trials.size);
  const prefix = 'BENCH_' + harness.toUpperCase();
  const limit = harness === 'codex' ? '--max-tokens "${BENCH_MAX_TOKENS:?}"' : '--max-usd "${BENCH_MAX_USD:?}"';
  const opts = stub ? '--stub' : '--real --model "${' + prefix + '_MODEL:?}" --config-dir "${' + prefix + '_DIR:?}" ' + limit;
  const planned = (first >= 321 && first <= 324 ? 6 : 9) * trials.size * repeats;
  return 'echo "最多 ' + planned + ' 次调用" && ' + run + opts + ' --harness ' + harness + ' --effort ' + effort
    + ' --first ' + first + ' --trials ' + trials.size + ' --repeats ' + repeats;
}

export function metadata(id, files, repositoryCommit) {
  const [benchmark, batch] = keyParts(id);
  if (repositoryCommit !== null) assert.match(repositoryCommit, /^[0-9a-f]{7,40}$/);
  const results = lines(files.get('results.jsonl'));
  summarize(results);
  const rows = files.has('calls.jsonl') ? lines(files.get('calls.jsonl')) : results;
  const { commit, harness, harnessVersion, model, effort } = rows[0];
  for (const row of [...rows, ...results]) {
    assert.deepEqual([row.benchmark, row.commit, row.harness, row.harnessVersion], [benchmark, commit, harness, harnessVersion]);
    assert(files.has(row.promptPath) && files.has(row.eventsPath), 'Missing prompt or events');
  }
  return { benchmark, batch, repositoryCommit, subject: benchmark === 'fault' ? rows[0].arm : 'main',
    subjectCommit: commit, harness, harnessVersion, model, effort, rerun: command(results),
    startedAt: rows.map(r => r.startedAt).sort()[0], endedAt: rows.map(r => r.endedAt).sort().at(-1),
    sha256: Object.fromEntries([...files].map(([name, text]) => [name, sha256(text)])) };
}

export function prepare(root, id, repositoryCommit = null) {
  const [benchmark] = keyParts(id);
  const source = join(realpathSync(root), id);
  const files = new Map();
  function read(name) {
    const file = join(source, name);
    assert(realpathSync(file) === file && lstatSync(file).isFile(), 'Symlink or non-file in evidence');
    const text = readFileSync(file, 'utf8');
    checkSecrets(text);
    return text;
  }
  const results = lines(read('results.jsonl'));
  summarize(results);
  if (benchmark === 'conflict') assert(results.every(r => ['shared','worktree'].includes(r.arm)));
  const models = [...new Set(results.flatMap(r => [r.model, r.requestedModel]))]
    .filter(m => m && m !== 'default' && !/^invalid-[\da-f-]{36}$/.test(m)).sort((a,b) => b.length - a.length);
  function add(name, text = read(name)) {
    const clean = format(name, text, (s, key) => {
      const clean = redact(s, models, key);
      return ['root','user','admin','runner','node'].includes(username) ? clean : clean.replace(localUser, '<USER>');
    });
    scan(name, clean, models);
    files.set(name, clean);
  }
  if (benchmark === 'handoff') {
    const calls = lines(read('calls.jsonl'));
    const byRun = new Map();
    for (const c of calls) {
      assert.match(c.runId, /^r_[\da-f]+$/);
      assert(!byRun.has(c.runId));
      assert.match(c.eventsPath, /^data\/runs\/[\da-f-]+\/events\.jsonl$/);
      assert.match(c.promptPath, /^\d+\/\d+\/(?:plain-seed|contract-seed|card|fork|contract|repair|retry|ask-source|ask)\.txt$/);
      add('events/' + c.runId + '.jsonl', read(c.eventsPath));
      c.eventsPath = 'events/' + c.runId + '.jsonl';
      add(c.promptPath);
      if (c.step === 'contract' && c.defect === 'answer') {
        c.promptPath = dirname(c.promptPath) + '/contract-injected.txt';
        add(c.promptPath);
      }
      if (c.step === 'contract' && c.defect === 'card') add(dirname(c.promptPath) + '/card-original.txt');
      byRun.set(c.runId, c);
    }
    for (const r of results) {
      const { eventsPath, promptPath } = byRun.get(r.runId);
      Object.assign(r, { eventsPath, promptPath });
    }
    add('calls.jsonl', jsonl(calls));
    add('summary.json');
  } else if (benchmark === 'fault') {
    add('summary.json');
    for (const r of results) {
      assert.match(r.taskType, /^[a-z]+$/);
      const dir = r.taskType + '/';
      for (const file of ['graph.json','events.jsonl','work/calls.jsonl','work/input.json']) add(dir + file);
      for (const log of ['work/late.log','work/children.log']) if (existsSync(join(source, dir, log))) add(dir + log);
    }
  } else if (benchmark === 'harness') {
    add('report.json');
    for (const r of results) {
      assert.match(r.runId, /^r_[\da-f]+$/);
      for (const suffix of ['.txt','.jsonl']) add(r.runId + suffix);
      for (const suffix of ['.args.json','.run.json','.stderr']) {
        if (existsSync(join(source, r.runId + suffix))) add(r.runId + suffix);
      }
    }
  } else {
    if (existsSync(join(source, 'pairs.jsonl'))) {
      for (const file of ['calls.jsonl','pairs.jsonl','summary.json','plan.json']) add(file);
      for (const call of lines(files.get('calls.jsonl'))) {
        assert.match(call.pointId, /^p_[a-f0-9]+$/);
        assert(results.some(r => r.trial === call.trial && r.arm === call.arm && r.repeat === call.repeat));
        const base = [call.trial, call.arm, call.repeat, call.pointId].join('/');
        for (const suffix of ['.txt','.jsonl','.json','.stderr']) add(base + suffix);
      }
    }
    for (const r of results) {
      const dir = [r.trial, r.arm, r.repeat].join('/') + '/';
      const final = ['paragraphs','overwrite','serial'].includes(r.taskType) ? ['pools.json'] : ['A.json','B.json'];
      for (const file of ['events.json','prompts.json']) add(dir + file);
      if (r.order) add(dir + 'trace.jsonl');
      // Conflict markers make pools.json invalid JSON. Preserve the exact file text, including both sides.
      add(dir + 'final.json', pretty(Object.fromEntries(final.map(f => [f, read(dir + f)]))));
    }
  }
  add('results.jsonl', jsonl(results));
  const manifest = pretty(metadata(id, files, repositoryCommit));
  scan('manifest.json', manifest, models);
  files.set('manifest.json', manifest);
  return files;
}

export function readBundle(dir) {
  assert.equal(realpathSync(dir), dir, 'Unexpected symlink');
  const files = new Map();
  for (const name of readdirSync(dir, { recursive: true })) {
    const file = join(dir, name), stat = lstatSync(file);
    if (stat.isDirectory()) continue;
    assert(stat.isFile(), 'Unexpected link or special file');
    const text = readFileSync(file, 'utf8');
    scan(name, text);
    files.set(name, text);
  }
  return files;
}

export function publish(root, id, files) {
  keyParts(id);
  const dest = join(root, id), parent = dirname(dest);
  mkdirSync(parent, { recursive: true });
  assert.equal(realpathSync(parent), parent);
  if (existsSync(dest)) {
    assert.deepEqual(readBundle(dest), files, 'Batch differs, refusing to overwrite');
    return;
  }
  const temp = mkdtempSync(join(parent, '.stage-'));
  try {
    for (const [name, text] of files) {
      const file = join(temp, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text, { flag: 'wx' });
    }
    assert.deepEqual(readBundle(temp), files, 'Read-back mismatch');
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    all: { type: 'boolean' }, commit: { type: 'string' },
  } });
  const catalog = JSON.parse(readFileSync(join(here, 'claims.json'), 'utf8'));
  assert(values.all ? !positionals.length && !values.commit : positionals.length, 'Use --all or benchmark/batch ... [--commit SHA]');
  const ids = values.all ? Object.keys(catalog.batches) : positionals;
  const prepared = ids.map(id => {
    assert(!catalog.excluded.some(entry => entry.batches.includes(id)), 'Excluded batch');
    const commit = values.commit ?? catalog.batches[id]?.repositoryCommit ?? null;
    const files = prepare(resolve(here, '../../runs'), id, commit);
    if (catalog.batches[id]) assert.equal(sha256(files.get('manifest.json')), catalog.batches[id].manifestSha256,
      id + ' differs from the published baseline');
    return [id, files];
  });
  for (const [id, files] of prepared) {
    publish(join(here, 'batches'), id, files);
    console.log(id, sha256(files.get('manifest.json')));
  }
}
