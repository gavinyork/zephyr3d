import type { Immutable, Matrix4x4, Nullable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import type { RoadCurve } from '../road/road_curve';
import { createRoadFrame } from '../road/road_curve';
import type { RiverProfile } from './river_profile';

/** Fraction of the turning radius the inner half of a cross section may reach before it folds */
const FOLD_LIMIT = 0.9;

/**
 * One course of a river to build the surface of
 * @internal
 */
export interface RiverCourse {
  /** The center line and the widths along it, in the space of the course */
  curve: RoadCurve;
  /** The water level along the center line */
  profile: RiverProfile;
  /** From the space of the course to that of the surface, null for the same space */
  transform: Nullable<Immutable<Matrix4x4>>;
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
}

/**
 * Builds the still-water surface of a river: along each course a strip level
 * across, at the course's water level, as wide as the river plus the overlap
 * under each bank. The banks the terrain raises around it cut the waterline.
 *
 * Inside a bend too tight for the strip, its inner half is narrowed so it does
 * not fold over itself.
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
  let numVertices = 0;
  let numIndices = 0;
  for (const g of grids) {
    numVertices += (g.rows + 1) * (g.cols + 1);
    numIndices += g.rows * g.cols * 6;
  }
  const positions = new Float32Array(numVertices * 3);
  const normals = new Float32Array(numVertices * 3);
  const indices = numVertices > 65535 ? new Uint32Array(numIndices) : new Uint16Array(numIndices);
  const min = new Vector3(Infinity, Infinity, Infinity);
  const max = new Vector3(-Infinity, -Infinity, -Infinity);
  let base = 0;
  let index = 0;
  for (const g of grids) {
    const stride = g.cols + 1;
    const p = g.positions;
    positions.set(p, base * 3);
    for (let i = 0; i < p.length; i += 3) {
      min.setXYZ(Math.min(min.x, p[i]), Math.min(min.y, p[i + 1]), Math.min(min.z, p[i + 2]));
      max.setXYZ(Math.max(max.x, p[i]), Math.max(max.y, p[i + 1]), Math.max(max.z, p[i + 2]));
    }
    gridNormals(g, normals, base * 3);
    for (let k = 0; k < g.rows; k++) {
      for (let j = 0; j < g.cols; j++) {
        const a = base + k * stride + j;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        // Counter-clockwise seen from above: across is to the right of along
        indices[index++] = a;
        indices[index++] = b;
        indices[index++] = c;
        indices[index++] = b;
        indices[index++] = d;
        indices[index++] = c;
      }
    }
    base += (g.rows + 1) * stride;
  }
  return { positions, normals, indices, min, max };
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
    half[k] = frame.width * 0.5 + overlap;
    level[k] = course.profile.evaluate(s);
    maxHalf = Math.max(maxHalf, half[k]);
  }
  const cols = Math.max(2, Math.ceil((2 * maxHalf) / spacing));
  const stride = cols + 1;
  const positions = new Float32Array(count * stride * 3);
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
      const o = (k * stride + j) * 3;
      positions[o] = p.x;
      positions[o + 1] = p.y;
      positions[o + 2] = p.z;
    }
  }
  return { positions, rows, cols };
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
