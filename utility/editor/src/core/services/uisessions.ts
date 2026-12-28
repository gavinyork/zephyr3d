import type { VFS } from '@zephyr3d/base';
import { getEngine, UIDocument } from '@zephyr3d/scene';
import { eventBus } from '../eventbus';
import { AssetFile, currentAssetPath, writeAsset } from './assetfiles';
import { ProjectService } from './project';
import { UIEditSession, formatUIFile } from './uieditsession';

/** Changes of files are looked at together after this time */
const CHANGE_DELAY = 100;

/** The user interface files of the project that are being edited, by the editor window or by tools */
export class UISessions {
  private static readonly _sessions: Map<string, Promise<UIEditSession>> = new Map();
  private static readonly _open: Set<UIEditSession> = new Set();
  private static _vfs: VFS | null = null;
  private static _changes: Set<string> = new Set();
  private static _timer: ReturnType<typeof setTimeout> | null = null;
  private static _updating: Promise<void> = Promise.resolve();

  /**
   * The session of a file, a new one if it is not being edited
   * @throws If the file can not be opened
   */
  static open(path: string): Promise<UIEditSession> {
    this.listen();
    path = currentAssetPath(ProjectService.VFS.normalizePath(path));
    let session = this._sessions.get(path);
    if (!session) {
      session = this.load(path);
      this._sessions.set(path, session);
      session.catch(() => this._sessions.delete(path));
    }
    return session;
  }
  /** The session of a file if it is being edited */
  static get(path: string): UIEditSession | null {
    return (
      [...this._open].find(
        (session) => session.path === currentAssetPath(ProjectService.VFS.normalizePath(path))
      ) ?? null
    );
  }
  static get all(): readonly UIEditSession[] {
    return [...this._open];
  }
  /** Those with changes that are not saved */
  static get dirty(): readonly UIEditSession[] {
    return this.all.filter((session) => session.dirty);
  }
  /** Waits until the sessions know of all changes of files made so far */
  static async settle() {
    if (this._timer) {
      clearTimeout(this._timer);
      this.flushChanges();
    }
    await this._updating;
  }
  /**
   * Saves those with changes. Returns their paths. Files that something else changed meanwhile are left
   * for the user to decide about.
   */
  static async saveAll(): Promise<string[]> {
    await this.settle();
    for (const session of this.all) {
      await session.commit('Edit');
    }
    const dirty = this.dirty.filter(({ conflict }) => !conflict);
    for (const session of dirty) {
      await session.save();
    }
    return dirty.map(({ path }) => path);
  }
  static closeAll() {
    this.all.forEach((session) => session.close());
  }
  /**
   * Writes a new file with an empty document
   * @throws If the path is the old path of a moved asset
   */
  static async create(path: string, document = new UIDocument()) {
    try {
      const data = await getEngine().resourceManager.serializeObject(document);
      await writeAsset(path, formatUIFile(data));
    } finally {
      document.dispose();
    }
  }

  private static async load(path: string) {
    const file = AssetFile.open(path);
    let session: UIEditSession;
    try {
      session = await UIEditSession.load(file);
    } catch (err) {
      file.dispose();
      throw err;
    }
    let key = path;
    this._open.add(session);
    file.onMoved = (to) => {
      const promise = this._sessions.get(key);
      this._sessions.delete(key);
      key = to;
      if (promise) {
        this._sessions.set(key, promise);
      }
      session.dispatchEvent('changed');
    };
    session.on('closed', () => {
      this._sessions.delete(key);
      this._open.delete(session);
    });
    return session;
  }
  private static listen() {
    if (this._vfs !== ProjectService.VFS) {
      if (!this._vfs) {
        eventBus.on('assets_deleting', this.handleDeleting, this);
        eventBus.on('assets_syncing', this.handleSyncing, this);
      }
      this._vfs?.off('changed', this.handleChanged, this);
      this._vfs = ProjectService.VFS;
      this._vfs.on('changed', this.handleChanged, this);
    }
  }
  private static handleDeleting(paths: string[]) {
    for (const session of this.all) {
      if (paths.some((path) => session.path === path || session.path.startsWith(`${path}/`))) {
        session.close();
      }
    }
  }
  private static handleSyncing(update: (text: string) => string) {
    for (const session of this.all) {
      session.updatePaths(update).catch((err) => this.report(session, err));
    }
  }
  private static handleChanged(type: string, path: string) {
    path = this._vfs!.normalizePath(path);
    if (/\.[jt]s$/i.test(path)) {
      // The editor does this too, but a while later
      getEngine().scriptingSystem.registry.invalidate(path);
    }
    if (this._open.size > 0 && type !== 'deleted') {
      this._changes.add(path);
      this._timer ??= setTimeout(() => this.flushChanges(), CHANGE_DELAY);
    }
  }
  private static report(session: UIEditSession, err: unknown) {
    if (!session.closed) {
      console.error(`Updating '${session.path}' in the editor failed: ${err}`);
    }
  }
  private static flushChanges() {
    const paths = [...this._changes];
    this._changes.clear();
    this._timer = null;
    this._updating = this._updating.then(() => this.update(paths));
  }
  private static async update(paths: string[]) {
    for (const session of this.all) {
      if (paths.includes(session.path)) {
        await session.fileChanged().catch((err) => this.report(session, err));
      }
    }
    if (paths.some((path) => /\.[jt]s$/i.test(path))) {
      // All of them with the old classes first
      await Promise.all(this.all.map((session) => session.commit('Edit').catch(() => false)));
      for (const session of this.all) {
        await session.scriptsChanged().catch((err) => this.report(session, err));
      }
    }
  }
}
