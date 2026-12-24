/**
 * Worker running a script for the editor_run_script MCP tool.
 *
 * The script defines `async function run(tools, api, input)`. `tools.call(name, args)` asks the
 * page to run an editor tool and resolves with its result, or rejects when the tool fails; the
 * page passes each call on to the MCP server and sends back what it returned. `api` is the
 * procedural script API (math, rng, noise, vec3, curve) plus log(). The worker has no DOM,
 * network or timers, and the page terminates it when the script runs out of time.
 *
 * Messages to the page: { type: 'call', callId, name, argsJson }, then { type: 'done', resultJson,
 * logs } or { type: 'error', error, line, logs }. Messages from the page: { type: 'start', source,
 * entry, inputJson, deadlineAt }, { type: 'reply', callId, resultJson?, error? }.
 */
import { compileSandboxedScript, createScriptApi } from './procedural_core';

export type ToolScriptStart = {
  type: 'start';
  source: string;
  entry: string;
  inputJson: string;
  deadlineAt: number;
};

export type ToolScriptReply = {
  type: 'reply';
  callId: number;
  /** The tool's result as JSON */
  resultJson?: string;
  /** Why the call failed, absent when it succeeded */
  error?: string;
};

export type ToolScriptMessage =
  | { type: 'call'; callId: number; name: string; argsJson: string }
  | { type: 'done'; resultJson: string; logs: string[] }
  | { type: 'error'; error: string; line: number | null; logs: string[] };

const MAX_LOG_LINES = 200;
const MAX_LOG_LINE_LENGTH = 1000;
const MAX_RESULT_LENGTH = 100000;

/** Tool calls waiting for their results, with where in the script they were made */
const pending = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (err: Error) => void; site: Error }
>();
let nextCallId = 1;
let started = false;

function post(message: ToolScriptMessage) {
  (self as unknown as Worker).postMessage(message);
}

function formatLogValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value instanceof Error) {
    return value.message;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** The line of the user source an error was thrown at, from its stack, or null */
function sourceLine(err: unknown, firstLine: number): number | null {
  const stack = err instanceof Error ? (err.stack ?? '') : '';
  const match = /<anonymous>:(\d+):\d+/.exec(stack);
  if (!match || firstLine < 0) {
    return null;
  }
  const line = Number(match[1]) - firstLine + 1;
  return line >= 1 ? line : null;
}

/** The stack line the first line of a script compiled by compileSandboxedScript gets */
function measureFirstLine(api: { math: unknown }): number {
  try {
    compileSandboxedScript('function probe() { throw new Error("probe"); }', 'probe', api)();
  } catch (err) {
    const match = /<anonymous>:(\d+):\d+/.exec(err instanceof Error ? (err.stack ?? '') : '');
    if (match) {
      return Number(match[1]);
    }
  }
  return -1;
}

async function start(msg: ToolScriptStart) {
  const logs: string[] = [];
  const full = createScriptApi(msg.deadlineAt);
  const api = Object.freeze({
    math: full.math,
    rng: full.rng,
    noise: full.noise,
    vec3: full.vec3,
    curve: full.curve,
    log: (...values: unknown[]) => {
      if (logs.length < MAX_LOG_LINES) {
        logs.push(values.map(formatLogValue).join(' ').slice(0, MAX_LOG_LINE_LENGTH));
      }
    }
  });
  const tools = Object.freeze({
    call: (name: unknown, args?: unknown) =>
      new Promise((resolve, reject) => {
        if (typeof name !== 'string' || !name.trim()) {
          reject(new Error('tools.call(name, args) needs the name of a tool'));
          return;
        }
        let argsJson: string;
        try {
          argsJson = JSON.stringify(args ?? {});
        } catch (err) {
          reject(new Error(`Arguments of ${name} are not JSON: ${err instanceof Error ? err.message : err}`));
          return;
        }
        const callId = nextCallId++;
        pending.set(callId, { resolve, reject, site: new Error() });
        post({ type: 'call', callId, name: name.trim(), argsJson });
      })
  });
  const firstLine = measureFirstLine(api);
  try {
    const entry = compileSandboxedScript(msg.source, msg.entry, api);
    const result = await entry(tools, api, JSON.parse(msg.inputJson));
    const resultJson = JSON.stringify(result ?? null) ?? 'null';
    if (resultJson.length > MAX_RESULT_LENGTH) {
      throw new Error(
        `The value run returns is ${resultJson.length} characters of JSON, more than ${MAX_RESULT_LENGTH}; return less`
      );
    }
    post({ type: 'done', resultJson, logs });
  } catch (err) {
    post({
      type: 'error',
      error: err instanceof Error ? err.message : String(err),
      line: sourceLine(err, firstLine),
      logs
    });
  }
}

self.onmessage = (event: MessageEvent<ToolScriptStart | ToolScriptReply>) => {
  const msg = event.data;
  if (msg?.type === 'start' && !started) {
    started = true;
    void start(msg);
  } else if (msg?.type === 'reply') {
    const call = pending.get(msg.callId);
    if (!call) {
      return;
    }
    pending.delete(msg.callId);
    if (msg.error !== undefined) {
      const err = new Error(msg.error) as Error & { result?: unknown };
      // Thrown where the script made the call, so an uncaught failure names its line
      err.stack = `Error: ${msg.error}\n${(call.site.stack ?? '').split('\n').slice(1).join('\n')}`;
      if (msg.resultJson !== undefined) {
        err.result = JSON.parse(msg.resultJson);
      }
      call.reject(err);
    } else {
      call.resolve(msg.resultJson === undefined ? null : JSON.parse(msg.resultJson));
    }
  }
};
