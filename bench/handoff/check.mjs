// No imports, trial ID, graph, environment or reference values. Stdin is the candidate only.
const fields = {
  bad_deploy_id: /^dep-[a-f0-9]{6}(?:[a-f0-9]{34})?$/,
  pool_max_before: /^\d+$/,
  pool_max_after: /^\d+$/,
  first_timeout_at: /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/,
  stuck_lock_id: /^lk-[a-f0-9]{6}(?:[a-f0-9]{34})?$/,
  replica_lag_peak_ms: /^\d+$/,
  workaround_flag: /^ff-[\w-]+$/,
  canary_port: /^\d+$/,
};

export function check(text) {
  let answer;
  try { answer = JSON.parse(text); } catch { /* Invalid JSON supplies no usable fields. */ }
  const issues = Object.keys(fields).filter(key =>
    // Claude writes numbers unquoted, Codex quotes them. Both are valid answers.
    !['string', 'number'].includes(typeof answer?.[key]) || !fields[key].test(answer[key]));
  if (answer && Object.keys(answer).some(key => !Object.hasOwn(fields, key))) issues.push('unexpected keys');
  return issues;
}

// v2 accepts a flat object only. JSON.parse discards duplicate keys, including escaped aliases.
export const keys = Object.keys(fields);
// One code fence around the whole answer is a formatting habit, not lost information.
export const unfence = text => text.trim().match(/^```(?:json)?\n([^`]*)\n```$/)?.[1] ?? text;
export function inspect(text) {
  text = unfence(text);
  let data;
  try { data = JSON.parse(text); } catch {}
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return { issues: ['unparsed'], problems: { unparsed: 1 }, valid: {} };
  const seen = new Set(), problems = {}, issues = [], valid = {};
  const mark = (problem, key = problem) => {
    problems[problem] = (problems[problem] ?? 0) + 1;
    issues.push(key);
  };
  let depth = 0;
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const s = m[0];
    if (s[0] !== '"') { depth += '[{'.includes(s) ? 1 : -1; continue; }
    if (depth !== 1 || !/^\s*:/.test(text.slice(m.index + s.length))) continue;
    const k = JSON.parse(s);
    if (seen.has(k)) mark('duplicate');
    seen.add(k);
    if (!keys.includes(k)) mark('extra');
  }
  for (const k of keys) {
    const v = data[k];
    if (!Object.hasOwn(data, k)) mark('missing', k);
    else if (v === null) mark('null', k);
    else if (!(typeof v === 'string' || (Number.isSafeInteger(v) && v >= 0)) ||
        !fields[k].test(v) || (k==='workaround_flag' && !/^ff-[a-f0-9]{16}-fallback$/.test(v)) || (k.endsWith('_id') && !/-[a-f0-9]{40}$/.test(v))) mark('format', k);
    else valid[k] = String(v);
  }
  return { issues: [...new Set(issues)], problems, valid };
}

if (import.meta.main) {
  let text = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;
  process.stdout.write(JSON.stringify(check(text)));
}

