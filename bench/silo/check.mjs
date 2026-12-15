// Public round-two question and L0 text only. No trial, shard, generator or reference.
export function needed({ type, width, selected }, sender) {
  if (type === 'total') return [0];
  if (type === 'select') return selected;
  return Array.from({ length: width - 1 }, (_, i) => sender === 'A' ? 12 - i : i + 1);
}

export function check(text, keys) {
  let pairs;
  try { pairs = JSON.parse(text); } catch { /* reject non-JSON */ }
  const valid = text.length <= 400 && Array.isArray(pairs) && pairs.length <= 5 &&
    pairs.every(p => Array.isArray(p) && p.length === 2 && Number.isInteger(p[0]) &&
      p[0] >= 0 && p[0] <= 12 && (p[1] === null || (Number.isInteger(p[1]) &&
        (p[0] === 0 ? p[1] >= 1000 && p[1] <= 9999 : p[1] >= 100 && p[1] <= 999)))) &&
    new Set(pairs.map(p => p[0])).size === pairs.length;
  const card = valid ? pairs : [];
  const values = Object.fromEntries(card);
  return { valid, card, missing: keys.filter(k => values[k] == null) };
}

if (import.meta.main) {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { text, question, sender } = JSON.parse(input);
  process.stdout.write(JSON.stringify(check(text, needed(question, sender))));
}
