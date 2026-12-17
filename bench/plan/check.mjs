import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = name => readFileSync(new URL(name, import.meta.url));

// 操作窗口写 approvals.json，例如 {"A":{"answer":"批准","planSha256":"<PLAN.md 原始字节的 SHA-256 小写十六进制>"}}
// 付费入口在任何调用前执行 requireApproval('A')，关卡由入口指定。
export function requireApproval(gate) {
  assert(['A', 'B', 'C', 'D'].includes(gate), '必须指定关卡 A、B、C 或 D');
  const record = JSON.parse(read('approvals.json'))?.[gate];
  assert(['批准', '批准，开始做。'].includes(record?.answer), `关卡 ${gate} 未明确批准`);
  assert.equal(record.planSha256, hash('sha256', read('../PLAN.md')), `关卡 ${gate} 的计划哈希不符，需重新批准`);
}

// 真实运行必须说明属于哪一步。没说明或不认识的一律按关卡 D 处理。
export function requireRun(stage, subject) {
  // 第 1 步要用修之后的版本实测规划（1.1、1.7），只排步骤不干活，属于关卡 C 批准的范围。
  if (subject === 'after' && ['1.1', '1.7'].includes(stage)) return requireApproval('C');
  requireApproval(subject === 'main' ? { '0.2': 'A', '0.3': 'A', '0.3a': 'A', '0.3b': 'A', '0.4-pilot': 'A', '0.4-screen': 'B', '0.4-probe': 'B', '0.4': 'B', '1.1': 'C' }[stage] ?? 'D' : 'D');
}

// 只核对覆盖范围和字段，不执行表中的命令，也不判定实验是否通过。
// stage '0' 只要求阶段 0 的行有证据；不传则要求全部。
export function checkTrace(stage = '') {
  const section = read('../PLAN.md').toString().match(/^## 1\.[^\n]*\n([\s\S]*?)^## 2\./m);
  const rows = section?.[1].split(/\r?\n/).filter(line => line.startsWith('|')).slice(2);
  assert(rows?.length, '找不到 PLAN.md 第 1 节的问题表');
  const trace = JSON.parse(read('trace.json'));
  assert(Array.isArray(trace) && trace.length === rows.length, `trace.json 应有 ${rows.length} 条`);
  for (const line of rows) {
    const [, issue, step] = line.split('|').map(cell => cell.trim());
    const entry = trace.find(row => row.issue === issue);
    assert(issue && step && entry, `trace.json 缺少问题：${issue}`);
    assert.equal(entry.step, step, `${issue} 的步骤与计划不符`);
    if (stage && !step.includes(stage + '.')) continue;
    for (const field of ['evidence', 'command']) {
      assert(typeof entry[field] === 'string' && entry[field].trim(), `${issue} 的 ${field} 为空`);
    }
  }
}

if (import.meta.main) {
  const [, , action] = process.argv;
  assert.equal(process.argv.length, 3, 'node bench/plan/check.mjs A|B|C|D|trace|trace0');
  if (action === 'trace') checkTrace();
  else if (action === 'trace0') checkTrace('0');
  else requireApproval(action);
}
