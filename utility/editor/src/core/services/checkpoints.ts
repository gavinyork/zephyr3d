import type { VFS } from '@zephyr3d/base';

/**
 * Scene snapshots the editor's MCP bridge takes so an assistant can roll its edits back
 * (scene_checkpoint / scene_restore). They live in the project's assets only because that is
 * where the editor can write; they are editor state, never part of the project, so a build
 * neither ships them nor reads them for anything else.
 */
export const ASSISTANT_CHECKPOINT_DIR = '/assets/.assistant-checkpoints';

/** Whether a project path is inside the assistant's checkpoint folder */
export function isAssistantCheckpointPath(path: string) {
  return path === ASSISTANT_CHECKPOINT_DIR || path.startsWith(`${ASSISTANT_CHECKPOINT_DIR}/`);
}

/** A checkpoint as its sidecar file describes it */
export type CheckpointInfo = {
  id: string;
  path: string;
  scenePath: string;
  label: string;
  createdAt: string;
};

/** Checkpoint ids as the bridge makes them, so an id read from a caller is a plain name */
export const CHECKPOINT_ID = /^ckpt_[a-z0-9]+_[a-z0-9]+$/;

export function checkpointMetaPath(id: string) {
  return `${ASSISTANT_CHECKPOINT_DIR}/${id}.json`;
}

/** The checkpoints of the project on disk, oldest first */
export async function listCheckpoints(vfs: VFS): Promise<CheckpointInfo[]> {
  if (!(await vfs.exists(ASSISTANT_CHECKPOINT_DIR))) {
    return [];
  }
  const list: CheckpointInfo[] = [];
  for (const entry of await vfs.readDirectory(ASSISTANT_CHECKPOINT_DIR)) {
    const id = entry.type === 'file' && entry.name.endsWith('.json') ? entry.name.slice(0, -5) : '';
    if (!CHECKPOINT_ID.test(id) || !(await vfs.exists(`${ASSISTANT_CHECKPOINT_DIR}/${id}.zscn`))) {
      continue;
    }
    try {
      const meta = JSON.parse((await vfs.readFile(checkpointMetaPath(id), { encoding: 'utf8' })) as string);
      list.push({
        id,
        path: `${ASSISTANT_CHECKPOINT_DIR}/${id}.zscn`,
        scenePath: typeof meta?.scenePath === 'string' ? meta.scenePath : '',
        label: typeof meta?.label === 'string' ? meta.label : '',
        createdAt: typeof meta?.createdAt === 'string' ? meta.createdAt : ''
      });
    } catch {
      // an unreadable sidecar: the snapshot can still be restored by id
    }
  }
  return list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * The file journal of checkpoints. After a checkpoint is taken, the first write, deletion or move
 * of each project file saves what the file held before (or that it did not exist) into the
 * journal of the newest checkpoint; restoring a checkpoint puts back, for every file, the oldest
 * of those saved states from that checkpoint on. Every write is journaled, whoever makes it:
 * restoring brings the whole project back to the moment of the checkpoint, as the scene snapshot
 * does for the scene. Regenerable caches and the checkpoints themselves are left out.
 */
type JournalEntry = { path: string; existed: boolean; backup: string };

type JournalTarget = {
  id: string;
  entries: Map<string, JournalEntry>;
  pending: Map<string, Promise<void>>;
  counter: number;
};

type Originals = {
  writeFile: VFS['writeFile'];
  deleteFile: VFS['deleteFile'];
  move: VFS['move'];
  deleteDirectory: VFS['deleteDirectory'];
};

const SKIPPED_PREFIXES = [`${ASSISTANT_CHECKPOINT_DIR}/`, '/.cache/'];

function journalIndexPath(id: string) {
  return `${ASSISTANT_CHECKPOINT_DIR}/${id}.files.json`;
}

function journalDataDir(id: string) {
  return `${ASSISTANT_CHECKPOINT_DIR}/${id}.files`;
}

export class CheckpointJournal {
  private static _vfs: VFS | null = null;
  private static _originals: Originals | null = null;
  private static _target: JournalTarget | null = null;
  private static _ready: Promise<void> = Promise.resolve();

  /** Starts journaling the writes of a project's file system; null when no project is open */
  static attach(vfs: VFS | null) {
    if (this._vfs && this._originals) {
      Object.assign(this._vfs, this._originals);
    }
    this._vfs = vfs;
    this._originals = null;
    this._target = null;
    if (!vfs || vfs.readOnly) {
      this._ready = Promise.resolve();
      return;
    }
    const originals: Originals = {
      writeFile: vfs.writeFile,
      deleteFile: vfs.deleteFile,
      move: vfs.move,
      deleteDirectory: vfs.deleteDirectory
    };
    this._originals = originals;
    const journal = this;
    vfs.writeFile = async function (path, data, options) {
      await journal.record(vfs, [vfs.normalizePath(path)]);
      return originals.writeFile.call(vfs, path, data, options);
    };
    vfs.deleteFile = async function (path) {
      await journal.record(vfs, [vfs.normalizePath(path)]);
      return originals.deleteFile.call(vfs, path);
    };
    vfs.move = async function (sourcePath, targetPath, options) {
      const source = vfs.normalizePath(sourcePath);
      const target = vfs.normalizePath(targetPath);
      const files = await journal.filesUnder(vfs, source);
      const paths = files
        ? files.flatMap((file) => [file, target + file.slice(source.length)])
        : [source, target];
      await journal.record(vfs, paths);
      return originals.move.call(vfs, sourcePath, targetPath, options);
    };
    vfs.deleteDirectory = async function (path, recursive) {
      await journal.record(vfs, (await journal.filesUnder(vfs, vfs.normalizePath(path))) ?? []);
      return originals.deleteDirectory.call(vfs, path, recursive);
    };
    // Writes keep going to the newest checkpoint across page reloads
    this._ready = (async () => {
      try {
        const newest = (await listCheckpoints(vfs)).at(-1);
        if (newest && this._vfs === vfs) {
          this._target = await this.loadTarget(vfs, newest.id);
        }
      } catch (err) {
        console.warn(`Checkpoint journal could not be loaded: ${err}`);
      }
    })();
  }

  /** Journals the writes from now on into a checkpoint just taken */
  static async begin(id: string) {
    await this._ready;
    await this.settle();
    this._target = { id, entries: new Map(), pending: new Map(), counter: 0 };
  }

  /** Deletes the journal of a checkpoint */
  static async drop(id: string) {
    const vfs = this._vfs;
    if (!vfs || !this._originals) {
      return;
    }
    if (this._target?.id === id) {
      await this.settle();
      this._target = null;
    }
    try {
      if (await vfs.exists(journalIndexPath(id))) {
        await this._originals.deleteFile.call(vfs, journalIndexPath(id));
      }
      await this._originals.deleteDirectory.call(vfs, journalDataDir(id), true);
    } catch {
      // a stale journal is harmless
    }
  }

  /**
   * Puts the project files back as they were when the first of ids (oldest first) was taken:
   * each file gets the oldest state the journals of ids saved for it. Returns the paths restored.
   */
  static async restore(ids: string[]): Promise<string[]> {
    const vfs = this._vfs;
    const originals = this._originals;
    if (!vfs || !originals) {
      return [];
    }
    await this._ready;
    await this.settle();
    const states = new Map<string, { id: string; entry: JournalEntry }>();
    for (const id of ids) {
      const target = this._target?.id === id ? this._target : await this.loadTarget(vfs, id);
      for (const entry of target.entries.values()) {
        if (!states.has(entry.path)) {
          states.set(entry.path, { id, entry });
        }
      }
    }
    const restored: string[] = [];
    // The files go back to where they were, old paths of moved assets included; the caller reads the
    // restored list of redirects
    const redirects = vfs.redirects;
    vfs.redirects = null;
    for (const { id, entry } of states.values()) {
      try {
        if (entry.existed) {
          const data = await vfs.readFile(`${journalDataDir(id)}/${entry.backup}`, { encoding: 'binary' });
          const dir = vfs.dirname(entry.path);
          if (!(await vfs.exists(dir))) {
            await vfs.makeDirectory(dir, true);
          }
          await originals.writeFile.call(vfs, entry.path, data, { create: true, encoding: 'binary' });
        } else if (await vfs.exists(entry.path)) {
          await originals.deleteFile.call(vfs, entry.path);
        }
        restored.push(entry.path);
      } catch (err) {
        console.warn(`Checkpoint restore could not put back ${entry.path}: ${err}`);
      }
    }
    vfs.redirects = redirects;
    return restored;
  }

  private static async settle() {
    const target = this._target;
    if (target) {
      await Promise.all(target.pending.values());
    }
  }

  private static async loadTarget(vfs: VFS, id: string): Promise<JournalTarget> {
    const target: JournalTarget = { id, entries: new Map(), pending: new Map(), counter: 0 };
    if (await vfs.exists(journalIndexPath(id))) {
      const list = JSON.parse((await vfs.readFile(journalIndexPath(id), { encoding: 'utf8' })) as string);
      for (const entry of Array.isArray(list) ? list : []) {
        if (typeof entry?.path === 'string') {
          target.entries.set(entry.path, {
            path: entry.path,
            existed: !!entry.existed,
            backup: String(entry.backup ?? '')
          });
          target.counter++;
        }
      }
    }
    return target;
  }

  /** The files under a directory, or null when the path is not a directory */
  private static async filesUnder(vfs: VFS, path: string): Promise<string[] | null> {
    try {
      if (!(await vfs.exists(path)) || !(await vfs.stat(path)).isDirectory) {
        return null;
      }
      const entries = await vfs.readDirectory(path, { recursive: true, includeHidden: true });
      return entries.filter((entry) => entry.type === 'file').map((entry) => vfs.normalizePath(entry.path));
    } catch {
      return null;
    }
  }

  private static async record(vfs: VFS, paths: string[]) {
    await this._ready;
    const target = this._target;
    if (!target || vfs !== this._vfs) {
      return;
    }
    await Promise.all(
      paths.map((path) => {
        if (target.entries.has(path) || SKIPPED_PREFIXES.some((prefix) => path.startsWith(prefix))) {
          return undefined;
        }
        let pending = target.pending.get(path);
        if (!pending) {
          pending = this.save(vfs, target, path).finally(() => target.pending.delete(path));
          target.pending.set(path, pending);
        }
        return pending;
      })
    );
  }

  private static async save(vfs: VFS, target: JournalTarget, path: string) {
    const originals = this._originals!;
    try {
      // Reading the old path of a moved asset would read the asset, which is not there
      const existed =
        !vfs.redirects?.has(path) && (await vfs.exists(path)) && !(await vfs.stat(path)).isDirectory;
      const entry: JournalEntry = { path, existed, backup: '' };
      if (existed) {
        entry.backup = `f${++target.counter}`;
        const data = await vfs.readFile(path, { encoding: 'binary' });
        if (!(await vfs.exists(journalDataDir(target.id)))) {
          await vfs.makeDirectory(journalDataDir(target.id), true);
        }
        await originals.writeFile.call(vfs, `${journalDataDir(target.id)}/${entry.backup}`, data, {
          create: true,
          encoding: 'binary'
        });
      }
      target.entries.set(path, entry);
      await originals.writeFile.call(
        vfs,
        journalIndexPath(target.id),
        JSON.stringify([...target.entries.values()]),
        {
          create: true,
          encoding: 'utf8'
        }
      );
    } catch (err) {
      // The write goes ahead; only rolling it back is lost
      console.warn(`Checkpoint journal could not save ${path}: ${err}`);
    }
  }
}
