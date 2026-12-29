import { MemoryFS } from '@zephyr3d/base';
import { setApp } from '../../../../libs/scene/src/app/api';
import { ScriptAttachment } from '../../../../libs/scene/src/scene/script_attachment';
import { SystemFont } from '../../../../libs/scene/src/text/runtime/system_font';
import { UIToggle } from '../../../../libs/scene/src/ui/controls';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import type { UIElement } from '../../../../libs/scene/src/ui/element';
import { UIInstance } from '../../../../libs/scene/src/ui/instance';
import { UIManager } from '../../../../libs/scene/src/ui/manager';
import { UICanvas, UIHBox } from '../../../../libs/scene/src/ui/panels';
import { UITheme } from '../../../../libs/scene/src/ui/theme';
import { UIBox, UIButton, UIText } from '../../../../libs/scene/src/ui/widgets';
import { ResourceManager } from '../../../../libs/scene/src/utility/serialization/manager';

/** An engine that tells which scripts are attached to what */
function setup() {
  const VFS = new MemoryFS();
  const resourceManager = new ResourceManager(VFS);
  const log: string[] = [];
  const nameOf = (host: any) => (host instanceof UIInstance ? host.name || host.source : 'document');
  const engine = {
    VFS,
    resourceManager,
    msdfTextAtlasManager: { whenReady: async () => {}, getAtlas: () => ({ ensureGlyph: () => null }) },
    scriptingSystem: {
      synchronizeDeclarativeScripts: (host: any) => log.push(`detach ${nameOf(host)}`)
    },
    _attachDeclaredScripts: async (host: any) => {
      log.push(...host.scripts.map(({ script }: any) => `${script} ${nameOf(host)}`));
    }
  };
  const ui = new UIManager(engine as any);
  setApp({
    engine: Object.assign(engine, { ui }),
    inputManager: { useFirst() {}, _setCaptured() {} },
    options: { canvas: { style: {}, addEventListener() {} } },
    device: { getBackBufferWidth: () => 800, getBackBufferHeight: () => 600, getScaleX: () => 1 }
  } as any);
  const write = async (path: string, document: UIDocument) => {
    const type = document instanceof UITheme ? 'UITheme' : 'UIDocument';
    const data = await resourceManager.serializeObject(document);
    await VFS.writeFile(path, JSON.stringify({ type, data }), { encoding: 'utf8', create: true });
    (resourceManager as any)._assetManager.invalidateAsset(path);
  };
  /** An item slot of 100 x 80: a box with a text and a button */
  const writeSlot = async (text = '1', path = '/assets/slot.zui') => {
    const root = new UIBox().set({ name: 'frame' });
    root.addChild(new UIText().set({ name: 'count', text }));
    root.addChild(new UIButton().set({ name: 'use' }));
    const document = new UIDocument(root);
    document.designWidth = 100;
    document.designHeight = 80;
    document.scripts = [new ScriptAttachment('/assets/slot.ts', null)];
    await write(path, document);
  };
  return { VFS, resourceManager, ui, log, write, writeSlot };
}

function make(...elements: UIElement[]) {
  const root = new UIHBox();
  elements.forEach((element) => root.addChild(element));
  const document = new UIDocument(root);
  document.setTargetSize(1920, 1080);
  return document;
}

const instance = (name: string, source = '/assets/slot.zui') => new UIInstance().set({ name, source });

beforeAll(() => {
  jest.spyOn(SystemFont, 'get').mockReturnValue({
    metrics: { unitsPerEm: 100, ascent: 80, descent: -20, lineGap: 0 },
    findGlyph: () => 1,
    getAdvance: () => 50,
    getKerning: () => 0
  } as unknown as SystemFont);
});

describe('UIInstance', () => {
  test('shows another file as large as that was made for, with names of its own', async () => {
    const { writeSlot, resourceManager } = setup();
    await writeSlot();
    const [a, b] = [instance('a'), instance('b')];
    const document = make(a, b);
    await document.whenReady();
    expect([a.error, a.designSize]).toEqual(['', { width: 100, height: 80 }]);
    expect([a.actualWidth, b.rect.x]).toEqual([100, 100]);
    a.get('count', UIText).text = '5';
    expect(b.get('count', UIText).text).toBe('1');
    expect(a.find('frame')).toBe(a.content);
    expect(document.find('count')).toBeNull();
    expect(() => a.get('count', UIButton)).toThrow("'count' is a UIText, not a UIButton");
    // Takes the space it gets
    a.width = 300;
    document.updateLayout();
    expect(a.content!.actualWidth).toBe(300);
    a.width = 0;
    a.fitContent = true;
    document.updateLayout();
    expect(a.actualWidth).toBeLessThan(100);
    // What is in it belongs to the other file
    const json = await resourceManager.serializeObject(document);
    expect(json.Object.Root.Object.Children[0].Object).toMatchObject({
      Name: 'a',
      Source: '/assets/slot.zui',
      FitContent: true
    });
    expect(JSON.stringify(json)).not.toContain('count');
    const copy = (await resourceManager.deserializeObject<UIDocument>(
      null,
      JSON.parse(JSON.stringify(json))
    ))!;
    await copy.whenReady();
    expect(copy.get('b', UIInstance).get('count', UIText).text).toBe('1');
  });

  test('its scripts are attached to each instance, before those of the document', async () => {
    const { ui, writeSlot, write, log } = setup();
    await writeSlot();
    const outer = make(instance('first'), instance('second'));
    outer.scripts = [new ScriptAttachment('/assets/hud.ts', null)];
    await write('/assets/hud.zui', outer);
    const document = await ui.open('/assets/hud.zui');
    const names = ['/assets/slot.ts first', '/assets/slot.ts second', '/assets/hud.ts document'];
    expect(log.splice(0)).toEqual(names);
    // Made while the game runs
    const slot = await UIInstance.create('/assets/slot.zui');
    slot.name = 'third';
    expect(slot.get('count', UIText).text).toBe('1');
    expect(log).toEqual([]);
    (document.root as UIHBox).addChild(slot);
    await document.whenReady();
    expect(log.splice(0)).toEqual(['/assets/slot.ts third']);
    // Those of what it showed before hold on to elements that are gone
    await writeSlot('7', '/assets/other.zui');
    slot.source = '/assets/other.zui';
    await document.whenReady();
    expect(log.splice(0)).toEqual(['detach third', '/assets/slot.ts third']);
    expect(slot.get('count', UIText).text).toBe('7');
    slot.source = '';
    await document.whenReady();
    expect([slot.content, slot.error, slot.scripts]).toEqual([null, '', []]);
    document.close();
    await expect(UIInstance.create('/assets/none.zui')).rejects.toThrow("Can not show '/assets/none.zui'");
  });

  test('does not show a file in itself', async () => {
    const { ui, write, log } = setup();
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    await write('/assets/a.zui', make(new UIText().set({ name: 'text' }), instance('b', '/assets/b.zui')));
    await write('/assets/b.zui', make(instance('a', '/assets/a.zui')));
    const document = await ui.open('/assets/a.zui');
    const b = document.get('b', UIInstance);
    expect(b.error).toBe('');
    expect(b.get('a', UIInstance).error).toBe("Can not show '/assets/a.zui': it would be shown in itself");
    // As the root of nothing: the file of the instance itself comes back at the third level
    const free = await UIInstance.create('/assets/a.zui');
    const inner = free.get('b', UIInstance).get('a', UIInstance);
    expect([inner.content, inner.error]).toEqual([null, expect.stringContaining('shown in itself')]);
    expect(log).toEqual([]);
    error.mockRestore();
  });

  test('looks as the document it is in says, and follows changes of its file', async () => {
    const { write, writeSlot } = setup();
    await writeSlot();
    await write('/assets/a.ztheme', new UITheme(new UIHBox()));
    const samples = new UIHBox();
    samples.addChild(new UIButton().set({ borderWidth: 7 }));
    await write('/assets/b.ztheme', new UITheme(samples));
    await write('/assets/pair.zui', make(instance('slot')));
    const outer = make(instance('a'), instance('nested', '/assets/pair.zui'));
    outer.theme = '/assets/b.ztheme';
    await outer.whenReady();
    const slots = () => [outer.get('a', UIInstance), outer.get('nested', UIInstance).get('slot', UIInstance)];
    expect(slots().map((slot) => slot.get('use', UIButton).borderWidth)).toEqual([7, 7]);
    const old = slots()[0].content;
    await writeSlot('new');
    expect(outer.reloadAsset('/assets/slot.zui')).toBe(true);
    // The old one is shown until the new one is there
    expect(slots()[0].content).toBe(old);
    await outer.whenReady();
    expect(slots().map((slot) => slot.get('count', UIText).text)).toEqual(['new', 'new']);
    expect(old!.disposed).toBe(true);
  });

  test('the focus and groups of toggles in it are its own', async () => {
    const { write } = setup();
    const row = new UIHBox();
    for (const name of ['x', 'y', 'z']) {
      row.addChild(new UIToggle().set({ name, group: 'g', focusRight: 'z', value: name === 'x' }));
    }
    const inner = new UIDocument(row);
    inner.designWidth = inner.designHeight = 200;
    await write('/assets/tabs.zui', inner);
    const outside = new UIToggle().set({ name: 'z', group: 'g', value: true });
    const document = make(outside, instance('one', '/assets/tabs.zui'), instance('two', '/assets/tabs.zui'));
    document.defaultFocus = 'two';
    await document.whenReady();
    const get = (name: string, toggle: string) => document.get(name, UIInstance).get(toggle, UIToggle);
    get('one', 'y').value = true;
    expect([outside.value, get('one', 'x').value, get('two', 'x').value]).toEqual([true, false, true]);
    outside.value = false;
    outside.value = true;
    expect(get('one', 'y').value).toBe(true);
    document.focusDefault();
    expect(document.focusedElement).toBe(get('two', 'x'));
    document.navigate(1, 0);
    expect(document.focusedElement).toBe(get('two', 'z'));
  });

  test('goes away with what it is in while it is loading', async () => {
    const { writeSlot } = setup();
    await writeSlot();
    const slot = instance('a');
    const root = new UICanvas();
    root.addChild(slot);
    const document = new UIDocument(root);
    slot.dispose();
    await slot.load();
    expect(slot.content).toBeNull();
    document.dispose();
  });
});
