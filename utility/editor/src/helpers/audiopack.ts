/** A sound to pack: one array of samples for each channel, at the rate of the pack */
export type PackSource = { name: string; channels: Float32Array[] };

/** Where a sound is in the pack, in sample frames */
export type PackedCue = { name: string; startFrame: number; endFrame: number };

export type SoundPack = { channels: Float32Array[]; sampleRate: number; cues: PackedCue[] };

export const DEFAULT_PACK_SAMPLE_RATE = 48000;
/** Seconds of silence between the sounds, so that lossy compression does not blend their edges */
export const DEFAULT_PACK_GAP = 0.05;

/**
 * Names of cues for files: their names without the extension, with a number after those that come again
 * @param paths - Paths or names of files
 */
export function getCueNames(paths: readonly string[]): string[] {
  const used = new Set<string>();
  return paths.map((path) => {
    const base = path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]*$/, '') || 'sound';
    let name = base;
    for (let i = 2; used.has(name); i++) {
      name = `${base}_${i}`;
    }
    used.add(name);
    return name;
  });
}

/**
 * Mixes channels into one or two the way Web Audio does for speakers: mono is copied to both sides, quad
 * and 5.1 are mixed down by their positions, other layouts keep their first channels.
 */
export function mixChannels(input: readonly Float32Array[], count: 1 | 2): Float32Array[] {
  const length = input[0]?.length ?? 0;
  const n = input.length;
  if (n === count) {
    return [...input];
  }
  const half = Math.SQRT1_2;
  if (count === 2) {
    if (n === 1) {
      return [input[0], input[0]];
    }
    const [l, r] = [new Float32Array(length), new Float32Array(length)];
    for (let i = 0; i < length; i++) {
      if (n === 4) {
        l[i] = 0.5 * (input[0][i] + input[2][i]);
        r[i] = 0.5 * (input[1][i] + input[3][i]);
      } else if (n === 6) {
        l[i] = input[0][i] + half * (input[2][i] + input[4][i]);
        r[i] = input[1][i] + half * (input[2][i] + input[5][i]);
      } else {
        l[i] = input[0][i];
        r[i] = input[1][i];
      }
    }
    return [l, r];
  }
  const m = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    if (n === 2) {
      m[i] = 0.5 * (input[0][i] + input[1][i]);
    } else if (n === 4) {
      m[i] = 0.25 * (input[0][i] + input[1][i] + input[2][i] + input[3][i]);
    } else if (n === 6) {
      m[i] = half * (input[0][i] + input[1][i]) + input[2][i] + 0.5 * (input[4][i] + input[5][i]);
    } else {
      m[i] = input[0][i];
    }
  }
  return [m];
}

/**
 * Puts sounds one after another into one, with silence between them. It is stereo if any of them is.
 * @param gap - Seconds of silence between two sounds
 * @throws If a sound has no samples
 */
export function packSounds(sources: readonly PackSource[], sampleRate: number, gap: number): SoundPack {
  const count = sources.some(({ channels }) => channels.length >= 2) ? 2 : 1;
  const gapFrames = Math.max(0, Math.round(gap * sampleRate));
  const cues: PackedCue[] = [];
  let frame = 0;
  for (const { name, channels } of sources) {
    const length = channels[0]?.length ?? 0;
    if (length === 0) {
      throw new Error(`${name} has no sound in it`);
    }
    if (cues.length > 0) {
      frame += gapFrames;
    }
    cues.push({ name, startFrame: frame, endFrame: frame + length });
    frame += length;
  }
  const output = Array.from({ length: count }, () => new Float32Array(frame));
  sources.forEach(({ channels }, i) => {
    mixChannels(channels, count).forEach((data, c) => output[c].set(data, cues[i].startFrame));
  });
  return { channels: output, sampleRate, cues };
}

/** Seconds of a cue of a pack, as a sound bank keeps them */
export function getPackedCueTimes(cue: PackedCue, sampleRate: number) {
  return { start: cue.startFrame / sampleRate, end: cue.endFrame / sampleRate };
}

/** A WAV file of 16 bit samples */
export function encodeWav(channels: readonly Float32Array[], sampleRate: number): ArrayBuffer {
  const count = channels.length;
  const frames = channels[0]?.length ?? 0;
  const dataSize = frames * count * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const text = (at: number, value: string) =>
    [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, count, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * count * 2, true);
  view.setUint16(32, count * 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, dataSize, true);
  const samples = new Int16Array(buffer, 44, frames * count);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < count; c++) {
      const v = Math.max(-1, Math.min(1, channels[c][i]));
      samples[i * count + c] = Math.round(v < 0 ? v * 0x8000 : v * 0x7fff);
    }
  }
  return buffer;
}

/** A part of an audio file that is not silent, in sample frames; peak is the loudest sample, 0 to 1 */
export type FoundSound = { startFrame: number; endFrame: number; peak: number };

/**
 * Finds the parts of an audio file that are not silent, such as the sounds of a file with many of them
 * one after another: from the first sample at least as loud as the threshold to the last, the samples
 * of all channels counted. Silences shorter than minGap do not split a sound.
 *
 * @param threshold - Quietest sample counted as sound, 0 to 1
 * @param minGap - Shortest silence between two sounds, in sample frames
 */
export function findSounds(
  channels: readonly Float32Array[],
  threshold: number,
  minGap: number
): FoundSound[] {
  const length = channels[0]?.length ?? 0;
  const gap = Math.max(1, Math.round(minGap));
  const sounds: FoundSound[] = [];
  let start = -1;
  let last = -1;
  let peak = 0;
  for (let i = 0; i < length; i++) {
    let level = 0;
    for (const channel of channels) {
      const value = Math.abs(channel[i]);
      if (value > level) {
        level = value;
      }
    }
    if (level < threshold || level === 0) {
      continue;
    }
    if (start >= 0 && i - last > gap) {
      sounds.push({ startFrame: start, endFrame: last + 1, peak });
      start = -1;
    }
    if (start < 0) {
      start = i;
      peak = 0;
    }
    last = i;
    if (level > peak) {
      peak = level;
    }
  }
  if (start >= 0) {
    sounds.push({ startFrame: start, endFrame: last + 1, peak });
  }
  return sounds;
}

/** The loudest sample of any channel, 0 to 1 */
export function getPeak(channels: readonly Float32Array[]) {
  let peak = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i++) {
      const value = Math.abs(channel[i]);
      if (value > peak) {
        peak = value;
      }
    }
  }
  return peak;
}
