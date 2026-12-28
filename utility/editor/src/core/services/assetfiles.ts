import { VFSError, type VFS } from '@zephyr3d/base';
import { eventBus } from '../eventbus';
import { copyAssetMeta } from './assetmeta';
import { ProjectService } from './project';

// How editor features write project assets. The old path of a moved asset still leads to the asset
// (VFS.redirects), so that exists() and readFile() answer for a file that is somewhere else, while
// writing there is refused:
//
//   editing an existing asset   AssetFile.open(path), then file.read() and file.write()
//   making a new one            AssetFile.create(path) or writeAsset(path, data)
//   choosing its name           occupiedPathError(path), then exists()
//   moving, copying, deleting   AssetReferenceService
//
// Writing through the VFS itself is an ESLint error in the editor, see eslint.config.mjs.

/** Why nothing new can be saved to a path that an asset was moved away from, or null */
export function occupiedPathError(path: string, vfs: VFS = ProjectService.VFS): string | null {
  const current = vfs.resolvePath(path);
  return current === vfs.normalizePath(path)
    ? null
    : `${path} is the old path of ${current} and still redirects to it. Choose another name, or use Project > Sync Asset References first, which frees the path`;
}

/**
 * Where the asset at a path, maybe an old one, is now. To compare and to show paths: a file to be
 * written is opened with AssetFile.open(), which goes on following it.
 */
export function currentAssetPath(path: string, vfs: VFS = ProjectService.VFS): string {
  return vfs.resolvePath(path);
}

function checkFree(path: string, vfs: VFS) {
  const occupied = occupiedPathError(path, vfs);
  if (occupied) {
    throw new VFSError(occupied, 'EREDIRECT', path);
  }
}

/**
 * Writes a file, replacing one that is there, with the directories it needs
 * @throws If the path is the old path of a moved asset
 */
export async function writeAsset(
  path: string,
  data: string | ArrayBuffer | ArrayBufferView,
  vfs: VFS = ProjectService.VFS
) {
  checkFree(path, vfs);
  const directory = vfs.dirname(path);
  if (directory !== '/' && !(await vfs.exists(directory))) {
    await vfs.makeDirectory(directory, true);
  }
  await vfs.writeFile(path, data as string | ArrayBuffer, {
    encoding: typeof data === 'string' ? 'utf8' : 'binary',
    create: true
  });
}

/**
 * Copies a file with its import settings
 * @throws If the target is the old path of a moved asset, or exists and may not be overwritten
 */
export async function copyAssetFile(from: string, to: string, options?: { overwrite?: boolean; vfs?: VFS }) {
  const vfs = options?.vfs ?? ProjectService.VFS;
  checkFree(to, vfs);
  await vfs.copyFile(from, to, { overwrite: !!options?.overwrite });
  await copyAssetMeta(vfs, currentAssetPath(from, vfs), to);
}

/** An asset being edited, which stays the same one when it is moved and its old path is used again */
export class AssetFile {
  private _path: string;
  private readonly _vfs: VFS;
  /** Called with the new path when the asset was moved */
  onMoved: ((path: string) => void) | null = null;
  private constructor(path: string, vfs: VFS) {
    this._path = path;
    this._vfs = vfs;
    eventBus.on('assets_moved', this.follow, this);
  }
  /** The asset at a path, or the one that was moved away from there */
  static open(path: string, vfs: VFS = ProjectService.VFS) {
    return new AssetFile(vfs.resolvePath(path), vfs);
  }
  /**
   * A new asset, whose file is made by the first write()
   * @throws If the path is the old path of a moved asset
   */
  static create(path: string, vfs: VFS = ProjectService.VFS) {
    checkFree(path, vfs);
    return new AssetFile(vfs.normalizePath(path), vfs);
  }
  /** Where the asset is now */
  get path() {
    return this._path;
  }
  get vfs() {
    return this._vfs;
  }
  async readText() {
    return (await this._vfs.readFile(this._path, { encoding: 'utf8' })) as string;
  }
  async write(data: string | ArrayBuffer | ArrayBufferView) {
    await writeAsset(this._path, data, this._vfs);
  }
  /** Stops following the asset */
  dispose() {
    eventBus.off('assets_moved', this.follow, this);
    this.onMoved = null;
  }
  private follow() {
    const path = this._vfs.resolvePath(this._path);
    if (path !== this._path) {
      this._path = path;
      this.onMoved?.(path);
    }
  }
}

/**
 * Where the graph of a material is stored: beside it under the same name, or with a number appended
 * while another material uses that file, as after a material was renamed and a new one took its name.
 */
export async function getBlueprintPath(materialPath: string, vfs: VFS = ProjectService.VFS): Promise<string> {
  const stem = vfs.join(vfs.dirname(materialPath), vfs.basename(materialPath, vfs.extname(materialPath)));
  let own = '';
  // Reading an old path would give the material that was moved away
  if (!occupiedPathError(materialPath, vfs)) {
    try {
      const content = JSON.parse((await vfs.readFile(materialPath, { encoding: 'utf8' })) as string);
      own = typeof content?.data?.IR === 'string' ? currentAssetPath(content.data.IR, vfs) : '';
    } catch {
      // Not saved yet
    }
  }
  if (own.startsWith(stem) && /^(_\d+)?\.zbpt$/.test(own.slice(stem.length))) {
    return own;
  }
  for (let index = 0; ; index++) {
    const candidate = `${stem}${index > 0 ? `_${index}` : ''}.zbpt`;
    if (!occupiedPathError(candidate, vfs) && !(await vfs.exists(candidate))) {
      return candidate;
    }
  }
}

/** Window title of the editor of an asset, distinct for assets of the same name in other directories */
export function assetEditorTitle(path: string, label?: string) {
  const vfs = ProjectService.VFS;
  const name = label && !label.includes('/') ? label : vfs.basename(path, vfs.extname(path));
  return `${name}##${path}`;
}
