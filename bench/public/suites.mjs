import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '../..');
const reference = join(root, 'reference/public');
export const read = file => readFileSync(file, 'utf8');
export const save = (file, data) => writeFileSync(file, data, {flag:'wx'});
export const digest = data => hash('sha256', data);
export const temp = () => realpathSync(mkdtempSync(join(tmpdir(), 'public-bench-')));
const options = {maxBuffer: 256 * 1024 * 1024, timeout: 120_000};

export function question(row) {
  const {repo, task_id, pair, image} = row;
  assert.match(image, /^[\w][\w.:/@-]+$/);
  if (task_id != null) {
    const dir = join(reference, 'CooperBench/dataset');
    const task = JSON.parse(read(join(dir, 'subsets/all.json'))).tasks.find(t =>
      t.repo === repo && String(t.task_id) === String(task_id));
    assert(task?.pairs.some(p => JSON.stringify(p) === JSON.stringify(pair)), 'Unknown CooperBench pair');
    const folder = join(dir, repo, 'task' + task_id);
    const features = pair.map(n => join(folder, 'feature' + n));
    const parts = features.map(f => read(join(f, 'feature.md')));
    const tests = features.map(f => read(join(f, 'tests.patch')));
    const gold = features.map(f => read(join(f, 'feature.patch')));
    assert([...parts, ...tests, ...gold].every(s => s.trim()));
    return {suite:'CooperBench', id:[repo,task_id,...pair].join('-'), image, parts, tests, gold,
      cwd:'/workspace/repo', base:'HEAD'};
  }
  const {base_commit:base, reference_commit:ref, src_dir:src, test} = row;
  assert.match(repo, /^[\w-]+\/[\w.-]+$/);
  for (const sha of [base,ref]) assert.match(sha, /^[0-9a-f]{40}$/);
  assert.notEqual(base, ref);
  assert.match(src, /^[\w-][\w./-]*$/);
  assert(!src.includes('..'));
  const id = repo.split('/')[1].toLowerCase().replaceAll('.', '-');
  const file = join(reference, 'commit0/commit0/data/test_ids', id + '.bz2');
  const tests = execFileSync('bzip2', ['-dc',file], {...options,encoding:'utf8'}).split(/\r?\n/).filter(Boolean);
  assert(tests.length);
  const cmd = test.test_cmd.trim().split(/\s+/);
  assert(cmd.every(s => /^[\w./:=,+-]+$/.test(s)) && cmd.includes('pytest'));
  assert.match(test.test_dir, /^[\w./ -]+$/);
  return {suite:'Commit0', id, image, tests, base, ref, src, cwd:'/testbed', cmd,
    paths:test.test_dir.trim().split(/\s+/).filter(Boolean),
    parts:['Implement the missing library code under '+src+' from its API, docstrings and existing tests.',
      'Review the implementation against the API and tests, finish missing behavior and fix integration errors.']};
}

// Keep the index and object store outside the agent tree. No history or remote is copied.
export function workspace(dir, archive, src) {
  const cwd = join(dir,'work');
  mkdirSync(cwd);
  execFileSync('tar', ['-xf','-'], {...options,cwd,input:archive});
  const env = {PATH:process.env.PATH, HOME:dir, GIT_CONFIG_NOSYSTEM:'1',
    GIT_DIR:join(dir,'index.git'), GIT_WORK_TREE:cwd};
  const git = (args,input) => execFileSync('git', args, {...options,cwd,env,input,encoding:'utf8'});
  git(['init','-q']);
  git(['add','-f','--','.']);
  const tree = git(['write-tree']).trim();
  return {cwd, git, patch() {
    git(['add','-Af','--','.']);
    const paths = git(['diff','--cached','--no-renames','--name-only','-z',tree,'--',src || '.'])
      .split('\0').filter(p => p && !/(^|\/)(tests?|__tests__|spec|testdata)\/|(^|\/)(test_[^/]+|tests?\.py|[^/]+_test\.\w+|[^/]+\.(test|spec)\.\w+|[^/]+Tests?\.(java|kt|cs|scala))$/.test(p));
    return paths.length ? git(['--literal-pathspecs','diff','--cached','--no-renames','--binary',tree,'--',...paths]) : '';
  }};
}

export function commitScore(ids, report) {
  const calls = new Map((Array.isArray(report) ? report.filter(t => t.when === 'call') : report.tests)
    .map(t => [t.nodeid, (t.call ?? (Array.isArray(report) ? t : null))?.outcome]));
  const passed = ids.filter(id => ['passed','xfail'].includes(calls.get(id))).length;
  return {passed,total:ids.length,score:passed / ids.length};
}

export function featurePassed(status, log) {
  return status === 0 && /\b[1-9]\d*\s+passed\b|^--- PASS:|^ok\s+\S+/m.test(log)
    && !/\b[1-9]\d*\s+(failed|errors?)\b|^--- FAIL:|^FAIL\s/m.test(log);
}

// Only immutable local images. Mount individual inputs, never the answer store or Docker socket.
function docker(q, args, files = []) {
  const name = 'public-bench-' + randomUUID();
  const result = spawnSync('docker', ['run','--name',name,'--pull=never','--rm',
    // The official CooperBench runner installs its test dependencies on every run.
    '--network='+(q.suite==='CooperBench' && files.length ? 'bridge' : 'none'),
    '-w',q.cwd,...files.flatMap(([file,target]) => ['-v',file+':/patches/'+target+':ro']),
    '--entrypoint',args[0],q.image,...args.slice(1)], {...options,timeout:1_800_000});
  if (result.error || result.signal) {
    spawnSync('docker',['rm','-f',name],{timeout:15000});
    throw result.error ?? Error('Docker interrupted: '+result.signal);
  }
  const stderr = result.stderr.toString();
  if (result.status >= 125 || (!files.length && result.status !== 0)) throw Error(stderr || 'Docker command failed');
  return {status:result.status,stdout:result.stdout,stderr};
}

export function prepare(row) {
  const q = question(row);
  q.image = execFileSync('docker',['image','inspect','--format','{{.Id}}',q.image],{encoding:'utf8'}).trim();
  assert.match(q.image, /^sha256:[a-f0-9]{64}$/);
  const archive = docker(q,['git','archive','--format=tar',q.base]).stdout;
  const dir = temp();
  try {
    // CooperBench has no merged reference: most official pairs conflict. Each feature is checked alone.
    const patches = q.ref ? [docker(q,['git','diff','--binary',q.base,q.ref,'--',q.src]).stdout] : q.gold;
    const gold = patches.map((patch,i) => {
      const home = join(dir,String(i));
      mkdirSync(home);
      const work = workspace(home,archive,q.src);
      work.git(['apply','--index','-'],patch);
      const clean = work.patch();
      assert(clean.trim(), 'Missing reference implementation');
      return clean;
    });
    const fingerprint = digest(JSON.stringify([q,digest(archive),digest(gold.join('\0'))]));
    return {q,archive,gold,fingerprint};
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

export function grade(q, patch, out) {
  const file = join(out,'candidate.patch');
  save(file,patch);
  if (q.suite === 'Commit0') {
    const script = 'set -e\ngit reset --hard "$1" >&2\nshift\nsource .venv/bin/activate\n' +
      'git apply --allow-empty /patches/candidate.patch\n' +
      // pytest writes no report when the candidate breaks conftest. That is a zero, not a grader fault.
      'code=0\n"$@" >&2 || code=$?\ntest $code -le 5\ncat /tmp/commit0-report.json || { test $code -ne 0 && echo \'{"tests":[]}\'; }';
    const r = docker(q,['bash','-c',script,'grade',q.base,...q.cmd,'--json-report',
      '--json-report-file=/tmp/commit0-report.json','--continue-on-collection-errors',...q.paths],[[file,'candidate.patch']]);
    save(join(out,'pytest.log'),r.stderr);
    save(join(out,'report.json'),r.stdout);
    assert.equal(r.status,0,'No Commit0 report. Inspect pytest.log');
    return commitScore(q.tests,JSON.parse(r.stdout));
  }
  const features = q.tests.map((tests,i) => {
    const path = join(out,'tests'+i+'.patch');
    save(path,tests);
    const r = docker(q,['bash','/usr/local/bin/runner.sh','tests.patch',...(patch ? ['candidate.patch'] : [])],
      [[path,'tests.patch'],[file,'candidate.patch']]);
    const log = r.stdout.toString()+'\n'+r.stderr;
    save(join(out,'feature'+i+'.log'),log);
    return {status:r.status,passed:featurePassed(r.status,log)};
  });
  return {features,score:Number(features.every(f => f.passed))};
}
