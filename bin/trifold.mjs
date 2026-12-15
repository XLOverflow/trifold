#!/usr/bin/env node
import { constants, copyFileSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const usage = `Usage: trifold <command>
  graph [--goal <id>]
  read-session <pointId> [--level card|index|slice] [--from 0] [--limit 30] [--query '...']
                         [--max-chars N] [--event-index N] [--include-raw]
  spawn-point --task <id> --title '...' --prompt '...' [--harness codex|agy|claude] [--depends-on id1,id2]
              [--insert-before id1,id2]
  link <fromPointId> <toPointId>
  ask-human --question '...' [--options 'A|B|C']
  commit --summary '...' [--artifacts 'a,b'] [--highlights 'h1|h2']
  install-skill [--dir <path>]  Write SKILL.md in this directory (default: ~/.agents/skills/trifold)
  mcp | serve`;

const string = { type: 'string' };
const strings = { type: 'array', items: string };
const tool = (name, description, properties, required = []) => ({
  name: 'trifold_' + name, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

// CLI and MCP share the same input contract and HTTP client.
export const tools = [
  tool('graph', 'Read the current or specified goal graph.', { goalId: string }),
  tool('read_session', 'Read a point card with event count, an index, or a slice. Records the calling point.', {
    pointId: string, level: { ...string, enum: ['card', 'index', 'slice'] },
    from: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 200 }, query: string,
    maxChars: { type: 'integer', minimum: 1, description: 'Event text budget (index: 4000, slice: 8000).' },
    eventIndex: { type: 'integer', minimum: 0, description: 'Read one full event by its index, ignoring filters and paging. Set maxChars to cap it.' },
    includeRaw: { type: 'boolean', description: 'Include original raw payloads (off by default).' },
  }, ['pointId']),
  tool('spawn_point', 'Create a point after dependsOn and before insertBefore, preserving existing edges.', {
    goalId: string, taskId: string, title: string, prompt: string, harness: { ...string, enum: ['codex', 'agy', 'claude'] },
    dependsOn: strings, insertBefore: strings,
  }, ['taskId', 'title', 'prompt']),
  tool('link_points', 'Link points: toPoint builds on fromPoint.', {
    goalId: string, fromPointId: string, toPointId: string,
  }, ['fromPointId', 'toPointId']),
  tool('ask_human', 'Pause the calling point for a human decision.', { question: string, options: strings }, ['question']),
  tool('commit', 'Commit a conclusion for the calling point.', {
    summary: string, artifacts: strings, highlights: strings,
  }, ['summary']),
];

async function request(path, body) {
  const base = (process.env.TRIFOLD_API_URL || 'http://127.0.0.1:4319').replace(/\/+$/, '');
  const response = await fetch(base + '/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function id(value) {
  if (!value || value === '.' || value === '..') throw new Error('Invalid identifier');
  return encodeURIComponent(value);
}

async function resolveGoal(args, caller) {
  const explicit = args.goalId || process.env.TRIFOLD_GOAL_ID;
  if (explicit) return explicit;
  const { goals } = await request('goals');
  if (!goals.length) throw new Error('No goals found');
  const pointId = args.fromPointId || caller;
  if (goals.length === 1 || (!args.taskId && !pointId)) return goals[0].id;
  for (const goal of goals) {
    const graph = await request(`goals/${id(goal.id)}/graph`);
    if (args.taskId ? graph.tasks.some(t => t.id === args.taskId) : graph.points.some(p => p.id === pointId)) return goal.id;
  }
  throw new Error('No matching goal for this task or point');
}

export async function callTool(name, args = {}) {
  const schema = tools.find(t => t.name === name)?.inputSchema;
  if (!schema) throw new Error('Unknown tool: ' + name);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected object arguments');
  for (const key of schema.required) {
    if (typeof args[key] !== 'string' || !args[key].trim()) throw new Error(key + ' is required');
  }
  for (const [key, value] of Object.entries(args)) {
    const rule = schema.properties[key];
    const valid = rule?.type === 'array' ? Array.isArray(value) && value.every(v => typeof v === 'string')
      : rule?.type === 'integer' ? Number.isSafeInteger(value) && value >= rule.minimum && value <= (rule.maximum ?? Infinity)
      : rule?.type === 'boolean' ? typeof value === 'boolean'
      : rule?.type === 'string' && typeof value === 'string' && (!rule.enum || rule.enum.includes(value));
    if (!valid) throw new Error('Invalid argument: ' + key);
  }

  const caller = process.env.TRIFOLD_POINT_ID;
  switch (name) {
    case 'trifold_read_session': {
      const { pointId, ...filters } = args;
      const params = new URLSearchParams({ level: 'index', from: 0, limit: 30, ...filters });
      if (filters.eventIndex !== undefined) params.set('level', 'slice');
      if (caller) params.set('callerPointId', caller);
      return request(`points/${id(pointId)}/session?${params}`);
    }
    case 'trifold_commit':
    case 'trifold_ask_human': {
      if (!caller) throw new Error('TRIFOLD_POINT_ID is required');
      const runId = process.env.TRIFOLD_RUN_ID;
      if (!runId) throw new Error('TRIFOLD_RUN_ID is required');
      return request(`points/${id(caller)}/agent/${name === 'trifold_commit' ? 'commit' : 'ask-human'}`, { ...args, runId });
    }
    default: {
      const goal = id(await resolveGoal(args, caller));
      if (name === 'trifold_graph') return request(`goals/${goal}/graph`);
      const { goalId, ...body } = args;
      if (caller) body.callerPointId = caller;
      if (process.env.TRIFOLD_RUN_ID) body.runId = process.env.TRIFOLD_RUN_ID;
      return request(`goals/${goal}/${name === 'trifold_spawn_point' ? 'points' : 'edges'}`, body);
    }
  }
}

async function main([command, ...argv]) {
  if (!command || ['--help', '-h', 'help'].includes(command)) return console.log(usage);
  if (command === 'install-skill') {
    const { values: { dir } } = parseArgs({ args: argv, options: { dir: string } });
    if (dir !== undefined && !dir.trim()) throw new Error('--dir requires a directory');
    const target = dir === undefined ? join(homedir(), '.agents', 'skills', 'trifold') : resolve(dir);
    mkdirSync(target, { recursive: true });
    const path = join(target, 'SKILL.md');
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Refusing to replace symbolic link: ' + path);
    }
    const temp = join(target, `.SKILL.md.${crypto.randomUUID()}.tmp`);
    copyFileSync(new URL('../skills/trifold/SKILL.md', import.meta.url), temp, constants.COPYFILE_EXCL);
    try {
      renameSync(temp, path);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    return console.log(JSON.stringify({ path }));
  }
  if (command === 'mcp') {
    const { serveMcp } = await import('../server/src/mcp/stdio-server.ts');
    return serveMcp({ tools, callTool });
  }
  if (command === 'serve') {
    const { startServer } = await import('../server/src/index.ts');
    const { server, apiUrl, runner } = startServer();
    const url = new URL(apiUrl);
    server.listen(Number(url.port || 80), url.hostname, () => {
      console.log('[trifold] listening on ' + apiUrl);
      void runner.detectHarnesses().catch(() => {});
    });
    return;
  }

  const name = 'trifold_' + (command === 'link' ? 'link_points' : command.replaceAll('-', '_'));
  const schema = tools.find(t => t.name === name)?.inputSchema;
  if (!schema) throw new Error(usage);
  const positional = command === 'link' ? ['fromPointId', 'toPointId'] : command === 'read-session' ? ['pointId'] : [];
  const flags = { goalId: 'goal', taskId: 'task', dependsOn: 'depends-on', insertBefore: 'insert-before',
    maxChars: 'max-chars', eventIndex: 'event-index', includeRaw: 'include-raw' };
  const options = {};
  const fields = {};
  for (const key of Object.keys(schema.properties)) {
    if (positional.includes(key)) continue;
    const flag = flags[key] || key;
    fields[flag] = key;
    options[flag] = { type: schema.properties[key].type === 'boolean' ? 'boolean' : 'string' };
  }
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
  if (positionals.length !== positional.length) throw new Error(usage);
  const args = Object.fromEntries(positional.map((key, i) => [key, positionals[i]]));
  for (const [flag, value] of Object.entries(values)) {
    const key = fields[flag];
    const type = schema.properties[key].type;
    if (type === 'integer') args[key] = Number(value);
    else if (type === 'array') {
      args[key] = value.split(['options', 'highlights'].includes(key) ? '|' : ',').map(v => v.trim()).filter(Boolean);
    } else args[key] = value;
  }
  console.log(JSON.stringify(await callTool(name, args), null, 2));
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (err) {
    console.error('trifold:', err.message);
    process.exitCode = 1;
  }
}
