/**
 * Fitting a terrain to a River, as a river runs through it: a channel under each course, its bed
 * a parabola across the width as deep as the flow, banks rising from the waterline at a set slope
 * up to the natural ground and, where the ground lies lower, levees holding the water in. All the
 * courses of the river are fitted at once, so they meet at the junctions. Grass and foliage are
 * cleared along the water, and the bed and the banks can be painted.
 *
 * The ground as it was before is kept with the river (River.terrainBase), see terrainfit.ts.
 */
import type { Nullable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import { River, createRoadFrame } from '@zephyr3d/scene';
import type { RiverSpline, SceneNode } from '@zephyr3d/scene';
import type { SceneController } from '../controllers/scenecontroller';
import { findMcpNode } from './mcpnodeid';
import type { TileStore } from './roadbase';
import {
  blendSplatLayer,
  edgeField,
  fitGrass,
  halfStep,
  mapGrid,
  rasterizeCenterLine,
  round,
  runTerrainFit,
  slopeReach,
  slopeRise,
  smoothMax,
  smoothMin,
  smoothstep
} from './terrainfit';
import type { HeightFit, LinePath, MapGrid, TerrainCommandRunner } from './terrainfit';

/** Settings of a terrain fitting, in meters unless noted */
export interface RiverFitParams {
  /** How far the banks stand above the water: the crest of the levees */
  bankHeight: number;
  /** Depth of the deepest point of the bed over the mean depth of the flow; 1.5 for a parabola */
  bedScale: number;
  /** Least depth of the deepest point of the bed */
  minDepth: number;
  /** Slope of the banks from the waterline, horizontal per vertical */
  bankSlope: number;
  /** Horizontal length over which a bank eases in from the waterline */
  toeRounding: number;
  /** Raise levees where the ground beside the water is lower than the bank height */
  levees: boolean;
  /** Width of the flat crest of a levee */
  leveeCrest: number;
  /** Slope of the outer side of a levee, horizontal per vertical */
  leveeSlope: number;
  /** How far beyond the water the banks and levees may reach */
  maxReach: number;
  /** Horizontal length over which a bank or levee eases into the natural ground */
  crestRounding: number;
  /** Clear grass along the water */
  clearGrass: boolean;
  /** Grass cleared this far beyond the waterline */
  grassClear: number;
  /** Then grows back over this distance */
  grassFade: number;
  /** Remove foliage instances along the water */
  clearFoliage: boolean;
  /** Foliage removed this far beyond the waterline */
  foliageMargin: number;
  /** Detail layer painted over the bed, null for none */
  bedLayer: Nullable<number>;
  /** Detail layer painted along the banks, null for none */
  bankLayer: Nullable<number>;
  /** Width of the painted bank beyond the waterline */
  bankPaint: number;
}

const DEFAULT_PARAMS: RiverFitParams = {
  bankHeight: 0.3,
  bedScale: 1.5,
  minDepth: 0.2,
  bankSlope: 1.5,
  toeRounding: 0.3,
  levees: true,
  leveeCrest: 1,
  leveeSlope: 2,
  maxReach: 15,
  crestRounding: 1,
  clearGrass: true,
  grassClear: 0.3,
  grassFade: 1,
  clearFoliage: true,
  foliageMargin: 1,
  bedLayer: null,
  bankLayer: null,
  bankPaint: 1
};

/** Distance over which a painted layer fades out at its edge */
const PAINT_FADE = 0.5;

// ---------------------------------------------------------------------------------------------
// The fitting

/** A course's center line in world space, a vertex per meter with the water there */
interface CourseLine extends LinePath {
  /** Water level */
  y: Float64Array;
  /** Depth of the deepest point of the bed below the water */
  bed: Float64Array;
}

/** The center line of a course, null for a course without segments */
export function courseLine(course: RiverSpline, params: Pick<RiverFitParams, 'bedScale' | 'minDepth'>) {
  const curve = course.curve;
  if (curve.numSegments === 0 || !(curve.length > 1e-3)) {
    return null;
  }
  const state = course.state;
  const rows = Math.max(1, Math.ceil(curve.length));
  const count = rows + 1;
  const line: CourseLine = {
    count,
    x: new Float64Array(count),
    y: new Float64Array(count),
    z: new Float64Array(count),
    half: new Float64Array(count),
    bed: new Float64Array(count),
    maxHalf: 0,
    closed: false
  };
  const m = course.worldMatrix;
  const frame = createRoadFrame();
  const p = new Vector3();
  for (let k = 0; k < count; k++) {
    const s = (curve.length * k) / rows;
    curve.sample(s, frame);
    p.setXYZ(frame.position.x, state.sample(state.level, s), frame.position.z);
    m.transformPointAffine(p, p);
    line.x[k] = p.x;
    line.y[k] = p.y;
    line.z[k] = p.z;
    line.half[k] = state.sample(state.width, s) * 0.5;
    line.bed[k] = Math.max(params.bedScale * state.sample(state.depth, s), params.minDepth);
    line.maxHalf = Math.max(line.maxHalf, line.half[k]);
  }
  return line;
}

/**
 * Heights of the channels and the banks. Within the width of a course, the bed: a parabola across
 * it below the water, the deepest of the courses there winning. Beyond, the natural height clamped
 * between the bank rising from the waterline and, with levees, the levee falling from its crest;
 * the constraints of all the courses near a texel combine, or the nearest settles it when they
 * cannot all hold.
 */
function fitHeights(
  lines: readonly CourseLine[],
  grid: MapGrid,
  ground: Float32Array,
  precision: (y: number) => number,
  params: RiverFitParams,
  store: TileStore<Float32Array>
): HeightFit {
  const n = grid.w * grid.h;
  const channel = new Float32Array(n).fill(NaN);
  const lower = new Float32Array(n).fill(-Infinity);
  const upper = new Float32Array(n).fill(Infinity);
  const nearD = new Float32Array(n).fill(Infinity);
  const nearLo = new Float32Array(n);
  const nearHi = new Float32Array(n);
  const seen = new Uint8Array(n);
  const touched: number[] = [];
  for (const line of lines) {
    rasterizeCenterLine(
      line,
      grid,
      line.maxHalf + params.maxReach,
      (index, k, t, distance) => {
        const half = line.half[k] + (line.half[k + 1] - line.half[k]) * t;
        const level = line.y[k] + (line.y[k + 1] - line.y[k]) * t;
        const bed = line.bed[k] + (line.bed[k + 1] - line.bed[k]) * t;
        // Under the water by a step of the height map at least, so the bed shows no water gaps
        const floor = 2 * precision(level);
        if (!seen[index]) {
          seen[index] = 1;
          touched.push(index);
        }
        if (distance <= half) {
          const r = half > 0 ? distance / half : 1;
          const y = level - Math.max(bed * (1 - r * r), floor);
          if (!(channel[index] <= y)) {
            channel[index] = y;
          }
          return;
        }
        const e = distance - half;
        const toe = level - floor;
        const hi = toe + slopeRise(e, params.bankSlope, params.toeRounding);
        let lo = -Infinity;
        if (params.levees) {
          // Up the bank to the crest, along it, then down the outer side
          const crest = level + params.bankHeight;
          const reach = slopeReach(crest - toe, params.bankSlope, params.toeRounding) + params.leveeCrest;
          lo = Math.min(
            hi,
            crest - slopeRise(Math.max(0, e - reach), params.leveeSlope, params.crestRounding)
          );
        }
        lower[index] = Math.max(lower[index], lo);
        upper[index] = Math.min(upper[index], hi);
        if (distance < nearD[index]) {
          nearD[index] = distance;
          nearLo[index] = lo;
          nearHi[index] = hi;
        }
      },
      true
    );
  }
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
    if (!Number.isNaN(channel[index])) {
      h = channel[index];
    } else if (lower[index] <= upper[index]) {
      // Rounded where a bank or levee meets the natural ground, as for a road
      h = h0;
      if (lower[index] > -Infinity) {
        h = smoothMax(h, lower[index], params.crestRounding / params.leveeSlope);
      }
      if (upper[index] < Infinity) {
        h = smoothMin(h, upper[index], params.crestRounding / params.bankSlope);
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

/** Paints the bed layer under the water and the bank layer along it */
function fitSplat(
  lines: readonly CourseLine[],
  splat: Uint8Array,
  grid: MapGrid,
  pages: number,
  params: RiverFitParams,
  store: TileStore<Uint8Array>
) {
  const out = splat.slice();
  const tiles = new Set<number>();
  const plane = grid.w * grid.h * 4;
  const layers = pages * 4;
  const weights = new Float64Array(layers);
  const beyond = (params.bankLayer !== null ? params.bankPaint : 0) + PAINT_FADE;
  const { edge, touched } = edgeField(lines, grid, beyond, true);
  for (const index of touched) {
    const e = edge[index];
    const texel = index * 4;
    let painted = false;
    if (params.bankLayer !== null) {
      const w = 1 - smoothstep((e - params.bankPaint) / PAINT_FADE);
      if (w > 1 / 255) {
        painted = blendSplatLayer(out, out, plane, layers, texel, params.bankLayer, w, weights) || painted;
      }
    }
    if (params.bedLayer !== null) {
      const w = 1 - smoothstep(e / PAINT_FADE + 0.5);
      if (w > 1 / 255) {
        painted = blendSplatLayer(out, out, plane, layers, texel, params.bedLayer, w, weights) || painted;
      }
    }
    if (painted) {
      tiles.add(store.tileOf(index % grid.w, Math.floor(index / grid.w)));
    }
  }
  return { splat: out, tiles };
}

// ---------------------------------------------------------------------------------------------
// The command

function parseParams(params: any): RiverFitParams {
  const out: RiverFitParams = { ...DEFAULT_PARAMS };
  const set = (field: keyof RiverFitParams, v: unknown) => {
    (out as unknown as Record<string, unknown>)[field] = v;
  };
  const num = (key: string, field: keyof RiverFitParams, min: number, exclusive = false) => {
    const v = params[key];
    if (v === undefined) {
      return;
    }
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || (exclusive && v === min)) {
      throw new Error(`\`${key}\` must be a number ${exclusive ? '>' : '>='} ${min}`);
    }
    set(field, v);
  };
  const bool = (key: string, field: keyof RiverFitParams) => {
    const v = params[key];
    if (v === undefined) {
      return;
    }
    if (typeof v !== 'boolean') {
      throw new Error(`\`${key}\` must be true or false`);
    }
    set(field, v);
  };
  const layer = (key: string, field: keyof RiverFitParams) => {
    const v = params[key];
    if (v === undefined || v === null) {
      return;
    }
    if (!Number.isInteger(v) || v < 0) {
      throw new Error(`\`${key}\` must be a detail layer index, or null for none`);
    }
    set(field, v);
  };
  num('bank_height', 'bankHeight', 0);
  num('bed_scale', 'bedScale', 0);
  num('min_depth', 'minDepth', 0);
  num('bank_slope', 'bankSlope', 0, true);
  num('toe_rounding', 'toeRounding', 0);
  bool('levees', 'levees');
  num('levee_crest', 'leveeCrest', 0);
  num('levee_slope', 'leveeSlope', 0, true);
  num('max_reach', 'maxReach', 0);
  num('crest_rounding', 'crestRounding', 0);
  bool('clear_grass', 'clearGrass');
  num('grass_clear', 'grassClear', 0);
  num('grass_fade', 'grassFade', 0);
  bool('clear_foliage', 'clearFoliage');
  num('foliage_margin', 'foliageMargin', 0);
  layer('bed_layer', 'bedLayer');
  layer('bank_layer', 'bankLayer');
  num('bank_paint', 'bankPaint', 0);
  return out;
}

/** The River with the persistent id, or the river of the RiverSpline with it */
export function findRiver(controller: Nullable<SceneController>, id: unknown) {
  const scene = controller?.model?.scene ?? null;
  if (!scene) {
    return { river: null, err: 'No scene is currently opened' };
  }
  const nodeId = typeof id === 'string' ? id.trim() : '';
  if (!nodeId) {
    return { river: null, err: 'Pass `node_id`, the persistent id of a River node or one of its courses' };
  }
  const node = findMcpNode(scene, nodeId);
  if (!node) {
    return { river: null, err: `Node not found in current scene: ${nodeId}` };
  }
  const river = node instanceof River ? node : node.parent instanceof River ? node.parent : null;
  if (!river) {
    return { river: null, err: `Node ${nodeId} is not a River nor a course of one` };
  }
  return { river, err: null };
}

/** MCP river_apply_terrain: {@link fitTerrainToRiver} on the river with the persistent id node_id */
export async function applyRiverTerrain(controller: Nullable<SceneController>, params: any) {
  const { river, err } = findRiver(controller, params.node_id);
  if (!river || !controller) {
    return { result: null, err };
  }
  return fitTerrainToRiver(river, params, (command) => controller.view.cmdManager.execute(command));
}

/**
 * Fits the terrain to a river ('apply'), puts the ground kept with it back ('restore'), or drops
 * what is kept so the current terrain becomes the ground ('commit'), as one undoable command.
 * @param params - The settings as river_apply_terrain takes them (snake case), all optional
 */
export async function fitTerrainToRiver(river: River, params: any, run: TerrainCommandRunner) {
  const terrain = river.terrain;
  if (!terrain?.heightMap || !terrain.material) {
    return { result: null, err: 'The river is not on a terrain (a ClipmapTerrain ancestor)' };
  }
  const action = params.action ?? 'apply';
  if (action !== 'apply' && action !== 'restore' && action !== 'commit') {
    return { result: null, err: "`action` must be 'apply', 'restore' or 'commit'" };
  }
  const fit = parseParams(params);
  const numDetail = terrain.material.numDetailMaps;
  for (const l of [fit.bedLayer, fit.bankLayer]) {
    if (l !== null && l >= numDetail) {
      return { result: null, err: `The terrain has ${numDetail} detail layers; layer ${l} does not exist` };
    }
  }
  const paints = fit.bedLayer !== null || fit.bankLayer !== null;
  return runTerrainFit({
    owner: river,
    isOwner: (node: Nullable<SceneNode>): node is River => node instanceof River,
    label: 'river',
    terrain,
    action,
    paintsSplat: paints,
    desc: {
      apply: 'Fit terrain to river',
      restore: 'Restore terrain under river',
      commit: 'Commit river terrain base'
    },
    run,
    shape: ({ sizes, base, ground, heightGrid, groundWorld, scaleY, baseY, grassLayers, foliage }) => {
      const lines: CourseLine[] = [];
      for (const course of river.courses) {
        const line = course.numPoints >= 2 ? courseLine(course, fit) : null;
        if (line) {
          lines.push(line);
        }
      }
      if (lines.length === 0) {
        return 'The river has no course with at least 2 points';
      }
      const heights = fitHeights(
        lines,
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
            lines,
            grid,
            ground.grass[i],
            delta,
            heightGrid,
            fit.grassClear,
            fit.grassFade,
            fit.maxReach,
            base.grass[i],
            true
          );
          base.grass[i].record(ground.grass[i], r.tiles);
          grass[i] = r.density;
          grassChanged += r.changed;
        });
      }
      let splat = ground.splat;
      if (paints && ground.splat) {
        const grid = mapGrid(terrain, sizes.splatW, sizes.splatH);
        const r = fitSplat(lines, ground.splat, grid, sizes.splatPages, fit, base.splat[0]);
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
        removeFoliage = () => {
          let removed = 0;
          for (const f of foliage) {
            const ox = f.worldMatrix.m03;
            const oz = f.worldMatrix.m23;
            for (const line of lines) {
              for (let k = 0; k < line.count; k++) {
                removed += f.removeInstancesInCircle(
                  line.x[k] - ox,
                  line.z[k] - oz,
                  line.half[k] + fit.foliageMargin
                );
              }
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
          courses: lines.length,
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
