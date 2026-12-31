import type { Nullable } from '@zephyr3d/base';
import { AABB, Vector3 } from '@zephyr3d/base';
import { GraphNode } from '../scene/graph_node';
import type { Scene } from '../scene/scene';
import { BoundingBox } from '../utility/bounding_volume';
import type { NavMeshData, NavMeshSettings } from './navmesh_data';

/** Voxels along each side of a tile */
const TILE_SIZE = 128;
/** Voxels in the radius of a character: what tells a door it fits through from one it does not */
const VOXELS_PER_RADIUS = 3;

/**
 * What the ground of a {@link NavMeshVolume} is taken from.
 *
 * - `colliders`: the static collision shapes, which is what characters stand on and bump into.
 * - `meshes`: the visible meshes and terrains, for scenes without physics.
 *
 * @public
 */
export type NavMeshSource = 'colliders' | 'meshes';

/**
 * The part of a scene that characters find their way in, and how large they are.
 *
 * @remarks
 * `buildNavMesh` of `@zephyr3d/navigation` works out where such characters can walk within the box
 * of the volume and gives the result back as a {@link NavMeshData}. Set as {@link
 * NavMeshVolume.navMesh}, it is what {@link Scene.navigation} finds paths on:
 *
 * ```ts
 * const volume = new NavMeshVolume(scene);
 * volume.size = new Vector3(80, 10, 80);
 * volume.navMesh = await buildNavMesh(volume);
 * const path = scene.navigation.findPath(from, to);
 * ```
 *
 * The nav mesh does not follow later changes of the volume, nor of the scene unless {@link
 * NavMeshVolume.dynamic} is set; build it again for those. What it is made from is up to {@link
 * NavMeshVolume.source}, and {@link SceneNode.walkability} takes single nodes out.
 *
 * Characters of different sizes need a volume each. Queries say who is asking with {@link
 * NavQueryOptions.agentRadius}.
 *
 * @public
 */
export class NavMeshVolume extends GraphNode {
  /** @internal */
  private readonly _size: Vector3;
  /** @internal */
  private _agentRadius: number;
  /** @internal */
  private _agentHeight: number;
  /** @internal */
  private _maxSlope: number;
  /** @internal */
  private _stepHeight: number;
  /** @internal */
  private _voxelSize: number;
  /** @internal */
  private _source: NavMeshSource;
  /** @internal */
  private _navMesh: Nullable<NavMeshData>;
  /** @internal */
  private _dynamic: boolean;
  /**
   * Creates a nav mesh volume
   * @param scene - The scene to which the volume belongs
   */
  constructor(scene: Scene) {
    super(scene);
    this._size = new Vector3(50, 10, 50);
    this._agentRadius = 0.3;
    this._agentHeight = 1.8;
    this._maxSlope = 45;
    this._stepHeight = 0.3;
    this._voxelSize = 0;
    this._source = 'colliders';
    this._navMesh = null;
    this._dynamic = false;
    this.invalidateBoundingVolume();
  }
  /**
   * Full size of the box, in local units, centred on the node. Characters walk on ground inside it
   * only, so it has to reach below the lowest floor and above the highest. Default (50, 10, 50).
   *
   * The box stays along the axes of the world: turning the node makes it as large as the turned box
   * needs.
   */
  get size(): Vector3 {
    return this._size;
  }
  set size(val: Vector3) {
    this._size.setXYZ(Math.max(0, val.x), Math.max(0, val.y), Math.max(0, val.z));
    this.invalidateBoundingVolume();
  }
  /**
   * Radius of the characters, in world units: how far they keep from walls and ledges, and how
   * narrow a passage can be. Default 0.3, that of {@link CharacterController}.
   */
  get agentRadius() {
    return this._agentRadius;
  }
  set agentRadius(val: number) {
    this._agentRadius = Math.max(0, val);
  }
  /** Height of the characters, in world units: how low a ceiling can be. Default 1.8. */
  get agentHeight() {
    return this._agentHeight;
  }
  set agentHeight(val: number) {
    this._agentHeight = Math.max(0, val);
  }
  /** Steepest ground the characters walk on, in degrees. Default 45. */
  get maxSlope() {
    return this._maxSlope;
  }
  set maxSlope(val: number) {
    this._maxSlope = Math.min(Math.max(val, 0), 89);
  }
  /** Highest step the characters walk up or down, in world units. Default 0.3. */
  get stepHeight() {
    return this._stepHeight;
  }
  set stepHeight(val: number) {
    this._stepHeight = Math.max(0, val);
  }
  /**
   * Width of the voxels the ground is measured with, in world units. Smaller follows walls more
   * closely and opens narrow passages; half the size takes about four times as long to build. 0
   * takes a third of {@link NavMeshVolume.agentRadius}. Default 0.
   */
  get voxelSize() {
    return this._voxelSize;
  }
  set voxelSize(val: number) {
    this._voxelSize = Math.max(0, val);
  }
  /** What the ground is taken from. Default `colliders`. */
  get source() {
    return this._source;
  }
  set source(val: NavMeshSource) {
    this._source = val;
  }
  /**
   * Whether where characters can walk follows the scene while it runs: what was added, removed, moved or
   * hidden since the nav mesh was built. The parts of it around a change are built again by workers in
   * the background, which takes some frames, see {@link NavigationWorld.whenBuilt}. Default false.
   *
   * @remarks
   * What moves does not count until it has stood still for half a second. Things with a rigid body that
   * is not static, such as crates, only count with their {@link SceneNode.walkability} set to
   * 'obstacle'. Doors that open and close cost less with a {@link NavLink} through them.
   *
   * Without a {@link NavMeshVolume.navMesh} all of it is built from the scene once that runs, as for
   * levels made in code. Characters can walk where it is ready.
   *
   * {@link NavMeshVolume.navMesh} itself stays as it is; {@link NavigationWorld.getNavMesh} gives the
   * nav mesh as it is now. Turned off again, it stays the way it is then.
   */
  get dynamic() {
    return this._dynamic;
  }
  set dynamic(val: boolean) {
    this._dynamic = !!val;
  }
  /** Where characters can walk, or null until built or loaded. */
  get navMesh(): Nullable<NavMeshData> {
    return this._navMesh;
  }
  set navMesh(val: Nullable<NavMeshData>) {
    this._navMesh = val ?? null;
  }
  /** What a nav mesh built now would be made for, with the voxels it would use. */
  getSettings(): NavMeshSettings {
    // Of the height without a radius to go by, for something as thin as a point
    const voxelSize =
      this._voxelSize ||
      (this._agentRadius > 0 ? this._agentRadius / VOXELS_PER_RADIUS : this._agentHeight / 18) ||
      0.1;
    return {
      agentRadius: this._agentRadius,
      agentHeight: this._agentHeight,
      maxSlope: this._maxSlope,
      stepHeight: this._stepHeight,
      voxelSize,
      voxelHeight: voxelSize / 2,
      tileSize: TILE_SIZE
    };
  }
  /** The box in world space a nav mesh is built for. */
  getWorldBounds(): AABB {
    return AABB.transform(this.computeBoundingVolume(), this.worldMatrix);
  }
  /**
   * {@inheritDoc SceneNode.isNavMeshVolume}
   * @override
   */
  isNavMeshVolume(): this is NavMeshVolume {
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
    this.scene!._addNavMeshVolume(this);
  }
  /** @internal */
  protected _onDetached() {
    super._onDetached();
    this.scene?._removeNavMeshVolume(this);
  }
}
