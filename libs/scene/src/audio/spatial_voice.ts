import type { Nullable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '../scene/scene_node';
import type { ResolvedAttenuation, ResolvedDirectivity, SpatialPose } from './attenuation';
import {
  MAX_FILTER_FREQUENCY,
  MAX_WORLD_DISTANCE,
  airAbsorptionFrequency,
  evaluateAttenuation,
  evaluateDirectivity,
  hasDirectivity,
  maxAudibleDistance,
  nonSpatializedAmount,
  resolveAttenuation,
  resolveDirectivity
} from './attenuation';
import { createPose, directionInPose, dopplerPitchScale, interpTo, poseFromMatrix } from './spatial';
import type { AudioListener } from './listener';
import type { PanningModel, PlayOptions, VirtualizationMode } from './types';

/** Seconds parameters take to follow the values of each frame */
const PARAM_SMOOTHING = 0.015;
/** Speed in meters per second above which a sound counts as having jumped */
const TELEPORT_SPEED = 300;
/** Seconds between checks whether a sound out of range came back, near and far beyond its range */
const VIRTUAL_CHECK_MIN = 0.1;
const VIRTUAL_CHECK_MAX = 3;
/** Meters beyond its range over which the checks of a sound get rarer */
const VIRTUAL_CHECK_DISTANCE = 150;

/**
 * Settings of a 3D sound with all of them filled in.
 * @internal
 */
export interface SpatialSettings {
  attenuation: ResolvedAttenuation;
  directivity: ResolvedDirectivity;
  spatialize: boolean;
  panning: PanningModel;
  doppler: number;
  dopplerSmoothing: number;
  virtualization: VirtualizationMode;
  /** Distance beyond which it cannot be heard, meters */
  maxDistance: number;
}

/** @internal */
export function resolveSpatialSettings(options: PlayOptions): SpatialSettings {
  const attenuation = resolveAttenuation(options.attenuation);
  return {
    attenuation,
    directivity: resolveDirectivity(options.directivity),
    spatialize: options.spatialize ?? true,
    panning: options.panning ?? 'equalpower',
    doppler: Math.max(0, options.doppler ?? 0) || 0,
    dopplerSmoothing: Math.max(0, options.dopplerSmoothing ?? 5) || 0,
    virtualization: options.virtualization ?? 'restart',
    maxDistance: maxAudibleDistance(attenuation)
  };
}

type ParamState = { param: AudioParam; value: number };

/**
 * Where a 3D sound is and how it is heard: works out its volume, filtering, direction and pitch
 * from the listener each frame, and drives the nodes doing it.
 *
 * @remarks
 * The nodes come after the gain of the sound: an optional low-pass filter, then a gain for
 * distance and direction feeding a panner, and a gain feeding the bus directly for the part of the
 * sound that lost its direction. The panner only places the sound left or right, ahead or behind:
 * its own distance and cone models are off, the volume is worked out here.
 *
 * @internal
 */
export class SpatialVoice {
  /** Position and axes this frame, meters */
  readonly pose: SpatialPose;
  /** Volume from distance and direction this frame */
  gain: number;
  /** Cutoff of the filter this frame */
  frequency: number;
  /** How much of the sound lost its direction */
  omni: number;
  /** Direction from the listener, in its axes */
  readonly direction: Vector3;
  /** Pitch factor of the Doppler effect */
  dopplerScale: number;
  /** Squared distance to where the listener hears from, meters */
  distanceSq: number;
  private _settings: SpatialSettings;
  private _node: Nullable<SceneNode>;
  private readonly _point: Vector3;
  private readonly _previous: Vector3;
  private readonly _velocity: Vector3;
  private _hasPrevious: boolean;
  private _dopplerReady: boolean;
  private _sameScene: boolean;
  private _context: Nullable<AudioContext>;
  private _from: Nullable<AudioNode>;
  private _dest: Nullable<AudioNode>;
  private _nodes: AudioNode[];
  private _params: ParamState[];
  private _panGain: Nullable<ParamState>;
  private _omniGain: Nullable<ParamState>;
  private _filter: Nullable<ParamState>;
  private _panner: Nullable<[ParamState, ParamState, ParamState]>;
  private _fresh: boolean;
  private readonly _directivity: { gain: number; frequency: number };
  constructor(settings: SpatialSettings, node: Nullable<SceneNode>, position: Nullable<Vector3>) {
    this.pose = createPose();
    this.gain = 1;
    this.frequency = MAX_FILTER_FREQUENCY;
    this.omni = 0;
    this.direction = new Vector3(0, 0, -1);
    this.dopplerScale = 1;
    this.distanceSq = 0;
    this._settings = settings;
    this._node = node;
    this._point = position ? position.clone() : new Vector3(0, 0, 0);
    this._previous = new Vector3(0, 0, 0);
    this._velocity = new Vector3(0, 0, 0);
    this._hasPrevious = false;
    this._dopplerReady = false;
    this._sameScene = true;
    this._context = null;
    this._from = null;
    this._dest = null;
    this._nodes = [];
    this._params = [];
    this._panGain = null;
    this._omniGain = null;
    this._filter = null;
    this._panner = null;
    this._fresh = true;
    this._directivity = { gain: 1, frequency: MAX_FILTER_FREQUENCY };
  }
  get settings() {
    return this._settings;
  }
  /** Changes the settings; the nodes are rebuilt if they need to be */
  set settings(val: SpatialSettings) {
    const rebuild = this.topology(val) !== this.topology(this._settings);
    this._settings = val;
    if (rebuild && this._context && this._from && this._dest) {
      const [context, from, dest] = [this._context, this._from, this._dest];
      this.disconnect();
      this.connect(context, from, dest);
    }
  }
  /** Node the sound follows, null for a sound at a fixed position */
  get node() {
    return this._node;
  }
  /** Scene the sound is in, null for a sound at a fixed position, which every scene hears */
  get scene() {
    return this._node?.scene ?? null;
  }
  /** Position of a sound not following a node, world units */
  get point(): Vector3 {
    return this._point;
  }
  set point(val: Vector3) {
    this._point.set(val);
  }
  /** Whether a looping sound stops while out of range, to play on once back */
  get virtualizesOutOfRange() {
    const mode = this._settings.virtualization;
    return mode === 'restart' || mode === 'seekRestart';
  }
  /**
   * Works out where the sound is and how it is heard this frame.
   * @param listener - The listener, updated for the frame
   * @param dt - Seconds since the last frame; 0 to place the sound without measuring its speed
   * @returns false if the node it follows was disposed
   */
  evaluate(listener: AudioListener, dt: number) {
    const node = this._node;
    if (node?.disposed) {
      return false;
    }
    const mpu = listener._scale;
    const p = this.pose.position;
    if (node) {
      // Placed and turned like the node, its scale ignored
      poseFromMatrix(this.pose, node.worldMatrix, mpu);
    } else {
      p.setXYZ(this._point.x * mpu, this._point.y * mpu, this._point.z * mpu);
    }
    if (!this._hasPrevious) {
      this._velocity.setXYZ(0, 0, 0);
      this._previous.set(p);
      this._hasPrevious = true;
    } else if (dt > 0) {
      const dx = p.x - this._previous.x;
      const dy = p.y - this._previous.y;
      const dz = p.z - this._previous.z;
      if (Math.hypot(dx, dy, dz) / dt > TELEPORT_SPEED) {
        this._velocity.setXYZ(0, 0, 0);
      } else {
        this._velocity.setXYZ(dx / dt, dy / dt, dz / dt);
      }
      this._previous.set(p);
    }
    const s = this._settings;
    const scene = this.scene;
    this._sameScene = !scene || !listener.scene || scene === listener.scene;
    const a = listener._attenuationPosition;
    const ax = a.x - p.x;
    const ay = a.y - p.y;
    const az = a.z - p.z;
    this.distanceSq = ax * ax + ay * ay + az * az;
    if (!this._sameScene) {
      this.gain = 0;
    } else {
      let gain = evaluateAttenuation(s.attenuation, this.pose, a);
      let frequency = MAX_FILTER_FREQUENCY;
      if (hasDirectivity(s.directivity)) {
        const len = Math.sqrt(this.distanceSq);
        const b = this.pose.back;
        const cos = len > 1e-6 ? -(ax * b.x + ay * b.y + az * b.z) / len : 1;
        const d = evaluateDirectivity(s.directivity, cos, this._directivity);
        gain *= d.gain;
        frequency = d.frequency;
      }
      if (s.attenuation.airAbsorption) {
        const distance = Math.max(Math.sqrt(this.distanceSq) - s.attenuation.extents[0], 0);
        frequency = Math.min(frequency, airAbsorptionFrequency(s.attenuation, distance));
      }
      this.gain = gain;
      this.frequency = frequency;
    }
    const lp = listener._pose.position;
    this.omni = s.spatialize
      ? nonSpatializedAmount(
          s.attenuation.nonSpatializedRadiusStart,
          s.attenuation.nonSpatializedRadiusEnd,
          Math.hypot(p.x - lp.x, p.y - lp.y, p.z - lp.z)
        )
      : 0;
    directionInPose(listener._pose, p, this.direction);
    if (s.doppler > 0) {
      const target = dopplerPitchScale(lp, listener._velocity, p, this._velocity, s.doppler);
      if (!this._dopplerReady || listener._cut) {
        this.dopplerScale = target;
        this._dopplerReady = true;
      } else {
        this.dopplerScale = interpTo(this.dopplerScale, target, dt, s.dopplerSmoothing);
      }
    } else {
      this.dopplerScale = 1;
    }
    return true;
  }
  /** Whether the sound can be heard where the listener is */
  audible() {
    if (!this._sameScene) {
      return false;
    }
    const s = this._settings;
    if (
      !s.attenuation.enabled ||
      s.virtualization === 'playWhenSilent' ||
      s.maxDistance >= MAX_WORLD_DISTANCE
    ) {
      return true;
    }
    return this.distanceSq < s.maxDistance * s.maxDistance;
  }
  /** Seconds until a sound out of range checks again whether it came back */
  checkInterval() {
    const beyond = Math.sqrt(this.distanceSq) - this._settings.maxDistance;
    const t = Math.min(Math.max(beyond / VIRTUAL_CHECK_DISTANCE, 0), 1);
    return VIRTUAL_CHECK_MIN + (VIRTUAL_CHECK_MAX - VIRTUAL_CHECK_MIN) * t;
  }
  /**
   * Builds the nodes between the gain of the sound and its bus, set to this frame's values.
   * @param context - The audio context
   * @param from - Gain of the sound
   * @param dest - Input of the bus
   */
  connect(context: AudioContext, from: AudioNode, dest: AudioNode) {
    this.disconnect();
    this._context = context;
    this._from = from;
    this._dest = dest;
    const s = this._settings;
    let head = from;
    if (this.needsFilter(s)) {
      const filter = context.createBiquadFilter();
      filter.type = 'lowpass';
      // A flat pass band, no resonance at the cutoff
      filter.Q.value = -3.0103;
      filter.frequency.value = MAX_FILTER_FREQUENCY;
      head.connect(filter);
      head = filter;
      this._nodes.push(filter);
      this._filter = this.track(filter.frequency);
    }
    const panGain = context.createGain();
    head.connect(panGain);
    this._nodes.push(panGain);
    this._panGain = this.track(panGain.gain);
    if (s.spatialize) {
      const panner = context.createPanner();
      panner.panningModel = s.panning === 'hrtf' ? 'HRTF' : 'equalpower';
      panner.distanceModel = 'linear';
      panner.rolloffFactor = 0;
      panner.refDistance = 1;
      panner.maxDistance = 10000;
      panner.coneInnerAngle = 360;
      panner.coneOuterAngle = 360;
      // Sounds are placed as one point: stereo sources are mixed down first
      panner.channelCount = 1;
      panner.channelCountMode = 'explicit';
      panGain.connect(panner);
      panner.connect(dest);
      this._nodes.push(panner);
      this._panner = [
        this.track(panner.positionX),
        this.track(panner.positionY),
        this.track(panner.positionZ)
      ];
      if (s.attenuation.nonSpatializedRadiusStart > 0) {
        const omniGain = context.createGain();
        omniGain.channelCount = 1;
        omniGain.channelCountMode = 'explicit';
        head.connect(omniGain);
        omniGain.connect(dest);
        this._nodes.push(omniGain);
        this._omniGain = this.track(omniGain.gain);
      }
    } else {
      panGain.connect(dest);
    }
    this._fresh = true;
    this.apply(context.currentTime);
  }
  /** Removes the nodes */
  disconnect() {
    if (this._from) {
      try {
        this._from.disconnect();
      } catch {
        // Not connected
      }
    }
    for (const node of this._nodes) {
      node.disconnect();
    }
    this._nodes = [];
    this._params = [];
    this._panGain = null;
    this._omniGain = null;
    this._filter = null;
    this._panner = null;
    this._context = null;
    this._from = null;
    this._dest = null;
  }
  /** Sets the nodes to this frame's values, gliding to them unless they were just built */
  apply(now: number) {
    if (!this._panGain) {
      return;
    }
    // The part of the sound with no direction goes round the panner, at the level of a centred
    // sound spread evenly over both speakers
    this.write(this._panGain, this.gain * (1 - (this._omniGain ? this.omni : 0)), now, 1e-4);
    if (this._omniGain) {
      this.write(this._omniGain, this.gain * this.omni * 0.5, now, 1e-4);
    }
    if (this._filter) {
      this.write(this._filter, this.frequency, now, this.frequency * 1e-3);
    }
    if (this._panner) {
      const d = this.direction;
      this.write(this._panner[0], d.x, now, 1e-3);
      this.write(this._panner[1], d.y, now, 1e-3);
      this.write(this._panner[2], d.z, now, 1e-3);
    }
    this._fresh = false;
  }
  private needsFilter(s: SpatialSettings) {
    return (
      s.attenuation.airAbsorption ||
      (hasDirectivity(s.directivity) && s.directivity.outerLowpass < MAX_FILTER_FREQUENCY)
    );
  }
  private topology(s: SpatialSettings) {
    return `${this.needsFilter(s)}:${s.spatialize}:${s.panning}:${s.attenuation.nonSpatializedRadiusStart > 0}`;
  }
  private track(param: AudioParam): ParamState {
    const state = { param, value: NaN };
    this._params.push(state);
    return state;
  }
  private write(state: ParamState, value: number, now: number, threshold: number) {
    if (this._fresh) {
      state.param.cancelScheduledValues(now);
      state.param.setValueAtTime(value, now);
      state.value = value;
    } else if (!(Math.abs(value - state.value) <= threshold)) {
      state.param.setTargetAtTime(value, now, PARAM_SMOOTHING);
      state.value = value;
    }
  }
}
