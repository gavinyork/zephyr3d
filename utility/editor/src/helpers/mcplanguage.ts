/**
 * The language_* tools of the editor MCP bridge: the texts of the project in all its languages, which are kept
 * in .zlang files. They work on the same edit session as the editor window, as the ui_* tools do.
 */
import { isLanguagePath, parseLanguage } from '@zephyr3d/scene';
import { currentAssetPath } from '../core/services/assetfiles';
import type { LanguageEditSession, LanguageRow } from '../core/services/languagesession';
import { countUntranslated, findLanguageIssues } from '../core/services/languagesession';
import { LanguageSessions } from '../core/services/languagesessions';
import { ProjectService } from '../core/services/project';
import { getDescription, maySave, message, saveIfAllowed } from './mcpsessions';

const MAX_EDITS = 200;
const MAX_LISTED = 200;
const MAX_ISSUES = 40;

type Edit = {
  op?: string;
  key?: unknown;
  keys?: unknown;
  to?: unknown;
  texts?: unknown;
  language?: unknown;
  file?: unknown;
  name?: unknown;
  font?: unknown;
  font_family?: unknown;
  assets?: unknown;
  default?: unknown;
};

/** Whether a tool names the languages rather than a file of another kind */
export const isLanguagesPath = (path: unknown) =>
  typeof path === 'string' && (isLanguagePath(path.trim()) || path.trim().toLowerCase() === 'languages');

async function openSession() {
  await LanguageSessions.settle();
  return LanguageSessions.open();
}

const listLanguages = ({ table }: LanguageEditSession) => ({
  languages: table.languages.map((entry, i) => ({
    language: entry.language,
    name: entry.name,
    file: entry.file,
    default: i === 0,
    untranslated: countUntranslated(table, entry.language),
    ...(entry.font ? { font: entry.font } : {}),
    ...(entry.fontFamily ? { font_family: entry.fontFamily } : {}),
    ...(Object.keys(entry.assets).length > 0 ? { assets: entry.assets } : {})
  })),
  text_count: table.rows.length
});

function listIssues({ table }: LanguageEditSession, keys?: ReadonlySet<string>) {
  const issues = findLanguageIssues(table, keys);
  return issues.length > 0
    ? {
        issues: issues.slice(0, MAX_ISSUES),
        ...(issues.length > MAX_ISSUES ? { issues_total: issues.length } : {})
      }
    : {};
}

function getStrings(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === 'string')) {
    throw new Error(`${name} takes a list of strings`);
  }
  return value;
}

async function get(params: any) {
  const session = await openSession();
  await session.commit('Edit');
  const { languages, rows } = session.table;
  const known = languages.map(({ language }) => language);
  const { untranslated } = params;
  if (typeof untranslated === 'string' && !known.includes(untranslated)) {
    throw new Error(`The project does not have the language '${untranslated}'`);
  }
  const wanted = untranslated === true ? known : typeof untranslated === 'string' ? [untranslated] : [];
  const keys = params.keys === undefined ? null : new Set(getStrings(params.keys, 'keys'));
  const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
  const found = rows.filter(
    ({ key, texts }) =>
      (!keys || keys.has(key)) &&
      (wanted.length === 0 || wanted.some((language) => !texts[language])) &&
      (!query || [key, ...Object.values(texts)].some((text) => text.toLowerCase().includes(query)))
  );
  const missing = keys ? [...keys].filter((key) => !session.findRow(key)) : [];
  return {
    ...listLanguages(session),
    texts: found.slice(0, MAX_LISTED).map(({ key, texts }) => ({ key, texts })),
    ...(found.length > MAX_LISTED ? { texts_found: found.length } : {}),
    ...(missing.length > 0 ? { missing } : {}),
    ...listIssues(session),
    ...(session.dirty ? { unsaved_changes: true } : {})
  };
}

function requireRow(session: LanguageEditSession, key: unknown): LanguageRow {
  const row = typeof key === 'string' ? session.findRow(key) : null;
  if (!row) {
    throw new Error(`There is no text '${String(key)}'`);
  }
  return row;
}

function setTexts(session: LanguageEditSession, texts: unknown, changed: Set<string>) {
  if (!texts || typeof texts !== 'object' || Array.isArray(texts) || Object.keys(texts).length === 0) {
    throw new Error("set takes texts: { 'menu.start': { en: 'Start', de: 'Starten' } }");
  }
  const known = new Set(session.table.languages.map(({ language }) => language));
  for (const [key, values] of Object.entries(texts)) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new Error(`'${key}' takes a text for each language, such as { en: 'Start', de: 'Starten' }`);
    }
    const row = session.findRow(key) ?? session.addRow(key);
    for (const [language, text] of Object.entries(values)) {
      if (!known.has(language)) {
        throw new Error(
          `The project does not have the language '${language}'; add it with { op: 'language', language: '${language}' } first`
        );
      }
      if (text === null || text === '') {
        delete row.texts[language];
      } else if (typeof text === 'string') {
        row.texts[language] = text;
      } else {
        throw new Error(`'${key}' takes a string for ${language}, or null to take it away`);
      }
    }
    changed.add(row.key);
  }
}

/** The path of a file that is there, empty to take it away */
async function getFile(value: unknown, name: string) {
  if (value === null || value === '') {
    return '';
  }
  const path = typeof value === 'string' ? ProjectService.VFS.normalizePath(value.trim()) : '';
  if (!path.startsWith('/assets/') || !(await ProjectService.VFS.exists(path))) {
    throw new Error(`${name} takes the path of a file under /assets, got ${String(value)}`);
  }
  return currentAssetPath(path);
}

async function setLanguage(session: LanguageEditSession, edit: Edit) {
  const { table } = session;
  if (typeof edit.language !== 'string') {
    throw new Error("language takes language, such as 'en' or 'zh-CN'");
  }
  // In the usual spelling
  const { language } = parseLanguage(JSON.stringify({ language: edit.language.trim() }));
  let entry = table.languages.find((entry) => entry.language === language);
  if (!entry) {
    const path = edit.file === undefined ? undefined : String(edit.file);
    const { file, data } = await LanguageSessions.findFile(session, language, path);
    entry = session.addLanguage(language, file, data);
  } else if (edit.file !== undefined) {
    throw new Error(`${language} is in ${entry.file} already; move it with asset_move`);
  }
  if (edit.name !== undefined) {
    entry.name = String(edit.name ?? '');
  }
  if (edit.font !== undefined) {
    entry.font = await getFile(edit.font, 'font');
  }
  if (edit.font_family !== undefined) {
    entry.fontFamily = String(edit.font_family ?? '');
  }
  if (edit.assets !== undefined) {
    if (!edit.assets || typeof edit.assets !== 'object' || Array.isArray(edit.assets)) {
      throw new Error('assets takes { path: other path }, with null to use the same file again');
    }
    for (const [path, other] of Object.entries(edit.assets)) {
      const from = await getFile(path, 'assets');
      const to = await getFile(other, 'assets');
      if (to) {
        entry.assets[from] = to;
      } else {
        delete entry.assets[from];
      }
    }
  }
  if (edit.default === true) {
    table.languages = [entry, ...table.languages.filter((other) => other !== entry)];
  }
}

async function apply(session: LanguageEditSession, edit: Edit, changed: Set<string>) {
  const { table } = session;
  switch (edit.op) {
    case 'set':
      setTexts(session, edit.texts, changed);
      break;
    case 'rename': {
      const row = requireRow(session, edit.key);
      if (typeof edit.to !== 'string' || !edit.to.trim()) {
        throw new Error('rename takes key and to, the new key');
      }
      row.key = edit.to.trim();
      changed.add(row.key);
      break;
    }
    case 'remove': {
      const removed = new Set(getStrings(edit.keys, 'keys').map((key) => requireRow(session, key).id));
      table.rows = table.rows.filter(({ id }) => !removed.has(id));
      break;
    }
    case 'language':
      await setLanguage(session, edit);
      break;
    case 'remove_language':
      if (!table.languages.some(({ language }) => language === edit.language)) {
        throw new Error(`The project does not have the language '${String(edit.language)}'`);
      }
      session.removeLanguage(edit.language as string);
      break;
    default:
      throw new Error(
        `There is no op '${String(edit.op)}'; use set, rename, remove, language or remove_language`
      );
  }
}

async function edit(params: any) {
  const { edits } = params;
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > MAX_EDITS) {
    throw new Error(`\`edits\` takes 1 to ${MAX_EDITS} edits, each { op, ... }`);
  }
  const session = await openSession();
  const allowed = await maySave(session);
  const changed: Set<string> = new Set();
  await session.edit(getDescription(params, edits.length), 'agent', async () => {
    for (const [i, edit] of edits.entries()) {
      try {
        await apply(session, edit ?? {}, changed);
      } catch (err) {
        throw new Error(`Edit ${i + 1} of ${edits.length}: ${message(err)}`);
      }
    }
  });
  const saving = await saveIfAllowed(session, allowed);
  // Interfaces show it before the next tool looks at them
  await LanguageSessions.settle();
  const report = saving.saved ? session.renameReport : null;
  return {
    applied: edits.length,
    ...listLanguages(session),
    ...listIssues(session, changed),
    ...(report && report.rewritten.length > 0 ? { rewritten: report.rewritten } : {}),
    ...(report && report.scripts.length > 0 ? { scripts_with_old_keys: report.scripts } : {}),
    ...saving
  };
}

/** What asset_info tells about a language file */
export async function getLanguageFileInfo(path: string) {
  path = currentAssetPath(path);
  const session = await openSession();
  const { table } = session;
  const entry = table.languages.find(({ file }) => file === path);
  if (!entry) {
    const content = (await ProjectService.VFS.readFile(path, { encoding: 'utf8' })) as string;
    const { language, name, texts } = parseLanguage(content);
    return {
      language,
      name,
      text_count: Object.keys(texts).length,
      note: 'The project does not use it. Add it with language_edit { op: "language", language, file }'
    };
  }
  const untranslated = countUntranslated(table, entry.language);
  return {
    language: entry.language,
    name: entry.name,
    text_count: table.rows.length - untranslated,
    untranslated,
    note: 'Read its texts with language_get, change them with language_edit'
  };
}

export const LANGUAGE_TOOLS: Record<string, (params: any) => Promise<Record<string, unknown>>> = {
  language_get: get,
  language_edit: edit
};
