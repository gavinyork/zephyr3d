import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { NodePhysics, PhysicsQueryHit, PhysicsShape, PhysicsWorld, SceneNode } from '@zephyr3d/scene';

const UPRIGHT = Quaternion.identity();
/** By how much less room a way is checked for than there has to be where it ends */
const WAY_SLACK = 0.01;

/**
 * The size of a character and the world it is in, as looking for ways to climb needs them. No
 * character has to be there: a level can be searched for places where one could climb.
 *
 * @public
 */
export interface CharacterBody {
  world: PhysicsWorld;
  /** What is left out of all looking: the character itself, or nothing for one that is not there. */
  exclude: readonly NodePhysics[];
  /** Of its upright capsule, whose lowest point is at the feet. */
  radius: number;
  height: number;
  /** Gap kept to walls; it stands twice this high above the ground. */
  skinWidth: number;
  /** Steepest slope it can stand on, in degrees. */
  slopeLimit: number;
}

/**
 * The body of a character with a {@link @zephyr3d/scene!CharacterController}, or null while it is in no
 * scene, has no controller, or physics is not loaded.
 *
 * @public
 */
export function getCharacterBody(node: SceneNode): CharacterBody | null {
  const controller = node.physics?.character;
  const world = controller?.world;
  if (!controller || !world) {
    return null;
  }
  const { radius, height, skinWidth, slopeLimit } = controller;
  return { world, exclude: [node.physics!], radius, height, skinWidth, slopeLimit };
}

/** The level part of a vector as a unit vector, or zero when it has none. @public */
export function levelDirection(v: Vector3): Vector3 {
  const out = new Vector3(v.x, 0, v.z);
  return out.magnitudeSq > 1e-8 ? out.inplaceNormalize() : out.setXYZ(0, 0, 0);
}

/** `a` and `b` times `scale`, added. @public */
export function offsetBy(a: Vector3, b: Vector3, scale: number): Vector3 {
  return new Vector3(a.x + b.x * scale, a.y + b.y * scale, a.z + b.z * scale);
}

/** Whether a character can stand on a surface that faces this way. @public */
export function isWalkable(body: CharacterBody, normal: Vector3) {
  return normal.y >= Math.cos((body.slopeLimit * Math.PI) / 180);
}

/** What the capsule of a character with its feet at `feet` hits first on its way. @public */
export function castBody(
  body: CharacterBody,
  feet: Vector3,
  direction: Vector3,
  distance: number,
  slack = 0
): PhysicsQueryHit | null {
  const shape: PhysicsShape = {
    type: 'capsule',
    radius: body.radius - slack,
    height: body.height - 2 * slack
  };
  const center = new Vector3(feet.x, feet.y + body.height / 2, feet.z);
  return body.world.shapeCast(shape, center, UPRIGHT, direction, distance, { exclude: body.exclude });
}

/** What a ball on its way down hits first. @public */
export function dropBall(
  body: CharacterBody,
  center: Vector3,
  radius: number,
  distance: number
): PhysicsQueryHit | null {
  return body.world.shapeCast({ type: 'sphere', radius }, center, UPRIGHT, new Vector3(0, -1, 0), distance, {
    exclude: body.exclude
  });
}

/** Whether there is room for a character with its feet at `feet`. @public */
export function fits(body: CharacterBody, feet: Vector3) {
  const { radius, height } = body;
  const center = new Vector3(feet.x, feet.y + height / 2, feet.z);
  return (
    body.world.overlap({ type: 'capsule', radius, height }, center, UPRIGHT, { exclude: body.exclude })
      .length === 0
  );
}

/** Whether a character can get along a line of points, which its feet follow, without hitting anything. @public */
export function isWayClear(body: CharacterBody, points: readonly Vector3[]) {
  for (let i = 1; i < points.length; i++) {
    const way = Vector3.sub(points[i], points[i - 1], new Vector3());
    const length = way.magnitude;
    if (length > 1e-4 && castBody(body, points[i - 1], way.scaleBy(1 / length), length, WAY_SLACK)) {
      return false;
    }
  }
  return true;
}
