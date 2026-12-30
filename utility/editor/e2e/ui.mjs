// End-to-end checks of in-game user interfaces: made, checked, played and built through MCP tools alone,
// and edited in the window of a headless editor.
//
// Usage: node e2e/ui.mjs [tools|controls|atlas|reuse|scene|touch|data|language|window|mouse ...]   (from utility/editor, after npm run build)
// Without arguments all groups run, one after another, each in an editor of its own. Pictures for a look at
// the result are written to the directory in ZEPHYR_E2E_SHOTS when it is set.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { TOOL_OUTPUT_SCHEMAS, validateOutput } from '../mcp/output-schemas/index.mjs';

const editorRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireHere = createRequire(path.join(editorRoot, 'package.json'));
const electronBin = requireHere('electron');
const UPNG = requireHere('upng-js');
const TOKEN = 'e2e_token_0123456789abcdef';
const GROUPS = {
  tools: 47881,
  window: 47882,
  mouse: 47883,
  controls: 47884,
  atlas: 47885,
  reuse: 47886,
  scene: 47887,
  touch: 47888,
  data: 47889,
  language: 47890
};
const SHOTS = process.env.ZEPHYR_E2E_SHOTS;
const MENU = '/assets/ui/menu.zui';
const HUD = '/assets/ui/hud.zui';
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
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` -- ${JSON.stringify(detail)?.slice(0, 1500)}`}`);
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

/** Calls a tool. The image it returned, if any, is in `image` as base64. */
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
  const image = result?.content?.find((item) => item.type === 'image')?.data;
  return image ? { ...data, image } : data;
}

/** Calls a tool that has to succeed */
async function must(name, args) {
  const result = await call(name, args);
  if (result?.err) {
    throw new Error(`${name} ${JSON.stringify(args)?.slice(0, 300)}: ${result.err}`);
  }
  return result;
}

function keep(name, { image } = {}) {
  if (SHOTS && image) {
    fs.mkdirSync(SHOTS, { recursive: true });
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(image, 'base64'));
  }
  return image;
}

const disk = (file) => path.join(project, ...file.split('/'));
const onDisk = (file) => fs.existsSync(disk(file));
const diskText = (file) => fs.readFileSync(disk(file), 'utf8');
const edit = (file, ...edits) => call('ui_edit', { path: file, edits });
/** The elements of a tree by name */
function byName(node, out = {}) {
  if (node?.name) {
    out[node.name] = node;
  }
  (node?.children ?? []).forEach((child) => byName(child, out));
  return out;
}
const elements = async (file) => byName((await must('ui_get_tree', { path: file })).root);
/** What play shows, by name */
const shown = async () => {
  const { ui } = await must('play_query', { ui: true });
  return Object.fromEntries(ui.map(({ path: file, elements }) => [file, byName({ children: elements })]));
};

const label = (text, fontSize = 34) => ({
  class: 'Text',
  properties: { text, fontSize },
  slot: { hAlign: 'center', vAlign: 'center' }
});
const button = (name, text) => ({
  class: 'Button',
  name,
  properties: { color: '#2b5d9bff', cornerRadius: [12, 12, 12, 12], height: 72 },
  slot: { padding: [0, 8, 0, 8], hAlign: 'fill' },
  children: [label(text)]
});

const MENU_SCRIPT = `import type { UIDocument } from '@zephyr3d/scene';
import { getEngine, RuntimeScript, UIButton, UIProgressBar, UIText } from '@zephyr3d/scene';

export default class MainMenu extends RuntimeScript<UIDocument> {
  private hits = 0;
  onAttached(menu: UIDocument) {
    menu.get('start', UIButton).on('click', () => {
      const hud = getEngine().ui.find('/assets/ui/hud.zui');
      if (hud) {
        hud.get('score', UIText).text = 'started';
      }
      menu.close();
    });
    menu.get('hit', UIButton).on('click', () => {
      this.hits++;
      const hud = getEngine().ui.find('/assets/ui/hud.zui');
      if (hud) {
        hud.get('score', UIText).text = String(this.hits);
        hud.get('health', UIProgressBar).value = 1 - this.hits * 0.25;
      }
    });
  }
}
`;
const GAUGE = `import type { UIPainter } from '@zephyr3d/scene';
import { scriptProp, UIElement } from '@zephyr3d/scene';

export default class Gauge extends UIElement {
  @scriptProp({ type: 'float', default: 0.5, minValue: 0, maxValue: 1, description: 'How full it is' })
  value = 0.5;
  @scriptProp({ type: 'rgba', default: [0.2, 0.8, 0.4, 1] })
  color: ArrayLike<number> = [0.2, 0.8, 0.4, 1];

  onAttached() {
    this.opacity = 0;
    this.requestUpdate();
  }
  update(dt: number) {
    this.opacity = Math.min(1, this.opacity + dt * 20);
    return this.opacity < 1;
  }
  measure() {
    return { width: 120, height: 120 };
  }
  paint(painter: UIPainter) {
    const r = Math.min(this.actualWidth, this.actualHeight) / 2;
    painter.drawArc(this.actualWidth / 2, this.actualHeight / 2, {
      innerRadius: r * 0.7,
      outerRadius: r,
      startAngle: -120,
      endAngle: -120 + 240 * this.value,
      color: this.color
    });
  }
}
`;

async function makeAssets() {
  await must('texture_generate', {
    path: '/assets/art/frame.png',
    width: 48,
    height: 48,
    source:
      'function pixel(p) { const d = Math.min(p.x, p.y, 47 - p.x, 47 - p.y); return d < 6 ? [0.95, 0.7, 0.2, 1] : [0.08, 0.1, 0.16, 0.9]; }',
    preview: false
  });
  await must('script_write_source', { path: '/assets/scripts/main_menu.ts', content: MENU_SCRIPT });
  await must('script_write_source', { path: '/assets/scripts/gauge.ts', content: GAUGE });
}

async function makeHud() {
  return call('ui_create', {
    path: HUD,
    children: [
      {
        class: 'Text',
        name: 'score',
        properties: { text: '0', fontSize: 48, align: 'right' },
        slot: { anchor: 'top_right', position: [-32, 24], size: [400, 64] }
      },
      {
        class: 'ProgressBar',
        name: 'health',
        properties: { value: 1, color: '#00000090', fillColor: '#d04040' },
        slot: { anchor: 'bottom_left', position: [32, -32], size: [420, 36] }
      },
      {
        class: '/assets/scripts/gauge.ts',
        name: 'speed',
        properties: { value: 0.75 },
        slot: { anchor: 'bottom_right', position: [-32, -32], size: [180, 180] }
      }
    ]
  });
}

async function makeMenu() {
  return call('ui_create', {
    path: MENU,
    document: { modal: true, defaultFocus: 'start', scripts: [{ script: '/assets/scripts/main_menu.ts' }] },
    children: [
      { class: 'Box', name: 'shade', properties: { color: '#00000080' }, slot: { anchor: 'fill' } },
      {
        class: 'Box',
        name: 'panel',
        properties: { image: '/assets/art/frame.png', imageMode: 'slice', slice: [8, 8, 8, 8] },
        slot: { anchor: 'center', position: [0, 0], size: [560, 420] },
        children: [
          {
            class: 'VBox',
            name: 'list',
            properties: { spacing: 12 },
            slot: { padding: [48, 40, 48, 40], hAlign: 'fill', vAlign: 'center' },
            children: [
              {
                class: 'Text',
                name: 'title',
                properties: { text: 'Harbour', fontSize: 64, align: 'center' }
              },
              button('start', 'Start'),
              button('hit', 'Practice')
            ]
          }
        ]
      }
    ]
  });
}

async function toolChecks() {
  await makeAssets();
  const classes = await must('ui_get_classes');
  const { classes: described } = await must('ui_get_classes', {
    classes: ['Button', 'Canvas', '/assets/scripts/gauge.ts', 'document']
  });
  const names = (list) => (list ?? []).map(({ name }) => name);
  check(
    'A1 the classes are described, those of the project among them',
    names(classes.classes).includes('UIProgressBar') &&
      same(names(classes.project_classes), ['/assets/scripts/gauge']) &&
      names(described[0].properties).includes('hoverColor') &&
      names(described[1].slot).includes('offsets') &&
      described[2].properties.find(({ name }) => name === 'value')?.default === 0.5 &&
      names(described[3].properties).includes('modal'),
    [classes, described]
  );

  const hud = await makeHud();
  const menu = await makeMenu();
  check(
    'A2 a HUD and a menu are made and have no layout problems',
    !hud.err && !menu.err && hud.issues.length === 0 && menu.issues.length === 0 && menu.element_count === 9,
    [hud, menu]
  );
  check('A3 the files are written', onDisk(HUD) && diskText(MENU).includes('main_menu.ts'), null);
  const hudElements = await elements(HUD);
  const menuElements = await elements(MENU);
  check(
    'A15 an element that starts with an animation is kept as it was set up',
    same(hudElements.speed.properties, { value: 0.75 }),
    hudElements.speed
  );
  check(
    'A4 anchors put elements at the sides of the screen',
    same(hudElements.score.rect, [1488, 24, 400, 64]) &&
      same(hudElements.health.rect, [32, 1012, 420, 36]) &&
      same(hudElements.speed.rect, [1708, 868, 180, 180]) &&
      same(menuElements.shade.rect, [0, 0, 1920, 1080]),
    [hudElements, menuElements]
  );

  const wrong = await call('ui_create', { path: '/assets/ui/x.zui', children: [{ class: 'Label' }] });
  const unknown = await edit(HUD, { op: 'set', element: 'score', properties: { colour: '#fff' } });
  const half = await edit(
    HUD,
    { op: 'set', element: 'score', properties: { text: 'never' } },
    { op: 'remove', element: 'nothing' }
  );
  check(
    'A5 mistakes are explained and change nothing',
    /Label/.test(wrong.err) &&
      !onDisk('/assets/ui/x.zui') &&
      /colour/.test(unknown.err) &&
      /nothing/.test(half.err) &&
      !diskText(HUD).includes('never') &&
      (await elements(HUD)).score.properties.text === '0',
    [wrong, unknown, half]
  );

  const picture = keep('menu', await must('ui_screenshot', { path: MENU }));
  const narrow = await must('ui_screenshot', { path: HUD, width: 390, height: 844, outlines: true });
  keep('hud-narrow', narrow);
  check(
    'A6 pictures of any screen can be taken',
    picture?.length > 5000 && same([narrow.width, narrow.height], [390, 844]) && narrow.image?.length > 1000,
    [picture?.length, narrow.width, narrow.height]
  );

  await must('asset_move', { moves: [{ from: '/assets/art/frame.png', to: '/assets/art/gold.png' }] });
  const moved = keep('menu-moved', await must('ui_screenshot', { path: MENU }));
  const checked = await must('ui_check', { path: MENU });
  const users = await must('asset_search', { type: 'ui', referencing: '/assets/art/gold.png' });
  check(
    'A7 it looks the same after its image was moved, and is found as its user',
    moved === picture &&
      checked.ok &&
      same(
        users.assets.map((asset) => asset.path),
        [MENU]
      ),
    [moved === picture, checked, users]
  );
  await edit(HUD, { op: 'set', element: 'speed', properties: { value: 0.5 } });
  await must('asset_move', { moves: [{ from: '/assets/scripts/gauge.ts', to: '/assets/code/gauge.ts' }] });
  const redrawn = await must('ui_screenshot', { path: HUD });
  await must('asset_sync_references', { force: true });
  check(
    'A8 syncing references writes the new path into the file',
    diskText(MENU).includes('/assets/art/gold.png') &&
      !diskText(MENU).includes('frame.png') &&
      diskText(HUD).includes('/assets/code/gauge') &&
      !diskText(HUD).includes('/assets/scripts/gauge'),
    [diskText(MENU).slice(0, 700), diskText(HUD).slice(0, 700)]
  );
  check(
    'A9 it still looks the same after that',
    keep('menu-synced', await must('ui_screenshot', { path: MENU })) === picture &&
      (await must('ui_screenshot', { path: HUD })).image === redrawn.image,
    null
  );

  const back = await call('ui_undo', { path: HUD });
  check(
    'A10 what was done before can be undone with the new paths',
    back.saved &&
      (await elements(HUD)).speed.properties.value === 0.75 &&
      diskText(HUD).includes('/assets/code/gauge') &&
      !diskText(HUD).includes('/assets/scripts/gauge'),
    [back, diskText(HUD).slice(0, 700)]
  );

  const before = diskText(HUD);
  const changed = await edit(
    HUD,
    {
      op: 'add',
      spec: {
        class: 'Text',
        name: 'hint',
        properties: { text: 'A very long hint that does not fit', fontSize: 40, wrap: false },
        slot: { anchor: 'top_left', position: [1700, 40], size: [120, 50] }
      }
    },
    { op: 'set', element: 'health', slot: { size: [500, 36] } }
  );
  const hint = changed.issues?.filter(({ name }) => name === 'hint') ?? [];
  check(
    'A11 an edit saves the file and reports text that does not fit',
    changed.saved && hint.length > 0 && diskText(HUD).includes('A very long hint'),
    changed
  );
  const undone = await call('ui_undo', { path: HUD });
  check(
    'A12 undo takes back the whole edit, in the file too',
    undone.saved && undone.undone?.length === 1 && undone.can_redo && diskText(HUD) === before,
    undone
  );
  await must('asset_write_file', { path: HUD, content: diskText(HUD).replace('"0"', '"12"') });
  const written = await elements(HUD);
  check(
    'A13 a file written by something else is what tools work on from then on',
    written.score.properties.text === '12',
    written
  );
  await call('ui_undo', { path: HUD });
  const info = await must('asset_info', { path: HUD });
  check('A14 asset_info tells what is in the file', JSON.stringify(info).includes('speed'), info);
}

async function playChecks() {
  await must('scene_create', { path: '/assets/main.zscn' });
  await must('scene_set_properties', {
    properties: [
      {
        property_name: 'UIFiles',
        value: [{ properties: { File: HUD } }, { class: 'SceneUIFile', properties: { File: MENU } }]
      }
    ]
  });
  await must('scene_save', {});
  await must('project_set_settings', {
    startup_scene: '/assets/main.zscn',
    preferred_rhi: ['webgpu', 'WebGL2']
  });
  const started = await must('play_start', { mode: 'step', timeout_ms: 90000 });
  await must('play_step', { frames: 10 });
  let ui = await shown();
  check(
    'B1 the user interfaces of the scene open with it, in their order',
    (started.errors ?? []).length === 0 &&
      same(Object.keys(ui), [HUD, MENU]) &&
      ui[HUD].score?.text === '0' &&
      ui[MENU].start?.text === 'Start' &&
      ui[MENU].start.enabled,
    [started, ui]
  );
  keep('play', await must('play_screenshot'));
  await must('play_input', { events: [{ type: 'click', element: 'hit' }] });
  await must('play_step', { frames: 3 });
  ui = await shown();
  check(
    'B2 clicking a button by its name runs its script',
    ui[HUD].score?.text === '1' && ui[HUD].health?.value === 0.75,
    ui
  );
  const [x, y, w, h] = ui[MENU].hit.rect;
  await must('play_input', { events: [{ type: 'click', x: x + w / 2, y: y + h / 2 }] });
  await must('play_step', { frames: 3 });
  ui = await shown();
  check('B3 the rect it is at takes clicks as well', ui[HUD].score?.text === '2', ui);
  const covered = await call('play_input', { events: [{ type: 'click', element: 'score' }] });
  const missing = await call('play_input', { events: [{ type: 'click', element: 'quit' }] });
  check(
    'B4 clicks a player could not make are refused with the reason',
    !!covered.err && /quit/.test(missing.err),
    [covered, missing]
  );
  await must('play_input', { events: [{ type: 'key_tap', code: 'ArrowDown' }] });
  await must('play_step', { frames: 2 });
  ui = await shown();
  const first = Object.values(ui[MENU]).find(({ focused }) => focused)?.name;
  await must('play_input', { events: [{ type: 'key_tap', code: 'ArrowUp' }] });
  await must('play_step', { frames: 2 });
  await must('play_input', { events: [{ type: 'key_tap', code: 'ArrowUp' }] });
  await must('play_step', { frames: 2 });
  await must('play_input', { events: [{ type: 'key_tap', code: 'Enter' }] });
  await must('play_step', { frames: 3 });
  ui = await shown();
  check(
    'B5 keys choose a button and press it, which closes the menu',
    !!first && same(Object.keys(ui), [HUD]) && ui[HUD].score?.text === 'started',
    [first, ui]
  );
  keep('play-hud', await must('play_screenshot'));
  const gone = await must('play_query', { ui: ['score', 'start'] });
  check(
    'B6 elements asked for by name are returned, or reported when they are not there',
    gone.ui.flatMap(({ elements }) => elements).length === 1 && same(gone.ui_missing, ['start']),
    gone
  );
  const logs = await must('play_logs', { level: 'error' });
  check('B7 nothing went wrong while playing', logs.entries.length === 0, logs);
  await must('play_stop', {});

  const built = await call('project_build', { check_timeout_ms: 90000, timeout_ms: 240000 });
  const dist = built.dist_path ?? '';
  check(
    'C1 the built game starts with its user interfaces and misses no file',
    !built.err && built.check?.ok === true && (built.check?.missing_files ?? []).length === 0,
    built
  );
  check(
    'C2 the files it needs are in the build',
    !!dist &&
      [HUD, MENU, '/assets/art/gold.png'].every((file) => fs.existsSync(path.join(dist, ...file.split('/')))),
    dist
  );
}

const SETTINGS = '/assets/ui/settings.zui';
const SETTINGS_SCRIPT = `import type { UIDocument } from '@zephyr3d/scene';
import { RuntimeScript, UISlider, UIText, UITextInput, UIToggle } from '@zephyr3d/scene';

export default class Settings extends RuntimeScript<UIDocument> {
  onAttached(menu: UIDocument) {
    const log = menu.get('log', UIText);
    const note = (text: string) => (log.text = (log.text + ' ' + text).trim());
    const volume = menu.get('volume', UISlider);
    volume.on('commit', () => note('volume=' + volume.value));
    for (const name of ['music', 'low', 'high', 'vsync']) {
      const toggle = menu.get(name, UIToggle);
      toggle.on('change', () => note(name + '=' + toggle.value));
    }
    const player = menu.get('player', UITextInput);
    player.on('commit', () => note('player=' + player.value));
    player.on('submit', () => note('submit'));
    menu.on('cancel', () => menu.close());
  }
}
`;
// A gamepad whose buttons are held down with the keys PadA, PadDown and so on, which nothing else gets. The
// keys PadType... do in the text field of the page what the browser does with keys of the player.
const PAD_SCRIPT = `import type { UIDocument } from '@zephyr3d/scene';
import { RuntimeScript } from '@zephyr3d/scene';

const NAMES = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'Back', 'Start', 'LS', 'RS', 'Up', 'Down', 'Left', 'Right'];

export default class Pad extends RuntimeScript<UIDocument> {
  onAttached() {
    const down = new Set<string>();
    const listen = (ev: KeyboardEvent) => {
      if (ev.code.startsWith('Pad')) {
        ev.stopImmediatePropagation();
        const key = ev.code.slice(3);
        if (key.startsWith('Type')) {
          if (ev.type === 'keydown') {
            const field = document.activeElement!;
            const text = key.slice(4);
            if (/^(?:undo|selectAll)$/.test(text)) {
              document.execCommand(text);
            } else if (/^(?:Enter|Escape|Tab)$/.test(text)) {
              field.dispatchEvent(new KeyboardEvent('keydown', { code: text, key: text, bubbles: true }));
            } else {
              document.execCommand('insertText', false, text);
            }
            console.log('active: ' + document.activeElement!.tagName);
          }
        } else if (ev.type === 'keydown') {
          down.add(ev.code.slice(3));
        } else {
          down.delete(ev.code.slice(3));
        }
      }
    };
    window.addEventListener('keydown', listen, true);
    window.addEventListener('keyup', listen, true);
    navigator.getGamepads = () =>
      [
        {
          id: 'pad',
          index: 0,
          connected: true,
          mapping: 'standard',
          axes: [0, 0, 0, down.has('ScrollDown') ? 1 : 0],
          buttons: NAMES.map((name) => ({ pressed: down.has(name), value: down.has(name) ? 1 : 0 }))
        }
      ] as unknown as Gamepad[];
  }
}
`;

async function makeSettings() {
  const row = (text, control) => ({
    class: 'Grid',
    properties: { columns: 2, columnFill: [2, 3], rowFill: [1], height: 80 },
    slot: { hAlign: 'fill' },
    children: [
      { class: 'Text', properties: { text, fontSize: 30 }, slot: { vAlign: 'center' } },
      { ...control, slot: { vAlign: 'center' } }
    ]
  });
  const toggle = (name, text, properties) => ({
    class: 'Toggle',
    name,
    properties,
    children: [{ class: 'Text', properties: { text, fontSize: 28 } }]
  });
  return call('ui_create', {
    path: SETTINGS,
    document: {
      modal: true,
      defaultFocus: 'player',
      scripts: [{ script: '/assets/scripts/settings.ts' }, { script: '/assets/scripts/pad.ts' }]
    },
    children: [
      {
        class: 'Box',
        name: 'panel',
        properties: { color: '#141a26f0', cornerRadius: 20 },
        slot: { anchor: 'center', size: [1000, 560] },
        children: [
          {
            class: 'VBox',
            properties: { spacing: 20 },
            slot: { padding: 40 },
            children: [
              {
                class: 'ScrollView',
                name: 'list',
                properties: { spacing: 12 },
                slot: { fill: 1 },
                children: [
                  row('Player', {
                    class: 'TextInput',
                    name: 'player',
                    properties: { placeholder: 'Your name', maxLength: 12 }
                  }),
                  row('Volume', {
                    class: 'Slider',
                    name: 'volume',
                    properties: { max: 100, value: 50, step: 10 }
                  }),
                  row('Music', toggle('music', 'On', { kind: 'switch', value: true })),
                  row('Quality', {
                    class: 'HBox',
                    properties: { spacing: 12 },
                    children: [
                      toggle('low', 'Low', { kind: 'button', group: 'quality' }),
                      toggle('high', 'High', { kind: 'button', group: 'quality', value: true })
                    ]
                  }),
                  row('Brightness', { class: 'Slider', name: 'brightness', properties: { value: 0.5 } }),
                  row('Sync', toggle('vsync', 'Wait for the screen', {})),
                  row('Code', { class: 'TextInput', name: 'code', properties: { kind: 'number' } })
                ]
              },
              button('back', 'Back')
            ]
          }
        ]
      },
      {
        class: 'Text',
        name: 'log',
        properties: { fontSize: 24 },
        slot: { position: [20, 20], size: [1800, 40] }
      }
    ]
  });
}

async function controlChecks() {
  await must('script_write_source', { path: '/assets/scripts/settings.ts', content: SETTINGS_SCRIPT });
  await must('script_write_source', { path: '/assets/scripts/pad.ts', content: PAD_SCRIPT });
  const made = await makeSettings();
  check(
    'S1 a menu with controls is made and has no layout problems',
    !made.err && made.issues.length === 0,
    made
  );
  keep('settings', await must('ui_screenshot', { path: SETTINGS }));
  keep('settings-phone', await must('ui_screenshot', { path: SETTINGS, width: 844, height: 390 }));
  await must('scene_create', { path: '/assets/main.zscn' });
  await must('scene_set_properties', {
    properties: [{ property_name: 'UIFiles', value: [{ properties: { File: SETTINGS } }] }]
  });
  await must('scene_save', {});
  await must('project_set_settings', {
    startup_scene: '/assets/main.zscn',
    preferred_rhi: ['webgpu', 'WebGL2']
  });
  await must('play_start', { mode: 'step', timeout_ms: 90000 });
  await must('play_step', { frames: 10 });

  const press = async (name, frames = 2) => {
    await must('play_input', { events: [{ type: 'key_down', code: `Pad${name}` }] });
    await must('play_step', { frames });
    await must('play_input', { events: [{ type: 'key_up', code: `Pad${name}` }] });
    await must('play_step', { frames: 2 });
  };
  const focused = async (file = SETTINGS) =>
    Object.values((await shown())[file] ?? {}).find((element) => element.focused)?.name;
  const note = async () => (await shown())[SETTINGS]?.log.text ?? '';

  await press('Down');
  const start = await focused();
  await press('A');
  await must('play_step', { frames: 20 });
  const keyboard = (await shown())[''];
  keep('keyboard', await must('play_screenshot'));
  check(
    'S2 a gamepad opens the keyboard for a text field',
    start === 'player' && keyboard?.['key-g']?.focused,
    [start, keyboard]
  );
  await press('A');
  await press('Up');
  await press('A');
  await press('Y');
  await press('X');
  const typed = (await shown())[SETTINGS].player.value;
  await press('Start');
  check(
    'S3 its keys type, and Start is Enter',
    typed === 'gt' && (await note()) === 'player=gt submit' && !(await shown())[''],
    [typed, await note()]
  );

  await press('Down');
  const slider = await focused();
  await press('Right');
  await press('Right');
  await press('Down');
  await press('A');
  await press('Down');
  const quality = await focused();
  await press('Left');
  await press('A');
  check(
    'S4 sliders, switches and choices are used with it',
    slider === 'volume' &&
      ['low', 'high'].includes(quality) &&
      (await note()).endsWith('volume=60 volume=70 music=false low=true'),
    [slider, quality, await note()]
  );
  await press('Down');
  await press('Down');
  await press('Down');
  await must('play_step', { frames: 40 });
  const { code, list } = (await shown())[SETTINGS];
  keep('settings-end', await must('play_screenshot'));
  check(
    'S5 the focus takes the list along',
    code.focused && code.rect[1] + code.rect[3] <= list.rect[1] + list.rect[3] + 1,
    [code, list]
  );
  await press('Down');
  check('S6 it leaves the list at its end', (await focused()) === 'back', await shown());

  // With the mouse and the keys of a computer from here on
  await must('play_input', { events: [{ type: 'wheel', element: 'code', delta_y: -2000 }] });
  await must('play_step', { frames: 60 });
  const top = (await shown())[SETTINGS].player.rect[1];
  await must('play_input', { events: [{ type: 'click', element: 'vsync' }] });
  await must('play_step', { frames: 2 });
  check(
    'S7 the wheel scrolls, and a click on something out of view scrolls to it',
    top >= list.rect[1] - 1 && (await note()).endsWith('vsync=true'),
    [top, list, await note()]
  );
  const set = await call('play_input', {
    events: [
      { type: 'set_value', element: 'player', value: 'Alexander the Great', submit: true },
      { type: 'set_value', element: 'volume', value: 20 },
      { type: 'set_value', element: 'music', value: true }
    ]
  });
  await must('play_step', { frames: 2 });
  const wrong = await call('play_input', { events: [{ type: 'set_value', element: 'music', value: 'yes' }] });
  check(
    'S8 values are set as the player would',
    !set.err &&
      (await note()).endsWith('player=Alexander th submit volume=20 music=true') &&
      /true or false/.test(wrong.err),
    [set, await note(), wrong]
  );

  // The field of the page a text field is edited with
  const type = async (...texts) => {
    for (const text of texts) {
      await must('play_input', { events: [{ type: 'key_tap', code: `PadType${text}` }] });
      await must('play_step', { frames: 2 });
    }
    const { entries } = await must('play_logs', {});
    return entries
      .filter(({ message }) => message.startsWith('active: '))
      .pop()
      ?.message.slice(8);
  };
  const values = async () => {
    const { player, code } = (await shown())[SETTINGS];
    return [player.value, code.value];
  };
  await must('play_input', { events: [{ type: 'click', element: 'player' }] });
  await must('play_step', { frames: 2 });
  const tag = await type('selectAll', 'Ann', ' Lee', '123456789');
  const long = await values();
  await type('undo');
  const undone = await values();
  await type('selectAll', 'Ann Lee');
  keep('settings-typing', await must('play_screenshot'));
  check(
    'S11 keys type into a field of the page, no more than fits, and can be undone',
    tag === 'INPUT' && same(long, ['Ann Lee12345', '']) && same(undone, ['Alexander th', '']),
    [tag, long, undone]
  );
  await must('play_input', { events: [{ type: 'click', element: 'code' }] });
  await must('play_step', { frames: 2 });
  await type('1a2b');
  const digits = await values();
  const after = await type('Enter');
  check(
    'S12 a click on another field goes on there, and Enter gives the keys back to the game',
    same(digits, ['Ann Lee', '12']) && after === 'CANVAS' && (await note()).endsWith('player=Ann Lee'),
    [digits, after, await note()]
  );
  await must('play_input', { events: [{ type: 'click', element: 'player' }] });
  await must('play_step', { frames: 2 });
  await type('selectAll', 'Bob', 'Escape');
  const reverted = await values();
  await must('play_input', { events: [{ type: 'click', element: 'player' }] });
  await must('play_step', { frames: 2 });
  await type('Tab', '7');
  check(
    'S13 Escape brings the text back, and Tab goes on to the next field',
    same(reverted, ['Ann Lee', '12']) && (await focused()) !== 'player' && (await values())[0] === 'Ann Lee',
    [reverted, await focused(), await values()]
  );
  await press('B');
  check('S9 B closes the menu', Object.keys(await shown()).length === 0, await shown());
  const logs = await must('play_logs', { level: 'error' });
  check('S10 nothing went wrong while playing', logs.entries.length === 0, logs);
  await must('play_stop', {});
}

const evaluate = async (script) => {
  const result = await must('editor_eval', { script });
  return result.result ?? result.value ?? result;
};
const editorErrors = async () => (await evaluate('return window.__errors;')) ?? [];

async function watchWindows() {
  // Notes errors, and the window as it is put into the list of windows
  await evaluate(`
    window.__errors = [];
    const { error } = console;
    console.error = (...args) => { window.__errors.push(args.map(String).join(' ')); error.apply(console, args); };
    window.addEventListener('error', (ev) => window.__errors.push(String(ev.message)));
    window.addEventListener('unhandledrejection', (ev) => window.__errors.push(String(ev.reason?.stack ?? ev.reason)));
    const push = Array.prototype.push;
    Array.prototype.push = function (...items) {
      for (const item of items) {
        if (item && item._session && item._view) {
          window[item._slotView ? '__ui' : '__atlas'] = item;
        } else if (item && item._session && item.renderTable) {
          window.__languages = item;
        }
      }
      return push.apply(this, items);
    };
    return true;`);
}

/** Opens the window of a file and waits until it has been drawn */
const openWindow = (file) =>
  evaluate(`
    const { __ui: last } = window;
    controller.view.editUI('${file}');
    for (let i = 0; i < 200 && (window.__ui === last || !window.__ui._view._viewport._size.width); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return window.__ui !== last && window.__ui._session.path;`);

async function windowChecks() {
  await makeAssets();
  await must('scene_create', { path: '/assets/ed.zscn' });
  await makeHud();
  await makeMenu();
  await watchWindows();
  const opened = await openWindow(MENU);
  check('W1 a file opens in a window', opened === MENU, opened);
  const plain = keep('window', await must('editor_screenshot'));
  check(
    'W2 the window draws without errors',
    plain && (await editorErrors()).length === 0,
    await editorErrors()
  );

  await evaluate(`
    const { _session: session } = window.__ui;
    session.select([session.document.find('hit')]);
    return true;`);
  await sleep(500);
  keep('window-button', await must('editor_screenshot'));
  await evaluate(`
    const { _session: session } = window.__ui;
    session.select([session.document.find('panel')]);
    return true;`);
  await sleep(500);
  keep('window-panel', await must('editor_screenshot'));
  check(
    'W3 elements are selected and shown in the panels',
    (await editorErrors()).length === 0,
    await editorErrors()
  );

  const typed = await edit(MENU, { op: 'set', element: 'title', properties: { text: 'Changed by a tool' } });
  await sleep(300);
  const title = await evaluate(`return window.__ui._session.document.find('title').text;`);
  check('W4 the window shows what a tool changes', typed.saved && title === 'Changed by a tool', [
    typed,
    title
  ]);

  await evaluate(`
    const { _session: session } = window.__ui;
    await session.edit('Set Text', 'user', (document) => { document.find('title').text = 'By the user'; });
    return true;`);
  const kept = await edit(MENU, { op: 'set', element: 'hit', properties: { opacity: 0.5 } });
  check(
    'W5 a tool does not save changes the user has not saved',
    kept.saved === false && !diskText(MENU).includes('By the user'),
    kept
  );
  const steps = await call('ui_undo', { path: MENU, steps: 2 });
  check(
    'W6 the history tells who made each step',
    same(
      steps.undone?.map(({ origin }) => origin),
      ['agent', 'user']
    ),
    steps
  );
  await evaluate(`window.__ui._session.undo && await window.__ui._session.redo(); return true;`);
  keep('window-end', await must('editor_screenshot'));

  // The second window
  const second = await openWindow(HUD);
  await evaluate(`
    const { _session: session } = window.__ui;
    session.select([session.document.find('speed')]);
    return true;`);
  await sleep(500);
  keep('window-hud', await must('editor_screenshot'));
  check(
    'W7 another file opens beside it, with an element of the project',
    second === HUD && (await editorErrors()).length === 0,
    [second, await editorErrors()]
  );
}

/** Adds what sends events of a mouse and keys to the canvas of the editor */
const addMouse = () =>
  evaluate(`
    const canvas = getDevice().canvas;
    // There is no such pointer for the browser
    canvas.setPointerCapture = canvas.releasePointerCapture = () => {};
    // Not with requestAnimationFrame, which is slow in a window nobody sees
    const frames = async (n) => {
      const until = getDevice().frameInfo.frameCounter + n;
      while (getDevice().frameInfo.frameCounter < until) {
        await new Promise((r) => setTimeout(r, 4));
      }
    };
    window.__frames = frames;
    let buttons = 0;
    const send = async (type, x, y, button, extra, wait = 2) => {
      const box = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true,
        clientX: box.left + x, clientY: box.top + y, button, buttons, ...extra
      }));
      await frames(wait);
    };
    window.__mouse = {
      move: (x, y, extra) => send('pointermove', x, y, -1, extra),
      down: (x, y, button = 0, extra, wait) => { buttons |= button === 2 ? 2 : 1; return send('pointerdown', x, y, button, extra, wait); },
      up: (x, y, button = 0, extra, wait) => { buttons = 0; return send('pointerup', x, y, button, extra, wait); },
      async click(x, y, button = 0) { await this.move(x, y); await this.down(x, y, button); await this.up(x, y, button); await frames(2); },
      async doubleClick(x, y) {
        await this.move(x, y);
        for (let i = 0; i < 2; i++) {
          await this.down(x, y, 0, null, 1);
          await this.up(x, y, 0, null, 1);
        }
        await frames(2);
      },
      async drag(from, to) {
        await this.move(...from);
        await this.down(...from);
        for (let i = 1; i <= 6; i++) {
          await this.move(from[0] + ((to[0] - from[0]) * i) / 6, from[1] + ((to[1] - from[1]) * i) / 6);
        }
        await this.up(...to);
        await frames(6);
      }
    };
    window.__key = async (code, key, extra = {}) => {
      for (const type of ['keydown', 'keyup']) {
        (document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent(type, { bubbles: true, cancelable: true, code, key, ...extra })
        );
        await frames(2);
      }
      if (extra.ctrlKey) {
        document.activeElement.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, code: 'ControlLeft', key: 'Control' }));
      }
      // Typing and nudging become a step after a pause
      await new Promise((r) => setTimeout(r, 700));
      await frames(2);
    };
    return true;`);

/** Uses the window as a person would, with events on the canvas of the editor */
async function mouseChecks() {
  const file = '/assets/ui/mouse.zui';
  await must('scene_create', { path: '/assets/ed.zscn' });
  await must('ui_create', {
    path: file,
    children: [
      {
        class: 'Button',
        name: 'box',
        properties: { color: '#2b5d9b' },
        slot: { anchor: 'top_left', position: [200, 200], size: [400, 300] }
      },
      {
        class: 'HBox',
        name: 'row',
        properties: { spacing: 20 },
        slot: { anchor: 'bottom', position: [0, -100], size: [900, 200] },
        children: ['a', 'b', 'c'].map((name) => ({
          class: 'Box',
          name,
          properties: { color: '#50708f', width: 260 }
        }))
      }
    ]
  });
  await watchWindows();
  await openWindow(file);
  await addMouse();
  await evaluate(`
    const view = window.__ui._view;
    /** Units of the document to pixels of the canvas */
    window.__at = (x, y) => [view._viewport.origin.x + x * view._unit, view._viewport.origin.y + y * view._unit];
    window.__rect = (name) => {
      const { document } = window.__ui._session;
      document.updateLayout();
      const { x, y, width, height } = document.find(name)?.documentBounds ?? {};
      return [x, y, width, height].map(Math.round);
    };
    window.__state = () => ({
      selected: window.__ui._session.selection.map((e) => e.name),
      steps: window.__ui._session.history.filter((s) => s.done).map((s) => s.desc),
      dirty: window.__ui._session.dirty
    });
    window.__names = (name) => window.__ui._session.document.find(name).children.map((e) => e.name);
    return true;`);
  const act = (script) =>
    evaluate(`const m = window.__mouse, at = window.__at, rect = window.__rect, key = window.__key;
      return (await (async () => { ${script} })()) ?? true;`);

  let result = await act(`await m.click(...at(300, 300)); return window.__state();`);
  check('M1 a click selects the element under it', same(result.selected, ['box']), result);
  await act(`window.__ui._view.snapping = false; await m.drag(at(300, 300), at(500, 400));`);
  result = await act(`return { rect: rect('box'), ...window.__state() };`);
  check(
    'M2 dragging moves it, as one step',
    Math.abs(result.rect[0] - 400) < 8 && Math.abs(result.rect[1] - 300) < 8 && result.steps.length === 1,
    result
  );
  result = await act(`
    const before = rect('box');
    const corner = at(before[0] + before[2], before[1] + before[3]);
    await m.drag(corner, at(before[0] + before[2] + 200, before[1] + before[3] + 100));
    return { before, rect: rect('box'), ...window.__state() };`);
  check(
    'M3 its corner resizes it',
    Math.abs(result.rect[2] - 600) < 10 &&
      Math.abs(result.rect[3] - 400) < 10 &&
      same(result.rect.slice(0, 2), result.before.slice(0, 2)) &&
      result.steps.length === 2,
    result
  );
  result = await act(`
    await key('KeyZ', 'z', { ctrlKey: true });
    await key('KeyZ', 'z', { ctrlKey: true });
    return { rect: rect('box'), ...window.__state() };`);
  check(
    'M4 Ctrl+Z takes both back',
    same(result.rect, [200, 200, 400, 300]) && result.steps.length === 0 && !result.dirty,
    result
  );
  result = await act(`
    await m.click(...at(300, 300));
    await key('ArrowRight', 'ArrowRight');
    await key('KeyD', 'd', { ctrlKey: true });
    return { rect: rect('box'), copy: rect('box_2'), ...window.__state() };`);
  check(
    'M5 arrow keys move it and Ctrl+D copies it',
    result.rect[0] === 201 && result.copy[2] === 400 && same(result.selected, ['box_2']),
    result
  );
  result = await act(`
    await key('Delete', 'Delete');
    const gone = window.__ui._session.document.find('box_2');
    await key('KeyS', 's', { ctrlKey: true });
    return { gone: !gone, ...window.__state() };`);
  check(
    'M6 Delete removes it and Ctrl+S saves the file',
    result.gone && !result.dirty && diskText(file).includes('201'),
    result
  );

  result = await act(`
    const [x, y, w, h] = rect('a');
    const c = rect('c');
    await m.drag(at(x + w / 2, y + h / 2), at(c[0] + c[2] - 10, c[1] + c[3] / 2));
    return { names: window.__names('row'), ...window.__state() };`);
  check('M7 dragging in a row changes the order', same(result.names, ['b', 'c', 'a']), result);

  // Rows of the list at the left: a heading, then the classes
  const { classes } = await must('ui_get_classes');
  const listed = classes.map(({ name }) => name.replace(/^UI/, ''));
  const row = (name) => `(() => {
    const { _view: view, _leftPanel: left } = window.__ui;
    return [view._viewport.origin.x - view._viewport._pan.x - left.width + 30, view._viewport.origin.y - view._viewport._pan.y + 14 + 16 * ${listed.indexOf(name) + 1}];
  })()`;
  result = await act(`
    await m.drag(${row('Button')}, at(1200, 400));
    return { rect: rect('button'), ...window.__state() };`);
  keep('mouse-dropped', await must('editor_screenshot'));
  check(
    'M8 a class dragged from the list is added where it is dropped',
    Math.abs(result.rect[0] + result.rect[2] / 2 - 1200) < 10 &&
      Math.abs(result.rect[1] + result.rect[3] / 2 - 400) < 10 &&
      same(result.selected, ['button']),
    result
  );
  result = await act(`
    await m.click(...at(1500, 900));
    // Or this click counts as the first of the two
    await new Promise((r) => setTimeout(r, 400));
    await m.doubleClick(...${row('Text')});
    await window.__frames(4);
    return { rect: rect('text'), ...window.__state() };`);
  check('M9 a double click adds one too', result.rect[2] > 0 && same(result.selected, ['text']), result);

  result = await act(`
    const before = window.__ui._view.zoom;
    const [x, y] = at(960, 540);
    await m.move(x, y);
    getDevice().canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -100, clientX: x, clientY: y }));
    await window.__frames(4);
    const zoomed = window.__ui._view.zoom;
    const [x2, y2] = at(960, 540);
    await key('KeyF', 'f');
    return { before, zoomed, moved: Math.hypot(x2 - x, y2 - y), fitted: window.__ui._view.zoom };`);
  check(
    'M10 the wheel zooms at the mouse and F shows everything again',
    result.zoomed > result.before && result.moved < 2 && result.fitted === result.before,
    result
  );

  result = await act(`
    await m.click(...at(300, 300), 2);
    return window.__state();`);
  keep('mouse-menu', await must('editor_screenshot'));
  await act(`await key('Escape', 'Escape');`);
  check('M11 a right click selects and opens a menu', same(result.selected, ['box']), result);

  // The popups are not drawn before they are opened, so that mistakes in them show only then
  result = await act(`
    const { _view: view, _rightPanel: right } = window.__ui;
    const top = view._viewport.origin.y - view._viewport._pan.y;
    await m.click(...at(300, 300));
    const x = view._viewport.origin.x - view._viewport._pan.x + view._viewport._size.width + 4;
    await m.click(x + 38, top + 66);
    await window.__frames(4);
    return true;`);
  keep('mouse-anchors', await must('editor_screenshot'));
  await act(
    `await key('Escape', 'Escape'); await m.click(...at(1800, 1000)); await m.click(175, 67); await window.__frames(4);`
  );
  keep('mouse-screens', await must('editor_screenshot'));
  await act(`await key('Escape', 'Escape'); await m.click(...at(1800, 1000));`);

  result = await act(`
    const view = window.__ui._view;
    await view.startPlaying();
    await window.__frames(3);
    const button = view._playing.find('box');
    let clicks = 0;
    button.on('click', () => clicks++);
    await m.click(...at(300, 300));
    const playing = view.playing;
    await key('Escape', 'Escape');
    return { clicks, playing, after: view.playing, rect: rect('box') };`);
  check(
    'M12 while trying it out clicks go to the buttons, Escape goes back',
    result.clicks === 1 && result.playing && !result.after && result.rect[0] === 201,
    result
  );
  await edit(file, {
    op: 'add',
    spec: {
      class: 'ScrollView',
      name: 'list',
      slot: { position: [1200, 100], size: [500, 300] },
      children: [
        { class: 'TextInput', name: 'field', properties: { value: 'one', height: 100 } },
        { class: 'Slider', properties: { height: 200 } },
        { class: 'Slider', name: 'last', properties: { height: 200 } }
      ]
    }
  });
  result = await act(`
    const view = window.__ui._view;
    await view.startPlaying();
    await window.__frames(3);
    const field = view._playing.find('field');
    const list = view._playing.find('list');
    await m.click(...at(1300, 150));
    const editing = field.editing;
    document.execCommand('insertText', false, 'X');
    await window.__frames(3);
    const typed = field.value;
    await key('Escape', 'Escape');
    const reverted = [field.value, field.editing, view.playing];
    const [x, y] = at(1300, 300);
    await m.move(x, y);
    getDevice().canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100, clientX: x, clientY: y }));
    await window.__frames(20);
    const scrolled = list.scrollOffset;
    await key('Escape', 'Escape');
    return { editing, typed, reverted, scrolled, after: view.playing };`);
  check(
    'M15 text is typed and lists are scrolled while trying it out',
    result.editing &&
      result.typed.length === 4 &&
      same(result.reverted, ['one', false, true]) &&
      result.scrolled > 0 &&
      !result.after,
    result
  );
  await call('ui_undo', { path: file });
  result = await evaluate(`
    const { _providers: providers } = controller.view._assetView.renderer._thumbnailService;
    const { texture } = await providers.find(({ id }) => id === 'ui').load({
      path: '${file}', vfs: window.__ui._vfs, thumbnailSize: 128
    });
    await window.__frames(3);
    const pixels = new Uint8Array(texture.width * texture.height * 4);
    await texture.readPixels(0, 0, texture.width, texture.height, 0, 0, pixels);
    texture.dispose();
    // The box, from the bottom up
    const at = ((texture.height - 1 - Math.round(350 / 15)) * texture.width + Math.round(400 / 15)) * 4;
    return [...pixels.slice(at, at + 4)];`);
  check(
    'M13 the content browser has a small picture of it',
    [0x2b, 0x5d, 0x9b, 0xff].every((value, i) => Math.abs(value - result[i]) < 4),
    result
  );
  check('M14 nothing went wrong', (await editorErrors()).length === 0, await editorErrors());
}

const KIT = '/assets/ui/kit.zatlas';
const PANEL = '/assets/ui/atlas.zui';
const BLUE = [40, 90, 200];
const GREEN = [40, 180, 90];
const RED = [200, 50, 40];
const GOLD = [240, 180, 50];

const readPng = (data) => {
  const png = UPNG.decode(data);
  return { width: png.width, height: png.height, data: new Uint8Array(UPNG.toRGBA8(png)[0]) };
};
/** The color at a pixel of a picture in base64 */
function pixelOf(image, x, y) {
  const { width, data } = readPng(Buffer.from(image, 'base64'));
  const at = (Math.round(y) * width + Math.round(x)) * 4;
  return [...data.slice(at, at + 3)];
}
const near = (a, b, tolerance = 6) => a.every((value, i) => Math.abs(value - b[i]) <= tolerance);
const half = (color) => color.map((value) => Math.round(value / 2));

/** A picture with a transparent edge of 2 pixels, a frame of 6, and half as bright inside */
const makeFrame = (file, color, width = 40, height = 32) =>
  must('texture_generate', {
    path: file,
    overwrite: true,
    width,
    height,
    source: `function pixel(p) {
      const d = Math.min(p.x, p.y, p.width - 1 - p.x, p.height - 1 - p.y);
      const c = [${color.map((value) => value / 255)}];
      return d < 2 ? [0, 0, 0, 0] : d < 8 ? [...c, 1] : [...c.map((v) => v / 2), 1];
    }`,
    preview: false
  });
const editAtlas = (file, ...edits) => call('atlas_edit', { path: file, edits });
const regionsOf = async (file) =>
  Object.fromEntries(
    (await must('atlas_get', { path: file })).regions.map((region) => [region.name, region])
  );
/** The picture on the design screen, a pixel for each unit */
const lookAt = async () => (await must('ui_screenshot', { path: PANEL, max_size: 1920 })).image;

async function atlasChecks() {
  await must('scene_create', { path: '/assets/main.zscn' });
  await makeFrame('/assets/ui/src/button/normal.png', BLUE);
  await makeFrame('/assets/ui/src/button/hover.png', GREEN);
  await makeFrame('/assets/ui/src/button/pressed.png', RED);
  await makeFrame('/assets/ui/src/panel.png', GOLD, 48, 48);
  const made = await call('atlas_create', { path: KIT, from: ['/assets/ui/src'], padding: 2 });
  check(
    'I1 the images of a directory are packed into one, each a region',
    !made.err &&
      made.image === '/assets/ui/kit.png' &&
      same(made.regions.map(({ name }) => name).sort(), [
        'button/hover',
        'button/normal',
        'button/pressed',
        'panel'
      ]) &&
      made.regions.every(({ rect, size, trim }) => rect[2] === size[0] - 4 && same(trim, [2, 2, 2, 2])) &&
      same(made.pack, { sources: ['/assets/ui/src'], padding: 2, trim: true, max_size: 2048 }) &&
      onDisk('/assets/ui/kit.png'),
    made
  );
  const image = readPng(fs.readFileSync(disk('/assets/ui/kit.png')));
  const { rect } = made.regions.find(({ name }) => name === 'button/hover');
  const corner = (rect[1] * image.width + rect[0]) * 4;
  check(
    'I2 the pictures are in the image where the regions are',
    same([image.width, image.height], made.image_size) &&
      same([...image.data.slice(corner, corner + 3)], GREEN),
    [image.width, image.height, made.image_size, [...image.data.slice(corner, corner + 4)]]
  );
  const names = ['button/normal', 'button/hover', 'button/pressed', 'panel'];
  const bordered = await editAtlas(
    KIT,
    ...names.map((region) => ({ op: 'set', region, border: [8, 8, 8, 8] }))
  );
  check(
    'I3 borders are set and saved, a line for each region',
    bordered.saved &&
      bordered.regions.length === 4 &&
      diskText(KIT)
        .split('\n')
        .filter((line) => line.includes('"border":[8,8,8,8]')).length === 4,
    [bordered, diskText(KIT)]
  );

  const panel = await must('ui_create', {
    path: PANEL,
    children: [
      {
        class: 'Box',
        name: 'panel',
        properties: { image: KIT, imageRegion: 'panel', imageMode: 'slice' },
        slot: { anchor: 'top_left', position: [100, 300], size: [600, 400] }
      },
      {
        class: 'Button',
        name: 'start',
        properties: {
          image: KIT,
          imageRegion: 'button/normal',
          hoverImageRegion: 'button/hover',
          pressedImageRegion: 'button/pressed',
          imageMode: 'slice'
        },
        slot: { anchor: 'top_left', position: [100, 100], size: [400, 120] }
      }
    ]
  });
  const picture = await lookAt();
  keep('atlas', { image: picture });
  const seen = [
    pixelOf(picture, 100 + 5, 300 + 200),
    pixelOf(picture, 100 + 600 - 5, 300 + 200),
    pixelOf(picture, 100 + 40, 300 + 200),
    pixelOf(picture, 100 + 300, 300 + 5),
    pixelOf(picture, 100 + 5, 100 + 60),
    pixelOf(picture, 100 + 200, 100 + 60)
  ];
  check(
    'I4 a panel and a button are stretched between their borders',
    panel.issues.length === 0 &&
      [GOLD, GOLD, half(GOLD), GOLD, BLUE, half(BLUE)].every((color, i) => near(seen[i], color)),
    [panel.issues, seen]
  );

  await must('asset_move', {
    moves: [
      { from: KIT, to: '/assets/art/kit.zatlas' },
      { from: '/assets/ui/kit.png', to: '/assets/art/kit_image.png' }
    ]
  });
  const moved = await lookAt();
  const users = await must('asset_search', { referencing: '/assets/art/kit_image.png' });
  await must('asset_sync_references', { force: true });
  const synced = await lookAt();
  check(
    'I5 it looks the same after the atlas and its image were moved, and after syncing',
    moved === picture && synced === picture && (await must('ui_check', { path: PANEL })).ok,
    [moved === picture, synced === picture]
  );
  check(
    'I6 the files name the new paths then, and the atlas is found as the user of its image',
    same(
      users.assets.map((asset) => [asset.path, asset.type]),
      [['/assets/art/kit.zatlas', 'atlas']]
    ) &&
      diskText(PANEL).includes('/assets/art/kit.zatlas') &&
      !diskText(PANEL).includes(KIT) &&
      diskText('/assets/art/kit.zatlas').includes('/assets/art/kit_image.png') &&
      diskText('/assets/art/kit.zatlas')
        .split('\n')
        .filter((line) => line.includes('"border"')).length === 4,
    [users, diskText(PANEL).slice(0, 600), diskText('/assets/art/kit.zatlas')]
  );

  const file = '/assets/art/kit.zatlas';
  await editAtlas(file, { op: 'set', region: 'panel', name: 'window' });
  const gone = await must('ui_check', { path: PANEL });
  const undone = await call('ui_undo', { path: file });
  check(
    'I7 a region that is used but not there is reported, and undo brings it back',
    gone.issues.some(({ kind, name }) => kind === 'missing_region' && name === 'panel') &&
      undone.saved &&
      (await must('ui_check', { path: PANEL })).ok &&
      (await lookAt()) === picture,
    [gone, undone]
  );

  await makeFrame('/assets/ui/src/panel.png', RED, 64, 48);
  await must('atlas_get', { path: file });
  const stale = await must('atlas_get', { path: file });
  const repacked = await editAtlas(file, { op: 'pack' });
  const region = (await regionsOf(file)).panel;
  const redrawn = await lookAt();
  check(
    'I8 packing again takes over changed images, with the borders there were',
    stale.sources_changed === true &&
      repacked.saved &&
      repacked.sources_changed === false &&
      repacked.image === '/assets/art/kit_image.png' &&
      same(region.size, [64, 48]) &&
      same(region.border, [8, 8, 8, 8]) &&
      near(pixelOf(redrawn, 100 + 5, 300 + 200), RED),
    [stale, repacked, region, pixelOf(redrawn, 105, 500)]
  );
  await must('ui_undo', { path: file });
  check(
    'I9 undoing that brings the former image back too',
    (await lookAt()) === picture && same((await regionsOf(file)).panel.size, [48, 48]),
    await regionsOf(file)
  );

  // A sheet of three pictures, the last of which is 20 x 10
  await must('texture_generate', {
    path: '/assets/sheet/sheet.png',
    width: 64,
    height: 64,
    source: `function pixel({ x, y }) {
      if (x >= 2 && x < 26 && y >= 2 && y < 26) return [1, 0, 0, 1];
      if (x >= 34 && x < 62 && y >= 4 && y < 20) return [0, 1, 0, 1];
      if (x >= 10 && x < 20 && y >= 36 && y < 56) return [y < 40 ? 1 : 0, 0, 1, 1];
      return [0, 0, 0, 0];
    }`,
    preview: false
  });
  const auto = await call('atlas_create', {
    path: '/assets/sheet/auto.zatlas',
    from: '/assets/sheet/sheet.png',
    edits: [
      { op: 'auto', prefix: 'part_' },
      { op: 'set', region: 'part_0', name: 'red' }
    ]
  });
  const grid = await editAtlas('/assets/sheet/auto.zatlas', { op: 'grid', count: [2, 2], prefix: 'cell_' });
  const looked = await must('atlas_get', { path: '/assets/sheet/auto.zatlas', picture: true });
  keep('atlas-grid', looked);
  check(
    'I10 a sheet is cut up by the space between its pictures, or into cells',
    same(
      auto.regions?.map(({ name, rect }) => [name, ...rect]),
      [
        ['red', 2, 2, 24, 24],
        ['part_1', 34, 4, 28, 16],
        ['part_2', 10, 36, 10, 20]
      ]
    ) &&
      same(
        grid.regions?.map(({ name, rect }) => [name, ...rect]),
        [
          ['red', 0, 0, 32, 32],
          ['cell_0', 32, 0, 32, 32],
          ['cell_1', 0, 32, 32, 32]
        ]
      ) &&
      same(looked.picture_size, [640, 640]) &&
      looked.image?.length > 500,
    [auto, grid, looked.picture_size]
  );

  await must('asset_write_file', {
    path: '/assets/sheet/packer.json',
    content: JSON.stringify({
      frames: {
        'red.png': { frame: { x: 2, y: 2, w: 24, h: 24 }, rotated: false },
        // Turned to the right in the sheet, where it is 10 wide and 20 high
        'bar.png': { frame: { x: 10, y: 36, w: 20, h: 10 }, rotated: true }
      },
      meta: { image: 'sheet.png', size: { w: 64, h: 64 } }
    })
  });
  const imported = await call('atlas_create', {
    path: '/assets/sheet/packer.zatlas',
    from: '/assets/sheet/packer.json'
  });
  const bar = imported.regions?.find(({ name }) => name === 'bar');
  const upright = readPng(fs.readFileSync(disk(imported.image ?? '/assets/sheet/sheet.png')));
  const colorAt = (x, y) => {
    const at = ((bar.rect[1] + y) * upright.width + bar.rect[0] + x) * 4;
    return [...upright.data.slice(at, at + 3)];
  };
  check(
    'I11 a file of TexturePacker is imported, with turned pictures upright',
    imported.region_count === 2 &&
      same(bar?.size, [20, 10]) &&
      // The top of what was turned to the right is its left side
      same(colorAt(1, 5), [255, 0, 255]) &&
      same(colorAt(18, 5), [0, 0, 255]),
    [imported, bar && [colorAt(1, 5), colorAt(18, 5)]]
  );

  const before = diskText(file);
  const outside = await editAtlas(
    file,
    { op: 'set', region: 'panel', border: [1, 1, 1, 1] },
    { op: 'set', region: 'new', rect: [0, 0, 5000, 10] }
  );
  const nothing = await call('atlas_create', { path: '/assets/ui/none.zatlas', from: '/assets/ui/none.png' });
  const again = await call('atlas_create', { path: file, from: '/assets/sheet/sheet.png' });
  check(
    'I12 mistakes are explained and change nothing',
    /new.*not in the image/.test(outside.err) &&
      diskText(file) === before &&
      !!nothing.err &&
      !onDisk('/assets/ui/none.zatlas') &&
      /overwrite/.test(again.err),
    [outside, nothing, again]
  );
  const info = await must('asset_info', { path: file });
  check(
    'I13 asset_info tells what is in it',
    info.info?.type === 'atlas' && info.info.region_names?.includes('panel'),
    info
  );
}

async function atlasPlayChecks() {
  await must('scene_set_properties', {
    properties: [{ property_name: 'UIFiles', value: [{ properties: { File: PANEL } }] }]
  });
  await must('scene_save', {});
  await must('project_set_settings', {
    startup_scene: '/assets/main.zscn',
    preferred_rhi: ['webgpu', 'WebGL2']
  });
  await must('play_start', { mode: 'step', timeout_ms: 90000 });
  await must('play_step', { frames: 10 });
  const { start } = (await shown())[PANEL];
  const [x, y, width, height] = start.rect;
  const middle = { x: x + width / 2, y: y + height / 2 };
  const colorNow = async (name) => {
    await must('play_step', { frames: 3 });
    const { image, width: imageWidth } = await must('play_screenshot');
    keep(`atlas-${name}`, { image });
    const { width: real } = readPng(Buffer.from(image, 'base64'));
    const scale = imageWidth ? real / imageWidth : 1;
    return pixelOf(image, middle.x * scale, middle.y * scale);
  };
  const colors = [await colorNow('normal')];
  await must('play_input', { events: [{ type: 'pointer_move', ...middle }] });
  colors.push(await colorNow('hover'));
  await must('play_input', { events: [{ type: 'pointer_down', ...middle }] });
  colors.push(await colorNow('pressed'));
  await must('play_input', { events: [{ type: 'pointer_up', ...middle }] });
  check(
    'I14 the states of a button are regions of the atlas in the game',
    [BLUE, GREEN, RED].every((color, i) => near(colors[i], half(color), 10)),
    colors
  );
  const logs = await must('play_logs', { level: 'error' });
  check('I15 nothing went wrong while playing', logs.entries.length === 0, logs);
  await must('play_stop', {});
  const built = await call('project_build', { check_timeout_ms: 90000, timeout_ms: 240000 });
  const dist = built.dist_path ?? '';
  check(
    'I16 the atlas and its image are in the built game',
    !built.err &&
      built.check?.ok === true &&
      (built.check?.missing_files ?? []).length === 0 &&
      ['/assets/art/kit.zatlas', '/assets/art/kit_image.png'].every((file) =>
        fs.existsSync(path.join(dist, ...file.split('/')))
      ),
    built
  );
}

/** Uses the window of an atlas as a person would */
async function atlasWindowChecks() {
  const file = '/assets/sheet/window.zatlas';
  await must('atlas_create', { path: file, from: '/assets/sheet/sheet.png' });
  await watchWindows();
  await addMouse();
  const opened = await evaluate(`
    controller.view.editImageAtlas('${file}');
    for (let i = 0; i < 200 && !window.__atlas?._view.pixels; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await window.__frames(5);
    return window.__atlas?._session.path;`);
  check('X1 an atlas opens in a window', opened === file, opened);
  const act = (script) =>
    evaluate(`
      const m = window.__mouse, key = window.__key, dialog = window.__atlas, session = dialog._session;
      const at = (x, y) => { const p = dialog._view.toWindow(x, y); return [p.x, p.y]; };
      const state = () => ({
        regions: session.data.regions.map((region) => ({ ...region })),
        selected: [...session.selection],
        steps: session.history.filter((s) => s.done).map((s) => s.desc)
      });
      return (await (async () => { ${script} })()) ?? true;`);
  let result = await act(`await m.drag(at(2.5, 2.5), at(25.5, 25.5)); return state();`);
  check(
    'X2 dragging over the image adds a region',
    same(result.regions[0]?.rect, [2, 2, 24, 24]) &&
      result.selected.length === 1 &&
      result.steps.length === 1,
    result
  );
  result = await act(`
    await m.drag(at(2, 2 + 24 * 0.25), at(8, 2 + 24 * 0.25));
    return state();`);
  check(
    'X3 dragging the line at its left side sets the border there',
    same(result.regions[0]?.border, [6, 0, 0, 0]) && result.steps.length === 2,
    result
  );
  result = await act(`await m.drag(at(14, 14), at(20, 17)); return state();`);
  check('X4 dragging a region moves it', same(result.regions[0]?.rect, [8, 5, 24, 24]), result);
  result = await act(`
    await key('KeyZ', 'z', { ctrlKey: true });
    await key('KeyZ', 'z', { ctrlKey: true });
    return state();`);
  check(
    'X5 Ctrl+Z takes back one after the other',
    same(result.regions, [{ name: 'region', rect: [2, 2, 24, 24] }]) && result.steps.length === 1,
    result
  );
  keep('atlas-window', await must('editor_screenshot'));
  const kept = await editAtlas(file, { op: 'auto', replace: false, prefix: 'auto_' });
  result = await act(`session.select([]); dialog._sliceMode = 2; await window.__frames(5); return state();`);
  keep('atlas-window-slices', await must('editor_screenshot'));
  check(
    'X6 the window shows what a tool changes, which is not saved with changes of the user',
    kept.saved === false && result.regions.length === 4 && !diskText(file).includes('auto_'),
    [kept, result]
  );
  result = await act(`await key('KeyS', 's', { ctrlKey: true }); return session.dirty;`);
  check('X7 Ctrl+S saves both', result === false && diskText(file).includes('auto_2'), [
    result,
    diskText(file)
  ]);

  await evaluate(`
    controller.view.editImageAtlas('/assets/art/kit.zatlas');
    for (let i = 0; i < 200 && (window.__atlas._session.path === '${file}' || !window.__atlas._view.pixels); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const { _session: session } = window.__atlas;
    session.select(['panel']);
    await window.__frames(10);
    return true;`);
  keep('atlas-window-packed', await must('editor_screenshot'));
  await openWindow(PANEL);
  await evaluate(`
    const { _session: session } = window.__ui;
    session.select([session.document.find('start')]);
    await window.__frames(20);
    return true;`);
  keep('atlas-ui-window', await must('editor_screenshot'));
  result = await evaluate(`
    const { _providers: providers } = controller.view._assetView.renderer._thumbnailService;
    const { texture } = await providers.find(({ id }) => id === 'atlas').load({
      path: '/assets/art/kit.zatlas', vfs: window.__ui._vfs ?? window.__ui._session.file.vfs, thumbnailSize: 128
    });
    const size = [texture.width, texture.height];
    texture.dispose();
    return size;`);
  check('X8 the content browser has a small picture of it', result?.[0] > 0 && result[1] > 0, result);
  check('X9 nothing went wrong', (await editorErrors()).length === 0, await editorErrors());
}

const THEMES = { blue: '/assets/ui/blue.ztheme', red: '/assets/ui/red.ztheme' };
const SLOT = '/assets/ui/slot.zui';
const MOVED_SLOT = '/assets/ui/parts/slot.zui';
const BAG = '/assets/ui/bag.zui';
const PLAIN = [16, 120, 60];
const hex = ([r, g, b]) => `#${[r, g, b].map((value) => value.toString(16).padStart(2, '0')).join('')}`;

const sample = (name, properties) => ({
  class: 'Button',
  name,
  properties: { hoverColor: properties.color, ...properties },
  children: [label(name)]
});
const at = (x, y, width, height) => ({ position: [x, y], size: [width, height] });
/** The color in the middle of an element, in a picture with a pixel for each unit */
const colorAt = (image, [x, y, width, height]) => pixelOf(image, x + width / 2, y + height * 0.2);

async function reuseChecks() {
  await must('scene_create', { path: '/assets/main.zscn' });
  const starter = await call('ui_create', { path: '/assets/ui/starter.ztheme' });
  keep('theme-starter', await must('ui_screenshot', { path: '/assets/ui/starter.ztheme' }));
  check(
    'R1 a theme without samples given starts with one of each class',
    !starter.err &&
      starter.issues.length === 0 &&
      same(starter.styles.find((style) => style.class === 'UIButton')?.names, ['', 'primary', 'danger']) &&
      JSON.parse(diskText('/assets/ui/starter.ztheme')).type === 'UITheme',
    starter
  );
  for (const [name, color, radius] of [
    ['blue', BLUE, 0],
    ['red', RED, 24]
  ]) {
    await must('ui_create', {
      path: THEMES[name],
      children: [
        sample('plain', { color: hex(color), cornerRadius: radius }),
        sample('main', { styleName: 'main', color: hex(half(color)) }),
        { class: 'Text', name: 'text', properties: { text: 'Text', color: '#ffffff', fontSize: 30 } }
      ]
    });
  }
  const button = (name, y, properties = {}) => ({
    class: 'Button',
    name,
    properties,
    children: [label(name)],
    slot: at(100, y, 400, 100)
  });
  const makeMenu = (document) =>
    must('ui_create', {
      path: MENU,
      overwrite: true,
      children: [
        button('play', 100, { styleName: 'main' }),
        button('options', 250),
        button('quit', 400, { color: hex(PLAIN) })
      ],
      document
    });
  const look = async (name) => {
    await sleep(300);
    const picture = keep(name, await must('ui_screenshot', { path: MENU, max_size: 1920 }));
    return [100, 250, 400].map((y) => colorAt(picture, [100, y, 400, 100]));
  };
  await makeMenu();
  const bare = await look('theme-none');
  await must('project_set_settings', { ui_theme: THEMES.blue });
  const blue = await look('theme-blue');
  await must('project_set_settings', { ui_theme: THEMES.red });
  const red = await look('theme-red');
  check(
    'R2 the theme of the project gives a menu its look, and another theme another one',
    near(blue[0], half(BLUE)) &&
      near(blue[1], BLUE) &&
      near(red[0], half(RED)) &&
      near(red[1], RED) &&
      [bare, blue, red].every((colors) => near(colors[2], PLAIN)) &&
      !near(bare[1], BLUE),
    [bare, blue, red]
  );
  await must('ui_edit', {
    path: MENU,
    edits: [{ op: 'document', properties: { theme: THEMES.blue } }]
  });
  const own = await look('theme-own');
  const tree = await must('ui_get_tree', { path: MENU });
  check(
    'R3 that of the document comes first, and none of it is written into the elements',
    near(own[1], BLUE) &&
      tree.theme === THEMES.blue &&
      tree.document.theme === THEMES.blue &&
      byName(tree.root).options.properties === undefined,
    [own, tree]
  );
  const changed = await edit(THEMES.blue, {
    op: 'set',
    element: 'plain',
    properties: { color: hex(GREEN) }
  });
  const green = await look('theme-changed');
  await must('ui_undo', { path: THEMES.blue });
  const back = await look('theme-undone');
  check(
    'R4 a change of the theme shows in what uses it, and is undone',
    changed.saved && near(green[1], GREEN) && near(back[1], BLUE),
    [changed, green, back]
  );
  const wrong = await edit(MENU, { op: 'set', element: 'play', properties: { styleName: 'mein' } });
  const twice = await edit(THEMES.red, { op: 'add', spec: sample('again', { color: '#ffffff' }) });
  check(
    'R5 style names without a sample, and samples for the same are reported',
    same(
      wrong.issues.map(({ kind, name }) => [kind, name]),
      [['missing_style', 'play']]
    ) &&
      same(
        twice.issues.map(({ kind, name }) => [kind, name]),
        [['duplicate_style', 'again']]
      ),
    [wrong.issues, twice.issues]
  );
  await must('ui_undo', { path: MENU });
  await must('ui_undo', { path: THEMES.red });
  const classes = await must('ui_get_classes', { classes: ['Instance', 'theme'] });
  const properties = classes.classes.map((cls) => cls.properties.map(({ name }) => name));
  check(
    'R6 instances and themes are described',
    classes.classes[0].container === false &&
      properties[0].includes('source') &&
      properties[1].includes('designWidth') &&
      !properties[1].includes('modal'),
    classes
  );
  const info = await must('asset_info', { path: THEMES.blue, referencers: true });
  const found = await must('asset_search', { type: 'theme' });
  check(
    'R7 themes are found as assets, with what uses them',
    info.info.referencers?.includes(MENU) &&
      JSON.stringify(info.info).includes('main') &&
      found.assets.length === 3,
    [info, found]
  );
}

const SLOT_SCRIPT = `
import type { UIInstance } from '@zephyr3d/scene';
import { RuntimeScript, UIText } from '@zephyr3d/scene';

export default class Slot extends RuntimeScript<UIInstance> {
  onAttached(slot: UIInstance) {
    const count = slot.get('count', UIText);
    slot.on('click', () => {
      count.text = \`\${Number(count.text) + 1}\`;
    });
  }
}
`;
const BAG_SCRIPT = `
import type { UIDocument } from '@zephyr3d/scene';
import { getEngine, RuntimeScript, UIButton, UIGrid, UIInstance, UIText } from '@zephyr3d/scene';

export default class Bag extends RuntimeScript<UIDocument> {
  async onAttached(bag: UIDocument) {
    const { ui } = getEngine();
    bag.get('look', UIButton).on('click', () => {
      ui.theme = ui.theme.includes('red') ? '${THEMES.blue}' : '${THEMES.red}';
    });
    bag.get('slot_2', UIInstance).get('count', UIText).text = '7';
    const more = await UIInstance.create('${SLOT}');
    more.name = 'slot_new';
    bag.get('slots', UIGrid).addChild(more);
  }
}
`;

async function makeBag() {
  await must('script_write_source', { path: '/assets/scripts/slot.ts', content: SLOT_SCRIPT });
  await must('script_write_source', { path: '/assets/scripts/bag.ts', content: BAG_SCRIPT });
  await must('ui_create', {
    path: SLOT,
    children: [
      {
        class: 'Button',
        name: 'use',
        slot: { anchor: 'fill' },
        children: [
          {
            class: 'Text',
            name: 'count',
            properties: { text: '1' },
            slot: { hAlign: 'end', vAlign: 'end', padding: 8 }
          }
        ]
      }
    ],
    document: { designWidth: 120, designHeight: 120, scripts: ['/assets/scripts/slot.ts'] }
  });
  return call('ui_create', {
    path: BAG,
    children: [
      {
        class: 'Grid',
        name: 'slots',
        properties: { columns: 4, columnSpacing: 20, rowSpacing: 20 },
        slot: { anchor: 'top_left', position: [100, 100], autoSize: true },
        children: [1, 2, 3, 4, 5].map((i) => ({
          class: 'Instance',
          name: `slot_${i}`,
          properties: { source: SLOT }
        }))
      },
      {
        class: 'Button',
        name: 'look',
        properties: { styleName: 'main' },
        children: [label('Look')],
        slot: { anchor: 'bottom_left', position: [100, -100], size: [300, 100] }
      }
    ],
    document: { scripts: ['/assets/scripts/bag.ts'] }
  });
}

async function instanceChecks() {
  await must('project_set_settings', { ui_theme: THEMES.red });
  const made = await makeBag();
  const { root } = await must('ui_get_tree', { path: BAG });
  const slots = Object.values(byName(root)).filter(({ name }) => /^slot_/.test(name));
  check(
    'P1 an interface is shown in several places, as large as it is made',
    !made.err &&
      made.issues.length === 0 &&
      made.element_count === 9 &&
      same(slots.at(-1).rect, [100, 240, 120, 120]) &&
      slots.every((slot) => slot.properties.source === SLOT && !slot.children),
    [made, slots]
  );
  const colorOf = async (name) => {
    await sleep(300);
    const picture = keep(name, await must('ui_screenshot', { path: BAG, max_size: 1920 }));
    return pixelOf(picture, 520 + 30, 100 + 30);
  };
  const before = await colorOf('bag');
  await edit(SLOT, { op: 'set', element: 'use', properties: { color: hex(GREEN) } });
  const after = await colorOf('bag-changed');
  await must('ui_undo', { path: SLOT });
  check(
    'P2 a change of its file shows in all of them, which have the theme of where they are',
    near(before, RED) && near(after, GREEN),
    [before, after]
  );
  const loop = await edit(SLOT, {
    op: 'add',
    spec: { class: 'Instance', name: 'loop', properties: { source: BAG } }
  });
  await must('ui_undo', { path: SLOT });
  const inside = await edit(BAG, { op: 'add', parent: 'slot_1', spec: { class: 'Text' } });
  check(
    'P3 an interface in itself is reported, and nothing can be put into an instance',
    same(
      loop.issues.filter(({ kind }) => kind === 'not_loaded').map(({ name }) => name),
      ['loop']
    ) && /no container/.test(inside.err),
    [loop, inside]
  );
  await must('asset_move', { moves: [{ from: SLOT, to: MOVED_SLOT }] });
  const moved = await must('ui_check', { path: BAG });
  check('P4 a file that is moved is still found', moved.ok, moved);
  await must('scene_set_properties', {
    properties: [{ property_name: 'UIFiles', value: [{ properties: { File: BAG } }] }]
  });
  await must('scene_save', {});
  await must('project_set_settings', {
    startup_scene: '/assets/main.zscn',
    preferred_rhi: ['webgpu', 'WebGL2']
  });
  await must('play_start', { mode: 'step', timeout_ms: 90000 });
  await must('play_step', { frames: 15 });
  const ask = async (...names) => {
    const { ui, ui_missing: missing } = await must('play_query', { ui: names });
    return missing ?? ui.flatMap(({ elements }) => elements).map(({ text }) => text);
  };
  const start = await ask('slot_1/count', 'slot_2/count', 'slot_new/count');
  await must('play_input', { events: [{ type: 'click', element: 'slot_2/use' }] });
  await must('play_step', { frames: 3 });
  await must('play_input', { events: [{ type: 'click', element: 'slot_new/use' }] });
  await must('play_step', { frames: 3 });
  const clicked = await ask('slot_1/count', 'slot_2/count', 'slot_new/count');
  check(
    'P5 each has scripts and values of its own in the game, also one made by a script',
    same(start, ['1', '7', '1']) && same(clicked, ['1', '8', '2']),
    [start, clicked]
  );
  const colorNow = async (name) => {
    const { ui } = await must('play_query', { ui: ['slot_4'] });
    const [x, y, width] = ui[0].elements[0].rect;
    const shot = await must('play_screenshot');
    const { width: shotWidth } = shot;
    const image = keep(name, shot);
    const scale = shotWidth ? readPng(Buffer.from(image, 'base64')).width / shotWidth : 1;
    return pixelOf(image, (x + width / 4) * scale, (y + width / 4) * scale);
  };
  const red = await colorNow('bag-play-red');
  await must('play_input', { events: [{ type: 'click', element: 'look' }] });
  await must('play_step', { frames: 10 });
  const blue = await colorNow('bag-play-blue');
  check(
    'P6 the game starts with the theme of the project, and a script changes the look of all of it',
    near(red, RED, 10) && near(blue, BLUE, 10),
    [red, blue]
  );
  const logs = await must('play_logs', { level: 'error' });
  check('P7 nothing went wrong while playing', logs.entries.length === 0, logs);
  await must('play_stop', {});
  const built = await call('project_build', { check_timeout_ms: 90000, timeout_ms: 240000 });
  const dist = built.dist_path ?? '';
  const index = fs.existsSync(path.join(dist, 'index.js'))
    ? fs.readFileSync(path.join(dist, 'index.js'), 'utf8')
    : '';
  check(
    'P8 the built game has the theme and the interfaces in it',
    !built.err &&
      built.check?.ok === true &&
      index.includes(THEMES.red) &&
      [THEMES.red, BAG].every((file) => fs.existsSync(path.join(dist, ...file.split('/')))),
    built
  );
}

/** Uses the window with instances and themes as a person would */
async function reuseWindowChecks() {
  await watchWindows();
  await addMouse();
  const opened = await openWindow('/assets/ui/starter.ztheme');
  await evaluate(`
    window.__ui._session.select([window.__ui._session.document.find('danger')]);
    await window.__frames(20);
    return true;`);
  keep('theme-window', await must('editor_screenshot'));
  check(
    'V1 a theme opens in the window',
    opened === '/assets/ui/starter.ztheme' && (await editorErrors()).length === 0,
    [opened, await editorErrors()]
  );
  await openWindow(BAG);
  const act = (script) =>
    evaluate(`
      const m = window.__mouse, dialog = window.__ui, session = dialog._session, view = dialog._view;
      const at = (x, y) => [view._viewport.origin.x + x * view._unit, view._viewport.origin.y + y * view._unit];
      const get = (name) => session.document.find(name);
      const state = () => ({
        selected: session.selection.map((e) => e.name),
        steps: session.history.filter((s) => s.done).map((s) => s.desc)
      });
      return (await (async () => { ${script} })()) ?? true;`);
  let result = await act(`await m.click(...at(300, 160)); return state();`);
  keep('bag-window', await must('editor_screenshot'));
  check('V2 a click selects an instance, not what is in it', same(result.selected, ['slot_2']), result);
  result = await act(`
    await dialog.dropAssets(['${MOVED_SLOT}'], session.document.root, 1000, 500);
    session.document.updateLayout();
    const { x, y, width, height } = get('slot').documentBounds;
    return { rect: [x, y, width, height], ...state() };`);
  check(
    'V3 an interface dropped onto the canvas is added in its size',
    same(result.rect, [940, 440, 120, 120]) && same(result.steps, ['Add Instance']),
    result
  );
  result = await act(`
    // Two clicks are too far apart when a frame takes long
    for (let i = 0; i < 100 && window.__ui === dialog; i++) {
      if (i % 25 === 0) {
        await m.doubleClick(...at(1000, 500));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return window.__ui._session.path;`);
  check('V4 a double click opens its file', result === MOVED_SLOT, result);
  await openWindow(MENU);
  result = await act(`
    session.select([get('quit')]);
    dialog._styleName = ['calm'];
    await window.__frames(10);
    return state();`);
  keep('style-popup', await must('editor_screenshot'));
  check('V5 the look of an element can be moved into the theme', result.selected[0] === 'quit', result);
  check('V6 nothing went wrong', (await editorErrors()).length === 0, await editorErrors());
}

const FIELD_HUD = '/assets/ui/field.zui';
const PAUSE = '/assets/ui/pause.zui';
/** On a box: gives itself a bar, and does what the buttons of the HUD say */
const ENEMY_SCRIPT = `
import type { SceneNode } from '@zephyr3d/scene';
import { getEngine, RuntimeScript, UIButton, UINodeLayer, UIProgressBar } from '@zephyr3d/scene';

export default class Enemy extends RuntimeScript<SceneNode> {
  onAttached(node: SceneNode) {
    const { ui } = getEngine();
    const hud = ui.find('${FIELD_HUD}')!;
    const bar = new UIProgressBar();
    bar.set({ name: 'enemy_bar', width: 120, height: 14, value: 0.5 });
    hud.get('markers', UINodeLayer).addChild(bar, { node, offset: [0, 0.75, 0] });
    hud.get('move', UIButton).on('click', () => node.position.setXYZ(2, 0.5, 0));
    hud.get('hide', UIButton).on('click', () => (node.showState = 'hidden'));
    hud.get('kill', UIButton).on('click', () => node.scene!.findNodeByName('Friend')!.remove().dispose());
    hud.get('pause', UIButton).on('click', () => ui.open('${PAUSE}'));
  }
}
`;
const PAUSE_SCRIPT = `
import type { UIDocument } from '@zephyr3d/scene';
import { getEngine, RuntimeScript, UIButton, UIText } from '@zephyr3d/scene';

export default class Pause extends RuntimeScript<UIDocument> {
  onAttached(menu: UIDocument) {
    const score = getEngine().ui.find('${FIELD_HUD}')!.get('state', UIText);
    menu.on('close', () => (score.text = 'closing'));
    menu.get('resume', UIButton).on('click', () => menu.close().then(() => (score.text = 'closed')));
  }
}
`;

/** Elements over nodes of the scene, effects, and the edges of phones */
async function sceneChecks() {
  const { classes } = await must('ui_get_classes', { classes: ['NodeLayer', 'SafeArea', 'Box'] });
  const names = (list) => (list ?? []).map(({ name }) => name);
  check(
    'S1 the classes tell about nodes, edges and effects',
    ['node', 'offset', 'maxDistance'].every((name) => names(classes[0].slot).includes(name)) &&
      names(classes[1].properties).includes('padLeft') &&
      names(classes[2].properties).includes('showEffect'),
    classes.map(({ slot, properties }) => [names(slot), names(properties)])
  );
  await must('script_write_source', { path: '/assets/scripts/enemy.ts', content: ENEMY_SCRIPT });
  await must('script_write_source', { path: '/assets/scripts/pause.ts', content: PAUSE_SCRIPT });
  const tool = (name, i) => ({
    class: 'Button',
    name,
    slot: { anchor: 'bottom_left', position: [20 + i * 220, -20], size: [200, 80] },
    children: [label(name)]
  });
  const made = await call('ui_create', {
    path: FIELD_HUD,
    children: [
      {
        class: 'NodeLayer',
        name: 'markers',
        slot: { anchor: 'fill' },
        children: [
          {
            class: 'Text',
            name: 'friend_name',
            properties: { text: 'Friend', fontSize: 30 },
            slot: { node: 'Friend', offset: [0, 0.75, 0] }
          }
        ]
      },
      {
        class: 'SafeArea',
        name: 'edges',
        slot: { anchor: 'fill' },
        children: [
          ...['move', 'hide', 'kill', 'pause'].map(tool),
          {
            class: 'Text',
            name: 'state',
            properties: { text: 'playing', fontSize: 40 },
            slot: { anchor: 'top_left', position: [20, 20], size: [400, 60] }
          }
        ]
      }
    ]
  });
  check('S2 a HUD with them is made without problems', !made.err && made.issues.length === 0, made);
  const phone = { path: FIELD_HUD, width: 844, height: 390, safe_insets: [47, 0, 47, 21] };
  keep('phone', await must('ui_screenshot', phone));
  const bare = await must('ui_check', { path: FIELD_HUD, sizes: [[844, 390]], safe_insets: [47, 0, 47, 21] });
  await must('ui_edit', {
    path: FIELD_HUD,
    edits: [
      { op: 'add', spec: { class: 'Button', name: 'corner', slot: { position: [0, 300], size: [200, 80] } } }
    ]
  });
  const notch = await must('ui_check', {
    path: FIELD_HUD,
    sizes: [[844, 390]],
    safe_insets: [47, 0, 47, 21]
  });
  const wrong = await call('ui_check', { path: FIELD_HUD, safe_insets: [47] });
  await must('ui_undo', { path: FIELD_HUD });
  const { root } = await must('ui_get_tree', { path: FIELD_HUD });
  check(
    'S3 what is under the notch is reported, and the design screen has none',
    !bare.issues.some(({ kind }) => kind === 'unsafe') &&
      same(
        notch.issues.filter(({ kind }) => kind === 'unsafe').map(({ name }) => name),
        ['corner']
      ) &&
      /safe_insets/.test(wrong.err) &&
      same(byName(root).move.rect, [20, 980, 200, 80]),
    [bare, notch, wrong, byName(root).move]
  );
  const crowded = await must('ui_create', {
    path: '/assets/ui/crowded.zui',
    children: [
      {
        class: 'Box',
        name: 'panel',
        slot: { anchor: 'center', size: [300, 200] },
        children: [
          {
            class: 'VBox',
            name: 'list',
            children: ['a', 'b', 'c'].map((name) => ({ class: 'Button', name, properties: { height: 90 } }))
          }
        ]
      }
    ]
  });
  check(
    'S4 a column that is longer than its panel is reported once',
    same(
      crowded.issues.map(({ kind, name }) => `${kind} ${name}`),
      ['overflow list']
    ),
    crowded.issues
  );
  await must('ui_create', {
    path: PAUSE,
    document: { modal: true, scripts: ['/assets/scripts/pause.ts'] },
    children: [
      {
        class: 'Box',
        name: 'shade',
        properties: { color: '#000000a0', showEffect: 'fade' },
        slot: { anchor: 'fill' }
      },
      {
        class: 'Box',
        name: 'window',
        properties: { color: '#c83228', showEffect: 'fromLeft', showDuration: 0.4, showDistance: 600 },
        slot: { anchor: 'center', size: [800, 600] },
        children: [
          {
            class: 'Button',
            name: 'resume',
            slot: { hAlign: 'center', vAlign: 'end', padding: [0, 0, 0, 40] },
            properties: { width: 300, height: 90 },
            children: [label('resume')]
          }
        ]
      }
    ]
  });
  await must('scene_create', { path: '/assets/field.zscn' });
  const enemy = await must('mesh_create_shape', { shape: 'box', name: 'Enemy', position: [-2, 0.5, 0] });
  await must('node_attach_script', { node_id: enemy.node.id, script_path: '/assets/scripts/enemy.ts' });
  await must('mesh_create_shape', { shape: 'box', name: 'Friend', position: [0, 0.5, -2] });
  await must('camera_look_at', { position: [0, 3, 8], target: [0, 0.5, 0] });
  await must('scene_set_properties', {
    properties: [{ property_name: 'UIFiles', value: [{ properties: { File: FIELD_HUD } }] }]
  });
  await must('scene_save', {});
  await must('project_set_settings', {
    startup_scene: '/assets/field.zscn',
    preferred_rhi: ['webgpu', 'WebGL2']
  });
  const started = await must('play_start', { mode: 'step', timeout_ms: 90000 });
  await must('play_step', { frames: 10 });
  const press = async (element, frames = 3) => {
    await must('play_input', { events: [{ type: 'click', element }] });
    await must('play_step', { frames });
    return (await shown())[FIELD_HUD];
  };
  let hud = (await shown())[FIELD_HUD];
  const shot = keep('field', await must('play_screenshot'));
  const { width } = readPng(Buffer.from(shot, 'base64'));
  const center = ({ rect: [x, y, w, h] }) => [x + w / 2, y + h / 2];
  const [enemyX, enemyY] = center(hud.enemy_bar);
  const [friendX] = center(hud.friend_name);
  check(
    'S5 elements are where their nodes are on the screen',
    (started.errors ?? []).length === 0 &&
      hud.enemy_bar.shown &&
      hud.friend_name.shown &&
      Math.abs(friendX - width / 2) < 3 &&
      enemyX < width / 2 - 50,
    [started, hud, width]
  );
  hud = await press('move');
  const [movedX, movedY] = center(hud.enemy_bar);
  check(
    'S6 they follow, to the other side here',
    Math.abs(movedX + enemyX - width) < 3 && Math.abs(movedY - enemyY) < 3,
    [enemyX, movedX, enemyY, movedY]
  );
  hud = await press('hide');
  const hidden = hud.enemy_bar.shown;
  hud = await press('kill');
  check(
    'S7 and are not seen while the node is hidden or gone',
    hidden === false && hud.friend_name.shown === false,
    [hidden, hud]
  );
  await must('play_input', { events: [{ type: 'click', element: 'pause' }] });
  await must('play_step', { frames: 6 });
  const windowX = async () => (await shown())[PAUSE]?.window.rect[0];
  const positions = [await windowX()];
  keep('pause-opening', await must('play_screenshot'));
  for (let i = 0; i < 3; i++) {
    await must('play_step', { frames: 8 });
    positions.push(await windowX());
  }
  await must('play_step', { frames: 30 });
  positions.push(await windowX());
  check(
    'S8 a menu slides in when it opens',
    positions.every((x, i) => i === 0 || x >= positions[i - 1]) && positions[0] < positions.at(-1) - 20,
    positions
  );
  await must('play_input', { events: [{ type: 'click', element: 'resume' }] });
  await must('play_step', { frames: 4 });
  const closing = await shown();
  keep('pause-closing', await must('play_screenshot'));
  await must('play_step', { frames: 40 });
  const closed = await shown();
  check(
    'S9 closed, it gets no input at once, and is gone when its effects are over',
    !closing[PAUSE] &&
      closing[FIELD_HUD].state.text === 'closing' &&
      closed[FIELD_HUD].state.text === 'closed' &&
      closed[FIELD_HUD].pause.enabled,
    [closing[FIELD_HUD].state, closed[FIELD_HUD].state, Object.keys(closing)]
  );
  const logs = await must('play_logs', { level: 'error' });
  check('S10 nothing went wrong while playing', logs.entries.length === 0, logs);
  await must('play_stop', {});
}

/** Uses the window with safe areas and node layers as a person would */
async function sceneWindowChecks() {
  await watchWindows();
  await addMouse();
  await openWindow(FIELD_HUD);
  const result = await evaluate(`
    const m = window.__mouse, dialog = window.__ui, session = dialog._session, view = dialog._view;
    const at = (x, y) => [view._viewport.origin.x + x * view._unit, view._viewport.origin.y + y * view._unit];
    const get = (name) => session.document.find(name);
    view.screen = { width: 844, height: 390, insets: { left: 47, top: 0, right: 47, bottom: 21 } };
    view.fit();
    await window.__frames(20);
    const left = get('move').documentBounds.x;
    const { x, y } = get('state').documentBounds;
    await m.click(...at(x + 100, y + 30));
    await m.drag(at(x + 100, y + 30), at(x + 400, y + 130));
    await window.__frames(5);
    const moved = get('state').documentBounds;
    return {
      left: left - session.document.safeInsets.left,
      inset: session.document.safeInsets.left,
      selected: session.selection.map((e) => e.name),
      dx: moved.x - x,
      offsets: [...get('state').slot.offsets],
      place: moved.x - session.document.safeInsets.left
    };`);
  keep('phone-window', await must('editor_screenshot'));
  check(
    'W1 a phone is shown with its notch, and elements are dragged relative to what is left of it',
    Math.abs(result.left - 20) < 1 &&
      result.inset > 90 &&
      same(result.selected, ['state']) &&
      result.dx > 200 &&
      Math.abs(result.place - result.offsets[0]) < 1,
    result
  );
  check('W2 nothing went wrong', (await editorErrors()).length === 0, await editorErrors());
}

const PAD_HUD = '/assets/ui/pad.zui';
const SLOTS = '/assets/ui/slots.zui';
const STICK_SCRIPT = `import type { UIDocument } from '@zephyr3d/scene';
import { getInput, RuntimeScript, UIText } from '@zephyr3d/scene';

/** Shows what a script gets of the stick, the button and a finger beside them */
export default class Pad extends RuntimeScript<UIDocument> {
  private state!: UIText;
  private jumps = 0;
  private looked = 0;
  onAttached(hud: UIDocument) {
    this.state = hud.get('state', UIText);
  }
  onUpdate() {
    const input = getInput();
    const { x, y } = input.gamepad?.stick('LS') ?? { x: 0, y: 0 };
    this.jumps += input.gamepad?.pressed('A') ? 1 : 0;
    this.looked += input.pointerDelta.x;
    this.state.text = [
      input.lastDevice, x.toFixed(1), y.toFixed(1), this.jumps, Math.round(this.looked), Math.round(input.pinchDelta)
    ].join(' ');
  }
}
`;
const SLOTS_SCRIPT = `import type { UIDocument } from '@zephyr3d/scene';
import { getEngine, RuntimeScript, UIText } from '@zephyr3d/scene';

export default class Bag extends RuntimeScript<UIDocument> {
  private readonly items = ['sword', '', 'bow', '', '', '', '', 'key'];
  onAttached(bag: UIDocument) {
    const { items } = this;
    const show = () => items.forEach((item, i) => (bag.get('item' + i, UIText).text = item));
    items.forEach((_item, i) => {
      const slot = bag.get('slot' + i);
      slot.on('dragstart', (ev) => {
        if (items[i]) {
          ev.data = i;
        } else {
          ev.cancel();
        }
      });
      slot.on('drop', (ev) => {
        [items[ev.data], items[i]] = [items[i], items[ev.data]];
        ev.accept();
      });
      slot.on('dragend', (ev) => {
        if (!ev.accepted && !ev.overUI) {
          bag.get('last', UIText).text = items[i] + ' at ' + Math.round(ev.canvasX) + ' ' + Math.round(ev.canvasY);
          items[i] = '';
        }
        show();
      });
    });
    const trash = getEngine().ui.find('${PAD_HUD}')!.get('trash');
    trash.on('drop', (ev) => {
      items[ev.data] = '';
      ev.accept();
    });
    show();
  }
}
`;

async function touchChecks() {
  await must('script_write_source', { path: '/assets/scripts/pad.ts', content: STICK_SCRIPT });
  const stick = (name, x) => ({
    class: 'VirtualStick',
    name,
    slot: { anchor: 'bottom_left', position: [x, 0], size: [500, 500] }
  });
  const jump = (name, x) => ({
    class: 'Button',
    name,
    properties: { padButton: 'A' },
    slot: { anchor: 'bottom_right', position: [x, -40], size: [160, 160] },
    children: [label(name)]
  });
  const made = await call('ui_create', {
    path: PAD_HUD,
    document: { scripts: ['/assets/scripts/pad.ts'] },
    children: [
      {
        class: 'Text',
        name: 'state',
        properties: { fontSize: 40, text: '-' },
        slot: { anchor: 'top_right', position: [-20, 20], size: [700, 60] }
      },
      {
        class: 'Box',
        name: 'trash',
        properties: { color: '#803030ff', dropTarget: true },
        slot: { anchor: 'top_right', position: [-20, 120], size: [160, 160] }
      },
      {
        class: 'TouchControls',
        name: 'touch',
        slot: { anchor: 'fill' },
        children: [stick('move', 0), jump('jump', -40)]
      }
    ]
  });
  check(
    'U1 a HUD with a stick and a button is made without problems',
    !made.err && made.issues.length === 0,
    made
  );
  const twice = await edit(PAD_HUD, { op: 'add', parent: 'touch', spec: stick('second', 600) });
  const checked = await must('ui_check', { path: PAD_HUD });
  await must('ui_undo', { path: PAD_HUD });
  check(
    'U2 two sticks that do the same are reported',
    !twice.err && checked.issues.some(({ kind }) => kind === 'duplicate_pad'),
    [twice, checked]
  );
  await must('scene_create', { path: '/assets/main.zscn' });
  await must('scene_set_properties', {
    properties: [{ property_name: 'UIFiles', value: [{ properties: { File: PAD_HUD } }] }]
  });
  await must('scene_save', {});
  const settings = await must('project_set_settings', {
    startup_scene: '/assets/main.zscn',
    preferred_rhi: ['webgpu', 'WebGL2'],
    touch_controls: 'never'
  });
  const never = (await must('project_get_settings', {})).settings?.touch_controls;
  await must('project_set_settings', { touch_controls: 'auto' });
  check('U3 the project says when they are shown', never === 'never', [settings, never]);

  const started = await must('play_start', { mode: 'step', timeout_ms: 90000 });
  const step = (frames = 2) => must('play_step', { frames });
  const input = (...events) => must('play_input', { events });
  const hud = async () => (await shown())[PAD_HUD];
  await step(5);
  const before = await hud();
  const hidden = await call('play_input', {
    events: [{ type: 'set_value', element: 'move', value: [0, 1] }]
  });
  await input({ type: 'click', finger: 1, x: 640, y: 60 });
  await step();
  const touched = await hud();
  check(
    'U4 they are there once the screen is touched',
    (started.errors ?? []).length === 0 &&
      before.move.shown === false &&
      /finger/.test(hidden.err) &&
      touched.move.shown &&
      touched.jump.shown &&
      touched.state.text.startsWith('touch '),
    [started, before, hidden, touched]
  );
  await input(
    { type: 'set_value', element: 'move', value: [0.6, 0.8] },
    { type: 'pointer_down', finger: 2, element: 'jump' }
  );
  await step();
  await input({ type: 'pointer_down', finger: 3, x: 640, y: 300 });
  await input({ type: 'pointer_move', finger: 3, x: 700, y: 300 });
  await step();
  const held = await hud();
  keep('touch', await must('play_screenshot'));
  await input(
    { type: 'pointer_up', finger: 3 },
    { type: 'pointer_up', finger: 2 },
    { type: 'set_value', element: 'move', value: [0, 0] }
  );
  await step();
  const released = await hud();
  check(
    'U5 a script reads the stick and the button as a gamepad, and a finger beside them looks around',
    held.state.text === 'touch 0.6 0.8 1 60 0' &&
      Math.abs(held.move.value[0] - 0.6) < 0.02 &&
      released.state.text === 'touch 0.0 0.0 1 60 0',
    [held, released]
  );
  await input(
    { type: 'pointer_down', finger: 1, x: 600, y: 300 },
    { type: 'pointer_down', finger: 2, x: 700, y: 300 }
  );
  await input(
    { type: 'pointer_move', finger: 1, x: 580, y: 300 },
    { type: 'pointer_move', finger: 2, x: 720, y: 300 }
  );
  await step(1);
  const pinched = await hud();
  await input(
    { type: 'pointer_up', finger: 1 },
    { type: 'pointer_up', finger: 2 },
    { type: 'key_tap', code: 'KeyW' }
  );
  await step();
  const typed = await hud();
  const logs = await must('play_logs', { level: 'warning' });
  await must('play_stop', {});
  check(
    'U6 two fingers pinch, and a key hides them again',
    pinched.state.text.endsWith(' 40') &&
      typed.move.shown === false &&
      typed.state.text.startsWith('keyboardMouse'),
    [pinched.state, typed]
  );
  check('U7 nothing went wrong', logs.entries.length === 0, logs);
}

async function dragChecks() {
  await must('script_write_source', { path: '/assets/scripts/slots.ts', content: SLOTS_SCRIPT });
  const made = await call('ui_create', {
    path: SLOTS,
    document: { scripts: ['/assets/scripts/slots.ts'] },
    children: [
      {
        class: 'ScrollView',
        name: 'list',
        slot: { position: [40, 40], size: [420, 400] },
        children: Array.from({ length: 8 }, (_, i) => ({
          class: 'Box',
          name: `slot${i}`,
          properties: { color: '#30507aff', height: 120, draggable: true, dropTarget: true },
          slot: { padding: [0, 0, 0, 10], hAlign: 'fill' },
          children: [{ ...label('item'), name: `item${i}` }]
        }))
      },
      {
        class: 'Text',
        name: 'last',
        properties: { fontSize: 30, text: '-' },
        slot: { anchor: 'top_left', position: [40, 480], size: [420, 50] }
      }
    ]
  });
  const tree = await elements(SLOTS);
  check(
    'V1 elements to drag are made without problems',
    !made.err && made.issues.length === 0 && tree.slot0.properties?.draggable === true,
    [made, tree.slot0]
  );
  await must('scene_set_properties', {
    properties: [
      {
        property_name: 'UIFiles',
        value: [{ properties: { File: PAD_HUD } }, { class: 'SceneUIFile', properties: { File: SLOTS } }]
      }
    ]
  });
  await must('scene_save', {});
  await must('play_start', { mode: 'step', timeout_ms: 90000 });
  const step = (args = { frames: 2 }) => must('play_step', args);
  const input = (...events) => must('play_input', { events });
  const bag = async () => (await shown())[SLOTS];
  const items = async () => {
    const all = await bag();
    return Array.from({ length: 8 }, (_, i) => all[`item${i}`].text ?? '').join();
  };
  const drag = async () => (await must('play_query', { ui: true })).ui_drag;
  await step({ frames: 5 });
  await input({ type: 'pointer_down', element: 'slot0' }, { type: 'pointer_move', element: 'slot1' });
  await step();
  const over = await drag();
  const [x, y, width, height] = (await bag()).slot1.rect;
  keep('drag', await must('play_screenshot'));
  await input({ type: 'pointer_up', element: 'slot1' });
  await step();
  const swapped = await items();
  check(
    'V2 the mouse drags an item to another slot',
    same(over, { source: 'slot0', target: 'slot1', over_ui: true }) &&
      swapped === ',sword,bow,,,,,key' &&
      (await drag()) === undefined,
    [over, swapped]
  );
  await input({ type: 'pointer_down', element: 'slot1' }, { type: 'pointer_move', element: 'slot2' });
  await input({ type: 'key_tap', code: 'Escape' });
  await input({ type: 'pointer_up', element: 'slot2' });
  await step();
  const cancelled = await items();
  await input({ type: 'pointer_down', element: 'slot0' }, { type: 'pointer_move', element: 'slot2' });
  const empty = await drag();
  await input({ type: 'pointer_up', element: 'slot2' });
  check('V3 Escape and an empty slot leave all as it is', cancelled === swapped && empty === undefined, [
    cancelled,
    empty
  ]);
  const point = { x: x + width / 2, y: y + height / 2 };
  await input({ type: 'pointer_down', finger: 1, ...point });
  for (const distance of [20, 60]) {
    await input({ type: 'pointer_move', finger: 1, x: point.x, y: point.y - distance });
  }
  const scrolled = await drag();
  await step();
  const [, movedY] = (await bag()).slot1.rect;
  await input({ type: 'pointer_up', finger: 1 });
  await step({ seconds: 2 });
  await input({ type: 'pointer_down', finger: 1, element: 'slot1' });
  await step({ seconds: 0.6 });
  const rested = await drag();
  await input({ type: 'pointer_move', finger: 1, element: 'slot2' }, { type: 'pointer_up', finger: 1 });
  await step();
  const afterFinger = await items();
  check(
    'V4 a finger scrolls the list, and drags after it rested',
    scrolled === undefined &&
      movedY < y - 20 &&
      rested?.source === 'slot1' &&
      afterFinger === ',bow,sword,,,,,key',
    [scrolled, y, movedY, rested, afterFinger]
  );
  await input({ type: 'pointer_down', element: 'slot2' }, { type: 'pointer_move', element: 'trash' });
  const trash = await drag();
  await input({ type: 'pointer_up', element: 'trash' });
  await step();
  const thrown = await items();
  await input({ type: 'pointer_down', element: 'slot1' }, { type: 'pointer_move', x: 700, y: 400 });
  const scene = await drag();
  await input({ type: 'pointer_up', x: 700, y: 400 });
  await step();
  const { last } = await bag();
  const logs = await must('play_logs', { level: 'warning' });
  await must('play_stop', {});
  check(
    'V5 to another interface, and into the scene',
    trash?.target === 'trash' &&
      thrown === ',bow,,,,,,key' &&
      same(scene, { source: 'slot1', target: null, over_ui: false }) &&
      last.text === 'bow at 700 400',
    [trash, thrown, scene, last]
  );
  check('V6 nothing went wrong', logs.entries.length === 0, logs);
}

const WARE = '/assets/ui/ware.zui';
const SHOP = '/assets/ui/shop.zui';
const SHOP_SCRIPT = `import type { UIDocument } from '@zephyr3d/scene';
import { getEngine, RuntimeScript } from '@zephyr3d/scene';

class Ware {
  owned = 0;
  constructor(readonly shop: Shop, public name: string, public price: number) {}
  get canBuy() {
    return this.shop.gold >= this.price;
  }
}

class Shop {
  gold = 1250;
  volume = 0.5;
  muted = false;
  wares = [new Ware(this, 'Sword', 1000), new Ware(this, 'Bow', 400), new Ware(this, 'Key', 100)];
}

export default class ShopWindow extends RuntimeScript<UIDocument> {
  onAttached(menu: UIDocument) {
    const shop = new Shop();
    menu.data = shop;
    menu.get('wares').on('click', (ev) => {
      const ware: Ware = ev.target.item;
      shop.gold -= ware.price;
      ware.owned++;
    });
    menu.get('sort').on('click', () => void shop.wares.reverse());
    menu.get('more').on('click', () => void shop.wares.push(new Ware(shop, 'Shield', 50)));
    menu.get('less').on('click', () => void shop.wares.splice(0, 2));
  }
}
`;
const SHOP_DATA = {
  gold: 987654,
  volume: 0.25,
  muted: true,
  wares: [
    { name: 'Lamp', price: 5, owned: 1, canBuy: true },
    { name: 'Rope', price: 12, owned: 7, canBuy: false }
  ]
};

async function dataChecks() {
  await must('script_write_source', { path: '/assets/scripts/shop.ts', content: SHOP_SCRIPT });
  const text = (name, x, source) => ({
    class: 'Text',
    name,
    properties: { text: 'Sample', fontSize: 28 },
    bindings: { text: source },
    slot: { anchor: 'left', position: [x, 0], size: [200, 40] }
  });
  const ware = await call('ui_create', {
    path: WARE,
    document: { designWidth: 800, designHeight: 80 },
    children: [
      { class: 'Box', properties: { color: '#30507aff', cornerRadius: 8 }, slot: { anchor: 'fill' } },
      text('name', 20, '{$index}. {name}'),
      text('price', 240, '{price} of {$root.gold}'),
      text('owned', 460, '{owned, plural, =0 {none} one {# piece} other {# pieces}}'),
      {
        class: 'Button',
        name: 'buy',
        bindings: { enabled: '{canBuy}' },
        slot: { anchor: 'right', position: [-10, 0], size: [120, 60] },
        children: [label('Buy', 28)]
      }
    ]
  });
  const small = (name, i) => ({
    class: 'Button',
    name,
    slot: { anchor: 'top_right', position: [-40, 40 + i * 100], size: [200, 80] },
    children: [label(name)]
  });
  const made = await call('ui_create', {
    path: SHOP,
    document: { modal: true, scripts: ['/assets/scripts/shop.ts'] },
    children: [
      {
        class: 'Text',
        name: 'gold',
        properties: { text: 'Gold: 100', fontSize: 40 },
        bindings: { text: 'Gold: {gold}' },
        slot: { position: [40, 40], size: [400, 60] }
      },
      {
        class: 'ScrollView',
        name: 'wares',
        properties: { itemSource: WARE, spacing: 10 },
        bindings: { items: '{wares}' },
        slot: { position: [40, 120], size: [820, 400] }
      },
      {
        class: 'Slider',
        name: 'volume',
        bindings: { value: { source: '{volume}', twoWay: true }, enabled: '{!muted}' },
        slot: { position: [40, 600], size: [400, 60] }
      },
      {
        class: 'Text',
        name: 'percent',
        properties: { text: '100%', fontSize: 32 },
        bindings: { text: '{volume, number, percent}', visible: '{!muted}' },
        slot: { position: [480, 600], size: [160, 50] }
      },
      {
        class: 'Toggle',
        name: 'mute',
        properties: { kind: 'switch' },
        bindings: { value: { source: '{muted}', twoWay: true } },
        slot: { position: [40, 700], size: [100, 50] }
      },
      small('sort', 0),
      small('more', 1),
      small('less', 2)
    ]
  });
  const tree = await elements(SHOP);
  check(
    'D1 interfaces with bindings and a list are made without problems',
    !ware.err &&
      !made.err &&
      ware.issues.length === 0 &&
      made.issues.length === 0 &&
      made.element_count === 12 &&
      same(tree.volume.bindings, { value: { source: '{volume}', twoWay: true }, enabled: '{!muted}' }) &&
      tree.wares.children === undefined,
    [ware, made, tree]
  );
  const refused = [
    await edit(SHOP, { op: 'set', element: 'gold', bindings: { text: 'Gold' } }),
    await edit(SHOP, { op: 'set', element: 'gold', bindings: { txt: '{gold}' } })
  ];
  const changed = await edit(SHOP, {
    op: 'set',
    element: 'gold',
    bindings: { text: '{gold}', opacity: '{x}' }
  });
  const both = (await elements(SHOP)).gold.bindings;
  await edit(SHOP, { op: 'set', element: 'gold', bindings: { opacity: null } });
  const one = (await elements(SHOP)).gold.bindings;
  await must('ui_undo', { path: SHOP, steps: 2 });
  check(
    'D2 they are changed like properties, and mistakes are told',
    /no name in braces/.test(refused[0].err) &&
      /no property 'txt'/.test(refused[1].err) &&
      !changed.err &&
      same(both, { text: '{gold}', opacity: '{x}' }) &&
      same(one, { text: '{gold}' }) &&
      (await elements(SHOP)).gold.bindings.text === 'Gold: {gold}',
    [refused, changed, both, one]
  );
  const before = diskText(SHOP);
  const plain = keep('shop', await must('ui_screenshot', { path: SHOP }));
  const filled = keep('shop-data', await must('ui_screenshot', { path: SHOP, data: SHOP_DATA }));
  const again = await must('ui_screenshot', { path: SHOP });
  const { unsaved_changes: unsaved } = await must('ui_get_tree', { path: SHOP });
  // The third of the empty entries
  const third = [plain, filled].map((picture) =>
    pixelOf(picture, (40 + 700) / 1.5 - 60, (120 + 180 + 20) / 1.5)
  );
  check(
    'D3 a picture shows sample data, which are not saved',
    plain !== filled &&
      plain === again.image &&
      !near(third[0], third[1]) &&
      !unsaved &&
      diskText(SHOP) === before,
    [third, unsaved]
  );
  const fine = await must('ui_check', { path: SHOP, data: SHOP_DATA });
  const { gold: _gold, ...rest } = SHOP_DATA;
  const found = await must('ui_check', {
    path: SHOP,
    data: { ...rest, wares: [{ ...SHOP_DATA.wares[0], name: 'A lamp that shines day and night' }] }
  });
  check(
    'D4 the check finds names the data do not have, and what does not fit',
    fine.ok &&
      found.issues.some(({ kind, name }) => kind === 'bad_binding' && name === 'gold') &&
      found.issues.some(
        ({ kind, name, message }) => kind === 'overflow' && name === 'wares' && /'name'/.test(message)
      ),
    [fine, found]
  );
}

async function dataPlayChecks() {
  await edit(SHOP, {
    op: 'add',
    spec: {
      class: 'Text',
      name: 'slip',
      bindings: { text: '{glod}' },
      slot: { anchor: 'bottom_right', size: [100, 40] }
    }
  });
  await must('scene_create', { path: '/assets/main.zscn' });
  await must('scene_set_properties', {
    properties: [{ property_name: 'UIFiles', value: [{ properties: { File: SHOP } }] }]
  });
  await must('scene_save', {});
  await must('project_set_settings', {
    startup_scene: '/assets/main.zscn',
    preferred_rhi: ['webgpu', 'WebGL2']
  });
  await must('play_start', { mode: 'step', timeout_ms: 90000 });
  const step = (frames = 3) => must('play_step', { frames });
  const input = (...events) => must('play_input', { events });
  const query = async (...names) => {
    const { ui, ui_missing: missing } = await must('play_query', { ui: names });
    const all = ui.flatMap(({ elements }) => elements);
    return missing ? { missing } : all;
  };
  const texts = async (...names) => (await query(...names)).map?.(({ text }) => text) ?? 'missing';
  const row = (i) => texts(`wares[${i}]/name`, `wares[${i}]/price`, `wares[${i}]/owned`);
  await step(10);
  keep('shop-play', await must('play_screenshot'));
  const start = [await texts('gold', 'percent'), await row(0), await row(2)];
  const [gold] = await query('gold');
  const [slip] = await query('slip');
  const [buy] = await query('wares[1]/buy');
  check(
    'D5 the game shows its data, and an entry for each item',
    same(start, [
      ['Gold: 1,250', '50%'],
      ['0. Sword', '1,000 of 1,250', 'none'],
      ['2. Key', '100 of 1,250', 'none']
    ]) &&
      same(gold.bindings, [{ property: 'text', source: 'Gold: {gold}', values: { gold: 1250 } }]) &&
      /no 'glod', there are gold/.test(slip.bindings[0].error) &&
      buy.instance === 'wares[1]' &&
      buy.enabled,
    [start, gold, slip, buy]
  );
  await input({ type: 'click', element: 'wares[0]/buy' });
  await step();
  const poor = await query('wares[0]/buy', 'wares[1]/buy', 'wares[2]/buy');
  await input({ type: 'click', element: 'wares[2]/buy' });
  await step();
  await input({ type: 'click', element: 'wares[2]/buy' });
  await step();
  const bought = [await texts('gold'), await row(0), await row(2)];
  check(
    'D6 buying changes the data, which is all it takes',
    same(
      poor.map(({ enabled }) => enabled),
      [false, false, true]
    ) &&
      same(bought, [
        ['Gold: 50'],
        ['0. Sword', '1,000 of 50', '1 piece'],
        ['2. Key', '100 of 50', '2 pieces']
      ]),
    [poor, bought]
  );
  const click = async (name) => {
    await input({ type: 'click', element: name });
    await step(5);
  };
  await click('sort');
  const sorted = await row(0);
  await click('more');
  const more = await row(3);
  await click('less');
  const less = [await row(0), await row(1), await row(2)];
  check(
    'D7 the list follows when its items change their order, come and go',
    same(sorted, ['0. Key', '100 of 50', '2 pieces']) &&
      same(more, ['3. Shield', '50 of 50', 'none']) &&
      same(less, [['0. Sword', '1,000 of 50', '1 piece'], ['1. Shield', '50 of 50', 'none'], 'missing']),
    [sorted, more, less]
  );
  await input({ type: 'set_value', element: 'volume', value: 0.8 });
  await step();
  const louder = await texts('percent');
  await input({ type: 'set_value', element: 'mute', value: true });
  await step();
  const [percent, volume] = await query('percent', 'volume').then((all) =>
    ['percent', 'volume'].map((name) => all.find((e) => e.name === name))
  );
  check(
    'D8 what the player sets goes into the data',
    same(louder, ['80%']) && percent.shown === false && volume.enabled === false && volume.value === 0.8,
    [louder, percent, volume]
  );
  const { entries } = await must('play_logs', { level: 'warning' });
  await must('play_stop', {});
  check(
    'D9 a slip is told once, and nothing else went wrong',
    entries.length === 1 &&
      entries[0].count === 1 &&
      /shop\.zui: 'slip' has text bound to '\{glod\}'/.test(entries[0].message),
    entries
  );
  await must('ui_undo', { path: SHOP });
}

async function dataWindowChecks() {
  await watchWindows();
  await addMouse();
  const opened = await openWindow(SHOP);
  const act = (script) =>
    evaluate(`
      const m = window.__mouse, dialog = window.__ui, session = dialog._session, view = dialog._view;
      const at = (x, y) => [view._viewport.origin.x + x * view._unit, view._viewport.origin.y + y * view._unit];
      const get = (name) => session.document.find(name);
      const state = () => ({
        selected: session.selection.map((e) => e.name),
        steps: session.history.filter((s) => s.done).map((s) => s.desc)
      });
      return (await (async () => { ${script} })()) ?? true;`);
  const clicked = await act(`
    session.select([]);
    await m.click(...at(300, 160));
    return { ...state(), entries: get('wares').entries.length };`);
  keep('shop-window', await must('editor_screenshot'));
  check(
    'E1 the window shows empty entries, and a click on one selects the list',
    opened === SHOP && same(clicked.selected, ['wares']) && clicked.entries === 3,
    [opened, clicked]
  );
  await act(`
    session.select([get('gold')]);
    const { bindings } = get('gold');
    get('gold').bindings = [...bindings, { property: 'opacity', source: '{alpha' }];
    await window.__frames(10);`);
  keep('shop-bindings', await must('editor_screenshot'));
  // The button beside the title of the panel, found by where the pointer gets its hint
  const panel = await act(`
    get('gold').bindings = [get('gold').bindings[0]];
    session.select([get('volume')]);
    await window.__frames(5);
    const calls = [], view = dialog._bindingView, { button } = view;
    view.button = (glyph, tooltip) => {
      const wanted = calls.length === 0 && glyph === 'plus';
      calls.push(glyph);
      return button.call(view, glyph, tooltip) || wanted;
    };
    while (!calls.length) {
      await window.__frames(1);
    }
    delete view.button;
    dialog.commitPending();
    await window.__frames(5);
    const { bindings } = get('volume');
    return { calls, bindings: bindings.map(({ property, source }) => [property, source]), ...state() };`);
  keep('shop-binding-added', await must('editor_screenshot'));
  check(
    'E2 the panel of the bindings shows them and adds one for a property that has none',
    panel.calls.length >= 1 &&
      same(panel.bindings, [
        ['value', '{volume}'],
        ['enabled', '{!muted}'],
        ['visible', '']
      ]) &&
      panel.steps.at(-1) === 'Add Binding',
    panel
  );
  await act(`await session.undo();`);
  const edited = await act(`
    const gold = get('gold');
    session.select([gold]);
    const [binding] = gold.bindings;
    binding.source = 'You have {gold}';
    dialog.changed('Change Source', true);
    dialog.commitPending();
    await window.__frames(5);
    return { text: gold.text, ...state() };`);
  const undone = await act(`
    await session.undo();
    return { source: get('gold').bindings[0].source, ...state() };`);
  check(
    'E3 a binding is edited and undone like a property, and the sample text stays',
    edited.text === 'Gold: 100' &&
      edited.steps.at(-1) === 'Change Source' &&
      undone.source === 'Gold: {gold}' &&
      undone.steps.length === edited.steps.length - 1,
    [edited, undone]
  );
  check('E4 without errors', (await editorErrors()).length === 0, await editorErrors());
}

const TITLE = '/assets/ui/title.zui';
const TITLE_SCRIPT = `import type { UIDocument } from '@zephyr3d/scene';
import { getEngine, RuntimeScript, UIButton, UIText } from '@zephyr3d/scene';

export default class Title extends RuntimeScript<UIDocument> {
  onAttached(document: UIDocument) {
    const { locale } = getEngine();
    const player = { coins: 1 };
    document.data = { player, itemKey: 'item.sword' };
    const note = document.get('note', UIText);
    const show = () => (note.text = locale.text('note', { language: locale.current.name }));
    locale.on('change', show);
    show();
    document.get('next', UIButton).on('click', () => {
      const names = locale.languages.map(({ language }) => language);
      void locale.setLanguage(names[(names.indexOf(locale.language) + 1) % names.length], true);
      player.coins += 1000;
    });
  }
}
`;
const languageEdit = (...edits) => call('language_edit', { edits });

/** Texts in several languages through tools */
async function languageChecks() {
  const none = await must('language_get', {});
  const made = await languageEdit(
    { op: 'language', language: 'en', name: 'English' },
    { op: 'language', language: 'zh-cn', name: '\u7b80\u4f53\u4e2d\u6587' },
    { op: 'language', language: 'de', name: 'Deutsch' },
    {
      op: 'set',
      texts: {
        'title.start': { en: 'Start', 'zh-CN': '\u5f00\u59cb', de: 'Das Spiel beginnen' },
        'title.coins': {
          en: '{player.coins, plural, one {# coin} other {# coins}}',
          'zh-CN': '{player.coins} \u679a\u91d1\u5e01',
          de: '{player.coins, plural, one {# M\u00fcnze} other {# M\u00fcnzen}}'
        },
        'item.sword': { en: 'Sword', 'zh-CN': '\u5251', de: 'Schwert' },
        note: { en: 'This is {language}', de: '{sprache}' },
        next: { en: 'Next', 'zh-CN': '\u4e0b\u4e00\u4e2a', de: 'Weiter' }
      }
    }
  );
  const settings = await must('project_get_settings', {});
  const files = ['en', 'zh-CN', 'de'].map((name) => `/assets/languages/${name}.zlang`);
  check(
    'L1 languages with their texts are made, each in a file of the project',
    none.languages.length === 0 &&
      !made.err &&
      made.saved &&
      made.text_count === 5 &&
      same(
        made.languages.map(({ language, untranslated, default: first }) => [language, untranslated, first]),
        [
          ['en', 0, true],
          ['zh-CN', 1, false],
          ['de', 0, false]
        ]
      ) &&
      same(settings.settings.languages, files) &&
      JSON.parse(diskText(files[2])).texts.next === 'Weiter',
    [none, made, settings]
  );
  const before = files.map(diskText);
  const refused = [
    await languageEdit({ op: 'set', texts: { a: { en: 'A' } } }, { op: 'set', texts: { a: { fr: 'A' } } }),
    await languageEdit({ op: 'rename', key: 'next', to: 'note' }),
    await languageEdit({ op: 'language', language: 'en_US' }),
    await languageEdit({ op: 'remove', keys: ['nothing'] })
  ];
  check(
    'L2 mistakes are told, and then nothing is changed',
    /Edit 2 of 2: .*language 'fr'/.test(refused[0].err) &&
      /There is a text 'note' already/.test(refused[1].err) &&
      /'en_US' is not the name of a language/.test(refused[2].err) &&
      /no text 'nothing'/.test(refused[3].err) &&
      same(before, files.map(diskText)) &&
      (await must('language_get', { keys: ['a'] })).missing?.[0] === 'a',
    refused
  );
  const { info } = await must('asset_info', { path: files[1] });
  const missing = await must('language_get', { untranslated: 'zh-CN' });
  const found = await must('language_get', { query: 'schwert' });
  check(
    'L3 texts are found by what is in them, or as missing in a language, with what is wrong',
    same(
      missing.texts.map(({ key }) => key),
      ['note']
    ) &&
      same(found.texts[0]?.texts?.de, 'Schwert') &&
      missing.issues.length === 1 &&
      missing.issues[0].key === 'note' &&
      /does not have \{language\}/.test(missing.issues[0].message) &&
      same([info.language, info.text_count, info.untranslated], ['zh-CN', 4, 1]),
    [missing, found, info]
  );
  await must('script_write_source', { path: '/assets/scripts/title.ts', content: TITLE_SCRIPT });
  const text = (name, y, properties, bindings) => ({
    class: 'Text',
    name,
    properties: { fontSize: 40, overflow: 'ellipsis', wrap: false, ...properties },
    ...(bindings ? { bindings } : {}),
    slot: { position: [100, y], size: [500, 60] }
  });
  const title = await call('ui_create', {
    path: TITLE,
    document: { scripts: ['/assets/scripts/title.ts'] },
    children: [
      text('coins', 100, { textKey: 'title.coins' }),
      text('item', 200, {}, { textKey: '{itemKey}' }),
      text('note', 300, { text: 'Note' }),
      {
        class: 'Button',
        name: 'next',
        slot: { position: [100, 400], size: [260, 80] },
        children: [{ ...label(''), properties: { textKey: 'next', fontSize: 34 } }]
      },
      { ...text('start', 500, { textKey: 'title.start' }), slot: { position: [100, 500], size: [220, 60] } }
    ]
  });
  const pictures = {};
  for (const language of ['en', 'de', 'zh-CN']) {
    pictures[language] = keep(`title-${language}`, await must('ui_screenshot', { path: TITLE, language }));
  }
  const usual = await must('ui_screenshot', { path: TITLE });
  const unknown = await call('ui_screenshot', { path: TITLE, language: 'fr' });
  check(
    'L4 an interface is shown in each language, and in the default one unless told',
    !title.err &&
      new Set(Object.values(pictures)).size === 3 &&
      usual.image === pictures.en &&
      /it has en, zh-CN, de/.test(unknown.err),
    [title, unknown]
  );
  await edit(TITLE, { op: 'set', element: 'note', properties: { textKey: 'title.gone' } });
  const checked = await must('ui_check', { path: TITLE, sizes: [[1920, 1080]] });
  const kinds = checked.issues.map(({ kind, name, languages }) =>
    [kind, name, ...(languages ?? [])].join(' ')
  );
  const english = await must('ui_check', { path: TITLE, sizes: [[1920, 1080]], languages: ['en'] });
  await must('ui_undo', { path: TITLE });
  await languageEdit({ op: 'set', texts: { next: { de: null } } });
  const lost = await must('ui_check', { path: TITLE, sizes: [[1920, 1080]] });
  await must('ui_undo', { path: 'languages' });
  check(
    'L5 the check looks at it in all languages: what does not fit, is not there or not translated',
    same(checked.languages, ['en', 'zh-CN', 'de']) &&
      kinds.includes('truncated start de') &&
      kinds.includes('missing_text note') &&
      english.issues.length === 1 &&
      lost.issues.some(
        ({ kind, message }) =>
          kind === 'untranslated' &&
          /^The interface shows a text that is not translated to de: next/.test(message)
      ),
    [checked, english, lost]
  );
  const renamed = await languageEdit(
    { op: 'rename', key: 'title.start', to: 'title.play' },
    { op: 'rename', key: 'note', to: 'title.note' }
  );
  const key = (await elements(TITLE)).start.properties.textKey;
  const back = await must('ui_undo', { path: 'languages' });
  check(
    'L6 a new key goes into the interfaces, and scripts that have the old one are told',
    renamed.saved &&
      same(renamed.rewritten, [TITLE]) &&
      same(renamed.scripts_with_old_keys, ['/assets/scripts/title.ts']) &&
      key === 'title.play' &&
      back.saved &&
      (await elements(TITLE)).start.properties.textKey === 'title.start',
    [renamed, key, back]
  );
  await must('asset_move', { moves: [{ from: files[2], to: '/assets/text/german.zlang' }] });
  await must('asset_sync_references', {});
  const moved = await must('project_get_settings', {});
  await languageEdit({ op: 'language', language: 'fr' }, { op: 'language', language: 'ja', default: true });
  const french = '/assets/languages/fr.zlang';
  const kept = await call('asset_delete', { paths: [french] });
  await must('asset_delete', { paths: [french], force: true });
  const rest = await must('language_get', {});
  await languageEdit({ op: 'remove_language', language: 'ja' });
  const end = await must('language_get', {});
  check(
    'L7 the project follows files that are moved or deleted, and languages that are taken out',
    moved.settings.languages[2] === '/assets/text/german.zlang' &&
      /still use/.test(kept.err) &&
      same(
        rest.languages.map(({ language }) => language),
        ['ja', 'en', 'zh-CN', 'de']
      ) &&
      same(
        end.languages.map(({ file }) => file),
        [files[0], files[1], '/assets/text/german.zlang']
      ) &&
      onDisk('/assets/languages/ja.zlang'),
    [moved, kept, rest, end]
  );
}

async function languagePlayChecks() {
  await must('scene_create', { path: '/assets/main.zscn' });
  await must('scene_set_properties', {
    properties: [{ property_name: 'UIFiles', value: [{ properties: { File: TITLE } }] }]
  });
  await must('scene_save', {});
  await must('project_set_settings', {
    startup_scene: '/assets/main.zscn',
    preferred_rhi: ['webgpu', 'WebGL2']
  });
  const unknown = await call('play_start', { mode: 'step', language: 'fr' });
  await must('play_start', { mode: 'step', language: 'de-AT', timeout_ms: 90000 });
  const step = (frames = 3) => must('play_step', { frames });
  const query = async () => {
    const { ui, ui_language: language } = await must('play_query', { ui: true });
    const texts = Object.fromEntries(
      ui.flatMap(({ elements }) => elements).map(({ name, text }) => [name, text])
    );
    return [language, texts.coins, texts.item, texts.note ?? '', texts.next];
  };
  await step(10);
  const german = await query();
  await must('play_input', { events: [{ type: 'click', element: 'next' }] });
  await step(5);
  const english = await query();
  await must('play_input', { events: [{ type: 'click', element: 'next' }] });
  await step(5);
  const chinese = await query();
  keep('title-play', await must('play_screenshot'));
  const { ui } = await must('play_query', { ui: ['coins'] });
  check(
    'L8 the game starts in a language and changes to another one, texts with values too',
    /no language like 'fr', it has en, zh-CN, de/.test(unknown.err) &&
      same(german, ['de', '1 M\u00fcnze', 'Schwert', '', 'Weiter']) &&
      same(english, ['en', '1,001 coins', 'Sword', 'This is English', 'Next']) &&
      same(chinese, [
        'zh-CN',
        '2,001 \u679a\u91d1\u5e01',
        '\u5251',
        'This is \u7b80\u4f53\u4e2d\u6587',
        '\u4e0b\u4e00\u4e2a'
      ]) &&
      ui[0].elements[0].text_key === 'title.coins',
    [unknown, german, english, chinese, ui]
  );
  const logs = await must('play_logs', { level: 'warning' });
  await must('play_stop', {});
  const starts = [];
  for (const language of [undefined, 'en']) {
    await must('play_start', { mode: 'step', timeout_ms: 90000, ...(language ? { language } : {}) });
    await step(5);
    starts.push((await query())[0]);
    await must('play_stop', {});
  }
  check(
    'L9 without warnings, and the next time in the language that was chosen, unless told otherwise',
    logs.entries.length === 0 && same(starts, ['zh-CN', 'en']),
    [logs, starts]
  );
  const built = await call('project_build', { check_timeout_ms: 90000, timeout_ms: 240000 });
  const dist = built.dist_path ?? '';
  const index = fs.existsSync(path.join(dist, 'index.js'))
    ? fs.readFileSync(path.join(dist, 'index.js'), 'utf8')
    : '';
  check(
    'L10 the built game knows its languages and has their files',
    !built.err &&
      built.check?.ok === true &&
      (built.check?.missing_files ?? []).length === 0 &&
      index.includes('/assets/text/german.zlang') &&
      fs.existsSync(path.join(dist, 'assets', 'text', 'german.zlang')),
    built
  );
}

/** Uses the window of the languages, and that of an interface beside it */
async function languageWindowChecks() {
  await watchWindows();
  await addMouse();
  const opened = await openWindow(TITLE);
  const act = (script) =>
    evaluate(`
      const ui = window.__ui, dialog = window.__languages, session = dialog?._session;
      const get = (name) => ui._session.document.find(name);
      const run = async (task) => { const result = await task; await window.__frames(8); return result; };
      return (await (async () => { ${script} })()) ?? true;`);
  await evaluate(`
    controller.view.editLanguages(undefined, 'title.start');
    for (let i = 0; i < 100 && !window.__languages; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await window.__frames(10);
    return true;`);
  const row = await act(`return { key: dialog.row?.key, rows: dialog.getRows().length };`);
  keep('languages-window', await must('editor_screenshot'));
  check(
    'W1 the window shows all texts, with the one it was opened for selected',
    opened === TITLE && same(row, { key: 'title.start', rows: 5 }) && (await editorErrors()).length === 0,
    [opened, row, await editorErrors()]
  );
  const typed = await act(`
    const { row } = dialog;
    row.texts.en = 'Play now';
    dialog.changed('Change title.start', true);
    dialog.commitPending();
    await run(session.commit(''));
    return { shown: get('start').text, dirty: session.dirty };`);
  const kept = await languageEdit({ op: 'set', texts: { more: { en: 'More' } } });
  const undone = await act(`
    await run(session.undo());
    await run(session.undo());
    return { shown: get('start').text, dirty: session.dirty, more: !!session.findRow('more') };`);
  check(
    'W2 interfaces show a text while it is changed, which no tool saves, and it can be undone',
    same(typed, { shown: 'Play now', dirty: true }) &&
      kept.saved === false &&
      same(undone, { shown: 'Start', dirty: false, more: false }),
    [typed, kept, undone]
  );
  const filtered = await act(`
    const list = () => dialog.getRows().map(({ key }) => key);
    // The box is clicked while a text is selected that all languages have
    const toggle = async () => { await window.__mouse.click(435, 90); await window.__frames(4); };
    const { row } = dialog;
    await toggle();
    const missing = [row.key, ...list()];
    session.select(session.findRow('note').id);
    await run(session.edit('Translate', 'user', () => {
      session.findRow('note').texts['zh-CN'] = 'This is {language}';
    }));
    const edited = list();
    session.select('');
    const left = list();
    await run(session.undo());
    const undone = list();
    await toggle();
    const all = list().length;
    dialog._filter[0] = 'coin';
    dialog.filterChanged();
    const found = list();
    dialog._filter[0] = '';
    dialog.filterChanged();
    dialog.showLanguage('de');
    await window.__frames(8);
    return { missing, edited, left, undone, all, found };`);
  keep('languages-window-language', await must('editor_screenshot'));
  check(
    'W3 the list shows what is not translated, where a text stays until another one is selected, or has something in it',
    same(filtered, {
      missing: ['title.start', 'note'],
      edited: ['note'],
      left: [],
      undone: ['note'],
      all: 5,
      found: ['title.coins']
    }),
    filtered
  );
  const moved = await act(`
    dialog.close(null);
    await window.__frames(4);
    ui._session.select([get('note')]);
    // The popup opens there
    await window.__mouse.move(300, 200);
    await run(ui.askTextKey(get('note')));
    const suggested = ui._textKey?.[0];
    await window.__frames(4);
    return { suggested };`);
  keep('languages-window-move', await must('editor_screenshot'));
  Object.assign(
    moved,
    await act(`
      await window.__mouse.click(300 + 292, 200 + 34);
      await window.__frames(20);
      return { key: get('note').textKey, open: !!ui._textKey };`)
  );
  const [entry] = (await must('language_get', { keys: ['title.note'] })).texts;
  check(
    'W4 a text of an interface moves into the languages, with a key made of its names',
    moved.suggested === 'title.note' &&
      moved.key === 'title.note' &&
      !moved.open &&
      same(entry?.texts, { en: 'Note' }) &&
      (await editorErrors()).length === 0,
    [moved, entry, await editorErrors()]
  );
  // The menu beside the size of the screen
  await act(`
    await window.__mouse.click(232, 67);
    await window.__frames(4);`);
  keep('languages-window-menu', await must('editor_screenshot'));
  await act(`
    await window.__mouse.click(232 + 40, 67 + 50);
    await window.__frames(20);`);
  keep('languages-window-german', await must('editor_screenshot'));
  const german = await act(`return get('start').text;`);
  check('W5 the interface is shown in another language', german === 'Das Spiel beginnen', german);
}

const RUN = {
  tools: [toolChecks, playChecks],
  controls: [controlChecks],
  atlas: [atlasChecks, atlasPlayChecks, atlasWindowChecks],
  reuse: [reuseChecks, instanceChecks, reuseWindowChecks],
  scene: [sceneChecks, sceneWindowChecks],
  touch: [touchChecks, dragChecks],
  data: [dataChecks, dataPlayChecks, dataWindowChecks],
  language: [languageChecks, languagePlayChecks, languageWindowChecks],
  window: [windowChecks],
  mouse: [mouseChecks]
};

async function runGroup(group) {
  port = GROUPS[group];
  // Outside the repository: an IDE watching it keeps new directories open, which then cannot be renamed
  const root = path.join(os.tmpdir(), `zephyr3d-ui-${group}`);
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
      // editor_eval stands in for the user in the window, in the editors of these groups only
      ...(group !== 'tools' ? { EDITOR_MCP_ENABLE_UNSAFE_TOOLS: '1' } : {}),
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
    const created = await must('project_create', { name: 'UI', path: project });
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
  // An editor each: a group does not see the files of another. Never two at once, which can take so much
  // of a small graphics card that its driver is reset.
  let failed = false;
  for (const group of groups.length > 0 ? groups : Object.keys(RUN)) {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), group], { stdio: 'inherit' });
    const code = await new Promise((resolve) => child.on('exit', resolve));
    failed ||= code !== 0;
  }
  process.exit(failed ? 1 : 0);
}
