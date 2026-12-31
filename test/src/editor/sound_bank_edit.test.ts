import { MemoryFS } from '@zephyr3d/base';
import { setApp } from '../../../libs/scene/src/app/api';
import { formatSoundBank, ResourceManager } from '@zephyr3d/scene';
import { parseSoundBank } from '../../../libs/scene/src/audio/sound_bank';
import type { SessionFile } from '../../../utility/editor/src/core/services/assetsession';
import {
  checkCue,
  readSoundBank,
  SoundBankEditSession,
  writeSoundBank
} from '../../../utility/editor/src/core/services/soundbanksession';
import { probeAudioFormat } from '../../../utility/editor/src/helpers/audioinfo';
import {
  encodeWav,
  findSounds,
  getPeak,
  getCueNames,
  getPackedCueTimes,
  mixChannels,
  packSounds
} from '../../../utility/editor/src/helpers/audiopack';

const VFS = new MemoryFS();
setApp({ engine: { VFS, resourceManager: new ResourceManager(VFS) } } as any);

describe('sound bank files', () => {
  test('one line for each cue, read back by the engine', () => {
    const text = formatSoundBank({
      source: '/assets/sfx.wav',
      cues: {
        click: { start: 0, end: 0.12 },
        engine: { start: 0.3, end: 4.3, loop: true, loopStart: 0.4 }
      }
    });
    const lines = text.split('\n');
    expect(lines.filter((line) => line.includes('"start"'))).toEqual([
      '      "click": {"start":0,"end":0.12},',
      '      "engine": {"start":0.3,"end":4.3,"loop":true,"loopStart":0.4}'
    ]);
    const bank = parseSoundBank(JSON.parse(text), 'a.zsnd')!;
    expect([bank.source, bank.cueNames, bank.getCue('engine')?.loopStart]).toEqual([
      '/assets/sfx.wav',
      ['click', 'engine'],
      0.4
    ]);
    expect(JSON.parse(formatSoundBank({ source: '', cues: {} }))).toEqual({
      type: 'SoundBank',
      data: { source: '', cues: {} }
    });
  });

  test('the editor keeps cues the engine leaves out, to show what is wrong with them', () => {
    const content = readSoundBank(
      JSON.stringify({
        type: 'SoundBank',
        data: {
          source: '/assets/a.ogg',
          cues: { good: { start: 1, end: 2, bus: 'UI' }, backwards: { start: 2, end: 1 }, broken: 5 }
        }
      })
    );
    expect(content.cues.map(({ name }) => name)).toEqual(['good', 'backwards', 'broken']);
    expect(content.cues[2]).toEqual({ name: 'broken', start: 0 });
    expect(readSoundBank(writeSoundBank(content))).toEqual(content);
    expect(() => readSoundBank('{"type":"ImageAtlas","data":{}}')).toThrow('no sound bank');
  });

  test('what is wrong with a cue', () => {
    const cue = (extra: object) => ({ name: 'c', start: 1, end: 3, ...extra });
    expect(checkCue(cue({}), 10)).toEqual([]);
    expect(checkCue(cue({ end: 0.5 }), 10)).toEqual(['It ends before it starts']);
    expect(checkCue(cue({ end: 12 }), 10)).toEqual(['It goes on past the end of the file']);
    expect(checkCue(cue({ end: 12 }), null)).toEqual([]);
    expect(checkCue(cue({ loopStart: 2.5 }), 10)).toEqual(['The repeated section starts outside of it']);
    expect(checkCue(cue({ loopStart: 1, loopEnd: 0.5 }), 10)).toEqual([
      'The repeated section ends outside of it, or before it starts'
    ]);
    expect(checkCue(cue({ markers: [{ name: 'm', time: 2.5 }] }), 10)).toEqual(['A marker is outside of it']);
    // Up to the end of the file
    expect(checkCue({ name: 'c', start: 11 }, 10)).toEqual(['It starts after the end of the file']);
    expect(checkCue({ name: 'c', start: 1, loopEnd: 8 }, 10)).toEqual([]);
  });
});

describe('an edit session of a sound bank', () => {
  async function openSession() {
    const file = {
      path: '/assets/a.zsnd',
      text: formatSoundBank({ source: '/assets/a.wav', cues: { a: { start: 0, end: 1 } } }),
      async readText() {
        return file.text;
      },
      async write(text: string) {
        file.text = text;
      },
      dispose() {}
    } satisfies SessionFile & { text: string };
    const session = await SoundBankEditSession.load(file);
    const names = () => session.data.cues.map(({ name }) => name);
    const saved = () => Object.keys(JSON.parse(file.text).data.cues);
    return { session, names, saved, file };
  }

  test('adds, renames, undoes and saves cues', async () => {
    const { session, names, saved } = await openSession();
    await session.edit(
      'Add',
      'user',
      (data) => void data.cues.push({ name: session.getFreeName('a'), start: 1 })
    );
    expect(names()).toEqual(['a', 'a_2']);
    session.select(['a_2']);
    session.rename('a_2', 'a');
    expect(names()).toEqual(['a', 'a_2']);
    session.rename('a_2', 'b');
    await session.commit('Rename');
    expect([names(), session.selection]).toEqual([['a', 'b'], ['b']]);
    await session.save();
    expect(saved()).toEqual(['a', 'b']);
    await session.undo();
    await session.undo();
    expect([names(), session.dirty]).toEqual([['a'], true]);
    await session.redo();
    expect(names()).toEqual(['a', 'a_2']);
  });

  test('refuses to save a cue the engine would leave out', async () => {
    const { session, saved } = await openSession();
    await session.edit('Break', 'user', (data) => void (data.cues[0].end = -1));
    await expect(session.save()).rejects.toThrow("Cue 'a': It ends before it starts");
    expect(saved()).toEqual(['a']);
  });
});

describe('headers of audio files', () => {
  const bytes = (...parts: (number[] | string)[]) =>
    new Uint8Array(
      parts.flatMap((part) => (typeof part === 'string' ? [...part].map((c) => c.charCodeAt(0)) : part))
    ).buffer as ArrayBuffer;
  const u16 = (v: number) => [v & 255, v >> 8];
  const u32 = (v: number) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24];

  test('WAV, with a chunk before the format', () => {
    const wav = bytes(
      'RIFF',
      u32(60),
      'WAVE',
      'LIST',
      u32(3),
      [1, 2, 3, 0],
      'fmt ',
      u32(16),
      u16(1),
      u16(2),
      u32(44100),
      u32(176400),
      u16(4),
      u16(16)
    );
    expect(probeAudioFormat(wav)).toEqual({ codec: 'PCM', channels: 2, sampleRate: 44100, bitDepth: 16 });
  });
  test('Ogg Opus and Vorbis', () => {
    const page = (packet: number[]) => bytes('OggS', new Array(22).fill(0), [1, packet.length], packet);
    const opus = page([...new Uint8Array(bytes('OpusHead', [1, 1], u16(312), u32(44100), [0, 0, 0]))]);
    expect(probeAudioFormat(opus)).toEqual({ codec: 'Opus', channels: 1, sampleRate: 44100, bitDepth: 0 });
    const vorbis = page([
      ...new Uint8Array(bytes([1], 'vorbis', u32(0), [2], u32(48000), new Array(14).fill(0)))
    ]);
    expect(probeAudioFormat(vorbis)).toEqual({
      codec: 'Vorbis',
      channels: 2,
      sampleRate: 48000,
      bitDepth: 0
    });
  });
  test('FLAC', () => {
    // 44100 Hz, 2 channels, 24 bits: 20 + 3 + 5 bits
    const packed = (44100 << 12) | (1 << 9) | (23 << 4);
    const info = [
      0,
      16,
      0,
      16,
      0,
      0,
      0,
      0,
      0,
      0,
      packed >>> 24,
      (packed >> 16) & 255,
      (packed >> 8) & 255,
      packed & 255,
      0,
      0,
      0,
      0
    ];
    expect(probeAudioFormat(bytes('fLaC', [0, 0, 0, 34], info))).toEqual({
      codec: 'FLAC',
      channels: 2,
      sampleRate: 44100,
      bitDepth: 24
    });
  });
  test('MP3 after an ID3 tag, and nothing else taken for it', () => {
    // MPEG 1 layer III, 48 kHz, single channel
    const mp3 = bytes('ID3', [4, 0, 0, 0, 0, 0, 2], [0, 0], [0xff, 0xfb, 0x94, 0xc0], [0, 0]);
    expect(probeAudioFormat(mp3)).toEqual({ codec: 'MP3', channels: 1, sampleRate: 48000, bitDepth: 0 });
    expect(probeAudioFormat(bytes('{"type":"SoundBank"}'))).toBeNull();
  });
});

describe('packing audio files into a sound bank', () => {
  const ramp = (length: number, value = 0.5) => new Float32Array(length).fill(value);

  test('names of cues from files', () => {
    expect(getCueNames(['/a/click.wav', '/b/click.ogg', '/c/hover.mp3', '/d/click.flac', 'noext'])).toEqual([
      'click',
      'click_2',
      'hover',
      'click_3',
      'noext'
    ]);
  });

  test('sounds one after another with silence between, exact to the sample', () => {
    const pack = packSounds(
      [
        { name: 'a', channels: [ramp(100, 0.25)] },
        { name: 'b', channels: [ramp(50, 0.5), ramp(50, -0.5)] }
      ],
      1000,
      0.01
    );
    expect(pack.cues).toEqual([
      { name: 'a', startFrame: 0, endFrame: 100 },
      { name: 'b', startFrame: 110, endFrame: 160 }
    ]);
    // Stereo as one of them is; mono on both sides
    expect(pack.channels.length).toBe(2);
    expect([pack.channels[0][0], pack.channels[1][0], pack.channels[0][105], pack.channels[1][120]]).toEqual([
      0.25, 0.25, 0, -0.5
    ]);
    expect(getPackedCueTimes(pack.cues[1], 1000)).toEqual({ start: 0.11, end: 0.16 });
    expect(() => packSounds([{ name: 'empty', channels: [new Float32Array(0)] }], 1000, 0)).toThrow(
      'empty has no sound in it'
    );
  });

  test('channels mixed as Web Audio does', () => {
    const quad = [ramp(1, 0.2), ramp(1, 0.4), ramp(1, 0.6), ramp(1, 0.8)];
    expect(mixChannels(quad, 2).map((c) => c[0])).toEqual([0.4, 0.6].map(Math.fround));
    expect(mixChannels([ramp(1, 0.2), ramp(1, 0.6)], 1)[0][0]).toBeCloseTo(0.4);
  });

  test('a WAV file of 16 bit samples the editor reads back', () => {
    const wav = encodeWav([new Float32Array([0, 1, -1, 2]), new Float32Array([0.5, -0.5, 0, 0])], 22050);
    expect(probeAudioFormat(wav)).toEqual({ codec: 'PCM', channels: 2, sampleRate: 22050, bitDepth: 16 });
    const view = new DataView(wav);
    expect([wav.byteLength, view.getUint32(4, true), view.getUint32(40, true)]).toEqual([44 + 16, 52, 16]);
    expect([...new Int16Array(wav, 44, 8)]).toEqual([0, 16384, 32767, -16384, -32768, 0, 32767, 0]);
  });

  test('the sounds of a recording found between its silences', () => {
    const left = new Float32Array(100);
    const right = new Float32Array(100);
    // A sound on the left, one on the right with a short dip inside, and noise below the threshold
    left.fill(0.5, 10, 20);
    right.fill(0.25, 40, 50);
    right.fill(0.8, 53, 60);
    left.fill(0.005, 70, 90);
    const sounds = findSounds([left, right], 0.01, 5);
    expect(sounds).toEqual([
      { startFrame: 10, endFrame: 20, peak: 0.5 },
      { startFrame: 40, endFrame: 60, peak: Math.fround(0.8) }
    ]);
    // A dip as long as the gap splits the sound
    expect(findSounds([right], 0.01, 3).map(({ startFrame }) => startFrame)).toEqual([40, 53]);
    expect(findSounds([new Float32Array(10)], 0, 1)).toEqual([]);
    expect(getPeak([left, right])).toBe(Math.fround(0.8));
  });
});
