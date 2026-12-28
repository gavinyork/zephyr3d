import { PathUtils } from './common';

/**
 * Options of {@link PathRedirects}
 * @public
 */
export interface PathRedirectsOptions {
  /** Only files under this directory leave a redirect when moved. Defaults to `/` */
  root?: string;
  /** Directories under the root whose files leave none */
  excluded?: string[];
  /** Suffixes of files that belong to the file they are named after and follow its redirect */
  sidecarSuffixes?: string[];
  /** Stores the redirects; called after every change, which is undone when it throws */
  save?: (redirects: PathRedirects) => Promise<void>;
}

/**
 * Old paths of moved files and where the files are now, so what still names an old path finds
 * the file. Set it as {@link VFS.redirects} to have a file system follow and maintain it.
 *
 * Each entry leads straight to the file: moving a file again updates the entries that lead to it.
 * The old paths stay taken, so a path never comes to mean another file, until their entries are
 * removed.
 *
 * All paths are normalized absolute paths of files.
 * @public
 */
export class PathRedirects {
  private _entries: Map<string, string> = new Map();
  private readonly _root: string;
  private readonly _excluded: string[];
  private readonly _sidecarSuffixes: string[];
  private readonly _save: PathRedirectsOptions['save'];
  private _saving: Promise<void> = Promise.resolve();
  constructor(options?: PathRedirectsOptions) {
    this._root = PathUtils.normalize(options?.root ?? '/');
    this._excluded = (options?.excluded ?? []).map((path) => PathUtils.normalize(path));
    this._sidecarSuffixes = options?.sidecarSuffixes ?? [];
    this._save = options?.save;
  }
  /** Number of redirects */
  get size() {
    return this._entries.size;
  }
  /** The redirects as [old path, current path], ordered by old path */
  entries(): [string, string][] {
    return [...this._entries].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }
  /** Where the file once at a path is now; the path itself when it was not moved */
  resolve(path: string): string {
    if (this._entries.size === 0) {
      return path;
    }
    const target = this._entries.get(path);
    if (target !== undefined) {
      return target;
    }
    for (const suffix of this._sidecarSuffixes) {
      if (path.endsWith(suffix)) {
        const owner = this._entries.get(path.slice(0, -suffix.length));
        if (owner !== undefined) {
          return owner + suffix;
        }
      }
    }
    return path;
  }
  /** Whether a path is the old path of a moved file, or of a file that belongs to one */
  has(path: string) {
    return this.resolve(path) !== path;
  }
  /** Whether a file leaves a redirect when it is moved */
  covers(path: string) {
    const prefix = this._root === '/' ? '/' : `${this._root}/`;
    return (
      path.startsWith(prefix) &&
      !path
        .slice(prefix.length)
        .split('/')
        .some((part) => part.startsWith('.')) &&
      !this._excluded.some((dir) => path === dir || path.startsWith(`${dir}/`)) &&
      !this._sidecarSuffixes.some((suffix) => path.endsWith(suffix))
    );
  }
  /** Records files that were moved, as [from, to] */
  async addMoves(moves: [string, string][]) {
    await this.change((entries) => {
      const targets = new Map(moves);
      for (const [from, to] of entries) {
        const moved = targets.get(to);
        if (moved !== undefined) {
          entries.set(from, moved);
        }
      }
      for (const [from, to] of moves) {
        if (this.covers(from) && this.covers(to)) {
          entries.set(from, to);
        }
      }
      for (const [, to] of moves) {
        // Files are there now
        entries.delete(to);
      }
    });
  }
  /** Forgets the redirects leading to a deleted file, or to the files of a deleted directory */
  async removeTargets(path: string) {
    await this.change((entries) => {
      for (const [from, to] of entries) {
        if (to === path || to.startsWith(`${path}/`)) {
          entries.delete(from);
        }
      }
    });
  }
  /** Removes the redirects of old paths, which are free to use again */
  async remove(paths: Iterable<string>) {
    await this.change((entries) => {
      for (const path of paths) {
        entries.delete(path);
      }
    });
  }
  /** Replaces the redirects without storing them, flattening chains and dropping loops */
  load(entries: Iterable<[string, string]>) {
    const source = new Map(entries);
    this._entries = new Map();
    for (const from of source.keys()) {
      const seen = new Set([from]);
      let to = source.get(from)!;
      while (source.has(to) && !seen.has(to)) {
        seen.add(to);
        to = source.get(to)!;
      }
      if (!seen.has(to)) {
        this._entries.set(from, to);
      }
    }
  }
  /** Text form, with an entry per line so that version control merges changes of different entries */
  stringify() {
    const lines = this.entries().map(([from, to]) => `    ${JSON.stringify(from)}: ${JSON.stringify(to)}`);
    return `{\n  "version": 1,\n  "redirects": {${lines.length > 0 ? `\n${lines.join(',\n')}\n  ` : ''}}\n}\n`;
  }
  /**
   * Reads the text form
   * @throws If the text is not a valid list of redirects
   */
  static parse(text: string): [string, string][] {
    const json = JSON.parse(text);
    const redirects = json?.redirects;
    if (json?.version !== 1 || !redirects || typeof redirects !== 'object' || Array.isArray(redirects)) {
      throw new Error('Not a list of redirects');
    }
    return Object.entries(redirects).map(([from, to]) => {
      if (typeof to !== 'string' || !from.startsWith('/') || !to.startsWith('/')) {
        throw new Error(`Invalid redirect of ${from}`);
      }
      return [PathUtils.normalize(from), PathUtils.normalize(to)];
    });
  }
  private async change(edit: (entries: Map<string, string>) => void) {
    // One change at a time, so that undoing one does not take back another
    const task = this._saving.then(async () => {
      const previous = this._entries;
      const next = new Map(previous);
      edit(next);
      if (next.size === previous.size && [...next].every(([from, to]) => previous.get(from) === to)) {
        return;
      }
      this._entries = next;
      try {
        await this._save?.(this);
      } catch (err) {
        this._entries = previous;
        throw err;
      }
    });
    this._saving = task.catch(() => {});
    await task;
  }
}
