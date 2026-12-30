import { Vector3 } from '@zephyr3d/base';
import { GraphNode } from './graph_node';
import type { Scene } from './scene';
import { BoundingBox } from '../utility/bounding_volume';

/** Radius in meters of a local fog volume at scale 1, half the size of one that is a box */
const LOCAL_FOG_VOLUME_BASE_RADIUS_METERS = 5;

/**
 * What a {@link LocalFogVolume} does.
 *
 * - `add`: puts a sphere of fog into the scene.
 * - `clear`: takes fog away within it, all or a part of it.
 *
 * @public
 */
export type LocalFogVolumeMode = 'add' | 'clear';

/**
 * Shape of the space a {@link LocalFogVolume} clears of fog.
 *
 * @public
 */
export type LocalFogVolumeClearShape = 'box' | 'sphere';

/**
 * Fog placed in the scene - a patch of mist over a pond, smoke in a valley, haze in a room - or a
 * space cleared of it, such as a room that the fog outside does not reach into.
 *
 * @remarks
 * In the `add` {@link LocalFogVolume.mode | mode} it is a sphere centred on the node, its radius 5
 * meters times the largest scale of the node's world transform; scaling the node unevenly keeps it
 * a sphere. The fog inside it adds two densities: one thickest at the centre and thinning out
 * towards the surface (radial), and one falling off exponentially upwards along the node's local Y
 * axis (height), so rotating the node tilts the height falloff. Both have to be above zero for the
 * volume to show.
 *
 * In the `clear` mode it is a box or a sphere centred on the node. The box is 10 meters across at
 * scale 1, follows the scale of each axis and turns with the node. It thins the height fog of the
 * scene, volumetric or not, and the local fog volumes whose sort priority is not above its own, by
 * {@link LocalFogVolume.clearAmount}. The haze of the atmosphere, clouds and the water's murk stay
 * as they are.
 *
 * Volumes are drawn from back to front, nearest last, with the sort priority overriding the
 * distance; at most 32 take part in a view.
 *
 * @public
 */
export class LocalFogVolume extends GraphNode {
  /** @internal */
  private _mode: LocalFogVolumeMode;
  /** @internal */
  private _clearShape: LocalFogVolumeClearShape;
  /** @internal */
  private _clearAmount: number;
  /** @internal */
  private _clearFade: number;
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
    this._mode = 'add';
    this._clearShape = 'box';
    this._clearAmount = 1;
    this._clearFade = 0.2;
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
  /** Whether the volume puts fog into the scene or takes it away. Default `add`. */
  get mode() {
    return this._mode;
  }
  set mode(val: LocalFogVolumeMode) {
    if (val !== this._mode) {
      this._mode = val;
      this.invalidateBoundingVolume();
    }
  }
  /** Shape of the space cleared of fog, in the `clear` mode. Default `box`. */
  get clearShape() {
    return this._clearShape;
  }
  set clearShape(val: LocalFogVolumeClearShape) {
    if (val !== this._clearShape) {
      this._clearShape = val;
      this.invalidateBoundingVolume();
    }
  }
  /**
   * How much of the fog the `clear` mode takes away: 1 leaves none, 0.7 leaves three tenths of it.
   * Default 1.
   */
  get clearAmount() {
    return this._clearAmount;
  }
  set clearAmount(val: number) {
    this._clearAmount = Math.min(Math.max(val, 0), 1);
  }
  /**
   * Distance inwards from the edge of the volume over which the `clear` mode goes from the fog
   * outside to {@link LocalFogVolume.clearAmount}, in world units, at most half the size of the
   * volume along its shortest axis. Default 0.2.
   */
  get clearFade() {
    return this._clearFade;
  }
  set clearFade(val: number) {
    this._clearFade = Math.max(0, val);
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
  /** Radius of the volume at scale 1, or half the size of one that is a box, in world units */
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
  /** Whether the volume is a box, which it can only be in the `clear` mode */
  get isBox() {
    return this._mode === 'clear' && this._clearShape === 'box';
  }
  /** Radius of the sphere in world units, or that of the sphere around the box */
  get radius() {
    return this.isBox ? this.halfExtents.magnitude : this.baseRadius * this.worldScale;
  }
  /** Half the size of the volume along each of its axes, in world units: the radius if it is a sphere */
  get halfExtents(): Vector3 {
    const r = this.baseRadius;
    if (!this.isBox) {
      const s = r * this.worldScale;
      return new Vector3(s, s, s);
    }
    const m = this.worldMatrix;
    return new Vector3(
      r * Math.hypot(m[0], m[1], m[2]),
      r * Math.hypot(m[4], m[5], m[6]),
      r * Math.hypot(m[8], m[9], m[10])
    );
  }
  /**
   * {@inheritDoc SceneNode.isLocalFogVolume}
   * @override
   */
  isLocalFogVolume(): this is LocalFogVolume {
    return true;
  }
  /**
   * The local box that the world transform maps onto a box holding the volume: a sphere keeps its
   * radius along the axes the transform scales less
   * @internal
   */
  computeBoundingVolume() {
    if (this.isBox) {
      const half = this.baseRadius;
      const box = new BoundingBox();
      box.minPoint = new Vector3(-half, -half, -half);
      box.maxPoint = new Vector3(half, half, half);
      return box;
    }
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
