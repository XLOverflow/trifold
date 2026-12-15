// Runs with no environment, no access to the benchmark, and only stdin for evidence.
import { randomUUID } from 'node:crypto';
let prompt = '';
for await (const chunk of process.stdin.setEncoding('utf8')) prompt += chunk;
const data = JSON.parse(prompt.match(/^Readings: (.+)$/m)[1]);
const sum = list => list.reduce((a, b) => a + b, 0);
const scores = rows => Object.fromEntries(rows.map((r, i) => [i + 1, sum(r)]).concat([[0, sum(rows.flat())]]));
const sender = prompt.match(/^Sender ([AB])\./m)?.[1];
let result;
if (sender) {
  const values = scores(data);
  const hours = prompt.match(/whole hours: (.+)/)?.[1];
  let keys = hours ? JSON.parse(hours).flatMap(([open, close], i) => open <= 12 && close > 12 ? [i + 1] : [])
    : prompt.includes('crossing the join') ? (sender === 'A' ? [10, 11, 12] : [1, 2, 3]) : [0];
  // Deliberate, observable faults, never keyed to the reference or trial.
  if (hours && !prompt.includes('Replace your previous card') && (sender === 'A' || !prompt.includes('Checklist:'))) keys = keys.slice(0, 2);
  if (prompt.includes('crossing the join') && sender === 'B') values[1] += 1;
  result = keys.map(k => [k, values[k]]);
} else {
  const side = prompt.match(/You are ([AB])\./)?.[1];
  const peer = side && Object.fromEntries(JSON.parse(prompt.match(/^upstream .*? \| Card \| (.+)$/m)[1]));
  const A = side ? side === 'A' ? scores(data) : peer : scores(data.A);
  const B = side ? side === 'B' ? scores(data) : peer : scores(data.B);
  const width = Number(prompt.match(/exactly (\d+) consecutive/)?.[1]);
  const labels = prompt.match(/audited label in (\[.*?\])/);
  if (width) {
    const windows = [];
    for (let a = 1; a < width; a++) {
      let count = 0;
      for (let i = 0; i < a; i++) count += A[12 - i];
      for (let i = 1; i <= width - a; i++) count += B[i];
      windows.push(count);
    }
    result = Math.max(...windows);
  } else if (labels) result = Math.max(...JSON.parse(labels[1]).map(k => A[k] + B[k]));
  else result = A[0] + B[0] + (side === 'B' ? 1 : 0);
}
const emit = row => console.log(JSON.stringify(row));
emit({ type: 'thread.started', thread_id: randomUUID() });
emit({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(result) } });
emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } });
