import type { RoadCurve } from '../road/road_curve';
import { RiverProfile } from './river_profile';

/** Gravity, for the Froude number */
const GRAVITY = 9.81;
/** Meters between the samples of a course */
const SAMPLE_STEP = 1;
/** Half length in meters of the window the water surface slope is averaged over */
const SLOPE_WINDOW = 10;
/** Shortest stretch in meters over which a tributary's flow is added, centered on the junction */
const MIN_INFLOW_RAMP = 4;

/**
 * Water surface slope below which the depth is worked out at this slope: still water would have
 * no bottom
 * @public
 */
export const RIVER_MIN_SLOPE = 0.001;

/**
 * The flow model of a river network
 * @public
 */
export interface RiverFlowParams {
  /** Width in meters of a river carrying 1 m³/s; width grows with the square root of the flow */
  widthCoefficient: number;
  /** Manning's roughness of the bed, about 0.03 for a clean channel to 0.05 for a stony stream */
  roughness: number;
}

/**
 * A tributary joining a course
 * @internal
 */
export interface RiverInflow {
  /** Distance along the course where it joins */
  s: number;
  /** Its flow in m³/s */
  flow: number;
}

/**
 * What the state of one course is worked out from
 * @internal
 */
export interface RiverCourseInput {
  curve: RoadCurve;
  /** Water level at each control point; a tributary's last one is the level where it joins */
  levels: ArrayLike<number>;
  /** Width, depth and speed set at each control point, 0 or less for none */
  widths: ArrayLike<number>;
  depths: ArrayLike<number>;
  speeds: ArrayLike<number>;
  /** Flow in m³/s at the source */
  sourceFlow: number;
  inflows: readonly RiverInflow[];
}

/**
 * The water along a course of a river: level, flow, width, depth and speed, sampled every meter
 * of the center line.
 *
 * @remarks
 * The flow is the source flow plus that of the tributaries joined upstream. The width follows the
 * flow, width = a·√Q, and the depth and speed follow from Manning's formula for a wide channel,
 * v = d^(2/3)·√S / n with Q = w·d·v, so d = (Q·n / (w·√S))^(3/5): steep stretches run shallow and
 * fast, gentle ones deep and slow. S is the slope of the water surface, averaged over 20 m and no
 * less than {@link RIVER_MIN_SLOPE}. Widths, depths and speeds set at control points scale these
 * around the points, blended between them; a depth set wins over a speed set.
 * @public
 */
export class RiverCourseState {
  /** Length of the center line */
  readonly length: number;
  /** Distance between samples */
  readonly step: number;
  /** The water level along the center line */
  readonly profile: RiverProfile;
  /** Per sample: water level, in the space of the course */
  readonly level: Float64Array;
  /** Per sample: slope of the water surface, averaged, positive downstream */
  readonly slope: Float64Array;
  /** Per sample: flow in m³/s */
  readonly flow: Float64Array;
  /** Per sample: width bank to bank */
  readonly width: Float64Array;
  /** Per sample: mean depth */
  readonly depth: Float64Array;
  /** Per sample: mean speed of the water */
  readonly speed: Float64Array;
  /** @internal */
  constructor(input: RiverCourseInput, params: RiverFlowParams) {
    const curve = input.curve;
    const n = curve.numSegments > 0 ? curve.numPoints : 0;
    const pointS = Array.from({ length: n }, (_, i) => curve.getPointS(i));
    this.length = curve.length;
    const count = Math.max(2, Math.ceil(this.length / SAMPLE_STEP) + 1);
    this.step = this.length / (count - 1);
    this.profile = new RiverProfile(
      pointS,
      Array.from({ length: n }, (_, i) => input.levels[i])
    );
    this.level = new Float64Array(count);
    this.slope = new Float64Array(count);
    this.flow = new Float64Array(count);
    this.width = new Float64Array(count);
    this.depth = new Float64Array(count);
    this.speed = new Float64Array(count);
    const a = Math.max(1e-3, params.widthCoefficient);
    const rough = Math.max(1e-4, params.roughness);
    const flowAt = (s: number) => {
      let q = Math.max(1e-4, input.sourceFlow);
      for (const inflow of input.inflows) {
        // Eased in over a stretch as wide as the tributary or more, centered on the junction
        const ramp = Math.max(MIN_INFLOW_RAMP, 2 * a * Math.sqrt(inflow.flow));
        q += inflow.flow * smoothstep((s - inflow.s) / ramp + 0.5);
      }
      return q;
    };
    const raw = new Float64Array(count);
    for (let k = 0; k < count; k++) {
      const s = k * this.step;
      this.level[k] = this.profile.evaluate(s);
      raw[k] = -this.profile.slopeAt(s);
      this.flow[k] = flowAt(s);
    }
    const window = Math.max(1, Math.round(SLOPE_WINDOW / Math.max(this.step, 1e-6)));
    for (let k = 0; k < count; k++) {
      let sum = 0;
      let num = 0;
      for (let j = Math.max(0, k - window); j <= Math.min(count - 1, k + window); j++) {
        sum += raw[j];
        num++;
      }
      this.slope[k] = Math.max(RIVER_MIN_SLOPE, sum / num);
    }
    // Width: the flow's, scaled around the points that set one
    const widthFactor = pointFactors(n, (i) => {
      const w = input.widths[i];
      return w > 0 ? w / (a * Math.sqrt(flowAt(pointS[i]))) : 1;
    });
    for (let k = 0; k < count; k++) {
      this.width[k] = a * Math.sqrt(this.flow[k]) * blendFactor(widthFactor, pointS, k * this.step);
    }
    // Depth: Manning's, scaled around the points that set a depth or a speed
    const manning = (q: number, w: number, slope: number) =>
      Math.pow((q * rough) / (w * Math.sqrt(slope)), 0.6);
    const depthFactor = pointFactors(n, (i) => {
      const s = pointS[i];
      const q = flowAt(s);
      const w = this.sample(this.width, s);
      const d = manning(q, w, this.sample(this.slope, s));
      if (input.depths[i] > 0) {
        return input.depths[i] / d;
      }
      if (input.speeds[i] > 0) {
        return q / (w * input.speeds[i]) / d;
      }
      return 1;
    });
    for (let k = 0; k < count; k++) {
      const q = this.flow[k];
      const w = this.width[k];
      this.depth[k] = manning(q, w, this.slope[k]) * blendFactor(depthFactor, pointS, k * this.step);
      this.speed[k] = q / (w * this.depth[k]);
    }
  }
  /** Number of samples */
  get count() {
    return this.level.length;
  }
  /**
   * A per sample value at a distance along the center line, linearly between samples
   * @param values - One of the per sample arrays
   * @param s - Distance along the center line, clamped to it
   */
  sample(values: Float64Array, s: number) {
    const u = Math.min(Math.max(s / Math.max(this.step, 1e-6), 0), values.length - 1);
    const i = Math.min(Math.floor(u), values.length - 2);
    const f = u - i;
    return values[i] + (values[i + 1] - values[i]) * f;
  }
  /** Froude number at a distance along the center line: near or over 1 the water runs white */
  froudeAt(s: number) {
    return this.sample(this.speed, s) / Math.sqrt(GRAVITY * Math.max(1e-4, this.sample(this.depth, s)));
  }
}

/** Factor of each control point; points with none set take 1 */
function pointFactors(n: number, factor: (i: number) => number) {
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const f = factor(i);
    out[i] = Number.isFinite(f) && f > 0 ? f : 1;
  }
  return out;
}

/** The factors of the points at a distance along the line, blended between them as the road widths are */
function blendFactor(factors: Float64Array, pointS: number[], s: number) {
  const n = factors.length;
  if (n === 0) {
    return 1;
  }
  if (n === 1 || s <= pointS[0]) {
    return factors[0];
  }
  if (s >= pointS[n - 1]) {
    return factors[n - 1];
  }
  let i = 0;
  while (i < n - 2 && pointS[i + 1] <= s) {
    i++;
  }
  const span = pointS[i + 1] - pointS[i];
  const u = span > 0 ? smoothstep((s - pointS[i]) / span) : 1;
  return factors[i] + (factors[i + 1] - factors[i]) * u;
}

function smoothstep(t: number) {
  t = Math.min(Math.max(t, 0), 1);
  return t * t * (3 - 2 * t);
}
