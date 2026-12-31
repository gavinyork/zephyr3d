import type { AABB } from '@zephyr3d/base';
import { DRef, Matrix4x4, Vector3 } from '@zephyr3d/base';
import type {
  ClipmapTerrain,
  Collider,
  ColliderGeometry,
  ColliderShapeBuild,
  ColliderShapeDesc,
  Mesh,
  NavMeshArea,
  NavMeshSettings,
  NavMeshVolume,
  NodeWalkability,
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
import { getAreaNames, getNameFlag, MAX_AREA_NAMES, MAX_GROUND_AREAS } from './areas';
import { convexHull } from './convex_hull';
import { murmur3 } from './murmur3';
import type { NavSolid, TileArea, TileInput } from './tile_builder';
import { getTileMargin } from './tile_builder';

/** Changes with the way nav meshes are built, which makes those built before out of date */
const BUILD_VERSION = 1;
/** Corners around a sphere, a capsule or a cylinder */
const ROUND_SEGMENTS = 24;

/** Triangles in world space, counterclockwise seen from outside. */
interface TriangleSource {
  positions: Float32Array;
  indices: Uint32Array;
  walkable: boolean;
}

/** A height field along the axes of the world. */
interface HeightSource {
  /** Heights in world space, row by row along X */
  heights: Float32Array;
  columns: number;
  rows: number;
  /** Position of the first sample, and distance between samples */
  x: number;
  z: number;
  stepX: number;
  stepZ: number;
  walkable: boolean;
}

/** A convex part of the world in which the ground is of a kind of its own. */
interface AreaSource {
  solid: NavSolid;
  /** Infinite where one can not walk */
  cost: number;
  name: string;
}

/** The tiles of a nav mesh, by the box it is for. @internal */
export interface TileGrid {
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  settings: NavMeshSettings;
  columns: number;
  rows: number;
}

/** The tiles that cover a box. @internal */
export function makeTileGrid(
  boundsMin: [number, number, number],
  boundsMax: [number, number, number],
  settings: NavMeshSettings
): TileGrid {
  const tileWidth = settings.tileSize * settings.voxelSize;
  const along = (axis: 0 | 2) =>
    Math.max(1, Math.ceil((boundsMax[axis] - boundsMin[axis]) / tileWidth - 1e-3));
  return { boundsMin, boundsMax, settings, columns: along(0), rows: along(2) };
}

/** What there is in one tile. @internal */
export type TileContent = Pick<TileInput, 'triangles' | 'unwalkableCount' | 'solids' | 'areas'>;

/**
 * What a nav mesh is built from: triangles and height fields in world space.
 *
 * @internal
 */
export class NavGeometry {
  private readonly _triangles: TriangleSource[] = [];
  private readonly _heights: HeightSource[] = [];
  private readonly _solids: NavSolid[] = [];
  private readonly _areas: AreaSource[] = [];

  /** Adds triangles in world space, counterclockwise seen from outside. They are not copied. */
  addTriangles(positions: Float32Array, indices: Uint32Array, walkable: boolean) {
    if (indices.length >= 3) {
      this._triangles.push({ positions, indices, walkable });
    }
  }
  /** Adds triangles in the space of a matrix. */
  addTransformed(positions: Float32Array, indices: Uint32Array | null, matrix: Matrix4x4, walkable: boolean) {
    const m = matrix;
    const world = new Float32Array(positions.length);
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i];
      const y = positions[i + 1];
      const z = positions[i + 2];
      world[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
      world[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      world[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }
    let order = indices ?? Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
    // Mirrored, they would be clockwise
    if (m.det() < 0) {
      order = order.slice();
      for (let i = 0; i + 2 < order.length; i += 3) {
        const t = order[i + 1];
        order[i + 1] = order[i + 2];
        order[i + 2] = t;
      }
    }
    this.addTriangles(world, order, walkable);
  }
  /**
   * Adds a convex solid by its surface, nine floats per triangle in the space of a matrix that does
   * not mirror.
   */
  addSolid(surface: Float32Array, matrix: Matrix4x4, walkable: boolean) {
    this.addTransformed(surface, null, matrix, walkable);
    this._solids.push(makeSolid(this._triangles[this._triangles.length - 1].positions));
  }
  /** Adds a height field in world space. */
  addHeights(source: HeightSource) {
    if (source.columns >= 2 && source.rows >= 2) {
      this._heights.push(source);
    }
  }
  /**
   * Adds a box around the origin of a matrix, given by its full size, in which the ground costs more or
   * less than elsewhere, or can not be walked on if the cost is infinite.
   */
  addArea(size: Vector3, matrix: Matrix4x4, cost: number, name: string) {
    const corners = new Float32Array(24);
    for (let i = 0; i < 8; i++) {
      const corner = new Vector3(
        i & 1 ? size.x / 2 : -size.x / 2,
        i & 2 ? size.y / 2 : -size.y / 2,
        i & 4 ? size.z / 2 : -size.z / 2
      );
      const { x, y, z } = matrix.transformPointAffine(corner, corner);
      corners.set([x, y, z], i * 3);
    }
    const surface = convexHull(corners);
    if (surface) {
      this._areas.push({ solid: makeSolid(surface), cost, name: cost === Infinity ? '' : name });
      // Where several overlap, the last one counts: the highest cost, whatever order they came in
      this._areas.sort((a, b) =>
        a.cost !== b.cost ? (a.cost < b.cost ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      );
    }
  }
  /**
   * The kinds of ground besides the ordinary.
   * @throws If there are more than a nav mesh can tell apart.
   */
  get areas(): NavMeshArea[] {
    const kinds = new Map<string, NavMeshArea>();
    for (const { cost, name } of this._areas) {
      if (cost !== Infinity) {
        kinds.set(`${cost} ${name}`, { name, cost });
      }
    }
    const areas = [...kinds.values()];
    if (areas.length > MAX_GROUND_AREAS || getAreaNames(areas).length > MAX_AREA_NAMES) {
      throw new Error(
        `Too many kinds of ground: a nav mesh has room for ${MAX_AREA_NAMES} names and ${MAX_GROUND_AREAS} different costs. Give some area volumes the same`
      );
    }
    return areas;
  }
  /**
   * What tells this geometry for these settings from any other, whatever order the geometry was
   * added in.
   */
  hash(grid: TileGrid) {
    const { boundsMin, boundsMax, settings: s } = grid;
    const numbers = (values: number[]) => new Uint32Array(new Float64Array(values).buffer);
    const words = (list: Float32Array | Uint32Array) => {
      // Views of a part of a buffer start at a multiple of four as well
      return new Uint32Array(list.buffer, list.byteOffset, list.length);
    };
    let h = murmur3(
      numbers([
        ...boundsMin,
        ...boundsMax,
        s.agentRadius,
        s.agentHeight,
        s.maxSlope,
        s.stepHeight,
        s.voxelSize,
        s.voxelHeight,
        s.tileSize
      ]),
      BUILD_VERSION
    );
    for (const { positions, indices, walkable } of this._triangles) {
      h += murmur3(words(indices), murmur3(words(positions), walkable ? 1 : 2));
    }
    for (const { planes } of this._solids) {
      h += murmur3(words(planes), 3);
    }
    for (const { solid, cost, name } of this._areas) {
      const kind = murmur3(numbers([cost, ...[...name].map((c) => c.codePointAt(0)!)]), 6);
      h += murmur3(words(solid.planes), kind);
    }
    for (const { heights, columns, rows, x, z, stepX, stepZ, walkable } of this._heights) {
      const placed = murmur3(numbers([columns, rows, x, z, stepX, stepZ]), walkable ? 4 : 5);
      h += murmur3(words(heights), placed);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  /** Sorts what there is into the tiles of a grid. */
  divide(grid: TileGrid) {
    const kinds = this.areas;
    const names = getAreaNames(kinds);
    const areas = this._areas.map(({ solid, cost, name }): TileArea => {
      const number = kinds.findIndex((kind) => kind.cost === cost && kind.name === name) + 1;
      return { solid: grow(solid, grid.settings, cost < Infinity), number, flags: getNameFlag(names, name) };
    });
    return new TileDivider(grid, this._triangles, this._heights, this._solids, areas);
  }
}

/** The triangles of a {@link NavGeometry} by the tile they matter for. @internal */
export class TileDivider {
  private readonly _grid: TileGrid;
  private readonly _heights: readonly HeightSource[];
  /** Those with room for a character inside */
  private readonly _solids: readonly NavSolid[];
  private readonly _areas: readonly TileArea[];
  /** Per tile, the triangles touching it: a source and which of its triangles */
  private readonly _tiles: Map<number, { source: TriangleSource; triangles: number[] }[]>;
  constructor(
    grid: TileGrid,
    sources: readonly TriangleSource[],
    heights: readonly HeightSource[],
    solids: readonly NavSolid[],
    areas: readonly TileArea[]
  ) {
    const { agentHeight, voxelHeight } = grid.settings;
    this._grid = grid;
    this._heights = heights;
    this._solids = solids.filter(({ min, max }) => max[1] - min[1] > agentHeight - 2 * voxelHeight);
    this._areas = areas;
    this._tiles = new Map();
    for (const source of sources) {
      this.sort(source);
    }
  }
  private sort(source: TriangleSource) {
    const { boundsMin, boundsMax, settings, columns, rows } = this._grid;
    const width = settings.tileSize * settings.voxelSize;
    const margin = getTileMargin(settings);
    const lowest = boundsMin[1] - 3 * settings.voxelHeight;
    const highest = boundsMax[1] + settings.agentHeight + 3 * settings.voxelHeight;
    const { positions: p, indices } = source;
    const lists = new Map<number, number[]>();
    for (let t = 0; t + 2 < indices.length; t += 3) {
      const a = indices[t] * 3;
      const b = indices[t + 1] * 3;
      const c = indices[t + 2] * 3;
      if (
        Math.max(p[a + 1], p[b + 1], p[c + 1]) < lowest ||
        Math.min(p[a + 1], p[b + 1], p[c + 1]) > highest
      ) {
        continue;
      }
      const first = (i: 0 | 2) =>
        Math.floor((Math.min(p[a + i], p[b + i], p[c + i]) - margin - boundsMin[i]) / width);
      const last = (i: 0 | 2) =>
        Math.floor((Math.max(p[a + i], p[b + i], p[c + i]) + margin - boundsMin[i]) / width);
      const x0 = Math.max(0, first(0));
      const x1 = Math.min(columns - 1, last(0));
      const z0 = Math.max(0, first(2));
      const z1 = Math.min(rows - 1, last(2));
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          const tile = z * columns + x;
          let list = lists.get(tile);
          if (!list) {
            lists.set(tile, (list = []));
          }
          list.push(t);
        }
      }
    }
    for (const [tile, triangles] of lists) {
      const parts = this._tiles.get(tile);
      if (parts) {
        parts.push({ source, triangles });
      } else {
        this._tiles.set(tile, [{ source, triangles }]);
      }
    }
  }
  /** What matters for a tile, the triangles not to be walked on last, or null if there is nothing. */
  get(x: number, z: number): TileContent | null {
    const { boundsMin, settings, columns } = this._grid;
    const width = settings.tileSize * settings.voxelSize;
    const margin = getTileMargin(settings);
    const x0 = boundsMin[0] + x * width - margin;
    const z0 = boundsMin[2] + z * width - margin;
    const parts = this._tiles.get(z * columns + x) ?? [];
    const fields = this._heights
      .map((source) => ({ source, range: heightRange(source, x0, z0, width + margin * 2) }))
      .filter(({ range }) => range.count > 0);
    let count = 0;
    let unwalkableCount = 0;
    for (const { source, triangles } of parts) {
      count += triangles.length;
      unwalkableCount += source.walkable ? 0 : triangles.length;
    }
    for (const { source, range } of fields) {
      count += range.count;
      unwalkableCount += source.walkable ? 0 : range.count;
    }
    if (count === 0) {
      return null;
    }
    const out = new Float32Array(count * 9);
    let at = 0;
    for (const walkable of [true, false]) {
      for (const { source, triangles } of parts) {
        if (source.walkable === walkable) {
          const { positions: p, indices } = source;
          for (const t of triangles) {
            for (let corner = 0; corner < 3; corner++) {
              const v = indices[t + corner] * 3;
              out[at++] = p[v];
              out[at++] = p[v + 1];
              out[at++] = p[v + 2];
            }
          }
        }
      }
      for (const { source, range } of fields) {
        if (source.walkable === walkable) {
          at = writeHeights(source, range, out, at);
        }
      }
    }
    const size = width + margin * 2;
    const touches = ({ min, max }: NavSolid) =>
      min[0] < x0 + size && max[0] > x0 && min[2] < z0 + size && max[2] > z0;
    return {
      triangles: out,
      unwalkableCount,
      solids: this._solids.filter(touches),
      areas: this._areas.filter(({ solid }) => touches(solid))
    };
  }
}

/**
 * A solid grown to where characters stand that are in it with a part of them: by their radius to the
 * sides, and by their height below what they can not walk through. Below others, only their feet count.
 */
function grow(solid: NavSolid, settings: NavMeshSettings, walkable: boolean): NavSolid {
  const { agentRadius: radius, agentHeight, voxelHeight: margin } = settings;
  const below = margin + (walkable ? 0 : agentHeight);
  const planes = solid.planes.slice();
  for (let i = 0; i < planes.length; i += 4) {
    const [x, y, z] = planes.subarray(i, i + 3);
    planes[i + 3] += radius * Math.hypot(x, z) + (y > 0 ? y * margin : -y * below);
  }
  const { min, max } = solid;
  return {
    planes,
    min: [min[0] - radius, min[1] - below, min[2] - radius],
    max: [max[0] + radius, max[1] + margin, max[2] + radius]
  };
}

/** A solid by its triangles in world space, counterclockwise seen from outside. */
function makeSolid(p: Float32Array): NavSolid {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) {
    min[i % 3] = Math.min(min[i % 3], p[i]);
    max[i % 3] = Math.max(max[i % 3], p[i]);
  }
  const planes: number[] = [];
  const known = new Set<string>();
  for (let i = 0; i < p.length; i += 9) {
    const ux = p[i + 3] - p[i];
    const uy = p[i + 4] - p[i + 1];
    const uz = p[i + 5] - p[i + 2];
    const vx = p[i + 6] - p[i];
    const vy = p[i + 7] - p[i + 1];
    const vz = p[i + 8] - p[i + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz);
    if (length === 0) {
      continue;
    }
    const plane = [nx / length, ny / length, nz / length];
    // The other triangles of a face have the same one
    const key = plane.map((c) => Math.round(c * 1e3)).join();
    if (!known.has(key)) {
      known.add(key);
      planes.push(...plane, plane[0] * p[i] + plane[1] * p[i + 1] + plane[2] * p[i + 2]);
    }
  }
  return { planes: new Float32Array(planes), min, max };
}

/** Cells of a height field, from the first to before the last. */
interface CellRange {
  x0: number;
  x1: number;
  z0: number;
  z1: number;
  /** How many triangles they are */
  count: number;
}

/** The cells of a height field touching a square. */
function heightRange(source: HeightSource, x: number, z: number, size: number): CellRange {
  const x0 = Math.max(0, Math.floor((x - source.x) / source.stepX));
  const x1 = Math.min(source.columns - 1, Math.ceil((x + size - source.x) / source.stepX));
  const z0 = Math.max(0, Math.floor((z - source.z) / source.stepZ));
  const z1 = Math.min(source.rows - 1, Math.ceil((z + size - source.z) / source.stepZ));
  return { x0, x1, z0, z1, count: Math.max(0, x1 - x0) * Math.max(0, z1 - z0) * 2 };
}

function writeHeights(source: HeightSource, range: CellRange, out: Float32Array, at: number) {
  const vertex = (column: number, row: number) => {
    out[at++] = source.x + column * source.stepX;
    out[at++] = source.heights[row * source.columns + column];
    out[at++] = source.z + row * source.stepZ;
  };
  for (let row = range.z0; row < range.z1; row++) {
    for (let column = range.x0; column < range.x1; column++) {
      vertex(column, row);
      vertex(column, row + 1);
      vertex(column + 1, row);
      vertex(column + 1, row);
      vertex(column, row + 1);
      vertex(column + 1, row + 1);
    }
  }
  return at;
}

/**
 * Takes together what a nav mesh of a volume is built from.
 *
 * @param warn - Told about what had to be left out, and why.
 *
 * @internal
 */
export async function collectGeometry(volume: NavMeshVolume, warn: (message: string) => void) {
  const geometry = new NavGeometry();
  const bounds = volume.getWorldBounds();
  const settings = volume.getSettings();
  const loads: Promise<void>[] = [];
  const guard = (node: SceneNode, add: () => Promise<void>) => {
    // Its geometry may take some frames to read back
    const held = new DRef(node);
    loads.push(
      add()
        .catch((err) => {
          warn(
            `${node.name || 'A node'} is left out of the nav mesh: ${err instanceof Error ? err.message : err}`
          );
        })
        .finally(() => held.dispose())
    );
  };
  const visit = (node: SceneNode, inherited: NodeWalkability, inMotion: boolean) => {
    const walkability = node.walkability === 'inherit' ? inherited : node.walkability;
    const physics = node.physics;
    // Colliders belong to the nearest body; those of one that moves are not there to stay
    const moving = physics?.character
      ? true
      : physics?.body
        ? physics.body.motionType !== 'static'
        : inMotion;
    // Hidden, it is neither seen nor collided with, unlike nodes below it that are shown
    if (!node.hidden && !moving && walkability !== 'ignored') {
      const walkable = walkability !== 'unwalkable';
      if (volume.source === 'colliders') {
        for (const collider of physics?.colliders ?? []) {
          const fromMesh = collider.shape === 'mesh' || collider.shape === 'convex';
          if (!collider.isTrigger && !(fromMesh && node.isMesh() && !canReach(node, bounds, settings))) {
            guard(node, () => addCollider(geometry, collider, walkable));
          }
        }
      } else if (node.isMesh()) {
        if (canReach(node, bounds, settings)) {
          guard(node, () => addMesh(geometry, node, walkable));
        }
      } else if (node.isClipmapTerrain()) {
        guard(node, () => addTerrain(geometry, node, walkable));
      }
    }
    for (const child of node.children) {
      visit(child, walkability, moving);
    }
  };
  visit(volume.scene!.rootNode, 'walkable', false);
  for (const area of volume.scene!.navAreaVolumes) {
    if (!area.hidden && canReach(area, bounds, settings)) {
      geometry.addArea(area.size, area.worldMatrix, area.walkable ? area.cost : Infinity, area.area);
    }
  }
  await Promise.all(loads);
  return geometry;
}

/** Whether a node is near enough to the box of a nav mesh to matter for it. */
function canReach(node: SceneNode, bounds: AABB, settings: NavMeshSettings) {
  const box = node.getWorldBoundingVolume()?.toAABB();
  if (!box) {
    return true;
  }
  const margin = getTileMargin(settings) + settings.agentHeight;
  return (['x', 'y', 'z'] as const).every(
    (axis) =>
      box.minPoint[axis] <= bounds.maxPoint[axis] + margin &&
      box.maxPoint[axis] >= bounds.minPoint[axis] - margin
  );
}

async function addMesh(geometry: NavGeometry, mesh: Mesh, walkable: boolean) {
  const primitive = mesh.primitive;
  // The shape of these changes all the time, and what is not made of triangles is no ground
  if (
    !primitive ||
    primitive.primitiveType !== 'triangle-list' ||
    mesh.skinBindingName ||
    primitive.getVertexBufferInfo('blendIndices') ||
    mesh.getMorphData()
  ) {
    return;
  }
  const { positions, indices } = await readSharedPrimitiveTriangles(primitive, 0);
  geometry.addTransformed(positions, indices, mesh.worldMatrix, walkable);
}

async function addTerrain(geometry: NavGeometry, terrain: ClipmapTerrain, walkable: boolean) {
  addShape(geometry, buildTerrainShape(terrain, await fetchTerrainGeometry(terrain)), false, walkable);
}

async function addCollider(geometry: NavGeometry, collider: Collider, walkable: boolean) {
  let source: ColliderGeometry | null = null;
  if (colliderNeedsGeometry(collider)) {
    source = await fetchColliderGeometry(collider, getColliderGeometrySource(collider));
  }
  if (!collider.node) {
    return;
  }
  addShape(geometry, buildColliderShape(collider, source), collider.node.worldMatrix.det() < 0, walkable);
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
