/**
 * Drainage of a terrain: where water runs over it and where it pools, for laying out rivers.
 *
 * Priority-Flood with ε (Barnes, Lehman and Mulla 2014) floods the height map inward from its
 * outlets, the edges of the terrain and the ground under standing water, lowest first. The
 * depressions are where the flooded height stands above the ground, up to the level they spill at.
 *
 * Its directions are no guide to where a river runs within a depression: there they lead straight
 * to the spill point, across whatever lies between, and a valley may lie in a basin as wide as the
 * map. A river is traced down the steepest descent instead, and out of pits and across flats by
 * flooding from them lowest first until lower ground is found, unless that means climbing too high.
 */
import type { MapGrid } from './terrainfit';

/** Rise of the flooded height from cell to cell across a flat or a depression, so all of it drains */
const EPSILON = 1e-5;

/** Offsets of the eight neighbors, x then z */
const NEIGHBOR_DX = [1, 1, 0, -1, -1, -1, 0, 1];
const NEIGHBOR_DZ = [0, 1, 1, 1, 0, -1, -1, -1];

/** The drainage of a height map */
export interface Drainage {
  grid: MapGrid;
  /** World height of each cell */
  height: Float32Array;
  /** Height with the depressions filled up to where they spill, rising a hair across flats */
  filled: Float64Array;
  /** The neighbor each cell drains into, -1 for an outlet */
  next: Int32Array;
  /** The cells in the order they were reached: each after the one it drains into */
  order: Int32Array;
}

/** A binary min heap of cells keyed by height */
class CellHeap {
  private readonly _cells: Int32Array;
  private readonly _keys: Float64Array;
  private _size: number;
  constructor(capacity: number) {
    this._cells = new Int32Array(capacity);
    this._keys = new Float64Array(capacity);
    this._size = 0;
  }
  get size() {
    return this._size;
  }
  clear() {
    this._size = 0;
  }
  push(cell: number, key: number) {
    const cells = this._cells;
    const keys = this._keys;
    let i = this._size++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (keys[parent] <= key) {
        break;
      }
      cells[i] = cells[parent];
      keys[i] = keys[parent];
      i = parent;
    }
    cells[i] = cell;
    keys[i] = key;
  }
  pop() {
    const cells = this._cells;
    const keys = this._keys;
    const top = cells[0];
    const n = --this._size;
    if (n > 0) {
      const cell = cells[n];
      const key = keys[n];
      let i = 0;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= n) {
          break;
        }
        if (child + 1 < n && keys[child + 1] < keys[child]) {
          child++;
        }
        if (keys[child] >= key) {
          break;
        }
        cells[i] = cells[child];
        keys[i] = keys[child];
        i = child;
      }
      cells[i] = cell;
      keys[i] = key;
    }
    return top;
  }
}

/**
 * Works out the drainage of a height map
 * @param height - World height of each cell
 * @param grid - Placement of the cells
 * @param outlet - Cells water leaves by besides the edges, those under standing water; may be null
 */
export function computeDrainage(height: Float32Array, grid: MapGrid, outlet: Uint8Array | null): Drainage {
  const { w, h } = grid;
  const n = w * h;
  const filled = new Float64Array(height);
  const next = new Int32Array(n).fill(-1);
  const order = new Int32Array(n);
  const closed = new Uint8Array(n);
  const open = new CellHeap(n);
  const pit = new Int32Array(n);
  let pitHead = 0;
  let pitTail = 0;
  const seed = (i: number) => {
    if (!closed[i]) {
      closed[i] = 1;
      open.push(i, filled[i]);
    }
  };
  for (let x = 0; x < w; x++) {
    seed(x);
    seed((h - 1) * w + x);
  }
  for (let z = 1; z < h - 1; z++) {
    seed(z * w);
    seed(z * w + w - 1);
  }
  if (outlet) {
    for (let i = 0; i < n; i++) {
      if (outlet[i]) {
        seed(i);
      }
    }
  }
  let count = 0;
  while (open.size > 0 || pitHead < pitTail) {
    const c = pitHead < pitTail ? pit[pitHead++] : open.pop();
    order[count++] = c;
    const cx = c % w;
    const cz = (c - cx) / w;
    const level = filled[c] + EPSILON;
    for (let k = 0; k < 8; k++) {
      const x = cx + NEIGHBOR_DX[k];
      const z = cz + NEIGHBOR_DZ[k];
      if (x < 0 || z < 0 || x >= w || z >= h) {
        continue;
      }
      const i = z * w + x;
      if (closed[i]) {
        continue;
      }
      closed[i] = 1;
      next[i] = c;
      if (filled[i] <= level) {
        // In a depression or on a flat: filled up to just above where it drains
        filled[i] = level;
        pit[pitTail++] = i;
      } else {
        open.push(i, filled[i]);
      }
    }
  }
  return { grid, height, filled, next, order };
}

/** A depression: ground the water would pool in up to the level it spills over */
export interface Depression {
  /** Cells it covers when full */
  cells: number;
  /** Area in square meters */
  area: number;
  /** Water it holds when full, in cubic meters */
  volume: number;
  /** Deepest water when full */
  maxDepth: number;
  /** Level it spills over */
  spillLevel: number;
  /** Its lowest cell */
  lowest: number;
  /** The cell outside it the water spills into */
  pour: number;
  /** World XZ bounds: minX, minZ, maxX, maxZ */
  bounds: [number, number, number, number];
}

/**
 * The depressions of a drainage, deepest volume first
 * @param minDepth - Least depth of the deepest point for a depression to count
 * @param minArea - Least area in square meters
 */
export function findDepressions(d: Drainage, minDepth: number, minArea: number) {
  const { w, h, x0, z0, dx, dz } = d.grid;
  const n = w * h;
  // Depth below which the flooded height is only the rise across flats
  const tol = Math.min(0.01, minDepth * 0.5);
  const depth = (i: number) => d.filled[i] - d.height[i];
  const rank = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    rank[d.order[k]] = k;
  }
  const label = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  const out: Depression[] = [];
  let labels = 0;
  for (let start = 0; start < n; start++) {
    if (label[start] >= 0 || depth(start) <= tol) {
      continue;
    }
    const id = labels++;
    let top = 0;
    stack[top++] = start;
    label[start] = id;
    let cells = 0;
    let volume = 0;
    let maxDepth = 0;
    let lowest = start;
    let first = start;
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    while (top > 0) {
      const c = stack[--top];
      const cx = c % w;
      const cz = (c - cx) / w;
      const dd = depth(c);
      cells++;
      volume += dd;
      if (dd > maxDepth) {
        maxDepth = dd;
      }
      if (d.height[c] < d.height[lowest]) {
        lowest = c;
      }
      if (rank[c] < rank[first]) {
        first = c;
      }
      minX = Math.min(minX, cx);
      maxX = Math.max(maxX, cx);
      minZ = Math.min(minZ, cz);
      maxZ = Math.max(maxZ, cz);
      for (let k = 0; k < 8; k++) {
        const x = cx + NEIGHBOR_DX[k];
        const z = cz + NEIGHBOR_DZ[k];
        if (x < 0 || z < 0 || x >= w || z >= h) {
          continue;
        }
        const i = z * w + x;
        if (label[i] < 0 && depth(i) > tol) {
          label[i] = id;
          stack[top++] = i;
        }
      }
    }
    const area = cells * dx * dz;
    if (maxDepth < minDepth || area < minArea) {
      continue;
    }
    // The first of its cells reached came from outside it, over the point it spills from
    out.push({
      cells,
      area,
      volume: volume * dx * dz,
      maxDepth,
      spillLevel: d.filled[first] - EPSILON,
      lowest,
      pour: d.next[first] >= 0 ? d.next[first] : first,
      bounds: [x0 + minX * dx, z0 + minZ * dz, x0 + (maxX + 1) * dx, z0 + (maxZ + 1) * dz]
    });
  }
  out.sort((a, b) => b.volume - a.volume);
  return out;
}

/** World XZ of the center of a cell */
export function cellCenter(grid: MapGrid, cell: number): [number, number] {
  const x = cell % grid.w;
  const z = (cell - x) / grid.w;
  return [grid.x0 + (x + 0.5) * grid.dx, grid.z0 + (z + 0.5) * grid.dz];
}

/** The cell over a world XZ position, -1 off the map */
export function cellAt(grid: MapGrid, x: number, z: number) {
  const i = Math.floor((x - grid.x0) / grid.dx);
  const j = Math.floor((z - grid.z0) / grid.dz);
  return i < 0 || j < 0 || i >= grid.w || j >= grid.h ? -1 : j * grid.w + i;
}

/** Why a traced path ended */
export type TraceEnd = 'outlet' | 'stop' | 'limit' | 'depression';

/**
 * Follows the ground down from a cell, the steepest way to a neighbor. A pit or a flat fills,
 * lowest first, into a lake until it spills over the lowest point of its rim to lower ground; the path
 * then crosses the lake, the shortest way from where it first reaches the water to the spill
 * @param outlet - Cells besides the edges where the path ends, those under standing water; may be null
 * @param stop - Ends the path at a cell, which it includes
 * @param maxCells - Longest path
 * @param maxClimb - Highest a pit may have to fill to spill; a path ends in a deeper one
 */
export function traceDescent(
  height: Float32Array,
  grid: MapGrid,
  outlet: Uint8Array | null,
  start: number,
  stop: (cell: number) => boolean,
  maxCells: number,
  maxClimb: number
) {
  const { w, h, dx, dz } = grid;
  const n = w * h;
  const isOutlet = (i: number) => {
    const x = i % w;
    const z = (i - x) / w;
    return x === 0 || z === 0 || x === w - 1 || z === h - 1 || (!!outlet && !!outlet[i]);
  };
  const dist = NEIGHBOR_DX.map((x, k) => Math.hypot(x * dx, NEIGHBOR_DZ[k] * dz));
  const stamp = new Int32Array(n);
  const from = new Int32Array(n);
  const flooded = new Int32Array(n);
  const settled = new Int32Array(n);
  const cost = new Float64Array(n);
  const heap = new CellHeap(n);
  let generation = 0;
  const cells = [start];
  let c = start;
  while (cells.length < maxCells) {
    if (cells.length > 1 && stop(c)) {
      return { cells, end: 'stop' as TraceEnd };
    }
    if (isOutlet(c)) {
      return { cells, end: 'outlet' as TraceEnd };
    }
    const cx = c % w;
    const cz = (c - cx) / w;
    let best = -1;
    let bestSlope = 0;
    for (let k = 0; k < 8; k++) {
      const x = cx + NEIGHBOR_DX[k];
      const z = cz + NEIGHBOR_DZ[k];
      if (x < 0 || z < 0 || x >= w || z >= h) {
        continue;
      }
      const i = z * w + x;
      const slope = (height[c] - height[i]) / dist[k];
      if (slope > bestSlope) {
        bestSlope = slope;
        best = i;
      }
    }
    if (best >= 0) {
      c = best;
      cells.push(c);
      continue;
    }
    // A pit or a flat: flood it lowest first until lower ground, an outlet or a stop is reached
    generation++;
    const floor = height[c];
    let level = floor;
    let exit = -1;
    let lakeSize = 0;
    heap.clear();
    heap.push(c, floor);
    stamp[c] = generation;
    from[c] = -1;
    while (heap.size > 0) {
      const q = heap.pop();
      const hq = height[q];
      if (q !== c && (hq < floor || isOutlet(q) || stop(q))) {
        exit = q;
        break;
      }
      if (hq > level) {
        level = hq;
        if (level - floor > maxClimb) {
          break;
        }
      }
      flooded[q] = generation;
      lakeSize++;
      const qx = q % w;
      const qz = (q - qx) / w;
      for (let k = 0; k < 8; k++) {
        const x = qx + NEIGHBOR_DX[k];
        const z = qz + NEIGHBOR_DZ[k];
        if (x < 0 || z < 0 || x >= w || z >= h) {
          continue;
        }
        const i = z * w + x;
        if (stamp[i] !== generation) {
          stamp[i] = generation;
          from[i] = q;
          heap.push(i, height[i]);
        }
      }
    }
    if (exit < 0) {
      // Too deep to spill: the water would pool here
      return { cells, end: 'depression' as TraceEnd };
    }
    // Where the path first reaches the lake, which may have backed up the way it came
    const lake = generation;
    let entry = 0;
    while (flooded[cells[entry]] !== lake) {
      entry++;
    }
    cells.length = entry + 1;
    const from0 = cells[entry];
    generation++;
    const crossing = new CellHeap((lakeSize + 1) * 8 + 1);
    stamp[from0] = generation;
    cost[from0] = 0;
    crossing.push(from0, 0);
    while (crossing.size > 0) {
      const q = crossing.pop();
      if (settled[q] === generation) {
        continue;
      }
      settled[q] = generation;
      if (q === exit) {
        break;
      }
      const qx = q % w;
      const qz = (q - qx) / w;
      for (let k = 0; k < 8; k++) {
        const x = qx + NEIGHBOR_DX[k];
        const z = qz + NEIGHBOR_DZ[k];
        if (x < 0 || z < 0 || x >= w || z >= h) {
          continue;
        }
        const i = z * w + x;
        if ((flooded[i] !== lake && i !== exit) || settled[i] === generation) {
          continue;
        }
        const total = cost[q] + dist[k];
        if (stamp[i] !== generation || total < cost[i]) {
          stamp[i] = generation;
          cost[i] = total;
          from[i] = q;
          crossing.push(i, total);
        }
      }
    }
    const route: number[] = [];
    for (let q = exit; q !== from0; q = from[q]) {
      route.push(q);
    }
    for (let k = route.length - 1; k >= 0; k--) {
      cells.push(route[k]);
    }
    c = exit;
  }
  return { cells, end: 'limit' as TraceEnd };
}

/**
 * The cheapest path between two cells near a sketch: each step costs its length, more the farther
 * it strays from the sketch, plus the rise of the ground, which the river would have to cut
 * @param sketch - World XZ points of the sketch, from the source
 * @param corridor - How far from the sketch the path may stray
 * @param strayWeight - Extra cost per meter at the edge of the corridor, growing with the square of the distance
 * @param riseWeight - Cost of a meter of rise, in meters of length
 * @param stop - Ends the path at the first cell it reaches for which it holds, besides the sketch's end
 * @returns The cells from the source, or null when the sketch leaves the map
 */
export function sketchPath(
  height: Float32Array,
  g: MapGrid,
  sketch: readonly [number, number][],
  corridor: number,
  strayWeight: number,
  riseWeight: number,
  stop: (cell: number) => boolean
) {
  const startCell = cellAt(g, sketch[0][0], sketch[0][1]);
  const endCell = cellAt(g, sketch[sketch.length - 1][0], sketch[sketch.length - 1][1]);
  if (startCell < 0 || endCell < 0) {
    return null;
  }
  // The corridor's cells, in a window of the map
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of sketch) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  const i0 = Math.max(0, Math.floor((minX - corridor - g.x0) / g.dx));
  const i1 = Math.min(g.w - 1, Math.floor((maxX + corridor - g.x0) / g.dx));
  const j0 = Math.max(0, Math.floor((minZ - corridor - g.z0) / g.dz));
  const j1 = Math.min(g.h - 1, Math.floor((maxZ + corridor - g.z0) / g.dz));
  const ww = i1 - i0 + 1;
  const wh = j1 - j0 + 1;
  const local = (cell: number) => {
    const x = cell % g.w;
    const z = (cell - x) / g.w;
    return (z - j0) * ww + (x - i0);
  };
  const global = (l: number) => {
    const x = l % ww;
    const z = (l - x) / ww;
    return (z + j0) * g.w + x + i0;
  };
  const stray = new Float32Array(ww * wh);
  for (let l = 0; l < stray.length; l++) {
    const [px, pz] = cellCenter(g, global(l));
    let best = Infinity;
    for (let k = 0; k + 1 < sketch.length; k++) {
      const [ax, az] = sketch[k];
      const sx = sketch[k + 1][0] - ax;
      const sz = sketch[k + 1][1] - az;
      const len2 = sx * sx + sz * sz;
      const t = len2 > 0 ? Math.min(Math.max(((px - ax) * sx + (pz - az) * sz) / len2, 0), 1) : 0;
      best = Math.min(best, Math.hypot(px - ax - sx * t, pz - az - sz * t));
    }
    stray[l] = sketch.length > 1 ? best : Math.hypot(px - sketch[0][0], pz - sketch[0][1]);
  }
  const cost = new Float64Array(ww * wh).fill(Infinity);
  const from = new Int32Array(ww * wh).fill(-1);
  const done = new Uint8Array(ww * wh);
  const heap = new CellHeap(ww * wh * 8);
  const s = local(startCell);
  const goal = local(endCell);
  cost[s] = 0;
  heap.push(s, 0);
  let reached = -1;
  while (heap.size > 0) {
    const c = heap.pop();
    if (done[c]) {
      continue;
    }
    done[c] = 1;
    if (c === goal || (c !== s && stop(global(c)))) {
      reached = c;
      break;
    }
    const cx = c % ww;
    const cz = (c - cx) / ww;
    const hc = height[global(c)];
    for (let k = 0; k < 8; k++) {
      const x = cx + NEIGHBOR_DX[k];
      const z = cz + NEIGHBOR_DZ[k];
      if (x < 0 || z < 0 || x >= ww || z >= wh) {
        continue;
      }
      const i = z * ww + x;
      if (done[i] || stray[i] > corridor) {
        continue;
      }
      const len = Math.hypot(NEIGHBOR_DX[k] * g.dx, NEIGHBOR_DZ[k] * g.dz);
      const f = stray[i] / corridor;
      const rise = Math.max(0, height[global(i)] - hc);
      const total = cost[c] + len * (1 + strayWeight * f * f) + riseWeight * rise;
      if (total < cost[i]) {
        cost[i] = total;
        from[i] = c;
        heap.push(i, total);
      }
    }
  }
  if (reached < 0) {
    return null;
  }
  const cells: number[] = [];
  for (let c = reached; c >= 0; c = from[c]) {
    cells.push(global(c));
  }
  return { cells: cells.reverse(), end: (reached === goal ? 'outlet' : 'stop') as TraceEnd };
}

/**
 * A path of cells as a smooth polyline: averaged over a window to take out the steps of the eight
 * directions, then simplified (Douglas-Peucker) and split so no stretch is longer than a limit
 * @param tolerance - Farthest the simplified line may pass from the averaged one
 * @param maxSpacing - Longest stretch between points
 */
export function smoothPath(
  points: readonly [number, number][],
  window: number,
  tolerance: number,
  maxSpacing: number
): [number, number][] {
  const n = points.length;
  if (n < 2) {
    return points.map((p) => [p[0], p[1]]);
  }
  // Moving average, narrowing towards the ends so they stay put
  const avg: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const r = Math.min(window, i, n - 1 - i);
    let x = 0;
    let z = 0;
    for (let j = i - r; j <= i + r; j++) {
      x += points[j][0];
      z += points[j][1];
    }
    avg.push([x / (2 * r + 1), z / (2 * r + 1)]);
  }
  // Douglas-Peucker
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: [number, number][] = [[0, n - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    const [ax, az] = avg[a];
    const sx = avg[b][0] - ax;
    const sz = avg[b][1] - az;
    const len = Math.hypot(sx, sz);
    let worst = -1;
    let worstD = tolerance;
    for (let i = a + 1; i < b; i++) {
      const px = avg[i][0] - ax;
      const pz = avg[i][1] - az;
      const dist = len > 1e-9 ? Math.abs(px * sz - pz * sx) / len : Math.hypot(px, pz);
      if (dist > worstD) {
        worstD = dist;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  const out: [number, number][] = [];
  let prev: [number, number] | null = null;
  for (let i = 0; i < n; i++) {
    if (!keep[i]) {
      continue;
    }
    const p = avg[i];
    if (prev) {
      const len = Math.hypot(p[0] - prev[0], p[1] - prev[1]);
      const parts = Math.ceil(len / maxSpacing);
      for (let k = 1; k < parts; k++) {
        out.push([prev[0] + ((p[0] - prev[0]) * k) / parts, prev[1] + ((p[1] - prev[1]) * k) / parts]);
      }
    }
    out.push([p[0], p[1]]);
    prev = p;
  }
  return out;
}
