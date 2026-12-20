// Core simulation ported from JobExecuteSimulation in SPCRJointDynamicsJob.cs.

import {
  Quaternion,
  Vector3,
  Vector4,
  Matrix4x4,
  degree2radian,
  radian2degree,
  clamp01,
  smoothStep
} from '@zephyr3d/base';
import {
  EPSILON,
  ConstraintType,
  type PointR,
  type PointRW,
  type Constraint,
  type ColliderR,
  type ColliderRW,
  type GrabberR,
  type GrabberRW,
  type AngleLimitConfig,
  type FlatPlane
} from './types';
import {
  pushoutFromCollider,
  pushInFromCollider,
  collisionDetection,
  checkSurfaceCollision,
  type CollisionResult,
  type LineCollisionResult,
  type SurfaceCheckResult
} from './collision';

const AXIS_Y = new Vector3(0, 1, 0);
const _computeCapsuleAxis = new Vector3();
const _computeCapsuleHalfDir = new Vector3();
const _applySystemTransformOffset = new Vector3();
const _applySystemTransformRotated = new Vector3();
const _broadPhaseSegmentDir = new Vector3();
const _broadPhaseToCenter = new Vector3();
const _broadPhaseClosestPoint = new Vector3();
const _broadPhaseDelta = new Vector3();
// Scratch values of the per-step passes below. The passes run once per controller per sub-step
// (constraintUpdate once per relaxation), so keeping their temporaries here instead of creating
// them on every call removes thousands of short-lived typed arrays a frame. None of them escapes
// the call that fills it.
const AXIS_X = new Vector3(1, 0, 0);
const AXIS_Z = new Vector3(0, 0, 1);
const _simRootSlideOffset = new Vector3();
const _simRootDeltaSlide = new Vector3();
const _simRotateAxis = new Vector3();
const _simRootRotationOffset = new Quaternion();
const _simRootDeltaRot = new Quaternion();
const _colliderCurPos = new Vector3();
const _colliderCurDir = new Quaternion();
const _pass1CurrentTransformPos = new Vector3();
const _pass1MoveDir = new Vector3();
const _pass1ExtForce = new Vector3();
const _pass1Displacement = new Vector3();
const _pass1Restore = new Vector3();
const _pass1TempVec0 = new Vector3();
const _pass1TempVec1 = new Vector3();
const _pass1PlaneOffset = new Vector3();
const _pass1AirStep = new Vector3();
const _pass1PushResult: CollisionResult = { hit: false, point: new Vector3() };
const _surfaceResult: SurfaceCheckResult = {
  hit: false,
  intersectionPoint: new Vector3(),
  pushOut: new Vector3(),
  pointOnCollider: new Vector3(),
  radius: 0
};
const _surfaceTriCenter = new Vector3();
const _surfacePushDir = new Vector3();
const _surfaceCenterToPt = new Vector3();
const _surfaceIntersectToPt = new Vector3();
const _surfacePushVec = new Vector3();
const _postFixDelta = new Vector3();
const _constraintDirection = new Vector3();
const _constraintDirN = new Vector3();
const _constraintDisp = new Vector3();
const _constraintScaledDisp = new Vector3();
const _constraintPointResultA: CollisionResult = { hit: false, point: new Vector3() };
const _constraintPointResultB: CollisionResult = { hit: false, point: new Vector3() };
const _constraintLineResult: LineCollisionResult = {
  hit: false,
  pointOnLine: new Vector3(),
  pointOnCollider: new Vector3(),
  radius: 0
};
const _constraintPushout = new Vector3();
const _constraintSegment = new Vector3();
const _constraintPointToA = new Vector3();
const _constraintPointToB = new Vector3();
const _constraintPushN = new Vector3();
const _constraintPushVec = new Vector3();
const _pass2CurTransformPos = new Vector3();
const _pass2FakeWindOffset = new Vector3();
const _pass2LookAt = new Matrix4x4();
const _pass2Col = new Vector4();
const _pass2Col1 = new Vector3();
const _twistAxis = new Vector3();
const _twistTargetDir = new Vector3();
const _twistInitialNoTwist = new Quaternion();
const _twistInitialAxis = new Vector3();
const _twistSwingDelta = new Quaternion();
const _twistNoTwist = new Quaternion();
const _sceneParentRotation = new Quaternion();
const _applyDirection = new Vector3();
const _applyChildDir = new Vector3();
const _applyAimVec = new Vector3();
const _applyTargetDir = new Vector3();
const _applyAimRot = new Quaternion();
const _applyAimed = new Quaternion();
const _applyLocalRot = new Quaternion();
const _applyWorldRot = new Quaternion();
const _applyInvParent = new Quaternion();
const _applyEffectiveLocal = new Quaternion();
const _applyTargetLocalAxis = new Vector3();
let _applyComputed = new Uint8Array(0);
const _angleBoneDir = new Vector3();
const _angleParentBoneDir = new Vector3();
const _angleAxis = new Vector3();
const _angleRotation = new Quaternion();
const _angleRotated = new Vector3();

/**
 * Parameters for a single simulation step.
 *
 * @public
 */
export interface SimulationParams {
  /** If true, skip force integration (only apply root motion and output positions) */
  isPaused: boolean;
  /** Frame delta time in seconds (will be subdivided by subSteps) */
  stepTime: number;
  /** Number of substeps per frame. Higher = more stable simulation */
  subSteps: number;
  /** Current root bone world position */
  rootPosition: Vector3;
  /** Previous frame's root bone world position (for root motion limiting) */
  previousRootPosition: Vector3;
  /** Max world-space root slide distance retained after root motion. -1 = no limit */
  rootSlideLimit: number;
  /** Current root bone world rotation */
  rootRotation: Quaternion;
  /** Previous frame's root bone world rotation */
  previousRootRotation: Quaternion;
  /** Max root rotation angle (degrees) per substep. -1 = no limit */
  rootRotateLimit: number;
  /** Global wind force vector */
  windForce: Vector3;
  /**
   * Velocity of the air at each point (in the order of the points) in world space, units per
   * second; still air when absent. The damping is drag through the air, so it pulls the points'
   * velocity toward this rather than toward rest.
   */
  airVelocities?: readonly Vector3[];
  /** Enable triangle-based surface collision */
  enableSurfaceCollision: boolean;
  /** Triangle indices for surface collision (6 per quad: 2 triangles, 3 indices each) */
  surfaceConstraints: number[];
  /** Number of constraint relaxation iterations per substep */
  relaxation: number;
  /** Upper limit for horizontal/shear shrink power */
  constraintShrinkLimit: number;
  /** Blend ratio between physics and animation [0-1]. 0 = full physics */
  blendRatio: number;
  /** Enable sinusoidal fake wave on leaf bones */
  isFakeWave: boolean;
  /** Fake wave speed (frequency accumulation rate) */
  fakeWaveSpeed: number;
  /** Fake wave global amplitude */
  fakeWavePower: number;
  /** Current fake wave phase counter (accumulated across frames) */
  fakeWaveCounter: number;
  /** Global scale multiplier for all collider radii */
  collisionScale: number;
  /** Enable broad-phase pruning before precise collision checks */
  enableBroadPhase: boolean;
}

/**
 * Run the full simulation step. Mutates `pointsRW` and `collidersRW` in place.
 * Returns `{ positionsToTransform, fakeWaveCounter }`.
 *
 * @param positionsToTransform - Optional array that receives the output positions. Vectors already
 *   in it are overwritten in place and missing ones are created, so passing the array returned by
 *   the previous call avoids allocating the output every frame. A new array is used when omitted.
 *
 * @public
 */
export function simulate(
  params: SimulationParams,
  pointsR: readonly PointR[],
  pointsRW: PointRW[],
  constraints: readonly Constraint[],
  collidersR: readonly ColliderR[],
  collidersRW: ColliderRW[],
  grabbersR: readonly GrabberR[],
  grabbersRW: readonly GrabberRW[],
  movableLimitTargets: readonly Vector3[],
  flatPlanes: readonly FlatPlane[],
  positionsToTransform?: Vector3[]
): { positionsToTransform: Vector3[]; fakeWaveCounter: number } {
  const pointCount = pointsR.length;
  if (!positionsToTransform) {
    positionsToTransform = new Array(pointCount);
  } else if (positionsToTransform.length > pointCount) {
    positionsToTransform.length = pointCount;
  }

  let subSteps = params.subSteps;
  if (params.isPaused) {
    subSteps = 1;
  }

  let fakeWaveFreq = params.fakeWaveCounter;

  const rootSlideOffset = _simRootSlideOffset.setXYZ(0, 0, 0);
  const rootDeltaSlide = Vector3.sub(params.rootPosition, params.previousRootPosition, _simRootDeltaSlide);
  const rootDeltaSlideLen = rootDeltaSlide.magnitude;
  if (params.rootSlideLimit >= 0 && rootDeltaSlideLen > params.rootSlideLimit) {
    Vector3.scale(
      rootDeltaSlide,
      (1.0 - params.rootSlideLimit / rootDeltaSlideLen) / subSteps,
      rootSlideOffset
    );
  }

  const rootRotationOffset = _simRootRotationOffset.identity();
  const rootDeltaRot = Quaternion.multiply(
    params.rootRotation,
    Quaternion.inverse(params.previousRootRotation, _simRootDeltaRot),
    _simRootDeltaRot
  );
  let rotateAngle = Math.acos(Math.max(-1, Math.min(1, rootDeltaRot.w))) * 2.0 * (180 / Math.PI);
  if (rotateAngle > 180) {
    rotateAngle -= 360;
  }

  if (params.rootRotateLimit >= 0 && Math.abs(rotateAngle) > params.rootRotateLimit) {
    // Extract the rotation axis from the delta quaternion.
    const sinHalf = Math.sqrt(Math.max(0, 1 - rootDeltaRot.w * rootDeltaRot.w));
    const rotateAxis =
      sinHalf > 0.0001
        ? _simRotateAxis.setXYZ(rootDeltaRot.x / sinHalf, rootDeltaRot.y / sinHalf, rootDeltaRot.z / sinHalf)
        : _simRotateAxis.setXYZ(0, 1, 0);
    let angle = rotateAngle > 0 ? rotateAngle - params.rootRotateLimit : rotateAngle + params.rootRotateLimit;
    angle /= subSteps;
    Quaternion.fromAxisAngle(rotateAxis, degree2radian(angle), rootRotationOffset);
  }

  if (params.isPaused) {
    rootSlideOffset.set(rootDeltaSlide);
    rootRotationOffset.set(rootDeltaRot);
  }

  const stepTime = params.stepTime / subSteps;

  for (let iSubStep = 1; iSubStep <= subSteps; iSubStep++) {
    const stepDelta = iSubStep / subSteps;
    const stepTime_x2_half = stepTime * stepTime * 0.5;

    colliderUpdate(collidersR, collidersRW, stepDelta);
    pointUpdatePass1(
      pointsR,
      pointsRW,
      stepDelta,
      stepTime_x2_half,
      rootSlideOffset,
      rootRotationOffset,
      params.rootPosition,
      params.windForce,
      params.airVelocities ?? null,
      stepTime,
      params.isPaused,
      grabbersR,
      grabbersRW,
      movableLimitTargets,
      flatPlanes,
      collidersR,
      collidersRW,
      params.enableBroadPhase
    );

    if (!params.isPaused) {
      fakeWaveFreq += params.fakeWaveSpeed * stepTime;

      if (params.enableSurfaceCollision) {
        surfaceCollision(pointsRW, collidersR, collidersRW, params.surfaceConstraints);
      }

      // Clamp animated fixed points before solving to avoid pulling children through colliders.
      fixedPointColliderPushout(pointsR, pointsRW, collidersR, collidersRW, params.enableBroadPhase);

      for (let iRelax = params.relaxation - 1; iRelax >= 0; --iRelax) {
        constraintUpdate(
          pointsR,
          pointsRW,
          constraints,
          collidersR,
          collidersRW,
          params.constraintShrinkLimit,
          params.enableBroadPhase
        );
      }

      // Remove inward normal velocity left by collision resolution.
      postCollisionVelocityFix(pointsR, pointsRW, collidersR, collidersRW, params.enableBroadPhase);
    }

    pointUpdatePass2(
      pointsR,
      pointsRW,
      positionsToTransform,
      stepDelta,
      fakeWaveFreq,
      params.blendRatio,
      params.isFakeWave,
      params.fakeWavePower
    );
  }

  return { positionsToTransform, fakeWaveCounter: fakeWaveFreq };
}

function computeCapsule(
  pos: Vector3,
  rot: Quaternion,
  height: number,
  head: Vector3,
  direction: Vector3
): void {
  rot.transform(Vector3.scale(AXIS_Y, height, _computeCapsuleAxis), direction);
  Vector3.scale(direction, 0.5, _computeCapsuleHalfDir);
  Vector3.sub(pos, _computeCapsuleHalfDir, head);
}

function colliderUpdate(collidersR: readonly ColliderR[], collidersRW: ColliderRW[], stepDelta: number) {
  const curPos = _colliderCurPos;
  const curDir = _colliderCurDir;
  for (let i = 0; i < collidersR.length; i++) {
    const colR = collidersR[i];
    const colRW = collidersRW[i];
    // Approximate non-uniform scale with its component average.
    const ws = colRW.worldScale;
    const worldScaleUniform = (ws.x + ws.y + ws.z) / 3;
    colRW.radius = colR.radius * worldScaleUniform;
    colRW.height = colR.height * worldScaleUniform;

    if (!colR.boxHalfExtents && colRW.height === 0) {
      // A sphere does not turn: its direction is the zero vector whatever the rotation
      Vector3.lerp(
        colRW.positionPreviousTransform,
        colRW.positionCurrentTransform,
        stepDelta,
        colRW.positionCurrent
      );
      colRW.directionCurrent.setXYZ(0, 0, 0);
      colRW.boundsCenter.set(colRW.positionCurrent);
      colRW.boundsRadius = colRW.radius;
      continue;
    }

    Vector3.lerp(colRW.positionPreviousTransform, colRW.positionCurrentTransform, stepDelta, curPos);
    Quaternion.slerp(colRW.directionPreviousTransform, colRW.directionCurrentTransform, stepDelta, curDir);

    if (colR.boxHalfExtents) {
      colRW.positionCurrent.set(curPos);
      colRW.directionCurrent.setXYZ(0, 0, 0);
      colRW.boxHalfExtents.setXYZ(
        Math.abs(colR.boxHalfExtents.x * ws.x),
        Math.abs(colR.boxHalfExtents.y * ws.y),
        Math.abs(colR.boxHalfExtents.z * ws.z)
      );
      curDir.transform(AXIS_X, colRW.boxAxes[0]);
      curDir.transform(AXIS_Y, colRW.boxAxes[1]);
      curDir.transform(AXIS_Z, colRW.boxAxes[2]);
      colRW.boxAxes[0].inplaceNormalize();
      colRW.boxAxes[1].inplaceNormalize();
      colRW.boxAxes[2].inplaceNormalize();
      colRW.boundsCenter.set(curPos);
      colRW.boundsRadius = colRW.boxHalfExtents.magnitude;
      continue;
    }

    computeCapsule(curPos, curDir, colRW.height, colRW.positionCurrent, colRW.directionCurrent);
    if (colRW.height > EPSILON) {
      Vector3.scale(colRW.directionCurrent, 0.5, _computeCapsuleHalfDir);
      Vector3.add(colRW.positionCurrent, _computeCapsuleHalfDir, colRW.boundsCenter);
      colRW.boundsRadius =
        Math.sqrt(colRW.directionCurrent.magnitudeSq) * 0.5 +
        Math.max(colRW.radius, colRW.radius * colR.radiusTailScale);
    } else {
      colRW.boundsCenter.set(colRW.positionCurrent);
      colRW.boundsRadius = colRW.radius;
    }
  }
}

function applySystemTransform(
  point: Vector3,
  pivot: Vector3,
  slideOffset: Vector3,
  rotOffset: Quaternion,
  result?: Vector3
): Vector3 {
  const rotated = rotOffset.transform(
    Vector3.sub(point, pivot, _applySystemTransformOffset),
    result || _applySystemTransformRotated
  );
  Vector3.add(rotated, pivot, rotated);
  return Vector3.add(rotated, slideOffset, rotated);
}

function pointMayCollideBroadPhase(point: Vector3, colRW: ColliderRW, padding = 0): boolean {
  const radius = colRW.boundsRadius + padding;
  const delta = Vector3.sub(point, colRW.boundsCenter, _broadPhaseDelta);
  return delta.magnitudeSq <= radius * radius;
}

function segmentMayCollideBroadPhase(point1: Vector3, point2: Vector3, colRW: ColliderRW): boolean {
  const segmentDir = Vector3.sub(point2, point1, _broadPhaseSegmentDir);
  const lenSq = segmentDir.magnitudeSq;
  if (lenSq <= EPSILON) {
    return pointMayCollideBroadPhase(point1, colRW);
  }
  const toCenter = Vector3.sub(colRW.boundsCenter, point1, _broadPhaseToCenter);
  const t = clamp01(Vector3.dot(toCenter, segmentDir) / lenSq);
  const closestPoint = Vector3.scale(segmentDir, t, _broadPhaseClosestPoint);
  Vector3.add(point1, closestPoint, closestPoint);
  const delta = Vector3.sub(colRW.boundsCenter, closestPoint, _broadPhaseDelta);
  return delta.magnitudeSq <= colRW.boundsRadius * colRW.boundsRadius;
}

/**
 * Square of how far from the center of a collider's bounds a point may be to come within
 * `padding` of them. The tests below that use it run in doubles, and it has slack for the
 * single-precision rounding of the tests they stand in front of, which is relative to the size of
 * the coordinates rather than to the distance, so they never pass over a collider one of those
 * would find in reach.
 */
function boundsReachSq(colRW: ColliderRW, padding: number): number {
  const center = colRW.boundsCenter;
  const slack = 1e-5 * (Math.abs(center[0]) + Math.abs(center[1]) + Math.abs(center[2]) + 1);
  const r = (colRW.boundsRadius + padding) * (1 + 1e-5) + slack;
  return r * r;
}

/**
 * Whether the shape the collision tests see lies inside the collider's bounds. A box does not, as
 * its tests pad each axis and so reach past the bounds at the corners, and neither does a capsule
 * scaled too short to get capsule bounds.
 */
function boundsEncloseCollider(colR: ColliderR, colRW: ColliderRW): boolean {
  return !colR.boxHalfExtents && (colR.height <= EPSILON || colRW.height > EPSILON);
}

/**
 * Whether a point may come within `padding` of a collider's bounds. When the bounds enclose the
 * collider (see boundsEncloseCollider), one that fails it is out of reach of the point.
 */
function pointMayTouchBounds(point: Vector3, colRW: ColliderRW, padding: number): boolean {
  const center = colRW.boundsCenter;
  const dx = point[0] - center[0];
  const dy = point[1] - center[1];
  const dz = point[2] - center[2];
  return dx * dx + dy * dy + dz * dz <= boundsReachSq(colRW, padding);
}

/**
 * Whether the segment from `a` to `b` may come within `padding` of a collider's bounds. Each end
 * point lies on the segment, so this holds whenever one of the point or segment broad-phase tests
 * above does, and a collider that fails it can be passed over with this one test instead of
 * three.
 */
function segmentMayTouchBounds(a: Vector3, b: Vector3, colRW: ColliderRW, padding: number): boolean {
  const ax = a[0];
  const ay = a[1];
  const az = a[2];
  const center = colRW.boundsCenter;
  const cx = center[0];
  const cy = center[1];
  const cz = center[2];
  const dx = b[0] - ax;
  const dy = b[1] - ay;
  const dz = b[2] - az;
  const tx = cx - ax;
  const ty = cy - ay;
  const tz = cz - az;
  const lenSq = dx * dx + dy * dy + dz * dz;
  let t = lenSq > 0 ? (tx * dx + ty * dy + tz * dz) / lenSq : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = tx - dx * t;
  const ey = ty - dy * t;
  const ez = tz - dz * t;
  return ex * ex + ey * ey + ez * ez <= boundsReachSq(colRW, padding);
}

function pointUpdatePass1(
  pointsR: readonly PointR[],
  pointsRW: PointRW[],
  stepDelta: number,
  stepTime_x2_half: number,
  rootSlideOffset: Vector3,
  rootRotationOffset: Quaternion,
  rootPosition: Vector3,
  windForce: Vector3,
  airVelocities: readonly Vector3[] | null,
  stepTime: number,
  isPaused: boolean,
  grabbersR: readonly GrabberR[],
  grabbersRW: readonly GrabberRW[],
  movableLimitTargets: readonly Vector3[],
  flatPlanes: readonly FlatPlane[],
  collidersR: readonly ColliderR[],
  collidersRW: readonly ColliderRW[],
  enableBroadPhase: boolean
) {
  const currentTransformPos = _pass1CurrentTransformPos;
  const moveDir = _pass1MoveDir;
  const extForce = _pass1ExtForce;
  const displacement = _pass1Displacement;
  const restore = _pass1Restore;
  const tempVec0 = _pass1TempVec0;
  const tempVec1 = _pass1TempVec1;
  const planeOffset = _pass1PlaneOffset;
  const airStep = _pass1AirStep;
  for (let index = 0; index < pointsR.length; index++) {
    const ptR = pointsR[index];
    const ptRW = pointsRW[index];

    Vector3.lerp(
      ptRW.positionPreviousTransform,
      ptRW.positionCurrentTransform,
      stepDelta,
      currentTransformPos
    );

    if (ptR.weight <= EPSILON) {
      ptRW.positionPrevious.set(ptRW.positionCurrent);
      ptRW.positionCurrent.set(currentTransformPos);
    } else {
      applySystemTransform(
        ptRW.positionPrevious,
        rootPosition,
        rootSlideOffset,
        rootRotationOffset,
        ptRW.positionPrevious
      );
      applySystemTransform(
        ptRW.positionCurrent,
        rootPosition,
        rootSlideOffset,
        rootRotationOffset,
        ptRW.positionCurrent
      );

      displacement.setXYZ(0, 0, 0);
      if (!isPaused) {
        Vector3.sub(ptRW.positionCurrent, ptRW.positionPrevious, moveDir);
        Vector3.scale(windForce, ptR.windForceScale / ptR.mass, extForce);
        Vector3.add(ptR.gravity, extForce, extForce);
        Vector3.scale(extForce, stepTime_x2_half, extForce);

        // Limit force displacement to keep constraint relaxation stable.
        if (ptR.parentLength > EPSILON) {
          const maxForceDisp = ptR.parentLength * 0.5;
          const forceDispSq = extForce.magnitudeSq;
          if (forceDispSq > maxForceDisp * maxForceDisp) {
            Vector3.scale(extForce, maxForceDisp / Math.sqrt(forceDispSq), extForce);
          }
        }

        // Damping applies to velocity, not external forces. It is drag through the air, so it
        // acts on the velocity relative to the air: moving air carries the points along.
        if (airVelocities) {
          // How far the air moves in a substep
          Vector3.scale(airVelocities[index], stepTime, airStep);
          Vector3.sub(moveDir, airStep, moveDir);
          Vector3.scale(moveDir, ptR.resistance, moveDir);
          Vector3.add(moveDir, airStep, moveDir);
        } else {
          Vector3.scale(moveDir, ptR.resistance, moveDir);
        }
        Vector3.scale(moveDir, 1.0 - clamp01(ptRW.friction * ptR.frictionScale), moveDir);

        // Limit velocity so fast root motion cannot destabilize constraints.
        if (ptR.parentLength > EPSILON) {
          const maxVelDisp = ptR.parentLength * 2.0;
          const velDispSq = moveDir.magnitudeSq;
          if (velDispSq > maxVelDisp * maxVelDisp) {
            Vector3.scale(moveDir, maxVelDisp / Math.sqrt(velDispSq), moveDir);
          }
        }

        Vector3.add(moveDir, extForce, displacement);
      }

      ptRW.positionPrevious.set(ptRW.positionCurrent);
      Vector3.add(ptRW.positionCurrent, displacement, ptRW.positionCurrent);
      ptRW.friction = 0;

      if (!isPaused) {
        if (ptR.hardness > 0) {
          Vector3.sub(currentTransformPos, ptRW.positionCurrent, restore);
          Vector3.scale(restore, ptR.hardness, restore);
          Vector3.add(ptRW.positionCurrent, restore, ptRW.positionCurrent);
        }
        if (ptR.forceFadeRatio > 0) {
          Vector3.lerp(ptRW.positionCurrent, currentTransformPos, ptR.forceFadeRatio, ptRW.positionCurrent);
        }
        // Reapply collision after hardness/fade to avoid interpenetration jitter.
        for (let ci = 0; ci < collidersR.length; ci++) {
          const colRci = collidersR[ci];
          const colRWci = collidersRW[ci];
          if (colRWci.enabled === 0 || colRci.isInverseCollider) {
            continue;
          }
          if (
            enableBroadPhase &&
            boundsEncloseCollider(colRci, colRWci) &&
            !pointMayTouchBounds(ptRW.positionCurrent, colRWci, ptR.pointRadius)
          ) {
            continue;
          }
          const hRes = pushoutFromCollider(colRci, colRWci, ptRW.positionCurrent, ptR, _pass1PushResult);
          if (hRes.hit) {
            ptRW.positionCurrent.set(hRes.point);
          }
        }
        if (ptRW.grabberIndex !== -1) {
          const grR = grabbersR[ptRW.grabberIndex];
          const grRW = grabbersRW[ptRW.grabberIndex];
          if (grRW.enabled === 0) {
            ptRW.grabberIndex = -1;
          } else {
            Vector3.sub(ptRW.positionCurrent, grRW.position, tempVec0);
            Vector3.normalize(tempVec0, tempVec0);
            Vector3.scale(tempVec0, ptRW.grabberDistance, tempVec1);
            Vector3.add(grRW.position, tempVec1, tempVec1);
            Vector3.sub(tempVec1, ptRW.positionCurrent, tempVec0);
            Vector3.scale(tempVec0, grR.force, tempVec0);
            Vector3.add(ptRW.positionCurrent, tempVec0, ptRW.positionCurrent);
          }
        } else {
          let nearIndex = -1;
          let sqrNearRange = 1000 * 1000;
          for (let ig = 0; ig < grabbersR.length; ig++) {
            const grRW = grabbersRW[ig];
            if (grRW.enabled !== 0) {
              const sqrLen = Vector3.sub(grRW.position, ptRW.positionCurrent, tempVec0).magnitudeSq;
              if (sqrLen < grabbersR[ig].radius * grabbersR[ig].radius && sqrLen < sqrNearRange) {
                sqrNearRange = sqrLen;
                nearIndex = ig;
              }
            }
          }
          if (nearIndex !== -1) {
            ptRW.grabberIndex = nearIndex;
            ptRW.grabberDistance = Math.sqrt(sqrNearRange) / 2.0;
          }
        }
        if (ptR.movableLimitIndex !== -1) {
          const target = movableLimitTargets[ptR.movableLimitIndex];
          const move = Vector3.sub(ptRW.positionCurrent, target, tempVec0);
          const moveLen = move.magnitude;
          if (moveLen > ptR.movableLimitRadius) {
            Vector3.scale(move, ptR.movableLimitRadius / moveLen, move);
            Vector3.add(target, move, ptRW.positionCurrent);
          }
        }
      }

      for (let i = 0; i < flatPlanes.length; i++) {
        const fp = flatPlanes[i];
        const dist = Vector3.dot(fp.normal, ptRW.positionCurrent) + fp.distance;
        if (dist < 0) {
          Vector3.scale(fp.normal, dist, planeOffset);
          Vector3.sub(ptRW.positionCurrent, planeOffset, ptRW.positionCurrent);
          ptRW.friction = 0.3;
        }
      }
    }
  }
}

function surfaceCollision(
  pointsRW: PointRW[],
  collidersR: readonly ColliderR[],
  collidersRW: ColliderRW[],
  surfaceConstraints: readonly number[]
) {
  const surfaceResult = _surfaceResult;
  const triCenter = _surfaceTriCenter;
  const pushDir = _surfacePushDir;
  const centerToPt = _surfaceCenterToPt;
  const intersectToPt = _surfaceIntersectToPt;
  const pushVec = _surfacePushVec;
  for (let index = 0; index < surfaceConstraints.length; index += 6) {
    for (let i = 0; i < collidersR.length; i++) {
      const colR = collidersR[i];
      const colRW = collidersRW[i];
      if (colRW.enabled === 0) {
        continue;
      }

      const colliderPos = colRW.positionCurrent;

      for (let j = 0; j < 6; j += 3) {
        const idxA = surfaceConstraints[index + j + 0];
        const idxB = surfaceConstraints[index + j + 1];
        const idxC = surfaceConstraints[index + j + 2];

        const rwA = pointsRW[idxA];
        const rwB = pointsRW[idxB];
        const rwC = pointsRW[idxC];

        const result = checkSurfaceCollision(
          rwA.positionCurrent,
          rwB.positionCurrent,
          rwC.positionCurrent,
          colliderPos,
          colR,
          colRW,
          surfaceResult
        );

        if (result.hit) {
          triCenter.setXYZ(
            (rwA.positionCurrent.x + rwB.positionCurrent.x + rwC.positionCurrent.x) / 3,
            (rwA.positionCurrent.y + rwB.positionCurrent.y + rwC.positionCurrent.y) / 3,
            (rwA.positionCurrent.z + rwB.positionCurrent.z + rwC.positionCurrent.z) / 3
          );
          const pushMag = result.pushOut.magnitude;
          if (pushMag < EPSILON) {
            continue;
          }
          Vector3.scale(result.pushOut, 1 / pushMag, pushDir);

          for (let k = 0; k < 3; k++) {
            const idxR = surfaceConstraints[index + j + k];
            const rwPt = pointsRW[idxR];
            Vector3.sub(rwPt.positionCurrent, triCenter, centerToPt);
            Vector3.sub(rwPt.positionCurrent, result.intersectionPoint, intersectToPt);
            const intersectLen = intersectToPt.magnitude;
            let rate = intersectLen > EPSILON ? centerToPt.magnitude / intersectLen : 0;
            rate = clamp01(Math.abs(rate));
            Vector3.scale(pushDir, (result.radius - pushMag) * rate, pushVec);
            Vector3.add(rwPt.positionCurrent, pushVec, rwPt.positionCurrent);
          }
        }
      }
    }
  }
}

const _postFixNormal = new Vector3();
const _fixedPushResult: CollisionResult = { hit: false, point: new Vector3() };

/**
 * Before constraint solving each substep, push fixed points (weight=0) out of
 * any colliders they animate into.  Fixed points normally follow animation
 * exactly, but when their animated position lies inside a collider the distance
 * constraint pulls free children inward through the surface, producing the
 * classic "hair flipping outward" artifact.
 *
 * We clamp positionCurrent to the collider surface so that constraints operate
 * from a geometrically valid anchor.  The temporary change is overwritten at the
 * start of the next substep when positionCurrent is refreshed from the animation
 * transform, so the skeleton itself is never permanently altered.
 */
function fixedPointColliderPushout(
  pointsR: readonly PointR[],
  pointsRW: PointRW[],
  collidersR: readonly ColliderR[],
  collidersRW: readonly ColliderRW[],
  enableBroadPhase: boolean
): void {
  for (let pi = 0; pi < pointsR.length; pi++) {
    if (pointsR[pi].weight > EPSILON) {
      continue;
    }
    const ptRW = pointsRW[pi];
    const ptR = pointsR[pi];
    for (let ci = 0; ci < collidersR.length; ci++) {
      const colR = collidersR[ci];
      const colRW = collidersRW[ci];
      if (colRW.enabled === 0 || colR.isInverseCollider) {
        continue;
      }
      if (
        enableBroadPhase &&
        boundsEncloseCollider(colR, colRW) &&
        !pointMayTouchBounds(ptRW.positionCurrent, colRW, ptR.pointRadius)
      ) {
        continue;
      }
      const res = pushoutFromCollider(colR, colRW, ptRW.positionCurrent, ptR, _fixedPushResult);
      if (res.hit) {
        ptRW.positionCurrent.set(res.point);
      }
    }
  }
}

/**
 * Called once per substep after ALL constraint + collision relaxation iterations finish.
 * For each dynamic point that is actually touching a collider surface (within radius),
 * cancel the normal-direction component of the Verlet velocity from positionPrevious.
 * Points far from all colliders are untouched, preserving wind-driven velocity.
 */
function postCollisionVelocityFix(
  pointsR: readonly PointR[],
  pointsRW: PointRW[],
  collidersR: readonly ColliderR[],
  collidersRW: readonly ColliderRW[],
  enableBroadPhase: boolean
): void {
  for (let pi = 0; pi < pointsR.length; pi++) {
    const ptR = pointsR[pi];
    if (ptR.weight <= EPSILON) {
      continue;
    }
    const ptRW = pointsRW[pi];

    for (let ci = 0; ci < collidersR.length; ci++) {
      const colR = collidersR[ci];
      const colRW = collidersRW[ci];
      if (colRW.enabled === 0 || colR.isInverseCollider) {
        continue;
      }
      // A sphere or capsule touches the point only within 5% of its radius from its surface (see
      // below), and the bounds of a capsule reach its axis at least as far out as its head radius
      if (
        enableBroadPhase &&
        boundsEncloseCollider(colR, colRW) &&
        !pointMayTouchBounds(ptRW.positionCurrent, colRW, colRW.radius * 0.05 + ptR.pointRadius)
      ) {
        continue;
      }

      let nx = 0,
        ny = 0,
        nz = 0;
      if (colR.boxHalfExtents) {
        const delta = Vector3.sub(ptRW.positionCurrent, colRW.positionCurrent, _postFixDelta);
        nx = Vector3.dot(delta, colRW.boxAxes[0]);
        ny = Vector3.dot(delta, colRW.boxAxes[1]);
        nz = Vector3.dot(delta, colRW.boxAxes[2]);
        const ax = Math.abs(nx) / Math.max(EPSILON, colRW.boxHalfExtents.x);
        const ay = Math.abs(ny) / Math.max(EPSILON, colRW.boxHalfExtents.y);
        const az = Math.abs(nz) / Math.max(EPSILON, colRW.boxHalfExtents.z);
        if (ay > ax && ay >= az) {
          const sign = ny < 0 ? -1 : 1;
          nx = colRW.boxAxes[1].x * sign;
          ny = colRW.boxAxes[1].y * sign;
          nz = colRW.boxAxes[1].z * sign;
        } else if (az > ax && az > ay) {
          const sign = nz < 0 ? -1 : 1;
          nx = colRW.boxAxes[2].x * sign;
          ny = colRW.boxAxes[2].y * sign;
          nz = colRW.boxAxes[2].z * sign;
        } else {
          const sign = nx < 0 ? -1 : 1;
          nx = colRW.boxAxes[0].x * sign;
          ny = colRW.boxAxes[0].y * sign;
          nz = colRW.boxAxes[0].z * sign;
        }
      } else if (colR.height <= EPSILON) {
        nx = ptRW.positionCurrent.x - colRW.positionCurrent.x;
        ny = ptRW.positionCurrent.y - colRW.positionCurrent.y;
        nz = ptRW.positionCurrent.z - colRW.positionCurrent.z;
      } else {
        const capsuleVec = colRW.directionCurrent;
        const capsuleVecLenSq = capsuleVec.magnitudeSq;
        if (capsuleVecLenSq > EPSILON) {
          const tx = ptRW.positionCurrent.x - colRW.positionCurrent.x;
          const ty = ptRW.positionCurrent.y - colRW.positionCurrent.y;
          const tz = ptRW.positionCurrent.z - colRW.positionCurrent.z;
          const t = Math.max(
            0,
            Math.min(1, (tx * capsuleVec.x + ty * capsuleVec.y + tz * capsuleVec.z) / capsuleVecLenSq)
          );
          nx = ptRW.positionCurrent.x - (colRW.positionCurrent.x + capsuleVec.x * t);
          ny = ptRW.positionCurrent.y - (colRW.positionCurrent.y + capsuleVec.y * t);
          nz = ptRW.positionCurrent.z - (colRW.positionCurrent.z + capsuleVec.z * t);
        } else {
          nx = ptRW.positionCurrent.x - colRW.positionCurrent.x;
          ny = ptRW.positionCurrent.y - colRW.positionCurrent.y;
          nz = ptRW.positionCurrent.z - colRW.positionCurrent.z;
        }
      }

      const nLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (nLen < EPSILON) {
        continue;
      }

      const surfaceDist = nLen - colRW.radius - ptR.pointRadius;
      if (surfaceDist > colRW.radius * 0.05) {
        continue;
      }

      _postFixNormal.setXYZ(nx / nLen, ny / nLen, nz / nLen);
      const vx = ptRW.positionCurrent.x - ptRW.positionPrevious.x;
      const vy = ptRW.positionCurrent.y - ptRW.positionPrevious.y;
      const vz = ptRW.positionCurrent.z - ptRW.positionPrevious.z;
      const vDotN = vx * _postFixNormal.x + vy * _postFixNormal.y + vz * _postFixNormal.z;
      if (vDotN < 0) {
        ptRW.positionPrevious.x += _postFixNormal.x * vDotN;
        ptRW.positionPrevious.y += _postFixNormal.y * vDotN;
        ptRW.positionPrevious.z += _postFixNormal.z * vDotN;
      }
    }
  }
}

function constraintUpdate(
  pointsR: readonly PointR[],
  pointsRW: PointRW[],
  constraints: readonly Constraint[],
  collidersR: readonly ColliderR[],
  collidersRW: ColliderRW[],
  constraintShrinkLimit: number,
  enableBroadPhase: boolean
) {
  const direction = _constraintDirection;
  const dirN = _constraintDirN;
  const disp = _constraintDisp;
  const scaledDisp = _constraintScaledDisp;
  const pointResultA = _constraintPointResultA;
  const pointResultB = _constraintPointResultB;
  const lineResult = _constraintLineResult;
  const pushout = _constraintPushout;
  const segment = _constraintSegment;
  const pointToA = _constraintPointToA;
  const pointToB = _constraintPointToB;
  const pushN = _constraintPushN;
  const pushVec = _constraintPushVec;
  for (let index = 0; index < constraints.length; index++) {
    const c = constraints[index];
    const ptRA = pointsR[c.indexA];
    const ptRB = pointsR[c.indexB];
    const weightA = ptRA.weight;
    const weightB = ptRB.weight;
    if (weightA <= EPSILON && weightB <= EPSILON) {
      continue;
    }

    const rwA = pointsRW[c.indexA];
    const rwB = pointsRW[c.indexB];

    let shrinkPower = 0;
    let stretchPower = 0;
    switch (c.type) {
      case ConstraintType.Structural_Vertical:
        shrinkPower = ptRA.structuralShrinkVertical + ptRB.structuralShrinkVertical;
        stretchPower = ptRA.structuralStretchVertical + ptRB.structuralStretchVertical;
        break;
      case ConstraintType.Structural_Horizontal:
        shrinkPower = Math.min(
          constraintShrinkLimit,
          ptRA.structuralShrinkHorizontal + ptRB.structuralShrinkHorizontal
        );
        stretchPower = ptRA.structuralStretchHorizontal + ptRB.structuralStretchHorizontal;
        break;
      case ConstraintType.Shear:
        shrinkPower = Math.min(constraintShrinkLimit, ptRA.shearShrink + ptRB.shearShrink);
        stretchPower = ptRA.shearStretch + ptRB.shearStretch;
        break;
      case ConstraintType.Bending_Vertical:
        shrinkPower = ptRA.bendingShrinkVertical + ptRB.bendingShrinkVertical;
        stretchPower = ptRA.bendingStretchVertical + ptRB.bendingStretchVertical;
        break;
      case ConstraintType.Bending_Horizontal:
        shrinkPower = Math.min(
          constraintShrinkLimit,
          ptRA.bendingShrinkHorizontal + ptRB.bendingShrinkHorizontal
        );
        stretchPower = ptRA.bendingStretchHorizontal + ptRB.bendingStretchHorizontal;
        break;
    }

    // A constraint with no strength either way (bending with the stiffness at 0, say) moves
    // nothing, so its length is not even measured
    if (shrinkPower > 0 || stretchPower > 0) {
      Vector3.sub(rwB.positionCurrent, rwA.positionCurrent, direction);
      const distance = direction.magnitude;

      let shrinkLen = c.length;
      let stretchLen = shrinkLen;
      if (
        c.type === ConstraintType.Structural_Horizontal ||
        c.type === ConstraintType.Bending_Horizontal ||
        c.type === ConstraintType.Shear
      ) {
        stretchLen += ptRA.sliderJointLength + ptRB.sliderJointLength;
      }

      let force = 0;
      if (distance <= shrinkLen) {
        force = distance - shrinkLen;
      } else if (distance >= stretchLen) {
        force = distance - stretchLen;
      }

      const power = force >= 0 ? shrinkPower : stretchPower;
      if (power > 0) {
        if (distance > EPSILON) {
          Vector3.scale(direction, 1 / distance, dirN);
        } else {
          dirN.setXYZ(0, 0, 0);
        }
        Vector3.scale(dirN, force * power, disp);
        const wAB = weightA + weightB;
        Vector3.scale(disp, weightA / wAB, scaledDisp);
        Vector3.add(rwA.positionCurrent, scaledDisp, rwA.positionCurrent);
        Vector3.scale(disp, weightB / wAB, scaledDisp);
        Vector3.sub(rwB.positionCurrent, scaledDisp, rwB.positionCurrent);
      }
    }

    if (c.isCollision !== 0) {
      let friction = 0;
      const maxPointRadius = Math.max(ptRA.pointRadius, ptRB.pointRadius);
      for (let i = 0; i < collidersR.length; i++) {
        const colRW = collidersRW[i];
        if (colRW.enabled === 0) {
          continue;
        }
        const colR = collidersR[i];
        if (
          enableBroadPhase &&
          !colR.isInverseCollider &&
          !segmentMayTouchBounds(rwA.positionCurrent, rwB.positionCurrent, colRW, maxPointRadius)
        ) {
          continue;
        }
        const canPointA =
          !enableBroadPhase ||
          colR.isInverseCollider ||
          pointMayCollideBroadPhase(rwA.positionCurrent, colRW, ptRA.pointRadius);
        const canPointB =
          !enableBroadPhase ||
          colR.isInverseCollider ||
          pointMayCollideBroadPhase(rwB.positionCurrent, colRW, ptRB.pointRadius);
        const canLine =
          !colR.isInverseCollider &&
          (!enableBroadPhase || segmentMayCollideBroadPhase(rwA.positionCurrent, rwB.positionCurrent, colRW));

        if (!canPointA && !canPointB && !canLine) {
          continue;
        }

        if (colR.height > EPSILON) {
          if (colR.isInverseCollider) {
            if (ptRA.applyInvertCollision === 1 && canPointA) {
              const res = pushInFromCollider(colR, colRW, rwA.positionCurrent, pointResultA);
              if (res.hit) {
                rwA.positionCurrent.set(res.point);
                friction = Math.max(friction, colR.friction * 0.25);
              }
            }
            if (ptRB.applyInvertCollision === 1 && canPointB) {
              const res = pushInFromCollider(colR, colRW, rwB.positionCurrent, pointResultB);
              if (res.hit) {
                rwB.positionCurrent.set(res.point);
                friction = Math.max(friction, colR.friction * 0.25);
              }
            }
          } else {
            if (canPointA) {
              const res = pushoutFromCollider(colR, colRW, rwA.positionCurrent, ptRA, pointResultA);
              if (res.hit) {
                rwA.positionCurrent.set(res.point);
                friction = Math.max(friction, colR.friction * 0.25);
              }
            }
            if (canPointB) {
              const res = pushoutFromCollider(colR, colRW, rwB.positionCurrent, ptRB, pointResultB);
              if (res.hit) {
                rwB.positionCurrent.set(res.point);
                friction = Math.max(friction, colR.friction * 0.25);
              }
            }
          }
        } else {
          if (colR.isInverseCollider) {
            if (ptRA.applyInvertCollision === 1 && canPointA) {
              const res = pushInFromCollider(colR, colRW, rwA.positionCurrent, pointResultA);
              if (res.hit) {
                rwA.positionCurrent.set(res.point);
                friction = Math.max(friction, colR.friction * 0.25);
              }
            }
            if (ptRB.applyInvertCollision === 1 && canPointB) {
              const res = pushInFromCollider(colR, colRW, rwB.positionCurrent, pointResultB);
              if (res.hit) {
                rwB.positionCurrent.set(res.point);
                friction = Math.max(friction, colR.friction * 0.25);
              }
            }
          } else {
            if (canPointA) {
              const res = pushoutFromCollider(colR, colRW, rwA.positionCurrent, ptRA, pointResultA);
              if (res.hit) {
                rwA.positionCurrent.set(res.point);
                friction = Math.max(friction, colR.friction * 0.25);
              }
            }
            if (canPointB) {
              const res = pushoutFromCollider(colR, colRW, rwB.positionCurrent, ptRB, pointResultB);
              if (res.hit) {
                rwB.positionCurrent.set(res.point);
                friction = Math.max(friction, colR.friction * 0.25);
              }
            }
          }
        }

        if (!colR.isInverseCollider && canLine) {
          const lineRes = collisionDetection(
            colR,
            colRW,
            rwA.positionCurrent,
            rwB.positionCurrent,
            lineResult
          );
          if (lineRes.hit) {
            Vector3.sub(lineRes.pointOnLine, lineRes.pointOnCollider, pushout);
            const pushDist = pushout.magnitude;
            if (pushDist > EPSILON) {
              const ptDist = Vector3.sub(rwB.positionCurrent, rwA.positionCurrent, segment).magnitude * 0.5;
              const rateP1 =
                ptDist > EPSILON
                  ? clamp01(
                      Vector3.sub(lineRes.pointOnLine, rwA.positionCurrent, pointToA).magnitude / ptDist
                    )
                  : 0;
              const rateP2 =
                ptDist > EPSILON
                  ? clamp01(
                      Vector3.sub(lineRes.pointOnLine, rwB.positionCurrent, pointToB).magnitude / ptDist
                    )
                  : 0;
              Vector3.scale(pushout, 1 / pushDist, pushN);
              Vector3.scale(pushN, Math.max(lineRes.radius - pushDist, 0), pushVec);
              if (weightA > EPSILON) {
                Vector3.scale(pushVec, rateP2, scaledDisp);
                Vector3.add(rwA.positionCurrent, scaledDisp, rwA.positionCurrent);
              }
              if (weightB > EPSILON) {
                Vector3.scale(pushVec, rateP1, scaledDisp);
                Vector3.add(rwB.positionCurrent, scaledDisp, rwB.positionCurrent);
              }

              const dotUp = Vector3.dot(AXIS_Y, Vector3.normalize(pushout, pushN));
              friction = Math.max(friction, colR.friction * clamp01(dotUp));
            }
          }
        }
      }
      rwA.friction = Math.max(friction, rwA.friction);
      rwB.friction = Math.max(friction, rwB.friction);
    }
  }
}

function pointUpdatePass2(
  pointsR: readonly PointR[],
  pointsRW: PointRW[],
  positionsToTransform: Vector3[],
  stepDelta: number,
  fakeWaveFreq: number,
  blendRatio: number,
  isFakeWave: boolean,
  fakeWavePower: number
) {
  let freq = fakeWaveFreq;
  const curTransformPos = _pass2CurTransformPos;
  const fakeWindOffset = _pass2FakeWindOffset;
  for (let index = 0; index < pointsR.length; index++) {
    const ptR = pointsR[index];
    const ptRW = pointsRW[index];

    Vector3.lerp(ptRW.positionPreviousTransform, ptRW.positionCurrentTransform, stepDelta, curTransformPos);
    const blend = smoothStep(0, 1, Math.max(ptR.forceFadeRatio, blendRatio));
    Vector3.lerp(ptRW.positionCurrent, curTransformPos, blend, ptRW.positionToTransform);

    if (isFakeWave && ptR.child === -1 && ptR.parent !== -1) {
      const A = pointsRW[ptR.parent].positionToTransform;
      const B = ptRW.positionToTransform;
      const mAxis = Matrix4x4.lookAt(A, B, AXIS_Y, _pass2LookAt);
      const col = mAxis.getCol(1, _pass2Col);
      const col1 = _pass2Col1.setXYZ(col.x, col.y, col.z);
      Vector3.lerp(ptRW.fakeWindDirection, col1, 0.5, ptRW.fakeWindDirection);

      freq += ptR.fakeWaveFreq;
      const power = Math.sin(freq) * fakeWavePower * ptR.fakeWavePower;
      Vector3.scale(ptRW.fakeWindDirection, power, fakeWindOffset);
      Vector3.add(ptRW.positionToTransform, fakeWindOffset, ptRW.positionToTransform);
    }

    const out = positionsToTransform[index];
    if (out) {
      out.set(ptRW.positionToTransform);
    } else {
      positionsToTransform[index] = ptRW.positionToTransform.clone();
    }
  }
}

/**
 * Output of applying the simulated result back to transforms.
 *
 * @public
 */
export interface ApplyResultOutput {
  position: Vector3;
  rotation: Quaternion;
  localRotation: Quaternion;
}

/**
 * Extracts the right-side local twist from a rotation around the supplied local axis.
 *
 * The result is the T in Q = S * T, where S aims the local axis and T only rolls
 * around that same local axis. Replacing this twist preserves the aimed bone
 * direction because right-side twist does not move the local axis before S.
 *
 * @internal
 */
export function extractLocalTwist(rotation: Quaternion, axis: Vector3, result?: Quaternion): Quaternion {
  result = result ?? new Quaternion();
  if (axis.magnitudeSq <= EPSILON * EPSILON) {
    return result.identity();
  }
  const twistAxis = Vector3.normalize(axis);
  const aimedAxis = rotation.transform(twistAxis);
  if (aimedAxis.magnitudeSq <= EPSILON * EPSILON) {
    return result.identity();
  }
  const swing = Quaternion.unitVectorToUnitVector(twistAxis, Vector3.normalize(aimedAxis));
  const twist = Quaternion.multiply(Quaternion.inverse(swing), rotation, result);
  twist.decomposeSwingTwist(twistAxis, undefined, result);
  return result;
}

function replaceLocalTwistFromReference(
  rotation: Quaternion,
  ptR: PointR,
  targetAxis: Vector3,
  result?: Quaternion
): Quaternion {
  result = result ?? new Quaternion();
  if (ptR.boneAxis.magnitudeSq <= EPSILON * EPSILON || targetAxis.magnitudeSq <= EPSILON * EPSILON) {
    result.set(rotation);
    return result;
  }
  const twistAxis = Vector3.normalize(ptR.boneAxis, _twistAxis);
  const targetDir = Vector3.normalize(targetAxis, _twistTargetDir);
  const initialNoTwist = Quaternion.multiply(
    ptR.initialLocalRotation,
    Quaternion.inverse(ptR.initialLocalTwist, _twistInitialNoTwist),
    _twistInitialNoTwist
  );
  const initialAxis = initialNoTwist.transform(twistAxis, _twistInitialAxis);
  if (initialAxis.magnitudeSq <= EPSILON * EPSILON) {
    result.set(rotation);
    return result;
  }
  const swingDelta = Quaternion.unitVectorToUnitVector(
    Vector3.normalize(initialAxis, initialAxis),
    targetDir,
    _twistSwingDelta
  );
  const noTwist = Quaternion.multiply(swingDelta, initialNoTwist, _twistNoTwist);
  return Quaternion.multiply(noTwist, ptR.initialLocalTwist, result);
}

/** The returned quaternion may be scratch storage, so it has to be used before the next call */
function getSceneParentWorldRotation(
  index: number,
  transformRotations: readonly Quaternion[],
  transformLocalRotations: readonly Quaternion[],
  sceneParentRotations?: readonly (Quaternion | undefined)[]
): Quaternion {
  if (sceneParentRotations?.[index]) {
    return sceneParentRotations[index];
  }
  return Quaternion.multiply(
    transformRotations[index],
    Quaternion.inverse(transformLocalRotations[index], _sceneParentRotation),
    _sceneParentRotation
  );
}

function getPointParentWorldRotation(
  index: number,
  ptR: PointR,
  results: readonly ApplyResultOutput[],
  computed: Uint8Array,
  transformRotations: readonly Quaternion[],
  transformLocalRotations: readonly Quaternion[],
  sceneParentRotations?: readonly (Quaternion | undefined)[]
): Quaternion {
  return ptR.parent !== -1
    ? computed[ptR.parent]
      ? results[ptR.parent].rotation
      : transformRotations[ptR.parent]
    : getSceneParentWorldRotation(index, transformRotations, transformLocalRotations, sceneParentRotations);
}

/**
 * Computes transform outputs from the simulated point positions.
 *
 * @param out - Optional array that receives the outputs. Output objects already in it are
 *   overwritten in place and missing ones are created, so passing the array returned by the
 *   previous call avoids allocating the outputs every frame. A new array is used when omitted.
 *
 * @public
 */
export function applyResult(
  pointsR: readonly PointR[],
  pointsRW: PointRW[],
  positionsToTransform: readonly Vector3[],
  blendRatio: number,
  transformRotations: readonly Quaternion[],
  transformLocalRotations: readonly Quaternion[],
  preserveTwist: boolean,
  sceneParentRotations?: readonly (Quaternion | undefined)[],
  out?: ApplyResultOutput[]
): ApplyResultOutput[] {
  const pointCount = pointsR.length;
  const results: ApplyResultOutput[] = out ?? new Array(pointCount);
  if (results.length > pointCount) {
    results.length = pointCount;
  }
  // Which outputs this call has written. A reused array still holds the previous call's values,
  // which must not stand in for a parent that has not been computed yet.
  if (_applyComputed.length < pointCount) {
    _applyComputed = new Uint8Array(pointCount);
  }
  const computed = _applyComputed;
  computed.fill(0, 0, pointCount);

  for (let index = 0; index < pointCount; index++) {
    const ptR = pointsR[index];
    const ptRW = pointsRW[index];
    const localRot = _applyLocalRot;
    const worldRot = _applyWorldRot;
    let position: Vector3;

    if (ptR.weight >= EPSILON) {
      if (ptR.parent !== -1) {
        const direction = Vector3.sub(
          ptRW.positionToTransform,
          positionsToTransform[ptR.parent],
          _applyDirection
        );
        const realLen = direction.magnitude;
        if (realLen > EPSILON) {
          ptRW.directionPrevious.set(direction);
        } else {
          Vector3.add(positionsToTransform[ptR.parent], ptRW.directionPrevious, ptRW.positionToTransform);
        }
      }
      position = ptRW.positionToTransform;
      localRot.set(ptR.initialLocalRotation);

      // Recompute world rotation from the parent and initial local rotation.
      const parentRot = getPointParentWorldRotation(
        index,
        ptR,
        results,
        computed,
        transformRotations,
        transformLocalRotations,
        sceneParentRotations
      );
      Quaternion.multiply(parentRot, localRot, worldRot);

      // Aim toward the child with a shortest-arc rotation.
      if (ptR.child !== -1) {
        const childDir = Vector3.sub(
          positionsToTransform[ptR.child],
          ptRW.positionToTransform,
          _applyChildDir
        );
        if (childDir.magnitudeSq > EPSILON) {
          const aimVec = Vector3.normalize(worldRot.transform(ptR.boneAxis, _applyAimVec), _applyAimVec);
          const targetDir = Vector3.normalize(childDir, _applyTargetDir);
          const aimRot = Quaternion.unitVectorToUnitVector(aimVec, targetDir, _applyAimRot);
          Quaternion.multiply(aimRot, worldRot, worldRot);
        }
      }
    } else {
      const childBlend =
        ptR.child !== -1 ? Math.max(pointsR[ptR.child].forceFadeRatio, blendRatio) : blendRatio;

      // Use the caller-provided local rotation as the fixed-joint baseline.
      const parentRot = getPointParentWorldRotation(
        index,
        ptR,
        results,
        computed,
        transformRotations,
        transformLocalRotations,
        sceneParentRotations
      );
      localRot.set(transformLocalRotations[index]);
      Quaternion.multiply(parentRot, localRot, worldRot);

      // Aim toward the simulated child, blended toward the animated direction.
      if (ptR.child !== -1) {
        const childDir = Vector3.sub(
          positionsToTransform[ptR.child],
          ptRW.positionToTransform,
          _applyChildDir
        );
        if (childDir.magnitudeSq > EPSILON) {
          const aimVec = Vector3.normalize(worldRot.transform(ptR.boneAxis, _applyAimVec), _applyAimVec);
          const targetDir = Vector3.normalize(childDir, _applyTargetDir);
          const aimRot = Quaternion.unitVectorToUnitVector(aimVec, targetDir, _applyAimRot);
          Quaternion.slerp(
            Quaternion.multiply(aimRot, worldRot, _applyAimed),
            worldRot,
            childBlend,
            worldRot
          );
        }
      }
      position = ptRW.positionCurrentTransform;
    }
    const result = results[index];
    if (result) {
      result.position = position;
      result.rotation.set(worldRot);
      result.localRotation.set(localRot);
    } else {
      results[index] = { position, rotation: worldRot.clone(), localRotation: localRot.clone() };
    }
    computed[index] = 1;
  }

  // Post-process twist correction in parent-to-child order.
  if (preserveTwist) {
    for (let index = 0; index < pointCount; index++) {
      const ptR = pointsR[index];
      if (ptR.child === -1) {
        continue;
      }
      const result = results[index];
      const parentWorldRot = getPointParentWorldRotation(
        index,
        ptR,
        results,
        computed,
        transformRotations,
        transformLocalRotations,
        sceneParentRotations
      );
      const effectiveLocal = Quaternion.multiply(
        Quaternion.inverse(parentWorldRot, _applyInvParent),
        result.rotation,
        _applyEffectiveLocal
      );
      const targetLocalAxis = effectiveLocal.transform(ptR.boneAxis, _applyTargetLocalAxis);
      replaceLocalTwistFromReference(effectiveLocal, ptR, targetLocalAxis, result.localRotation);
      Quaternion.multiply(parentWorldRot, result.localRotation, result.rotation);
    }
  }

  return results;
}

/**
 * Applies post-simulation angle limits to the point state.
 *
 * @public
 */
export function applyAngleLimits(
  pointsR: readonly PointR[],
  pointsRW: PointRW[],
  config: AngleLimitConfig
): void {
  if (config.angleLimit < 0) {
    return;
  }

  for (let index = 0; index < pointsR.length; index++) {
    const ptR = pointsR[index];
    if (ptR.parent === -1) {
      continue;
    }
    const ptRW = pointsRW[index];

    const ptRp = pointsR[ptR.parent];
    const ptRWp = pointsRW[ptR.parent];

    const superParentPos = ptRp.parent !== -1 ? pointsRW[ptRp.parent].positionCurrent : ptRWp.positionCurrent;

    const boneDir = Vector3.sub(ptRW.positionCurrent, ptRWp.positionCurrent, _angleBoneDir);
    let parentBoneDir = Vector3.sub(ptRWp.positionCurrent, superParentPos, _angleParentBoneDir);

    if (parentBoneDir.magnitude === 0 || config.limitFromRoot) {
      parentBoneDir = Vector3.sub(
        ptRW.positionCurrentTransform,
        ptRWp.positionCurrentTransform,
        _angleParentBoneDir
      );
    }

    const angle = Vector3.angleBetween(parentBoneDir, boneDir);
    const remaining = radian2degree(angle) - config.angleLimit;

    if (remaining > 0) {
      const axis = Vector3.cross(parentBoneDir, boneDir, _angleAxis);
      const rotated = Quaternion.fromAxisAngle(axis, degree2radian(-remaining), _angleRotation).transform(
        boneDir,
        _angleRotated
      );
      Vector3.add(ptRWp.positionCurrent, rotated, ptRW.positionCurrent);
    }
  }
}
