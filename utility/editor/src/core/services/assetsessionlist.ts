import type { VFS } from '@zephyr3d/base';
import { eventBus } from '../eventbus';
import { AssetFile, currentAssetPath } from './assetfiles';
import type { AssetSession, PathUpdate } from './assetsession';
import { ProjectService } from './project';

/** Changes of files are looked at together after this time */
const CHANGE_DELAY = 100;

/** The files of one kind that are being edited, by an editor window or by tools */
export abstract class AssetSessionList<T extends AssetSession> {
  private readonly _sessions: Map<string, Promise<T>> = new Map();
  private readonly _open: Set<T> = new Set();
  private _vfs: VFS | null = null;
  private readonly _changes: Set<string> = new Set();
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _updating: Promise<void> = Promise.resolve();

  /**
   * The session of a file, a new one if it is not being edited
   * @throws If the file can not be opened
   */
  open(path: string): Promise<T> {
    this.listen();
    path = currentAssetPath(ProjectService.VFS.normalizePath(path));
    let session = this._sessions.get(path);
    if (!session) {
      session = this.openFile(path);
      this._sessions.set(path, session);
      session.catch(() => this._sessions.delete(path));
    }
    return session;
  }
  /** The session of a file if it is being edited */
  get(path: string): T | null {
    path = currentAssetPath(ProjectService.VFS.normalizePath(path));
    return [...this._open].find((session) => session.path === path) ?? null;
  }
  get all(): readonly T[] {
    return [...this._open];
  }
  /** Those with changes that are not saved */
  get dirty(): readonly T[] {
    return this.all.filter((session) => session.dirty);
  }
  /** Waits until the sessions know of all changes of files made so far */
  async settle() {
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
  async saveAll(): Promise<string[]> {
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
  closeAll() {
    this.all.forEach((session) => session.close());
  }

  /** Makes the session of a file */
  protected abstract load(file: AssetFile): Promise<T>;
  /** Called at once for each file that was changed */
  protected noteChange(_path: string) {}
  /** Called after files were changed and the sessions of those have taken over the changes */
  protected async filesChanged(_paths: readonly string[]): Promise<void> {}
  protected report(session: T, err: unknown) {
    if (!session.closed) {
      console.error(`Updating '${session.path}' in the editor failed: ${err}`);
    }
  }

  private async openFile(path: string) {
    const file = AssetFile.open(path);
    let session: T;
    try {
      session = await this.load(file);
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
  private listen() {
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
  private handleDeleting(paths: string[]) {
    for (const session of this.all) {
      if (paths.some((path) => session.path === path || session.path.startsWith(`${path}/`))) {
        session.close();
      }
    }
  }
  private handleSyncing(update: PathUpdate) {
    for (const session of this.all) {
      session.updatePaths(update).catch((err) => this.report(session, err));
    }
  }
  private handleChanged(type: string, path: string) {
    path = this._vfs!.normalizePath(path);
    this.noteChange(path);
    if (this._open.size > 0 && type !== 'deleted') {
      this._changes.add(path);
      this._timer ??= setTimeout(() => this.flushChanges(), CHANGE_DELAY);
    }
  }
  private flushChanges() {
    const paths = [...this._changes];
    this._changes.clear();
    this._timer = null;
    this._updating = this._updating.then(() => this.update(paths));
  }
  private async update(paths: string[]) {
    for (const session of this.all) {
      if (paths.includes(session.path)) {
        await session.fileChanged().catch((err) => this.report(session, err));
      }
    }
    await this.filesChanged(paths).catch((err) => console.error(`Updating the editor failed: ${err}`));
  }
}
