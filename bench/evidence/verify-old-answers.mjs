// node bench/evidence/verify-old-answers.mjs [解压 raw-events.tar.gz 的目录]
// 每个末答 runId 一行。shouldBlock 只判 1.3 的空项和格式，cut 独立标记 1.2。
// 早期 text 是 remediation.json 写入原文，正式批次直接读 calls[0].summary。
import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { hash, problem, solve } from '../handoff/problem.mjs';
import { grade, score } from '../handoff/score.mjs';
import { keys } from '../handoff/check.mjs';

const root = resolve(import.meta.dirname, '../..');
const read = file => readFileSync(resolve(root, file), 'utf8');
const lines = text => text.trimEnd().split('\n');
const frozen = read('bench/evidence/old-answers.jsonl');
assert.equal(hash(frozen), '210c2fd89d43420d1808848602e94ea922334056f50145e680a4fe969251dd28', '冻结名单发生变化');
const expected = lines(frozen).map(JSON.parse);
const inputs = new Map(expected.map(r => [r.runId, r]));
const rows = [];

// 旧事件文件名不是 runId。按整文件 SHA-256 定位，核对时间和三项计数，绝不执行归档命令。
function verifyEvent(events, r, text) {
  const usage = JSON.parse(events.findLast(e => e.kind === 'usage').text);
  assert.deepEqual([usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens],
    [r.outputTokens, r.cachedInputTokens, r.cacheWriteTokens], r.runId);
  const writes = [];
  for (const e of events) {
    if (e.kind !== 'tool_call' || !e.text.includes('remediation.json')) continue;
    const { content, command } = JSON.parse(e.text);
    const echo = command?.match(/^echo '(\{.*\})' > remediation\.json/);
    const raw = content ?? command?.match(/<<'(EOF|E)'\n([\s\S]+?\n)\1(?:\n|$)/)?.[2] ?? (echo && echo[1] + '\n');
    if (!raw) continue;
    const elapsed = Date.parse(e.timestamp) - Date.parse(r.startedAt);
    assert(elapsed >= 0 && elapsed <= r.durationMs, r.runId);
    writes.push(raw);
  }
  assert.deepEqual(writes, [text], r.runId);
}

const archive = new Map();
if (process.argv[2]) {
  for (const file of globSync('**/runs/*/events.jsonl', { cwd: process.argv[2] })) {
    const data = readFileSync(resolve(process.argv[2], file), 'utf8');
    archive.set(hash(data), data);
  }
}

// 早期报告统计第 101 题起的末答，排除第 1 题试跑、调查和状态更新。
for (const source of globSync('reference/old-results/**/*.jsonl', { cwd: root }).sort()) {
  for (const [i, line] of lines(read(source)).entries()) {
    const r = JSON.parse(line);
    if (r.trial === 1 || r.arm.endsWith('seed') || r.arm === 'neutral') continue;
    const { runId, trial, arm } = r;
    const { text, eventSha256 } = inputs.get(runId);
    if (process.argv[2]) {
      assert(archive.has(eventSha256), '缺少原始事件 ' + runId);
      verifyEvent(lines(archive.get(eventSha256)).map(JSON.parse), r, text);
    }
    const answer = JSON.parse(text);
    const missing = keys.filter(k => answer[k] === null);
    const { pass, wrongKeys } = score(trial, text);
    assert.equal(r.status, 'done');
    assert.equal(pass, r.pass, runId);
    assert.deepEqual(missing, r.missingKeys, runId);
    const wrong = wrongKeys.filter(k => !missing.includes(k));
    assert.deepEqual(wrong, r.wrongKeys, runId);
    rows.push({ batch: 'early', source, line: i + 1, runId, trial, arm, sha256: hash(text),
      shouldBlock: !!missing.length, reason: missing.length ? 'null' : 'correct', issues: missing, wrong,
      scoreSha256: hash(line), eventSha256, text });
  }
}

const dir = 'bench/evidence/batches/formal/late/';
const manifest = read(dir + 'manifest.json');
assert.equal(hash(manifest), JSON.parse(read('bench/evidence/claims.json')).batches['formal/late'].manifestSha256);
const { files } = JSON.parse(manifest);
function load(file) {
  const data = read(dir + file);
  assert.equal(hash(data), files[file], file);
  return JSON.parse(data);
}
for (const a of load('index.json').attempts) {
  if (a.phase !== 'formal') continue;
  const { facts } = solve(problem(a.phase, a.level, a.trial).files);
  const source = step => a.key + '/' + step + '.json';
  for (const step of a.steps.filter(s => s.endsWith('-final'))) {
    const [c] = load(source(step)).calls;
    if (!c) continue; // 依赖失败等原因跳过的步骤没有末答。
    assert(c.status === 'done' && c.runStatus === 'done');
    assert.equal(c.events.findLast(e => e.kind === 'message').text, c.summary);
    const g = grade(c.summary, facts);
    const reason = g.strict ? 'correct' : g.silent ? 'wrong-value' : g.problems.null ? 'null' : 'format';
    const row = { batch: 'formal', source: dir + source(step), runId: c.runId, trial: a.trial, arm: step,
      sha256: hash(c.summary), shouldBlock: !!g.issues.length, reason, issues: g.issues, wrong: g.wrong };
    rows.push(row);

    // 报告附录 B 仅归因有清单的 P/Q。已追问的字段另查补答，不归到原卡。
    if (g.strict || !['P', 'Q'].includes(c.group)) continue;
    const seedFile = source(step.replace(/-final$/, '-seed'));
    const [seed] = load(seedFile).calls;
    const prefix = 'upstream | ' + seed.pointId + ' | Investigate | ';
    const card = c.stdin.split('\n').find(line => line.startsWith(prefix)).slice(prefix.length);
    const full = seed.summary.replace(/\s+/g, ' ').trim();
    if (!card.endsWith('…') || !full.startsWith(card.slice(0, -1))) continue;
    const ask = c.group === 'P' ? [] : load(source(step.replace(/-final$/, '-draft'))).calls[0].message.ask;
    const fields = keys.filter(k => g.valid[k] !== facts[k] && !ask.some(q => q.field === k)
      && full.includes(facts[k]) && !card.includes(facts[k]));
    if (fields.length) row.cut = { source: dir + seedFile, runId: seed.runId, sha256: hash(seed.summary),
      cardSha256: hash(card), fields };
  }
}

// 426 中档调查全文含已脱敏的路径，另存本地原文哈希。末答均未发生替换。
const local = existsSync(resolve(root, 'runs/formal/late/index.json'));
for (const row of rows.filter(r => r.batch === 'formal')) {
  for (const item of [row, row.cut].filter(Boolean)) {
    if (local) {
      const rawSource = item.source.replace('bench/evidence/batches/', 'runs/').replace(/\.json$/, '.step.json');
      const [raw] = JSON.parse(read(rawSource)).calls;
      assert.equal(raw.runId, item.runId);
      const rawSha256 = hash(raw.summary);
      if (rawSha256 !== item.sha256) Object.assign(item, { rawSource, rawSha256 });
    } else if (item === row.cut && inputs.get(row.runId).cut?.rawSha256) {
      const { rawSource, rawSha256 } = inputs.get(row.runId).cut;
      Object.assign(item, { rawSource, rawSha256 });
    }
  }
}
assert.equal(new Set(rows.map(r => r.runId)).size, rows.length);
const cuts = rows.filter(r => r.cut);
const counts = Object.fromEntries(Array.from(Map.groupBy(rows, r => r.batch + '/' + r.reason), ([k, v]) => [k, v.length]));
assert.equal(rows.length, expected.length);
for (const [i, row] of rows.entries()) assert.deepEqual(row, expected[i], row.runId);
assert.deepEqual(counts, { 'early/null': 121, 'early/correct': 137, 'formal/null': 60,
  'formal/format': 6, 'formal/correct': 364, 'formal/wrong-value': 1 });
assert.equal(cuts.length, 5);
assert.equal(cuts.filter(r => r.shouldBlock).length, 4);
console.log(counts, 'cut', cuts.map(r => [r.trial, r.arm, r.cut.fields]));
console.log(rows.length, 'unique runs verified;', process.argv[2] ? 'archive verified' : 'using frozen early answers');
console.log(local ? 'local formal originals verified' : 'using published formal evidence only');
