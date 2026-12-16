import type { Nullable } from '@zephyr3d/base';
import { Matrix4x4, Vector2, Vector3 } from '@zephyr3d/base';
import type { Scene } from '../scene';
import { GraphNode } from '../graph_node';
import { Water } from '../water';
import { Primitive } from '../../render/primitive';
import { FFTWaveGenerator } from '../../render';
import type { Camera } from '../../camera';
import { BoundingBox } from '../../utility/bounding_volume';
import type { WaterRestSurface } from '../../material/water';
import type { RoadCurvePoint, RoadHandleMode, RoadProjection } from '../road/road_curve';
import { RoadCurve } from '../road/road_curve';
import { RiverProfile } from './river_profile';
import type { RiverFlowParams, RiverInflow } from './river_hydraulics';
import { RiverCourseState } from './river_hydraulics';
import type { RiverCourse, RiverFlowCourse, RiverOutletSurface } from './river_mesh';
import { buildRiverFlow, buildRiverSurface } from './river_mesh';
import { WaterFlowMap } from '../../render/water_flow';
import { RiverFlowField } from './river_flow_field';

/** Flow model of a course that belongs to no river */
const DEFAULT_FLOW: RiverFlowParams = { widthCoefficient: 3, roughness: 0.04 };

/**
 * A control point of a {@link RiverSpline}
 *
 * @remarks
 * The point lies on the still water: its height is the water level there, which the level
 * between points follows without overshooting (see {@link RiverProfile}). Width, depth and speed
 * follow from the flow (see {@link RiverCourseState}); a point can set any of them, which then
 * holds around it. Changing a property of a point that belongs to a river rebuilds the river. The
 * vectors returned by the getters are the point's own: assign a new value to change them.
 * @public
 */
export class RiverControlPoint implements RoadCurvePoint {
  /** @internal */
  _owner: Nullable<RiverSpline>;
  private readonly _position: Vector3;
  private _width: number;
  private _depth: number;
  private _speed: number;
  private _handleMode: RoadHandleMode;
  private readonly _inHandle: Vector3;
  private readonly _outHandle: Vector3;
  /**
   * Creates a control point
   * @param position - Position in the space of the river course, at the water level
   * @param width - River width here, 0 for the width of the flow
   */
  constructor(position?: Vector3, width = 0) {
    this._owner = null;
    this._position = position ? new Vector3(position) : new Vector3();
    this._width = Math.max(0, width);
    this._depth = 0;
    this._speed = 0;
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
  /** River width at this point in meters, bank to bank; 0 for the width of the flow */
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
  /** Mean depth of the water at this point in meters; 0 for the depth of the flow */
  get depth() {
    return this._depth;
  }
  set depth(val: number) {
    val = Math.max(0, val);
    if (val !== this._depth) {
      this._depth = val;
      this._changed();
    }
  }
  /**
   * Mean speed of the water at this point in meters per second, which sets the depth the flow
   * passes at; 0 for the speed of the flow. Not used where {@link depth} is set.
   */
  get speed() {
    return this._speed;
  }
  set speed(val: number) {
    val = Math.max(0, val);
    if (val !== this._speed) {
      this._speed = val;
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
    other._depth = this._depth;
    other._speed = this._speed;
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
 * Where a tributary joins the course it flows into
 * @public
 */
export interface RiverJunction {
  /** The course it flows into */
  outlet: RiverSpline;
  /** Distance along the outlet's center line where it joins */
  s: number;
  /** Horizontal distance from the tributary's last point to the outlet's center line */
  distance: number;
  /** Water level of the outlet there, in the space of the tributary */
  level: number;
}

/**
 * One course of a {@link River}: a spline through control points from the source downstream.
 *
 * @remarks
 * A child of the river it belongs to; the river draws one surface over all its courses. The
 * center line is a chain of cubic Bezier segments through the points, as for a road (see
 * {@link RoadCurve}); the water level follows the heights of the points. Points are in the space
 * of this node, which is placed in the river by its own transform.
 *
 * A course can flow into another course of the same river, its {@link outlet}: it then ends on the
 * outlet's center line, at the outlet's water level there, and its flow is added to the outlet's
 * from there on.
 * @public
 */
export class RiverSpline extends GraphNode {
  private _points: RiverControlPoint[];
  private _sourceFlow: number;
  private _outletId: string;
  private _curve: Nullable<RoadCurve>;
  private _standalone: Nullable<RiverCourseState>;
  /**
   * Creates a river course
   * @param scene - The scene to which the node belongs
   */
  constructor(scene: Scene) {
    super(scene);
    this._points = [];
    this._sourceFlow = 0.5;
    this._outletId = '';
    this._curve = null;
    this._standalone = null;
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
   * @param width - River width here, 0 for the width of the flow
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
  /** Flow at the source in m³/s; a tributary's flow is added downstream of where it joins */
  get sourceFlow() {
    return this._sourceFlow;
  }
  set sourceFlow(val: number) {
    val = Math.max(0.001, val);
    if (val !== this._sourceFlow) {
      this._sourceFlow = val;
      this.invalidate();
    }
  }
  /**
   * The course of the same river this one flows into, null for none. Its last point is meant to
   * lie on the outlet's center line; it is taken there at the outlet's water level.
   */
  get outlet(): Nullable<RiverSpline> {
    if (!this._outletId) {
      return null;
    }
    for (const course of this.river?.courses ?? []) {
      if (course !== this && course.persistentId === this._outletId) {
        return course;
      }
    }
    return null;
  }
  set outlet(val: Nullable<RiverSpline>) {
    this.outletId = val && val !== this ? val.persistentId : '';
  }
  /** Persistent id of the {@link outlet}, empty for none */
  get outletId() {
    return this._outletId;
  }
  set outletId(val: string) {
    val = val ?? '';
    if (val !== this._outletId) {
      this._outletId = val;
      this.invalidate();
    }
  }
  /** The center line, in the space of this node */
  get curve(): RoadCurve {
    if (!this._curve) {
      this._curve = new RoadCurve(this._points, false, 1);
    }
    return this._curve;
  }
  /** Length of the center line */
  get length() {
    return this.curve.length;
  }
  /**
   * The water along the course: level, flow, width, depth and speed, worked out with the rest of
   * the river
   */
  get state(): RiverCourseState {
    const state = this.river?.getCourseState(this);
    if (state) {
      return state;
    }
    if (!this._standalone) {
      this._standalone = new RiverCourseState(this.courseInput(this.levels(), []), DEFAULT_FLOW);
    }
    return this._standalone;
  }
  /** The water level along the center line, in the space of this node */
  get profile(): RiverProfile {
    return this.state.profile;
  }
  /** Water level at a distance along the center line, in the space of this node */
  levelAt(s: number) {
    const state = this.state;
    return state.sample(state.level, s);
  }
  /** Width bank to bank at a distance along the center line */
  widthAt(s: number) {
    const state = this.state;
    return state.sample(state.width, s);
  }
  /** Mean depth at a distance along the center line */
  depthAt(s: number) {
    const state = this.state;
    return state.sample(state.depth, s);
  }
  /** Flow in m³/s at a distance along the center line */
  flowAt(s: number) {
    const state = this.state;
    return state.sample(state.flow, s);
  }
  /** Mean speed of the water at a distance along the center line */
  speedAt(s: number) {
    const state = this.state;
    return state.sample(state.speed, s);
  }
  /** Where this course joins its {@link outlet}, null when it flows into none */
  get junction(): Nullable<RiverJunction> {
    return this.river?.getJunction(this) ?? null;
  }
  /** The river this course belongs to: its parent */
  get river(): Nullable<River> {
    return this.parent instanceof River ? this.parent : null;
  }
  /** Schedules the river to be rebuilt; called by the methods changing the course */
  invalidate() {
    this._curve = null;
    this._standalone = null;
    this.river?.invalidate();
  }
  /** @internal */
  levels(): number[] {
    return this._points.map((p) => p.position.y);
  }
  /** @internal */
  courseInput(levels: number[], inflows: RiverInflow[]) {
    return {
      curve: this.curve,
      levels,
      widths: this._points.map((p) => p.width),
      depths: this._points.map((p) => p.depth),
      speeds: this._points.map((p) => p.speed),
      sourceFlow: this._sourceFlow,
      inflows
    };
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

/** The worked out state of the courses of a river */
interface RiverNetwork {
  courses: RiverSpline[];
  states: Map<RiverSpline, RiverCourseState>;
  junctions: Map<RiverSpline, RiverJunction>;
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
 * The courses form a network: a tributary flows into another course (see
 * {@link RiverSpline.outlet}), and the flow adds up downstream. Width, depth and speed follow from
 * the flow (see {@link RiverCourseState}).
 *
 * The surface is as wide as the river plus {@link River.bankOverlap} on each side, under the
 * banks, so the waterline is where the terrain rises out of the water. It is built when a course
 * changes, and is not saved.
 * @public
 */
export class River extends Water {
  private _meshSpacing: number;
  private _bankOverlap: number;
  private _widthCoefficient: number;
  private _roughness: number;
  private _maxSlope: number;
  private _terrainBase: Nullable<ArrayBuffer>;
  private _dirty: boolean;
  private _builtCourses: RiverSpline[];
  private _network: Nullable<RiverNetwork>;
  private readonly _flowMap: WaterFlowMap;
  private _flowField: Nullable<RiverFlowField>;
  private readonly _flowScratch: Vector2;
  private _flowEdgeSpeed: number;
  /**
   * Creates a river
   * @param scene - The scene to which the node belongs
   */
  constructor(scene: Scene) {
    super(scene);
    this._meshSpacing = 0.5;
    this._bankOverlap = 1;
    this._widthCoefficient = 3;
    this._roughness = 0.04;
    this._maxSlope = 0.1;
    this._terrainBase = null;
    this._dirty = true;
    this._builtCourses = [];
    this._network = null;
    this._flowEdgeSpeed = 0.6;
    this.material.restSurface = 'mesh';
    // The water flows along the courses
    this._flowMap = new WaterFlowMap();
    this.material.flowMap = this._flowMap;
    this._flowField = null;
    this._flowScratch = new Vector2();
    // Ripples on a stream rather than swell: a light breeze, whose shortest waves are a few
    // decimeters long, small enough for the flow to show as it carries them. Not aligned with the
    // wind, so that they run every way alike and go nowhere of their own: waves running with the
    // wind would cross a stream that turns across it, faster than it flows
    const waves = new FFTWaveGenerator();
    waves.wind = new Vector2(1.2, 0.6);
    waves.alignment = 0;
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
  /**
   * Seconds each of the two phases of the flowing waves slides downstream before it is set back:
   * longer stretches the waves further where the water speeds up or turns, shorter shows the fade
   * between the phases more often
   */
  get flowPeriod() {
    return this.material.flowPeriod;
  }
  set flowPeriod(val: number) {
    this.material.flowPeriod = val;
  }
  /**
   * Speed of the water at the banks as a fraction of that at the center line, the mean across kept:
   * lower flows faster midstream and slower along the banks, and shears the flowing waves more
   * there, bending them into chevrons in fast, narrow streams; 1 flows alike across
   */
  get flowEdgeSpeed() {
    return this._flowEdgeSpeed;
  }
  set flowEdgeSpeed(val: number) {
    val = Math.min(Math.max(val, 0), 1);
    if (val !== this._flowEdgeSpeed) {
      this._flowEdgeSpeed = val;
      this.invalidate();
    }
  }
  /**
   * Scale of the foam where the water runs rapid: none up to a Froude number of 1, all of it from 2;
   * 0 for none
   */
  get whitewaterFoam() {
    return this.material.whitewaterFoam;
  }
  set whitewaterFoam(val: number) {
    this.material.whitewaterFoam = val;
  }
  /** Scale of the foam along the line where a tributary's water mixes with its outlet's; 0 for none */
  get confluenceFoam() {
    return this.material.confluenceFoam;
  }
  set confluenceFoam(val: number) {
    this.material.confluenceFoam = val;
  }
  /**
   * Scale of the foam where the water drives against rocks and other static geometry standing in
   * it, found in the scene's signed distance field (WebGPU, with the scene field on); 0 for none
   */
  get obstacleFoam() {
    return this.material.obstacleFoam;
  }
  set obstacleFoam(val: number) {
    this.material.obstacleFoam = val;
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
  /**
   * Width in meters of a course carrying 1 m³/s; width grows with the square root of the flow.
   * The style of the river: larger for broad, shallow streams
   */
  get widthCoefficient() {
    return this._widthCoefficient;
  }
  set widthCoefficient(val: number) {
    val = Math.max(0.01, val);
    if (val !== this._widthCoefficient) {
      this._widthCoefficient = val;
      this.invalidate();
    }
  }
  /** Manning's roughness of the bed: about 0.03 for a clean channel, 0.05 for a stony stream */
  get roughness() {
    return this._roughness;
  }
  set roughness(val: number) {
    val = Math.max(0.005, val);
    if (val !== this._roughness) {
      this._roughness = val;
      this.invalidate();
    }
  }
  /**
   * Steepest slope of the water surface fitting a profile keeps to, 0.1 for 10%. Ground that
   * falls faster is where a river would need a fall
   */
  get maxSlope() {
    return this._maxSlope;
  }
  set maxSlope(val: number) {
    this._maxSlope = Math.min(Math.max(val, 0.001), 1);
  }
  /**
   * The terrain before the river was fitted into it, kept by the editor so that fitting again
   * after the river moved starts from the original ground. Saved with the river; the engine does
   * not read it.
   */
  get terrainBase(): Nullable<ArrayBuffer> {
    return this._terrainBase;
  }
  set terrainBase(val: Nullable<ArrayBuffer>) {
    this._terrainBase = val && val.byteLength > 0 ? val : null;
  }
  /**
   * The terrain the river is fitted into: the closest ClipmapTerrain ancestor
   */
  get terrain() {
    let node = this.parent;
    while (node) {
      if (node.isClipmapTerrain()) {
        return node;
      }
      node = node.parent;
    }
    return null;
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
  /** Schedules the network to be worked out and the surface built again; called when a course changes */
  invalidate() {
    this._dirty = true;
    this._network = null;
    this.scene?.queueUpdateNode(this);
  }
  /**
   * The worked out state of a course of this river, null for a course that is not one of its
   * courses with at least two points
   * @internal
   */
  getCourseState(course: RiverSpline): Nullable<RiverCourseState> {
    return this.network.states.get(course) ?? null;
  }
  /**
   * Where a course joins its outlet, null when it flows into none
   * @internal
   */
  getJunction(course: RiverSpline): Nullable<RiverJunction> {
    return this.network.junctions.get(course) ?? null;
  }
  /**
   * World velocity of the river's current over a world XZ position, in meters per second,
   * horizontal: as the flow map has it, along each course at its speed there, fastest midstream
   * (see {@link River.flowEdgeSpeed}), blended where a tributary meets its outlet. Zero away from
   * the courses, and until the surface is built.
   * @param x - World X
   * @param z - World Z
   * @param out - Receives the velocity; a new vector if not given
   * @returns The velocity
   */
  getFlowVelocity(x: number, z: number, out?: Vector3): Vector3 {
    out = (out ?? new Vector3()).setXYZ(0, 0, 0);
    const field = this._flowField;
    if (!field) {
      return out;
    }
    // Back onto the courses' XZ along world Y, as the still water is found
    const m = this.worldMatrix;
    const det = m.m00 * m.m22 - m.m02 * m.m20;
    if (Math.abs(det) < 1e-12) {
      return out;
    }
    const dx = x - m.m03;
    const dz = z - m.m23;
    const v = field.velocityAt(
      (m.m22 * dx - m.m02 * dz) / det,
      (m.m00 * dz - m.m20 * dx) / det,
      this._flowScratch
    );
    // Out as the flow map takes it: the direction through the transform, the speed by its scale
    const wx = m.m00 * v.x + m.m02 * v.y;
    const wz = m.m20 * v.x + m.m22 * v.y;
    const l = Math.hypot(wx, wz);
    if (!(l > 1e-9)) {
      return out;
    }
    const k = (Math.hypot(v.x, v.y) * Math.hypot(m.m00, m.m10, m.m20)) / l;
    return out.setXYZ(wx * k, 0, wz * k);
  }
  /** {@inheritDoc SceneNode.update} */
  update(frameId: number, elapsedInSeconds: number) {
    // Built every frame it changed, seen or not: until it is built the bounds are not those of the
    // river, so waiting to be drawn could cull it for good
    if (this.attached) {
      this.refreshSurface();
      this.scene?.queueUpdateNode(this);
    }
    super.update(frameId, elapsedInSeconds);
  }
  /** {@inheritDoc SceneNode.updatePerCamera} */
  updatePerCamera(camera: Camera, elapsedInSeconds: number, deltaInSeconds: number) {
    if (!this.hidden) {
      this.refreshSurface();
    }
    this._flowMap.setTransform(this.worldMatrix);
    super.updatePerCamera(camera, elapsedInSeconds, deltaInSeconds);
  }
  /** {@inheritDoc Water.onDispose} */
  protected onDispose() {
    super.onDispose();
    this._flowMap.dispose();
  }
  /** The network, worked out again if a course changed, or one was added or taken away */
  private get network(): RiverNetwork {
    if (!this._network || !this.sameCourses(this._network.courses)) {
      this._network = this.computeNetwork();
    }
    return this._network;
  }
  /**
   * Junctions first, outlets before their tributaries, since a tributary ends at its outlet's
   * level; then the flows, tributaries before their outlets, since an outlet carries theirs
   */
  private computeNetwork(): RiverNetwork {
    const courses = this.courses;
    const valid = courses.filter((c) => c.numPoints >= 2);
    const network: RiverNetwork = { courses, states: new Map(), junctions: new Map() };
    // Outlets that lead back to a course make no junction
    const outletOf = new Map<RiverSpline, RiverSpline>();
    for (const c of valid) {
      const o = c.outlet;
      if (o && valid.includes(o)) {
        outletOf.set(c, o);
      }
    }
    for (const c of valid) {
      const seen = new Set<RiverSpline>([c]);
      for (let o = outletOf.get(c); o; o = outletOf.get(o)) {
        if (seen.has(o)) {
          outletOf.delete(c);
          break;
        }
        seen.add(o);
      }
    }
    // Levels, pinned at the junctions
    const levels = new Map<RiverSpline, number[]>();
    const levelsOf = (c: RiverSpline): number[] => {
      let out = levels.get(c);
      if (out) {
        return out;
      }
      out = c.levels();
      levels.set(c, out);
      const o = outletOf.get(c);
      if (o) {
        const junction = this.findJunction(c, o, levelsOf(o));
        if (junction) {
          network.junctions.set(c, junction);
          out[out.length - 1] = junction.level;
        }
      }
      return out;
    };
    // Flows, adding up downstream
    const endFlow = new Map<RiverSpline, number>();
    const flowOut = (c: RiverSpline): number => {
      let q = endFlow.get(c);
      if (q === undefined) {
        q = c.sourceFlow;
        for (const t of valid) {
          if (outletOf.get(t) === c && network.junctions.has(t)) {
            q += flowOut(t);
          }
        }
        endFlow.set(c, q);
      }
      return q;
    };
    for (const c of valid) {
      levelsOf(c);
    }
    const params: RiverFlowParams = { widthCoefficient: this._widthCoefficient, roughness: this._roughness };
    for (const c of valid) {
      const inflows: RiverInflow[] = [];
      for (const t of valid) {
        const junction = network.junctions.get(t);
        if (junction?.outlet === c) {
          inflows.push({ s: junction.s, flow: flowOut(t) });
        }
      }
      network.states.set(c, new RiverCourseState(c.courseInput(levelsOf(c), inflows), params));
    }
    return network;
  }
  /** Where a course's last point meets its outlet's center line, and the outlet's level there */
  private findJunction(
    course: RiverSpline,
    outlet: RiverSpline,
    outletLevels: number[]
  ): Nullable<RiverJunction> {
    const last = course.getPoint(course.numPoints - 1)!.position;
    // Course space to outlet space, through the river
    const toOutlet = Matrix4x4.multiplyAffine(
      Matrix4x4.invertAffine(outlet.localMatrix as Matrix4x4, new Matrix4x4()),
      course.localMatrix as Matrix4x4,
      new Matrix4x4()
    );
    const p = toOutlet.transformPointAffine(last, new Vector3());
    const curve = outlet.curve;
    const projection: RoadProjection = { s: 0, lateral: 0, distance: 0, position: new Vector3() };
    if (!curve.project(p.x, p.z, projection)) {
      return null;
    }
    // The outlet's level there, by its own points as pinned
    const n = outlet.numPoints;
    const profile = new RiverProfile(
      Array.from({ length: n }, (_, i) => curve.getPointS(i)),
      outletLevels
    );
    const at = Matrix4x4.invertAffine(toOutlet, new Matrix4x4()).transformPointAffine(
      new Vector3(projection.position.x, profile.evaluate(projection.s), projection.position.z),
      new Vector3()
    );
    return { outlet, s: projection.s, distance: projection.distance, level: at.y };
  }
  /** Builds the surface again if a course changed, or one was added or taken away */
  private refreshSurface() {
    if (!this._dirty && this.sameCourses(this._builtCourses)) {
      return;
    }
    const courses = this.courses;
    this._dirty = false;
    this._builtCourses = courses;
    const input: RiverCourse[] = [];
    const flowInput: RiverFlowCourse[] = [];
    for (const c of courses) {
      const state = this.getCourseState(c);
      if (state) {
        const junction = this.getJunction(c);
        const outlet = junction ? this.outletSurface(junction.outlet) : null;
        input.push({
          curve: c.curve,
          levelAt: (s) => state.sample(state.level, s),
          widthAt: (s) => state.sample(state.width, s),
          transform: c.localMatrix,
          outlet
        });
        flowInput.push({ curve: c.curve, state, transform: c.localMatrix, outlet });
      }
    }
    const flow = buildRiverFlow(flowInput, this._flowEdgeSpeed);
    this._flowMap.setGeometry(flow);
    this._flowField = flow ? new RiverFlowField(flow) : null;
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
  /** Where points of the surface are relative to the surface of a course, for its tributaries */
  private outletSurface(outlet: RiverSpline): Nullable<RiverOutletSurface> {
    const state = this.getCourseState(outlet);
    if (!state) {
      return null;
    }
    const toWorld = outlet.localMatrix as Matrix4x4;
    const toLocal = Matrix4x4.invertAffine(toWorld, new Matrix4x4());
    const curve = outlet.curve;
    const projection: RoadProjection = { s: 0, lateral: 0, distance: 0, position: new Vector3() };
    const p = new Vector3();
    const overlap = this._bankOverlap;
    return (x, z, out) => {
      toLocal.transformPointAffine(p.setXYZ(x, 0, z), p);
      if (!curve.project(p.x, p.z, projection)) {
        return false;
      }
      out.halfWidth = state.sample(state.width, projection.s) * 0.5 + overlap;
      out.distance = projection.distance - out.halfWidth;
      // Level across the outlet
      p.y = state.sample(state.level, projection.s);
      out.height = toWorld.transformPointAffine(p, p).y;
      return true;
    };
  }
  /** Whether the courses are those of a list, without allocating */
  private sameCourses(list: RiverSpline[]) {
    let n = 0;
    for (const child of this._children) {
      const node = child.get();
      if (node instanceof RiverSpline && node !== list[n++]) {
        return false;
      }
    }
    return n === list.length;
  }
}
