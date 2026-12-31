import type { Nullable } from '@zephyr3d/base';
import { castObservable } from '@zephyr3d/base';
import { GraphNode } from './graph_node';
import type { Scene } from './scene';
import { tryGetApp } from '../app/api';
import type { SoundHandle } from '../audio/sound';
import type {
  PanningModel,
  PlayOptions,
  SoundEndReason,
  SoundWhenLocked,
  StopOptions,
  VirtualizationMode
} from '../audio/types';
import type { AttenuationSettings, AttenuationShape, DirectivitySettings } from '../audio/attenuation';
import {
  hasDirectivity,
  MAX_WORLD_DISTANCE,
  maxFalloffDistance,
  resolveAttenuation,
  resolveDirectivity
} from '../audio/attenuation';
import { resolveSpatialSettings } from '../audio/spatial_voice';

/**
 * Where the sound of a {@link SoundEmitter} can be heard, for tools that draw it. Distances are in
 * meters along the axes of the node, scale left out; the sound faces the node's -Z axis.
 * @public
 */
export interface SoundEmitterRange {
  /**
   * Shape heard at full volume, or null when the sound does not fade with distance and is heard
   * as loud anywhere
   */
  shape: Nullable<AttenuationShape>;
  /**
   * Size of the shape: the radius of a sphere; half the size of a box along X, Y and Z; half the
   * length along Y and the radius of a capsule; the radius, then the angle from straight ahead and
   * the falloff angle in degrees of a cone
   */
  extents: [number, number, number];
  /** How far the tip of a cone is behind the node */
  coneOffset: number;
  /** Radius of the sphere around the tip of a cone heard at full volume in any direction */
  coneSphereRadius: number;
  /** Distance over which the sound around the tip of a cone fades out */
  coneSphereFalloff: number;
  /** Distance beyond the shape at which the sound is silent; Infinity when it never is */
  falloff: number;
  /**
   * Angles in degrees of the cones in front heard at full volume (inner) and at the outer volume
   * outside (outer), whole openings; null when the sound is as loud in all directions
   */
  directivity: Nullable<{ innerAngle: number; outerAngle: number }>;
  /** Distances within which the sound starts to lose its direction, and has none */
  nonSpatializedRadius: [start: number, end: number];
}

/**
 * Events of a {@link SoundEmitter}, forwarded from the sound it plays.
 * @public
 */
export type SoundEmitterEventMap = {
  /** The sound can be heard as soon as the output runs. */
  soundready: [sound: SoundHandle];
  /** The sound started to play. */
  soundplay: [sound: SoundHandle];
  /** The sound went back to the start of its repeated section. */
  soundloop: [sound: SoundHandle, count: number];
  /** The sound passed one of its markers. */
  soundmarker: [sound: SoundHandle, name: string, time: number];
  /** The sound is over. */
  soundended: [sound: SoundHandle, reason: SoundEndReason];
};

/**
 * A sound placed in the scene: plays an audio file or a cue of a sound bank from where the node
 * is, facing its -Z axis.
 *
 * @remarks
 * With {@link SoundEmitter.autoPlay} the sound starts once the node is in a scene that updates,
 * when the game runs (not in the editor). Only the emitters of the scene the
 * {@link AudioSystem.listener} is in are heard. The sound stops when the node leaves the scene or
 * is disposed.
 *
 * Distances are in meters, converted with the scene's `metersPerUnit`; scaling the node does not
 * scale them.
 *
 * Events of the sound are forwarded as `soundplay`, `soundended` and the like, so scripts can
 * listen on the node.
 *
 * @public
 */
export class SoundEmitter extends castObservable(GraphNode)<SoundEmitterEventMap>() {
  /** @internal */
  private _sound: string;
  /** @internal */
  private _cue: string;
  /** @internal */
  private _autoPlay: boolean;
  /** @internal */
  private _loop: boolean;
  /** @internal */
  private _volume: number;
  /** @internal */
  private _pitch: number;
  /** @internal */
  private readonly _volumeRange: [number, number];
  /** @internal */
  private readonly _pitchRange: [number, number];
  /** @internal */
  private _bus: string;
  /** @internal */
  private _fadeIn: number;
  /** @internal */
  private _startTime: number;
  /** @internal */
  private _stream: boolean;
  /** @internal */
  private _whenLocked: Nullable<SoundWhenLocked>;
  /** @internal */
  private _spatial: boolean;
  /** @internal */
  private _directional: boolean;
  /** @internal */
  private _panning: PanningModel;
  /** @internal */
  private _attenuation: AttenuationSettings;
  /** @internal */
  private _directivity: DirectivitySettings;
  /** @internal */
  private _priority: number;
  /** @internal */
  private _concurrency: string;
  /** @internal */
  private _virtualization: VirtualizationMode;
  /** @internal */
  private _doppler: number;
  /** @internal */
  private _dopplerSmoothing: number;
  /** @internal */
  private _handle: Nullable<SoundHandle>;
  /** @internal Random factors of the sound playing */
  private _volumeFactor: number;
  /** @internal */
  private _pitchFactor: number;
  /** @internal */
  private _autoPlayPending: boolean;
  /**
   * Creates a sound emitter
   * @param scene - The scene the emitter belongs to
   */
  constructor(scene: Scene) {
    super(scene);
    this._sound = '';
    this._cue = '';
    this._autoPlay = true;
    this._loop = false;
    this._volume = 1;
    this._pitch = 1;
    this._volumeRange = [1, 1];
    this._pitchRange = [1, 1];
    this._bus = 'SFX';
    this._fadeIn = 0;
    this._startTime = 0;
    this._stream = false;
    this._whenLocked = null;
    this._spatial = true;
    this._directional = false;
    this._panning = 'equalpower';
    this._attenuation = {};
    this._directivity = {};
    this._priority = 1;
    this._concurrency = '';
    this._virtualization = 'restart';
    this._doppler = 0;
    this._dopplerSmoothing = 5;
    this._handle = null;
    this._volumeFactor = 1;
    this._pitchFactor = 1;
    // The base constructor attached the node to the scene already, before these fields were set:
    // the first update plays it as if attached now
    this._autoPlayPending = this.attached;
    if (this.attached) {
      this.scene!.queueUpdateNode(this);
    }
  }
  /**
   * VFS path of the audio file or sound bank (`.zsnd`) played. Changing it while playing plays the
   * new one.
   */
  get sound() {
    return this._sound;
  }
  set sound(val: string) {
    val = val ?? '';
    if (val !== this._sound) {
      this._sound = val;
      this.preloadSound();
      this.restartIfPlaying();
      if (this._autoPlayPending && this.attached) {
        // Given its sound after it was attached, as when loaded: plays on the next update
        this.scene!.queueUpdateNode(this);
      }
    }
  }
  /** Name of the cue played when the sound is a sound bank. */
  get cue() {
    return this._cue;
  }
  set cue(val: string) {
    val = val ?? '';
    if (val !== this._cue) {
      this._cue = val;
      this.restartIfPlaying();
    }
  }
  /** Whether the sound starts by itself once the node is in a scene, when the game runs. Default true. */
  get autoPlay() {
    return this._autoPlay;
  }
  set autoPlay(val: boolean) {
    this._autoPlay = !!val;
  }
  /** Whether the sound repeats. Default false. */
  get loop() {
    return this._loop;
  }
  set loop(val: boolean) {
    this._loop = !!val;
    if (this._handle) {
      this._handle.loop = this._loop;
    }
  }
  /** Volume, 1 for as recorded. Default 1. */
  get volume() {
    return this._volume;
  }
  set volume(val: number) {
    this._volume = Math.max(0, Number.isFinite(val) ? val : 0);
    this._handle?.setVolume(this._volume * this._volumeFactor);
  }
  /** Playback speed, which also shifts the pitch. Default 1. */
  get pitch() {
    return this._pitch;
  }
  set pitch(val: number) {
    this._pitch = Number.isFinite(val) && val > 0 ? val : 1;
    if (this._handle) {
      this._handle.pitch = this._pitch * this._pitchFactor;
    }
  }
  /**
   * Smallest and largest factor of the volume picked at random each time the sound plays, for
   * repeated sounds not to sound all the same. Default 1, 1.
   */
  get volumeRange(): readonly [number, number] {
    return this._volumeRange;
  }
  set volumeRange(val: readonly [number, number]) {
    this._volumeRange[0] = Math.max(0, val[0]);
    this._volumeRange[1] = Math.max(this._volumeRange[0], val[1]);
  }
  /** Smallest and largest factor of the pitch picked at random each time the sound plays. Default 1, 1. */
  get pitchRange(): readonly [number, number] {
    return this._pitchRange;
  }
  set pitchRange(val: readonly [number, number]) {
    this._pitchRange[0] = Math.max(1 / 64, val[0]);
    this._pitchRange[1] = Math.max(this._pitchRange[0], val[1]);
  }
  /** Name of the bus the sound plays through. Default `SFX`. */
  get bus() {
    return this._bus;
  }
  set bus(val: string) {
    this._bus = val || 'SFX';
  }
  /** Seconds the sound fades in over when it starts. Default 0. */
  get fadeIn() {
    return this._fadeIn;
  }
  set fadeIn(val: number) {
    this._fadeIn = Math.max(0, val) || 0;
  }
  /** Seconds into the sound it starts at. Default 0. */
  get startTime() {
    return this._startTime;
  }
  set startTime(val: number) {
    this._startTime = Math.max(0, val) || 0;
  }
  /**
   * Whether the sound is streamed from its file as it plays instead of decoded first, for long
   * sounds; see {@link PlayOptions.stream}. Default false.
   */
  get stream() {
    return this._stream;
  }
  set stream(val: boolean) {
    this._stream = !!val;
  }
  /**
   * What the sound does if it is to start before the user interacted with the page; null for the
   * default of {@link PlayOptions.whenLocked}. Default null.
   */
  get whenLocked() {
    return this._whenLocked;
  }
  set whenLocked(val: Nullable<SoundWhenLocked>) {
    this._whenLocked = val ?? null;
  }
  /**
   * Whether the sound comes from where the node is and fades out with distance; false plays it the
   * same everywhere, as for music. Default true.
   */
  get spatial() {
    return this._spatial;
  }
  set spatial(val: boolean) {
    this._spatial = !!val;
    this.restartIfPlaying();
  }
  /** How the sound is placed left or right. Default `equalpower`. */
  get panning() {
    return this._panning;
  }
  set panning(val: PanningModel) {
    this._panning = val === 'hrtf' ? 'hrtf' : 'equalpower';
    this.updateSpatial();
  }
  /**
   * How the sound fades out with distance. The object is copied; to change a setting, set the
   * property again or use {@link SoundEmitter.setAttenuation}.
   */
  get attenuation(): Readonly<AttenuationSettings> {
    return this._attenuation;
  }
  set attenuation(val: AttenuationSettings) {
    this._attenuation = { ...val };
    this.updateSpatial();
  }
  /**
   * Changes some of the attenuation settings.
   * @param settings - The settings to change
   */
  setAttenuation(settings: AttenuationSettings) {
    this._attenuation = { ...this._attenuation, ...settings };
    this.updateSpatial();
  }
  /** Whether the sound is louder in front of the node, following {@link SoundEmitter.directivity}. Default false. */
  get directional() {
    return this._directional;
  }
  set directional(val: boolean) {
    this._directional = !!val;
    this.updateSpatial();
  }
  /** How the sound is louder in front of the node, when directional. The object is copied. */
  get directivity(): Readonly<DirectivitySettings> {
    return this._directivity;
  }
  set directivity(val: DirectivitySettings) {
    this._directivity = { ...val };
    this.updateSpatial();
  }
  /**
   * Changes some of the directivity settings.
   * @param settings - The settings to change
   */
  setDirectivity(settings: DirectivitySettings) {
    this._directivity = { ...this._directivity, ...settings };
    this.updateSpatial();
  }
  /** Importance when too many sounds play. Default 1. */
  get priority() {
    return this._priority;
  }
  set priority(val: number) {
    this._priority = Number.isFinite(val) ? val : 1;
  }
  /** Name of the concurrency group the sound counts in, empty for none. */
  get concurrency() {
    return this._concurrency;
  }
  set concurrency(val: string) {
    this._concurrency = val ?? '';
  }
  /** What a repeating sound does while too far away to be heard. Default `restart`. */
  get virtualization() {
    return this._virtualization;
  }
  set virtualization(val: VirtualizationMode) {
    this._virtualization = val;
    this.updateSpatial();
  }
  /** How much the pitch bends as the sound and the listener move; 0 for not at all. Default 0. */
  get doppler() {
    return this._doppler;
  }
  set doppler(val: number) {
    this._doppler = Math.max(0, val) || 0;
    this.updateSpatial();
  }
  /** How quickly the Doppler pitch follows changes of speed; 0 at once. Default 5. */
  get dopplerSmoothing() {
    return this._dopplerSmoothing;
  }
  set dopplerSmoothing(val: number) {
    this._dopplerSmoothing = Math.max(0, val) || 0;
    this.updateSpatial();
  }
  /**
   * Where the sound can be heard, with all its settings filled in.
   * @returns The range, or null when the sound is not {@link SoundEmitter.spatial} and is heard the
   *   same everywhere
   */
  getAudibleRange(): Nullable<SoundEmitterRange> {
    if (!this._spatial) {
      return null;
    }
    const a = resolveAttenuation(this._attenuation);
    const d = resolveDirectivity(this._directivity);
    const falloff = maxFalloffDistance(a);
    return {
      shape: a.enabled ? a.shape : null,
      extents: [...a.extents],
      coneOffset: a.coneOffset,
      coneSphereRadius: a.coneSphereRadius,
      coneSphereFalloff: a.coneSphereFalloff,
      falloff: falloff >= MAX_WORLD_DISTANCE ? Infinity : falloff,
      directivity:
        this._directional && hasDirectivity(d)
          ? { innerAngle: d.innerAngle, outerAngle: d.outerAngle }
          : null,
      nonSpatializedRadius: [a.nonSpatializedRadiusStart, a.nonSpatializedRadiusEnd]
    };
  }
  /** The sound playing, paused or about to play; null when none */
  get currentSound(): Nullable<SoundHandle> {
    return this._handle;
  }
  /** Whether the sound is playing */
  get playing() {
    return !!this._handle?.playing;
  }
  /**
   * Plays the sound, stopping the one playing first.
   * @returns The sound, or null when there is none to play, the node is not in a scene or there is
   *   no application running
   */
  play(): Nullable<SoundHandle> {
    this.stop();
    const audio = audioSystem();
    if (!this._sound || !this.attached || !audio) {
      return null;
    }
    this._volumeFactor = randomIn(this._volumeRange);
    this._pitchFactor = randomIn(this._pitchRange);
    const handle = audio.play(this._sound, this.playOptions());
    this._handle = handle;
    handle.on('ready', () => this.dispatchEvent('soundready', handle));
    handle.on('play', () => this.dispatchEvent('soundplay', handle));
    handle.on('loop', (count) => this.dispatchEvent('soundloop', handle, count));
    handle.on('marker', (name, time) => this.dispatchEvent('soundmarker', handle, name, time));
    handle.on('ended', (reason) => {
      if (this._handle === handle) {
        this._handle = null;
      }
      this.dispatchEvent('soundended', handle, reason);
    });
    return handle;
  }
  /**
   * Stops the sound.
   * @param options - Fade out first
   */
  stop(options?: StopOptions) {
    // Played or stopped by hand: no longer starts by itself
    this._autoPlayPending = false;
    const handle = this._handle;
    if (handle) {
      this._handle = null;
      handle.stop(options);
    }
  }
  /** Pauses the sound. */
  pause() {
    this._handle?.pause();
  }
  /** Resumes the sound paused. */
  resume() {
    this._handle?.resume();
  }
  /**
   * {@inheritDoc SceneNode.update}
   * @override
   */
  update(frameId: number, elapsedInSeconds: number, deltaInSeconds: number) {
    super.update(frameId, elapsedInSeconds, deltaInSeconds);
    // Waits for a sound to play, which may be set after the node is attached
    if (this._autoPlayPending && this.attached && this._sound) {
      this._autoPlayPending = false;
      if (this._autoPlay && !this._handle && isRuntime()) {
        this.play();
      }
    }
  }
  /** @internal */
  protected _onAttached() {
    super._onAttached();
    // Played on the first update, once the properties of a loaded node are all set
    this._autoPlayPending = true;
    this.preloadSound();
  }
  /** @internal */
  protected _onDetached() {
    super._onDetached();
    this._autoPlayPending = false;
    const handle = this._handle;
    if (handle) {
      this._handle = null;
      handle._dispose('disposed');
    }
  }
  /** @internal */
  protected onDispose() {
    const handle = this._handle;
    if (handle) {
      this._handle = null;
      handle._dispose('disposed');
    }
    super.onDispose();
  }
  /** @internal Options the sound plays with */
  private playOptions(): PlayOptions {
    const options: PlayOptions = {
      volume: this._volume * this._volumeFactor,
      pitch: this._pitch * this._pitchFactor,
      loop: this._loop,
      bus: this._bus,
      fadeIn: this._fadeIn,
      startTime: this._startTime,
      stream: this._stream,
      priority: this._priority
    };
    if (this._cue) {
      options.cue = this._cue;
    }
    if (this._whenLocked) {
      options.whenLocked = this._whenLocked;
    }
    if (this._concurrency) {
      options.concurrency = this._concurrency;
    }
    if (this._spatial) {
      Object.assign(options, this.spatialOptions());
      options.attachTo = this;
    }
    return options;
  }
  /** @internal */
  private spatialOptions(): PlayOptions {
    return {
      attenuation: this._attenuation,
      directivity: this._directional ? this._directivity : undefined,
      panning: this._panning,
      doppler: this._doppler,
      dopplerSmoothing: this._dopplerSmoothing,
      virtualization: this._virtualization
    };
  }
  /** @internal The sound playing takes the new 3D settings */
  private updateSpatial() {
    const spatial = this._handle?._spatial;
    if (spatial) {
      spatial.settings = resolveSpatialSettings(this.spatialOptions());
    }
  }
  /** @internal */
  private restartIfPlaying() {
    if (this._handle && this._handle.state !== 'ended') {
      this.play();
    }
  }
  /** @internal Loads the sound ahead, so it starts at once */
  private preloadSound() {
    const app = tryGetApp();
    if (!this._sound || this._stream || !this.attached || !app) {
      return;
    }
    if (app.editorMode === 'editor') {
      // Nothing plays by itself in the editor, which still lists what the scene loads when it
      // runs, for builds to load it ahead
      app.engine.resourceManager.assetManager._recordRequest('audio', this._sound);
      return;
    }
    void app.engine.audio.preload([this._sound]);
  }
}

/** The audio system, null without an application, as for a scene loaded only for its data */
function audioSystem() {
  return tryGetApp()?.engine?.audio ?? null;
}

/** Whether the game runs: not in the editor, and an application exists */
function isRuntime() {
  const app = tryGetApp();
  return !!app && app.editorMode !== 'editor';
}

function randomIn(range: readonly [number, number]) {
  return range[0] + Math.random() * (range[1] - range[0]);
}
