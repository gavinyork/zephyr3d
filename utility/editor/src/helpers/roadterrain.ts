/**
 * Fitting a terrain to a RoadSpline, as a road is built: a flat bench under the road, cut and fill
 * slopes at a set angle beyond it down or up to the natural ground, grass and foliage cleared along
 * it and, optionally, the exposed earth of the slopes painted.
 *
 * The ground as it was before is kept with the road (RoadSpline.terrainBase), see terrainfit.ts.
 */
import type { Nullable } from '@zephyr3d/base';
import { RoadSpline, createRoadFrame } from '@zephyr3d/scene';
import type { SceneNode } from '@zephyr3d/scene';
import type { SceneController } from '../controllers/scenecontroller';
import { findRoad } from './mcproad';
import type { TileStore } from './roadbase';
import {
  EARTHWORK_FULL,
  blendSplatLayer,
  fitGrass,
  halfStep,
  mapGrid,
  rasterizeCenterLine,
  round,
  runTerrainFit,
  sampleField,
  slopeRise,
  smoothMax,
  smoothMin
} from './terrainfit';
import type { HeightFit, LinePath, MapGrid, TerrainCommandRunner } from './terrainfit';

/** Settings of a terrain fitting, in meters unless noted */
export interface RoadFitParams {
  /** How far below the road surface the bench lies, at least; raised where half floats are coarser */
  depth: number;
  /** Width of the flat bench beyond each road edge */
  benchMargin: number;
  /** Cut slope, horizontal per vertical: 1 is 45 degrees */
  cutSlope: number;
  /** Fill slope, horizontal per vertical */
  fillSlope: number;
  /** How far beyond the bench the slopes may reach */
  maxReach: number;
  /** Horizontal length over which a slope eases in from the flat bench, a rounded toe */
  toeRounding: number;
  /** Horizontal length over which a slope eases into the natural ground at its top */
  crestRounding: number;
  /** Clear grass along the road */
  clearGrass: boolean;
  /** Grass cleared this far beyond the shoulders */
  grassClear: number;
  /** Then grows back over this distance */
  grassFade: number;
  /** Remove foliage instances along the road */
  clearFoliage: boolean;
  /** Foliage removed this far beyond the shoulders */
  foliageMargin: number;
  /** Detail layer painted where the ground was cut, null for none */
  cutLayer: Nullable<number>;
  /** Detail layer painted where the ground was filled, null for none */
  fillLayer: Nullable<number>;
}

const DEFAULT_PARAMS: RoadFitParams = {
  depth: 0.1,
  benchMargin: 1,
  cutSlope: 1,
  fillSlope: 1.5,
  maxReach: 30,
  toeRounding: 3,
  crestRounding: 2,
  clearGrass: true,
  grassClear: 0.5,
  grassFade: 1.5,
  clearFoliage: true,
  foliageMargin: 1.5,
  cutLayer: null,
  fillLayer: null
};

// ---------------------------------------------------------------------------------------------
// The fitting

/** The center line in world space, a vertex per meter with what the cross section needs there */
interface CenterLine extends LinePath {
  y: Float64Array;
  /** Rise of the surface per meter to the right, from the bank */
  lateralSlope: Float64Array;
}

function centerLine(road: RoadSpline): CenterLine {
  const curve = road.curve;
  const poly = curve.getPolyline(1);
  const count = poly.length / 4;
  const line: CenterLine = {
    count,
    x: new Float64Array(count),
    y: new Float64Array(count),
    z: new Float64Array(count),
    lateralSlope: new Float64Array(count),
    half: new Float64Array(count),
    maxHalf: 0,
    closed: curve.closed
  };
  const frame = createRoadFrame();
  for (let k = 0; k < count; k++) {
    road.sampleAt(poly[k * 4 + 3], frame);
    line.x[k] = frame.position.x;
    line.y[k] = frame.position.y;
    line.z[k] = frame.position.z;
    const horizontal = Math.hypot(frame.right.x, frame.right.z);
    line.lateralSlope[k] = horizontal > 1e-6 ? frame.right.y / horizontal : 0;
    line.half[k] = frame.width * 0.5;
    line.maxHalf = Math.max(line.maxHalf, line.half[k]);
  }
  return line;
}

/**
 * Heights of the bench and the slopes: under the road and its bench margin, the road surface less
 * the depth; beyond, the natural height clamped between the fill and cut slopes rising and falling
 * from the bench edge. Constraints of every stretch of road near a texel combine, so where two
 * stretches pass close (hairpins) the ground satisfies both, or the nearest when it cannot.
 */
function fitHeights(
  line: CenterLine,
  grid: MapGrid,
  ground: Float32Array,
  precision: (y: number) => number,
  params: RoadFitParams,
  store: TileStore<Float32Array>
): HeightFit {
  const n = grid.w * grid.h;
  const benchY = new Float32Array(n).fill(NaN);
  const benchD = new Float32Array(n).fill(Infinity);
  const lower = new Float32Array(n).fill(-Infinity);
  const upper = new Float32Array(n).fill(Infinity);
  const nearD = new Float32Array(n).fill(Infinity);
  const nearLo = new Float32Array(n);
  const nearHi = new Float32Array(n);
  const touched: number[] = [];
  const radius = line.maxHalf + params.benchMargin + params.maxReach;
  rasterizeCenterLine(line, grid, radius, (index, k, t, distance, lateral) => {
    const half = line.half[k] + (line.half[k + 1] - line.half[k]) * t;
    const cy = line.y[k] + (line.y[k + 1] - line.y[k]) * t;
    const slope = line.lateralSlope[k] + (line.lateralSlope[k + 1] - line.lateralSlope[k]) * t;
    const depth = Math.max(params.depth, 2 * precision(cy));
    if (benchD[index] === Infinity && nearD[index] === Infinity) {
      touched.push(index);
    }
    if (distance <= half + params.benchMargin) {
      if (distance < benchD[index]) {
        benchD[index] = distance;
        benchY[index] = cy + slope * Math.min(Math.max(lateral, -half), half) - depth;
      }
      return;
    }
    const e = distance - half - params.benchMargin;
    const base = cy + slope * (lateral < 0 ? -half : half) - depth;
    const lo = base - slopeRise(e, params.fillSlope, params.toeRounding);
    const hi = base + slopeRise(e, params.cutSlope, params.toeRounding);
    lower[index] = Math.max(lower[index], lo);
    upper[index] = Math.min(upper[index], hi);
    if (distance < nearD[index]) {
      nearD[index] = distance;
      nearLo[index] = lo;
      nearHi[index] = hi;
    }
  });
  const heights = ground.slice();
  const fit: HeightFit = {
    heights,
    changed: new Set(),
    tiles: new Set(),
    maxCut: 0,
    maxFill: 0,
    cutVolume: 0,
    fillVolume: 0
  };
  const cellArea = grid.dx * grid.dz;
  for (const index of touched) {
    const h0 = ground[index];
    let h: number;
    if (!Number.isNaN(benchY[index])) {
      h = benchY[index];
    } else if (lower[index] <= upper[index]) {
      // Rounded where the slope meets the natural ground; the smooth max never falls below the
      // fill limit and the smooth min never rises above the cut limit, so the slopes keep within
      // them except in a band narrower than the rounding, close to the toe, which the clamp settles
      h = h0;
      if (lower[index] > -Infinity) {
        h = smoothMax(h, lower[index], params.crestRounding / params.fillSlope);
      }
      if (upper[index] < Infinity) {
        h = smoothMin(h, upper[index], params.crestRounding / params.cutSlope);
      }
      h = Math.min(Math.max(h, lower[index]), upper[index]);
    } else {
      h = Math.min(Math.max(h0, nearLo[index]), nearHi[index]);
    }
    const d = h - h0;
    if (Math.abs(d) < 1e-4) {
      continue;
    }
    heights[index] = h;
    fit.changed.add(index);
    fit.tiles.add(store.tileOf(index % grid.w, Math.floor(index / grid.w)));
    if (d > 0) {
      fit.maxFill = Math.max(fit.maxFill, d);
      fit.fillVolume += d * cellArea;
    } else {
      fit.maxCut = Math.max(fit.maxCut, -d);
      fit.cutVolume -= d * cellArea;
    }
  }
  return fit;
}

/** Paints the cut and fill layers over the slopes, by how much the ground changed */
function fitSplat(
  splat: Uint8Array,
  grid: MapGrid,
  pages: number,
  delta: Float32Array,
  heightGrid: MapGrid,
  bounds: [number, number, number, number],
  params: RoadFitParams,
  store: TileStore<Uint8Array>
) {
  const out = splat.slice();
  const tiles = new Set<number>();
  const plane = grid.w * grid.h * 4;
  const layers = pages * 4;
  const weights = new Float64Array(layers);
  const i0 = Math.max(0, Math.floor((bounds[0] - grid.x0) / grid.dx));
  const i1 = Math.min(grid.w - 1, Math.ceil((bounds[2] - grid.x0) / grid.dx));
  const j0 = Math.max(0, Math.floor((bounds[1] - grid.z0) / grid.dz));
  const j1 = Math.min(grid.h - 1, Math.ceil((bounds[3] - grid.z0) / grid.dz));
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) {
      const dh = sampleField(delta, heightGrid, grid.x0 + (i + 0.5) * grid.dx, grid.z0 + (j + 0.5) * grid.dz);
      const target = dh < 0 ? params.cutLayer : params.fillLayer;
      if (target === null || Math.abs(dh) < 0.05) {
        continue;
      }
      const w = Math.min(Math.abs(dh) / EARTHWORK_FULL, 1);
      if (blendSplatLayer(splat, out, plane, layers, (j * grid.w + i) * 4, target, w, weights)) {
        tiles.add(store.tileOf(i, j));
      }
    }
  }
  return { splat: out, tiles };
}

// ---------------------------------------------------------------------------------------------
// The command

function parseParams(params: any): RoadFitParams {
  const out: RoadFitParams = { ...DEFAULT_PARAMS };
  const num = (key: string, field: keyof RoadFitParams, min: number, exclusive = false) => {
    const v = params[key];
    if (v === undefined) {
      return;
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || (exclusive && v === min)) {
      throw new Error(`\`${key}\` must be a number ${exclusive ? '>' : '>='} ${min}`);
    }
    (out as unknown as Record<string, unknown>)[field] = v;
  };
  const bool = (key: string, field: keyof RoadFitParams) => {
    const v = params[key];
    if (v === undefined) {
      return;
    }
    if (typeof v !== 'boolean') {
      throw new Error(`\`${key}\` must be true or false`);
    }
    (out as unknown as Record<string, unknown>)[field] = v;
  };
  const layer = (key: string, field: keyof RoadFitParams) => {
    const v = params[key];
    if (v === undefined || v === null) {
      return;
    }
    if (!Number.isInteger(v) || v < 0) {
      throw new Error(`\`${key}\` must be a detail layer index, or null for none`);
    }
    (out as unknown as Record<string, unknown>)[field] = v;
  };
  num('depth', 'depth', 0);
  num('bench_margin', 'benchMargin', 0);
  num('cut_slope', 'cutSlope', 0, true);
  num('fill_slope', 'fillSlope', 0, true);
  num('max_reach', 'maxReach', 0);
  num('toe_rounding', 'toeRounding', 0);
  num('crest_rounding', 'crestRounding', 0);
  bool('clear_grass', 'clearGrass');
  num('grass_clear', 'grassClear', 0);
  num('grass_fade', 'grassFade', 0);
  bool('clear_foliage', 'clearFoliage');
  num('foliage_margin', 'foliageMargin', 0);
  layer('cut_layer', 'cutLayer');
  layer('fill_layer', 'fillLayer');
  return out;
}

/** Runs an undoable command, as the command manager of the scene view does */
export type RoadCommandRunner = TerrainCommandRunner;

/** MCP road_apply_terrain: {@link fitTerrainToRoad} on the road with the persistent id node_id */
export async function applyRoadTerrain(controller: Nullable<SceneController>, params: any) {
  const { road, err } = findRoad(controller, params.node_id);
  if (!road || !controller) {
    return { result: null, err };
  }
  return fitTerrainToRoad(road, params, (command) => controller.view.cmdManager.execute(command));
}

/**
 * Fits the terrain to a road ('apply'), puts the ground kept with it back ('restore'), or drops
 * what is kept so the current terrain becomes the ground ('commit'), as one undoable command.
 * @param params - The settings as road_apply_terrain takes them (snake case), all optional
 */
export async function fitTerrainToRoad(road: RoadSpline, params: any, run: RoadCommandRunner) {
  const terrain = road.terrain;
  if (!terrain?.heightMap || !terrain.material) {
    return { result: null, err: 'The road is not on a terrain (a ClipmapTerrain ancestor)' };
  }
  const action = params.action ?? 'apply';
  if (action !== 'apply' && action !== 'restore' && action !== 'commit') {
    return { result: null, err: "`action` must be 'apply', 'restore' or 'commit'" };
  }
  const fit = parseParams(params);
  const numDetail = terrain.material.numDetailMaps;
  for (const l of [fit.cutLayer, fit.fillLayer]) {
    if (l !== null && l >= numDetail) {
      return { result: null, err: `The terrain has ${numDetail} detail layers; layer ${l} does not exist` };
    }
  }
  const earthworks = fit.cutLayer !== null || fit.fillLayer !== null;
  return runTerrainFit({
    owner: road,
    isOwner: (node: Nullable<SceneNode>): node is RoadSpline => node instanceof RoadSpline,
    label: 'road',
    terrain,
    action,
    paintsSplat: earthworks,
    desc: {
      apply: 'Fit terrain to road',
      restore: 'Restore terrain under road',
      commit: 'Commit road terrain base'
    },
    run,
    shape: ({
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
    }) => {
      const line = centerLine(road);
      if (line.count < 2) {
        return 'The road needs at least 2 points';
      }
      const heights = fitHeights(
        line,
        heightGrid,
        groundWorld,
        (y) => halfStep((y - baseY) / scaleY) * Math.abs(scaleY),
        fit,
        base.heights
      );
      base.heights.record(ground.texels, heights.tiles);
      const texels = ground.texels.slice();
      const delta = new Float32Array(groundWorld.length);
      let minX = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxZ = -Infinity;
      for (const index of heights.changed) {
        texels[index] = (heights.heights[index] - baseY) / scaleY;
        delta[index] = heights.heights[index] - groundWorld[index];
        const x = heightGrid.x0 + ((index % heightGrid.w) + 0.5) * heightGrid.dx;
        const z = heightGrid.z0 + (Math.floor(index / heightGrid.w) + 0.5) * heightGrid.dz;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
      }
      let grassChanged = 0;
      const grass = ground.grass.map((g) => g.slice());
      if (fit.clearGrass) {
        grassLayers.forEach((layer, i) => {
          const grid = mapGrid(terrain, layer.densityMapWidth, layer.densityMapHeight);
          const r = fitGrass(
            [line],
            grid,
            ground.grass[i],
            delta,
            heightGrid,
            road.shoulderWidth + fit.grassClear,
            fit.grassFade,
            fit.benchMargin + fit.maxReach,
            base.grass[i]
          );
          base.grass[i].record(ground.grass[i], r.tiles);
          grass[i] = r.density;
          grassChanged += r.changed;
        });
      }
      let splat = ground.splat;
      if (earthworks && heights.changed.size > 0 && ground.splat) {
        const grid = mapGrid(terrain, sizes.splatW, sizes.splatH);
        const r = fitSplat(
          ground.splat,
          grid,
          sizes.splatPages,
          delta,
          heightGrid,
          [minX, minZ, maxX, maxZ],
          fit,
          base.splat[0]
        );
        base.splat.forEach((store, page) =>
          store.record(
            new Uint8Array(
              ground.splat!.buffer,
              page * sizes.splatW * sizes.splatH * 4,
              sizes.splatW * sizes.splatH * 4
            ),
            r.tiles
          )
        );
        splat = r.splat as Uint8Array<ArrayBuffer>;
      }
      let removeFoliage: Nullable<() => number> = null;
      if (fit.clearFoliage && foliage.length > 0) {
        const radiusBeyond = road.shoulderWidth + fit.foliageMargin;
        removeFoliage = () => {
          let removed = 0;
          for (const f of foliage) {
            const ox = f.worldMatrix.m03;
            const oz = f.worldMatrix.m23;
            for (let k = 0; k < line.count; k++) {
              removed += f.removeInstancesInCircle(
                line.x[k] - ox,
                line.z[k] - oz,
                line.half[k] + radiusBeyond
              );
            }
          }
          return removed;
        };
      }
      return {
        texels,
        splat,
        grass,
        removeFoliage,
        result: {
          texels_changed: heights.changed.size,
          max_cut: round(heights.maxCut),
          max_fill: round(heights.maxFill),
          cut_volume_m3: round(heights.cutVolume, 1),
          fill_volume_m3: round(heights.fillVolume, 1),
          grass_texels_changed: grassChanged,
          bounds:
            heights.changed.size > 0 ? [round(minX, 1), round(minZ, 1), round(maxX, 1), round(maxZ, 1)] : null
        }
      };
    }
  });
}
