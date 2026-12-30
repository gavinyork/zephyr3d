import type { SoundCue } from '@zephyr3d/scene';
import { formatSoundBank } from '@zephyr3d/scene';
import type { CommandOrigin } from '../command';
import type { SessionFile } from './assetsession';
import { AssetSession, toCurrentPaths } from './assetsession';

/** A cue of a sound bank with its name, as it is edited */
export type CueRow = SoundCue & { name: string };

/** What a sound bank holds, as it is edited: the cues in the order of the file */
export type SoundBankContent = { source: string; cues: CueRow[] };

/** Times are kept to this many decimals, a little finer than a sample at 48 kHz */
const TIME_DECIMALS = 5;

export function roundTime(time: number) {
  const scale = 10 ** TIME_DECIMALS;
  return Math.round(time * scale) / scale;
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * Reads a sound bank file. Cues that the engine leaves out are kept, as far as they can be read, for the
 * user to see what is wrong with them.
 * @throws If it is no sound bank
 */
export function readSoundBank(text: string): SoundBankContent {
  const root = JSON.parse(text) as { type?: unknown; data?: { source?: unknown; cues?: unknown } } | null;
  if (!root || root.type !== 'SoundBank' || !root.data || typeof root.data !== 'object') {
    throw new Error('It is no sound bank');
  }
  const { source, cues } = root.data;
  const rows: CueRow[] = [];
  if (cues && typeof cues === 'object') {
    for (const [name, value] of Object.entries(cues as Record<string, unknown>)) {
      const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
      const row: CueRow = { name, start: isNumber(v.start) ? v.start : 0 };
      for (const key of ['end', 'loopStart', 'loopEnd', 'volume', 'priority'] as const) {
        if (isNumber(v[key])) {
          row[key] = v[key];
        }
      }
      if (typeof v.loop === 'boolean') {
        row.loop = v.loop;
      }
      for (const key of ['bus', 'concurrency'] as const) {
        if (typeof v[key] === 'string') {
          row[key] = v[key];
        }
      }
      if (Array.isArray(v.markers)) {
        row.markers = v.markers
          .filter((m) => m && typeof m.name === 'string' && isNumber(m.time))
          .map((m) => ({ name: m.name as string, time: m.time as number }));
      }
      rows.push(row);
    }
  }
  return { source: typeof source === 'string' ? source : '', cues: rows };
}

/** The text of the file of a sound bank */
export function writeSoundBank(content: SoundBankContent) {
  return formatSoundBank({
    source: content.source,
    cues: Object.fromEntries(content.cues.map(({ name, ...cue }) => [name, cue]))
  });
}

/** Length of the part a cue plays, null if it plays up to the end of a file whose length is not known */
export function getCueLength(cue: SoundCue, duration: number | null) {
  const end = cue.end ?? duration;
  return end === null ? null : end - cue.start;
}

/**
 * What is wrong with a cue: things the engine refuses, and with the length of the audio file, what does not
 * fit into it
 *
 * @param duration - Length of the audio file, null if it is not known
 */
export function checkCue(cue: CueRow, duration: number | null): string[] {
  const problems: string[] = [];
  const epsilon = 1e-4;
  if (cue.start < 0) {
    problems.push('It starts before the file');
  }
  if (cue.end !== undefined && cue.end <= cue.start) {
    problems.push('It ends before it starts');
  }
  if (duration !== null && cue.start >= duration) {
    problems.push('It starts after the end of the file');
  } else if (duration !== null && cue.end !== undefined && cue.end > duration + epsilon) {
    problems.push('It goes on past the end of the file');
  }
  const length = getCueLength(cue, duration);
  if (problems.length > 0 || (length !== null && length <= 0)) {
    // What is in it can not be placed yet
    return problems;
  }
  const loopStart = cue.loopStart ?? 0;
  if (loopStart < 0 || (length !== null && loopStart >= length - epsilon)) {
    problems.push('The repeated section starts outside of it');
  }
  if (
    cue.loopEnd !== undefined &&
    (cue.loopEnd <= loopStart || (length !== null && cue.loopEnd > length + epsilon))
  ) {
    problems.push('The repeated section ends outside of it, or before it starts');
  }
  if (cue.markers?.some(({ time }) => time < 0 || (length !== null && time > length + epsilon))) {
    problems.push('A marker is outside of it');
  }
  return problems;
}

/** A sound bank being edited */
export class SoundBankEditSession extends AssetSession {
  private _data: SoundBankContent;
  private _selection: string[] = [];
  private constructor(file: SessionFile, data: SoundBankContent, fileText: string) {
    super(file, toCurrentPaths(JSON.stringify(data)), fileText);
    this._data = data;
  }
  /** @throws If the file can not be read, or is no sound bank */
  static async load(file: SessionFile): Promise<SoundBankEditSession> {
    const fileText = await file.readText();
    return new SoundBankEditSession(file, readSoundBank(fileText), fileText);
  }
  /** The bank. May be changed directly, followed by {@link SoundBankEditSession.commit}. */
  get data(): SoundBankContent {
    return this._data;
  }
  /** Names of the selected cues */
  get selection(): readonly string[] {
    return this._selection;
  }
  select(names: readonly string[]) {
    const known = new Set(this._data.cues.map(({ name }) => name));
    const next = [...new Set(names)].filter((name) => known.has(name));
    if (next.join('\n') !== this._selection.join('\n')) {
      this._selection = next;
      this.dispatchEvent('selection_changed');
    }
  }
  findCue(name: string) {
    return this._data.cues.find((cue) => cue.name === name) ?? null;
  }
  /** A name no cue has: this one, or with a number after it */
  getFreeName(name: string) {
    for (let i = 1; ; i++) {
      const candidate = i > 1 ? `${name}_${i}` : name;
      if (!this.findCue(candidate)) {
        return candidate;
      }
    }
  }
  /** Gives a cue another name, which must be free. Followed by {@link SoundBankEditSession.commit}. */
  rename(name: string, to: string) {
    const cue = this.findCue(name);
    if (cue && to && !this.findCue(to)) {
      cue.name = to;
      this._selection = this._selection.map((selected) => (selected === name ? to : selected));
    }
  }
  /** Changes the bank as one undo step. If that fails, nothing is changed. */
  edit<T>(
    desc: string,
    origin: CommandOrigin,
    change: (data: SoundBankContent) => Promise<T> | T
  ): Promise<T> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      const result = await this.change(desc, origin, () => change(this._data));
      this.select(this._selection);
      return result;
    });
  }

  protected override getText() {
    return JSON.stringify(this._data);
  }
  protected override toFileText(content: object) {
    const data = content as SoundBankContent;
    const names = new Set<string>();
    for (const cue of data.cues) {
      if (!cue.name || names.has(cue.name)) {
        throw new Error(cue.name ? `There are two cues named '${cue.name}'` : 'A cue has no name');
      }
      names.add(cue.name);
      const problems = checkCue(cue, null);
      if (problems.length > 0) {
        throw new Error(`Cue '${cue.name}': ${problems.join('; ')}`);
      }
    }
    return writeSoundBank(data);
  }
  protected override fromFileText(fileText: string) {
    return JSON.stringify(readSoundBank(fileText));
  }
  protected override getSelectedNames() {
    return [...this._selection];
  }
  protected override async show(text: string, selection: string[]) {
    this._data = JSON.parse(text) as SoundBankContent;
    const names = new Set(this._data.cues.map(({ name }) => name));
    this._selection = selection.filter((name) => names.has(name));
    this.dispatchEvent('replaced');
    this.dispatchEvent('selection_changed');
  }
  protected override release() {
    this._selection = [];
  }
}
