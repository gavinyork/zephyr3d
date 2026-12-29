// End-to-end checks of moving, copying, deleting and syncing assets, all through MCP tools against
// a headless editor, with the files on disk compared after each step.
//
// Usage: node e2e/asset-redirects.mjs [files|scenes|runtime ...]   (from utility/editor, after npm run build)
// Without arguments the groups run at the same time, each in an editor of its own.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { TOOL_OUTPUT_SCHEMAS, validateOutput } from '../mcp/output-schemas/index.mjs';

const editorRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electronBin = createRequire(path.join(editorRoot, 'package.json'))('electron');
const TOKEN = 'e2e_token_0123456789abcdef';
const GROUPS = { files: 47871, scenes: 47872, runtime: 47873, editors: 47874 };
const REGISTRY = '/assets/.redirects.json';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let port = 0;
let project = '';
let failures = 0;
let total = 0;
let nextId = 0;

function check(name, ok, detail) {
  total++;
  failures += ok ? 0 : 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` -- ${JSON.stringify(detail)?.slice(0, 1200)}`}`);
}

async function mcp(method, params) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp?token=${TOKEN}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: `r${++nextId}`, method, params })
  });
  const payload = await response.json();
  if (payload.error) {
    throw new Error(`${method}: ${payload.error.message}`);
  }
  return payload.result;
}

async function call(name, args = {}) {
  const result = await mcp('tools/call', { name, arguments: args }).catch((err) => ({
    isError: true,
    structuredContent: { err: String(err.message) }
  }));
  const data = result?.structuredContent ?? { err: JSON.stringify(result?.content) };
  if (!result?.isError && TOOL_OUTPUT_SCHEMAS[name]) {
    const mismatches = validateOutput(TOOL_OUTPUT_SCHEMAS[name], data);
    if (mismatches.length > 0 || data.output_schema_mismatch) {
      check(`output of ${name} matches its schema`, false, mismatches);
    }
  }
  return data;
}

/** Calls a tool that has to succeed */
async function must(name, args) {
  const result = await call(name, args);
  if (result?.err) {
    throw new Error(`${name} ${JSON.stringify(args)?.slice(0, 300)}: ${result.err}`);
  }
  return result;
}

const disk = (file) => path.join(project, ...file.split('/'));
const onDisk = (file) => fs.existsSync(disk(file));
const diskText = (file) => fs.readFileSync(disk(file), 'utf8');
const write = (file, content) => must('asset_write_file', { path: file, content });
const read = async (file) => (await call('asset_read_file', { path: file })).result ?? null;
const move = (...pairs) => call('asset_move', { moves: pairs.map(([from, to]) => ({ from, to })) });
const redirects = async () =>
  Object.fromEntries((await must('asset_get_redirects')).redirects.map(({ from, to }) => [from, to]));
const syncAll = () => must('asset_sync_references', { force: true });

/** The files under a directory with their content, to tell whether anything changed */
function snapshot(dir = '/assets') {
  const root = disk(dir);
  return Object.fromEntries(
    fs
      .readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.parentPath.includes('.assistant-checkpoints'))
      .map((entry) => path.join(entry.parentPath, entry.name))
      .sort()
      .map((file) => [
        path.relative(root, file).replaceAll('\\', '/'),
        fs.readFileSync(file).toString('base64')
      ])
  );
}

async function moveChecks() {
  await write('/assets/a/one.txt', 'one');
  let result = await move(['/assets/a/one.txt', '/assets/a/two.txt']);
  check(
    'A1 a moved file is read by its old path and listed at its new one only',
    !result.err &&
      (await read('/assets/a/one.txt')) === 'one' &&
      !onDisk('/assets/a/one.txt') &&
      diskText('/assets/a/two.txt') === 'one' &&
      same(
        (await must('asset_read_directory', { path: '/assets/a' })).result.map(
          (entry) => entry.path ?? entry.name
        ).length,
        1
      ),
    result
  );
  await move(['/assets/a/two.txt', '/assets/b/deep/three.txt']);
  check(
    'A2 redirects lead straight to the file after several moves',
    same(await redirects(), {
      '/assets/a/one.txt': '/assets/b/deep/three.txt',
      '/assets/a/two.txt': '/assets/b/deep/three.txt'
    }) && (await read('/assets/a/one.txt')) === 'one',
    await redirects()
  );
  result = await move(['/assets/b/deep/three.txt', '/assets/a/one.txt']);
  check(
    'A3 a file moves back to its old path',
    !result.err &&
      onDisk('/assets/a/one.txt') &&
      same(await redirects(), {
        '/assets/a/two.txt': '/assets/a/one.txt',
        '/assets/b/deep/three.txt': '/assets/a/one.txt'
      }),
    [result, await redirects()]
  );
  await syncAll();

  await write('/assets/dir/x.txt', 'x');
  await write('/assets/dir/sub/y.txt', 'y');
  await write('/assets/dir2/z.txt', 'z');
  await move(['/assets/dir', '/assets/moved']);
  await write('/assets/dir/new.txt', 'new');
  check(
    'A4 a directory redirects file by file and its name can be used again',
    same(await redirects(), {
      '/assets/dir/sub/y.txt': '/assets/moved/sub/y.txt',
      '/assets/dir/x.txt': '/assets/moved/x.txt'
    }) &&
      (await read('/assets/dir/sub/y.txt')) === 'y' &&
      diskText('/assets/dir/new.txt') === 'new',
    await redirects()
  );
  await move(['/assets/moved/x.txt', '/assets/elsewhere/x2.txt']);
  await move(['/assets/moved', '/assets/again']);
  const nested = await redirects();
  check(
    'A5 files and parents of moved directories can move on',
    nested['/assets/dir/x.txt'] === '/assets/elsewhere/x2.txt' &&
      nested['/assets/moved/x.txt'] === '/assets/elsewhere/x2.txt' &&
      nested['/assets/dir/sub/y.txt'] === '/assets/again/sub/y.txt' &&
      nested['/assets/moved/sub/y.txt'] === '/assets/again/sub/y.txt' &&
      (await read('/assets/dir/x.txt')) === 'x' &&
      (await read('/assets/moved/sub/y.txt')) === 'y',
    nested
  );
  await syncAll();
  result = await move(['/assets/dir', '/assets/many/dir'], ['/assets/dir2/z.txt', '/assets/many/z.txt']);
  check(
    'A6 several assets move in one call',
    !result.err &&
      result.moved.length === 2 &&
      onDisk('/assets/many/dir/new.txt') &&
      onDisk('/assets/many/z.txt'),
    result
  );
  await syncAll();

  const odd = ['/assets/odd/with space.txt', '/assets/odd/中文 名称.txt', '/assets/odd/a#b%20c(1)[2].txt'];
  for (const file of odd) {
    await write(file, file);
  }
  result = await move(...odd.map((file) => [file, file.replace('/odd/', '/odd 新/')]));
  check(
    'A7 names with spaces, #, %, brackets and Chinese',
    !result.err &&
      (await Promise.all(odd.map(read))).every((content, i) => content === odd[i]) &&
      odd.every((file) => onDisk(file.replace('/odd/', '/odd 新/'))),
    [result, await redirects()]
  );
  await write('/assets/pre/rock.png', 'rock');
  await write('/assets/pre/rock.png.bak', 'bak');
  await write('/assets/pre/rock/a.txt', 'a');
  await write('/assets/pre/rock2/b.txt', 'b');
  await move(['/assets/pre/rock.png', '/assets/pre/stone.png'], ['/assets/pre/rock', '/assets/pre/stone']);
  check(
    'A8 names beginning alike are left alone',
    onDisk('/assets/pre/rock.png.bak') &&
      onDisk('/assets/pre/rock2/b.txt') &&
      Object.keys(await redirects()).filter((from) => from.startsWith('/assets/pre/')).length === 2,
    await redirects()
  );
  await syncAll();
}

async function moreMoveChecks() {
  await write('/assets/case/Rock.png', 'rock');
  await write('/assets/case/Rock.png.zmeta', '{}');
  await write('/assets/case/Dir/a.txt', 'a');
  let result = await move(
    ['/assets/case/Rock.png', '/assets/case/rock.png'],
    ['/assets/case/Dir', '/assets/case/dir']
  );
  check(
    'A9 names change in case only',
    !result.err &&
      same(fs.readdirSync(disk('/assets/case')).sort(), ['dir', 'rock.png', 'rock.png.zmeta']) &&
      same(await redirects(), {
        '/assets/case/Dir/a.txt': '/assets/case/dir/a.txt',
        '/assets/case/Rock.png': '/assets/case/rock.png'
      }) &&
      (await read('/assets/case/Rock.png')) === 'rock',
    [result, fs.readdirSync(disk('/assets/case')), await redirects()]
  );
  check(
    'A9 which no link check complains about',
    (await must('asset_check_links')).hidden_files.length === 0
  );
  await syncAll();

  const names = Array.from({ length: 12 }, (_, i) => `/assets/par/f${i}.txt`);
  await Promise.all(names.map((name) => write(name, name)));
  const results = await Promise.all(names.map((name) => move([name, name.replace('/par/', '/par2/')])));
  check(
    'A10 moves made at the same time are all recorded',
    results.every((entry) => !entry.err) &&
      Object.keys(await redirects()).length === names.length &&
      (await Promise.all(names.map(read))).every((content, i) => content === names[i]),
    [results.filter((entry) => entry.err), await redirects()]
  );
  await syncAll();

  await write('/assets/c/m.png', 'm');
  await write('/assets/c/m.png.zmeta', '{}');
  await write('/assets/c/sub/n.txt', 'n');
  result = await call('asset_copy', { from: '/assets/c/m.png', to: '/assets/c2/m2.png' });
  const directory = await call('asset_copy', { from: '/assets/c', to: '/assets/c3' });
  const inside = await call('asset_copy', { from: '/assets/c', to: '/assets/c/in' });
  check(
    'A11 copies take import settings along and leave no redirects',
    !result.err &&
      !directory.err &&
      !!inside.err &&
      onDisk('/assets/c2/m2.png.zmeta') &&
      onDisk('/assets/c3/m.png.zmeta') &&
      onDisk('/assets/c3/sub/n.txt') &&
      onDisk('/assets/c/m.png') &&
      same(await redirects(), {}),
    [result, directory, inside]
  );

  if (process.platform === 'win32') {
    // An open file keeps Windows from renaming the directory it is in
    await write('/assets/held/a.txt', 'a');
    const before = snapshot();
    const handle = fs.openSync(disk('/assets/held/a.txt'), 'r');
    try {
      result = await move(['/assets/c/m.png', '/assets/c/gone.png'], ['/assets/held', '/assets/held2']);
    } finally {
      fs.closeSync(handle);
    }
    const after = snapshot();
    const { '.redirects.json': a, ...filesBefore } = before;
    const { '.redirects.json': b, ...filesAfter } = after;
    check(
      'B2 a move failing halfway is taken back as a whole',
      /held open/.test(result.err ?? '') && same(filesAfter, filesBefore) && same(await redirects(), {}),
      [result, Object.keys(filesAfter), await redirects()]
    );
  }
}

async function refusalChecks() {
  await must('scene_create', { path: '/assets/files.zscn' });
  await write('/assets/r/src.txt', 'src');
  await write('/assets/r/other.txt', 'other');
  await write('/assets/r/free.txt', 'free');
  await must('asset_move', { moves: [{ from: '/assets/r/src.txt', to: '/assets/r/dst.txt' }] });
  const before = snapshot('/assets/r');
  const taken = '/assets/r/src.txt';
  const attempts = {
    write: await call('asset_write_file', { path: taken, content: 'x' }),
    copy: await call('asset_copy', { from: '/assets/r/other.txt', to: taken }),
    move: await move(['/assets/r/other.txt', taken]),
    source: await move([taken, '/assets/r/elsewhere.txt']),
    delete: await call('asset_delete', { paths: [taken] })
  };
  check(
    'B1 an old path cannot be written, copied to, moved to, moved or deleted',
    Object.values(attempts).every((result) => /old path/.test(result.err ?? '')) &&
      ['copy', 'move', 'source', 'delete'].every((key) => attempts[key].code === 'EREDIRECT') &&
      same(snapshot('/assets/r'), before),
    attempts
  );
  for (const type of ['zmtl', 'zscn', 'ts', 'zprefab']) {
    await write(`/assets/r/gone.${type}`, '{}');
    await must('asset_move', {
      moves: [{ from: `/assets/r/gone.${type}`, to: `/assets/r/moved/kept.${type}` }]
    });
  }
  await must('asset_write_file', { path: '/assets/r/t.png', content: 'png' });
  await must('asset_move', { moves: [{ from: '/assets/r/t.png', to: '/assets/r/t2.png' }] });
  const texture = await call('texture_generate', {
    path: '/assets/r/t.png',
    overwrite: true,
    preview: false,
    width: 4,
    height: 4,
    source: 'function pixel() { return 1; }'
  });
  check(
    'B1 a texture is not generated at an old path',
    !!texture.err && !onDisk('/assets/r/t.png') && diskText('/assets/r/t2.png') === 'png',
    texture
  );
  const model = (await must('mesh_create_shape', { shape: 'box', name: 'Refused' })).node.id;
  await must('scene_save', {});
  const makers = {
    material: await call('material_create', {
      directory: '/assets/r',
      class: 'UnlitMaterial',
      name: 'gone'
    }),
    scene: await call('scene_create', { path: '/assets/r/gone.zscn' }),
    script: await call('script_write_source', { path: '/assets/r/gone.ts', content: 'export default 1;\n' }),
    prefab: await call('node_save_prefab', { node_id: model, path: '/assets/r/gone.zprefab' })
  };
  check(
    'B1 the editor does not create scenes, materials, scripts or prefabs at old paths',
    Object.values(makers).every((made) => !!made.err) &&
      ['zmtl', 'zscn', 'ts', 'zprefab'].every((type) => !onDisk(`/assets/r/gone.${type}`)),
    makers
  );
  await must('mesh_create_shape', { shape: 'box', name: 'StillOpen' });
  await must('scene_save', {});
  check(
    'B1 the open scene stays open and can be saved after a refused scene_create',
    diskText('/assets/files.zscn').includes('StillOpen')
  );
  const all = snapshot();
  const batch = await move(['/assets/r/free.txt', '/assets/r/free2.txt'], ['/assets/r/other.txt', taken]);
  check('B2 one conflict and nothing moves', !!batch.err && same(snapshot(), all), batch);
  const exists = await move(['/assets/r/free.txt', '/assets/r/other.txt']);
  const twice = await move(
    ['/assets/r/free.txt', '/assets/r/n.txt'],
    ['/assets/r/other.txt', '/assets/r/n.txt']
  );
  check('B3 existing targets are refused', exists.code === 'EEXIST' && !!twice.err && same(snapshot(), all), [
    exists,
    twice
  ]);
  const inside = await move(['/assets/r', '/assets/r/in/r']);
  check('B4 a directory does not move into itself', !!inside.err && same(snapshot(), all), inside);
  const invalid = [
    await move(['/assets/none.txt', '/assets/n.txt']),
    await move(['/assets/r/free.txt', '/outside.txt']),
    await move(['/assets/r/free.txt', '/assets/../project.json']),
    await move(['/project.json', '/assets/p.json']),
    await move(['/assets/r/free.txt', '/assets/.hidden/free.txt']),
    await move(['/assets/r/free.txt', '/assets/@builtins/free.txt']),
    await move(['/assets', '/assets2']),
    await move(['/assets/r', '/assets/q'], ['/assets/r/free.txt', '/assets/f.txt']),
    await call('asset_move', { moves: [] }),
    await call('asset_move', { moves: [{ from: '/assets/r/free.txt' }] }),
    await call('asset_delete', { paths: ['/assets/@builtins'] }),
    await call('asset_delete', { paths: ['/assets'] })
  ];
  check(
    'B5 missing, outside, hidden, built-in and overlapping paths are refused',
    invalid.every((result) => !!result.err) && same(snapshot(), all),
    invalid.map((result) => result.err)
  );
  await write('/assets/r/user.zmtl', JSON.stringify({ texture: taken }));
  await must('asset_sync_references');
  await write(taken, 'another');
  check(
    'B6 after a sync the old path takes a new file, and references still mean the moved one',
    JSON.parse(diskText('/assets/r/user.zmtl')).texture === '/assets/r/dst.txt' &&
      diskText('/assets/r/dst.txt') === 'src' &&
      (await read(taken)) === 'another',
    diskText('/assets/r/user.zmtl')
  );
}

/**
 * Tools taking asset paths that write there, with the arguments to do so at a given path without its
 * extension, and those that do not. A tool in neither list fails the check: decide where a new one
 * belongs. One that writes has to refuse the old path of a moved asset and leave everything as it is.
 */
const WRITING_TOOLS = {
  asset_write_file: ['txt', (path) => ({ path, content: 'x' })],
  asset_copy: ['txt', (path) => ({ from: '/assets/w/source.txt', to: path })],
  asset_move: ['txt', (path) => ({ moves: [{ from: '/assets/w/source.txt', to: path }] })],
  asset_delete: ['txt', (path) => ({ paths: [path], force: true })],
  atlas_create: ['zatlas', (path) => ({ path, overwrite: true })],
  asset_import_model: [
    'zprefab',
    () => ({ src_path: '/assets/w/model.obj', dest_dir: '/assets/w', name: 'old' })
  ],
  material_create: [
    'zmtl',
    () => ({ directory: '/assets/w', class: 'UnlitMaterial', name: 'old', overwrite: true })
  ],
  material_clone: ['zmtl', (path) => ({ src_path: '/assets/w/source.zmtl', dst_path: path })],
  model_generate_begin: [
    'zmsh',
    (path) => ({ dest_path: path, spec: { version: 1, nodes: [{ type: 'primitive', primitive: 'box' }] } })
  ],
  node_save_prefab: ['zprefab', (path, node) => ({ node_id: node, path })],
  primitive_export_glb: [
    'glb',
    (path) => ({ src_path: '/assets/@builtins/primitives/box.zmsh', dest_path: path })
  ],
  scene_create: ['zscn', (path) => ({ path })],
  script_write_source: ['ts', (path) => ({ path, content: 'export default 1;\n' })],
  texture_generate: [
    'png',
    (path) => ({
      path,
      overwrite: true,
      preview: false,
      width: 4,
      height: 4,
      source: 'function pixel() { return 1; }'
    })
  ],
  ui_create: ['zui', (path) => ({ path, overwrite: true })]
};
// Needs a server to download from; writes through asset_write_file
const UNTESTED_WRITING_TOOLS = ['asset_import_from_url'];
// They name assets, or change one that is there, which old paths may be used for
const OTHER_TOOLS_WITH_PATHS = [
  'project_create',
  'project_set_settings',
  'material_set_properties',
  'node_attach_script',
  'scene_attach_script',
  'script_detach',
  'scene_open',
  'mesh_load_from_asset',
  'mesh_create',
  'mesh_set_material',
  'mesh_set_primitive',
  'node_animation_set',
  'foliage_set_layers',
  'sdf_bake',
  'atlas_edit',
  'ui_edit',
  'ui_undo'
];

async function toolChecks() {
  await must('scene_create', { path: '/assets/tools.zscn' });
  const node = (await must('mesh_create_shape', { shape: 'box', name: 'Tool' })).node.id;
  await must('scene_save', {});
  await write('/assets/w/source.txt', 'source');
  await write('/assets/w/model.obj', 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
  await must('material_create', { directory: '/assets/w', class: 'UnlitMaterial', name: 'source' });
  for (const type of new Set(Object.values(WRITING_TOOLS).map(([extension]) => extension))) {
    await write(`/assets/w/old.${type}`, 'moved');
    await must('asset_move', {
      moves: [{ from: `/assets/w/old.${type}`, to: `/assets/w/now/kept.${type}` }]
    });
  }
  const before = snapshot();
  for (const [tool, [extension, args]] of Object.entries(WRITING_TOOLS)) {
    const result = await call(tool, args(`/assets/w/old.${extension}`, node));
    check(
      `L1 ${tool} refuses the old path of a moved asset`,
      /old path of/.test(result.err ?? '') && same(snapshot(), before),
      result
    );
  }

  const takesPath = (schema, name = '') =>
    !!schema &&
    typeof schema === 'object' &&
    ((schema.type === 'string' &&
      (/(^|_)(path|dir|directory)$/.test(name) || /\/assets\b/.test(schema.description ?? ''))) ||
      (schema.type === 'array' && takesPath(schema.items, name.replace(/s$/, ''))) ||
      Object.entries(schema.properties ?? {}).some(([key, value]) => takesPath(value, key)));
  const unknown = [];
  let seen = 0;
  const listing = await mcp('tools/call', { name: 'list_toolsets', arguments: {} });
  for (const [, name] of listing.content[0].text.matchAll(/^- (\w+): /gm)) {
    const described = await mcp('tools/call', {
      name: 'describe_toolset',
      arguments: { toolset_name: name }
    });
    const { tools } = described.structuredContent ?? JSON.parse(described.content[0].text);
    for (const tool of tools) {
      seen++;
      if (
        !tool.read_only &&
        takesPath(tool.inputSchema) &&
        !(tool.name in WRITING_TOOLS) &&
        !UNTESTED_WRITING_TOOLS.includes(tool.name) &&
        !OTHER_TOOLS_WITH_PATHS.includes(tool.name)
      ) {
        unknown.push(tool.name);
      }
    }
  }
  check(
    'L2 every tool taking an asset path is known to write there or not',
    seen > 50 && unknown.length === 0,
    {
      seen,
      unknown
    }
  );
  await must('asset_delete', { paths: ['/assets/w'], force: true });
}

async function scriptChecks() {
  await write('/assets/s/lib/util.ts', 'export const speed = 2;\n');
  await write('/assets/s/lib/mid.ts', "export { speed } from './util';\n");
  await write(
    '/assets/s/main.ts',
    "import { speed } from './lib/util';\nimport { speed as s } from './lib/mid.ts';\nimport '#/assets/s/lib/util';\nconst lazy = () => import('./lib/util');\nexport { lazy, s, speed };\n"
  );
  let result = await move(['/assets/s/lib/util.ts', '/assets/s/shared/helper.ts']);
  check(
    'D1 imports follow a moved script, in the form they were written',
    result.rewritten_scripts?.length === 2 &&
      diskText('/assets/s/lib/mid.ts') === "export { speed } from '../shared/helper';\n" &&
      diskText('/assets/s/main.ts') ===
        "import { speed } from './shared/helper';\nimport { speed as s } from './lib/mid.ts';\nimport '#/assets/s/shared/helper';\nconst lazy = () => import('./shared/helper');\nexport { lazy, s, speed };\n",
    [result, diskText('/assets/s/main.ts')]
  );
  result = await move(['/assets/s/main.ts', '/assets/s/app/start/main.ts']);
  check(
    'D2 the imports of a moved script lead to the same files',
    diskText('/assets/s/app/start/main.ts').startsWith(
      "import { speed } from '../../shared/helper';\nimport { speed as s } from '../../lib/mid.ts';"
    ),
    [result, diskText('/assets/s/app/start/main.ts')]
  );
  const before = diskText('/assets/s/app/start/main.ts');
  result = await move(['/assets/s', '/assets/scripts2']);
  check(
    'D3 scripts moved together keep their relative imports',
    !result.err &&
      diskText('/assets/scripts2/app/start/main.ts').includes("'../../shared/helper'") &&
      diskText('/assets/scripts2/lib/mid.ts') === "export { speed } from '../shared/helper';\n" &&
      diskText('/assets/scripts2/app/start/main.ts') === before.replace('#/assets/s/', '#/assets/scripts2/'),
    [result, diskText('/assets/scripts2/app/start/main.ts')]
  );
  await syncAll();
}

async function deleteChecks() {
  await write('/assets/d/tex.png', 'tex');
  await write('/assets/d/user.zmtl', JSON.stringify({ t: '/assets/d/tex.png' }));
  await must('asset_move', { moves: [{ from: '/assets/d/tex.png', to: '/assets/d/img/tex.png' }] });
  let result = await call('asset_delete', { paths: ['/assets/d/img/tex.png'] });
  check(
    'E1 an asset used by its old path is not deleted unasked',
    !!result.err &&
      result.referencers?.[0]?.path === '/assets/d/user.zmtl' &&
      onDisk('/assets/d/img/tex.png'),
    result
  );
  result = await call('asset_delete', { paths: ['/assets/d/img/tex.png'], force: true });
  check(
    'E1 forced, it is, with its redirects',
    !result.err && !onDisk('/assets/d/img/tex.png') && same(await redirects(), {}),
    [result, await redirects()]
  );
  await write('/assets/pack/t.png', 't');
  await write('/assets/pack/m.zmtl', JSON.stringify({ t: '/assets/pack/t.png' }));
  result = await call('asset_delete', { paths: ['/assets/pack', '/assets/pack/t.png'] });
  check(
    'E2 references inside a deleted directory do not hold it',
    !result.err && !onDisk('/assets/pack'),
    result
  );
  await write('/assets/d/lib.ts', 'export const a = 1;\n');
  await write('/assets/d/use.ts', "import { a } from './lib';\nexport default a;\n");
  result = await call('asset_delete', { paths: ['/assets/d/lib.ts'] });
  check('E3 an imported script counts as used', result.referencers?.[0]?.path === '/assets/d/use.ts', result);
  await must('asset_delete', { paths: ['/assets/d'], force: true });
}

async function syncChecks() {
  await write('/assets/y/t.png', 't');
  await write('/assets/y/u.png', 'u');
  await write('/assets/y/v.png', 'v');
  await write('/assets/y/logic.ts', 'export const x = 1;\n');
  const material = {
    a: ['/assets/y/t.png'],
    text: JSON.stringify({ deep: '/assets/y/t.png' }),
    script: '/assets/y/logic',
    other: 'keep /assets/y/t.png'
  };
  await write('/assets/y/m.zmtl', JSON.stringify(material));
  await write('/assets/y/game.ts', "export const icon = '/assets/y/u.png';\n");
  await write('/assets/y/bad.zmtl', '{ "t": "/assets/y/v.png", ');
  await must('asset_move', {
    moves: ['t.png', 'u.png', 'v.png', 'logic.ts'].map((name) => ({
      from: `/assets/y/${name}`,
      to: `/assets/y/new/${name}`
    }))
  });
  const before = snapshot();
  const dry = await must('asset_sync_references', { dry_run: true });
  check(
    'F1 a dry run reports and changes nothing',
    dry.rewritten.includes('/assets/y/m.zmtl') && dry.kept.length === 2 && same(snapshot(), before),
    dry
  );
  const result = await must('asset_sync_references');
  const synced = JSON.parse(diskText('/assets/y/m.zmtl'));
  check(
    'F3 F5 current paths are written, also inside JSON in strings and without script extensions',
    same(synced, {
      a: ['/assets/y/new/t.png'],
      text: JSON.stringify({ deep: '/assets/y/new/t.png' }),
      script: '/assets/y/new/logic',
      other: 'keep /assets/y/t.png'
    }),
    synced
  );
  check(
    'F4 F6 redirects needed by script literals and unreadable files stay',
    same(await redirects(), {
      '/assets/y/u.png': '/assets/y/new/u.png',
      '/assets/y/v.png': '/assets/y/new/v.png'
    }) &&
      result.kept.find((entry) => entry.from === '/assets/y/u.png')?.used_by[0] === '/assets/y/game.ts' &&
      result.failed[0]?.path === '/assets/y/bad.zmtl' &&
      diskText('/assets/y/bad.zmtl') === '{ "t": "/assets/y/v.png", ',
    result
  );
  await syncAll();
  let links = await must('asset_check_links');
  check(
    'F4 H1 what force broke is reported, with an asset of the same name',
    same(await redirects(), {}) &&
      links.broken.some(
        (entry) =>
          entry.path === '/assets/y/u.png' &&
          entry.referencers[0] === '/assets/y/game.ts' &&
          entry.candidates[0] === '/assets/y/new/u.png'
      ) &&
      links.unreadable.some((entry) => entry.path === '/assets/y/bad.zmtl'),
    links
  );
  await write('/assets/y/new/game.gltf', JSON.stringify({ buffers: [{ uri: 'mesh%201.bin' }] }));
  links = await must('asset_check_links');
  check(
    'H1 missing files of a .gltf are reported',
    links.broken.some((entry) => entry.path === '/assets/y/new/mesh 1.bin'),
    links
  );
  await must('asset_delete', { paths: ['/assets/y'], force: true });

  await write('/assets/h/a.txt', 'a');
  await write('/assets/h/b.txt', 'b');
  await must('asset_move', {
    moves: [
      { from: '/assets/h/a.txt', to: '/assets/h/a2.txt' },
      { from: '/assets/h/b.txt', to: '/assets/h/b2.txt' }
    ]
  });
  fs.writeFileSync(disk('/assets/h/a.txt'), 'put there outside the editor');
  fs.rmSync(disk('/assets/h/b2.txt'));
  await sleep(500);
  links = await must('asset_check_links');
  check(
    'H2 a file put at an old path from outside is reported',
    links.hidden_files[0]?.path === '/assets/h/a.txt',
    links
  );
  check(
    'H3 a redirect to a file deleted from outside is reported',
    links.dead_redirects[0]?.from === '/assets/h/b.txt',
    links
  );
  await syncAll();
  fs.rmSync(disk('/assets/h'), { recursive: true });
}

async function persistenceChecks() {
  await must('scene_create', { path: '/assets/p-scene.zscn' });
  await write('/assets/p/a.txt', 'a');
  await write('/assets/p/user.zmtl', JSON.stringify({ t: '/assets/p/a.txt' }));
  await must('scene_checkpoint', { label: 'before move' });
  await must('asset_move', { moves: [{ from: '/assets/p', to: '/assets/p2' }] });
  await must('asset_move', { moves: [{ from: '/assets/p2/a.txt', to: '/assets/p/a.txt' }] });
  await must('asset_move', { moves: [{ from: '/assets/p/a.txt', to: '/assets/p3/a.txt' }] });
  await must('scene_restore', {});
  check(
    'G2 a restored checkpoint puts files and redirects back',
    onDisk('/assets/p/a.txt') &&
      onDisk('/assets/p/user.zmtl') &&
      !onDisk('/assets/p2/a.txt') &&
      !onDisk('/assets/p2/user.zmtl') &&
      !onDisk('/assets/p3/a.txt') &&
      same(await redirects(), {}),
    [Object.keys(snapshot()), await redirects()]
  );
  await must('asset_move', { moves: [{ from: '/assets/p/a.txt', to: '/assets/p/b.txt' }] });
  await must('scene_save', {});
  await must('scene_checkpoint', { label: 'before sync' });
  await must('asset_sync_references');
  await must('scene_restore', {});
  check(
    'G3 a checkpoint also takes back a sync',
    JSON.parse(diskText('/assets/p/user.zmtl')).t === '/assets/p/a.txt' &&
      same(await redirects(), { '/assets/p/a.txt': '/assets/p/b.txt' }),
    [diskText('/assets/p/user.zmtl'), await redirects()]
  );
  // The open scene itself moved after the checkpoint
  await must('scene_save', {});
  await must('asset_sync_references', { force: true });
  await must('scene_save', {});
  await must('scene_checkpoint', { label: 'before the scene moved' });
  await must('mesh_create_shape', { shape: 'box', name: 'AfterCheckpoint' });
  await must('scene_save', {});
  await must('asset_move', { moves: [{ from: '/assets/p-scene.zscn', to: '/assets/p-moved.zscn' }] });
  await must('scene_restore', {});
  await must('scene_save', {});
  check(
    'G2 a moved open scene is restored and saved where it was',
    onDisk('/assets/p-scene.zscn') &&
      !onDisk('/assets/p-moved.zscn') &&
      !diskText('/assets/p-scene.zscn').includes('AfterCheckpoint') &&
      same(await redirects(), {}),
    [Object.keys(snapshot()), await redirects()]
  );
  await must('asset_move', { moves: [{ from: '/assets/p/b.txt', to: '/assets/p/b1.txt' }] });
  await must('asset_move', { moves: [{ from: '/assets/p/b1.txt', to: '/assets/p/a.txt' }] });
  await syncAll();
  await must('asset_move', { moves: [{ from: '/assets/p/a.txt', to: '/assets/p/b.txt' }] });
  await must('project_close', { discard_scene_changes: true });
  await must('project_open', { id: project });
  check(
    'G1 redirects survive reopening the project',
    (await read('/assets/p/a.txt')) === 'a',
    await redirects()
  );

  const good = diskText(REGISTRY);
  await must('project_close', { discard_scene_changes: true });
  fs.writeFileSync(disk(REGISTRY), '<<<<<<< ours');
  await must('project_open', { id: project });
  const links = await must('asset_check_links');
  const refused = await move(['/assets/p/b.txt', '/assets/p/c.txt']);
  check(
    'G4 an unreadable list of redirects is reported and not overwritten',
    links.unreadable.some((entry) => entry.path === REGISTRY) &&
      !!refused.err &&
      onDisk('/assets/p/b.txt') &&
      diskText(REGISTRY) === '<<<<<<< ours',
    [links, refused]
  );
  await must('project_close', { discard_scene_changes: true });
  fs.writeFileSync(disk(REGISTRY), good);
  await must('project_open', { id: project });
  check('G4 repaired, it works again', (await read('/assets/p/a.txt')) === 'a', await redirects());
}

/** A textured material, a prefab with a mesh of its own, and a script, all used by a scene */
async function buildScene(scene) {
  await must('texture_generate', {
    path: '/assets/k/tex.png',
    width: 8,
    height: 8,
    preview: false,
    source: 'function pixel(p) { return [p.u, p.v, 0]; }'
  });
  await must('material_create', {
    directory: '/assets/k',
    class: 'PBRMetallicRoughnessMaterial',
    name: 'mat'
  });
  const material = fs.readdirSync(disk('/assets/k')).find((name) => name.endsWith('.zmtl'));
  await must('material_set_properties', {
    path: `/assets/k/${material}`,
    properties: [{ property_name: 'AlbedoTexture', value: '/assets/k/tex.png' }]
  });
  await must('scene_create', { path: scene });
  const job = await must('model_generate_begin', {
    dest_path: '/assets/k/tri.zmsh',
    create_node: true,
    spec: {
      version: 1,
      nodes: [
        {
          type: 'script',
          script: {
            source:
              'function generate(api) { const m = api.mesh(); const n = [0, 1, 0]; m.addVertex([0, 0, 0], n, [0, 0]); m.addVertex([1, 0, 0], n, [1, 0]); m.addVertex([0, 0, 1], n, [0, 1]); m.addTriangle(0, 1, 2); return m.build(); }'
          }
        }
      ]
    }
  });
  for (let i = 0; i < 60 && !onDisk('/assets/k/tri.zmsh'); i++) {
    await sleep(500);
    await call('model_generate_status', { job_id: job.job_id ?? job.job?.id });
  }
  const box = (await must('mesh_create_shape', { shape: 'box', name: 'Box' })).node.id;
  await must('mesh_set_material', { mesh_id: box, material_path: `/assets/k/${material}` });
  const model = (await must('mesh_create_shape', { shape: 'sphere', name: 'Ball' })).node.id;
  await must('node_save_prefab', { node_id: model, path: '/assets/k/ball.zprefab' });
  await must('node_remove', { id: model });
  await must('mesh_load_from_asset', { path: '/assets/k/ball.zprefab' });
  await must('script_write_source', { path: '/assets/k/lib.ts', content: 'export const LIFT = 3;\n' });
  await must('script_write_source', {
    path: '/assets/k/lift.ts',
    content:
      "import { RuntimeScript } from '@zephyr3d/scene';\nimport type { SceneNode } from '@zephyr3d/scene';\nimport { LIFT } from './lib';\nexport default class extends RuntimeScript<SceneNode> {\n  private _node: SceneNode;\n  onAttached(host: SceneNode) {\n    this._node = host;\n  }\n  onUpdate() {\n    this._node.position.y = LIFT;\n  }\n}\n"
  });
  await must('node_attach_script', { node_id: box, script_path: '/assets/k/lift.ts' });
  await must('scene_save', {});
  return `/assets/k/${material}`;
}

const boxMaterial = async () => {
  const box = (await must('node_find', { name: 'Box' })).nodes?.[0];
  return { id: box?.id, material: await call('mesh_get_material', { mesh_id: box?.id }) };
};

async function sceneChecks() {
  const material = await buildScene('/assets/levels/main.zscn');
  await must('project_set_settings', { startup_scene: '/assets/levels/main.zscn' });
  const outline = async () => {
    const result = await must('scene_outline', { detail: 'full', format: 'json' });
    return JSON.stringify(result);
  };
  await must('asset_move', {
    moves: [
      { from: '/assets/k/tex.png', to: '/assets/art/colors.png' },
      { from: material, to: '/assets/art/painted.zmtl' },
      { from: '/assets/k/ball.zprefab', to: '/assets/props/ball.zprefab' },
      { from: '/assets/k/tri.zmsh', to: '/assets/props/tri.zmsh' },
      { from: '/assets/k/lift.ts', to: '/assets/code/lift.ts' }
    ]
  });
  await must('scene_open', { path: '/assets/levels/main.zscn' });
  let view = await outline();
  const texture = await must('material_get_properties', { path: material, properties: ['AlbedoTexture'] });
  check(
    'C1 C5 a scene opened after its assets moved finds them all',
    view.includes('/assets/art/painted.zmtl') &&
      /ball/i.test(view) &&
      JSON.stringify(texture).includes('/assets/art/colors.png'),
    [view, texture]
  );
  const { material: used } = await boxMaterial();
  check(
    'C6 the old and the new path are one material',
    JSON.stringify(used).includes('/assets/art/painted.zmtl'),
    used
  );

  const again = await call('mesh_load_from_asset', { path: '/assets/k/ball.zprefab' });
  check('C6 a prefab loads by its old path', !again.err, again);
  const tri = await must('asset_info', { path: '/assets/k/tri.zmsh', referencers: true });
  check(
    'C6 so does a mesh, whose users are found by either path',
    JSON.stringify(tri).includes('/assets/levels/main.zscn'),
    tri
  );

  // With the scene open: the moved material is saved by its new path, and edits go on
  await must('asset_move', { moves: [{ from: '/assets/art/painted.zmtl', to: '/assets/art/coat.zmtl' }] });
  const { id } = await boxMaterial();
  await must('node_set_properties', {
    id,
    properties: [{ property_name: 'Position', value: [1, 2, 3] }]
  }).catch(() => null);
  const undone = await call('editor_undo', {});
  const redone = await call('editor_redo', {});
  await must('scene_save', {});
  check(
    'C2 C8 the open scene saves the new path of a moved material, and undo still works',
    diskText('/assets/levels/main.zscn').includes('/assets/art/coat.zmtl') && !undone.err && !redone.err,
    [undone, redone]
  );
  await must('asset_move', { moves: [{ from: '/assets/levels', to: '/assets/maps' }] });
  await must('mesh_create_shape', { shape: 'box', name: 'Early' });
  await must('scene_save', {});
  check(
    'C3 the open scene is saved where it was moved to',
    diskText('/assets/maps/main.zscn').includes('Early') && !onDisk('/assets/levels/main.zscn')
  );
  await must('scene_open', { path: '/assets/levels/main.zscn' });
  await must('mesh_create_shape', { shape: 'box', name: 'Late' });
  await must('scene_save', {});
  check(
    'C3 a scene opened by its old path is saved where it was moved to',
    diskText('/assets/maps/main.zscn').includes('Late') && !onDisk('/assets/levels/main.zscn'),
    Object.keys(snapshot())
  );
  const edited = await call('material_set_properties', {
    path: material,
    properties: [{ property_name: 'Metallic', value: 0.25 }]
  });
  check(
    'C6 a material edited by its old path is written where it is',
    !edited.err && diskText('/assets/art/coat.zmtl').includes('0.25') && !onDisk(material),
    edited
  );

  await must('mesh_create_shape', { shape: 'box', name: 'Unsaved' });
  const refused = await call('asset_sync_references', {});
  check('F2 a sync waits for unsaved changes', /unsaved/.test(refused.err ?? ''), refused);
  await must('scene_save', {});
  const synced = await must('asset_sync_references');
  const texts = [
    '/assets/maps/main.zscn',
    '/assets/art/coat.zmtl',
    '/assets/props/ball.zprefab',
    '/project.json'
  ].map(diskText);
  check(
    'F3 C4 after a sync no file names an old path, project settings included',
    same(await redirects(), {}) &&
      texts.every((text) => !/\/assets\/(k\/(tex|ball|lift|tri)|levels)/.test(text)) &&
      texts[3].includes('/assets/maps/main.zscn'),
    [synced, await redirects()]
  );
  view = await outline();
  const links = await must('asset_check_links');
  check(
    'F3 the scene is loaded again and nothing is broken',
    view.includes('Unsaved') && view.includes('/assets/art/coat.zmtl') && links.broken.length === 0,
    links
  );

  const mesh = '/assets/props/tri.zmsh';
  const baked = await call('sdf_bake', { paths: [mesh] });
  await write(`${mesh}.zmeta`, JSON.stringify({ version: 1, mesh: {} }));
  const had = fs.existsSync(disk('/assets/.sdf')) ? fs.readdirSync(disk('/assets/.sdf')) : [];
  const moved = await move([mesh, '/assets/props/renamed.zmsh']);
  const has = fs.existsSync(disk('/assets/.sdf')) ? fs.readdirSync(disk('/assets/.sdf')) : [];
  check(
    'C7 import settings and the distance field go with a mesh',
    onDisk('/assets/props/renamed.zmsh.zmeta') &&
      !onDisk(`${mesh}.zmeta`) &&
      had.length === 1 &&
      has.length === 1 &&
      has[0] === had[0].replace('tri', 'renamed'),
    [baked, moved, had, has]
  );
  await must('asset_delete', { paths: ['/assets/props/renamed.zmsh'], force: true });
  check(
    'E1 and go when it is deleted',
    !onDisk('/assets/props/renamed.zmsh.zmeta') && fs.readdirSync(disk('/assets/.sdf')).length === 0,
    snapshot('/assets/.sdf')
  );
}

/** Creating assets from the asset view, and editors open while their asset moves */
async function editorChecks() {
  const evaluate = async (script) => {
    const result = await must('editor_eval', { script });
    return result.result ?? result.value ?? result;
  };
  await must('scene_create', { path: '/assets/ed.zscn' });
  // Editors are not reachable from outside, so take note of them as they are listed
  await evaluate(`
    window.__editors = [];
    const push = Array.prototype.push;
    Array.prototype.push = function (...items) {
      for (const item of items) {
        if (item && item.editor && item.file && typeof item.file.path === 'string' && typeof item.show === 'function') {
          push.call(window.__editors, item);
        }
      }
      return push.apply(this, items);
    };
    window.__create = async (path) => {
      let created = null;
      const task = controller.view._assetView.renderer.createFileAt('Create', path, (p) => { created = p; }, {
        extensions: ['.zmtl'], overwrite: false
      });
      // The message of an earlier refusal is still open here, and there can be only one
      await Promise.race([task.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1000))]);
      return created;
    };
    window.__edit = async (path, type) => {
      const before = window.__editors.length;
      controller.view.editMaterial(path.slice(0, -5), path.slice(0, -5), type ?? null, path);
      for (let i = 0; i < 100 && window.__editors.length === before; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return window.__editors[before] ?? null;
    };
    return true;`);
  const made = await evaluate(`
    const { constructor: Base } = await getEngine().resourceManager.fetchMaterial('/assets/@builtins/materials/pbr_metallic_roughness.zmtl');
    const cls = getEngine().resourceManager.getClasses().map((c) => c.ctor).find((ctor) => ctor.name.replace(/^_/, '') === 'PBRBluePrintMaterial');
    window.__type = cls;
    const path = await window.__create('/assets/ed/xxx');
    const dlg = await window.__edit(path, cls);
    await dlg.editor.save(dlg.file);
    return { path, cls: !!cls };`);
  check(
    'K1 a new material is saved under its name, with its graph beside it',
    onDisk('/assets/ed/xxx.zmtl') && onDisk('/assets/ed/xxx.zbpt'),
    made
  );
  await must('asset_move', { moves: [{ from: '/assets/ed/xxx.zmtl', to: '/assets/ed/xxx_old.zmtl' }] });
  const before = snapshot('/assets/ed');
  const refused = await evaluate(`return { created: await window.__create('/assets/ed/xxx') };`);
  check(
    'K2 a new material does not open or replace the one that was renamed from its name',
    refused.created === null && same(snapshot('/assets/ed'), before),
    refused
  );
  await must('scene_save', {});
  await must('asset_sync_references');
  const old = diskText('/assets/ed/xxx.zbpt');
  const again = await evaluate(`
    const path = await window.__create('/assets/ed/xxx');
    const dlg = await window.__edit(path, window.__type);
    await dlg.editor.save(dlg.file);
    const first = window.__editors[0];
    return { path, separate: dlg !== first, first: first.file.path, second: dlg.file.path };`);
  check(
    'K3 once synced, the name is free, and the new material leaves the graph of the old one alone',
    again.separate &&
      onDisk('/assets/ed/xxx.zmtl') &&
      JSON.parse(diskText('/assets/ed/xxx.zmtl')).data.IR === '/assets/ed/xxx_1.zbpt' &&
      JSON.parse(diskText('/assets/ed/xxx_old.zmtl')).data.IR === '/assets/ed/xxx.zbpt' &&
      diskText('/assets/ed/xxx.zbpt') === old,
    [again, Object.keys(snapshot('/assets/ed'))]
  );
  const fresh = diskText('/assets/ed/xxx.zmtl');
  fs.rmSync(disk('/assets/ed/xxx_old.zmtl'));
  await evaluate(`const dlg = window.__editors[0]; await dlg.editor.save(dlg.file); return true;`);
  check(
    'K4 an editor open since before the move keeps saving to its own material',
    onDisk('/assets/ed/xxx_old.zmtl') && diskText('/assets/ed/xxx.zmtl') === fresh,
    [again, Object.keys(snapshot('/assets/ed'))]
  );
  await evaluate(`const dlg = window.__editors[1]; await dlg.editor.save(dlg.file); return true;`);
  check(
    'K5 saving again reuses the graph file',
    !onDisk('/assets/ed/xxx_2.zbpt'),
    Object.keys(snapshot('/assets/ed'))
  );
  const taken = await evaluate(`return { created: await window.__create('/assets/ed/xxx') };`);
  check('K6 a new material does not take the name of an existing one', taken.created === null, taken);
}

async function runtimeChecks() {
  const material = await buildScene('/assets/levels/main.zscn');
  await must('project_set_settings', {
    startup_scene: '/assets/levels/main.zscn',
    preferred_rhi: ['webgpu', 'WebGL2']
  });
  await must('asset_move', {
    moves: [
      { from: '/assets/k/tex.png', to: '/assets/art/colors.png' },
      { from: material, to: '/assets/art/painted.zmtl' },
      { from: '/assets/k/ball.zprefab', to: '/assets/props/ball.zprefab' },
      { from: '/assets/k/tri.zmsh', to: '/assets/props/tri.zmsh' },
      { from: '/assets/k/lift.ts', to: '/assets/code/lift.ts' },
      { from: '/assets/levels', to: '/assets/maps' }
    ]
  });
  const started = await call('play_start', { mode: 'step', timeout_ms: 90000 });
  await call('play_step', { frames: 5 });
  const node = (await call('play_query', { nodes: ['Box'] })).nodes?.[0];
  const logs = await call('play_logs', { level: 'error' });
  check(
    'D4 an attached script runs after it and its scene moved',
    !started.err && node?.world_position?.[1] === 3 && (logs.entries ?? []).length === 0,
    [started, node, logs]
  );
  await call('play_stop', {});
  const built = await call('project_build', { check_timeout_ms: 90000, timeout_ms: 240000 });
  const dist = built.dist_path ?? '';
  const manifest = fs.existsSync(path.join(dist, 'asset-manifest.json'))
    ? JSON.parse(fs.readFileSync(path.join(dist, 'asset-manifest.json'), 'utf8'))
    : null;
  check(
    'I1 a build made without a sync loads everything by old paths',
    !built.err &&
      built.check?.ok === true &&
      (built.check?.missing_files ?? []).length === 0 &&
      manifest?.redirects?.['/assets/k/tex.png'] === '/assets/art/colors.png',
    built
  );
  check(
    'I2 the list of redirects itself is not shipped',
    dist && !fs.existsSync(path.join(dist, 'assets', '.redirects.json')),
    dist
  );
}

const RUN = {
  files: [
    moveChecks,
    moreMoveChecks,
    refusalChecks,
    toolChecks,
    scriptChecks,
    deleteChecks,
    syncChecks,
    persistenceChecks
  ],
  scenes: [sceneChecks],
  runtime: [runtimeChecks],
  editors: [editorChecks]
};

async function runGroup(group) {
  port = GROUPS[group];
  // Outside the repository: an IDE watching it keeps new directories open, which then cannot be renamed
  const root = path.join(os.tmpdir(), `zephyr3d-redirects-${group}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  project = path.join(root, 'project').replaceAll('\\', '/');
  const child = spawn(electronBin, ['.', '--headless', '--mcp-port', String(port)], {
    cwd: editorRoot,
    env: {
      ...process.env,
      ZEPHYR_EDITOR_PORTABLE: '1',
      ZEPHYR_EDITOR_PORTABLE_DIR: path.join(root, 'userdata'),
      ZEPHYR_EDITOR_MCP_TOKEN: TOKEN,
      // editor_eval stands in for the user in dialogs, in the editor of this group only
      ...(group === 'editors' ? { EDITOR_MCP_ENABLE_UNSAFE_TOOLS: '1' } : {}),
      ZEPHYR_EDITOR_LOG_PATH: path.join(root, 'editor.log')
    },
    stdio: 'ignore'
  });
  try {
    for (let i = 0; ; i++) {
      try {
        await mcp('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
        break;
      } catch (err) {
        if (i >= 60) {
          throw err;
        }
        await sleep(1000);
      }
    }
    await must('editor_wait_ready', {});
    const created = await must('project_create', { name: 'Redirects', path: project });
    project = created.id;
    for (const run of RUN[group]) {
      try {
        await run();
      } catch (err) {
        check(`${run.name} runs to its end`, false, String(err?.stack ?? err));
      }
    }
  } finally {
    if (process.platform === 'win32') {
      await new Promise((resolve) => {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('exit', resolve);
      });
    } else {
      child.kill();
    }
    await sleep(1000);
  }
  console.log(`=== ${group}: ${total - failures}/${total} passed ===`);
  if (failures === 0) {
    fs.rmSync(root, { recursive: true, force: true });
  } else {
    console.log(`Kept for debugging: ${root}`);
  }
}

const groups = process.argv.slice(2);
if (groups.length === 1 && RUN[groups[0]]) {
  try {
    await runGroup(groups[0]);
  } catch (err) {
    console.error(err);
    failures++;
  }
  process.exit(failures ? 1 : 0);
} else {
  // An editor each: a group does not see the files of another
  const codes = await Promise.all(
    (groups.length > 0 ? groups : Object.keys(RUN)).map(
      (group) =>
        new Promise((resolve) =>
          spawn(process.execPath, [fileURLToPath(import.meta.url), group], { stdio: 'inherit' }).on(
            'exit',
            resolve
          )
        )
    )
  );
  process.exit(codes.some((code) => code !== 0) ? 1 : 0);
}
