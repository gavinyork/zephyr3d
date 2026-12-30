import type { FileMetadata, VFS } from '@zephyr3d/base';
import { PathRedirects, PathUtils, VFSError } from '@zephyr3d/base';
import {
  ASSET_SIDECAR_SUFFIXES,
  getAssetMetaPath,
  getImpostorDir,
  getMeshSDFPath,
  IMPOSTOR_DIR,
  formatImageAtlas,
  formatLanguage,
  formatSoundBank,
  isImageAtlasPath,
  isLanguagePath,
  isSoundBankPath,
  parseLanguage
} from '@zephyr3d/scene';
import { eventBus } from '../eventbus';
import { projectFileName } from '../build/templates';
import { ElectronFS } from './electronfs';

/** Where a project keeps the old paths of its moved assets */
export const REDIRECTS_PATH = '/assets/.redirects.json';

const ASSET_ROOT = '/assets';
const BUILTIN_ROOT = '/assets/@builtins';
const PROJECT_FILE = `/${projectFileName}`;
/** Assets whose content may name other assets by path, as JSON */
export const REFERENCING_EXTENSIONS = new Set([
  '.zscn',
  '.zprefab',
  '.prefab',
  '.zmtl',
  '.zbpt',
  '.zmf',
  '.zui',
  '.zatlas',
  '.ztheme',
  '.zlang',
  '.zsnd',
  '.json'
]);
const SCRIPT_EXTENSIONS = ['.ts', '.js', '.mjs'];
const IMPORT_PATTERN =
  /(\b(?:import|export)\b[^'"`;()]*?\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(['"])([^'"\n]+)\2/g;
const SCRIPT_LITERAL_PATTERN = /(['"`])(\/assets\/[^'"`\n]*)\1/g;

export type AssetMove = { from: string; to: string };

export type AssetMoveResult = {
  moved: AssetMove[];
  /** Scripts whose import statements were rewritten */
  rewritten_scripts: string[];
  /** What did not follow the assets; they moved all the same */
  warnings: string[];
};

export type AssetReferencer = {
  /** The file naming the asset */
  path: string;
  /** The asset it names, where it is now */
  asset: string;
};

export type AssetSyncResult = {
  rewritten: string[];
  released: string[];
  /** Redirects left in place and the files that still need them */
  kept: { from: string; to: string; used_by: string[] }[];
  failed: { path: string; err: string }[];
};

export type AssetLinkReport = {
  broken: { path: string; referencers: string[]; candidates: string[] }[];
  /** Redirects to files that are gone */
  dead_redirects: { from: string; to: string }[];
  /** Files put at the old path of another asset outside the editor; the redirect hides them */
  hidden_files: { path: string; redirects_to: string }[];
  unreadable: { path: string; err: string }[];
};

function under(path: string, dir: string) {
  return path === dir || path.startsWith(`${dir}/`);
}

function differsInCase(a: string, b: string) {
  return a !== b && a.toLowerCase() === b.toLowerCase();
}

function isHidden(path: string) {
  return path.split('/').some((part) => part.startsWith('.'));
}

function isScript(path: string) {
  return !path.endsWith('.d.ts') && SCRIPT_EXTENSIONS.some((ext) => path.endsWith(ext));
}

function isSidecar(path: string) {
  return ASSET_SIDECAR_SUFFIXES.some((suffix) => path.endsWith(suffix));
}

function errorText(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Replaces the strings of a JSON value, keys included and also inside strings holding JSON of
 * their own, by what `map` returns for them
 */
export function mapJsonStrings(node: unknown, map: (value: string) => string): unknown {
  if (typeof node === 'string') {
    const first = node.trimStart()[0];
    if (first === '{' || first === '[') {
      try {
        const parsed = JSON.parse(node);
        const before = JSON.stringify(parsed);
        const after = JSON.stringify(mapJsonStrings(parsed, map));
        return after === before ? node : after;
      } catch {
        // Not JSON
      }
    }
    return map(node);
  }
  if (Array.isArray(node)) {
    return node.map((item) => mapJsonStrings(item, map));
  }
  if (node && typeof node === 'object') {
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [map(key), mapJsonStrings(value, map)])
    );
  }
  return node;
}

/** A path in a file, where it leads now; script paths may leave out the extension */
function followRedirects(redirects: Pick<PathRedirects, 'has' | 'resolve'>, value: string) {
  if (!value.startsWith(`${ASSET_ROOT}/`)) {
    return null;
  }
  for (const ext of ['', ...SCRIPT_EXTENSIONS]) {
    const old = value + ext;
    if (redirects.has(old)) {
      const to = redirects.resolve(old);
      return { old, value: ext && to.endsWith(ext) ? to.slice(0, -ext.length) : to };
    }
  }
  return null;
}

/** The text of an asset that is kept as JSON */
export function formatAsset(path: string, content: any) {
  if (isLanguagePath(path)) {
    return formatLanguage(parseLanguage(JSON.stringify(content)));
  }
  if (isSoundBankPath(path) && content?.type === 'SoundBank' && typeof content.data?.source === 'string') {
    return formatSoundBank({ source: content.data.source, cues: content.data.cues ?? {} });
  }
  return isImageAtlasPath(path) && content?.type === 'ImageAtlas' && Array.isArray(content.data?.regions)
    ? formatImageAtlas(content.data)
    : JSON.stringify(content, null, 2);
}

/** Puts the current paths of moved assets into JSON text that names their old ones */
export function updateAssetPaths(
  text: string,
  redirects: Pick<PathRedirects, 'has' | 'resolve' | 'size'> | null
): string {
  if (!redirects?.size) {
    return text;
  }
  const json = JSON.parse(text);
  const updated = JSON.stringify(
    mapJsonStrings(json, (value) => followRedirects(redirects, value)?.value ?? value)
  );
  return updated === JSON.stringify(json) ? text : updated;
}

/**
 * Moves, copies and deletes the assets of the open project without breaking what refers to them.
 *
 * A moved asset leaves a redirect from its old path (see PathRedirects), kept in
 * {@link REDIRECTS_PATH}: files naming the old path keep working untouched, until
 * {@link AssetReferenceService.sync} writes the current paths into them and removes the redirects.
 * Import statements of scripts are the exception and follow at once, for browsers load the
 * modules of a build by themselves.
 */
export class AssetReferenceService {
  private static _vfs: VFS | null = null;
  private static _saving = false;
  private static _savedText: string | null = null;
  private static _loadError = '';
  private static _task: Promise<unknown> = Promise.resolve();

  /** Why the redirects of the project could not be read, or an empty string */
  static get loadError() {
    return this._loadError;
  }

  /** Starts following the redirects of a project; null when none is open */
  static async attach(vfs: VFS | null) {
    this._vfs?.off('changed', this.handleChanged, this);
    this._vfs = vfs;
    this._savedText = null;
    this._loadError = '';
    if (!vfs) {
      return;
    }
    vfs.redirects = new PathRedirects({
      root: ASSET_ROOT,
      excluded: [BUILTIN_ROOT],
      sidecarSuffixes: [...ASSET_SIDECAR_SUFFIXES],
      save: (redirects) => this.save(vfs, redirects)
    });
    await this.reload();
    vfs.on('changed', this.handleChanged, this);
  }

  /** Reads the redirects of the project again */
  static async reload() {
    const vfs = this._vfs;
    if (!vfs?.redirects) {
      return;
    }
    try {
      const exists = await vfs.exists(REDIRECTS_PATH);
      const text = exists ? ((await vfs.readFile(REDIRECTS_PATH, { encoding: 'utf8' })) as string) : '';
      if (this._saving || vfs !== this._vfs || (exists && text === this._savedText)) {
        return;
      }
      vfs.redirects.load(exists ? PathRedirects.parse(text) : []);
      this._savedText = text;
      this._loadError = '';
    } catch (err) {
      if (!this._saving) {
        this._loadError = `${REDIRECTS_PATH} cannot be read: ${errorText(err)}`;
        console.error(
          `${this._loadError}. Moved assets are not found by their old paths until it is repaired`
        );
      }
    }
  }

  private static handleChanged(_type: string, path: string) {
    // Changed outside the editor, such as by version control
    if (path === REDIRECTS_PATH && !this._saving) {
      void this.reload();
    }
  }

  private static async save(vfs: VFS, redirects: PathRedirects) {
    if (this._loadError) {
      // Overwriting it would lose the redirects it still holds
      throw new Error(this._loadError);
    }
    this._saving = true;
    try {
      const text = redirects.stringify();
      await vfs.writeFile(REDIRECTS_PATH, text, { encoding: 'utf8', create: true });
      this._savedText = text;
    } finally {
      this._saving = false;
    }
  }

  /** Runs file operations one after another, so that each sees the project as the last one left it */
  private static exclusive<T>(run: (vfs: VFS) => Promise<T>): Promise<T> {
    const task = this._task.then(() => {
      const vfs = this._vfs;
      if (!vfs) {
        throw new Error('No project is currently opened');
      }
      return run(vfs);
    });
    this._task = task.catch(() => {});
    return task;
  }

  private static requireWritable(vfs: VFS) {
    if (vfs.readOnly) {
      throw new Error('The project is read-only');
    }
    if (this._loadError) {
      throw new Error(this._loadError);
    }
  }

  private static checkAssetPath(vfs: VFS, value: string) {
    const path = vfs.normalizePath(value);
    if (
      typeof value !== 'string' ||
      !value.startsWith('/') ||
      !path.startsWith(`${ASSET_ROOT}/`) ||
      under(path, BUILTIN_ROOT)
    ) {
      throw new Error(`Not a path of a project asset: ${value}`);
    }
    if (isHidden(path) || isSidecar(path)) {
      throw new Error(`Hidden files and import settings are not assets of their own: ${value}`);
    }
    return path;
  }

  /** The files a path stands for as [file, its path from there], itself when it is a file */
  private static async filesOf(vfs: VFS, path: string): Promise<{ directory: boolean; files: string[] }> {
    if (vfs.redirects?.has(path)) {
      throw new VFSError(
        `${path} is the old path of ${vfs.resolvePath(path)}; use the path the asset is at now`,
        'EREDIRECT',
        path
      );
    }
    if (!(await vfs.exists(path))) {
      throw new Error(`Asset does not exist: ${path}`);
    }
    if (!(await vfs.stat(path)).isDirectory) {
      return { directory: false, files: [path] };
    }
    const entries = await vfs.readDirectory(path, { recursive: true, includeHidden: true });
    return {
      directory: true,
      files: entries.filter((entry) => entry.type === 'file').map((entry) => vfs.normalizePath(entry.path))
    };
  }

  /** Throws unless files can be put at the given paths */
  private static async checkTargets(vfs: VFS, targets: { from: string; to: string }[], moving: boolean) {
    const seen = new Set<string>();
    for (const { from, to } of targets) {
      if (seen.has(to)) {
        throw new Error(`Several assets would end up at ${to}`);
      }
      seen.add(to);
      const current = vfs.resolvePath(to);
      if (current !== to) {
        if (moving && current === from) {
          continue;
        }
        throw new VFSError(
          `${to} is the old path of ${current} and still redirects to it. Choose another path, or sync the asset references first, which frees the path`,
          'EREDIRECT',
          to
        );
      }
      const recased = moving && differsInCase(from, to);
      if (recased && targets.some((other) => other.from !== from && under(from, other.from))) {
        // Exists only if its directory does, which is checked itself
        continue;
      }
      if ((await vfs.exists(to)) && !(recased && !(await this.isListed(vfs, to)))) {
        throw new VFSError(`${to} already exists`, 'EEXIST', to);
      }
    }
  }

  /** Whether a path exists as it is spelled: some file systems find a file by any case of its name */
  private static async isListed(vfs: VFS, path: string) {
    const entries = await vfs.readDirectory(vfs.dirname(path), { includeHidden: true });
    return entries.some((entry) => vfs.normalizePath(entry.path) === path);
  }

  private static async ensureDirectory(vfs: VFS, path: string) {
    if (!(await vfs.exists(path))) {
      await vfs.makeDirectory(path, true);
    }
  }

  /**
   * Moves or renames assets, all or none of them. Import settings, distance fields and impostors go
   * with their asset.
   */
  static move(moves: AssetMove[]): Promise<AssetMoveResult> {
    return this.exclusive(async (vfs) => {
      this.requireWritable(vfs);
      const items: { from: string; to: string; directory: boolean }[] = [];
      const files: AssetMove[] = [];
      for (const move of moves) {
        const from = this.checkAssetPath(vfs, move.from);
        const to = this.checkAssetPath(vfs, move.to);
        if (from === to) {
          continue;
        }
        const source = await this.filesOf(vfs, from);
        if (source.directory && under(to, from)) {
          throw new Error(`Cannot move a directory into itself: ${from} to ${to}`);
        }
        if (items.some((item) => under(item.from, from) || under(from, item.from))) {
          throw new Error(`${from} is moved twice`);
        }
        items.push({ from, to, directory: source.directory });
        files.push(...source.files.map((file) => ({ from: file, to: to + file.slice(from.length) })));
      }
      if (items.length === 0) {
        return { moved: [], rewritten_scripts: [], warnings: [] };
      }
      await this.checkTargets(
        vfs,
        [...items, ...files.filter((file) => !items.some((item) => item.from === file.from))],
        true
      );
      const oldPaths = new Set(vfs.redirects!.entries().map(([from]) => from));
      // By item, by file, the moves that were made
      const done: AssetMove[][][] = [];
      const passed: string[] = [];
      const step = async (from: string, to: string) => {
        const made: AssetMove[] = [];
        done[done.length - 1].push(made);
        if (differsInCase(from, to) && (await vfs.exists(to))) {
          // The file system takes them for one path, so that the move needs a stop in between
          const between = `${to}~renaming`;
          passed.push(between);
          await vfs.move(from, between);
          made.push({ from, to: between });
          from = between;
        }
        await vfs.move(from, to);
        made.push({ from, to });
      };
      try {
        for (const { from, to, directory } of items) {
          await this.ensureDirectory(vfs, vfs.dirname(to));
          done.push([]);
          if (!directory) {
            // Before the file: afterwards their old paths redirect as well
            for (const suffix of ASSET_SIDECAR_SUFFIXES) {
              if (await vfs.exists(from + suffix)) {
                await step(from + suffix, to + suffix);
              }
            }
          }
          await step(from, to);
        }
        if (passed.length > 0) {
          await vfs.redirects!.remove(
            vfs
              .redirects!.entries()
              .flatMap(([from]) => (passed.some((path) => under(from, path)) ? [from] : []))
          );
        }
      } catch (err) {
        // Again what belongs to a file before the file
        for (const { from, to } of done.reverse().flatMap((item) => item.flatMap((made) => made.reverse()))) {
          await vfs.move(to, from).catch((e) => console.error(`Could not move ${to} back to ${from}: ${e}`));
        }
        await vfs
          .redirects!.remove(vfs.redirects!.entries().flatMap(([from]) => (oldPaths.has(from) ? [] : [from])))
          .catch(() => {});
        throw err;
      }
      const warnings: string[] = [];
      await this.moveDerived(vfs, files, warnings);
      const rewritten = await this.rewriteImports(vfs, files, warnings);
      eventBus.dispatchEvent('assets_moved', items);
      if (rewritten.length > 0) {
        eventBus.dispatchEvent('scripts_rewritten', rewritten);
      }
      return {
        moved: items.map(({ from, to }) => ({ from, to })),
        rewritten_scripts: rewritten,
        warnings
      };
    });
  }

  /** Copies an asset, or a directory of them, with its import settings */
  static copy(from: string, to: string): Promise<string[]> {
    return this.exclusive(async (vfs) => {
      this.requireWritable(vfs);
      const source = this.checkAssetPath(vfs, from);
      const target = this.checkAssetPath(vfs, to);
      const { directory, files } = await this.filesOf(vfs, source);
      if (under(target, source)) {
        throw new Error(`Cannot copy ${source} into itself`);
      }
      const copies = files.map((file) => ({ from: file, to: target + file.slice(source.length) }));
      if (!directory && (await vfs.exists(getAssetMetaPath(source)))) {
        copies.push({ from: getAssetMetaPath(source), to: getAssetMetaPath(target) });
      }
      await this.checkTargets(vfs, directory ? [{ from: source, to: target }, ...copies] : copies, false);
      if (directory) {
        await this.ensureDirectory(vfs, target);
      }
      for (const copy of copies) {
        await vfs.copyFile(copy.from, copy.to);
      }
      return copies.map((copy) => copy.to).filter((path) => !isSidecar(path));
    });
  }

  /** Deletes assets with what belongs to them, into the system trash where there is one */
  static remove(paths: string[]): Promise<string[]> {
    return this.exclusive(async (vfs) => {
      this.requireWritable(vfs);
      const targets: { path: string; directory: boolean }[] = [];
      const files: string[] = [];
      for (const value of paths) {
        const path = this.checkAssetPath(vfs, value);
        const source = await this.filesOf(vfs, path);
        targets.push({ path, directory: source.directory });
        files.push(...source.files);
      }
      const tops = targets.filter(
        ({ path }, i) =>
          !targets.some((other, j) => i !== j && under(path, other.path) && (path !== other.path || j < i))
      );
      eventBus.dispatchEvent(
        'assets_deleting',
        tops.map(({ path }) => path)
      );
      const run = async () => {
        for (const { path, directory } of tops) {
          if (directory) {
            await vfs.deleteDirectory(path, true);
          } else {
            // Before the file, whose redirects lead to them
            for (const suffix of ASSET_SIDECAR_SUFFIXES) {
              if (await vfs.exists(path + suffix)) {
                await vfs.deleteFile(path + suffix);
              }
            }
            await vfs.deleteFile(path);
          }
        }
      };
      await (vfs instanceof ElectronFS ? vfs.withTrash(run) : run());
      // Baked data can be baked again
      for (const { from } of await this.derivedOf(
        vfs,
        files.map((file) => ({ from: file, to: file }))
      )) {
        await (
          (await vfs.stat(from)).isDirectory ? vfs.deleteDirectory(from, true) : vfs.deleteFile(from)
        ).catch((err) => console.warn(`Could not delete ${from}: ${err}`));
      }
      return tops.map(({ path }) => path);
    });
  }

  /** The baked files named after the paths of assets, and where they belong once the assets moved */
  private static async derivedOf(vfs: VFS, files: AssetMove[]) {
    const result: AssetMove[] = [];
    const impostors = (await vfs.exists(IMPOSTOR_DIR))
      ? (await vfs.readDirectory(IMPOSTOR_DIR, { includeHidden: true })).map((entry) =>
          vfs.normalizePath(entry.path)
        )
      : [];
    for (const { from, to } of files) {
      if (from.endsWith('.zmsh') && (await vfs.exists(getMeshSDFPath(from)))) {
        result.push({ from: getMeshSDFPath(from), to: getMeshSDFPath(to) });
      }
      const base = getImpostorDir(from);
      for (const dir of impostors) {
        if (dir === base || /^@lod\d+$/.test(dir.startsWith(base) ? dir.slice(base.length) : '')) {
          result.push({ from: dir, to: getImpostorDir(to) + dir.slice(base.length) });
        }
      }
    }
    return result;
  }

  private static async moveDerived(vfs: VFS, files: AssetMove[], warnings: string[]) {
    for (const { from, to } of await this.derivedOf(vfs, files)) {
      try {
        // Left by an asset that was at the path before
        if (await vfs.exists(to)) {
          await ((await vfs.stat(to)).isDirectory ? vfs.deleteDirectory(to, true) : vfs.deleteFile(to));
        }
        await vfs.move(from, to);
      } catch (err) {
        warnings.push(`${from} was not moved and has to be baked again: ${errorText(err)}`);
      }
    }
  }

  /** Points import statements at moved scripts, and those of moved scripts at what they imported */
  private static async rewriteImports(vfs: VFS, moves: AssetMove[], warnings: string[]) {
    if (!moves.some((move) => isScript(move.from))) {
      return [];
    }
    const oldPathOf = new Map(moves.map((move) => [move.to, move.from]));
    const rewritten: string[] = [];
    for (const { path } of await this.assetFiles(vfs)) {
      if (!isScript(path)) {
        continue;
      }
      try {
        const code = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
        const oldDir = vfs.dirname(oldPathOf.get(path) ?? path);
        const dir = vfs.dirname(path);
        const parts: string[] = [];
        let last = 0;
        for (const match of code.matchAll(IMPORT_PATTERN)) {
          const spec = match[3];
          const cut = spec.search(/[?]/);
          const name = cut >= 0 ? spec.slice(0, cut) : spec;
          const relative = /^\.\.?\//.test(name);
          const old = relative
            ? vfs.normalizePath(vfs.join(oldDir, name))
            : name.startsWith('#/')
              ? vfs.normalizePath(name.slice(1))
              : name.startsWith(`${ASSET_ROOT}/`)
                ? vfs.normalizePath(name)
                : '';
          const target = old && (await this.resolveModule(vfs, old));
          if (!target) {
            continue;
          }
          const wanted = target.module;
          const names = relative ? vfs.normalizePath(vfs.join(dir, name)) : old;
          if (names === wanted) {
            continue;
          }
          let next = wanted;
          if (relative) {
            next = PathUtils.relative(dir, wanted);
            next = next.startsWith('.') ? next : `./${next}`;
          } else if (name.startsWith('#/')) {
            next = `#${wanted}`;
          }
          const start = match.index! + match[1].length + 1;
          parts.push(code.slice(last, start), next + (cut >= 0 ? spec.slice(cut) : ''));
          last = start + spec.length;
        }
        if (parts.length > 0) {
          await vfs.writeFile(path, parts.join('') + code.slice(last), { encoding: 'utf8', create: true });
          rewritten.push(path);
        }
      } catch (err) {
        warnings.push(`The imports of ${path} could not be updated: ${errorText(err)}`);
      }
    }
    return rewritten;
  }

  /** The file a module name stands for, and the name of it in the same form, extension left out or not */
  private static async resolveModule(vfs: VFS, name: string) {
    for (const ext of ['', ...SCRIPT_EXTENSIONS]) {
      const path = name + ext;
      if ((await vfs.exists(path)) && (await vfs.stat(path)).isFile) {
        const file = vfs.resolvePath(path);
        return { file, module: ext && file.endsWith(ext) ? file.slice(0, -ext.length) : file };
      }
    }
    return null;
  }

  /** The visible files of the project, built-in ones left out */
  private static async assetFiles(vfs: VFS): Promise<FileMetadata[]> {
    const entries = await vfs.readDirectory(ASSET_ROOT, { recursive: true, includeHidden: true });
    return entries
      .map((entry) => ({ ...entry, path: vfs.normalizePath(entry.path) }))
      .filter((entry) => entry.type === 'file' && !isHidden(entry.path) && !under(entry.path, BUILTIN_ROOT));
  }

  /** The asset paths a file names as they are written in it. Throws when it cannot be parsed */
  private static async namesIn(vfs: VFS, path: string): Promise<Set<string>> {
    const names = new Set<string>();
    const text = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
    if (isScript(path)) {
      for (const match of text.matchAll(SCRIPT_LITERAL_PATTERN)) {
        names.add(match[2]);
      }
    } else if (text.includes(`${ASSET_ROOT}/`)) {
      mapJsonStrings(JSON.parse(text), (value) => {
        if (value.startsWith(`${ASSET_ROOT}/`)) {
          names.add(value);
        }
        return value;
      });
    }
    return names;
  }

  private static async referencingFiles(vfs: VFS) {
    const files = (await this.assetFiles(vfs))
      .map((entry) => entry.path)
      .filter((path) => REFERENCING_EXTENSIONS.has(PathUtils.extname(path).toLowerCase()) || isScript(path));
    if (await vfs.exists(PROJECT_FILE)) {
      files.push(PROJECT_FILE);
    }
    return files;
  }

  /**
   * The files naming assets, by their current or an old path. The assets may be directories; files
   * among the assets themselves are left out.
   */
  static async findReferencers(paths: string[]): Promise<AssetReferencer[]> {
    const vfs = this._vfs;
    if (!vfs) {
      return [];
    }
    const targets = paths.map((path) => vfs.resolvePath(path));
    const result: AssetReferencer[] = [];
    for (const file of await this.referencingFiles(vfs)) {
      if (targets.some((target) => under(file, target))) {
        continue;
      }
      const assets = new Set<string>();
      try {
        for (const name of await this.namesIn(vfs, file)) {
          const module =
            isScript(file) || !PathUtils.extname(name) ? await this.resolveModule(vfs, name) : null;
          const asset = module?.file ?? vfs.resolvePath(name);
          if (targets.some((target) => under(asset, target))) {
            assets.add(asset);
          }
        }
        if (isScript(file)) {
          const code = (await vfs.readFile(file, { encoding: 'utf8' })) as string;
          for (const [, , , spec] of code.matchAll(IMPORT_PATTERN)) {
            const name = spec.split('?')[0];
            if (/^\.\.?\//.test(name) || name.startsWith('#/')) {
              const module = await this.resolveModule(
                vfs,
                vfs.normalizePath(name.startsWith('#/') ? name.slice(1) : vfs.join(vfs.dirname(file), name))
              );
              if (module && targets.some((target) => under(module.file, target))) {
                assets.add(module.file);
              }
            }
          }
        }
      } catch {
        // Unreadable files are reported by checkLinks()
        continue;
      }
      result.push(...[...assets].sort().map((asset) => ({ path: file, asset })));
    }
    return result;
  }

  /**
   * Writes the current paths of moved assets into the files naming their old ones, and removes the
   * redirects no file needs any more. String literals of scripts are left for the user to change,
   * with the redirects they need.
   *
   * The open scene must be saved, and loaded again afterwards: its objects remember old paths.
   *
   * @param force - Remove every redirect, even those still needed
   */
  static sync(options?: { dryRun?: boolean; force?: boolean }): Promise<AssetSyncResult> {
    return this.exclusive(async (vfs) => {
      const { dryRun = false, force = false } = options ?? {};
      if (!dryRun) {
        this.requireWritable(vfs);
      }
      const redirects = vfs.redirects!;
      const result: AssetSyncResult = { rewritten: [], released: [], kept: [], failed: [] };
      if (redirects.size === 0) {
        return result;
      }
      if (!dryRun) {
        const paths = new Map(redirects.entries());
        const moved = {
          size: paths.size,
          has: (path: string) => paths.has(path),
          resolve: (path: string) => paths.get(path) ?? path
        };
        eventBus.dispatchEvent('assets_syncing', (text) => updateAssetPaths(text, moved));
      }
      const usedBy = new Map<string, Set<string>>();
      const keep = (old: string, file: string) => {
        const owner =
          redirects.entries().find(([from]) => old === from || old.startsWith(`${from}.z`))?.[0] ?? old;
        usedBy.set(owner, (usedBy.get(owner) ?? new Set()).add(file));
      };
      const files = await this.referencingFiles(vfs);
      const preloads = (await this.assetFiles(vfs))
        .map((entry) => entry.path)
        .filter((path) => path.endsWith('.zpreload'));
      for (const file of [...files, ...preloads]) {
        let text = '';
        try {
          text = (await vfs.readFile(file, { encoding: 'utf8' })) as string;
          if (isScript(file)) {
            for (const match of text.matchAll(SCRIPT_LITERAL_PATTERN)) {
              const followed = followRedirects(redirects, match[2]);
              if (followed) {
                keep(followed.old, file);
              }
            }
            continue;
          }
          if (!text.includes(`${ASSET_ROOT}/`)) {
            continue;
          }
          let changed = false;
          const json = mapJsonStrings(JSON.parse(text), (value) => {
            const followed = followRedirects(redirects, value);
            changed ||= !!followed;
            return followed?.value ?? value;
          });
          if (changed) {
            if (!dryRun) {
              await vfs.writeFile(file, formatAsset(file, json), { encoding: 'utf8', create: true });
            }
            result.rewritten.push(file);
          }
        } catch (err) {
          // Keep what its text mentions; a preload list is recorded again when its scene opens
          if (!preloads.includes(file)) {
            result.failed.push({ path: file, err: errorText(err) });
            for (const [from] of redirects.entries()) {
              if (!text || text.includes(from)) {
                keep(from, file);
              }
            }
          }
        }
      }
      for (const [from, to] of redirects.entries()) {
        const users = usedBy.get(from);
        if (users && !force) {
          result.kept.push({ from, to, used_by: [...users].sort() });
        } else {
          result.released.push(from);
        }
      }
      if (!dryRun) {
        await redirects.remove(result.released);
      }
      return result;
    });
  }

  /** Looks for references to missing files, and for redirects that cannot do their work */
  static async checkLinks(): Promise<AssetLinkReport> {
    const vfs = this._vfs;
    const report: AssetLinkReport = { broken: [], dead_redirects: [], hidden_files: [], unreadable: [] };
    if (!vfs) {
      return report;
    }
    if (this._loadError) {
      report.unreadable.push({ path: REDIRECTS_PATH, err: this._loadError });
    }
    const files = (await this.assetFiles(vfs)).map((entry) => entry.path);
    const present = new Set(files);
    const redirects = vfs.redirects!;
    for (const [from, to] of redirects.entries()) {
      if (present.has(from)) {
        report.hidden_files.push({ path: from, redirects_to: to });
      }
      if (!present.has(to)) {
        report.dead_redirects.push({ from, to });
      }
    }
    const missing = new Map<string, Set<string>>();
    const check = async (path: string, file: string, module: boolean) => {
      // Directories and what the editor keeps in hidden ones are not assets
      if (isHidden(path) || under(path, BUILTIN_ROOT)) {
        return;
      }
      const names = module || !PathUtils.extname(path) ? ['', ...SCRIPT_EXTENSIONS] : [''];
      if (names.some((ext) => present.has(redirects.resolve(path + ext)))) {
        return;
      }
      if (!module && (await vfs.exists(path)) && !redirects.has(path)) {
        return;
      }
      missing.set(path, (missing.get(path) ?? new Set()).add(file));
    };
    for (const file of await this.referencingFiles(vfs)) {
      try {
        for (const name of await this.namesIn(vfs, file)) {
          // A template string or the start of a path a script completes is no path
          if (!isScript(file) || (!name.includes('${') && PathUtils.extname(name))) {
            await check(vfs.normalizePath(name), file, false);
          }
        }
        if (isScript(file)) {
          const code = (await vfs.readFile(file, { encoding: 'utf8' })) as string;
          for (const [, , , spec] of code.matchAll(IMPORT_PATTERN)) {
            const name = spec.split('?')[0];
            if (/^\.\.?\//.test(name)) {
              await check(vfs.normalizePath(vfs.join(vfs.dirname(file), name)), file, true);
            }
          }
        }
      } catch (err) {
        report.unreadable.push({ path: file, err: errorText(err) });
      }
    }
    for (const file of files.filter((path) => path.toLowerCase().endsWith('.gltf'))) {
      try {
        const json = JSON.parse((await vfs.readFile(file, { encoding: 'utf8' })) as string);
        for (const { uri } of [...(json.buffers ?? []), ...(json.images ?? [])]) {
          if (typeof uri === 'string' && !/^[a-z]+:/i.test(uri)) {
            await check(vfs.normalizePath(vfs.join(vfs.dirname(file), decodeURIComponent(uri))), file, false);
          }
        }
      } catch (err) {
        report.unreadable.push({ path: file, err: errorText(err) });
      }
    }
    for (const [path, referencers] of [...missing].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const name = PathUtils.basename(path);
      report.broken.push({
        path,
        referencers: [...referencers].sort(),
        candidates: files.filter((file) => PathUtils.basename(file) === name).slice(0, 10)
      });
    }
    return report;
  }
}
