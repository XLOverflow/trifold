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

if (import.meta.main) {
  let text = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;
  process.stdout.write(JSON.stringify(check(text)));
}
