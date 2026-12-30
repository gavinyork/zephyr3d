import { MemoryFS } from '@zephyr3d/base';
import { setApp } from '../../../libs/scene/src/app/api';
import type { UIButton, UICanvasSlot, UIDocument, UIPanel } from '@zephyr3d/scene';
import { ResourceManager, UIInstance, UITheme } from '@zephyr3d/scene';
import { SystemFont } from '../../../libs/scene/src/text/runtime/system_font';
import type { SessionFile } from '../../../utility/editor/src/core/services/assetsession';
import { pickContainer, pickElement } from '../../../utility/editor/src/core/services/uicanvas';
import { checkUIDocument } from '../../../utility/editor/src/core/services/uicheck';
import { addInstances, getTargetContainer } from '../../../utility/editor/src/core/services/uieditactions';
import {
  UIEditSession,
  createDocument,
  formatUIFile,
  parseUIFile
} from '../../../utility/editor/src/core/services/uieditsession';
import type { UIElementSpec } from '../../../utility/editor/src/core/services/uielements';
import {
  addElement,
  createElement,
  findElementByPath,
  getElementSpec,
  getElementValues,
  listElements
} from '../../../utility/editor/src/core/services/uielements';
import {
  createStarterTheme,
  extractSelected,
  saveStyleToTheme
} from '../../../utility/editor/src/core/services/uithemes';

const VFS = new MemoryFS();
const resourceManager = new ResourceManager(VFS);
const engine = {
  VFS,
  resourceManager,
  ui: { theme: '', font: '', fontFamily: '' },
  msdfTextAtlasManager: { whenReady: async () => {}, getAtlas: () => ({ ensureGlyph: () => null }) }
};
setApp({ engine } as any);

const write = async (path: string, text: string) => {
  await VFS.writeFile(path, text, { encoding: 'utf8', create: true });
  (resourceManager as any)._assetManager.invalidateAsset(path);
};
const read = async (path: string) => (await VFS.readFile(path, { encoding: 'utf8' })) as string;

class TestFile implements SessionFile {
  constructor(readonly path: string) {}
  readText() {
    return read(this.path);
  }
  write(text: string) {
    return write(this.path, text);
  }
  dispose() {}
}

const mockSessions = new Map<string, UIEditSession>();
const open = async (path: string) => {
  const session = mockSessions.get(path) ?? (await UIEditSession.load(new TestFile(path)));
  mockSessions.set(path, session);
  return session;
};
const create = async (path: string, document: UIDocument) => {
  await write(path, formatUIFile(await resourceManager.serializeObject(document)));
  document.dispose();
};
// The real ones need a project
jest.mock('../../../utility/editor/src/core/services/uisessions', () => ({
  UISessions: {
    settle: async () => {},
    open: (path: string) => open(path),
    create: (path: string, document: UIDocument) => create(path, document)
  }
}));

beforeAll(() => {
  jest.spyOn(SystemFont, 'get').mockReturnValue({
    metrics: { unitsPerEm: 100, ascent: 80, descent: -20, lineGap: 0 },
    findGlyph: () => 1,
    getAdvance: () => 50,
    getKerning: () => 0
  } as unknown as SystemFont);
});

beforeEach(() => {
  mockSessions.clear();
  engine.ui.theme = '';
});

/** Writes an interface of 1000 x 500, or a theme, by its elements */
async function writeUI(path: string, children: UIElementSpec[], document: Record<string, unknown> = {}) {
  const root = await createElement({ class: 'Canvas', children });
  const { UIDocument } = jest.requireActual('@zephyr3d/scene');
  const ui: UIDocument = path.endsWith('.ztheme') ? new UITheme(root) : new UIDocument(root, true);
  Object.assign(ui, { designWidth: 1000, designHeight: 500 }, document);
  await create(path, ui);
}

/** An item slot of 100 x 80 with a button that covers it */
const writeSlot = (path = '/assets/slot.zui') =>
  writeUI(
    path,
    [
      {
        class: 'Button',
        name: 'use',
        slot: { anchor: 'fill' },
        children: [{ class: 'Text', name: 'count' }]
      }
    ],
    { designWidth: 100, designHeight: 80 }
  );

const instance = (name: string, source: string, slot: Record<string, unknown>): UIElementSpec => ({
  class: 'Instance',
  name,
  properties: { source },
  slot
});

const rectOf = (document: UIDocument, name: string) => {
  document.updateLayout();
  const { x, y, width, height } = document.get(name).documentBounds;
  return [x, y, width, height].map(Math.round);
};

describe('instances in the editor', () => {
  test('are one element, whatever they show', async () => {
    await writeSlot();
    await writeUI('/assets/bag.zui', [
      instance('slot', '/assets/slot.zui', { position: [100, 100], size: [200, 160] })
    ]);
    const session = await open('/assets/bag.zui');
    const { document } = session;
    const slot = document.get('slot', UIInstance);
    expect(slot.get('use').documentBounds).toMatchObject({ x: 100, y: 100, width: 200, height: 160 });
    expect(listElements(document)).toEqual([document.root, slot]);
    expect(findElementByPath(document, '/0/0')).toBeNull();
    expect(pickElement(document, 150, 150)).toBe(slot);
    expect(pickContainer(document, 150, 150)).toBe(document.root);
    session.select([slot]);
    expect(getTargetContainer(session)).toBe(document.root);
    expect(getElementSpec(slot)).toMatchObject({
      class: 'UIInstance',
      properties: { source: '/assets/slot.zui' }
    });
    expect(getElementSpec(slot).children).toBeUndefined();
    await expect(addElement(slot, { class: 'Text' })).rejects.toThrow(/can not have children/);
    expect(await read('/assets/bag.zui')).not.toContain('count');
  });

  test('get the size of what they show when they are added', async () => {
    await writeSlot();
    await writeUI('/assets/bag.zui', []);
    await writeUI('/assets/hud.zui', []);
    const session = await open('/assets/bag.zui');
    const root = () => session.document.root as UIPanel;
    await addInstances(session, ['/assets/slot.zui'], root(), { x: 500, y: 250 });
    expect(rectOf(session.document, 'slot')).toEqual([450, 210, 100, 80]);
    await addInstances(session, ['/assets/slot.zui'], root());
    expect(rectOf(session.document, 'slot_2')).toEqual([450, 210, 100, 80]);
    // As large as the screen
    await addInstances(session, ['/assets/hud.zui'], root(), { x: 10, y: 10 });
    expect(rectOf(session.document, 'hud')).toEqual([0, 0, 1000, 500]);
    expect((session.document.get('hud').slot as UICanvasSlot).anchorMax.x).toBe(1);
    // In itself it would go on for ever
    jest.spyOn(console, 'error').mockImplementationOnce(() => {});
    await expect(addInstances(session, ['/assets/bag.zui'], root())).rejects.toThrow(/in itself/);
    expect(session.document.find('bag')).toBeNull();
  });

  test('one that shows itself by way of another is found', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    await writeUI('/assets/a.zui', [instance('b', '/assets/b.zui', { anchor: 'fill' })]);
    await writeUI('/assets/b.zui', [
      instance('a', '/assets/a.zui', { anchor: 'fill' }),
      instance('none', '', { size: [10, 10] }),
      instance('lost', '/assets/lost.zui', { size: [10, 10] })
    ]);
    const { document } = await open('/assets/a.zui');
    const issues = async (document: UIDocument) =>
      (await checkUIDocument(document, [[1000, 500]], VFS)).map(({ kind, name }) => `${kind} ${name}`);
    expect(await issues(document)).toEqual(['not_loaded b']);
    expect((await issues((await open('/assets/b.zui')).document)).sort()).toEqual([
      'missing_asset lost',
      'not_loaded a',
      'not_loaded none'
    ]);
    log.mockRestore();
  });

  test('problems in one are told of it', async () => {
    await writeSlot();
    await writeUI('/assets/bag.zui', [
      instance('slot', '/assets/slot.zui', { position: [950, 100], size: [100, 80] }),
      instance('tiny', '/assets/slot.zui', { position: [100, 100], size: [10, 10] })
    ]);
    const issues = await checkUIDocument((await open('/assets/bag.zui')).document, [[1000, 500]], VFS);
    expect(issues.map(({ kind, element, message }) => [kind, element, message])).toEqual([
      ['outside', '/0', "slot shows 'use', which sticks out of the screen by 50 units at the right"],
      ['small', '/1', "tiny shows 'use', which is only 10 pixels to click"]
    ]);
  });

  test('an element is moved into a file of its own', async () => {
    await writeUI('/assets/menu.zui', [
      {
        class: 'Box',
        name: 'panel',
        properties: { color: '#ff0000' },
        slot: { anchor: 'center', size: [300, 200] },
        children: [{ class: 'Text', name: 'title' }]
      },
      { class: 'Image', name: 'icon', slot: { position: [10, 10], size: [64, 64] } }
    ]);
    const session = await open('/assets/menu.zui');
    session.select([session.document.get('panel')]);
    await extractSelected(session, '/assets/panel.zui');
    const panel = session.document.get('panel', UIInstance);
    expect(rectOf(session.document, 'panel')).toEqual([350, 150, 300, 200]);
    expect(panel.parent!.children.indexOf(panel)).toBe(0);
    expect(session.selection).toEqual([panel]);
    expect(panel.get('title').parent).toBe(panel.content);
    const { document } = await open('/assets/panel.zui');
    expect([document.designWidth, document.designHeight, document.root.name]).toEqual([300, 200, 'panel']);
    // One that can not be the root gets a container
    session.select([session.document.get('icon')]);
    await extractSelected(session, '/assets/icon.zui');
    expect(rectOf((await open('/assets/icon.zui')).document, 'icon')).toEqual([0, 0, 64, 64]);
    session.select([session.document.get('icon')]);
    await expect(extractSelected(session, '/assets/panel.zui')).rejects.toThrow(/exists already/);
    await session.undo();
    await session.undo();
    expect(getElementSpec(session.document.get('panel')).children).toHaveLength(1);
  });
});

describe('themes in the editor', () => {
  const button = (name: string, properties: Record<string, unknown> = {}): UIElementSpec => ({
    class: 'Button',
    name,
    properties,
    slot: { position: [0, 0], size: [200, 60] }
  });
  const colorOf = (document: UIDocument, name: string) =>
    Array.from(document.get<UIButton>(name).color, (value) => Math.round(value * 255));

  test('are edited like interfaces', async () => {
    await create('/assets/new.ztheme', await createStarterTheme());
    expect(JSON.parse(await read('/assets/new.ztheme')).type).toBe('UITheme');
    const session = await open('/assets/new.ztheme');
    expect(session.isTheme).toBe(true);
    const theme = session.document as UITheme;
    expect(theme.getStyleNames(theme.get('button'))).toEqual(['primary', 'danger']);
    expect(await checkUIDocument(theme, [[960, 720]], VFS)).toEqual([]);
    await session.edit('Change', 'user', (document) => {
      document.get<UIButton>('button').color = [1, 0, 0, 1];
    });
    await session.save();
    await session.undo();
    expect(session.document).toBeInstanceOf(UITheme);
    expect(colorOf(session.document, 'button')).not.toEqual([255, 0, 0, 255]);
    // Tried out, its samples react
    const playing = await createDocument(parseUIFile(await read('/assets/new.ztheme')), '', false);
    expect(playing.designMode).toBe(false);
    playing.dispose();
  });

  test('take over the look of an element', async () => {
    await writeUI('/assets/a.ztheme', [
      button('plain', { color: '#808080', cornerRadius: 4 }),
      button('danger', { styleName: 'danger', color: '#ff0000' })
    ]);
    await writeUI(
      '/assets/menu.zui',
      [button('quit', { styleName: 'danger', borderWidth: 3, width: 50 }), button('stop'), button('go')],
      { theme: '/assets/a.ztheme' }
    );
    const session = await open('/assets/menu.zui');
    const save = async (name: string, style: string) => {
      session.select([session.document.get(name)]);
      await saveStyleToTheme(session, style);
    };
    // Under another name, with what it had by the old one
    await save('quit', 'warning');
    const quit = () => session.document.get<UIButton>('quit');
    expect(getElementValues(quit())).toEqual({ styleName: 'warning', width: 50 });
    expect([colorOf(session.document, 'quit'), quit().borderWidth, quit().cornerRadius.x]).toEqual([
      [255, 0, 0, 255],
      3,
      4
    ]);
    const theme = async () => (await open('/assets/a.ztheme')).document as UITheme;
    expect((await theme()).getStyleNames(quit())).toEqual(['danger', 'warning']);
    expect((await theme()).samples).toHaveLength(3);
    // Of the whole class, so that others change
    await session.edit('Color', 'user', (document) => {
      document.get<UIButton>('go').color = [0, 1, 0, 1];
    });
    await save('go', '');
    expect(colorOf(session.document, 'stop')).toEqual([0, 255, 0, 255]);
    expect(session.document.get('go').isStyleSet('color')).toBe(false);
    expect((await theme()).samples).toHaveLength(3);
    await expect(save('go', 'x')).rejects.toThrow(/Nothing about the look/);
    session.document.theme = '';
    session.document.get<UIButton>('go').borderWidth = 1;
    await expect(save('go', 'x')).rejects.toThrow(/has a theme/);
    // That of the project
    engine.ui.theme = '/assets/a.ztheme';
    await save('go', 'thin');
    expect((await theme()).samples).toHaveLength(4);
  });

  test('are not written over changes that are not saved', async () => {
    await writeUI('/assets/a.ztheme', [button('plain', { color: '#808080' })]);
    await writeUI('/assets/menu.zui', [button('go', { color: '#00ff00' })], { theme: '/assets/a.ztheme' });
    const session = await open('/assets/menu.zui');
    const theme = await open('/assets/a.ztheme');
    await theme.edit('Change', 'user', (document) => (document.get<UIButton>('plain').borderWidth = 5));
    session.select([session.document.get('go')]);
    await expect(saveStyleToTheme(session, '')).rejects.toThrow(/not saved/);
    expect(session.document.get('go').isStyleSet('color')).toBe(true);
  });

  test('names that lead nowhere are found', async () => {
    await writeUI('/assets/a.ztheme', [
      button('plain'),
      button('danger', { styleName: 'danger' }),
      { ...button('other', { styleName: 'danger' }), slot: { position: [0, 100], size: [200, 60] } }
    ]);
    const at = (y: number) => ({ slot: { position: [0, y], size: [200, 60] } });
    await writeUI(
      '/assets/menu.zui',
      [
        button('a', { styleName: 'danger' }),
        { ...button('b', { styleName: 'dager' }), ...at(100) },
        { class: 'Box', name: 'c', properties: { styleName: 'danger' }, ...at(200) }
      ],
      { theme: '/assets/a.ztheme' }
    );
    const check = async (path: string) =>
      (await checkUIDocument((await open(path)).document, [[1000, 500]], VFS))
        .filter(({ kind }) => /style|asset/.test(kind))
        .map(({ kind, name }) => `${kind} ${name}`);
    expect(await check('/assets/menu.zui')).toEqual(['missing_style b', 'missing_style c']);
    expect(await check('/assets/a.ztheme')).toEqual(['duplicate_style other']);
    (await open('/assets/menu.zui')).document.theme = '/assets/lost.ztheme';
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect((await check('/assets/menu.zui'))[0]).toBe('missing_asset ');
    log.mockRestore();
  });
});
