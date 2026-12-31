/**
 * A sound decoded into memory, ready to play at once.
 *
 * @remarks
 * Loaded with {@link AudioSystem.loadClip}, which caches it by path, or made from decoded data
 * with {@link AudioSystem.decode} and {@link AudioSystem.createClip}. It holds the samples
 * uncompressed, 32-bit float at the rate of the audio output: about 0.37 MB a second for stereo
 * at 48 kHz, so long music is better streamed.
 *
 * Any number of sounds can play from one clip at the same time, each from any part of it.
 *
 * @public
 */
export class AudioClip {
  private readonly _buffer: AudioBuffer;
  private readonly _name: string;
  /**
   * @param buffer - The decoded samples
   * @param name - Where the clip came from, for messages; the path it was loaded from
   */
  constructor(buffer: AudioBuffer, name = '') {
    this._buffer = buffer;
    this._name = name;
  }
  /** The decoded samples */
  get buffer() {
    return this._buffer;
  }
  /** Where the clip came from: the path it was loaded from, or the name it was given */
  get name() {
    return this._name;
  }
  /** Length in seconds */
  get duration() {
    return this._buffer.duration;
  }
  /** Number of channels */
  get numberOfChannels() {
    return this._buffer.numberOfChannels;
  }
  /** Samples per second, which is the rate of the audio output it was decoded for */
  get sampleRate() {
    return this._buffer.sampleRate;
  }
  /** Bytes of memory the samples take */
  get byteSize() {
    return this._buffer.length * this._buffer.numberOfChannels * 4;
  }
}
