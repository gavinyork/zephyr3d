import type { VFS } from '@zephyr3d/base';
import { ASSET_META_VERSION, getAssetMetaPath } from './texture_settings';

/**
 * Encoding of an audio file in a build: `none` ships the file as it is, `opus` an Ogg Opus copy of it.
 * @public
 */
export type AudioCompression = 'none' | 'opus';

/**
 * How much data compressed audio takes, see {@link getOpusBitrate}.
 * @public
 */
export type AudioQuality = 'low' | 'normal' | 'high';

/**
 * Per-file import settings of audio, stored in the `.zmeta` file beside it.
 *
 * The audio file is never modified; these settings only describe how the shipped file is made from it.
 *
 * @public
 */
export interface AudioImportSettings {
  compression: AudioCompression;
  /** Used only when compressed */
  quality: AudioQuality;
  /**
   * Channels when compressed: `auto` keeps them, up to stereo, with one channel for files whose two are
   * the same; `mono` mixes them into one, as 3D sounds are heard anyway.
   */
  channels: 'auto' | 'mono';
}

const COMPRESSIONS: readonly AudioCompression[] = ['none', 'opus'];
const QUALITIES: readonly AudioQuality[] = ['low', 'normal', 'high'];
const CHANNELS: readonly AudioImportSettings['channels'][] = ['auto', 'mono'];

const BITRATES: Record<AudioQuality, readonly [mono: number, stereo: number]> = {
  low: [40000, 64000],
  normal: [64000, 96000],
  high: [80000, 128000]
};

/**
 * Bits per second Opus files of a quality are encoded with, on average.
 * @param quality - Quality of the import settings
 * @param channels - Channels of the encoded file
 * @public
 */
export function getOpusBitrate(quality: AudioQuality, channels: 1 | 2) {
  return BITRATES[quality][channels - 1];
}

/**
 * Default audio settings. Like textures and meshes, compression is opt-in.
 * @public
 */
export function defaultAudioImportSettings(compression: AudioCompression = 'none'): AudioImportSettings {
  return { compression, quality: 'normal', channels: 'auto' };
}

/**
 * Validates parsed settings; anything missing or invalid falls back to the defaults.
 * @public
 */
export function normalizeAudioImportSettings(value: unknown): AudioImportSettings {
  const v = (value && typeof value === 'object' ? value : {}) as Partial<AudioImportSettings>;
  const defaults = defaultAudioImportSettings();
  return {
    compression: COMPRESSIONS.includes(v.compression!) ? v.compression! : defaults.compression,
    quality: QUALITIES.includes(v.quality!) ? v.quality! : defaults.quality,
    channels: CHANNELS.includes(v.channels!) ? v.channels! : defaults.channels
  };
}

/**
 * Reads the import settings of an audio file; without a `.zmeta` it is not compressed.
 * @public
 */
export async function readAudioImportSettings(vfs: VFS, path: string): Promise<AudioImportSettings> {
  const metaPath = getAssetMetaPath(path);
  try {
    if (await vfs.exists(metaPath)) {
      const meta = JSON.parse((await vfs.readFile(metaPath, { encoding: 'utf8' })) as string);
      return normalizeAudioImportSettings(meta?.audio);
    }
  } catch (err) {
    console.warn(`Ignoring unreadable asset meta ${metaPath}: ${err}`);
  }
  return defaultAudioImportSettings();
}

/**
 * Writes the import settings of an audio file to its `.zmeta` file.
 * @public
 */
export async function writeAudioImportSettings(vfs: VFS, path: string, settings: AudioImportSettings) {
  const content = JSON.stringify({ version: ASSET_META_VERSION, audio: settings }, null, 2);
  await vfs.writeFile(getAssetMetaPath(vfs.resolvePath(path)), content, { encoding: 'utf8', create: true });
}
