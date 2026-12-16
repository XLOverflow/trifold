import { appendFileSync } from 'node:fs';

const metrics = ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'costUsd', 'durationMs'];
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const positive = value => Number.isSafeInteger(value) && value > 0;

function validate(row) {
  function check(valid, field) {
    if (!valid) throw new TypeError(`Invalid record field: ${field}`);
  }
  check(row && typeof row === 'object' && !Array.isArray(row), 'row');
  for (const key of ['benchmark', 'arm', 'taskType', 'harness', 'strategy']) check(nonempty(row[key]), key);
  for (const key of ['model', 'effort', 'harnessVersion', 'error']) {
    check(row[key] === null || nonempty(row[key]), key);
  }
  const { trial, repeat, pass, status, commit, startedAt, endedAt } = row;
  check(positive(trial) && (trial <= 299 || (trial >= 301 && trial <= 303) || (trial >= 311 && trial <= 324) || (trial >= 401 && trial <= 466) || (trial>=501 && trial<=548 && ['formal','conflict'].includes(row.phase))), 'trial');
  check(positive(repeat), 'repeat');
  if (row.phase) {
    if (row.phase==='debug') check(trial>=251 && trial<=262 && row.level===3,'debug');
    check(['debug','screen','confirm','formal','conflict'].includes(row.phase),'phase');
    check([1,2,3].includes(row.level),'level');
    check(nonempty(row.tier) && nonempty(row.source) && nonempty(row.group),'configuration');
    check(Array.isArray(row.runIds) && row.runIds.length && row.runIds.every(nonempty) && new Set(row.runIds).size===row.runIds.length,'runIds');
  }
  check(typeof pass === 'boolean', 'pass');
  check(pass || nonempty(row.error), 'error');
  check(['pending', 'running', 'needs_human', 'done', 'stale', 'failed'].includes(status), 'status');
  check(nonempty(commit) && /^[a-f0-9]{7,40}$/i.test(commit), 'commit');
  for (const key of ['promptPath', 'eventsPath']) {
    const path = row[key];
    check(nonempty(path) && !path.startsWith('/') && !path.includes('\\') && !path.split('/').includes('..'), key);
  }
  for (const key of metrics) {
    const n = row[key];
    check(n === null || (Number.isFinite(n) && n >= 0 && (!key.endsWith('Tokens') || Number.isSafeInteger(n))), key);
  }
  for (const key of ['startedAt', 'endedAt']) {
    const time = row[key];
    check(nonempty(time) && Number.isFinite(Date.parse(time)) && new Date(time).toISOString() === time, key);
  }
  check(endedAt >= startedAt, 'endedAt');
}

export function appendRecord(file, row) {
  validate(row);
  appendFileSync(file, JSON.stringify(row) + '\n');
}

export function summarize(rows, k = 3) {
  if (!positive(k)) throw new TypeError('k must be a positive integer');
  const groups = Map.groupBy(rows, row => {
    validate(row);
    return JSON.stringify([row.benchmark, row.arm, row.phase, row.level, row.source, row.tier, row.group]);
  });
  return Array.from(groups.values(), group => {
    const { benchmark, arm } = group[0];
    const cases = new Map();
    const usage = Object.fromEntries(metrics.map(key => [key, { total: null, measured: 0 }]));
    let passed = 0;
    for (const row of group) {
      const id = JSON.stringify([row.taskType, row.trial]);
      if (!cases.has(id)) cases.set(id, new Map());
      const attempts = cases.get(id);
      if (attempts.has(row.repeat)) throw new Error(`Duplicate repeat ${row.repeat} for ${benchmark}/${arm}/${id}`);
      attempts.set(row.repeat, row.pass);
      if (row.pass) passed++;
      for (const key of metrics) {
        if (row[key] === null) continue;
        usage[key].total = (usage[key].total ?? 0) + row[key];
        usage[key].measured++;
      }
    }
    // Only complete 1..k series qualify, regardless of append order.
    let eligible = 0, allPassed = 0;
    for (const attempts of cases.values()) {
      if (attempts.size < k) continue;
      const series = Array.from({ length: k }, (_, i) => attempts.get(i + 1));
      if (series.includes(undefined)) continue;
      eligible++;
      if (series.every(Boolean)) allPassed++;
    }
    return {
      benchmark, arm, ...(group[0].phase ? Object.fromEntries(['phase','level','source','tier','group'].map(k=>[k,group[0][k]])) : {}), runs: group.length, passed, passRate: passed / group.length,
      k, eligible, allPassed, passAllRate: eligible ? allPassed / eligible : null, usage,
    };
  });
}

if (import.meta.main) {
  const { test } = await import('node:test');
  const { default: assert } = await import('node:assert/strict');
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const row = {
    benchmark: 'handoff', trial: 301, arm: 'card', repeat: 1, taskType: 'incident',
    pass: true, status: 'done', error: null, commit: 'abcdef0', harness: 'stub',
    harnessVersion: '1', model: null, effort: null, strategy: 'fresh',
    promptPath: '301/card/1/prompt.txt', eventsPath: '301/card/1/events.jsonl',
    inputTokens: 12, cachedInputTokens: 0, cacheWriteTokens: null, outputTokens: 2,
    costUsd: null, durationMs: 100, startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:00.100Z',
  };
  const failed = { ...row, repeat: 2, pass: false, error: 'missing field', inputTokens: null };

  test('append one line per run, reject invalid records before writing', t => {
    const dir = mkdtempSync(join(tmpdir(), 'bench-record-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'results.jsonl');
    appendRecord(file, row);
    for (const patch of [
      { trial: 300 }, { repeat: 0 }, { pass: false }, { status: undefined }, { costUsd: undefined },
      { durationMs: -1 }, { inputTokens: 1.5 }, { costUsd: NaN }, { eventsPath: '../outside' },
      { endedAt: 'invalid' }, { startedAt: '2027-01-01T00:00:00.000Z' },
    ]) assert.throws(() => appendRecord(file, { ...row, ...patch }), TypeError);
    appendRecord(file, failed);
    assert.equal(readFileSync(file, 'utf8'), [row, failed].map(r => JSON.stringify(r) + '\n').join(''));
  });

  test('formal reserve range and shared run identity', () => {
    const base={...row,trial:466,phase:'formal',source:'weak',tier:'strong',level:1,group:'K',runIds:['seed','answer']};
    assert.equal(summarize([base,{...base,tier:'weak'}]).length,2);
    assert.equal(summarize([{...base,trial:548}]).length,1);
    assert.equal(summarize([{...base,phase:'debug',trial:251,level:3}]).length,1);
    assert.throws(()=>summarize([{...base,phase:'debug',trial:263,level:3}]));
    assert.throws(()=>summarize([{...base,trial:549}]));
    assert.throws(()=>summarize([{...base,trial:467}]));
    assert.throws(()=>summarize([{...base,runIds:['seed','seed']}]));
  });

  test('score independently of status, separate arms and count only complete series', () => {
    const [card, other] = summarize([
      failed, row, { ...row, trial: 302 }, { ...row, trial: 302, repeat: 2 },
      { ...row, trial: 303 }, { ...row, trial: 303, repeat: 3 }, { ...row, arm: 'other' },
    ], 2);
    assert.equal(card.passRate, 5 / 6);
    assert.equal(card.eligible, 2);
    assert.equal(card.passAllRate, 1 / 2);
    assert.equal(other.passAllRate, null);
    assert.deepEqual(card.usage.inputTokens, { total: 60, measured: 5 });
    assert.deepEqual(card.usage.cachedInputTokens, { total: 0, measured: 6 });
    assert.deepEqual(card.usage.costUsd, { total: null, measured: 0 });
    assert.throws(() => summarize([row, row]), /Duplicate/);
    assert.throws(() => summarize([row], 0), TypeError);
  });
}
