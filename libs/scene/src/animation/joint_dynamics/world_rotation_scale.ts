import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '../../scene';

/** @internal */
export interface WorldRotationScale {
  tag: number;
  rotation: Quaternion;
  scale: Vector3;
}

const decomposed = new WeakMap<SceneNode, WorldRotationScale>();

/**
 * Rotation and scale of a node's world matrix, decomposed once each time the matrix changes. Every
 * spring colliding with a collider reads the collider's node each frame, and a chain reads each
 * bone again as the parent of the next one, so most reads find the matrix already decomposed.
 *
 * The result is shared storage: copy what is needed from it before the node or an ancestor moves.
 *
 * @internal
 */
export function getWorldRotationScale(node: SceneNode): Readonly<WorldRotationScale> {
  // Reading the matrix brings it up to date. From then on any change to it, from the node or
  // from an ancestor, increases the transform tag before the matrix can be read again.
  const matrix = node.worldMatrix;
  const tag = node.transformTag;
  let entry = decomposed.get(node);
  if (!entry) {
    entry = { tag: tag - 1, rotation: new Quaternion(), scale: new Vector3() };
    decomposed.set(node, entry);
  }
  if (entry.tag !== tag) {
    matrix.decompose(entry.scale, entry.rotation, null);
    entry.tag = tag;
  }
  return entry;
}
