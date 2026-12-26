import type { AnimationPlayback, AnimationSet, PlayAnimationOptions } from '@zephyr3d/scene';

/** A clip playing on a channel, by its name on the model */
export interface ChannelClip {
  name: string;
  playback: AnimationPlayback;
}

/**
 * The clips a model plays one after another, each cross faded into from the one before.
 *
 * @remarks
 * Shared by everything that picks the clips, such as walking and climbing, so that one taking
 * over from another fades from whatever was playing.
 */
export class ClipChannel {
  readonly animations: AnimationSet;
  private _current: ChannelClip | null;

  constructor(animations: AnimationSet) {
    this.animations = animations;
    this._current = null;
  }
  /** The clip played last, which may have ended */
  get current() {
    return this._current;
  }
  /** Whether `name` is the clip played last, and is still playing */
  isPlaying(name: string) {
    return this._current?.name === name && this._current.playback.state === 'playing';
  }
  /** Plays a clip, cross fading into it over `fade` seconds from the one playing, if any. */
  play(name: string, options: PlayAnimationOptions, fade: number) {
    const current = this._current?.playback;
    const playback =
      current && current.state !== 'stopped'
        ? current.crossFadeTo(name, { ...options, duration: fade })
        : this.animations.play(name, options);
    this._current = { name, playback };
    return playback;
  }
  /** Stops the clip playing. */
  stop() {
    this._current?.playback.stop();
    this._current = null;
  }
}
