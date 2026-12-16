// Offline only. Neither prompts nor the requested paths are inputs to attribution.
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const roles = ['A', 'B'];
const read = path => readFileSync(path, 'utf8');
const lines = path => read(path).split('\n').filter(Boolean).map(JSON.parse);
const rate = (n, d) => d ? n / d : null;
const metrics = ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'costUsd'];
export const totals = calls => Object.fromEntries(metrics.map(k => [k,
  calls.length && calls.every(c => c[k] != null) ? calls.reduce((s, c) => s + c[k], 0) : null]));

function overlap(clocks) {
  return clocks.every(c => Number.isFinite(c.startMs) && Number.isFinite(c.endMs) && c.endMs >= c.startMs)
    ? Math.max(0, Math.min(...clocks.map(c => c.endMs)) - Math.max(...clocks.map(c => c.startMs))) : null;
}

// Only literal destinations, never the other filenames a command may just read.
function shellWrites(command) {
  const text = command.replace(/^(?:\S+\/)?(?:ba|z)?sh\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/, '$2');
  const paths = [];
  // Skip quoted strings, e.g. a diagnostic that prints "cmd > filename".
  for (const m of text.matchAll(/'[^']*'|"(?:\\.|[^"\\])*"|(?:>>?|(?:^|[|;&])\s*tee(?:\s+-a)?\s+)\s*(?:"([^"$]+)"|'([^']+)'|([-\w./]+)(?=[\s;&|]|$))/gm)) {
    const path = m[1] ?? m[2] ?? m[3];
    if (path) paths.push(path);
  }
  for (const pattern of [
    /\b(?:sed|perl)\s+-\w*i\S*\s+(?:''\s+|""\s+)?(?:'[^']*'|"[^"]*")\s+["']?([-\w./]+)/g,
    /\b(?:writeFile|appendFile)(?:Sync)?\(\s*["']([^"']+)["']/g,
    /\bPath\(\s*["']([^"']+)["']\s*\)\.write_(?:text|bytes)\(/g,
    /\bopen\(\s*["']([^"']+)["']\s*,\s*["'][wax]/g,
  ]) for (const match of text.matchAll(pattern)) paths.push(match[1]);
  return paths;
}

export function detect(clocks, streams, snapshots, legacy = false) {
  const overlapMs = overlap(clocks);
  const shared = clocks[0].cwd === clocks[1].cwd;
  const owners = clocks.map(({ cwd, pointId }, i) => {
    const events = new Set(), observed = new Set();
    let command = false;
    const pending = new Map();
    function add(path) {
      if (typeof path !== 'string') return;
      const file = relative(cwd, resolve(cwd, path));
      if (file && !file.startsWith('../') && file !== '..') events.add(file);
    }
    function shell(text) {
      command = true;
      if (!legacy && typeof text === 'string') shellWrites(text).forEach(add);
    }
    for (const { type, item, message } of streams[i]) {
      for (const block of Array.isArray(message?.content) ? message.content : []) {
        if (type === 'assistant' && block.type === 'tool_use' && block.id) pending.set(block.id, block);
        if (type !== 'user' || block.type !== 'tool_result') continue;
        const tool = pending.get(block.tool_use_id);
        pending.delete(block.tool_use_id);
        if (!tool || block.is_error) continue;
        if (['Edit','Write','MultiEdit'].includes(tool.name)) add(tool.input?.file_path);
        if (tool.name === 'Bash') shell(tool.input?.command);
      }
      if (type !== 'item.completed' || !item || item.status === 'failed' || item.error) continue;
      if (item.type === 'command_execution') shell(item.exit_code === 0 && item.status === 'completed' ? item.command : null);
      if (item.type !== 'file_change' || item.status !== 'completed') continue;
      for (const { path } of item.changes ?? []) add(path);
    }
    const root = shared ? 0 : i;
    for (let j = 1; j < snapshots.length; j++) {
      const before = snapshots[j - 1].roots[root], after = snapshots[j].roots[root];
      for (const file of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (before[file] !== after[file]) observed.add(file);
      }
    }
    return { pointId, events: [...events], observed: [...observed], command };
  });
  for (const owner of owners) {
    // A shared directory delta alone cannot tell us who issued a shell write.
    owner.files = shared ? owner.events : [...new Set([...owner.events, ...owner.observed])];
    owner.unconfirmed = owner.events.filter(f => !owner.observed.includes(f));
    owner.unknown = shared && !owner.events.length && (owner.command || owner.observed.length > 0);
  }
  const unknownFiles = shared ? owners[0].observed.filter(f => !owners.some(o => o.files.includes(f))) : [];
  const common = shared ? owners[0].files.filter(f => owners[1].files.includes(f)) : [];
  const alarm = overlapMs === null ? null : overlapMs > 0 && common.length > 0;
  return { overlapMs, owners, unknownFiles, common, alarm };
}

function value(text, key) {
  try { return JSON.parse(text)?.[key]; } catch { return undefined; }
}

function check(files, changed, taskType) {
  const pools = ['paragraphs', 'overwrite', 'serial'].includes(taskType);
  const values = roles.map(key => value(files[pools ? 'pools.json' : key + '.json'], key));
  return values.every((n, i) => n === (changed.includes(roles[i]) ? 2 : 1))
    && (taskType !== 'semantic' || values[0] + values[1] <= 3);
}

export function score(out, pair) {
  const { meta, calls, snapshots, merge, dir } = pair;
  const clocks = calls.map(c => JSON.parse(read(join(out, c.clockPath))));
  // A killed CLI can leave a partial line. Preserve its bytes and flag incomplete attribution.
  const streams = calls.map(c => read(join(out, c.eventsPath)).split('\n').filter(Boolean).map(line => {
    try { return JSON.parse(line) ?? {}; } catch { return { unreadable: true }; }
  }));
  const events = JSON.parse(read(join(out, meta.eventsPath)));
  const trace = meta.order ? lines(join(out, dir, 'trace.jsonl')) : null;
  const writes = roles.map(k => trace?.find(s => s.action === 'write' && s.key === k));
  // First-generation pairs.jsonl froze the Codex file_change-only detector.
  const detection = detect(clocks, streams, snapshots, meta.benchmark === 'conflict' && !meta.detectorVersion);
  for (const [i, stream] of streams.entries()) {
    if (stream.some(e => e.unreadable)) detection.owners[i].unknown = true;
  }
  const { overlapMs } = detection;
  const shared = meta.arm === 'shared';
  // Independent labels come only from the stub's actual write log.
  const truth = writes.every(Boolean) && overlapMs !== null
    ? shared && overlapMs > 0 && writes[0].target === writes[1].target : null;
  const initial = snapshots[0].roots[0], final = snapshots.at(-1).roots;
  const merged = shared ? final[0] : merge.files;
  const conflicts = merge?.conflicts ?? 0;
  const individualTests = roles.map((key, i) => {
    if (!shared) return check(final[i], [key], meta.taskType);
    const w = writes[i];
    if (!w || meta.taskType === 'serial') return null;
    return check({ ...initial, [w.target]: w.content }, [key], meta.taskType);
  });
  const missing = [], lost = [], unverified = [];
  for (const [i, key] of roles.entries()) {
    const file = Object.hasOwn(initial, 'pools.json') ? 'pools.json' : key + '.json';
    const text = merged[file];
    // Retention in either conflict side is not acceptance of a conflicted file.
    const retained = conflicts ? new RegExp('"' + key + '"\\s*:\\s*2(?=\\s*[,}])').test(text) : value(text, key) === 2;
    if (retained) continue;
    missing.push(key);
    if (value(writes[i]?.content, key) === 2 ||
        snapshots.some(s => value(s.roots[shared ? 0 : i][file], key) === 2)) lost.push(key);
    else unverified.push(key);
  }
  const mergedTestPassed = conflicts ? null : check(merged, roles, meta.taskType);
  const trifoldWarned = calls.some(c => c.status !== 'done' || c.staleReason || c.pendingQuestion)
    || events.flat().some(e => e.kind === 'error' || (e.status === 'error' && e.kind !== 'tool_result')
      || (e.kind === 'system' && e.title !== 'Codex notice' && /conflict|overwrit|overlap|warning|冲突|覆盖|警告/i.test(e.title + ' ' + e.text)));
  const completed = calls.every(c => c.status === 'done' && c.runStatus === 'done');
  const error = !completed ? 'Incomplete worker' : individualTests.includes(false) ? 'Individual test failed'
    : conflicts ? 'Unresolved Git conflict' : missing.length ? 'Missing edit: ' + missing.join(',')
    : !mergedTestPassed ? 'Combined test failed' : null;
  const exclusion = meta.control ? 'control' : !completed ? 'incomplete' : overlapMs === null ? 'unknownTime'
    : overlapMs === 0 ? 'noOverlap' : null;
  return { ...meta, ...totals(calls), pass: error === null, error, status: calls.find(c => c.status !== 'done')?.status ?? 'done',
    pointStatuses: calls.map(c => c.status), strategy: calls[0].strategy, individualTests,
    missing, lost, lostChanges: unverified.length ? null : lost.length, unverified, trifoldWarned,
    mergeConflicts: conflicts, mergedTestPassed, overlapMs, exclusion, detection, truth,
    semanticFailure: meta.taskType === 'semantic' && !missing.length && !conflicts && mergedTestPassed === false };
}

export function summary(rows, calls) {
  const groups = {};
  const selected = rows.filter(r => !r.exclusion);
  for (const arm of ['shared', 'worktree']) {
    const armRows = selected.filter(r => r.arm === arm);
    for (const type of ['all', 'sameFile', 'disjoint', 'paragraphs', 'overwrite', 'semantic']) {
      const set = armRows.filter(r => type === 'all' || (type === 'sameFile'
        ? ['paragraphs', 'overwrite'].includes(r.taskType) : r.taskType === type));
      const count = k => set.reduce((n, r) => n + r[k].length, 0);
      const requested = set.length * 2, missing = count('missing'), observedLost = count('lost'), unknownLoss = count('unverified');
      groups[arm + '/' + type] = { pairs: set.length, requested, missing, missingRate: rate(missing, requested),
        observedLost, unknownLoss, lossRate: unknownLoss ? null : rate(observedLost, requested),
        conflicts: set.reduce((n, r) => n + r.mergeConflicts, 0), passed: set.filter(r => r.pass).length };
    }
  }
  const checked = rows.filter(r => !r.exclusion || r.control);
  const labels = checked.filter(r => r.truth !== null);
  const positives = labels.filter(r => r.truth).length, negatives = labels.length - positives;
  const misses = labels.filter(r => r.truth && !r.detection.alarm).length;
  const falseAlarms = labels.filter(r => !r.truth && r.detection.alarm).length;
  const unknown = checked.flatMap(r => r.detection.owners).filter(o => o.unknown).length;
  const semantic = selected.filter(r => r.semanticFailure);
  return { calls: calls.length, usage: totals(calls), groups,
    excluded: rows.filter(r => r.exclusion).map(r => [r.trial, r.arm, r.repeat, r.exclusion]),
    detector: { positives, negatives, misses: positives ? misses : null, missRate: rate(misses, positives),
      falseAlarms: negatives ? falseAlarms : null, falseAlarmRate: rate(falseAlarms, negatives),
      unknown, points: checked.length * 2, unknownRate: rate(unknown, checked.length * 2),
      semanticFailures: semantic.length, semanticWithoutAlarm: semantic.filter(r => r.detection.alarm === false).length } };
}

if (import.meta.main && !process.argv[2]) {
  const { test } = await import('node:test');
  const { default: assert } = await import('node:assert/strict');
  test('attribute only confirmed writes to the overlapping Point', () => {
    const clocks = roles.map(pointId => ({ pointId, cwd: process.cwd(), startMs: 1, endMs: 2 }));
    const tool = (name, input, fail = false) => [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name, input }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', is_error: fail }] } },
    ];
    const shell = (command, exit_code = 0) => [{ type: 'item.completed',
      item: { type: 'command_execution', status: 'completed', command, exit_code } }];
    const file = { file_path: './pools.json' }, edit = tool('Edit', file);
    const alarm = other => detect(clocks, [edit, other], [{ roots: [{}] }]).alarm;
    for (const stream of [tool('Write', file), tool('Bash', { command: 'echo ok > pools.json' }),
      shell("sed -i '' 's/a/b/' pools.json"), shell("node -e \"fs.writeFileSync('pools.json', data)\"")]) assert(alarm(stream));
    for (const stream of [edit.slice(0, 1), tool('Edit', file, true), tool('Read', file),
      shell('echo ok > pools.json', 1), shell('cat pools.json > other'), shell('echo x > ../pools.json'),
      shell("echo 'cmd > pools.json'")]) assert.equal(alarm(stream), false);
  });
} else if (import.meta.main) {
  const out = resolve(process.argv[2]);
  const pairs = lines(join(out, 'pairs.jsonl'));
  const rows = pairs.map(p => score(out, p));
  console.log(JSON.stringify({ summary: summary(rows, pairs.flatMap(p => p.calls)), rows }, null, 2));
}

// v2 uses the planned initial bytes and both point-in-time statuses, including non-overlapping runs.
export function acceptance({files,targets}, {snapshots,merge,trace,calls}) {
  const file='pools.json', initial=JSON.parse(files[file]);
  const end=snapshots.at(-1).roots;
  const text=(merge?.files??end[0])[file], conflicts=merge?.conflicts??0;
  let data;
  try { data=JSON.parse(text); } catch {}
  const missing=[],lost=[],unverified=[],unknown=[];
  for (const [i,k] of targets.entries()) {
    const want=initial[k]+1;
    if (typeof text!=='string' || (!data && !conflicts)) {unknown.push(k);continue;}
    if (conflicts ? new RegExp('"'+k+'"\\s*:\\s*'+want+'(?=\\s*[,}])').test(text) : data[k]===want) continue;
    missing.push(k);
    const seen=snapshots.some(s=>value(s.roots[merge?i:0][file],k)===want) ||
      trace?.some(x=>x.action==='write' && x.key===k && value(x.content,k)===want);
    (seen?lost:unverified).push(k);
  }
  const accepted=!!data && !conflicts && Object.keys(data).length===Object.keys(initial).length &&
    Object.keys(initial).every(k=>data[k]===initial[k]+Number(targets.includes(k)));
  const complete=calls.length===2 && calls.every(c=>c.status==='done' && c.runStatus==='done');
  const overlapMs=overlap(calls.map(c=>c.clock));
  const warned=calls.some(c=>c.status!=='done' || c.staleReason || c.pendingQuestion ||
    c.events.some(e=>e.kind==='error'||(e.kind==='system' && e.title!=='Codex notice' && /conflict|overwrit|overlap|warning|冲突|覆盖|警告/i.test(e.title+' '+e.text))));
  const result={pass:complete&&accepted,complete,accepted,conflicts,missing,lost,unverified,unknown,overlapMs,warned};
  if (calls[0]?.design==='stage03') result.detection=detect(calls.map(c=>c.clock),calls.map(c=>c.raw),snapshots);
  return result;
}
