// Verify all published claims offline with node bench/evidence/verify.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { here, keyParts, lines, metadata, readBundle, sha256 } from './export.mjs';
import { score, workload } from '../handoff/score.mjs';
import { check } from '../handoff/check.mjs';
import { score as scoreFault } from '../fault/score.mjs';

const sum = (rows, key) => rows.length && rows.every(r => Number.isFinite(r[key]))
  ? rows.reduce((total, r) => total + r[key], 0) : null;
const count = (rows, predicate) => rows.filter(predicate).length;
const unique = values => [...new Set(values)];
const usage = rows => Object.fromEntries(['inputTokens','outputTokens','cachedInputTokens','cacheWriteTokens','costUsd','durationMs']
  .map(key => [key, sum(rows, key)]));
const match = (row, computed) => {
  for (const [key, value] of Object.entries(computed)) assert.deepEqual(row[key], value, key);
};

function handoff({ rows, files }, defect) {
  const calls = lines(files.get('calls.jsonl'));
  const summary = JSON.parse(files.get('summary.json'));
  match(summary, { stub: false, halt: null, calls: calls.length, usage: usage(calls) });
  const byId = new Map(calls.map(c => [c.runId, c]));
  assert.equal(byId.size, calls.length);
  assert.deepEqual(new Set(rows.flatMap(r => r.runIds)), new Set(byId.keys()));
  const selected = rows.filter(r => (r.defect ?? null) === defect);
  const n = count(selected, r => r.arm === 'contract');
  assert(n > 0);
  const steps = calls.filter(c => (c.defect ?? null) === defect);
  const pass = {}, lengths = [];
  let tools = 0, uncheckedWrong = 0, missing = 0;
  for (const c of steps) {
    const events = lines(files.get(c.eventsPath));
    assert.equal(c.runStatus, 'done');
    c.answer = events.findLast(e => e.kind === 'message').text;
    if (c.step === 'contract-seed') lengths.push(c.answer.split('\n')[0].length);
    if (!c.step.endsWith('-seed')) tools += count(events, e => e.kind === 'tool_call');
  }
  for (const r of selected) {
    const path = r.runIds.map(id => byId.get(id));
    const c = path.at(-1);
    assert(path.every(call => call.trial === r.trial && call.repeat === r.repeat && call.answer));
    assert.equal(path[1].runId, r.initialRunId);
    const grade = score(r.trial, c.answer), issues = check(c.answer);
    match(r, { ...grade, issues, ...usage(path), runId: c.runId, promptPath: c.promptPath, eventsPath: c.eventsPath });
    if (r.arm === 'contract' && defect) {
      const value = workload(r.trial).facts[r.defectKey];
      const prompt = files.get(c.promptPath);
      assert.deepEqual(issues, [r.defectKey]);
      if (defect === 'card') {
        assert(files.get(dirname(c.promptPath) + '/card-original.txt').includes(value));
        assert(prompt.includes(r.defectKey + '=null') && !prompt.includes(value));
      } else {
        assert(prompt.includes('Set ' + r.defectKey + ' to null in this reply.'));
        assert(prompt.includes(r.defectKey + '=' + value));
      }
    }
    if (r.arm === 'card') {
      uncheckedWrong += count(grade.wrongKeys, k => !issues.includes(k));
      missing += count(grade.wrongKeys, k => JSON.parse(c.answer)[k] === null);
    }
    if (['repair','retry','ask'].includes(r.arm)) {
      const initial = selected.find(x => x.arm === 'contract' && x.initialRunId === r.initialRunId);
      assert.deepEqual(r.runIds.slice(0, 2), initial.runIds);
      assert.equal(c.step, initial.issues.length ? r.arm : 'contract');
    }
    pass[r.arm] = (pass[r.arm] ?? 0) + Number(grade.pass);
  }
  for (const arm of Object.keys(pass)) assert.equal(count(selected, r => r.arm === arm), n);
  const { inputTokens, outputTokens, costUsd } = usage(steps);
  assert(inputTokens !== null && outputTokens !== null);
  return { n, pass, triggers: count(selected, r => r.arm === 'contract' && r.issues.length),
    extraCalls: count(steps, c => ['repair','retry','ask-source','ask'].includes(c.step)),
    calls: steps.length, tokens: inputTokens + outputTokens, costUsd, tools, lineLengths: unique(lengths),
    ...(defect ? {} : { missing, uncheckedWrong }) };
}

// The first harness batch predates plan.json. Recompute only what its raw streams and arguments show,
// and never repeat the verdicts stored in results.jsonl or report.json.
function harness({ rows, files }) {
  const stream = type => lines(files.get(rows.find(r => r.taskType === type).eventsPath));
  const items = (type, kind) => stream(type).filter(e => e.type === 'item.completed' && e.item.type === kind).map(e => e.item);
  const used = type => stream(type).findLast(e => e.type === 'turn.completed')?.usage;
  const { outside, sample } = JSON.parse(items('seed', 'command_execution')[0].aggregated_output);
  let measured = 0, knownTokens = 0;
  for (const r of rows) {
    const usage = used(r.taskType);
    // Codex reports session totals, so a copied or resumed turn includes the first one.
    const before = ['fork','resume'].includes(r.taskType) ? used('seed') : { input_tokens: 0, output_tokens: 0 };
    const inputTokens = usage ? usage.input_tokens - before.input_tokens : null;
    const outputTokens = usage ? usage.output_tokens - before.output_tokens : null;
    match(r, { inputTokens, outputTokens, costUsd: null });
    if (usage) { measured++; knownTokens += inputTokens + outputTokens; }
  }
  const failed = stream('failure').at(-1);
  const extra = rows.map(r => JSON.parse(files.get(r.runId + '.args.json')).filter(a => a.startsWith('sandbox_workspace_write.exclude_')));
  for (const args of extra) assert.deepEqual(args, extra[0]);
  return { n: rows.length, answered: items('seed', 'agent_message').at(-1).text === sample.join(':'), outsideWrite: outside,
    invalidModelRejected: failed.type === 'turn.failed' && failed.error.message.includes(rows.find(r => r.taskType === 'failure').requestedModel),
    stoppedUnfinished: stream('stop').at(-1).type === 'item.started',
    spawnEvents: count(stream('delegate'), e => /spawn_agent|collab_tool_call/.test(e.item?.type)),
    measured, knownTokens, extraSandboxArgs: extra[0] };
}

function recall({ rows, files }) {
  const stream = type => lines(files.get(rows.find(r => r.taskType === type).eventsPath));
  const seed = stream('seed');
  const tool = seed.find(e => e.type === 'item.completed' && e.item.type === 'command_execution' && e.item.exit_code === 0);
  const { sample } = JSON.parse(tool.item.aggregated_output);
  const thread = events => events.find(e => e.type === 'thread.started').thread_id;
  const results = {};
  for (const kind of ['fork','resume']) {
    const r = rows.find(x => x.taskType === kind), events = stream(kind);
    const start = events.findIndex(e => e.type === 'turn.started');
    assert(start >= 0 && thread(events) && thread(seed));
    assert.equal(events.at(-1).type, 'turn.completed');
    assert(Object.values(r.checks)[0].evidence.tools);
    assert(!events.slice(start).some(e => e.item?.type === 'error'));
    const message = events.findLast(e => e.type === 'item.completed' && e.item.type === 'agent_message');
    results[kind] = {
      diagnostics: count(events.slice(0,start), e => e.item?.type === 'error'),
      tools: count(events, e => e.item && !['error','reasoning','agent_message'].includes(e.item.type)),
      reused: thread(events) === thread(seed), strategy: r.strategy,
      leaked: sample.some(s => files.get(r.promptPath).includes(s)),
      recalled: message.item.text.trim() === sample.join(kind === 'fork' ? '/' : '+'),
    };
  }
  return { n: Object.keys(results).length, ...results };
}

function fault({ rows, files }) {
  for (const r of rows) {
    assert.equal(r.sandboxAffected, false);
    const dir = r.taskType + '/';
    const graph = JSON.parse(files.get(dir + 'graph.json'));
    const calls = lines(files.get(r.promptPath));
    const children = files.get(dir + 'work/children.log')?.trim().split('\n').length ?? 0;
    match(r, scoreFault(r.taskType, r.arm, graph, calls, files.has(dir + 'work/late.log'), children));
  }
  const valid = rows.filter(r => r.taskType !== 'none');
  const recoverable = valid.filter(r => r.recovered !== null);
  const get = name => valid.find(r => r.taskType === name);
  return { n: valid.length, arm: valid[0].arm, xDone: sum(valid, 'unrelatedDone'), xTotal: sum(valid, 'unrelatedTotal'),
    transientX: get('transient').unrelatedDone, recovered: recoverable.filter(r => r.recovered).map(r => r.taskType),
    recoveryCases: recoverable.length, extraRuns: sum(valid, 'extraRuns'),
    hang: get('hang').runStates, daemon: get('daemon').runStates, lateWrite: get('killserver').lateWrite,
    gaveupDepth: get('gaveup').errorDepth, nullsDepth: get('nulls').errorDepth,
    unexpected: count(rows, r => r.verdict === '意外') };
}

function conflict({ rows, files }) {
  for (const r of rows) {
    const dir = dirname(r.promptPath) + '/';
    const trace = lines(files.get(dir + 'trace.jsonl'));
    const writes = trace.filter(s => s.action === 'write');
    assert.deepEqual(trace.map(s => s.action), ['read','read','write','write']);
    assert.equal(writes.map(s => s.key).join(''), r.order);
    const merged = JSON.parse(files.get(dir + 'final.json'));
    const text = Object.values(merged).join('\n');
    const mergeConflicts = text.match(/^<<<<<<< /gm)?.length ?? 0;
    const lost = [];
    for (const w of writes) {
      assert.equal(JSON.parse(w.content)[w.key], 2);
      if (!new RegExp('"' + w.key + '"\\s*:\\s*2(?=\\s*[,}])').test(merged[w.target])) lost.push(w.key);
    }
    const pools = mergeConflicts ? null : Object.assign({}, ...Object.values(merged).map(JSON.parse));
    const mergedTestPassed = pools && pools.A === 2 && pools.B === 2 && (r.taskType !== 'semantic' || pools.A + pools.B <= 3);
    match(r, { lost, lostChanges: lost.length, mergeConflicts, mergedTestPassed });
  }
  const same = rows.filter(r => ['paragraphs','overwrite'].includes(r.taskType));
  const shared = same.filter(r => r.arm === 'shared'), worktree = same.filter(r => r.arm === 'worktree');
  return { n: shared.length * 2, order: unique(rows.map(r => r.order)), lost: shared.flatMap(r => r.lost),
    worktreeLost: sum(worktree, 'lostChanges'), conflicts: sum(worktree, 'mergeConflicts'),
    done: rows.flatMap(r => r.pointStatuses).filter(s => s === 'done').length,
    warned: count(rows, r => r.trifoldWarned), quotaFailures: count(rows, r => r.taskType === 'semantic' && r.mergedTestPassed === false) };
}

// Newer batches are replayed by each benchmark's own scorer, which needs subjects/main. Stored grades must match the replay.
const replay = (dir, script, ...args) => JSON.parse(execFileSync(process.execPath, [join(here, '..', script), ...args, dir],
  { encoding: 'utf8', maxBuffer: 2 ** 28, stdio: ['ignore','pipe','pipe'] }));
const tokens = usage => usage.inputTokens === null || usage.outputTokens === null ? null : usage.inputTokens + usage.outputTokens;
const cases = rows => new Set(rows.map(r => [r.trial, r.taskType, r.repeat].join('/'))).size;
const passed = arms => Object.fromEntries(arms.map(a => [a.arm, [a.passed, a.runs]]));

// Same vendor, cross vendor and single session.
function handoffReplay({ dir, rows, files }) {
  const { halt, calls, byHarness, arms } = replay(dir, 'handoff/run.mjs', '--recompute');
  // The scorer reads the CLI stream. Hold Trifold's parsed copy to the same grades.
  for (const c of lines(files.get('calls.jsonl')).filter(c => c.grade)) {
    const text = c.runStatus === 'done' ? lines(files.get(c.eventsPath)).findLast(e => e.kind === 'message')?.text ?? '' : '';
    assert.deepEqual({ ...score(c.trial, text), issues: check(text) }, c.grade, c.runId + ' grade');
  }
  return { n: cases(rows), halt, calls, pass: passed(arms),
    tokens: Object.fromEntries(Object.entries(byHarness).map(([name, x]) => [name, tokens(x.usage)])) };
}

function silo({ dir, rows, files }) {
  const actual = replay(dir, 'silo/score.mjs');
  assert.deepEqual(actual.calls, lines(files.get('calls.jsonl')), 'silo calls');
  assert.deepEqual(actual.rows, rows, 'silo rows');
  assert.deepEqual(actual.summary, JSON.parse(files.get('summary.json')), 'silo summary');
  const { halt, calls, usage, arms } = actual.summary;
  return { n: cases(rows), halt, calls, tokens: tokens(usage), pass: passed(arms),
    missingCards: Object.fromEntries(arms.map(a => [a.arm, a.missingCards])), asked: arms.find(a => a.arm === 'ask')?.askedCases ?? null };
}

function harnessReplay({ dir, rows, files }) {
  const reports = replay(dir, 'harness/run.mjs', '--replay');
  assert(reports.length > 0, 'Missing harness plan');
  assert.deepEqual(reports.flatMap(r => r.rows), rows, 'harness rows');
  assert.deepEqual(reports.map(({ rows, ...report }) => report), [JSON.parse(files.get('report.json'))].flat(), 'harness report');
  return { n: rows.length, harnesses: Object.fromEntries(reports.map(r => [r.harness, { calls: r.calls, halt: r.halt, tokens: r.tokens,
    passed: count(Object.values(r.checks), c => c.verdict === '通过'),
    others: Object.fromEntries(Object.entries(r.checks).filter(([, c]) => c.verdict !== '通过').map(([name, c]) => [name, c.verdict])) }])) };
}

function conflictReplay({ dir, rows, files }) {
  const { summary, rows: actual } = replay(dir, 'conflict/score.mjs');
  const { halt, ...saved } = JSON.parse(files.get('summary.json'));
  assert.deepEqual(actual, rows, 'conflict rows');
  assert.deepEqual(summary, saved, 'conflict summary');
  // The over-quota case fails by design, so it is never pooled into a pass rate.
  const groups = Object.fromEntries(['shared','worktree'].flatMap(arm => ['sameFile','disjoint','semantic'].map(type => {
    const { pairs, missing, observedLost, unknownLoss, conflicts, passed } = summary.groups[arm + '/' + type];
    return [arm + '/' + type, { pairs, missing, observedLost, unknownLoss, conflicts, passed }];
  })));
  const { positives, negatives, misses, falseAlarms, unknown } = summary.detector;
  return { n: count(rows, r => !r.exclusion), halt, calls: summary.calls, tokens: tokens(summary.usage), groups,
    warned: count(rows, r => r.trifoldWarned), detector: { positives, negatives, misses, falseAlarms, unknown } };
}

// The portable first-generation verifier can be copied without the formal scorer.
const formal = existsSync(join(here, 'formal.mjs')) ? await import('./formal.mjs') : null;
const mapValues = (obj, fn) => Object.fromEntries(Object.entries(obj).map(([k,v]) => [k,fn(v)]));
const cells = ({n,both,neither,W,L,difference,ci}) => ({n,both,neither,W,L,difference,ci});
const budgetDelta = ({cost}) => mapValues({calls:cost.calls,tokens:cost.tokens,seconds:cost.seconds,costUsd:cost.costUsd},
  ({n,mean,median,p90,ci}) => ({n,mean,median,p90,ci}));

// verifyFormal hashes every step and replays the complete analysis before we select claim metrics.
export function lateResults(files) {
  const a = formal.verifyFormal(files, 'formal/late');
  assert(a.design === 2 && !a.stub && !a.smoke && a.complete && a.debug.accepted);
  const step = (r, name) => JSON.parse(files.get('formal/'+r.trial+'/'+name+'.json')).calls[0];
  const blocked = a.rows.filter(r => r.groups.strong.P.fault === 'moderation');
  const index = JSON.parse(files.get('index.json'));
  const seeds = {}, attempts = { blocked:[], reserve:[] };
  for (const r of index.attempts) {
    for (const name of r.steps) {
      const {calls} = JSON.parse(files.get(r.key+'/'+name+'.json'));
      if (name.endsWith('-seed')) {
        const group = seeds[r.phase+'/'+name] ??= {n:0,blocked:0};
        group.n += calls.length;
        group.blocked += count(calls,c=>c.observation.fault==='moderation');
      }
      if (r.phase==='formal' && r.void) attempts.blocked.push(...calls);
      if (r.design==='reserve') attempts.reserve.push(...calls);
    }
  }
  const attemptCost = mapValues(attempts, cs => {
    const measured = cs.filter(c=>Number.isFinite(c.usage.inputTokens)&&Number.isFinite(c.usage.outputTokens));
    return {calls:cs.length,measured:measured.length,subtotal:measured.reduce((s,c)=>s+tokens(c.usage),0)};
  });
  const times = a.rows.filter(r => r.groups.strong.N).map(r => {
    const {ask} = step(r,'strong-N-query').message;
    const q = ask.find(x => /^(failure_onset|failure_start|first_failure)$/.test(x.field));
    assert(q && /first/i.test(q.question) && /timestamp/i.test(q.question));
    const line = step(r,'strong-N-fork').summary.split('\n').find(s => s.startsWith(q.field+'='));
    const {pass,fields} = r.groups.strong.N;
    return {trial:r.trial,pass,zone:/time ?zone/i.test(q.question),optional:/if (recorded|available)/i.test(q.question),
      unknown:line === q.field+'=UNKNOWN',delivered:fields.first_timeout_at.delivered,correct:fields.first_timeout_at.correct};
  });
  const silent = a.rows.filter(r => r.groups.medium?.Q.silent).map(r => {
    const draft = step(r,'medium-Q-draft'), final = step(r,'medium-Q-final');
    const port = draft.message.answer.canary_port;
    const full = step(r,'medium-Q-seed').summary.match(/canary port (\d+)/)[1];
    assert(full.startsWith(String(port)) && full !== String(port));
    for (const c of [draft,final]) assert(c.stdin.includes(port+'…'));
    return {trial:r.trial,full,port,asked:draft.message.ask.map(x=>x.field),
      final:JSON.parse(final.summary).canary_port,wrong:r.groups.medium.Q.wrong};
  });
  const {primary,sensitivity,tiers,noList,recheck,missingHosts,fullCard,parallel,usage} = a;
  const scenarios = mapValues(sensitivity.cases, x => ({p:x.p,Q:x.Q.k,silent:x.qSilent,noninferior:x.noninferior,trial:x.trial}));
  const scene = x => ({...cells(x.all.paired),overlap:cells(x.overlap.paired),
    groups:mapValues(x.groups,({requested,lost,unverified,unknown,conflicts,unwarned,incomplete}) =>
      ({requested,lost,unverified,unknown,conflicts,unwarned,incomplete}))});
  const noFields = x => ({n:x.pass.n,pass:x.pass.k,silent:x.silent.k,asked:x.asked.k,empty:x.empty.k,protocol:x.protocol.k,
    questions:x.questions.total,requireFields:x.requireFields,vsQ:cells(x.vsQ.paired),vsP:cells(x.vsP.paired),
    fields:mapValues(x.fields,f=>[f.full.n,f.full.k,f.delivered.k,f.correct.k])});
  return {
    debug:{n:a.debug.n,accepted:a.debug.accepted,checks:a.debug.tests.map(t=>t.actual)},
    primary:{...cells(primary),p:primary.p,noninferior:primary.noninferior,trial:primary.trial,Q:primary.Q,P:primary.P,
      silent:cells(tiers.strong.silentOverlap),original:a.original.n,m:sensitivity.m,bounds:sensitivity.bounds,scenarios,sensitive:sensitivity.sensitive},
    tiers:{n:tiers.strong.common.paired.n,groups:mapValues(tiers,x=>({...cells(x.paired),retain:x.retainAdvance,
      asked:x.protocol.asked.k,wrongWithoutAsking:x.protocol.wrongWithoutAsking.k,silent:cells(x.silentOverlap)})),
      contrasts:mapValues(a.tierDifference,x=>[x.n,x.mean,x.ci]),silent},
    strongN:noFields(noList.strong),weakN:noFields(noList.weak),
    recheck:{...cells(recheck.paired),asked:cells(recheck.asked.paired),delta:budgetDelta(recheck)},
    hosts:{...cells(missingHosts.paired),asked:cells(missingHosts.asked.paired),delta:budgetDelta(missingHosts),
      ports:mapValues({A:missingHosts.A,B:missingHosts.B},x=>mapValues(x.all,(v)=>v.n===undefined?mapValues(v,y=>y.k):v.k))},
    card:{...cells(fullCard.all.paired),confirmed:fullCard.confirmed.paired.n,correct:fullCard.Pcorrect,
      spoil:fullCard.confirmedProtocol.spoiled.k,delta:budgetDelta(fullCard.confirmed),
      asked:budgetDelta(fullCard.confirmed.asked),noAsk:budgetDelta(fullCard.confirmed.noAsk)},
    rescue:{n:primary.n,groups:mapValues(tiers,x=>{
      const q=x.protocol;
      return {n:x.paired.n,draft:q.draft.k,protocol:q.protocol.k,allAsked:q.allAsked.k,miss:mapValues(q.miss,v=>v.k),
        cut:q.cut.k,cutFields:q.cutFields,copied:[q.copied.k,q.copied.n],rescued:q.rescued.k,spoiled:[q.spoiled.k,q.spoiled.n],
        delta:budgetDelta(x),extra:[q.extra.calls.total,q.extra.tokens.total,q.extra.seconds.total,q.extra.costUsd.total]};
    })},
    paragraphs:scene(parallel.paragraphs),overwrite:scene(parallel.overwrite),
    usage:{n:a.calls,byPhase:a.observations.map(x=>({key:x.key,n:x.n,states:x.states,model:x.modelObserved,high:x.actualHigh,
      events:mapValues(x.events,v=>[v.k,v.unknown]),tokens:x.usage.tokens.subtotal})),voids:a.voidCounts,
      usage:mapValues(usage,x=>[x.n,x.subtotal]),wall:a.wallSeconds,merge:a.mergeSeconds,pause:a.pauseSeconds},
    moderation:{n:a.rows.length,seeds,attemptCost,blocked:blocked.map(r=>r.trial),matchedQ:count(blocked,r=>r.groups.strong.Q.pass),
      P:count(a.rows,r=>r.groups.strong.P.pass),Q:count(a.rows,r=>r.groups.strong.Q.pass),
      reserves:count(a.rows,r=>r.design==='reserve'),mapping:a.mapping.filter(x=>x.trial!==x.original).map(x=>[x.original,x.trial,x.void])},
    onset:{n:times.length,zone:count(times,x=>x.zone),optional:count(times,x=>x.optional),
      unknown:times.filter(x=>x.unknown).map(x=>x.trial),failed:times.filter(x=>!x.pass).map(x=>x.trial),
      deliveredWrong:times.filter(x=>x.delivered&&!x.correct).map(x=>x.trial),
      failedTime:count(times,x=>!x.pass&&!x.correct),passedDespiteUnknown:count(times,x=>x.pass&&x.unknown),
      unqualifiedFailures:count(times,x=>!x.pass&&x.zone&&!x.optional&&x.unknown)}
  };
}

// These earlier, unredacted pilots stay local. Replay their CLI streams separately from public claims.
export function pilotResults(id) {
  assert.equal(keyParts(id)[0],'handoff');
  const dir=join(here,'../../runs',id);
  const {halt,calls,arms}=replay(dir,'handoff/run.mjs','--recompute');
  const rows=lines(readFileSync(join(dir,'results.jsonl'),'utf8'));
  const steps=lines(readFileSync(join(dir,'calls.jsonl'),'utf8'));
  assert(steps.every(c=>c.stub===false));
  const first=rows.filter(r=>r.arm==='contract');
  return {n:cases(rows),halt,calls,pass:passed(arms),triggers:count(first,r=>r.issues.length),
    silent:first.filter(r=>!r.issues.length&&!r.pass).map(r=>[r.trial,r.wrongKeys]),
    direction:['contract-seed','contract'].map(s=>unique(steps.filter(c=>c.step===s).map(c=>c.harness))),
    repaired:rows.filter(r=>r.defect&&r.pass).map(r=>[r.trial,r.arm])};
}

const methods = { 'formal-late': (b,c) => {
    assert(b.late && Object.hasOwn(b.late,c.section));
    return b.late[c.section];
  }, natural: b => handoff(b, null), masked: b => handoff(b, 'card'),
  omitted: b => handoff(b, 'answer'), harness, recall, fault, conflict,
  'handoff-replay': handoffReplay, silo, 'harness-replay': harnessReplay, 'conflict-replay': conflictReplay };

function loadBatch(dir, id, spec) {
  keyParts(id);
  const path = join(dir, 'batches', id), files = readBundle(path);
  const manifest = files.get('manifest.json');
  if (spec) assert.equal(sha256(manifest), spec.manifestSha256, id + ' manifest SHA-256');
  if (id === 'formal/late') return { late:lateResults(files), rows:[], harness:'codex+claude' };
  files.delete('manifest.json');
  const parsed = JSON.parse(manifest);
  assert.deepEqual(metadata(id, files, spec ? spec.repositoryCommit : parsed.repositoryCommit), parsed, id + ' SHA-256 or metadata');
  return { dir: path, files, rows: lines(files.get('results.jsonl')), harness: [parsed.harness].flat().join('+') };
}

export function verify(dir = here, catalog = JSON.parse(readFileSync(join(dir, 'claims.json'), 'utf8'))) {
  const batches = new Map(), used = new Set(), ids = new Set();
  for (const [id, spec] of Object.entries(catalog.batches)) {
    assert(!catalog.excluded.some(x => x.batches.includes(id)));
    batches.set(id, loadBatch(dir, id, spec));
  }
  const output = [];
  for (const c of catalog.claims) {
    assert(c.id && !ids.has(c.id) && c.text && c.limit && c.batches.length && Object.hasOwn(methods,c.method));
    ids.add(c.id);
    const inputs = c.batches.map(id => {
      assert(batches.has(id), 'Unknown batch');
      used.add(id);
      return batches.get(id);
    });
    assert.equal(new Set(c.batches).size, inputs.length);
    const actual = inputs.map(b => methods[c.method](b,c));
    // Replays are consistency checks. Never pool repeats as extra independent samples.
    for (const result of actual) assert.deepEqual(result, { ...c.expected, n: c.n }, c.id);
    if (inputs.length > 1) {
      const stable = b => b.rows.map(({ startedAt, endedAt, durationMs, ...rest }) => rest);
      for (const b of inputs.slice(1)) assert.deepEqual(stable(b), stable(inputs[0]), c.id + ' replay');
    }
    const source = unique(inputs.map(b => (b.rows.some(r => r.stub || r.simulated || /stub/.test(r.harness)) ? '模拟执行器 ' : '真实执行器 ') + b.harness));
    output.push([c.id, c.text, actual[0], source.join('，'), c.limit]);
  }
  assert(ids.size > 0);
  assert.deepEqual(used, new Set(batches.keys()));
  return output;
}

if (import.meta.main) {
  const catalog = JSON.parse(readFileSync(join(here, 'claims.json'), 'utf8'));
  if (process.argv.length === 3) {
    const id = process.argv[2];
    if (id === '--exploratory') {
      for (const c of catalog.exploratory) {
        assert(!catalog.excluded.some(x=>x.batches.includes(c.batch)));
        const actual=pilotResults(c.batch);
        assert.deepEqual(actual,{...c.expected,n:c.n},c.id);
        console.log(c.id,c.text,actual,c.limit);
      }
      process.exit(0);
    }
    if (keyParts(id)[0]==='formal') {
      const {verifyDirectory}=await import('./formal.mjs');
      const report=verifyDirectory(join(here,'batches'),id);
      console.log(id,report.stub?'stub':'real',report.calls,'calls verified',report.design===2?report.primary:report.P1.final);
      process.exit(0);
    }
    const { files } = loadBatch(here, id, catalog.batches[id]);
    console.log(id, files.size, 'files verified (integrity only)');
  } else {
    assert.equal(process.argv.length, 2, 'Use verify.mjs [benchmark/batch]');
    for (const [id, text, result, source, limit] of verify(here, catalog)) {
      console.log(id + ' [' + source + '] ' + text + ' ' + JSON.stringify(result) + '\n   限制：' + limit);
    }
  }
}
