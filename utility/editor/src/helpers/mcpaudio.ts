/**
 * The audio_* tools of the editor MCP bridge: what audio files and sound banks hold, packing audio files
 * into a sound bank, and compressing them in builds.
 */
import type { AudioImportSettings } from '@zephyr3d/scene';
import { getOpusBitrate, isSoundBankPath } from '@zephyr3d/scene';
import { currentAssetPath } from '../core/services/assetfiles';
import { AudioAssets, isAudioPath } from '../core/services/audioassets';
import { changeAudioSettings, getAudioSettings } from '../core/services/audiosettings';
import { DerivedAssetService } from '../core/services/derivedassets';
import { ProjectService } from '../core/services/project';
import type { CueRow, SoundBankContent } from '../core/services/soundbanksession';
import { checkCue, getCueLength, readSoundBank, roundTime } from '../core/services/soundbanksession';
import { SoundBankSessions } from '../core/services/soundbanksessions';
import { findSoundPackConflicts, getSoundPackPaths, packSoundBank } from '../core/services/soundpack';
import { DEFAULT_PACK_GAP, DEFAULT_PACK_SAMPLE_RATE, findSounds, getPeak } from './audiopack';
import { message } from './mcpsessions';

const MAX_SOUNDS = 200;
const MAX_CUES = 500;
const MAX_PACKED = 200;
const MAX_COMPRESSED = 200;
const DEFAULT_THRESHOLD_DB = -45;
const DEFAULT_MIN_GAP = 0.1;

/** Fields a cue may have, and the type of their values */
const CUE_FIELDS: Record<string, 'number' | 'boolean' | 'string' | 'markers'> = {
  start: 'number',
  end: 'number',
  loop: 'boolean',
  loopStart: 'number',
  loopEnd: 'number',
  volume: 'number',
  bus: 'string',
  concurrency: 'string',
  priority: 'number',
  markers: 'markers'
};

const toDecibels = (peak: number) => (peak > 0 ? Number((20 * Math.log10(peak)).toFixed(1)) : null);

function requirePath(params: any) {
  const vfs = ProjectService.VFS;
  const path = typeof params?.path === 'string' ? vfs.normalizePath(params.path.trim()) : '';
  if (!path) {
    throw new Error('`path` must be an audio file or a sound bank (.zsnd), e.g. /assets/sounds/step.wav');
  }
  return currentAssetPath(path);
}

/** What is wrong with the fields of a cue as written in the file, which the engine leaves out or ignores */
function checkCueFields(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return ['It is no object { start, end, ... }: the engine leaves it out'];
  }
  const problems: string[] = [];
  const fields = value as Record<string, unknown>;
  if (typeof fields.start !== 'number' || !Number.isFinite(fields.start)) {
    problems.push('It has no start, a number of seconds: the engine leaves it out');
  }
  for (const [key, field] of Object.entries(fields)) {
    const type = CUE_FIELDS[key];
    if (!type) {
      problems.push(`Unknown field '${key}', ignored; the fields are ${Object.keys(CUE_FIELDS).join(', ')}`);
    } else if (key === 'start') {
      continue;
    } else if (type === 'markers') {
      if (!Array.isArray(field)) {
        problems.push('markers must be a list of { name, time }, ignored');
      } else if (field.some((m) => !m || typeof m.name !== 'string' || typeof m.time !== 'number')) {
        problems.push('Markers without a name or a time are ignored');
      }
    } else if (typeof field !== type || (type === 'number' && !Number.isFinite(field))) {
      problems.push(`${key} must be ${type === 'boolean' ? 'true or false' : `a ${type}`}, ignored`);
    }
  }
  return problems;
}

/** A cue as it is in the file */
function cueFields(cue: CueRow) {
  const { name, ...fields } = cue;
  return { name, ...fields };
}

/** Import settings of an audio file, and the size it ships with as far as it is known */
async function describeCompression(path: string) {
  const settings = await getAudioSettings(path);
  if (settings.compression === 'none') {
    return { import_settings: settings };
  }
  const status = await DerivedAssetService.getStatus(path);
  return {
    import_settings: settings,
    compressed_bytes: status.derivedSize ?? null,
    ...(status.sourceOnly ? { ships_as_source: true } : {}),
    ...(status.error ? { compress_error: status.error } : {})
  };
}

async function describeAudio(path: string, params: any) {
  const decoded = await AudioAssets.decode(path);
  const buffer = decoded.clip.buffer;
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  const result: Record<string, unknown> = {
    path,
    kind: 'audio',
    duration: roundTime(buffer.duration),
    codec: decoded.info?.codec ?? null,
    sample_rate: decoded.info?.sampleRate || null,
    channels: decoded.info?.channels || buffer.numberOfChannels,
    bit_depth: decoded.info?.bitDepth || null,
    bytes: decoded.size,
    peak_db: toDecibels(getPeak(channels)),
    ...(await describeCompression(path))
  };
  if (params.find_sounds === true) {
    const thresholdDb = Number.isFinite(Number(params.threshold_db))
      ? Math.min(0, Number(params.threshold_db))
      : DEFAULT_THRESHOLD_DB;
    const minGap = Number(params.min_gap) >= 0 ? Number(params.min_gap) : DEFAULT_MIN_GAP;
    const rate = buffer.sampleRate;
    const sounds = findSounds(channels, Math.pow(10, thresholdDb / 20), minGap * rate);
    result.sounds = sounds.slice(0, MAX_SOUNDS).map(({ startFrame, endFrame, peak }) => ({
      start: roundTime(startFrame / rate),
      end: roundTime(endFrame / rate),
      peak_db: toDecibels(peak)
    }));
    result.sound_count = sounds.length;
    result.threshold_db = thresholdDb;
    result.min_gap = minGap;
  }
  result.note =
    'Times are in seconds. To play parts of it, make a sound bank with these as cues (see the skill audio), or pack several files into one with audio_pack_bank.';
  return result;
}

async function describeBank(path: string) {
  const session = SoundBankSessions.get(path);
  let content: SoundBankContent;
  const fileProblems = new Map<string, string[]>();
  const problems: string[] = [];
  if (session?.dirty) {
    content = session.data;
  } else {
    const text = (await ProjectService.VFS.readFile(path, { encoding: 'utf8' })) as string;
    content = readSoundBank(text);
    const raw = JSON.parse(text).data as { source?: unknown; cues?: unknown };
    if (typeof raw.source !== 'string' || !raw.source) {
      problems.push('It has no source, the audio file the cues are parts of: the engine can not load it');
    }
    if (raw.cues && typeof raw.cues === 'object') {
      for (const [name, value] of Object.entries(raw.cues as Record<string, unknown>)) {
        fileProblems.set(name, checkCueFields(value));
      }
    } else if (raw.cues !== undefined) {
      problems.push('cues must be an object of cues by name');
    }
  }
  let duration: number | null = null;
  let sourceExists = false;
  let sourceError: string | null = null;
  const source = content.source ? currentAssetPath(content.source) : '';
  if (source) {
    sourceExists = await ProjectService.VFS.exists(source);
    if (!sourceExists) {
      sourceError = `${source} does not exist`;
    } else if (!isAudioPath(source)) {
      sourceError = `${source} is no audio file`;
    } else {
      try {
        duration = (await AudioAssets.decode(source)).clip.duration;
      } catch (err) {
        sourceError = message(err);
      }
    }
  }
  let invalid = 0;
  const cues = content.cues.map((cue) => {
    const found = [...(fileProblems.get(cue.name) ?? []), ...checkCue(cue, duration)];
    if (found.length > 0) {
      invalid++;
    }
    const length = getCueLength(cue, duration);
    return {
      ...cueFields(cue),
      length: length === null ? null : roundTime(length),
      ...(found.length > 0 ? { problems: found } : {})
    };
  });
  return {
    path,
    kind: 'sound_bank',
    source,
    source_exists: sourceExists,
    source_duration: duration === null ? null : roundTime(duration),
    ...(sourceError ? { source_error: sourceError } : {}),
    ...(problems.length > 0 ? { problems } : {}),
    cues: cues.slice(0, MAX_CUES),
    cue_count: cues.length,
    invalid_cues: invalid,
    unsaved_changes: !!session?.dirty,
    note: session?.dirty
      ? 'The user has changes in the editor window of the bank that are not saved; these are the cues shown there. Do not write the file meanwhile.'
      : 'Cue fields are as in the file, times in seconds from the start of the source. Change it by writing the file with asset_write_file (see the skill audio), then check it again here.'
  };
}

async function getInfo(params: any) {
  const path = requirePath(params);
  if (!(await ProjectService.VFS.exists(path))) {
    throw new Error(`${path} does not exist`);
  }
  if (isSoundBankPath(path)) {
    return describeBank(path);
  }
  if (!isAudioPath(path)) {
    throw new Error(`${path} is neither an audio file nor a sound bank`);
  }
  return describeAudio(path, params);
}

async function pack(params: any) {
  const vfs = ProjectService.VFS;
  if (!Array.isArray(params.sources) || params.sources.length === 0) {
    throw new Error('`sources` must be a list of the audio files to pack, in the order they are put in');
  }
  if (params.sources.length > MAX_PACKED) {
    throw new Error(`At most ${MAX_PACKED} files can be packed into one sound bank`);
  }
  const sources: string[] = [];
  for (const item of params.sources) {
    const path = typeof item === 'string' ? currentAssetPath(vfs.normalizePath(item.trim())) : '';
    if (!path || isSoundBankPath(path) || !isAudioPath(path)) {
      throw new Error(`${JSON.stringify(item)} is no audio file`);
    }
    if (!(await vfs.exists(path))) {
      throw new Error(`${path} does not exist`);
    }
    sources.push(path);
  }
  const bankPath = typeof params.bank === 'string' ? vfs.normalizePath(params.bank.trim()) : '';
  if (!bankPath.startsWith('/assets/') || bankPath.startsWith('/assets/@builtins/')) {
    throw new Error(
      '`bank` must be the path of the sound bank to make under /assets, e.g. /assets/sounds/ui'
    );
  }
  const sampleRate =
    params.sample_rate === undefined ? DEFAULT_PACK_SAMPLE_RATE : Math.round(Number(params.sample_rate));
  if (!(sampleRate >= 8000 && sampleRate <= 96000)) {
    throw new Error('`sample_rate` must be from 8000 to 96000');
  }
  const gap = params.gap_ms === undefined ? DEFAULT_PACK_GAP : Number(params.gap_ms) / 1000;
  if (!(gap >= 0 && gap <= 10)) {
    throw new Error('`gap_ms` must be from 0 to 10000');
  }
  if (params.compress !== undefined && typeof params.compress !== 'boolean') {
    throw new Error('`compress` must be true or false');
  }
  const paths = getSoundPackPaths(bankPath);
  const replaced = await findSoundPackConflicts(paths.bank);
  if (replaced.length > 0 && params.overwrite !== true) {
    throw new Error(
      `${replaced.join(' and ')} exist${replaced.length > 1 ? '' : 's'}; pass overwrite: true to replace`
    );
  }
  const packed = await packSoundBank(sources, paths.bank, { sampleRate, gap, compress: params.compress });
  return {
    bank: packed.bank,
    audio: packed.audio,
    replaced,
    duration: roundTime(packed.duration),
    sample_rate: packed.sampleRate,
    channels: packed.channels,
    cues: packed.cues.map(({ name, start, end }, i) => ({
      name,
      source: sources[i],
      start: roundTime(start),
      end: roundTime(end)
    })),
    note: 'The cues are named after the files and are exact to the sample in the file. Play one with a SoundEmitter (sound: the bank, cue: its name) or with getEngine().audio.play(bank, { cue }) in a script. Set loop, volume or bus of a cue by writing the bank with asset_write_file; check it with audio_get_info.'
  };
}

/** A setting out of a list, undefined when it is not given */
function chooseSetting<T extends string>(params: any, name: string, values: readonly T[]): T | undefined {
  const value = params[name];
  if (value !== undefined && !values.includes(value)) {
    throw new Error(`\`${name}\` must be ${values.map((v) => `"${v}"`).join(' or ')}`);
  }
  return value;
}

async function setCompression(params: any) {
  const vfs = ProjectService.VFS;
  if (!Array.isArray(params.paths) || params.paths.length === 0) {
    throw new Error('`paths` must be a list of audio files');
  }
  if (params.paths.length > MAX_COMPRESSED) {
    throw new Error(`At most ${MAX_COMPRESSED} files can be given at once`);
  }
  if (vfs.readOnly) {
    throw new Error('The project can not be written to');
  }
  const compression = chooseSetting(params, 'compression', ['none', 'opus'] as const);
  if (!compression) {
    throw new Error('`compression` must be given: "opus" or "none"');
  }
  const changes: Partial<AudioImportSettings> = { compression };
  const quality = chooseSetting(params, 'quality', ['low', 'normal', 'high'] as const);
  const channels = chooseSetting(params, 'channels', ['auto', 'mono'] as const);
  if (quality) {
    changes.quality = quality;
  }
  if (channels) {
    changes.channels = channels;
  }
  // All of them are checked before any is changed
  const paths: string[] = [];
  for (const item of params.paths) {
    const path = typeof item === 'string' ? currentAssetPath(vfs.normalizePath(item.trim())) : '';
    if (isSoundBankPath(path)) {
      throw new Error(`${path} is a sound bank: give the audio file it names as its source`);
    }
    if (!path.startsWith('/assets/') || !isAudioPath(path)) {
      throw new Error(`${JSON.stringify(item)} is no audio file under /assets`);
    }
    if (!(await vfs.exists(path))) {
      throw new Error(`${path} does not exist`);
    }
    paths.push(path);
  }
  const files: Record<string, unknown>[] = [];
  let before = 0;
  let after = 0;
  for (const path of paths) {
    const settings = await changeAudioSettings(path, changes);
    let error: string | null = null;
    try {
      await DerivedAssetService.getDerivedFile(path);
    } catch (err) {
      error = message(err);
    }
    const { sourceSize = 0, derivedSize } = await DerivedAssetService.getStatus(path);
    before += sourceSize;
    after += derivedSize ?? sourceSize;
    files.push({
      path,
      import_settings: settings,
      bytes: sourceSize,
      shipped_bytes: derivedSize ?? sourceSize,
      ships: derivedSize === undefined ? 'source' : 'opus',
      ...(error ? { error } : {})
    });
  }
  return {
    files,
    bytes: before,
    shipped_bytes: after,
    note:
      compression === 'none'
        ? 'Builds ship these files as they are.'
        : `Builds ship the compressed copies, about ${getOpusBitrate(quality ?? 'normal', 2) / 1000} kbps for stereo${quality ? '' : ' at normal quality'}; the files, their paths and the times of cues stay as they are. Files with ships: source are Opus already or would not get smaller, or see error.`
  };
}

const TOOLS: Record<string, (params: any) => Promise<Record<string, unknown>>> = {
  audio_get_info: getInfo,
  audio_pack_bank: pack,
  audio_set_compression: setCompression
};

export async function callAudioTool(method: string, params: any): Promise<Record<string, unknown>> {
  if (!(await ProjectService.getCurrentProjectInfo())) {
    return { err: 'No project is currently opened; create or open a project first' };
  }
  try {
    return { ...(await TOOLS[method](params ?? {})), err: null };
  } catch (err) {
    return { err: message(err) };
  }
}

/** What asset_info tells about an audio file or a sound bank */
export async function getAudioAssetInfo(path: string) {
  path = currentAssetPath(path);
  if (isSoundBankPath(path)) {
    const bank = await describeBank(path);
    return {
      source: bank.source,
      source_exists: bank.source_exists,
      cue_count: bank.cue_count,
      cue_names: bank.cues.slice(0, 100).map(({ name }) => name),
      invalid_cues: bank.invalid_cues,
      note: 'audio_get_info lists the cues and what is wrong with them'
    };
  }
  const decoded = await AudioAssets.decode(path);
  return {
    duration: roundTime(decoded.clip.duration),
    codec: decoded.info?.codec ?? null,
    sample_rate: decoded.info?.sampleRate || null,
    channels: decoded.info?.channels || decoded.clip.buffer.numberOfChannels,
    ...(await describeCompression(path)),
    note: 'audio_get_info finds the sounds in it'
  };
}
