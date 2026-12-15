import type { Nullable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import type { Scene } from '../scene';
import { GraphNode } from '../graph_node';
import { Water } from '../water';
import { Primitive } from '../../render/primitive';
import { FBMWaveGenerator } from '../../render';
import type { Camera } from '../../camera';
import { BoundingBox } from '../../utility/bounding_volume';
import type { WaterRestSurface } from '../../material/water';
import type { RoadCurvePoint, RoadHandleMode } from '../road/road_curve';
import { RoadCurve } from '../road/road_curve';
import { RiverProfile } from './river_profile';
import type { RiverCourse } from './river_mesh';
import { buildRiverSurface } from './river_mesh';

/**
 * A control point of a {@link RiverSpline}
 *
 * @remarks
 * The point lies on the still water: its height is the water level there, which the level
 * between points follows without overshooting (see {@link RiverProfile}). Changing a property of
 * a point that belongs to a river rebuilds the river. The vectors returned by the getters are the
 * point's own: assign a new value to change them.
 * @public
 */
export class RiverControlPoint implements RoadCurvePoint {
  /** @internal */
  _owner: Nullable<RiverSpline>;
  private readonly _position: Vector3;
  private _width: number;
  private _handleMode: RoadHandleMode;
  private readonly _inHandle: Vector3;
  private readonly _outHandle: Vector3;
  /**
   * Creates a control point
   * @param position - Position in the space of the river course, at the water level
   * @param width - River width here, 0 for the course's default width
   */
  constructor(position?: Vector3, width = 0) {
    this._owner = null;
    this._position = position ? new Vector3(position) : new Vector3();
    this._width = Math.max(0, width);
    this._handleMode = 'auto';
    this._inHandle = new Vector3();
    this._outHandle = new Vector3();
  }
  /** Position in the space of the river course; the height is the water level here */
  get position(): Vector3 {
    return this._position;
  }
  set position(val: Vector3) {
    this._position.set(val);
    this._changed();
  }
  /** River width at this point in meters, bank to bank; 0 uses {@link RiverSpline.width} */
  get width() {
    return this._width;
  }
  set width(val: number) {
    val = Math.max(0, val);
    if (val !== this._width) {
      this._width = val;
      this._changed();
    }
  }
  /** Always 0: the water is level across the river */
  get bank() {
    return 0;
  }
  /** How the handles are decided, see {@link RoadHandleMode} */
  get handleMode() {
    return this._handleMode;
  }
  set handleMode(val: RoadHandleMode) {
    if (val !== this._handleMode) {
      this._handleMode = val;
      this._changed();
    }
  }
  /** Incoming handle relative to the position, used unless the handle mode is auto */
  get inHandle(): Vector3 {
    return this._inHandle;
  }
  set inHandle(val: Vector3) {
    this._inHandle.set(val);
    this._changed();
  }
  /** Outgoing handle relative to the position, used unless the handle mode is auto */
  get outHandle(): Vector3 {
    return this._outHandle;
  }
  set outHandle(val: Vector3) {
    this._outHandle.set(val);
    this._changed();
  }
  /** A copy of the point, not belonging to any river */
  clone() {
    const other = new RiverControlPoint(this._position, this._width);
    other._handleMode = this._handleMode;
    other._inHandle.set(this._inHandle);
    other._outHandle.set(this._outHandle);
    return other;
  }
  private _changed() {
    this._owner?.invalidate();
  }
}

/**
 * One course of a {@link River}: a spline through control points from the source downstream.
 *
 * @remarks
 * A child of the river it belongs to; the river draws one surface over all its courses. The
 * center line is a chain of cubic Bezier segments through the points, as for a road (see
 * {@link RoadCurve}); the water level follows the heights of the points. Points are in the space
 * of this node, which is placed in the river by its own transform.
 * @public
 */
export class RiverSpline extends GraphNode {
  private _points: RiverControlPoint[];
  private _width: number;
  private _curve: Nullable<RoadCurve>;
  private _profile: Nullable<RiverProfile>;
  /**
   * Creates a river course
   * @param scene - The scene to which the node belongs
   */
  constructor(scene: Scene) {
    super(scene);
    this._points = [];
    this._width = 3;
    this._curve = null;
    this._profile = null;
  }
  /** Number of control points */
  get numPoints() {
    return this._points.length;
  }
  /**
   * Gets a control point
   * @param index - Point index, from the source
   */
  getPoint(index: number): Nullable<RiverControlPoint> {
    return this._points[index] ?? null;
  }
  /**
   * Replaces all control points; a point that belongs to another course is copied
   * @param points - The new points, from the source downstream
   */
  setPoints(points: readonly RiverControlPoint[]) {
    for (const p of this._points) {
      p._owner = null;
    }
    this._points = points.map((p) => this.adopt(p));
    this.invalidate();
  }
  /**
   * Inserts a control point; a point that belongs to another course is copied
   * @param point - The point
   * @param index - Where to insert it, at the end when omitted
   */
  insertPoint(point: RiverControlPoint, index?: number) {
    const i = index === undefined ? this._points.length : Math.min(Math.max(index, 0), this._points.length);
    this._points.splice(i, 0, this.adopt(point));
    this.invalidate();
  }
  /**
   * Appends a control point downstream
   * @param position - Position in the space of the course, at the water level
   * @param width - River width here, 0 for the default
   * @returns The new point
   */
  addPoint(position: Vector3, width = 0) {
    const p = new RiverControlPoint(position, width);
    this.insertPoint(p);
    return p;
  }
  /**
   * Removes a control point
   * @param index - Point index
   */
  removePoint(index: number) {
    const p = this._points[index];
    if (p) {
      p._owner = null;
      this._points.splice(index, 1);
      this.invalidate();
    }
  }
  /** River width in meters, bank to bank, at points whose own width is 0 */
  get width() {
    return this._width;
  }
  set width(val: number) {
    val = Math.max(0.1, val);
    if (val !== this._width) {
      this._width = val;
      this.invalidate();
    }
  }
  /** The center line, in the space of this node */
  get curve(): RoadCurve {
    if (!this._curve) {
      this._curve = new RoadCurve(this._points, false, this._width);
    }
    return this._curve;
  }
  /** The water level along the center line, in the space of this node */
  get profile(): RiverProfile {
    if (!this._profile) {
      const curve = this.curve;
      const s = this._points.map((_, i) => curve.getPointS(i));
      this._profile = new RiverProfile(
        s,
        this._points.map((p) => p.position.y)
      );
    }
    return this._profile;
  }
  /** Length of the center line */
  get length() {
    return this.curve.length;
  }
  /** The river this course belongs to: its parent */
  get river(): Nullable<River> {
    return this.parent instanceof River ? this.parent : null;
  }
  /** Schedules the river to be rebuilt; called by the methods changing the course */
  invalidate() {
    this._curve = null;
    this._profile = null;
    this.river?.invalidate();
  }
  /** @internal */
  protected _onTransformChanged(invalidateLocal: boolean) {
    super._onTransformChanged(invalidateLocal);
    // Placed in the river by its own transform; moving the river moves the surface as it is
    if (invalidateLocal) {
      this.river?.invalidate();
    }
  }
  /** {@inheritDoc SceneNode.onDispose} */
  protected onDispose() {
    for (const p of this._points) {
      p._owner = null;
    }
    this._points = [];
    super.onDispose();
  }
  private adopt(point: RiverControlPoint) {
    const p = point._owner && point._owner !== this ? point.clone() : point;
    p._owner = this;
    return p;
  }
}

/**
 * A river: water whose surface is built along the {@link RiverSpline} courses under it.
 *
 * @remarks
 * The still water follows each course at the water level of its points, level across the river
 * and descending along it (see {@link Water.restSurface}); everything else, the look of the water,
 * the waves, the foam, the interaction and the underwater view, is that of {@link Water}. The
 * waves suit a river best small: they are raised over the still water along world Y, which keeps
 * them right on the gentle slopes of a river, up to about 15%.
 *
 * The surface reaches {@link River.bankOverlap} past the width of the river on each side, under
 * the banks, so the waterline is where the terrain rises out of the water. It is built when a
 * course changes, and is not saved.
 * @public
 */
export class River extends Water {
  private _meshSpacing: number;
  private _bankOverlap: number;
  private _dirty: boolean;
  private _builtCourses: RiverSpline[];
  /**
   * Creates a river
   * @param scene - The scene to which the node belongs
   */
  constructor(scene: Scene) {
    super(scene);
    this._meshSpacing = 0.5;
    this._bankOverlap = 1;
    this._dirty = true;
    this._builtCourses = [];
    this.material.restSurface = 'mesh';
    // Ripples on a stream rather than swell
    const waves = new FBMWaveGenerator();
    waves.amplitude = 0.05;
    this.waveGenerator = waves;
  }
  /** Always `mesh`: the still water follows the courses */
  get restSurface(): WaterRestSurface {
    return 'mesh';
  }
  set restSurface(_val: WaterRestSurface) {}
  /** {@inheritDoc Water.generatesSurface} */
  get generatesSurface() {
    return true;
  }
  /** Distance in meters between the vertices of the surface, along the river and across it */
  get meshSpacing() {
    return this._meshSpacing;
  }
  set meshSpacing(val: number) {
    val = Math.min(Math.max(val, 0.1), 10);
    if (val !== this._meshSpacing) {
      this._meshSpacing = val;
      this.invalidate();
    }
  }
  /** How far in meters the surface reaches past the width of the river on each side, under the banks */
  get bankOverlap() {
    return this._bankOverlap;
  }
  set bankOverlap(val: number) {
    val = Math.max(0, val);
    if (val !== this._bankOverlap) {
      this._bankOverlap = val;
      this.invalidate();
    }
  }
  /** The courses of the river: the {@link RiverSpline} children */
  get courses(): RiverSpline[] {
    const courses: RiverSpline[] = [];
    for (const child of this.children) {
      if (child instanceof RiverSpline) {
        courses.push(child);
      }
    }
    return courses;
  }
  /** Schedules the surface to be rebuilt; called when a course changes */
  invalidate() {
    this._dirty = true;
  }
  /** {@inheritDoc SceneNode.updatePerCamera} */
  updatePerCamera(camera: Camera, elapsedInSeconds: number, deltaInSeconds: number) {
    if (!this.hidden) {
      this.refreshSurface();
    }
    super.updatePerCamera(camera, elapsedInSeconds, deltaInSeconds);
  }
  /** Builds the surface again if a course changed, or one was added or taken away */
  private refreshSurface() {
    if (!this._dirty && this.sameCourses()) {
      return;
    }
    const courses = this.courses;
    this._dirty = false;
    this._builtCourses = courses;
    const input: RiverCourse[] = courses
      .filter((c) => c.numPoints >= 2)
      .map((c) => ({ curve: c.curve, profile: c.profile, transform: c.localMatrix }));
    const geometry = buildRiverSurface(input, {
      spacing: this._meshSpacing,
      bankOverlap: this._bankOverlap
    });
    if (!geometry) {
      this.setSurfaceMesh(null);
      return;
    }
    const primitive = new Primitive();
    primitive.createAndSetVertexBuffer('position_f32x3', geometry.positions);
    primitive.createAndSetVertexBuffer('normal_f32x3', geometry.normals);
    primitive.createAndSetIndexBuffer(geometry.indices);
    primitive.primitiveType = 'triangle-list';
    primitive.indexCount = geometry.indices.length;
    primitive.setBoundingVolume(new BoundingBox(geometry.min, geometry.max));
    this.setSurfaceMesh(primitive, { positions: geometry.positions, indices: geometry.indices });
  }
  /** Whether the courses are those the surface was built from, without allocating */
  private sameCourses() {
    let n = 0;
    for (const child of this._children) {
      const node = child.get();
      if (node instanceof RiverSpline && node !== this._builtCourses[n++]) {
        return false;
      }
    }
    return n === this._builtCourses.length;
  }
}
