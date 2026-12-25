import { Vector3 } from '@zephyr3d/base';
import type { AnimationPlayback } from './animationset';

/**
 * Where a {@link RootMotionWarp} is: before its window, warping, or done.
 * @public
 */
export type RootMotionWarpState = 'waiting' | 'active' | 'ended';

// Lengths, in meters
/** Root motion shorter than this per axis counts as none */
const ROOT_MOTION_THRESHOLD = 2e-6;
/** Smaller per axis than this counts as zero */
const NEARLY_ZERO = 1e-6;
/** Squared lengths below this have no direction */
const DIRECTION_SQ = 1e-12;
/** Squared lengths below this have no direction, for unit vector components */
const UNIT_DIRECTION_SQ = 1e-8;

const UP = Vector3.axisPY();
const ACROSS = Vector3.axisPX();

const tmpTarget = new Vector3();
const tmpToTarget = new Vector3();
const tmpDelta = new Vector3();
const tmpTotal = new Vector3();
const tmpExtra = new Vector3();
const tmpNext = new Vector3();
const tmpAxisX = new Vector3();
const tmpAxisY = new Vector3();
const tmpAxisZ = new Vector3();
const tmpStep = new Vector3();
const tmpToWorld = new Vector3();
const tmpToRoot = new Vector3();
const tmpToWorldNorm = new Vector3();
const tmpToRootNorm = new Vector3();
const tmpFlatA = new Vector3();
const tmpFlatB = new Vector3();
const tmpSkewed = new Vector3();

function copyTo(out: Vector3, v: Vector3) {
  return out.setXYZ(v.x, v.y, v.z);
}

function isNearlyZero(v: Vector3, tolerance: number) {
  return Math.abs(v.x) <= tolerance && Math.abs(v.y) <= tolerance && Math.abs(v.z) <= tolerance;
}

/** Normalizes `v` in place when it is long enough to have a direction, and tells whether it was. */
function normalizeIfLong(v: Vector3, minLengthSq: number) {
  const lengthSq = v.magnitudeSq;
  if (lengthSq > minLengthSq) {
    v.scaleBy(1 / Math.sqrt(lengthSq));
    return true;
  }
  return false;
}

/** The direction of `v` into `out`, or zero when it is too short to have one. */
function safeNormal(v: Vector3, minLengthSq: number, out: Vector3) {
  out.set(v);
  if (!normalizeIfLong(out, minLengthSq)) {
    out.setXYZ(0, 0, 0);
  }
  return out;
}

/**
 * Axes with `x` along `axisX`, `z` as near `axisZ` as is square to `x`, and `y` from `z` to `x`
 * around them.
 */
function makeFromXZ(axisX: Vector3, axisZ: Vector3, x: Vector3, y: Vector3, z: Vector3) {
  safeNormal(axisX, UNIT_DIRECTION_SQ, x);
  safeNormal(axisZ, UNIT_DIRECTION_SQ, z);
  if (Math.abs(Math.abs(Vector3.dot(x, z)) - 1) <= 1e-8) {
    // Along each other: any axis across `x` does
    z.set(Math.abs(x.y) < 1 - 1e-4 ? UP : ACROSS);
  }
  safeNormal(Vector3.cross(z, x, y), UNIT_DIRECTION_SQ, y);
  Vector3.cross(x, y, z);
}

/** `v` in the axes `x`, `y`, `z`. */
function toAxes(v: Vector3, x: Vector3, y: Vector3, z: Vector3, out: Vector3) {
  return out.setXYZ(Vector3.dot(v, x), Vector3.dot(v, y), Vector3.dot(v, z));
}

function clampedAcos(value: number) {
  return Math.acos(Math.max(-1, Math.min(1, value)));
}

/**
 * Bends the step `delta` of a movement that has `total` left so that the movement ends at
 * `toTarget` instead: all three are offsets from where the movement is now.
 *
 * @remarks
 * In axes along `total`, the step's share of the way along it is scaled by how far the target lies
 * that way, and sheared across by the angles between the target and the way: over the rest of the
 * movement, the steps add up to the target.
 */
function warpTranslation(delta: Vector3, total: Vector3, toTarget: Vector3, out: Vector3) {
  out.setXYZ(0, 0, 0);
  if (isNearlyZero(delta, NEARLY_ZERO)) {
    return out;
  }
  const toRootNormalized = safeNormal(total, DIRECTION_SQ, tmpAxisX);
  if (toRootNormalized.magnitudeSq === 0) {
    // No movement left to bend
    return out;
  }
  // Axes looking along the movement, up as the second axis unless the movement goes mostly up
  let bestMatchDot = Math.abs(toRootNormalized.x);
  let secondary = UP;
  const upDot = Math.abs(toRootNormalized.y);
  if (upDot > bestMatchDot) {
    secondary = ACROSS;
    bestMatchDot = upDot;
  }
  if (Math.abs(toRootNormalized.z) > bestMatchDot) {
    secondary = UP;
  }
  const x = tmpAxisX;
  const y = tmpAxisY;
  const z = tmpAxisZ;
  makeFromXZ(toRootNormalized, secondary, x, y, z);

  const step = toAxes(delta, x, y, z, tmpStep);
  const toWorld = toAxes(toTarget, x, y, z, tmpToWorld);
  const toRoot = toAxes(total, x, y, z, tmpToRoot);
  const toWorldNorm = copyTo(tmpToWorldNorm, toWorld);
  normalizeIfLong(toWorldNorm, DIRECTION_SQ);
  const toRootNorm = copyTo(tmpToRootNorm, toRoot);
  normalizeIfLong(toRootNorm, DIRECTION_SQ);

  // Angle from the way to the target, turning toward the second axis
  const flatToWorld = tmpFlatA.setXYZ(toWorldNorm.x, toWorldNorm.y, 0);
  normalizeIfLong(flatToWorld, UNIT_DIRECTION_SQ);
  const flatToRoot = tmpFlatB.setXYZ(toRootNorm.x, toRootNorm.y, 0);
  normalizeIfLong(flatToRoot, UNIT_DIRECTION_SQ);
  let angleAcross = clampedAcos(Vector3.dot(flatToWorld, flatToRoot));
  if (flatToWorld.y < 0) {
    angleAcross = -angleAcross;
  }
  // Angle from the way to the target, turning toward the third axis
  const toWorldNoY = tmpFlatA.setXYZ(toWorldNorm.x, 0, toWorldNorm.z);
  normalizeIfLong(toWorldNoY, UNIT_DIRECTION_SQ);
  const toRootNoY = tmpFlatB.setXYZ(toRootNorm.x, 0, toRootNorm.z);
  normalizeIfLong(toRootNoY, UNIT_DIRECTION_SQ);
  let angleUp = clampedAcos(Vector3.dot(toWorldNoY, toRootNoY));
  if (toWorldNoY.z < 0) {
    angleUp = -angleUp;
  }

  const skewed = tmpSkewed.setXYZ(0, 0, 0);
  const toRootLength = toRoot.magnitude;
  const projectedScale = Vector3.dot(toWorld, toRootNorm) / toRootLength;
  if (projectedScale !== 0) {
    // Scale along the way, then shear toward the second and third axes
    const along = projectedScale * step.x;
    skewed.setXYZ(along, along * Math.tan(angleAcross) + step.y, along * Math.tan(angleUp) + step.z);
  } else if (toRootLength !== 0 && toWorld.magnitudeSq !== 0 && step.magnitudeSq !== 0) {
    // The target lies square to the way: step toward it, scaled by how far it is against the way
    const scale = toWorld.magnitude / toRootLength;
    Vector3.scale(toWorldNorm, scale * step.magnitude, skewed);
  }
  // Back from the axes
  return copyTo(out, Vector3.scale(x, skewed.x, tmpFlatA))
    .addBy(Vector3.scale(y, skewed.y, tmpFlatB))
    .addBy(Vector3.scale(z, skewed.z, tmpFlatA));
}

/**
 * Warps the root motion of a playback over a window of its clip, so that the character ends the
 * window at a target.
 *
 * @remarks
 * For clips that take the character to a point of the world, such as pulling up onto a ledge or
 * vaulting over a wall: the same clip then reaches ledges of other heights and walls at other
 * distances. Over the window, the movement the clip has left until the window's end is stretched
 * along its way and sheared toward the target, so it keeps its shape and ends at the target. When
 * the clip does not move the character within the window, the character is moved straight to the
 * target, easing in and out over the rest of the window.
 *
 * The target is where the window's end puts the point the root motion moves, the character's
 * position. Moving the target while the warp is on bends the rest of the window toward the new
 * one.
 *
 * Each time the root motion is read with {@link AnimationSet.consumeRootMotion}, pass it through
 * {@link RootMotionWarp.process} along with where the character stands, and move the character by
 * the result. The warp turns on with the first read after the playback reaches the window's start,
 * replacing the root motion of all playbacks while on. It ends with the first read after the
 * window's end, and when the playback stops or goes back in time, such as by looping or a seek
 * back.
 *
 * Moves only: it takes the movement of playbacks playing with
 * {@link PlayAnimationOptions.rootMotion}, in the same mode, and leaves turning to the script. It
 * bends whatever the clip does within the window, so a clip that sways in place, as idles do when
 * root motion comes from the hips, has its sway stretched toward the target, pulling the character
 * back and forth. Play actions that stay in place without root motion: the warp then counts the
 * clip as staying in place, and moves the character straight to the target.
 *
 * @example
 * ```ts
 * const playback = animationSet.play('climb', { repeat: 1, rootMotion: 'xyz' });
 * const warp = new RootMotionWarp(playback, 0.2, 1.1, ledgeTop);
 * warp.ignoreVertical = false;
 * // Each frame, after the animation set updated
 * const motion = animationSet.consumeRootMotion();
 * warp.process(motion, character.position);
 * character.position.addBy(motion);
 * ```
 *
 * @public
 */
export class RootMotionWarp {
  /** @internal */
  private readonly _playback: AnimationPlayback;
  /** @internal */
  private readonly _windowStart: number;
  /** @internal */
  private readonly _windowEnd: number;
  /** @internal */
  private readonly _target: Vector3;
  /** @internal */
  private _ignoreVertical: boolean;
  /** @internal */
  private _maxSpeedClampRatio: number;
  /** @internal */
  private _state: RootMotionWarpState;
  /** @internal Playback time at the last process, null before the first */
  private _lastTime: number | null;
  /** @internal Playback time the warp toward the current target started from */
  private _actualStartTime: number;
  /** @internal Where the character stood then */
  private readonly _startLocation: Vector3;
  /** @internal The clip's root motion over the whole window */
  private readonly _windowMotion: Vector3;
  /** @internal The target the warp is bending toward */
  private readonly _cachedTarget: Vector3;
  /**
   * Creates a warp for a playback.
   *
   * @param playback - The playback whose root motion is warped.
   * @param windowStart - Clip time the window starts at, in seconds.
   * @param windowEnd - Clip time the window ends at, in seconds, where the character reaches the
   *   target.
   * @param target - Where the window's end puts the character, in world space.
   */
  constructor(playback: AnimationPlayback, windowStart: number, windowEnd: number, target: Vector3) {
    this._playback = playback;
    this._windowStart = windowStart;
    this._windowEnd = windowEnd;
    this._target = new Vector3(target);
    this._ignoreVertical = true;
    this._maxSpeedClampRatio = 0;
    this._state = 'waiting';
    this._lastTime = null;
    this._actualStartTime = 0;
    this._startLocation = new Vector3();
    this._windowMotion = new Vector3();
    this._cachedTarget = new Vector3();
  }
  /** The playback whose root motion is warped. */
  get playback() {
    return this._playback;
  }
  /** Clip time the window starts at, in seconds. */
  get windowStart() {
    return this._windowStart;
  }
  /** Clip time the window ends at, in seconds. */
  get windowEnd() {
    return this._windowEnd;
  }
  /**
   * Where the window's end puts the character, in world space. Changing it, in place or by
   * setting it, bends the rest of the window toward the new one.
   */
  get target(): Vector3 {
    return this._target;
  }
  set target(value: Vector3) {
    this._target.set(value);
  }
  /**
   * Whether the target's height is left out, default true: the warp aims at the target's spot at
   * the character's own height, which flattens any rise or fall of the clip within the window. For
   * movement across the ground; turn it off for clips that climb or drop, such as pulling up onto a
   * ledge, to reach the target's height.
   */
  get ignoreVertical() {
    return this._ignoreVertical;
  }
  set ignoreVertical(value: boolean) {
    this._ignoreVertical = !!value;
  }
  /**
   * How many times faster than the clip the warped movement may go, 0 (default) for no limit. A
   * target much farther than the clip goes is then reached later instead of with a lunge.
   */
  get maxSpeedClampRatio() {
    return this._maxSpeedClampRatio;
  }
  set maxSpeedClampRatio(value: number) {
    this._maxSpeedClampRatio = Math.max(0, value);
  }
  /** Whether the warp waits for its window, is warping, or is done. */
  get state() {
    return this._state;
  }
  /**
   * Warps root motion read from the playback's animation set.
   *
   * @remarks
   * Pass each movement read with {@link AnimationSet.consumeRootMotion}: the warp works out its
   * part of the playback from the times the playback went through since the last call. While the
   * warp is on, the movement is replaced by the warped one; otherwise it is left as is.
   *
   * @param motion - The root motion read; receives the warped root motion.
   * @param position - Where the character stands, in world space, before moving by `motion`.
   * @returns `motion`
   */
  process(motion: Vector3, position: Vector3): Vector3 {
    if (this._state === 'ended') {
      return motion;
    }
    const playback = this._playback;
    const previous = this._lastTime ?? playback.previousTime;
    const current = playback.time;
    this._lastTime = current;
    if (playback.state === 'stopped' || previous >= this._windowEnd || current < previous) {
      this._state = 'ended';
      return motion;
    }
    const animationSet = playback.animationSet;
    const name = playback.clip.name;
    const mode = playback.rootMotion;
    if (this._state === 'waiting' && previous >= this._windowStart) {
      this._state = 'active';
      this._actualStartTime = previous;
      this._startLocation.set(position);
      this._cachedTarget.set(this._target);
      animationSet.extractRootMotion(name, this._windowStart, this._windowEnd, this._windowMotion, mode);
    }
    if (this._state !== 'active') {
      return motion;
    }
    if (!this._target.equalsTo(this._cachedTarget, NEARLY_ZERO)) {
      // A new target: bend toward it from here
      this._cachedTarget.set(this._target);
      this._actualStartTime = previous;
      this._startLocation.set(position);
    }
    const end = this._windowEnd;
    const target = copyTo(tmpTarget, this._target);
    if (this._ignoreVertical) {
      target.y = position.y;
    }
    const extra = tmpExtra.setXYZ(0, 0, 0);
    if (current > end) {
      // On past the window's end, as the clip goes
      animationSet.extractRootMotion(name, end, current, extra, mode);
    }
    if (!isNearlyZero(this._windowMotion, ROOT_MOTION_THRESHOLD)) {
      // The clip moves the character in the window: bend its movement
      const delta = animationSet.extractRootMotion(name, previous, Math.min(current, end), tmpDelta, mode);
      if (!isNearlyZero(delta, ROOT_MOTION_THRESHOLD)) {
        const total = animationSet.extractRootMotion(name, previous, end, tmpTotal, mode);
        const toTarget = Vector3.sub(target, position, tmpToTarget);
        if (this._ignoreVertical) {
          toTarget.y = 0;
        }
        warpTranslation(delta, total, toTarget, motion).addBy(extra);
        if (this._maxSpeedClampRatio > 0) {
          if (this._ignoreVertical) {
            const maxLength = Math.hypot(delta.x, delta.z) * this._maxSpeedClampRatio;
            const lengthSq = motion.x * motion.x + motion.z * motion.z;
            if (maxLength < NEARLY_ZERO) {
              motion.x = 0;
              motion.z = 0;
            } else if (lengthSq > maxLength * maxLength) {
              const scale = maxLength / Math.sqrt(lengthSq);
              motion.x *= scale;
              motion.z *= scale;
            }
          } else {
            const maxLength = delta.magnitude * this._maxSpeedClampRatio;
            if (maxLength < NEARLY_ZERO) {
              motion.setXYZ(0, 0, 0);
            } else if (motion.magnitudeSq > maxLength * maxLength) {
              motion.scaleBy(maxLength / motion.magnitude);
            }
          }
        }
      }
    } else {
      // The clip stays in place in the window: move to the target, easing in and out
      const toTarget = Vector3.sub(target, position, tmpToTarget);
      if (isNearlyZero(toTarget, NEARLY_ZERO)) {
        motion.setXYZ(0, 0, 0);
      } else {
        let alpha = Math.max(
          0,
          Math.min(1, (current - this._actualStartTime) / (end - this._actualStartTime))
        );
        alpha = alpha * alpha * (3 - 2 * alpha);
        const next = Vector3.lerp(this._startLocation, target, alpha, tmpNext);
        if (this._ignoreVertical) {
          next.y = position.y;
        }
        const length = Vector3.distance(next, position);
        Vector3.scale(toTarget.inplaceNormalize(), length, motion).addBy(extra);
      }
    }
    return motion;
  }
}
