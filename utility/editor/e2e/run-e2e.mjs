// End-to-end verification for the editor's AI enablement stack.
//
// Phase A (secure defaults): boots a headless editor with an isolated
// portable data dir and exercises the MCP HTTP surface directly:
// token auth, the tool-search surface (list_toolsets / search_tools /
// describe_toolset / call_tool) and the read-only catalog, unsafe-tool
// gating, scene edits, checkpoint/restore, and screenshot capture.
//
// Phase B (assistant loop): boots a second instance with unsafe tools
// enabled plus a mock OpenAI-compatible LLM server, drives the embedded
// chat assistant through editor_eval, and asserts the full loop:
// tool calls executed, screenshot fed back to the model as an image,
// tool_calls/toolCallId persisted, run finishing cleanly. It then registers
// a test editor plugin and checks its toolset and skill over MCP.
//
// Usage: node e2e/run-e2e.mjs   (from utility/editor, after npm run build:app)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { startMockLlmServer } from './mock-llm-server.mjs';
import { TOOL_OUTPUT_SCHEMAS, validateOutput } from '../mcp/output-schemas/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const editorRoot = path.resolve(__dirname, '..');
// Resolve the electron executable directly (require('electron') from plain
// Node returns the binary path) so the spawned pid is the real electron main
// process and taskkill /T can reliably tear the whole tree down.
const electronBin = createRequire(path.join(editorRoot, 'package.json'))('electron');
const MCP_PORT = 47861;
const MOCK_LLM_PORT = 47862;
const MCP_TOKEN = 'e2e_token_0123456789abcdef';
const tmpRoot = path.join(editorRoot, 'e2e', '.tmp');
const results = [];
let failures = 0;

function check(name, condition, detail = '') {
  results.push({ name, ok: !!condition, detail });
  if (!condition) {
    failures++;
  }
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail && !condition ? ` -- ${detail}` : ''}`);
}

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let rpcId = 0;
async function mcp(method, params = {}, { token = MCP_TOKEN, raw = false } = {}) {
  const response = await fetch(`http://127.0.0.1:${MCP_PORT}/mcp${token ? `?token=${token}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: `e2e_${++rpcId}`, method, params })
  });
  if (raw) {
    return response;
  }
  if (!response.ok) {
    throw new Error(`MCP HTTP ${response.status} for ${method}`);
  }
  const payload = await response.json();
  if (payload.error) {
    throw new Error(`MCP error for ${method}: ${payload.error.message}`);
  }
  return payload.result;
}

// Results that do not match the output schema of their tool, which clients would reject
const outputSchemaMismatches = [];

function checkOutputSchema(name, structuredContent) {
  const schema = TOOL_OUTPUT_SCHEMAS[name];
  if (!schema || structuredContent === undefined) {
    return;
  }
  // The editor leaves out the fields that do not match and says so, which then validates
  const mismatches = validateOutput(schema, structuredContent);
  if (structuredContent?.output_schema_mismatch) {
    mismatches.push(structuredContent.output_schema_mismatch);
  }
  if (mismatches.length && outputSchemaMismatches.length < 50) {
    outputSchemaMismatches.push(`${name}: ${mismatches.slice(0, 3).join('; ')}`);
  }
  if (name === 'batch' && Array.isArray(structuredContent?.results)) {
    for (const entry of structuredContent.results) {
      if (entry?.ok && entry.result && typeof entry.result === 'object') {
        checkOutputSchema(entry.tool_name, entry.result);
      }
    }
  }
}

async function callTool(name, args = {}) {
  const result = await mcp('tools/call', { name, arguments: args });
  const inner = name === 'call_tool' ? args.tool_name : name;
  if (!result?.isError) {
    checkOutputSchema(inner, result?.structuredContent);
  }
  return result;
}

function structured(result) {
  return result?.structuredContent ?? null;
}

function toolText(result) {
  return (result?.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

async function describeTools(names) {
  const result = await callTool('describe_toolset', { tool_names: names });
  if (result?.isError) {
    throw new Error(`describe_toolset failed: ${toolText(result)}`);
  }
  const described = JSON.parse(toolText(result));
  return new Map((described.tools ?? []).map((tool) => [tool.name, tool]));
}

async function evalInEditor(script, timeoutMs = 30000) {
  const result = await callTool('editor_eval', { script, timeout_ms: timeoutMs });
  if (result?.isError) {
    throw new Error(`editor_eval failed: ${JSON.stringify(result.content ?? result).slice(0, 400)}`);
  }
  return structured(result) ?? result;
}

function launchEditor({ userDataDir, extraEnv = {} }) {
  fs.mkdirSync(userDataDir, { recursive: true });
  // Note: the headless CLI only accepts the space-separated flag form
  // (`--mcp-port <port>`), not `--mcp-port=<port>`.
  const child = spawn(electronBin, ['.', '--headless', '--mcp-port', String(MCP_PORT)], {
    cwd: editorRoot,
    env: {
      ...process.env,
      ZEPHYR_EDITOR_PORTABLE: '1',
      ZEPHYR_EDITOR_PORTABLE_DIR: userDataDir,
      ZEPHYR_EDITOR_MCP_TOKEN: MCP_TOKEN,
      ZEPHYR_EDITOR_LOG_PATH: path.join(userDataDir, 'editor.log'),
      ...extraEnv
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  return { child, getOutput: () => output };
}

async function waitForMcp(instance, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await mcp('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
      return;
    } catch {
      await sleep(1000);
    }
  }
  console.error('--- editor output on MCP startup failure ---');
  console.error(instance?.getOutput?.().slice(-3000) ?? '(no output captured)');
  throw new Error('MCP service did not come up in time');
}

async function stopEditor(instance) {
  if (!instance) {
    return;
  }
  try {
    instance.child.kill();
  } catch {
    /* ignore */
  }
  if (process.platform === 'win32' && instance.child.pid) {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/pid', String(instance.child.pid), '/T', '/F'], {
        stdio: 'ignore'
      });
      killer.on('exit', resolve);
      killer.on('error', resolve);
    });
  }
  await sleep(1500);
}

async function phaseA() {
  console.log('\n=== Phase A: MCP surface, auth, checkpoint/restore ===');
  const userDataDir = path.join(tmpRoot, 'userdata-a');
  const instance = launchEditor({ userDataDir });
  try {
    await waitForMcp(instance);
    check('A: MCP service reachable with token', true);

    const noToken = await mcp('tools/list', {}, { token: '', raw: true });
    check('A: request without token rejected with 401', noToken.status === 401, `status=${noToken.status}`);
    const badToken = await mcp('tools/list', {}, { token: 'wrong_token_0123456789', raw: true });
    check('A: request with wrong token rejected with 401', badToken.status === 401, `status=${badToken.status}`);

    const toolsResult = await mcp('tools/list');
    const tools = toolsResult.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const publishedNames = [
      'list_toolsets',
      'search_tools',
      'describe_toolset',
      'call_tool',
      'editor_wait_ready',
      'editor_status',
      'editor_screenshot'
    ];
    check(
      'A: tools/list publishes only the tool-search surface',
      publishedNames.every((name) => byName.has(name)) && tools.length === publishedNames.length,
      `tools=${tools.map((tool) => tool.name).join(',')}`
    );
    check('A: other tools not published directly', !byName.has('node_create') && !byName.has('scene_checkpoint'));
    check('A: hidden tools not listed', !byName.has('editor_eval') && !byName.has('editor_call'));
    check('A: readOnlyHint true on search_tools', byName.get('search_tools')?.annotations?.readOnlyHint === true);
    check('A: readOnlyHint false on call_tool', byName.get('call_tool')?.annotations?.readOnlyHint === false);

    const catalog = await mcp('zephyr/toolCatalog');
    const readOnlyByName = new Map((catalog?.tools ?? []).map((tool) => [tool.name, tool.readOnly]));
    check('A: catalog marks scene_get_root_node read-only', readOnlyByName.get('scene_get_root_node') === true);
    check('A: catalog marks node_create as mutating', readOnlyByName.get('node_create') === false);

    const toolsetsText = toolText(await callTool('list_toolsets', {}));
    check(
      'A: list_toolsets lists the scene toolset',
      /^- scene: /m.test(toolsetsText) && toolsetsText.includes('scene_checkpoint'),
      toolsetsText.slice(0, 300)
    );
    const searchText = toolText(await callTool('search_tools', { query: 'checkpoint rollback' }));
    check('A: search_tools finds scene_checkpoint', searchText.includes('scene_checkpoint'), searchText.slice(0, 300));
    const described = await describeTools([
      'scene_checkpoint',
      'scene_restore',
      'asset_read_file',
      'material_create',
      'asset_import_from_url'
    ]);
    check(
      'A: describe_toolset returns input schemas',
      ['scene_checkpoint', 'scene_restore', 'asset_read_file'].every((name) => !!described.get(name)?.inputSchema),
      `described=${[...described.keys()].join(',')}`
    );
    check('A: describe_toolset marks scene_restore as mutating', described.get('scene_restore')?.read_only === false);
    check(
      'A: describe_toolset returns output schemas',
      described.get('scene_checkpoint')?.outputSchema?.type === 'object' &&
        byName.get('editor_status')?.outputSchema?.type === 'object' &&
        !byName.get('call_tool')?.outputSchema,
      JSON.stringify(described.get('scene_checkpoint')?.outputSchema ?? null).slice(0, 300)
    );
    const aliasDescribed = await describeTools(['asset_create_material', 'editor_save_scene']);
    check(
      'A: describe_toolset takes the former names of renamed tools',
      aliasDescribed.has('material_create') && aliasDescribed.has('scene_save'),
      `described=${[...aliasDescribed.keys()].join(',')}`
    );
    const prompts = await mcp('prompts/list');
    const promptNames = (prompts?.prompts ?? []).map((prompt) => prompt.name);
    const prompt = await mcp('prompts/get', { name: 'scene-assembly', arguments: { task: 'Build a red house' } });
    const promptText = prompt?.messages?.[0]?.content?.text ?? '';
    check(
      'A: skills are offered as prompts that carry the task and the skill',
      promptNames.includes('scene-assembly') &&
        promptNames.includes('runtime-scripts') &&
        promptText.includes('Build a red house') &&
        promptText.includes('# Skill: scene-assembly'),
      JSON.stringify({ promptNames, promptText: promptText.slice(0, 200) })
    );

    let evalBlocked = false;
    let evalDetail = 'call unexpectedly succeeded';
    try {
      await callTool('editor_eval', { script: 'return 1;', expression: false });
    } catch (err) {
      evalBlocked = String(err).includes('disabled');
      evalDetail = String(err).slice(0, 200);
    }
    check('A: editor_eval blocked by default', evalBlocked, evalDetail);
    const evalViaCallTool = await callTool('call_tool', { tool_name: 'editor_eval', arguments: { script: 'return 1;' } });
    check(
      'A: editor_eval blocked through call_tool',
      evalViaCallTool?.isError === true && toolText(evalViaCallTool).includes('disabled'),
      toolText(evalViaCallTool).slice(0, 200)
    );

    const ready = structured(await callTool('editor_wait_ready', { timeout_ms: 120000 }));
    check(
      'A: editor_wait_ready describes the page with snake_case keys',
      ready?.connected === true &&
        typeof ready.client?.user_agent === 'string' &&
        typeof ready.client.connected_at === 'string' &&
        !('userAgent' in ready.client),
      JSON.stringify(ready?.client ?? ready)
    );

    const projectDir = path.join(tmpRoot, 'project-a');
    rmrf(projectDir);
    const created = structured(await callTool('project_create', { name: 'E2EProjectA', path: projectDir }));
    check('A: project_create succeeded', !created?.err && !!created?.id, JSON.stringify(created));

    const box = structured(await callTool('mesh_create_shape', { shape: 'box', name: 'BoxA' }));
    check('A: mesh_create_shape succeeded', !box?.err, JSON.stringify(box));
    const aliasBox = structured(
      await callTool('call_tool', { tool_name: 'shape_create_node', arguments: { shape: 'sphere', name: 'AliasBall' } })
    );
    check(
      'A: call_tool runs a renamed tool by its former name',
      !aliasBox?.err && !!aliasBox?.node?.id,
      JSON.stringify(aliasBox)
    );
    if (aliasBox?.node?.id) {
      await callTool('node_remove', { id: aliasBox.node.id });
    }

    const root = structured(await callTool('scene_get_root_node', {}));
    const rootId = root?.node?.id;
    check('A: scene_get_root_node returned root', !!rootId, JSON.stringify(root));
    const rootViaCallTool = structured(
      await callTool('call_tool', { tool_name: 'scene_get_root_node', arguments: {} })
    );
    check('A: call_tool runs a tool by name', rootViaCallTool?.node?.id === rootId, JSON.stringify(rootViaCallTool));
    const childrenBefore = structured(await callTool('node_get_children', { parent: rootId }));
    const countBefore = (childrenBefore?.sub_nodes ?? childrenBefore?.subNodes)?.length ?? -1;

    const boxNode = ((childrenBefore?.sub_nodes ?? childrenBefore?.subNodes) ?? []).find((node) =>
      /box/i.test(node.name ?? '')
    );
    const bounds = boxNode
      ? structured(await callTool('node_get_world_bounds', { id: boxNode.id }))
      : null;
    const boundsOk =
      !!bounds?.bounds &&
      bounds.bounds.min.every((v, i) => Number.isFinite(v) && v < bounds.bounds.max[i]) &&
      bounds.bounds.size.every((v) => v > 0);
    check('A: node_get_world_bounds returns sane AABB', boundsOk, JSON.stringify(bounds));

    const checkpoint = structured(await callTool('scene_checkpoint', { label: 'e2e' }));
    check('A: scene_checkpoint succeeded', !checkpoint?.err && !!checkpoint?.checkpoint?.id, JSON.stringify(checkpoint));

    const sphere = structured(await callTool('mesh_create_shape', { shape: 'sphere', name: 'SphereA' }));
    check('A: second shape created', !sphere?.err, JSON.stringify(sphere));
    const childrenMid = structured(await callTool('node_get_children', { parent: rootId }));
    check(
      'A: node count increased after edit',
      ((childrenMid?.sub_nodes ?? childrenMid?.subNodes)?.length ?? -1) === countBefore + 1,
      `before=${countBefore} mid=${(childrenMid?.sub_nodes ?? childrenMid?.subNodes)?.length}`
    );

    const restored = structured(await callTool('scene_restore', {}));
    check('A: scene_restore succeeded', !restored?.err && !!restored?.restored, JSON.stringify(restored));
    const rootAfter = structured(await callTool('scene_get_root_node', {}));
    const childrenAfter = structured(await callTool('node_get_children', { parent: rootAfter?.node?.id }));
    check(
      'A: node count reverted after restore',
      ((childrenAfter?.sub_nodes ?? childrenAfter?.subNodes)?.length ?? -1) === countBefore,
      `before=${countBefore} after=${(childrenAfter?.sub_nodes ?? childrenAfter?.subNodes)?.length}`
    );

    const shot = await callTool('editor_screenshot', {});
    const imageBlock = (shot.content ?? []).find((block) => block.type === 'image');
    check(
      'A: editor_screenshot returned image block',
      !!imageBlock?.data && imageBlock.data.length > 1000,
      `blocks=${JSON.stringify((shot.content ?? []).map((b) => b.type))}`
    );

    check(
      'A: material_create recommends PBR first',
      described.get('material_create')?.inputSchema?.properties?.class?.enum?.[0] ===
        'PBRMetallicRoughnessMaterial'
    );
    check('A: asset_import_from_url described', described.has('asset_import_from_url'));
    const badImport = structured(
      await callTool('asset_import_from_url', { url: 'not-a-url', path: '/assets/textures/x.png' })
    );
    check('A: asset_import_from_url rejects invalid url', !!badImport?.err, JSON.stringify(badImport));

    const light = structured(await callTool('node_create', { class: 'PointLight', name: 'E2ELight' }));
    check('A: node_create can create a PointLight', !light?.err && !!light?.node_id, JSON.stringify(light));
    if (light?.node_id) {
      const lightClass = structured(await callTool('node_get_class', { id: light.node_id }));
      check(
        'A: created light reports PointLight class',
        (lightClass?.node_class ?? lightClass?.nodeClass) === 'PointLight',
        JSON.stringify(lightClass)
      );
    }

    // Regression: script-type generator nodes used to fail to compile with
    // "Unexpected eval or arguments in strict mode" because the sandbox
    // wrapper tried to shadow `eval` under "use strict".
    const scriptJob = structured(
      await callTool('model_generate_begin', {
        dest_path: '/assets/generated/e2e_script_tri.zmsh',
        create_node: false,
        spec: {
          version: 1,
          nodes: [
            {
              type: 'script',
              script: {
                source: [
                  'function generate(api, input) {',
                  '  const mesh = api.mesh();',
                  '  // Exercises Math members beyond the old whitelist (exp/tanh) plus the',
                  '  // modeling helpers (rng/noise/vec3/curve) as regressions.',
                  '  const rand = api.rng(42);',
                  '  const h = Math.tanh(Math.exp(0) - 1) + api.noise.fbm3(0.3, 0.7, 0.1, 7) * 0.01 + rand.range(0, 0.001);',
                  '  api.assert(rand.int(1, 3) >= 1, "rng.int out of range");',
                  '  const n = api.vec3.normalize([0, 2, 0]);',
                  '  const p = api.curve.bezier([[0, h, 0], [0.5, h, 0.2], [1, h, 0]], 0.5);',
                  '  mesh.addVertex([0, h, 0], n, [0, 0]);',
                  '  mesh.addVertex(p, n, [1, 0]);',
                  '  mesh.addVertex([0, h, 1], n, [0, 1]);',
                  '  mesh.addTriangle(0, 1, 2);',
                  '  return mesh.build();',
                  '}'
                ].join('\n')
              }
            }
          ]
        }
      })
    );
    const scriptJobId = scriptJob?.job?.id ?? scriptJob?.job_id;
    check('A: script model job started', !scriptJob?.err && !!scriptJobId, JSON.stringify(scriptJob));
    let scriptJobStatus = null;
    if (scriptJobId) {
      const jobDeadline = Date.now() + 30000;
      while (Date.now() < jobDeadline) {
        await sleep(1000);
        const statusResult = structured(await callTool('model_generate_status', { job_id: scriptJobId }));
        scriptJobStatus = statusResult?.job ?? null;
        if (scriptJobStatus && scriptJobStatus.status !== 'pending' && scriptJobStatus.status !== 'running') {
          break;
        }
      }
    }
    check(
      'A: script model generation completed (strict-mode sandbox regression)',
      scriptJobStatus?.status === 'completed',
      JSON.stringify(scriptJobStatus)
    );

    await agentToolChecks(light?.node_id ?? null);
    await editHistoryChecks(light?.node_id ?? null);
    await grassLayerChecks();
    await scriptChecks();
    await assetChecks();
    await playSessionChecks();
    await projectBuildChecks();
    await projectTemplateChecks();
    check(
      'A: every tool result matched the output schema of its tool',
      outputSchemaMismatches.length === 0,
      outputSchemaMismatches.join('\n')
    );
  } finally {
    await stopEditor(instance);
  }
}

// Turns its host 90 degrees per second about +Y, lifts it while W is held and
// throws while E is held.
const PLAY_SPIN_SCRIPT = `import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '@zephyr3d/scene';
import { getInput, RuntimeScript } from '@zephyr3d/scene';

export default class extends RuntimeScript<SceneNode> {
  private host: SceneNode | null = null;
  private angle = 0;
  onAttached(host: SceneNode | null) {
    this.host = host;
  }
  onUpdate(dt: number) {
    if (!this.host) {
      return;
    }
    this.angle += (Math.PI / 2) * dt;
    this.host.rotation = Quaternion.fromAxisAngle(new Vector3(0, 1, 0), this.angle);
    if (getInput().isKeyDown('KeyW')) {
      const p = this.host.position;
      this.host.position = new Vector3(p.x, p.y + dt, p.z);
    }
    if (getInput().isKeyDown('KeyE')) {
      throw new Error('e2e boom');
    }
  }
}
`;

// Scene outline and search, property list filters, clean scene renders, guides and skills
async function agentToolChecks(lightId) {
  const outline = await callTool('scene_outline', {});
  const outlineText = toolText(outline);
  check(
    'A: scene_outline lists the box with its class and bounds',
    !outline.isError && /BoxA \[Mesh\] id=\S+ .*bounds=/.test(outlineText),
    outlineText.slice(0, 400)
  );
  check('A: scene_outline leaves out editor gizmos', !outlineText.includes('$__PROXY__$'), outlineText.slice(0, 400));
  const outlineJson = structured(await callTool('scene_outline', { format: 'json', detail: 'compact' }));
  const jsonBox = (outlineJson?.nodes?.children ?? []).find((node) => node.name === 'BoxA');
  check(
    'A: scene_outline json gives a nested tree',
    jsonBox?.class === 'Mesh' && jsonBox.bounds === undefined && outlineJson.truncated === false,
    JSON.stringify(outlineJson).slice(0, 400)
  );
  const foundBox = structured(await callTool('node_find', { name: 'box' }));
  check(
    'A: node_find by part of a name',
    foundBox?.total === 1 && foundBox.nodes?.[0]?.name === 'BoxA' && foundBox.nodes[0].path === 'BoxA',
    JSON.stringify(foundBox)
  );
  const foundLights = structured(await callTool('node_find', { class: ['Light'] }));
  check(
    'A: node_find by class family',
    (foundLights?.nodes ?? []).some((node) => node.id === lightId && node.class === 'PointLight'),
    JSON.stringify(foundLights)
  );
  // A chain of groups nested deeper than other tool results go comes back whole
  const chain = [];
  for (let i = 0; i < 8; i++) {
    const group = structured(
      await callTool('node_create', {
        class: 'SceneNode',
        name: `Deep${i}`,
        ...(chain.length ? { parent_id: chain[chain.length - 1] } : {})
      })
    );
    chain.push(group?.node_id ?? null);
  }
  const deepOutline = structured(await callTool('scene_outline', { format: 'json', detail: 'compact' }));
  let deepNode = (deepOutline?.nodes?.children ?? []).find((node) => node?.name === 'Deep0');
  for (let i = 1; i < chain.length && deepNode; i++) {
    deepNode = (deepNode.children ?? []).find((node) => node?.name === `Deep${i}`);
  }
  check(
    'A: scene_outline json keeps a deep tree whole',
    deepNode?.name === 'Deep7' && deepNode.id === chain[7] && deepOutline.result_truncated === undefined,
    JSON.stringify(deepOutline).slice(0, 600)
  );
  if (chain[0]) {
    await callTool('node_remove', { id: chain[0] });
  }
  if (lightId) {
    const lightChildren = structured(await callTool('node_get_children', { parent: lightId }));
    check(
      'A: node_get_children leaves out the light gizmo',
      Array.isArray(lightChildren?.sub_nodes) && lightChildren.sub_nodes.length === 0,
      JSON.stringify(lightChildren)
    );
  }
  const compact = structured(await callTool('scene_get_property_list', { compact: true }));
  const compactList = compact?.property_list ?? [];
  check(
    'A: compact property list drops descriptions',
    compactList.length > 10 && compactList.length === compact.total && compactList.every((prop) => prop.description === undefined),
    JSON.stringify(compact).slice(0, 300)
  );
  const firstGroup = (compact?.groups ?? [])[0];
  const grouped = structured(await callTool('scene_get_property_list', { group: firstGroup }));
  check(
    'A: property list group filter',
    !!firstGroup &&
      (grouped?.property_list ?? []).length > 0 &&
      grouped.property_list.length < compact.total &&
      grouped.property_list.every((prop) => prop.group === firstGroup || prop.group.startsWith(`${firstGroup}/`)),
    `group=${firstGroup} ${JSON.stringify(grouped).slice(0, 300)}`
  );
  const named = structured(await callTool('scene_get_property_list', { names: [compactList[0]?.name, 'NoSuchProperty'] }));
  check(
    'A: property list names filter reports unknown names',
    named?.property_list?.length === 1 && named.unknown_names?.[0] === 'NoSuchProperty',
    JSON.stringify(named).slice(0, 300)
  );
  const sun = structured(await callTool('node_create', { class: 'DirectionalLight', name: 'E2ESun' }));
  if (sun?.node_id) {
    const sunList = structured(
      await callTool('node_get_property_list', { id: sun.node_id, names: ['Intensity', 'ShadowType'], compact: true })
    );
    const sunProps = Object.fromEntries((sunList?.property_list ?? []).map((prop) => [prop.name, prop]));
    check(
      'A: property list shows current values and marks inactive properties',
      sunProps.Intensity?.value === 10 && sunProps.ShadowType?.inactive === true && !('default' in sunProps.Intensity),
      JSON.stringify(sunList).slice(0, 300)
    );
    const regions = [
      { Min: [-3, -1, -3], Max: [3, 2, 3] },
      { Min: [-5, 0, -5], Max: [5, 4, 5] }
    ];
    const regionReads = [];
    for (const region of regions) {
      // The first sets a region where there was none, the second edits it
      const set = structured(
        await callTool('node_set_properties', {
          id: sun.node_id,
          properties: [
            { property_name: 'CastShadow', value: true },
            { property_name: 'ShadowRegion', value: { class: 'AABB', properties: region } }
          ]
        })
      );
      const read = structured(await callTool('node_get_properties', { id: sun.node_id, properties: ['ShadowRegion'] }));
      regionReads.push({ set: set?.err ?? null, read: read?.values?.[0]?.properties ?? null });
    }
    check(
      'A: ShadowRegion set through MCP keeps the given bounds',
      regionReads.every((item, i) => !item.set && JSON.stringify(item.read) === JSON.stringify(regions[i])),
      JSON.stringify(regionReads)
    );
    await callTool('node_remove', { id: sun.node_id });
  } else {
    check('A: property list shows current values and marks inactive properties', false, JSON.stringify(sun));
  }
  await callTool('pipeline_recorder', { action: 'begin' });
  const capture = await callTool('scene_capture_view', { width: 320, height: 180, warmup_frames: 2 });
  const captureImages = (capture.content ?? []).filter((block) => block.type === 'image');
  check(
    'A: scene_capture_view renders the scene alone',
    !capture.isError &&
      captureImages.length === 1 &&
      structured(capture)?.views?.[0]?.width === 320 &&
      structured(capture).views[0].mime_type === captureImages[0].mimeType,
    toolText(capture).slice(0, 300)
  );
  const multi = await callTool('scene_capture_view', {
    width: 160,
    height: 120,
    warmup_frames: 1,
    views: [
      { position: [4, 3, 4], target: [0, 0, 0] },
      { position: [0, 6, 0.01], target: [0, 0, 0], fov: 60 }
    ]
  });
  const multiViews = structured(multi)?.views ?? [];
  check(
    'A: scene_capture_view renders several poses',
    !multi.isError &&
      (multi.content ?? []).filter((block) => block.type === 'image').length === 2 &&
      multiViews[1]?.fov === 60 &&
      multiViews[0]?.position?.[0] === 4,
    toolText(multi).slice(0, 300)
  );
  // The pipeline cache JSON comes back whole: every shader and layout its pipelines name
  await callTool('pipeline_recorder', { action: 'end' });
  const recorder = structured(await callTool('pipeline_recorder', { action: 'status' }));
  let exportedPipelines = 0;
  let exportedSources = 0;
  const exportProblems = [];
  for (const tag of recorder?.tags ?? []) {
    const exported = structured(await callTool('pipeline_recorder', { action: 'export', tag }));
    const data = exported?.data;
    if (!data || exported.err || exported.result_truncated) {
      exportProblems.push(`tag ${tag}: ${JSON.stringify(exported).slice(0, 200)}`);
      continue;
    }
    for (const record of [...data.render, ...data.compute]) {
      for (const hash of [record.vs, record.fs, record.cs].filter(Boolean)) {
        if (typeof data.sources[hash] !== 'string') {
          exportProblems.push(`tag ${tag}: no source ${hash}`);
        }
      }
      for (const hash of record.layouts ?? []) {
        if (!data.layouts[hash]) {
          exportProblems.push(`tag ${tag}: no layout ${hash}`);
        }
      }
    }
    exportedPipelines += data.render.length + data.compute.length;
    exportedSources += Object.keys(data.sources).length;
  }
  console.log(`  pipeline_recorder export: ${exportedPipelines} pipelines, ${exportedSources} sources`);
  check(
    'A: pipeline_recorder export holds every source and layout its pipelines use',
    recorder?.available === true &&
      exportedPipelines > 0 &&
      exportedPipelines >= recorder.count &&
      exportProblems.length === 0,
    `${exportedPipelines}/${recorder?.count} pipelines, ${exportedSources} sources; ${exportProblems.slice(0, 3).join('; ')}`
  );
  const guides = toolText(await callTool('docs_search_guides', { query: 'terrain brush' }));
  check('A: docs_search_guides finds the terrain guide', guides.includes('editor/terrain-tools.md'), guides.slice(0, 300));
  const typeSearch = structured(await callTool('docs_search_types', { query: 'SceneNode', limit: 3 }));
  const typeMatch = typeSearch?.matches?.[0];
  check(
    'A: docs_search_types answers with snake_case keys',
    typeSearch?.total_entries > 0 &&
      typeof typeMatch?.start_line === 'number' &&
      typeof typeMatch.container_symbol === 'string' &&
      !('startLine' in typeMatch),
    JSON.stringify(typeSearch).slice(0, 400)
  );
  const typeSymbol = structured(await callTool('docs_get_type_symbol', { symbol: 'SceneNode' }));
  check(
    'A: docs_get_type_symbol answers with snake_case keys',
    typeSymbol?.entry?.symbol === 'SceneNode' &&
      typeof typeSymbol.excerpt?.total_lines === 'number' &&
      typeof typeSymbol.excerpt.start_line === 'number' &&
      typeof typeSymbol.related_symbols?.[0]?.end_line === 'number' &&
      typeof typeSymbol.excerpt_truncated === 'boolean',
    JSON.stringify(typeSymbol).slice(0, 400)
  );
  const guide = await callTool('docs_read_guide', { path: 'editor/scripting', section: 'lifecycle' });
  check(
    'A: docs_read_guide reads a section',
    !guide.isError && /^editor\/scripting\.md \(.*\), lines \d+-\d+ of \d+/.test(toolText(guide)),
    toolText(guide).slice(0, 200)
  );
  const skills = toolText(await callTool('skills_list', {}));
  check('A: skills_list lists the builtin skills', skills.includes('- runtime-scripts [builtin]'), skills.slice(0, 300));
  const saved = structured(
    await callTool('skills_save', {
      name: 'e2e-skill',
      description: 'An e2e test skill.',
      instructions: 'Use the blue crates.'
    })
  );
  check('A: skills_save stores a project skill', saved?.created === true && saved.path === '/skills/e2e-skill.md', JSON.stringify(saved));
  const projectSkill = toolText(await callTool('skills_get', { names: ['e2e-skill'] }));
  check(
    'A: skills_get reads the project skill',
    projectSkill.includes('[project]') && projectSkill.includes('Use the blue crates.'),
    projectSkill
  );
  const deleted = structured(await callTool('skills_delete', { name: 'e2e-skill' }));
  const afterDelete = toolText(await callTool('skills_list', {}));
  check('A: skills_delete removes it', deleted?.deleted === true && !afterDelete.includes('e2e-skill'), JSON.stringify(deleted));
}

// Undo/redo of MCP edits, batches as one undo step, duplicating, selection and focus
async function editHistoryChecks(lightId) {
  const position = async (id) =>
    structured(await callTool('node_get_local_transform', { id }))?.transform?.position?.[0] ?? null;
  const intensity = async (id) =>
    structured(await callTool('node_get_properties', { id, properties: ['Intensity'] }))?.values?.[0] ?? null;
  const findNames = async (name) =>
    (structured(await callTool('node_find', { name }))?.nodes ?? []).map((node) => node.name).sort();

  const created = structured(await callTool('node_create', { class: 'SceneNode', name: 'UndoNode' }));
  const nodeId = created?.node_id;
  await callTool('node_set_local_transform', { id: nodeId, position: [5, 0, 0] });
  const moved = await position(nodeId);
  const undo = structured(await callTool('editor_undo', {}));
  const undone = await position(nodeId);
  const redo = structured(await callTool('editor_redo', {}));
  const redone = await position(nodeId);
  check(
    'E: editor_undo and editor_redo revert and reapply a transform',
    moved === 5 && undone === 0 && redone === 5 && /Transform/.test(undo?.done?.[0] ?? '') && redo?.done?.length === 1,
    JSON.stringify({ moved, undone, redone, undo, redo })
  );

  if (lightId) {
    const before = await intensity(lightId);
    await callTool('node_set_properties', { id: lightId, properties: [{ property_name: 'Intensity', value: 7 }] });
    const set = await intensity(lightId);
    await callTool('node_remove', { id: lightId });
    const removed = await findNames('E2ELight');
    // Undoing the deletion brings the light back as a new object; undoing the edit must find it
    await callTool('editor_undo', { steps: 2 });
    const restored = await findNames('E2ELight');
    const after = await intensity(lightId);
    check(
      'E: a property edit undoes after its node was deleted and restored',
      set === 7 && removed.length === 0 && restored.length === 1 && after === before,
      JSON.stringify({ before, set, removed, restored, after })
    );
  }

  const history = structured(await callTool('editor_history', { limit: 5 }));
  check(
    'E: editor_history lists agent steps newest first',
    history?.entries?.length > 0 && history.entries.every((entry) => entry.origin === 'agent') && history.total >= history.entries.length,
    JSON.stringify(history).slice(0, 400)
  );

  const batch = structured(
    await callTool('batch', {
      label: 'Add two groups',
      calls: [
        { tool_name: 'node_create', arguments: { class: 'SceneNode', name: 'BatchA' } },
        { tool_name: 'node_create', arguments: { class: 'SceneNode', name: 'BatchB' } }
      ]
    })
  );
  const batchAdded = await findNames('Batch');
  const batchUndo = structured(await callTool('editor_undo', {}));
  const batchUndone = await findNames('Batch');
  await callTool('editor_redo', {});
  const batchRedone = await findNames('Batch');
  check(
    'E: a batch is one undo step',
    batch?.ok === true &&
      JSON.stringify(batchAdded) === '["BatchA","BatchB"]' &&
      batchUndo?.done?.[0] === 'Add two groups' &&
      batchUndone.length === 0 &&
      batchRedone.length === 2,
    JSON.stringify({ batch, batchAdded, batchUndo, batchUndone, batchRedone }).slice(0, 600)
  );

  const failed = structured(
    await callTool('batch', {
      calls: [
        { tool_name: 'node_create', arguments: { class: 'SceneNode', name: 'RollbackNode' } },
        { tool_name: 'node_set_local_transform', arguments: { id: 'no-such-node', position: [1, 2, 3] } }
      ]
    })
  );
  const rolledBack = await findNames('RollbackNode');
  check(
    'E: a failing batch undoes the calls before the failure',
    failed?.ok === false && failed.failed_index === 1 && failed.rolled_back === true && rolledBack.length === 0,
    JSON.stringify({ failed, rolledBack }).slice(0, 600)
  );
  const forbidden = structured(await callTool('batch', { calls: [{ tool_name: 'editor_undo' }] }));
  check('E: a batch refuses undo inside', !!forbidden?.err && /cannot run inside a batch/.test(forbidden.err), JSON.stringify(forbidden));

  const copies = structured(await callTool('node_duplicate', { id: nodeId, count: 2, offset: [0, 0, 3] }));
  const copyZ = [];
  for (const copy of copies?.nodes ?? []) {
    copyZ.push(structured(await callTool('node_get_local_transform', { id: copy.id }))?.transform?.position?.[2]);
  }
  const copiesFound = await findNames('UndoNode');
  await callTool('editor_undo', {});
  const copiesUndone = await findNames('UndoNode');
  check(
    'E: node_duplicate makes offset copies in one undo step',
    copies?.nodes?.length === 2 &&
      JSON.stringify(copyZ) === '[3,6]' &&
      copiesFound.length === 3 &&
      copiesUndone.length === 1,
    JSON.stringify({ copies, copyZ, copiesFound, copiesUndone })
  );

  // Terrain layer edits are undo steps that put back every layer as it was
  const terrain = structured(await callTool('node_create', { class: 'ClipmapTerrain', name: 'UndoTerrain' }));
  const terrainId = terrain?.node_id;
  const terrainLayers = async () => {
    const info = structured(await callTool('terrain_get_info', { node_id: terrainId }))?.info;
    return {
      detail: (info?.detail_layers ?? []).map((layer) => [layer.uv_scale, layer.roughness]),
      grass: (info?.grass_layers ?? []).map((layer) => [layer.kind, layer.draw_distance])
    };
  };
  const layersBefore = await terrainLayers();
  await callTool('terrain_set_detail_layers', {
    node_id: terrainId,
    layers: [{ uv_scale: 40 }, { uv_scale: 60, roughness: 0.5 }]
  });
  await callTool('terrain_set_grass_layers', { node_id: terrainId, layers: [{ kind: 'card', draw_distance: 90 }] });
  await callTool('terrain_set_grass_layers', { node_id: terrainId, layers: [{ draw_distance: 120 }, { kind: 'blade' }] });
  const layersEdited = await terrainLayers();
  await callTool('editor_undo', {});
  const layersOneUndone = await terrainLayers();
  await callTool('editor_undo', { steps: 2 });
  const layersUndone = await terrainLayers();
  await callTool('editor_redo', { steps: 3 });
  const layersRedone = await terrainLayers();
  check(
    'E: terrain detail and grass layer edits undo and redo',
    !!terrainId &&
      JSON.stringify(layersEdited.detail) === '[[40,1],[60,0.5]]' &&
      layersEdited.grass.length === 2 &&
      layersEdited.grass[0][1] === 120 &&
      JSON.stringify(layersOneUndone.grass) === '[["card",90]]' &&
      JSON.stringify(layersUndone) === JSON.stringify(layersBefore) &&
      JSON.stringify(layersRedone) === JSON.stringify(layersEdited),
    JSON.stringify({ layersBefore, layersEdited, layersOneUndone, layersUndone, layersRedone }).slice(0, 800)
  );
  await callTool('node_remove', { id: terrainId });

  const selected = structured(await callTool('editor_select', { ids: [nodeId] }));
  const selection = structured(await callTool('scene_get_selected_nodes', {}));
  const cleared = structured(await callTool('editor_select', { ids: [nodeId], mode: 'remove' }));
  check(
    'E: editor_select sets and trims the selection',
    JSON.stringify(selected?.selected) === JSON.stringify([nodeId]) &&
      (selection?.nodes ?? []).includes(nodeId) &&
      cleared?.selected?.length === 0,
    JSON.stringify({ selected, selection, cleared })
  );
  // Checkpoints journal project files: a restore puts back what files held and removes files
  // created since, and drops the checkpoints taken after it
  const readText = async (path) => structured(await callTool('asset_read_file', { path }))?.result ?? null;
  await callTool('asset_write_file', { path: '/assets/e2e-journal/kept.txt', content: 'before' });
  const first = structured(await callTool('scene_checkpoint', { label: 'journal' }));
  await callTool('asset_write_file', { path: '/assets/e2e-journal/kept.txt', content: 'after' });
  await callTool('asset_write_file', { path: '/assets/e2e-journal/new.txt', content: 'new' });
  const second = structured(await callTool('scene_checkpoint', { label: 'journal later' }));
  await callTool('asset_write_file', { path: '/assets/e2e-journal/kept.txt', content: 'later' });
  const changed = [await readText('/assets/e2e-journal/kept.txt'), await readText('/assets/e2e-journal/new.txt')];
  const restore = structured(await callTool('scene_restore', { id: first?.checkpoint?.id }));
  const kept = await readText('/assets/e2e-journal/kept.txt');
  const removed = structured(await callTool('asset_read_file', { path: '/assets/e2e-journal/new.txt' }));
  check(
    'E: scene_restore puts project files back and drops later checkpoints',
    JSON.stringify(changed) === '["later","new"]' &&
      kept === 'before' &&
      !!removed?.err &&
      JSON.stringify(restore?.discarded_checkpoints) === JSON.stringify([second?.checkpoint?.id]) &&
      (restore?.files_restored ?? []).length === 2,
    JSON.stringify({ changed, kept, removed, restore }).slice(0, 600)
  );

  const focus = structured(await callTool('editor_focus', { ids: [nodeId] }));
  check(
    'E: editor_focus frames the node and returns the camera',
    !focus?.err && JSON.stringify(focus?.focused) === JSON.stringify([nodeId]) && Array.isArray(focus?.view_center),
    JSON.stringify(focus).slice(0, 400)
  );
}

async function grassLayerChecks() {
  await callTool('scene_create', { path: '/assets/grass_e2e.zscn' });
  const terrain = structured(await callTool('node_create', { class: 'ClipmapTerrain', name: 'GrassTerrain' }));
  const terrainId = terrain?.node_id;
  const grassLayers = async () =>
    (structured(await callTool('terrain_get_info', { node_id: terrainId }))?.info?.grass_layers ?? []).map(
      (layer) => [layer.seed, layer.draw_distance]
    );
  await callTool('terrain_set_grass_layers', {
    node_id: terrainId,
    layers: [{ draw_distance: 50 }, { draw_distance: 60 }, { draw_distance: 70 }]
  });
  const added = await grassLayers();
  const removed = structured(await callTool('terrain_remove_grass_layer', { node_id: terrainId, layer: 1 }));
  const afterRemove = await grassLayers();
  await callTool('editor_undo', {});
  const undone = await grassLayers();
  await callTool('editor_redo', {});
  const redone = await grassLayers();
  await callTool('terrain_set_grass_layers', { node_id: terrainId, layers: [{}, {}, { draw_distance: 80 }] });
  const appended = await grassLayers();
  check(
    'E: terrain_remove_grass_layer removes a layer as an undo step, the others keep their seeds',
    JSON.stringify(added) === '[[0,50],[1,60],[2,70]]' &&
      removed?.num_layers === 2 &&
      JSON.stringify(afterRemove) === '[[0,50],[2,70]]' &&
      JSON.stringify(undone) === JSON.stringify(added) &&
      JSON.stringify(redone) === JSON.stringify(afterRemove) &&
      JSON.stringify(appended) === '[[0,50],[2,70],[3,80]]',
    JSON.stringify({ added, removed, afterRemove, undone, redone, appended })
  );
  // The seeds are saved with the scene
  const saved = structured(await callTool('scene_save', {}));
  await callTool('scene_create', {});
  const reopened = structured(await callTool('scene_open', { path: '/assets/grass_e2e.zscn' }));
  const reloaded = await grassLayers();
  check(
    'E: grass layer seeds survive saving and reopening the scene',
    !saved?.err && !reopened?.err && JSON.stringify(reloaded) === JSON.stringify(appended),
    JSON.stringify({ saved: saved?.err ?? null, reopened: reopened?.err ?? null, reloaded })
  );
}

async function scriptChecks() {
  const findNames = async (name) =>
    (structured(await callTool('node_find', { name }))?.nodes ?? []).map((node) => node.name).sort();
  const runScript = async (args) => structured(await callTool('editor_run_script', args));

  const placed = await runScript({
    label: 'Place script nodes',
    input: { count: 3, spacing: 4 },
    source: `async function run(tools, api, input) {
  const ids = [];
  for (let i = 0; i < input.count; i++) {
    const node = await tools.call('node_create', { class: 'SceneNode', name: 'ScriptNode' + i });
    await tools.call('node_set_local_transform', { id: node.node_id, position: [i * input.spacing, 0, 0] });
    ids.push(node.node_id);
  }
  api.log('placed', ids.length, api.math.clamp(7, 0, 5));
  return ids;
}`
  });
  const lastX =
    structured(await callTool('node_get_local_transform', { id: placed?.result?.[2] }))?.transform?.position?.[0] ?? null;
  const placedNames = await findNames('ScriptNode');
  const placedUndo = structured(await callTool('editor_undo', {}));
  const placedUndone = await findNames('ScriptNode');
  check(
    'F: editor_run_script calls tools in a loop as one undo step',
    placed?.ok === true &&
      placed.result?.length === 3 &&
      placed.tool_calls === 6 &&
      JSON.stringify(placed.logs) === '["placed 3 5"]' &&
      lastX === 8 &&
      placedNames.length === 3 &&
      placedUndo?.done?.[0] === 'Place script nodes' &&
      placedUndone.length === 0,
    JSON.stringify({ placed, lastX, placedNames, placedUndo, placedUndone }).slice(0, 800)
  );

  const failed = await runScript({
    source: `async function run(tools) {
  await tools.call('node_create', { class: 'SceneNode', name: 'ScriptFail' });
  await tools.call('node_set_local_transform', { id: 'no-such-node', position: [1, 2, 3] });
}`
  });
  const failedNames = await findNames('ScriptFail');
  check(
    'F: a failing script undoes its calls and names the line',
    failed?.ok === false && failed.rolled_back === true && failed.error_line === 3 && failedNames.length === 0,
    JSON.stringify({ failed, failedNames }).slice(0, 600)
  );

  const caught = await runScript({
    source: `async function run(tools, api) {
  try {
    await tools.call('node_set_local_transform', { id: 'no-such-node', position: [0, 0, 0] });
  } catch (err) {
    api.log('caught');
  }
  try {
    await tools.call('editor_undo', {});
  } catch (err) {
    api.log(err.message);
  }
  return 'done';
}`
  });
  check(
    'F: a script can catch failed and refused calls',
    caught?.ok === true &&
      caught.result === 'done' &&
      caught.logs?.[0] === 'caught' &&
      /cannot run inside a script/.test(caught.logs?.[1] ?? ''),
    JSON.stringify(caught).slice(0, 600)
  );

  const looping = await runScript({
    timeout_ms: 3000,
    source: `async function run(tools) {
  await tools.call('node_create', { class: 'SceneNode', name: 'ScriptLoop' });
  while (true) {}
}`
  });
  const loopNames = await findNames('ScriptLoop');
  const status = structured(await callTool('editor_status', {}));
  check(
    'F: a script stuck in a loop is stopped at its time limit and undone, the editor keeps running',
    looping?.ok === false &&
      looping.rolled_back === true &&
      /ran out of time/.test(looping.err ?? '') &&
      loopNames.length === 0 &&
      !!status &&
      !status.err,
    JSON.stringify({ looping, loopNames, status: status?.err ?? 'ok' }).slice(0, 600)
  );
}

async function assetChecks() {
  const generated = await callTool('texture_generate', {
    path: '/assets/e2e-gen/ramp.png',
    width: 64,
    height: 32,
    source: 'function pixel(p) { return [p.u, 1 - p.v, 0.5]; }'
  });
  const ramp = structured(generated);
  const rampInfo = structured(await callTool('asset_info', { path: '/assets/e2e-gen/ramp.png' }))?.info;
  const refused = structured(
    await callTool('texture_generate', { path: '/assets/e2e-gen/ramp.png', source: 'function pixel() { return 0; }' })
  );
  check(
    'G: texture_generate writes a PNG with a preview, asset_info reads its size, and it does not overwrite unasked',
    !ramp?.err &&
      ramp?.width === 64 &&
      ramp?.value_range?.[2]?.[0] === 0.5 &&
      (generated?.content ?? []).some((block) => block.type === 'image') &&
      rampInfo?.type === 'texture' &&
      rampInfo?.width === 64 &&
      rampInfo?.height === 32 &&
      /overwrite/.test(refused?.err ?? ''),
    JSON.stringify({ ramp: { ...ramp, data_url: undefined }, rampInfo, refused }).slice(0, 800)
  );

  // Periodic noise repeats after its period, so a tileable texture has no seam
  const periodic = structured(
    await callTool('texture_generate', {
      path: '/assets/e2e-gen/bumps.png',
      width: 32,
      height: 32,
      output: 'normal',
      tileable: true,
      preview: false,
      source: `function pixel(p, api) {
  for (const y of [0.3, 2.7, 5.1]) {
    const a = api.noise.fbm2(0.25, y, 3, 4, 2, 0.5, 4);
    const b = api.noise.fbm2(4.25, y + 4, 3, 4, 2, 0.5, 4);
    if (Math.abs(a - b) > 1e-12) throw new Error('fbm2 with a period does not repeat');
  }
  return api.noise.fbm2(p.u * 4, p.v * 4, 3, 4, 2, 0.5, 4);
}`
    })
  );
  check(
    'G: periodic noise repeats and texture_generate writes a normal map from heights',
    !periodic?.err && periodic?.output === 'normal' && periodic?.value_range?.length === 1,
    JSON.stringify(periodic).slice(0, 600)
  );

  const shape = structured(await callTool('mesh_create_shape', { shape: 'box', name: 'AssetBox' }));
  const shapeId = shape?.node?.id ?? shape?.node_id;
  const saved = structured(
    await callTool('node_save_prefab', { node_id: shapeId, path: '/assets/e2e-gen/box.zprefab' })
  );
  const prefab = structured(await callTool('asset_info', { path: '/assets/e2e-gen/box.zprefab' }))?.info;
  check(
    'G: asset_info gives a prefab its nodes, triangles and bounds',
    !saved?.err &&
      prefab?.type === 'prefab' &&
      prefab?.mesh_count === 1 &&
      prefab?.triangle_count > 0 &&
      prefab?.bounds?.size?.every((v) => v > 0) &&
      Array.isArray(prefab?.dependencies),
    JSON.stringify({ saved, prefab }).slice(0, 800)
  );

  const byName = structured(await callTool('asset_search', { query: 'ramp', type: 'texture' }));
  const byType = structured(await callTool('asset_search', { path: '/assets/e2e-gen', type: ['prefab', 'texture'] }));
  const badType = structured(await callTool('asset_search', { type: 'sound' }));
  check(
    'G: asset_search finds assets by words and type',
    byName?.assets?.[0]?.path === '/assets/e2e-gen/ramp.png' &&
      JSON.stringify((byType?.assets ?? []).map((a) => a.path).sort()) ===
        '["/assets/e2e-gen/box.zprefab","/assets/e2e-gen/bumps.png","/assets/e2e-gen/ramp.png"]' &&
      /Unknown asset type/.test(badType?.err ?? ''),
    JSON.stringify({ byName, byType, badType }).slice(0, 800)
  );

  const dependency = (prefab?.dependencies ?? []).find((dep) => dep.exists && dep.type === 'mesh');
  if (dependency) {
    const users = structured(await callTool('asset_search', { referencing: dependency.path }));
    const depInfo = structured(await callTool('asset_info', { path: dependency.path, referencers: true }))?.info;
    check(
      'G: asset_search referencing and asset_info referencers find the prefab using an asset',
      (users?.assets ?? []).some((a) => a.path === '/assets/e2e-gen/box.zprefab') &&
        (depInfo?.referencers ?? []).includes('/assets/e2e-gen/box.zprefab'),
      JSON.stringify({ dependency, users, referencers: depInfo?.referencers }).slice(0, 600)
    );
  } else {
    check('G: the saved prefab references an asset to look up', false, JSON.stringify(prefab?.dependencies));
  }
}

function yawDegrees(q) {
  return (2 * Math.atan2(q[1], q[3]) * 180) / Math.PI;
}

async function playSessionChecks() {
  await callTool('scene_create', { path: '/assets/play_e2e.zscn' });
  const spinner = structured(await callTool('mesh_create_shape', { shape: 'box', name: 'Spinner' }));
  const spinnerId = spinner?.node?.id;
  await callTool('script_write_source', { path: '/assets/scripts/e2e_spin.ts', content: PLAY_SPIN_SCRIPT });
  const attached = structured(
    await callTool('node_attach_script', { node_id: spinnerId, script_path: '/assets/scripts/e2e_spin.ts' })
  );
  check('A: play test script attached', !attached?.err, JSON.stringify(attached));

  const started = structured(await callTool('play_start', { mode: 'step', timeout_ms: 90000 }));
  check(
    'A: play_start saves and runs the scene',
    started?.running === true && started?.frame === 1 && started?.saved_scene === true && !started?.err,
    JSON.stringify(started)
  );
  const query = async () => structured(await callTool('play_query', { nodes: ['Spinner'] }))?.nodes?.[0] ?? null;
  const before = await query();
  const stepped = await callTool('play_step', { seconds: 1, screenshot: true });
  const steppedData = structured(stepped);
  check(
    'A: play_step advances 60 frames and returns the last one as an image',
    steppedData?.stepped_frames === 60 && (stepped?.content ?? []).some((block) => block.type === 'image'),
    JSON.stringify(steppedData)
  );
  const after = await query();
  const turned = before && after ? yawDegrees(after.world_rotation) - yawDegrees(before.world_rotation) : null;
  check(
    'A: the script runs in play (Spinner turns ~90 degrees in 1 s)',
    turned !== null && Math.abs(turned - 90) < 2,
    `turned=${turned}`
  );

  await callTool('play_input', { events: [{ type: 'key_down', code: 'KeyW' }] });
  const status = structured(await callTool('play_status', {}));
  check('A: play_status lists the held key', (status?.held_keys ?? []).includes('KeyW'), JSON.stringify(status));
  await callTool('play_step', { seconds: 0.5 });
  await callTool('play_input', { events: [{ type: 'key_up', code: 'KeyW' }] });
  const lifted = await query();
  const rise = lifted && after ? lifted.world_position[1] - after.world_position[1] : null;
  check('A: play_input reaches the script (W lifts Spinner 0.5 m)', rise !== null && Math.abs(rise - 0.5) < 0.02, `rise=${rise}`);

  await callTool('play_input', { events: [{ type: 'key_down', code: 'KeyE' }] });
  const failing = structured(await callTool('play_step', { frames: 3 }));
  await callTool('play_input', { events: [{ type: 'key_up', code: 'KeyE' }] });
  const logs = structured(await callTool('play_logs', { level: 'error' }));
  const boom = (logs?.entries ?? []).find((entry) => entry.message.includes('e2e boom'));
  check(
    'A: script errors reach play_step and play_logs with a stack',
    (failing?.new_errors ?? []).length > 0 && boom?.count === 3 && /e2e_spin/.test(boom?.stack ?? ''),
    JSON.stringify(boom ?? logs).slice(0, 600)
  );

  const stopped = structured(await callTool('play_stop', {}));
  const afterStop = structured(await callTool('play_status', {}));
  check('A: play_stop ends the session', stopped?.stopped === true && afterStop?.running === false, JSON.stringify(afterStop));
}

async function projectBuildChecks() {
  const before = structured(await callTool('project_get_settings', {}));
  check(
    'A: project_get_settings returns the settings',
    !before?.err && Array.isArray(before?.settings?.preferred_rhi) && typeof before?.settings?.build === 'object',
    JSON.stringify(before)
  );
  const rejected = structured(
    await callTool('project_set_settings', { title: 'E2E Build', startup_scene: '/assets/missing.zscn' })
  );
  const unchanged = structured(await callTool('project_get_settings', {}));
  check(
    'A: project_set_settings rejects a missing startup scene and changes nothing',
    !!rejected?.err && unchanged?.settings?.title === before?.settings?.title,
    JSON.stringify(rejected)
  );
  const set = structured(
    await callTool('project_set_settings', {
      title: 'E2E Build',
      startup_scene: '/assets/play_e2e.zscn',
      preferred_rhi: ['webgpu', 'WebGL2']
    })
  );
  check(
    'A: project_set_settings changes the given settings',
    !set?.err &&
      set?.settings?.title === 'E2E Build' &&
      set?.settings?.startup_scene === '/assets/play_e2e.zscn' &&
      JSON.stringify(set?.settings?.preferred_rhi) === '["WebGPU","WebGL2"]' &&
      JSON.stringify(set?.changed) === '["title","startup_scene","preferred_rhi"]',
    JSON.stringify(set)
  );

  const built = structured(await callTool('project_build', { check_timeout_ms: 90000 }));
  console.log(`  project_build: ${JSON.stringify(built).slice(0, 2000)}`);
  check(
    'A: project_build writes the build and its startup scene comes up without errors',
    !built?.err &&
      built?.files > 0 &&
      fs.existsSync(path.join(built?.dist_path ?? '', 'index.html')) &&
      built?.check?.ok === true &&
      built?.check?.status === 'started' &&
      built?.check?.error_count === 0 &&
      (built?.check?.missing_files ?? []).length === 0,
    JSON.stringify(built).slice(0, 1500)
  );
  check(
    'A: a build without nav meshes ships no navigation',
    !fs.existsSync(path.join(built?.dist_path ?? '', NAVIGATION_PACKAGE))
  );

  // Script errors leave the build running: they are reported as its errors
  await callTool('script_write_source', {
    path: '/assets/scripts/e2e_fail_start.ts',
    content: "throw new Error('e2e startup boom');\nexport default class {}\n"
  });
  await callTool('project_set_settings', { startup_script: '/assets/scripts/e2e_fail_start.ts' });
  const scriptFailed = structured(await callTool('project_build', { check: true, check_timeout_ms: 90000 }));
  check(
    'A: project_build reports the errors a build logs while starting',
    !scriptFailed?.err &&
      scriptFailed?.check?.status === 'started' &&
      (scriptFailed?.check?.errors ?? []).some((entry) => entry.message.includes('e2e startup boom')),
    JSON.stringify(scriptFailed?.check ?? scriptFailed).slice(0, 1500)
  );
  const cleared = structured(await callTool('project_set_settings', { startup_script: '' }));
  check('A: project_set_settings clears a setting with an empty string', cleared?.settings?.startup_script === '', JSON.stringify(cleared));

  // The engine logs a startup scene it cannot load and goes on: the check is not ok
  await callTool('asset_write_file', { path: '/assets/e2e_broken.zscn', content: 'not a scene' });
  await callTool('project_set_settings', { startup_scene: '/assets/e2e_broken.zscn' });
  const broken = structured(await callTool('project_build', { check_timeout_ms: 90000 }));
  check(
    'A: project_build reports a startup scene the build cannot load',
    !broken?.err &&
      broken?.check?.ok === false &&
      (broken?.check?.errors ?? []).some((entry) => entry.message.includes('e2e_broken.zscn')),
    JSON.stringify(broken?.check ?? broken).slice(0, 1500)
  );
  await callTool('project_set_settings', { startup_scene: '/assets/play_e2e.zscn' });
}

const NAVIGATION_PACKAGE = 'libs/deps/@zephyr3d/navigation';

/** Nav meshes from the volume to the finished game: built, asked, kept up to date, walked on and shipped */
async function navigationChecks() {
  const near = (a, b, tolerance) =>
    Array.isArray(a) && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
  const box = async (name, position, scale, preset = 'static_collider') => {
    const id = structured(await callTool('mesh_create_shape', { shape: 'box', name }))?.node?.id;
    await callTool('node_set_local_transform', { id, position, scale });
    await callTool('node_set_physics', { node_id: id, preset });
    return id;
  };
  await callTool('scene_create', { path: '/assets/nav/nav_e2e.zscn' });
  // A floor of 20 by 20 whose top is at 0, parted by a wall that leaves 3 open at one end
  await box('Floor', [0, -0.5, 0], [20, 1, 20]);
  const wall = await box('Wall', [0, 1, -1.5], [1, 2, 17]);
  const none = structured(await callTool('nav_query', { from: [-5, 0, 0], to: [5, 0, 0] }));
  const noVolume = structured(await callTool('nav_build', {}));
  check(
    'N: nav tools say what is missing',
    /nav_build/.test(none?.err ?? '') && /NavMeshVolume/.test(noVolume?.err ?? ''),
    JSON.stringify({ none, noVolume })
  );

  const volume = structured(await callTool('node_create', { class: 'NavMeshVolume', name: 'Nav Mesh' }))?.node_id;
  await callTool('node_set_properties', { id: volume, properties: [{ property_name: 'Size', value: [24, 8, 24] }] });
  const bounds = structured(await callTool('node_get_world_bounds', { id: volume }))?.bounds?.size;
  const built = structured(await callTool('nav_build', {}))?.results ?? [];
  const file = '/assets/nav/nav_e2e.NavMesh.znav';
  check(
    'N: nav_build builds the nav mesh and keeps it beside the scene',
    near(bounds, [24, 8, 24], 0.01) &&
      built.length === 1 &&
      built[0].path === file &&
      !built[0].err &&
      built[0].warnings.length === 0 &&
      // Both sides of the wall, the way around its end and its top, without the margins
      Math.abs(built[0].area - (19.4 * 19.4 - 1.6 * 17.3 + 0.4 * 16.4)) < 12,
    JSON.stringify({ bounds, built })
  );
  const again = structured(await callTool('nav_build', {}))?.results?.[0];
  check('N: nav_build leaves what is up to date', again?.skipped === true && again?.path === file, JSON.stringify(again));

  const around = structured(await callTool('nav_query', { from: [-5, 0, 0], to: [5, 0, 0], radius: 6, count: 5 }));
  check(
    'N: nav_query finds the way around the wall',
    around?.path?.complete === true &&
      around.path.length > 17 &&
      around.path.points.length > 3 &&
      around.path.points.slice(1, -1).every((p) => p[2] > 7) &&
      around.direct?.clear === false &&
      near(around.direct.point, [-0.8, 0, 0], 0.2) &&
      around.random_points?.length === 5 &&
      around.random_points.every((p) => Math.hypot(p[0] + 5, p[2]) <= 6.01) &&
      around.outdated_volumes.length === 0 &&
      around.notes.length === 0,
    JSON.stringify(around)
  );

  // How the editor sees it: the status in the inspector, compared again after changes and undo
  const status = async () => {
    await sleep(1800);
    const result = await evalInEditor(`
      const volume = controller.model.scene.navMeshVolumes[0];
      const [text] = controller.view.getNavMeshAccessors(volume);
      const value = { num: [], str: [], bool: [], object: [] };
      text.get.call(volume, value);
      return value.str[0];`);
    return String(result?.result ?? result?.value ?? result);
  };
  const listed = await evalInEditor(`
    const grid = controller.view._propGrid;
    grid.object = controller.model.scene.navMeshVolumes[0];
    await new Promise((resolve) => setTimeout(resolve, 300));
    return grid.root.properties.map((p) => p.name);`);
  const rows = listed?.result ?? listed?.value ?? listed;
  check(
    'N: the inspector has the status and the build button right after the nav mesh',
    Array.isArray(rows) &&
      rows[0] === 'NavMeshVolume' &&
      rows.slice(rows.indexOf('NavMesh') + 1).slice(0, 3).join() === 'NavMeshStatus,BuildNavMesh,SceneNode' &&
      rows.filter((name) => name === 'BuildNavMesh').length === 1,
    JSON.stringify(listed)
  );
  const fresh = await status();
  await callTool('node_set_local_transform', { id: wall, position: [0, 1, 0], scale: [1, 2, 20] });
  const moved = await status();
  const stale = structured(await callTool('nav_query', { from: [-5, 0, 0], to: [5, 0, 0] }));
  await callTool('editor_undo', {});
  const undone = await status();
  check(
    'N: a nav mesh is out of date once the scene has changed, until that is undone',
    fresh.startsWith('Up to date') &&
      moved.startsWith('Out of date') &&
      stale?.outdated_volumes?.[0] === volume &&
      undone.startsWith('Up to date'),
    JSON.stringify({ fresh, moved, stale, undone })
  );
  await callTool('editor_redo', {});
  const closed = structured(await callTool('nav_build', {}))?.results?.[0];
  const blocked = structured(await callTool('nav_query', { from: [-5, 0, 0], to: [5, 0, 0] }));
  check(
    'N: built again in the same file, there is no way through the closed wall',
    closed?.path === file && blocked?.path?.complete === false && blocked.notes.length === 1,
    JSON.stringify({ closed, blocked })
  );
  await callTool('editor_undo', {});

  // The wireframe of a turned volume stays along the axes of the world, as its box does
  await callTool('node_set_local_transform', {
    id: volume,
    rotation: [0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)]
  });
  await sleep(500);
  const turned = await evalInEditor(`
    const volume = controller.model.scene.navMeshVolumes[0];
    const { minPoint, maxPoint } = volume.children[0].getWorldBoundingVolume().toAABB();
    const box = volume.getWorldBounds();
    const m = volume.worldMatrix;
    return [m[0], maxPoint.x - minPoint.x, box.maxPoint.x - box.minPoint.x];`);
  const wire = turned?.result ?? turned?.value ?? turned;
  check(
    'N: the wireframe of a turned volume shows its box',
    Array.isArray(wire) && Math.abs(wire[0] - Math.SQRT1_2) < 0.01 && Math.abs(wire[2] - 24 * Math.SQRT2) < 0.01 && wire[1] >= wire[2] - 0.01,
    JSON.stringify(turned)
  );
  await callTool('editor_undo', {});

  // A copy of the volume must not write over the nav mesh of the first
  const copy = structured(await callTool('node_duplicate', { id: volume }));
  const copyId = copy?.nodes?.[0]?.id;
  const second = structured(await callTool('nav_build', { node_id: copyId, force: true }))?.results?.[0];
  check(
    'N: a copied volume gets a nav mesh of its own',
    !!copyId && !second?.err && !!second?.path && second.path !== file,
    JSON.stringify({ copy, second })
  );
  await callTool('node_remove', { id: copyId });
  await callTool('nav_build', {});

  // The script of the skill walks a character back and forth and after the player, in play and in a build
  const skill = fs.readFileSync(path.join(editorRoot, 'mcp/skills/navigation.md'), 'utf8');
  const script = /```ts\r?\n([\s\S]*?)```/.exec(skill)[1].replace(
    'this.node = host;',
    `this.node = host;
    host.navAgent!.on('moveend', (result) => {
      if (result === 'unreachable') console.error('No way found');
    });`
  );
  await callTool('script_write_source', { path: '/assets/scripts/e2e_walk.ts', content: script });
  const character = async (name, position) => {
    const id = structured(await callTool('node_create', { class: 'SceneNode', name, position }))?.node_id;
    await callTool('node_set_physics', { node_id: id, preset: 'character' });
    return id;
  };
  const walker = await character('Walker', [-5, 0.05, 0]);
  await callTool('node_set_properties', {
    id: walker,
    properties: [{ property_name: 'NavAgent', value: { class: 'NavAgent', properties: { Speed: 4 } } }]
  });
  await callTool('node_attach_script', { node_id: walker, script_path: '/assets/scripts/e2e_walk.ts' });
  await character('Player', [8, 0.05, 8]);
  const agent = structured(await callTool('node_get_properties', { id: walker, properties: ['NavAgent'] }))?.values?.[0];
  check(
    'N: a node gets an agent with a property',
    agent?.class === 'NavAgent' && agent.properties?.Speed === 4 && agent.properties?.Avoidance === 'good',
    JSON.stringify(agent)
  );
  // Agents do nothing in the editor, where no script runs
  const inEditor = structured(await callTool('node_get_local_transform', { id: walker }))?.transform?.position;
  const started = structured(await callTool('play_start', { mode: 'step', timeout_ms: 90000 }));
  const where = async () =>
    (structured(await callTool('play_query', { nodes: ['Walker', 'Player'] }))?.nodes ?? []).map((n) => n.world_position);
  await callTool('play_step', { seconds: 2.5 });
  const [half] = await where();
  // The player has no agent of its own, and is seen on its way
  const walked = structured(await callTool('play_walk_to', { node: 'Player', to: [5, 0, -4] }));
  await callTool('play_step', { seconds: 4 });
  const [hunter, prey] = await where();
  const nowhere = structured(await callTool('play_walk_to', { node: 'Player', to: [0, 0, 30] }));
  const sent = structured(await callTool('play_walk_to', { node: 'Walker', to: [-5, 0, 0], screenshot: true }));
  const nobody = structured(await callTool('play_walk_to', { node: 'Nobody', to: 'Player' }));
  const logs = structured(await callTool('play_logs', { level: 'error' }));
  await callTool('play_stop', {});
  check(
    'N: in play an agent walks around the wall and goes after the player',
    !started?.err &&
      near(inEditor, [-5, 0.05, 0], 0.001) &&
      half?.[2] > 5 &&
      near(prey, [5, 0.02, -4], 0.2) &&
      // Half a metre between their outsides
      Math.abs(Math.hypot(hunter[0] - prey[0], hunter[2] - prey[2]) - 1.1) < 0.2 &&
      (logs?.entries ?? []).length === 0,
    JSON.stringify({ started, half, hunter, prey, logs }).slice(0, 1200)
  );
  check(
    'N: play_walk_to brings a character to a place, or tells why it does not get there',
    walked?.result === 'reached' &&
      walked.note === null &&
      near(walked.position, [5, 0.02, -4], 0.2) &&
      walked.stepped_frames > 120 &&
      Math.abs(walked.seconds - walked.stepped_frames / 60) < 0.01 &&
      nowhere?.result === 'unreachable' &&
      /not on a nav mesh/.test(nowhere.note) &&
      sent?.result === 'interrupted' &&
      /script/.test(sent.note) &&
      sent.width > 0 &&
      /no node "Nobody"/.test(nobody?.err ?? ''),
    JSON.stringify({ walked, nowhere, sent, nobody }).slice(0, 2500)
  );

  await callTool('project_set_settings', { startup_scene: '/assets/nav/nav_e2e.zscn' });
  const shipped = structured(await callTool('project_build', { check_timeout_ms: 90000 }));
  const inBuild = (file) => fs.existsSync(path.join(shipped?.dist_path ?? '', file));
  check(
    'N: the build ships the navigation and the nav mesh, and the character finds its way there too',
    !shipped?.err &&
      shipped?.check?.ok === true &&
      shipped?.check?.error_count === 0 &&
      (shipped?.check?.missing_files ?? []).length === 0 &&
      ['index.js', 'recast/recast-navigation.wasm.wasm', 'recast/nav_worker.js', 'recast/LICENSE'].every((name) =>
        inBuild(`${NAVIGATION_PACKAGE}/${name}`)
      ) &&
      inBuild(file),
    JSON.stringify(shipped).slice(0, 1500)
  );
  await callTool('project_set_settings', { startup_scene: '/assets/play_e2e.zscn' });

  // Terrain: its heights come back from the file as they were, so its nav mesh stays up to date
  await callTool('scene_create', { path: '/assets/nav/nav_terrain_e2e.zscn' });
  const terrain = structured(await callTool('node_create', { class: 'ClipmapTerrain', name: 'Terrain' }))?.node_id;
  await callTool('terrain_generate', {
    node_id: terrain,
    target: 'height',
    source: 'function sample(p, api) { return 6 + 5 * api.noise.fbm2(p.x * 0.03, p.z * 0.03, 7, 4); }'
  });
  await callTool('node_set_physics', { node_id: terrain, preset: 'static_collider', collider: { shape: 'terrain' } });
  const center = structured(await callTool('node_get_world_bounds', { id: terrain }))?.bounds;
  const ground = structured(
    await callTool('node_create', {
      class: 'NavMeshVolume',
      name: 'Ground',
      position: center.min.map((v, i) => (v + center.max[i]) / 2)
    })
  )?.node_id;
  await callTool('node_set_properties', { id: ground, properties: [{ property_name: 'Size', value: [40, 60, 40] }] });
  const hills = structured(await callTool('nav_build', {}))?.results?.[0];
  await callTool('scene_save', {});
  await callTool('scene_open', { path: '/assets/nav/nav_terrain_e2e.zscn' });
  const reopened = structured(await callTool('nav_build', {}))?.results?.[0];
  check(
    'N: a nav mesh on a terrain is still up to date after saving and opening the scene',
    !hills?.err && hills?.area > 400 && hills?.skipped === false && reopened?.skipped === true,
    JSON.stringify({ center, hills, reopened })
  );
}

/** Ground that costs more and links between places: set up, asked about, shown, edited and walked over */
async function navigationLinkChecks() {
  const near = (a, b, tolerance) =>
    Array.isArray(a) && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
  const value = (result) => result?.result ?? result?.value ?? result;
  await callTool('scene_create', { path: '/assets/nav/nav_links_e2e.zscn' });
  // Two floors with a gap of 2 between them, the right one 1 lower
  for (const [name, position] of [
    ['Left', [-5.5, -0.5, 0]],
    ['Right', [5.5, -1.5, 0]]
  ]) {
    const id = structured(await callTool('mesh_create_shape', { shape: 'box', name }))?.node?.id;
    await callTool('node_set_local_transform', { id, position, scale: [9, 1, 20] });
    await callTool('node_set_physics', { node_id: id, preset: 'static_collider' });
  }
  const volume = structured(await callTool('node_create', { class: 'NavMeshVolume', name: 'Nav Mesh' }))?.node_id;
  await callTool('node_set_properties', { id: volume, properties: [{ property_name: 'Size', value: [24, 8, 24] }] });
  const water = structured(
    await callTool('node_create', { class: 'NavAreaVolume', name: 'Water', position: [5.5, -1, 0] })
  )?.node_id;
  await callTool('node_set_properties', {
    id: water,
    properties: [
      { property_name: 'Size', value: [2, 2, 20] },
      { property_name: 'Cost', value: 4 },
      { property_name: 'Area', value: 'water' }
    ]
  });
  const link = structured(await callTool('node_create', { class: 'NavLink', name: 'Jump', position: [-1.4, 0, 9] }))
    ?.node_id;
  await callTool('node_set_properties', {
    id: link,
    properties: [
      { property_name: 'End', value: [2.8, 6, 0] },
      { property_name: 'Motion', value: 'jump' }
    ]
  });
  const [from, to] = [
    [-5, 0, 0],
    [8, -1, 0]
  ];
  const ask = async (args = {}) => structured(await callTool('nav_query', { from, to, ...args }));
  /** What the inspector says of the link once that begins as expected, the color and height of its line */
  const stateOf = async (expected) => {
    let state = null;
    for (let i = 0; i < 20 && !state?.[0]?.startsWith(expected); i++) {
      await sleep(500);
      state = value(
        await evalInEditor(`
          const link = controller.model.scene.navLinks[0];
          const [text] = controller.view.getNavLinkAccessors(link);
          const value = { num: [], str: [], bool: [], object: [] };
          text.get.call(link, value);
          const proxy = link.children[0];
          const { minPoint, maxPoint } = proxy.getWorldBoundingVolume().toAABB();
          return [value.str[0], [...proxy.material.albedoColor], maxPoint.y - minPoint.y];`)
      );
    }
    return state;
  };
  const built = structured(await callTool('nav_build', {}));
  const apart = { query: await ask(), state: await stateOf('Not connected') };
  check(
    'L: a link that ends in the air is reported as not connected',
    built?.results?.[0]?.err === null &&
      built.unconnected_links?.length === 1 &&
      built.unconnected_links[0].node_id === link &&
      apart.query?.path?.complete === false &&
      apart.query.notes.some((note) => note.includes('Jump')) &&
      apart.state?.[0].startsWith('Not connected'),
    JSON.stringify({ built, apart })
  );

  // The edit tool: the first click moves the link there, the second sets its end, each a step to undo
  const clicked = value(
    await evalInEditor(`
      const link = controller.model.scene.navLinks[0];
      const view = controller.view;
      const ctx = {
        editor: controller.editor,
        executeCommand: (command) => view.cmdManager.execute(command),
        notifySceneChanged() {},
        refreshProperties() {},
        getCamera: () => controller.model.scene.mainCamera,
        getViewportRect: () => [0, 0, 100, 100]
      };
      const tool = controller.editor.plugins.createEditTool(link, ctx);
      const click = async (x, y, z) => {
        const used = tool.handlePointerEvent({ type: 'pointerdown', button: 0 }, null, new link.end.constructor(x, y, z));
        await new Promise((resolve) => setTimeout(resolve, 100));
        return used;
      };
      const ends = () => [link.start, link.end].map((p) => [...link.thisToWorld(p)]);
      const before = ends();
      const used = [await click(-1.4, 0, 2)];
      const first = ends();
      used.push(await click(1.4, -1, 1));
      const second = ends();
      tool.dispose();
      return { used, before, first, second, position: [...link.getWorldPosition()] };`)
  );
  const connected = { query: await ask(), state: await stateOf('Connected') };
  check(
    'L: two clicks put the ends of a link, and it can be used at once',
    clicked?.used?.join() === 'true,true' &&
      near(clicked.first?.[0], [-1.4, 0, 2], 0.001) &&
      near(clicked.first?.[1], clicked.before[1], 0.001) &&
      near(clicked.second?.[0], [-1.4, 0, 2], 0.001) &&
      near(clicked.second?.[1], [1.4, -1, 1], 0.001) &&
      near(clicked.position, [-1.4, 0, 2], 0.001) &&
      connected.query?.path?.complete === true &&
      connected.query.path.links.length === 1 &&
      connected.query.path.links[0].node_id === link &&
      near(connected.query.path.points[connected.query.path.links[0].index], [-1.4, 0, 2], 0.05) &&
      near(connected.query.path.points[connected.query.path.links[0].index + 1], [1.4, -1, 1], 0.05) &&
      connected.state?.[0].startsWith('Connected') &&
      // The line has the arc of the jump, half a unit above the higher end
      Math.abs(connected.state[2] - 1.5) < 0.05 &&
      connected.state[1].join() !== apart.state[1].join(),
    JSON.stringify({ clicked, connected })
  );
  await callTool('editor_undo', {});
  const undone = await ask();
  await callTool('editor_redo', {});
  check(
    'L: setting an end can be undone',
    undone?.path?.complete === false && (await ask())?.path?.complete === true,
    JSON.stringify(undone)
  );

  // Water costs more, and some keep off it
  const swims = await ask({ area_costs: { water: 1 } });
  const dry = await ask({ area_costs: { water: null } });
  const wrong = await ask({ area_costs: { water: -1 } });
  const fills = value(
    await evalInEditor(`
      controller.view._showNavMeshes = true;
      await new Promise((resolve) => setTimeout(resolve, 1800));
      const entries = [...controller.view._navMeshGizmo._entries.values()];
      return [entries.map((entry) => entry.fills.length), controller.model.scene.navMeshVolumes[0].navMesh.areas];`)
  );
  await evalInEditor('controller.view._showNavMeshes = false;');
  check(
    'L: ground that costs more is told apart, and kept off by whom it is to be',
    swims?.path?.complete === true &&
      dry?.path?.complete === false &&
      /area_costs/.test(wrong?.err ?? '') &&
      JSON.stringify(fills) === JSON.stringify([[2], [{ name: 'water', cost: 4 }]]),
    JSON.stringify({ swims, dry, wrong, fills })
  );

  // A character with its controller jumps over in play, and the link tells of it
  await callTool('script_write_source', {
    path: '/assets/scripts/e2e_link.ts',
    content: `import type { NavLink } from '@zephyr3d/scene';
import { RuntimeScript } from '@zephyr3d/scene';

export default class extends RuntimeScript<NavLink> {
  onAttached(link: NavLink) {
    link.on('linkstart', (crossing) => {
      console.log('jumps', crossing.agent.node?.name);
      crossing.waitFor(new Promise((resolve) => setTimeout(resolve, 50)));
    });
    link.on('linkend', (crossing) => {
      console.log('lands', crossing.completed);
    });
  }
}
`
  });
  await callTool('node_attach_script', { node_id: link, script_path: '/assets/scripts/e2e_link.ts' });
  const hero = structured(await callTool('node_create', { class: 'SceneNode', name: 'Hero', position: [-5, 0.05, 0] }))
    ?.node_id;
  await callTool('node_set_physics', { node_id: hero, preset: 'character' });
  await callTool('node_set_properties', {
    id: hero,
    properties: [
      {
        property_name: 'NavAgent',
        value: {
          class: 'NavAgent',
          properties: { AreaCosts: [{ class: 'NavAreaCost', properties: { Area: 'water', Cost: 1 } }] }
        }
      }
    ]
  });
  await callTool('scene_save', {});
  await callTool('scene_open', { path: '/assets/nav/nav_links_e2e.zscn' });
  const agent = structured(await callTool('node_get_properties', { id: hero, properties: ['NavAgent'] }))?.values?.[0];
  const started = structured(await callTool('play_start', { mode: 'step', timeout_ms: 90000 }));
  const across = structured(await callTool('play_walk_to', { node: 'Hero', to }));
  const back = structured(await callTool('play_walk_to', { node: 'Hero', to: from }));
  const logs = structured(await callTool('play_logs', {}));
  await callTool('play_stop', {});
  const said = (logs?.entries ?? []).map((entry) => entry.message ?? entry.text ?? '').filter((m) => /jumps|lands/.test(m));
  check(
    'L: in play a character jumps over the gap and back, and the script of the link hears of it',
    !started?.err &&
      JSON.stringify(agent?.properties?.AreaCosts ?? '').includes('water') &&
      across?.result === 'reached' &&
      near(across.position, [8, -0.98, 0], 0.2) &&
      back?.result === 'reached' &&
      near(back.position, [-5, 0.02, 0], 0.2) &&
      across.new_errors?.length === 0 &&
      said.length === 4 &&
      /jumps.*Hero/.test(said[0]) &&
      /lands.*true/.test(said[1]),
    JSON.stringify({ started, agent, across, back, logs }).slice(0, 3000)
  );
}

/** A nav mesh that is made from the running scene and follows what falls and is built there */
async function navigationDynamicChecks() {
  const near = (a, b, tolerance) =>
    Array.isArray(a) && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
  const value = (result) => result?.result ?? result?.value ?? result;
  await callTool('scene_create', { path: '/assets/nav/nav_dynamic_e2e.zscn' });
  const box = async (name, position, scale, preset) => {
    const id = structured(await callTool('mesh_create_shape', { shape: 'box', name }))?.node?.id;
    await callTool('node_set_local_transform', { id, position, scale });
    await callTool('node_set_physics', { node_id: id, preset });
    return id;
  };
  const floor = await box('Floor', [0, -0.5, 0], [20, 1, 20], 'static_collider');
  const crate = await box('Crate', [-1.5, 2.5, 0], [2, 1, 2], 'dynamic_body');
  await callTool('node_set_properties', { id: crate, properties: [{ property_name: 'Walkability', value: 'obstacle' }] });
  const volume = structured(await callTool('node_create', { class: 'NavMeshVolume', name: 'Nav Mesh' }))?.node_id;
  await callTool('node_set_properties', {
    id: volume,
    properties: [
      { property_name: 'Size', value: [24, 8, 24] },
      { property_name: 'Dynamic', value: true }
    ]
  });
  const player = structured(await callTool('node_create', { class: 'SceneNode', name: 'Player', position: [-6, 0.05, 0] }))
    ?.node_id;
  await callTool('node_set_physics', { node_id: player, preset: 'character' });
  await callTool('script_write_source', {
    path: '/assets/scripts/e2e_level.ts',
    content: `import { Vector3 } from '@zephyr3d/base';
import { Collider, NodePhysics, RuntimeScript, SceneNode } from '@zephyr3d/scene';

/** Tells when one can walk through the level, and builds a wall behind the player */
export default class extends RuntimeScript<SceneNode> {
  private host: SceneNode | null = null;
  private isAsked = false;
  private isWalled = false;
  onAttached(host: SceneNode) {
    this.host = host;
  }
  onUpdate() {
    const scene = this.host?.scene;
    const navigation = scene?.navigation;
    const player = scene?.findNodeByName('Player');
    if (!scene || !navigation || !player) return;
    if (!this.isAsked) {
      this.isAsked = true;
      void navigation.whenBuilt().then(() => {
        const path = navigation.findPath(new Vector3(-6, 0, 5), new Vector3(6, 0, 5));
        console.error(\`level ready: \${path?.complete} \${path?.length.toFixed(1)}\`);
      });
    }
    if (!this.isWalled && player.position.x > 4.5) {
      this.isWalled = true;
      const wall = new SceneNode(scene);
      wall.position.setXYZ(2.5, 1, -1.5);
      const collider = new Collider();
      collider.size = new Vector3(1, 2, 17);
      wall.physics = new NodePhysics({ colliders: [collider] });
    }
  }
}
`
  });
  await callTool('node_attach_script', { node_id: floor, script_path: '/assets/scripts/e2e_level.ts' });
  await callTool('scene_save', {});
  await sleep(1000);
  const edited = value(
    await evalInEditor(`
      const { navMeshVolumes, navigation } = controller.model.scene;
      const [text] = controller.view.getNavMeshAccessors(navMeshVolumes[0]);
      const value = { num: [], str: [], bool: [], object: [] };
      text.get.call(navMeshVolumes[0], value);
      return [value.str[0], navigation.enabled, navigation.getNavMesh(navMeshVolumes[0])];`)
  );
  const asked = structured(await callTool('nav_query', { from: [-5, 0, 0], to: [5, 0, 0] }));
  check(
    'N: the editor tells that the game makes the nav mesh, and leaves that to it',
    /made when the game starts/.test(edited?.[0] ?? '') &&
      edited[1] === false &&
      edited[2] === null &&
      /nav_build/.test(asked?.err ?? ''),
    JSON.stringify({ edited, asked })
  );
  const started = structured(await callTool('play_start', { mode: 'step', timeout_ms: 90000 }));
  // The crate falls and comes to rest on the straight way
  await callTool('play_step', { seconds: 2 });
  const there = structured(await callTool('play_walk_to', { node: 'Player', to: [6, 0, 0] }));
  const fallen = structured(await callTool('play_query', { nodes: ['Crate'] }))?.nodes?.[0]?.world_position;
  const back = structured(await callTool('play_walk_to', { node: 'Player', to: [-6, 0, 0] }));
  const logs = structured(await callTool('play_logs', { level: 'error' }));
  await callTool('play_stop', {});
  check(
    'N: in play characters go around what has fallen on their way, and around a wall built behind them',
    !started?.err &&
      (logs?.entries ?? []).length === 1 &&
      /level ready: true 12\.0/.test(JSON.stringify(logs.entries[0])) &&
      there?.result === 'reached' &&
      near(fallen, [-1.5, 0.5, 0], 0.05) &&
      back?.result === 'reached' &&
      near(back.position, [-6, 0.02, 0], 0.2) &&
      back.seconds > there.seconds + 1,
    JSON.stringify({ started, there, fallen, back, logs }).slice(0, 3000)
  );
  await callTool('project_set_settings', { startup_scene: '/assets/nav/nav_dynamic_e2e.zscn' });
  const shipped = structured(await callTool('project_build', { check_timeout_ms: 90000 }));
  check(
    'N: the finished game can make its nav mesh, too',
    !shipped?.err &&
      shipped?.check?.status === 'started' &&
      // Its hidden window hardly draws any frames, so it may not be that far yet
      shipped.check.errors.every(({ message }) => /level ready: true 12\.0/.test(message)) &&
      shipped.check.missing_files.length === 0 &&
      ['recast/recast-navigation.wasm.wasm', 'recast/nav_worker.js'].every((name) =>
        fs.existsSync(path.join(shipped.dist_path, NAVIGATION_PACKAGE, name))
      ),
    JSON.stringify(shipped).slice(0, 1500)
  );
  await callTool('project_set_settings', { startup_scene: '/assets/play_e2e.zscn' });
}

const TEMPLATE_HUD = '/assets/ui/hud.zui';

/** Each project template: creates a project that builds without errors, and its scripts play */
async function projectTemplateChecks() {
  const playerAfterWalking = async (seconds) => {
    const query = async () => structured(await callTool('play_query', { nodes: ['Player'] }))?.nodes?.[0] ?? null;
    const before = await query();
    await callTool('play_input', { events: [{ type: 'key_down', code: 'KeyW' }] });
    await callTool('play_step', { seconds });
    await callTool('play_input', { events: [{ type: 'key_up', code: 'KeyW' }] });
    const after = await query();
    return before && after ? after.world_position.map((v, i) => v - before.world_position[i]) : null;
  };
  for (const template of ['third_person', 'first_person', 'showroom']) {
    const dir = path.join(tmpRoot, `template-${template}`);
    rmrf(dir);
    const created = structured(
      await callTool('project_create', {
        name: `E2E ${template}`,
        path: dir,
        template,
        discard_scene_changes: true,
        timeout_ms: 120000
      })
    );
    check(
      `T: project_create from the ${template} template opens its startup scene`,
      !created?.err &&
        created?.startup_scene === '/assets/scenes/main.zscn' &&
        created?.scene_path === '/assets/scenes/main.zscn',
      JSON.stringify(created)
    );
    const nodeId = async (name) => structured(await callTool('node_find', { name }))?.nodes?.[0]?.id ?? null;
    const sunId = await nodeId('Sun');
    const readCasters = async () => {
      const names = ['ShadowStaticCasters', 'ShadowDynamicCasters', 'ShadowRegionLimit'];
      const read = sunId ? structured(await callTool('node_get_properties', { id: sunId, properties: names })) : null;
      const values = read?.values ?? [];
      const ids = (value) => (Array.isArray(value) ? value.map((item) => item?.properties?.Node ?? null) : null);
      return { read, static: ids(values[0]), dynamic: ids(values[1]), limit: values[2] ?? null };
    };
    const expected = {
      third_person: { static: ['Level'], dynamic: ['Player', 'Crates'] },
      first_person: { static: ['Level'], dynamic: ['Crates'] },
      showroom: { static: ['Pedestal'], dynamic: ['Turntable'] }
    }[template];
    const expectedIds = {
      static: await Promise.all(expected.static.map(nodeId)),
      dynamic: await Promise.all(expected.dynamic.map(nodeId))
    };
    const casters = await readCasters();
    check(
      `T: the ${template} template sun keeps its shadow casters and limit through saving and loading`,
      JSON.stringify(casters.static) === JSON.stringify(expectedIds.static) &&
        JSON.stringify(casters.dynamic) === JSON.stringify(expectedIds.dynamic) &&
        expectedIds.static.every(Boolean) &&
        expectedIds.dynamic.every(Boolean) &&
        !!casters.limit,
      JSON.stringify({ expectedIds, read: casters.read }).slice(0, 1500)
    );
    if (template === 'third_person') {
      const ledge = await nodeId('Ledge');
      const set = structured(
        await callTool('node_set_properties', {
          id: sunId,
          properties: [
            {
              property_name: 'ShadowStaticCasters',
              value: [{ properties: { Node: expectedIds.static[0] } }, { properties: { Node: ledge } }]
            }
          ]
        })
      );
      const afterSet = await readCasters();
      await callTool('editor_undo', {});
      const afterUndo = await readCasters();
      check(
        "T: node_set_properties sets a light's shadow caster list, and editor_undo puts it back",
        !set?.err &&
          JSON.stringify(afterSet.static) === JSON.stringify([expectedIds.static[0], ledge]) &&
          JSON.stringify(afterUndo.static) === JSON.stringify(expectedIds.static),
        JSON.stringify({ set, afterSet: afterSet.static, afterUndo: afterUndo.static })
      );
    }
    const scripts = {
      third_person: ['scripts/thirdpersonplayer.ts', 'ui/hud.ts'],
      first_person: ['scripts/firstpersonplayer.ts', 'ui/hud.ts'],
      showroom: ['scripts/orbitviewer.ts', 'scripts/turntable.ts', 'ui/hud.ts']
    }[template];
    for (const script of scripts) {
      const diagnostics = structured(
        await callTool('script_diagnostics', { path: `/assets/${script}`, timeout_ms: 60000 })
      );
      check(
        `T: ${script} of the ${template} template type-checks`,
        !diagnostics?.err && diagnostics?.summary?.error_count === 0,
        JSON.stringify(diagnostics).slice(0, 1500)
      );
    }
    const layouts = [
      await callTool('ui_check', { path: TEMPLATE_HUD }),
      await callTool('ui_check', { path: TEMPLATE_HUD, sizes: [[844, 390]], safe_insets: [47, 0, 47, 21] }),
      await callTool('ui_check', { path: TEMPLATE_HUD, sizes: [[390, 844]], safe_insets: [0, 47, 0, 34] })
    ].map(structured);
    check(
      `T: the HUD of the ${template} template fits the usual screens and a phone held either way`,
      layouts.every((layout) => !layout?.err && layout?.issues?.length === 0),
      JSON.stringify(layouts).slice(0, 1500)
    );
    const built = structured(await callTool('project_build', { check_timeout_ms: 90000 }));
    check(
      `T: the ${template} template builds and starts without errors`,
      !built?.err && built?.check?.ok === true,
      JSON.stringify(built?.check ?? built).slice(0, 1500)
    );
    if (template !== 'showroom') {
      // In line with the steps up to the platform, a second's walk before them: play saves the move
      await callTool('node_set_local_transform', { id: await nodeId('Player'), position: [6, 0, 5] });
    }
    const started = structured(await callTool('play_start', { mode: 'step', timeout_ms: 90000 }));
    check(`T: the ${template} template plays`, started?.running === true && !started?.err, JSON.stringify(started));
    await callTool('play_step', { seconds: 0.5 });
    const helpShown = async () => {
      const { ui } = structured(await callTool('play_query', { ui: ['help', 'crosshair', 'title'] })) ?? {};
      return Object.fromEntries((ui?.[0]?.elements ?? []).map(({ name, shown }) => [name, shown]));
    };
    const hud = await helpShown();
    check(
      `T: the ${template} template tells how to play`,
      hud.help === true &&
        hud.crosshair === (template === 'first_person' ? true : undefined) &&
        hud.title === (template === 'showroom' ? true : undefined),
      JSON.stringify(hud)
    );
    if (template === 'showroom') {
      await callTool('play_input', { events: [{ type: 'click', x: 300, y: 200 }] });
      await callTool('play_step', { seconds: 0.5 });
      const after = await helpShown();
      check('T: the help of the showroom goes away with the first click', after.help === false, JSON.stringify(after));
    }
    if (template === 'showroom') {
      const query = async () =>
        structured(await callTool('play_query', { nodes: ['Turntable'] }))?.nodes?.[0] ?? null;
      const before = await query();
      await callTool('play_step', { seconds: 1 });
      const after = await query();
      const turned = before && after ? yawDegrees(after.world_rotation) - yawDegrees(before.world_rotation) : null;
      check('T: the showroom turntable turns 20 degrees a second', turned !== null && Math.abs(turned - 20) < 1, `turned=${turned}`);
    } else {
      // W walks away from the camera, toward -Z where both players start facing
      const moved = await playerAfterWalking(1);
      const speed = template === 'third_person' ? 3 : 3.5;
      check(
        `T: the ${template} player walks forward with W`,
        moved !== null && Math.abs(moved[2] + speed) < 0.3 && Math.abs(moved[0]) < 0.1 && Math.abs(moved[1]) < 0.1,
        `moved=${JSON.stringify(moved)}`
      );
      // Walking on, up the 0.25 m steps onto the 1.25 m platform
      await playerAfterWalking(2.5);
      const at = structured(await callTool('play_query', { nodes: ['Player'] }))?.nodes?.[0]?.world_position ?? null;
      check(
        `T: the ${template} player walks up the steps onto the platform`,
        at !== null && at[1] > 1.2 && at[1] < 1.35 && at[2] < -4.7,
        `at=${JSON.stringify(at)}`
      );
    }
    await templateTouchChecks(template);
    const logs = structured(await callTool('play_logs', { level: 'error' }));
    check(`T: the ${template} template logs no errors in play`, (logs?.entries ?? []).length === 0, JSON.stringify(logs).slice(0, 800));
    await callTool('play_stop', {});
  }
}

/** The templates can be played with fingers as well */
async function templateTouchChecks(template) {
  const finger = (type, id, x, y) => ({ type, finger: id, x, y });
  const input = (...events) => callTool('play_input', { events });
  const step = () => callTool('play_step', { seconds: 0.5 });
  const node = async (name) => structured(await callTool('play_query', { nodes: [name] }))?.nodes?.[0];
  const position = async (name) => (await node(name))?.world_position ?? [0, 0, 0];
  const distance = (a, b) => Math.hypot(...a.map((value, i) => value - b[i]));
  await input({ type: 'click', finger: 1, x: 400, y: 100 });
  await step();
  if (template === 'showroom') {
    const start = await position('Camera');
    await input(finger('pointer_down', 1, 300, 200));
    await callTool('play_step', { frames: 1 });
    await input(finger('pointer_move', 1, 420, 200));
    await step();
    await input(finger('pointer_up', 1, 420, 200));
    const turned = await position('Camera');
    await input(finger('pointer_down', 1, 300, 200), finger('pointer_down', 2, 400, 200));
    await input(finger('pointer_move', 1, 250, 200), finger('pointer_move', 2, 450, 200));
    await step();
    const near = await position('Camera');
    await input(finger('pointer_up', 1, 250, 200), finger('pointer_up', 2, 450, 200));
    check(
      'T: a finger turns the camera of the showroom, two bring it nearer',
      distance(start, turned) > 0.3 && Math.hypot(near[0], near[2]) < Math.hypot(turned[0], turned[2]) - 0.2,
      JSON.stringify([start, turned, near])
    );
    return;
  }
  const { ui } = structured(await callTool('play_query', { ui: ['help', 'stick', 'jump', 'touchHelp'] })) ?? {};
  const shown = Object.fromEntries((ui?.[0]?.elements ?? []).map((element) => [element.name, element.shown]));
  const before = await position('Player');
  await input({ type: 'set_value', element: 'stick', value: [0, -1] });
  await step();
  const walked = await position('Player');
  const facing = (await node('Camera'))?.world_forward ?? [0, 0, 0];
  await input({ type: 'pointer_down', finger: 2, element: 'jump' }, finger('pointer_down', 3, 450, 100));
  await input(finger('pointer_move', 3, 550, 100));
  await callTool('play_step', { seconds: 0.25 });
  const jumped = await position('Player');
  const looked = (await node('Camera'))?.world_forward ?? [0, 0, 0];
  await input({ type: 'pointer_up', finger: 2 }, finger('pointer_up', 3, 550, 100));
  await input({ type: 'set_value', element: 'stick', value: [0, 0] });
  await step();
  check(
    `T: the ${template} template shows sticks and buttons once the screen is touched`,
    shown.help === false && shown.stick && shown.jump && shown.touchHelp,
    JSON.stringify(shown)
  );
  check(
    `T: the ${template} player walks, jumps and looks around with fingers`,
    distance(before, walked) > 0.5 && jumped[1] > walked[1] + 0.3 && distance(facing, looked) > 0.05,
    JSON.stringify([before, walked, jumped, facing, looked])
  );
}

const ONE_PIXEL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

// Toolsets and skills of editor plugins, registered through editor_eval (needs the unsafe tools)
async function pluginToolsetChecks() {
  const registered = await evalInEditor(`
    const plugins = window.__zephyrEditor.plugins;
    plugins.registerPlugin({
      id: 'e2e.tools',
      activate(ctx) {
        ctx.registerToolset({
          name: 'e2etools',
          description: 'E2E plugin tools that add marker boxes to the scene.',
          tools: [
            {
              name: 'e2etools_add_boxes',
              description: 'Add count marker boxes named PluginBox to the scene; fail_after throws once they are added.',
              inputSchema: {
                type: 'object',
                required: ['count'],
                properties: {
                  count: { type: 'integer', minimum: 1, maximum: 5 },
                  fail_after: { type: 'boolean' }
                },
                additionalProperties: false
              },
              outputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } } },
              async handler(args, toolCtx) {
                const names = [];
                for (let i = 0; i < args.count; i++) {
                  const mesh = await toolCtx.scene.commands.addShapeNode(toolCtx.scene.scene, 'box');
                  mesh.name = 'PluginBox';
                  names.push(mesh.name);
                }
                if (args.fail_after) {
                  throw new Error('planned failure');
                }
                return { names };
              }
            },
            {
              name: 'e2etools_preview',
              description: 'Return a one pixel preview image.',
              readOnly: true,
              image: true,
              handler: () => ({ dataUrl: ${JSON.stringify(ONE_PIXEL_PNG)}, width: 1 })
            }
          ]
        });
        ctx.registerSkill({
          name: 'e2e-plugin-skill',
          description: 'How to add marker boxes with the e2e plugin',
          instructions: 'Call e2etools_add_boxes with a count of boxes.'
        });
      }
    });
    await plugins.activatePlugin('e2e.tools');
    // Accepted by the page, left out by the MCP service: the editor has a toolset named node
    plugins.registerPlugin({
      id: 'e2e.clash',
      activate(ctx) {
        ctx.registerToolset({
          name: 'node',
          description: 'Clashes with the editor',
          tools: [{ name: 'node_create', description: 'Clash', handler: () => ({}) }]
        });
      }
    });
    await plugins.activatePlugin('e2e.clash');
    // Refused by the page: the tool is not named after its toolset
    plugins.registerPlugin({
      id: 'e2e.bad',
      activate(ctx) {
        ctx.registerToolset({
          name: 'e2ebad',
          description: 'Badly named tool',
          tools: [{ name: 'other_tool', description: 'Bad', handler: () => ({}) }]
        });
      }
    });
    let badError = null;
    try {
      await plugins.activatePlugin('e2e.bad');
    } catch (err) {
      badError = String(err?.message ?? err);
    }
    plugins.unregisterPlugin('e2e.bad');
    return { refused: badError };
  `);
  check(
    'P: the page refuses a plugin tool not named after its toolset',
    /must be named after its toolset/.test(registered?.refused ?? ''),
    JSON.stringify(registered)
  );

  const listed = toolText(await callTool('list_toolsets', {}));
  check(
    'P: list_toolsets lists a plugin toolset with its plugin',
    /- e2etools \(from editor plugin e2e\.tools\)/.test(listed) && listed.includes('e2etools_add_boxes'),
    listed.slice(-600)
  );
  check('P: a plugin toolset named after an editor toolset is left out', !listed.includes('Clashes with the editor'), '');
  const logs = structured(await callTool('editor_console_logs', { limit: 200 }));
  check(
    'P: the page logs why the MCP service left a toolset out',
    JSON.stringify(logs ?? {}).includes("left out toolset 'node'"),
    JSON.stringify(logs).slice(-600)
  );
  const found = toolText(await callTool('search_tools', { query: 'marker boxes' }));
  check('P: search_tools finds a plugin tool', found.includes('e2etools_add_boxes'), found.slice(0, 400));
  const described = JSON.parse(toolText(await callTool('describe_toolset', { toolset_name: 'e2etools' })) || '{}');
  const addTool = (described.tools ?? []).find((tool) => tool.name === 'e2etools_add_boxes');
  check(
    'P: describe_toolset gives a plugin tool its schemas',
    described.plugin === 'e2e.tools' && addTool?.inputSchema?.required?.[0] === 'count' && !!addTool?.outputSchema,
    JSON.stringify(described).slice(0, 600)
  );

  const countBoxes = async () => (structured(await callTool('node_find', { name: 'PluginBox' }))?.nodes ?? []).length;
  const invalid = await callTool('call_tool', { tool_name: 'e2etools_add_boxes', arguments: { count: 'two' } });
  check(
    'P: arguments are checked against the input schema before the tool runs',
    invalid?.isError === true && /arguments\.count: expected integer/.test(toolText(invalid)) && (await countBoxes()) === 0,
    toolText(invalid)
  );
  const added = await callTool('call_tool', { tool_name: 'e2etools_add_boxes', arguments: { count: 2 } });
  const history = structured(await callTool('editor_history', { limit: 1 }));
  const afterAdd = await countBoxes();
  await callTool('editor_undo', {});
  const afterUndo = await countBoxes();
  check(
    'P: a plugin tool call is one agent undo step',
    structured(added)?.names?.length === 2 &&
      afterAdd === 2 &&
      afterUndo === 0 &&
      history?.entries?.[0]?.desc === 'e2etools_add_boxes' &&
      history?.entries?.[0]?.origin === 'agent',
    JSON.stringify({ added: structured(added), afterAdd, afterUndo, history: history?.entries })
  );
  const failed = await callTool('call_tool', { tool_name: 'e2etools_add_boxes', arguments: { count: 2, fail_after: true } });
  check(
    'P: a plugin tool that throws has its edits undone',
    failed?.isError === true && /planned failure/.test(toolText(failed)) && /undone/.test(toolText(failed)) && (await countBoxes()) === 0,
    toolText(failed)
  );
  const batch = structured(
    await callTool('batch', {
      calls: [
        { tool_name: 'node_create', arguments: { class: 'SceneNode', name: 'PluginBatchNode' } },
        { tool_name: 'e2etools_add_boxes', arguments: { count: 1 } }
      ]
    })
  );
  const batchBoxes = await countBoxes();
  await callTool('editor_undo', {});
  const batchNodes = (structured(await callTool('node_find', { name: 'PluginBatchNode' }))?.nodes ?? []).length;
  check(
    'P: a plugin tool inside a batch joins its undo step',
    batch?.ok === true && batchBoxes === 1 && (await countBoxes()) === 0 && batchNodes === 0,
    JSON.stringify({ batch, batchBoxes, batchNodes }).slice(0, 600)
  );
  const preview = await callTool('call_tool', { tool_name: 'e2etools_preview', arguments: {} });
  check(
    'P: a plugin image tool returns an image block',
    (preview?.content ?? []).some((block) => block.type === 'image') && structured(preview)?.width === 1,
    JSON.stringify(preview).slice(0, 400)
  );

  const skills = toolText(await callTool('skills_list', {}));
  const skill = toolText(await callTool('skills_get', { names: ['e2e-plugin-skill'] }));
  const prompts = await mcp('prompts/list');
  check(
    'P: a plugin skill is listed, read and offered as a prompt',
    skills.includes('e2e-plugin-skill [plugin e2e.tools]') &&
      skill.includes('Call e2etools_add_boxes') &&
      (prompts?.prompts ?? []).some((prompt) => prompt.name === 'e2e-plugin-skill'),
    skills.slice(-400)
  );

  await evalInEditor(`
    const plugins = window.__zephyrEditor.plugins;
    for (const id of ['e2e.tools', 'e2e.clash']) {
      await plugins.deactivatePlugin(id);
      plugins.unregisterPlugin(id);
    }
    return true;
  `);
  const relisted = toolText(await callTool('list_toolsets', {}));
  const gone = await callTool('call_tool', { tool_name: 'e2etools_add_boxes', arguments: { count: 1 } });
  check(
    'P: a deactivated plugin takes its toolset and skill with it',
    !relisted.includes('e2etools') &&
      gone?.isError === true &&
      !toolText(await callTool('skills_list', {})).includes('e2e-plugin-skill'),
    toolText(gone)
  );
}

// Results past the caps of tool results (needs the unsafe tools): the pipeline cache JSON comes
// back whole, and an object cut to its first keys says so
async function largeResultChecks() {
  const merged = await evalInEditor(`
    const recorder = getDevice().getPipelineRecorder();
    const base = recorder.export(null);
    const data = { ...base, tag: 'e2e-large', sources: {}, layouts: {}, render: [], compute: [] };
    for (let i = 0; i < 150; i++) {
      data.sources['e2e-cs-' + i] = '@compute @workgroup_size(1) fn main() {} // ' + i;
      data.layouts['e2e-layout-' + i] = { key: 'e2e-layout-' + i, desc: { entries: [] } };
      data.compute.push({ program: 'e2e-program-' + i, cs: 'e2e-cs-' + i, layouts: ['e2e-layout-' + i] });
    }
    recorder.merge(data);
    return { backend: base.backend, big: Object.fromEntries(Array.from({ length: 150 }, (_, i) => ['k' + i, i])) };
  `);
  const exported = structured(await callTool('pipeline_recorder', { action: 'export', tag: 'e2e-large' }));
  const data = exported?.data;
  check(
    'B: pipeline_recorder export returns over 100 shaders whole',
    merged?.backend === 'webgpu' &&
      Object.keys(data?.sources ?? {}).length === 150 &&
      Object.keys(data.layouts).length === 150 &&
      data.compute.length === 150 &&
      data.compute.every((record) => typeof data.sources[record.cs] === 'string' && !!data.layouts[record.layouts[0]]) &&
      exported.result_truncated === undefined,
    `backend=${merged?.backend} sources=${Object.keys(data?.sources ?? {}).length} layouts=${Object.keys(data?.layouts ?? {}).length} compute=${data?.compute?.length} truncated=${JSON.stringify(exported?.result_truncated)}`
  );
  check(
    'B: a tool result cut to its first 100 keys says so',
    Object.keys(merged?.big ?? {}).length === 100 &&
      (merged?.result_truncated ?? []).some((note) => note.includes('150 keys')),
    JSON.stringify(merged?.result_truncated ?? merged).slice(0, 300)
  );
}

async function fogVolumeChecks() {
  const id = structured(await callTool('node_create', { class: 'LocalFogVolume', name: 'E2EFog' }))?.node_id;
  await callTool('node_set_local_transform', { id, position: [0, 2, 0], scale: [0.8, 0.4, 0.6] });
  const size = async () =>
    structured(await callTool('node_get_world_bounds', { id }))?.bounds?.size?.map((v) => Math.round(v * 100) / 100);
  // The wireframe the editor draws for it, once the view has been updated
  const wireframe = async () => {
    await sleep(500);
    const result = await evalInEditor(`
      const node = controller.model.scene.localFogVolumes.find((volume) => volume.name === 'E2EFog');
      const [proxy] = node.children;
      const [inner] = proxy.children;
      const round = (v) => Math.round(v * 100) / 100;
      return {
        size: ['x', 'y', 'z'].map((axis) => round(2 * proxy.scale[axis] * node.scale[axis])),
        fade: !!inner && inner.showState !== 'hidden' && ['x', 'y', 'z'].map((axis) => round(inner.scale[axis]))
      };`);
    return result?.result ?? result?.value ?? result;
  };
  const added = { size: await size(), wireframe: await wireframe() };
  await callTool('node_set_properties', {
    id,
    properties: [
      { property_name: 'Mode', value: 'clear' },
      { property_name: 'ClearFade', value: 1 }
    ]
  });
  const cleared = { size: await size(), wireframe: await wireframe() };
  check(
    'B: a local fog volume made to clear fog becomes a box, its wireframe and fade too',
    JSON.stringify(added) === JSON.stringify({ size: [8, 8, 8], wireframe: { size: [8, 8, 8], fade: false } }) &&
      JSON.stringify(cleared) ===
        JSON.stringify({ size: [8, 4, 6], wireframe: { size: [8, 4, 6], fade: [0.75, 0.5, 0.67] } }),
    JSON.stringify({ added, cleared })
  );
  await callTool('editor_undo', {});
  const undone = { size: await size(), wireframe: await wireframe() };
  check(
    'B: undoing that brings the sphere back',
    JSON.stringify(undone) === JSON.stringify(added),
    JSON.stringify({ added, undone })
  );
  await callTool('node_remove', { id });
}

async function phaseB() {
  console.log('\n=== Phase B: embedded assistant loop against mock LLM ===');
  const userDataDir = path.join(tmpRoot, 'userdata-b');
  const llmLogPath = path.join(tmpRoot, 'mock-llm-requests.jsonl');
  rmrf(llmLogPath);
  fs.mkdirSync(tmpRoot, { recursive: true });
  fs.writeFileSync(llmLogPath, '');
  const mock = await startMockLlmServer({ port: MOCK_LLM_PORT, logPath: llmLogPath });
  const instance = launchEditor({
    userDataDir,
    extraEnv: { EDITOR_MCP_ENABLE_UNSAFE_TOOLS: '1' }
  });
  try {
    await waitForMcp(instance);
    await callTool('editor_wait_ready', { timeout_ms: 120000 });
    const projectDir = path.join(tmpRoot, 'project-b');
    rmrf(projectDir);
    const created = structured(await callTool('project_create', { name: 'E2EProjectB', path: projectDir }));
    check('B: project_create succeeded', !created?.err, JSON.stringify(created));

    const configured = await evalInEditor(`
      const settings = window.zephyrEditorDesktop.settings;
      await settings.saveGlobalSettings({
        llm: {
          provider: 'custom',
          baseUrl: 'http://127.0.0.1:${MOCK_LLM_PORT}/v1',
          model: 'mock-model-1',
          temperature: 0.2,
          maxOutputTokens: 4096,
          maxToolSteps: 16,
          toolCalling: true,
          requireToolApproval: false
        }
      });
      await settings.setLlmApiKey('custom', 'e2e-dummy-key');
      const session = await settings.createAssistantSession('E2E Run', null);
      await settings.sendAssistantMessage(session.id, 'Create a box and verify it with a screenshot.', [], null);
      return session.id;
    `);
    const sessionId =
      typeof configured === 'string'
        ? configured
        : (configured?.result ?? configured?.value ?? JSON.stringify(configured));
    check('B: assistant session started', typeof sessionId === 'string' && sessionId.length > 0, String(sessionId));

    let messages = null;
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      await sleep(2000);
      const state = await evalInEditor(`
        const settings = window.zephyrEditorDesktop.settings;
        const sessions = await settings.listAssistantSessions(null);
        const session = sessions.find((item) => item.id === ${JSON.stringify(sessionId)});
        const messages = await settings.getAssistantSessionMessages(${JSON.stringify(sessionId)}, null);
        return { active: !!session?.active, messages };
      `);
      if (state && state.active === false && (state.messages?.length ?? 0) > 1) {
        messages = state.messages;
        break;
      }
    }
    check('B: assistant run completed', Array.isArray(messages), 'run did not finish within 120s');
    if (Array.isArray(messages)) {
      const assistantWithToolCalls = messages.filter(
        (message) => message.role === 'assistant' && ((message.toolCalls ?? message.tool_calls)?.length ?? 0) > 0
      );
      const toolResults = messages.filter((message) => message.role === 'tool' && (message.toolCallId ?? message.tool_call_id));
      const syntheticScreens = messages.filter(
        (message) => message.synthetic === true && (message.attachments?.length ?? 0) > 0
      );
      const finalText = messages
        .filter((message) => message.role === 'assistant')
        .map((message) => message.content)
        .join('\n');
      check('B: assistant tool_calls persisted', assistantWithToolCalls.length >= 2, `count=${assistantWithToolCalls.length}`);
      check('B: tool results persisted with toolCallId', toolResults.length >= 2, `count=${toolResults.length}`);
      check(
        'B: call_tool resolved to the tool it runs',
        toolResults.some((message) => (message.toolName ?? message.tool_name) === 'mesh_create_shape'),
        `toolNames=${toolResults.map((message) => message.toolName ?? message.tool_name).join(',')}`
      );
      check('B: synthetic screenshot message persisted', syntheticScreens.length >= 1, `count=${syntheticScreens.length}`);
      check(
        'B: model confirmed it received the screenshot image',
        finalText.includes('E2E_SCREENSHOT_RECEIVED'),
        finalText.slice(-300)
      );
    }
    const llmRequests = fs
      .readFileSync(llmLogPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    check('B: mock LLM saw 3 turns', llmRequests.length === 3, `turns=${llmRequests.length}`);
    const offeredTools = (llmRequests[0]?.payload?.tools ?? []).map((tool) => tool?.function?.name);
    check(
      'B: assistant offered the tool-search functions only',
      offeredTools.includes('call_tool') && offeredTools.length <= 10,
      `tools=${offeredTools.join(',')}`
    );
    const lastRequest = llmRequests[llmRequests.length - 1]?.payload;
    const hasEditorSnapshot = (lastRequest?.messages ?? []).some(
      (message) =>
        message.role === 'system' &&
        typeof message.content === 'string' &&
        message.content.includes('Editor state snapshot')
    );
    check('B: editor state snapshot injected into context', hasEditorSnapshot);
    const hasToolPairing = (lastRequest?.messages ?? []).some(
      (message) => message.role === 'tool' && message.tool_call_id
    );
    check('B: tool results replayed with tool_call_id', hasToolPairing);

    const box = structured(await callTool('scene_get_root_node', {}));
    const children = structured(await callTool('node_get_children', { parent: box?.node?.id }));
    const hasBox = ((children?.sub_nodes ?? children?.subNodes) ?? []).some((node) => /box/i.test(node.name ?? ''));
    check('B: box actually exists in the scene', hasBox, JSON.stringify(children?.sub_nodes ?? children?.subNodes));

    await fogVolumeChecks();
    await pluginToolsetChecks();
    await largeResultChecks();
    await navigationChecks();
    await navigationLinkChecks();
    await navigationDynamicChecks();
  } finally {
    await stopEditor(instance);
    mock.server.close();
  }
}

async function main() {
  rmrf(tmpRoot);
  fs.mkdirSync(tmpRoot, { recursive: true });
  const startedAt = Date.now();
  try {
    await phaseA();
    await phaseB();
  } catch (err) {
    check('unhandled e2e error', false, String(err?.stack ?? err));
  }
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  console.log(`\n=== E2E summary: ${results.length - failures}/${results.length} passed in ${seconds}s ===`);
  if (failures === 0) {
    // Keep .tmp (isolated userdata, editor logs, mock LLM request log) only
    // when something failed, for post-mortem debugging.
    rmrf(tmpRoot);
  } else {
    console.log(`Artifacts kept for debugging: ${tmpRoot}`);
  }
  process.exit(failures ? 1 : 0);
}

main();
