import type { Nullable } from '@zephyr3d/base';
import { Observable } from '@zephyr3d/base';
import type { AudioClip } from './clip';
import type { AudioBus } from './bus';
import type { FadeCurve, FadeShape } from './fader';
import { FadeTrack } from './fader';
import type {
  FadeOptions,
  PlayOptions,
  SoundEndReason,
  SoundEventMap,
  SoundMarker,
  SoundState,
  SoundWhenLocked,
  StopOptions
} from './types';
import type { PlaybackPosition, PlaybackSpan } from './timing';
import { collectPassedMarkers, wrapStartPosition } from './timing';
import type { AudioSystem } from './audio_system';

/** Seconds of the fades that keep pausing, resuming and stopping from clicking */
export const SOUND_DECLICK = 0.005;

let nextSoundId = 1;
let nextStartOrder = 1;

/**
 * A sound playing, or about to: returned by {@link AudioSystem.play} to control it.
 *
 * @remarks
 * Handles stay valid after the sound ended; their methods then do nothing. Events are reported
 * once a frame in the order they happened, so listeners added right after `play()` hear all of
 * them; see {@link SoundEventMap}.
 *
 * @public
 */
export abstract class SoundHandle extends Observable<SoundEventMap> {
  /** @internal */
  readonly _system: AudioSystem;
  /** @internal */
  readonly _priority: number;
  /** @internal Order the sound last started in, older first */
  _startOrder: number;
  /** @internal */
  protected readonly _options: Readonly<PlayOptions>;
  /** @internal */
  protected readonly _track: FadeTrack;
  /** @internal */
  protected _state: SoundState;
  /** @internal */
  protected _volume: number;
  /** @internal */
  protected _pitch: number;
  /** @internal */
  protected _loop: boolean;
  /** @internal */
  protected _gain: Nullable<GainNode>;
  /** @internal Position reported up to */
  protected _cursor: PlaybackPosition;
  /** @internal */
  protected _pausedAt: number;
  /** @internal Where to start once the output runs, when the sound waits for it after a pause */
  protected _deferredFrom: Nullable<number>;
  /** @internal */
  protected _stopReason: SoundEndReason;
  /** @internal Whether it played already, so that starting again resumes */
  protected _started: boolean;
  /** @internal Whether it can start: its clip is loaded, or its stream set up */
  protected _ready: boolean;
  private readonly _id: number;
  private readonly _bus: AudioBus;
  private readonly _ended: Promise<SoundEndReason>;
  private readonly _markers: SoundMarker[];
  private readonly _requestTime: number;
  private _resolveEnded: (reason: SoundEndReason) => void;
  private _endReason: Nullable<SoundEndReason>;
  private _reportedLoops: number;
  /** @internal */
  constructor(system: AudioSystem, bus: AudioBus, options: PlayOptions) {
    super();
    this._system = system;
    this._id = nextSoundId++;
    this._options = { ...options };
    this._bus = bus;
    this._priority = options.priority ?? 1;
    this._startOrder = 0;
    this._resolveEnded = () => {};
    this._ended = new Promise<SoundEndReason>((resolve) => {
      this._resolveEnded = resolve;
    });
    this._state = 'pending';
    this._endReason = null;
    this._volume = Math.max(0, options.volume ?? 1);
    this._pitch = sanitizePitch(options.pitch ?? 1);
    this._loop = !!options.loop;
    this._track = new FadeTrack(0);
    this._markers = [...(options.markers ?? [])].sort((a, b) => a.time - b.time);
    this._requestTime = nowSeconds();
    this._gain = null;
    this._cursor = { loops: 0, time: 0 };
    this._pausedAt = 0;
    this._deferredFrom = null;
    this._reportedLoops = 0;
    this._stopReason = 'stopped';
    this._started = false;
    this._ready = false;
  }
  /** Identifies the sound, in the order sounds were asked to play */
  get id() {
    return this._id;
  }
  /** What the sound is doing */
  get state() {
    return this._state;
  }
  /** Whether the sound is heard: playing, or fading out after being stopped */
  get playing() {
    return this._state === 'playing' || this._state === 'stopping';
  }
  /** The clip played; null until it is loaded, and for streamed sounds */
  get clip(): Nullable<AudioClip> {
    return null;
  }
  /** Whether the sound is streamed from its file instead of decoded into memory */
  abstract get streaming(): boolean;
  /** Bus the sound plays through */
  get bus() {
    return this._bus;
  }
  /** Why the sound ended, once it did: what {@link SoundHandle.ended} resolves to. */
  get endReason() {
    return this._endReason;
  }
  /** Resolves with the reason the sound ended, once it did. */
  get ended() {
    return this._ended;
  }
  /** Volume of the sound; during a fade, the volume it ends at. */
  get volume() {
    return this._volume;
  }
  /**
   * Changes the volume, at once or over time.
   * @param volume - Volume to reach, at least 0
   * @param options - How long it takes and the shape of the fade
   */
  setVolume(volume: number, options?: FadeOptions) {
    this._volume = Math.max(0, Number.isFinite(volume) ? volume : 0);
    const context = this._system.context;
    if (this._state === 'playing' && this._gain && context) {
      this._track.fadeTo(
        this._gain.gain,
        context.currentTime,
        this._volume,
        options?.duration ?? 0,
        options?.curve ?? 'linear'
      );
    }
  }
  /** Playback speed, which also shifts the pitch: 2 is an octave up. */
  get pitch() {
    return this._pitch;
  }
  set pitch(val: number) {
    const pitch = sanitizePitch(val);
    if (pitch !== this._pitch) {
      this.applyPitch(pitch);
      this._pitch = pitch;
    }
  }
  /** Whether the sound repeats. Changing it on a playing sound takes effect without a gap. */
  get loop() {
    return this._loop;
  }
  set loop(val: boolean) {
    if (!!val !== this._loop) {
      this.applyLoop(!!val);
    }
  }
  /** Seconds played into the played part of the clip; within the repeated section once it repeats. */
  get time(): number {
    if (this._state === 'paused') {
      return this._pausedAt;
    }
    if (this._state === 'pending') {
      // Where it starts once loaded and the output runs
      return this._deferredFrom ?? this.initialStartTime();
    }
    if (!this._started || !this.span) {
      return 0;
    }
    if (this._state === 'ended') {
      return this._cursor.time;
    }
    return this.positionAt(this._system.currentTime).time;
  }
  /** Length of the played part of the clip in seconds, 0 until it is known */
  abstract get duration(): number;
  /**
   * Time on the clock of {@link AudioSystem.currentTime} the sound ends at by itself, to start
   * another right after it with {@link PlayOptions.when}; NaN while it repeats, is not playing,
   * is streamed or its clip is not loaded.
   */
  get endTime() {
    return NaN;
  }
  /** Pauses the sound; {@link SoundHandle.resume} goes on from there. */
  pause() {
    if (this._state === 'pending') {
      this._pausedAt = this._deferredFrom ?? this.initialStartTime();
      this._deferredFrom = null;
      this._state = 'paused';
      this._system._undefer(this);
      this.emit('pause');
    } else if (this._state === 'playing') {
      const now = this._system.context!.currentTime;
      this.reportProgress(now);
      this._pausedAt = this._cursor.time;
      this.haltOutput(now);
      this._state = 'paused';
      this._system._releaseVoice(this);
      this.emit('pause');
    }
  }
  /** Resumes a paused sound where it was paused. */
  resume() {
    if (this._state !== 'paused') {
      return;
    }
    this._state = 'pending';
    if (this._ready) {
      // A sound paused before it ever played plays now, rather than resumes
      this.tryStart(this._pausedAt, this._started ? SOUND_DECLICK : (this._options.fadeIn ?? 0), 'linear');
    }
  }
  /**
   * Stops the sound.
   * @param options - Fade out first, then end
   */
  stop(options?: StopOptions) {
    this.stopWith('stopped', options?.fadeOut ?? 0, options?.curve ?? 'linear');
  }
  /** @internal Stops along any fade shape */
  _fadeOut(duration: number, shape: FadeShape) {
    this.stopWith('stopped', duration, shape);
  }
  /** @internal The output started running: plays if the sound waited for it */
  _outputRunning() {
    const span = this.span;
    if (this._state !== 'pending' || !this._ready || !span) {
      return;
    }
    let from: number;
    if (this._deferredFrom !== null) {
      from = this._deferredFrom;
      this._deferredFrom = null;
    } else {
      from = this.initialStartTime();
      if (this._options.syncToTimeline) {
        const raw = from + (nowSeconds() - this._requestTime) * this._pitch;
        if (!span.loop && raw >= span.duration) {
          this.finish('finished');
          return;
        }
        from = this.clampStart(raw);
      }
    }
    this.tryStart(
      from,
      this._started ? SOUND_DECLICK : (this._options.fadeIn ?? 0),
      this._options.fadeInCurve ?? 'linear'
    );
  }
  /** @internal The output stopped or started running, the sound playing or not */
  _outputStateChanged(_running: boolean) {}
  /** @internal Gives its place to a more important sound */
  _steal() {
    this.stopWith('stolen', SOUND_DECLICK, 'linear');
    // The voice is free at once, the fade out only lasts milliseconds
    this._system._releaseVoice(this);
  }
  /** @internal Ends the sound at once */
  _dispose(reason: SoundEndReason = 'disposed') {
    this.finish(reason);
  }
  /** @internal Called once a frame: reports loops and markers passed since the last frame */
  _update() {
    if (this._state === 'playing' || this._state === 'stopping') {
      const now = this._system.currentTime;
      this.updateOutput(now);
      if ((this._state === 'playing' || this._state === 'stopping') && this.span) {
        this.reportProgress(now);
      }
    }
  }
  /** @internal Whether the sound waits for the output to run instead of being dropped */
  get _wantsDeferral(): boolean {
    const policy: SoundWhenLocked = this._options.whenLocked ?? (this._loop ? 'defer' : 'drop');
    return policy === 'defer';
  }
  /** @internal The part played and how it repeats, null until known */
  protected abstract get span(): Nullable<PlaybackSpan>;
  /** @internal Where playback is at a time of the audio clock */
  protected abstract positionAt(time: number): PlaybackPosition;
  /**
   * @internal Starts the output from a position, fading in from where the gain is; `resuming`
   * when it played before
   */
  protected abstract startOutput(
    context: AudioContext,
    from: number,
    fadeIn: number,
    curve: FadeCurve,
    resuming: boolean
  ): void;
  /** @internal Stops the output for a pause, so that it can start again */
  protected abstract haltOutput(now: number): void;
  /** @internal Ends the output once the gain faded out by `now + duration` */
  protected abstract stopOutput(now: number, duration: number): void;
  /** @internal Lets go of the output as the sound ends, stopping it at once if it still plays */
  protected abstract releaseOutput(): void;
  /** @internal Changes the speed of the output, before `_pitch` takes the new value */
  protected applyPitch(_pitch: number) {}
  /** @internal Changes whether the sound repeats, setting `_loop` */
  protected applyLoop(loop: boolean) {
    this._loop = loop;
  }
  /** @internal Called once a frame while the sound plays, before progress is reported */
  protected updateOutput(_now: number) {}
  /** @internal Plays now that it can start, or stays paused if paused already */
  protected begin() {
    if (this._state === 'paused') {
      this._pausedAt = this.initialStartTime();
    } else {
      this.tryStart(
        this.initialStartTime(),
        this._options.fadeIn ?? 0,
        this._options.fadeInCurve ?? 'linear'
      );
    }
  }
  /** @internal */
  protected initialStartTime() {
    return this.span ? this.clampStart(this._options.startTime ?? 0) : 0;
  }
  /** @internal */
  protected clampStart(time: number) {
    const span = this.span!;
    return span.loop ? wrapStartPosition(span, time) : Math.min(Math.max(time, 0), span.duration);
  }
  /** @internal */
  protected tryStart(from: number, fadeIn: number, curve: FadeCurve) {
    const system = this._system;
    const context = system.context;
    if (!context || system.state === 'unavailable') {
      this.finish('unavailable');
      return;
    }
    if (system.state !== 'running') {
      // A paused sound resumed while the output does not run waits for it, whatever its policy
      if (!this._started && !this._wantsDeferral) {
        system._notifyBlocked();
        this.finish('blocked');
        return;
      }
      if (this._started) {
        this._deferredFrom = from;
      }
      system._notifyBlocked();
      system._defer(this);
      return;
    }
    if (!system._acquireVoice(this)) {
      this.finish('rejected');
      return;
    }
    const resuming = this._started;
    // Markers at the very start count as passed
    this._cursor = resuming ? { loops: this._cursor.loops, time: from } : { loops: 0, time: from - 1e-7 };
    this._started = true;
    this._state = 'playing';
    this._startOrder = nextStartOrder++;
    this.startOutput(context, from, fadeIn, curve, resuming);
    if (this._state === 'playing') {
      this.emit(resuming ? 'resume' : 'play');
    }
  }
  /** @internal */
  protected ensureGain(context: AudioContext) {
    if (!this._gain) {
      this._gain = context.createGain();
      this._track.set(this._gain.gain, context.currentTime, 0);
      this._gain.connect(this._bus._node ?? context.destination);
    }
    return this._gain;
  }
  /** @internal */
  protected stopWith(reason: SoundEndReason, fade: number, curve: FadeShape) {
    switch (this._state) {
      case 'pending':
      case 'paused':
        this.finish(reason);
        return;
      case 'playing':
      case 'stopping': {
        const now = this._system.context!.currentTime;
        const duration = fade > 0 ? fade : SOUND_DECLICK;
        if (this._state === 'playing') {
          // A sound stopped already keeps the reason it was first stopped for
          this._stopReason = reason;
        }
        if (this._gain) {
          this._track.fadeTo(this._gain.gain, now, 0, duration, curve);
        }
        this._state = 'stopping';
        this.stopOutput(now, duration);
        return;
      }
      default:
        return;
    }
  }
  /** @internal */
  protected finish(reason: SoundEndReason) {
    if (this._state === 'ended') {
      return;
    }
    if ((this._state === 'playing' || this._state === 'stopping') && this.span) {
      // Up to the end, before reporting it
      this.reportProgress(this._system.currentTime);
    }
    this._state = 'ended';
    this._endReason = reason;
    this._system._undefer(this);
    this._system._releaseVoice(this);
    this._system._forget(this);
    this.releaseOutput();
    this._gain?.disconnect();
    this._gain = null;
    this.emit('ended', reason);
    this._system._queue(() => this._resolveEnded(reason));
  }
  /** @internal */
  protected emit<K extends keyof SoundEventMap>(type: K, ...args: SoundEventMap[K]) {
    this._system._queue(() => this.dispatchEvent(type, ...args));
  }
  /** @internal */
  protected reportProgress(time: number) {
    const next = this.positionAt(time);
    if (this._markers.length > 0) {
      const passed: SoundMarker[] = [];
      collectPassedMarkers(this.span!, this._markers, this._cursor, next, passed);
      for (const m of passed) {
        this.emit('marker', m.name, m.time);
      }
    }
    if (next.loops > this._reportedLoops) {
      this._reportedLoops = next.loops;
      this.emit('loop', next.loops);
    }
    this._cursor = next;
  }
}

function sanitizePitch(pitch: number) {
  return Number.isFinite(pitch) && pitch > 0 ? Math.min(Math.max(pitch, 1 / 64), 64) : 1;
}

function nowSeconds() {
  return typeof performance !== 'undefined' ? performance.now() * 0.001 : Date.now() * 0.001;
}
