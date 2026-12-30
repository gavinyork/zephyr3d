import { MemoryFS } from '@zephyr3d/base';
import { setApp } from '../../../../libs/scene/src/app/api';
import type { LanguageData } from '../../../../libs/scene/src/text/locale';
import { LocaleManager } from '../../../../libs/scene/src/text/locale';
import { SystemFont } from '../../../../libs/scene/src/text/runtime/system_font';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import type { UIElement } from '../../../../libs/scene/src/ui/element';
import { UIInstance } from '../../../../libs/scene/src/ui/instance';
import { UIManager } from '../../../../libs/scene/src/ui/manager';
import { UIVBox } from '../../../../libs/scene/src/ui/panels';
import { UITextInput } from '../../../../libs/scene/src/ui/text_input';
import { UIBox, UIText } from '../../../../libs/scene/src/ui/widgets';
import { ResourceManager } from '../../../../libs/scene/src/utility/serialization/manager';

const TEXTS: Record<string, Partial<LanguageData>> = {
  en: {
    texts: {
      title: 'Harbour',
      gold: 'Gold: {gold}',
      bag: '{n, plural, =0 {nothing} one {# thing} other {# things}}',
      sword: 'Sword',
      search: 'Search'
    }
  },
  de: {
    fontFamily: 'Fraktur',
    texts: {
      title: 'Hafen',
      gold: 'Gold: {gold}',
      bag: '{n, plural, =0 {nichts} other {# Dinge}}',
      sword: 'Schwert'
    },
    assets: { '/assets/flag.zui': '/assets/flag_de.zui' }
  }
};

async function setup(language = 'en') {
  const VFS = new MemoryFS();
  const resourceManager = new ResourceManager(VFS);
  const locale = new LocaleManager(() => VFS);
  const engine = {
    VFS,
    resourceManager,
    locale,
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
  const write = (path: string, data: unknown) =>
    VFS.writeFile(path, JSON.stringify(data), { encoding: 'utf8', create: true });
  const save = async (path: string, document: UIDocument) => {
    const data = await resourceManager.serializeObject(document);
    await write(path, { type: 'UIDocument', data });
    return data;
  };
  for (const [name, data] of Object.entries(TEXTS)) {
    await write(`/assets/${name}.zlang`, { language: name, ...data });
  }
  await locale.setLanguages(['/assets/en.zlang', '/assets/de.zlang'], language);
  return { VFS, resourceManager, locale, ui, write, save };
}

function make(elements: UIElement[], designMode = false) {
  const root = new UIVBox();
  elements.forEach((element) => root.addChild(element));
  const document = new UIDocument(root, designMode);
  document.setTargetSize(800, 600);
  return document;
}

const keyed = (textKey: string) => new UIText().set({ textKey });

let warn: jest.SpyInstance;
let getFont: jest.SpyInstance;
beforeEach(() => {
  getFont = jest.spyOn(SystemFont, 'get').mockReturnValue({
    metrics: { unitsPerEm: 100, ascent: 80, descent: -20, lineGap: 0 },
    findGlyph: () => 1,
    getAdvance: () => 50,
    getKerning: () => 0
  } as unknown as SystemFont);
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('texts of the language files', () => {
  test('follow the language and the data', async () => {
    const { locale } = await setup();
    const [title, gold, bag] = [keyed('title'), keyed('gold'), keyed('bag')];
    bag.textArgs = { n: 1 };
    const search = new UITextInput().set({ placeholderKey: 'search' });
    const document = make([title, gold, bag, search]);
    const texts = () => {
      document.updateLayout();
      return [title.text, gold.text, bag.text, search.placeholder];
    };
    // Nothing that is not true before there are any data
    expect(texts()).toEqual(['Harbour', '', '1 thing', 'Search']);
    const data = { gold: 1234.5 };
    document.data = data;
    expect(texts()).toEqual(['Harbour', 'Gold: 1,234.5', '1 thing', 'Search']);
    const width = title.actualWidth;
    expect(title.desiredSize.width).toBe('Harbour'.length * 12);
    await locale.setLanguage('de');
    data.gold++;
    bag.textArgs = { n: 0 };
    expect(texts()).toEqual(['Hafen', 'Gold: 1.235,5', 'nichts', 'Search']);
    expect(title.desiredSize.width).toBe('Hafen'.length * 12);
    expect(title.actualWidth).toBe(width);
    expect(getFont.mock.calls[getFont.mock.calls.length - 1][0].family).toBe('Fraktur');
    // A text of its own takes the place of the key
    title.text = 'Mine';
    expect([texts()[0], title.textKey]).toEqual(['Mine', '']);
    title.textKey = 'title';
    expect(texts()[0]).toBe('Hafen');
    title.textKey = '';
    expect(texts()[0]).toBe('');
    expect(warn).not.toHaveBeenCalled();
  });
  test('tell what is wrong once', async () => {
    await setup();
    const document = make([keyed('nope'), keyed('gold').set({ name: 'gold' })]);
    document.data = { glod: 1 };
    for (let i = 0; i < 3; i++) {
      document.updateLayout();
    }
    const [nope, gold] = (document.root as UIVBox).children as UIText[];
    expect([nope.text, gold.text]).toEqual(['nope', 'Gold: ']);
    expect(warn.mock.calls.map(([text]) => text)).toEqual([
      "Locale: there is no text 'nope' in en",
      "UI: 'gold' has the text 'gold': the data have no 'gold', there are glod"
    ]);
  });
  test('the key can come from the data, and numbers of bindings follow the language', async () => {
    const { locale } = await setup();
    const name = new UIText().set({ text: 'Sample' }).bind('textKey', '{nameKey}');
    const price = new UIText().bind('text', '{price}');
    const line = new UIText().bind('text', '{line}');
    const document = make([name, price, line]);
    document.updateLayout();
    expect(name.text).toBe('');
    const item = {
      nameKey: 'sword' as string | null,
      price: 1000,
      get line() {
        return locale.text('bag', { n: 2 });
      }
    };
    document.data = item;
    const texts = () => {
      document.updateLayout();
      return [name.text, price.text, line.text];
    };
    expect(texts()).toEqual(['Sword', '1,000', '2 things']);
    await locale.setLanguage('de');
    expect(texts()).toEqual(['Schwert', '1.000', '2 Dinge']);
    item.nameKey = null;
    expect(texts()[0]).toBe('');
  });
  test('the editor shows the names of the values', async () => {
    await setup();
    const document = make([keyed('gold'), keyed('bag')], true);
    document.updateLayout();
    expect((document.root as UIVBox).children.map((e) => (e as UIText).text)).toEqual([
      'Gold: {gold}',
      '{n} things'
    ]);
  });
  test('only the key is saved', async () => {
    const { save, ui } = await setup('de');
    const document = make([
      keyed('title').set({ name: 'a' }),
      new UIText().set({ name: 'b', text: 'As it is' }),
      new UITextInput().set({ name: 'c', placeholderKey: 'title' })
    ]);
    document.updateLayout();
    const data = JSON.stringify(await save('/assets/a.zui', document));
    expect(data).toContain('"TextKey":"title"');
    expect(data).not.toContain('Hafen');
    const loaded = await ui.load('/assets/a.zui');
    expect([loaded.get('a', UIText).text, loaded.get('b', UIText).text]).toEqual(['Hafen', 'As it is']);
    expect(loaded.get('c', UITextInput).placeholder).toBe('Hafen');
  });
});

describe('documents', () => {
  test('one can be shown in another language', async () => {
    const { locale } = await setup();
    const texts = [keyed('title'), keyed('title')];
    const [a, b] = texts.map((text) => make([text]));
    b.locale = await locale.load('de');
    a.updateLayout();
    b.updateLayout();
    expect(texts.map(({ text }) => text)).toEqual(['Harbour', 'Hafen']);
    b.locale = null;
    b.updateLayout();
    expect(texts[1].text).toBe('Harbour');
  });
  test('show the files of the language', async () => {
    const { locale, save } = await setup();
    for (const name of ['flag', 'flag_de']) {
      await save(`/assets/${name}.zui`, new UIDocument(new UIBox().set({ name })));
    }
    const instance = new UIInstance().set({ source: '/assets/flag.zui' });
    const document = make([instance]);
    await document.whenReady();
    expect(instance.content?.name).toBe('flag');
    await locale.setLanguage('de');
    await document.whenReady();
    expect(instance.content?.name).toBe('flag_de');
    expect(instance.source).toBe('/assets/flag.zui');
    expect(document.reloadAsset('/assets/flag_de.zui')).toBe(true);
    await document.whenReady();
    await locale.setLanguage('en');
    await document.whenReady();
    expect(instance.content?.name).toBe('flag');
  });
});
