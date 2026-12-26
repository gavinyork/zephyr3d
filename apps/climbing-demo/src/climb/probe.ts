import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { NodePhysics, PhysicsWorld, SceneNode } from '@zephyr3d/scene';
import type { ClimbSettings } from './settings';

const IDENTITY = Quaternion.identity();
const DOWN = new Vector3(0, -1, 0);

/** The character that probes: its world, its own physics object to skip, its capsule. */
export interface ClimbBody {
  world: PhysicsWorld;
  self: NodePhysics;
  radius: number;
  height: number;
  skinWidth: number;
  /** Steepest walkable slope, degrees */
  slopeLimit: number;
}

/** A ledge found ahead of the character. */
export interface Ledge {
  /** Node of the wall's collider */
  node: SceneNode;
  /** Where the forward probe hit the wall */
  wallPoint: Vector3;
  /** Direction out of the wall, level */
  wallNormal: Vector3;
  /** On the top, a little in from the face */
  top: Vector3;
  /** Height of the top above the feet it was probed from */
  height: number;
  /** Where the feet stand on the top after climbing up */
  stand: Vector3;
  /** Whether the character fits standing there */
  hasRoom: boolean;
}

/** Points the probe touched, for drawing. */
export interface ProbePoints {
  wall?: Vector3;
  top?: Vector3;
  stand?: Vector3;
}

export interface LedgeProbe {
  ledge: Ledge | null;
  /** Why no ledge was found */
  reason: string;
  points: ProbePoints;
}

function capsule(body: ClimbBody) {
  return { type: 'capsule' as const, radius: body.radius, height: body.height };
}

function capsuleCenter(body: ClimbBody, feet: Vector3) {
  return new Vector3(feet.x, feet.y + body.height / 2, feet.z);
}

/**
 * Looks for a ledge ahead whose top is between `minHeight` and `maxHeight` above the feet.
 *
 * @remarks
 * Three steps, as the mantle check of ALS-Community (MIT, `ALSMantleComponent.cpp`, `MantleCheck`):
 * 1. A capsule spanning the ledge heights is swept forward from behind the character, against
 *    climbable colliders only; what it hits must be too steep to walk on.
 * 2. A sphere is swept down onto the top, a little into the wall from the point hit, from above the
 *    highest ledge height; what it lands on must be walkable.
 * 3. The character's capsule is tested standing on the top.
 *
 * @param feet - Where the feet are, world space.
 * @param forward - Level unit direction to look in.
 */
export function findLedge(
  body: ClimbBody,
  feet: Vector3,
  forward: Vector3,
  minHeight: number,
  maxHeight: number,
  s: ClimbSettings
): LedgeProbe {
  const points: ProbePoints = {};
  const walkableY = Math.cos((body.slopeLimit * Math.PI) / 180);
  // 1: a wall too steep to walk on
  const start = new Vector3(
    feet.x - forward.x * s.traceBack,
    feet.y + (minHeight + maxHeight) / 2,
    feet.z - forward.z * s.traceBack
  );
  const sweep = { type: 'capsule' as const, radius: s.forwardRadius, height: maxHeight - minHeight + 0.02 };
  const reach = s.forwardReach + body.radius + s.traceBack - s.forwardRadius;
  const wall = body.world.shapeCast(sweep, start, IDENTITY, forward, reach, {
    layerMask: s.climbableMask,
    exclude: body.self
  });
  if (!wall) {
    return { ledge: null, reason: '1: no climbable wall ahead', points };
  }
  points.wall = wall.point.clone();
  if (wall.distance <= 0) {
    return { ledge: null, reason: '1: probe starts inside the wall', points };
  }
  if (wall.normal.y >= walkableY) {
    return { ledge: null, reason: '1: surface ahead is walkable', points };
  }
  // 2: a walkable top
  const end = new Vector3(wall.point.x, feet.y, wall.point.z).subBy(Vector3.scale(wall.normal, s.ledgeInset));
  const drop = maxHeight + s.downwardRadius + 0.01;
  const from = new Vector3(end.x, end.y + drop, end.z);
  const top = body.world.shapeCast({ type: 'sphere', radius: s.downwardRadius }, from, IDENTITY, DOWN, drop, {
    exclude: body.self
  });
  if (!top) {
    return { ledge: null, reason: '2: nothing on top of the wall', points };
  }
  if (top.distance <= 0) {
    return { ledge: null, reason: '2: top is higher than the probe or covered', points };
  }
  points.top = top.point.clone();
  if (top.normal.y < walkableY) {
    return { ledge: null, reason: '2: top is too steep to stand on', points };
  }
  const topPoint = new Vector3(from.x, top.point.y, from.z);
  const height = top.point.y - feet.y;
  if (height < minHeight || height > maxHeight) {
    return { ledge: null, reason: `2: top ${height.toFixed(2)} m above the feet is out of range`, points };
  }
  // 3: room to stand on it, resting where the character controller rests on the ground
  const stand = new Vector3(topPoint.x, topPoint.y + 2 * body.skinWidth, topPoint.z);
  points.stand = stand.clone();
  const wallNormal = new Vector3(wall.normal.x, 0, wall.normal.z);
  if (wallNormal.magnitudeSq < 1e-8) {
    return { ledge: null, reason: '1: wall faces straight down', points };
  }
  wallNormal.inplaceNormalize();
  return {
    ledge: {
      node: wall.node,
      wallPoint: wall.point.clone(),
      wallNormal,
      top: topPoint,
      height,
      stand,
      hasRoom: fits(body, stand)
    },
    reason: '',
    points
  };
}

/** Whether the character's capsule standing at `feet` overlaps nothing but triggers. */
export function fits(body: ClimbBody, feet: Vector3) {
  return (
    body.world.overlap(capsule(body), capsuleCenter(body, feet), IDENTITY, { exclude: body.self }).length ===
    0
  );
}

/**
 * Where the feet are when hanging from a ledge, `drop` below its top: the capsule moved in level
 * toward the wall until it keeps the skin width from it. Null when the capsule starts inside
 * something there.
 */
export function hangPose(body: ClimbBody, ledge: Ledge, drop: number): Vector3 | null {
  const n = ledge.wallNormal;
  const out = body.radius + 0.5;
  const feetY = ledge.top.y - drop;
  const start = new Vector3(
    ledge.wallPoint.x + n.x * out,
    feetY + body.height / 2,
    ledge.wallPoint.z + n.z * out
  );
  const toward = new Vector3(-n.x, 0, -n.z);
  const hit = body.world.shapeCast(capsule(body), start, IDENTITY, toward, out + 0.5, { exclude: body.self });
  if (hit && hit.distance <= 0) {
    return null;
  }
  // Nothing to touch at that height (the wall recedes there): stand off the point found above
  const travel = hit ? Math.max(0, hit.distance - body.skinWidth) : out - body.radius - body.skinWidth;
  return new Vector3(start.x + toward.x * travel, feetY, start.z + toward.z * travel);
}

/**
 * How far below a ledge the feet hang from it: `drop`, or less over walkable ground that comes up
 * nearer below the hands, the feet then resting on it, as below a low ledge grabbed from the ground.
 */
export function hangDropOver(body: ClimbBody, ledge: Ledge, drop: number) {
  const walkableY = Math.cos((body.slopeLimit * Math.PI) / 180);
  const n = ledge.wallNormal;
  // A sphere as wide as the capsule, just off the face and under the top, dropped to where the feet
  // would hang
  const off = body.radius + body.skinWidth + 0.02;
  const from = new Vector3(
    ledge.wallPoint.x + n.x * off,
    ledge.top.y - body.radius - 0.05,
    ledge.wallPoint.z + n.z * off
  );
  const reach = from.y - body.radius - (ledge.top.y - drop - 2 * body.skinWidth);
  if (reach <= 0) {
    return drop;
  }
  const hit = body.world.shapeCast({ type: 'sphere', radius: body.radius }, from, IDENTITY, DOWN, reach, {
    exclude: body.self
  });
  if (!hit || hit.distance <= 0 || hit.normal.y < walkableY) {
    return drop;
  }
  // Resting where the character controller rests on the ground
  return Math.min(drop, ledge.top.y - (hit.point.y + 2 * body.skinWidth));
}

/**
 * The ledge next to a hanging character, for a shimmy step to `feet`: the same ledge further along,
 * found with the ledge probe within `shimmyMaxStep` of its top, turning no more than
 * `shimmyMaxAngle`.
 */
export function probeShimmy(body: ClimbBody, ledge: Ledge, feet: Vector3, s: ClimbSettings): LedgeProbe {
  const rise = ledge.top.y - feet.y;
  const band = s.shimmyMaxStep + 0.05;
  const forward = new Vector3(-ledge.wallNormal.x, 0, -ledge.wallNormal.z);
  const probe = findLedge(body, feet, forward, rise - band, rise + band, s);
  const next = probe.ledge;
  if (!next) {
    return probe;
  }
  const step = next.top.y - ledge.top.y;
  if (Math.abs(step) > s.shimmyMaxStep) {
    return { ledge: null, reason: `shimmy: ledge steps ${step.toFixed(2)} m`, points: probe.points };
  }
  const turn = (Math.acos(Math.min(1, Vector3.dot(next.wallNormal, ledge.wallNormal))) * 180) / Math.PI;
  if (turn > s.shimmyMaxAngle) {
    return { ledge: null, reason: `shimmy: wall turns ${turn.toFixed(0)}°`, points: probe.points };
  }
  return probe;
}
