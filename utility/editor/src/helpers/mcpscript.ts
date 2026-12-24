/**
 * The editor page's side of the editor_run_script MCP tool: runs the script in a worker and hands
 * its tool calls to the MCP server one step at a time.
 *
 * script_start starts the worker and returns the script's first step: a tool call it is waiting on,
 * or its end. The MCP server runs the call and passes the result to script_resume, which returns the
 * next step, until the script ends. The worker is terminated when the script ends, runs out of time,
 * is aborted, or the MCP server disconnects.
 */
import type { ToolScriptMessage, ToolScriptReply, ToolScriptStart } from '../workers/tool_script';

/** What the script does next, as script_start and script_resume return it */
type ScriptStep =
  | { id: number; call_id: number; call: { tool_name: string; arguments_json: string } }
  | { id: number; done: true; result_json: string; logs: string[] }
  | { id: number; error: string; line: number | null; logs: string[] };

class ToolScriptSession {
  readonly id: number;
  private readonly _worker: Worker;
  private readonly _timer: number;
  private readonly _queue: ScriptStep[];
  private _waiter: ((step: ScriptStep) => void) | null;
  private _ended: boolean;
  constructor(id: number, timeoutMs: number) {
    this.id = id;
    this._queue = [];
    this._waiter = null;
    this._ended = false;
    this._worker = new Worker(new URL('../workers/tool_script.ts', import.meta.url), { type: 'module' });
    this._worker.onmessage = (event: MessageEvent<ToolScriptMessage>) => {
      const msg = event.data;
      if (msg?.type === 'call') {
        this.push({ id, call_id: msg.callId, call: { tool_name: msg.name, arguments_json: msg.argsJson } });
      } else if (msg?.type === 'done') {
        this.end({ id, done: true, result_json: msg.resultJson, logs: msg.logs });
      } else if (msg?.type === 'error') {
        this.end({ id, error: msg.error, line: msg.line, logs: msg.logs });
      }
    };
    this._worker.onerror = (event) => {
      event.preventDefault();
      this.end({ id, error: event.message || 'The script worker failed', line: null, logs: [] });
    };
    this._timer = window.setTimeout(() => {
      this.end({ id, error: `The script ran out of time after ${timeoutMs} ms`, line: null, logs: [] });
    }, timeoutMs);
  }
  get ended() {
    return this._ended;
  }
  post(message: ToolScriptStart | ToolScriptReply) {
    if (!this._ended) {
      this._worker.postMessage(message);
    }
  }
  /** The next step, once the script has one; after its last one the session is over */
  async next(): Promise<ScriptStep> {
    const step =
      this._queue.shift() ??
      (await new Promise<ScriptStep>((resolve) => {
        this._waiter = resolve;
      }));
    if (!('call' in step) && session === this) {
      session = null;
    }
    return step;
  }
  /**
   * Ends the script with a step. A script that failed or was stopped makes no more calls; the calls
   * a finished script made without waiting for them still run, before its end.
   */
  end(step: ScriptStep) {
    if (this._ended) {
      return;
    }
    this._ended = true;
    window.clearTimeout(this._timer);
    this._worker.terminate();
    if ('error' in step) {
      this._queue.length = 0;
    }
    this.push(step);
  }
  private push(step: ScriptStep) {
    const waiter = this._waiter;
    if (waiter) {
      this._waiter = null;
      waiter(step);
    } else {
      this._queue.push(step);
    }
  }
}

let session: ToolScriptSession | null = null;
let nextSessionId = 1;

export async function startToolScript(params: any) {
  if (session && !session.ended) {
    return { err: 'Another editor_run_script is running; wait for it to end' };
  }
  const source = typeof params?.source === 'string' ? params.source : '';
  const entry = typeof params?.entry === 'string' && params.entry.trim() ? params.entry.trim() : 'run';
  const timeoutMs = Math.max(1000, Math.min(600000, Number(params?.timeout_ms) || 120000));
  if (!source.trim()) {
    return { err: 'The script source is empty' };
  }
  const current = new ToolScriptSession(nextSessionId++, timeoutMs);
  session = current;
  current.post({
    type: 'start',
    source,
    entry,
    inputJson: JSON.stringify(params?.input ?? null),
    deadlineAt: Date.now() + timeoutMs
  });
  return await current.next();
}

export async function resumeToolScript(params: any) {
  const current = session;
  if (!current || current.id !== Number(params?.id)) {
    return { err: 'The script is not running any more' };
  }
  const reply = params?.reply ?? {};
  current.post({
    type: 'reply',
    callId: Number(params?.call_id),
    ...(typeof reply.result_json === 'string' ? { resultJson: reply.result_json } : {}),
    ...(typeof reply.error === 'string' ? { error: reply.error } : {})
  });
  return await current.next();
}

/** Stops the running script, if any; also when the MCP server disconnects */
export function abortToolScript(reason = 'The script was aborted') {
  session?.end({ id: session.id, error: reason, line: null, logs: [] });
  session = null;
  return { err: null };
}
