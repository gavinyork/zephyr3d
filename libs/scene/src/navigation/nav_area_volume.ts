import { Vector3 } from '@zephyr3d/base';
import { GraphNode } from '../scene/graph_node';
import type { Scene } from '../scene/scene';
import { BoundingBox } from '../utility/bounding_volume';

/** Least cost of ground, which ways would be free of charge without */
const MIN_COST = 0.01;

/**
 * A box in which characters walk reluctantly, gladly or not at all: water, a road, a flower bed.
 *
 * ```ts
 * const swamp = new NavAreaVolume(scene);
 * swamp.size = new Vector3(12, 2, 8);
 * swamp.cost = 5;
 * ```
 *
 * @remarks
 * Becomes part of the nav meshes built around it, see {@link NavMeshVolume}: build them again after a
 * change, or let them follow it with {@link NavMeshVolume.dynamic}. Hidden, it has no effect. It turns and scales with its node, and has to reach the ground it
 * is for.
 *
 * It counts as soon as a character's side is in it, not only its middle. Where several overlap, one
 * that can not be walked on wins, then the one with the highest cost.
 *
 * @public
 */
export class NavAreaVolume extends GraphNode {
  /** @internal */
  private readonly _size: Vector3;
  /** @internal */
  private _walkable: boolean;
  /** @internal */
  private _cost: number;
  /** @internal */
  private _area: string;
  /** Counts what changed besides its place. */
  _revision: number;
  /**
   * Creates an area volume
   * @param scene - The scene to which the volume belongs
   */
  constructor(scene: Scene) {
    super(scene);
    this._size = new Vector3(4, 2, 4);
    this._walkable = true;
    this._cost = 3;
    this._area = '';
    this._revision = 0;
    this.invalidateBoundingVolume();
  }
  /** Full size of the box, in local units, centred on the node. Default (4, 2, 4). */
  get size(): Vector3 {
    return this._size;
  }
  set size(val: Vector3) {
    this._size.setXYZ(Math.max(0, val.x), Math.max(0, val.y), Math.max(0, val.z));
    this._revision++;
    this.invalidateBoundingVolume();
  }
  /** Whether characters can walk in it at all. Default true. */
  get walkable() {
    return this._walkable;
  }
  set walkable(val: boolean) {
    this._walkable = !!val;
    this._revision++;
  }
  /**
   * How many times its length a way through it counts. With 3, characters go around it unless that is
   * more than three times as long; below 1 they go out of their way to walk in it, as on a road.
   * Default 3.
   */
  get cost() {
    return this._cost;
  }
  set cost(val: number) {
    this._cost = Math.max(MIN_COST, val);
    this._revision++;
  }
  /**
   * What kind of ground it is, such as `water`: a name by which {@link NavAgent.areaCosts} and {@link
   * NavQueryOptions.areaCosts} give single characters another cost. Several volumes may share one.
   * Default none.
   */
  get area() {
    return this._area;
  }
  set area(val: string) {
    this._area = val?.trim() ?? '';
    this._revision++;
  }
  /**
   * {@inheritDoc SceneNode.isNavAreaVolume}
   * @override
   */
  isNavAreaVolume(): this is NavAreaVolume {
    return true;
  }
  /** @internal */
  computeBoundingVolume() {
    const half = Vector3.scale(this._size, 0.5);
    return new BoundingBox(Vector3.scale(half, -1), half);
  }
  /** @internal */
  protected _onAttached() {
    super._onAttached();
    this.scene!._addNavAreaVolume(this);
  }
  /** @internal */
  protected _onDetached() {
    super._onDetached();
    this.scene?._removeNavAreaVolume(this);
  }
}
