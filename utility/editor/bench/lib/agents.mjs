// Runs a real coding agent CLI (Claude Code or Codex) against the benchmark
// editor's MCP endpoint with every non-MCP capability removed, and reduces
// its JSON event stream to comparable metrics.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const MCP_SERVER_NAME = 'zephyr3d';
const META_TOOLS = new Set(['list_toolsets', 'search_tools', 'describe_toolset', 'call_tool']);

// npm installs a .cmd shim per CLI on Windows; spawning the real target
// avoids cmd.exe argument quoting. BENCH_<NAME>_BIN overrides the lookup.
function resolveCli(name) {
  const override = process.env[`BENCH_${name.toUpperCase()}_BIN`];
  if (override) {
    return override.endsWith('.js') ? { command: process.execPath, prefix: [override] } : { command: override, prefix: [] };
  }
  if (process.platform !== 'win32') {
    return { command: name, prefix: [] };
  }
  const shim = execFileSync('where.exe', [`${name}.cmd`], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  const text = fs.readFileSync(shim, 'utf8');
  // The entry point is the last "%dp0%\..." target; earlier ones can be the
  // node.exe that runs it.
  const match = [...text.matchAll(/"%dp0%\\([^"]+\.(?:exe|js))"/gi)].pop();
  if (!match) {
    throw new Error(`cannot resolve the ${name} executable from ${shim}; set BENCH_${name.toUpperCase()}_BIN`);
  }
  const target = path.join(path.dirname(shim), match[1]);
  return target.endsWith('.js') ? { command: process.execPath, prefix: [target] } : { command: target, prefix: [] };
}

function killTree(child) {
  if (!child?.pid) {
    return;
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGKILL');
  }
}

// Spawns the CLI with the prompt on stdin, tees stdout to a JSONL file and
// resolves when it exits or the timeout kills it.
function runProcess({ command, args, cwd, prompt, timeoutMs, logPrefix, env }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutFile = fs.createWriteStream(`${logPrefix}.jsonl`);
    const stderrFile = fs.createWriteStream(`${logPrefix}.stderr.txt`);
    let stdout = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      stdoutFile.write(chunk);
    });
    child.stderr.on('data', (chunk) => stderrFile.write(chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      stdoutFile.end();
      stderrFile.end();
      resolve({ exitCode: null, timedOut, error: err.message, stdout, durationMs: Date.now() - started });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      stdoutFile.end();
      stderrFile.end();
      resolve({ exitCode: code, timedOut, error: null, stdout, durationMs: Date.now() - started });
    });
    child.stdin.end(prompt);
  });
}

function parseJsonLines(text) {
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      /* partial line from a killed process */
    }
  }
  return events;
}

// One record per tool invocation. `name` is the published MCP tool,
// `target` the editor tool that actually ran (call_tool unwrapped).
function toolRecord(name, args, isError) {
  let target = name;
  if (name === 'call_tool') {
    let inner = args;
    if (typeof inner === 'string') {
      try {
        inner = JSON.parse(inner);
      } catch {
        inner = null;
      }
    }
    target = typeof inner?.tool_name === 'string' ? inner.tool_name : 'call_tool(?)';
  }
  return { name, target, isError: !!isError };
}

function summarizeTools(calls) {
  const byTarget = {};
  let meta = 0;
  let errors = 0;
  let foreign = 0;
  for (const call of calls) {
    if (call.foreign) {
      foreign++;
      continue;
    }
    if (call.isError) {
      errors++;
    }
    if (META_TOOLS.has(call.name) && call.name !== 'call_tool') {
      meta++;
    }
    byTarget[call.target] = (byTarget[call.target] ?? 0) + 1;
  }
  return {
    toolCalls: calls.length - foreign,
    discoveryCalls: meta,
    toolErrors: errors,
    nonMcpCalls: foreign,
    byTool: Object.fromEntries(Object.entries(byTarget).sort((a, b) => b[1] - a[1]))
  };
}

export async function runClaude({ prompt, mcpUrl, workDir, logPrefix, timeoutMs, model }) {
  const configPath = path.join(workDir, 'mcp.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { type: 'http', url: mcpUrl } } }, null, 2)
  );
  const cli = resolveCli('claude');
  const args = [
    ...cli.prefix,
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    // No built-in tools at all (no file access, no shell): MCP only.
    '--tools',
    '',
    '--strict-mcp-config',
    '--mcp-config',
    configPath,
    '--allowedTools',
    `mcp__${MCP_SERVER_NAME}`,
    '--permission-mode',
    'dontAsk',
    '--no-session-persistence'
  ];
  if (model) {
    args.push('--model', model);
  }
  const run = await runProcess({ command: cli.command, args, cwd: workDir, prompt, timeoutMs, logPrefix });
  const events = parseJsonLines(run.stdout);
  const prefix = `mcp__${MCP_SERVER_NAME}__`;
  const calls = new Map();
  const order = [];
  let init = null;
  let final = null;
  let lastText = '';
  for (const event of events) {
    if (event.type === 'system' && event.subtype === 'init') {
      init = event;
    } else if (event.type === 'assistant') {
      for (const item of event.message?.content ?? []) {
        if (item.type === 'tool_use') {
          const foreign = !item.name.startsWith(prefix);
          const record = toolRecord(item.name.slice(prefix.length), item.input, false);
          record.foreign = foreign;
          if (foreign) {
            record.name = record.target = item.name;
          }
          calls.set(item.id, record);
          order.push(record);
        } else if (item.type === 'text' && item.text) {
          lastText = item.text;
        }
      }
    } else if (event.type === 'user') {
      for (const item of event.message?.content ?? []) {
        if (item.type === 'tool_result' && calls.has(item.tool_use_id)) {
          calls.get(item.tool_use_id).isError = !!item.is_error;
        }
      }
    } else if (event.type === 'result') {
      final = event;
    }
  }
  const usage = final?.usage ?? {};
  return {
    agent: 'claude',
    model: init?.model ?? model ?? null,
    mcpStatus: init?.mcp_servers?.find((s) => s.name === MCP_SERVER_NAME)?.status ?? null,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    spawnError: run.error,
    agentError: final ? !!final.is_error : true,
    durationMs: run.durationMs,
    turns: final?.num_turns ?? null,
    tokens: {
      input: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      cachedInput: usage.cache_read_input_tokens ?? 0,
      output: usage.output_tokens ?? 0
    },
    costUsd: final?.total_cost_usd ?? null,
    finalMessage: (final?.result ?? lastText ?? '').slice(0, 4000),
    ...summarizeTools(order)
  };
}

function readCodexConfig() {
  const home = process.env.CODEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.codex');
  return fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
}

// Names of the MCP servers the user config defines, as [mcp_servers.<name>]
// tables or as <name> = { ... } keys of an [mcp_servers] table.
function userCodexMcpServers() {
  let text;
  try {
    text = readCodexConfig();
  } catch {
    return [];
  }
  const names = new Set();
  let inServers = false;
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/);
    if (header) {
      const table = header[1].match(/^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))/);
      if (table) {
        names.add(table[1] ?? table[2] ?? table[3]);
      }
      inServers = header[1] === 'mcp_servers';
      continue;
    }
    const key = inServers && line.match(/^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:=|\.)/);
    if (key) {
      names.add(key[1] ?? key[2] ?? key[3]);
    }
  }
  return [...names];
}

// A TOML key, quoted unless it is a bare key
function tomlKey(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

// The model Codex will use when none is passed: the user config's `model`.
function codexConfiguredModel() {
  try {
    const text = readCodexConfig();
    const head = text.split(/^\s*\[/m)[0];
    const model = head.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1] ?? null;
    const effort = head.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m)?.[1] ?? null;
    return { model, effort };
  } catch {
    return { model: null, effort: null };
  }
}

export async function runCodex({ prompt, mcpUrl, workDir, logPrefix, timeoutMs, model, effort }) {
  const cli = resolveCli('codex');
  const args = [
    ...cli.prefix,
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--ephemeral',
    '--cd',
    workDir,
    '--sandbox',
    'read-only',
    // No shell: MCP only.
    '--disable',
    'shell_tool',
    '--disable',
    'unified_exec',
    '-c',
    'approval_policy="never"',
    // Keep the agent on the isolated benchmark instance only: the user config
    // may register the editor's stdio server, or other servers. Only servers
    // the config defines are turned off; an override naming one it lacks
    // would define a server without a transport, and Codex would not start.
    ...userCodexMcpServers()
      .filter((name) => name !== MCP_SERVER_NAME)
      .flatMap((name) => ['-c', `mcp_servers.${tomlKey(name)}.enabled=false`]),
    '-c',
    `mcp_servers.${MCP_SERVER_NAME}.url="${mcpUrl}"`,
    // Codex asks before every MCP tool not marked read-only, and approval
    // policy "never" turns each ask into a refusal.
    '-c',
    `mcp_servers.${MCP_SERVER_NAME}.default_tools_approval_mode="approve"`,
    '-c',
    `mcp_servers.${MCP_SERVER_NAME}.tool_timeout_sec=600`,
    '-c',
    `mcp_servers.${MCP_SERVER_NAME}.startup_timeout_sec=60`
  ];
  if (model) {
    args.push('--model', model);
  }
  if (effort) {
    args.push('-c', `model_reasoning_effort="${effort}"`);
  }
  args.push('-');
  const run = await runProcess({ command: cli.command, args, cwd: workDir, prompt, timeoutMs, logPrefix });
  const events = parseJsonLines(run.stdout);
  const order = [];
  const tokens = { input: 0, cachedInput: 0, output: 0 };
  let turns = 0;
  let failed = false;
  let transientErrors = 0;
  let lastText = '';
  for (const event of events) {
    const item = event.item;
    if (event.type === 'item.completed' && item) {
      if (item.type === 'mcp_tool_call') {
        const foreign = item.server !== MCP_SERVER_NAME;
        const isError = item.status === 'failed' || !!item.error || !!item.result?.is_error || !!item.result?.isError;
        const record = toolRecord(item.tool, item.arguments, isError);
        record.foreign = foreign;
        order.push(record);
      } else if (item.type === 'command_execution' || item.type === 'file_change' || item.type === 'web_search') {
        order.push({ name: item.type, target: item.type, isError: false, foreign: true });
      } else if (item.type === 'agent_message' && item.text) {
        lastText = item.text;
      }
    } else if (event.type === 'turn.completed') {
      turns++;
      const usage = event.usage ?? {};
      const cached = usage.cached_input_tokens ?? 0;
      tokens.input += Math.max(0, (usage.input_tokens ?? 0) - cached);
      tokens.cachedInput += cached;
      tokens.output += usage.output_tokens ?? 0;
    } else if (event.type === 'turn.failed') {
      failed = true;
    } else if (event.type === 'error') {
      // Stream drops that Codex reconnects from on its own; a turn that does not recover fails
      transientErrors++;
    }
  }
  return {
    agent: 'codex',
    model: `${model ?? codexConfiguredModel().model ?? '?'}/${effort ?? codexConfiguredModel().effort ?? 'default'}`,
    mcpStatus: null,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    spawnError: run.error,
    agentError: failed || run.exitCode !== 0,
    transientErrors,
    durationMs: run.durationMs,
    turns,
    tokens,
    costUsd: null,
    finalMessage: lastText.slice(0, 4000),
    ...summarizeTools(order)
  };
}

export const AGENTS = { claude: runClaude, codex: runCodex };
