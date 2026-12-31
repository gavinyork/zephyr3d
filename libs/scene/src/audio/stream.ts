import type { Nullable, VFS } from '@zephyr3d/base';

/** Elements kept for reuse */
const POOL_SIZE = 8;
/** Elements made ready while the user interacts with the page */
const PRIMED_ELEMENTS = 4;

/**
 * A media element routed into the audio graph. The node can only be made once for an element,
 * so they are kept together.
 * @internal
 */
export interface MediaVoice {
  element: HTMLAudioElement;
  node: MediaElementAudioSourceNode;
}

/**
 * Media elements for streamed sounds, reused.
 *
 * @remarks
 * Some browsers only let a media element play without the user interacting if it was first used
 * while handling an interaction; {@link MediaElementPool.prime} makes a few then.
 *
 * @internal
 */
export class MediaElementPool {
  private _free: MediaVoice[] = [];
  private _context: Nullable<AudioContext> = null;
  private _warned = false;
  /** Takes an element, null if none can be made */
  acquire(context: AudioContext): Nullable<MediaVoice> {
    this.use(context);
    return this._free.pop() ?? this.create(context);
  }
  /** Gives an element back, emptied */
  release(voice: MediaVoice) {
    voice.node.disconnect();
    const element = voice.element;
    element.pause();
    element.loop = false;
    element.removeAttribute('src');
    try {
      // Drops what it loaded
      element.load();
    } catch {
      // Nothing to drop
    }
    if (this._free.length < POOL_SIZE && this._context && voice.node.context === this._context) {
      this._free.push(voice);
    }
  }
  /** Makes elements ready for later, while handling a user interaction */
  prime(context: AudioContext) {
    this.use(context);
    while (this._free.length < PRIMED_ELEMENTS) {
      const voice = this.create(context);
      if (!voice) {
        break;
      }
      this._free.push(voice);
    }
    for (const voice of this._free) {
      try {
        voice.element.load();
      } catch {
        // Nothing to load
      }
    }
  }
  clear() {
    this._free = [];
    this._context = null;
  }
  private use(context: AudioContext) {
    if (context !== this._context) {
      this._free = [];
      this._context = context;
    }
  }
  private create(context: AudioContext): Nullable<MediaVoice> {
    if (typeof Audio === 'undefined') {
      return null;
    }
    try {
      const element = new Audio();
      // Files from other origins without CORS would stream silence
      element.crossOrigin = 'anonymous';
      element.preload = 'auto';
      return { element, node: context.createMediaElementSource(element) };
    } catch (err) {
      if (!this._warned) {
        this._warned = true;
        console.warn(`[zephyr3d] Cannot create media elements, streamed sounds do not play: ${err}`);
      }
      return null;
    }
  }
}

/**
 * Where a media element streams a file from.
 * @internal
 */
export interface StreamSource {
  url: string;
  /** Called once the element no longer needs it */
  release(): void;
}

type BlobEntry = { url: Promise<Nullable<string>>; refs: number };

/**
 * Finds the URLs files are streamed from.
 *
 * @remarks
 * Files served over HTTP stream from their URL, redirects and mounts followed. Files of other
 * file systems, in memory or a database, are read whole into an object URL shared by the sounds
 * streaming them and revoked once none does: memory then holds the compressed file only.
 *
 * @internal
 */
export class StreamSourceCache {
  private readonly _blobs = new Map<string, BlobEntry>();
  async acquire(vfs: VFS, path: string): Promise<Nullable<StreamSource>> {
    const direct = vfs.getURL(path);
    if (direct) {
      return { url: direct, release: () => {} };
    }
    const key = vfs.resolvePath(path);
    let entry = this._blobs.get(key);
    if (!entry) {
      entry = { url: this.load(vfs, key), refs: 0 };
      this._blobs.set(key, entry);
    }
    entry.refs++;
    const url = await entry.url;
    const held = entry;
    if (!url) {
      this.unref(key, held);
      return null;
    }
    let released = false;
    return {
      url,
      release: () => {
        if (!released) {
          released = true;
          this.unref(key, held);
        }
      }
    };
  }
  /** Revokes all object URLs */
  clear() {
    for (const entry of this._blobs.values()) {
      entry.url.then((url) => url && URL.revokeObjectURL(url));
    }
    this._blobs.clear();
  }
  private unref(key: string, entry: BlobEntry) {
    if (--entry.refs <= 0 && this._blobs.get(key) === entry) {
      this._blobs.delete(key);
      entry.url.then((url) => url && URL.revokeObjectURL(url));
    }
  }
  private async load(vfs: VFS, path: string): Promise<Nullable<string>> {
    try {
      const data = (await vfs.readFile(path, { encoding: 'binary' })) as ArrayBuffer;
      return URL.createObjectURL(new Blob([data], { type: vfs.guessMIMEType(path) }));
    } catch (err) {
      console.warn(`[zephyr3d] Cannot read ${path} to stream it: ${err}`);
      return null;
    }
  }
}
