/**
 * The water level along a river: monotone cubic (PCHIP, Fritsch-Carlson)
 * interpolation of the levels at its control points over the distance along
 * it. It never overshoots: between two points the level stays within theirs,
 * and a course that only descends stays descending.
 *
 * @public
 */
export class RiverProfile {
  private readonly _s: Float64Array;
  private readonly _level: Float64Array;
  /** Rate of change of the level at each point, per meter along the river */
  private readonly _slope: Float64Array;
  /**
   * @param s - Distance along the river of each point, in order
   * @param levels - Water level at each point
   */
  constructor(s: ArrayLike<number>, levels: ArrayLike<number>) {
    const n = Math.min(s.length, levels.length);
    this._s = Float64Array.from({ length: n }, (_, i) => s[i]);
    this._level = Float64Array.from({ length: n }, (_, i) => levels[i]);
    this._slope = pchipSlopes(this._s, this._level);
  }
  /** Number of points */
  get numPoints() {
    return this._s.length;
  }
  /**
   * The water level at a distance along the river, held at the end levels
   * beyond the ends
   * @param s - Distance along the river
   */
  evaluate(s: number): number {
    const n = this._s.length;
    if (n === 0) {
      return 0;
    }
    const i = this.segmentAt(s);
    if (i < 0) {
      return this._level[s <= this._s[0] ? 0 : n - 1];
    }
    const h = this._s[i + 1] - this._s[i];
    const t = (s - this._s[i]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    return (
      (2 * t3 - 3 * t2 + 1) * this._level[i] +
      (t3 - 2 * t2 + t) * h * this._slope[i] +
      (-2 * t3 + 3 * t2) * this._level[i + 1] +
      (t3 - t2) * h * this._slope[i + 1]
    );
  }
  /**
   * Rate of change of the water level at a distance along the river, per meter
   * along it; negative where the river descends, 0 beyond the ends
   * @param s - Distance along the river
   */
  slopeAt(s: number): number {
    const i = this.segmentAt(s);
    if (i < 0) {
      return 0;
    }
    const h = this._s[i + 1] - this._s[i];
    const t = (s - this._s[i]) / h;
    const t2 = t * t;
    return (
      ((6 * t2 - 6 * t) * this._level[i]) / h +
      (3 * t2 - 4 * t + 1) * this._slope[i] +
      ((-6 * t2 + 6 * t) * this._level[i + 1]) / h +
      (3 * t2 - 2 * t) * this._slope[i + 1]
    );
  }
  /** The segment of positive length holding s, or -1 beyond the ends */
  private segmentAt(s: number) {
    const x = this._s;
    const n = x.length;
    if (n < 2 || !(s > x[0]) || !(s < x[n - 1])) {
      return -1;
    }
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (x[mid] <= s) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    // Coincident points have no length; s past them lies in a later segment
    return x[lo + 1] > x[lo] ? lo : -1;
  }
}

/** Fritsch-Carlson slopes at the points, keeping each segment monotone */
function pchipSlopes(x: Float64Array, y: Float64Array) {
  const n = x.length;
  const d = new Float64Array(n);
  if (n < 2) {
    return d;
  }
  const h = new Float64Array(n - 1);
  const delta = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    h[i] = x[i + 1] - x[i];
    delta[i] = h[i] > 0 ? (y[i + 1] - y[i]) / h[i] : 0;
  }
  if (n === 2) {
    d[0] = delta[0];
    d[1] = delta[0];
    return d;
  }
  for (let i = 1; i < n - 1; i++) {
    const a = delta[i - 1];
    const b = delta[i];
    if (a * b <= 0 || !(h[i - 1] > 0) || !(h[i] > 0)) {
      // A turn or a flat: level at the point
      d[i] = 0;
    } else {
      // Weighted harmonic mean
      const w1 = 2 * h[i] + h[i - 1];
      const w2 = h[i] + 2 * h[i - 1];
      d[i] = (w1 + w2) / (w1 / a + w2 / b);
    }
  }
  d[0] = endSlope(h[0], h[1], delta[0], delta[1]);
  d[n - 1] = endSlope(h[n - 2], h[n - 3], delta[n - 2], delta[n - 3]);
  return d;
}

/** One-sided three-point slope at an end, limited to keep the end segment monotone */
function endSlope(h0: number, h1: number, d0: number, d1: number) {
  if (!(h0 + h1 > 0)) {
    return d0;
  }
  const d = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
  if (Math.sign(d) !== Math.sign(d0)) {
    return 0;
  }
  if (Math.sign(d0) !== Math.sign(d1) && Math.abs(d) > Math.abs(3 * d0)) {
    return 3 * d0;
  }
  return d;
}

/**
 * Fits a river's water level profile to a target, such as the lowest ground across the river
 * sampled along it: the closest profile in the least squares sense that never rises downstream
 * and falls no faster than a slope cap. Both constraints are convex, and the profile is found by
 * Dykstra's alternating projections onto them, each an isotonic regression (pool adjacent
 * violators).
 *
 * Where the target falls faster than the cap the profile runs above it; there a river would need a
 * fall. A large weight pins a sample, the end of a tributary to the level where it joins.
 *
 * @param target - Target levels at evenly spaced samples, from the source
 * @param step - Distance between the samples in meters
 * @param maxSlope - Steepest fall per meter, 0.1 for 10%
 * @param weights - Weight of each sample, 1 for all when omitted
 * @returns The profile, a level per sample
 * @public
 */
export function fitRiverProfile(
  target: ArrayLike<number>,
  step: number,
  maxSlope: number,
  weights?: ArrayLike<number>
): Float64Array {
  const n = target.length;
  const w = Float64Array.from({ length: n }, (_, i) => Math.max(1e-9, weights?.[i] ?? 1));
  let x = Float64Array.from(target);
  if (n < 2) {
    return x;
  }
  const fall = Math.max(0, maxSlope) * Math.max(step, 0);
  const p = new Float64Array(n);
  const q = new Float64Array(n);
  const y = new Float64Array(n);
  const v = new Float64Array(n);
  for (let iteration = 0; iteration < 1000; iteration++) {
    // Never rising: non-decreasing upstream, i.e. on the reversed sequence
    for (let i = 0; i < n; i++) {
      v[i] = x[i] + p[i];
    }
    isotonic(v, w, y, -1, 0);
    for (let i = 0; i < n; i++) {
      p[i] = v[i] - y[i];
    }
    // Falling no faster than the cap: y[i] + fall * i never decreases
    for (let i = 0; i < n; i++) {
      v[i] = y[i] + q[i];
    }
    const next = new Float64Array(n);
    isotonic(v, w, next, 1, fall);
    let change = 0;
    for (let i = 0; i < n; i++) {
      q[i] = v[i] - next[i];
      change = Math.max(change, Math.abs(next[i] - x[i]));
    }
    x = next;
    if (change < 1e-6) {
      break;
    }
  }
  return x;
}

/**
 * Weighted isotonic regression by pool adjacent violators of `v + ramp * i` (direction 1:
 * non-decreasing) or of `-v` (direction -1: v non-increasing), written back without the ramp
 */
function isotonic(v: Float64Array, w: Float64Array, out: Float64Array, direction: 1 | -1, ramp: number) {
  const n = v.length;
  const value = new Float64Array(n);
  const weight = new Float64Array(n);
  const size = new Int32Array(n);
  let blocks = 0;
  for (let i = 0; i < n; i++) {
    let val = direction > 0 ? v[i] + ramp * i : -v[i];
    let wt = w[i];
    let sz = 1;
    while (blocks > 0 && value[blocks - 1] > val) {
      blocks--;
      val = (value[blocks] * weight[blocks] + val * wt) / (weight[blocks] + wt);
      wt += weight[blocks];
      sz += size[blocks];
    }
    value[blocks] = val;
    weight[blocks] = wt;
    size[blocks] = sz;
    blocks++;
  }
  let i = 0;
  for (let b = 0; b < blocks; b++) {
    for (let k = 0; k < size[b]; k++, i++) {
      out[i] = direction > 0 ? value[b] - ramp * i : -value[b];
    }
  }
}
