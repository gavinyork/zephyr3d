/** What the header of an audio file tells, as far as it is known */
export type AudioFormatInfo = {
  /** Such as PCM, MP3, Vorbis, Opus or FLAC */
  codec: string;
  /** Samples per second the file was made with, 0 if unknown */
  sampleRate: number;
  /** 0 if unknown */
  channels: number;
  /** Bits of each sample of uncompressed or losslessly compressed files, 0 otherwise */
  bitDepth: number;
};

/** Text of the size of a file */
export function formatBytes(bytes: number) {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

const MP3_RATES = [
  [11025, 12000, 8000], // MPEG 2.5
  [0, 0, 0],
  [22050, 24000, 16000], // MPEG 2
  [44100, 48000, 32000] // MPEG 1
];

function ascii(bytes: Uint8Array, at: number, length: number) {
  return at + length <= bytes.length ? String.fromCharCode(...bytes.subarray(at, at + length)) : '';
}

/**
 * Reads the sample rate and the channels of an audio file from its header: WAV (RIFF), FLAC, Ogg
 * (Vorbis, Opus, FLAC) and MP3. Decoding gives the samples at the rate of the audio context, so this
 * is the only way to know the rate of the file.
 *
 * @param data - The file, or its beginning
 * @returns null for other formats and broken headers
 */
export function probeAudioFormat(data: ArrayBuffer): AudioFormatInfo | null {
  const bytes = new Uint8Array(data);
  const view = new DataView(data);
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WAVE') {
    // Chunks follow, fmt is not always the first one
    for (let at = 12; at + 8 <= bytes.length; ) {
      const size = view.getUint32(at + 4, true);
      if (ascii(bytes, at, 4) === 'fmt ' && at + 24 <= bytes.length) {
        const format = view.getUint16(at + 8, true);
        return {
          // 1 is integer PCM, 3 float, 0xfffe the extensible header of either
          codec: format === 3 ? 'PCM (float)' : format === 1 || format === 0xfffe ? 'PCM' : `WAV (${format})`,
          channels: view.getUint16(at + 10, true),
          sampleRate: view.getUint32(at + 12, true),
          bitDepth: view.getUint16(at + 22, true)
        };
      }
      at += 8 + size + (size & 1);
    }
    return null;
  }
  if (ascii(bytes, 0, 4) === 'fLaC') {
    return readFlacInfo(bytes, 8);
  }
  if (ascii(bytes, 0, 4) === 'OggS' && bytes.length > 27) {
    // The first page holds the identification header of the stream alone
    const packet = 27 + bytes[26];
    if (ascii(bytes, packet, 8) === 'OpusHead' && packet + 16 <= bytes.length) {
      // Opus always decodes at 48 kHz; this is the rate of what was encoded
      return {
        codec: 'Opus',
        channels: bytes[packet + 9],
        sampleRate: view.getUint32(packet + 12, true),
        bitDepth: 0
      };
    }
    if (bytes[packet] === 1 && ascii(bytes, packet + 1, 6) === 'vorbis' && packet + 16 <= bytes.length) {
      return {
        codec: 'Vorbis',
        channels: bytes[packet + 11],
        sampleRate: view.getUint32(packet + 12, true),
        bitDepth: 0
      };
    }
    if (bytes[packet] === 0x7f && ascii(bytes, packet + 1, 4) === 'FLAC') {
      // Mapping header, then the native header with its STREAMINFO block
      const info = readFlacInfo(bytes, packet + 17);
      return info && { ...info, codec: 'FLAC' };
    }
    return null;
  }
  return readMp3Info(bytes);
}

function readFlacInfo(bytes: Uint8Array, at: number): AudioFormatInfo | null {
  if (at + 18 > bytes.length) {
    return null;
  }
  // Sample rate 20 bits, channels - 1 3 bits, bits per sample - 1 5 bits
  const b = bytes.subarray(at + 10);
  return {
    codec: 'FLAC',
    sampleRate: (b[0] << 12) | (b[1] << 4) | (b[2] >> 4),
    channels: ((b[2] >> 1) & 7) + 1,
    bitDepth: (((b[2] & 1) << 4) | (b[3] >> 4)) + 1
  };
}

function readMp3Info(bytes: Uint8Array): AudioFormatInfo | null {
  let at = 0;
  if (ascii(bytes, 0, 3) === 'ID3' && bytes.length > 10) {
    // Synchsafe size of the tag after its header
    const size =
      ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
    at = 10 + size + (bytes[5] & 0x10 ? 10 : 0);
  }
  // The first frame is looked for a little way only, other files are not to be taken for MP3
  for (const end = Math.min(bytes.length - 4, at + 4096); at < end; at++) {
    if (bytes[at] !== 0xff || (bytes[at + 1] & 0xe0) !== 0xe0) {
      continue;
    }
    const version = (bytes[at + 1] >> 3) & 3;
    const layer = (bytes[at + 1] >> 1) & 3;
    const rateIndex = (bytes[at + 2] >> 2) & 3;
    if (version === 1 || layer === 0 || rateIndex === 3) {
      continue;
    }
    return {
      codec: layer === 1 ? 'MP3' : `MPEG layer ${4 - layer}`,
      sampleRate: MP3_RATES[version][rateIndex],
      // Mode 3 is a single channel
      channels: bytes[at + 3] >> 6 === 3 ? 1 : 2,
      bitDepth: 0
    };
  }
  return null;
}
