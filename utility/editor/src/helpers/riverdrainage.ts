/**
 * Drainage tools of the editor MCP bridge and the river edit tool: the depressions of a terrain and
 * the levels they spill at, and courses traced down the drainage from a source or along a sketch.
 */
import type { Nullable } from '@zephyr3d/base';
import { Quaternion, Vector3, randomUUID } from '@zephyr3d/base';
import { River, RiverControlPoint, Water } from '@zephyr3d/scene';
import type { ClipmapTerrain, RiverSpline, RoadProjection, SceneNode } from '@zephyr3d/scene';
import type { SceneController } from '../controllers/scenecontroller';
import { findMcpNode, mcpNodeId } from './mcpnodeid';
import { courseLine, findRiver } from './riverterrain';
import { captureRiverState, commitRiverState, describeRiver } from './mcpriver';
import type { RiverCommandRunner, RiverState } from './mcpriver';
import { groundHeights, rasterizeCenterLine, round, sampleField } from './terrainfit';
import type { MapGrid } from './terrainfit';
import {
  cellAt,
  cellCenter,
  computeDrainage,
  findDepressions,
  sketchPath,
  smoothPath,
  traceDescent
} from './drainage';
import type { TraceEnd } from './drainage';

/** Cells averaged over each side when smoothing a traced path */
const SMOOTH_WINDOW = 3;

function finite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function xzPair(v: unknown, label: string): [number, number] {
  if (!Array.isArray(v) || v.length !== 2 || !v.every(finite)) {
    throw new Error(`${label} must be a world position [x, z]`);
  }
  return [v[0], v[1]];
}

/**
 * Cells under standing water: below the level of a level Water that covers them, rivers aside.
 * Water leaves the terrain there.
 */
function standingWater(scene: SceneNode, grid: MapGrid, height: Float32Array) {
  const waters: Water[] = [];
  const walk = (node: SceneNode) => {
    if (node instanceof Water && !(node instanceof River) && !node.slopedSurface && !node.hidden) {
      waters.push(node);
    }
    for (const child of node.children) {
      if (!child.sealed) {
        walk(child);
      }
    }
  };
  walk(scene);
  if (waters.length === 0) {
    return { mask: null, waters: 0 };
  }
  const mask = new Uint8Array(height.length);
  for (const water of waters) {
    const level = water.worldMatrix.m13;
    const infinite = water.infinite;
    for (let i = 0; i < height.length; i++) {
      if (!mask[i] && height[i] < level) {
        const [x, z] = cellCenter(grid, i);
        if (infinite || water.containsXZ(x, z)) {
          mask[i] = 1;
        }
      }
    }
  }
  return { mask, waters: waters.length };
}

/**
 * The drainage of a terrain
 * @param terrainBase - Ground kept by a river or road fitted into the terrain, put back before;
 *   null for the terrain as it is
 */
export async function terrainDrainage(terrain: ClipmapTerrain, terrainBase: Nullable<ArrayBuffer>) {
  const { grid, world } = await groundHeights(terrain, terrainBase);
  const water = standingWater(terrain.scene!.rootNode, grid, world);
  return { drainage: computeDrainage(world, grid, water.mask), waters: water.waters };
}

function findTerrain(controller: Nullable<SceneController>, id: unknown) {
  const scene = controller?.model?.scene ?? null;
  if (!scene) {
    return { terrain: null, err: 'No scene is currently opened' };
  }
  const nodeId = typeof id === 'string' ? id.trim() : '';
  const node = nodeId ? findMcpNode(scene, nodeId) : null;
  if (!node?.isClipmapTerrain()) {
    return { terrain: null, err: 'Pass `terrain_id`, the persistent id of a ClipmapTerrain' };
  }
  return { terrain: node, err: null };
}

/** MCP terrain_find_depressions */
export async function findTerrainDepressions(controller: Nullable<SceneController>, params: any) {
  const { terrain, err } = findTerrain(controller, params.terrain_id);
  if (!terrain) {
    return { depressions: null, err };
  }
  const minDepth = params.min_depth ?? 0.1;
  const minArea = params.min_area ?? 20;
  const maxResults = params.max_results ?? 20;
  if (!finite(minDepth) || minDepth < 0 || !finite(minArea) || minArea < 0 || !Number.isInteger(maxResults)) {
    return {
      depressions: null,
      err: '`min_depth` and `min_area` must be numbers >= 0, `max_results` an integer'
    };
  }
  let base: Nullable<ArrayBuffer> = null;
  if (params.river_id !== undefined) {
    const r = findRiver(controller, params.river_id);
    if (!r.river) {
      return { depressions: null, err: r.err };
    }
    base = r.river.terrainBase;
  }
  const t0 = performance.now();
  const { drainage, waters } = await terrainDrainage(terrain, base);
  const all = findDepressions(drainage, minDepth, minArea);
  const ms = performance.now() - t0;
  const point = (cell: number, y: number) => {
    const [x, z] = cellCenter(drainage.grid, cell);
    return [round(x, 1), round(y, 3), round(z, 1)];
  };
  return {
    depressions: all.slice(0, Math.max(0, maxResults)).map((d) => ({
      lowest: point(d.lowest, drainage.height[d.lowest]),
      spill_level: round(d.spillLevel, 3),
      max_depth: round(d.maxDepth, 3),
      area_m2: round(d.area, 1),
      volume_m3: round(d.volume, 1),
      bounds: d.bounds.map((v) => round(v, 1)),
      pour_point: point(d.pour, drainage.height[d.pour])
    })),
    total: all.length,
    // Where water leaves the terrain besides its edges
    standing_water_bodies: waters,
    ms: Math.round(ms),
    err: null
  };
}

/**
 * Cells within the width of the courses of a river, each the index of its course plus one, so a
 * traced path can stop where it reaches one
 */
function courseMask(river: River, grid: MapGrid) {
  const mask = new Int32Array(grid.w * grid.h);
  const courses = river.courses;
  courses.forEach((course, i) => {
    const line = course.numPoints >= 2 ? courseLine(course, { bedScale: 1, minDepth: 0 }) : null;
    if (line) {
      rasterizeCenterLine(
        line,
        grid,
        line.maxHalf,
        (index, k, t, distance) => {
          if (distance <= line.half[k] + (line.half[k + 1] - line.half[k]) * t) {
            mask[index] = i + 1;
          }
        },
        true
      );
    }
  });
  return { mask, courses };
}

/**
 * MCP river_trace: a new course of a river, down the drainage from a source or along a sketch, see
 * {@link traceRiverOf}
 */
export async function traceRiver(controller: Nullable<SceneController>, params: any) {
  const { river, err } = findRiver(controller, params.node_id);
  if (!river || !controller) {
    return { course_id: null, err };
  }
  return traceRiverOf(river, params, (command) => controller.view.cmdManager.execute(command));
}

/**
 * Adds a course to a river where water would run: down the drainage of the ground from a source
 * (params.source, [x, z]), or the cheapest way along a sketch (params.sketch, [[x, z], ...]),
 * which keeps near the sketch and avoids climbing. The ground is that before the river was fitted
 * into the terrain. The path ends where it reaches a course of the river, which it then flows into,
 * at the edge of the terrain or standing water, or after max_length. Its points lie at the ground
 * plus y_offset; fit the profile afterwards. Undoable.
 */
export async function traceRiverOf(river: River, params: any, run: RiverCommandRunner) {
  const terrain = river.terrain;
  if (!terrain) {
    return { course_id: null, err: 'The river is not on a terrain (a ClipmapTerrain ancestor)' };
  }
  const source = params.source !== undefined ? xzPair(params.source, '`source`') : null;
  let sketch: Nullable<[number, number][]> = null;
  if (params.sketch !== undefined) {
    if (!Array.isArray(params.sketch) || params.sketch.length < 2) {
      throw new Error('`sketch` must be at least 2 world positions [x, z], from the source');
    }
    sketch = params.sketch.map((p: unknown, i: number) => xzPair(p, `sketch[${i}]`));
  }
  if (!source === !sketch) {
    return { course_id: null, err: 'Pass either `source` or `sketch`' };
  }
  const num = (key: string, def: number, min: number) => {
    const v = params[key] ?? def;
    if (!finite(v) || v < min) {
      throw new Error(`\`${key}\` must be a number >= ${min}`);
    }
    return v;
  };
  const tolerance = num('simplify', 1.5, 0);
  const maxSpacing = num('max_point_spacing', 20, 2);
  const maxLength = num('max_length', 5000, 1);
  const corridor = num('corridor', 30, 1);
  const maxClimb = num('max_climb', 1, 0);
  const yOffset = params.y_offset ?? -0.3;
  const sourceFlow = num('source_flow', 0.5, 0.001);
  const join = params.join ?? true;
  if (!finite(yOffset) || typeof join !== 'boolean') {
    throw new Error('`y_offset` must be a number and `join` true or false');
  }
  const { grid, world: height } = await groundHeights(terrain, river.terrainBase);
  const water = standingWater(terrain.scene!.rootNode, grid, height);
  const { mask, courses } = join ? courseMask(river, grid) : { mask: null, courses: [] };
  const stop = (cell: number) => !!mask && mask[cell] > 0;
  let traced: Nullable<{ cells: number[]; end: TraceEnd }>;
  if (source) {
    const start = cellAt(grid, source[0], source[1]);
    if (start < 0) {
      return { course_id: null, err: 'The source is off the terrain' };
    }
    if (stop(start)) {
      return { course_id: null, err: 'The source is on a course of the river already' };
    }
    traced = traceDescent(
      height,
      grid,
      water.mask,
      start,
      stop,
      Math.ceil(maxLength / Math.min(grid.dx, grid.dz)),
      maxClimb
    );
  } else {
    traced = sketchPath(height, grid, sketch!, corridor, 4, 20, stop);
    if (!traced) {
      return {
        course_id: null,
        err: 'No path along the sketch: it leaves the terrain, or the corridor is too narrow'
      };
    }
  }
  const path = traced.cells.map((c) => cellCenter(grid, c));
  // Where it reaches a course, it ends on that course's center line
  let outlet: Nullable<RiverSpline> = null;
  if (traced.end === 'stop') {
    outlet = courses[mask![traced.cells[traced.cells.length - 1]] - 1] ?? null;
    if (outlet) {
      const at = onCenterLine(outlet, path[path.length - 1]);
      if (at) {
        path[path.length - 1] = at;
      }
    }
  }
  if (path.length < 2) {
    return { course_id: null, err: 'The path is too short: the source drains away at once' };
  }
  const points = smoothPath(path, SMOOTH_WINDOW, tolerance, maxSpacing);
  if (outlet) {
    // The averaged end, put back on the outlet
    points[points.length - 1] = path[path.length - 1];
  }
  let length = 0;
  for (let i = 1; i < path.length; i++) {
    length += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
  }
  const world = points.map(([x, z]) => [x, sampleField(height, grid, x, z) + yOffset, z] as const);
  const report = {
    ends_at:
      traced.end === 'stop'
        ? 'course'
        : traced.end === 'outlet'
          ? sketch
            ? 'sketch_end'
            : 'outlet'
          : traced.end === 'depression'
            ? 'depression'
            : 'max_length',
    outlet_id: outlet ? mcpNodeId(outlet) : null,
    length: round(length, 1),
    points: world.map((p) => p.map((v) => round(v, 2)))
  };
  if (params.dry_run) {
    return { course_id: null, ...report, err: null };
  }
  const before = captureRiverState(river);
  const toLocal = river.invWorldMatrix;
  const id = randomUUID();
  const name =
    typeof params.name === 'string' && params.name.trim()
      ? params.name.trim()
      : `Course ${before.courses.length + 1}`;
  const after: RiverState = {
    ...before,
    courses: [
      ...before.courses,
      {
        id,
        name,
        position: new Vector3(),
        rotation: new Quaternion(),
        scale: new Vector3(1, 1, 1),
        points: world.map(
          ([x, y, z]) =>
            new RiverControlPoint(toLocal.transformPointAffine(new Vector3(x, y, z), new Vector3()))
        ),
        sourceFlow,
        outletId: outlet?.persistentId ?? ''
      }
    ]
  };
  const updated = await commitRiverState(
    run,
    river,
    before,
    after,
    sketch ? 'Lay river course' : 'Trace river course'
  );
  return { course_id: id, ...report, info: describeRiver(updated), err: null };
}

/** The point of a course's center line nearest to a world XZ position */
function onCenterLine(course: RiverSpline, p: [number, number]): Nullable<[number, number]> {
  const local = course.invWorldMatrix.transformPointAffine(new Vector3(p[0], 0, p[1]), new Vector3());
  const projection: RoadProjection = { s: 0, lateral: 0, distance: 0, position: new Vector3() };
  if (!course.curve.project(local.x, local.z, projection)) {
    return null;
  }
  const w = course.worldMatrix.transformPointAffine(projection.position, new Vector3());
  return [w.x, w.z];
}
