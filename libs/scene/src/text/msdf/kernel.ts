/** Values per edge in {@link MSDFJob.edges}: isCurve, color, contour, then x, y of three points */
export const EDGE_STRIDE = 9;

/**
 * An outline to turn into a multi-channel distance field.
 * @internal
 */
export type MSDFJob = {
  type: 'msdf';
  width: number;
  height: number;
  range: number;
  /** Texels per font unit */
  scale: number;
  translateX: number;
  translateY: number;
  /** Colored edges, contour by contour, {@link EDGE_STRIDE} values each; lines leave the last point 0 */
  edges: Float64Array<ArrayBuffer>;
};

/**
 * A rasterized glyph to turn into a single-channel distance field.
 * @internal
 */
export type SDFJob = {
  type: 'sdf';
  width: number;
  height: number;
  range: number;
  /** Coverage of each texel */
  coverage: Uint8Array<ArrayBuffer>;
};

/** @internal */
export type GlyphFieldJob = MSDFJob | SDFJob;

/**
 * Creates the function that computes glyph distance fields as RGBA8 texels.
 *
 * It is run on the main thread and, from its source text, inside workers. So it must not refer to
 * anything outside its own body: no imports, no module constants, no syntax that compiles to helpers.
 *
 * The outline search follows Chlumsky, "Shape Decomposition for Multi-channel Distance Fields"
 * (2015). A texel only measures the edges whose bounding box is nearer than the best distance known
 * so far, starting from the previous texel's: a distance changes by at most the step between two
 * texels. The result is the same as measuring every edge.
 *
 * Rasterized glyphs use the exact distance transform of Felzenszwalb and Huttenlocher, "Distance
 * Transforms of Sampled Functions" (2012), with the coverage of partly covered texels taken as their
 * distance to the edge, as in Mapbox TinySDF.
 *
 * @internal
 */
export function createGlyphFieldKernel(): (job: GlyphFieldJob) => Uint8Array<ArrayBuffer> {
  const EPSILON = 1e-8;
  const STRIDE = 9;
  /** Line segments a curve is split into for the inside test */
  const CURVE_STEPS = 16;
  const PROBE_DISTANCES = [1, 4, 16];

  // Result of the last measured edge
  let outDistance = 0;
  let outAbs = 0;
  let outDot = 0;
  // Roots of the last solved polynomial
  const roots = [0, 0, 0];
  let rootCount = 0;

  function clamp(x: number, min: number, max: number) {
    return x < min ? min : x > max ? max : x;
  }

  function encode(distance: number, range: number) {
    return Math.round(clamp(0.5 + distance / (2 * Math.max(range, 1e-6)), 0, 1) * 255);
  }

  function addRoot(value: number) {
    for (let i = 0; i < rootCount; i++) {
      if (Math.abs(roots[i] - value) <= 1e-7) {
        return;
      }
    }
    roots[rootCount++] = value;
  }

  function solveQuadratic(a: number, b: number, c: number) {
    if (Math.abs(a) <= EPSILON) {
      if (Math.abs(b) > EPSILON) {
        addRoot(-c / b);
      }
      return;
    }
    const disc = b * b - 4 * a * c;
    if (disc < -EPSILON) {
      return;
    }
    if (Math.abs(disc) <= EPSILON) {
      addRoot(-b / (2 * a));
      return;
    }
    const sqrtDisc = Math.sqrt(Math.max(disc, 0));
    addRoot((-b - sqrtDisc) / (2 * a));
    addRoot((-b + sqrtDisc) / (2 * a));
  }

  function solveCubic(a: number, b: number, c: number, d: number) {
    rootCount = 0;
    if (Math.abs(a) <= EPSILON) {
      solveQuadratic(b, c, d);
      return;
    }
    const invA = 1 / a;
    const B = b * invA;
    const C = c * invA;
    const D = d * invA;
    const p = C - (B * B) / 3;
    const q = (2 * B * B * B) / 27 - (B * C) / 3 + D;
    const disc = (q * q) / 4 + (p * p * p) / 27;
    const shift = -B / 3;
    if (disc > EPSILON) {
      const sqrtDisc = Math.sqrt(disc);
      addRoot(Math.cbrt(-q / 2 + sqrtDisc) + Math.cbrt(-q / 2 - sqrtDisc) + shift);
      return;
    }
    if (disc < -EPSILON) {
      const theta = Math.acos(clamp(-q / 2 / Math.sqrt((-p * p * p) / 27), -1, 1));
      const rho = 2 * Math.sqrt(-p / 3);
      addRoot(rho * Math.cos(theta / 3) + shift);
      addRoot(rho * Math.cos((theta + 2 * Math.PI) / 3) + shift);
      addRoot(rho * Math.cos((theta + 4 * Math.PI) / 3) + shift);
      return;
    }
    const u = Math.cbrt(-q / 2);
    addRoot(2 * u + shift);
    addRoot(-u + shift);
  }

  /** Measures from (x, y) to the point (px, py) of an edge running along (tx, ty) there */
  function measure(px: number, py: number, tx: number, ty: number, x: number, y: number, sign: number) {
    const dx = x - px;
    const dy = y - py;
    const length = Math.hypot(tx, ty);
    // Correctly rounded: edges meeting in a corner are often equally far, and which one wins shows
    outAbs = Math.hypot(dx, dy);
    outDistance = length <= EPSILON ? 0 : (sign * (tx * dy - ty * dx)) / length;
    outDot = outAbs <= EPSILON || length <= EPSILON ? 0 : Math.abs((dx * tx + dy * ty) / (outAbs * length));
  }

  function measureLine(e: Float64Array, o: number, x: number, y: number, sign: number) {
    const x0 = e[o + 3];
    const y0 = e[o + 4];
    const dx = e[o + 5] - x0;
    const dy = e[o + 6] - y0;
    const lengthSq = dx * dx + dy * dy;
    if (lengthSq <= EPSILON) {
      measure(x0, y0, 1, 0, x, y, sign);
      return;
    }
    const t = ((x - x0) * dx + (y - y0) * dy) / lengthSq;
    if (t <= 0) {
      measure(x0, y0, dx, dy, x, y, sign);
    } else if (t >= 1) {
      measure(e[o + 5], e[o + 6], dx, dy, x, y, sign);
    } else {
      measure(x0 + dx * t, y0 + dy * t, dx, dy, x, y, sign);
    }
  }

  /** Tangent of a curve at t, as [x, y] in `tangent` */
  const tangent = [0, 0];
  function curveTangent(e: Float64Array, o: number, t: number, endpoint: boolean) {
    const x0 = e[o + 3];
    const y0 = e[o + 4];
    const x1 = e[o + 5];
    const y1 = e[o + 6];
    const x2 = e[o + 7];
    const y2 = e[o + 8];
    if (!endpoint) {
      tangent[0] = 2 * ((1 - t) * (x1 - x0) + t * (x2 - x1));
      tangent[1] = 2 * ((1 - t) * (y1 - y0) + t * (y2 - y1));
      if (Math.sqrt(tangent[0] * tangent[0] + tangent[1] * tangent[1]) > EPSILON) {
        return;
      }
    }
    const start = t < 0.5;
    tangent[0] = start ? x1 - x0 : x2 - x1;
    tangent[1] = start ? y1 - y0 : y2 - y1;
    if (Math.sqrt(tangent[0] * tangent[0] + tangent[1] * tangent[1]) > EPSILON) {
      return;
    }
    tangent[0] = x2 - x0;
    tangent[1] = y2 - y0;
    if (Math.sqrt(tangent[0] * tangent[0] + tangent[1] * tangent[1]) > EPSILON) {
      return;
    }
    tangent[0] = 1;
    tangent[1] = 0;
  }

  function measureCurve(e: Float64Array, o: number, x: number, y: number, sign: number) {
    const x0 = e[o + 3];
    const y0 = e[o + 4];
    const x1 = e[o + 5];
    const y1 = e[o + 6];
    const x2 = e[o + 7];
    const y2 = e[o + 8];
    const ax = x0 - 2 * x1 + x2;
    const ay = y0 - 2 * y1 + y2;
    const bx = 2 * (x1 - x0);
    const by = 2 * (y1 - y0);
    const cx = x0 - x;
    const cy = y0 - y;
    solveCubic(
      2 * (ax * ax + ay * ay),
      3 * (ax * bx + ay * by),
      bx * bx + by * by + 2 * (ax * cx + ay * cy),
      bx * cx + by * cy
    );
    let nearest = 0;
    let nearestX = x0;
    let nearestY = y0;
    let minSq = cx * cx + cy * cy;
    for (let i = 0; i <= rootCount; i++) {
      const t = i < rootCount ? clamp(roots[i], 0, 1) : 1;
      const mt = 1 - t;
      const px = mt * mt * x0 + 2 * mt * t * x1 + t * t * x2;
      const py = mt * mt * y0 + 2 * mt * t * y1 + t * t * y2;
      const sq = (x - px) * (x - px) + (y - py) * (y - py);
      if (sq < minSq - 1e-6) {
        minSq = sq;
        nearest = t;
        nearestX = px;
        nearestY = py;
      }
    }
    if (nearest <= EPSILON) {
      curveTangent(e, o, 0, true);
      measure(x0, y0, tangent[0], tangent[1], x, y, sign);
    } else if (nearest >= 1 - EPSILON) {
      curveTangent(e, o, 1, true);
      measure(x2, y2, tangent[0], tangent[1], x, y, sign);
    } else {
      curveTangent(e, o, nearest, false);
      measure(nearestX, nearestY, tangent[0], tangent[1], x, y, sign);
    }
  }

  /** Splits the edges into line segments, four values each, for the inside test */
  function flatten(e: Float64Array) {
    const segments: number[] = [];
    for (let o = 0; o < e.length; o += STRIDE) {
      if (!e[o]) {
        segments.push(e[o + 3], e[o + 4], e[o + 5], e[o + 6]);
        continue;
      }
      let px = e[o + 3];
      let py = e[o + 4];
      for (let i = 1; i <= CURVE_STEPS; i++) {
        const t = i / CURVE_STEPS;
        const mt = 1 - t;
        const nx = mt * mt * e[o + 3] + 2 * mt * t * e[o + 5] + t * t * e[o + 7];
        const ny = mt * mt * e[o + 4] + 2 * mt * t * e[o + 6] + t * t * e[o + 8];
        segments.push(px, py, nx, ny);
        px = nx;
        py = ny;
      }
    }
    return segments;
  }

  /** Whether a point is inside by the nonzero rule, given segments that may cross its row */
  function isInside(segments: number[], x: number, y: number) {
    let winding = 0;
    for (let i = 0; i < segments.length; i += 4) {
      const x0 = segments[i];
      const y0 = segments[i + 1];
      const x1 = segments[i + 2];
      const y1 = segments[i + 3];
      if (y0 <= y) {
        if (y1 > y && (x1 - x0) * (y - y0) - (y1 - y0) * (x - x0) > 0) {
          winding++;
        }
      } else if (y1 <= y && (x1 - x0) * (y - y0) - (y1 - y0) * (x - x0) < 0) {
        winding--;
      }
    }
    return winding !== 0;
  }

  /** 1 when the inside is to the left of the contour's edges [begin, end), -1 when to the right */
  function insideSign(e: Float64Array, begin: number, end: number, segments: number[]) {
    for (let o = begin; o < end; o += STRIDE) {
      let px: number;
      let py: number;
      if (e[o]) {
        px = 0.25 * e[o + 3] + 0.5 * e[o + 5] + 0.25 * e[o + 7];
        py = 0.25 * e[o + 4] + 0.5 * e[o + 6] + 0.25 * e[o + 8];
        curveTangent(e, o, 0.5, false);
      } else {
        px = (e[o + 3] + e[o + 5]) * 0.5;
        py = (e[o + 4] + e[o + 6]) * 0.5;
        tangent[0] = e[o + 5] - e[o + 3];
        tangent[1] = e[o + 6] - e[o + 4];
      }
      const length = Math.sqrt(tangent[0] * tangent[0] + tangent[1] * tangent[1]);
      if (length <= EPSILON) {
        continue;
      }
      const nx = -tangent[1] / length;
      const ny = tangent[0] / length;
      for (let i = 0; i < PROBE_DISTANCES.length; i++) {
        const d = PROBE_DISTANCES[i];
        const left = isInside(segments, px + nx * d, py + ny * d);
        if (left !== isInside(segments, px - nx * d, py - ny * d)) {
          return left ? 1 : -1;
        }
      }
    }
    // No edge separates inside from outside: go by the winding of the control polygon
    let area = 0;
    for (let o = begin; o < end; o += STRIDE) {
      area += e[o + 3] * e[o + 6] - e[o + 4] * e[o + 5];
      if (e[o]) {
        area += e[o + 5] * e[o + 8] - e[o + 6] * e[o + 7];
      }
    }
    return area >= 0 ? 1 : -1;
  }

  function msdf(job: MSDFJob) {
    const { width, height, range, scale, translateX, translateY, edges } = job;
    const edgeCount = edges.length / STRIDE;
    const segments = flatten(edges);
    const signs = new Float64Array(edgeCount);
    const boxes = new Float64Array(edgeCount * 4);
    for (let begin = 0; begin < edges.length; ) {
      let end = begin;
      while (end < edges.length && edges[end + 2] === edges[begin + 2]) {
        end += STRIDE;
      }
      signs.fill(insideSign(edges, begin, end, segments), begin / STRIDE, end / STRIDE);
      begin = end;
    }
    for (let i = 0; i < edgeCount; i++) {
      const o = i * STRIDE;
      const last = edges[o] ? 7 : 5;
      boxes[i * 4] = Math.min(edges[o + 3], edges[o + 5], edges[o + last]);
      boxes[i * 4 + 1] = Math.min(edges[o + 4], edges[o + 6], edges[o + last + 1]);
      boxes[i * 4 + 2] = Math.max(edges[o + 3], edges[o + 5], edges[o + last]);
      boxes[i * 4 + 3] = Math.max(edges[o + 4], edges[o + 6], edges[o + last + 1]);
    }
    // Best result of each channel at the last measured point
    const abs = [0, 0, 0];
    const dot = [0, 0, 0];
    const distance = [0, 0, 0];
    // Distance beyond which an edge cannot improve a channel
    const limit = [0, 0, 0];

    /** Squared distance from a point to the box of an edge */
    function boxDistanceSq(edge: number, x: number, y: number) {
      const b = edge * 4;
      const dx = x < boxes[b] ? boxes[b] - x : x > boxes[b + 2] ? x - boxes[b + 2] : 0;
      const dy = y < boxes[b + 1] ? boxes[b + 1] - y : y > boxes[b + 3] ? y - boxes[b + 3] : 0;
      return dx * dx + dy * dy;
    }

    /** Largest limit among the channels of a color */
    function reachOf(color: number) {
      let reach = 0;
      if (color & 1) {
        reach = limit[0];
      }
      if (color & 2 && limit[1] > reach) {
        reach = limit[1];
      }
      if (color & 4 && limit[2] > reach) {
        reach = limit[2];
      }
      // Wider than the tolerance that decides ties
      return reach + 1e-3;
    }

    /** Finds the nearest edge of each channel, returns the distance to the outline */
    function measurePoint(x: number, y: number) {
      let min = Infinity;
      abs[0] = abs[1] = abs[2] = Infinity;
      for (let i = 0; i < edgeCount; i++) {
        const o = i * STRIDE;
        const color = edges[o + 1];
        const reach = reachOf(color);
        if (boxDistanceSq(i, x, y) > reach * reach) {
          continue;
        }
        if (edges[o]) {
          measureCurve(edges, o, x, y, signs[i]);
        } else {
          measureLine(edges, o, x, y, signs[i]);
        }
        if (outAbs < min) {
          min = outAbs;
        }
        for (let c = 0; c < 3; c++) {
          if (
            color & (1 << c) &&
            (abs[c] === Infinity ||
              outAbs < abs[c] - 1e-6 ||
              (Math.abs(outAbs - abs[c]) <= 1e-6 && outDot < dot[c]))
          ) {
            abs[c] = outAbs;
            dot[c] = outDot;
            distance[c] = outDistance;
            if (outAbs < limit[c]) {
              limit[c] = outAbs;
            }
          }
        }
      }
      return min;
    }

    const fields = new Float32Array(width * height * 4);
    const step = 1 / scale + 1e-3;
    for (let y = 0; y < height; y++) {
      const sourceY = -(y + 0.5 - translateY) / scale;
      const crossing: number[] = [];
      for (let i = 0; i < segments.length; i += 4) {
        if (segments[i + 1] <= sourceY !== segments[i + 3] <= sourceY) {
          crossing.push(segments[i], segments[i + 1], segments[i + 2], segments[i + 3]);
        }
      }
      abs[0] = abs[1] = abs[2] = Infinity;
      for (let x = 0; x < width; x++) {
        const sourceX = (x + 0.5 - translateX) / scale;
        for (let c = 0; c < 3; c++) {
          limit[c] = abs[c] + step;
        }
        let min = measurePoint(sourceX, sourceY);
        if (min === Infinity) {
          min = 0;
        }
        const signed = isInside(crossing, sourceX, sourceY) ? min : -min;
        const f = (y * width + x) * 4;
        for (let c = 0; c < 3; c++) {
          fields[f + c] = (abs[c] === Infinity ? signed : distance[c]) * scale;
        }
        fields[f + 3] = signed * scale;
      }
    }
    const pixels = new Uint8Array(width * height * 4);
    const edgeThreshold = Math.max(range + 1, 1);
    for (let f = 0; f < fields.length; f += 4) {
      const r = fields[f];
      const g = fields[f + 1];
      const b = fields[f + 2];
      const sdf = fields[f + 3];
      const median = r + g + b - Math.min(r, g, b) - Math.max(r, g, b);
      // Channels that disagree with the true distance near the outline show as specks
      const corrected = Math.abs(sdf) <= edgeThreshold && Math.abs(median - sdf) > 1;
      pixels[f] = encode(corrected ? sdf : r, range);
      pixels[f + 1] = encode(corrected ? sdf : g, range);
      pixels[f + 2] = encode(corrected ? sdf : b, range);
      pixels[f + 3] = encode(sdf, range);
    }
    return pixels;
  }

  /** Squared distance transform of `count` values of `grid`, `stride` apart, from `offset` */
  function transform(
    grid: Float64Array,
    offset: number,
    stride: number,
    count: number,
    f: Float64Array,
    v: Uint16Array,
    z: Float64Array
  ) {
    v[0] = 0;
    z[0] = -1e20;
    z[1] = 1e20;
    f[0] = grid[offset];
    for (let q = 1, k = 0, s = 0; q < count; q++) {
      f[q] = grid[offset + q * stride];
      const q2 = q * q;
      do {
        const r = v[k];
        s = (f[q] - f[r] + q2 - r * r) / (q - r) / 2;
      } while (s <= z[k] && --k > -1);
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = 1e20;
    }
    for (let q = 0, k = 0; q < count; q++) {
      while (z[k + 1] < q) {
        k++;
      }
      const r = v[k];
      grid[offset + q * stride] = f[r] + (q - r) * (q - r);
    }
  }

  function sdf(job: SDFJob) {
    const { width, height, range, coverage } = job;
    const outer = new Float64Array(width * height);
    const inner = new Float64Array(width * height);
    for (let i = 0; i < coverage.length; i++) {
      const a = coverage[i] / 255;
      if (a === 0) {
        outer[i] = 1e20;
      } else if (a === 1) {
        inner[i] = 1e20;
      } else {
        const d = 0.5 - a;
        outer[i] = d > 0 ? d * d : 0;
        inner[i] = d < 0 ? d * d : 0;
      }
    }
    const size = Math.max(width, height);
    const f = new Float64Array(size);
    const v = new Uint16Array(size);
    const z = new Float64Array(size + 1);
    const grids = [outer, inner];
    for (let g = 0; g < 2; g++) {
      for (let x = 0; x < width; x++) {
        transform(grids[g], x, width, height, f, v, z);
      }
      for (let y = 0; y < height; y++) {
        transform(grids[g], y * width, 1, width, f, v, z);
      }
    }
    const pixels = new Uint8Array(width * height * 4);
    for (let i = 0; i < coverage.length; i++) {
      pixels.fill(encode(Math.sqrt(inner[i]) - Math.sqrt(outer[i]), range), i * 4, i * 4 + 4);
    }
    return pixels;
  }

  return function (job: GlyphFieldJob) {
    return job.type === 'msdf' ? msdf(job) : sdf(job);
  };
}
