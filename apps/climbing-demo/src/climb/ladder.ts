import { Vector3 } from '@zephyr3d/base';
import type { Collider, SceneNode } from '@zephyr3d/scene';

/**
 * A ladder: its node has its origin at the foot of the ladder, local Y up along it, and local +Z
 * toward its front.
 */
export interface Ladder {
  node: SceneNode;
  length: number;
  /** Half the thickness of its solid collider */
  halfThickness: number;
  /** Climbed from either side, as a ladder standing free can be; otherwise only from its front */
  twoSided: boolean;
  /** The trigger where it can be climbed from, in front of it, or both sides for a two sided one */
  trigger: Collider;
}

/** The side of a ladder it is climbed from: its front, or its back */
export type LadderSide = 1 | -1;

const ladders = new Map<Collider, Ladder>();

export function registerLadder(ladder: Ladder) {
  ladders.set(ladder.trigger, ladder);
}

export function unregisterLadder(ladder: Ladder) {
  if (ladders.get(ladder.trigger) === ladder) {
    ladders.delete(ladder.trigger);
  }
}

export function ladderOfTrigger(collider: Collider) {
  return ladders.get(collider) ?? null;
}

/**
 * The ladder's foot, its direction up along it, and the direction its face climbed from `side`
 * looks, in world space.
 */
export function ladderFrame(ladder: Ladder, side: LadderSide = 1) {
  const m = ladder.node.worldMatrix;
  return {
    origin: m.transformPointAffine(Vector3.zero(), new Vector3()),
    axis: m.transformVectorAffine(Vector3.axisPY(), new Vector3()).inplaceNormalize(),
    face: m.transformVectorAffine(Vector3.axisPZ(), new Vector3()).inplaceNormalize().scaleBy(side)
  };
}

/** The side of the ladder a point is on, of the sides it is climbed from */
export function ladderSideOf(ladder: Ladder, point: Vector3): LadderSide {
  const { origin, face } = ladderFrame(ladder);
  return ladder.twoSided && Vector3.dot(Vector3.sub(point, origin, new Vector3()), face) < 0 ? -1 : 1;
}

/** Where the feet are `along` meters up the ladder, `standOff` out from its axis on `side`. */
export function ladderFeet(ladder: Ladder, along: number, standOff: number, side: LadderSide = 1) {
  const { origin, axis, face } = ladderFrame(ladder, side);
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
