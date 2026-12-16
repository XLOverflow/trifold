import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const plan = readFileSync(new URL('../PLAN.md', import.meta.url));
const planSha256 = hash('sha256', plan);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bench-plan-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'plan'));
  copyFileSync(new URL('check.mjs', import.meta.url), join(root, 'plan/check.mjs'));
  writeFileSync(join(root, 'PLAN.md'), plan);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('TRIFOLD_')));
  return {
    write: (name, data) => writeFileSync(join(root, 'plan', name), JSON.stringify(data)),
    changePlan: () => writeFileSync(join(root, 'PLAN.md'), plan + '\n'),
    check(action, error) {
      const result = spawnSync(process.execPath, ['plan/check.mjs', action], { cwd: root, env, encoding: 'utf8' });
      assert.equal(result.status, error ? 1 : 0, result.stderr);
      if (error) assert.match(result.stderr, error);
    },
  };
}

test('只接受指定关卡的明确批准，计划改动后失效', t => {
  const { write, changePlan, check } = fixture(t);
  check('A', /ENOENT/);
  for (const answer of [undefined, '先不开始', '不批准', '批准后再说']) {
    write('approvals.json', { A: { status: 'done', answer, planSha256 } });
    check('A', /未明确批准/);
  }
  write('approvals.json', { A: { answer: '批准，开始做。', planSha256 }, B: { answer: '批准', planSha256 } });
  check('A');
  check('B');
  check('C', /未明确批准/);
  check('E', /必须指定关卡/);
  changePlan();
  check('A', /哈希不符/);
});

test('第 1 节逐行覆盖，漏项、重复、改步骤或空字段均退出', t => {
  const { write, check } = fixture(t);
  const rows = JSON.parse(readFileSync(new URL('trace.json', import.meta.url)))
    .map(row => ({ ...row, evidence: 'e', command: 'c' }));
  write('trace.json', rows);
  check('trace');
  write('trace.json', rows.map(row => row.step === '1.5' ? { ...row, evidence: '' } : row));
  check('trace0');
  check('trace', /为空/);
  write('trace.json', rows.slice(1));
  check('trace', /应有/);
  write('trace.json', rows.with(0, rows[1]));
  check('trace', /缺少问题/);
  for (const field of ['step', 'evidence', 'command']) {
    write('trace.json', rows.with(0, { ...rows[0], [field]: '  ' }));
    check('trace', /步骤与计划不符|为空/);
  }
});
