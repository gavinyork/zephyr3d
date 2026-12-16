import type { Vector2 } from '@zephyr3d/base';
import type { WaterFlowGeometry } from '../../render/water_flow';

/** Side, in the strips' units, of the cells the field files its segments under */
const FIELD_CELL = 2;
/**
 * How far past its banks and its ends a channel's flow still reaches, in the strips' units: as at
 * its banks, as the flow map reaches past them
 */
const FIELD_REACH = 1;
/** Weight below which a point takes no flow */
const FIELD_MIN_WEIGHT = 1e-4;

/**
 * The flow of a river on the CPU, from the strips its flow map is drawn from (see
 * {@link WaterFlowGeometry}): at a point, each channel's flow at its nearest cross section between
 * two of the strip's, the speed across it as the map has it (see flowProfileCurvature), blended by
 * the channels' weights where they overlap, as the map blends them. Segments are filed in a grid
 * for the lookup.
 * @internal
 */
export class RiverFlowField {
  /** Per cross section: center x, z; direction x, z; half width; mean speed; weight; fall-off */
  private readonly _sections: Float32Array<ArrayBuffer>;
  /** Number of strips */
  private readonly _stripCount: number;
  /** Per segment, the cross section it starts at; the strip it belongs to */
  private readonly _segmentStart: Uint32Array<ArrayBuffer>;
  private readonly _segmentStrip: Uint32Array<ArrayBuffer>;
  /** Segments by cell */
  private readonly _cells: Map<number, number[]>;
  /** Per strip, scratch of a lookup: the nearest segment, how far, where along it */
  private readonly _bestDistance: Float64Array<ArrayBuffer>;
  private readonly _bestSegment: Int32Array<ArrayBuffer>;
  private readonly _bestU: Float64Array<ArrayBuffer>;
  /**
   * @param geometry - The strips, two vertices per cross section, each strip from the cross section
   *   marked its first to that marked its last
   */
  constructor(geometry: WaterFlowGeometry) {
    const sections = geometry.centers.length / 6;
    this._sections = new Float32Array(sections * 8);
    const starts: number[] = [];
    const stripOf: number[] = [];
    let first = 0;
    let stripCount = 0;
    for (let k = 0; k < sections; k++) {
      // The first vertex of the pair: the center, the frame and the flow are the pair's
      const v = 2 * k;
      this._sections.set(
        [
          geometry.centers[v * 3],
          geometry.centers[v * 3 + 2],
          geometry.frames[v * 4],
          geometry.frames[v * 4 + 1],
          geometry.frames[v * 4 + 2],
          geometry.flows[v * 4],
          geometry.flows[v * 4 + 1],
          geometry.flows[v * 4 + 3]
        ],
        k * 8
      );
      const end = geometry.flows[v * 4 + 2];
      if (end < 0) {
        first = k;
      } else if (end > 0 && k > first) {
        for (let n = first; n < k; n++) {
          starts.push(n);
          stripOf.push(stripCount);
        }
        stripCount++;
      }
    }
    this._stripCount = stripCount;
    this._segmentStart = new Uint32Array(starts);
    this._segmentStrip = new Uint32Array(stripOf);
    this._cells = new Map();
    const s = this._sections;
    for (let n = 0; n < starts.length; n++) {
      const a = starts[n] * 8;
      const b = a + 8;
      const reach = Math.max(s[a + 4], s[b + 4]) + FIELD_REACH;
      const i0 = Math.floor((Math.min(s[a], s[b]) - reach) / FIELD_CELL);
      const i1 = Math.floor((Math.max(s[a], s[b]) + reach) / FIELD_CELL);
      const j0 = Math.floor((Math.min(s[a + 1], s[b + 1]) - reach) / FIELD_CELL);
      const j1 = Math.floor((Math.max(s[a + 1], s[b + 1]) + reach) / FIELD_CELL);
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const key = RiverFlowField.cellKey(i, j);
          let list = this._cells.get(key);
          if (!list) {
            list = [];
            this._cells.set(key, list);
          }
          list.push(n);
        }
      }
    }
    this._bestDistance = new Float64Array(stripCount);
    this._bestSegment = new Int32Array(stripCount);
    this._bestU = new Float64Array(stripCount);
  }
  /**
   * The velocity of the water at a point, in the strips' space
   * @param x - X of the point
   * @param z - Z of the point
   * @param out - Receives the velocity, (x, z); 0 away from the channels
   * @returns out
   */
  velocityAt(x: number, z: number, out: Vector2): Vector2 {
    out.setXY(0, 0);
    const list = this._cells.get(
      RiverFlowField.cellKey(Math.floor(x / FIELD_CELL), Math.floor(z / FIELD_CELL))
    );
    if (!list) {
      return out;
    }
    const s = this._sections;
    this._bestDistance.fill(Infinity);
    this._bestSegment.fill(-1);
    // Each strip's nearest segment within its reach
    for (const n of list) {
      const a = this._segmentStart[n] * 8;
      const b = a + 8;
      const ex = s[b] - s[a];
      const ez = s[b + 1] - s[a + 1];
      const len2 = ex * ex + ez * ez;
      const u = len2 > 1e-12 ? Math.min(Math.max(((x - s[a]) * ex + (z - s[a + 1]) * ez) / len2, 0), 1) : 0;
      const d = Math.hypot(x - (s[a] + ex * u), z - (s[a + 1] + ez * u));
      const half = s[a + 4] + (s[b + 4] - s[a + 4]) * u;
      const strip = this._segmentStrip[n];
      if (d <= half + FIELD_REACH && d < this._bestDistance[strip]) {
        this._bestDistance[strip] = d;
        this._bestSegment[strip] = n;
        this._bestU[strip] = u;
      }
    }
    let vx = 0;
    let vz = 0;
    let weight = 0;
    for (let i = 0; i < this._stripCount; i++) {
      const n = this._bestSegment[i];
      if (n < 0) {
        continue;
      }
      const a = this._segmentStart[n] * 8;
      const b = a + 8;
      const u = this._bestU[i];
      const lerp = (o: number) => s[a + o] + (s[b + o] - s[a + o]) * u;
      const w = lerp(6);
      if (w <= 0) {
        continue;
      }
      let dx = lerp(2);
      let dz = lerp(3);
      const dl = Math.hypot(dx, dz);
      if (dl < 1e-6) {
        continue;
      }
      dx /= dl;
      dz /= dl;
      // See flowProfileCurvature
      const t = Math.min(this._bestDistance[i] / Math.max(lerp(4), 1e-4), 1);
      const c = lerp(7);
      const speed = (lerp(5) * (1 - c * t * t)) / (1 - c / 3);
      vx += dx * speed * w;
      vz += dz * speed * w;
      weight += w;
    }
    if (weight > FIELD_MIN_WEIGHT) {
      out.setXY(vx / weight, vz / weight);
    }
    return out;
  }
  private static cellKey(i: number, j: number) {
    return (i + 32768) * 65536 + (j + 32768);
  }
}
