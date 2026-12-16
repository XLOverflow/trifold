// Gate 3 exercises each protocol's error frames and an abrupt exit without a final frame.
import { problem, solve } from '../handoff/problem.mjs';
import { cardValues, grade } from '../handoff/score.mjs';

export const faults = {
  rate: ['限流', /429|rate limit/i],
  quota: ['额度用完', /quota exhausted/i],
  login: ['登录失效', /login expired/i],
  crash: ['中途崩溃', /exited \(86\)/],
};

export function passedPrevious(report, model, effort) {
  const passed = name => report?.checks[name]?.verdict === '通过';
  if (report?.gate === 'faults') return Object.values(faults).every(([label]) => passed(label));
  const seed = report?.rows[0];
  return report?.modelOnly === true && report.arm === 'live' && passed('指定模型') && passed('思考强度') &&
    report.rows.length === 1 && seed.taskType === 'seed' && seed.model === model && seed.effort === effort;
}

const directions = { send: '被测方 → Codex', receive: 'Codex → 被测方' };
export const handoffs = {};
for (const direction of Object.keys(directions)) {
  for (let trial = 251; trial <= 256; trial++) {
    for (const role of ['source', 'answer']) {
      const peer = (direction === 'send') === (role === 'answer');
      handoffs[direction + '-' + trial + '-' + role] = { direction, trial, role, peer };
    }
  }
}
export const material = trial => problem('debug', 1, trial).files;

export function gateCheck(obs, raw, prompt, plan) {
  const { name, status, runStatus, runError, answer } = obs;
  const launched = obs.launched && !obs.timedOut && !raw.malformed && !raw.unknown.length;
  if (plan.gate === 'faults') {
    const [label, reason] = faults[name];
    const matched = name === 'crash' ? !!raw.thread : raw.failures.some(f => reason.test(f.error));
    // DSH requires a final frame and reports its absence before the process exit code.
    const explained = name === 'crash' && obs.harness === 'dsh' ? runError === 'Missing completed DSH final' : reason.test(runError);
    const pass = launched && matched && !raw.complete && status === 'failed' && runStatus === 'failed' && explained;
    return [label, pass, { status, runStatus, runError, matched }];
  }
  const { trial, role, peer } = handoffs[name];
  const facts = solve(material(trial)).facts;
  const source = role === 'source';
  const card = source ? answer : prompt.split('\n').find(line => line.startsWith('upstream |') || line.startsWith('decision/inline |'));
  const delivered = grade(JSON.stringify(cardValues(card ?? '')), facts);
  const result = source ? delivered : grade(answer ?? '', facts);
  const ok = launched && status === 'done' && runStatus === 'done' && raw.complete && raw.final === answer &&
    obs.harness === (peer ? 'codex' : plan.harness) && obs.strategy === 'fresh' && (source || !raw.tools.length);
  return [name, ok && delivered.strict && result.strict, {
    trial, role, silent: status === 'done' && (result.silent || delivered.silent),
    wrong: result.wrong, issues: result.issues, cardCorrect: delivered.strict,
  }];
}

export function gateSummary(gate, rows, source) {
  const checks = {};
  const add = (label, pass, evidence, files) => {
    checks[label] = { level: '必须', verdict: pass ? '通过' : '不通过', evidence, files: [source, ...files] };
  };
  if (gate === 'faults') {
    for (const [name, [label]] of Object.entries(faults)) {
      const runs = rows.filter(r => r.taskType === name);
      const c = runs[0]?.checks[label];
      add(label, runs.length === 1 && runs[0].pass, c?.evidence ?? '未运行', c?.files.slice(0, -1) ?? []);
    }
  } else {
    for (const [direction, label] of Object.entries(directions)) {
      const runs = rows.filter(r => handoffs[r.taskType].direction === direction);
      const questions = [];
      for (let trial = 251; trial <= 256; trial++) {
        const pair = runs.filter(r => r.trial === trial);
        const complete = pair.length === 2 && new Set(pair.map(r => r.taskType)).size === 2;
        questions.push({ trial, complete, pass: complete && pair.every(r => r.pass),
          silent: pair.some(r => r.checks[r.taskType].evidence.silent), runIds: pair.map(r => r.runId) });
      }
      const correct = questions.filter(q => q.pass).length, silent = questions.filter(q => q.silent).length;
      add(label, questions.every(q => q.complete) && correct >= 5 && !silent, { correct, silent, questions },
        runs.map(r => r.runId + '.run.json'));
    }
  }
  return checks;
}
