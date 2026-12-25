import { Vector3 } from '@zephyr3d/base';
import type { Collider, SceneNode } from '@zephyr3d/scene';

/**
 * A ladder: its node has its origin at the foot of the ladder, local Y up along it, and local +Z
 * toward the side it is climbed from.
 */
export interface Ladder {
  node: SceneNode;
  length: number;
  /** Half the thickness of its solid collider */
  halfThickness: number;
  /** The trigger in front of it that tells the character it can climb it */
  trigger: Collider;
}

const ladders = new Map<Collider, Ladder>();

export function registerLadder(ladder: Ladder) {
  ladders.set(ladder.trigger, ladder);
}

export function ladderOfTrigger(collider: Collider) {
  return ladders.get(collider) ?? null;
}

/** The ladder's foot, its direction up along it, and its face direction, in world space. */
export function ladderFrame(ladder: Ladder) {
  const m = ladder.node.worldMatrix;
  return {
    origin: m.transformPointAffine(Vector3.zero(), new Vector3()),
    axis: m.transformVectorAffine(Vector3.axisPY(), new Vector3()).inplaceNormalize(),
    face: m.transformVectorAffine(Vector3.axisPZ(), new Vector3()).inplaceNormalize()
  };
}

/** Where the feet are `along` meters up the ladder, `standOff` in front of its axis. */
export function ladderFeet(ladder: Ladder, along: number, standOff: number) {
  const { origin, axis, face } = ladderFrame(ladder);
  return new Vector3(
    origin.x + axis.x * along + face.x * standOff,
    origin.y + axis.y * along + face.y * standOff,
    origin.z + axis.z * along + face.z * standOff
  );
}

/** How far up the ladder the feet at `feet` are. */
export function ladderAlong(ladder: Ladder, feet: Vector3) {
  const { origin, axis } = ladderFrame(ladder);
  return Vector3.dot(Vector3.sub(feet, origin, new Vector3()), axis);
}
