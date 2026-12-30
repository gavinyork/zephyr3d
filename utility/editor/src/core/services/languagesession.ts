import type { LanguageData } from '@zephyr3d/scene';
import { MessageFormat, canonicalizeLanguage, formatLanguage, parseLanguage } from '@zephyr3d/scene';
import type { CommandOrigin } from '../command';
import type { SessionFile } from './assetsession';
import { AssetSession, toCurrentPaths } from './assetsession';

/** A language of the table, without its texts */
export type LanguageEntry = Omit<LanguageData, 'texts'> & {
  /** Its .zlang file */
  file: string;
};

/** A text in all languages */
export type LanguageRow = {
  /** Stays the same when the key changes, so that those who use the key can be told */
  id: string;
  key: string;
  /** By language. Those that were not translated are missing. */
  texts: Record<string, string>;
};

export type LanguageTable = {
  /** The first one is used where something was not translated */
  languages: LanguageEntry[];
  /** By their keys */
  rows: LanguageRow[];
};

/** What the file of a session of languages holds: the content of all .zlang files of the project */
export type LanguageFilesData = { files: ({ path: string } & LanguageData)[] };

export type LanguageIssue = { key: string; language: string; message: string };

const byKey = (a: LanguageRow, b: LanguageRow) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export function formatLanguageFiles({ files }: LanguageFilesData): string {
  // In the order of the files that are written
  const sorted = files.map(({ path, ...data }) => ({ path, ...parseLanguage(formatLanguage(data)) }));
  return JSON.stringify({ files: sorted }, null, 2);
}

/** @param getId - Gives rows their ids by their keys */
function toTable({ files }: LanguageFilesData, getId: (key: string) => string): LanguageTable {
  const rows: Map<string, LanguageRow> = new Map();
  for (const { language, texts } of files) {
    for (const [key, text] of Object.entries(texts)) {
      let row = rows.get(key);
      if (!row) {
        row = { id: getId(key), key, texts: {} };
        rows.set(key, row);
      }
      if (text) {
        row.texts[language] = text;
      }
    }
  }
  return {
    languages: files.map(({ path, texts: _, ...entry }) => ({ ...entry, file: path })),
    rows: [...rows.values()].sort(byKey)
  };
}

export function toFilesData({ languages, rows }: LanguageTable): LanguageFilesData {
  return {
    files: languages.map(({ file, ...entry }) => ({
      path: file,
      ...entry,
      texts: Object.fromEntries(
        rows
          .filter(({ texts }) => !!texts[entry.language])
          .map(({ key, texts }) => [key, texts[entry.language]])
      )
    }))
  };
}

/** @throws If two languages or two texts are the same, or a key can not be used */
function checkTable({ languages, rows }: LanguageTable) {
  const names = new Set<string>();
  for (const { language } of languages) {
    if (names.has(language)) {
      throw new Error(`There is the language '${language}' already`);
    }
    names.add(language);
  }
  const keys = new Set<string>();
  for (const { key } of rows) {
    if (!key || key !== key.trim()) {
      throw new Error('A text needs a key without spaces around it, such as menu.start');
    }
    if (keys.has(key)) {
      throw new Error(`There is a text '${key}' already`);
    }
    keys.add(key);
  }
}

/**
 * Finds sentences that can not be read, or that need other values than in the first language
 * @param keys - Those to look at, all when omitted
 */
export function findLanguageIssues(
  { languages, rows }: LanguageTable,
  keys?: ReadonlySet<string>
): LanguageIssue[] {
  const issues: LanguageIssue[] = [];
  for (const { key, texts } of keys ? rows.filter(({ key }) => keys.has(key)) : rows) {
    let wanted: { language: string; names: readonly string[] } | null = null;
    for (const { language } of languages) {
      const text = texts[language];
      if (!text) {
        continue;
      }
      try {
        const { names } = new MessageFormat(text);
        if (!wanted) {
          wanted = { language, names };
          continue;
        }
        const list = (items: readonly string[]) => items.map((name) => `{${name}}`).join(', ');
        const { names: known, language: first } = wanted;
        const missing = known.filter((name) => !names.includes(name));
        const extra = names.filter((name) => !known.includes(name));
        if (missing.length > 0 || extra.length > 0) {
          const message = [
            missing.length > 0 ? `does not have ${list(missing)}` : '',
            extra.length > 0 ? `has ${list(extra)}` : ''
          ].filter((part) => !!part);
          issues.push({ key, language, message: `${message.join(' and ')}, other than ${first}` });
        }
      } catch (err) {
        issues.push({ key, language, message: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return issues;
}

/** How many texts a language does not have */
export function countUntranslated({ rows }: LanguageTable, language: string) {
  return rows.filter(({ texts }) => !texts[language]).length;
}

/** Names of the properties of elements that hold keys, as they are in files */
const KEY_PROPERTIES = new Set(['TextKey', 'PlaceholderKey']);

/** Puts other keys into the text of a user interface file. It is the same text if it uses none of them. */
export function renameTextKeys(text: string, keys: ReadonlyMap<string, string>): string {
  let found = false;
  const content = JSON.parse(text, (name, value) => {
    const key = KEY_PROPERTIES.has(name) ? keys.get(value) : undefined;
    found ||= key !== undefined;
    return key ?? value;
  });
  return found ? JSON.stringify(content) : text;
}

/** What was done to use texts by their new keys */
export type LanguageRenameReport = {
  /** User interface files that have the new keys now */
  rewritten: string[];
  /** Scripts that have an old key in quotes, which may be this one or something else */
  scripts: string[];
};

/** What else is changed when the table is saved */
export interface LanguageAccess {
  /** Has interfaces use texts by their new keys */
  renameKeys(keys: ReadonlyMap<string, string>): Promise<LanguageRenameReport>;
}

/** All languages of the project being edited together, as a table of texts */
export class LanguageEditSession extends AssetSession {
  private _table: LanguageTable;
  private readonly _access: LanguageAccess;
  private _selection = '';
  /** The keys in the files, by the ids of their rows */
  private _savedKeys: Map<string, string>;
  private _renameReport: LanguageRenameReport | null = null;
  private constructor(file: SessionFile, access: LanguageAccess, table: LanguageTable, fileText: string) {
    super(file, toCurrentPaths(JSON.stringify(table)), fileText);
    this._access = access;
    this._table = table;
    this._savedKeys = getKeys(table);
  }
  /** @throws If the files can not be read */
  static async load(file: SessionFile, access: LanguageAccess): Promise<LanguageEditSession> {
    const fileText = await file.readText();
    return new LanguageEditSession(
      file,
      access,
      toTable(JSON.parse(fileText), (key) => key),
      fileText
    );
  }
  /** May be changed directly, followed by {@link LanguageEditSession.commit} */
  get table(): LanguageTable {
    return this._table;
  }
  /** What was done for keys that were changed, if any were when it was saved last */
  get renameReport() {
    return this._renameReport;
  }
  /** Id of the row that is shown, empty for none */
  get selection() {
    return this._selection;
  }
  select(id: string) {
    if (id !== this._selection) {
      this._selection = id;
      this.dispatchEvent('selection_changed');
    }
  }
  findRow(key: string): LanguageRow | null {
    return this._table.rows.find((row) => row.key === key) ?? null;
  }
  /** Adds a text with a new key, to call in {@link LanguageEditSession.edit} */
  addRow(key: string): LanguageRow {
    const row: LanguageRow = { id: this.getFreeId(key), key: key.trim(), texts: {} };
    this._table.rows.push(row);
    return row;
  }
  /**
   * Adds a language, to call in {@link LanguageEditSession.edit}
   *
   * @param data - What it has already
   * @throws If it can not be the name of one
   */
  addLanguage(language: string, file: string, data?: LanguageData): LanguageEntry {
    language = canonicalizeLanguage(language.trim());
    const entry: LanguageEntry = {
      language,
      name: data?.name || getLanguageName(language),
      font: data?.font ?? '',
      fontFamily: data?.fontFamily ?? '',
      assets: { ...data?.assets },
      file
    };
    this._table.languages.push(entry);
    for (const [key, text] of Object.entries(data?.texts ?? {})) {
      (this.findRow(key) ?? this.addRow(key)).texts[language] = text;
    }
    return entry;
  }
  /** Takes a language out of the project, to call in {@link LanguageEditSession.edit}. Its file stays. */
  removeLanguage(language: string) {
    this._table.languages = this._table.languages.filter((entry) => entry.language !== language);
    this._table.rows.forEach(({ texts }) => delete texts[language]);
  }
  /**
   * Changes the table as one undo step. If that fails, nothing is changed.
   * @throws If two texts or languages are the same afterwards
   */
  edit<T>(desc: string, origin: CommandOrigin, change: (table: LanguageTable) => Promise<T> | T): Promise<T> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      return await this.change(desc, origin, async () => {
        const result = await change(this._table);
        checkTable(this._table);
        return result;
      });
    });
  }
  /** Writes the files, and has the interfaces use the new keys of texts */
  override async save(): Promise<void> {
    this._renameReport = null;
    await super.save();
    const { rows } = JSON.parse(this.getData()) as LanguageTable;
    const renamed: Map<string, string> = new Map();
    for (const { id, key } of rows) {
      const old = this._savedKeys.get(id);
      if (old !== undefined && old !== key) {
        renamed.set(old, key);
      }
    }
    this._savedKeys = getKeys({ rows });
    if (renamed.size > 0) {
      this._renameReport = await this._access.renameKeys(renamed);
    }
  }

  protected override getText() {
    return JSON.stringify({ languages: this._table.languages, rows: [...this._table.rows].sort(byKey) });
  }
  protected override toFileText(data: object) {
    const table = data as LanguageTable;
    checkTable(table);
    return formatLanguageFiles(toFilesData(table));
  }
  protected override fromFileText(fileText: string) {
    const ids = new Map(this._table.rows.map(({ key, id }) => [key, id]));
    const table = toTable(JSON.parse(fileText), (key) => ids.get(key) ?? this.getFreeId(key));
    this._savedKeys = getKeys(table);
    return JSON.stringify(table);
  }
  protected override async show(text: string) {
    this._table = JSON.parse(text);
    this.dispatchEvent('replaced');
  }
  protected override getSelectedNames() {
    return [];
  }
  private getFreeId(key: string) {
    const isUsed = (id: string) => this._savedKeys.has(id) || this._table.rows.some((row) => row.id === id);
    let id = key;
    for (let i = 2; isUsed(id); i++) {
      id = `${key}#${i}`;
    }
    return id;
  }
}

function getKeys({ rows }: Pick<LanguageTable, 'rows'>) {
  return new Map(rows.map(({ id, key }) => [id, key]));
}

/** What a language is called in itself, as far as the browser knows */
export function getLanguageName(language: string, inLanguage = language): string {
  try {
    return new Intl.DisplayNames([inLanguage], { type: 'language' }).of(language) ?? language;
  } catch {
    return language;
  }
}
