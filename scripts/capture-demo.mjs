// npm run build:web && node scripts/capture-demo.mjs
// Requires Node 24, Chrome (override with CHROME_PATH) and python3 with Pillow.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../server/src/index.ts';

const root = dirname(import.meta.dirname);
const pythonHome = process.env.HOME; // Preserve user-installed Pillow outside the isolated demo home.
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const host = '127.0.0.1';
let origin;
const cwd = '/workspace/acme-billing';

async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(origin + '/api' + path, body === undefined ? {} : {
    method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${data.error}`);
  return data;
}

function saveResult(point, summary, artifacts = []) {
  return api('/points/' + point.id, {
    status: 'done', staleReason: null,
    conclusion: { summary, source: 'human_edit', artifacts, highlights: [], updatedAt: new Date().toISOString() },
  }, 'PATCH');
}

async function seed(home) {
  const { goal } = await api('/goals', {
    title: 'Billing v2 rollout', cwd,
    description: 'Move checkout to Billing v2 without duplicate charges or slower payments.',
  });
  const base = '/goals/' + goal.id;
  const { tasks: [investigate] } = await api(base + '/graph');
  await api('/tasks/' + investigate.id, { title: 'Parallel audits' }, 'PATCH');
  const { task: ship } = await api(base + '/tasks', { title: 'Release plan' });

  // Import synthetic native transcripts so Trifold itself builds the runs and events.jsonl.
  async function session(task, title, harness, sessionId, rows) {
    const path = harness === 'codex'
      ? join(home, '.codex/sessions/2026/09/17', `rollout-2026-09-17T12-00-00-${sessionId}.jsonl`)
      : join(home, '.gemini/antigravity/brain', sessionId, 'transcript.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    const end = Date.now() - (task === investigate ? 4 : 0) * 60_000;
    writeFileSync(path, rows.map((row, i) => JSON.stringify({
      timestamp: new Date(end - (rows.length - i) * 60_000).toISOString(), ...row,
    })).join('\n') + '\n');
    const { point } = await api(base + '/import-native-session', {
      taskId: task.id, harness, title, sessionId, path,
    });
    await api('/points/' + point.id, { lockedByHuman: true }, 'PATCH');
    return point;
  }

  const audit = await session(investigate, 'Audit Stripe webhook idempotency', 'codex',
    '01999ac4-f687-7592-9bd1-bde285e6ab63', [
      { type: 'session_meta', payload: { cwd } },
      { type: 'event_msg', payload: { type: 'user_message', message: 'Verify that replayed Stripe events never post a second charge.' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: 'npm test -- webhook.replay' } },
      { type: 'response_item', payload: { type: 'function_call_output', output: '1,000 redeliveries · 1 ledger entry · 0 duplicate charges' } },
      { type: 'event_msg', payload: { type: 'agent_message', message: [
        '### No duplicate charges in 1,000 retries',
        '- Claim `event.id` and write the ledger entry in one transaction.',
        '- Return `200` on replay. See [stripe.ts:42](server/webhooks/stripe.ts#L42).',
      ].join('\n') } },
    ]);

  const benchmark = await session(investigate, 'Benchmark checkout latency', 'agy',
    'd7f09de5-8102-4893-b116-ff87a203cfc3', [
      { type: 'USER_INPUT', content: 'Measure checkout p99 under load and verify the retry flow on timeout.' },
      { tool_calls: [{ name: 'run_command', args: 'k6 run --vus 50 --duration 5m checkout.js' }] },
      { type: 'GENERIC', content: '12,000 checkouts · p50 96 ms · p95 218 ms · p99 318 ms' },
      { type: 'PLANNER_RESPONSE', content: 'Checkout p99 reached 318 ms, leaving 82 ms of headroom.' },
      { tool_calls: [{ name: 'run_command', args: 'npm test -- checkout.retry.spec.ts' }] },
      { type: 'GENERIC', content: '8 tests passed · 0 failures · 1 payment intent per order' },
      { type: 'PLANNER_RESPONSE', content: [
        '### p99: 318 ms across 12,000 checkouts',
        '- **50 concurrent users** sustained for five minutes.',
        '- Retry reuses the original `PaymentIntent`. All 8 timeout tests passed.',
      ].join('\n') },
    ]);

  const decision = 'Canary at 5%. Roll back if p99 exceeds 400 ms.';
  const { point: gate } = await api(base + '/points', {
    title: 'Set rollout guardrails', taskId: ship.id, prompt: decision, lockedByHuman: true,
  });
  await saveResult(gate, decision);
  const runbook = await session(ship, 'Write the migration runbook', 'codex',
    '01999ad5-c9a6-7a49-821f-7332d211b597', [
      { type: 'event_msg', payload: { type: 'user_message', message: 'Turn both audits and the rollout decision into a release checklist.' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: 'cat ops/billing/canary.yml' } },
      { type: 'response_item', payload: { type: 'function_call_output', output: 'flag: billing_v2\ncohort: customer_id\nmetric: checkout.p99' } },
    ]);
  const dependsOn = [audit.id, benchmark.id, gate.id];
  for (const fromPointId of dependsOn) {
    await api(base + '/edges', { fromPointId, toPointId: runbook.id });
  }
  for (const [target, level] of [[audit, 'index'], [benchmark, 'slice']]) {
    const result = await api(`/points/${target.id}/session?callerPointId=${runbook.id}&level=${level}`);
    assert(result.events.some(e => e.kind === 'tool_call'));
  }
  await saveResult(runbook, [
    '### Ready for a 5% canary',
    '1. Verify `event.id` deduplication in [stripe.ts:42](server/webhooks/stripe.ts#L42).',
    '2. Enable `billing_v2` for **5%** of customers. Baseline p99: **318 ms**.',
    '3. **Roll back automatically** if checkout `p99 > 400ms`.',
  ].join('\n'), ['ops/billing/runbook.md', 'ops/billing/canary.yml']);

  const graph = await api(base + '/graph');
  assert.equal(graph.points.length, 4);
  assert(graph.points.every(p => p.lockedByHuman && p.status === 'done' && !p.model));
  assert.deepEqual(graph.edges.filter(e => e.toPointId === runbook.id).map(e => e.fromPointId), dependsOn);
  assert.equal(graph.crossReads.length, 2);
  const plan = await api(`/points/${runbook.id}/context`);
  assert.equal(plan.sessionStrategy, 'fork_upstream');
  assert.deepEqual(plan.upstreams.map(u => u.delivery), ['inherited_prefix', 'card_and_read', 'inline_text']);
  const trace = await api(`/points/${runbook.id}/session?level=slice`);
  assert.deepEqual(trace.events.filter(e => e.kind === 'cross_read').map(e => e.targetPointId), [audit.id, benchmark.id]);
  return { audit, benchmark, runbook };
}

async function until(probe, description) {
  const deadline = Date.now() + 12_000;
  do {
    const result = await probe();
    if (result) return result;
    await sleep(50);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}

async function connect(browser) {
  const startup = join('profile', 'DevToolsActivePort');
  const url = await until(async () => {
    if (browser.exitCode !== null || browser.signalCode) {
      throw new Error(`Chrome exited before CDP startup (${browser.signalCode || browser.exitCode})`);
    }
    if (!existsSync(startup)) return;
    const port = readFileSync(startup, 'utf8').split('\n')[0];
    if (!port) return;
    const pages = await (await fetch(`http://${host}:${port}/json/list`)).json();
    return pages.find(page => page.type === 'page')?.webSocketDebuggerUrl;
  }, 'Chrome');
  const ws = new WebSocket(url);
  await once(ws, 'open', { signal: AbortSignal.timeout(10_000) });
  const pending = new Map();
  const errors = [];
  let seq = 0;
  ws.onmessage = ({ data }) => {
    const { id, result, error, method, params } = JSON.parse(data);
    if (id) {
      const { resolve, reject } = pending.get(id);
      pending.delete(id);
      if (error) reject(new Error(error.message));
      else resolve(result);
    } else if (method === 'Runtime.exceptionThrown') {
      errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
    } else if (method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(params.type)) {
      errors.push(params.args.map(arg => arg.value || arg.description).join(' '));
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
      errors.push(params.entry.text);
    }
  };
  ws.onclose = () => {
    for (const { reject } of pending.values()) reject(new Error('CDP disconnected'));
  };
  function send(method, params) {
    const id = ++seq;
    const reply = Promise.withResolvers();
    pending.set(id, reply);
    ws.send(JSON.stringify({ id, method, params }));
    return reply.promise;
  }
  async function evaluate(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || expression);
    return result.value;
  }
  const wait = expression => until(() => evaluate(expression), expression);
  await send('Log.enable');
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1560, height: 900, deviceScaleFactor: 2, mobile: false });
  await send('Emulation.setUserAgentOverride', {
    userAgent: (await send('Browser.getVersion')).userAgent, acceptLanguage: 'en-US',
  });
  await send('Page.navigate', { url: origin });
  await wait(`document.querySelectorAll('.tf-node-card').length === 4 && document.querySelector('.tf-sidebar [title="./.trifold"]') !== null`);
  await evaluate('document.fonts.ready.then(() => true)');

  async function capture(file) {
    const text = await evaluate(`[document.body.innerText,
      ...Array.from(document.querySelectorAll('input,textarea,select'), e => e.value),
      ...Array.from(document.querySelectorAll('[title]'), e => e.title)
    ].join('\\n')`);
    assert(text.includes(cwd));
    assert.doesNotMatch(text.replace('简体中文', ''), /\p{Script=Han}/u, 'Non-English demo copy');
    assert.doesNotMatch(text, /\/(?:Users|home|private|var|tmp)\/|gh[op]_|bnpm[.]byted/i);
    assert(!await evaluate(`!!document.querySelector('.tf-toast[data-tone="error"],select[aria-label="Choose model"] option[value]:not([value=""])')`));
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    assert.deepEqual(errors, [], 'Browser errors: ' + errors.join('; '));
    writeFileSync(file, Buffer.from(data, 'base64'));
  }
  return { send, evaluate, wait, capture, ws };
}

async function storyboard({ send, evaluate, wait, capture }, { audit, benchmark, runbook }) {
  const frames = [];
  async function frame(duration, file = `frame-${frames.length}.png`) {
    await capture(file);
    frames.push({ file, duration });
  }

  async function click(selector, label, pause = 140) {
    const pos = await evaluate(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find(e => e.textContent.includes(${JSON.stringify(label || '')}));
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
      if (el.contains(document.elementFromPoint(x, y))) return { x, y };
    })()`);
    assert(pos, `Missing or obscured: ${selector} ${label || ''}`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pos });
    if (pause) {
      frames.at(-1).move = pos;
      await sleep(180);
      await frame(pause);
      frames.at(-1).click = true;
    }
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...pos });
    }
  }

  await frame(950);
  await click('.tf-node-card', runbook.title, 240);
  await wait(`document.querySelector('.tf-drawer')?.innerText.includes('Summary + on-demand read')`);
  // Pan by half the drawer width to center the graph in the space left of it.
  const pan = deltaX => send('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x: 310, y: 230, deltaX: deltaX * 2, deltaY: 0,
  });
  await pan(280);
  await sleep(250);
  await frame(400);
  const scroll = await evaluate(`(() => {
    const section = document.querySelector('.tf-drawer .tf-md').closest('section');
    return section.getBoundingClientRect().top - section.parentElement.getBoundingClientRect().top;
  })()`);
  for (const progress of [0.1, 0.35, 0.65, 0.9, 1]) {
    await evaluate(`document.querySelector('.tf-drawer .tf-md').closest('section').parentElement.scrollTop = ${scroll * progress}`);
    if (progress < 1) await frame(50);
  }
  assert(await evaluate(`[...document.querySelectorAll('.tf-md-code')].some(e => e.textContent === 'stripe.ts:42')`),
    'Relative Markdown link was not rendered as a chip');
  assert(await evaluate(`document.querySelector('.tf-context-list').getBoundingClientRect().bottom <= innerHeight`),
    'Context composition clipped');
  assert.equal(await evaluate(`document.querySelectorAll('.tf-canvas-viewport svg > path[stroke*=link]').length`), 2);
  assert(await evaluate(`[...document.querySelectorAll('.tf-node-card')].every(e =>
    e.getBoundingClientRect().right < document.querySelector('.tf-drawer').getBoundingClientRect().left)`),
    'Drawer obscures graph');
  await click('[aria-label="Switch to dark mode"]', '', 0);
  await wait(`document.documentElement.dataset.theme === 'dark'`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 310, y: 230 });
  await sleep(240);
  await capture('trifold-hero-dark-en.png');
  await click('[aria-label="Switch to light mode"]', '', 0);
  await wait(`!document.documentElement.dataset.theme`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 310, y: 230 });
  await sleep(240);
  await frame(1500, 'trifold-hero-en.png');
  await click('.tf-drawer [role=tab]', 'Session');
  await wait(`document.querySelector('.tf-drawer')?.innerText.includes('exec_command')`);
  await frame(950);
  await click('.tf-drawer button.tf-badge-xread', benchmark.title);
  await wait(`document.querySelector('.tf-drawer')?.innerText.includes('k6 run')`);
  await sleep(180);
  await frame(1000);

  await click('.tf-node-card', audit.title);
  await wait(`document.querySelector('#drawer-prompt')?.value === ${JSON.stringify(audit.prompt)}`);
  await sleep(180);
  await frame(460);
  await click('#drawer-prompt');
  await evaluate(`document.activeElement.setSelectionRange(${audit.prompt.length}, ${audit.prompt.length})`);
  for (const text of ['\nAlso', ' test', ' delayed', ' retries', ' after', ' 24h.']) {
    await send('Input.insertText', { text });
    await frame(100);
  }
  await click('.tf-drawer button', 'Save');
  // A brief edit invalidates *both* the audit and its dependent. Show the audit's
  // revised result before the final shot; don't fake a downstream-only counter.
  await wait(`document.querySelectorAll('.tf-node-card[data-status=stale]').length === 2`);
  await sleep(180);
  await frame(450);
  await saveResult(audit,
    '### No duplicate charges after 24h\n- Replayed 1,000 delayed events. Each `event.id` produced one ledger entry.');
  await wait(`document.querySelector('.tf-commandbar-wrap')?.innerText.includes('Rerun stale (1)') &&
    document.querySelector('.tf-node-card[data-status=stale]')?.innerText.includes(${JSON.stringify(runbook.title)})`);
  await sleep(200);
  await frame(600);
  await click('[aria-label="Close point panel"]');
  await wait(`!document.querySelector('.tf-drawer')`);
  await pan(-280);
  await sleep(240);
  await frame(1500);
  return frames;
}

function encode(frames) {
  execFileSync('python3', ['-c', String.raw`
import json, sys
from PIL import Image, ImageDraw

shots = json.load(sys.stdin)
# A single adaptive palette keeps static text identical between frames.
sheet = Image.new('RGB', (1560, 900 * len(shots)))
for i, shot in enumerate(shots):
    with Image.open(shot['file']) as im:
        sheet.paste(im.resize((1560, 900), Image.Resampling.LANCZOS), (0, i * 900))
sheet = sheet.quantize(colors=256)
cursor = Image.new('RGBA', (80, 100))
ImageDraw.Draw(cursor).polygon([(4,4),(4,79),(22,61),(37,96),(52,89),(36,56),(66,56)],
                               fill='#171717', outline='white', width=5)
cursor = cursor.resize((20,25), Image.Resampling.LANCZOS)
frames, delays = [], []
def add(image, duration, x, y, click=False):
    im = image.copy()
    # Only composite the moving pointer, not another full-frame quantization.
    left, top = round(x)-14, round(y)-14
    sprite = Image.new('RGBA', (35, 40))
    if click:
        ImageDraw.Draw(sprite).ellipse((1,1,27,27), outline='#0070f3', width=2)
    sprite.alpha_composite(cursor, (13,13))
    tile = im.crop((left, top, left+35, top+40)).convert('RGB')
    tile.paste(sprite, mask=sprite)
    mask = sprite.getchannel('A').point(lambda a: 255 if a else 0)
    im.paste(tile.quantize(palette=sheet, dither=Image.Dither.NONE), (left, top), mask)
    frames.append(im)
    delays.append(duration)

x, y = 780, 400
for i, shot in enumerate(shots):
    image = sheet.crop((0, 900*i, 1560, 900*(i+1)))
    add(image, shot['duration'], x, y, shot.get('click'))
    if 'move' in shot:
        u, v = shot['move']['x'], shot['move']['y']
        for step in range(1, 8):
            t = step / 8
            t = t*t*(3-2*t)
            add(image, 40, x+(u-x)*t, y+(v-y)*t)
        x, y = u, v
assert 10000 <= sum(delays) <= 12000
frames[0].save('trifold-demo-en.gif', save_all=True, append_images=frames[1:], duration=delays,
               loop=0, optimize=True, disposal=1)
print(f'{len(frames)} frames, {sum(delays)/1000:.2f}s')
`], { input: JSON.stringify(frames), stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, HOME: pythonHome } });
}

assert(existsSync(join(root, 'dist/web/index.html')), 'Run npm run build:web first');
try {
  execFileSync('python3', ['-c', 'from PIL import Image, ImageDraw; assert Image.Resampling.LANCZOS']);
} catch {
  throw new Error('Demo capture requires python3 with Pillow 9.1 or newer.');
}
const home = mkdtempSync(join(tmpdir(), 'trifold-demo-'));
// Resolve the sidebar's relative data directory and both native-session roots under one temporary tree.
process.chdir(home);
process.env.HOME = home;
process.env.TRIFOLD_DATA_DIR = './.trifold';
const { server, store, runner } = startServer({ host, port: 0, seed: false });
// Keep health checks away from the host's binaries, model settings and sessions.
runner.detectHarnesses = async () => ['codex', 'agy'].map(kind => ({
  kind, available: true, binaryPath: null, version: null, defaultModel: '', models: [], efforts: ['high'], defaultEffort: 'high',
}));
let browser;
try {
  server.listen(0, host);
  await once(server, 'listening');
  origin = `http://${host}:${server.address().port}`;
  const points = await seed(home);
  console.log('Verified four locked points, three context deliveries and two session reads');
  browser = spawn(chrome, [
    '--headless', '--use-mock-keychain', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions', '--disable-gpu', '--hide-scrollbars',
    '--force-color-profile=srgb', '--window-size=1560,900', '--user-data-dir=' + join(home, 'profile'),
    ...(chrome.endsWith('chrome-headless-shell') ? ['--single-process'] : []), 'about:blank',
  ], { stdio: 'ignore', env: { HOME: home, TMPDIR: home, PATH: process.env.PATH } });
  await once(browser, 'spawn');
  const page = await connect(browser);
  const frames = await storyboard(page, points);
  page.ws.close();
  encode(frames);
  assert(statSync('trifold-demo-en.gif').size <= 1_800_000, 'GIF exceeds 1.8 MB');
  const assets = join(root, 'docs/assets');
  mkdirSync(assets, { recursive: true });
  for (const name of ['trifold-hero-en.png', 'trifold-hero-dark-en.png', 'trifold-demo-en.gif']) {
    copyFileSync(name, join(assets, name));
    console.log(name, statSync(name).size, 'bytes');
  }
} finally {
  if (browser?.kill()) await once(browser, 'exit');
  server.close();
  server.closeAllConnections();
  store.close();
  process.chdir(root);
  rmSync(home, { recursive: true, force: true });
}
