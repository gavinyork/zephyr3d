import { half2float } from '@zephyr3d/base';
import type { ClipmapTerrain } from '../scene/terrain-cm';
import type { Primitive } from '../render/primitive';
import type { PrimitiveTriangles } from '../render/primitive_readback';
import { readPrimitiveTriangles } from '../render/primitive_readback';
import type { Collider } from './collider';

/** Triangles in the node's local space, for `mesh` and `convex` colliders. @public */
export interface ColliderMeshGeometry {
  kind: 'mesh';
  positions: Float32Array;
  indices: Uint32Array;
  /** Where it came from, to tell when it is out of date; null for explicit data. */
  primitive: Primitive | null;
  lod: number;
}

/** Heights of a terrain, half floats decoded, row by row along X. @public */
export interface ColliderTerrainGeometry {
  kind: 'terrain';
  heights: Float32Array;
  width: number;
  height: number;
  terrain: ClipmapTerrain;
  version: number;
}

/**
 * What the shape of a `mesh`, `convex` or `terrain` collider is made from.
 *
 * @public
 */
export type ColliderGeometry = ColliderMeshGeometry | ColliderTerrainGeometry;

/** What a collider's geometry should currently come from. @public */
export type ColliderGeometrySource =
  | { kind: 'explicit' }
  | { kind: 'mesh'; primitive: Primitive; lod: number }
  | { kind: 'terrain'; terrain: ClipmapTerrain; version: number };

/**
 * Whether a collider's shape is built from geometry rather than from size parameters.
 *
 * @public
 */
export function colliderNeedsGeometry(collider: Collider) {
  return collider.shape === 'mesh' || collider.shape === 'convex' || collider.shape === 'terrain';
}

/**
 * Works out where a collider's geometry comes from, or throws with a message
 * for the user when it cannot have any. For implementations of physics and
 * navigation.
 *
 * @public
 */
export function getColliderGeometrySource(collider: Collider): ColliderGeometrySource {
  const host = collider.node!;
  if (collider.shape === 'terrain') {
    if (!host.isClipmapTerrain()) {
      throw new Error('A terrain collider must be on a terrain node');
    }
    return { kind: 'terrain', terrain: host, version: host.heightVersion };
  }
  if (collider._meshData) {
    return { kind: 'explicit' };
  }
  if (!host.isMesh()) {
    throw new Error('A mesh or convex collider must be on a mesh node, or be given its triangles');
  }
  const primitive = host.primitive;
  if (!primitive) {
    throw new Error('The mesh has no geometry');
  }
  // Their shape changes every frame; a fixed set of triangles would not match.
  if (host.skinBindingName || primitive.getVertexBufferInfo('blendIndices')) {
    throw new Error('Skinned meshes cannot be mesh or convex colliders; use basic shapes on the bones');
  }
  if (host.getMorphData()) {
    throw new Error('Meshes with morph targets cannot be mesh or convex colliders');
  }
  return { kind: 'mesh', primitive, lod: Math.min(collider.meshLod, primitive.lods.length) };
}

/** Whether geometry was made from the given source. @public */
export function colliderGeometryMatches(geometry: ColliderGeometry | null, source: ColliderGeometrySource) {
  if (!geometry) {
    return false;
  }
  switch (source.kind) {
    case 'explicit':
      return geometry.kind === 'mesh' && geometry.primitive === null;
    case 'mesh':
      return (
        geometry.kind === 'mesh' && geometry.primitive === source.primitive && geometry.lod === source.lod
      );
    case 'terrain':
      return (
        geometry.kind === 'terrain' &&
        geometry.terrain === source.terrain &&
        geometry.version === source.version
      );
  }
}

/** Whether two sources ask for the same data. @public */
export function sameColliderGeometrySource(a: ColliderGeometrySource, b: ColliderGeometrySource) {
  switch (a.kind) {
    case 'explicit':
      return b.kind === 'explicit';
    case 'mesh':
      return b.kind === 'mesh' && a.primitive === b.primitive && a.lod === b.lod;
    case 'terrain':
      return b.kind === 'terrain' && a.terrain === b.terrain && a.version === b.version;
  }
}

/** Read backs per primitive and level; see {@link readSharedPrimitiveTriangles} */
const triangleCache = new WeakMap<Primitive, Map<number, Promise<PrimitiveTriangles>>>();

/**
 * The triangles of a level of detail of a primitive in its local space, read back once and shared
 * by everything asking for them, so a mesh placed a hundred times is read once. They must not be
 * changed.
 *
 * @public
 */
export function readSharedPrimitiveTriangles(primitive: Primitive, lod: number): Promise<PrimitiveTriangles> {
  let levels = triangleCache.get(primitive);
  if (!levels) {
    levels = new Map();
    triangleCache.set(primitive, levels);
  }
  const cached = levels.get(lod);
  if (cached) {
    return cached;
  }
  const promise = readPrimitiveTriangles(primitive, lod);
  // A failed read back is not cached, so it can be retried.
  promise.catch(() => levels!.delete(lod));
  levels.set(lod, promise);
  return promise;
}

function decodeHeights(data: Uint16Array, count: number) {
  const heights = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    heights[i] = half2float(data[i]);
  }
  return heights;
}

/**
 * Gets a collider's geometry: right away when it is on the CPU (explicit
 * triangles, a terrain's loaded heights), otherwise by reading it back from
 * the GPU.
 *
 * @public
 */
export function fetchColliderGeometry(
  collider: Collider,
  source: ColliderGeometrySource
): ColliderGeometry | Promise<ColliderGeometry> {
  switch (source.kind) {
    case 'explicit': {
      const data = collider._meshData!;
      return { kind: 'mesh', positions: data.positions, indices: data.indices, primitive: null, lod: 0 };
    }
    case 'mesh':
      return readSharedPrimitiveTriangles(source.primitive, source.lod).then((t) => ({
        kind: 'mesh',
        positions: t.positions,
        indices: t.indices,
        primitive: source.primitive,
        lod: source.lod
      }));
    case 'terrain':
      return fetchTerrainGeometry(source.terrain);
  }
}

/**
 * Gets the heights of a terrain: right away when they are on the CPU, otherwise by reading them
 * back from the GPU.
 *
 * @public
 */
export function fetchTerrainGeometry(
  terrain: ClipmapTerrain
): ColliderTerrainGeometry | Promise<ColliderTerrainGeometry> {
  const version = terrain.heightVersion;
  const cpu = terrain.heightData;
  if (cpu) {
    return {
      kind: 'terrain',
      heights: decodeHeights(cpu.data, cpu.width * cpu.height),
      width: cpu.width,
      height: cpu.height,
      terrain,
      version
    };
  }
  const map = terrain.heightMap;
  if (!map) {
    throw new Error('The terrain has no height map');
  }
  const width = map.width;
  const height = map.height;
  const data = new Uint16Array(width * height);
  return map.readPixels(0, 0, width, height, 0, 0, data).then(() => ({
    kind: 'terrain',
    heights: decodeHeights(data, width * height),
    width,
    height,
    terrain,
    version
  }));
}
