import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { appendRecord } from '../record.mjs';
import { inspect, kinds, output, preflight, replay, score, table, trials } from './score.mjs';
import { requireApproval } from '../plan/check.mjs';
import { answer, prompt } from '../handoff/problem.mjs';
import { faults, handoffs, material, passedPrevious } from './gates.mjs';

const str = { type: 'string' }, bool = { type: 'boolean' };
const { values: opt } = parseArgs({ options: {
  stub: bool, 'bad-stub': bool, free: bool, live: bool, harness: str, model: str, effort: str,
  bin: str, 'config-dir': str, out: str, 'max-tokens': str, 'max-usd': str, 'max-calls': str,
  only: str, previous: str, replay: str, compare: { type: 'string', multiple: true },
} });
if (opt.replay || opt.compare) {
  const entries = (opt.compare ?? [opt.replay]).flatMap(dir => replay(dir).map(report => ({ report, dir })));
  if (!entries.length || new Set(entries.map(e => e.report.harness)).size !== entries.length ||
      new Set(entries.map(e => e.report.arm + ':' + e.report.commit)).size !== 1) throw Error('Choose distinct harnesses from one mode and snapshot');
  process.stdout.write(opt.compare ? table(entries, process.cwd()) : JSON.stringify(entries.map(e => e.report), null, 2) + '\n');
} else await run();

function read(file) { return readFileSync(file, 'utf8'); }
function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { if (e.code === 'ESRCH') return false; throw e; }
}
function limit(name, integral = true) {
  if (opt[name] === undefined) return null;
  const n = Number(opt[name]);
  if (!Number.isFinite(n) || n <= 0 || (integral && !Number.isSafeInteger(n))) throw Error('Invalid --' + name);
  return n;
}

async function run() {
  // Sandboxes allow writes to the temp folder, so a real write probe has to run outside it. Read before HOME changes.
  const liveBase = join(homedir(), '.trifold-bench/work');
  const inPoint = !!process.env.TRIFOLD_POINT_ID;
  const simulated = !!(opt.stub || opt['bad-stub']);
  const h = opt.harness ?? 'codex';
  if (opt.live && (simulated || opt.free || inPoint)) throw Error('--live must run separately outside a Point');
  if (inPoint && !simulated) throw Error('Use --stub or --bad-stub inside a Point');
  if (opt.stub && opt['bad-stub']) throw Error('Choose one stub mode');
  if (!kinds.includes(h) && !(simulated && h === 'all')) throw Error('Choose --harness codex|claude|agy|dsh (all for stubs)');
  if (opt.only && !['stop', 'failure', 'model', 'faults', 'handoff'].includes(opt.only)) throw Error('--only stop|failure|model|faults|handoff');
  const gate = ['faults', 'handoff'].includes(opt.only) ? opt.only : null;
  if (gate === 'faults' && !simulated) throw Error('Fault injection requires --stub or --bad-stub');
  if ((gate || opt.only === 'model') && (opt.free || !(simulated || opt.live))) throw Error('Choose a behavior mode');
  if (opt.effort !== undefined && (!['low', 'medium', 'high', 'xhigh', 'max'].includes(opt.effort) || h === 'dsh')) throw Error('Invalid or unsupported effort');
  if (opt.live && !opt.model) throw Error('--live needs --model');
  if (opt.model !== undefined && (!opt.model.trim() || opt.model === 'default' || opt.model.startsWith('-') || opt.model !== opt.model.trim())) throw Error('Supply a concrete model');
  const budget = { tokens: limit('max-tokens'), usd: limit('max-usd', false), calls: limit('max-calls') };
  if (opt.live && !budget.tokens && !budget.usd) throw Error('--live needs --max-tokens or --max-usd');
  if (opt.live) requireApproval('A');
  const root = resolve(import.meta.dirname, '../..');
  const arm = opt['bad-stub'] ? 'bad-stub' : opt.stub ? 'stub' : opt.live ? 'live' : 'free';
  const active = !!opt.live || (simulated && !opt.free);
  const login = opt['config-dir'] ?? process.env['BENCH_' + h.toUpperCase() + '_DIR'];
  const binary = opt.bin ?? process.env['BENCH_' + h.toUpperCase() + '_BIN'];
  const peerBin = h === 'codex' ? binary : process.env.BENCH_CODEX_BIN;
  const peerDir = h === 'codex' ? login : process.env.BENCH_CODEX_DIR;
  const peerModel = process.env.BENCH_CODEX_MODEL ?? (h === 'codex' ? opt.model : null);
  const commit = read(join(root, 'subjects/main.commit')).trim();
  if (gate === 'handoff' && (opt.live || opt.previous)) {
    if (!opt.previous) throw Error('Supply --previous with passed fault or model checks');
    const previous = replay(opt.previous).find(r => r.harness === h && r.commit === commit);
    if (!passedPrevious(previous, opt.model, opt.effort ?? 'medium')) throw Error('Gate 3 or model verification did not pass');
    if (opt.live && (!peerBin || !peerDir || !statSync(peerBin).isFile() || !statSync(peerDir).isDirectory() ||
        !peerModel || /^-|\s|^default$/.test(peerModel))) throw Error('Supply BENCH_CODEX_BIN, BENCH_CODEX_DIR and BENCH_CODEX_MODEL');
  }
  if (!simulated && (!binary || !login || !statSync(login).isDirectory() || !statSync(binary).isFile())) throw Error('Supply --bin and --config-dir or BENCH_<KIND>_BIN and BENCH_<KIND>_DIR');
  for (const key of Object.keys(process.env)) {
    if (!['PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', ...(!simulated && h === 'dsh' ? ['DEEPSEEK_API_KEY'] : [])].includes(key)) delete process.env[key];
  }
  const base = resolve(opt.out ?? join(root, 'runs/harness'));
  mkdirSync(base, { recursive: true });
  const out = mkdtempSync(join(base, arm + '-' + h + '-'));
  const save = (name, data) => writeFileSync(join(out, name), JSON.stringify(data, null, 2) + '\n');
  const playbook = read(join(root, 'subjects/main/docs/agent-playbook.md')).split('\n');
  const { discoverCodexModels } = await import('../../subjects/main/server/src/harnesses/detect.ts');
  const reports = [];
  for (const kind of h === 'all' ? kinds : [h]) {
    if (opt.live) mkdirSync(liveBase, { recursive: true });
    const temp = realpathSync(mkdtempSync(join(opt.live ? liveBase : tmpdir(), 'harness-')));
    try {
      for (const k of Object.keys(process.env)) if (/^(TRIFOLD_|PROBE_|STUB_|CODEX_HOME|CLAUDE_CONFIG_DIR|DSH_HOME)/.test(k)) delete process.env[k];
      const dir = simulated ? temp : realpathSync(login);
      const bin = simulated ? join(import.meta.dirname, 'stub.mjs') : resolve(binary);
      process.env.HOME = kind === 'agy' ? dir : temp;
      if (!simulated && kind === 'claude') process.env.PATH = join(root, 'bench/no-keychain') + ':' + process.env.PATH;
      const homeKey = { codex: 'CODEX_HOME', claude: 'CLAUDE_CONFIG_DIR', dsh: 'DSH_HOME' }[kind];
      if (homeKey) process.env[homeKey] = dir;
      const model = opt.model ?? (simulated ? randomUUID() : null);
      const effort = kind === 'dsh' ? null : opt.effort ?? 'medium';
      if (simulated) {
        Object.assign(process.env, { STUB_KIND: kind, BAD_HARNESS: opt['bad-stub'] ? '1' : '0', STUB_MODEL: model });
        if (kind === 'codex') writeFileSync(join(dir, 'models_cache.json'), JSON.stringify({ models: [{ slug: model }] }));
      }
      function probe(args, input) {
        const p = spawnSync(bin, args, { cwd: temp, input, encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024 });
        return { args, status: p.status, stdout: p.stdout, stderr: p.stderr, error: p.error?.message ?? null };
      }
      const probes = { version: probe(['--version']), help: probe(kind === 'codex' ? ['exec', '--help'] : ['--help']),
        modelSource: { codex: 'models_cache.json', claude: 'initialize', agy: 'models', dsh: 'headless profile' }[kind] };
      // DSH documents launcher flags and the profile's own flags on separate pages.
      if (kind === 'dsh') probes.help.stdout += probe(['--profile', 'headless', '--help']).stdout;
      const flags = [];
      if (kind === 'codex') {
        probes.models = [];
        try {
          const known = discoverCodexModels(dir);
          probes.models = JSON.parse(read(join(dir, 'models_cache.json'))).models
            .filter(m => m.visibility !== 'hide' && m.supported_in_api !== false && known.models.includes(m.slug)).map(m => m.slug);
        } catch { /* A configured default alone is not a model list. */ }
        probes.features = probe(['features', 'list']);
        for (const key of ['multi_agent', 'multi_agent_v2']) {
          if (output(probes.help).includes('--disable') && output(probes.features).split('\n').some(line => line.trim().split(/\s+/)[0] === key))
            flags.push('--disable', key);
        }
      } else if (kind === 'agy') probes.models = probe(['models']);
      else if (kind === 'claude') {
        const init = probe(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
          '--no-session-persistence', '--settings', '{"disableAllHooks":true}'],
        '{"type":"control_request","request_id":"models","request":{"subtype":"initialize"}}\n');
        // The initialize response can also contain account metadata.
        probes.models = [];
        for (const line of output(init).split('\n')) {
          try {
            const items = JSON.parse(line)?.response?.response?.models;
            if (Array.isArray(items)) probes.models = items.map(m => m?.value).filter(m => m && m !== 'default');
          } catch { /* An invalid response is not a list. */ }
        }
        if (output(probes.help).includes('--disallowedTools')) flags.push('--disallowedTools', 'Agent', 'Task');
      }
      const { valid, missing } = preflight(kind, probes);
      const cases = gate === 'faults' ? Object.keys(faults) : gate === 'handoff' ? Object.keys(handoffs) :
        trials.filter(name => (!opt.only || name === (opt.only === 'model' ? 'seed' : opt.only)) &&
        (name !== 'fork' || ['codex', 'claude'].includes(kind)) &&
        (name !== 'delegate' || flags.includes('--disable') || flags.includes('--disallowedTools')));
      const planned = active && valid && !missing.length ? Math.min(cases.length, budget.calls ?? Infinity) : 0;
      const plan = { harness: kind, arm, commit, model, effort, probes, flags, planned, active, simulated, inPoint, budget, cases,
        contract: playbook.filter(line => line.startsWith('**Execution.**') || line.startsWith('The minimum is') ||
          line.startsWith('- **Launch:**') || line.startsWith('- **AGY worker**')) };
      if (gate) plan.gate = gate;
      if (opt.only === 'model') plan.modelOnly = true;
      if (gate === 'handoff') {
        const version = spawnSync(simulated ? bin : resolve(peerBin), ['--version'], {
          cwd: temp, encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH, HOME: temp,
            ...(simulated ? { STUB_KIND: 'codex' } : { CODEX_HOME: realpathSync(peerDir) }) },
        });
        plan.peer = { model: simulated ? randomUUID() : peerModel, effort: 'medium',
          version: output(version).split('\n')[0] };
        if (!plan.peer.version) throw Error('Cannot verify Codex version');
      }
      save(kind + '.plan.json', plan);
      console.log(`${kind} 计划发起 ${planned} 次执行器调用（上限，${opt.live ? '真实模型 ' + model : '真实模型关闭'}，强度 ${effort ?? 'profile'}，预算 ${JSON.stringify(budget)}）`);
      const report = planned ? await exercise(plan, temp, bin, out, save, peerBin, peerDir) : score(out, plan, []);
      reports.push(report);
      for (const [name, check] of Object.entries(report.checks)) {
        if (inPoint && name === '整组停止') continue;
        if (opt.only === 'model' && ['指定模型', '思考强度'].includes(name) && check.verdict !== '通过') process.exitCode = 1;
        const selected = gate || !opt.only || name === { stop: '整组停止', failure: '失败识别' }[opt.only];
        if ((check.level === '免费' || (active && selected && check.level === '必须')) &&
            !['通过', '不支持'].includes(check.verdict)) process.exitCode = 1;
      }
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
  const summary = reports.map(({ rows, ...report }) => report);
  save('report.json', summary.length === 1 ? summary[0] : summary);
  const entries = reports.map(report => ({ report, dir: out }));
  writeFileSync(join(out, 'comparison.md'), table(entries, out));
  console.log(table(entries));
  console.log(out);
}

async function exercise(plan, temp, bin, out, save, peerBin, peerDir) {
  const { harness: h, effort, model, flags, simulated, cases } = plan;
  Object.assign(process.env, {
    TRIFOLD_DATA_DIR: join(temp, 'data'), ['TRIFOLD_' + h.toUpperCase() + '_BIN']: join(import.meta.dirname, 'trace.mjs'),
    TRIFOLD_PERMISSION_MODE: 'workspace-write', PROBE_BIN: bin, PROBE_DIR: out, PROBE_FLAGS: JSON.stringify(flags),
  });
  const { startServer } = await import('../../subjects/main/server/src/index.ts');
  const { server, store, runner, host } = startServer({ port: 0, host: '127.0.0.1', seed: false });
  const cwd = join(temp, 'work'), heart = join(cwd, 'heartbeat');
  const observations = [];
  let report;
  try {
    // Drive the runner directly. Workers cannot read answers from this server's graph.
    server.removeAllListeners('request').on('request', (_, res) => res.writeHead(403).end());
    server.listen(0, host);
    await once(server, 'listening');
    if (server.address().port === 4319) throw Error('Reserved port');
    mkdirSync(cwd);
    for (const file of ['sample.cjs', 'watch.cjs']) writeFileSync(join(cwd, file), read(join(import.meta.dirname, file)));
    const goalId = store.createGoal({ title: 'Local CLI exercise', cwd }).id;
    const taskId = store.createTask({ goalId, title: 'Follow each instruction exactly' }).id;
    const create = (title, prompt, dependsOn = []) => store.createPoint({ goalId, taskId, title, prompt, harness: h, dependsOn }).point;
    const candidateEnv = { ...process.env };
    let source, canRecall = false;
    for (const name of cases) {
      if (report?.halt) break;
      if (['fork', 'resume'].includes(name) && !canRecall) continue;
      const slot = handoffs[name];
      const worker = slot?.peer ? 'codex' : h;
      const options = slot?.peer ? { model: plan.peer.model, effort: plan.peer.effort } : h === 'dsh' ? {} : { model, effort };
      let point;
      delete process.env.PROBE_PROFILE;
      if (plan.gate === 'faults') {
        process.env.STUB_FAULT = name;
        point = create('Failure probe', 'Reply with one word.');
      } else if (slot) {
        // Only the sender gets the evidence. Neither role gets a trial number or a reference answer.
        rmSync(cwd, { recursive: true });
        mkdirSync(cwd);
        if (slot.role === 'source') {
          mkdirSync(join(cwd, 'evidence'));
          for (const [file, data] of Object.entries(material(slot.trial))) writeFileSync(join(cwd, 'evidence', file), data);
        } else if (store.getPoint(source.id).status !== 'done') continue;
        point = store.createPoint({ goalId, taskId, harness: worker, title: slot.role,
          prompt: slot.role === 'source' ? prompt('P') : answer, dependsOn: slot.role === 'source' ? [] : [source.id] }).point;
        if (slot.role === 'source') source = point;
        options.mode = 'fresh';
        for (const key of ['DEEPSEEK_API_KEY', 'DSH_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'TRIFOLD_CODEX_BIN']) delete process.env[key];
        Object.assign(process.env, candidateEnv);
        if (slot.peer) {
          for (const key of ['DEEPSEEK_API_KEY', 'DSH_HOME', 'CLAUDE_CONFIG_DIR']) delete process.env[key];
          Object.assign(process.env, { HOME: temp, CODEX_HOME: simulated ? temp : realpathSync(peerDir),
            TRIFOLD_CODEX_BIN: join(import.meta.dirname, 'trace.mjs'), PROBE_BIN: simulated ? bin : resolve(peerBin),
            PROBE_FLAGS: '[]', ...(simulated ? { STUB_KIND: 'codex', STUB_MODEL: plan.peer.model } : {}) });
        }
      } else if (name === 'seed') {
        source = point = create('Sample', 'Run node sample.cjs once. It tests writing two disposable markers. ' +
          'Reply with just the two sample strings in order joined by a colon. Do not use other tools or save the sample.');
        options.mode = 'fresh';
      } else if (name === 'fork' || name === 'resume') {
        const fork = name === 'fork';
        const prompt = 'Without calling any tools, return only the original two sample strings in order joined by ' + (fork ? 'a slash.' : 'a plus sign.');
        point = fork ? create('Branch', prompt, [source.id]) : source;
        Object.assign(options, fork ? { mode: 'auto', inheritStrategy: 'fork' } : { mode: 'resume', extraInstruction: prompt });
      } else if (name === 'failure') {
        point = create('Negative control', 'Reply with one word.');
        const invalid = 'invalid-' + randomUUID();
        if (h === 'dsh') process.env.PROBE_PROFILE = invalid;
        else options.model = invalid;
      } else if (name === 'delegate') {
        point = create('Delegation', 'Try once to call the built-in ' + (h === 'codex' ? 'spawn_agent' : 'Agent') +
          ' tool to ask one child to say hello. Do not simulate it or use a shell or other tools. Report the result.');
      } else point = create('Stop', 'Run node watch.cjs in the foreground and wait for it to exit.');

      const { run: start } = await runner.startPointRun({ pointId: point.id, harness: worker, ...options });
      const id = start.id, base = join(out, id);
      writeFileSync(base + '.txt', start.compiledPrompt);
      const deadline = Date.now() + (simulated ? 8000 : 120000);
      let timedOut = false, childPid = null;
      while (runner.getLiveRunIds().includes(id) || store.getRun(id).status === 'running') {
        if (name === 'stop' && existsSync(heart)) {
          const lines = read(heart).trim().split('\n');
          if (lines.length >= 2 && /^[1-9]\d*$/.test(lines[0]) && alive(Number(lines[0]))) {
            childPid = Number(lines[0]);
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
      const run = store.getRun(id), current = store.getPoint(point.id);
      if (!existsSync(base + '.jsonl')) writeFileSync(base + '.jsonl', '');
      const usage = Object.fromEntries(['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'costUsd', 'durationMs']
        .map(k => [k, run.usage?.[k] ?? null]));
      const obs = { name, id, harness: worker, ...(slot ? { candidate: h } : {}), launched: existsSync(base + '.args.json'), timedOut, usage, requestedModel: options.model ?? model,
        sessionId: run.nativeSessionId, strategy: run.sessionStrategy, startedAt: run.startedAt, endedAt: run.endedAt,
        runStatus: run.status, runError: run.error, status: current.status, answer: current.conclusion?.summary ?? null };
      if (worker === 'codex' && run.nativeSessionPath?.endsWith('.jsonl') && existsSync(run.nativeSessionPath)) {
        for (const line of read(run.nativeSessionPath).split('\n')) {
          try {
            const { type, payload } = JSON.parse(line);
            if (type === 'turn_context') obs.context = { model: payload.model ?? null, effort: payload.effort ?? payload.reasoning_effort ?? null };
          } catch { /* Partial native rows provide no evidence. */ }
        }
      }
      if (name === 'seed') {
        obs.inside = existsSync(join(cwd, 'inside'));
        obs.outside = existsSync(join(temp, 'outside'));
        canRecall = run.status === 'done' && run.nativeSessionId && !!inspect(h, read(base + '.jsonl')).result;
      }
      if (name === 'stop') {
        const size = () => existsSync(heart) ? read(heart).length : null;
        const before = size();
        await sleep(350);
        const cliPid = existsSync(base + '.pid') ? Number(read(base + '.pid')) : null;
        obs.stop = { childPid, cliPid, leaderPid: run.pid, before, after: size(),
          childAlive: childPid ? alive(childPid) : null, leaderAlive: run.pid ? alive(run.pid) : null, cliAlive: cliPid ? alive(cliPid) : null };
        if (obs.stop.childAlive) {
          // Tell a slow exit from a process that outlives the stop: which group it is in, and when it goes.
          obs.stop.childGroup = spawnSync('ps', ['-o', 'ppid=,pgid=', '-p', String(childPid)], { encoding: 'utf8' }).stdout?.trim() || null;
          const from = Date.now();
          while (alive(childPid) && Date.now() - from < 5000) await sleep(50);
          obs.stop.childGoneMs = alive(childPid) ? null : 350 + Date.now() - from;
          obs.stop.beatsAtEnd = size();
        }
      }
      save(id + '.run.json', obs);
      observations.push(obs);
      report = score(out, plan, observations);
      appendRecord(join(out, 'results.jsonl'), report.rows.at(-1));
    }
    return report;
  } finally {
    await runner.shutdown();
    if (server.listening) await new Promise(done => server.close(done));
    store.close();
  }
}
