import type { Nullable } from '@zephyr3d/base';
import type { AudioClip } from './clip';
import type { PlayOptions, SoundMarker } from './types';

/**
 * A named part of the audio file of a {@link SoundBank}.
 * @public
 */
export interface SoundCue {
  /** Start of the part in the file, seconds */
  start: number;
  /** End of the part in the file, seconds; up to the end of the file when left out */
  end?: number;
  /** Whether it repeats by default */
  loop?: boolean;
  /** Start of the repeated section, seconds from the start of the part */
  loopStart?: number;
  /** End of the repeated section, seconds from the start of the part */
  loopEnd?: number;
  /** Volume, multiplied with the volume it is played at */
  volume?: number;
  /** Bus it plays through by default */
  bus?: string;
  /** Concurrency group it belongs to by default */
  concurrency?: string;
  /** Importance by default */
  priority?: number;
  /** Points in time, seconds from the start of the part, reported as it plays */
  markers?: SoundMarker[];
}

/**
 * A sound bank (`.zsnd` file): one audio file holding many short sounds, each a named part (a
 * cue) played on its own with {@link PlayOptions.cue}.
 *
 * @remarks
 * Merging the sounds a scene uses together into one file loads them with one request and decodes
 * them once; every cue plays from the same decoded samples, starting and repeating at the exact
 * sample. The file is decoded whole and kept in memory, so banks suit short sounds used together,
 * as those of a user interface, rather than long ones.
 *
 * A bank is a JSON file:
 * ```json
 * {
 *   "type": "SoundBank",
 *   "data": {
 *     "source": "/assets/sfx/ui.ogg",
 *     "cues": {
 *       "click": { "start": 0, "end": 0.12 },
 *       "hover": { "start": 0.17, "end": 0.25, "volume": 0.6 },
 *       "engine": { "start": 0.3, "end": 4.3, "loop": true, "loopStart": 0.7, "loopEnd": 3.7 }
 *     }
 *   }
 * }
 * ```
 *
 * @public
 */
export class SoundBank {
  private readonly _path: string;
  private readonly _source: string;
  private readonly _cues: Map<string, SoundCue>;
  private _clip: Nullable<AudioClip>;
  /** @internal */
  constructor(path: string, source: string, cues: Map<string, SoundCue>) {
    this._path = path;
    this._source = source;
    this._cues = cues;
    this._clip = null;
  }
  /** Path of the bank file */
  get path() {
    return this._path;
  }
  /** Path of the audio file holding the sounds */
  get source() {
    return this._source;
  }
  /** The decoded audio file, null until loaded */
  get clip() {
    return this._clip;
  }
  /** Names of the cues */
  get cueNames(): string[] {
    return [...this._cues.keys()];
  }
  /**
   * Gets a cue by name.
   * @param name - Name of the cue
   * @returns The cue, or null if there is none of that name
   */
  getCue(name: string): Nullable<Readonly<SoundCue>> {
    return this._cues.get(name) ?? null;
  }
  /** @internal */
  _setClip(clip: Nullable<AudioClip>) {
    this._clip = clip;
  }
}

/**
 * Extension of sound bank files.
 * @public
 */
export const SOUND_BANK_EXTENSION = '.zsnd';

/**
 * Whether a path is that of a sound bank file.
 * @public
 */
export function isSoundBankPath(path: string) {
  return path.toLowerCase().endsWith(SOUND_BANK_EXTENSION);
}

/**
 * What a sound bank file holds, see {@link SoundBank}.
 * @public
 */
export interface SoundBankData {
  /** VFS path of the audio file holding the sounds */
  source: string;
  /** The parts of the audio file, by name */
  cues: Record<string, SoundCue>;
}

/**
 * The text of a sound bank file.
 * @param data - What it holds
 * @public
 */
export function formatSoundBank(data: SoundBankData) {
  // One line for each cue, so that changes can be read in version control
  const head = JSON.stringify({ type: 'SoundBank', data: { source: data.source, cues: {} } }, null, 2);
  const names = Object.keys(data.cues);
  if (names.length === 0) {
    return head;
  }
  const lines = names.map((name) => `      ${JSON.stringify(name)}: ${JSON.stringify(data.cues[name])}`);
  const at = head.lastIndexOf('{}');
  return `${head.slice(0, at)}{\n${lines.join(',\n')}\n    }${head.slice(at + 2)}`;
}

/**
 * Reads the contents of a sound bank file.
 * @param json - The parsed file
 * @param path - Path of the file, for messages
 * @returns The bank, or null if the contents are not those of a bank
 * @internal
 */
export function parseSoundBank(json: unknown, path: string): Nullable<SoundBank> {
  const root = json as Nullable<{ type?: unknown; data?: { source?: unknown; cues?: unknown } }>;
  if (!root || root.type !== 'SoundBank' || !root.data || typeof root.data.source !== 'string') {
    return null;
  }
  const cues = new Map<string, SoundCue>();
  const raw = root.data.cues;
  if (raw && typeof raw === 'object') {
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      const cue = parseCue(value);
      if (cue) {
        cues.set(name, cue);
      } else {
        console.warn(`[zephyr3d] Sound bank ${path}: cue '${name}' is not valid and is left out.`);
      }
    }
  }
  return new SoundBank(path, root.data.source, cues);
}

/**
 * Play options of a cue, under the options a sound is played with: those given win, the volume is
 * multiplied, the part played is always that of the cue.
 * @internal
 */
export function applyCue(options: PlayOptions, cue: Readonly<SoundCue>): PlayOptions {
  const merged: PlayOptions = { ...options };
  merged.offset = cue.start;
  merged.duration = cue.end !== undefined ? Math.max(cue.end - cue.start, 0) : undefined;
  merged.loopStart = options.loopStart ?? cue.loopStart;
  merged.loopEnd = options.loopEnd ?? cue.loopEnd;
  merged.loop = options.loop ?? cue.loop;
  merged.bus = options.bus ?? cue.bus;
  merged.concurrency = options.concurrency ?? cue.concurrency;
  merged.priority = options.priority ?? cue.priority;
  merged.markers = options.markers ?? cue.markers;
  if (cue.volume !== undefined) {
    merged.volume = (options.volume ?? 1) * Math.max(0, cue.volume);
  }
  return merged;
}

function parseCue(value: unknown): Nullable<SoundCue> {
  const v = value as Nullable<Record<string, unknown>>;
  if (!v || typeof v !== 'object' || !isNumber(v.start) || v.start < 0) {
    return null;
  }
  const cue: SoundCue = { start: v.start };
  if (isNumber(v.end)) {
    if (v.end <= v.start) {
      return null;
    }
    cue.end = v.end;
  }
  if (typeof v.loop === 'boolean') {
    cue.loop = v.loop;
  }
  if (isNumber(v.loopStart)) {
    cue.loopStart = v.loopStart;
  }
  if (isNumber(v.loopEnd)) {
    cue.loopEnd = v.loopEnd;
  }
  if (isNumber(v.volume)) {
    cue.volume = v.volume;
  }
  if (typeof v.bus === 'string') {
    cue.bus = v.bus;
  }
  if (typeof v.concurrency === 'string') {
    cue.concurrency = v.concurrency;
  }
  if (isNumber(v.priority)) {
    cue.priority = v.priority;
  }
  if (Array.isArray(v.markers)) {
    cue.markers = v.markers
      .filter(
        (m): m is SoundMarker =>
          !!m && typeof (m as SoundMarker).name === 'string' && isNumber((m as SoundMarker).time)
      )
      .map((m) => ({ name: m.name, time: m.time }));
  }
  return cue;
}

function isNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}
