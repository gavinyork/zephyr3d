// Headless editor instance for the agent benchmark: launch with an isolated
// portable data dir and a pinned MCP port/token, talk JSON-RPC over the MCP
// HTTP endpoint, and tear the process tree down.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const editorRoot = path.resolve(__dirname, '..', '..');
// require('electron') from plain Node returns the binary path, so the spawned
// pid is the electron main process and taskkill /T can remove the whole tree.
const electronBin = createRequire(path.join(editorRoot, 'package.json'))('electron');

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class EditorInstance {
  constructor({ port, token, userDataDir, extraEnv = {} }) {
    this.port = port;
    this.token = token;
    this.userDataDir = userDataDir;
    this.extraEnv = extraEnv;
    this.child = null;
    this.output = '';
    this.rpcId = 0;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/mcp?token=${this.token}`;
  }

  start() {
    fs.mkdirSync(this.userDataDir, { recursive: true });
    // The headless CLI only accepts the space separated `--mcp-port <port>`.
    this.child = spawn(electronBin, ['.', '--headless', '--mcp-port', String(this.port)], {
      cwd: editorRoot,
      env: {
        ...process.env,
        ZEPHYR_EDITOR_PORTABLE: '1',
        ZEPHYR_EDITOR_PORTABLE_DIR: this.userDataDir,
        ZEPHYR_EDITOR_MCP_TOKEN: this.token,
        ZEPHYR_EDITOR_LOG_PATH: path.join(this.userDataDir, 'editor.log'),
        ...this.extraEnv
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const append = (chunk) => {
      this.output += chunk;
      if (this.output.length > 200000) {
        this.output = this.output.slice(-100000);
      }
    };
    this.child.stdout.on('data', append);
    this.child.stderr.on('data', append);
  }

  async waitReady(timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await this.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
        break;
      } catch {
        await sleep(1000);
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`MCP service did not come up in time\n${this.output.slice(-3000)}`);
    }
    const ready = await this.call('editor_wait_ready', { timeout_ms: Math.max(1000, deadline - Date.now()) });
    if (ready.isError) {
      throw new Error(`editor_wait_ready failed: ${ready.text}`);
    }
  }

  async rpc(method, params = {}) {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: `bench_${++this.rpcId}`, method, params })
    });
    if (!response.ok) {
      throw new Error(`MCP HTTP ${response.status} for ${method}`);
    }
    const payload = await response.json();
    if (payload.error) {
      throw new Error(`MCP error for ${method}: ${payload.error.message}`);
    }
    return payload.result;
  }

  // Calls a tool by name (every tool is callable through tools/call, whether
  // or not it is published) and returns { isError, data, text, raw }: data is
  // structuredContent, or the text parsed as JSON when that succeeds.
  async call(name, args = {}) {
    const raw = await this.rpc('tools/call', { name, arguments: args });
    const text = (raw?.content ?? [])
      .filter((item) => item?.type === 'text')
      .map((item) => item.text)
      .join('\n');
    let data = raw?.structuredContent ?? null;
    if (data === null && text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return { isError: !!raw?.isError, data, text, raw };
  }

  // Like call(), but throws when the tool fails or reports `err`.
  async must(name, args = {}) {
    const result = await this.call(name, args);
    if (result.isError || (result.data && result.data.err)) {
      throw new Error(`${name} failed: ${result.data?.err ?? result.text}`.slice(0, 600));
    }
    return result.data ?? {};
  }

  async catalog() {
    const result = await this.rpc('zephyr/toolCatalog', {});
    return result?.tools ?? [];
  }

  async stop() {
    if (!this.child) {
      return;
    }
    const child = this.child;
    this.child = null;
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    if (process.platform === 'win32' && child.pid) {
      await new Promise((resolve) => {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        killer.on('exit', resolve);
        killer.on('error', resolve);
      });
    }
    await sleep(1500);
  }
}
