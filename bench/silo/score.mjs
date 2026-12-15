import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCodexStreamLine } from '../../subjects/main/server/src/harnesses/parsers.ts';
import { summarize } from '../record.mjs';
import { generate, gradeCard, gradeAnswer, other, sides } from './problem.mjs';

const read = path => readFileSync(path, 'utf8');
const counters = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'costUsd'];
export function totals(list) {
  return Object.fromEntries([...counters, 'durationMs'].map(k => [k,
    list.length && list.every(c => c[k] != null) ? list.reduce((n, c) => n + c[k], 0) : null]));
}

export function inspect(raw) {
  let message = '', usage, thread;
  const suspect = [];
  for (const line of raw.split('\n').filter(Boolean)) {
    let event;
    try { event = JSON.parse(line); } catch { suspect.push('invalid JSON'); continue; }
    const type = event?.type;
    if (['item.started', 'item.updated', 'item.completed'].includes(type)) {
      if (!['reasoning', 'agent_message', 'error'].includes(event.item?.type)) suspect.push(event.item?.type ?? 'unknown item');
    } else if (!['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error'].includes(type)) {
      suspect.push(type ?? 'unknown event');
    }
    const frame = parseCodexStreamLine(line);
    if (frame.sessionId) thread = frame.sessionId;
    if (frame.finalMessage) message = frame.finalMessage.trim();
    if (frame.usage) usage = frame.usage;
  }
  return { message, suspect, thread: thread ?? null,
    ...Object.fromEntries(counters.map(k => [k, usage?.[k] ?? null])) };
}

// The runner stores observations separately. Replay ignores all prior grades and totals.
export function evaluate(out, observation, calls) {
  const { trial, taskType, step, side, sourceId, promptPath, eventsPath } = observation;
  const p = generate(trial, taskType);
  const raw = inspect(read(join(out, eventsPath)));
  const prompt = read(join(out, promptPath));
  const source = sourceId && calls.find(c => c.runId === sourceId);
  const own = JSON.stringify(side === 'solo' ? p.data : p.data[side]);
  const peer = side === 'solo' ? null : JSON.stringify(p.data[other(side)]);
  const upstream = prompt.split('\n').filter(line => line.startsWith('upstream | '));
  const channel = step === 'answer' && side !== 'solo'
    ? source?.grade && source.side === other(side) && upstream.length === 1 &&
      upstream[0] === 'upstream | ' + source.pointId + ' | Card | ' + JSON.stringify(source.grade.card)
    : !sourceId && !upstream.length;
  const isolated = Boolean(channel) && observation.strategy === 'fresh' && observation.crossReads === 0 &&
    raw.thread != null && !calls.some(c => c.thread === raw.thread) && !raw.suspect.length &&
    prompt.split('\n').includes('Readings: ' + own) && (!peer || !prompt.includes(peer));
  const grade = !isolated || observation.status !== 'done' || observation.runStatus !== 'done' ? null
    : step === 'answer' ? gradeAnswer(p, side, raw.message, source?.grade)
    : gradeCard(p, side, raw.message.replace(/\s+/g, ' '));
  return { ...observation, ...raw, isolated, grade };
}

function result(path, arm, answers) {
  const { benchmark, trial, taskType, repeat, commit, harness, harnessVersion, model, effort, stub,
    strategy, startedAt } = path[0];
  const { status, endedAt, promptPath, eventsPath } = path.at(-1);
  const details = answers.map(c => {
    const card = path.find(x => x.runId === c.sourceId);
    return { side: c.side, answerId: c.runId, sourceId: c.sourceId, card: card?.grade ?? null, ...c.grade };
  });
  const failed = details.filter(d => !d.pass).map(d => d.side);
  return { benchmark, trial, taskType, repeat, arm, commit, harness, harnessVersion, model, effort, stub,
    status, strategy, startedAt, endedAt, promptPath, eventsPath, ...totals(path), runIds: path.map(c => c.runId),
    asked: path.filter(c => c.step === 'ask').map(c => c.side), details, pass: !failed.length,
    error: failed.length ? 'Incorrect or missing: ' + failed.join(', ') : null };
}

export function results(calls) {
  const rows = [];
  for (const group of Map.groupBy(calls.filter(c => c.grade), c => [c.trial, c.taskType, c.repeat].join('/')).values()) {
    for (const arm of ['free', 'contract', 'ask', 'solo']) {
      const path = group.filter(c => c.arm === arm || (arm === 'ask' && c.arm === 'contract'));
      const answers = (arm === 'solo' ? ['solo'] : sides).map(side =>
        path.findLast(c => c.side === side && c.step === 'answer'));
      if (!answers.every(Boolean)) continue;
      // No repaired result until all required replacements and corresponding answers exist.
      if (arm === 'ask' && answers.some(c => {
        const original = path.find(x => x.step === 'card' && x.side === other(c.side));
        return original.grade.missing.length && c.arm !== 'ask';
      })) continue;
      rows.push(result(path, arm, answers));
    }
  }
  return rows;
}

export function report(calls, rows, repeats, halt) {
  const arms = summarize(rows, repeats).map(group => {
    const items = rows.filter(r => r.arm === group.arm);
    const details = items.flatMap(r => r.details);
    const cards = details.map(d => d.card).filter(Boolean);
    const asked = items.filter(r => r.asked.length);
    const checkable = details.filter(d => d.calculationError != null);
    return { ...group, answers: details.length, correct: details.filter(d => d.pass).length,
      missingCards: cards.length ? cards.filter(c => c.missing.length).length : null,
      wrongCards: cards.length ? cards.filter(c => c.wrong.length).length : null,
      checkableCalculations: checkable.length,
      calculationErrors: checkable.length ? checkable.filter(d => d.calculationError).length : null,
      askedCases: group.arm === 'ask' ? asked.length : null,
      passedAfterAsk: asked.length ? asked.filter(r => r.pass).length : null };
  });
  return { halt, calls: calls.length, usage: totals(calls), arms };
}

export function replay(out) {
  const { repeats, halt } = JSON.parse(read(join(out, 'manifest.json')));
  const calls = [];
  for (const line of read(join(out, 'observations.jsonl')).split('\n').filter(Boolean)) {
    calls.push(evaluate(out, JSON.parse(line), calls));
  }
  const rows = results(calls);
  return { calls, rows, summary: report(calls, rows, repeats, halt) };
}
if (import.meta.main) console.log(JSON.stringify(replay(process.argv[2]), null, 2));
