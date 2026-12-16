/**
 * River tools of the editor MCP bridge: creating a River with its courses on a terrain, changing
 * them, fitting the water level to the ground, and describing the flow along them.
 */
import type { Nullable } from '@zephyr3d/base';
import { Quaternion, Vector3, randomUUID } from '@zephyr3d/base';
import type { ClipmapTerrain, RoadProjection, Scene, SceneNode } from '@zephyr3d/scene';
import {
  River,
  RiverControlPoint,
  RiverProfile,
  RiverSpline,
  createRoadFrame,
  fitRiverProfile
} from '@zephyr3d/scene';
import type { SceneController } from '../controllers/scenecontroller';
import { CustomCommand } from '../commands/scenecommands';
import type { Command } from '../core/command';
import { eventBus } from '../core/eventbus';
import { ensureNodeDefaultName } from './defaultnodename';
import { summarizeTerrainBase } from './roadbase';
import { findMcpNode, mcpNodeId } from './mcpnodeid';
import { findRiver } from './riverterrain';
import { groundHeights, round, sampleField } from './terrainfit';

const MAX_POINTS = 2000;
const MAX_COURSES = 64;
/** Weight pinning the end of a tributary to the level where it joins */
const PIN_WEIGHT = 1e6;

/** Runs an undoable command, as the command manager of the scene view does */
export type RiverCommandRunner = (command: Command<void>) => Promise<unknown>;

// ---------------------------------------------------------------------------------------------
// State

/** Everything about a course a tool can change */
interface CourseState {
  id: string;
  name: string;
  position: Vector3;
  rotation: Quaternion;
  scale: Vector3;
  points: RiverControlPoint[];
  sourceFlow: number;
  outletId: string;
}

/** Everything about a river a tool can change */
export interface RiverState {
  name: string;
  widthCoefficient: number;
  roughness: number;
  maxSlope: number;
  meshSpacing: number;
  bankOverlap: number;
  courses: CourseState[];
}

function captureCourse(course: RiverSpline): CourseState {
  const points: RiverControlPoint[] = [];
  for (let i = 0; i < course.numPoints; i++) {
    points.push(course.getPoint(i)!.clone());
  }
  return {
    id: course.persistentId,
    name: course.name,
    position: new Vector3(course.position),
    rotation: new Quaternion(course.rotation),
    scale: new Vector3(course.scale),
    points,
    sourceFlow: course.sourceFlow,
    outletId: course.outletId
  };
}

export function captureRiverState(river: River): RiverState {
  return {
    name: river.name,
    widthCoefficient: river.widthCoefficient,
    roughness: river.roughness,
    maxSlope: river.maxSlope,
    meshSpacing: river.meshSpacing,
    bankOverlap: river.bankOverlap,
    courses: river.courses.map(captureCourse)
  };
}

/** Puts a river in a state, taking away the courses not in it and adding back those missing */
export function restoreRiverState(river: River, state: RiverState) {
  river.name = state.name;
  river.widthCoefficient = state.widthCoefficient;
  river.roughness = state.roughness;
  river.maxSlope = state.maxSlope;
  river.meshSpacing = state.meshSpacing;
  river.bankOverlap = state.bankOverlap;
  const keep = new Set(state.courses.map((c) => c.id));
  for (const course of river.courses) {
    if (!keep.has(course.persistentId)) {
      course.remove();
    }
  }
  for (const cs of state.courses) {
    let course = river.courses.find((c) => c.persistentId === cs.id);
    if (!course) {
      course = new RiverSpline(river.scene!);
      course.parent = river;
      course.persistentId = cs.id;
    }
    course.name = cs.name;
    course.position = cs.position;
    course.rotation = cs.rotation;
    course.scale = cs.scale;
    course.setPoints(cs.points.map((p) => p.clone()));
    course.sourceFlow = cs.sourceFlow;
    course.outletId = cs.outletId;
  }
}

function notifyChanged() {
  eventBus.dispatchEvent('scene_changed');
  eventBus.dispatchEvent('refresh_properties');
}

/** Changes a river from one state to another as an undoable command; returns the river */
export async function commitRiverState(
  run: RiverCommandRunner,
  river: River,
  before: RiverState,
  after: RiverState,
  desc: string
) {
  const id = mcpNodeId(river);
  const scene = river.scene!;
  const getTarget = () => {
    const node = findMcpNode(scene, id);
    if (!(node instanceof River)) {
      throw new Error('The river no longer exists');
    }
    return node;
  };
  await run(
    new CustomCommand(
      () => {
        restoreRiverState(getTarget(), after);
        notifyChanged();
      },
      () => {
        restoreRiverState(getTarget(), before);
        notifyChanged();
      }
    ).setDesc(desc)
  );
  return getTarget();
}

// ---------------------------------------------------------------------------------------------
// Input

function finite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/** A point as the tools take it: [x, z], [x, y, z], or { position, width?, depth?, speed? } */
type PointInput = {
  x: number;
  y: Nullable<number>;
  z: number;
  width: Nullable<number>;
  depth: Nullable<number>;
  speed: Nullable<number>;
};

function parsePoint(value: unknown, label: string): PointInput {
  let pos: unknown = value;
  const extra: Record<'width' | 'depth' | 'speed', Nullable<number>> = {
    width: null,
    depth: null,
    speed: null
  };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    pos = v.position;
    for (const key of ['width', 'depth', 'speed'] as const) {
      if (v[key] !== undefined) {
        if (!finite(v[key]) || (v[key] as number) < 0) {
          throw new Error(`${label}.${key} must be a number >= 0, 0 for that of the flow`);
        }
        extra[key] = v[key] as number;
      }
    }
  }
  if (!Array.isArray(pos) || (pos.length !== 2 && pos.length !== 3) || !pos.every(finite)) {
    throw new Error(
      `${label} must be [x, z], [x, y, z] or { position, width?, depth?, speed? } in world space`
    );
  }
  return pos.length === 2
    ? { x: pos[0], y: null, z: pos[1], ...extra }
    : { x: pos[0], y: pos[1], z: pos[2], ...extra };
}

function parseOptions(params: any) {
  const yMode = params.y_mode ?? 'terrain';
  if (yMode !== 'terrain' && yMode !== 'given') {
    throw new Error("`y_mode` must be 'terrain' or 'given'");
  }
  const yOffset = params.y_offset ?? -0.3;
  if (!finite(yOffset)) {
    throw new Error('`y_offset` must be a number');
  }
  return { yMode, yOffset };
}

/** World water level of a point: the terrain's plus the offset, or the given one */
function resolveHeight(
  p: PointInput,
  terrain: Nullable<ClipmapTerrain>,
  yMode: string,
  yOffset: number,
  label: string
) {
  if (yMode === 'given') {
    if (p.y === null) {
      throw new Error(`${label} needs a height: pass [x, y, z] with y_mode 'given'`);
    }
    return p.y;
  }
  const h = terrain?.getHeightAt(p.x, p.z) ?? null;
  if (h === null) {
    throw new Error(`${label} (${p.x}, ${p.z}) is off the terrain; pass [x, y, z] with y_mode 'given'`);
  }
  return h + yOffset;
}

/** World to course space */
type ToLocal = (x: number, y: number, z: number) => Vector3;

function toLocalOf(node: SceneNode): ToLocal {
  const inv = node.invWorldMatrix;
  return (x, y, z) => inv.transformPointAffine(new Vector3(x, y, z), new Vector3());
}

function makePoint(p: PointInput, local: Vector3) {
  const point = new RiverControlPoint(local, p.width ?? 0);
  point.depth = p.depth ?? 0;
  point.speed = p.speed ?? 0;
  return point;
}

function buildPoints(toLocal: ToLocal, terrain: Nullable<ClipmapTerrain>, points: unknown, params: any) {
  if (!Array.isArray(points) || points.length > MAX_POINTS) {
    throw new Error(`\`points\` must be an array of at most ${MAX_POINTS} points`);
  }
  const { yMode, yOffset } = parseOptions(params);
  return points.map((value, i) => {
    const label = `points[${i}]`;
    const p = parsePoint(value, label);
    const y = resolveHeight(p, terrain, yMode, yOffset, label);
    return makePoint(p, toLocal(p.x, y, p.z));
  });
}

/** Applies a patch, [{ index, position?, width?, depth?, speed? }], to copies of the points */
function patchPoints(
  points: RiverControlPoint[],
  patch: unknown,
  toLocal: ToLocal,
  terrain: Nullable<ClipmapTerrain>,
  params: any,
  label0: string
) {
  if (!Array.isArray(patch)) {
    throw new Error(`\`${label0}\` must be an array of { index, position?, width?, depth?, speed? }`);
  }
  const { yMode, yOffset } = parseOptions(params);
  const out = points.map((p) => p.clone());
  for (let i = 0; i < patch.length; i++) {
    const item = patch[i];
    const label = `${label0}[${i}]`;
    const index = item?.index;
    if (!Number.isInteger(index) || index < 0 || index >= out.length) {
      throw new Error(`${label}.index must be a point index below ${out.length}`);
    }
    const p = out[index];
    if (item.position !== undefined) {
      const parsed = parsePoint(item.position, `${label}.position`);
      const y = resolveHeight(parsed, terrain, yMode, yOffset, `${label}.position`);
      p.position = toLocal(parsed.x, y, parsed.z);
    }
    for (const key of ['width', 'depth', 'speed'] as const) {
      if (item[key] !== undefined) {
        if (!finite(item[key]) || item[key] < 0) {
          throw new Error(`${label}.${key} must be a number >= 0, 0 for that of the flow`);
        }
        p[key] = item[key];
      }
    }
  }
  return out;
}

/** River settings shared by river_create and river_update, checked before anything changes */
function parseSettings(params: any) {
  const out: Partial<RiverState> = {};
  const num = (key: string, field: keyof RiverState, min: number) => {
    const v = params[key];
    if (v === undefined) {
      return;
    }
    if (!finite(v) || v < min) {
      throw new Error(`\`${key}\` must be a number >= ${min}`);
    }
    (out as Record<string, unknown>)[field] = v;
  };
  num('width_coefficient', 'widthCoefficient', 0.01);
  num('roughness', 'roughness', 0.005);
  num('mesh_spacing', 'meshSpacing', 0.1);
  num('bank_overlap', 'bankOverlap', 0);
  if (params.max_slope_percent !== undefined) {
    const v = params.max_slope_percent;
    if (!finite(v) || v < 0.1 || v > 100) {
      throw new Error('`max_slope_percent` must be a number from 0.1 to 100');
    }
    out.maxSlope = v / 100;
  }
  if (params.name !== undefined) {
    if (typeof params.name !== 'string') {
      throw new Error('`name` must be a string');
    }
    if (params.name.trim()) {
      out.name = params.name.trim();
    }
  }
  return out;
}

function parseFlow(v: unknown, label: string) {
  if (!finite(v) || v < 0.001) {
    throw new Error(`\`${label}\` must be a flow in m³/s >= 0.001`);
  }
  return v;
}

/**
 * New courses, [{ name?, points, source_flow?, outlet? }]; an outlet is the node id of a course of
 * the river or the index of another new course
 */
function buildNewCourses(
  list: unknown,
  label: string,
  toLocal: ToLocal,
  terrain: Nullable<ClipmapTerrain>,
  params: any,
  existing: Set<string>
): CourseState[] {
  if (!Array.isArray(list) || list.length > MAX_COURSES) {
    throw new Error(`\`${label}\` must be an array of at most ${MAX_COURSES} courses`);
  }
  const ids = list.map(() => randomUUID());
  return list.map((item, i) => {
    const l = `${label}[${i}]`;
    if (!item || typeof item !== 'object') {
      throw new Error(`${l} must be { name?, points, source_flow?, outlet? }`);
    }
    let outletId = '';
    if (item.outlet !== undefined && item.outlet !== null && item.outlet !== '') {
      if (Number.isInteger(item.outlet)) {
        if (item.outlet < 0 || item.outlet >= list.length || item.outlet === i) {
          throw new Error(`${l}.outlet must be the index of another course in \`${label}\``);
        }
        outletId = ids[item.outlet];
      } else if (typeof item.outlet === 'string' && existing.has(item.outlet)) {
        outletId = item.outlet;
      } else {
        throw new Error(
          `${l}.outlet must be the node id of a course of the river or an index in \`${label}\``
        );
      }
    }
    return {
      id: ids[i],
      name:
        typeof item.name === 'string' && item.name.trim()
          ? item.name.trim()
          : `Course ${existing.size + i + 1}`,
      position: new Vector3(),
      rotation: new Quaternion(),
      scale: new Vector3(1, 1, 1),
      points: buildPoints(toLocal, terrain, item.points ?? [], params),
      sourceFlow: item.source_flow === undefined ? 0.5 : parseFlow(item.source_flow, `${l}.source_flow`),
      outletId
    };
  });
}

function findTerrainNode(scene: Scene, id: unknown) {
  const nodeId = typeof id === 'string' ? id.trim() : '';
  if (!nodeId) {
    return {
      terrain: null,
      err: 'Pass `terrain_id`, the persistent id of the ClipmapTerrain the river runs on'
    };
  }
  const node = findMcpNode(scene, nodeId);
  if (!node?.isClipmapTerrain()) {
    return { terrain: null, err: `Node ${nodeId} is not a ClipmapTerrain` };
  }
  return { terrain: node, err: null };
}

// ---------------------------------------------------------------------------------------------
// Tools

/** MCP river_create: a River under a terrain with its courses */
export async function createRiver(controller: Nullable<SceneController>, params: any) {
  const scene = controller?.model?.scene ?? null;
  if (!controller || !scene) {
    return { node_id: null, err: 'No scene is currently opened' };
  }
  const { terrain, err } = findTerrainNode(scene, params.terrain_id);
  if (!terrain) {
    return { node_id: null, err };
  }
  await terrain.whenHeightDataReady();
  const settings = parseSettings(params);
  // A new river and its courses sit at the origin of the terrain
  const courses = buildNewCourses(
    params.courses ?? [],
    'courses',
    toLocalOf(terrain),
    terrain,
    params,
    new Set()
  );
  const terrainId = mcpNodeId(terrain);
  let riverId = '';
  await controller.view.cmdManager.execute(
    new CustomCommand(
      () => {
        const parent = findMcpNode(scene, terrainId);
        if (!parent?.isClipmapTerrain()) {
          throw new Error('The terrain no longer exists');
        }
        const river = new River(scene);
        river.parent = parent;
        if (riverId) {
          river.persistentId = riverId;
        } else {
          riverId = river.persistentId;
        }
        ensureNodeDefaultName(river, 'River');
        restoreRiverState(river, { ...captureRiverState(river), ...settings, courses });
        notifyChanged();
      },
      () => {
        findMcpNode(scene, riverId)?.remove();
        notifyChanged();
      }
    ).setDesc('Create river')
  );
  let river = findMcpNode(scene, riverId);
  if (river instanceof River && params.fit_profile) {
    const r = await fitRiverProfileOf(river, params, (c) => controller.view.cmdManager.execute(c));
    if (r.err) {
      return {
        node_id: riverId,
        info: describeRiver(river),
        err: `Created; fitting the profile failed: ${r.err}`
      };
    }
    river = findMcpNode(scene, riverId);
  }
  return {
    node_id: riverId,
    course_ids: courses.map((c) => c.id),
    info: river instanceof River ? describeRiver(river) : null,
    err: null
  };
}

/** MCP river_update: settings of a river, and its courses changed, added or taken away */
export async function updateRiver(controller: Nullable<SceneController>, params: any) {
  const { river, err } = findRiver(controller, params.node_id);
  if (!river || !controller) {
    return { info: null, err };
  }
  const terrain = river.terrain;
  await terrain?.whenHeightDataReady();
  const scene = river.scene!;
  const before = captureRiverState(river);
  const after: RiverState = { ...before, ...parseSettings(params), courses: [...before.courses] };
  const existing = new Set(before.courses.map((c) => c.id));
  const indexOf = (id: unknown, label: string) => {
    const i = after.courses.findIndex((c) => c.id === id);
    if (i < 0) {
      throw new Error(`${label} is not the node id of a course of the river`);
    }
    return i;
  };
  if (params.remove_courses !== undefined) {
    if (!Array.isArray(params.remove_courses)) {
      throw new Error('`remove_courses` must be an array of course node ids');
    }
    params.remove_courses.forEach((id: unknown, i: number) => {
      after.courses.splice(indexOf(id, `remove_courses[${i}]`), 1);
      existing.delete(id as string);
    });
  }
  if (params.courses !== undefined) {
    if (!Array.isArray(params.courses)) {
      throw new Error(
        '`courses` must be an array of { node_id, name?, points?, patch?, source_flow?, outlet? }'
      );
    }
    params.courses.forEach((item: any, i: number) => {
      const label = `courses[${i}]`;
      const k = indexOf(item?.node_id, `${label}.node_id`);
      const course = findMcpNode(scene, after.courses[k].id);
      const toLocal = toLocalOf(course ?? river);
      const cs: CourseState = { ...after.courses[k] };
      if (typeof item.name === 'string' && item.name.trim()) {
        cs.name = item.name.trim();
      }
      if (item.points !== undefined) {
        cs.points = buildPoints(toLocal, terrain, item.points, params);
      }
      if (item.patch !== undefined) {
        cs.points = patchPoints(cs.points, item.patch, toLocal, terrain, params, `${label}.patch`);
      }
      if (item.source_flow !== undefined) {
        cs.sourceFlow = parseFlow(item.source_flow, `${label}.source_flow`);
      }
      if (item.outlet !== undefined) {
        const o = item.outlet ?? '';
        if (o !== '' && (o === cs.id || !existing.has(o))) {
          throw new Error(
            `${label}.outlet must be the node id of another course of the river, or '' for none`
          );
        }
        cs.outletId = o;
      }
      after.courses[k] = cs;
    });
  }
  if (params.add_courses !== undefined) {
    after.courses.push(
      ...buildNewCourses(params.add_courses, 'add_courses', toLocalOf(river), terrain, params, existing)
    );
  }
  const updated = await commitRiverState(
    (c) => controller.view.cmdManager.execute(c),
    river,
    before,
    after,
    'Edit river'
  );
  return { info: describeRiver(updated), err: null };
}

/** MCP river_get_info */
export function getRiverInfo(controller: Nullable<SceneController>, params: any) {
  const { river, err } = findRiver(controller, params.node_id);
  if (!river) {
    return { info: null, err };
  }
  const info = describeRiver(river, params.profile_spacing);
  if (params.flow_at === undefined) {
    return { info, err: null };
  }
  // The current at world points, as floating bodies get it
  if (!Array.isArray(params.flow_at)) {
    return { info: null, err: '`flow_at` must be an array of [x, z] world points' };
  }
  const velocity = new Vector3();
  const flow: unknown[] = [];
  for (let i = 0; i < params.flow_at.length; i++) {
    const p = params.flow_at[i];
    if (!Array.isArray(p) || p.length !== 2 || !p.every(finite)) {
      return { info: null, err: `flow_at[${i}] must be [x, z] in world space` };
    }
    river.getFlowVelocity(p[0], p[1], velocity);
    flow.push({
      position: [p[0], p[1]],
      velocity: [round(velocity.x), round(velocity.z)],
      speed: round(Math.hypot(velocity.x, velocity.z))
    });
  }
  return { info, flow, err: null };
}

/** MCP river_fit_profile */
export async function fitRiverProfileTool(controller: Nullable<SceneController>, params: any) {
  const { river, err } = findRiver(controller, params.node_id);
  if (!river || !controller) {
    return { info: null, err };
  }
  return fitRiverProfileOf(river, params, (command) => controller.view.cmdManager.execute(command));
}

/** Courses with at least two points, each after the course it flows into */
function outletsFirst(courses: RiverSpline[]) {
  const valid = courses.filter((c) => c.numPoints >= 2);
  const order: RiverSpline[] = [];
  const visiting = new Set<RiverSpline>();
  const visit = (c: RiverSpline) => {
    if (order.includes(c) || visiting.has(c)) {
      return;
    }
    visiting.add(c);
    const o = c.outlet;
    if (o && valid.includes(o)) {
      visit(o);
    }
    visiting.delete(c);
    order.push(c);
  };
  valid.forEach(visit);
  return order;
}

/**
 * Sets the water levels of the control points to a profile fitted to the ground: the lowest
 * ground across each course and a margin beyond, less the bank height, fitted with
 * {@link fitRiverProfile} so the water never rises downstream and falls no faster than the
 * river's max slope. The ground is that before the river was fitted into the terrain. Outlets are
 * fitted before their tributaries, whose ends keep to the level where they join. Undoable.
 * @param params - bank_height and margin, both optional
 */
export async function fitRiverProfileOf(river: River, params: any, run: RiverCommandRunner) {
  const terrain = river.terrain;
  if (!terrain) {
    return { info: null, err: 'The river is not on a terrain (a ClipmapTerrain ancestor)' };
  }
  const bankHeight = params.bank_height ?? 0.3;
  const margin = params.margin ?? 0.5;
  if (!finite(bankHeight) || !finite(margin) || margin < 0) {
    return { info: null, err: '`bank_height` must be a number and `margin` a number >= 0' };
  }
  const order = outletsFirst(river.courses);
  if (order.length === 0) {
    return { info: null, err: 'The river has no course with at least 2 points' };
  }
  const { grid, world } = await groundHeights(terrain, river.terrainBase);
  const region = terrain.worldRegion;
  const before = captureRiverState(river);
  const report: unknown[] = [];
  const frame = createRoadFrame();
  const p = new Vector3();
  // Fitted on the river itself, so tributaries join at the new levels of their outlets, then put
  // back for the command to apply
  let after: Nullable<RiverState> = null;
  try {
    for (const course of order) {
      const curve = course.curve;
      const length = curve.length;
      const count = Math.max(2, Math.ceil(length) + 1);
      const step = length / (count - 1);
      const m = course.worldMatrix;
      const target = new Float64Array(count);
      const weights = new Float64Array(count).fill(1);
      let offTerrain = 0;
      for (let k = 0; k < count; k++) {
        const s = k * step;
        curve.sample(s, frame);
        const reach = course.widthAt(s) * 0.5 + margin;
        const n = Math.max(2, Math.ceil((2 * reach) / 0.5));
        let lowest = Infinity;
        for (let j = 0; j <= n; j++) {
          const l = -reach + (2 * reach * j) / n;
          p.setXYZ(frame.position.x + frame.right.x * l, 0, frame.position.z + frame.right.z * l);
          m.transformPointAffine(p, p);
          if (p.x < region.x || p.x > region.z || p.z < region.y || p.z > region.w) {
            offTerrain++;
          }
          lowest = Math.min(lowest, sampleField(world, grid, p.x, p.z));
        }
        target[k] = lowest - bankHeight;
      }
      // World height of the course's level at a point
      const worldY = (local: Vector3, level: number) =>
        m.transformPointAffine(p.setXYZ(local.x, level, local.z), p).y;
      const junction = course.junction;
      if (junction) {
        const last = course.getPoint(course.numPoints - 1)!.position;
        target[count - 1] = worldY(last, junction.level);
        weights[count - 1] = PIN_WEIGHT;
      }
      const fitted = fitRiverProfile(target, step, river.maxSlope, weights);
      const at = (s: number) => {
        const u = Math.min(Math.max(s / Math.max(step, 1e-6), 0), count - 1);
        const i = Math.min(Math.floor(u), count - 2);
        return fitted[i] + (fitted[i + 1] - fitted[i]) * (u - i);
      };
      // Levels of the points, back in the space of the course
      const pointS: number[] = [];
      const pointLevels: number[] = [];
      const points: RiverControlPoint[] = [];
      for (let i = 0; i < course.numPoints; i++) {
        const q = course.getPoint(i)!.clone();
        const s = curve.getPointS(i);
        const y = at(s);
        const dy = (y - worldY(q.position, q.position.y)) / (m.m11 || 1);
        q.position = new Vector3(q.position.x, q.position.y + dy, q.position.z);
        points.push(q);
        pointS.push(s);
        pointLevels.push(y);
      }
      course.setPoints(points);
      // How well the points carry the fitted profile, and where it parts from the ground
      const through = new RiverProfile(pointS, pointLevels);
      let deviation = 0;
      let above = 0;
      let aboveS = 0;
      let below = 0;
      let belowS = 0;
      const capped: [number, number][] = [];
      for (let k = 0; k < count; k++) {
        const s = k * step;
        deviation = Math.max(deviation, Math.abs(through.evaluate(s) - fitted[k]));
        const d = fitted[k] - target[k];
        if (d > above) {
          above = d;
          aboveS = s;
        }
        if (-d > below) {
          below = -d;
          belowS = s;
        }
        if (k > 0 && fitted[k - 1] - fitted[k] >= river.maxSlope * step * 0.999) {
          const last = capped[capped.length - 1];
          if (last && last[1] === (k - 1) * step) {
            last[1] = s;
          } else {
            capped.push([(k - 1) * step, s]);
          }
        }
      }
      report.push({
        node_id: mcpNodeId(course),
        name: course.name,
        pinned_to_outlet: !!junction,
        // Largest gap between the fitted profile and the one through the points: add points where it is large
        max_deviation: round(deviation),
        // The water above the lowest ground across less the bank height: levees will hold it there
        max_above_target: round(above),
        max_above_target_s: round(aboveS, 1),
        // The water below it: the banks are cut deeper there
        max_below_target: round(below),
        max_below_target_s: round(belowS, 1),
        at_max_slope: capped.filter(([a, b]) => b - a >= 3).map(([a, b]) => [round(a, 1), round(b, 1)]),
        samples_off_terrain: offTerrain
      });
    }
  } finally {
    after = captureRiverState(river);
    restoreRiverState(river, before);
  }
  const updated = await commitRiverState(run, river, before, after, 'Fit river profile');
  return { info: describeRiver(updated), fit: report, err: null };
}

// ---------------------------------------------------------------------------------------------
// Description

/** Runs of consecutive samples where a value holds, as [s0, s1, extreme] */
function runsOf(count: number, step: number, value: (k: number) => Nullable<number>) {
  const runs: [number, number, number][] = [];
  let open: Nullable<[number, number, number]> = null;
  for (let k = 0; k < count; k++) {
    const v = value(k);
    if (v === null) {
      open = null;
      continue;
    }
    if (!open) {
      open = [k * step, k * step, v];
      runs.push(open);
    } else {
      open[1] = k * step;
      open[2] = Math.abs(v) > Math.abs(open[2]) ? v : open[2];
    }
  }
  return runs;
}

/** Whether a world position lies within the width of a course of the river other than one */
function inOtherCourse(river: River, course: RiverSpline, world: Vector3) {
  const projection: RoadProjection = { s: 0, lateral: 0, distance: 0, position: new Vector3() };
  for (const other of river.courses) {
    if (other === course || other.numPoints < 2) {
      continue;
    }
    const local = other.invWorldMatrix.transformPointAffine(world, new Vector3());
    if (
      other.curve.project(local.x, local.z, projection) &&
      projection.distance <= other.widthAt(projection.s) * 0.5
    ) {
      return true;
    }
  }
  return false;
}

function describeCourse(river: River, course: RiverSpline, profileSpacing: number, warnings: string[]) {
  const terrain = river.terrain;
  const m = course.worldMatrix;
  const label = `Course '${course.name}'`;
  const info: Record<string, unknown> = {
    node_id: mcpNodeId(course),
    name: course.name,
    source_flow: course.sourceFlow,
    outlet_id: course.outletId || null,
    num_points: course.numPoints
  };
  if (course.outletId && !course.outlet) {
    warnings.push(`${label}: its outlet ${course.outletId} is not a course of the river`);
  }
  if (course.numPoints < 2) {
    warnings.push(`${label} needs at least 2 points`);
    return info;
  }
  const state = course.state;
  const curve = course.curve;
  const p = new Vector3();
  const frame = createRoadFrame();
  const toWorld = (s: number) => {
    curve.sample(s, frame);
    return m.transformPointAffine(
      p.setXYZ(frame.position.x, state.sample(state.level, s), frame.position.z),
      p
    );
  };
  const junction = course.junction;
  if (course.outlet && !junction) {
    warnings.push(`${label}: it flows into a loop of courses, so it joins none`);
  }
  if (junction) {
    const outletHalf = junction.outlet.widthAt(junction.s) * 0.5;
    if (junction.distance > outletHalf) {
      warnings.push(
        `${label} ends ${round(junction.distance, 2)} m from the center line of its outlet, beyond its banks: move its last point onto it`
      );
    }
    info.junction = {
      outlet_id: mcpNodeId(junction.outlet),
      s_on_outlet: round(junction.s, 1),
      distance: round(junction.distance, 2)
    };
  }
  const describeAt = (s: number) => ({
    flow: round(state.sample(state.flow, s)),
    width: round(state.sample(state.width, s), 2),
    depth: round(state.sample(state.depth, s)),
    speed: round(state.sample(state.speed, s)),
    froude: round(state.froudeAt(s), 2),
    slope_percent: round(state.sample(state.slope, s) * 100, 2)
  });
  const points = [];
  for (let i = 0; i < course.numPoints; i++) {
    const q = course.getPoint(i)!;
    const s = curve.getPointS(i);
    const w = toWorld(s);
    const ground = terrain?.getHeightAt(w.x, w.z) ?? null;
    if (terrain && ground === null) {
      warnings.push(`${label}: point ${i} is off the terrain`);
    }
    const set: Record<string, number> = {};
    if (q.width > 0) {
      set.width = q.width;
    }
    if (q.depth > 0) {
      set.depth = q.depth;
    }
    if (q.speed > 0) {
      set.speed = q.speed;
    }
    points.push({
      index: i,
      position: [round(w.x), round(w.y), round(w.z)],
      s: round(s, 2),
      set,
      ...describeAt(s),
      ground_height: ground === null ? null : round(ground),
      water_above_ground: ground === null ? null : round(w.y - ground)
    });
  }
  // Along the course: where the water rises, falls too fast, runs rapid or spills over the ground
  const count = state.count;
  const step = state.step;
  const maxSlope = river.maxSlope;
  for (const [a, b, v] of runsOf(count, step, (k) => {
    const slope = -state.profile.slopeAt(k * step);
    return slope > maxSlope * 1.001 ? slope : null;
  })) {
    warnings.push(
      `${label} falls faster than the max slope at s=${round(a, 1)}..${round(b, 1)} (up to ${round(v * 100, 1)}%): a fall belongs there`
    );
  }
  for (const [a, b] of runsOf(count, step, (k) => (state.profile.slopeAt(k * step) > 1e-4 ? 1 : null))) {
    warnings.push(`${label}: the water level rises downstream at s=${round(a, 1)}..${round(b, 1)}`);
  }
  for (const [a, b, v] of runsOf(count, step, (k) => {
    const fr = state.froudeAt(k * step);
    return fr > 1 ? fr : null;
  })) {
    warnings.push(
      `${label} runs supercritical at s=${round(a, 1)}..${round(b, 1)} (Froude up to ${round(v, 2)}): rapids`
    );
  }
  let offTerrain = 0;
  if (terrain) {
    const spill = runsOf(count, step, (k) => {
      const s = k * step;
      curve.sample(s, frame);
      const reach = state.sample(state.width, s) * 0.5 + 0.5;
      let over: Nullable<number> = null;
      for (const side of [-reach, reach]) {
        m.transformPointAffine(
          p.setXYZ(
            frame.position.x + frame.right.x * side,
            state.sample(state.level, s),
            frame.position.z + frame.right.z * side
          ),
          p
        );
        const ground = terrain.getHeightAt(p.x, p.z);
        if (ground === null) {
          offTerrain++;
        } else if (ground < p.y && !inOtherCourse(river, course, p)) {
          over = Math.max(over ?? 0, p.y - ground);
        }
      }
      return over;
    });
    for (const [a, b, v] of spill) {
      warnings.push(
        `${label}: the water is above the ground beside it at s=${round(a, 1)}..${round(b, 1)} (by up to ${round(v, 2)} m): fit the terrain to the river`
      );
    }
    if (offTerrain > 0) {
      warnings.push(`${label}: ${offTerrain} bank samples are off the terrain`);
    }
  }
  const spacing = Math.max(step, profileSpacing);
  const rows = Math.max(1, Math.round(state.length / spacing));
  const profile = [];
  for (let r = 0; r <= rows; r++) {
    const s = (state.length * r) / rows;
    const w = toWorld(s);
    const ground = terrain?.getHeightAt(w.x, w.z) ?? null;
    profile.push({
      s: round(s, 1),
      position: [round(w.x, 2), round(w.y, 3), round(w.z, 2)],
      ...describeAt(s),
      ground_height: ground === null ? null : round(ground)
    });
  }
  return {
    ...info,
    length: round(state.length, 2),
    end_flow: round(state.flow[count - 1]),
    fall: round(state.level[0] - state.level[count - 1], 3),
    max_froude: round(Math.max(...Array.from({ length: count }, (_, k) => state.froudeAt(k * step))), 2),
    points,
    profile
  };
}

export function describeRiver(river: River, profileSpacing?: unknown) {
  const terrain = river.terrain;
  const warnings: string[] = [];
  if (!terrain) {
    warnings.push('The river is not on a terrain (a ClipmapTerrain ancestor): it cannot be fitted to one');
  }
  const spacing = finite(profileSpacing) && profileSpacing > 0 ? profileSpacing : 10;
  const courses = river.courses.map((c) => describeCourse(river, c, spacing, warnings));
  if (courses.length === 0) {
    warnings.push('The river has no courses: add RiverSpline children');
  }
  const box = river.getWorldBoundingVolume()?.toAABB() ?? null;
  return {
    node_id: mcpNodeId(river),
    name: river.name,
    terrain_id: terrain ? mcpNodeId(terrain) : null,
    width_coefficient: river.widthCoefficient,
    roughness: river.roughness,
    max_slope_percent: round(river.maxSlope * 100, 2),
    mesh_spacing: river.meshSpacing,
    bank_overlap: river.bankOverlap,
    // Ground kept by river_apply_terrain, null when the terrain was not fitted or was committed
    terrain_base: summarizeTerrainBase(river.terrainBase),
    bounds:
      box && box.isValid()
        ? {
            min: [round(box.minPoint.x, 2), round(box.minPoint.y, 2), round(box.minPoint.z, 2)],
            max: [round(box.maxPoint.x, 2), round(box.maxPoint.y, 2), round(box.maxPoint.z, 2)]
          }
        : null,
    courses,
    warnings
  };
}
