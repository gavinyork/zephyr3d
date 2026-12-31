import type { AudioImportSettings } from '@zephyr3d/scene';
import { getOpusBitrate } from '@zephyr3d/scene';
import { probeAudioFormat } from '../../helpers/audioinfo';
import { mixChannels } from '../../helpers/audiopack';
import {
  getEncoderPadding,
  getOpusPacketCount,
  OPUS_FRAME_SIZE,
  OPUS_SAMPLE_RATE,
  writeOggOpus
} from '../../helpers/oggopus';

/** Samples the encoder delays the sound by, where it does not tell */
const ENCODER_DELAY = 312;
/** Samples put before the sound, which make a packet together with the delay */
const LEAD = OPUS_FRAME_SIZE - ENCODER_DELAY;
/** Samples given to the encoder at a time */
const BLOCK_SIZE = OPUS_SAMPLE_RATE;
/** Blocks waiting for the encoder at most, so that a long file is not copied whole */
const MAX_QUEUED = 8;

/** Channels to encode, see {@link AudioImportSettings.channels} */
function chooseChannels(input: readonly Float32Array[], setting: AudioImportSettings['channels']) {
  if (setting === 'mono' || input.length === 1) {
    return mixChannels(input, 1);
  }
  const [left, right] = mixChannels(input, 2);
  return left.every((value, i) => value === right[i]) ? [left] : [left, right];
}

/** Delay in the description of the stream the encoder gives, an OpusHead packet */
function readEncoderDelay(description: AllowSharedBufferSource | undefined) {
  if (!description) {
    return ENCODER_DELAY;
  }
  const view = ArrayBuffer.isView(description)
    ? new DataView(description.buffer, description.byteOffset, description.byteLength)
    : new DataView(description);
  return view.byteLength >= 12 ? view.getUint16(10, true) : ENCODER_DELAY;
}

/** Copies a part of arrays that follow one another */
function copyPart(parts: readonly Float32Array[], from: number, output: Float32Array) {
  let start = 0;
  for (const part of parts) {
    const begin = Math.max(from, start);
    const end = Math.min(from + output.length, start + part.length);
    if (begin < end) {
      output.set(part.subarray(begin - start, end - start), begin - from);
    }
    start += part.length;
  }
}

async function encodeOpus(channels: readonly Float32Array[], bitrate: number) {
  const config: AudioEncoderConfig = {
    codec: 'opus',
    sampleRate: OPUS_SAMPLE_RATE,
    numberOfChannels: channels.length,
    bitrate
  };
  if (typeof AudioEncoder === 'undefined' || !(await AudioEncoder.isConfigSupported(config)).supported) {
    throw new Error('This browser can not encode Opus');
  }
  const frames = channels[0].length;
  const packets: Uint8Array[] = [];
  let delay = ENCODER_DELAY;
  let fail: (err: unknown) => void;
  const failed = new Promise<never>((_, reject) => (fail = reject));
  // Also when nothing waits for it
  failed.catch(() => {});
  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      const packet = new Uint8Array(chunk.byteLength);
      chunk.copyTo(packet);
      if (packets.length === 0) {
        delay = readEncoderDelay(metadata?.decoderConfig?.description);
      }
      packets.push(packet);
    },
    error: (err) => fail(err)
  });
  try {
    encoder.configure(config);
    const total = (getOpusPacketCount(frames, LEAD + ENCODER_DELAY) + 1) * OPUS_FRAME_SIZE;
    const padded = channels.map((channel) => {
      const { lead, tail } = getEncoderPadding(channel, LEAD, total - LEAD - frames);
      return [lead, channel, tail];
    });
    for (let at = 0; at < total; at += BLOCK_SIZE) {
      const count = Math.min(BLOCK_SIZE, total - at);
      const data = new Float32Array(count * channels.length);
      padded.forEach((parts, c) => copyPart(parts, at, data.subarray(c * count, (c + 1) * count)));
      const block = new AudioData({
        format: 'f32-planar',
        sampleRate: OPUS_SAMPLE_RATE,
        numberOfFrames: count,
        numberOfChannels: channels.length,
        timestamp: Math.round((at / OPUS_SAMPLE_RATE) * 1e6),
        data
      });
      encoder.encode(block);
      block.close();
      while (encoder.encodeQueueSize > MAX_QUEUED) {
        await Promise.race([
          failed,
          new Promise((resolve) => encoder.addEventListener('dequeue', resolve, { once: true }))
        ]);
      }
    }
    await Promise.race([failed, encoder.flush()]);
  } finally {
    if (encoder.state !== 'closed') {
      encoder.close();
    }
  }
  return { packets, preSkip: LEAD + delay };
}

/**
 * Makes the Ogg Opus file a build ships for an audio file. It is as long as the source, to the sample
 * at 48 kHz, so the cues of sound banks stay where they are.
 *
 * @param source - Contents of the audio file
 * @returns null if the source is better shipped as it is: it is an Ogg Opus file, which would only lose
 *   quality, or the copy would not be smaller
 * @throws If the file can not be decoded, or the browser has no Opus encoder
 */
export async function encodeAudio(
  source: ArrayBuffer,
  settings: AudioImportSettings
): Promise<ArrayBuffer | null> {
  const format = probeAudioFormat(source);
  if (format?.codec === 'Opus') {
    return null;
  }
  // Decoding resamples to the rate of the context, and takes the buffer over
  const buffer = await new OfflineAudioContext(1, 1, OPUS_SAMPLE_RATE).decodeAudioData(source.slice(0));
  const channels = chooseChannels(
    Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c)),
    settings.channels
  );
  const count = channels.length === 1 ? 1 : 2;
  const { packets, preSkip } = await encodeOpus(channels, getOpusBitrate(settings.quality, count));
  const file = writeOggOpus({
    packets,
    channels: count,
    preSkip,
    frames: buffer.length,
    sourceRate: format?.sampleRate || OPUS_SAMPLE_RATE
  });
  return file.byteLength < source.byteLength ? file : null;
}
