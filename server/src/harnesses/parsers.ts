import { readFileSync } from 'node:fs';
import type { RunUsage, SessionEvent } from '../../../shared/types.ts';

type Event = Omit<SessionEvent, 'index'>;
type Row = Record<string, unknown>;
interface Frame {
  events: Event[];
  sessionId?: string;
  finalMessage?: string;
  usage?: RunUsage;
  step?: { index: number; done: boolean };
  failure?: string;
}

function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

function decode(line: string): Row {
  try { return object(JSON.parse(line)); }
  catch { return {}; }
}

function string(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function text(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join('\n');
  if (typeof value === 'string') return value;
  if (value == null) return '';
  return string(object(value).text) || JSON.stringify(value);
}

function event(timestamp: string, kind: Event['kind'], title: string, body: unknown, status?: Event['status']): Event {
  return { timestamp, kind, title, text: text(body), ...(status && { status }) };
}

function usage(row: Row): RunUsage | undefined {
  const values = object(row.usage);
  const input = values.input_tokens ?? values.inputTokens ?? values.prompt_tokens;
  const output = values.output_tokens ?? values.outputTokens ?? values.completion_tokens;
  const result: RunUsage = {};
  if (typeof input === 'number') result.inputTokens = input;
  if (typeof output === 'number') result.outputTokens = output;
  if (typeof row.duration_seconds === 'number') result.durationMs = Math.round(row.duration_seconds * 1000);
  return Object.keys(result).length ? result : undefined;
}

export function parseCodexStreamLine(line: string, now = new Date().toISOString()): Frame {
  const row = decode(line);
  const item = object(row.item);
  const started = row.type === 'item.started';
  switch (row.type) {
    case 'thread.started':
      return { sessionId: string(row.thread_id), events: [event(now, 'system', 'Codex thread', row.thread_id)] };
    case 'turn.started':
      return { events: [event(now, 'system', 'Turn started', '', 'running')] };
    case 'turn.completed':
      return { usage: usage(row), events: [event(now, 'usage', 'Turn completed', row.usage, 'ok')] };
    case 'turn.failed':
    case 'error': {
      const failure = text(object(row.error).message ?? row.message ?? row.error) || 'Codex error';
      // Codex also emits recoverable network retries as top-level errors.
      return { failure: row.type === 'turn.failed' ? failure : undefined,
        events: [event(now, 'error', 'Codex error', failure, 'error')] };
    }
    case 'item.started':
    case 'item.completed':
      break;
    default:
      return { events: [] };
  }
  switch (item.type) {
    case 'agent_message':
      if (!started && string(item.text)) {
        return { finalMessage: string(item.text), events: [event(now, 'message', 'Codex', item.text)] };
      }
      break;
    case 'reasoning':
      if (item.text) return { events: [event(now, 'thinking', 'Reasoning', item.text)] };
      break;
    case 'command_execution':
    case 'file_change':
    case 'mcp_tool_call': {
      const name = string(item.tool) || item.type;
      const failed = item.status === 'failed' || Boolean(item.error) || Boolean(item.exit_code);
      const body = started ? item.command ?? item.arguments ?? item.changes
        : item.error ?? item.aggregated_output ?? item.result ?? item.changes;
      const result = event(now, started ? 'tool_call' : 'tool_result', string(item.command) || name,
        body, started ? 'running' : failed ? 'error' : 'ok');
      return { events: [{ ...result, toolName: name }] };
    }
    case 'error': {
      const msg = text(item.message ?? item.text);
      if (/is deprecated\.|unrecognized configuration settings/i.test(msg)) {
        return { events: [event(now, 'system', 'Codex config notice', msg, 'ok')] };
      }
      return { events: [event(now, 'error', 'Codex error', msg, 'error')] };
    }
  }
  return { events: [] };
}

const stepKinds = new Map<string, Event['kind']>([
  ['user_input', 'user'], ['agent_response', 'message'], ['planner_response', 'message'],
  ['thinking', 'thinking'], ['reasoning', 'thinking'], ['tool_call', 'tool_call'],
  ['tool_result', 'tool_result'], ['error', 'error'],
]);

export function parseAgyStreamLine(line: string, now = new Date().toISOString()): Frame {
  const row = decode(line);
  const data = object(row[string(row.event)]);
  const sessionId = string(row.conversation_id ?? data.conversation_id) || undefined;
  switch (row.event) {
    case 'init':
      return { sessionId, events: [event(now, 'system', 'Antigravity', data.model)] };
    case 'step_update': {
      if (typeof data.step_index !== 'number') break;
      const done = data.state === 'DONE';
      const type = string(data.step_type);
      const toolInfo = object(data.tool_info);
      const name = string(data.tool_name ?? toolInfo.name ?? object(data.tool_call).name);
      if (type === 'tool') {
        const kind: Event['kind'] = done ? 'tool_result' : 'tool_call';
        const body = done ? (toolInfo.output ?? toolInfo.result ?? toolInfo.parameters) : (toolInfo.parameters ?? data.tool_call);
        const e = event(now, kind, name || 'tool', body, done ? 'ok' : 'running');
        if (name) e.toolName = name;
        return { sessionId, usage: usage(data), events: [e] };
      }
      const kind = stepKinds.get(type) ?? 'system';
      const body = data.text_delta || data.text || data.tool_call || data.tool_result;
      const e = event(now, kind, name || type, body, kind === 'error' ? 'error' : done ? 'ok' : 'running');
      if (name) e.toolName = name;
      return { sessionId, step: { index: data.step_index, done }, usage: usage(data),
        events: body || kind === 'tool_call' || kind === 'tool_result' ? [e] : [] };
    }
    case 'error':
    case 'result': {
      if (row.event === 'error' || data.status === 'ERROR') {
        const failure = text(object(data.error).message ?? data.error ?? data.response ?? row.message ?? row.error) || 'Antigravity error';
        return { sessionId, usage: usage(data), failure, events: [event(now, 'error', 'Antigravity error', failure, 'error')] };
      }
      const finalMessage = string(data.response);
      return { sessionId, finalMessage, usage: usage(data),
        events: finalMessage ? [event(now, 'message', 'Antigravity', finalMessage, 'ok')] : [] };
    }
  }
  return { events: [] };
}

function nativeEvents(filePath: string, parse: (row: Row, timestamp: string) => Event[]) {
  const events: SessionEvent[] = [];
  for (const line of readFileSync(filePath, 'utf8').split('\n')) {
    const row = decode(line);
    const timestamp = string(row.timestamp ?? row.created_at) || new Date().toISOString();
    for (const e of parse(row, timestamp)) {
      events.push({ ...e, index: events.length });
    }
  }
  return events;
}

export function isCodexContext(body: string): boolean {
  return /^\s*(<environment_context>|# AGENTS\.md instructions)/.test(body);
}

function codexNative(row: Row, now: string): Event[] {
  const p = object(row.payload);
  switch (row.type) {
    case 'session_meta':
      return [event(now, 'system', 'Codex session', p.cwd ?? p.id)];
    case 'token_usage_record':
      return [event(now, 'usage', 'Token usage', p.usage ?? p.turn_token_usage)];
    case 'event_msg':
      if (p.type === 'user_message') return [event(now, isCodexContext(text(p.message)) ? 'system' : 'user', 'User', p.message)];
      if (p.type === 'agent_message') return [event(now, 'message', 'Codex', p.message)];
      if (p.type === 'agent_reasoning') return [event(now, 'thinking', 'Reasoning', p.text)];
      if (p.type === 'error') return [event(now, 'error', 'Error', p.message, 'error')];
      break;
    case 'response_item':
      switch (p.type) {
        case 'message': {
          const body = text(p.content);
          const kind = p.role === 'assistant' ? 'message' : p.role === 'user' && !isCodexContext(body) ? 'user' : 'system';
          return [event(now, kind, string(p.role), body)];
        }
        case 'reasoning': {
          const summary = text(p.summary) || text(p.content);
          return summary ? [event(now, 'thinking', 'Reasoning', summary)] : [];
        }
        case 'function_call':
        case 'custom_tool_call':
          return [{ ...event(now, 'tool_call', string(p.name), p.arguments ?? p.input), toolName: string(p.name) }];
        case 'function_call_output':
        case 'custom_tool_call_output':
          return [event(now, 'tool_result', 'Tool output', p.output)];
      }
  }
  return [];
}

export function parseCodexNativeRollout(filePath: string): SessionEvent[] {
  // Some versions mirror the same message in both response_item and event_msg.
  let previous: Event | undefined;
  let previousType: unknown;
  return nativeEvents(filePath, (row, now) => {
    const events = codexNative(row, now);
    const e = events[0];
    if (e && ['user', 'thinking', 'message'].includes(e.kind)) {
      if (previousType !== row.type && previous?.kind === e.kind && previous.text === e.text) {
        previous = undefined;
        return [];
      }
      previous = e;
      previousType = row.type;
    }
    return events;
  });
}

export function parseAgyNativeTranscript(filePath: string): SessionEvent[] {
  return nativeEvents(filePath, (row, now) => {
    const events: Event[] = [];
    if (row.thinking) events.push(event(now, 'thinking', 'Thinking', row.thinking));
    if (row.content) {
      const kind = row.type === 'PLANNER_RESPONSE' ? 'message' : row.type === 'USER_INPUT' ? 'user'
        : row.type === 'GENERIC' ? 'tool_result' : row.type === 'ERROR' ? 'error' : 'system';
      events.push(event(now, kind, string(row.type), row.content));
    }
    if (Array.isArray(row.tool_calls)) {
      for (const tool of row.tool_calls.map(object)) {
        const name = string(tool.name);
        events.push({ ...event(now, 'tool_call', name, tool.args ?? tool.arguments), toolName: name });
      }
    }
    return events;
  });
}

export function extractJsonFromText(input: string): unknown {
  // Scan complete outer objects, skipping braces in escaped JSON strings and surrounding prose.
  let start = -1, depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"' && depth) quoted = true;
    else if (c === '{') {
      if (depth++ === 0) start = i;
    } else if (c === '}' && depth && --depth === 0) {
      try { return JSON.parse(input.slice(start, i + 1)); }
      catch { /* Ignore non-JSON braces in prose. */ }
    }
  }
  throw new Error('No valid JSON object in planner response');
}
