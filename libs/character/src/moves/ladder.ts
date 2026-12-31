import { Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '@zephyr3d/scene';

const ladders = new Set<Ladder>();

/**
 * Settings of a {@link Ladder}.
 *
 * @public
 */
export interface LadderOptions {
  /** How far it reaches up from its foot, in the space of its node. */
  length: number;
  /** Default 0.6. */
  width?: number;
  /** How thick it is. Default 0.06. */
  thickness?: number;
  /** Whether it can be climbed from behind as well, as one that stands free can. Default false. */
  twoSided?: boolean;
}

/**
 * Makes a node a ladder, for {@link LadderMove} to climb.
 *
 * @remarks
 * The origin of the node is the foot of the ladder, +Y runs up along it and +Z points to the side it is
 * climbed from. It may lean. For characters to go along with a ladder that moves, its node needs a
 * collider.
 *
 * It lasts for as long as its node does, or until it is disposed, and can be climbed while the node is in
 * the scene. A script that makes its node a ladder disposes it when the script ends.
 *
 * @public
 */
export class Ladder {
  readonly length: number;
  readonly width: number;
  readonly thickness: number;
  readonly twoSided: boolean;
  private _node: SceneNode | null;
  constructor(node: SceneNode, options: LadderOptions) {
    this._node = node;
    this.length = options.length;
    this.width = options.width ?? 0.6;
    this.thickness = options.thickness ?? 0.06;
    this.twoSided = !!options.twoSided;
    ladders.add(this);
    node.on('dispose', this.dispose, this);
  }
  /** Its node, or null once it is disposed. */
  get node(): SceneNode | null {
    return this._node;
  }
  /** Whether there is a ladder to climb. */
  get isThere() {
    return !!this._node?.attached;
  }
  /** Makes the node an ordinary one again. */
  dispose() {
    this._node?.off('dispose', this.dispose, this);
    this._node = null;
    ladders.delete(this);
  }
  /**
   * Its foot, the direction up along it and the one its face looks, in world space.
   *
   * @param side - 1 for its front, -1 for its back.
   */
  getFrame(side: 1 | -1 = 1): LadderFrame {
    const m = this._node!.worldMatrix;
    const up = m.transformVectorAffine(Vector3.axisPY(), new Vector3());
    const scale = up.magnitude;
    return {
      foot: m.transformPointAffine(Vector3.zero(), new Vector3()),
      up: up.scaleBy(1 / scale),
      face: m.transformVectorAffine(Vector3.axisPZ(), new Vector3()).inplaceNormalize().scaleBy(side),
      length: this.length * scale
    };
  }
}

/** Where a ladder is, in world space. @public */
export interface LadderFrame {
  foot: Vector3;
  up: Vector3;
  face: Vector3;
  length: number;
}

/** The ladders in the scene of a node. @public */
export function getLadders(node: SceneNode): Ladder[] {
  return [...ladders].filter((ladder) => ladder.isThere && ladder.node!.scene === node.scene);
}
