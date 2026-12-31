import type { AABB, Immutable } from '@zephyr3d/base';
import { DRef, Matrix4x4, Vector3 } from '@zephyr3d/base';
import type {
  ClipmapTerrain,
  Collider,
  ColliderGeometry,
  ColliderShapeBuild,
  ColliderShapeDesc,
  ColliderTerrainGeometry,
  Mesh,
  NavAreaVolume,
  NavMeshSource,
  NavMeshVolume,
  Scene,
  SceneNode
} from '@zephyr3d/scene';
import {
  buildColliderShape,
  buildTerrainShape,
  colliderNeedsGeometry,
  fetchColliderGeometry,
  fetchTerrainGeometry,
  getColliderGeometrySource,
  readSharedPrimitiveTriangles
} from '@zephyr3d/scene';
import { convexHull } from './convex_hull';
import type { GroundBox } from './geometry';
import { NavGeometry, touches } from './geometry';
import { murmur3 } from './murmur3';
import { getTileMargin } from './tile_builder';

/** Corners around a sphere, a capsule or a cylinder */
const ROUND_SEGMENTS = 24;
/** Places and sizes that differ by less than this are the same, whatever way they were worked out */
const MARK_PRECISION = 1e-4;

const COLLIDER_SHAPES = ['box', 'sphere', 'capsule', 'cylinder', 'mesh', 'convex', 'terrain'];

/** A thing in a scene that can be ground, or say something about it. */
export type GroundSource = Collider | Mesh | ClipmapTerrain | NavAreaVolume;

/** Whether characters can stand on something. What moves by itself is not told apart */
export type Standing = 'walkable' | 'unwalkable';

function isNode(source: GroundSource): source is Mesh | ClipmapTerrain | NavAreaVolume {
  return 'isMesh' in source;
}

/** The node a source is on. */
export function getSourceNode(source: GroundSource): SceneNode | null {
  return isNode(source) ? source : source.node;
}

/** What nav meshes are made from in a scene, whether it counts at present or not. */
export function* getSources(scene: Scene, kind: NavMeshSource): Generator<GroundSource> {
  yield* scene.navAreaVolumes;
  if (kind === 'colliders') {
    for (const physics of scene._nodePhysics) {
      yield* physics.colliders;
    }
  } else {
    yield* scene.terrains;
    yield* scene._meshes;
  }
}

/** How a source counts now, or null if it does not. */
export function getStanding(source: GroundSource): Standing | null {
  const node = getSourceNode(source);
  // Hidden, it is neither seen nor collided with
  if (!node || node.hidden) {
    return null;
  }
  if (isNode(source)) {
    if (source.isNavAreaVolume()) {
      return 'walkable';
    }
    // The shape of these changes all the time
    if (source.isMesh() && (!source.primitive || source.skinBindingName || source.getMorphData())) {
      return null;
    }
  } else if (source.isTrigger) {
    return null;
  }
  const walkability = node._resolvedWalkability;
  return walkability === 'ignored' || (node._movesByItself && walkability !== 'obstacle')
    ? null
    : walkability === 'walkable'
      ? 'walkable'
      : 'unwalkable';
}

/**
 * What the shape of a source comes from besides its settings: another object or number once that has
 * changed.
 */
export function getShapeKey(source: GroundSource): unknown {
  if (isNode(source)) {
    return source.isMesh() ? source.primitive : source.isClipmapTerrain() ? source.heightVersion : null;
  }
  const { node } = source;
  if (source.shape === 'terrain') {
    return node?.isClipmapTerrain() ? node.heightVersion : null;
  }
  return colliderNeedsGeometry(source) && node?.isMesh() ? node.primitive : null;
}

/** The box around a box with some matrix. */
function transformBox({ min, max }: GroundBox, m: Immutable<Matrix4x4>, origin: Vector3): GroundBox {
  const center = [0, 1, 2].map((i) => (min[i] + max[i]) / 2);
  const half = [0, 1, 2].map((i) => (max[i] - min[i]) / 2);
  const at = [origin.x, origin.y, origin.z];
  const out: { min: [number, number, number]; max: [number, number, number] } = {
    min: [0, 0, 0],
    max: [0, 0, 0]
  };
  for (const axis of [0, 1, 2]) {
    const middle = at[axis] + m[axis] * center[0] + m[axis + 4] * center[1] + m[axis + 8] * center[2];
    const reach =
      Math.abs(m[axis]) * half[0] + Math.abs(m[axis + 4]) * half[1] + Math.abs(m[axis + 8]) * half[2];
    out.min[axis] = middle - reach;
    out.max[axis] = middle + reach;
  }
  return out;
}

/** The box around a node, or null if it can be anywhere. */
function getNodeBox(node: SceneNode): GroundBox | null {
  const box = node.getWorldBoundingVolume()?.toAABB();
  return (
    (box && {
      min: [box.minPoint.x, box.minPoint.y, box.minPoint.z],
      max: [box.maxPoint.x, box.maxPoint.y, box.maxPoint.z]
    }) ??
    null
  );
}

/** The box around a source, or null if it can be anywhere. Its geometry need not be there yet. */
export function getSourceBox(source: GroundSource): GroundBox | null {
  if (isNode(source)) {
    return getNodeBox(source);
  }
  const node = source.node!;
  if (source.shape === 'terrain') {
    return getNodeBox(node);
  }
  if (colliderNeedsGeometry(source)) {
    let box: GroundBox | null = null;
    if (source._meshData) {
      const { positions } = source._meshData;
      const min: [number, number, number] = [Infinity, Infinity, Infinity];
      const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < positions.length; i++) {
        min[i % 3] = Math.min(min[i % 3], positions[i]);
        max[i % 3] = Math.max(max[i % 3], positions[i]);
      }
      box = positions.length > 0 ? { min, max } : null;
    } else {
      const bounds = node.isMesh() ? node.primitive?.getBoundingVolume()?.toAABB() : null;
      box = bounds
        ? {
            min: [bounds.minPoint.x, bounds.minPoint.y, bounds.minPoint.z],
            max: [bounds.maxPoint.x, bounds.maxPoint.y, bounds.maxPoint.z]
          }
        : null;
    }
    const { worldMatrix } = node;
    return (
      box && transformBox(box, worldMatrix, worldMatrix.transformPointAffine(source.offset, new Vector3()))
    );
  }
  const built = buildColliderShape(source, null);
  if ('error' in built) {
    return null;
  }
  const { shape, position, rotation } = built;
  let half: readonly [number, number, number];
  switch (shape.type) {
    case 'box':
      half = [shape.halfExtents.x, shape.halfExtents.y, shape.halfExtents.z];
      break;
    case 'sphere':
      half = [shape.radius, shape.radius, shape.radius];
      break;
    case 'cylinder':
      half = [shape.radius, shape.halfHeight, shape.radius];
      break;
    case 'capsule':
      half = [shape.radius, shape.halfHeight + shape.radius, shape.radius];
      break;
    default:
      return null;
  }
  return transformBox(
    { min: [-half[0], -half[1], -half[2]], max: half },
    new Matrix4x4().compose(Vector3.one(), rotation, position),
    position
  );
}

/**
 * A number that tells a source in its place from others, and from what it was like before a change. Its
 * geometry need not be there yet, and is only told by how much there is of it.
 */
export function getMark(source: GroundSource, standing: Standing): number {
  const matrix = getSourceNode(source)!.worldMatrix;
  const place = [0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14].map((i) => matrix[i]);
  const mark = (kind: number, ...numbers: number[]) =>
    murmur3(
      new Uint32Array(
        new Float64Array([
          standing === 'walkable' ? 1 : 0,
          ...[...place, ...numbers].map((n) => Math.round(n / MARK_PRECISION) + 0)
        ]).buffer
      ),
      kind
    );
  const amount = (mesh: Mesh) => [mesh.primitive?.getNumVertices() ?? 0, mesh.primitive?.indexCount ?? 0];
  if (isNode(source)) {
    if (source.isNavAreaVolume()) {
      const { size, walkable, cost, area } = source;
      const name = walkable ? [...area].map((c) => c.codePointAt(0)!) : [];
      return mark(1, size.x, size.y, size.z, walkable ? cost : -1, ...name);
    }
    return source.isMesh() ? mark(2, ...amount(source)) : mark(3);
  }
  const { shape, size, radius, height, offset, meshLod, terrainResolution, node, _meshData: data } = source;
  const own = [COLLIDER_SHAPES.indexOf(shape), offset.x, offset.y, offset.z];
  switch (shape) {
    case 'box':
      return mark(4, ...own, size.x, size.y, size.z);
    case 'terrain':
      return mark(4, ...own, terrainResolution);
    case 'mesh':
    case 'convex':
      return mark(
        4,
        ...own,
        meshLod,
        ...(data ? [data.positions.length, data.indices.length] : node!.isMesh() ? amount(node) : [])
      );
    default:
      return mark(4, ...own, radius, height);
  }
}

/** Adds a source to what a nav mesh is built from; may have to wait for its geometry to be read back. */
export function addSource(
  geometry: NavGeometry,
  source: GroundSource,
  standing: Standing
): void | Promise<void> {
  const walkable = standing === 'walkable';
  if (!isNode(source)) {
    return addCollider(geometry, source, walkable);
  }
  if (source.isNavAreaVolume()) {
    geometry.addArea(source.size, source.worldMatrix, source.walkable ? source.cost : Infinity, source.area);
    return;
  }
  return source.isMesh() ? addMesh(geometry, source, walkable) : addTerrain(geometry, source, walkable);
}

/** Why a source is left out, for the user. */
export function describeFailure(source: GroundSource, err: unknown) {
  const name = getSourceNode(source)?.name || 'A node';
  return `${name} is left out of the nav mesh: ${err instanceof Error ? err.message : err}`;
}

/** What a nav mesh is made from, and what tells its parts apart later. */
export interface CollectedGeometry {
  geometry: NavGeometry;
  marks: { mark: number; box: GroundBox | null }[];
}

/**
 * Takes together what a nav mesh of a volume is built from.
 *
 * @param warn - Told about what had to be left out, and why.
 */
export async function collectGeometry(
  volume: NavMeshVolume,
  warn: (message: string) => void
): Promise<CollectedGeometry> {
  const collected: CollectedGeometry = { geometry: new NavGeometry(), marks: [] };
  const reach = getReach(volume.getWorldBounds(), volume);
  const loads: Promise<void>[] = [];
  for (const source of getSources(volume.scene!, volume.source)) {
    const node = getSourceNode(source)!;
    const standing = getStanding(source);
    // Where something is that can move by itself says nothing about where it is going to be
    if (!standing || (node._movesByItself && !node.isNavAreaVolume())) {
      continue;
    }
    const box = getSourceBox(source);
    if (box && !touches(box, reach)) {
      continue;
    }
    collected.marks.push({ mark: getMark(source, standing), box });
    try {
      const load = addSource(collected.geometry, source, standing);
      if (load) {
        // Its geometry may take some frames to read back
        const held = new DRef(node);
        loads.push(load.catch((err) => warn(describeFailure(source, err))).finally(() => held.dispose()));
      }
    } catch (err) {
      warn(describeFailure(source, err));
    }
  }
  await Promise.all(loads);
  return collected;
}

/** The part of the world that matters for the nav mesh of a volume. */
function getReach({ minPoint: min, maxPoint: max }: AABB, volume: NavMeshVolume): GroundBox {
  const settings = volume.getSettings();
  const margin = getTileMargin(settings) + settings.agentHeight;
  return {
    min: [min.x - margin, min.y - margin, min.z - margin],
    max: [max.x + margin, max.y + margin, max.z + margin]
  };
}

async function addMesh(geometry: NavGeometry, mesh: Mesh, walkable: boolean) {
  const primitive = mesh.primitive;
  // What is not made of triangles is no ground, and what has bones changes its shape all the time
  if (
    !primitive ||
    primitive.primitiveType !== 'triangle-list' ||
    primitive.getVertexBufferInfo('blendIndices')
  ) {
    return;
  }
  const { positions, indices } = await readSharedPrimitiveTriangles(primitive, 0);
  geometry.addTransformed(positions, indices, mesh.worldMatrix, walkable);
}

function addTerrain(geometry: NavGeometry, terrain: ClipmapTerrain, walkable: boolean): void | Promise<void> {
  const add = (heights: ColliderTerrainGeometry) =>
    addShape(geometry, buildTerrainShape(terrain, heights), false, walkable);
  const heights = fetchTerrainGeometry(terrain);
  return heights instanceof Promise ? heights.then(add) : add(heights);
}

function addCollider(geometry: NavGeometry, collider: Collider, walkable: boolean): void | Promise<void> {
  const add = (source: ColliderGeometry | null) => {
    if (collider.node) {
      const mirrored = collider.node.worldMatrix.det() < 0;
      addShape(geometry, buildColliderShape(collider, source), mirrored, walkable);
    }
  };
  if (!colliderNeedsGeometry(collider)) {
    return add(null);
  }
  const source = fetchColliderGeometry(collider, getColliderGeometrySource(collider));
  return source instanceof Promise ? source.then(add) : add(source);
}

/** Adds a shape; `mirrored` tells whether the scale already in its vertices mirrors it. */
function addShape(
  geometry: NavGeometry,
  built: ColliderShapeBuild | { error: string },
  mirrored: boolean,
  walkable: boolean
) {
  if ('error' in built) {
    throw new Error(built.error);
  }
  const { shape, position, rotation } = built;
  if (shape.type === 'heightfield') {
    const { rows, cols, heights, scale } = shape;
    const world = new Float32Array(heights.length);
    for (let x = 0; x < cols; x++) {
      for (let z = 0; z < rows; z++) {
        world[z * cols + x] = heights[x * rows + z] * scale.y + position.y;
      }
    }
    geometry.addHeights({
      heights: world,
      columns: cols,
      rows,
      x: position.x - scale.x / 2,
      z: position.z - scale.z / 2,
      stepX: scale.x / (cols - 1),
      stepZ: scale.z / (rows - 1),
      walkable
    });
    return;
  }
  const matrix = new Matrix4x4().compose(Vector3.one(), rotation, position);
  if (shape.type === 'trimesh') {
    geometry.addTransformed(
      shape.vertices,
      mirrored ? flipped(shape.indices) : shape.indices,
      matrix,
      walkable
    );
    return;
  }
  const surface = shapeTriangles(shape);
  if (surface) {
    geometry.addSolid(surface, matrix, walkable);
  }
}

function flipped(indices: Uint32Array) {
  const out = indices.slice();
  for (let i = 0; i + 2 < out.length; i += 3) {
    out[i] = indices[i + 1];
    out[i + 1] = indices[i];
  }
  return out;
}

/** The surface of a shape around its centre, nine floats per triangle. */
function shapeTriangles(
  shape: Exclude<ColliderShapeDesc, { type: 'trimesh' | 'heightfield' }>
): Float32Array | null {
  switch (shape.type) {
    case 'convex':
      return convexHull(shape.points);
    case 'box': {
      const { x, y, z } = shape.halfExtents;
      return convexHull(
        new Float32Array(
          [0, 1, 2, 3, 4, 5, 6, 7].flatMap((i) => [i & 1 ? x : -x, i & 2 ? y : -y, i & 4 ? z : -z])
        )
      );
    }
    case 'cylinder':
      return latheTriangles([
        [0, -shape.halfHeight],
        [shape.radius, -shape.halfHeight],
        [shape.radius, shape.halfHeight],
        [0, shape.halfHeight]
      ]);
    case 'sphere':
      return latheTriangles(arc(shape.radius, 0, -1, 1));
    case 'capsule':
      return latheTriangles([
        ...arc(shape.radius, -shape.halfHeight, -1, 0),
        ...arc(shape.radius, shape.halfHeight, 0, 1)
      ]);
  }
}

/** Points on a half circle around the Y axis, from one quarter turn (-1 to 1) to another. */
function arc(radius: number, y: number, from: number, to: number): [number, number][] {
  const steps = Math.round(((to - from) * ROUND_SEGMENTS) / 4);
  return Array.from({ length: steps + 1 }, (_, i) => {
    const angle = ((from + ((to - from) * i) / steps) * Math.PI) / 2;
    return [Math.abs(angle) === Math.PI / 2 ? 0 : radius * Math.cos(angle), y + radius * Math.sin(angle)];
  });
}

/** Turns an outline, given as distance from the Y axis and height from the bottom up, around that axis. */
function latheTriangles(outline: [number, number][]): Float32Array {
  const out: number[] = [];
  const point = ([r, y]: [number, number], segment: number) => {
    const angle = (segment / ROUND_SEGMENTS) * Math.PI * 2;
    return [r * Math.cos(angle), y, r * Math.sin(angle)];
  };
  for (let i = 0; i + 1 < outline.length; i++) {
    const low = outline[i];
    const high = outline[i + 1];
    for (let s = 0; s < ROUND_SEGMENTS; s++) {
      if (low[0] > 0) {
        out.push(...point(low, s), ...point(high, s), ...point(low, s + 1));
      }
      if (high[0] > 0) {
        out.push(...point(low, s + 1), ...point(high, s), ...point(high, s + 1));
      }
    }
  }
  return new Float32Array(out);
}
