import { MemoryFS } from '@zephyr3d/base';
import { setApp } from '../../../libs/scene/src/app/api';
import type { UIPanel, UIText } from '@zephyr3d/scene';
import { ResourceManager, UIDocument } from '@zephyr3d/scene';
import { SystemFont } from '../../../libs/scene/src/text/runtime/system_font';
import type { SessionFile } from '../../../utility/editor/src/core/services/assetsession';
import { pickContainer, pickElement } from '../../../utility/editor/src/core/services/uicanvas';
import { checkUIDocument } from '../../../utility/editor/src/core/services/uicheck';
import { duplicateSelected, reorderSelected } from '../../../utility/editor/src/core/services/uieditactions';
import {
  UIEditSession,
  formatUIFile,
  whenDocumentReady
} from '../../../utility/editor/src/core/services/uieditsession';
import type { UIElementSpec } from '../../../utility/editor/src/core/services/uielements';
import {
  createElement,
  findElementByPath,
  getElementPath,
  getElementSpec,
  listElements,
  setElementBindings
} from '../../../utility/editor/src/core/services/uielements';

const VFS = new MemoryFS();
const resourceManager = new ResourceManager(VFS);
setApp({
  engine: {
    VFS,
    resourceManager,
    ui: { theme: '', font: '', fontFamily: '' },
    msdfTextAtlasManager: { whenReady: async () => {}, getAtlas: () => ({ ensureGlyph: () => null }) }
  }
} as any);

class TestFile implements SessionFile {
  constructor(readonly path: string) {}
  async readText() {
    return (await VFS.readFile(this.path, { encoding: 'utf8' })) as string;
  }
  async write(text: string) {
    await VFS.writeFile(this.path, text, { encoding: 'utf8', create: true });
  }
  dispose() {}
}

let warn: jest.SpyInstance;
beforeAll(() => {
  jest.spyOn(SystemFont, 'get').mockReturnValue({
    metrics: { unitsPerEm: 100, ascent: 80, descent: -20, lineGap: 0 },
    findGlyph: () => 1,
    getAdvance: () => 50,
    getKerning: () => 0
  } as unknown as SystemFont);
});
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

/** Writes an interface by its elements */
async function writeUI(path: string, children: UIElementSpec[], width = 1000, height = 500) {
  const document = new UIDocument((await createElement({ class: 'Canvas', children })) as UIPanel, true);
  Object.assign(document, { designWidth: width, designHeight: height });
  await new TestFile(path).write(formatUIFile(await resourceManager.serializeObject(document)));
  document.dispose();
}

/** A shop with the gold, and a list whose entries are 100 x 40 */
async function openShop() {
  await writeUI(
    '/assets/ware.zui',
    [
      {
        class: 'Text',
        name: 'name',
        properties: { text: 'Ware', fontSize: 20 },
        bindings: { text: '{name}' },
        slot: { anchor: 'fill' }
      }
    ],
    100,
    40
  );
  await writeUI('/assets/shop.zui', [
    {
      class: 'Text',
      name: 'gold',
      properties: { text: 'Gold: 100', fontSize: 20 },
      bindings: { Text: 'Gold: {gold}' },
      slot: { position: [500, 0], size: [200, 40] }
    },
    {
      class: 'VBox',
      name: 'wares',
      properties: { itemSource: '/assets/ware.zui' },
      bindings: { items: '{wares}' },
      slot: { position: [100, 100], size: [100, 300] },
      children: [{ class: 'Box', name: 'header', properties: { width: 100, height: 40 } }]
    }
  ]);
  return UIEditSession.load(new TestFile('/assets/shop.zui'));
}

describe('bindings in the editor', () => {
  test('are written like properties', async () => {
    const element = await createElement({
      class: 'Slider',
      bindings: { Value: { source: '{volume}', two_way: true } as any, visible: '{!muted}' }
    });
    const bindings = { value: { source: '{volume}', twoWay: true }, visible: '{!muted}' };
    expect(getElementSpec(element)).toEqual({ class: 'UISlider', bindings });
    expect(getElementSpec(await createElement(getElementSpec(element)))).toEqual({
      class: 'UISlider',
      bindings
    });
    setElementBindings(element, { visible: null, max: '{limit}' });
    expect(getElementSpec(element).bindings).toEqual({ value: bindings.value, max: '{limit}' });
    for (const [values, message] of [
      [{ max: '{top}', txt: '{gold}' }, /Slider has no property 'txt' to bind; it has visible, /],
      [{ max: '{top}', min: 'none' }, /The binding of min to 'none' is wrong: .* no name in braces/],
      [{ max: '{top}', value: 5 }, /The binding of value takes a source such as/],
      [{ max: '{top}', value: { source: 'a {b}', twoWay: true } }, /nothing can be written/]
    ] as const) {
      expect(() => setElementBindings(element, values as any)).toThrow(message);
    }
    expect(getElementSpec(element).bindings).toEqual({ value: bindings.value, max: '{limit}' });
  });

  test('the entries of a list are no elements of the document', async () => {
    const session = await openShop();
    const { document } = session;
    const wares = document.get('wares') as UIPanel;
    expect([wares.children.length, wares.entries.length]).toEqual([4, 3]);
    expect(listElements(document).map(({ name }) => name)).toEqual(['', 'gold', 'wares', 'header']);
    expect(findElementByPath(document, '/1/1')).toBeNull();
    // Behind the header at 100, 100
    expect(wares.entries[0].documentBounds).toMatchObject({ x: 100, y: 140, width: 100, height: 40 });
    expect(pickElement(document, 150, 160)).toBe(wares);
    expect(pickContainer(document, 150, 160)).toBe(wares);
    expect(getElementSpec(wares).children).toHaveLength(1);
    // What is added comes before them
    session.select([document.get('header')]);
    await duplicateSelected(session);
    await reorderSelected(session, 1);
    expect(session.selection.map(getElementPath)).toEqual(['/1/1']);
    expect(wares.children.map((child) => child.name)).toEqual(['header', 'header_2', '', '', '']);
    await session.undo();
    expect((session.document.get('wares') as UIPanel).children).toHaveLength(4);
  });

  test('sample data are not saved', async () => {
    const session = await openShop();
    const copy = await session.copyDocument();
    copy.data = { gold: 1250, wares: [{ name: 'Sword' }] };
    await whenDocumentReady(copy);
    expect((copy.get('gold') as UIText).text).toBe('Gold: 1,250');
    expect((copy.get('wares') as UIPanel).entries).toHaveLength(1);
    copy.dispose();
    expect((session.document.get('gold') as UIText).text).toBe('Gold: 100');
    await session.commit('Edit');
    expect(session.dirty).toBe(false);
  });

  test('those that can not work are found', async () => {
    const session = await openShop();
    const check = async (document = session.document) =>
      (await checkUIDocument(document, [[1000, 500]], VFS)).map(({ kind, message }) => [kind, message]);
    expect(await check()).toEqual([]);
    await session.edit('Edit', 'user', (document) => {
      document.get('gold').bindings = [
        { property: 'text', source: '{gold}' },
        { property: 'text', source: '{name}' },
        { property: 'txt', source: '{gold}' },
        { property: 'opacity', source: '{alpha}', twoWay: true }
      ];
      document.get('header').bindings = [{ property: 'items', source: '{list}' }];
    });
    expect(await check()).toEqual([
      ['bad_binding', "gold has text bound to '{name}', and to something else as well"],
      ['bad_binding', "gold has txt bound to '{gold}': there is no such property"],
      [
        'bad_binding',
        "gold has opacity bound to '{alpha}' with twoWay, but the player can not change the opacity of a Text"
      ],
      ['bad_binding', "header has items bound to '{list}', and no itemSource to show each of them with"]
    ]);
    await session.undo();
    // With data also what is in them
    const copy = await session.copyDocument();
    copy.data = { glod: 5, wares: [{ name: 'A sword with a long name' }, { title: 'Bow' }] };
    await whenDocumentReady(copy);
    expect(await check(copy)).toEqual([
      [
        'overflow',
        expect.stringMatching(/^wares shows 'name', which is .* too narrow for its text 'A sword/)
      ],
      [
        'bad_binding',
        "gold has text bound to 'Gold: {gold}': the data have no 'gold', there are glod, wares"
      ],
      [
        'bad_binding',
        "wares shows 'name', which has text bound to '{name}': the data have no 'name', there are title"
      ]
    ]);
    copy.dispose();
  });

  test('a list whose entries can not be shown is found', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const session = await openShop();
    await session.edit('Edit', 'user', (document) => {
      (document.get('wares') as UIPanel).itemSource = '/assets/lost.zui';
    });
    await whenDocumentReady(session.document);
    const issues = await checkUIDocument(session.document, [[1000, 500]], VFS);
    expect(issues.map(({ kind, name }) => [kind, name])).toEqual([['missing_asset', 'wares']]);
    await writeUI('/assets/loop.zui', [
      {
        class: 'VBox',
        name: 'list',
        properties: { itemSource: '/assets/loop.zui' },
        slot: { size: [1000, 500] }
      }
    ]);
    const loop = await UIEditSession.load(new TestFile('/assets/loop.zui'));
    const found = await checkUIDocument(loop.document, [[1000, 500]], VFS);
    expect(found.map(({ kind, name }) => [kind, name])).toContainEqual(['not_loaded', 'list']);
    log.mockRestore();
  });
});
