import {
  weightedAverage,
  Disposable,
  Interpolator,
  Vector3,
  Observable,
  makeObservable
} from '@zephyr3d/base';
import type { DRef, IDisposable, Nullable } from '@zephyr3d/base';
import { Quaternion } from '@zephyr3d/base';
import type { SceneNode } from '../scene';
import { AnimationClip } from './animation';
import type { AnimationMarker, AnimationTimeRef } from './animation';
import type { AnimationTrack } from './animationtrack';
import { NodeRotationTrack } from './rotationtrack';
import { NodeEulerRotationTrack } from './eulerrotationtrack';
import { NodeTranslationTrack } from './translationtrack';
import { NodeScaleTrack } from './scaletrack';
import { MorphTargetGroupTrack } from './morphtargetgrouptrack';
import type { SkeletonBindPose, SkeletonRig, SkinBinding } from './skeleton';
import { HumanoidBodyRig } from './skeleton';
import type { SkeletalAnimationMaskOptions } from './animationmask';
import { createSkeletalMaskedAnimationClip } from './animationmask';
import { GpuAnimationDriver } from './gpu_animation_driver';

/**
 * How a new playback copies phase from an existing active playback.
 *
 * - `'normalized'`: copy the source playback's normalized phase and map it into the new clip.
 * - `'time'`: copy the source playback's time in seconds.
 *
 * @public
 */
export type AnimationPlaybackSyncMode = 'normalized' | 'time';

/**
 * Options for starting a playback at the same phase as another active playback.
 *
 * Use this when switching between matching locomotion clips, upper/lower body clips, or a
 * layered setup and a full-body clip that must stay phase-aligned.
 *
 * @public
 */
export type AnimationPlaybackSyncOptions = {
  /**
   * Active playback to synchronize with.
   *
   * The value is resolved as an active clip name first, then as an active playback id. Timeline
   * `play` steps also resolve local `id` references before forwarding the options to
   * `AnimationSet`.
   */
  target: string;
  /**
   * Synchronization mode. Defaults to `'normalized'`.
   */
  mode?: AnimationPlaybackSyncMode;
  /**
   * Optional phase offset.
   *
   * In `'normalized'` mode this is a normalized phase offset where 1 is one full cycle. In
   * `'time'` mode this is an offset in seconds.
   */
  offset?: number;
  /**
   * Whether the synchronized time wraps into the destination clip or range. Defaults to true.
   *
   * Set to false to clamp the initial time to the destination clip or range.
   */
  wrap?: boolean;
};

/**
 * How much of its root joint's movement a playback takes out of the pose as root motion, for the
 * character to be moved by instead.
 *
 * - `'none'`: none; the pose keeps it.
 * - `'xz'`: the movement across the ground (world X and Z). Across the ground the pose keeps the
 *   root joint where the clip starts it; up and down it still moves.
 * - `'xyz'`: all of it. The pose keeps the root joint where the clip starts it.
 *
 * @public
 */
export type AnimationRootMotionMode = 'none' | 'xz' | 'xyz';

/**
 * Options for playing an animation.
 *
 * Controls looping, playback speed (including reverse), and fade-in blending.
 * @public
 **/
export type PlayAnimationOptions = {
  /**
   * Number of loops to play.
   *
   * - 0: infinite looping (default).
   * - n \> 0: play exactly n loops (each loop is one full duration of the clip).
   */
  repeat?: number;
  /**
   * Playback speed multiplier.
   *
   * - 1: normal speed (default).
   * - \>1: faster; \<1: slower.
   * - Negative values play the clip in reverse. The initial `currentTime` will be set to the end.
   */
  speedRatio?: number;
  /**
   * Fade-in duration in seconds.
   *
   * Interpolates the animation weight from 0 to the clip's configured weight over this time.
   * Use together with `stopAnimation(..., { fadeOut })` for smooth cross-fading.
   * Default is 0 (no fade-in).
   */
  fadeIn?: number;
  /**
   * Fade-out duration in seconds used after the playback completes naturally.
   *
   * When greater than 0, the playback emits `complete` at the authored end time but remains active
   * for this duration while its weight fades to 0. This lets a following playback cross-fade from
   * the completed pose instead of snapping after the completed clip is removed.
   */
  completionFadeOut?: number;
  /**
   * Weight of the animation clip.
   *
   * Used during blending when multiple animations affect the same property.
   * Default is the clip's configured weight.
   */
  weight?: number;
  /**
   * Optional stable playback id. Useful for blueprint/editor references.
   */
  id?: string;
  /**
   * Logical layer/channel name used by higher-level controllers.
   */
  layer?: string;
  /**
   * Priority used by higher-level interrupt policies.
   */
  priority?: number;
  /**
   * Whether higher-level controllers may interrupt this playback.
   */
  interruptible?: boolean;
  /**
   * Optional sub-range to play.
   */
  range?: {
    start?: AnimationTimeRef;
    end?: AnimationTimeRef;
  };
  /**
   * Optional phase synchronization source used to choose the initial playback time.
   *
   * When omitted, playback starts at the range start (or clip start), and reverse playback starts
   * at the range end (or clip end). When set, the new playback starts at the phase copied from the
   * referenced active playback.
   */
  sync?: AnimationPlaybackSyncOptions;
  /**
   * Root motion taken out of the pose, see {@link AnimationRootMotionMode}. Default `'none'`.
   *
   * @remarks
   * The root joint is the rig's root joint when the clip moves it, otherwise the humanoid hips, as
   * in clips from Mixamo. What is taken out adds up in world space until read with
   * {@link AnimationSet.consumeRootMotion}, blended across playbacks with the weights the pose is
   * blended with: a playback without root motion that moves the same joint takes part with no
   * movement, so root motion fades in and out with cross fades.
   */
  rootMotion?: AnimationRootMotionMode;
};

/**
 * Options for stopping an animation.
 *
 * Allows a graceful fade-out instead of abrupt stop.
 * @public
 */
export type StopAnimationOptions = {
  /**
   * Fade-out duration in seconds.
   *
   * Interpolates the current animation weight down to 0 over this time.
   * Default is 0 (immediate stop).
   */
  fadeOut?: number;
  /**
   * Stop reason reported by playback events.
   */
  reason?: AnimationStopReason;
};

/** @public */
export type AnimationPlaybackState =
  | 'scheduled'
  | 'playing'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'completed';

/** @public */
export type AnimationStopReason = 'manual' | 'interrupted' | 'completed' | 'deleted' | 'replaced';

/** @public */
export type AnimationPlaybackEvent = {
  playback: AnimationPlayback;
  animationSet: AnimationSet;
  clip: AnimationClip;
  time: number;
  normalizedTime: number;
};

/** @public */
export type AnimationMarkerEvent = AnimationPlaybackEvent & {
  marker: AnimationMarker;
  direction: 1 | -1;
};

/** @public */
export type AnimationFrameEvent = AnimationPlaybackEvent & {
  frame: number;
};

/** @public */
export type AnimationPlaybackStopEvent = AnimationPlaybackEvent & {
  reason: AnimationStopReason;
};

/** @public */
export type AnimationPlaybackEventMap = {
  start: [event: AnimationPlaybackEvent];
  loop: [event: AnimationPlaybackEvent];
  marker: [event: AnimationMarkerEvent];
  frame: [event: AnimationFrameEvent];
  complete: [event: AnimationPlaybackEvent];
  stop: [event: AnimationPlaybackStopEvent];
  pause: [event: AnimationPlaybackEvent];
  resume: [event: AnimationPlaybackEvent];
};

/** @public */
export type AnimationSetEventMap = {
  playbackstart: [event: AnimationPlaybackEvent];
  playbackloop: [event: AnimationPlaybackEvent];
  marker: [event: AnimationMarkerEvent];
  frame: [event: AnimationFrameEvent];
  playbackcomplete: [event: AnimationPlaybackEvent];
  playbackstop: [event: AnimationPlaybackStopEvent];
  playbackpause: [event: AnimationPlaybackEvent];
  playbackresume: [event: AnimationPlaybackEvent];
};

let nextAnimationPlaybackId = 1;

/**
 * Runtime handle for one playback of an AnimationClip.
 * @public
 */
export class AnimationPlayback extends Observable<AnimationPlaybackEventMap> {
  /** @internal */
  private readonly _animationSet: AnimationSet;
  /** @internal */
  private readonly _clip: AnimationClip;
  /** @internal */
  private readonly _options: PlayAnimationOptions;
  /** @internal */
  private readonly _id: string;
  /** @internal */
  private readonly _frameWaiters: Map<number, ((event: AnimationFrameEvent | undefined) => void)[]>;
  /** @internal */
  private _state: AnimationPlaybackState;
  /** @internal */
  private _time: number;
  /** @internal */
  private _previousTime: number;
  /** @internal */
  private _weight: number;
  /** @internal */
  private _speedRatio: number;
  /** @internal */
  private _layer: string;
  /** @internal */
  private _priority: number;
  /** @internal */
  private _interruptible: boolean;

  constructor(animationSet: AnimationSet, clip: AnimationClip, options?: PlayAnimationOptions) {
    super();
    this._animationSet = animationSet;
    this._clip = clip;
    this._options = { ...(options ?? {}) };
    this._id = this._options.id ?? `animation-playback-${nextAnimationPlaybackId++}`;
    this._state = 'scheduled';
    this._speedRatio = this._options.speedRatio ?? 1;
    this._weight = this._options.weight ?? clip.weight ?? 1;
    this._time = this._speedRatio < 0 ? clip.timeDuration : 0;
    this._previousTime = this._time;
    this._layer = this._options.layer ?? 'default';
    this._priority = this._options.priority ?? 0;
    this._interruptible = this._options.interruptible ?? true;
    this._frameWaiters = new Map();
  }
  get id() {
    return this._id;
  }
  get animationSet() {
    return this._animationSet;
  }
  get clip() {
    return this._clip;
  }
  get state() {
    return this._state;
  }
  get time() {
    return this._time;
  }
  set time(value: number) {
    this.seek(value);
  }
  /**
   * The time before the last {@link AnimationSet.update} advanced it; the same as
   * {@link AnimationPlayback.time} when that did not advance it, and after a seek.
   */
  get previousTime() {
    return this._previousTime;
  }
  /** Root motion the playback takes out of the pose, see {@link PlayAnimationOptions.rootMotion}. */
  get rootMotion(): AnimationRootMotionMode {
    return this._options.rootMotion ?? 'none';
  }
  get normalizedTime() {
    return this._clip.timeDuration > 0 ? this._time / this._clip.timeDuration : 0;
  }
  set normalizedTime(value: number) {
    this.seek(value * this._clip.timeDuration);
  }
  get weight() {
    return this._weight;
  }
  set weight(value: number) {
    this._animationSet.setPlaybackWeight(this, value);
  }
  get speedRatio() {
    return this._speedRatio;
  }
  set speedRatio(value: number) {
    this._animationSet.setPlaybackSpeedRatio(this, value);
  }
  get layer() {
    return this._layer;
  }
  get priority() {
    return this._priority;
  }
  get interruptible() {
    return this._interruptible;
  }
  play() {
    this._animationSet.startPlayback(this);
    return this;
  }
  pause() {
    this._animationSet.pausePlayback(this);
    return this;
  }
  resume() {
    this._animationSet.resumePlayback(this);
    return this;
  }
  stop(options?: StopAnimationOptions) {
    this._animationSet.stopPlayback(this, options);
    return this;
  }
  seek(time: number, options?: { emitEvents?: boolean; apply?: boolean }) {
    this._animationSet.seekPlayback(this, time, options);
    return this;
  }
  fadeTo(weight: number, duration: number) {
    this._animationSet.fadePlaybackTo(this, weight, duration);
    return this;
  }
  crossFadeTo(name: string, options?: PlayAnimationOptions & { duration?: number }) {
    const duration = Math.max(options?.duration ?? 0, 0);
    this.stop({ fadeOut: duration, reason: 'interrupted' });
    return this._animationSet.play(name, { ...options, fadeIn: duration });
  }
  waitForComplete() {
    return new Promise<this>((resolve) => {
      this.once('complete', () => resolve(this));
    });
  }
  waitForMarker(idOrName: string) {
    if (this._state === 'stopped' || this._state === 'completed') {
      return Promise.resolve(undefined);
    }
    return new Promise<AnimationMarkerEvent | undefined>((resolve) => {
      const handler = (event: AnimationMarkerEvent) => {
        if (event.marker.id === idOrName || event.marker.name === idOrName) {
          this.off('marker', handler);
          this.off('stop', stop);
          resolve(event);
        }
      };
      const stop = () => {
        this.off('marker', handler);
        this.off('stop', stop);
        resolve(undefined);
      };
      this.on('marker', handler);
      this.on('stop', stop);
    });
  }
  waitForFrame(frame: number) {
    if (this._state === 'stopped' || this._state === 'completed') {
      return Promise.resolve(undefined);
    }
    return new Promise<AnimationFrameEvent | undefined>((resolve) => {
      const waiters = this._frameWaiters.get(frame) ?? [];
      let settled = false;
      let stop: () => void;
      const wrappedResolve = (event: AnimationFrameEvent | undefined) => {
        if (settled) {
          return;
        }
        settled = true;
        this.off('stop', stop);
        resolve(event);
      };
      stop = () => {
        const current = this._frameWaiters.get(frame);
        if (current) {
          this._frameWaiters.set(
            frame,
            current.filter((item) => item !== wrappedResolve)
          );
        }
        wrappedResolve(undefined);
      };
      waiters.push(wrappedResolve);
      this._frameWaiters.set(frame, waiters);
      this.on('stop', stop);
    });
  }
  /** @internal */
  _getOptions() {
    return this._options;
  }
  /** @internal */
  _setState(state: AnimationPlaybackState) {
    this._state = state;
  }
  /** @internal */
  _setTime(time: number) {
    this._time = time;
  }
  /** @internal */
  _setPreviousTime(time: number) {
    this._previousTime = time;
  }
  /** @internal */
  _setWeight(weight: number) {
    this._weight = weight;
  }
  /** @internal */
  _setSpeedRatio(speedRatio: number) {
    this._speedRatio = speedRatio;
  }
  /** @internal */
  _getWatchedFrames() {
    return [...this._frameWaiters.keys()];
  }
  /** @internal */
  _emitStart(event: AnimationPlaybackEvent) {
    this.dispatchEvent('start', event);
  }
  /** @internal */
  _emitLoop(event: AnimationPlaybackEvent) {
    this.dispatchEvent('loop', event);
  }
  /** @internal */
  _emitMarker(event: AnimationMarkerEvent) {
    this.dispatchEvent('marker', event);
  }
  /** @internal */
  _emitFrame(event: AnimationFrameEvent) {
    this.dispatchEvent('frame', event);
    const waiters = this._frameWaiters.get(event.frame);
    if (waiters) {
      this._frameWaiters.delete(event.frame);
      waiters.forEach((resolve) => resolve(event));
    }
  }
  /** @internal */
  _emitComplete(event: AnimationPlaybackEvent) {
    this.dispatchEvent('complete', event);
  }
  /** @internal */
  _emitStop(event: AnimationPlaybackStopEvent) {
    this.dispatchEvent('stop', event);
  }
  /** @internal */
  _emitPause(event: AnimationPlaybackEvent) {
    this.dispatchEvent('pause', event);
  }
  /** @internal */
  _emitResume(event: AnimationPlaybackEvent) {
    this.dispatchEvent('resume', event);
  }
}

/** @public */
export type HumanoidRootMotionMode = 'scaled' | 'copy' | 'locked' | 'none';

/** @public */
export type HumanoidRootMotionScaleMode = 'legLength' | 'none' | number;

/** @public */
export type HumanoidHipsTranslationMode = 'scaled' | 'copy' | 'locked' | 'none';

/** @public */
export type HumanoidRetargetAxisLocks = {
  x?: boolean;
  y?: boolean;
  z?: boolean;
};

/** @public */
export type CopyHumanoidAnimationOptions = {
  /**
   * Name for the new clip. Ignored when the legacy third `targetName` argument is a string.
   */
  targetName?: string;
  /**
   * How root translation should be handled.
   *
   * - `scaled`: retarget and scale root motion to the destination rig size.
   * - `copy`: retarget root motion without scale.
   * - `locked`: write a constant destination bind-pose root translation.
   * - `none`: do not create a root translation track. A root joint of its own above the hips then
   *   stays wherever the clips played before left it, such as clips copied with root motion that
   *   move it; `locked` holds it where it rests instead.
   */
  rootMotion?: HumanoidRootMotionMode;
  /**
   * Scale used when `rootMotion` is `scaled`.
   */
  rootMotionScale?: HumanoidRootMotionScaleMode;
  /**
   * Axis locks applied after root motion retargeting. Locked axes stay at the destination bind pose.
   * Y is locked by default when the rig has a separate root and hips joint.
   */
  lockRootMotionAxes?: HumanoidRetargetAxisLocks;
  /**
   * How local hips translation should be handled when the rig has a separate root joint.
   * Hips motion is measured from the source retarget pose and applied on top of the
   * destination bind pose, so character height is never copied from the source asset.
   * When only the destination has a separate root joint, the source hips' movement is root motion
   * (see `rootMotion`), and any mode but `none` holds the destination hips at their bind pose.
   */
  hipsTranslation?: HumanoidHipsTranslationMode;
  /**
   * Scale used when `hipsTranslation` is `scaled`. Defaults to destination/source bind-pose leg length.
   */
  hipsTranslationScale?: HumanoidRootMotionScaleMode;
  /**
   * Whether to preserve humanoid translation tracks other than root and hips. These are skipped by
   * default because retargeting humanoid joints should normally keep destination bone lengths intact.
   */
  jointTranslations?: 'skip' | 'preserve';
};

type JointRetargetRemap = {
  dstNode: SceneNode;
  dstJointIndex: number;
  srcNode: SceneNode;
  srcBindRotInv: Quaternion;
  dstBindRot: Quaternion;
  rotationCorrection?: HumanoidRotationCorrection;
  srcBindPos: Vector3;
  dstBindPos: Vector3;
  translationScale: number;
  translationRotation?: Quaternion;
  translationCorrection?: HumanoidRotationCorrection;
  translationAxisLocks?: HumanoidRetargetAxisLocks;
};

type BindTransform = {
  position: Vector3;
  rotation: Quaternion;
};

type HumanoidRotationCorrection = {
  x: number;
  y: number;
  z: number;
};

function cloneInterpolator(src: Interpolator): Interpolator {
  return new Interpolator(
    src.mode,
    src.target,
    src.inputs instanceof Float32Array ? new Float32Array(src.inputs) : [...src.inputs],
    src.outputs instanceof Float32Array ? new Float32Array(src.outputs) : [...src.outputs]
  );
}

function createJointRetargetRemap(
  srcSkeleton: SkeletonRig,
  dstSkeleton: SkeletonRig,
  srcJoint: SceneNode,
  dstJoint: SceneNode,
  translationRotation?: Quaternion,
  translationScale?: number,
  translationCorrection?: HumanoidRotationCorrection,
  translationAxisLocks?: HumanoidRetargetAxisLocks,
  rotationCorrection?: HumanoidRotationCorrection
): JointRetargetRemap {
  const si = srcSkeleton.joints.indexOf(srcJoint);
  const di = dstSkeleton.joints.indexOf(dstJoint);
  const srcReferencePose = srcSkeleton.retargetPose[si];
  const dstReferencePose = dstSkeleton.retargetPose[di];
  const srcBindPose = srcSkeleton.bindPose[si];
  const dstBindPose = dstSkeleton.bindPose[di];
  const srcLen = srcBindPose.position.magnitude;
  const dstLen = dstBindPose.position.magnitude;
  return {
    dstNode: dstJoint,
    dstJointIndex: di,
    srcNode: srcJoint,
    srcBindRotInv: Quaternion.inverse(srcReferencePose.rotation),
    dstBindRot: dstReferencePose.rotation.clone(),
    rotationCorrection,
    srcBindPos: srcReferencePose.position.clone(),
    dstBindPos: dstBindPose.position.clone(),
    translationScale: translationScale ?? (srcLen > 1e-6 ? dstLen / srcLen : 1),
    translationRotation,
    translationCorrection,
    translationAxisLocks
  };
}

function createTranslationRetargetRemap(
  srcNode: SceneNode,
  dstNode: SceneNode,
  srcBindPos: Vector3,
  dstBindPos: Vector3,
  dstJointIndex: number,
  translationScale: number,
  translationRotation?: Quaternion,
  translationCorrection?: HumanoidRotationCorrection,
  translationAxisLocks?: HumanoidRetargetAxisLocks,
  rotationCorrection?: HumanoidRotationCorrection
): JointRetargetRemap {
  return {
    dstNode,
    dstJointIndex,
    srcNode,
    srcBindRotInv: Quaternion.identity(),
    dstBindRot: Quaternion.identity(),
    rotationCorrection,
    srcBindPos: srcBindPos.clone(),
    dstBindPos: dstBindPos.clone(),
    translationScale,
    translationRotation,
    translationCorrection,
    translationAxisLocks
  };
}

function getBindPosition(skeleton: SkeletonRig, joint: SceneNode): Vector3 | null {
  const index = skeleton.joints.indexOf(joint);
  return index >= 0 ? skeleton.bindPose[index].position : null;
}

function getSkeletonLocalReferenceTransform(
  skeleton: SkeletonRig,
  node: SceneNode,
  jointSet: Set<SceneNode>,
  cache: Map<SceneNode, BindTransform>
): BindTransform {
  let transform = cache.get(node);
  if (!transform) {
    const position = getRigBindPoseForNode(skeleton, node).position.clone();
    const rotation = getRigReferencePoseForNode(skeleton, node).rotation.clone();
    const parent = node.parent;
    if (parent && jointSet.has(parent)) {
      const parentTransform = getSkeletonLocalReferenceTransform(skeleton, parent, jointSet, cache);
      parentTransform.rotation.transform(position, position);
      position.addBy(parentTransform.position);
      Quaternion.multiply(parentTransform.rotation, rotation, rotation);
    }
    transform = { position, rotation };
    cache.set(node, transform);
  }
  return transform;
}

function getHumanoidLateralXSign(skeleton: SkeletonRig): number {
  const mapping = skeleton.humanoidJointMapping;
  if (!mapping) {
    return 0;
  }
  const pairs: [HumanoidBodyRig, HumanoidBodyRig][] = [
    [HumanoidBodyRig.LeftShoulder, HumanoidBodyRig.RightShoulder],
    [HumanoidBodyRig.LeftUpperArm, HumanoidBodyRig.RightUpperArm],
    [HumanoidBodyRig.LeftLowerArm, HumanoidBodyRig.RightLowerArm],
    [HumanoidBodyRig.LeftHand, HumanoidBodyRig.RightHand],
    [HumanoidBodyRig.LeftUpperLeg, HumanoidBodyRig.RightUpperLeg],
    [HumanoidBodyRig.LeftLowerLeg, HumanoidBodyRig.RightLowerLeg],
    [HumanoidBodyRig.LeftFoot, HumanoidBodyRig.RightFoot],
    [HumanoidBodyRig.LeftToes, HumanoidBodyRig.RightToes]
  ];
  const jointSet = new Set(skeleton.joints);
  const cache = new Map<SceneNode, BindTransform>();
  let score = 0;
  let weight = 0;
  for (const [leftKey, rightKey] of pairs) {
    const left = mapping.body[leftKey];
    const right = mapping.body[rightKey];
    if (!left || !right || !jointSet.has(left) || !jointSet.has(right)) {
      continue;
    }
    const dx =
      getSkeletonLocalReferenceTransform(skeleton, left, jointSet, cache).position.x -
      getSkeletonLocalReferenceTransform(skeleton, right, jointSet, cache).position.x;
    if (Math.abs(dx) > 1e-5) {
      score += dx;
      weight++;
    }
  }
  if (weight === 0 || Math.abs(score) < 1e-5) {
    return 0;
  }
  return score > 0 ? 1 : -1;
}

function getHumanoidForwardZSign(skeleton: SkeletonRig): number {
  const mapping = skeleton.humanoidJointMapping;
  if (!mapping) {
    return 0;
  }
  const pairs: [HumanoidBodyRig, HumanoidBodyRig][] = [
    [HumanoidBodyRig.LeftFoot, HumanoidBodyRig.LeftToes],
    [HumanoidBodyRig.RightFoot, HumanoidBodyRig.RightToes]
  ];
  const jointSet = new Set(skeleton.joints);
  const cache = new Map<SceneNode, BindTransform>();
  let score = 0;
  let weight = 0;
  for (const [footKey, toesKey] of pairs) {
    const foot = mapping.body[footKey];
    const toes = mapping.body[toesKey];
    if (!foot || !toes || !jointSet.has(foot) || !jointSet.has(toes)) {
      continue;
    }
    const dz =
      getSkeletonLocalReferenceTransform(skeleton, toes, jointSet, cache).position.z -
      getSkeletonLocalReferenceTransform(skeleton, foot, jointSet, cache).position.z;
    if (Math.abs(dz) > 1e-5) {
      score += dz;
      weight++;
    }
  }
  if (weight === 0 || Math.abs(score) < 1e-5) {
    return 0;
  }
  return score > 0 ? 1 : -1;
}

function getHumanoidSignFromSkeletons(
  skeletons: SkeletonRig[],
  getSign: (skeleton: SkeletonRig) => number
): number {
  let score = 0;
  for (const skeleton of skeletons) {
    score += getSign(skeleton);
  }
  return score > 0 ? 1 : score < 0 ? -1 : 0;
}

function getHumanoidRotationCorrection(
  srcSkeleton: SkeletonRig,
  dstSkeleton: SkeletonRig,
  srcSignSkeletons: SkeletonRig[] = [srcSkeleton],
  dstSignSkeletons: SkeletonRig[] = [dstSkeleton]
): HumanoidRotationCorrection | null {
  const srcLateralXSign =
    getHumanoidLateralXSign(srcSkeleton) ||
    getHumanoidSignFromSkeletons(srcSignSkeletons, getHumanoidLateralXSign);
  const dstLateralXSign =
    getHumanoidLateralXSign(dstSkeleton) ||
    getHumanoidSignFromSkeletons(dstSignSkeletons, getHumanoidLateralXSign);
  const srcForwardZSign =
    getHumanoidForwardZSign(srcSkeleton) ||
    getHumanoidSignFromSkeletons(srcSignSkeletons, getHumanoidForwardZSign);
  const dstForwardZSign =
    getHumanoidForwardZSign(dstSkeleton) ||
    getHumanoidSignFromSkeletons(dstSignSkeletons, getHumanoidForwardZSign);
  const axisXSign = srcLateralXSign && dstLateralXSign && srcLateralXSign !== dstLateralXSign ? -1 : 1;
  const axisZSign = srcForwardZSign && dstForwardZSign && srcForwardZSign !== dstForwardZSign ? -1 : 1;
  if (axisXSign === 1 && axisZSign === 1) {
    return null;
  }
  const determinant = axisXSign * axisZSign;
  return {
    x: determinant * axisXSign,
    y: determinant,
    z: determinant * axisZSign
  };
}

function getRigReferencePoseForNode(skeleton: SkeletonRig, node: SceneNode): SkeletonBindPose {
  return (
    skeleton.getRetargetPoseForJoint(node) ??
    (node === skeleton.rootJoint
      ? skeleton.rootBindPose
      : {
          position: node.position,
          rotation: node.rotation,
          scale: node.scale
        })
  );
}

function getRigBindPoseForNode(skeleton: SkeletonRig, node: SceneNode): SkeletonBindPose {
  return (
    skeleton.getBindPoseForJoint(node) ??
    (node === skeleton.rootJoint
      ? skeleton.rootBindPose
      : {
          position: node.position,
          rotation: node.rotation,
          scale: node.scale
        })
  );
}

function getBindDistanceToAncestor(skeleton: SkeletonRig, joint: SceneNode, ancestor: SceneNode): number {
  let distance = 0;
  let node: SceneNode | null = joint;
  while (node && node !== ancestor) {
    const bindPosition = getBindPosition(skeleton, node);
    if (!bindPosition) {
      return 0;
    }
    distance += bindPosition.magnitude;
    node = node.parent;
  }
  return node === ancestor ? distance : 0;
}

function getHumanoidLegLength(skeleton: SkeletonRig, side: 'left' | 'right'): number {
  const mapping = skeleton.humanoidJointMapping;
  if (!mapping) {
    return 0;
  }
  const body = mapping.body;
  const hips = body[HumanoidBodyRig.Hips];
  const foot = side === 'left' ? body[HumanoidBodyRig.LeftFoot] : body[HumanoidBodyRig.RightFoot];
  const toes = side === 'left' ? body[HumanoidBodyRig.LeftToes] : body[HumanoidBodyRig.RightToes];
  return Math.max(
    getBindDistanceToAncestor(skeleton, foot, hips),
    getBindDistanceToAncestor(skeleton, toes, hips)
  );
}

function getHumanoidRootMotionScale(srcSkeleton: SkeletonRig, dstSkeleton: SkeletonRig): number {
  const srcLeftLeg = getHumanoidLegLength(srcSkeleton, 'left');
  const srcRightLeg = getHumanoidLegLength(srcSkeleton, 'right');
  const dstLeftLeg = getHumanoidLegLength(dstSkeleton, 'left');
  const dstRightLeg = getHumanoidLegLength(dstSkeleton, 'right');
  const srcLegLength = Math.max(srcLeftLeg, srcRightLeg);
  const dstLegLength = Math.max(dstLeftLeg, dstRightLeg);
  return srcLegLength > 1e-6 && dstLegLength > 1e-6 ? dstLegLength / srcLegLength : 1;
}

function findTranslationTrack(tracks: AnimationTrack[] | undefined): NodeTranslationTrack | null {
  return (tracks?.find((track) => track instanceof NodeTranslationTrack) ??
    null) as NodeTranslationTrack | null;
}

function isTranslationTrackAnimated(track: NodeTranslationTrack): boolean {
  const inputs = track.interpolator.inputs as Float32Array;
  const outputs = track.interpolator.outputs as Float32Array;
  const cubic = track.interpolator.mode === 'cubicspline';
  const stride = cubic ? 9 : 3;
  const valueOffset = cubic ? 3 : 0;
  if (inputs.length < 2) {
    return false;
  }
  const first = [outputs[valueOffset], outputs[valueOffset + 1], outputs[valueOffset + 2]];
  let maxValue = Math.max(1, Math.abs(first[0]), Math.abs(first[1]), Math.abs(first[2]));
  let maxDelta = 0;
  for (let i = 1; i < inputs.length; i++) {
    const base = i * stride + valueOffset;
    for (let axis = 0; axis < 3; axis++) {
      maxValue = Math.max(maxValue, Math.abs(outputs[base + axis]));
      maxDelta = Math.max(maxDelta, Math.abs(outputs[base + axis] - first[axis]));
    }
  }
  return maxDelta > maxValue * 1e-5;
}

function findAncestorTranslationTrack(
  clip: AnimationClip,
  node: SceneNode,
  modelRoot: SceneNode,
  animatedOnly = false
): { node: SceneNode; track: NodeTranslationTrack } | null {
  let current = node.parent;
  while (current) {
    const track = findTranslationTrack(clip.tracks.get(current));
    if (track && (!animatedOnly || isTranslationTrackAnimated(track))) {
      return { node: current, track };
    }
    if (current === modelRoot) {
      break;
    }
    current = current.parent;
  }
  return null;
}

function copyMorphTargetGroupTracks(sourceClip: AnimationClip, targetClip: AnimationClip, target: SceneNode) {
  for (const tracks of sourceClip.tracks.values()) {
    for (const track of tracks) {
      if (track instanceof MorphTargetGroupTrack) {
        const cloned = track.clone();
        cloned.name = track.name;
        cloned.target = target.persistentId;
        targetClip.addTrack(target, cloned);
      }
    }
  }
}

function applyTranslationAxisLocks(
  value: Vector3,
  bindValue: Vector3,
  locks: HumanoidRetargetAxisLocks | undefined
) {
  if (locks?.x) {
    value.x = bindValue.x;
  }
  if (locks?.y) {
    value.y = bindValue.y;
  }
  if (locks?.z) {
    value.z = bindValue.z;
  }
}

function applyTranslationTangentAxisLocks(value: Vector3, locks: HumanoidRetargetAxisLocks | undefined) {
  if (locks?.x) {
    value.x = 0;
  }
  if (locks?.y) {
    value.y = 0;
  }
  if (locks?.z) {
    value.z = 0;
  }
}

function retargetRotation(qSrcAnim: Quaternion, remap: JointRetargetRemap, out: Quaternion): Quaternion {
  Quaternion.multiply(remap.srcBindRotInv, qSrcAnim, out);
  Quaternion.multiply(remap.dstBindRot, out, out);
  if (remap.rotationCorrection) {
    applyHumanoidRotationCorrection(out, remap.rotationCorrection, out);
  }
  return out.inplaceNormalize();
}

function retargetRotationTangent(
  qSrcTangent: Quaternion,
  remap: JointRetargetRemap,
  out: Quaternion
): Quaternion {
  Quaternion.multiply(remap.srcBindRotInv, qSrcTangent, out);
  Quaternion.multiply(remap.dstBindRot, out, out);
  if (remap.rotationCorrection) {
    applyHumanoidRotationCorrection(out, remap.rotationCorrection, out);
  }
  return out;
}

function applyHumanoidRotationCorrection(
  q: Quaternion,
  correction: HumanoidRotationCorrection,
  out: Quaternion
): Quaternion {
  return out.setXYZW(q.x * correction.x, q.y * correction.y, q.z * correction.z, q.w);
}

function applyHumanoidTranslationCorrection(
  value: Vector3,
  correction: HumanoidRotationCorrection,
  out: Vector3
): Vector3 {
  return out.setXYZ(value.x * correction.x, value.y * correction.y, value.z * correction.z);
}

function retargetTranslationValue(srcValue: Vector3, remap: JointRetargetRemap, out: Vector3): Vector3 {
  out.setXYZ(srcValue.x, srcValue.y, srcValue.z);
  out.subBy(remap.srcBindPos);
  out.scaleBy(remap.translationScale);
  if (remap.translationRotation) {
    remap.translationRotation.transform(out, out);
  }
  if (remap.translationCorrection) {
    applyHumanoidTranslationCorrection(out, remap.translationCorrection, out);
  }
  out.addBy(remap.dstBindPos);
  applyTranslationAxisLocks(out, remap.dstBindPos, remap.translationAxisLocks);
  return out;
}

function retargetTranslationTangent(srcValue: Vector3, remap: JointRetargetRemap, out: Vector3): Vector3 {
  out.setXYZ(srcValue.x, srcValue.y, srcValue.z);
  out.scaleBy(remap.translationScale);
  if (remap.translationRotation) {
    remap.translationRotation.transform(out, out);
  }
  if (remap.translationCorrection) {
    applyHumanoidTranslationCorrection(out, remap.translationCorrection, out);
  }
  applyTranslationTangentAxisLocks(out, remap.translationAxisLocks);
  return out;
}

function retargetRotationTrack(src: NodeRotationTrack, remap: JointRetargetRemap): NodeRotationTrack {
  const isCubic = src.interpolator.mode === 'cubicspline';
  const frameStride = isCubic ? 12 : 4;
  const numFrames = (src.interpolator.inputs as Float32Array).length;
  const srcOutputs = src.interpolator.outputs as Float32Array;
  const newOutputs = new Float32Array(srcOutputs.length);
  const t = isCubic ? 4 : 0;
  const q = new Quaternion();
  for (let f = 0; f < numFrames; f++) {
    const base = f * frameStride;
    q.setXYZW(
      srcOutputs[base + t],
      srcOutputs[base + t + 1],
      srcOutputs[base + t + 2],
      srcOutputs[base + t + 3]
    );
    retargetRotation(q, remap, q);
    if (isCubic) {
      // Cubic quaternion tangents live in the same component space, so apply the
      // same constant bind-pose transform without normalizing them.
      q.setXYZW(srcOutputs[base], srcOutputs[base + 1], srcOutputs[base + 2], srcOutputs[base + 3]);
      newOutputs.set(retargetRotationTangent(q, remap, q), base);
      newOutputs.set(
        retargetRotation(new Quaternion(srcOutputs.subarray(base + 4, base + 8)), remap, q),
        base + 4
      );
      q.setXYZW(srcOutputs[base + 8], srcOutputs[base + 9], srcOutputs[base + 10], srcOutputs[base + 11]);
      newOutputs.set(retargetRotationTangent(q, remap, q), base + 8);
    } else {
      newOutputs.set(q, base);
    }
  }
  return new NodeRotationTrack(
    new Interpolator(
      src.interpolator.mode,
      'quat',
      new Float32Array(src.interpolator.inputs as Float32Array),
      newOutputs
    )
  );
}

function retargetEulerToRotationTrack(
  src: NodeEulerRotationTrack,
  remap: JointRetargetRemap
): NodeRotationTrack {
  const srcInputs = src.interpolator.inputs as Float32Array;
  const srcOutputs = src.interpolator.outputs as Float32Array;
  const isCubic = src.interpolator.mode === 'cubicspline';
  const frameStride = isCubic ? 9 : 3;
  const t = isCubic ? 3 : 0;
  const numFrames = srcInputs.length;
  const newOutputs = new Float32Array(numFrames * 4);
  const q = new Quaternion();
  for (let f = 0; f < numFrames; f++) {
    const base = f * frameStride + t;
    q.fromEulerAngle(srcOutputs[base], srcOutputs[base + 1], srcOutputs[base + 2]);
    retargetRotation(q, remap, q);
    newOutputs.set(q, f * 4);
  }
  return new NodeRotationTrack(
    new Interpolator(
      src.interpolator.mode === 'step' ? 'step' : 'linear',
      'quat',
      new Float32Array(srcInputs),
      newOutputs
    )
  );
}

function retargetTranslationTrack(
  src: NodeTranslationTrack,
  remap: JointRetargetRemap
): NodeTranslationTrack {
  const isCubic = src.interpolator.mode === 'cubicspline';
  const frameStride = isCubic ? 9 : 3;
  const numFrames = (src.interpolator.inputs as Float32Array).length;
  const srcOutputs = src.interpolator.outputs as Float32Array;
  const newOutputs = new Float32Array(srcOutputs.length);
  const t = isCubic ? 3 : 0;
  const v = new Vector3();
  for (let f = 0; f < numFrames; f++) {
    const base = f * frameStride;
    v.setXYZ(srcOutputs[base + t], srcOutputs[base + t + 1], srcOutputs[base + t + 2]);
    retargetTranslationValue(v, remap, v);
    if (isCubic) {
      v.setXYZ(srcOutputs[base], srcOutputs[base + 1], srcOutputs[base + 2]);
      newOutputs.set(retargetTranslationTangent(v, remap, v), base);
      v.setXYZ(srcOutputs[base + 3], srcOutputs[base + 4], srcOutputs[base + 5]);
      newOutputs.set(retargetTranslationValue(v, remap, v), base + 3);
      v.setXYZ(srcOutputs[base + 6], srcOutputs[base + 7], srcOutputs[base + 8]);
      newOutputs.set(retargetTranslationTangent(v, remap, v), base + 6);
    } else {
      newOutputs.set(v, base);
    }
  }
  return new NodeTranslationTrack(
    new Interpolator(
      src.interpolator.mode,
      'vec3',
      new Float32Array(src.interpolator.inputs as Float32Array),
      newOutputs
    )
  );
}

function createConstantTranslationTrack(value: Vector3): NodeTranslationTrack {
  return new NodeTranslationTrack(
    new Interpolator('step', 'vec3', new Float32Array([0]), new Float32Array([value.x, value.y, value.z]))
  );
}

function findRotationTrack(
  tracks: AnimationTrack[] | undefined
): NodeRotationTrack | NodeEulerRotationTrack | null {
  return (tracks?.find(
    (track) => track instanceof NodeRotationTrack || track instanceof NodeEulerRotationTrack
  ) ?? null) as NodeRotationTrack | NodeEulerRotationTrack | null;
}

function collectTrackTimes(track: AnimationTrack | null, times: Set<number>) {
  if (track instanceof NodeRotationTrack || track instanceof NodeEulerRotationTrack) {
    for (const time of track.interpolator.inputs as Float32Array) {
      times.add(time);
    }
  }
}

function sampleRotationTrack(
  track: NodeRotationTrack | NodeEulerRotationTrack | null,
  time: number,
  fallback: Quaternion,
  out: Quaternion
): Quaternion {
  if (!track) {
    out.set(fallback);
    return out;
  }
  const state = track.calculateState({}, time);
  out.set(state);
  return out;
}

function bakeHumanoidRotationTracks(
  sourceClip: AnimationClip,
  srcSkeleton: SkeletonRig,
  dstSkeleton: SkeletonRig,
  srcRootRotation: Quaternion,
  dstRootRotation: Quaternion,
  dstClip: AnimationClip,
  remaps: JointRetargetRemap[],
  rotationCorrection: HumanoidRotationCorrection | null
) {
  const rotationTracksByRemap = new Map<
    JointRetargetRemap,
    NodeRotationTrack | NodeEulerRotationTrack | null
  >();
  const times = new Set<number>([0, sourceClip.timeDuration]);
  const remapsByDstNode = new Map<object, JointRetargetRemap>();
  const srcJointSet = new Set(srcSkeleton.joints);
  const dstJointSet = new Set(dstSkeleton.joints);
  const srcReferenceRotByNode = new Map<SceneNode, Quaternion>();
  const srcBaseRotByNode = new Map<SceneNode, Quaternion>();
  const dstReferenceRotByNode = new Map<SceneNode, Quaternion>();
  const srcRotationTrackByNode = new Map<SceneNode, NodeRotationTrack | NodeEulerRotationTrack | null>();

  for (let i = 0; i < srcSkeleton.joints.length; i++) {
    const joint = srcSkeleton.joints[i];
    srcReferenceRotByNode.set(joint, srcSkeleton.retargetPose[i].rotation);
    srcBaseRotByNode.set(joint, srcSkeleton.bindPose[i].rotation);
    const track = findRotationTrack(sourceClip.tracks.get(joint));
    srcRotationTrackByNode.set(joint, track);
    collectTrackTimes(track, times);
  }
  for (let i = 0; i < dstSkeleton.joints.length; i++) {
    dstReferenceRotByNode.set(dstSkeleton.joints[i], dstSkeleton.retargetPose[i].rotation);
  }
  for (const remap of remaps) {
    const track = findRotationTrack(sourceClip.tracks.get(remap.srcNode));
    rotationTracksByRemap.set(remap, track);
    remapsByDstNode.set(remap.dstNode, remap);
  }
  const inputs = new Float32Array([...times].sort((a, b) => a - b));
  const srcBindWorldRots = new Map<SceneNode, Quaternion>();
  const dstBindWorldRots = new Map<SceneNode, Quaternion>();
  const srcAnimWorldRots = new Map<SceneNode, Quaternion>();
  const dstAnimWorldRots = new Map<SceneNode, Quaternion>();
  const outputsByRemap = new Map<JointRetargetRemap, Float32Array>();
  const tmpLocalRot = new Quaternion();
  const tmpWorldDelta = new Quaternion();
  const tmpRootDelta = new Quaternion();
  const tmpParentInv = new Quaternion();
  const srcRootRotationInv = Quaternion.inverse(srcRootRotation);
  const dstRootRotationInv = Quaternion.inverse(dstRootRotation);

  for (const remap of remaps) {
    outputsByRemap.set(remap, new Float32Array(inputs.length * 4));
  }

  function getSrcBindWorldRot(node: SceneNode): Quaternion {
    let rot = srcBindWorldRots.get(node);
    if (!rot) {
      rot = (srcReferenceRotByNode.get(node) ?? Quaternion.identity()).clone();
      const parent = node.parent;
      if (parent && srcJointSet.has(parent)) {
        Quaternion.multiply(getSrcBindWorldRot(parent), rot, rot);
      } else {
        Quaternion.multiply(srcRootRotation, rot, rot);
      }
      srcBindWorldRots.set(node, rot);
    }
    return rot;
  }

  function getDstBindWorldRot(node: SceneNode): Quaternion {
    let rot = dstBindWorldRots.get(node);
    if (!rot) {
      rot = (dstReferenceRotByNode.get(node) ?? Quaternion.identity()).clone();
      const parent = node.parent;
      if (parent && dstJointSet.has(parent)) {
        Quaternion.multiply(getDstBindWorldRot(parent), rot, rot);
      } else {
        Quaternion.multiply(dstRootRotation, rot, rot);
      }
      dstBindWorldRots.set(node, rot);
    }
    return rot;
  }

  function getSrcAnimWorldRot(node: SceneNode, time: number): Quaternion {
    let rot = srcAnimWorldRots.get(node);
    if (!rot) {
      rot = new Quaternion();
      srcAnimWorldRots.set(node, rot);
    }
    const parent = node.parent;
    const parentWorldRot = parent && srcJointSet.has(parent) ? getSrcAnimWorldRot(parent, time) : null;
    sampleRotationTrack(
      srcRotationTrackByNode.get(node) ?? null,
      time,
      srcBaseRotByNode.get(node) ?? Quaternion.identity(),
      tmpLocalRot
    );
    if (parentWorldRot) {
      Quaternion.multiply(parentWorldRot, tmpLocalRot, rot);
    } else {
      Quaternion.multiply(srcRootRotation, tmpLocalRot, rot);
    }
    return rot;
  }

  function getDstAnimWorldRot(remap: JointRetargetRemap, time: number): Quaternion {
    let rot = dstAnimWorldRots.get(remap.dstNode);
    if (!rot) {
      rot = new Quaternion();
      dstAnimWorldRots.set(remap.dstNode, rot);
    }
    const srcBindWorldRot = getSrcBindWorldRot(remap.srcNode);
    const srcAnimWorldRot = getSrcAnimWorldRot(remap.srcNode, time);
    Quaternion.multiply(srcAnimWorldRot, Quaternion.inverse(srcBindWorldRot, tmpWorldDelta), tmpWorldDelta);
    if (rotationCorrection) {
      Quaternion.multiply(srcRootRotationInv, tmpWorldDelta, tmpRootDelta);
      Quaternion.multiply(tmpRootDelta, srcRootRotation, tmpRootDelta);
      applyHumanoidRotationCorrection(tmpRootDelta, rotationCorrection, tmpRootDelta);
      Quaternion.multiply(dstRootRotation, tmpRootDelta, tmpWorldDelta);
      Quaternion.multiply(tmpWorldDelta, dstRootRotationInv, tmpWorldDelta);
    }
    Quaternion.multiply(tmpWorldDelta, getDstBindWorldRot(remap.dstNode), rot);
    return rot;
  }

  function getDstParentAnimWorldRot(node: SceneNode, time: number): Quaternion | null {
    const parent = node.parent;
    if (!parent || !dstJointSet.has(parent)) {
      return dstRootRotation;
    }
    const mappedParent = remapsByDstNode.get(parent);
    if (mappedParent) {
      return getDstAnimWorldRot(mappedParent, time);
    }
    let rot = dstAnimWorldRots.get(parent);
    if (!rot) {
      rot = (dstReferenceRotByNode.get(parent) ?? Quaternion.identity()).clone();
      const parentWorldRot = getDstParentAnimWorldRot(parent, time);
      if (parentWorldRot) {
        Quaternion.multiply(parentWorldRot, rot, rot);
      }
      dstAnimWorldRots.set(parent, rot);
    }
    return rot;
  }

  for (let i = 0; i < inputs.length; i++) {
    const time = inputs[i];
    srcAnimWorldRots.clear();
    dstAnimWorldRots.clear();
    for (const remap of remaps) {
      const dstAnimWorldRot = getDstAnimWorldRot(remap, time);
      const parentWorldRot = getDstParentAnimWorldRot(remap.dstNode, time);
      if (parentWorldRot) {
        Quaternion.multiply(Quaternion.inverse(parentWorldRot, tmpParentInv), dstAnimWorldRot, tmpLocalRot);
      } else {
        tmpLocalRot.set(dstAnimWorldRot);
      }
      tmpLocalRot.inplaceNormalize();
      outputsByRemap.get(remap)!.set(tmpLocalRot, i * 4);
    }
  }

  for (const remap of remaps) {
    if (!rotationTracksByRemap.get(remap) && !srcSkeleton.hasRetargetPose && !dstSkeleton.hasRetargetPose) {
      continue;
    }
    const outputs = new Float32Array(outputsByRemap.get(remap)!);
    const track = new NodeRotationTrack(
      new Interpolator('linear', 'quat', new Float32Array(inputs), outputs)
    );
    track.name = 'rotation';
    track.target = remap.dstNode.persistentId;
    track.jointIndex = remap.dstJointIndex;
    dstClip.addTrack(remap.dstNode, track);
  }
}

/** Where a playback's root motion comes from. */
type RootMotionSource = {
  mode: 'xz' | 'xyz';
  /** The root joint */
  node: SceneNode;
  /** The clip's translation track of the root joint */
  track: NodeTranslationTrack;
};

const tmpRootA = new Vector3();
const tmpRootB = new Vector3();
const tmpRootC = new Vector3();

/** Where a root motion track puts its joint at clip time `time`, in the joint's parent space. */
function sampleRootTrack(track: NodeTranslationTrack, clip: AnimationClip, time: number, out: Vector3) {
  const duration = clip.timeDuration;
  track.interpolator.interpolate(duration > 0 ? (time / duration) * track.getDuration() : 0, out);
  return out;
}

/**
 * How far a root motion track moves its joint, in the joint's parent space, as a playback goes from
 * `from` to `to`, passing the clip's end `wraps` times going forward, or its start going backward:
 * the movement up to each boundary and on from the other end of the clip add up.
 */
function rootTrackDelta(
  track: NodeTranslationTrack,
  clip: AnimationClip,
  from: number,
  to: number,
  wraps: number,
  backward: boolean,
  out: Vector3
) {
  const a = sampleRootTrack(track, clip, from, tmpRootA);
  const b = sampleRootTrack(track, clip, to, tmpRootB);
  Vector3.sub(b, a, out);
  if (wraps > 0) {
    const start = sampleRootTrack(track, clip, 0, tmpRootA);
    const end = sampleRootTrack(track, clip, clip.timeDuration, tmpRootB);
    // Each boundary passed adds the clip's end-to-start gap in the playing direction
    const cycle = backward ? Vector3.sub(start, end, tmpRootC) : Vector3.sub(end, start, tmpRootC);
    out.addBy(cycle.scaleBy(wraps));
  }
  return out;
}

/** A root joint's movement `delta` in its parent space, as root motion in world space. */
function worldRootMotion(source: RootMotionSource, delta: Vector3, out: Vector3) {
  const parent = source.node.parent;
  if (parent) {
    parent.worldMatrix.transformVectorAffine(delta, out);
  } else {
    out.set(delta);
  }
  if (source.mode === 'xz') {
    out.y = 0;
  }
  return out;
}

/**
 * Takes root motion out of the root joint's position `state`, in place: the joint stays where the
 * clip's first frame puts it, across the ground only in `'xz'` mode.
 */
function lockRootState(source: RootMotionSource, clip: AnimationClip, state: Vector3) {
  const first = sampleRootTrack(source.track, clip, 0, tmpRootA);
  if (source.mode === 'xyz') {
    state.set(first);
    return;
  }
  const parent = source.node.parent;
  const moved = Vector3.sub(state, first, tmpRootB);
  if (parent) {
    parent.worldMatrix.transformVectorAffine(moved, moved);
    moved.y = 0;
    parent.invWorldMatrix.transformVectorAffine(moved, moved);
  } else {
    moved.y = 0;
  }
  state.subBy(moved);
}

type ActiveAnimationInfo = {
  playback: AnimationPlayback;
  currentTime: number;
  /** The time before this update advanced it */
  previousTime: number;
  /** Root motion taken out of the pose, or null */
  rootMotion: RootMotionSource | null;
  /** Root motion of this playback alone over the last update, world space */
  rootDelta: Vector3;
  repeat: number;
  repeatCounter: number;
  weight: number;
  targetWeight: number;
  speedRatio: number;
  firstFrame: boolean;
  started: boolean;
  paused: boolean;
  fadeIn: number;
  fadeOut: number;
  fadeOutStart: number;
  fadeToStart: number;
  fadeToDuration: number;
  fadeFromWeight: number;
  fadeTargetWeight: number;
  animateTime: number;
  stopReason: AnimationStopReason;
  completed: boolean;
  rangeStart: number | null;
  rangeEnd: number | null;
  /** Targets the tracks of the playback drive, to let go of when it stops */
  driven: [object, AnimationTrack][];
};

/**
 * Animation set
 *
 * Manages a collection of named animation clips for a model and orchestrates:
 * - Playback state (time, loops, speed, weights, fade-in/out).
 * - Blending across multiple tracks targeting the same property via weighted averages.
 * - Skeleton usage and application for clips that drive skeletal animation.
 * - Active track registration and cleanup as clips start/stop.
 *
 * Usage:
 * - Create or retrieve `AnimationClip`s by name.
 * - Start playback with `playAnimation(name, options)`.
 * - Advance animation with `update(deltaSeconds)`.
 * - Optionally adjust weight while playing with `setAnimationWeight(name, weight)`.
 *
 * Lifetime:
 * - Disposing the set releases references to the model, clips, and clears active state.
 *
 * @public
 */
export class AnimationSet extends makeObservable(Disposable)<AnimationSetEventMap>() implements IDisposable {
  /** @internal */
  private _model: SceneNode;
  /** @internal */
  private _animations: Partial<Record<string, AnimationClip>>;
  /** @internal */
  private _skeletons: DRef<SkinBinding>[];
  /** @internal */
  private _rigs: DRef<SkeletonRig>[];
  /** @internal */
  private readonly _activeTracks: Map<object, Map<unknown, AnimationTrack[]>>;
  /** @internal */
  private readonly _activeSkinBindings: Map<SkinBinding, number>;
  /** @internal */
  private readonly _activeRigs: Map<SkeletonRig, number>;
  /** @internal */
  private readonly _activeAnimations: Map<AnimationClip, ActiveAnimationInfo>;
  /**
   * Callbacks driven by the same logical clock as the animations (see {@link update}).
   *
   * Used by higher-level constructs (e.g. timeline runners) that need to advance
   * wall-clock-independent timers in sync with playback, so they pause/scale with the
   * game clock instead of running on real time.
   * @internal
   */
  private readonly _timelineTickers: Set<(deltaInSeconds: number) => void>;
  private _gpuAnimation: boolean;
  private _gpuDriver: Nullable<GpuAnimationDriver>;
  /** Root motion not yet read, world space */
  private readonly _rootMotion: Vector3;
  /**
   * Create an AnimationSet controlling the provided model.
   *
   * @param model - The SceneNode (model root) controlled by this animation set.
   */
  constructor(model: SceneNode) {
    super();
    this._model = model;
    this._animations = {};
    this._activeTracks = new Map();
    this._activeSkinBindings = new Map();
    this._activeRigs = new Map();
    this._activeAnimations = new Map();
    this._skeletons = [];
    this._rigs = [];
    this._timelineTickers = new Set();
    this._gpuAnimation = false;
    this._gpuDriver = null;
    this._rootMotion = new Vector3();
  }
  /**
   * Whether skeletal animation may be played from baked poses, evaluated on the GPU where
   * supported. Default false.
   *
   * @remarks
   * Playback, events and the playback API stay the same. While exactly one clip is active, animating
   * only the joints of the model, the joint nodes are left alone and the skinned meshes are posed by
   * {@link AnimationBankTrack}s instead: clips are baked once per model and shared by all its
   * instances, the poses are evaluated in a compute pass on WebGPU, and the meshes stay batchable.
   *
   * Frames that do not meet those conditions are posed on the regular path, without a visible jump:
   * cross fades and other blends of clips, playbacks taking root motion out of the pose, skeleton
   * modifiers such as IK and joint dynamics, GPU cloth, and nodes attached below joints (which
   * follow the joint nodes). In the editor, outside of play mode, animation always takes the regular
   * path.
   *
   * Since joint nodes are not moved while baked poses are played, code reading joint transforms sees
   * them as they were when the baked poses took over.
   */
  get gpuAnimation() {
    return this._gpuAnimation;
  }
  set gpuAnimation(val: boolean) {
    if (val !== this._gpuAnimation) {
      this._gpuAnimation = val;
      if (!val) {
        this._gpuDriver?.dispose();
        this._gpuDriver = null;
      }
    }
  }
  /** Whether the skinned meshes are currently posed from baked poses, see {@link gpuAnimation} */
  get isPlayingOnGpu() {
    return !!this._gpuDriver?.active;
  }
  /**
   * Register a callback advanced by {@link update} using the same delta time as the animations.
   * @internal
   */
  _registerTimelineTicker(ticker: (deltaInSeconds: number) => void) {
    this._timelineTickers.add(ticker);
  }
  /**
   * Unregister a callback previously registered with {@link _registerTimelineTicker}.
   * @internal
   */
  _unregisterTimelineTicker(ticker: (deltaInSeconds: number) => void) {
    this._timelineTickers.delete(ticker);
  }
  /**
   * The model (SceneNode) controlled by this animation set.
   */
  get model() {
    return this._model;
  }
  /**
   * Number of animation clips registered in this set.
   */
  get numAnimations() {
    return Object.getOwnPropertyNames(this._animations).length;
  }
  /**
   * The skeletons used by animations in this set.
   */
  get skeletons() {
    return this._skeletons;
  }
  /**
   * The shared rigs used by animations in this set.
   */
  get rigs() {
    return this._rigs;
  }
  /**
   * Per-skin bindings used by skinned meshes in this set.
   */
  get skinBindings() {
    return this._skeletons;
  }
  private resolveRigByAnimationBindingId(id: string): SkeletonRig | null {
    return this._model.findSkeletonRigById(id) ?? this._model.findSkinBindingById(id)?.rig ?? null;
  }
  private resolveClipRig(clip: AnimationClip): SkeletonRig | null {
    let rig: SkeletonRig | null = null;
    for (const id of clip.skeletons) {
      const nextRig = this.resolveRigByAnimationBindingId(id);
      if (!nextRig) {
        continue;
      }
      if (!rig) {
        rig = nextRig;
      } else if (rig !== nextRig) {
        return null;
      }
    }
    return rig;
  }
  /**
   * Retrieve an animation clip by name.
   *
   * @param name - Name of the animation.
   * @returns The clip if present; otherwise null.
   */
  get(name: string) {
    return this._animations[name] ?? null;
  }
  /**
   * Create and register a new animation clip.
   *
   * @param name - Unique name for the animation clip.
   * @param embedded - Whether the clip is embedded/owned (implementation-specific). Default false.
   * @returns The created clip, or null if the name is empty or not unique.
   */
  createAnimation(name: string, embedded = false) {
    if (!name || this._animations[name]) {
      console.error('Animation must have unique name');
      return null;
    } else {
      const animation = new AnimationClip(name, this, embedded);
      this._animations[name] = animation;
      this._model.scene?.queueUpdateNode(this._model);
      return animation;
    }
  }
  /**
   * Delete and dispose an animation clip by name.
   *
   * - If the animation is currently playing, it is first stopped (immediately).
   *
   * @param name - Name of the animation to remove.
   */
  deleteAnimation(name: string) {
    const animation = this._animations[name];
    if (animation) {
      this.stopAnimation(name);
      delete this._animations[name];
      animation.dispose();
    }
  }
  /**
   * Get the list of all registered animation names.
   *
   * @returns An array of clip names.
   */
  getAnimationNames() {
    return Object.keys(this._animations);
  }
  /**
   * Advance and apply active animations.
   *
   * Responsibilities per call:
   * - Update time cursor for each active clip (respecting speedRatio and looping).
   * - Enforce repeat limits and apply fade-out termination if configured.
   * - For each animated target, blend active tracks (weighted by clip weight × fade-in × fade-out)
   *   and apply the resulting state to the target.
   * - Apply shared rig modifiers once, then update skin binding palettes.
   *
   * @param deltaInSeconds - Time step in seconds since last update.
   */
  update(deltaInSeconds: number) {
    // The playbacks as they are before any of them ends, to blend their root motion
    let rootMotionPlaybacks: [AnimationClip, ActiveAnimationInfo][] | null = null;
    for (const info of this._activeAnimations.values()) {
      if (info.rootMotion) {
        rootMotionPlaybacks = [...this._activeAnimations];
        break;
      }
    }
    this._activeAnimations.forEach((v, k) => {
      v.previousTime = v.currentTime;
      v.playback._setPreviousTime(v.currentTime);
      v.rootDelta.setXYZ(0, 0, 0);
      if (!v.started) {
        v.started = true;
        const event = this.createPlaybackEvent(v, k);
        v.playback._emitStart(event);
        this.dispatchEvent('playbackstart', event);
      }
      if (v.paused) {
        return;
      }
      if (v.fadeOut > 0 && v.fadeOutStart < 0) {
        v.fadeOutStart = v.animateTime;
      }
      if (v.completed) {
        v.animateTime += deltaInSeconds;
        if (v.fadeOut > 0 && v.animateTime - v.fadeOutStart >= v.fadeOut) {
          this.stopAnimation(k.name, { reason: v.stopReason });
        }
        return;
      }
      // Update animation time
      if (v.firstFrame) {
        v.firstFrame = false;
      } else {
        const previousTime = v.currentTime;
        const timeAdvance = deltaInSeconds * v.speedRatio;
        v.currentTime += timeAdvance;
        // Fades take seconds, whatever the speed the clip plays at, backward or paused by speed 0
        v.animateTime += deltaInSeconds;
        const direction: 1 | -1 = timeAdvance >= 0 ? 1 : -1;
        // Times the clip's end (or start, backward) is passed, for root motion
        let wraps = 0;
        if (k.timeDuration > 0) {
          if (v.rangeEnd !== null && v.speedRatio >= 0 && v.currentTime >= v.rangeEnd) {
            v.currentTime = v.rangeEnd;
            v.playback._setTime(v.currentTime);
            this.takeRootMotion(k, v, 0, direction);
            this.completePlayback(k, v);
            return;
          } else if (v.rangeStart !== null && v.speedRatio < 0 && v.currentTime <= v.rangeStart) {
            v.currentTime = v.rangeStart;
            v.playback._setTime(v.currentTime);
            this.takeRootMotion(k, v, 0, direction);
            this.completePlayback(k, v);
            return;
          } else if (v.currentTime > k.timeDuration) {
            const loops = Math.max(1, Math.floor(v.currentTime / k.timeDuration));
            if (v.repeat !== 0 && v.repeatCounter + loops >= v.repeat) {
              // It passes the end only between the repetitions it had left
              const passes = Math.max(0, v.repeat - v.repeatCounter - 1);
              v.repeatCounter += loops;
              v.currentTime = k.timeDuration;
              v.playback._setTime(v.currentTime);
              this.takeRootMotion(k, v, passes, direction);
              this.emitCrossedMarkers(v, k, previousTime, v.currentTime, direction);
              this.emitCrossedFrames(v, k, previousTime, v.currentTime, direction);
              this.completePlayback(k, v);
              return;
            }
            wraps = loops;
            v.repeatCounter += loops;
            v.currentTime %= k.timeDuration;
            const event = this.createPlaybackEvent(v, k);
            v.playback._emitLoop(event);
            this.dispatchEvent('playbackloop', event);
          } else if (v.currentTime < 0) {
            const loops = Math.max(1, Math.ceil(-v.currentTime / k.timeDuration));
            if (v.repeat !== 0 && v.repeatCounter + loops >= v.repeat) {
              const passes = Math.max(0, v.repeat - v.repeatCounter - 1);
              v.repeatCounter += loops;
              v.currentTime = 0;
              v.playback._setTime(v.currentTime);
              this.takeRootMotion(k, v, passes, direction);
              this.emitCrossedMarkers(v, k, previousTime, v.currentTime, direction);
              this.emitCrossedFrames(v, k, previousTime, v.currentTime, direction);
              this.completePlayback(k, v);
              return;
            }
            wraps = loops;
            v.repeatCounter += loops;
            v.currentTime = ((v.currentTime % k.timeDuration) + k.timeDuration) % k.timeDuration;
            const event = this.createPlaybackEvent(v, k);
            v.playback._emitLoop(event);
            this.dispatchEvent('playbackloop', event);
          }
        }
        v.playback._setTime(v.currentTime);
        this.takeRootMotion(k, v, wraps, direction);
        this.emitCrossedMarkers(v, k, previousTime, v.currentTime, direction);
        this.emitCrossedFrames(v, k, previousTime, v.currentTime, direction);
        if (v.repeat !== 0 && v.repeatCounter >= v.repeat) {
          this.completePlayback(k, v);
        } else if (v.fadeOut > 0) {
          if (v.animateTime - v.fadeOutStart >= v.fadeOut) {
            this.stopAnimation(k.name, { reason: v.stopReason });
          }
        }
        if (v.fadeToDuration > 0) {
          const t = Math.min(1, (v.animateTime - v.fadeToStart) / v.fadeToDuration);
          v.weight = v.fadeFromWeight + (v.fadeTargetWeight - v.fadeFromWeight) * t;
          v.playback._setWeight(v.weight);
          if (t >= 1) {
            v.fadeToDuration = 0;
          }
        }
      }
    });
    if (rootMotionPlaybacks) {
      this.blendRootMotion(rootMotionPlaybacks);
    }
    if (this._gpuAnimation) {
      const activeCount = this._activeAnimations.size;
      let clip: Nullable<AnimationClip> = null;
      let time = 0;
      if (activeCount === 1) {
        const [[k, v]] = this._activeAnimations;
        // Baked poses keep the root motion a playback takes out of the pose
        if (!v.rootMotion) {
          clip = k;
          time = v.currentTime;
        }
      }
      this._gpuDriver ??= new GpuAnimationDriver(this);
      if (this._gpuDriver.update(clip, time, activeCount === 0)) {
        // Bank tracks pose the skinned meshes: no joint node to pose, no palette to write
        this._timelineTickers.forEach((ticker) => ticker(deltaInSeconds));
        return;
      }
    }
    // Update tracks
    this._activeTracks.forEach((v, k) => {
      v.forEach((alltracks) => {
        // Only deal with tracks which have not been removed
        const tracks = alltracks.filter(
          (track) => track.animation && this.isPlayingAnimation(track.animation.name)
        );
        if (tracks.length > 0) {
          const weights = tracks.map((track) =>
            this.playbackBlendWeight(this._activeAnimations.get(track.animation!)!)
          );
          const states = tracks.map((track) => {
            const info = this._activeAnimations.get(track.animation!)!;
            const t = (info.currentTime / track.animation!.timeDuration) * track.getDuration();
            const state = track.calculateState(k, t);
            if (info.rootMotion?.track === track) {
              lockRootState(info.rootMotion, track.animation!, state as Vector3);
            }
            return state;
          });
          const state = weightedAverage(weights, states, (a, b, t) => {
            return tracks[0].mixState(a, b, t);
          });
          tracks[0].applyState(k, state);
        }
      });
    });
    // Update rigs once before computing per-skin palettes.
    this._rigs.forEach((v) => {
      v.get()?.apply(deltaInSeconds);
    });
    this._skeletons.forEach((v) => {
      v.get()?.apply();
    });
    // Advance logical-clock timers (e.g. timeline `wait` steps) with the same delta time,
    // so they stay in sync with playback and pause/scale with the game clock.
    if (this._timelineTickers.size > 0) {
      this._timelineTickers.forEach((ticker) => ticker(deltaInSeconds));
    }
  }
  /**
   * Returns the root motion taken out of the pose since the last call, and starts over.
   *
   * @remarks
   * World space movement for the character, from the playbacks playing with
   * {@link PlayAnimationOptions.rootMotion}, blended as their poses are. It adds up over updates
   * until read, so read it regularly while such playbacks play, and drop what is not wanted. It is
   * worked out each {@link AnimationSet.update}, which runs before the frame's physics steps:
   * reading it in the first fixed update of a frame and moving the character controller by it
   * takes the frame's movement in that step.
   *
   * @param out - Receives the movement; a new vector when omitted.
   * @returns `out`
   */
  consumeRootMotion(out?: Vector3): Vector3 {
    out = out ?? new Vector3();
    out.set(this._rootMotion);
    this._rootMotion.setXYZ(0, 0, 0);
    return out;
  }
  /**
   * The root motion of a clip between two of its times, in world space as its root joint stands
   * now: how far the root joint moves from `startTime` to `endTime`, put through the current world
   * transform of the joint's parent. Zero when the clip does not move its root joint.
   *
   * @remarks
   * Reads the clip, not a playback, and does not loop: times outside the clip read its ends, and a
   * `startTime` after `endTime` reads the movement backward.
   *
   * @param name - Name of the clip.
   * @param startTime - Clip time it starts from, in seconds.
   * @param endTime - Clip time it ends at, in seconds.
   * @param out - Receives the movement; a new vector when omitted.
   * @param mode - Which part of the movement, as with {@link PlayAnimationOptions.rootMotion}.
   *   Default `'xyz'`.
   * @returns `out`
   */
  extractRootMotion(
    name: string,
    startTime: number,
    endTime: number,
    out?: Vector3,
    mode: AnimationRootMotionMode = 'xyz'
  ): Vector3 {
    out = out ?? new Vector3();
    const clip = this._animations[name];
    const source = clip ? this.resolveRootMotionSource(clip, mode) : null;
    if (!clip || !source) {
      return out.setXYZ(0, 0, 0);
    }
    const duration = clip.timeDuration;
    const from = Math.max(0, Math.min(duration, startTime));
    const to = Math.max(0, Math.min(duration, endTime));
    rootTrackDelta(source.track, clip, from, to, 0, false, out);
    return worldRootMotion(source, out, out);
  }
  /**
   * The joint a clip's root motion comes from: the rig's root joint when the clip moves it, the
   * humanoid hips otherwise; null for no root motion, or a clip moving neither.
   */
  private resolveRootMotionSource(
    clip: AnimationClip,
    mode: AnimationRootMotionMode | undefined
  ): RootMotionSource | null {
    if (mode !== 'xz' && mode !== 'xyz') {
      return null;
    }
    const rig = this.resolveClipRig(clip);
    if (!rig) {
      return null;
    }
    for (const node of [rig.rootJoint, rig.humanoidJointMapping?.body[HumanoidBodyRig.Hips]]) {
      const track = node ? clip.tracks?.get(node)?.find((t) => t instanceof NodeTranslationTrack) : null;
      if (track) {
        return { mode, node: node!, track: track as NodeTranslationTrack };
      }
    }
    return null;
  }
  /** Blend weight of a playback: its weight, faded in and out. */
  private playbackBlendWeight(info: ActiveAnimationInfo) {
    const fadeIn = info.fadeIn === 0 ? 1 : Math.min(1, info.animateTime / info.fadeIn);
    let fadeOut = 1;
    if (info.fadeOut !== 0) {
      fadeOut = 1 - (info.animateTime - info.fadeOutStart) / info.fadeOut;
    }
    return info.weight * fadeIn * fadeOut;
  }
  /** Works out a playback's root motion over the update that took it from its previous time. */
  private takeRootMotion(clip: AnimationClip, info: ActiveAnimationInfo, wraps: number, direction: 1 | -1) {
    const source = info.rootMotion;
    if (source) {
      rootTrackDelta(
        source.track,
        clip,
        info.previousTime,
        info.currentTime,
        wraps,
        direction < 0,
        info.rootDelta
      );
      worldRootMotion(source, info.rootDelta, info.rootDelta);
    }
  }
  /**
   * Adds the playbacks' root motion over the update to what {@link consumeRootMotion} returns.
   *
   * @remarks
   * Per root joint, every playback moving it shares in it by the weight its pose is blended with,
   * normalized as the pose is; those without root motion share with no movement. Playbacks that
   * ended during the update take part with their last movement.
   */
  private blendRootMotion(playbacks: [AnimationClip, ActiveAnimationInfo][]) {
    for (let i = 0; i < playbacks.length; i++) {
      const source = playbacks[i][1].rootMotion;
      // Each root joint once
      if (!source || playbacks.findIndex(([, info]) => info.rootMotion?.node === source.node) !== i) {
        continue;
      }
      const blendId = source.track.getBlendId();
      const sum = tmpRootC.setXYZ(0, 0, 0);
      let total = 0;
      for (const [clip, info] of playbacks) {
        const own = info.rootMotion?.node === source.node;
        if (!own && !clip.tracks?.get(source.node)?.some((track) => track.getBlendId() === blendId)) {
          continue;
        }
        const weight = Math.max(0, this.playbackBlendWeight(info));
        total += weight;
        if (own) {
          sum.addBy(Vector3.scale(info.rootDelta, weight, tmpRootA));
        }
      }
      if (total > 0) {
        this._rootMotion.addBy(sum.scaleBy(1 / total));
      }
    }
  }
  /**
   * Check whether an animation is currently playing.
   *
   * @param name - Optional animation name. If omitted, returns true if any animation is playing.
   * @returns True if playing; otherwise false.
   */
  isPlayingAnimation(name?: string) {
    if (name) {
      const animation = this._animations[name];
      return !!animation && this._activeAnimations.has(animation);
    }
    return this._activeAnimations.size > 0;
  }
  /**
   * Get an animation clip by name.
   *
   * Alias of `get(name)` returning a nullable type.
   *
   * @param name - Name of the animation.
   * @returns The clip if present; otherwise null.
   */
  getAnimationClip(name: string) {
    return this._animations[name] ?? null;
  }
  /**
   * Set the runtime blend weight for a currently playing animation.
   *
   * Has no effect if the clip is not active.
   *
   * @param name - Name of the playing animation.
   * @param weight - New weight value used during blending.
   */
  setAnimationWeight(name: string, weight: number) {
    const ani = this._animations[name];
    if (!ani) {
      console.error(`Animation ${name} not exists`);
      return;
    }
    const info = this._activeAnimations.get(ani);
    if (info) {
      info.weight = weight;
      info.targetWeight = weight;
      info.playback._setWeight(weight);
    }
  }
  /**
   * Create a playback handle without starting it.
   */
  createPlayback(name: string, options?: PlayAnimationOptions) {
    const ani = this._animations[name];
    if (!ani) {
      console.error(`Animation ${name} not exists`);
      return null;
    }
    return new AnimationPlayback(this, ani, options);
  }
  /**
   * Start an animation and return its playback handle.
   */
  play(name: string, options?: PlayAnimationOptions) {
    const playback = this.createPlayback(name, options);
    playback?.play();
    return playback;
  }
  /**
   * Get currently active playbacks.
   */
  getPlaybacks(name?: string) {
    const playbacks: AnimationPlayback[] = [];
    this._activeAnimations.forEach((info, clip) => {
      if (!name || clip.name === name) {
        playbacks.push(info.playback);
      }
    });
    return playbacks;
  }
  /**
   * Get the currently active playback for a clip.
   */
  getPlayback(name: string) {
    const clip = this._animations[name];
    return clip ? (this._activeAnimations.get(clip)?.playback ?? null) : null;
  }
  /**
   * Start (or update) playback of an animation clip.
   *
   * Behavior:
   * - If the clip is already playing, stops it first.
   * - Otherwise initializes playback state (repeat counter, speed, weight, initial time).
   * - Registers clip tracks and skeletons into the active sets for blending and application.
   *
   * @param name - Name of the animation to play.
   * @param options - Playback options (repeat, speedRatio, fadeIn).
   */
  playAnimation(name: string, options?: PlayAnimationOptions) {
    this.play(name, options);
  }
  /**
   * Start a previously created playback.
   * @internal
   */
  startPlayback(playback: AnimationPlayback) {
    const ani = playback.clip;
    if (!ani) {
      return;
    }
    const options = playback._getOptions();
    const fadeIn = Math.max(options?.fadeIn ?? 0, 0);
    const repeat = options?.repeat ?? 0;
    const speedRatio = playback.speedRatio;
    const weight = playback.weight;
    const rangeStart = ani.resolveTimeRef(options?.range?.start);
    const rangeEnd = ani.resolveTimeRef(options?.range?.end);
    const syncSource = this.resolvePlaybackSyncSource(options?.sync);
    const initialTime = this.computePlaybackInitialTime(
      ani,
      speedRatio,
      rangeStart,
      rangeEnd,
      options?.sync,
      syncSource
    );
    if (this.isPlayingAnimation(ani.name)) {
      this.stopAnimation(ani.name, { reason: 'replaced' });
    }
    playback._setState('playing');
    playback._setTime(initialTime);
    playback._setPreviousTime(initialTime);
    this._activeAnimations.set(ani, {
      playback,
      repeat,
      weight,
      targetWeight: weight,
      speedRatio,
      fadeIn,
      fadeOut: 0,
      repeatCounter: 0,
      currentTime: initialTime,
      previousTime: initialTime,
      rootMotion: this.resolveRootMotionSource(ani, options?.rootMotion),
      rootDelta: new Vector3(),
      animateTime: 0,
      fadeOutStart: 0,
      fadeToStart: 0,
      fadeToDuration: 0,
      fadeFromWeight: weight,
      fadeTargetWeight: weight,
      firstFrame: true,
      started: false,
      paused: false,
      stopReason: 'manual',
      completed: false,
      rangeStart,
      rangeEnd,
      driven: []
    });
    const driven = this._activeAnimations.get(ani)!.driven;
    ani.tracks?.forEach((v, k) => {
      let nodeTracks = this._activeTracks.get(k);
      if (!nodeTracks) {
        nodeTracks = new Map();
        this._activeTracks.set(k, nodeTracks);
      }
      for (const track of v) {
        const blendId = track.getBlendId();
        let blendedTracks = nodeTracks.get(blendId);
        if (!blendedTracks) {
          blendedTracks = [];
          nodeTracks.set(blendId, blendedTracks);
        }
        blendedTracks.push(track);
        track.acquireTarget(k, ani);
        driven.push([k, track]);
      }
    });
    ani.skeletons?.forEach((v, k) => {
      const rig = this.model.findSkeletonRigById(k);
      if (rig) {
        const refcount = this._activeRigs.get(rig);
        this._activeRigs.set(rig, refcount ? refcount + 1 : 1);
        rig.playing = true;
        return;
      }
      const binding = this.model.findSkinBindingById(k);
      if (binding) {
        const refcount = this._activeSkinBindings.get(binding);
        this._activeSkinBindings.set(binding, refcount ? refcount + 1 : 1);
        binding.playing = true;
        const rigRefcount = this._activeRigs.get(binding.rig);
        this._activeRigs.set(binding.rig, rigRefcount ? rigRefcount + 1 : 1);
        binding.rig.playing = true;
      }
    });
  }

  private resolvePlaybackSyncSource(sync: AnimationPlaybackSyncOptions | undefined) {
    if (!sync?.target) {
      return null;
    }
    const playback = this.resolveActivePlayback(sync.target);
    if (!playback) {
      return null;
    }
    const info = this._activeAnimations.get(playback.clip);
    return info?.playback === playback ? { playback, info, clip: playback.clip } : null;
  }

  private resolveActivePlayback(target: string): AnimationPlayback | null {
    const named = this.getPlayback(target);
    if (named) {
      return named;
    }
    for (const info of this._activeAnimations.values()) {
      if (info.playback.id === target) {
        return info.playback;
      }
    }
    return null;
  }

  private computePlaybackInitialTime(
    clip: AnimationClip,
    speedRatio: number,
    rangeStart: number | null,
    rangeEnd: number | null,
    sync: AnimationPlaybackSyncOptions | undefined,
    syncSource: { info: ActiveAnimationInfo; clip: AnimationClip } | null
  ) {
    const fallback = speedRatio < 0 ? (rangeEnd ?? rangeStart ?? clip.timeDuration) : (rangeStart ?? 0);
    if (!sync || !syncSource) {
      return fallback;
    }
    const destination = this.getPlaybackEffectiveRange(clip, rangeStart, rangeEnd);
    if (destination.duration <= 0) {
      return fallback;
    }
    const offset = Number.isFinite(sync.offset) ? (sync.offset ?? 0) : 0;
    const wrap = sync.wrap ?? true;
    if ((sync.mode ?? 'normalized') === 'time') {
      return this.constrainPlaybackTime(syncSource.info.currentTime + offset, destination, wrap);
    }
    const source = this.getPlaybackEffectiveRange(
      syncSource.clip,
      syncSource.info.rangeStart,
      syncSource.info.rangeEnd
    );
    if (source.duration <= 0) {
      return fallback;
    }
    const phase = (syncSource.info.currentTime - source.start) / source.duration + offset;
    return this.constrainPlaybackTime(destination.start + phase * destination.duration, destination, wrap);
  }

  private getPlaybackEffectiveRange(clip: AnimationClip, rangeStart: number | null, rangeEnd: number | null) {
    const start = rangeStart ?? 0;
    const end = rangeEnd ?? clip.timeDuration;
    return start <= end
      ? { start, end, duration: end - start }
      : { start: end, end: start, duration: start - end };
  }

  private constrainPlaybackTime(
    time: number,
    range: { start: number; end: number; duration: number },
    wrap: boolean
  ) {
    if (!Number.isFinite(time)) {
      return range.start;
    }
    if (!wrap) {
      return Math.max(range.start, Math.min(range.end, time));
    }
    if (time >= range.start && time < range.end) {
      return time;
    }
    const offset = (((time - range.start) % range.duration) + range.duration) % range.duration;
    return range.start + offset;
  }
  /**
   * Stop a playback handle.
   * @internal
   */
  stopPlayback(playback: AnimationPlayback, options?: StopAnimationOptions) {
    if (this._activeAnimations.get(playback.clip)?.playback === playback) {
      this.stopAnimation(playback.clip.name, options);
    }
  }
  /**
   * Pause a playback handle.
   * @internal
   */
  pausePlayback(playback: AnimationPlayback) {
    const info = this._activeAnimations.get(playback.clip);
    if (info?.playback === playback && !info.paused) {
      info.paused = true;
      playback._setState('paused');
      const event = this.createPlaybackEvent(info, playback.clip);
      playback._emitPause(event);
      this.dispatchEvent('playbackpause', event);
    }
  }
  /**
   * Resume a playback handle.
   * @internal
   */
  resumePlayback(playback: AnimationPlayback) {
    const info = this._activeAnimations.get(playback.clip);
    if (info?.playback === playback && info.paused) {
      info.paused = false;
      playback._setState('playing');
      const event = this.createPlaybackEvent(info, playback.clip);
      playback._emitResume(event);
      this.dispatchEvent('playbackresume', event);
    }
  }
  /**
   * Seek a playback handle.
   * @internal
   */
  seekPlayback(
    playback: AnimationPlayback,
    time: number,
    options?: { emitEvents?: boolean; apply?: boolean }
  ) {
    const clip = playback.clip;
    const info = this._activeAnimations.get(clip);
    const duration = clip.timeDuration;
    const clampedTime = duration > 0 ? Math.max(0, Math.min(duration, time)) : Math.max(0, time);
    const previousTime = info?.currentTime ?? playback.time;
    playback._setTime(clampedTime);
    // A seek moves nothing: root motion goes on from where it lands
    playback._setPreviousTime(clampedTime);
    if (info?.playback === playback) {
      info.currentTime = clampedTime;
      info.previousTime = clampedTime;
      if (options?.emitEvents) {
        const direction: 1 | -1 = clampedTime >= previousTime ? 1 : -1;
        this.emitCrossedMarkers(info, clip, previousTime, clampedTime, direction);
        this.emitCrossedFrames(info, clip, previousTime, clampedTime, direction);
      }
      if (options?.apply) {
        this.update(0);
      }
    }
  }
  /**
   * Set playback weight.
   * @internal
   */
  setPlaybackWeight(playback: AnimationPlayback, weight: number) {
    playback._setWeight(weight);
    const info = this._activeAnimations.get(playback.clip);
    if (info?.playback === playback) {
      info.weight = weight;
      info.targetWeight = weight;
    }
  }
  /**
   * Set playback speed ratio.
   * @internal
   */
  setPlaybackSpeedRatio(playback: AnimationPlayback, speedRatio: number) {
    playback._setSpeedRatio(speedRatio);
    const info = this._activeAnimations.get(playback.clip);
    if (info?.playback === playback) {
      info.speedRatio = speedRatio;
    }
  }
  /**
   * Fade playback weight to a target value.
   * @internal
   */
  fadePlaybackTo(playback: AnimationPlayback, weight: number, duration: number) {
    const info = this._activeAnimations.get(playback.clip);
    if (info?.playback === playback) {
      info.fadeFromWeight = info.weight;
      info.fadeTargetWeight = weight;
      info.targetWeight = weight;
      info.fadeToStart = info.animateTime;
      info.fadeToDuration = Math.max(duration, 0);
      if (info.fadeToDuration === 0) {
        info.weight = weight;
        playback._setWeight(weight);
      }
    } else {
      playback._setWeight(weight);
    }
  }
  private createPlaybackEvent(info: ActiveAnimationInfo, clip: AnimationClip): AnimationPlaybackEvent {
    return {
      playback: info.playback,
      animationSet: this,
      clip,
      time: info.currentTime,
      normalizedTime: clip.timeDuration > 0 ? info.currentTime / clip.timeDuration : 0
    };
  }
  private completePlayback(clip: AnimationClip, info: ActiveAnimationInfo) {
    if (info.completed) {
      return;
    }
    const event = this.createPlaybackEvent(info, clip);
    const completionFadeOut = Math.max(info.playback._getOptions().completionFadeOut ?? 0, 0);
    info.playback._setState('completed');
    info.playback._emitComplete(event);
    this.dispatchEvent('playbackcomplete', event);
    if (completionFadeOut > 0) {
      info.completed = true;
      info.fadeOut = completionFadeOut;
      info.fadeOutStart = info.animateTime;
      info.stopReason = 'completed';
      return;
    }
    this.stopAnimation(clip.name, { reason: 'completed' });
  }
  private emitCrossedMarkers(
    info: ActiveAnimationInfo,
    clip: AnimationClip,
    fromTime: number,
    toTime: number,
    direction: 1 | -1
  ) {
    for (const marker of this.getCrossedMarkers(clip, fromTime, toTime, direction)) {
      const event: AnimationMarkerEvent = {
        ...this.createPlaybackEvent(info, clip),
        marker,
        direction
      };
      info.playback._emitMarker(event);
      this.dispatchEvent('marker', event);
    }
  }
  private emitCrossedFrames(
    info: ActiveAnimationInfo,
    clip: AnimationClip,
    fromTime: number,
    toTime: number,
    direction: 1 | -1
  ) {
    for (const frame of info.playback._getWatchedFrames()) {
      const frameTime = frame / clip.frameRate;
      const crossed =
        direction >= 0
          ? this.crossedForward(fromTime, toTime, frameTime, clip.timeDuration)
          : this.crossedBackward(fromTime, toTime, frameTime, clip.timeDuration);
      if (crossed) {
        const event: AnimationFrameEvent = {
          ...this.createPlaybackEvent(info, clip),
          frame
        };
        info.playback._emitFrame(event);
        this.dispatchEvent('frame', event);
      }
    }
  }
  private getCrossedMarkers(
    clip: AnimationClip,
    fromTime: number,
    toTime: number,
    direction: 1 | -1
  ): AnimationMarker[] {
    return clip.markers.filter((marker) => {
      const markerTime = clip.resolveMarkerTime(marker);
      if (markerTime === null) {
        return false;
      }
      return direction >= 0
        ? this.crossedForward(fromTime, toTime, markerTime, clip.timeDuration)
        : this.crossedBackward(fromTime, toTime, markerTime, clip.timeDuration);
    });
  }
  private crossedForward(fromTime: number, toTime: number, targetTime: number, duration: number) {
    return toTime >= fromTime
      ? targetTime > fromTime && targetTime <= toTime
      : (duration > 0 && targetTime > fromTime && targetTime <= duration) || targetTime <= toTime;
  }
  private crossedBackward(fromTime: number, toTime: number, targetTime: number, duration: number) {
    return toTime <= fromTime
      ? targetTime < fromTime && targetTime >= toTime
      : (duration > 0 && targetTime < fromTime && targetTime >= 0) || targetTime >= toTime;
  }
  /**
   * Stop playback of an animation clip.
   *
   * Behavior:
   * - If `options.fadeOut > 0`, marks the clip for fade-out; actual removal occurs after fade completes.
   * - If `fadeOut` is 0 or omitted, immediately:
   *   - Removes the clip from active animations.
   *   - Unregisters its tracks from active track maps.
   *   - Decrements skeleton reference counts; resets and removes skeletons when refcount reaches 0.
   *
   * @param name - Name of the animation to stop.
   * @param options - Optional fade-out configuration.
   */
  stopAnimation(name: string, options?: StopAnimationOptions) {
    const ani = this._animations[name];
    if (!ani) {
      console.error(`Animation ${name} not exists`);
      return;
    }
    const info = this._activeAnimations.get(ani);
    if (info) {
      const fadeOut = Math.max(options?.fadeOut ?? 0, 0);
      const reason = options?.reason ?? 'manual';
      if (fadeOut !== 0) {
        info.fadeOut = fadeOut;
        info.fadeOutStart = -1;
        info.stopReason = reason;
        info.playback._setState('stopping');
      } else {
        this._activeAnimations.delete(ani);
        this._activeTracks.forEach((v) => {
          v.forEach((tracks, id) => {
            v.set(
              id,
              tracks.filter((track) => track.animation !== ani)
            );
          });
        });
        for (const [target, track] of info.driven) {
          track.releaseTarget(target, ani);
        }
        info.driven.length = 0;
        ani.skeletons?.forEach((v, k) => {
          const rig = this.model.findSkeletonRigById(k);
          if (rig) {
            const refcount = this._activeRigs.get(rig)!;
            if (refcount === 1) {
              rig.reset();
              this._activeRigs.delete(rig);
            } else {
              this._activeRigs.set(rig, refcount - 1);
            }
            return;
          }
          const binding = this.model.findSkinBindingById(k);
          if (binding) {
            const refcount = this._activeSkinBindings.get(binding)!;
            if (refcount === 1) {
              binding.reset();
              this._activeSkinBindings.delete(binding);
            } else {
              this._activeSkinBindings.set(binding, refcount - 1);
            }
            const rigRefcount = this._activeRigs.get(binding.rig)!;
            if (rigRefcount === 1) {
              binding.rig.reset();
              this._activeRigs.delete(binding.rig);
            } else {
              this._activeRigs.set(binding.rig, rigRefcount - 1);
            }
          }
        });
        const event: AnimationPlaybackStopEvent = {
          ...this.createPlaybackEvent(info, ani),
          reason
        };
        if (reason !== 'completed') {
          info.playback._setState('stopped');
        }
        info.playback._emitStop(event);
        this.dispatchEvent('playbackstop', event);
      }
    }
  }
  /**
   * Create a skeletal-only masked clip from an existing clip in this set.
   *
   * The generated clip is a regular `AnimationClip`: it contains cloned node transform tracks
   * for the selected rig joints and can be played/blended through the normal animation system.
   * Non-skeletal tracks are skipped by default.
   *
   * @param sourceName - Name of the source clip.
   * @param targetName - Name of the generated clip.
   * @param options - Humanoid semantic or joint-name based mask options.
   * @returns The generated clip, or null on failure.
   */
  createSkeletalMaskedAnimation(
    sourceName: string,
    targetName: string,
    options: SkeletalAnimationMaskOptions
  ): AnimationClip | null {
    const sourceClip = this.get(sourceName);
    if (!sourceClip) {
      console.error(`createSkeletalMaskedAnimation: animation '${sourceName}' not found`);
      return null;
    }
    const rig = this.resolveClipRig(sourceClip);
    if (!rig) {
      console.error(`createSkeletalMaskedAnimation: source animation must resolve to exactly one rig`);
      return null;
    }
    return createSkeletalMaskedAnimationClip(this, sourceClip, targetName, rig, options);
  }
  /**
   * Copy a humanoid animation clip from another AnimationSet into this one via humanoid rig mapping.
   *
   * Prerequisites:
   * - Both source and destination skeletons must have a non-null `humanoidJointMapping`.
   * - Joints are matched by shared `HumanoidBodyRig` / `HumanoidHandRig` keys instead of joint names.
   * - The source clip must exist in `sourceSet` and must be driven by exactly one skeleton.
   *
   * @param sourceSet - The AnimationSet to copy from.
   * @param animationName - Name of the clip to copy.
   * @param targetName - Name for the new clip in this set. Defaults to `animationName`.
   * @returns The newly created AnimationClip, or null on failure.
   */
  copyHumanoidAnimationFrom(
    sourceSet: AnimationSet,
    animationName: string,
    options?: CopyHumanoidAnimationOptions
  ): AnimationClip | null;
  copyHumanoidAnimationFrom(
    sourceSet: AnimationSet,
    animationName: string,
    targetName?: string,
    options?: CopyHumanoidAnimationOptions
  ): AnimationClip | null;
  copyHumanoidAnimationFrom(
    sourceSet: AnimationSet,
    animationName: string,
    targetNameOrOptions?: string | CopyHumanoidAnimationOptions,
    copyOptions?: CopyHumanoidAnimationOptions
  ): AnimationClip | null {
    const options =
      typeof targetNameOrOptions === 'string' ? (copyOptions ?? {}) : (targetNameOrOptions ?? {});
    const destName =
      typeof targetNameOrOptions === 'string' ? targetNameOrOptions : (options.targetName ?? animationName);
    const rootMotion = options.rootMotion ?? 'scaled';
    const hipsTranslation = options.hipsTranslation ?? 'scaled';
    const jointTranslations = options.jointTranslations ?? 'skip';
    const sourceClip = sourceSet.get(animationName);
    if (!sourceClip) {
      console.error(`copyHumanoidAnimationFrom: animation '${animationName}' not found in source set`);
      return null;
    }
    if (this._animations[destName]) {
      console.error(`copyHumanoidAnimationFrom: animation '${destName}' already exists in target set`);
      return null;
    }

    const srcSkeletonId = [...sourceClip.skeletons][0] ?? '';
    const srcSkeleton = sourceSet.resolveClipRig(sourceClip);
    if (!srcSkeleton) {
      console.error(
        `copyHumanoidAnimationFrom: source animation clip must resolve to exactly one humanoid rig`
      );
      return null;
    }

    // Check that source skeleton has humanoid mapping
    const srcHumanoidMapping = srcSkeleton.humanoidJointMapping;
    if (!srcHumanoidMapping) {
      console.error(`copyHumanoidAnimationFrom: source skeleton does not have a humanoid joint mapping`);
      return null;
    }

    const jointRemapsBySrcNode = new Map<SceneNode, JointRetargetRemap[]>();

    // Find a destination skeleton that has a humanoid mapping and share at least the body rig keys
    let srcJointsFiltered: SceneNode[] = [];
    let dstJointsFiltered: SceneNode[] = [];

    const dstSkeleton = this._rigs
      .map((ref) => ref.get())
      .find((sk) => {
        if (!sk) {
          return false;
        }
        // Check that destination skeleton has humanoid mapping
        const dstHumanoidMapping = sk.humanoidJointMapping;
        if (!dstHumanoidMapping) {
          return false;
        }
        const srcHips = srcHumanoidMapping.body[HumanoidBodyRig.Hips];
        const dstHips = dstHumanoidMapping.body[HumanoidBodyRig.Hips];
        if (!srcHips || !dstHips || !srcSkeleton.joints.includes(srcHips) || !sk.joints.includes(dstHips)) {
          return false;
        }

        // Collect matched (srcJoint, dstJoint) pairs via shared humanoid rig keys
        const srcMatched: SceneNode[] = [];
        const dstMatched: SceneNode[] = [];
        const addMatch = (srcJoint: SceneNode | undefined, dstJoint: SceneNode | undefined) => {
          if (srcJoint && dstJoint && srcSkeleton.joints.includes(srcJoint) && sk.joints.includes(dstJoint)) {
            srcMatched.push(srcJoint);
            dstMatched.push(dstJoint);
          }
        };

        // Match body rig joints
        for (const key of Object.keys(srcHumanoidMapping.body) as (keyof typeof srcHumanoidMapping.body)[]) {
          addMatch(srcHumanoidMapping.body[key], dstHumanoidMapping.body[key]);
        }

        // Match left hand rig joints only when both sides define them; skip silently if either is absent
        if (srcHumanoidMapping.leftHand && dstHumanoidMapping.leftHand) {
          for (const key of Object.keys(
            srcHumanoidMapping.leftHand
          ) as (keyof typeof srcHumanoidMapping.leftHand)[]) {
            addMatch(srcHumanoidMapping.leftHand[key], dstHumanoidMapping.leftHand[key]);
          }
        }

        // Match right hand rig joints only when both sides define them; skip silently if either is absent
        if (srcHumanoidMapping.rightHand && dstHumanoidMapping.rightHand) {
          for (const key of Object.keys(
            srcHumanoidMapping.rightHand
          ) as (keyof typeof srcHumanoidMapping.rightHand)[]) {
            addMatch(srcHumanoidMapping.rightHand[key], dstHumanoidMapping.rightHand[key]);
          }
        }

        if (srcMatched.length === 0) {
          return false;
        }

        srcJointsFiltered = srcMatched;
        dstJointsFiltered = dstMatched;
        return true;
      });

    if (!dstSkeleton) {
      console.error(
        `copyHumanoidAnimationFrom: no matching humanoid skeleton in target set for '${srcSkeletonId}'`
      );
      return null;
    }

    // Compute the world-space rotation of the parent chain above a motion node,
    // walking ALL ancestor nodes up to (but not including) the model root.
    // This must include non-joint nodes such as "Armature" in Mixamo rigs, which
    // carry a 90° X rotation that is NOT captured by humanoidRootRotation (which
    // only traverses nodes inside the skeleton joints list).
    function computeParentChainRotation(
      node: SceneNode,
      modelRoot: SceneNode,
      skeleton: SkeletonRig
    ): Quaternion {
      const result = Quaternion.identity();
      const jointSet = new Set(skeleton.joints);
      let p = node.parent;
      while (p && p !== modelRoot) {
        if (!jointSet.has(p)) {
          Quaternion.multiply(p.rotation, result, result);
        }
        p = p.parent;
      }
      return result;
    }

    // Rotation of the space a joint moves in, in the given pose of its rig: every ancestor up to
    // the model root, parent joints included, so a translation in that space can be taken to
    // model space.
    function computePoseParentRotation(
      node: SceneNode,
      modelRoot: SceneNode,
      skeleton: SkeletonRig,
      pose: (skeleton: SkeletonRig, node: SceneNode) => SkeletonBindPose
    ): Quaternion {
      const result = Quaternion.identity();
      const jointSet = new Set(skeleton.joints);
      for (let p = node.parent; p && p !== modelRoot; p = p.parent) {
        Quaternion.multiply(jointSet.has(p) ? pose(skeleton, p).rotation : p.rotation, result, result);
      }
      return result;
    }

    const srcHipsNode = srcSkeleton.humanoidJointMapping!.body[HumanoidBodyRig.Hips];
    const dstHipsNode = dstSkeleton.humanoidJointMapping!.body[HumanoidBodyRig.Hips];
    const srcRootNode = srcSkeleton.rootJoint ?? srcHipsNode;
    const dstRootNode = dstSkeleton.rootJoint ?? dstHipsNode;
    const hasSeparateHips = srcRootNode !== srcHipsNode && dstRootNode !== dstHipsNode;
    const srcRootRot = computeParentChainRotation(srcRootNode, sourceSet.model, srcSkeleton);
    const dstRootRot = computeParentChainRotation(dstRootNode, this._model, dstSkeleton);
    const rootTrackCandidate = findTranslationTrack(sourceClip.tracks.get(srcRootNode));
    const srcRootTranslationTrack =
      rootTrackCandidate && (!hasSeparateHips || isTranslationTrackAnimated(rootTrackCandidate))
        ? rootTrackCandidate
        : null;
    const srcAncestorTranslationTrackInfo = !srcRootTranslationTrack
      ? findAncestorTranslationTrack(sourceClip, srcRootNode, sourceSet.model, hasSeparateHips)
      : null;
    const srcMotionTrack = srcRootTranslationTrack ?? srcAncestorTranslationTrackInfo?.track ?? null;
    const srcMotionNode = srcRootTranslationTrack
      ? srcRootNode
      : srcAncestorTranslationTrackInfo
        ? srcAncestorTranslationTrackInfo.node
        : null;
    const srcMotionParentRot = srcMotionNode
      ? computeParentChainRotation(srcMotionNode, sourceSet.model, srcSkeleton)
      : srcRootRot;
    const rootTranslationRotation = Quaternion.multiply(Quaternion.inverse(dstRootRot), srcMotionParentRot);
    const resolveTranslationScale = (mode: HumanoidRootMotionScaleMode | undefined) =>
      typeof mode === 'number'
        ? mode
        : mode === 'none'
          ? 1
          : getHumanoidRootMotionScale(srcSkeleton, dstSkeleton);
    const rootTranslationScale =
      rootMotion === 'scaled' ? resolveTranslationScale(options.rootMotionScale) : 1;
    const hipsTranslationScale =
      hipsTranslation === 'scaled' ? resolveTranslationScale(options.hipsTranslationScale) : 1;
    const jointRemaps: JointRetargetRemap[] = [];
    const jointRemapsByDstSkeleton = new Map<SkeletonRig, JointRetargetRemap[]>([[dstSkeleton, jointRemaps]]);
    const srcSignSkeletons = sourceSet._rigs.map((ref) => ref.get()).filter((sk): sk is SkeletonRig => !!sk);
    const dstSignSkeletons = this._rigs.map((ref) => ref.get()).filter((sk): sk is SkeletonRig => !!sk);
    const humanoidRotationCorrection = getHumanoidRotationCorrection(
      srcSkeleton,
      dstSkeleton,
      srcSignSkeletons,
      dstSignSkeletons
    );
    const addJointRemap = (
      targetSkeleton: SkeletonRig,
      srcJoint: SceneNode | undefined,
      dstJoint: SceneNode | undefined,
      applyRotationCorrection = true
    ) => {
      if (
        !srcJoint ||
        !dstJoint ||
        !srcSkeleton.joints.includes(srcJoint) ||
        !targetSkeleton.joints.includes(dstJoint)
      ) {
        return;
      }
      const remap = createJointRetargetRemap(
        srcSkeleton,
        targetSkeleton,
        srcJoint,
        dstJoint,
        undefined,
        undefined,
        humanoidRotationCorrection ?? undefined,
        undefined,
        applyRotationCorrection ? (humanoidRotationCorrection ?? undefined) : undefined
      );
      let targetRemaps = jointRemapsByDstSkeleton.get(targetSkeleton);
      if (!targetRemaps) {
        targetRemaps = [];
        jointRemapsByDstSkeleton.set(targetSkeleton, targetRemaps);
      }
      targetRemaps.push(remap);
      let srcRemaps = jointRemapsBySrcNode.get(srcJoint);
      if (!srcRemaps) {
        srcRemaps = [];
        jointRemapsBySrcNode.set(srcJoint, srcRemaps);
      }
      srcRemaps.push(remap);
    };
    const addHumanoidMappingRemaps = (targetSkeleton: SkeletonRig) => {
      const targetMapping = targetSkeleton.humanoidJointMapping;
      if (!targetMapping) {
        return;
      }
      const applyRotationCorrection = targetSkeleton === dstSkeleton;
      for (const key of Object.keys(srcHumanoidMapping.body) as (keyof typeof srcHumanoidMapping.body)[]) {
        addJointRemap(
          targetSkeleton,
          srcHumanoidMapping.body[key],
          targetMapping.body[key],
          applyRotationCorrection
        );
      }
      if (srcHumanoidMapping.leftHand && targetMapping.leftHand) {
        for (const key of Object.keys(
          srcHumanoidMapping.leftHand
        ) as (keyof typeof srcHumanoidMapping.leftHand)[]) {
          addJointRemap(
            targetSkeleton,
            srcHumanoidMapping.leftHand[key],
            targetMapping.leftHand[key],
            applyRotationCorrection
          );
        }
      }
      if (srcHumanoidMapping.rightHand && targetMapping.rightHand) {
        for (const key of Object.keys(
          srcHumanoidMapping.rightHand
        ) as (keyof typeof srcHumanoidMapping.rightHand)[]) {
          addJointRemap(
            targetSkeleton,
            srcHumanoidMapping.rightHand[key],
            targetMapping.rightHand[key],
            applyRotationCorrection
          );
        }
      }
    };
    // Build remap for matched joint pairs
    for (let fi = 0; fi < srcJointsFiltered.length; fi++) {
      addJointRemap(dstSkeleton, srcJointsFiltered[fi], dstJointsFiltered[fi], true);
    }
    for (const targetSkeleton of dstSignSkeletons) {
      if (targetSkeleton !== dstSkeleton) {
        addHumanoidMappingRemaps(targetSkeleton);
      }
    }

    const dstClip = this.createAnimation(destName);
    if (!dstClip) {
      return null;
    }
    dstClip.timeDuration = sourceClip.timeDuration;
    dstClip.weight = sourceClip.weight;
    dstClip.autoPlay = sourceClip.autoPlay;

    copyMorphTargetGroupTracks(sourceClip, dstClip, this._model);

    for (const [targetSkeleton, targetRemaps] of jointRemapsByDstSkeleton) {
      if (targetRemaps.length === 0) {
        continue;
      }
      const hasCopyableTrack =
        targetSkeleton === dstSkeleton ||
        targetRemaps.some((remap) => {
          const srcTracks = sourceClip.tracks.get(remap.srcNode);
          if (!srcTracks) {
            return false;
          }
          for (const srcTrack of srcTracks) {
            if (srcTrack instanceof NodeRotationTrack || srcTrack instanceof NodeEulerRotationTrack) {
              return true;
            }
            if (
              srcTrack instanceof NodeTranslationTrack &&
              remap.srcNode !== srcRootNode &&
              srcTrack !== srcMotionTrack &&
              jointTranslations === 'preserve'
            ) {
              return true;
            }
            if (srcTrack instanceof NodeScaleTrack) {
              return true;
            }
          }
          return false;
        });
      if (!hasCopyableTrack) {
        continue;
      }
      dstClip.addSkeleton(targetSkeleton.persistentId);
      const targetRootNode =
        targetSkeleton.rootJoint ??
        targetSkeleton.humanoidJointMapping?.body[HumanoidBodyRig.Hips] ??
        targetRemaps[0].dstNode;
      const targetRootRot =
        targetRootNode === dstRootNode
          ? dstRootRot
          : computeParentChainRotation(targetRootNode, this._model, targetSkeleton);
      bakeHumanoidRotationTracks(
        sourceClip,
        srcSkeleton,
        targetSkeleton,
        srcRootRot,
        targetRootRot,
        dstClip,
        targetRemaps,
        humanoidRotationCorrection
      );
    }

    if (rootMotion !== 'none') {
      const dstRootBindPose = getRigBindPoseForNode(dstSkeleton, dstRootNode);
      let dstRootTrack: NodeTranslationTrack | null = null;
      if (rootMotion === 'locked') {
        dstRootTrack = createConstantTranslationTrack(dstRootBindPose.position);
      } else if (srcMotionTrack && srcMotionNode) {
        const srcMotionBindPose = getRigReferencePoseForNode(srcSkeleton, srcMotionNode);
        const rootMotionAxisLocks = options.lockRootMotionAxes ?? (hasSeparateHips ? { y: true } : undefined);
        const rootRemap = createTranslationRetargetRemap(
          srcMotionNode,
          dstRootNode,
          srcMotionBindPose.position,
          dstRootBindPose.position,
          dstSkeleton.joints.indexOf(dstRootNode),
          rootTranslationScale,
          rootTranslationRotation,
          humanoidRotationCorrection ?? undefined,
          rootMotionAxisLocks,
          humanoidRotationCorrection ?? undefined
        );
        dstRootTrack = retargetTranslationTrack(srcMotionTrack, rootRemap);
      } else {
        dstRootTrack = createConstantTranslationTrack(dstRootBindPose.position);
      }
      if (dstRootTrack) {
        dstRootTrack.name = srcMotionTrack?.name ?? 'translation';
        dstRootTrack.target = dstRootNode.persistentId;
        dstRootTrack.jointIndex = dstSkeleton.joints.indexOf(dstRootNode);
        dstClip.addTrack(dstRootNode, dstRootTrack);
      }
    }

    if (hasSeparateHips && hipsTranslation !== 'none') {
      const srcHipsTrack =
        findTranslationTrack(sourceClip.tracks.get(srcHipsNode)) ??
        (srcSkeleton.hasRetargetPose
          ? createConstantTranslationTrack(getRigBindPoseForNode(srcSkeleton, srcHipsNode).position)
          : null);
      const dstHipsBindPose = getRigBindPoseForNode(dstSkeleton, dstHipsNode);
      let dstHipsTrack: NodeTranslationTrack | null = null;
      if (hipsTranslation === 'locked') {
        dstHipsTrack = createConstantTranslationTrack(dstHipsBindPose.position);
      } else if (srcHipsTrack) {
        const srcHipsReferencePose = getRigReferencePoseForNode(srcSkeleton, srcHipsNode);
        // The hips move in the space of the root joint, which can be turned differently on each
        // rig (a Z-up root, say), so the motion is carried over through model space.
        const hipsTranslationRotation = Quaternion.multiply(
          Quaternion.inverse(
            computePoseParentRotation(dstHipsNode, this._model, dstSkeleton, getRigBindPoseForNode)
          ),
          computePoseParentRotation(srcHipsNode, sourceSet.model, srcSkeleton, getRigReferencePoseForNode)
        );
        const hipsRemap = createTranslationRetargetRemap(
          srcHipsNode,
          dstHipsNode,
          srcHipsReferencePose.position,
          dstHipsBindPose.position,
          dstSkeleton.joints.indexOf(dstHipsNode),
          hipsTranslationScale,
          hipsTranslationRotation,
          humanoidRotationCorrection ?? undefined,
          undefined,
          humanoidRotationCorrection ?? undefined
        );
        dstHipsTrack = retargetTranslationTrack(srcHipsTrack, hipsRemap);
      }
      if (dstHipsTrack) {
        dstHipsTrack.name = srcHipsTrack?.name ?? 'translation';
        dstHipsTrack.target = dstHipsNode.persistentId;
        dstHipsTrack.jointIndex = dstSkeleton.joints.indexOf(dstHipsNode);
        dstClip.addTrack(dstHipsNode, dstHipsTrack);
      }
    } else if (dstRootNode !== dstHipsNode && hipsTranslation !== 'none') {
      // Hips that are the source's root move as the whole character does, which the root joint
      // above the destination's hips takes; the hips rest under it. Keyed there, so they do not
      // keep where a clip played before left them.
      const dstHipsTrack = createConstantTranslationTrack(
        getRigBindPoseForNode(dstSkeleton, dstHipsNode).position
      );
      dstHipsTrack.name = 'translation';
      dstHipsTrack.target = dstHipsNode.persistentId;
      dstHipsTrack.jointIndex = dstSkeleton.joints.indexOf(dstHipsNode);
      dstClip.addTrack(dstHipsNode, dstHipsTrack);
    }

    for (const [srcNode, srcRemaps] of jointRemapsBySrcNode) {
      const srcTracks = sourceClip.tracks.get(srcNode);
      if (!srcTracks) {
        // Not every humanoid joint must have a track; skip silently
        continue;
      }
      for (const remap of srcRemaps) {
        const dstNode = remap.dstNode;
        for (const srcTrack of srcTracks) {
          let dstTrack: AnimationTrack;
          if (srcTrack instanceof NodeRotationTrack || srcTrack instanceof NodeEulerRotationTrack) {
            continue;
          } else if (srcTrack instanceof NodeTranslationTrack) {
            if (
              srcNode === srcRootNode ||
              (hasSeparateHips && srcNode === srcHipsNode) ||
              srcTrack === srcMotionTrack ||
              jointTranslations !== 'preserve'
            ) {
              continue;
            }
            dstTrack = retargetTranslationTrack(srcTrack, remap);
          } else if (srcTrack instanceof NodeScaleTrack) {
            dstTrack = new NodeScaleTrack(cloneInterpolator(srcTrack.interpolator));
          } else {
            console.warn(
              `copyHumanoidAnimationFrom: unsupported track type '${srcTrack.constructor.name}', skipping`
            );
            continue;
          }

          dstTrack.name = srcTrack.name;
          dstTrack.target = dstNode.persistentId;
          dstTrack.jointIndex = remap.dstJointIndex;
          dstClip.addTrack(dstNode, dstTrack);
        }
      }
    }

    return dstClip;
  }
  /**
   * Copy an animation clip from another AnimationSet into this one.
   *
   * Prerequisites:
   * - Both sets must reference skeletons with identical joint names and counts.
   * - The source clip must exist in `sourceSet`.
   *
   * @param sourceSet - The AnimationSet to copy from.
   * @param animationName - Name of the clip to copy.
   * @param targetName - Name for the new clip in this set. Defaults to `animationName`.
   * @param excludeJoint - Optional predicate; joints whose name returns true are excluded from
   *   skeleton structure matching.
   * @returns The newly created AnimationClip, or null on failure.
   *
   * @deprecated Use AnimationSet.copyHumanoidAnimationFrom instead.
   */
  copyAnimationFrom(
    sourceSet: AnimationSet,
    animationName: string,
    targetName?: string,
    excludeJoint?: (jointName: string) => boolean
  ): AnimationClip | null {
    const destName = targetName ?? animationName;
    const sourceClip = sourceSet.get(animationName);
    if (!sourceClip) {
      console.error(`copyAnimationFrom: animation '${animationName}' not found in source set`);
      return null;
    }
    if (this._animations[destName]) {
      console.error(`copyAnimationFrom: animation '${destName}' already exists in target set`);
      return null;
    }

    const srcSkeletonId = [...sourceClip.skeletons][0] ?? '';
    const srcSkeleton = sourceSet.resolveClipRig(sourceClip);
    if (!srcSkeleton) {
      console.error(`copyAnimationFrom: source animation clip must resolve to exactly one rig`);
      return null;
    }
    const nodeMap = new Map<object, SceneNode>();
    const jointRemapBySrcNode = new Map<object, JointRetargetRemap>();

    const jointsFiltered = srcSkeleton.joints.filter((j) => !excludeJoint?.(j.name));
    const srcRootNode = findRootJoint(jointsFiltered);
    if (!srcRootNode) {
      console.error(`copyAnimationFrom: cannot determine the root joint for source skeleton`);
      return null;
    }
    // Build filtered joint lists for matching (exclude joints rejected by filterJoint)
    const srcJointsFiltered = sortJoints(srcRootNode, jointsFiltered);
    if (!srcJointsFiltered) {
      console.error(`copyAnimationFrom: invalid source skeleton structure`);
      return null;
    }
    let dstJointsFiltered: SceneNode[] = [];
    const dstSkeleton = this._rigs
      .map((ref) => ref.get())
      .find((sk) => {
        if (!sk) {
          return false;
        }
        const jointsFiltered = sk.joints.filter((j) => !excludeJoint?.(j.name));
        if (jointsFiltered.length !== srcJointsFiltered.length) {
          return false;
        }
        const rootNode = findRootJoint(jointsFiltered);
        if (!rootNode) {
          return false;
        }
        const sortedJointsFiltered = sortJoints(rootNode, jointsFiltered);
        if (
          sortedJointsFiltered &&
          srcJointsFiltered.every((j, i) => j.name === sortedJointsFiltered[i].name)
        ) {
          dstJointsFiltered = sortedJointsFiltered;
          return true;
        }
        return false;
      });
    if (!dstJointsFiltered || !dstSkeleton) {
      console.error(`copyAnimationFrom: no matching skeleton in target set for '${srcSkeletonId}'`);
      return null;
    }
    // Build remap only for joints that pass the filter
    for (let fi = 0; fi < srcJointsFiltered.length; fi++) {
      const srcJoint = srcJointsFiltered[fi];
      const dstJoint = dstJointsFiltered[fi];
      nodeMap.set(srcJoint, dstJoint);
      jointRemapBySrcNode.set(
        srcJoint,
        createJointRetargetRemap(srcSkeleton, dstSkeleton, srcJoint, dstJoint)
      );
    }

    const dstClip = this.createAnimation(destName);
    if (!dstClip) {
      return null;
    }
    dstClip.timeDuration = sourceClip.timeDuration;
    dstClip.weight = sourceClip.weight;
    dstClip.autoPlay = sourceClip.autoPlay;

    // Register destination skeleton
    dstClip.addSkeleton(dstSkeleton.persistentId);
    copyMorphTargetGroupTracks(sourceClip, dstClip, this._model);

    for (const srcNode of srcJointsFiltered) {
      const srcTracks = sourceClip.tracks.get(srcNode);
      if (!srcTracks) {
        console.error(`copyAnimationFrom: no track for joint: ${srcNode.name}`);
        return null;
      }
      const dstNode = nodeMap.get(srcNode)!;
      const remap = jointRemapBySrcNode.get(srcNode)!;

      for (const srcTrack of srcTracks) {
        let dstTrack: AnimationTrack;
        if (srcTrack instanceof NodeRotationTrack) {
          dstTrack = retargetRotationTrack(srcTrack, remap);
        } else if (srcTrack instanceof NodeEulerRotationTrack) {
          dstTrack = retargetEulerToRotationTrack(srcTrack, remap);
        } else if (srcTrack instanceof NodeTranslationTrack) {
          dstTrack = retargetTranslationTrack(srcTrack, remap);
        } else if (srcTrack instanceof NodeScaleTrack) {
          dstTrack = new NodeScaleTrack(cloneInterpolator(srcTrack.interpolator));
        } else {
          console.warn(`copyAnimationFrom: unsupported track type '${srcTrack.constructor.name}', skipping`);
          continue;
        }

        dstTrack.name = srcTrack.name;
        dstTrack.target = dstNode.persistentId;
        dstTrack.jointIndex = remap.dstJointIndex;
        dstClip.addTrack(dstNode, dstTrack);
      }
    }

    return dstClip;

    function findRootJoint(joints: SceneNode[]) {
      let root: Nullable<SceneNode> = null;
      for (const joint of joints) {
        if (!root) {
          root = joint;
        }
        while (!root!.isParentOf(joint)) {
          root = root!.parent;
        }
        if (!root) {
          break;
        }
      }
      if (!root || !joints.includes(root)) {
        return null;
      }
      return root;
    }

    function sortJoints(root: SceneNode, joints: SceneNode[]): Nullable<SceneNode[]> {
      const ordered: SceneNode[] = [];
      const visited = new Set<SceneNode>();
      function visit(joint: SceneNode) {
        if (visited.has(joint)) {
          return true;
        }
        if (!joints.includes(joint)) {
          return false;
        }
        if (joint !== root) {
          visit(joint.parent!);
        }
        visited.add(joint);
        ordered.push(joint);
        return true;
      }
      for (const joint of joints) {
        if (!visit(joint)) {
          return null;
        }
      }
      return ordered;
    }
  }

  /**
   * Reset all skeleton modifiers
   */
  resetSkeletonModifiers() {
    for (const sk of this._skeletons) {
      for (const modifier of sk.get()!.modifiers) {
        modifier.reset();
      }
    }
  }

  /**
   * Dispose the animation set and release owned resources.
   *
   * - Disposes the weak reference to the model.
   * - Disposes all registered animation clips.
   * - Clears active animations, tracks, and skeleton references.
   */
  protected onDispose() {
    super.onDispose();
    this._gpuDriver?.dispose();
    this._gpuDriver = null;
    this._activeAnimations.forEach((info, ani) => {
      for (const [target, track] of info.driven) {
        track.releaseTarget(target, ani);
      }
    });
    for (const k in this._animations) {
      this._animations[k]!.dispose();
    }
    this._animations = {};
    this._activeAnimations.clear();
    this._activeSkinBindings.clear();
    this._activeRigs.clear();
    this._activeTracks.clear();
  }
}
