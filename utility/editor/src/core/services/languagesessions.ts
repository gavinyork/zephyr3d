import type { VFS } from '@zephyr3d/base';
import type { LanguageData, LanguageInfo } from '@zephyr3d/scene';
import {
  LANGUAGE_EXTENSION,
  canonicalizeLanguage,
  formatLanguage,
  getEngine,
  isLanguagePath,
  parseLanguage
} from '@zephyr3d/scene';
import type { CommandOrigin } from '../command';
import { eventBus } from '../eventbus';
import { projectFileName } from '../build/templates';
import { currentAssetPath, occupiedPathError, writeAsset } from './assetfiles';
import { formatAsset } from './assetreferences';
import type { PathUpdate, SessionFile } from './assetsession';
import { toCurrentPaths } from './assetsession';
import type { LanguageFilesData, LanguageRenameReport } from './languagesession';
import { LanguageEditSession, formatLanguageFiles, renameTextKeys, toFilesData } from './languagesession';
import { ProjectService } from './project';
import { UISessions } from './uisessions';

/** Changes of files are looked at together after this time */
const CHANGE_DELAY = 100;
const DEFAULT_DIRECTORY = '/assets/languages';
const PROJECT_FILE = `/${projectFileName}`;

const getMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function readLanguage(path: string): Promise<LanguageData> {
  const text = (await ProjectService.VFS.readFile(path, { encoding: 'utf8' })) as string;
  try {
    return parseLanguage(text);
  } catch (err) {
    throw new Error(`Can not read ${path}: ${getMessage(err)}`);
  }
}

/** The .zlang files the project has in its settings, where they are now */
async function getLanguageFiles(): Promise<string[]> {
  const { languages = [] } = (await ProjectService.getCurrentProjectSettings()) ?? {};
  return [...new Set(languages.map((path) => currentAssetPath(path)))];
}

/** All .zlang files of the project as if they were one file, along with their order in the settings */
class LanguageFiles implements SessionFile {
  readonly path = 'Languages';
  async readText() {
    const data: LanguageFilesData = { files: [] };
    for (const path of await getLanguageFiles()) {
      if (!(await ProjectService.VFS.exists(path))) {
        console.warn(`The language file ${path} is gone`);
        continue;
      }
      const file = await readLanguage(path);
      const other = data.files.find(({ language }) => language === file.language);
      if (other) {
        throw new Error(`${other.path} and ${path} are both for the language '${file.language}'`);
      }
      data.files.push({ path, ...file });
    }
    return formatLanguageFiles(data);
  }
  async write(text: string) {
    const { files } = JSON.parse(text) as LanguageFilesData;
    const vfs = ProjectService.VFS;
    for (const { path, ...data } of files) {
      const content = formatLanguage(data);
      const old = (await vfs.exists(path)) ? await vfs.readFile(path, { encoding: 'utf8' }) : null;
      if (content !== old) {
        await writeAsset(path, content);
      }
    }
    const paths = files.map(({ path }) => path);
    if (JSON.stringify(paths) !== JSON.stringify(await getLanguageFiles())) {
      await saveLanguageFiles(paths);
    }
  }
  dispose() {}
}

/**
 * The languages of the project as a build has them, which knows what they are without reading the files
 * @throws If one of the files can not be read
 */
export async function getLanguageInfos(): Promise<LanguageInfo[]> {
  const infos: LanguageInfo[] = [];
  for (const file of await getLanguageFiles()) {
    const { language, name } = await readLanguage(file);
    infos.push({ language, name, file });
  }
  return infos;
}

async function saveLanguageFiles(paths: string[]) {
  const settings = await ProjectService.getCurrentProjectSettings();
  await ProjectService.saveCurrentProjectSettings({
    ...settings,
    languages: paths.length > 0 ? paths : undefined
  });
}

/**
 * The languages of the project. All of them are edited together in one session, by the editor window or by
 * tools, and the editor shows interfaces in one of them, with the changes that are not saved yet.
 */
class LanguageSessionList {
  private _session: LanguageEditSession | null = null;
  private _opening: Promise<LanguageEditSession> | null = null;
  private _vfs: VFS | null = null;
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _updating: Promise<void> = Promise.resolve();
  private _language = '';
  private _applying: object | null = null;
  private _shown: Promise<void> = Promise.resolve();

  /** Follows the project that is open, to call once when the editor starts */
  start() {
    eventBus.on('project_opened', this.follow, this);
    eventBus.on('project_closed', this.follow, this);
    eventBus.on('assets_deleting', this.handleDeleting, this);
    eventBus.on('assets_syncing', this.handleSyncing, this);
  }
  /**
   * The session of the languages, a new one if they are not being edited
   * @throws If one of the files can not be read
   */
  open(): Promise<LanguageEditSession> {
    if (this._session) {
      return Promise.resolve(this._session);
    }
    this._opening ??= this.load().finally(() => (this._opening = null));
    return this._opening;
  }
  /** The session if they are being edited */
  get(): LanguageEditSession | null {
    return this._session;
  }
  get all(): readonly LanguageEditSession[] {
    return this._session ? [this._session] : [];
  }
  get dirty(): readonly LanguageEditSession[] {
    return this.all.filter(({ dirty }) => dirty);
  }
  /** The language interfaces are shown in while they are edited, empty for the first one of the project */
  get language() {
    return this._language;
  }
  /** Shows interfaces in another language in the whole editor */
  async setLanguage(language: string) {
    this._language = language;
    await this.apply();
  }
  /** Waits until all changes of files made so far are known and shown */
  async settle() {
    let updating: Promise<void> | null = null;
    // Taking over a change may change the settings of the project
    while (this._timer || updating !== this._updating) {
      if (this._timer) {
        clearTimeout(this._timer);
        this.flushChanges();
      }
      updating = this._updating;
      await updating;
    }
    await this._shown;
  }
  /** Saves them if there is something to save and nothing else changed the files */
  async saveAll(): Promise<string[]> {
    await this._session?.commit('Edit');
    const saved = this.dirty.filter(({ conflict }) => !conflict);
    for (const session of saved) {
      await session.save();
    }
    return saved.map(({ path }) => path);
  }
  closeAll() {
    this._session?.close();
  }
  /** Adds a language to the project, see {@link LanguageSessionList.findFile}. It is not saved. */
  async addLanguage(language: string, origin: CommandOrigin = 'user', path?: string) {
    const session = await this.open();
    const { file, data } = await this.findFile(session, language, path);
    await session.edit(`Add ${language}`, origin, () => session.addLanguage(language, file, data));
    return session;
  }
  /**
   * Finds the file for a language that is to be added.
   *
   * @param language - As in `zh-CN`
   * @param path - Its file, one beside those of the others when omitted
   * @returns Where it is to be, and what is in it if it is there already
   * @throws If the file can not be used, or is for another language
   */
  async findFile(session: LanguageEditSession, language: string, path?: string) {
    language = canonicalizeLanguage(language.trim());
    const vfs = ProjectService.VFS;
    const [first] = session.table.languages;
    const directory = first ? vfs.dirname(first.file) : DEFAULT_DIRECTORY;
    const file = path ? vfs.normalizePath(path) : `${directory}/${language}${LANGUAGE_EXTENSION}`;
    if (!file.startsWith('/assets/') || !isLanguagePath(file)) {
      throw new Error(`A language is kept in a ${LANGUAGE_EXTENSION} file under /assets, not in '${file}'`);
    }
    const occupied = occupiedPathError(file);
    if (occupied) {
      throw new Error(occupied);
    }
    const data = (await vfs.exists(file)) ? await readLanguage(file) : undefined;
    if (data && data.language !== language) {
      throw new Error(`${file} is for the language '${data.language}'`);
    }
    return { file, data };
  }
  /**
   * Opens the languages for a file of one of them, which is added to the project if it does not have it
   * @throws If the project has another file for the same language
   */
  async openFile(path: string): Promise<{ session: LanguageEditSession; language: string }> {
    path = currentAssetPath(ProjectService.VFS.normalizePath(path));
    const session = await this.open();
    const known = session.table.languages.find(({ file }) => file === path);
    if (known) {
      return { session, language: known.language };
    }
    const { language } = await readLanguage(path);
    const other = session.table.languages.find((entry) => entry.language === language);
    if (other) {
      throw new Error(`The project has ${other.file} for the language '${language}' already`);
    }
    const wasDirty = session.dirty;
    await this.addLanguage(language, 'user', path);
    if (!wasDirty) {
      await session.save();
    }
    return { session, language };
  }
  /**
   * Adds a text for the first language, or changes it
   * @returns Whether it was saved, which it is unless there was something else to save
   */
  async setText(key: string, text: string): Promise<boolean> {
    const session = await this.open();
    const [first] = session.table.languages;
    if (!first) {
      throw new Error('The project has no language yet');
    }
    const wasDirty = session.dirty;
    await session.edit(`Set ${key}`, 'user', () => {
      (session.findRow(key) ?? session.addRow(key)).texts[first.language] = text;
    });
    if (!wasDirty) {
      await session.save();
    }
    return !wasDirty;
  }
  /** Makes a file for a language and adds it to the project */
  async createFile(path: string, language: string) {
    language = canonicalizeLanguage(language.trim());
    const session = await this.open();
    const wasDirty = session.dirty;
    await this.addLanguage(language, 'user', path);
    if (wasDirty) {
      // It is there at once all the same
      const { files } = toFilesData(session.table);
      const { path: file, ...data } = files.find((file) => file.language === language)!;
      await writeAsset(file, formatLanguage(data));
    } else {
      await session.save();
    }
  }

  private async load() {
    const file = new LanguageFiles();
    const session = await LanguageEditSession.load(file, { renameKeys });
    this._session = session;
    session.on('changed', () => this.show());
    session.on('closed', () => {
      this._session = null;
      this.show();
    });
    return session;
  }
  private follow() {
    this._vfs?.off('changed', this.handleChanged, this);
    this._session?.close();
    this._language = '';
    this._vfs = ProjectService.currentProjectStorageId ? ProjectService.VFS : null;
    this._vfs?.on('changed', this.handleChanged, this);
    this.show();
  }
  private show() {
    this._shown = this.apply().catch((err) =>
      console.error(`Showing the languages of the project failed: ${err}`)
    );
  }
  /** Has the engine use the languages as they are now */
  private async apply() {
    const applying = (this._applying = {});
    const languages: LanguageData[] = this._session
      ? toFilesData(this._session.table).files
      : this._vfs
        ? await this.readLanguages()
        : [];
    const { locale } = getEngine();
    if (this._applying !== applying || languages.length + locale.languages.length === 0) {
      return;
    }
    // Players get their own language, but here it should not depend on who works on it
    const { language } = languages.find(({ language }) => language === this._language) ?? languages[0] ?? {};
    await locale.setLanguages(languages, language);
  }
  private async readLanguages() {
    const languages: LanguageData[] = [];
    for (const path of await getLanguageFiles()) {
      try {
        languages.push(await readLanguage(path));
      } catch (err) {
        console.error(getMessage(err));
      }
    }
    return languages;
  }
  private handleDeleting(paths: string[]) {
    const isDeleted = (file: string) => paths.some((path) => file === path || file.startsWith(`${path}/`));
    const update = async () => {
      const files = await getLanguageFiles();
      if (files.some(isDeleted)) {
        await saveLanguageFiles(files.filter((file) => !isDeleted(file)));
        await this._session?.fileChanged();
      }
    };
    this._updating = this._updating.then(update).catch((err) => console.error(getMessage(err)));
  }
  private handleSyncing(update: PathUpdate) {
    this._session
      ?.updatePaths(update)
      .catch((err) => console.error(`Updating the languages in the editor failed: ${err}`));
  }
  private handleChanged(_type: string, path: string) {
    path = this._vfs!.normalizePath(path);
    if (isLanguagePath(path) || path === PROJECT_FILE) {
      this._timer ??= setTimeout(() => this.flushChanges(), CHANGE_DELAY);
    }
  }
  private flushChanges() {
    this._timer = null;
    const update = async () => {
      await this._session?.fileChanged();
      await this.apply();
    };
    this._updating = this._updating
      .then(update)
      .catch((err) => console.error(`Updating the languages in the editor failed: ${getMessage(err)}`));
  }
}

/** Has interfaces use texts by their new keys, in the files as well as where they are being edited */
async function renameKeys(keys: ReadonlyMap<string, string>): Promise<LanguageRenameReport> {
  const vfs = ProjectService.VFS;
  const report: LanguageRenameReport = { rewritten: [], scripts: [] };
  const quoted = [...keys.keys()].map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const literal = new RegExp(`(['"\`])(?:${quoted})\\1`);
  await UISessions.settle();
  const entries = await vfs.readDirectory('/assets', { recursive: true });
  for (const entry of entries) {
    const path = vfs.normalizePath(entry.path);
    if (entry.type !== 'file' || path.startsWith('/assets/@builtins/')) {
      continue;
    }
    if (/\.(ts|js|mjs)$/i.test(path) && !path.endsWith('.d.ts')) {
      if (literal.test((await vfs.readFile(path, { encoding: 'utf8' })) as string)) {
        report.scripts.push(path);
      }
      continue;
    }
    if (!/\.(zui|ztheme)$/i.test(path)) {
      continue;
    }
    const session = UISessions.get(path);
    const update: PathUpdate = session
      ? (text) => renameTextKeys(toCurrentPaths(text), keys)
      : (text) => renameTextKeys(text, keys);
    const text = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
    const updated = update(text);
    // Its history has them by the new keys as well, so there is nothing to save or to undo in it
    const updating = session?.updatePaths(update);
    if (updated !== text) {
      await writeAsset(path, formatAsset(path, JSON.parse(updated)));
      report.rewritten.push(path);
    }
    await updating;
  }
  return report;
}

/** The languages of the project that are being edited, by the editor window or by tools */
export const LanguageSessions = new LanguageSessionList();
