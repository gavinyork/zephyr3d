import type { Immutable, Matrix4x4, Nullable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import type { RoadCurve } from '../road/road_curve';
import { createRoadFrame } from '../road/road_curve';
import type { WaterFlowGeometry } from '../../render/water_flow';
import { flowProfileCurvature } from '../../render/water_flow';
import type { RiverCourseState } from './river_hydraulics';

/** Fraction of the turning radius the inner half of a cross section may reach before it folds */
const FOLD_LIMIT = 0.9;
/** Shortest distance in meters over which a tributary's surface eases into its outlet's */
const MIN_OUTLET_BLEND = 2;

/**
 * Where a point is relative to the surface of the course a tributary flows into
 * @internal
 */
export interface RiverOutletPoint {
  /** Horizontal distance to the edge of the outlet's surface, negative within it */
  distance: number;
  /** Distance from the outlet's center line to the edge of its surface there */
  halfWidth: number;
  /** Height of the outlet's surface there */
  height: number;
}

/**
 * Finds where a point in the space of the surface is relative to an outlet's surface
 * @returns false where the outlet has no surface to measure from
 * @internal
 */
export type RiverOutletSurface = (x: number, z: number, out: RiverOutletPoint) => boolean;

/**
 * One course of a river to build the surface of
 * @internal
 */
export interface RiverCourse {
  /** The center line, in the space of the course */
  curve: RoadCurve;
  /** The water level at a distance along the center line */
  levelAt: (s: number) => number;
  /** The width bank to bank at a distance along the center line */
  widthAt: (s: number) => number;
  /** From the space of the course to that of the surface, null for the same space */
  transform: Nullable<Immutable<Matrix4x4>>;
  /** For a tributary, the surface of the course it flows into */
  outlet?: Nullable<RiverOutletSurface>;
}

/**
 * How the river surface is built
 * @internal
 */
export interface RiverSurfaceOptions {
  /** Distance in meters between vertices, along the river and across it */
  spacing: number;
  /** How far in meters the surface reaches past the river's width on each side, under the banks */
  bankOverlap: number;
}

/**
 * The river surface: one triangle list over all the courses
 * @internal
 */
export interface RiverSurfaceGeometry {
  /** Three floats per vertex */
  positions: Float32Array<ArrayBuffer>;
  /** Upward normal of the still water, three floats per vertex */
  normals: Float32Array<ArrayBuffer>;
  indices: Uint16Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;
  min: Vector3;
  max: Vector3;
}

/** A course sampled into a grid: rows along it, columns across */
interface CourseGrid {
  positions: Float32Array;
  rows: number;
  cols: number;
  /** For a tributary, the distance of each vertex to the edge of its outlet's surface */
  outletDistance: Nullable<Float32Array>;
  outlet: Nullable<RiverOutletSurface>;
}

/**
 * Builds the still-water surface of a river: along each course a strip level
 * across, at the course's water level, as wide as the river plus the overlap
 * under each bank. The banks the terrain raises around it cut the waterline.
 *
 * Inside a bend too tight for the strip, its inner half is narrowed so it does
 * not fold over itself. A tributary's strip ends at the edge of its outlet's,
 * cut along it, and eases into the outlet's height before it: the two surfaces
 * meet without overlapping, which would show where they cross.
 *
 * @param courses - The courses
 * @param options - Tessellation and overlap
 * @returns The surface, or null when no course has length
 * @internal
 */
export function buildRiverSurface(
  courses: readonly RiverCourse[],
  options: RiverSurfaceOptions
): Nullable<RiverSurfaceGeometry> {
  const spacing = Math.max(0.05, options.spacing);
  const overlap = Math.max(0, options.bankOverlap);
  const grids: CourseGrid[] = [];
  for (const course of courses) {
    const grid = sampleCourse(course, spacing, overlap);
    if (grid) {
      grids.push(grid);
    }
  }
  if (grids.length === 0) {
    return null;
  }
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (const g of grids) {
    const base = positions.length / 3;
    const stride = g.cols + 1;
    const gridNormal = new Float32Array(g.positions.length);
    gridNormals(g, gridNormal, 0);
    for (let i = 0; i < g.positions.length; i++) {
      positions.push(g.positions[i]);
      normals.push(gridNormal[i]);
    }
    const clip = g.outletDistance ? triangleClipper(g, base, positions, normals, indices) : null;
    for (let k = 0; k < g.rows; k++) {
      for (let j = 0; j < g.cols; j++) {
        const a = base + k * stride + j;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        // Counter-clockwise seen from above: across is to the right of along
        if (clip) {
          clip(a, b, c);
          clip(b, d, c);
        } else {
          indices.push(a, b, c, b, d, c);
        }
      }
    }
  }
  if (indices.length === 0) {
    return null;
  }
  const min = new Vector3(Infinity, Infinity, Infinity);
  const max = new Vector3(-Infinity, -Infinity, -Infinity);
  for (let i = 0; i < positions.length; i += 3) {
    min.setXYZ(
      Math.min(min.x, positions[i]),
      Math.min(min.y, positions[i + 1]),
      Math.min(min.z, positions[i + 2])
    );
    max.setXYZ(
      Math.max(max.x, positions[i]),
      Math.max(max.y, positions[i + 1]),
      Math.max(max.z, positions[i + 2])
    );
  }
  const numVertices = positions.length / 3;
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: numVertices > 65535 ? new Uint32Array(indices) : new Uint16Array(indices),
    min,
    max
  };
}

/**
 * Emits the triangles of a tributary's grid cut along the edge of its outlet's surface: the part
 * within is dropped, and the vertices made on the edge, one per grid edge it crosses, take the
 * outlet's height there
 */
function triangleClipper(
  g: CourseGrid,
  base: number,
  positions: number[],
  normals: number[],
  indices: number[]
) {
  const distance = g.outletDistance!;
  const at: RiverOutletPoint = { distance: 0, halfWidth: 0, height: 0 };
  const made = new Map<number, number>();
  const n = (g.rows + 1) * (g.cols + 1);
  const cut = (v0: number, v1: number) => {
    if (v0 > v1) {
      [v0, v1] = [v1, v0];
    }
    const key = (v0 - base) * n + (v1 - base);
    let v = made.get(key);
    if (v === undefined) {
      const d0 = distance[v0 - base];
      const d1 = distance[v1 - base];
      const t = d0 / (d0 - d1);
      const o0 = v0 * 3;
      const o1 = v1 * 3;
      const x = positions[o0] + (positions[o1] - positions[o0]) * t;
      let y = positions[o0 + 1] + (positions[o1 + 1] - positions[o0 + 1]) * t;
      const z = positions[o0 + 2] + (positions[o1 + 2] - positions[o0 + 2]) * t;
      if (g.outlet!(x, z, at)) {
        y = at.height;
      }
      let nx = normals[o0] + (normals[o1] - normals[o0]) * t;
      let ny = normals[o0 + 1] + (normals[o1 + 1] - normals[o0 + 1]) * t;
      let nz = normals[o0 + 2] + (normals[o1 + 2] - normals[o0 + 2]) * t;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l;
      ny /= l;
      nz /= l;
      v = positions.length / 3;
      positions.push(x, y, z);
      normals.push(nx, ny, nz);
      made.set(key, v);
    }
    return v;
  };
  const polygon: number[] = [];
  return (a: number, b: number, c: number) => {
    const da = distance[a - base];
    const db = distance[b - base];
    const dc = distance[c - base];
    if (da >= 0 && db >= 0 && dc >= 0) {
      indices.push(a, b, c);
      return;
    }
    if (da < 0 && db < 0 && dc < 0) {
      return;
    }
    // The part outside, in order, then as a fan
    polygon.length = 0;
    const corners = [a, b, c];
    const ds = [da, db, dc];
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      if (ds[i] >= 0) {
        polygon.push(corners[i]);
      }
      if (ds[i] >= 0 !== ds[j] >= 0) {
        polygon.push(cut(corners[i], corners[j]));
      }
    }
    for (let i = 1; i + 1 < polygon.length; i++) {
      indices.push(polygon[0], polygon[i], polygon[i + 1]);
    }
  };
}

/** Samples a course into a grid in the space of the surface, null for a course without length */
function sampleCourse(course: RiverCourse, spacing: number, overlap: number): Nullable<CourseGrid> {
  const curve = course.curve;
  const length = curve.length;
  if (curve.numSegments === 0 || !(length > 1e-3)) {
    return null;
  }
  const rows = Math.max(1, Math.ceil(length / spacing));
  const count = rows + 1;
  const cx = new Float64Array(count);
  const cz = new Float64Array(count);
  const tx = new Float64Array(count);
  const tz = new Float64Array(count);
  const half = new Float64Array(count);
  const level = new Float64Array(count);
  const frame = createRoadFrame();
  let maxHalf = 0;
  for (let k = 0; k < count; k++) {
    const s = (length * k) / rows;
    curve.sample(s, frame);
    cx[k] = frame.position.x;
    cz[k] = frame.position.z;
    const l = Math.hypot(frame.tangent.x, frame.tangent.z);
    tx[k] = l > 1e-6 ? frame.tangent.x / l : 0;
    tz[k] = l > 1e-6 ? frame.tangent.z / l : -1;
    half[k] = course.widthAt(s) * 0.5 + overlap;
    level[k] = course.levelAt(s);
    maxHalf = Math.max(maxHalf, half[k]);
  }
  const cols = Math.max(2, Math.ceil((2 * maxHalf) / spacing));
  const stride = cols + 1;
  const positions = new Float32Array(count * stride * 3);
  const outlet = course.outlet ?? null;
  const outletDistance = outlet ? new Float32Array(count * stride).fill(Infinity) : null;
  const at: RiverOutletPoint = { distance: 0, halfWidth: 0, height: 0 };
  // Over about the tributary's width before its outlet's edge, its level eases into the outlet's
  const blend = Math.max(MIN_OUTLET_BLEND, course.widthAt(length));
  const m = course.transform;
  const p = new Vector3();
  const ds = length / rows;
  for (let k = 0; k < count; k++) {
    // Rate of turn of the horizontal direction; heading -Z, turning towards +X is positive
    const a = Math.max(k - 1, 0);
    const b = Math.min(k + 1, rows);
    const kappa = Math.atan2(tx[a] * tz[b] - tz[a] * tx[b], tx[a] * tx[b] + tz[a] * tz[b]) / ((b - a) * ds);
    let left = half[k];
    let right = half[k];
    if (Math.abs(kappa) > 1e-6) {
      // The bend center is on the right when turning right
      const limit = FOLD_LIMIT / Math.abs(kappa);
      if (kappa > 0) {
        right = Math.min(right, limit);
      } else {
        left = Math.min(left, limit);
      }
    }
    // Right of the direction, level
    const rx = -tz[k];
    const rz = tx[k];
    for (let j = 0; j <= cols; j++) {
      const lateral = -left + ((left + right) * j) / cols;
      p.setXYZ(cx[k] + rx * lateral, level[k], cz[k] + rz * lateral);
      if (m) {
        m.transformPointAffine(p, p);
      }
      if (outlet && outlet(p.x, p.z, at)) {
        outletDistance![k * stride + j] = at.distance;
        if (at.distance < blend) {
          p.y += (at.height - p.y) * smoothstep(1 - at.distance / blend);
        }
      }
      const o = (k * stride + j) * 3;
      positions[o] = p.x;
      positions[o + 1] = p.y;
      positions[o + 2] = p.z;
    }
  }
  return { positions, rows, cols, outletDistance, outlet };
}

/**
 * One course of a river to draw the flow of
 * @internal
 */
export interface RiverFlowCourse {
  /** The center line, in the space of the course */
  curve: RoadCurve;
  /** The water along it */
  state: RiverCourseState;
  /** From the space of the course to that of the surface, null for the same space */
  transform: Nullable<Immutable<Matrix4x4>>;
  /** For a tributary, the surface of the course it flows into */
  outlet?: Nullable<RiverOutletSurface>;
}

/**
 * Builds the strips the flow map draws the river's flow from (see {@link WaterFlowGeometry}): a
 * cross section per sample of each course, flowing along the center line at the course's mean
 * speed there, slower towards the banks (see flowProfileCurvature), with the course's Froude number
 * and mean depth there. A tributary's flow fades out across its outlet, from the edge of the outlet's
 * surface to its center line, so the two flows blend through the junction.
 * @param courses - The courses
 * @param edgeSpeed - Speed at the banks over that at the center line
 * @returns The strips, or null when no course has length
 * @internal
 */
export function buildRiverFlow(
  courses: readonly RiverFlowCourse[],
  edgeSpeed: number
): Nullable<WaterFlowGeometry> {
  const centers: number[] = [];
  const frames: number[] = [];
  const flows: number[] = [];
  const hydros: number[] = [];
  const indices: number[] = [];
  const frame = createRoadFrame();
  const p = new Vector3();
  const d = new Vector3();
  const at: RiverOutletPoint = { distance: 0, halfWidth: 0, height: 0 };
  const falloff = flowProfileCurvature(edgeSpeed);
  for (const course of courses) {
    const curve = course.curve;
    const state = course.state;
    if (curve.numSegments === 0 || !(state.length > 1e-3)) {
      continue;
    }
    const m = course.transform;
    const outlet = course.outlet ?? null;
    const blend = Math.max(MIN_OUTLET_BLEND, state.width[state.count - 1]);
    const base = centers.length / 3;
    const count = state.count;
    for (let k = 0; k < count; k++) {
      const s = Math.min(k * state.step, state.length);
      curve.sample(s, frame);
      p.setXYZ(frame.position.x, state.level[k], frame.position.z);
      d.setXYZ(frame.tangent.x, 0, frame.tangent.z);
      if (m) {
        m.transformPointAffine(p, p);
        m.transformVectorAffine(d, d);
      }
      const l = Math.hypot(d.x, d.z);
      const dx = l > 1e-6 ? d.x / l : 0;
      const dz = l > 1e-6 ? d.z / l : -1;
      let weight = 1;
      if (outlet && outlet(p.x, p.z, at)) {
        if (at.distance < blend) {
          p.y += (at.height - p.y) * smoothstep(1 - at.distance / blend);
        }
        if (at.distance < 0) {
          weight = smoothstep(1 + at.distance / Math.max(at.halfWidth, 1e-3));
        }
      }
      const end = k === 0 ? -1 : k === count - 1 ? 1 : 0;
      const half = state.width[k] * 0.5;
      for (const side of [-1, 1]) {
        centers.push(p.x, p.y, p.z);
        frames.push(dx, dz, half, side);
        flows.push(state.speed[k], weight, end, falloff);
        hydros.push(state.froudeAt(s), state.depth[k]);
      }
      if (k > 0) {
        const a = base + 2 * (k - 1);
        indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
  }
  if (indices.length === 0) {
    return null;
  }
  return {
    centers: new Float32Array(centers),
    frames: new Float32Array(frames),
    flows: new Float32Array(flows),
    hydros: new Float32Array(hydros),
    indices: centers.length / 3 > 65535 ? new Uint32Array(indices) : new Uint16Array(indices)
  };
}

function smoothstep(t: number) {
  t = Math.min(Math.max(t, 0), 1);
  return t * t * (3 - 2 * t);
}

/** Normals of a grid from the differences of its neighbors, facing up */
function gridNormals(g: CourseGrid, out: Float32Array, offset: number) {
  const p = g.positions;
  const stride = g.cols + 1;
  for (let k = 0; k <= g.rows; k++) {
    const ka = Math.max(k - 1, 0) * stride;
    const kb = Math.min(k + 1, g.rows) * stride;
    for (let j = 0; j <= g.cols; j++) {
      const ja = Math.max(j - 1, 0);
      const jb = Math.min(j + 1, g.cols);
      const al = (kb + j) * 3;
      const al0 = (ka + j) * 3;
      const ac = (k * stride + jb) * 3;
      const ac0 = (k * stride + ja) * 3;
      // Along the river and across it
      const ux = p[al] - p[al0];
      const uy = p[al + 1] - p[al0 + 1];
      const uz = p[al + 2] - p[al0 + 2];
      const vx = p[ac] - p[ac0];
      const vy = p[ac + 1] - p[ac0 + 1];
      const vz = p[ac + 2] - p[ac0 + 2];
      // across x along
      let nx = vy * uz - vz * uy;
      let ny = vz * ux - vx * uz;
      let nz = vx * uy - vy * ux;
      let l = Math.hypot(nx, ny, nz);
      if (!(l > 1e-12)) {
        nx = 0;
        ny = 1;
        nz = 0;
        l = 1;
      } else if (ny < 0) {
        l = -l;
      }
      const o = offset + (k * stride + j) * 3;
      out[o] = nx / l;
      out[o + 1] = ny / l;
      out[o + 2] = nz / l;
    }
  }
}
