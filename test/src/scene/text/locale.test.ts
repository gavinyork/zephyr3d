import { MemoryFS } from '@zephyr3d/base';
import type { LanguageData } from '../../../../libs/scene/src/text/locale';
import {
  LocaleManager,
  findSimilarLanguages,
  formatLanguage,
  parseLanguage
} from '../../../../libs/scene/src/text/locale';

type Files = Record<string, Partial<LanguageData>>;

async function setup(files: Files) {
  const VFS = new MemoryFS();
  const write = async (language: string, data: Partial<LanguageData>) => {
    const path = `/assets/languages/${language}.zlang`;
    await VFS.writeFile(path, JSON.stringify({ language, ...data }), { encoding: 'utf8', create: true });
    return path;
  };
  const paths: string[] = [];
  for (const [language, data] of Object.entries(files)) {
    paths.push(await write(language, data));
  }
  return { VFS, write, paths, locale: new LocaleManager(() => VFS) };
}

/** What a browser keeps, or refuses to */
function keepWith(getItem: (key: string) => string | null, setItem: (key: string, value: string) => void) {
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem, setItem }, configurable: true });
}

const navigatorProperty = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

/** Sets the languages of the browser. Not all versions of Node have a navigator. */
function speak(...languages: string[]) {
  Object.defineProperty(globalThis, 'navigator', { value: { languages }, configurable: true });
}

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
  Reflect.deleteProperty(globalThis, 'navigator');
  if (navigatorProperty) {
    Object.defineProperty(globalThis, 'navigator', navigatorProperty);
  }
  jest.restoreAllMocks();
});

describe('languages', () => {
  test('similar ones are found from the most exact one, and only those written the same way', () => {
    const all = ['en', 'zh-CN', 'zh-TW', 'zh-Hant', 'pt-PT', 'pt', 'en-GB'];
    expect(findSimilarLanguages('zh-HK', all)).toEqual(['zh-Hant', 'zh-TW']);
    expect(findSimilarLanguages('zh-Hans-CN', all)).toEqual(['zh-CN']);
    expect(findSimilarLanguages('zh', all)).toEqual(['zh-CN']);
    expect(findSimilarLanguages('pt-BR', all)).toEqual(['pt', 'pt-PT']);
    expect(findSimilarLanguages('en-US', all)).toEqual(['en', 'en-GB']);
    expect(findSimilarLanguages('fr', all)).toEqual([]);
    expect(findSimilarLanguages('sr-Latn', ['sr', 'sr-Latn-RS'])).toEqual(['sr-Latn-RS']);
  });
  test('files are written in the same order, without texts that are empty', () => {
    const data = parseLanguage('{ "language": "zh-cn", "texts": { "b": "2", "a": "1", "c": "", "d": 3 } }');
    expect(data).toEqual({
      language: 'zh-CN',
      name: '',
      font: '',
      fontFamily: '',
      texts: { a: '1', b: '2', c: '' },
      assets: {}
    });
    const text = formatLanguage(data);
    expect(Object.keys(JSON.parse(text).texts)).toEqual(['a', 'b']);
    expect(formatLanguage(parseLanguage(text))).toBe(text);
    expect(() => parseLanguage('{ "texts": {} }')).toThrow('does not say which language');
    expect(() => parseLanguage('{ "language": "zh_CN" }')).toThrow("'zh_CN' is not the name of a language");
  });
});

describe('LocaleManager', () => {
  test('starts with the language of the player', async () => {
    const { locale, paths } = await setup({ en: {}, 'zh-CN': { name: '简体中文' }, de: {} });
    speak('fr', 'zh-SG', 'de');
    await locale.setLanguages(paths);
    expect(locale.language).toBe('zh-CN');
    expect(locale.current.name).toBe('简体中文');
    expect(locale.languages.map(({ language }) => language)).toEqual(['en', 'zh-CN', 'de']);
    speak('fr');
    await locale.setLanguages(paths);
    expect(locale.language).toBe('en');
    await locale.setLanguages(paths, 'de-AT');
    expect(locale.language).toBe('de');
    await locale.setLanguages([]);
    expect([locale.language, locale.text('a')]).toEqual(['', 'a']);
  });
  test('what is missing comes from a similar language, then from the first one', async () => {
    const { locale, paths } = await setup({
      en: { texts: { a: 'A', b: 'B', c: 'C {n, plural, one {# thing} other {# things}}' } },
      de: { texts: { a: 'A-de', b: 'B-de' } },
      'de-AT': { texts: { a: 'A-at', c: '' } }
    });
    await locale.setLanguages(paths, 'de-AT');
    expect(['a', 'b'].map((key) => locale.text(key))).toEqual(['A-at', 'B-de']);
    // Numbers are written as in the language of the sentence
    expect(locale.text('c', { n: 1234.5 })).toBe('C 1,234.5 things');
    expect(warn).not.toHaveBeenCalled();
    expect([locale.text('nope'), locale.text('nope')]).toEqual(['nope', 'nope']);
    expect(warn.mock.calls).toEqual([["Locale: there is no text 'nope' in de-AT or de or en"]]);
    expect(locale.current.has('b')).toBe(true);
    expect(locale.current.has('toString')).toBe(false);
  });
  test('only the languages that are used are read', async () => {
    const { locale, VFS } = await setup({ en: {}, de: {}, 'zh-CN': {} });
    const read = jest.spyOn(VFS, 'readFile');
    const infos = ['en', 'de', 'zh-CN'].map((language) => ({
      language,
      name: language,
      file: `/assets/languages/${language}.zlang`
    }));
    await locale.setLanguages(infos, 'de');
    expect(read.mock.calls.map(([path]) => path)).toEqual([infos[1].file, infos[0].file]);
    await locale.setLanguage('zh-TW').catch((err) => expect(err.message).toContain("no language 'zh-TW'"));
    expect(locale.language).toBe('de');
    await locale.setLanguage('en');
    expect(read).toHaveBeenCalledTimes(2);
  });
  test('the last of several requests counts', async () => {
    const { locale, paths } = await setup({ en: {}, de: {}, fr: {} });
    await locale.setLanguages(paths, 'en');
    const changes: string[] = [];
    locale.on('change', ({ language }) => void changes.push(language));
    await Promise.all([locale.setLanguage('de'), locale.setLanguage('fr')]);
    await locale.setLanguage('fr');
    expect([locale.language, changes]).toEqual(['fr', ['fr']]);
  });
  test('starts with what the player chose the last time, unless told otherwise', async () => {
    speak('de');
    const kept: Map<string, string> = new Map();
    keepWith(
      (key) => kept.get(key) ?? null,
      (key, value) => kept.set(key, value)
    );
    const { locale, paths, VFS } = await setup({ en: {}, de: {}, 'zh-TW': {}, fr: {} });
    await locale.setLanguages(paths);
    await locale.setLanguage('fr');
    const start = async (language?: string, files = paths, storageKey?: string) => {
      const next = new LocaleManager(() => VFS);
      if (storageKey) {
        next.storageKey = storageKey;
      }
      await next.setLanguages(files, language);
      return next.language;
    };
    expect([locale.language, await start()]).toEqual(['fr', 'de']);
    await locale.setLanguage('zh-HK', true);
    expect([await start(), await start('en'), await start('ja')]).toEqual(['zh-TW', 'en', 'zh-TW']);
    // Another game, and one that does not have the language any more
    expect([await start('', paths, 'other'), await start('', paths.slice(0, 2))]).toEqual(['de', 'de']);
    // Chosen while it was shown already
    await locale.setLanguage('en');
    await locale.setLanguage('en', true);
    expect([await start(), kept.size]).toEqual(['en', 1]);
  });
  test('works in a page that may not keep anything', async () => {
    speak('en');
    const refuse = () => {
      throw new Error('denied');
    };
    keepWith(refuse, refuse);
    const { locale, paths } = await setup({ en: {}, de: {} });
    await locale.setLanguages(paths);
    await locale.setLanguage('de', true);
    expect(locale.language).toBe('de');
    expect(warn.mock.calls[0][0]).toContain('denied');
  });
  test('reads the files again', async () => {
    const { locale, paths, write } = await setup({ en: { texts: { a: 'A' } }, de: {} });
    await locale.setLanguages(paths, 'en');
    await write('en', { texts: { a: 'New' } });
    expect(locale.text('a')).toBe('A');
    await locale.reload();
    expect([locale.language, locale.text('a')]).toEqual(['en', 'New']);
  });
  test('languages can be given by a script instead of files', async () => {
    const { locale, paths } = await setup({ de: { texts: { a: 'A' } } });
    const en = { language: 'en', texts: { a: 'Hello', b: 'More' } };
    await locale.setLanguages(
      [en, ...paths, { language: 'fr-fr', name: 'Français', texts: { a: 'Salut' } }],
      'fr'
    );
    expect([locale.language, locale.current.name]).toEqual(['fr-FR', 'Français']);
    expect([locale.text('a'), locale.text('b')]).toEqual(['Salut', 'More']);
    await locale.setLanguage('de');
    expect(locale.text('a')).toBe('A');
    await locale.reload();
    await locale.setLanguage('en');
    expect(locale.text('a')).toBe('Hello');
    expect(locale.languages.map(({ file }) => !!file)).toEqual([false, true, false]);
  });
  test('a file that can not be read is left out', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { locale, paths, VFS } = await setup({ en: { texts: { a: 'A' } } });
    await VFS.writeFile('/assets/bad.zlang', '{', { encoding: 'utf8', create: true });
    await locale.setLanguages(['/assets/bad.zlang', '/assets/gone.zlang', ...paths]);
    expect([locale.language, locale.languages.length, error.mock.calls.length]).toEqual(['en', 1, 2]);
  });
  test('files and fonts are those of the language or a similar one, not of the first one', async () => {
    const { locale, paths } = await setup({
      ja: {
        font: '/assets/ja.ttf',
        fontFamily: 'Noto Sans JP',
        assets: { '/assets/logo.png': '/assets/logo_ja.png' }
      },
      'zh-Hant': { font: '/assets/tc.ttf', assets: { '/assets/logo.png': '/assets/logo_tc.png' } },
      'zh-TW': { assets: { '/assets/flag.png': '/assets/flag_tw.png' } }
    });
    await locale.setLanguages(paths, 'zh-TW');
    const { current } = locale;
    expect([current.font, current.fontFamily]).toEqual(['/assets/tc.ttf', '']);
    expect(locale.asset('/assets/flag.png')).toBe('/assets/flag_tw.png');
    expect(locale.asset('/assets/sub/../logo.png')).toBe('/assets/logo_tc.png');
    expect(locale.asset('/assets/other.png')).toBe('/assets/other.png');
    expect(locale.asset('')).toBe('');
  });
  test('a sentence that can not be read is shown as it is', async () => {
    const { locale, paths } = await setup({ en: { texts: { a: 'Gold: {gold' } } });
    await locale.setLanguages(paths);
    expect(locale.text('a', { gold: 1 })).toBe('Gold: {gold');
    expect(warn.mock.calls[0][0]).toContain("can not read 'a' in en: a '{' is not closed");
  });
});
