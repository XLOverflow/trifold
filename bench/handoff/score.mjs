import { createHash } from 'node:crypto';

// Trials 311+ are hard: long IDs push the handoff line close to the 400-character card limit, plus decoys.
// Trials 321-324 also lose one value on purpose, either from the card or from the first answer.
export const defects = {
  321: ['card', 'stuck_lock_id'], 322: ['card', 'workaround_flag'],
  323: ['answer', 'replica_lag_peak_ms'], 324: ['answer', 'first_timeout_at'],
};
export function workload(trial) {
  const hard = trial >= 311, size = hard ? 40 : 6;
  const h = (name, n = 6) => createHash('sha256').update(`handoff-v1:${trial}:${name}`).digest('hex').slice(0, n);
  const num = (name, lo, hi) => lo + parseInt(h(name, 8), 16) % (hi - lo);
  const t = (s) => `0${3 + Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  const start = num('start', 1200, 2400);
  const facts = {
    bad_deploy_id: 'dep-' + h('bad', size), pool_max_before: String(num('before', 260, 399)), pool_max_after: String(num('after', 101, 125)),
    first_timeout_at: t(start), stuck_lock_id: 'lk-' + h('lock', size), replica_lag_peak_ms: String(num('lag', 4000, 9000)),
    workaround_flag: 'ff-' + h('flag', 4) + '-readonly-cart' + (hard ? '-checkout-fallback-for-primary-pool-exhaustion' : ''), canary_port: String(num('port', 20000, 40000)),
  };
  const log = [];
  for (let i = 0; i < 70; i++) {
    const s = start - 700 + i * 23;
    if (i === 12) log.push([start - 431, `INFO  deploy ${facts.bad_deploy_id} service=checkout ${hard ? 'env=prod ' : ''}status=live`]);
    if (i === 20) log.push([start - 240, `INFO  advisory lock ${facts.stuck_lock_id} acquired by worker-7`]);
    if (i % 9 === 4) {
      const id = 'lk-' + h('other' + i, size);
      log.push([s, `INFO  advisory lock ${id} acquired by worker-${i % 6}`], [s + 4, `INFO  advisory lock ${id} released`]);
    }
    log.push([s, s < start ? `INFO  GET /cart 200 ${20 + i}ms req=${h('r' + i, 8)}` :
      i % 3 ? `ERROR pool timeout after 5000ms waiting=${i * 3} req=${h('r' + i, 8)}` : `WARN  replica lag ${1000 + i * 37}ms`]);
  }
  log.push([start, `ERROR pool timeout after 5000ms waiting=41 req=${h('first', 8)}`],
    [start + 400, `WARN  replica lag ${facts.replica_lag_peak_ms}ms`], [start + 520, `INFO  flag ${facts.workaround_flag} enabled by on-call`]);
  const decoy = 'dep-' + h('decoy', size), slow = 'lk-' + h('slow', size);
  if (hard) log.push([start - 500, `INFO  deploy ${decoy} service=checkout env=staging status=live`],
    [start - 260, `INFO  advisory lock ${slow} acquired by worker-7`], [start + 610, `INFO  advisory lock ${slow} released`],
    [start - 300, `INFO  flag ff-${h('cron', 4)}-readonly-cart-nightly-maintenance enabled by cron`],
    [start - 90, 'WARN  payment gateway timeout after 5000ms, retried']);
  log.sort((a, b) => a[0] - b[0]);
  return { facts, files: {
    'checkout.log': log.map(([s, line]) => t(s) + ' ' + line).join('\n') + '\n',
    'deploys.md': ['# Deploys today', `- dep-${h('d1', size)} search: synonyms update`,
      ...(hard ? [`- ${decoy} checkout: "tidy config", db.pool.max ${num('b2', 260, 399)} -> ${num('a2', 101, 125)}, log level info`] : []),
      `- ${facts.bad_deploy_id} checkout: "tidy config", db.pool.max ${facts.pool_max_before} -> ${facts.pool_max_after}, log level info`,
      `- dep-${h('d2', size)} checkout: copy change on the receipt page (after the incident)`, ''].join('\n'),
    'hosts.yaml': ['checkout:', `  primary: { host: co-1, port: ${num('p1', 20000, 40000)} }`,
      `  canary: { host: co-9, port: ${facts.canary_port} }`,
      ...(hard ? [`  retired_canary: { host: co-4, port: ${num('p3', 20000, 40000)} }`] : []), 'search:', `  primary: { host: se-1, port: ${num('p2', 20000, 40000)} }`, ''].join('\n'),
  } };
}

// Score semantic values independently of the contract's stricter wire format.
const normal = value => String(value).trim().replace(/(\d),(?=\d{3})/g, '$1').replace(/\s*ms$/, '');
export function score(trial, text) {
  const { facts } = workload(trial);
  let answer;
  try { answer = JSON.parse(text); } catch { answer = null; }
  const wrongKeys = Object.keys(facts).filter(key => {
    const value = answer?.[key];
    return !['string', 'number'].includes(typeof value) || normal(value) !== facts[key];
  });
  return { pass: wrongKeys.length === 0, wrongKeys };
}

import { inspect, keys, unfence } from './check.mjs';
export function grade(text, facts) {
  const {issues,problems,valid}=inspect(text);
  let answer;
  try { answer=JSON.parse(unfence(text)); } catch {}
  const wrong = Object.keys(valid).filter(k=>valid[k]!==facts[k]);
  const loose=keys.every(k=>['string','number'].includes(typeof answer?.[k]) && normal(answer[k])===facts[k]);
  return { issues,problems,valid,wrong,loose,strict:!issues.length&&!wrong.length,silent:!issues.length&&!!wrong.length };
}
export function cardValues(card) {
  const values={};
  for (const k of keys) {
    const found=[...card.matchAll(new RegExp('(?:^|\\s)'+k+'=([^\\s]+)','g'))];
    if (found.length===1) values[k]=found[0][1];
  }
  return inspect(JSON.stringify(values)).valid;
}
export function compare(a,b) {
  const fields=Object.fromEntries(keys.map(k=>[k,!a[k]||!b[k]?'unknown':a[k]===b[k]?'same':'different']));
  const states=Object.values(fields);
  return {fields, verdict:states.includes('different')?'alarm':states.includes('unknown')?'unknown':'same'};
}
export function origin(full,card,grade,facts,free) {
  const values=cardValues(card);
  return Object.fromEntries(keys.map(k=>{
    const v=facts[k], received=grade.valid[k];
    const has=s=>s.includes(v);
    const state=received===v?'correct':!has(full)&&free?'absent':has(full)&&!has(card)?'truncated':
      free ? 'unknown' : values[k]===v ? (received?'readerWrong':'readerMissing') :
      received && values[k]===received?'copiedWrong':!has(full)?'absent':'unknown';
    return [k,{full:has(full),card:has(card),state}];
  }));
}
