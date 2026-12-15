/**
 * Fitting a terrain along a line, as a road or a river is built into it: the shared part of
 * roadterrain.ts and riverterrain.ts.
 *
 * The ground as it was before is kept with the node fitted (its terrainBase) in tiles of the height
 * map, splat map and grass density maps. Fitting again first puts those tiles back, so a node that
 * moved leaves no trace of its old earthworks; committing drops them and makes the current terrain
 * the new ground. Foliage is not kept: what fitting removed comes back only through undo.
 */
import type { Nullable } from '@zephyr3d/base';
import { FoliageSystem } from '@zephyr3d/scene';
import type { ClipmapTerrain, Scene, SceneNode } from '@zephyr3d/scene';
import { CustomCommand } from '../commands/scenecommands';
import type { Command } from '../core/command';
import { eventBus } from '../core/eventbus';
import { readHeightTexels, readSplat, writeHeightTexels, writeSplat } from './mcpterrain';
import { captureFoliageState, restoreFoliageState } from './mcpfoliage';
import type { FoliageState } from './mcpfoliage';
import { TerrainBase, summarizeTerrainBase } from './roadbase';
import type { MapSizes, TileStore } from './roadbase';
import { findMcpNode, mcpNodeId } from './mcpnodeid';

/** Height change over which grass fades out on the slopes and the slope paint fades in */
export const EARTHWORK_FULL = 1;

/** A center line in world space, a vertex about every meter */
export interface LinePath {
  count: number;
  x: Float64Array;
  z: Float64Array;
  /** Half width at each vertex */
  half: Float64Array;
  maxHalf: number;
  closed: boolean;
}

/**
 * Rise of a slope at a horizontal distance from the bench edge: from flat at the edge, its grade
 * grows linearly over the toe length to 1 / ratio (a parabola, so ground meets bench without a
 * crease), then stays there
 * @param ratio - Slope as horizontal per vertical
 */
export function slopeRise(e: number, ratio: number, toe: number) {
  const grade = 1 / ratio;
  return e >= toe ? grade * (e - toe * 0.5) : (grade * e * e) / (2 * toe);
}

/** The distance from the bench edge at which {@link slopeRise} reaches a rise */
export function slopeReach(rise: number, ratio: number, toe: number) {
  if (rise <= 0) {
    return 0;
  }
  const grade = 1 / ratio;
  return rise >= (grade * toe) / 2 ? rise / grade + toe * 0.5 : Math.sqrt((2 * toe * rise) / grade);
}

/** Polynomial smooth minimum: min(a, b) where they differ by k or more, rounded within (iq) */
export function smoothMin(a: number, b: number, k: number) {
  if (k <= 0) {
    return Math.min(a, b);
  }
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

export function smoothMax(a: number, b: number, k: number) {
  return -smoothMin(-a, -b, k);
}

/** Spacing of the half floats around a value: the height map precision there */
export function halfStep(v: number) {
  const a = Math.max(Math.abs(v), 2 ** -14);
  return 2 ** (Math.floor(Math.log2(a)) - 10);
}

/** World placement of a terrain map: texel (i, j) is centered at (x0 + (i + 0.5) dx, z0 + (j + 0.5) dz) */
export interface MapGrid {
  w: number;
  h: number;
  x0: number;
  z0: number;
  dx: number;
  dz: number;
}

export function mapGrid(terrain: ClipmapTerrain, w: number, h: number): MapGrid {
  const r = terrain.worldRegion;
  return { w, h, x0: r.x, z0: r.y, dx: (r.z - r.x) / w, dz: (r.w - r.y) / h };
}

/**
 * Visits the texels of a map within `radius` of the center line with, per segment, the closest
 * point on it: t along the segment and the signed distance to the right. Beyond the ends of an
 * open line, texels are skipped, or with `caps` measured from the end point. A texel is visited
 * once per segment near it.
 */
export function rasterizeCenterLine(
  line: LinePath,
  grid: MapGrid,
  radius: number,
  visit: (index: number, k: number, t: number, distance: number, lateral: number) => void,
  caps = false
) {
  const last = line.count - 2;
  for (let k = 0; k <= last; k++) {
    const ax = line.x[k];
    const az = line.z[k];
    const dx = line.x[k + 1] - ax;
    const dz = line.z[k + 1] - az;
    const len2 = dx * dx + dz * dz;
    if (len2 < 1e-12) {
      continue;
    }
    const len = Math.sqrt(len2);
    const i0 = Math.max(0, Math.ceil((Math.min(ax, ax + dx) - radius - grid.x0) / grid.dx - 0.5));
    const i1 = Math.min(grid.w - 1, Math.floor((Math.max(ax, ax + dx) + radius - grid.x0) / grid.dx - 0.5));
    const j0 = Math.max(0, Math.ceil((Math.min(az, az + dz) - radius - grid.z0) / grid.dz - 0.5));
    const j1 = Math.min(grid.h - 1, Math.floor((Math.max(az, az + dz) + radius - grid.z0) / grid.dz - 0.5));
    for (let j = j0; j <= j1; j++) {
      const wz = grid.z0 + (j + 0.5) * grid.dz;
      for (let i = i0; i <= i1; i++) {
        const wx = grid.x0 + (i + 0.5) * grid.dx;
        const along = (wx - ax) * dx + (wz - az) * dz;
        if (!caps && !line.closed && ((k === 0 && along < 0) || (k === last && along > len2))) {
          continue;
        }
        const t = Math.min(Math.max(along / len2, 0), 1);
        const ex = wx - (ax + dx * t);
        const ez = wz - (az + dz * t);
        const distance = Math.hypot(ex, ez);
        if (distance > radius) {
          continue;
        }
        // Right of the direction of travel is (-dz, dx)
        visit(j * grid.w + i, k, t, distance, (ex * -dz + ez * dx) / len);
      }
    }
  }
}

export interface HeightFit {
  /** New world heights */
  heights: Float32Array;
  changed: Set<number>;
  tiles: Set<number>;
  maxCut: number;
  maxFill: number;
  cutVolume: number;
  fillVolume: number;
}

/** Bilinear sample of a height map sized field at a world position */
export function sampleField(field: Float32Array, grid: MapGrid, x: number, z: number) {
  const u = Math.min(Math.max((x - grid.x0) / grid.dx - 0.5, 0), grid.w - 1);
  const v = Math.min(Math.max((z - grid.z0) / grid.dz - 0.5, 0), grid.h - 1);
  const i = Math.min(Math.floor(u), grid.w - 2);
  const j = Math.min(Math.floor(v), grid.h - 2);
  const fu = u - i;
  const fv = v - j;
  const a = field[j * grid.w + i];
  const b = field[j * grid.w + i + 1];
  const c = field[(j + 1) * grid.w + i];
  const d = field[(j + 1) * grid.w + i + 1];
  return (a + (b - a) * fu) * (1 - fv) + (c + (d - c) * fu) * fv;
}

export function smoothstep(t: number) {
  t = Math.min(Math.max(t, 0), 1);
  return t * t * (3 - 2 * t);
}

/**
 * Distance of the texels of a map beyond the nearest edge of some lines, negative within them, for
 * the texels up to `beyond` past the edges; Infinity elsewhere
 * @returns The distances and the texels within reach
 */
export function edgeField(lines: readonly LinePath[], grid: MapGrid, beyond: number, caps = false) {
  const edge = new Float32Array(grid.w * grid.h).fill(Infinity);
  const touched: number[] = [];
  for (const line of lines) {
    rasterizeCenterLine(
      line,
      grid,
      line.maxHalf + beyond,
      (index, k, t, distance) => {
        const half = line.half[k] + (line.half[k + 1] - line.half[k]) * t;
        const e = distance - half;
        if (edge[index] === Infinity) {
          touched.push(index);
        }
        if (e < edge[index]) {
          edge[index] = e;
        }
      },
      caps
    );
  }
  return { edge, touched };
}

/**
 * Grass density along lines: none within `clear` of their edges, growing back over the fade
 * distance, and thinned where the ground was cut or filled
 * @param reach - How far beyond the clearing and the fade the earthworks may reach
 */
export function fitGrass(
  lines: readonly LinePath[],
  grid: MapGrid,
  density: Uint8Array,
  delta: Float32Array,
  heightGrid: MapGrid,
  clear: number,
  fade: number,
  reach: number,
  store: TileStore<Uint8Array>,
  caps = false
) {
  const { edge, touched } = edgeField(lines, grid, clear + fade + reach, caps);
  const out = density.slice();
  const tiles = new Set<number>();
  let changed = 0;
  for (const index of touched) {
    const e = edge[index];
    const i = index % grid.w;
    const j = Math.floor(index / grid.w);
    const dh = Math.abs(
      sampleField(delta, heightGrid, grid.x0 + (i + 0.5) * grid.dx, grid.z0 + (j + 0.5) * grid.dz)
    );
    const f =
      (fade > 0 ? smoothstep((e - clear) / fade) : e > clear ? 1 : 0) *
      (1 - Math.min(dh / EARTHWORK_FULL, 1));
    const v = Math.round(density[index] * f);
    if (v !== density[index]) {
      out[index] = v;
      tiles.add(store.tileOf(i, j));
      changed++;
    }
  }
  return { density: out, tiles, changed };
}

/**
 * Blends a detail layer into the splat map at a texel by a weight, keeping the bytes summing to 255
 * @returns Whether the layer exists
 */
export function blendSplatLayer(
  splat: Uint8Array,
  out: Uint8Array,
  plane: number,
  layers: number,
  texel: number,
  target: number,
  w: number,
  weights: Float64Array
) {
  if (target >= layers) {
    return false;
  }
  for (let l = 0; l < layers; l++) {
    weights[l] = splat[(l >> 2) * plane + texel + (l & 3)] * (1 - w);
  }
  weights[target] += 255 * w;
  // Bytes summing to 255, the remainder to the largest weight
  let sum = 0;
  let largest = 0;
  for (let l = 0; l < layers; l++) {
    const b = Math.floor(weights[l]);
    out[(l >> 2) * plane + texel + (l & 3)] = b;
    sum += b;
    if (weights[l] > weights[largest]) {
      largest = l;
    }
  }
  out[(largest >> 2) * plane + texel + (largest & 3)] += 255 - sum;
  return true;
}

// ---------------------------------------------------------------------------------------------
// The command

/** Everything a fitting changes, to apply or undo it as a whole */
export interface TerrainState {
  texels: Float32Array;
  splat: Nullable<Uint8Array<ArrayBuffer>>;
  grass: Uint8Array[];
  base: Nullable<ArrayBuffer>;
  foliage: Map<string, FoliageState>;
}

function foliageOn(scene: Scene, terrain: ClipmapTerrain) {
  const out: FoliageSystem[] = [];
  const walk = (node: SceneNode) => {
    if (node instanceof FoliageSystem && node.terrain === terrain) {
      out.push(node);
    }
    for (const child of node.children) {
      if (!child.sealed) {
        walk(child);
      }
    }
  };
  walk(scene.rootNode);
  return out;
}

export const round = (v: number, digits = 3) => Math.round(v * 10 ** digits) / 10 ** digits;

/** Runs an undoable command, as the command manager of the scene view does */
export type TerrainCommandRunner = (command: Command<void>) => Promise<unknown>;

export type TerrainFitAction = 'apply' | 'restore' | 'commit';

type GrassLayer = NonNullable<ReturnType<ClipmapTerrain['grassRenderer']['getLayer']>>;

/** What shaping the terrain starts from: the ground as it was before the node */
export interface TerrainShapeContext {
  terrain: ClipmapTerrain;
  sizes: MapSizes;
  /** Records the tiles the shaping changes */
  base: TerrainBase;
  /** The ground as it was, the kept tiles put back */
  ground: TerrainState;
  heightGrid: MapGrid;
  /** The ground's world heights */
  groundWorld: Float32Array;
  scaleY: number;
  baseY: number;
  grassLayers: GrassLayer[];
  foliage: FoliageSystem[];
}

/** The terrain as shaped */
export interface TerrainShape {
  texels: Float32Array;
  splat: Nullable<Uint8Array<ArrayBuffer>>;
  grass: Uint8Array[];
  /** Removes the foliage in the way, once the shaping is applied; returns how many instances */
  removeFoliage: Nullable<() => number>;
  /** Measures of the shaping, added to the result */
  result: Record<string, unknown>;
}

/** Sizes of the maps of a terrain */
export function terrainMapSizes(terrain: ClipmapTerrain): MapSizes {
  const heightMap = terrain.heightMap!;
  const splatMap = terrain.material!.getSplatMap();
  const grassRenderer = terrain.grassRenderer;
  const grass: MapSizes['grass'] = [];
  for (let i = 0; i < grassRenderer.numLayers; i++) {
    const g = grassRenderer.getLayer(i)!;
    grass.push({ w: g.densityMapWidth, h: g.densityMapHeight });
  }
  return {
    heightW: heightMap.width,
    heightH: heightMap.height,
    splatW: splatMap.width,
    splatH: splatMap.height,
    splatPages: splatMap.depth,
    grass
  };
}

/**
 * World heights of the ground as it was before a node was fitted into it: the terrain with the
 * height tiles the node keeps put back, or as it is when they were kept for maps of other sizes
 */
export async function groundHeights(terrain: ClipmapTerrain, terrainBase: Nullable<ArrayBuffer>) {
  await terrain.whenHeightDataReady();
  const sizes = terrainMapSizes(terrain);
  const texels = await readHeightTexels(terrain);
  try {
    TerrainBase.decode(terrainBase, sizes).heights.restore(texels);
  } catch {
    // Kept for other map sizes: the terrain as it is
  }
  const scaleY = terrain.scale.y;
  const baseY = terrain.worldMatrix.m13;
  const world = new Float32Array(texels.length);
  for (let i = 0; i < world.length; i++) {
    world[i] = texels[i] * scaleY + baseY;
  }
  return { grid: mapGrid(terrain, sizes.heightW, sizes.heightH), world };
}

/** A node the terrain is fitted to, which keeps the ground as it was */
export type TerrainFitOwner = SceneNode & { terrainBase: Nullable<ArrayBuffer> };

/**
 * Fits the terrain to a node ('apply'), puts the ground kept with it back ('restore'), or drops
 * what is kept so the current terrain becomes the ground ('commit'), as one undoable command.
 */
export async function runTerrainFit<T extends TerrainFitOwner>(options: {
  owner: T;
  /** Whether a node is of the owner's kind, to find it again by id */
  isOwner: (node: Nullable<SceneNode>) => node is T;
  /** Name of the owner's kind for messages, 'road' */
  label: string;
  terrain: ClipmapTerrain;
  action: TerrainFitAction;
  /** Whether applying paints the splat map */
  paintsSplat: boolean;
  desc: Record<TerrainFitAction, string>;
  /** Shapes the terrain from the ground as it was; a string is an error */
  shape: (ctx: TerrainShapeContext) => TerrainShape | string;
  run: TerrainCommandRunner;
}) {
  const { owner, terrain, action } = options;
  await terrain.whenHeightDataReady();
  const scene = owner.scene!;
  const grassRenderer = terrain.grassRenderer;
  const grassLayers = Array.from({ length: grassRenderer.numLayers }, (_, i) => grassRenderer.getLayer(i)!);
  const sizes = terrainMapSizes(terrain);
  let base: TerrainBase;
  try {
    base = TerrainBase.decode(owner.terrainBase, sizes);
  } catch (e) {
    if (action !== 'commit') {
      return { result: null, err: e instanceof Error ? e.message : String(e) };
    }
    // Committing only drops the kept ground, so one recorded for maps of other sizes (a grass
    // layer added since, say) need not be read
    base = new TerrainBase(sizes);
  }
  const needSplat = base.hasSplat || (action === 'apply' && options.paintsSplat);
  const foliage = foliageOn(scene, terrain);
  const before: TerrainState = {
    texels: await readHeightTexels(terrain),
    splat: needSplat ? await readSplat(terrain) : null,
    grass: grassLayers.map((g) => g.densityMap.slice()),
    base: owner.terrainBase,
    foliage: new Map(foliage.map((f) => [mcpNodeId(f), captureFoliageState(f)]))
  };
  // The ground as it was before the node
  const ground: TerrainState = {
    texels: before.texels.slice(),
    splat: before.splat?.slice() ?? null,
    grass: before.grass.map((g) => g.slice()),
    base: null,
    foliage: before.foliage
  };
  base.heights.restore(ground.texels);
  if (ground.splat) {
    base.splat.forEach((store, page) =>
      store.restore(
        new Uint8Array(
          ground.splat!.buffer,
          page * sizes.splatW * sizes.splatH * 4,
          sizes.splatW * sizes.splatH * 4
        )
      )
    );
  }
  base.grass.forEach((store, i) => store.restore(ground.grass[i]));
  const result: Record<string, unknown> = { action };
  let after: TerrainState;
  let removeFoliage: Nullable<() => number> = null;
  if (action === 'commit') {
    after = { ...before, base: null };
    result.kept_tiles_dropped = summarizeTerrainBase(owner.terrainBase)?.tiles ?? 0;
  } else if (action === 'restore') {
    after = { ...ground, base: null };
    result.tiles_restored = base.numTiles;
  } else {
    const scaleY = terrain.scale.y;
    const baseY = terrain.worldMatrix.m13;
    const heightGrid = mapGrid(terrain, sizes.heightW, sizes.heightH);
    const groundWorld = new Float32Array(ground.texels.length);
    for (let i = 0; i < groundWorld.length; i++) {
      groundWorld[i] = ground.texels[i] * scaleY + baseY;
    }
    const shaped = options.shape({
      terrain,
      sizes,
      base,
      ground,
      heightGrid,
      groundWorld,
      scaleY,
      baseY,
      grassLayers,
      foliage
    });
    if (typeof shaped === 'string') {
      return { result: null, err: shaped };
    }
    after = {
      texels: shaped.texels,
      splat: shaped.splat,
      grass: shaped.grass,
      base: base.encode(),
      foliage: new Map()
    };
    removeFoliage = shaped.removeFoliage;
    Object.assign(result, shaped.result);
  }
  const ownerId = mcpNodeId(owner);
  const terrainId = mcpNodeId(terrain);
  const getOwner = () => {
    const node = findMcpNode(scene, ownerId);
    if (!options.isOwner(node)) {
      throw new Error(`The ${options.label} no longer exists`);
    }
    return node;
  };
  const getTerrain = () => {
    const node = findMcpNode(scene, terrainId);
    if (!node?.isClipmapTerrain()) {
      throw new Error('The terrain no longer exists');
    }
    return node;
  };
  const write = (from: TerrainState, to: TerrainState, restoreFoliage: boolean) => {
    const t = getTerrain();
    if (from.texels !== to.texels && !sameArray(from.texels, to.texels)) {
      writeHeightTexels(t, to.texels);
    }
    if (to.splat && from.splat && !sameArray(from.splat, to.splat)) {
      writeSplat(t, to.splat);
    }
    to.grass.forEach((data, i) => {
      if (!sameArray(from.grass[i], data)) {
        const layer = t.grassRenderer.getLayer(i);
        layer?.setDensityData(
          layer.densityMapWidth,
          layer.densityMapHeight,
          layer.cellsPerTexel,
          data.slice()
        );
      }
    });
    getOwner().terrainBase = to.base;
    if (restoreFoliage) {
      for (const [id, state] of to.foliage) {
        const node = findMcpNode(scene, id);
        if (node instanceof FoliageSystem) {
          restoreFoliageState(node, state);
        }
      }
    }
    eventBus.dispatchEvent('scene_changed');
    eventBus.dispatchEvent('refresh_properties');
  };
  let applied = false;
  await options.run(
    new CustomCommand(
      () => {
        if (applied) {
          write(before, after, true);
          return;
        }
        applied = true;
        write(before, after, false);
        if (removeFoliage) {
          result.foliage_removed = removeFoliage();
        }
        after.foliage = new Map(foliage.map((f) => [mcpNodeId(f), captureFoliageState(f)]));
      },
      () => write(after, before, true)
    ).setDesc(options.desc[action])
  );
  result.kept_tiles = TerrainBase.decode(getOwner().terrainBase, sizes).numTiles;
  return { result, err: null };
}

function sameArray(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}
