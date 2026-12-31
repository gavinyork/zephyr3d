import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { Collider, PhysicsQueryHit, PhysicsShape } from '@zephyr3d/scene';
import type { CharacterBody } from './body';
import { castBody, dropBall, fits, isWalkable, levelDirection, offsetBy } from './body';

const UPRIGHT = Quaternion.identity();
const DOWN = new Vector3(0, -1, 0);
const UP = new Vector3(0, 1, 0);
/** Radius of the ball dropped onto the top of a wall, for each unit of that of the body, and at least */
const TOP_BALL = 0.5;
const MIN_TOP_BALL = 0.05;
/** Radius of the ball dropped beyond an edge */
const DOWN_BALL = 0.15;
/** How far below its top the face of a wall is measured */
const FACE_BELOW_TOP = 0.05;
/**
 * How far over a wall its back is looked for first, and how much further each time after that: what stands
 * close behind it is not to be taken for it
 */
const BACK_FROM = 0.2;
const BACK_FURTHER = 1.6;
/** How far from the corner at the end of a wall its face is measured */
const CORNER = 0.01;
/** An edge no higher than this above what is right in front of it is a step of stairs */
const STAIR = 0.35;
/** Room between the back of an obstacle and a character that comes down behind it */
const BEYOND = 0.1;

/**
 * The top edge of a wall.
 *
 * @public
 */
export interface Ledge {
  /** What the top of the wall belongs to. */
  collider: Collider;
  /** On the face of the wall, at the height of its top. */
  front: Vector3;
  /** Out of the wall, level. */
  normal: Vector3;
}

/**
 * A wall in front of a character, and what is on it and behind it.
 *
 * @public
 */
export interface Obstacle extends Ledge {
  /** Height of its top above the feet. */
  height: number;
  /** How thick it is at its top, or null if it is thicker than was looked for. */
  depth: number | null;
  /** Where the feet are when standing on top, or null if there is no room. */
  stand: Vector3 | null;
  /** Where the feet are above the ground behind it, still as high as the top; null with `landing`. */
  beyond: Vector3 | null;
  /** Where the feet land behind it, or null if there is nothing to land on within reach, or no room. */
  landing: Vector3 | null;
}

/**
 * Why there is nothing to climb: nothing ahead, something that is not to be climbed, a slope or stairs one
 * can walk up, a top out of reach or covered by something, or one that is too steep to stand on.
 *
 * @public
 */
export type ScanFailure = 'nothing' | 'forbidden' | 'slope' | 'stairs' | 'height' | 'covered' | 'steep';

/**
 * What was found, or why nothing was.
 *
 * @public
 */
export interface ScanResult<T extends Ledge = Obstacle> {
  found: T | null;
  /** Why nothing was found, or null. */
  failure: ScanFailure | null;
  /** Where that was found, or what is in the way; null if there is nothing at all. */
  at: Vector3 | null;
}

/**
 * What to look for.
 *
 * @public
 */
export interface LedgeScanOptions {
  /** Lowest and highest top to find, above the feet. */
  minHeight: number;
  maxHeight: number;
  /** How far in front of the character to look. Default 0.45. */
  reach?: number;
  /** How far behind the face the top is looked at. Default 0.15. */
  inset?: number;
  /** Whether a wall may be climbed. Default: any. */
  climbable?: (hit: PhysicsQueryHit) => boolean;
}

/**
 * What to look for.
 *
 * @public
 */
export interface ObstacleScanOptions extends LedgeScanOptions {
  /** Thickness up to which its back and what is behind it are looked for. Default 0.8. */
  maxDepth?: number;
  /** How far below the top there may be ground to land on. Default 3. */
  maxDrop?: number;
}

function failed(failure: ScanFailure, at: Vector3 | null = null) {
  return { found: null, failure, at };
}

/**
 * What a shape meets first on its way. In about one of a hundred casts, Rapier 0.21 misses a box when an
 * edge of it is level with the middle of a ball, or of the round end of a capsule, as the ledge a
 * character hangs from tends to be. So before nothing is taken to be there, it is tried again a bit
 * beside.
 */
function castSurely(
  { world, exclude }: CharacterBody,
  shape: PhysicsShape,
  center: Vector3,
  direction: Vector3,
  distance: number
): PhysicsQueryHit | null {
  const beside = Math.abs(direction.y) > 0.5 ? new Vector3(0.6, 0, 0.8) : DOWN;
  for (const shift of [0, 0.01, -0.02]) {
    const from = offsetBy(center, beside, shift);
    const hit = world.shapeCast(shape, from, UPRIGHT, direction, distance, { exclude });
    if (hit) {
      return hit;
    }
  }
  return null;
}

/**
 * Looks for the top edge of a wall in front of a character.
 *
 * @remarks
 * The steps are those of `MantleCheck` in ALS-Community (MIT): a capsule as tall as the range of heights
 * is swept forward to find a wall too steep to walk on, then a ball is dropped onto its top from above.
 * The wall is then measured again right below the top, which is where hands go.
 *
 * Everything solid counts, not only what may be climbed, so that nothing is reached for through a fence.
 *
 * @param feet - Where the feet are, in world space.
 * @param direction - Level unit vector to look along.
 *
 * @public
 */
export function scanLedge(
  body: CharacterBody,
  feet: Vector3,
  direction: Vector3,
  options: LedgeScanOptions
): ScanResult<Ledge & { height: number }> {
  const { minHeight, reach = 0.45, inset = 0.15, climbable } = options;
  const { world, radius } = body;
  const query = { exclude: body.exclude };
  const ball: PhysicsShape = { type: 'sphere', radius: Math.max(MIN_TOP_BALL, TOP_BALL * radius) };
  let { maxHeight } = options;
  if (maxHeight > body.height) {
    // Not higher than there is room above the head
    const above = castBody(body, feet, UP, maxHeight - body.height + 2 * ball.radius, body.skinWidth / 2);
    if (above) {
      maxHeight = body.height + above.distance - 2 * ball.radius - 0.01;
      if (maxHeight < minHeight) {
        return failed('covered', above.point);
      }
    }
  }
  // A capsule is no lower than it is wide
  const tall = Math.max(maxHeight - minHeight + 0.02, 2 * radius + 0.2);
  const wall = castSurely(
    body,
    { type: 'capsule', radius, height: tall },
    offsetBy(feet, UP, (minHeight + maxHeight) / 2),
    direction,
    reach
  );
  if (!wall) {
    return failed('nothing');
  }
  const outward = levelDirection(wall.normal);
  if (wall.distance <= 0 || outward.magnitudeSq === 0) {
    return failed('covered', wall.point);
  }
  if (climbable && !climbable(wall)) {
    return failed('forbidden', wall.point);
  }

  const start = offsetBy(wall.point, outward, -inset);
  start.y = feet.y + maxHeight + ball.radius + 0.01;
  const top = castSurely(body, ball, start, DOWN, maxHeight - minHeight + 0.02);
  if (!top) {
    // Lower than what was looked for, if the capsule only met its edge
    return { found: null, failure: isWalkable(body, wall.normal) ? 'slope' : 'height', at: wall.point };
  }
  const height = top.point.y - feet.y;
  if (top.distance <= 0) {
    // Inside of the wall, which goes on up, or of something else
    return failed(top.collider === wall.collider ? 'height' : 'covered', top.point);
  }
  if (height < minHeight || height > maxHeight) {
    return failed('height', top.point);
  }
  if (climbable && !climbable(top)) {
    return failed('forbidden', top.point);
  }

  // The face right below the top, seen from where the character comes. Where a wall ends, only its corner
  // was met, which faces anywhere: a bit further on is the face
  const beside = levelDirection(direction);
  beside.setXYZ(-beside.z, 0, beside.x);
  const off = Vector3.dot(Vector3.sub(wall.point, feet, new Vector3()), beside);
  const from = offsetBy(wall.point, beside, Math.max(-CORNER, Math.min(CORNER, off)));
  from.set(offsetBy(from, direction, -radius));
  from.y = top.point.y - FACE_BELOW_TOP;
  const face = world.raycast(from, direction, radius + 0.15, query);
  if (face && isWalkable(body, face.normal)) {
    return failed('slope', face.point);
  }
  const isFace = !!face && face.distance > 0;
  const normal = isFace ? levelDirection(face.normal) : outward;
  const front = isFace ? face.point.clone() : wall.point.clone();
  const before = offsetBy(front, normal, 0.1);
  before.y = top.point.y - FACE_BELOW_TOP;
  if (height > STAIR && world.raycast(before, DOWN, STAIR - FACE_BELOW_TOP, query)) {
    return failed('stairs', front);
  }
  front.y = top.point.y;
  return {
    found: { collider: top.collider, front, normal, height },
    failure: null,
    at: front
  };
}

/**
 * Looks for a wall in front of a character, how thick it is, whether there is room to stand on it, and
 * where one gets to the ground behind it.
 *
 * @param feet - Where the feet are, in world space.
 * @param direction - Level unit vector to look along.
 *
 * @public
 */
export function scanObstacle(
  body: CharacterBody,
  feet: Vector3,
  direction: Vector3,
  options: ObstacleScanOptions
): ScanResult {
  const scan = scanLedge(body, feet, direction, options);
  if (!scan.found) {
    return { ...scan, found: null };
  }
  const { collider, front, normal, height } = scan.found;
  const { inset = 0.15, maxDepth = 0.8, maxDrop = 3 } = options;
  const { world, radius, skinWidth } = body;
  const query = { exclude: body.exclude };
  const inward = Vector3.scale(normal, -1);

  // Its back, seen from behind it
  let depth: number | null = null;
  for (let next = BACK_FROM, distance = 0; distance < maxDepth && depth === null; next *= BACK_FURTHER) {
    distance = Math.min(next, maxDepth);
    const from = offsetBy(front, inward, distance + 0.01);
    from.y -= FACE_BELOW_TOP;
    const back = world.raycast(from, normal, distance, query);
    // From inside of it, it is hit at once, or its front is if it is hollow
    if (back && back.distance > 1e-3 && back.distance < distance && Vector3.dot(back.normal, inward) > 0.3) {
      depth = distance + 0.01 - back.distance;
    }
  }

  // The top where the feet go: in the middle of a thin wall
  const foot = offsetBy(front, inward, depth === null ? inset : Math.min(inset, depth / 2));
  foot.y += 0.1;
  const ground = world.raycast(foot, DOWN, 0.3, query);
  if (ground && !isWalkable(body, ground.normal)) {
    return failed('steep', ground.point);
  }
  const stand = new Vector3(foot.x, ground ? ground.point.y : front.y, foot.z);
  // The round end of the capsule touches a slope beside the foot
  stand.y += 2 * skinWidth + radius * (1 / (ground?.normal.y ?? 1) - 1);

  let beyond: Vector3 | null = null;
  let landing: Vector3 | null = null;
  if (depth !== null) {
    const over = offsetBy(front, inward, depth + radius + skinWidth + BEYOND);
    over.y = Math.max(stand.y, front.y + 2 * skinWidth);
    const below = castBody(body, over, DOWN, maxDrop);
    if (below && below.distance > 0 && isWalkable(body, below.normal)) {
      beyond = over;
      landing = new Vector3(over.x, over.y - Math.max(0, below.distance - 2 * skinWidth), over.z);
    }
  }
  return {
    found: {
      collider,
      front,
      normal,
      height,
      depth,
      stand: fits(body, stand) ? stand : null,
      beyond,
      landing
    },
    failure: null,
    at: front
  };
}

/**
 * Looks for an edge in front of a character that it can climb down from, by what is below it.
 *
 * @param feet - Where the feet are, in world space: standing on the ground that ends there.
 * @param direction - Level unit vector to look along.
 * @param options - How deep it has to go down there at least, how far to look, and what may be climbed.
 *
 * @public
 */
export function scanLedgeBelow(
  body: CharacterBody,
  feet: Vector3,
  direction: Vector3,
  options: { minDrop: number; reach?: number; climbable?: (hit: PhysicsQueryHit) => boolean }
): ScanResult<Ledge> {
  const { minDrop, reach = 0.6, climbable } = options;
  const query = { exclude: body.exclude };
  const ground = body.world.raycast(offsetBy(feet, UP, 0.1), DOWN, 0.1 + 6 * body.skinWidth, query);
  if (!ground) {
    return failed('nothing');
  }
  const start = offsetBy(feet, direction, reach);
  start.y = ground.point.y + DOWN_BALL + 0.05;
  const below = dropBall(body, start, DOWN_BALL, minDrop + 0.05);
  if (below) {
    return failed(below.distance <= 0 ? 'covered' : 'height', below.point);
  }
  const from = new Vector3(start.x, ground.point.y - FACE_BELOW_TOP, start.z);
  const face = body.world.raycast(from, Vector3.scale(direction, -1), reach + body.radius, query);
  const normal = face ? levelDirection(face.normal) : null;
  // An edge that runs along the way is not ahead
  if (!face || face.distance <= 0 || Vector3.dot(normal!, direction) < 0.5) {
    return failed('nothing');
  }
  if (isWalkable(body, face.normal)) {
    return failed('slope', face.point);
  }
  if (climbable && !climbable(face)) {
    return failed('forbidden', face.point);
  }
  const front = new Vector3(face.point.x, ground.point.y, face.point.z);
  return { found: { collider: face.collider, front, normal: normal! }, failure: null, at: front };
}

/**
 * Where the feet are when hanging from a ledge, `drop` below it: as near to the wall as the character
 * gets there. Null if there is no room.
 *
 * @param maxAway - How far out it may be kept by what sticks out further below.
 *
 * @public
 */
export function getHangPose(body: CharacterBody, ledge: Ledge, drop: number, maxAway = 0.4): Vector3 | null {
  const { front, normal } = ledge;
  const near = body.radius + body.skinWidth;
  const feet = offsetBy(front, normal, near);
  feet.y = front.y - drop;
  if (fits(body, feet)) {
    return feet;
  }
  // The wall may stick out further below
  const hit = castBody(body, offsetBy(feet, normal, maxAway), Vector3.scale(normal, -1), maxAway);
  if (!hit || hit.distance <= body.skinWidth) {
    return null;
  }
  const out = offsetBy(feet, normal, maxAway - hit.distance + body.skinWidth);
  return fits(body, out) ? out : null;
}

/**
 * How far below a ledge the feet are when hanging from it: `drop`, or less where the ground is nearer, on
 * which they then stand.
 *
 * @public
 */
export function getHangDrop(body: CharacterBody, ledge: Ledge, drop: number) {
  const { radius, skinWidth } = body;
  const from = offsetBy(ledge.front, ledge.normal, radius + skinWidth + 0.02);
  from.y -= radius + 0.05;
  const reach = drop - 2 * radius - 0.05 + 2 * skinWidth;
  const ground = reach > 0 ? dropBall(body, from, radius, reach) : null;
  return ground && ground.distance > 0 && isWalkable(body, ground.normal)
    ? Math.min(drop, ledge.front.y - ground.point.y - 2 * skinWidth)
    : drop;
}
