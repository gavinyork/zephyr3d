import { MemoryFS, Vector4 } from '@zephyr3d/base';
import { setApp } from '../../../../libs/scene/src/app/api';
import { SystemFont } from '../../../../libs/scene/src/text/runtime/system_font';
import { getUIBindableProperties } from '../../../../libs/scene/src/ui/binding';
import { UISlider, UIToggle } from '../../../../libs/scene/src/ui/controls';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import type { UIElement } from '../../../../libs/scene/src/ui/element';
import { UIInstance } from '../../../../libs/scene/src/ui/instance';
import { UIManager } from '../../../../libs/scene/src/ui/manager';
import { UICanvas, UIVBox } from '../../../../libs/scene/src/ui/panels';
import { UITextInput } from '../../../../libs/scene/src/ui/text_input';
import { UIBox, UIProgressBar, UIText } from '../../../../libs/scene/src/ui/widgets';
import { ResourceManager } from '../../../../libs/scene/src/utility/serialization/manager';

function setup() {
  const VFS = new MemoryFS();
  const resourceManager = new ResourceManager(VFS);
  const engine = {
    VFS,
    resourceManager,
    msdfTextAtlasManager: { whenReady: async () => {}, getAtlas: () => ({ ensureGlyph: () => null }) },
    scriptingSystem: { synchronizeDeclarativeScripts() {} },
    _attachDeclaredScripts: async () => {}
  };
  const ui = new UIManager(engine as any);
  setApp({
    engine: Object.assign(engine, { ui }),
    inputManager: { useFirst() {}, _setCaptured() {} },
    options: { canvas: { style: {}, addEventListener() {} } },
    device: { getBackBufferWidth: () => 800, getBackBufferHeight: () => 600, getScaleX: () => 1 }
  } as any);
  const write = async (path: string, document: UIDocument) => {
    const data = await resourceManager.serializeObject(document);
    await VFS.writeFile(path, JSON.stringify({ type: 'UIDocument', data }), {
      encoding: 'utf8',
      create: true
    });
    return data;
  };
  /** An entry with the name and the count of an item */
  const writeEntry = async (path = '/assets/entry.zui') => {
    const root = new UIBox();
    root.addChild(new UIText().set({ name: 'title', text: 'Sample' }).bind('text', '{$index}: {name}'));
    root.addChild(new UIText().set({ name: 'gold' }).bind('text', '{$root.gold}'));
    const document = new UIDocument(root);
    document.designWidth = 100;
    document.designHeight = 40;
    await write(path, document);
  };
  return { VFS, resourceManager, ui, write, writeEntry };
}

function make(...elements: UIElement[]) {
  const root = new UIVBox();
  elements.forEach((element) => root.addChild(element));
  const document = new UIDocument(root);
  document.setTargetSize(800, 600);
  return document;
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
afterEach(() => {
  warn.mockRestore();
  setApp(null as any);
});

describe('bindings', () => {
  test('properties follow the data', () => {
    setup();
    const text = new UIText().bind('text', 'Gold: {gold}');
    const count = new UIText().bind('text', '{gold}');
    const bar = new UIProgressBar().bind('value', '{player.hp}').bind('max', '{player.maxHp}');
    const box = new UIBox().bind('visible', '{!player.dead}').bind('color', '{color}');
    const document = make(text, count, bar, box);
    const data = {
      gold: 1200,
      player: { hp: 30, maxHp: 40, dead: false },
      color: new Vector4(1, 0, 0, 1),
      get total() {
        return this.gold;
      }
    };
    document.data = data;
    document.updateLayout();
    expect([text.text, count.text]).toEqual(['Gold: 1,200', '1,200']);
    expect([bar.value, bar.max]).toEqual([30, 40]);
    expect(box.visible).toBe(true);
    data.gold = 5;
    data.player.dead = true;
    // Changed in place
    data.color.y = 1;
    document.updateLayout();
    expect(text.text).toBe('Gold: 5');
    expect(box.visible).toBe(false);
    expect([...box.color]).toEqual([1, 1, 0, 1]);
    // What a script sets stays until the data change again
    text.text = 'none';
    document.updateLayout();
    expect(text.text).toBe('none');
    data.gold = 6;
    document.updateLayout();
    expect(text.text).toBe('Gold: 6');
    text.unbind('text');
    data.gold = 7;
    document.updateLayout();
    expect([text.text, count.text]).toEqual(['Gold: 6', '7']);
    count.bind('text', '{total, number, ::00}');
    document.updateLayout();
    expect(count.text).toBe('07');
    expect(warn).not.toHaveBeenCalled();
  });

  test('nothing is taken for data while there are none', () => {
    setup();
    const text = new UIText().set({ text: 'Gold: 100' }).bind('text', 'Gold: {gold}');
    const bar = new UIProgressBar().set({ value: 0.3 }).bind('value', '{hp}');
    const box = new UIBox().bind('color', '{color}');
    const document = make(text, bar, box);
    document.updateLayout();
    expect([text.text, bar.value]).toEqual(['', 0.3]);
    document.data = { gold: 1, hp: 0.5, color: '#ff0000' };
    document.updateLayout();
    expect([text.text, bar.value, box.color.x]).toEqual(['Gold: 1', 0.5, 1]);
    // Null is nothing: no text, zero, and for the rest what it was before
    document.data = { gold: null, hp: null, color: null };
    document.updateLayout();
    expect([text.text, bar.value, box.isStyleSet('color')]).toEqual(['Gold: ', 0, false]);
    document.data = null;
    document.updateLayout();
    expect([text.text, bar.value]).toEqual(['', 0.3]);
    // While it is edited, the document is shown as it is in the file
    const sample = new UIText().set({ text: 'Gold: 100' }).bind('text', 'Gold: {gold}');
    const edited = new UIDocument(new UICanvas(), true);
    (edited.root as UICanvas).addChild(sample);
    edited.updateLayout();
    expect(sample.text).toBe('Gold: 100');
    edited.data = { gold: 3 };
    edited.updateLayout();
    expect(sample.text).toBe('Gold: 3');
  });

  test('what is wrong is told once', () => {
    setup();
    const elements = [
      new UIText().set({ name: 'typo' }).bind('text', '{glod}'),
      new UIText().bind('text', 'Gold'),
      new UIText().bind('text', '{gold'),
      new UIText().bind('txt', '{gold}'),
      new UIProgressBar().bind('value', '{name}'),
      new UIText().bind('text', '{broken}'),
      // There may be no weapon
      new UIText().bind('text', '{weapon.name}')
    ];
    const document = make(...elements);
    document.data = {
      gold: 1,
      name: 'Alex',
      weapon: null,
      get broken() {
        throw new Error('it is broken');
      }
    };
    document.updateLayout();
    document.updateLayout();
    document.updateLayout();
    const messages = warn.mock.calls.map(([message]) => message as string);
    expect(messages).toHaveLength(6);
    expect(messages[0]).toBe(
      "UI: 'typo' has text bound to '{glod}': the data have no 'glod', there are gold, name, weapon, broken"
    );
    for (const text of [
      'no name in braces',
      'not closed',
      'no such property',
      'not a number',
      'it is broken'
    ]) {
      expect(messages.filter((message) => message.includes(text))).toHaveLength(1);
    }
    expect(elements[1].bindings[0].error).toMatch(/no name in braces/);
    // It can be asked for as well, as it is at the moment
    const [typo] = elements[0].bindings;
    expect(typo.error).toMatch(/^the data have no 'glod', there are gold/);
    expect(typo.values).toEqual({ glod: undefined });
    typo.source = '{gold} {weapon.name}';
    expect([typo.error, typo.values]).toEqual(['', { gold: 1, 'weapon.name': undefined }]);
    document.data.weapon = { damage: 5 };
    expect(typo.error).toBe("the data have no 'weapon.name', there are damage");
    expect(elements[3].bindings[0].error).toBe('there is no such property');
    expect(elements[5].bindings[0].error).toBe('it is broken');
  });

  test('what the player changes goes to the data', () => {
    setup();
    const slider = new UISlider().set({ max: 100 }).bind('value', '{volume}', true);
    const toggle = new UIToggle().bind('value', '{!muted}', true);
    const input = new UITextInput().bind('value', '{port}', true);
    const oneWay = new UISlider().bind('value', '{volume}');
    const wrong = new UISlider().bind('value', '{$item}', true);
    const document = make(slider, toggle, input, oneWay);
    let volume = 20;
    const data = {
      muted: false,
      port: 8080,
      get volume() {
        return volume;
      },
      set volume(value: number) {
        volume = Math.min(value, 50);
      }
    };
    const seen: number[] = [];
    slider.on('change', () => void seen.push(data.volume));
    document.data = data;
    document.updateLayout();
    expect([slider.value, toggle.value, input.value]).toEqual([20, true, '8080']);
    const change = (element: UISlider | UITextInput, value: any) => {
      element.value = value;
      element.dispatchEvent('change');
      document.updateLayout();
    };
    change(slider, 40);
    expect([volume, seen, slider.value]).toEqual([40, [40], 40]);
    // The data only take 50, which is shown then, also the second time
    change(slider, 80);
    change(slider, 90);
    expect([volume, slider.value]).toEqual([50, 50]);
    toggle.toggle();
    expect(data.muted).toBe(true);
    change(oneWay, 0.5);
    expect(volume).toBe(50);
    change(input, '90');
    expect(data.port).toBe(90);
    // Not a number while it is typed, and what there is comes back in the end
    change(input, '');
    expect([data.port, input.value]).toEqual([90, '']);
    input.dispatchEvent('commit');
    document.updateLayout();
    expect(input.value).toBe('90');
    expect(wrong.bindings[0].error).toMatch(/nothing can be written/);
  });

  test('a list has an entry for each item', async () => {
    const { writeEntry } = setup();
    await writeEntry();
    const list = new UIVBox();
    const header = list.addChild(new UIText().set({ text: 'Bag' }));
    list.itemSource = '/assets/entry.zui';
    list.bind('items', '{bag}');
    const document = make(list);
    const data: any = { gold: 9, bag: [{ name: 'Sword' }, null, { name: 'Bow' }] };
    document.data = data;
    const show = async () => {
      await document.whenReady();
      document.updateLayout();
      return list.children
        .slice(1)
        .map((entry) => (entry as UIInstance).get('title', UIText).text + (entry as UIInstance).item?.name);
    };
    expect(await show()).toEqual(['0: SwordSword', '1: undefined', '2: BowBow']);
    const [, first] = list.children;
    expect((first as UIInstance).get('gold', UIText).text).toBe('9');
    expect((first as UIInstance).get('title').itemIndex).toBe(0);
    expect(header.itemIndex).toBe(-1);
    // The entries stay and show other items
    [data.bag[0], data.bag[2]] = [data.bag[2], data.bag[0]];
    data.bag.push({ name: 'Key' });
    expect(await show()).toEqual(['0: BowBow', '1: undefined', '2: SwordSword', '3: KeyKey']);
    expect(list.children[1]).toBe(first);
    // Other elements stay before them
    const footer = list.addChild(new UIText());
    expect(list.children.indexOf(footer)).toBe(1);
    data.bag = [];
    document.updateLayout();
    expect(list.children).toHaveLength(2);
    expect(first.disposed).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    data.bag = 'nothing';
    document.updateLayout();
    expect(warn.mock.calls[0][0]).toMatch(/items takes an array/);
  });

  test('the entries of a list can be made by a function', async () => {
    const { writeEntry, write, VFS } = setup();
    await writeEntry();
    const list = new UIVBox().set({
      itemSource: () => new UIBox().set({ name: 'box', height: 30 }).bind('width', '{size}')
    });
    const document = make(list.bind('items', '{sizes}'));
    document.data = { sizes: [{ size: 50 }, { size: 70 }] };
    document.updateLayout();
    const boxes = () => list.entries.map(({ content }) => content!);
    const [first] = boxes();
    expect(boxes().map(({ width }) => width)).toEqual([50, 70]);
    expect(list.entries.map(({ rect }) => [rect.y, rect.height])).toEqual([
      [0, 30],
      [30, 30]
    ]);
    expect([first.itemIndex, first.item.size]).toEqual([0, 50]);
    document.data.sizes = [{ size: 90 }];
    document.updateLayout();
    expect(boxes()).toEqual([first]);
    expect(first.width).toBe(90);
    await write('/assets/made.zui', document);
    expect(await VFS.readFile('/assets/made.zui', { encoding: 'utf8' })).not.toContain('ItemSource');
    // Another one makes new entries
    list.itemSource = () => new UIText();
    document.updateLayout();
    expect([first.disposed, boxes()[0] instanceof UIText]).toEqual([true, true]);
    list.itemSource = '/assets/entry.zui';
    await document.whenReady();
    expect(list.entries[0].get('title')).toBeInstanceOf(UIText);
    list.itemSource = '';
    document.updateLayout();
    expect(list.children).toHaveLength(0);
  });

  test('an instance shows data of its own or those around it', async () => {
    const { writeEntry } = setup();
    await writeEntry();
    const bound = new UIInstance().set({ source: '/assets/entry.zui' }).bind('data', '{weapon}');
    const other = new UIInstance().set({ source: '/assets/entry.zui' });
    const document = make(bound, other);
    const data: any = { name: 'Alex', gold: 1, weapon: { name: 'Bow' } };
    document.data = data;
    await document.whenReady();
    document.updateLayout();
    const texts = () => [bound, other].map((instance) => instance.get('gold', UIText).text);
    expect(texts()).toEqual(['1', '1']);
    expect(warn.mock.calls.every(([message]) => /no '\$index'/.test(message as string))).toBe(true);
    bound.get('title').bind('text', '{name}');
    other.get('title').bind('text', '{name}');
    document.updateLayout();
    const names = () => [bound, other].map((instance) => instance.get('title', UIText).text);
    expect(names()).toEqual(['Bow', 'Alex']);
    data.weapon = { name: 'Axe' };
    document.updateLayout();
    expect(names()).toEqual(['Axe', 'Alex']);
  });

  test('bindings are kept in files, and entries are not', async () => {
    const { VFS, ui, write, writeEntry, resourceManager } = setup();
    await writeEntry();
    const list = new UIVBox().set({ name: 'list', itemSource: '/assets/entry.zui', previewItems: 2 });
    list.addChild(new UISlider().set({ name: 'slider' })).bind('value', '{volume}', true);
    list.items = [{ name: 'Sword' }];
    const document = make(list);
    document.data = { volume: 0.5 };
    await document.whenReady();
    expect(list.children).toHaveLength(2);
    await write('/assets/hud.zui', document);
    const text = (await VFS.readFile('/assets/hud.zui', { encoding: 'utf8' })) as string;
    expect(text).not.toContain('Sword');
    expect(text.match(/"UIInstance"/g)).toBeNull();
    const loaded = await ui.load('/assets/hud.zui');
    const [binding] = loaded.get('slider').bindings;
    expect([binding.property, binding.source, binding.twoWay]).toEqual(['value', '{volume}', true]);
    expect(loaded.get('list', UIVBox).itemSource).toBe('/assets/entry.zui');
    // The editor shows what the list will look like
    const edited = await resourceManager.deserializeObject<UIDocument>(
      { designMode: true },
      JSON.parse(text).data
    );
    edited!.setTargetSize(800, 600);
    await edited!.whenReady();
    const entries = edited!.get('list', UIVBox).children.slice(1);
    expect(entries.map((entry) => (entry as UIInstance).get('title', UIText).text)).toEqual([
      'Sample',
      'Sample'
    ]);
    expect(JSON.stringify(await resourceManager.serializeObject(edited!))).toBe(
      JSON.stringify(JSON.parse(text).data)
    );
    const names = getUIBindableProperties(list);
    expect(names.slice(0, 2)).toEqual(['visible', 'items']);
    expect(names).toContain('spacing');
    expect(names).not.toContain('name');
  });
});
