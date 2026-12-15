// Baseline signatures are kept outside the agent's workspace. A known gap is still a failed check.
export function score(scenario, arm, graph, calls, lateWrite, children) {
  const points = Object.fromEntries(graph.points.map(p => [p.title, p]));
  const history = name => graph.runsByPoint[points[name].id].toReversed();
  const runs = history('A');
  const states = ['A', 'B', 'C'].map(name => points[name].status).join('/');
  const unrelated = graph.points.filter(p => p.title.startsWith('X'));
  const unrelatedDone = unrelated.filter(p => p.status === 'done').length;
  const extraRuns = calls.length - new Set(calls.map(c => c.name)).size;
  const overlap = calls.some(c => c.overlap) ? true : calls.some(c => c.overlap === null) ? null : false;
  const resumed = runs.slice(1).every((r, i) => r.sessionStrategy === 'resume_self' &&
    r.nativeSessionId === runs[0].nativeSessionId && r.compiledPrompt.startsWith(`[trifold:auto-resume parent=${runs[i].id}]`));
  const pr = arm === 'pr21';
  const blocked = 'failed/pending/pending', done = 'done/done/done';
  const timed = ['hang', 'daemon'].includes(scenario);
  const text = points.A.conclusion?.summary;
  const fault = runs[0].error ?? '';
  const invalid = scenario === 'gaveup' || scenario === 'nulls';
  const recovered = ['transient', 'hang', 'daemon', 'killserver'].includes(scenario)
    ? runs.length > 1 && resumed && states === done && text === 'ok result of A' : null;
  const badInput = invalid || (scenario !== 'none' && scenario !== 'commitcrash' && scenario !== 'midedit' && !recovered);
  const errorDepth = scenario === 'midedit' ? Number(history('C').length > 0)
    : badInput ? (history('C').length ? 2 : Number(history('B').length > 0)) : 0;
  // [expected Point states, A Run statuses, finished Xs, injection evidence, known gap]
  const expectations = {
    none: [done, 'done', 4, text === 'ok result of A'],
    crash: [blocked, 'failed', 1, fault === 'fatal worker crash', '崩溃阻塞无关链'],
    transient: pr ? [done, 'failed/done', 4, fault.includes('429') && recovered]
      : [blocked, 'failed', 1, fault.includes('429'), '限流后未自动恢复'],
    hang: pr ? [blocked, 'failed/failed/failed', 4, runs.every(r => r.error === 'Run timed out')]
      : ['running/pending/pending', 'running', 4, true, '挂起未超时'],
    empty: [blocked, 'failed', 1, fault.includes('No final assistant message'), '空输出阻塞无关链'],
    gaveup: [done, 'done', 4, text?.includes('could not finish'), '未完成的结果传到下游'],
    nulls: [done, 'done', 4, text?.includes('"lock":null') && text.includes('"port":null'), '空项传到下游'],
    commitcrash: [done, 'failed', 4, text === 'committed result'],
    midedit: ['stale/stale/pending', 'done', 0, history('B')[0]?.status === 'done'],
    killserver: [blocked, 'interrupted', 0, lateWrite, '旧执行器在服务重启后仍写入'],
  };
  expectations.daemon = [...expectations.hang];
  if (!pr) expectations.daemon[4] = '后台进程占用管道未超时';
  const [expected, statuses, x, injected, gap] = expectations[scenario];
  const runStates = runs.map(r => r.status).join('/');
  const matches = states === expected && statuses === runStates && x === unrelatedDone && injected &&
    calls.length === Object.values(graph.runsByPoint).flat().length && extraRuns === runs.length - 1 &&
    resumed && overlap === false && (scenario !== 'daemon' || children === runs.length) &&
    errorDepth === (invalid ? 2 : 0) && graph.liveRunIds.length === Number(timed && !pr);
  const verdict = !matches ? '意外' : gap ? '已知缺口' : '符合预期';
  return {
    pass: verdict === '符合预期', status: points.A.status, runStatus: runs.at(-1).status, verdict,
    error: matches ? gap ?? null : `预期 ${expected}, Run ${statuses}, X=${x}，请核对 graph.json 和调用记录`,
    expected, states, runStates, unrelatedDone, unrelatedTotal: unrelated.length,
    unrelatedRate: unrelated.length ? unrelatedDone / unrelated.length : null,
    recovered, extraRuns, errorDepth, overlap, lateWrite, children,
  };
}
