import { MemoryFS } from '@zephyr3d/base';
import type { LanguageData } from '@zephyr3d/scene';
import { ResourceManager, UIBinding, UICanvas, UIDocument, UIText, UITextInput } from '@zephyr3d/scene';
import { setApp } from '../../../libs/scene/src/app/api';
import { LocaleManager } from '../../../libs/scene/src/text/locale';
import { SystemFont } from '../../../libs/scene/src/text/runtime/system_font';
import type { SessionFile } from '../../../utility/editor/src/core/services/assetsession';
import {
  importLanguageCSV,
  readLanguageCSV,
  writeLanguageCSV
} from '../../../utility/editor/src/core/services/languagecsv';
import {
  LanguageEditSession,
  countUntranslated,
  findLanguageIssues,
  formatLanguageFiles,
  renameTextKeys
} from '../../../utility/editor/src/core/services/languagesession';
import { getOwnMessage, suggestTextKey } from '../../../utility/editor/src/core/services/languagetexts';
import { checkUIDocument } from '../../../utility/editor/src/core/services/uicheck';

const VFS = new MemoryFS();
const locale = new LocaleManager(() => VFS);
setApp({
  engine: {
    VFS,
    locale,
    resourceManager: new ResourceManager(VFS),
    ui: { theme: '', font: '', fontFamily: '' },
    msdfTextAtlasManager: { whenReady: async () => {}, getAtlas: () => ({ ensureGlyph: () => null }) }
  }
} as any);

let warn: jest.SpyInstance;
beforeEach(() => {
  // Each character is half as wide as the font is high
  jest.spyOn(SystemFont, 'get').mockReturnValue({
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

type Languages = Record<string, Partial<LanguageData>>;

const toFiles = (languages: Languages) =>
  formatLanguageFiles({
    files: Object.entries(languages).map(([language, data]) => ({
      path: `/assets/languages/${language}.zlang`,
      language,
      name: '',
      font: '',
      fontFamily: '',
      texts: {},
      assets: {},
      ...data
    }))
  });

async function edit(languages: Languages) {
  const file: SessionFile & { text: string } = {
    path: 'Languages',
    text: toFiles(languages),
    readText: async () => file.text,
    write: async (text) => void (file.text = text),
    dispose: () => {}
  };
  const renames: Record<string, string>[] = [];
  const session = await LanguageEditSession.load(file, {
    renameKeys: async (keys) => {
      renames.push(Object.fromEntries(keys));
      return { rewritten: [], scripts: [] };
    }
  });
  const read = (language: string): LanguageData =>
    JSON.parse(file.text).files.find((item: LanguageData) => item.language === language);
  return { file, session, renames, read };
}

const SAMPLE: Languages = {
  en: { name: 'English', texts: { 'menu.start': 'Start', 'menu.quit': 'Quit', gold: 'Gold: {gold}' } },
  de: { texts: { 'menu.start': 'Starten', gold: 'Gold: {money}' } }
};

describe('the languages of a project as one table', () => {
  test('texts are changed, undone and written into the file of their language', async () => {
    const { session, read, file } = await edit(SAMPLE);
    const saved = file.text;
    expect(session.table.rows.map(({ key }) => key)).toEqual(['gold', 'menu.quit', 'menu.start']);
    expect([countUntranslated(session.table, 'en'), countUntranslated(session.table, 'de')]).toEqual([0, 1]);
    await session.edit('Translate', 'agent', () => {
      session.findRow('menu.quit')!.texts.de = 'Beenden';
      session.addRow('a.new').texts.en = 'New';
    });
    expect([session.dirty, session.dirtyByAgentOnly]).toEqual([true, true]);
    await session.save();
    expect(read('de').texts).toEqual({
      gold: 'Gold: {money}',
      'menu.quit': 'Beenden',
      'menu.start': 'Starten'
    });
    expect(Object.keys(read('en').texts)).toEqual(['a.new', 'gold', 'menu.quit', 'menu.start']);
    await session.undo();
    expect(session.findRow('a.new')).toBeNull();
    await session.save();
    expect(file.text).toBe(saved);
  });
  test('a key is the same text after it was renamed, also when that is undone', async () => {
    const { session, renames } = await edit(SAMPLE);
    await session.edit('Rename', 'user', () => {
      session.findRow('gold')!.key = 'hud.gold';
    });
    expect(renames).toEqual([]);
    await session.save();
    expect(renames).toEqual([{ gold: 'hud.gold' }]);
    await session.undo();
    await session.save();
    expect(renames[1]).toEqual({ 'hud.gold': 'gold' });
    // Two texts exchange their keys
    await session.edit('Exchange', 'user', () => {
      session.findRow('gold')!.key = 'x';
      session.findRow('menu.quit')!.key = 'gold';
      session.findRow('x')!.key = 'menu.quit';
    });
    await session.save();
    expect(renames[2]).toEqual({ gold: 'menu.quit', 'menu.quit': 'gold' });
    // A new text with a key that another one had is no renamed one
    await session.edit('Replace', 'user', (table) => {
      table.rows = table.rows.filter(({ key }) => key !== 'gold');
      session.addRow('gold').texts.en = 'Other';
    });
    await session.save();
    expect(renames).toHaveLength(3);
  });
  test('the same key or language can not be there twice, and nothing is changed then', async () => {
    const { session } = await edit(SAMPLE);
    const data = session.getData();
    await expect(session.edit('Add', 'user', () => session.addRow('gold'))).rejects.toThrow(
      "There is a text 'gold' already"
    );
    await expect(session.edit('Add', 'user', () => session.addRow('  '))).rejects.toThrow('needs a key');
    await expect(
      session.edit('Add', 'user', () => {
        session.findRow('gold')!.texts.en = 'Changed';
        session.addLanguage('DE', '/assets/other.zlang');
      })
    ).rejects.toThrow("There is the language 'de' already");
    expect(session.getData()).toBe(data);
    expect(session.dirty).toBe(false);
  });
  test('languages are added with what they have, and taken out', async () => {
    const { session, file, read } = await edit(SAMPLE);
    await session.edit('Add', 'user', () => {
      session.addLanguage('fr', '/assets/languages/fr.zlang');
      session.addLanguage('zh-cn', '/assets/zh.zlang', {
        language: 'zh-CN',
        name: '中文',
        font: '/assets/f.ttf',
        fontFamily: '',
        texts: { gold: '金币', extra: '另外' },
        assets: {}
      });
    });
    expect(session.table.languages.map(({ language, name }) => [language, name])).toEqual([
      ['en', 'English'],
      ['de', ''],
      ['fr', 'français'],
      ['zh-CN', '中文']
    ]);
    expect(session.findRow('gold')!.texts['zh-CN']).toBe('金币');
    await session.save();
    expect(read('zh-CN')).toMatchObject({ path: '/assets/zh.zlang', texts: { extra: '另外', gold: '金币' } });
    await session.edit('Remove', 'user', () => session.removeLanguage('de'));
    await session.save();
    expect(JSON.parse(file.text).files.map(({ language }: LanguageData) => language)).toEqual([
      'en',
      'fr',
      'zh-CN'
    ]);
    expect(session.findRow('menu.start')!.texts).toEqual({ en: 'Start' });
  });
  test('files changed by something else are taken over, with the texts keeping their identity', async () => {
    const { session, file, renames } = await edit(SAMPLE);
    file.text = toFiles({ ...SAMPLE, de: { texts: { gold: 'Neu' } } });
    await session.fileChanged();
    expect(session.findRow('gold')!.texts.de).toBe('Neu');
    expect([session.dirty, session.conflict]).toEqual([false, false]);
    await session.edit('Rename', 'user', () => {
      session.findRow('gold')!.key = 'coins';
    });
    file.text = toFiles(SAMPLE);
    await session.fileChanged();
    expect(session.conflict).toBe(true);
    await session.save();
    expect(renames).toEqual([{ gold: 'coins' }]);
  });
  test('sentences that can go wrong are found', async () => {
    const { session } = await edit({
      en: { texts: { a: '{n} of {max}', b: 'fine', c: '{n, plural, one {x}}' } },
      de: { texts: { a: '{n}', b: '{who}' } }
    });
    const issues = findLanguageIssues(session.table);
    expect(issues.map(({ key, language }) => `${key} ${language}`)).toEqual(['a de', 'b de', 'c en']);
    expect(issues[0].message).toBe('does not have {max}, other than en');
    expect(issues[1].message).toBe('has {who}, other than en');
    expect(findLanguageIssues(session.table, new Set(['b']))).toHaveLength(1);
  });
});

describe('spreadsheets', () => {
  test('everything that is written is read again', async () => {
    const texts = { a: 'One, "two"\nthree', b: ' spaces ', c: "it's; {x}" };
    const { session } = await edit({ en: { texts }, de: { texts: { a: 'Eins' } } });
    const content = writeLanguageCSV(session.table);
    expect(content.startsWith('\ufeffkey,en,de\r\n')).toBe(true);
    expect(Object.fromEntries(readLanguageCSV(content))).toEqual({
      a: { en: texts.a, de: 'Eins' },
      b: { en: texts.b },
      c: { en: texts.c }
    });
  });
  test('texts are taken over, those that are empty stay', async () => {
    const { session } = await edit(SAMPLE);
    const result = await session.edit('Import', 'user', (table) =>
      importLanguageCSV(table, 'Key;de\nmenu.quit;Beenden\nmenu.start;\n\nnew.one;"Neu"\n', (key) =>
        session.addRow(key)
      )
    );
    expect(result).toEqual({ changed: 2, added: 1 });
    expect(session.findRow('menu.start')!.texts.de).toBe('Starten');
    expect(session.findRow('new.one')!.texts).toEqual({ de: 'Neu' });
    const importing = (content: string) => () =>
      importLanguageCSV(session.table, content, () => ({ texts: {} }));
    expect(importing('name,en\na,b')).toThrow("has to be 'key'");
    expect(importing('key,fr\na,b')).toThrow("does not have the language 'fr'");
    expect(importing('key,en\na,b\na,c')).toThrow("two lines for 'a'");
  });
});

describe('texts of interfaces', () => {
  const text = (properties: Partial<UIText>) => Object.assign(new UIText(), properties);
  const bound = (source: string, property = 'text') => {
    const element = text({ text: '0' });
    element.bindings = [new UIBinding(property, source)];
    return element;
  };
  test('what there is to translate', () => {
    expect(getOwnMessage(text({ text: 'Start' }))).toBe('Start');
    expect(getOwnMessage(text({ text: '100%' }))).toBe('');
    expect(getOwnMessage(text({ text: "it's {x}" }))).toBe("it''s '{'x'}'");
    expect(getOwnMessage(text({ textKey: 'a' }))).toBe('');
    expect(getOwnMessage(bound('{name}'))).toBe('');
    expect(getOwnMessage(bound('{hp}/{max, number, integer}'))).toBe('');
    expect(getOwnMessage(bound('Gold: {gold}'))).toBe('Gold: {gold}');
    expect(getOwnMessage(bound('{n, plural, one {# coin} other {# coins}}'))).toContain('plural');
    expect(getOwnMessage(bound('{item.key}', 'textKey'))).toBe('');
    const input = new UITextInput();
    input.placeholder = 'Name';
    expect(getOwnMessage(input)).toBe('Name');
    expect(getOwnMessage(new UICanvas())).toBe('');
  });
  test('keys are made up from the names of the file and of the element', async () => {
    const { session } = await edit(SAMPLE);
    const canvas = new UICanvas();
    canvas.name = 'startButton';
    const element = canvas.addChild(text({ text: 'Go' }));
    expect(suggestTextKey(element, '/assets/ui/MainMenu.zui', session.table)).toBe('main_menu.start_button');
    canvas.name = 'start';
    expect(suggestTextKey(element, '/assets/ui/menu.zui', session.table)).toBe('menu.start_2');
  });
  test('keys are renamed in files', () => {
    const file = JSON.stringify({ a: [{ TextKey: 'x', Text: 'x' }, { PlaceholderKey: 'y' }], TextKey: 'z' });
    const renamed = renameTextKeys(
      file,
      new Map([
        ['x', 'y'],
        ['y', 'x']
      ])
    );
    expect(JSON.parse(renamed)).toEqual({
      a: [{ TextKey: 'y', Text: 'x' }, { PlaceholderKey: 'x' }],
      TextKey: 'z'
    });
    expect(renameTextKeys(file, new Map([['other', 'x']]))).toBe(file);
  });
  test('the check looks at all languages', async () => {
    const { session } = await edit({
      en: { texts: { go: 'Go', gold: '{gold}', only: 'Only here' } },
      'de-AT': { texts: { go: 'A much longer text that has no room', gold: '{money}' } }
    });
    await locale.setLanguages(JSON.parse(toFilesText(session)).files, 'en');
    const root = new UICanvas();
    for (const [i, key] of ['go', 'gold', 'only', 'gone'].entries()) {
      const element = root.addChild(text({ textKey: key, name: key, overflow: 'ellipsis', wrap: false }));
      (element.slot as any).offsets = [10, 10 + i * 40, 90, 30];
    }
    const document = new UIDocument(root, true);
    const languages = {
      locales: [await locale.load('en'), await locale.load('de-AT')] as any,
      table: session.table
    };
    const issues = await checkUIDocument(document, [[1920, 1080]], VFS, undefined, languages);
    const found = issues.map(({ kind, name, languages }) => [kind, name, ...languages]);
    expect(found).toContainEqual(['truncated', 'go', 'de-AT']);
    expect(found).toContainEqual(['missing_text', 'gone']);
    expect(found).toContainEqual(['untranslated', '', 'de-AT']);
    expect(found).toContainEqual(['bad_text', 'gold', 'de-AT']);
    expect(issues.find(({ kind }) => kind === 'untranslated')!.message).toContain('de-AT: only');
    expect(document.locale).toBeNull();
    expect(warn).toHaveBeenCalledWith("Locale: there is no text 'gone' in en");
    document.dispose();
  });
});

function toFilesText(session: LanguageEditSession) {
  const { languages, rows } = session.table;
  return toFiles(
    Object.fromEntries(
      languages.map(({ language }) => [
        language,
        {
          texts: Object.fromEntries(
            rows.filter(({ texts }) => !!texts[language]).map(({ key, texts }) => [key, texts[language]])
          )
        }
      ])
    )
  );
}
