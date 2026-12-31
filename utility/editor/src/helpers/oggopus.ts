/** Opus always runs at this rate */
export const OPUS_SAMPLE_RATE = 48000;
/** Samples of a packet: 20 ms */
export const OPUS_FRAME_SIZE = 960;
/** Packets of a page at most: one second */
const PACKETS_PER_PAGE = 50;
/** Entries of the segment table of a page at most */
const MAX_SEGMENTS = 255;

/** Order of the linear prediction continuing a sound past its ends */
const LPC_ORDER = 24;
/** Samples the prediction is made from */
const LPC_INPUT = 480;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) {
      r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    }
    table[i] = r >>> 0;
  }
  return table;
})();

/** Checksum of an Ogg page (RFC 3533): polynomial 0x04c11db7, not reflected, starting at 0 */
export function oggCrc(bytes: Uint8Array) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 255]) >>> 0;
  }
  return crc;
}

/** Entries a packet takes in the segment table: one for each 255 bytes, and one for the rest, even if it is 0 */
function segmentCount(packet: Uint8Array) {
  return Math.floor(packet.length / 255) + 1;
}

function writePage(packets: readonly Uint8Array[], granule: number, flags: number, sequence: number) {
  const segments = packets.reduce((n, packet) => n + segmentCount(packet), 0);
  const bytes = packets.reduce((n, packet) => n + packet.length, 0);
  const page = new Uint8Array(27 + segments + bytes);
  const view = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53, 0, flags]); // OggS, version
  view.setBigUint64(6, BigInt(granule), true);
  // Serial number of the stream, the only one of the file
  view.setUint32(14, 1, true);
  view.setUint32(18, sequence, true);
  page[26] = segments;
  let entry = 27;
  let at = 27 + segments;
  for (const packet of packets) {
    const full = segmentCount(packet) - 1;
    page.fill(255, entry, entry + full);
    page[entry + full] = packet.length % 255;
    entry += full + 1;
    page.set(packet, at);
    at += packet.length;
  }
  view.setUint32(22, oggCrc(page), true);
  return page;
}

/** An Opus stream to put into a file */
export type OpusStream = {
  /** The packets, of {@link OPUS_FRAME_SIZE} samples each */
  packets: readonly Uint8Array[];
  channels: 1 | 2;
  /** Samples decoders leave out at the start */
  preSkip: number;
  /** Samples that are heard: what is decoded after them is cut off */
  frames: number;
  /** Rate of the source, for information */
  sourceRate: number;
};

/** Packets needed for a sound, those after them hold nothing of it */
export function getOpusPacketCount(frames: number, preSkip: number) {
  return Math.ceil((frames + preSkip) / OPUS_FRAME_SIZE);
}

/**
 * Puts an Opus stream into an Ogg file (RFC 7845). It decodes to exactly the samples given, as decoders
 * leave out the ones before them and the ones past the position of the last page.
 */
export function writeOggOpus(stream: OpusStream): ArrayBuffer {
  const { channels, preSkip, frames, sourceRate } = stream;
  const count = getOpusPacketCount(frames, preSkip);
  if (frames < 1 || stream.packets.length < count) {
    throw new Error(`${stream.packets.length} Opus packets are too few for ${frames} samples`);
  }
  const packets = stream.packets.slice(0, count);
  const text = new TextEncoder();
  const head = new Uint8Array(19);
  const headView = new DataView(head.buffer);
  head.set(text.encode('OpusHead'));
  head[8] = 1; // version
  head[9] = channels;
  headView.setUint16(10, preSkip, true);
  headView.setUint32(12, sourceRate, true);
  // Output gain 0, channel mapping family 0: mono or stereo
  const vendor = text.encode('zephyr3d');
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  tags.set(text.encode('OpusTags'));
  new DataView(tags.buffer).setUint32(8, vendor.length, true);
  tags.set(vendor, 12);
  // Both headers are alone on their pages
  const pages = [writePage([head], 0, 2, 0), writePage([tags], 0, 0, 1)];
  let first = 0;
  while (first < count) {
    let end = first;
    let segments = 0;
    while (end < count && end - first < PACKETS_PER_PAGE) {
      const more = segmentCount(packets[end]);
      if (end > first && segments + more > MAX_SEGMENTS) {
        break;
      }
      segments += more;
      end++;
    }
    const last = end === count;
    pages.push(
      writePage(
        packets.slice(first, end),
        last ? preSkip + frames : end * OPUS_FRAME_SIZE,
        last ? 4 : 0,
        pages.length
      )
    );
    first = end;
  }
  const file = new Uint8Array(pages.reduce((n, page) => n + page.length, 0));
  let at = 0;
  for (const page of pages) {
    file.set(page, at);
    at += page.length;
  }
  return file.buffer;
}

/** Linear prediction from the autocorrelation of samples, by Levinson-Durbin recursion */
function predict(samples: Float32Array) {
  const correlation = new Float64Array(LPC_ORDER + 1);
  for (let lag = 0; lag <= LPC_ORDER; lag++) {
    let sum = 0;
    for (let i = lag; i < samples.length; i++) {
      sum += samples[i] * samples[i - lag];
    }
    correlation[lag] = sum;
  }
  const lpc = new Float64Array(LPC_ORDER);
  let error = correlation[0] * (1 + 1e-10);
  const smallest = 1e-9 * correlation[0] + 1e-10;
  for (let i = 0; i < LPC_ORDER && error >= smallest; i++) {
    let reflection = -correlation[i + 1];
    for (let j = 0; j < i; j++) {
      reflection -= lpc[j] * correlation[i - j];
    }
    reflection /= error;
    lpc[i] = reflection;
    for (let j = 0; j < i >> 1; j++) {
      const value = lpc[j];
      lpc[j] += reflection * lpc[i - 1 - j];
      lpc[i - 1 - j] += reflection * value;
    }
    if (i & 1) {
      lpc[i >> 1] += lpc[i >> 1] * reflection;
    }
    error *= 1 - reflection * reflection;
  }
  // Damped a little, so that what it continues dies away
  let damp = 0.99;
  for (let i = 0; i < LPC_ORDER; i++) {
    lpc[i] *= damp;
    damp *= 0.99;
  }
  return lpc;
}

/**
 * Continues a sound past its end by linear prediction, fading out, as libopusenc does at the ends of
 * files. An encoder given silence there would blur the jump into the sound, heard as a click each time
 * the sound repeats.
 *
 * @param samples - The sound, or its last part
 * @param count - Samples to make
 * @returns Silence for sounds too short to predict from
 */
export function extrapolate(samples: Float32Array, count: number): Float32Array<ArrayBuffer> {
  const output = new Float32Array(count);
  if (samples.length < 4 * LPC_ORDER) {
    return output;
  }
  const history = samples.slice(-LPC_INPUT);
  const lpc = predict(history);
  const all = new Float64Array(history.length + count);
  all.set(history);
  for (let i = 0; i < count; i++) {
    const at = history.length + i;
    let sum = 0;
    for (let j = 0; j < LPC_ORDER; j++) {
      sum -= all[at - j - 1] * lpc[j];
    }
    all[at] = sum;
    output[i] = sum * (0.5 + 0.5 * Math.cos((Math.PI * (i + 1)) / (count + 1)));
  }
  return output;
}

/**
 * What to put before and after a channel for encoding it: the sound continued for 10 ms and then
 * silence, so that neither of its ends is a jump
 * @param before - Samples before it
 * @param after - Samples after it
 */
export function getEncoderPadding(channel: Float32Array, before: number, after: number) {
  const reversed = extrapolate(channel.slice(0, LPC_INPUT).reverse(), Math.min(LPC_INPUT, before)).reverse();
  const lead = new Float32Array(before);
  lead.set(reversed, before - reversed.length);
  const tail = new Float32Array(after);
  tail.set(extrapolate(channel.subarray(-LPC_INPUT), Math.min(LPC_INPUT, after)));
  return { lead, tail };
}
