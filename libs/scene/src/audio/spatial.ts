import { Vector3 } from '@zephyr3d/base';
import type { Matrix4x4 } from '@zephyr3d/base';
import type { SpatialPose } from './attenuation';

/** Speed of sound in air at sea level, meters per second */
export const SPEED_OF_SOUND = 330;
/** Pitch changes the Doppler effect is held within, as a factor */
const MIN_DOPPLER_SCALE = 0.4;
const MAX_DOPPLER_SCALE = 2;

/**
 * Makes a pose to place sounds by.
 * @internal
 */
export function createPose(): SpatialPose {
  return {
    position: new Vector3(0, 0, 0),
    right: new Vector3(1, 0, 0),
    up: new Vector3(0, 1, 0),
    back: new Vector3(0, 0, 1)
  };
}

/**
 * Sets a pose from a world matrix: its position in meters and its axes with scale and shear
 * removed, keeping the -Z axis the matrix faces along.
 *
 * @param pose - Receives the pose
 * @param m - World matrix
 * @param metersPerUnit - Meters in a world unit
 *
 * @internal
 */
export function poseFromMatrix(pose: SpatialPose, m: Matrix4x4, metersPerUnit: number) {
  pose.position.setXYZ(m[12] * metersPerUnit, m[13] * metersPerUnit, m[14] * metersPerUnit);
  orthonormalize(pose, m[8], m[9], m[10], m[4], m[5], m[6]);
  return pose;
}

/**
 * Sets a pose from a position, in world units, and the directions it faces and has up.
 * @internal
 */
export function poseFromVectors(
  pose: SpatialPose,
  position: Vector3,
  forward: Vector3,
  up: Vector3,
  metersPerUnit: number
) {
  pose.position.setXYZ(position.x * metersPerUnit, position.y * metersPerUnit, position.z * metersPerUnit);
  orthonormalize(pose, -forward.x, -forward.y, -forward.z, up.x, up.y, up.z);
  return pose;
}

/**
 * Direction of a place seen from a pose, in the pose's own axes, as a unit vector: what a panner
 * at the origin facing -Z with +Y up takes. Straight ahead when the place is at the pose.
 *
 * @internal
 */
export function directionInPose(pose: SpatialPose, point: Vector3, out: Vector3) {
  const dx = point.x - pose.position.x;
  const dy = point.y - pose.position.y;
  const dz = point.z - pose.position.z;
  const x = dx * pose.right.x + dy * pose.right.y + dz * pose.right.z;
  const y = dx * pose.up.x + dy * pose.up.y + dz * pose.up.z;
  const z = dx * pose.back.x + dy * pose.back.y + dz * pose.back.z;
  const len = Math.hypot(x, y, z);
  return len > 1e-6 ? out.setXYZ(x / len, y / len, z / len) : out.setXYZ(0, 0, -1);
}

/**
 * Factor the Doppler effect changes the pitch of a moving sound by, heard by a moving listener.
 *
 * @param listener - Position of the listener, meters
 * @param listenerVelocity - Its velocity, meters per second
 * @param source - Position of the sound
 * @param sourceVelocity - Its velocity
 * @param intensity - Scales the change: 0 for none, 1 for real
 * @param speedOfSound - Meters per second
 * @returns The factor, held between 0.4 and 2
 *
 * @internal
 */
export function dopplerPitchScale(
  listener: Vector3,
  listenerVelocity: Vector3,
  source: Vector3,
  sourceVelocity: Vector3,
  intensity: number,
  speedOfSound = SPEED_OF_SOUND
) {
  let dx = listener.x - source.x;
  let dy = listener.y - source.y;
  let dz = listener.z - source.z;
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-8) {
    return 1;
  }
  dx /= len;
  dy /= len;
  dz /= len;
  // Speeds along the line between them: the source towards the listener, the listener away
  const sourceToward = sourceVelocity.x * dx + sourceVelocity.y * dy + sourceVelocity.z * dz;
  const listenerAway = listenerVelocity.x * dx + listenerVelocity.y * dy + listenerVelocity.z * dz;
  const inv = 1 - (sourceToward - listenerAway) / speedOfSound;
  const scale = inv > 1e-6 ? 1 / inv : MAX_DOPPLER_SCALE;
  const final = (scale - 1) * intensity + 1;
  return Math.min(Math.max(final, MIN_DOPPLER_SCALE), MAX_DOPPLER_SCALE);
}

/**
 * Moves a value towards a target at a speed: a fraction `dt * speed` of the way each step.
 * Reaches the target at once when the speed is 0 or less.
 * @internal
 */
export function interpTo(current: number, target: number, dt: number, speed: number) {
  if (speed <= 0) {
    return target;
  }
  const dist = target - current;
  if (dist * dist < 1e-8) {
    return target;
  }
  return current + dist * Math.min(Math.max(dt * speed, 0), 1);
}

/** Sets the axes of a pose from a back and an up direction, made unit and square to each other */
function orthonormalize(
  pose: SpatialPose,
  bx: number,
  by: number,
  bz: number,
  ux: number,
  uy: number,
  uz: number
) {
  let len = Math.hypot(bx, by, bz);
  if (len < 1e-12) {
    bx = 0;
    by = 0;
    bz = 1;
  } else {
    bx /= len;
    by /= len;
    bz /= len;
  }
  // Up made square to back
  const d = ux * bx + uy * by + uz * bz;
  ux -= bx * d;
  uy -= by * d;
  uz -= bz * d;
  len = Math.hypot(ux, uy, uz);
  if (len < 1e-12) {
    // Up along back: any square direction
    if (Math.abs(by) < 0.9) {
      ux = -bx * by;
      uy = 1 - by * by;
      uz = -bz * by;
    } else {
      ux = 1 - bx * bx;
      uy = -by * bx;
      uz = -bz * bx;
    }
    len = Math.hypot(ux, uy, uz);
  }
  ux /= len;
  uy /= len;
  uz /= len;
  // Right = up x back
  pose.back.setXYZ(bx, by, bz);
  pose.up.setXYZ(ux, uy, uz);
  pose.right.setXYZ(uy * bz - uz * by, uz * bx - ux * bz, ux * by - uy * bx);
}
