import { Vector3 } from '@zephyr3d/base';
import { GraphNode } from './graph_node';
import type { Scene } from './scene';
import { BoundingBox } from '../utility/bounding_volume';

/** Radius in meters of a local fog volume at scale 1 */
const LOCAL_FOG_VOLUME_BASE_RADIUS_METERS = 5;

/**
 * A sphere of fog placed in the scene: a patch of mist over a pond, smoke in a valley, haze in a
 * room.
 *
 * @remarks
 * The sphere is centred on the node and its radius is 5 meters times the largest scale of the
 * node's world transform; scaling the node unevenly keeps it a sphere. The fog inside it adds two
 * densities: one thickest at the centre and thinning out towards the surface (radial), and one
 * falling off exponentially upwards along the node's local Y axis (height), so rotating the node
 * tilts the height falloff. Both have to be above zero for the volume to show.
 *
 * Volumes are drawn from back to front, nearest last, with the sort priority overriding the
 * distance; at most 32 are drawn per view.
 *
 * @public
 */
export class LocalFogVolume extends GraphNode {
  /** @internal */
  private _radialFogExtinction: number;
  /** @internal */
  private _heightFogExtinction: number;
  /** @internal */
  private _heightFogFalloff: number;
  /** @internal */
  private _heightFogOffset: number;
  /** @internal */
  private _fogPhaseG: number;
  /** @internal */
  private readonly _fogAlbedo: Vector3;
  /** @internal */
  private readonly _fogEmissive: Vector3;
  /** @internal */
  private _fogStartDistance: number;
  /** @internal */
  private _fogSortPriority: number;
  /**
   * Creates a local fog volume
   * @param scene - The scene to which the volume belongs
   */
  constructor(scene: Scene) {
    super(scene);
    this._radialFogExtinction = 1;
    this._heightFogExtinction = 1;
    this._heightFogFalloff = 1000;
    this._heightFogOffset = 0;
    this._fogPhaseG = 0.2;
    this._fogAlbedo = new Vector3(1, 1, 1);
    this._fogEmissive = new Vector3(0, 0, 0);
    this._fogStartDistance = 0;
    this._fogSortPriority = 0;
    this.invalidateBoundingVolume();
  }
  /**
   * Density of the fog at the centre of the sphere, thinning out to nothing at its surface
   * (per meter, for a sphere of 1 meter radius; it scales with the sphere). Default 1.
   */
  get radialFogExtinction() {
    return this._radialFogExtinction;
  }
  set radialFogExtinction(val: number) {
    this._radialFogExtinction = Math.max(0, val);
  }
  /**
   * Density of the height fog where the local height within the sphere is the height offset,
   * growing below and falling off above. Default 1.
   */
  get heightFogExtinction() {
    return this._heightFogExtinction;
  }
  set heightFogExtinction(val: number) {
    this._heightFogExtinction = Math.max(0, val);
  }
  /**
   * How quickly the height fog thins out upwards; smaller values give a softer, taller transition.
   * At least 1. Default 1000.
   */
  get heightFogFalloff() {
    return this._heightFogFalloff;
  }
  set heightFogFalloff(val: number) {
    this._heightFogFalloff = Math.max(1, val);
  }
  /**
   * Height within the sphere at which the height fog has its density, in units of the sphere
   * radius from its centre: -1 is the bottom of the sphere, 1 its top. Default 0.
   */
  get heightFogOffset() {
    return this._heightFogOffset;
  }
  set heightFogOffset(val: number) {
    this._heightFogOffset = val;
  }
  /**
   * How much more of the sunlight the fog scatters on towards the viewer than back, from 0 (evenly
   * all round) to 0.999. Default 0.2.
   */
  get fogPhaseG() {
    return this._fogPhaseG;
  }
  set fogPhaseG(val: number) {
    this._fogPhaseG = Math.min(Math.max(val, 0), 0.999);
  }
  /** Color the fog takes on under light, each channel 0 to 1. Default white. */
  get fogAlbedo(): Vector3 {
    return this._fogAlbedo;
  }
  set fogAlbedo(val: Vector3) {
    this._fogAlbedo.setXYZ(
      Math.min(Math.max(val.x, 0), 1),
      Math.min(Math.max(val.y, 0), 1),
      Math.min(Math.max(val.z, 0), 1)
    );
  }
  /** Light the fog gives off by itself. Default black. */
  get fogEmissive(): Vector3 {
    return this._fogEmissive;
  }
  set fogEmissive(val: Vector3) {
    this._fogEmissive.setXYZ(Math.max(val.x, 0), Math.max(val.y, 0), Math.max(val.z, 0));
  }
  /** Distance from the camera, in world units, within which the volume is not drawn. Default 0. */
  get fogStartDistance() {
    return this._fogStartDistance;
  }
  set fogStartDistance(val: number) {
    this._fogStartDistance = Math.max(0, val);
  }
  /**
   * Overrides the drawing order by distance, from -127 to 127: a volume with a lower priority is
   * drawn behind one with a higher priority. Default 0.
   */
  get fogSortPriority() {
    return this._fogSortPriority;
  }
  set fogSortPriority(val: number) {
    this._fogSortPriority = Math.min(Math.max(Math.round(val), -127), 127);
  }
  /** Radius of the volume at scale 1, in world units */
  get baseRadius() {
    return LOCAL_FOG_VOLUME_BASE_RADIUS_METERS / (this.scene?.metersPerUnit || 1);
  }
  /** Largest scale of the world transform, which sizes the sphere */
  get worldScale() {
    const m = this.worldMatrix;
    const sx = Math.hypot(m[0], m[1], m[2]);
    const sy = Math.hypot(m[4], m[5], m[6]);
    const sz = Math.hypot(m[8], m[9], m[10]);
    return Math.max(sx, sy, sz);
  }
  /** Radius of the sphere in world units */
  get radius() {
    return this.baseRadius * this.worldScale;
  }
  /**
   * {@inheritDoc SceneNode.isLocalFogVolume}
   * @override
   */
  isLocalFogVolume(): this is LocalFogVolume {
    return true;
  }
  /**
   * The local box that the world transform maps onto a box holding the sphere, as the sphere keeps
   * its radius along the axes the transform scales less
   * @internal
   */
  computeBoundingVolume() {
    const m = this.worldMatrix;
    const sx = Math.hypot(m[0], m[1], m[2]);
    const sy = Math.hypot(m[4], m[5], m[6]);
    const sz = Math.hypot(m[8], m[9], m[10]);
    const r = this.baseRadius * Math.max(sx, sy, sz);
    const ex = sx > 0 ? r / sx : 0;
    const ey = sy > 0 ? r / sy : 0;
    const ez = sz > 0 ? r / sz : 0;
    const bbox = new BoundingBox();
    bbox.minPoint = new Vector3(-ex, -ey, -ez);
    bbox.maxPoint = new Vector3(ex, ey, ez);
    return bbox;
  }
  /** @internal */
  protected _onTransformChanged(invalidateLocal: boolean) {
    super._onTransformChanged(invalidateLocal);
    // The local box depends on how unevenly the world transform scales
    this.invalidateBoundingVolume();
  }
  /** @internal */
  protected _onAttached() {
    super._onAttached();
    this.scene!._addLocalFogVolume(this);
  }
  /** @internal */
  protected _onDetached() {
    super._onDetached();
    this.scene?._removeLocalFogVolume(this);
  }
}
