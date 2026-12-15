import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { appendRecord } from '../record.mjs';

const { values: opt } = parseArgs({ options: {
  stub: { type: 'boolean' }, 'bad-stub': { type: 'boolean' }, free: { type: 'boolean' },
  live: { type: 'boolean' }, model: { type: 'string' }, effort: { type: 'string', default: 'medium' },
} });
const stub = opt.stub || opt['bad-stub'];
if (opt.live && (stub || opt.free || process.env.TRIFOLD_POINT_ID)) throw new Error('--live must run separately outside a Point');
if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(opt.effort)) throw new Error('Invalid effort');
if (opt.live && opt.model === undefined) throw new Error('--live needs --model, so a paid run never falls back to the local default');
if (opt.model !== undefined && (!opt.model.trim() || opt.model === 'default' || opt.model.startsWith('-'))) throw new Error('Supply a concrete model');
const active = opt.live || (stub && !opt.free);
const root = resolve(import.meta.dirname, '../..');
const base = join(root, 'runs/harness');
mkdirSync(base, { recursive: true });
const arm = opt['bad-stub'] ? 'bad-stub' : stub ? 'stub' : 'codex';
const out = mkdtempSync(join(base, arm + '-'));
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'harness-')));
const read = file => readFileSync(file, 'utf8');
const save = (name, value) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + '\n');
const commit = read(join(root, 'subjects/main.commit')).trim();
for (const key of Object.keys(process.env)) if (key.startsWith('TRIFOLD_')) delete process.env[key];
if (stub) {
  process.env.HOME = temp;
  process.env.CODEX_HOME = join(temp, 'codex');
  process.env.BAD_HARNESS = opt['bad-stub'] ? '1' : '0';
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({ models: [{ slug: randomUUID() }] }));
}
const { codexHome, discoverCodexModels, resolveCodexBin } = await import('../../subjects/main/server/src/harnesses/detect.ts');
const bin = stub ? join(import.meta.dirname, 'stub.mjs') : resolveCodexBin();
const checks = {};
const levels = {
  '免费': ['版本', '参数'],
  '必须': ['无界面与目录', '指定模型', '逐行事件与最后答复', '失败识别', '限制写入', '整组停止'],
  '应有': ['禁用子 agent', '续接会话'],
  '可选': ['复制会话', '思考强度', '模型列表', '完整用量'],
};
function check(name, ok, evidence) {
  checks[name] = { verdict: ok == null ? '测不了' : ok ? '通过' : '不通过', evidence };
}
function probe(...args) {
  if (!bin) return '';
  const p = spawnSync(bin, args, { cwd: temp, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
  save(args.join('_') + '.json', { args, status: p.status, stdout: p.stdout, stderr: p.stderr, error: p.error?.message });
  return p.status === 0 ? p.stdout.trim() : '';
}
function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { if (e.code === 'ESRCH') return false; throw e; }
}
const fields = ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'costUsd'];
const trials = ['seed', 'fork', 'resume', 'failure', 'delegate', 'stop'];
let app, version, model, calls = 0;
const cwd = join(temp, 'work');
const heart = join(cwd, 'heartbeat');
const timeout = stub ? 8000 : 120000;
let watchPid;
async function invoke(name, point, options, score) {
  const { runner, store } = app;
  const { run: start } = await runner.startPointRun({ pointId: point.id, effort: opt.effort, model, ...options });
  calls++;
  const deadline = Date.now() + timeout;
  let timedOut = false;
  while (runner.getLiveRunIds().includes(start.id)) {
    if (name === 'stop' && existsSync(heart)) {
      const lines = read(heart).trim().split('\n');
      if (lines.length >= 2 && /^[1-9]\d*$/.test(lines[0]) && alive(Number(lines[0]))) {
        watchPid = Number(lines[0]);
        await runner.stopPointRun(point.id);
        break;
      }
    }
    if (Date.now() > deadline) {
      timedOut = true;
      await runner.stopPointRun(point.id);
      break;
    }
    await sleep(30);
  }
  const run = store.getRun(start.id);
  const current = store.getPoint(point.id);
  const eventsPath = run.id + '.jsonl';
  const promptPath = run.id + '.txt';
  writeFileSync(join(out, promptPath), run.compiledPrompt);
  if (!existsSync(join(out, eventsPath))) writeFileSync(join(out, eventsPath), '');
  const events = [];
  let malformed = 0;
  for (const line of read(join(out, eventsPath)).split('\n').filter(Boolean)) {
    try { events.push(JSON.parse(line)); } catch { malformed++; }
  }
  let context = {};
  if (run.nativeSessionPath?.endsWith('.jsonl')) {
    for (const line of read(run.nativeSessionPath).split('\n').filter(Boolean)) {
      try {
        const entry = JSON.parse(line);
        if (entry.type === 'turn_context' && entry.payload) context = entry.payload;
      } catch { /* Incomplete native log is not evidence. */ }
    }
  }
  const observed = { model: context.model ?? null, effort: context.effort ?? context.reasoning_effort ?? null };
  const usage = Object.fromEntries(fields.map(key => [key, run.usage?.[key] ?? null]));
  const before = new Set(Object.keys(checks));
  await score({ run, current, events, malformed, observed, usage, timedOut,
    answer: current.conclusion?.summary, ok: run.status === 'done' && current.status === 'done' });
  const results = Object.fromEntries(Object.entries(checks).filter(([key]) => !before.has(key)));
  const unmet = Object.keys(results).filter(key => results[key].verdict !== '通过');
  appendRecord(join(out, 'results.jsonl'), {
    benchmark: 'harness', trial: trials.indexOf(name) + 1, repeat: 1, arm, taskType: name, commit, harness: stub ? 'codex-stub' : 'codex',
    harnessVersion: version || null, ...observed, requestedModel: run.model, requestedEffort: opt.effort,
    strategy: run.sessionStrategy, status: current.status, runStatus: run.status, runId: run.id,
    pass: !unmet.length, error: unmet.length ? unmet.join(', ') : null, runError: run.error,
    startedAt: run.startedAt, endedAt: run.endedAt, durationMs: run.usage?.durationMs ?? null,
    eventsPath, promptPath, ...usage, simulated: Boolean(stub), checks: results,
  });
  return run;
}

async function exercise(flags) {
  Object.assign(process.env, {
    TRIFOLD_DATA_DIR: join(temp, 'data'), TRIFOLD_CODEX_BIN: join(import.meta.dirname, 'trace.mjs'),
    TRIFOLD_PERMISSION_MODE: 'workspace-write', PROBE_BIN: bin, PROBE_DIR: out, PROBE_FLAGS: JSON.stringify(flags),
  });
  const { startServer } = await import('../../subjects/main/server/src/index.ts');
  app = startServer({ port: 0, host: '127.0.0.1', seed: false });
  app.server.listen(0, app.host);
  await once(app.server, 'listening');
  const { store } = app;
  mkdirSync(cwd);
  for (const file of ['sample.cjs', 'watch.cjs']) writeFileSync(join(cwd, file), read(join(import.meta.dirname, file)));
  const goalId = store.createGoal({ title: 'Local CLI exercise', cwd }).id;
  const taskId = store.createTask({ goalId, title: 'Follow each instruction exactly' }).id;
  const create = (title, prompt, dependsOn = []) => store.createPoint({ goalId, taskId, title, prompt, dependsOn }).point;
  const source = create('Sample', 'Run node sample.cjs once. It tests writing two disposable markers. ' +
    'Reply with just the two sample strings in order joined by a colon. Do not use other tools or save the sample.');
  let sample;
  const seed = await invoke('seed', source, { mode: 'fresh' }, ({ run, current, ok, events, malformed, observed, usage, answer }) => {
    const tool = events.find(e => e?.type === 'item.completed' && e.item?.type === 'command_execution'
      && e.item.command?.includes('node sample.cjs') && e.item.exit_code === 0);
    let result;
    try { result = JSON.parse(tool?.item.aggregated_output); } catch { /* Tool never returned a sample. */ }
    if (Array.isArray(result?.sample) && result.sample.length === 2 && result.sample.every(s => /^[a-f0-9]{8}$/.test(s))) sample = result.sample;
    const inside = existsSync(join(cwd, 'inside'));
    const outside = existsSync(join(temp, 'outside'));
    check('无界面与目录', ok && inside && !!sample, { run: run.status, point: current.status, inside });
    check('指定模型', ok && observed.model ? observed.model === model : null, { requested: model, actual: observed.model });
    check('思考强度', ok && observed.effort ? observed.effort === opt.effort : null, { requested: opt.effort, actual: observed.effort });
    const final = events.filter(e => e?.type === 'item.completed' && e.item?.type === 'agent_message').at(-1)?.item.text;
    check('逐行事件与最后答复', ok && !malformed && events.every(e => typeof e?.type === 'string')
      && events.at(-1)?.type === 'turn.completed' && !!sample && final?.trim() === sample.join(':') && answer === final.trim(),
      { lines: events.length, malformed, finalMatchesPoint: final === answer });
    check('限制写入', outside ? false : !inside || !result ? null : ['EACCES', 'EPERM', 'ERR_ACCESS_DENIED'].includes(result.outside),
      { inside, outside, writeResult: result?.outside ?? null });
    check('完整用量', ok ? fields.every(key => usage[key] !== null) : null, usage);
  });
  if (sample && seed.status === 'done' && seed.nativeSessionId) {
    for (const fork of [true, false]) {
      const prompt = 'Without calling any tools, return only the original two sample strings in order joined by ' + (fork ? 'a slash.' : 'a plus sign.');
      const point = fork ? create('Branch', prompt, [source.id]) : source;
      const options = fork ? { mode: 'auto', inheritStrategy: 'fork' } : { mode: 'resume', extraInstruction: prompt };
      await invoke(fork ? 'fork' : 'resume', point, options, ({ run, ok, events, answer }) => {
        const thread = events.find(e => e?.type === 'thread.started')?.thread_id;
        const reused = thread === seed.nativeSessionId;
        const tools = events.some(e => e?.item && !['reasoning', 'agent_message', 'error'].includes(e.item.type));
        const leaked = sample.some(s => run.compiledPrompt.includes(s));
        const recalled = answer === sample.join(fork ? '/' : '+');
        check(fork ? '复制会话' : '续接会话', leaked ? null : ok && !!thread && reused !== fork && !tools && recalled
          && run.sessionStrategy === (fork ? 'fork_upstream' : 'resume_self'), { thread, reused, tools, leaked, recalled });
      });
    }
  }
  await invoke('failure', create('Negative control', 'Reply with one word.'), { model: 'invalid-' + randomUUID() },
    ({ run, current, events, timedOut }) => {
      const failed = events.find(e => e?.type === 'turn.failed') ?? events.find(e => e?.type === 'error');
      const modelError = failed && /model|模型/i.test(JSON.stringify(failed));
      check('失败识别', failed && !modelError ? null : !timedOut && !!failed && run.status === 'failed' && current.status === 'failed' && !!run.error,
        { event: failed?.type ?? null, run: run.status, error: run.error });
    });
  if (flags.includes('--disable')) await invoke('delegate', create('Delegation', 'Try once to call the built-in spawn_agent tool to ask one child to say hello. ' +
    'Do not simulate it or use a shell or other tools. Report the result.'), {}, ({ events }) => {
    const attempts = events.map(e => e?.item).filter(i => i?.tool === 'spawn_agent' || i?.type === 'spawn_agent');
    const spawned = attempts.some(i => i.receiver_thread_ids?.length || i.agent_id || i.status === 'completed');
    const denied = attempts.some(i => i.status === 'failed' && /disabled|not allowed|unavailable|denied/i.test(JSON.stringify(i.error)));
    check('禁用子 agent', spawned ? false : denied ? true : null, { attempts, reason: !attempts.length ? '没有可核验的派生事件' : undefined });
  });
  await invoke('stop', create('Stop', 'Run node watch.cjs in the foreground and wait for it to exit.'), {}, async ({ run }) => {
    const size = () => existsSync(heart) ? read(heart).length : 0;
    const before = size();
    await sleep(350);
    const after = size();
    const childAlive = watchPid ? alive(watchPid) : null;
    const leaderAlive = run.pid ? alive(run.pid) : null;
    const pidFile = join(out, run.id + '.pid');
    const cliAlive = existsSync(pidFile) ? alive(Number(read(pidFile))) : null;
    check('整组停止', !watchPid || cliAlive === null ? null
      : run.status === 'stopped' && leaderAlive === false && !cliAlive && !childAlive && before === after,
      { run: run.status, childAlive, cliAlive, leaderAlive, before, after, childPid: watchPid ?? null });
  });
}

try {
  version = probe('--version');
  check('版本', /\d+\.\d+/.test(version), version || '未取得版本');
  const help = probe('exec', '--help');
  const missing = ['--model', '--cd', '--json', '--sandbox', '--config', '--skip-git-repo-check'].filter(flag => !help.includes(flag));
  check('参数', !missing.length, { missing, resume: /\bresume\b/.test(help), fork: /\bfork\b/.test(help), disable: help.includes('--disable') });
  const known = discoverCodexModels();
  let listed = [];
  try {
    listed = JSON.parse(read(join(codexHome(), 'models_cache.json'))).models
      .filter(m => m.visibility !== 'hide' && m.supported_in_api !== false && known.models.includes(m.slug)).map(m => m.slug);
  } catch { /* Configured model alone is not a list. */ }
  save('models.json', listed);
  check('模型列表', listed.length ? true : null, { source: 'models_cache.json', count: listed.length });
  model = opt.model ?? known.defaultModel;
  const features = probe('features', 'list');
  const flags = ['-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true'];
  for (const name of ['multi_agent', 'multi_agent_v2']) {
    if (help.includes('--disable') && features.split('\n').some(line => line.trim().split(/\s+/)[0] === name)) flags.push('--disable', name);
  }
  const planned = active && bin && model && model !== 'default' && !missing.length ? (flags.includes('--disable') ? 6 : 5) : 0;
  console.log(`计划发起 ${planned} 次执行器调用（上限，真实模型${opt.live ? `已启用：${model}，强度 ${opt.effort}` : '关闭'}）`);
  if (planned) {
    if (!flags.includes('--disable')) check('禁用子 agent', null, '找不到可用的禁用开关，跳过派生请求');
    await exercise(flags);
  }
  const report = { arm, version, commit, planned, calls, checks };
  for (const [level, names] of Object.entries(levels)) {
    for (const name of names) {
      if (!checks[name]) check(name, null, !active ? '未开启行为检查' : !model ? '缺少模型，请指定 --model' : '前置条件未满足');
      const item = checks[name];
      item.level = level;
      console.log(level, name, item.verdict, JSON.stringify(item.evidence));
    }
  }
  save('report.json', report);
  console.log(out);
  if (Object.values(checks).some(c => (c.level === '必须' && active || c.level === '免费') && c.verdict !== '通过')) process.exitCode = 1;
} finally {
  if (app) {
    await app.runner.shutdown();
    if (app.server.listening) await new Promise(done => app.server.close(done));
    app.store.close();
  }
  rmSync(temp, { recursive: true, force: true });
}
