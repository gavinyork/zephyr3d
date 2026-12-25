// Agent task benchmark for the editor's MCP surface.
//
// Each trial boots an isolated headless editor, creates a fresh project, and
// hands a task prompt to a real agent CLI (Claude Code or Codex) whose only
// capability is the editor's MCP server: no shell, no file access, and a
// working directory outside the repository so no project instructions or
// source are reachable. The saved scene is then reopened from disk and
// checked through MCP. Results land in --out (default: the OS temp dir).
//
// Usage (from utility/editor, after npm run build:app):
//   node bench/run-bench.mjs [--agents claude,codex] [--tasks table-lamp,valley]
//        [--repeat 1] [--timeout-min 30] [--claude-model opus]
//        [--codex-model <id>] [--codex-effort high] [--out <dir>] [--port 47881]
//        [--hide-toolsets play]   keep toolsets out of the agent's reach (A/B runs)
//        [--tasks hard]           the physics, gameplay and camera tasks
//        [--reference]            build each task's reference solution instead of running an
//                                 agent, to check that the task can be done and its checks hold
//   node bench/run-bench.mjs --reverify <out dir>   re-run the checks on saved trials
//   node bench/run-bench.mjs --list
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { AGENTS } from './lib/agents.mjs';
import { EditorInstance, editorRoot } from './lib/editor.mjs';
import { REFERENCES } from './reference.mjs';
import { DEFAULT_TASKS, HARD_TASKS, TASKS, check } from './tasks.mjs';

function parseArgs(argv) {
  const options = {
    agents: ['claude', 'codex'],
    tasks: DEFAULT_TASKS,
    repeat: 1,
    timeoutMin: 30,
    port: 47881,
    out: null,
    claudeModel: null,
    codexModel: null,
    codexEffort: null,
    reverify: null,
    hideToolsets: [],
    reference: false,
    list: false
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error(`${flag} needs a value`);
      }
      return next;
    };
    switch (flag) {
      case '--agents':
        options.agents = value().split(',').filter(Boolean);
        break;
      case '--tasks':
        options.tasks = value()
          .split(',')
          .filter(Boolean)
          .flatMap((id) => (id === 'hard' ? HARD_TASKS : id === 'default' ? DEFAULT_TASKS : [id]));
        break;
      case '--reference':
        options.reference = true;
        break;
      case '--repeat':
        options.repeat = Math.max(1, Number.parseInt(value(), 10) || 1);
        break;
      case '--timeout-min':
        options.timeoutMin = Number(value()) || options.timeoutMin;
        break;
      case '--port':
        options.port = Number.parseInt(value(), 10);
        break;
      case '--out':
        options.out = path.resolve(value());
        break;
      case '--claude-model':
        options.claudeModel = value();
        break;
      case '--codex-model':
        options.codexModel = value();
        break;
      case '--codex-effort':
        options.codexEffort = value();
        break;
      case '--hide-toolsets':
        options.hideToolsets = value().split(',').filter(Boolean);
        break;
      case '--reverify':
        options.reverify = path.resolve(value());
        break;
      case '--list':
        options.list = true;
        break;
      default:
        throw new Error(`unknown option ${flag}`);
    }
  }
  for (const agent of options.agents) {
    if (!AGENTS[agent] && !options.reference) {
      throw new Error(`unknown agent ${agent}; expected ${Object.keys(AGENTS).join(', ')}`);
    }
  }
  for (const id of options.tasks) {
    if (!TASKS.some((task) => task.id === id)) {
      throw new Error(`unknown task ${id}; see --list`);
    }
    if (options.reference && !REFERENCES[id]) {
      throw new Error(`task ${id} has no reference solution`);
    }
  }
  if (options.reference) {
    options.agents = ['reference'];
  }
  return options;
}

function buildPrompt(task, projectName) {
  return [
    `You are working in the Zephyr3D editor (a 3D engine editor for the web) through its MCP server "zephyr3d".`,
    `The editor is running and a project named "${projectName}" is open.`,
    `You have no access to the engine source code or to the local file system: do everything with the editor's MCP tools.`,
    `Work autonomously and do not ask questions. When the task is complete, reply with a short summary of what you did.`,
    '',
    'Task:',
    task.prompt
  ].join('\n');
}

function realTmpDir() {
  // os.tmpdir() can be an 8.3 short path on Windows.
  return fs.realpathSync.native(os.tmpdir());
}

function writeJson(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

async function saveScreenshot(ed, file) {
  try {
    const result = await ed.call('editor_screenshot', {});
    const image = (result.raw?.content ?? []).find((item) => item.type === 'image');
    if (image?.data) {
      fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
      return true;
    }
  } catch {
    /* screenshots are a convenience for reviewing a trial */
  }
  return false;
}

// Reopens the task scene from disk and runs its checks. `before` is the
// editor status captured right after the agent finished.
async function verifyTrial(ed, task, { before, finalMessage }) {
  const checks = [];
  if (task.scenePath) {
    if (before) {
      const savedPath = before.project?.last_edit_scene ?? null;
      checks.push(
        check(
          'scene:saved',
          savedPath === task.scenePath && before.scene_changed === false,
          `current scene ${savedPath ?? 'none'}${before.scene_changed ? ' with unsaved changes' : ''}`,
          { required: false }
        )
      );
    }
    let openErr;
    try {
      const opened = await ed.call('scene_open', { path: task.scenePath });
      openErr = opened.isError ? opened.text : opened.data?.err;
    } catch (err) {
      openErr = String(err?.message ?? err);
    }
    checks.push(check('scene:file', !openErr, openErr ? String(openErr).slice(0, 200) : task.scenePath));
    if (openErr) {
      return checks;
    }
  }
  try {
    checks.push(...(await task.verify(ed, { before, finalMessage })));
  } catch (err) {
    checks.push(check('verify:error', false, String(err?.message ?? err).slice(0, 300)));
  }
  return checks;
}

function scoreChecks(checks) {
  const decided = checks.filter((c) => c.ok !== null);
  const required = checks.filter((c) => c.required);
  const failedRequired = required.filter((c) => c.ok === false);
  const pendingRequired = required.filter((c) => c.ok === null);
  return {
    passed: decided.filter((c) => c.ok).length,
    total: decided.length,
    pending: checks.length - decided.length,
    status: failedRequired.length ? 'fail' : pendingRequired.length ? 'pending' : 'pass'
  };
}

async function runReference(ed, task) {
  const startedAt = Date.now();
  let agentError = null;
  try {
    await REFERENCES[task.id](ed);
  } catch (err) {
    agentError = String(err?.message ?? err).slice(0, 2000);
    console.log(`    reference failed: ${agentError}`);
  }
  return { durationMs: Date.now() - startedAt, toolCalls: 0, agentError, finalMessage: '' };
}

async function runTrial({ task, agent, rep, options, runDir, token }) {
  const trialId = `${task.id}-${agent}-${rep}`;
  const trialDir = path.join(runDir, trialId);
  const workDir = path.join(trialDir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const projectName = `bench-${task.id}`;
  const ed = new EditorInstance({
    port: options.port,
    token,
    userDataDir: path.join(trialDir, 'userdata'),
    extraEnv: options.hideToolsets.length ? { EDITOR_MCP_HIDDEN_TOOLSETS: options.hideToolsets.join(',') } : {}
  });
  const result = { trial: trialId, task: task.id, kind: task.kind, agent, rep, projectName, hiddenToolsets: options.hideToolsets };
  console.log(`\n=== ${trialId}`);
  try {
    ed.start();
    await ed.waitReady();
    const created = await ed.must('project_create', {
      name: projectName,
      path: trialDir,
      discard_scene_changes: true,
      ...(task.template ? { template: task.template, timeout_ms: 120000 } : {})
    });
    result.projectId = created.id;
    result.publishedTools = ((await ed.rpc('tools/list', {}))?.tools ?? []).length;
    const prompt = buildPrompt(task, projectName);
    fs.writeFileSync(path.join(trialDir, 'prompt.txt'), prompt);
    const metrics =
      agent === 'reference'
        ? await runReference(ed, task)
        : await AGENTS[agent]({
            prompt,
            mcpUrl: ed.url,
            workDir,
            logPrefix: path.join(trialDir, 'agent'),
            timeoutMs: options.timeoutMin * 60000,
            model: agent === 'claude' ? options.claudeModel : options.codexModel,
            effort: options.codexEffort
          });
    result.metrics = metrics;
    console.log(
      `    agent done in ${(metrics.durationMs / 1000).toFixed(0)} s, ${metrics.toolCalls} tool calls` +
        `${metrics.timedOut ? ' (timed out)' : ''}${metrics.agentError ? ' (agent error)' : ''}`
    );
    const before = (await ed.call('editor_status')).data;
    result.checks = await verifyTrial(ed, task, { before, finalMessage: metrics.finalMessage });
    await saveScreenshot(ed, path.join(trialDir, 'screenshot.png'));
  } catch (err) {
    result.harnessError = String(err?.message ?? err).slice(0, 2000);
    result.checks = result.checks ?? [check('harness', false, result.harnessError.slice(0, 300))];
  } finally {
    await ed.stop();
  }
  Object.assign(result, scoreChecks(result.checks));
  writeJson(path.join(trialDir, 'result.json'), result);
  for (const c of result.checks) {
    const mark = c.ok === null ? 'PEND' : c.ok ? 'ok  ' : c.required ? 'FAIL' : 'warn';
    console.log(`    ${mark} ${c.id}  ${c.detail}`);
  }
  console.log(`    => ${result.status} ${result.passed}/${result.total}`);
  return result;
}

async function reverify(runDir, options) {
  const results = [];
  for (const entry of fs.readdirSync(runDir, { withFileTypes: true })) {
    const file = path.join(runDir, entry.name, 'result.json');
    if (!entry.isDirectory() || !fs.existsSync(file)) {
      continue;
    }
    const result = JSON.parse(fs.readFileSync(file, 'utf8'));
    const task = TASKS.find((t) => t.id === result.task);
    if (!task || !result.projectId) {
      results.push(result);
      continue;
    }
    const ed = new EditorInstance({
      port: options.port,
      token: crypto.randomBytes(12).toString('hex'),
      userDataDir: path.join(runDir, entry.name, 'userdata')
    });
    try {
      ed.start();
      await ed.waitReady();
      await ed.must('project_open', { id: result.projectId, discard_scene_changes: true });
      // scene:saved describes the state the agent left behind, so it is kept
      // from the original run rather than re-evaluated.
      const saved = (result.checks ?? []).filter((c) => c.id === 'scene:saved');
      const checks = await verifyTrial(ed, task, { before: null, finalMessage: result.metrics?.finalMessage });
      result.checks = [...saved, ...checks];
    } catch (err) {
      result.checks = [check('harness', false, String(err?.message ?? err).slice(0, 300))];
    } finally {
      await ed.stop();
    }
    Object.assign(result, scoreChecks(result.checks), { reverifiedAt: new Date().toISOString() });
    writeJson(file, result);
    console.log(`${result.trial}: ${result.status} ${result.passed}/${result.total}`);
    results.push(result);
  }
  return results;
}

function summarize(results) {
  const rows = results.map((r) => ({
    trial: r.trial,
    status: r.status,
    checks: `${r.passed}/${r.total}${r.pending ? ` +${r.pending}?` : ''}`,
    minutes: r.metrics ? (r.metrics.durationMs / 60000).toFixed(1) : '-',
    tools: r.metrics?.toolCalls ?? '-',
    discovery: r.metrics?.discoveryCalls ?? '-',
    toolErrors: r.metrics?.toolErrors ?? '-',
    nonMcp: r.metrics?.nonMcpCalls ?? '-',
    inTok: r.metrics?.tokens?.input ?? '-',
    cachedTok: r.metrics?.tokens?.cachedInput ?? '-',
    outTok: r.metrics?.tokens?.output ?? '-',
    usd: r.metrics?.costUsd != null ? r.metrics.costUsd.toFixed(2) : '-'
  }));
  const headers = Object.keys(rows[0] ?? { trial: '' });
  const lines = [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${headers.map((h) => row[h]).join(' | ')} |`)
  ];
  return lines.join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.list) {
    for (const task of TASKS) {
      console.log(`${task.id.padEnd(12)} ${task.kind.padEnd(6)} ${task.prompt.slice(0, 100)}...`);
    }
    return;
  }
  let results;
  let runDir;
  if (options.reverify) {
    runDir = options.reverify;
    results = await reverify(runDir, options);
  } else {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    runDir = options.out ?? path.join(realTmpDir(), 'zephyr3d-bench', stamp);
    fs.mkdirSync(runDir, { recursive: true });
    const token = crypto.randomBytes(12).toString('hex');
    let commit = null;
    try {
      commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: editorRoot, encoding: 'utf8' }).trim();
      if (execFileSync('git', ['status', '--porcelain', '--', '.'], { cwd: editorRoot, encoding: 'utf8' }).trim()) {
        commit += '+dirty';
      }
    } catch {
      /* not a git checkout */
    }
    writeJson(path.join(runDir, 'run.json'), { startedAt: new Date().toISOString(), commit, options });
    console.log(`run dir: ${runDir}`);
    results = [];
    for (const taskId of options.tasks) {
      const task = TASKS.find((t) => t.id === taskId);
      for (const agent of options.agents) {
        for (let rep = 1; rep <= options.repeat; rep++) {
          results.push(await runTrial({ task, agent, rep, options, runDir, token }));
        }
      }
    }
  }
  const table = summarize(results);
  fs.writeFileSync(path.join(runDir, 'summary.md'), `${table}\n`);
  writeJson(path.join(runDir, 'summary.json'), results);
  console.log(`\n${table}\n\nresults: ${runDir}`);
}

main().catch((err) => {
  console.error(err?.stack ?? err);
  process.exit(1);
});
