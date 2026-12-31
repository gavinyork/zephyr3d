import type { Nullable } from '@zephyr3d/base';
import type { FadeCurve } from './fader';
import { FadeTrack } from './fader';
import type { AudioSystem } from './audio_system';

/** Seconds over which a volume set directly or a mute changes, so that it does not click */
const BUS_DECLICK = 0.02;

/**
 * A group of sounds whose volume is set together, such as music, effects or voices.
 *
 * @remarks
 * Buses form a tree under `Master`: a bus's sounds play at their own volume times that of the
 * bus and every bus above it. The audio system starts with `Master` and, under it, `Music`,
 * `SFX`, `Ambient`, `Voice` and `UI`; {@link AudioSystem.createBus} adds more.
 *
 * Volume changes and muting glide over a few milliseconds so they never click; use
 * {@link AudioBus.fadeTo} for longer fades. Volumes are kept and take effect even while there is
 * no audio output, so settings can be applied at any time.
 *
 * @public
 */
export class AudioBus {
  /** @internal */
  _node: Nullable<GainNode>;
  private readonly _system: AudioSystem;
  private readonly _name: string;
  private readonly _parent: Nullable<AudioBus>;
  private readonly _children: AudioBus[];
  private readonly _track: FadeTrack;
  private _volume: number;
  private _muted: boolean;
  /** @internal */
  constructor(system: AudioSystem, name: string, parent: Nullable<AudioBus>) {
    this._node = null;
    this._system = system;
    this._name = name;
    this._parent = parent;
    this._children = [];
    this._track = new FadeTrack(1);
    this._volume = 1;
    this._muted = false;
    parent?._children.push(this);
  }
  /** Name of the bus */
  get name() {
    return this._name;
  }
  /** The bus this one plays into, null for `Master` */
  get parent() {
    return this._parent;
  }
  /** Buses playing into this one */
  get children(): readonly AudioBus[] {
    return this._children;
  }
  /**
   * Volume of the bus, 1 for unchanged; at least 0. Setting it glides there over 20 ms.
   * During a fade, the volume the fade ends at.
   */
  get volume() {
    return this._volume;
  }
  set volume(val: number) {
    this.fadeTo(val, BUS_DECLICK);
  }
  /** {@link AudioBus.volume} in decibels: 0 unchanged, -6 about half as loud. */
  get volumeDb() {
    return this._volume > 0 ? 20 * Math.log10(this._volume) : -Infinity;
  }
  set volumeDb(val: number) {
    this.volume = val === -Infinity ? 0 : Math.pow(10, val / 20);
  }
  /** Whether the bus is silenced, keeping its volume for when it is not. */
  get muted() {
    return this._muted;
  }
  set muted(val: boolean) {
    if (!!val !== this._muted) {
      this._muted = !!val;
      this.apply(BUS_DECLICK, 'linear');
    }
  }
  /**
   * Changes the volume over time.
   * @param volume - Volume to reach, at least 0
   * @param duration - Seconds to reach it in
   * @param curve - Shape of the fade. Default `linear`.
   */
  fadeTo(volume: number, duration: number, curve: FadeCurve = 'linear') {
    this._volume = Math.max(0, Number.isFinite(volume) ? volume : 0);
    this.apply(duration, curve);
  }
  /** Volume the bus has right now, part way through a fade, muting and buses above included */
  get effectiveVolume(): number {
    const own = this._track.valueAt(this._system.currentTime);
    return own * (this._parent ? this._parent.effectiveVolume : 1);
  }
  /** Whether this bus is the given one or under it */
  isUnder(bus: AudioBus) {
    for (let b: Nullable<AudioBus> = this; b; b = b._parent) {
      if (b === bus) {
        return true;
      }
    }
    return false;
  }
  /** @internal */
  _attach(context: AudioContext) {
    if (!this._node) {
      this._node = context.createGain();
      this._track.set(this._node.gain, context.currentTime, this._muted ? 0 : this._volume);
      this._node.connect(this._parent?._node ?? context.destination);
    }
  }
  private apply(duration: number, curve: FadeCurve) {
    const target = this._muted ? 0 : this._volume;
    const context = this._system.context;
    if (this._node && context) {
      this._track.fadeTo(this._node.gain, context.currentTime, target, duration, curve);
    } else {
      this._track.set(null, 0, target);
    }
  }
}
