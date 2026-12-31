import {
  extrapolate,
  getEncoderPadding,
  getOpusPacketCount,
  oggCrc,
  writeOggOpus
} from '../../../utility/editor/src/helpers/oggopus';
import { probeAudioFormat } from '../../../utility/editor/src/helpers/audioinfo';

type Page = { flags: number; granule: number; sequence: number; packets: number[]; crcOk: boolean };

/** Reads a file back, by the format rather than by how it is written */
function readPages(file: ArrayBuffer): Page[] {
  const bytes = new Uint8Array(file);
  const view = new DataView(file);
  const pages: Page[] = [];
  for (let at = 0; at < bytes.length; ) {
    expect(String.fromCharCode(...bytes.subarray(at, at + 4))).toBe('OggS');
    const segments = bytes[at + 26];
    const table = [...bytes.subarray(at + 27, at + 27 + segments)];
    const size = 27 + segments + table.reduce((a, b) => a + b, 0);
    const packets: number[] = [];
    let length = 0;
    for (const entry of table) {
      length += entry;
      if (entry < 255) {
        packets.push(length);
        length = 0;
      }
    }
    expect(length).toBe(0);
    const page = bytes.slice(at, at + size);
    page.fill(0, 22, 26);
    pages.push({
      flags: bytes[at + 5],
      granule: Number(view.getBigUint64(at + 6, true)),
      sequence: view.getUint32(at + 18, true),
      packets,
      crcOk: oggCrc(page) === view.getUint32(at + 22, true)
    });
    at += size;
  }
  return pages;
}

const packets = (count: number, size = 100) =>
  Array.from({ length: count }, () => new Uint8Array(size).fill(7));

describe('Ogg Opus files', () => {
  test('the checksum is the one of Ogg', () => {
    // Check value of CRC-32/CKSUM, without its final inversion
    expect(oggCrc(new TextEncoder().encode('123456789'))).toBe(0x89a1897f);
  });
  test('headers are alone on their pages, audio follows a second a page, ending at the last sample', () => {
    const frames = 48000 * 2 + 100;
    const preSkip = 960;
    expect(getOpusPacketCount(frames, preSkip)).toBe(102);
    // The encoder gave packets of nothing after the end
    const file = writeOggOpus({ packets: packets(104), channels: 2, preSkip, frames, sourceRate: 44100 });
    const pages = readPages(file);
    expect(pages.every((page) => page.crcOk)).toBe(true);
    expect(pages.map((page) => page.sequence)).toEqual([0, 1, 2, 3, 4]);
    expect(pages.map((page) => page.flags)).toEqual([2, 0, 0, 0, 4]);
    expect(pages.map((page) => page.packets.length)).toEqual([1, 1, 50, 50, 2]);
    expect(pages.map((page) => page.granule)).toEqual([0, 0, 48000, 96000, frames + preSkip]);
    expect(probeAudioFormat(file)).toEqual({ codec: 'Opus', channels: 2, sampleRate: 44100, bitDepth: 0 });
    expect(new DataView(file).getUint16(28 + 10, true)).toBe(preSkip);
  });
  test('large packets make shorter pages, and sizes that divide by 255 are told apart', () => {
    const frames = 960 * 60 - 960;
    const file = writeOggOpus({
      packets: packets(60, 1275),
      channels: 2,
      preSkip: 960,
      frames,
      sourceRate: 48000
    });
    const pages = readPages(file).slice(2);
    // 6 entries for each packet, 42 of them fit
    expect(pages.map((page) => page.packets.length)).toEqual([42, 18]);
    expect(pages.flatMap((page) => page.packets)).toEqual(new Array(60).fill(1275));
    expect(pages.map((page) => page.granule)).toEqual([42 * 960, frames + 960]);
  });
  test('a single sample is a file, none or missing packets are not', () => {
    const stream = { channels: 1 as const, preSkip: 960, sourceRate: 48000 };
    expect(readPages(writeOggOpus({ ...stream, packets: packets(2), frames: 1 }))[2].granule).toBe(961);
    expect(() => writeOggOpus({ ...stream, packets: packets(2), frames: 0 })).toThrow();
    expect(() => writeOggOpus({ ...stream, packets: packets(2), frames: 961 })).toThrow('too few');
  });
});

describe('sounds continued past their ends', () => {
  const tone = (count: number) =>
    new Float32Array(count).map((_, i) => 0.5 * Math.cos((2 * Math.PI * 440 * i) / 48000));
  test('a tone goes on without a jump and dies away', () => {
    const sound = tone(2000);
    const next = extrapolate(sound, 480);
    // Two samples of the tone are at most 0.029 apart
    let last = sound[1999];
    for (const value of next) {
      expect(Math.abs(value - last)).toBeLessThan(0.04);
      last = value;
    }
    expect(Math.max(...next.slice(0, 120))).toBeGreaterThan(0.1);
    expect(Math.abs(next[479])).toBeLessThan(0.001);
    expect(next.every((v) => Number.isFinite(v) && Math.abs(v) < 0.6)).toBe(true);
  });
  test('silence and very short sounds are followed by silence', () => {
    expect(extrapolate(new Float32Array(1000), 100).every((v) => v === 0)).toBe(true);
    expect(extrapolate(new Float32Array(50).fill(0.5), 100).every((v) => v === 0)).toBe(true);
  });
  test('padding joins both ends, with silence beyond 10 ms', () => {
    const sound = tone(4800);
    const { lead, tail } = getEncoderPadding(sound, 648, 900);
    expect([lead.length, tail.length]).toEqual([648, 900]);
    expect(Math.abs(lead[647] - sound[0])).toBeLessThan(0.05);
    expect(Math.abs(tail[0] - sound[4799])).toBeLessThan(0.05);
    expect(lead.subarray(0, 168).every((v) => v === 0)).toBe(true);
    expect(tail.subarray(480).every((v) => v === 0)).toBe(true);
    expect(getEncoderPadding(sound, 648, 10).tail.length).toBe(10);
  });
});
