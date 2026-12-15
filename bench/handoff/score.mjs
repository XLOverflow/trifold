import { createHash } from 'node:crypto';
export function workload(trial) {
  const h = (name, n = 6) => createHash('sha256').update(`handoff-v1:${trial}:${name}`).digest('hex').slice(0, n);
  const num = (name, lo, hi) => lo + parseInt(h(name, 8), 16) % (hi - lo);
  const t = (s) => `0${3 + Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  const start = num('start', 1200, 2400);
  const facts = {
    bad_deploy_id: 'dep-' + h('bad'), pool_max_before: String(num('before', 260, 399)), pool_max_after: String(num('after', 101, 125)),
    first_timeout_at: t(start), stuck_lock_id: 'lk-' + h('lock'), replica_lag_peak_ms: String(num('lag', 4000, 9000)),
    workaround_flag: 'ff-' + h('flag', 4) + '-readonly-cart', canary_port: String(num('port', 20000, 40000)),
  };
  const log = [];
  for (let i = 0; i < 70; i++) {
    const s = start - 700 + i * 23;
    if (i === 12) log.push([start - 431, `INFO  deploy ${facts.bad_deploy_id} service=checkout status=live`]);
    if (i === 20) log.push([start - 240, `INFO  advisory lock ${facts.stuck_lock_id} acquired by worker-7`]);
    if (i % 9 === 4) {
      const id = 'lk-' + h('other' + i);
      log.push([s, `INFO  advisory lock ${id} acquired by worker-${i % 6}`], [s + 4, `INFO  advisory lock ${id} released`]);
    }
    log.push([s, s < start ? `INFO  GET /cart 200 ${20 + i}ms req=${h('r' + i, 8)}` :
      i % 3 ? `ERROR pool timeout after 5000ms waiting=${i * 3} req=${h('r' + i, 8)}` : `WARN  replica lag ${1000 + i * 37}ms`]);
  }
  log.push([start, `ERROR pool timeout after 5000ms waiting=41 req=${h('first', 8)}`],
    [start + 400, `WARN  replica lag ${facts.replica_lag_peak_ms}ms`], [start + 520, `INFO  flag ${facts.workaround_flag} enabled by on-call`]);
  log.sort((a, b) => a[0] - b[0]);
  return { facts, files: {
    'checkout.log': log.map(([s, line]) => t(s) + ' ' + line).join('\n') + '\n',
    'deploys.md': ['# Deploys today', `- dep-${h('d1')} search: synonyms update`,
      `- ${facts.bad_deploy_id} checkout: "tidy config", db.pool.max ${facts.pool_max_before} -> ${facts.pool_max_after}, log level info`,
      `- dep-${h('d2')} checkout: copy change on the receipt page (after the incident)`, ''].join('\n'),
    'hosts.yaml': ['checkout:', `  primary: { host: co-1, port: ${num('p1', 20000, 40000)} }`,
      `  canary: { host: co-9, port: ${facts.canary_port} }`, 'search:', `  primary: { host: se-1, port: ${num('p2', 20000, 40000)} }`, ''].join('\n'),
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
