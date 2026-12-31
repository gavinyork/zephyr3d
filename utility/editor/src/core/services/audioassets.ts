import type { VFS } from '@zephyr3d/base';
import { guessMimeType } from '@zephyr3d/base';
import type { AudioClip } from '@zephyr3d/scene';
import { getEngine, isSoundBankPath } from '@zephyr3d/scene';
import type { AudioFormatInfo } from '../../helpers/audioinfo';
import { probeAudioFormat } from '../../helpers/audioinfo';
import { currentAssetPath } from './assetfiles';

/** An audio file decoded for the editor */
export type DecodedAudio = {
  clip: AudioClip;
  /** What its header tells, null if it is in another format */
  info: AudioFormatInfo | null;
  /** Size of the file in bytes */
  size: number;
};

type Entry = {
  decoded: DecodedAudio | null;
  error: string;
  /** The file was changed meanwhile, and is decoded again when it is asked for */
  stale: boolean;
  loading: boolean;
  /** Settles when the decoding going on is done */
  done: Promise<void> | null;
};

/** Whether a file is one the audio system plays */
export function isAudioPath(path: string) {
  return guessMimeType(path).startsWith('audio/');
}

/**
 * Audio files of the project decoded for the editor, to show and play them, and keeping the engine from
 * playing files and sound banks as they were before they were changed.
 */
export class AudioAssets {
  private static readonly _entries: Map<string, Entry> = new Map();
  private static _vfs: VFS | null = null;
  private static _context: OfflineAudioContext | null = null;

  /** Follows the changes of files of the project; null when none is open */
  static attach(vfs: VFS | null) {
    if (vfs !== this._vfs) {
      this._vfs?.off('changed', this.handleChanged, this);
      this._vfs = vfs;
      this._vfs?.on('changed', this.handleChanged, this);
      this._entries.clear();
    }
  }
  /**
   * An audio file decoded, null while it is decoded or if it can not be, see {@link AudioAssets.getError}.
   * Decoded when it is first asked for, and again after it was changed.
   */
  static get(path: string): DecodedAudio | null {
    const vfs = this._vfs;
    if (!vfs || !path) {
      return null;
    }
    path = currentAssetPath(path, vfs);
    let entry = this._entries.get(path);
    if (!entry) {
      entry = { decoded: null, error: '', stale: true, loading: false, done: null };
      this._entries.set(path, entry);
    }
    if (entry.stale && !entry.loading) {
      entry.done = this.load(vfs, path, entry);
    }
    return entry.decoded;
  }
  /**
   * An audio file decoded, once it is.
   * @throws If there is no project or the file can not be decoded
   */
  static async decode(path: string): Promise<DecodedAudio> {
    const vfs = this._vfs;
    if (!vfs) {
      throw new Error('No project is open');
    }
    path = currentAssetPath(path, vfs);
    // Again if the file changed while it was decoded
    for (let tries = 0; tries < 3; tries++) {
      const decoded = this.get(path);
      const entry = this._entries.get(path)!;
      if (decoded && !entry.stale && !entry.loading) {
        return decoded;
      }
      await entry.done;
      if (entry.decoded && !entry.stale) {
        return entry.decoded;
      }
      if (entry.error && !entry.stale) {
        throw new Error(`${path} can not be decoded: ${entry.error}`);
      }
    }
    throw new Error(`${path} keeps changing`);
  }
  /** Why a file can not be decoded, empty if it can */
  static getError(path: string) {
    return (this._vfs && this._entries.get(currentAssetPath(path, this._vfs))?.error) || '';
  }
  /** Whether a file is being decoded */
  static isLoading(path: string) {
    return !!(this._vfs && this._entries.get(currentAssetPath(path, this._vfs))?.loading);
  }

  private static async load(vfs: VFS, path: string, entry: Entry) {
    entry.stale = false;
    entry.loading = true;
    try {
      const data = (await vfs.readFile(path, { encoding: 'binary' })) as ArrayBuffer;
      const info = probeAudioFormat(data);
      // Decoding takes the buffer over, which may be the one the file system keeps
      const buffer = await this.getContext().decodeAudioData(data.slice(0));
      if (this._entries.get(path) === entry) {
        entry.decoded = { clip: getEngine().audio.createClip(buffer, path), info, size: data.byteLength };
        entry.error = '';
      }
    } catch (err) {
      entry.decoded = null;
      entry.error = err instanceof Error ? err.message : `${err}`;
    } finally {
      entry.loading = false;
    }
  }
  /** Decodes at the rate the engine plays at, so that playing it does not resample it */
  private static getContext() {
    const sampleRate = getEngine().audio.context?.sampleRate ?? 48000;
    if (this._context?.sampleRate !== sampleRate) {
      this._context = new OfflineAudioContext(1, 1, sampleRate);
    }
    return this._context;
  }
  private static handleChanged(_type: string, path: string, _itemType: string, oldPath?: string) {
    const vfs = this._vfs!;
    const audio = getEngine().audio;
    for (const changed of oldPath ? [path, oldPath] : [path]) {
      const normalized = vfs.normalizePath(changed);
      if (isSoundBankPath(normalized)) {
        audio.releaseBank(normalized);
      } else if (isAudioPath(normalized)) {
        audio.releaseClip(normalized);
        const entry = this._entries.get(normalized);
        if (entry) {
          entry.stale = true;
        }
      }
    }
  }
}
