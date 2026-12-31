import { SOUND_BANK_EXTENSION } from '@zephyr3d/scene';
import type { PackSource } from '../../helpers/audiopack';
import { encodeWav, getCueNames, getPackedCueTimes, packSounds } from '../../helpers/audiopack';
import { currentAssetPath, occupiedPathError, writeAsset } from './assetfiles';
import { isAudioPath } from './audioassets';
import { changeAudioSettings } from './audiosettings';
import { ProjectService } from './project';
import { writeSoundBank } from './soundbanksession';

export type SoundPackSettings = {
  /** Samples per second of the audio file made */
  sampleRate: number;
  /** Seconds of silence between the sounds */
  gap: number;
  /**
   * Whether builds ship the audio file compressed, as Ogg Opus; left out, a file that is replaced keeps
   * its import settings
   */
  compress?: boolean;
};

/** The files packing makes: the sound bank, and the audio file beside it */
export function getSoundPackPaths(bankPath: string) {
  const bank = bankPath.toLowerCase().endsWith(SOUND_BANK_EXTENSION)
    ? bankPath
    : `${bankPath}${SOUND_BANK_EXTENSION}`;
  return { bank, audio: `${bank.slice(0, -SOUND_BANK_EXTENSION.length)}.wav` };
}

/**
 * Which of the files packing makes are there already
 * @throws If one of them may not be written, being the old path of a moved asset
 */
export async function findSoundPackConflicts(bankPath: string): Promise<string[]> {
  const vfs = ProjectService.VFS;
  const paths = Object.values(getSoundPackPaths(bankPath));
  for (const path of paths) {
    const occupied = occupiedPathError(path, vfs);
    if (occupied) {
      throw new Error(occupied);
    }
  }
  const exists = await Promise.all(paths.map((path) => vfs.exists(path)));
  return paths.filter((_, i) => exists[i]);
}

/**
 * Puts audio files one after another into one WAV file, with a sound bank that has a cue for each, named
 * after the file. Files there are of the same names are replaced.
 *
 * @param paths - The audio files, in the order they are put in
 * @param bankPath - Path of the sound bank; the WAV file is beside it, of the same name
 * @param onProgress - Told how many files were read
 * @returns The files made, the cues in the order of the files, and the length, channels and rate of the
 *   audio file
 */
export async function packSoundBank(
  paths: readonly string[],
  bankPath: string,
  settings: SoundPackSettings,
  onProgress?: (done: number, total: number) => void
): Promise<{
  bank: string;
  audio: string;
  cues: { name: string; start: number; end: number }[];
  duration: number;
  channels: number;
  sampleRate: number;
}> {
  const vfs = ProjectService.VFS;
  const sources = paths.map((path) => currentAssetPath(path));
  const notAudio = sources.find((path) => !isAudioPath(path));
  if (notAudio) {
    throw new Error(`${notAudio} is no audio file`);
  }
  if (sources.length === 0) {
    throw new Error('There are no audio files to pack');
  }
  const { bank, audio } = getSoundPackPaths(bankPath);
  const names = getCueNames(sources);
  // Decoding resamples to the rate of the context
  const context = new OfflineAudioContext(1, 1, settings.sampleRate);
  const decoded: PackSource[] = [];
  for (let i = 0; i < sources.length; i++) {
    onProgress?.(i, sources.length);
    const data = (await vfs.readFile(sources[i], { encoding: 'binary' })) as ArrayBuffer;
    let buffer: AudioBuffer;
    try {
      buffer = await context.decodeAudioData(data.slice(0));
    } catch (err) {
      throw new Error(`${sources[i]} can not be decoded: ${err instanceof Error ? err.message : err}`);
    }
    decoded.push({
      name: names[i],
      channels: Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c))
    });
  }
  onProgress?.(sources.length, sources.length);
  const pack = packSounds(decoded, settings.sampleRate, settings.gap);
  // Exact to the sample, not rounded
  const cues = pack.cues.map((cue) => ({ name: cue.name, ...getPackedCueTimes(cue, pack.sampleRate) }));
  await writeAsset(audio, encodeWav(pack.channels, pack.sampleRate), vfs);
  if (settings.compress !== undefined) {
    await changeAudioSettings(audio, { compression: settings.compress ? 'opus' : 'none' });
  }
  await writeAsset(bank, writeSoundBank({ source: audio, cues }), vfs);
  return {
    bank,
    audio,
    cues,
    duration: (pack.channels[0]?.length ?? 0) / pack.sampleRate,
    channels: pack.channels.length,
    sampleRate: pack.sampleRate
  };
}
