import type { Nullable } from '@zephyr3d/base';
import { Observable } from '@zephyr3d/base';
import type { AudioClip } from './clip';
import type { FadeCurve } from './fader';
import type { AudioBus } from './bus';
import type { SoundHandle } from './sound';
import type { SoundMarker, SoundWhenLocked, StopOptions } from './types';
import type { AudioSystem } from './audio_system';

/**
 * How a track plays, for {@link MusicPlayer.play}.
 * @public
 */
export interface MusicPlayOptions {
  /** Seconds the playing track fades out over while the new one fades in. Default 1. */
  crossfade?: number;
  /**
   * Shape of the crossfade. With `sin` the two tracks crossfade at equal power, keeping the
   * loudness steady; the other curves suit two versions of the same music. Default `sin`.
   */
  crossfadeCurve?: FadeCurve;
  /** Seconds to fade in over when no track was playing. Default 0. */
  fadeIn?: number;
  /** Shape of that fade in. Default `linear`. */
  fadeInCurve?: FadeCurve;
  /** Whether the track repeats. Default true. */
  loop?: boolean;
  /**
   * Start of the repeated section in seconds, what comes before playing once as an intro; see
   * {@link PlayOptions.loopStart}. Only decoded tracks have one: a track given one is decoded.
   */
  loopStart?: number;
  /** End of the repeated section in seconds; as {@link MusicPlayOptions.loopStart}. */
  loopEnd?: number;
  /**
   * Stream the file instead of decoding it whole, see {@link PlayOptions.stream}. Decode tracks
   * that must repeat without any gap. Default true.
   */
  stream?: boolean;
  /** Volume, 1 for as recorded. Default 1. */
  volume?: number;
  /** Playback speed, which also shifts the pitch. Default 1. */
  pitch?: number;
  /** Where to start in seconds. Default 0. */
  startTime?: number;
  /** What to do if the output is not running yet. Default `defer`: play once it runs. */
  whenLocked?: SoundWhenLocked;
  /** See {@link PlayOptions.syncToTimeline}. Default false. */
  syncToTimeline?: boolean;
  /** Points in time to report with {@link SoundEventMap.marker}. */
  markers?: SoundMarker[];
  /** Importance when too many sounds play. Default 100, above sound effects. */
  priority?: number;
  /** Bus to play through. Default `Music`. */
  bus?: string | AudioBus;
}

/**
 * Events of the {@link MusicPlayer}.
 * @public
 */
export type MusicPlayerEventMap = {
  /** A track became the one playing: it started, and the one before finished fading out. */
  trackchange: [track: SoundHandle];
};

/**
 * Plays music one track at a time, crossfading from one to the next, reachable as
 * {@link AudioSystem.music}.
 *
 * @remarks
 * Tracks stream by default, so long music takes little memory, and repeat. They play through
 * the `Music` bus; set its volume for the music volume of a game.
 *
 * @example
 * ```ts
 * const music = getEngine().audio.music;
 * music.play('/assets/music/menu.ogg');
 * // Later, crossfading over two seconds
 * music.play('/assets/music/battle.ogg', { crossfade: 2 });
 * ```
 *
 * @public
 */
export class MusicPlayer extends Observable<MusicPlayerEventMap> {
  private readonly _system: AudioSystem;
  private _current: Nullable<SoundHandle>;
  private _source: Nullable<AudioClip | string>;
  /** @internal */
  constructor(system: AudioSystem) {
    super();
    this._system = system;
    this._current = null;
    this._source = null;
  }
  /** The track playing or about to, null if none */
  get current(): Nullable<SoundHandle> {
    return this._current && this._current.state !== 'ended' && this._current.state !== 'stopping'
      ? this._current
      : null;
  }
  /**
   * Plays a track, crossfading from the one playing. Asking for the track already playing
   * leaves it playing.
   *
   * @param source - VFS path of an audio file, or a clip
   * @param options - How it plays
   * @returns The track
   */
  play(source: AudioClip | string, options?: MusicPlayOptions): SoundHandle {
    const o = options ?? {};
    const previous = this.current;
    if (previous && this._source === source) {
      if (previous.state === 'paused') {
        previous.resume();
      }
      return previous;
    }
    const crossfade = Math.max(0, o.crossfade ?? 1);
    const curve = o.crossfadeCurve ?? 'sin';
    const crossfading = !!previous?.playing && crossfade > 0;
    if (previous) {
      // At equal power the gains are the sine and the cosine of the same angle
      previous._fadeOut(crossfading ? crossfade : 0, curve === 'sin' ? 'cos' : curve);
    }
    const track = this._system.play(source, {
      bus: o.bus ?? 'Music',
      loop: o.loop ?? true,
      loopStart: o.loopStart,
      loopEnd: o.loopEnd,
      stream: o.stream ?? (o.loopStart === undefined && o.loopEnd === undefined),
      volume: o.volume,
      pitch: o.pitch,
      startTime: o.startTime,
      whenLocked: o.whenLocked ?? 'defer',
      syncToTimeline: o.syncToTimeline,
      markers: o.markers,
      priority: o.priority ?? 100,
      fadeIn: crossfading ? crossfade : (o.fadeIn ?? 0),
      fadeInCurve: crossfading ? curve : (o.fadeInCurve ?? 'linear')
    });
    this._current = track;
    this._source = source;
    let started = false;
    let previousDone = !crossfading;
    const report = () => {
      if (started && previousDone && this._current === track && track.playing) {
        this.dispatchEvent('trackchange', track);
      }
    };
    track.once('play', () => {
      started = true;
      report();
    });
    if (crossfading) {
      previous!.once('ended', () => {
        previousDone = true;
        report();
      });
    }
    return track;
  }
  /**
   * Stops the music.
   * @param options - Fade out first
   */
  stop(options?: StopOptions) {
    this.current?.stop(options);
    this._current = null;
    this._source = null;
  }
  /** Pauses the music, for {@link MusicPlayer.resume} to play it on. */
  pause() {
    this.current?.pause();
  }
  /** Plays paused music on. */
  resume() {
    this.current?.resume();
  }
}
