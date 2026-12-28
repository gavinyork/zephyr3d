import type { Nullable } from '@zephyr3d/base';
import type { FadeCurve } from './fader';
import type { PlaybackPosition, PlaybackSpan } from './timing';
import type { MediaVoice, StreamSource } from './stream';
import { SOUND_DECLICK, SoundHandle } from './sound';
import type { AudioSystem } from './audio_system';
import type { AudioBus } from './bus';
import type { PlayOptions } from './types';

/** Milliseconds after which a paused element stops, its gain having faded out by then */
const PAUSE_DELAY_MS = 30;
/** Seconds a start position may differ from where the element is before it seeks */
const SEEK_TOLERANCE = 0.05;
/** Speeds media elements accept */
const MIN_RATE = 1 / 16;
const MAX_RATE = 16;
const MEDIA_EVENTS = ['canplay', 'durationchange', 'waiting', 'playing', 'ended', 'error'] as const;

const errorsWarned = new Set<string>();

/**
 * A sound streamed by a media element routed into the audio graph.
 *
 * @remarks
 * The element keeps its own position, so a pause pauses it and a resume plays it on. It plays
 * only while the output runs: when the output stops, as while the page is hidden, the element
 * pauses with it, and plays on when the output runs again.
 *
 * @internal
 */
export class StreamSound extends SoundHandle {
  private readonly _path: string;
  private _source: Nullable<StreamSource> = null;
  private _media: Nullable<MediaVoice> = null;
  private _span: Nullable<PlaybackSpan> = null;
  /** Times playback went back to the start */
  private _loops = 0;
  /** Position last seen, to tell when it went back to the start */
  private _lastTime = 0;
  /** Time on the audio clock a stopping sound ends at */
  private _stopAt = Infinity;
  private _pauseTimer: Nullable<ReturnType<typeof setTimeout>> = null;
  /** Fade in to apply once the element really plays */
  private _pendingFade: Nullable<{ duration: number; curve: FadeCurve }> = null;
  private _suspendedByOutput = false;
  private _buffering = false;
  private _readyReported = false;
  /** @internal */
  constructor(system: AudioSystem, bus: AudioBus, options: PlayOptions, path: string) {
    super(system, bus, options);
    this._path = path;
  }
  get streaming() {
    return true;
  }
  get duration() {
    const d = this._span?.duration ?? 0;
    return Number.isFinite(d) ? d : 0;
  }
  /** @internal The source to stream from is found, or not */
  _setSource(source: Nullable<StreamSource>) {
    if (this._state === 'ended') {
      source?.release();
      return;
    }
    if (!source) {
      this.finish('error');
      return;
    }
    const context = this._system.context;
    const media = context ? this._system._mediaPool.acquire(context) : null;
    if (!media) {
      source.release();
      this.finish(context ? 'error' : 'unavailable');
      return;
    }
    this._source = source;
    this._media = media;
    const element = media.element;
    for (const type of MEDIA_EVENTS) {
      element.addEventListener(type, this.onMediaEvent);
    }
    element.loop = this._loop;
    setRate(element, this.rate);
    element.src = source.url;
    media.node.connect(this.ensureGain(context!));
    // The length is known once the element read the start of the file
    this._span = { duration: Infinity, loop: this._loop, loopStart: 0, loopEnd: Infinity };
    this.updateDuration();
    this._ready = true;
    this.begin();
  }
  /** @internal Plays again after the browser refused to, while the user interacts with the page */
  _retryPlay() {
    if (
      this._media &&
      !this._virtual &&
      (this._state === 'playing' || this._state === 'stopping') &&
      this._media.element.paused &&
      !this._suspendedByOutput
    ) {
      this.playElement();
    }
  }
  /** @internal */
  _outputStateChanged(running: boolean) {
    const media = this._media;
    if (!media || this._virtual || (this._state !== 'playing' && this._state !== 'stopping')) {
      return;
    }
    if (!running) {
      if (!media.element.paused) {
        media.element.pause();
        this._suspendedByOutput = true;
      }
    } else if (this._suspendedByOutput) {
      this._suspendedByOutput = false;
      this.playElement();
    }
  }
  protected get span() {
    return this._span;
  }
  protected applyRate(rate: number) {
    if (this._media) {
      setRate(this._media.element, rate);
    }
  }
  protected applyLoop(loop: boolean) {
    this._loop = loop;
    if (this._span) {
      this._span.loop = loop;
    }
    if (this._media) {
      this._media.element.loop = loop;
    }
  }
  protected startOutput(context: AudioContext, from: number, fadeIn: number, curve: FadeCurve) {
    const element = this._media!.element;
    this.clearPauseTimer();
    this._stopAt = Infinity;
    if (Math.abs(element.currentTime - from) > SEEK_TOLERANCE) {
      try {
        element.currentTime = from;
      } catch {
        // Not seekable
      }
    }
    this._lastTime = element.currentTime;
    // Playing on after being unheard counts the repeats from where it got to
    this._loops = this._cursor.loops;
    this.ensureGain(context);
    const fade = { duration: fadeIn, curve };
    if (!element.paused && !this._suspendedByOutput) {
      // Resumed before the pause stopped it: fades back in from where the gain is
      this.applyFade(fade);
    } else {
      // The element takes a moment to start, the fade in starts with it
      this._pendingFade = fade;
      this.playElement();
    }
  }
  protected haltOutput(now: number) {
    this._pendingFade = null;
    this._suspendedByOutput = false;
    if (this._gain) {
      this._track.fadeTo(this._gain.gain, now, 0, SOUND_DECLICK, 'linear');
    }
    const element = this._media!.element;
    this.clearPauseTimer();
    this._pauseTimer = setTimeout(() => {
      this._pauseTimer = null;
      element.pause();
    }, PAUSE_DELAY_MS);
  }
  protected stopOutput(now: number, duration: number) {
    this._pendingFade = null;
    // The last stop decides, as it does for decoded sounds
    this._stopAt = now + duration;
  }
  protected releaseOutput() {
    this.clearPauseTimer();
    const media = this._media;
    if (media) {
      this._media = null;
      for (const type of MEDIA_EVENTS) {
        media.element.removeEventListener(type, this.onMediaEvent);
      }
      this._system._mediaPool.release(media);
    }
    this._source?.release();
    this._source = null;
  }
  protected updateOutput(now: number) {
    if (this._state === 'stopping' && now >= this._stopAt) {
      this.finish(this._stopReason);
    }
  }
  protected positionAt(_time: number): PlaybackPosition {
    const media = this._media;
    if (!media) {
      return this._cursor;
    }
    const span = this._span!;
    const t = Math.min(media.element.currentTime, span.duration);
    // Going back by more than a frame or two can only be the element repeating
    if (span.loop && t < this._lastTime - Math.min(0.25, span.duration * 0.5)) {
      this._loops++;
    }
    this._lastTime = t;
    return { loops: this._loops, time: t };
  }
  private readonly onMediaEvent = (ev: Event) => {
    const playing = this._state === 'playing' || this._state === 'stopping';
    switch (ev.type) {
      case 'canplay':
        if (!this._readyReported) {
          this._readyReported = true;
          this.emit('ready');
        }
        break;
      case 'durationchange':
        this.updateDuration();
        break;
      case 'waiting':
        if (playing && !this._buffering) {
          this._buffering = true;
          this.emit('buffering');
        }
        break;
      case 'playing':
        if (this._pendingFade && this._state === 'playing') {
          this.applyFade(this._pendingFade);
        }
        this._pendingFade = null;
        if (this._buffering) {
          this._buffering = false;
          this.emit('ready');
        }
        break;
      case 'ended':
        if (playing) {
          this.finish(this._state === 'stopping' ? this._stopReason : 'finished');
        }
        break;
      case 'error':
        if (this._state !== 'ended') {
          this.warnError(this._media?.element.error?.message ?? 'unknown error');
          this.finish('error');
        }
        break;
    }
  };
  private playElement() {
    const element = this._media!.element;
    let request: Promise<void> | undefined;
    try {
      request = element.play();
    } catch (err) {
      this.playFailed(element, err);
      return;
    }
    request?.catch((err) => this.playFailed(element, err));
  }
  private playFailed(element: HTMLAudioElement, err: unknown) {
    if (this._media?.element !== element || (this._state !== 'playing' && this._state !== 'stopping')) {
      return;
    }
    const name = (err as Nullable<{ name?: string }>)?.name;
    if (name === 'AbortError') {
      // A pause or a new source came first
      return;
    }
    if (name === 'NotAllowedError') {
      // The browser wants the user to interact first; the next interaction plays it
      this._system._retryOnInteraction(this);
      return;
    }
    this.warnError(err instanceof Error ? err.message : String(err));
    this.finish('error');
  }
  private applyFade(fade: { duration: number; curve: FadeCurve }) {
    const context = this._system.context;
    if (context && this._gain) {
      this._track.fadeTo(
        this._gain.gain,
        context.currentTime,
        this._volume,
        Math.max(fade.duration, SOUND_DECLICK),
        fade.curve
      );
    }
  }
  private updateDuration() {
    const d = this._media?.element.duration ?? NaN;
    if (this._span && Number.isFinite(d) && d > 0) {
      this._span.duration = d;
      this._span.loopEnd = d;
    }
  }
  private clearPauseTimer() {
    if (this._pauseTimer !== null) {
      clearTimeout(this._pauseTimer);
      this._pauseTimer = null;
    }
  }
  private warnError(message: string) {
    if (!errorsWarned.has(this._path)) {
      errorsWarned.add(this._path);
      console.warn(`[zephyr3d] Cannot stream ${this._path}: ${message}`);
    }
  }
}

function setRate(element: HTMLAudioElement, pitch: number) {
  // The speed shifts the pitch as it does for decoded sounds
  const el = element as HTMLAudioElement & { webkitPreservesPitch?: boolean; mozPreservesPitch?: boolean };
  el.preservesPitch = false;
  el.webkitPreservesPitch = false;
  el.mozPreservesPitch = false;
  el.playbackRate = Math.min(Math.max(pitch, MIN_RATE), MAX_RATE);
}
