import type { Nullable, VFS } from '@zephyr3d/base';
import { Observable } from '@zephyr3d/base';
import type { MessageArguments } from './message_format';
import { MessageFormat } from './message_format';

/** Extension of the files with the texts of one language. @public */
export const LANGUAGE_EXTENSION = '.zlang';

/** Whether a file has the texts of a language, by its path. @public */
export function isLanguagePath(path: string) {
  return path.toLowerCase().endsWith(LANGUAGE_EXTENSION);
}

/** What is in a `.zlang` file. @public */
export type LanguageData = {
  /** The language as in `en`, `pt-BR` or `zh-CN` */
  language: string;
  /** What the language is called by those who speak it, to choose it from a list */
  name: string;
  /** Font file for characters the fonts of the interface do not have */
  font: string;
  /** Font of the system for them, as CSS font families */
  fontFamily: string;
  /** Sentences as in {@link MessageFormat}, by their keys */
  texts: Record<string, string>;
  /** Files to use instead of others, by the paths of these, such as an image with something written on it */
  assets: Record<string, string>;
};

/** A language a project has. @public */
export type LanguageInfo = Pick<LanguageData, 'language' | 'name'> & {
  /** Path of its `.zlang` file, empty if it was given by a script */
  file: string;
};

/**
 * Where a language comes from: the path of its `.zlang` file, the same with what is known about it, or all of
 * it for a game that has its texts in scripts.
 *
 * @public
 */
export type LanguageSource =
  | string
  | LanguageInfo
  | (Partial<LanguageData> & Pick<LanguageData, 'language' | 'texts'>);

/**
 * Reads what is in a `.zlang` file.
 *
 * @throws If it is not one
 * @public
 */
export function parseLanguage(content: string): LanguageData {
  return getLanguageData(JSON.parse(content));
}

function getLanguageData(data: Nullable<Partial<LanguageData>>): LanguageData {
  if (!data || typeof data !== 'object' || typeof data.language !== 'string' || !data.language) {
    throw new Error('it does not say which language it is for');
  }
  return {
    language: canonicalizeLanguage(data.language),
    name: getString(data.name),
    font: getString(data.font),
    fontFamily: getString(data.fontFamily),
    texts: getStrings(data.texts),
    assets: getStrings(data.assets)
  };
}

/**
 * Makes the content of a `.zlang` file. Always in the same order, so that two versions of it can be compared.
 *
 * @public
 */
export function formatLanguage({ language, name, font, fontFamily, texts, assets }: LanguageData): string {
  const sort = (values: Record<string, string>) =>
    Object.fromEntries(
      Object.keys(values)
        .filter((key) => values[key] !== '')
        .sort()
        .map((key) => [key, values[key]])
    );
  const data: LanguageData = { language, name, font, fontFamily, texts: sort(texts), assets: sort(assets) };
  return `${JSON.stringify(data, null, 2)}\n`;
}

/**
 * Writes the name of a language the usual way, as in `zh-CN` for `zh-cn`.
 *
 * @throws If it can not be one, as `zh_CN`
 * @public
 */
export function canonicalizeLanguage(language: string): string {
  try {
    return Intl.getCanonicalLocales(language)[0];
  } catch {
    throw new Error(`'${language}' is not the name of a language, these are such as en, pt-BR or zh-CN`);
  }
}

const getString = (value: unknown) => (typeof value === 'string' ? value : '');

function getStrings(values: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  );
}

type LanguageParts = { code: string; script: string; names: string[] };

/** The language, how it is written, and the names it goes by from the most to the least exact one */
function getLanguageParts(language: string): LanguageParts {
  const { language: code, script = '', region = '' } = new Intl.Locale(language).maximize();
  const names = [[code, script, region], [code, region], [code, script], [code]].map((parts) =>
    parts.filter((part) => !!part).join('-')
  );
  return { code: code ?? '', script, names: [...new Set([language, ...names])] };
}

/**
 * Finds the languages that someone who speaks one can read as well, from the most to the least similar one:
 * for `zh-HK` that is `zh-Hant`, and then `zh-TW`, but not `zh-CN`, which is written in another way.
 *
 * @param language - What is asked for
 * @param languages - What there is
 * @public
 */
export function findSimilarLanguages(language: string, languages: readonly string[]): string[] {
  const wanted = getLanguageParts(language);
  const similar = languages.filter((other) => {
    const { code, script } = getLanguageParts(other);
    return code === wanted.code && script === wanted.script;
  });
  const rank = (other: string) => {
    const index = wanted.names.indexOf(other);
    return index < 0 ? wanted.names.length : index;
  };
  return similar.sort((a, b) => rank(a) - rank(b));
}

/**
 * A sentence of a {@link Locale}
 * @public
 */
export interface LocaleMessage {
  /** The language it is in, which is another one where it was not translated */
  readonly language: string;
  /** The sentence as it is in the file */
  readonly source: string;
  /** Names of the values it needs */
  readonly names: readonly string[];
  /** Puts values into it */
  format(args?: MessageArguments): string;
}

/**
 * The texts of a language, and what else is different in it. Where something was not translated it has that of
 * a similar language, or else of the first language of the project.
 *
 * It does not change: another language, or one that was edited, is another object. See {@link LocaleManager}.
 *
 * @public
 */
export class Locale {
  private readonly _files: readonly LanguageData[];
  /** Those of the files that are in the language itself or a similar one */
  private readonly _similar: readonly LanguageData[];
  private readonly _resolve: (path: string) => string;
  private readonly _messages: Map<string, Nullable<LocaleMessage>> = new Map();
  private readonly _assets: Map<string, string> = new Map();
  private readonly _usedAssets: Map<string, string> = new Map();
  private _keys: Nullable<string[]> = null;
  /**
   * @param files - The language, and those to take from what it does not have
   * @param resolve - Gives paths of the same file the same form
   */
  constructor(files: readonly LanguageData[] = [], resolve: (path: string) => string = (path) => path) {
    this._files = files;
    this._resolve = resolve;
    const names = files.map(({ language }) => language);
    const similar = names.length > 0 ? findSimilarLanguages(names[0], names) : [];
    this._similar = files.filter(({ language }) => similar.includes(language));
    for (const { assets } of [...this._similar].reverse()) {
      for (const [path, other] of Object.entries(assets)) {
        if (path && other) {
          this._assets.set(resolve(path), other);
        }
      }
    }
  }
  /** The language, as in `zh-CN`. Empty in a project without any. */
  get language(): string {
    return this._files[0]?.language ?? '';
  }
  /** What the language is called by those who speak it */
  get name(): string {
    return this._files[0]?.name || this.language;
  }
  /** Font file for characters the fonts of the interface do not have, empty if there is none */
  get font(): string {
    return this._similar.find(({ font }) => !!font)?.font ?? '';
  }
  /** Font of the system for them, empty if there is none */
  get fontFamily(): string {
    return this._similar.find(({ fontFamily }) => !!fontFamily)?.fontFamily ?? '';
  }
  /** The keys of all texts, those in this language and those in one it falls back to */
  get keys(): readonly string[] {
    this._keys ??= [...new Set(this._files.flatMap(({ texts }) => Object.keys(texts)))].sort();
    return this._keys;
  }
  /** Whether there is a text for a key, in this language or in one it falls back to */
  has(key: string): boolean {
    return this._files.some(({ texts }) => hasText(texts, key));
  }
  /**
   * Gets a text with values in it.
   *
   * @param key - Its key in the language files
   * @param args - The values it needs, by the names in its braces
   * @returns The key if there is no such text, which is also told in the console
   */
  text(key: string, args?: MessageArguments): string {
    return this.getMessage(key)?.format(args) ?? key;
  }
  /** Gets a sentence without values, null if there is none. That is told in the console once. */
  getMessage(key: string): Nullable<LocaleMessage> {
    let message = this._messages.get(key);
    if (message === undefined) {
      const file = this._files.find(({ texts }) => hasText(texts, key));
      message = file ? createMessage(file.texts[key], file.language, key) : null;
      if (!message) {
        const names = this._files.map(({ language }) => language).join(' or ');
        console.warn(
          `Locale: there is no text '${key}' ${names ? `in ${names}` : 'for there is no language'}`
        );
      }
      this._messages.set(key, message);
    }
    return message;
  }
  /**
   * Finds out which file to use for this language.
   *
   * @param path - A file, such as an image with something written on it
   * @returns That of the language if it has one instead, or else the same file
   */
  asset(path: string): string {
    if (this._assets.size === 0 || !path) {
      return path;
    }
    let used = this._usedAssets.get(path);
    if (used === undefined) {
      used = this._assets.get(this._resolve(path)) ?? path;
      this._usedAssets.set(path, used);
    }
    return used;
  }
}

function hasText(texts: Record<string, string>, key: string) {
  return Object.prototype.hasOwnProperty.call(texts, key) && texts[key] !== '';
}

function createMessage(source: string, language: string, key: string): LocaleMessage {
  try {
    const format = new MessageFormat(source);
    return { language, source, names: format.names, format: (args) => format.format(args, language) };
  } catch (err) {
    console.warn(`Locale: can not read '${key}' in ${language}: ${err instanceof Error ? err.message : err}`);
    return { language, source, names: [], format: () => source };
  }
}

/** @public */
export type LocaleEventMap = {
  /** Everything has to be shown in another language, or some of its texts are different now */
  change: [locale: Locale];
};

/**
 * The languages of a project and the one that is used, available as {@link Engine.locale}.
 *
 * Interfaces follow it by themselves, see {@link UIText.textKey}. For everything else, such as sounds or
 * text in the scene, there is an event.
 *
 * @example
 * ```ts
 * const { locale } = getEngine();
 * await locale.setLanguage('en');
 * console.log(locale.text('shop.bought', { item: 'Sword', n: 2 }));
 * locale.on('change', () => sign.text = locale.text('sign.harbour'));
 * ```
 *
 * @public
 */
export class LocaleManager extends Observable<LocaleEventMap> {
  private readonly _getVFS: () => VFS;
  private _languages: readonly LanguageInfo[] = [];
  private _current = new Locale();
  /** Those that were read, by their paths */
  private _files: Map<string, Promise<LanguageData>> = new Map();
  /** Those given by a script, by their names */
  private _given: Map<string, LanguageData> = new Map();
  /** Changes with each request, for only the last one counts */
  private _request: Nullable<object> = null;
  private _storageKey: Nullable<string> = null;
  /** @internal */
  constructor(getVFS: () => VFS) {
    super();
    this._getVFS = getVFS;
  }
  /** The languages of the project. The first one is used where something was not translated. */
  get languages(): readonly LanguageInfo[] {
    return this._languages;
  }
  /** The language that is used, as in `zh-CN`. Empty in a project without any. */
  get language(): string {
    return this._current.language;
  }
  /** The texts of the language that is used */
  get current(): Locale {
    return this._current;
  }
  /**
   * The name under which the browser keeps the language the player chose, see {@link LocaleManager.setLanguage}.
   * By default each directory of a site has one of its own, for there may be another game beside this one. To
   * be set before {@link LocaleManager.setLanguages}.
   */
  get storageKey(): string {
    this._storageKey ??= getDefaultStorageKey();
    return this._storageKey;
  }
  set storageKey(value: string) {
    this._storageKey = value;
  }
  /** That of the languages of the project the player understands best, by the settings of the browser */
  get preferredLanguage(): string {
    const wanted = typeof navigator === 'undefined' ? [] : (navigator.languages ?? [navigator.language]);
    for (const language of wanted) {
      const found = language && this.findLanguage(language);
      if (found) {
        return found;
      }
    }
    return this._languages[0]?.language ?? '';
  }
  /**
   * Says which languages there are. In a project made with the editor that is done before the first scene is
   * loaded, with those in its settings.
   *
   * @param languages - The `.zlang` files, or the languages themselves. Files given with what they are for are
   * not read before they are used.
   * @param language - The one to use. When omitted, or when there is none like it, that is the one the player
   * chose the last time, or else {@link LocaleManager.preferredLanguage}.
   */
  async setLanguages(languages: readonly LanguageSource[], language?: string): Promise<void> {
    const request = (this._request = {});
    const files: Map<string, Promise<LanguageData>> = new Map();
    const given: Map<string, LanguageData> = new Map();
    const infos = await Promise.all(
      languages.map(async (source): Promise<Nullable<LanguageInfo>> => {
        if (typeof source === 'object' && 'file' in source) {
          return { ...source, language: canonicalizeLanguage(source.language) };
        }
        if (typeof source === 'object') {
          const data = getLanguageData(source);
          given.set(data.language, data);
          return { language: data.language, name: data.name, file: '' };
        }
        try {
          const { language, name } = await this.readFile(source, files);
          return { language, name, file: source };
        } catch (err) {
          console.error(getMessage(err));
          return null;
        }
      })
    );
    if (this._request !== request) {
      return;
    }
    this._files = files;
    this._given = given;
    this._languages = infos.filter((info) => !!info);
    const wanted =
      (language && this.findLanguage(language)) ||
      this.findLanguage(readChoice(this.storageKey)) ||
      this.preferredLanguage;
    const locale = wanted ? await this.load(wanted) : new Locale();
    if (this._request === request) {
      this.use(locale);
    }
  }
  /**
   * Shows everything in another language. Texts change at once, images and fonts when they are loaded.
   *
   * @param language - As in `zh-CN`. A similar one is used if the project does not have it.
   * @param save - Whether to start with it the next time as well, for a choice of the player
   * @throws If the project has nothing like it, or if the file can not be read
   */
  async setLanguage(language: string, save = false): Promise<void> {
    const request = (this._request = {});
    const locale = await this.load(language);
    if (this._request !== request) {
      return;
    }
    if (save) {
      saveChoice(this.storageKey, locale.language);
    }
    if (locale.language !== this.language) {
      this.use(locale);
    }
  }
  /** Finds that of the languages of the project that is most like another one, null if there is none */
  findLanguage(language: string): Nullable<string> {
    const languages = this._languages.map(({ language }) => language);
    try {
      return findSimilarLanguages(language, languages)[0] ?? null;
    } catch {
      return null;
    }
  }
  /**
   * Loads the texts of a language without using them, to show only one {@link UIDocument} in it.
   *
   * @param language - As in `zh-CN`
   * @throws If the project has nothing like it, or if the file can not be read
   */
  async load(language: string): Promise<Locale> {
    const found = this.findLanguage(language);
    if (!found) {
      const names = this._languages.map(({ language }) => language).join(', ');
      throw new Error(
        `The project has no language '${language}', ${names ? `there are ${names}` : 'there are none'}`
      );
    }
    const languages = this._languages.map(({ language }) => language);
    const wanted = new Set([...findSimilarLanguages(found, languages), languages[0]]);
    const [first, ...others] = [...wanted].map(
      (language) =>
        this._given.get(language) ??
        this.readFile(this._languages.find((info) => info.language === language)!.file, this._files)
    );
    const files = [await first];
    for (const other of others) {
      try {
        files.push(await other);
      } catch (err) {
        console.error(getMessage(err));
      }
    }
    const VFS = this._getVFS();
    return new Locale(files, (path) => VFS.resolvePath(VFS.normalizePath(path)));
  }
  /** Reads the files again, after they were changed */
  async reload(): Promise<void> {
    await this.setLanguages(
      this._languages.map(({ language, file }) => this._given.get(language) ?? file),
      this.language
    );
  }
  /** The same as {@link Locale.text} of the language that is used */
  text(key: string, args?: MessageArguments): string {
    return this._current.text(key, args);
  }
  /** The same as {@link Locale.asset} of the language that is used */
  asset(path: string): string {
    return this._current.asset(path);
  }
  private use(locale: Locale) {
    this._current = locale;
    this.dispatchEvent('change', locale);
  }
  private readFile(path: string, files: Map<string, Promise<LanguageData>>): Promise<LanguageData> {
    let file = files.get(path);
    if (!file) {
      file = this._getVFS()
        .readFile(path, { encoding: 'utf8' })
        .then((content) => parseLanguage(content as string))
        .catch((err) => {
          // It may be there the next time
          files.delete(path);
          throw new Error(`Can not load the language '${path}': ${getMessage(err)}`);
        });
      files.set(path, file);
    }
    return file;
  }
}

const getMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

function getDefaultStorageKey() {
  let directory = '';
  try {
    directory = new URL('.', document.baseURI).pathname;
  } catch {
    // No page, or one without an address
  }
  return `zephyr3d.language:${directory}`;
}

// A page in a frame, or one whose visitors do not want it, may not keep anything
function readChoice(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function saveChoice(key: string, language: string) {
  try {
    localStorage.setItem(key, language);
  } catch (err) {
    console.warn(`Locale: the browser does not keep the choice of the language: ${getMessage(err)}`);
  }
}
