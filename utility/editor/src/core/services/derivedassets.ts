import type { VFS } from '@zephyr3d/base';
import type {
  AssetSourceKind,
  AudioImportSettings,
  MeshImportSettings,
  TextureImportSettings
} from '@zephyr3d/scene';
import {
  ASSET_META_EXTENSION,
  getEngine,
  isAssetMetaPath,
  isSRGBTextureUsage,
  meshNeedsDerivedCopy,
  readAudioImportSettings,
  readMeshImportSettings,
  readTextureImportSettings,
  readZmshBinary,
  resolveTextureCompression
} from '@zephyr3d/scene';
import { isTextureSourcePath } from './assetmeta';
import { isAudioPath } from './audioassets';
import { encodeAudio } from './audioencoder';
import { encodeDerivedPrimitive, getPrimitiveTriangleCount, isCompressiblePrimitive } from './meshencoder';
import type { EncodeRequest, EncodeResponse } from '../../workers/basis_encode';

const TEXTURE_ENCODER_ID = 'basisu-v2_50';
const TEXTURE_PIPELINE_VERSION = 1;
const MESH_ENCODER_ID = 'meshopt-1.3';
const MESH_PIPELINE_VERSION = 1;
const AUDIO_ENCODER_ID = 'webcodecs-opus';
const AUDIO_PIPELINE_VERSION = 1;

export const DERIVED_CACHE_ROOT = '/.cache';
const DERIVED_DIR = '/.cache/derived';
const INDEX_PATH = '/.cache/derived/source-index.json';

const KINDS = {
  texture: { dir: `${DERIVED_DIR}/textures`, ext: '.ktx2', mimeType: 'image/ktx2' },
  primitive: { dir: `${DERIVED_DIR}/meshes`, ext: '.zmsh', mimeType: 'application/octet-stream' },
  audio: { dir: `${DERIVED_DIR}/audio`, ext: '.ogg', mimeType: 'audio/ogg' }
} as const;

export interface DerivedAssetStatus {
  state: 'unavailable' | 'uncompressed' | 'pending' | 'ready' | 'failed';
  sourceSize?: number;
  derivedSize?: number;
  loaded?: boolean;
  /** Path of the derived copy, once it is ready */
  file?: string;
  error?: string;
  /** Uncompressed although the settings ask for it, as a compressed copy would be no better */
  sourceOnly?: boolean;
  /** Meshes: triangles of the source */
  sourceTriangles?: number;
  /** Meshes: levels of detail in the derived copy, the source included, once it is ready */
  lodLevels?: number;
}

interface SourceIndexEntry {
  size: number;
  modified: number;
  hash: string;
  /** Meshes: triangles of the source, measured when first needed */
  triangles?: number;
  /**
   * Settings key that, when encoded, turned out to have nothing to derive, so the source ships as it
   * is. Meshes: no level of detail could be made and no compression asked for. Audio: the source is
   * compressed already, or smaller than the copy
   */
  sourceOnly?: string;
}

interface PendingEncode {
  resolve: (res: EncodeResponse) => void;
  reject: (err: Error) => void;
}

async function sha1Hex(data: ArrayBuffer | string) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Which pipeline a source file goes through, or null if it is not a derived asset source */
export function getDerivedAssetKind(path: string): AssetSourceKind | null {
  if (isTextureSourcePath(path)) {
    return 'texture';
  }
  if (path.toLowerCase().endsWith('.zmsh')) {
    return 'primitive';
  }
  return isAudioPath(path) ? 'audio' : null;
}

function textureSettingsKey(settings: TextureImportSettings) {
  // Fixed field order, so the key does not depend on how the settings object was built
  const { usage, compression, quality, maxSize, mipmaps } = settings;
  return JSON.stringify([usage, compression, quality, maxSize, mipmaps]);
}

function meshSettingsKey(settings: MeshImportSettings) {
  const key: unknown[] = [settings.compression, settings.normalBits];
  // Level settings join the key only when levels are made, so compressed copies without levels
  // keep their key
  if (settings.lodEnabled) {
    key.push(settings.lodMinTriangles, settings.lodReduction, settings.lodPixelError);
  }
  return JSON.stringify(key);
}

function audioSettingsKey(settings: AudioImportSettings) {
  return JSON.stringify([settings.compression, settings.quality, settings.channels]);
}

export class DerivedAssetService {
  private static _vfs: VFS | null = null;
  private static _index: Record<string, SourceIndexEntry> = {};
  private static _indexLoaded: Promise<void> | null = null;
  private static _indexDirty = false;
  private static _indexSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private static readonly _queue: string[] = [];
  private static readonly _queued = new Set<string>();
  private static readonly _failed = new Map<string, string>();
  private static _running = false;
  private static _current = '';
  private static _done = 0;
  private static _worker: Worker | null = null;
  private static readonly _pending = new Map<number, PendingEncode>();
  /** Derived file last handed to the asset loader, per source path, this session */
  private static readonly _served = new Map<string, string>();
  /** Content hash of .zmsh files found to hold nothing compressible (parametric shapes) */
  private static readonly _notCompressible = new Map<string, string>();
  /** Encodes running now, per source path, so a build or import waiting on one shares the queue's */
  private static readonly _encoding = new Map<string, Promise<void>>();
  /** Levels of detail per derived mesh file, read from its header for display */
  private static readonly _derivedLevels = new Map<string, number>();
  private static _nextId = 1;

  /** Starts serving derived assets for a project; null stops it */
  static attach(vfs: VFS | null) {
    if (vfs === this._vfs) {
      return;
    }
    this.flushIndex();
    this._vfs?.off('changed', this.handleVFSChanged, this);
    this._vfs = vfs;
    this._index = {};
    this._indexLoaded = null;
    this._queue.length = 0;
    this._queued.clear();
    this._failed.clear();
    this._served.clear();
    this._notCompressible.clear();
    this._derivedLevels.clear();
    this._done = 0;
    getEngine().resourceManager.assetManager.assetSourceResolver = vfs
      ? Object.assign((url: string, kind: AssetSourceKind) => this.resolve(url, kind), {
          locate: (url: string, kind: AssetSourceKind) => this.locate(url, kind)
        })
      : null;
    if (vfs && !vfs.readOnly) {
      vfs.on('changed', this.handleVFSChanged, this);
      void this.scanProject(vfs);
    }
  }

  /**
   * Queues every asset whose derived copy is missing, whether or not a scene
   * uses it yet: a build needs them all. Unchanged sources cost one stat each,
   * since their content hash comes from the index.
   */
  private static async scanProject(vfs: VFS) {
    let files: { path: string; type: string }[];
    try {
      files = await vfs.glob('/assets/**/*', {
        includeHidden: true,
        includeDirs: false,
        includeFiles: true,
        recursive: true
      });
    } catch (err) {
      console.warn(`Failed to scan project assets: ${err}`);
      return;
    }
    for (const file of files) {
      if (this._vfs !== vfs) {
        return;
      }
      if (
        file.type === 'file' &&
        !file.path.startsWith('/assets/@builtins/') &&
        getDerivedAssetKind(file.path)
      ) {
        try {
          await this.ensureDerived(file.path, false);
        } catch (err) {
          console.warn(`Failed to check derived asset for ${file.path}: ${err}`);
        }
      }
    }
  }

  /** Re-queues an asset when its source or its .zmeta sidecar changes */
  private static handleVFSChanged(
    type: 'created' | 'deleted' | 'moved' | 'modified',
    path: string,
    itemType: 'file' | 'directory'
  ) {
    if (itemType !== 'file' || type === 'deleted' || !path.startsWith('/assets/')) {
      return;
    }
    const source = isAssetMetaPath(path) ? path.slice(0, -ASSET_META_EXTENSION.length) : path;
    if (getDerivedAssetKind(source)) {
      this.request(source);
    }
  }

  /** One-line progress for the status bar, empty when idle */
  static get statusText() {
    if (!this._running && this._queue.length === 0) {
      return this._failed.size > 0 ? `Asset compression: ${this._failed.size} failed (see console)` : '';
    }
    const name = this._current.slice(this._current.lastIndexOf('/') + 1);
    return `Compressing assets ${this._done + 1}/${this._done + this._queue.length + 1}: ${name}`;
  }

  /**
   * Where an asset stands in the pipeline, for display. `loaded` tells whether
   * the current derived copy is what the editor actually loaded this session,
   * which pixels alone cannot show: a good encode looks like its source.
   */
  static async getStatus(path: string): Promise<DerivedAssetStatus> {
    const vfs = this._vfs;
    if (!vfs) {
      return { state: 'unavailable' };
    }
    const sourceSize = (await vfs.stat(path).catch(() => null))?.size ?? 0;
    const mesh = getDerivedAssetKind(path) === 'primitive';
    const sourceTriangles = mesh ? ((await this.getSourceTriangles(vfs, path)) ?? undefined) : undefined;
    const target = await this.getDerivedPath(vfs, path);
    if (!target) {
      const sourceOnly = this._index[path]?.sourceOnly;
      return {
        state: 'uncompressed',
        sourceSize,
        sourceTriangles,
        sourceOnly: !!sourceOnly && sourceOnly === (await this.getSettingsKey(vfs, path))
      };
    }
    if (await vfs.exists(target)) {
      const derivedSize = (await vfs.stat(target)).size;
      return {
        state: 'ready',
        sourceSize,
        derivedSize,
        file: target,
        loaded: this._served.get(path) === target,
        sourceTriangles,
        lodLevels: mesh ? await this.getDerivedLevels(vfs, target) : undefined
      };
    }
    if (this._failed.has(path)) {
      return { state: 'failed', sourceSize, error: this._failed.get(path), sourceTriangles };
    }
    return { state: 'pending', sourceSize, sourceTriangles };
  }

  /** Levels of detail of a derived mesh file, the source included */
  private static async getDerivedLevels(vfs: VFS, target: string) {
    let levels = this._derivedLevels.get(target);
    if (levels === undefined) {
      try {
        const data = (await vfs.readFile(target, { encoding: 'binary' })) as ArrayBuffer;
        levels = readZmshBinary(data).header.lods?.length ?? 1;
      } catch {
        levels = 1;
      }
      this._derivedLevels.set(target, levels);
    }
    return levels;
  }

  /**
   * Derived copies of meshes, made now where missing, so they load with their levels of detail
   * right away rather than after the background queue. Failures are logged and skipped.
   * @param onProgress - Called after each mesh with the count done
   */
  static async deriveMeshesNow(paths: string[], onProgress?: (done: number, total: number) => void) {
    let done = 0;
    for (const path of paths) {
      try {
        await this.getDerivedFile(path);
      } catch (err) {
        console.error(`Failed to process mesh ${path}: ${err}`);
      }
      onProgress?.(++done, paths.length);
    }
  }

  /**
   * Derived copy of an asset, encoded now if missing. For builds, which need
   * every asset rather than the ones a scene happened to load. Null when the
   * asset ships as its source; throws when encoding fails.
   */
  static async getDerivedFile(path: string): Promise<string | null> {
    const vfs = this._vfs;
    if (!vfs || !getDerivedAssetKind(path)) {
      return null;
    }
    let target = await this.getDerivedPath(vfs, path);
    if (target && !(await vfs.exists(target))) {
      await this.encodeOne(path);
      // Encoding may find the source has nothing to compress
      target = await this.getDerivedPath(vfs, path);
      if (target && !(await vfs.exists(target))) {
        throw new Error(`No compressed copy could be produced for ${path}`);
      }
    }
    return target;
  }

  /** Re-encodes an asset now, e.g. after its settings changed */
  static request(path: string) {
    this._failed.delete(path);
    void this.ensureDerived(path);
  }

  /**
   * Asset source resolver: the derived copy when it exists, otherwise null (load
   * the source) after queueing the encode, so the next load gets the compressed copy.
   */
  private static async resolve(url: string, kind: AssetSourceKind) {
    const vfs = this._vfs;
    const target = await this.locate(url, kind);
    return target && vfs
      ? {
          data: (await vfs.readFile(target, { encoding: 'binary' })) as ArrayBuffer,
          mimeType: KINDS[kind].mimeType
        }
      : null;
  }

  /** Path of the derived copy the asset source resolver answers with */
  private static async locate(url: string, kind: AssetSourceKind) {
    const vfs = this._vfs;
    if (!vfs || !url.startsWith('/assets/') || getDerivedAssetKind(url) !== kind) {
      return null;
    }
    const target = await this.getDerivedPath(vfs, url);
    if (!target) {
      return null;
    }
    if (await vfs.exists(target)) {
      this._served.set(url, target);
      return target;
    }
    if (!this._failed.has(url)) {
      this.enqueue(url);
    }
    return null;
  }

  private static async ensureDerived(path: string, invalidate = true) {
    const vfs = this._vfs;
    if (!vfs || !getDerivedAssetKind(path)) {
      return;
    }
    const target = await this.getDerivedPath(vfs, path);
    if (target && !(await vfs.exists(target))) {
      this.enqueue(path);
    } else if (invalidate) {
      // Settings went back to an already cached variant, or to no compression
      this.invalidate(path);
    }
  }

  /** Has later loads of an asset ask again which copy to use */
  private static invalidate(path: string) {
    getEngine().resourceManager.assetManager.invalidateAsset(path);
    if (getDerivedAssetKind(path) === 'audio') {
      // Sound banks keep the clip they play
      getEngine().audio.releaseClip(path);
    }
  }

  /** What a derived copy is made with, or null if the settings of the asset ask for none */
  private static async getSettingsKey(vfs: VFS, path: string): Promise<string | null> {
    switch (getDerivedAssetKind(path)) {
      case 'texture': {
        const settings = await readTextureImportSettings(vfs, path);
        return resolveTextureCompression(settings) === 'none'
          ? null
          : `${textureSettingsKey(settings)}|${TEXTURE_ENCODER_ID}|${TEXTURE_PIPELINE_VERSION}`;
      }
      case 'primitive': {
        const settings = await readMeshImportSettings(vfs, path);
        // The source triangle count only matters for a level of detail chain alone
        const triangles =
          settings.compression === 'none' && settings.lodEnabled
            ? ((await this.getSourceTriangles(vfs, path)) ?? 0)
            : 0;
        return meshNeedsDerivedCopy(settings, triangles)
          ? `${meshSettingsKey(settings)}|${MESH_ENCODER_ID}|${MESH_PIPELINE_VERSION}`
          : null;
      }
      case 'audio': {
        const settings = await readAudioImportSettings(vfs, path);
        return settings.compression === 'none'
          ? null
          : `${audioSettingsKey(settings)}|${AUDIO_ENCODER_ID}|${AUDIO_PIPELINE_VERSION}`;
      }
      default:
        return null;
    }
  }

  /** Cache path for the current source content and settings, or null if the asset ships as its source */
  private static async getDerivedPath(vfs: VFS, path: string) {
    const kind = getDerivedAssetKind(path);
    const settingsKey = await this.getSettingsKey(vfs, path);
    if (!kind || !settingsKey) {
      return null;
    }
    const entry = await this.getSourceEntry(vfs, path);
    if (!entry || this._notCompressible.get(path) === entry.hash || entry.sourceOnly === settingsKey) {
      return null;
    }
    const key = await sha1Hex(`${entry.hash}|${settingsKey}`);
    return `${KINDS[kind].dir}/${key.slice(0, 2)}/${key}${KINDS[kind].ext}`;
  }

  /** Content hash of a source, recomputed only when its size or modification time changed */
  private static async getSourceHash(vfs: VFS, path: string) {
    return (await this.getSourceEntry(vfs, path))?.hash ?? null;
  }

  /** Index entry of a source, replaced when its size or modification time changed */
  private static async getSourceEntry(vfs: VFS, path: string) {
    await this.loadIndex(vfs);
    let stat;
    try {
      stat = await vfs.stat(path);
    } catch {
      return null;
    }
    const modified = stat.modified?.getTime?.() ?? 0;
    const entry = this._index[path];
    if (entry && entry.size === stat.size && entry.modified === modified) {
      return entry;
    }
    const hash = await sha1Hex((await vfs.readFile(path, { encoding: 'binary' })) as ArrayBuffer);
    const fresh: SourceIndexEntry = { size: stat.size, modified, hash };
    this._index[path] = fresh;
    this.scheduleIndexSave();
    return fresh;
  }

  /** Triangles of a source mesh, kept in the index beside its hash */
  private static async getSourceTriangles(vfs: VFS, path: string) {
    const entry = await this.getSourceEntry(vfs, path);
    if (!entry) {
      return null;
    }
    if (entry.triangles === undefined) {
      let triangles = 0;
      try {
        triangles = getPrimitiveTriangleCount(
          JSON.parse((await vfs.readFile(path, { encoding: 'utf8' })) as string)
        );
      } catch {
        // Unreadable sources fail later, when encoded
      }
      entry.triangles = triangles;
      this.scheduleIndexSave();
    }
    return entry.triangles;
  }

  private static loadIndex(vfs: VFS) {
    if (!this._indexLoaded) {
      this._indexLoaded = (async () => {
        try {
          if (await vfs.exists(INDEX_PATH)) {
            const parsed = JSON.parse((await vfs.readFile(INDEX_PATH, { encoding: 'utf8' })) as string);
            if (this._vfs === vfs && parsed && typeof parsed === 'object') {
              this._index = { ...parsed, ...this._index };
            }
          }
        } catch (err) {
          console.warn(`Ignoring unreadable derived data index: ${err}`);
        }
      })();
    }
    return this._indexLoaded;
  }

  private static scheduleIndexSave() {
    this._indexDirty = true;
    if (!this._indexSaveTimer) {
      this._indexSaveTimer = setTimeout(() => this.flushIndex(), 2000);
    }
  }

  private static flushIndex() {
    if (this._indexSaveTimer) {
      clearTimeout(this._indexSaveTimer);
      this._indexSaveTimer = null;
    }
    const vfs = this._vfs;
    if (!vfs || !this._indexDirty || vfs.readOnly) {
      return;
    }
    this._indexDirty = false;
    const content = JSON.stringify(this._index);
    void vfs
      .makeDirectory(DERIVED_DIR, true)
      .then(() => vfs.writeFile(INDEX_PATH, content, { encoding: 'utf8', create: true }))
      .catch((err) => console.warn(`Failed to save derived data index: ${err}`));
  }

  private static enqueue(path: string) {
    if (this._queued.has(path)) {
      return;
    }
    this._queued.add(path);
    this._queue.push(path);
    void this.pump();
  }

  private static async pump() {
    if (this._running) {
      return;
    }
    this._running = true;
    try {
      while (this._queue.length > 0) {
        const path = this._queue.shift()!;
        this._current = path;
        try {
          await this.encodeOne(path);
        } catch (err) {
          this._failed.set(path, String(err));
          console.error(`Asset compression failed for ${path}: ${err}`);
        } finally {
          this._queued.delete(path);
          this._done++;
        }
      }
    } finally {
      this._running = false;
      this._current = '';
      this._done = 0;
    }
  }

  private static encodeOne(path: string) {
    let running = this._encoding.get(path);
    if (!running) {
      running = this.encodeNow(path).finally(() => this._encoding.delete(path));
      this._encoding.set(path, running);
    }
    return running;
  }

  private static async encodeNow(path: string) {
    const vfs = this._vfs;
    if (!vfs || vfs.readOnly) {
      return;
    }
    const target = await this.getDerivedPath(vfs, path);
    if (!target || (await vfs.exists(target))) {
      return;
    }
    let data: ArrayBuffer | null;
    const kind = getDerivedAssetKind(path);
    const settingsKey = await this.getSettingsKey(vfs, path);
    if (kind === 'texture') {
      data = await this.encodeTexture(vfs, path);
    } else if (kind === 'audio') {
      data = await encodeAudio(
        (await vfs.readFile(path, { encoding: 'binary' })) as ArrayBuffer,
        await readAudioImportSettings(vfs, path)
      );
    } else {
      const json = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
      if (!isCompressiblePrimitive(JSON.parse(json))) {
        // A parametric shape: tiny, nothing to compress, ships as it is
        this._notCompressible.set(path, (await this.getSourceHash(vfs, path)) ?? '');
        return;
      }
      data = await encodeDerivedPrimitive(json, await readMeshImportSettings(vfs, path));
    }
    if (!data) {
      // A mesh whose simplification made no level the settings allow, or audio better left alone:
      // the source ships as it is
      const entry = await this.getSourceEntry(vfs, path);
      if (entry && settingsKey && this._vfs === vfs) {
        entry.sourceOnly = settingsKey;
        this.scheduleIndexSave();
        if (this._served.delete(path)) {
          // A copy made with other settings is loaded
          this.invalidate(path);
        }
      }
      return;
    }
    // The project may have been closed while encoding
    if (this._vfs !== vfs) {
      return;
    }
    await vfs.makeDirectory(target.slice(0, target.lastIndexOf('/')), true);
    await vfs.writeFile(target, data, { encoding: 'binary', create: true });
    // Later loads of this path now resolve to the compressed copy
    this.invalidate(path);
  }

  private static async encodeTexture(vfs: VFS, path: string) {
    const settings = await readTextureImportSettings(vfs, path);
    const encoding = resolveTextureCompression(settings);
    if (encoding === 'none') {
      throw new Error(`${path} is not set to be compressed`);
    }
    const source = (await vfs.readFile(path, { encoding: 'binary' })) as ArrayBuffer;
    const res = await this.runEncode({
      type: 'encode',
      id: 0,
      source,
      mimeType: vfs.guessMIMEType(path),
      encoding,
      quality: settings.quality,
      srgb: isSRGBTextureUsage(settings.usage),
      normalMap: settings.usage === 'normal',
      mipmaps: settings.mipmaps,
      maxSize: settings.maxSize
    });
    return res.data!;
  }

  private static runEncode(req: EncodeRequest) {
    const worker = this.getWorker();
    const id = this._nextId++;
    return new Promise<EncodeResponse>((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      worker.postMessage({ ...req, id }, [req.source]);
    });
  }

  private static getWorker() {
    if (!this._worker) {
      const worker = new Worker(new URL('../../workers/basis_encode.ts', import.meta.url), {
        type: 'module'
      });
      worker.onmessage = (e: MessageEvent<EncodeResponse>) => {
        const pending = this._pending.get(e.data.id);
        if (pending) {
          this._pending.delete(e.data.id);
          if (e.data.type === 'result') {
            pending.resolve(e.data);
          } else {
            pending.reject(new Error(e.data.message));
          }
        }
      };
      worker.onerror = (e) => {
        // A crashed worker fails everything in flight; the next request starts a new one
        for (const pending of this._pending.values()) {
          pending.reject(new Error(e.message || 'Basis encoder worker crashed'));
        }
        this._pending.clear();
        this._worker?.terminate();
        this._worker = null;
      };
      // Relative to the page: the editor may be served from a sub-path (vite base './')
      const base = new URL('vendor/basis-encoder/', document.baseURI);
      worker.postMessage({
        type: 'init',
        scriptUrl: new URL('basis_encoder.js', base).href,
        wasmUrl: new URL('basis_encoder.wasm', base).href
      });
      this._worker = worker;
    }
    return this._worker;
  }
}
