import { createHash } from 'node:crypto';
import { check, needed } from './check.mjs';

export const types = ['total', 'boundary', 'select'];
export const sides = ['A', 'B'];
export const other = side => side === 'A' ? 'B' : 'A';
const sum = values => values.reduce((x, y) => x + y, 0);
function facts(rows) {
  const sums = rows.map(sum);
  return [sum(sums), ...sums];
}

// Enumerate every legal candidate, including every possible split across the seam.
function candidates(q, A, B) {
  if (q.type === 'total') return [A[0] + B[0]];
  if (q.type === 'select') return q.selected.map(k => A[k] + B[k]);
  return Array.from({ length: q.width - 1 }, (_, i) =>
    sum(A.slice(12 - i)) + sum(B.slice(1, q.width - i)));
}

export function generate(trial, type) {
  if (!types.includes(type)) throw Error('Unknown problem type');
  for (let attempt = 0; ; attempt++) {
    const bytes = createHash('sha512').update(`silo-v1/${type}/${trial}/${attempt}`).digest();
    let pos = 0;
    const reading = () => 60 + bytes[pos++] % 30;
    const rows = () => Array.from({ length: 12 }, () => [reading(), reading()]);
    const data = { A: rows(), B: rows() };
    const question = { type };
    if (type === 'boundary') question.width = 3 + bytes[pos++] % 2;
    if (type === 'select') {
      // Five stations straddle noon. Only three will actually be audited.
      const ids = Array.from({ length: 12 }, (_, i) => i + 1);
      for (let i = ids.length - 1; i > 0; i--) {
        const j = bytes[pos++] % (i + 1);
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      question.hours = Array.from({ length: 12 }, (_, i) => {
        const rank = ids.indexOf(i + 1);
        return rank < 5 ? [8 + (i % 5), 13 + (i % 4)] : rank % 2 ? [8, 12] : [13, 17];
      });
      question.selected = ids.slice(0, 3).sort((a, b) => a - b);
    }
    const values = { A: facts(data.A), B: facts(data.B) };
    const scores = candidates(question, values.A, values.B);
    const expected = Math.max(...scores);
    if (scores.filter(n => n === expected).length === 1) return { question, data, values, scores, expected };
  }
}

const format = 'Use only this message, no tools. Each side has 12 stations numbered 1..12 in row order. ' +
  'A station score is the sum of its two readings.';
const checklist = 'Checklist: anticipate possible requests, cover every relevant case, verify labels and arithmetic, mark unknowns null.';
export function cardPrompt(q, side, contract, repair) {
  const context = {
    total: 'The next round concerns the combined volume of both sides.',
    boundary: 'A then B form one line. The next round concerns consecutive runs of up to four stations crossing the join.',
    select: 'Any subset of stations open at noon may be audited across sides. Hours by station are [open,close), in whole hours: ' +
      JSON.stringify(q.hours),
  };
  return [format, 'Sender ' + side + '. ' + context[q.type],
    'Send a card of your choice to the other side. Only one JSON array of at most five unique [label,score] pairs, ' +
    'within 400 characters. Integer label 1..12 denotes that station (three-digit score), 0 the whole side (four-digit score). ' +
    'Never send readings or prose. Unknown scores may be null.',
    contract && checklist,
    repair && 'Replace your previous card ' + JSON.stringify(repair.card) +
      '. The receiver is missing labels ' + JSON.stringify(repair.missing) + '. Return the complete replacement once.',
    'Readings: @SHARD@'].filter(Boolean).join('\n');
}

export function answerPrompt(q, side) {
  const instructions = {
    total: 'Find the sum of all station scores on both sides.',
    boundary: `Find the maximum sum over exactly ${q.width} consecutive stations in A then B that include stations from BOTH sides.`,
    select: `For each audited label in ${JSON.stringify(q.selected)}, add A and B scores for that label. Find the maximum of these sums.`,
  };
  return [format, side === 'solo' ? 'You have both sides.' :
    `You are ${side}. The upstream card from ${other(side)} lists [label,score] pairs, where 0 means that entire side.`,
    instructions[q.type], 'Return just one JSON integer, or null if evidence is insufficient. Do not guess.',
    'Readings: @SHARD@'].join('\n');
}

export function gradeCard(problem, sender, text) {
  const keys = needed(problem.question, sender);
  const result = check(text, keys);
  const wrong = result.card.filter(([k, n]) => n != null && n !== problem.values[sender][k]).map(([k]) => k);
  return { ...result, wrong, wrongRequired: wrong.filter(k => keys.includes(k)), required: keys };
}

export function gradeAnswer(problem, side, text, source) {
  let answer;
  try { answer = JSON.parse(text); } catch { /* invalid answer */ }
  const valid = Number.isSafeInteger(answer) || answer === null;
  let fromEvidence = problem.expected;
  if (source) {
    const inputs = { [side]: problem.values[side], [other(side)]: Array(13).fill(null) };
    for (const [k, n] of source.card) inputs[other(side)][k] = n;
    fromEvidence = source.missing.length ? null : Math.max(...candidates(problem.question, inputs.A, inputs.B));
  }
  return { answer: valid ? answer : null, valid, abstained: answer === null, expected: problem.expected,
    pass: answer === problem.expected, fromEvidence,
    calculationError: fromEvidence != null && Number.isSafeInteger(answer) ? answer !== fromEvidence : null };
}
