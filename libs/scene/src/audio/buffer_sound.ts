import type { Nullable } from '@zephyr3d/base';
import type { AudioClip } from './clip';
import type { FadeCurve } from './fader';
import type { PlaybackPosition, PlaybackSpan } from './timing';
import { advancePlayback, resolvePlaybackSpan } from './timing';
import { SOUND_DECLICK, SoundHandle } from './sound';

/** Seconds ahead a source is replaced at, so the old and the new one switch at the same sample */
const RESTART_LEAD = 0.02;

/**
 * A sound decoded into memory, played by buffer sources: sample exact starts, parts and repeats.
 * @internal
 */
export class BufferSound extends SoundHandle {
  private _clip: Nullable<AudioClip> = null;
  private _offset = 0;
  private _span: Nullable<PlaybackSpan> = null;
  private _source: Nullable<AudioBufferSourceNode> = null;
  /** Time on the audio clock the current stretch plays from `_segmentFrom` */
  private _segmentStart = 0;
  private _segmentFrom = 0;
  private _segmentLoops = 0;
  get clip() {
    return this._clip;
  }
  get streaming() {
    return false;
  }
  get duration() {
    return this._span?.duration ?? 0;
  }
  get endTime() {
    if (this._state !== 'playing' || !this._span || this._span.loop || !this._source) {
      return NaN;
    }
    return this._segmentStart + (this._span.duration - this._segmentFrom) / this._pitch;
  }
  /** @internal The clip is loaded, or failed to load */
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
    this._ready = true;
    this.emit('ready');
    this.begin();
  }
  protected get span() {
    return this._span;
  }
  protected applyPitch(pitch: number) {
    const context = this._system.context;
    if (this._source && context && this._span) {
      const now = context.currentTime;
      this.rebase(now);
      this._source.playbackRate.setValueAtTime(pitch, now);
    }
  }
  protected applyLoop(loop: boolean) {
    const context = this._system.context;
    const replace = this._state === 'playing' && !!this._source && !!context && !!this._span;
    const at = replace ? context!.currentTime + RESTART_LEAD : 0;
    // Where it will be at the switch, as it repeats now
    const position = replace ? this.positionAt(at) : null;
    this._loop = loop;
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
  protected startOutput(
    context: AudioContext,
    from: number,
    fadeIn: number,
    curve: FadeCurve,
    resuming: boolean
  ) {
    const now = context.currentTime;
    const when = Math.max(resuming ? now : (this._options.when ?? now), now);
    const gain = this.ensureGain(context);
    this._source = this.createSource(context, from, when);
    if (fadeIn > 0) {
      // From where the gain is: silent when new, fading out when resumed right after a pause
      this._track.fadeTo(gain.gain, when, this._volume, fadeIn, curve);
    } else {
      this._track.set(gain.gain, now, this._volume);
    }
    this._segmentStart = when;
    this._segmentFrom = from;
    this._segmentLoops = this._cursor.loops;
  }
  protected haltOutput(now: number) {
    this.rebase(now);
    this.dropSource(now, SOUND_DECLICK);
  }
  protected stopOutput(now: number, duration: number) {
    try {
      this._source?.stop(now + duration);
    } catch {
      // Stopped already
    }
  }
  protected releaseOutput() {
    const source = this._source;
    if (source) {
      this._source = null;
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Stopped already
      }
      source.disconnect();
    }
  }
  protected positionAt(time: number): PlaybackPosition {
    const played = Math.max(0, time - this._segmentStart) * this._pitch;
    const p = advancePlayback(this._span!, this._segmentFrom, played);
    return { loops: this._segmentLoops + p.loops, time: p.time };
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
  /** Starts a new stretch at a time, before the speed changes */
  private rebase(time: number) {
    const p = this.positionAt(time);
    this._segmentStart = Math.max(time, this._segmentStart);
    this._segmentFrom = p.time;
    this._segmentLoops = p.loops;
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
  /** Replaces the source by one playing on from the same position, switching at the same sample */
  private replaceSource(context: AudioContext, at: number, position: PlaybackPosition) {
    const old = this._source!;
    old.stop(at);
    const span = this._span!;
    const from = this.clampStart(position.time);
    // Positions before the switch read as the switch position, reporting nothing twice
    this._segmentStart = at;
    this._segmentFrom = from;
    this._segmentLoops = position.loops;
    if (!span.loop && from >= span.duration) {
      // Already past the end of the part: ends where it is, as the old source stops
      return;
    }
    this._source = this.createSource(context, from, at);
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
  private sourceEnded(source: AudioBufferSourceNode) {
    source.onended = null;
    source.disconnect();
    if (source !== this._source) {
      return;
    }
    this._source = null;
    this.finish(this._state === 'stopping' ? this._stopReason : 'finished');
  }
}
