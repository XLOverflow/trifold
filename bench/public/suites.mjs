import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { hash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '../..');
const reference = join(root, 'reference/public');
export const read = file => readFileSync(file, 'utf8');
export const save = (file, data) => writeFileSync(file, data, {flag:'wx'});
export const digest = data => hash('sha256', data);
// Short on purpose: Claude Code ignores CLAUDE_CODE_TMPDIR when the path is long and falls back to one shared folder.
export const temp = () => mkdtempSync(join(realpathSync('/tmp'), 'pb-'));
// Some test suites leave read-only folders behind.
export const discard = dir => { execFileSync('chmod',['-R','u+rwX',dir]); rmSync(dir,{recursive:true,force:true}); };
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

// Caches, build files and tests never count as part of an answer.
export const skipped = p => /(^|\/)(__pycache__|\.pytest_cache|[^/]+\.egg-info)\/|\.pyc$/.test(p) || /(^|\/)(tests?|__tests__|spec|testdata)\/|(^|\/)(test_[^/]+|tests?\.py|[^/]+_test\.\w+|[^/]+\.(test|spec)\.\w+|[^/]+Tests?\.(java|kt|cs|scala))$/.test(p);

// Keep the index and object store outside the agent tree. No history or remote is copied.
export function workspace(dir, archive, src, setup = () => {}) {
  const cwd = join(dir,'work');
  mkdirSync(cwd);
  execFileSync('tar', ['-xf','-'], {...options,cwd,input:archive});
  // Build files of the editable install belong to the base tree, not to the submission.
  setup(cwd);
  const env = {PATH:process.env.PATH, HOME:dir, GIT_CONFIG_NOSYSTEM:'1',
    GIT_DIR:join(dir,'index.git'), GIT_WORK_TREE:cwd};
  const git = (args,input) => execFileSync('git', args, {...options,cwd,env,input,encoding:'utf8'});
  git(['init','-q']);
  git(['add','-f','--','.']);
  const tree = git(['write-tree']).trim();
  return {cwd, git, patch() {
    git(['add','-Af','--','.']);
    const paths = git(['diff','--cached','--no-renames','--name-only','-z',tree,'--',src || '.'])
      .split('\0').filter(p => p && !skipped(p));
    return paths.length ? git(['--literal-pathspecs','diff','--cached','--no-renames','--binary',tree,'--',...paths]) : '';
  }};
}

// Read once: a job later replaces HOME, and uv finds its settings and cache there.
// Same for the binary: a question may install its own uv, which reads another cache.
const uvBin = execFileSync('which',['uv'],{encoding:'utf8'}).trim();
const user = homedir(), python = join(user,'.trifold-bench/python'), cache = join(user,'.cache/uv');
const uv = (args,extra) => execFileSync(uvBin,['--quiet','pip','install',...args],{...options,timeout:900_000,stdio:['ignore','pipe','pipe'],
  env:{PATH:process.env.PATH,HOME:user,UV_CACHE_DIR:cache,UV_PYTHON_INSTALL_DIR:python,...extra}});

// The image's own package versions, so agents test in what the grader uses. Linux GPU wheels and brotlicffi (optional in Requests) have no Mac build.
export function packages(q) {
  const script = (q.suite === 'Commit0' ? 'source .venv/bin/activate; ' : '')+`python - <<'P'
import importlib.metadata as m, json, sys
own, lock = [], {}
for d in m.distributions():
    name, url = d.metadata["Name"], json.loads(d.read_text("direct_url.json") or "{}")
    if url.get("dir_info", {}).get("editable"): own.append([name, d.version, url["url"]])
    else: lock[name.lower().replace("_", "-")] = d.version
print(json.dumps({"python": "%d.%d" % sys.version_info[:2], "own": own, "lock": sorted(k + "==" + v for k, v in lock.items())}))
P`;
  const found = JSON.parse(docker(q,['bash','-c',script]).stdout.toString());
  const base = 'file://'+q.cwd;
  assert(found.own.length && found.own.every(([,,url]) => url === base || url.startsWith(base+'/')),'Unexpected editable install');
  const names = found.own.map(([name]) => name.toLowerCase().replaceAll('_','-'));
  return {python:found.python,own:found.own.map(([name,version,url]) => ({name,version,path:url.slice(base.length+1)})),
    lock:found.lock.filter(l => !names.includes(l.split('==')[0]) && !/^(nvidia-|triton=|cuda|brotlicffi=)/.test(l))};
}

// One environment per job, outside the work tree. The tested package is only an editable link to that tree.
export function install(home, cwd, spec, offline = true) {
  const env = join(home,'env'), tmp = join(home,'tmp');
  mkdirSync(tmp);
  execFileSync(uvBin,['--quiet','venv','--managed-python','-p',spec.python,env],
    {...options,env:{PATH:process.env.PATH,HOME:user,UV_CACHE_DIR:cache,UV_PYTHON_INSTALL_DIR:python}});
  const list = join(home,'lock.txt');
  save(list,spec.lock.join('\n')+'\n');
  const flags = ['-p',env,'--no-deps',...(offline ? ['--offline'] : [])];
  uv([...flags,'-r',list]);
  for (const {name,version,path} of spec.own) {
    const source = join(cwd,path);
    try { uv([...flags,'-e',source],{SETUPTOOLS_SCM_PRETEND_VERSION:version}); } catch {
      // Some unfinished packages cannot even report their version. Link the source folder, which is all an editable install does for imports.
      save(join(env,'lib/python'+spec.python,'site-packages',name+'.pth'),(existsSync(join(source,'src')) ? join(source,'src') : source)+'\n');
    }
  }
  // Claude Code's sandbox points every shell at one shared temporary folder.
  save(join(env,'lib/python'+spec.python,'site-packages/sitecustomize.py'),`import os\nos.environ["TMPDIR"] = ${JSON.stringify(tmp)}\n`);
  return {env,tmp,python};
}

// The reference must pass on this machine too, or agents would chase failures of the environment.
export function rehearse(q, archive, gold, spec) {
  return gold.map((patch,i) => {
    const home = temp();
    try {
      let env;
      const work = workspace(home,archive,q.src,cwd => { env = install(home,cwd,spec,false); });
      work.git(['apply','-'],patch);
      let targets = q.paths, command = q.cmd;
      if (q.suite === 'CooperBench') {
        work.git(['apply','-'],q.tests[i]);
        targets = [...new Set(Array.from(q.tests[i].matchAll(/^\+\+\+ b\/(\S*test\S*\.py)/gm),m => m[1]))];
        command = ['pytest'];
      }
      assert(targets.length);
      const r = spawnSync(join(env.env,'bin/python'),['-m',...command.slice(command.indexOf('pytest')),'-q','-x','--maxfail=1000',
        '-p','no:cacheprovider',...targets],{...options,cwd:work.cwd,timeout:1_200_000,encoding:'utf8',
        env:{HOME:home,PATH:join(env.env,'bin')+':/usr/bin:/bin:/usr/sbin:/sbin',TMPDIR:env.tmp}});
      const count = word => Number(r.stdout?.match(new RegExp('(\\d+) '+word))?.[1] ?? 0);
      const [passed,failed] = [count('passed'),count('failed')+count('error')];
      return {passed,failed,tail:(r.stdout ?? '').trim().split('\n').slice(-4).join('\n')};
    } finally { discard(home); }
  });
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

// CooperBench's rule for two agents: a clean git merge of both diffs is what counts. On a conflict only the first agent's diff is tried.
export function merge(q, patches, out) {
  const clean = patches.map(p => p.split(/^(?=diff --git )/m).filter(s => s.startsWith('diff --git ') && !skipped(s.match(/^diff --git a\/(\S+)/)[1])).join(''));
  if (clean[0] && clean[0] === clean[1]) return {status:'identical',patch:clean[0]};
  const files = clean.map((p,i) => { const file = join(out,`agent${i+1}.patch`); save(file,p); return [file,`patch${i+1}.patch`]; });
  const r = docker(q,['bash','-c',`cd ${q.cwd}; git config user.email e@e; git config user.name e; BASE=$(git rev-parse HEAD)
ok=1
for n in 1 2; do git checkout -q $BASE; git checkout -qb agent$n
if [ -s /patches/patch$n.patch ]; then git apply /patches/patch$n.patch || git apply --3way /patches/patch$n.patch || { ok=0; [ $n = 1 ] && exit 12; }; fi
git add -A; git commit -qm agent$n --allow-empty; done >&2
[ $ok = 1 ] || exit 11
git merge agent1 --no-ff -m merged >&2 || exit 10
git diff --binary $BASE HEAD`],files);
  save(join(out,'merge.log'),r.stderr);
  if (r.status === 0) return {status:'clean',patch:r.stdout.toString()};
  assert([10,11,12].includes(r.status),'Merge check failed');
  return {status:r.status === 10 ? 'conflict' : 'missing input',patch:r.status === 12 ? '' : clean[0]};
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
