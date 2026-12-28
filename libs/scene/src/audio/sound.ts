import type { Nullable } from '@zephyr3d/base';
import { Observable } from '@zephyr3d/base';
import type { AudioClip } from './clip';
import type { AudioBus } from './bus';
import type { FadeCurve } from './fader';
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
import { advancePlayback, collectPassedMarkers, resolvePlaybackSpan, wrapStartPosition } from './timing';
import type { AudioSystem } from './audio_system';

/** Seconds of the fades that keep pausing, resuming and stopping from clicking */
export const SOUND_DECLICK = 0.005;
/** Seconds ahead a source is replaced at, so the old and the new one switch at the same sample */
const RESTART_LEAD = 0.02;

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
export class SoundHandle extends Observable<SoundEventMap> {
  /** @internal */
  readonly _system: AudioSystem;
  /** @internal */
  readonly _priority: number;
  /** @internal Order the sound last started in, older first */
  _startOrder: number;
  private readonly _id: number;
  private readonly _options: Readonly<PlayOptions>;
  private readonly _bus: AudioBus;
  private readonly _ended: Promise<SoundEndReason>;
  private readonly _track: FadeTrack;
  private readonly _markers: SoundMarker[];
  private readonly _requestTime: number;
  private _resolveEnded: (reason: SoundEndReason) => void;
  private _state: SoundState;
  private _endReason: Nullable<SoundEndReason>;
  private _clip: Nullable<AudioClip>;
  private _offset: number;
  private _span: Nullable<PlaybackSpan>;
  private _volume: number;
  private _pitch: number;
  private _loop: boolean;
  private _source: Nullable<AudioBufferSourceNode>;
  private _gain: Nullable<GainNode>;
  /** Time on the audio clock the current stretch plays from `_segmentFrom` */
  private _segmentStart: number;
  private _segmentFrom: number;
  private _segmentLoops: number;
  /** Position reported up to */
  private _cursor: PlaybackPosition;
  private _pausedAt: number;
  /** Where to start once the output runs, when the sound waits for it after a pause */
  private _deferredFrom: Nullable<number>;
  private _reportedLoops: number;
  private _stopReason: SoundEndReason;
  private _started: boolean;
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
    this._clip = null;
    this._offset = 0;
    this._span = null;
    this._volume = Math.max(0, options.volume ?? 1);
    this._pitch = sanitizePitch(options.pitch ?? 1);
    this._loop = !!options.loop;
    this._track = new FadeTrack(0);
    this._markers = [...(options.markers ?? [])].sort((a, b) => a.time - b.time);
    this._requestTime = nowSeconds();
    this._source = null;
    this._gain = null;
    this._segmentStart = 0;
    this._segmentFrom = 0;
    this._segmentLoops = 0;
    this._cursor = { loops: 0, time: 0 };
    this._pausedAt = 0;
    this._deferredFrom = null;
    this._reportedLoops = 0;
    this._stopReason = 'stopped';
    this._started = false;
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
  /** The clip played, null until it is loaded */
  get clip() {
    return this._clip;
  }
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
    if (pitch === this._pitch) {
      return;
    }
    const context = this._system.context;
    if (this._source && context && this._span) {
      const now = context.currentTime;
      this.rebase(now);
      this._source.playbackRate.setValueAtTime(pitch, now);
    }
    this._pitch = pitch;
  }
  /** Whether the sound repeats. Changing it on a playing sound takes effect without a gap. */
  get loop() {
    return this._loop;
  }
  set loop(val: boolean) {
    if (!!val === this._loop) {
      return;
    }
    const context = this._system.context;
    const replace = this._state === 'playing' && !!this._source && !!context && !!this._span;
    const at = replace ? context!.currentTime + RESTART_LEAD : 0;
    const position = replace ? this.positionAt(at) : null;
    this._loop = !!val;
    if (!this._clip) {
      return;
    }
    this.resolveSpan(this._clip);
    if (replace) {
      this.replaceSource(context!, at, position!);
    } else if (this._state === 'paused') {
      this._pausedAt = this.clampStart(this._pausedAt);
    } else if (this._deferredFrom !== null) {
      this._deferredFrom = this.clampStart(this._deferredFrom);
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
    if (!this._started || !this._span) {
      return 0;
    }
    if (this._state === 'ended') {
      return this._cursor.time;
    }
    return this.positionAt(this._system.currentTime).time;
  }
  /** Length of the played part of the clip in seconds, 0 until the clip is loaded */
  get duration() {
    return this._span?.duration ?? 0;
  }
  /**
   * Time on the clock of {@link AudioSystem.currentTime} the sound ends at by itself, to start
   * another right after it with {@link PlayOptions.when}; NaN while it repeats, is not playing or
   * its clip is not loaded.
   */
  get endTime() {
    if (this._state !== 'playing' || !this._span || this._span.loop || !this._source) {
      return NaN;
    }
    return this._segmentStart + (this._span.duration - this._segmentFrom) / this._pitch;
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
      this.rebase(now);
      this.dropSource(now, SOUND_DECLICK);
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
    if (this._clip) {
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
  /** @internal */
  _setClip(clip: Nullable<AudioClip>) {
    if (this._state === 'ended') {
      return;
    }
    if (!clip) {
      this.finish('error');
      return;
    }
    this._clip = clip;
    this.resolveSpan(clip);
    this.emit('ready');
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
  /** @internal The output started running: plays if the sound waited for it */
  _outputRunning() {
    if (this._state !== 'pending' || !this._clip || !this._span) {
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
        if (!this._span.loop && raw >= this._span.duration) {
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
  /** @internal Gives its place to a more important sound */
  _steal() {
    this.stopWith('stolen', SOUND_DECLICK, 'linear');
    // The voice is free at once, the fade out only lasts milliseconds
    this._system._releaseVoice(this);
  }
  /** @internal Ends the sound at once */
  _dispose(reason: SoundEndReason = 'disposed') {
    if (this._state === 'ended') {
      return;
    }
    const context = this._system.context;
    if (this._source && context) {
      this.dropSource(context.currentTime, 0);
    }
    this.finish(reason);
  }
  /** @internal Reports loops and markers passed since the last frame */
  _update() {
    if ((this._state === 'playing' || this._state === 'stopping') && this._span) {
      this.reportProgress(this._system.currentTime);
    }
  }
  /** @internal Whether the sound waits for the output to run instead of being dropped */
  get _wantsDeferral(): boolean {
    const policy: SoundWhenLocked = this._options.whenLocked ?? (this._loop ? 'defer' : 'drop');
    return policy === 'defer';
  }
  private initialStartTime() {
    return this._span ? this.clampStart(this._options.startTime ?? 0) : 0;
  }
  private clampStart(time: number) {
    return this._span!.loop
      ? wrapStartPosition(this._span!, time)
      : Math.min(Math.max(time, 0), this._span!.duration);
  }
  private resolveSpan(clip: AudioClip) {
    const resolved = resolvePlaybackSpan(
      clip.duration,
      this._options.offset,
      this._options.duration,
      this._loop,
      this._options.loopStart,
      this._options.loopEnd
    );
    this._offset = resolved.offset;
    this._span = resolved.span;
  }
  private tryStart(from: number, fadeIn: number, curve: FadeCurve) {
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
    this.startSource(context, from, fadeIn, curve);
    this._state = 'playing';
    this._startOrder = nextStartOrder++;
    this.emit(resuming ? 'resume' : 'play');
  }
  private ensureGain(context: AudioContext) {
    if (!this._gain) {
      this._gain = context.createGain();
      this._track.set(this._gain.gain, context.currentTime, 0);
      this._gain.connect(this._bus._node ?? context.destination);
    }
    return this._gain;
  }
  private createSource(context: AudioContext, from: number, when: number) {
    const span = this._span!;
    const source = context.createBufferSource();
    source.buffer = this._clip!.buffer;
    source.playbackRate.value = this._pitch;
    if (span.loop) {
      source.loop = true;
      source.loopStart = this._offset + span.loopStart;
      source.loopEnd = this._offset + span.loopEnd;
    }
    source.connect(this.ensureGain(context));
    if (span.loop) {
      source.start(when, this._offset + from);
    } else {
      source.start(when, this._offset + from, Math.max(span.duration - from, 0));
    }
    source.onended = () => this.sourceEnded(source);
    return source;
  }
  private startSource(context: AudioContext, from: number, fadeIn: number, curve: FadeCurve) {
    const now = context.currentTime;
    const when = Math.max(this._started ? now : (this._options.when ?? now), now);
    const gain = this.ensureGain(context);
    this._source = this.createSource(context, from, when);
    if (fadeIn > 0) {
      // From where the gain is: silent when new, fading out when resumed right after a pause
      this._track.fadeTo(gain.gain, when, this._volume, fadeIn, curve);
    } else {
      this._track.set(gain.gain, now, this._volume);
    }
    if (!this._started) {
      this._started = true;
      // Markers at the very start count as passed
      this._cursor = { loops: 0, time: from - 1e-7 };
      this._segmentLoops = 0;
    } else {
      this._cursor = { loops: this._cursor.loops, time: from };
      this._segmentLoops = this._cursor.loops;
    }
    this._segmentStart = when;
    this._segmentFrom = from;
  }
  /** Replaces the source by one playing on from the same position, switching at the same sample */
  private replaceSource(context: AudioContext, at: number, position: PlaybackPosition) {
    const old = this._source!;
    old.stop(at);
    const span = this._span!;
    const from = this.clampStart(position.time);
    if (!span.loop && from >= span.duration) {
      // Already past the end of the part: ends where it is
      this._segmentStart = at;
      this._segmentFrom = from;
      this._segmentLoops = position.loops;
      return;
    }
    this._source = this.createSource(context, from, at);
    // Positions before the switch read as the switch position, reporting nothing twice
    this._segmentStart = at;
    this._segmentFrom = from;
    this._segmentLoops = position.loops;
  }
  /** Stops the current source after a fade, without ending the sound */
  private dropSource(now: number, fade: number) {
    const source = this._source;
    if (!source) {
      return;
    }
    this._source = null;
    if (fade > 0 && this._gain) {
      this._track.fadeTo(this._gain.gain, now, 0, fade, 'linear');
    }
    try {
      source.stop(now + fade);
    } catch {
      // Stopped already
    }
  }
  private stopWith(reason: SoundEndReason, fade: number, curve: FadeCurve) {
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
        try {
          this._source?.stop(now + duration);
        } catch {
          // Stopped already
        }
        this._state = 'stopping';
        return;
      }
      default:
        return;
    }
  }
  private sourceEnded(source: AudioBufferSourceNode) {
    source.onended = null;
    source.disconnect();
    if (source !== this._source) {
      return;
    }
    this._source = null;
    this.finish(this._state === 'stopping' ? this._stopReason : 'finished');
  }
  private finish(reason: SoundEndReason) {
    if (this._state === 'ended') {
      return;
    }
    if ((this._state === 'playing' || this._state === 'stopping') && this._span) {
      // Up to the end, before reporting it
      this.reportProgress(this._system.currentTime);
    }
    this._state = 'ended';
    this._endReason = reason;
    this._system._undefer(this);
    this._system._releaseVoice(this);
    this._system._forget(this);
    this._gain?.disconnect();
    this._gain = null;
    this.emit('ended', reason);
    this._system._queue(() => this._resolveEnded(reason));
  }
  private emit<K extends keyof SoundEventMap>(type: K, ...args: SoundEventMap[K]) {
    this._system._queue(() => this.dispatchEvent(type, ...args));
  }
  private reportProgress(time: number) {
    const next = this.positionAt(time);
    if (this._markers.length > 0) {
      const passed: SoundMarker[] = [];
      collectPassedMarkers(this._span!, this._markers, this._cursor, next, passed);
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
  private positionAt(time: number): PlaybackPosition {
    const played = Math.max(0, time - this._segmentStart) * this._pitch;
    const p = advancePlayback(this._span!, this._segmentFrom, played);
    return { loops: this._segmentLoops + p.loops, time: p.time };
  }
  /** Starts a new stretch at a time, before the speed changes */
  private rebase(time: number) {
    const p = this.positionAt(time);
    this._segmentStart = Math.max(time, this._segmentStart);
    this._segmentFrom = p.time;
    this._segmentLoops = p.loops;
  }
}

function sanitizePitch(pitch: number) {
  return Number.isFinite(pitch) && pitch > 0 ? Math.min(Math.max(pitch, 1 / 64), 64) : 1;
}

function nowSeconds() {
  return typeof performance !== 'undefined' ? performance.now() * 0.001 : Date.now() * 0.001;
}
