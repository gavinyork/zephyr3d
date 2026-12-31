import type { NavMeshSettings } from '@zephyr3d/scene';
import type { RecastCompactHeightfield, RecastHeightfield } from './recast_bundle';
import {
  allocCompactHeightfield,
  allocContourSet,
  allocHeightfield,
  allocPolyMesh,
  allocPolyMeshDetail,
  buildCompactHeightfield,
  buildContours,
  buildDistanceField,
  buildPolyMesh,
  buildPolyMeshDetail,
  buildRegions,
  createHeightfield,
  createNavMeshData,
  erodeWalkableArea,
  filterLedgeSpans,
  filterLowHangingWalkableObstacles,
  filterWalkableLowHeightSpans,
  freeCompactHeightfield,
  freeContourSet,
  freeHeightfield,
  freePolyMesh,
  freePolyMeshDetail,
  markBoxArea,
  markWalkableTriangles,
  NavMeshCreateParams,
  rasterizeTriangles,
  Raw,
  Recast,
  RecastBuildContext,
  TriangleAreasArray,
  TrianglesArray,
  VerticesArray
} from './recast_bundle';
import { GROUND_FLAG } from './areas';

/**
 * A convex shape that is solid: its triangles only give its surface, and there may be room for a
 * character inside.
 *
 * @internal
 */
export interface NavSolid {
  /** Outward normal and distance from the origin of each of its faces, in world space */
  planes: Float32Array;
  /** The box around it */
  min: readonly [number, number, number];
  max: readonly [number, number, number];
}

/**
 * Where the ground is of another kind than the ordinary.
 *
 * @internal
 */
export interface TileArea {
  /** What characters stand in the area whose feet are in it */
  solid: NavSolid;
  /** The kind of ground, or 0 where one can not walk */
  number: number;
  /** Flag of its name */
  flags: number;
}

/**
 * What a tile is built from.
 *
 * @internal
 */
export interface TileInput {
  /** Column and row of the tile */
  x: number;
  z: number;
  settings: NavMeshSettings;
  /** The box the nav mesh is for, in world space; tiles are counted from its lowest corner */
  boundsMin: readonly [number, number, number];
  boundsMax: readonly [number, number, number];
  /**
   * Triangles touching the tile or the margin around it (see {@link getTileMargin}), nine floats
   * each, in world space, counterclockwise seen from outside. Building the tile changes them
   */
  triangles: Float32Array<ArrayBuffer>;
  /** How many of them, counted from the end, can not be walked on whatever their slope */
  unwalkableCount: number;
  /** What of them is solid and touches the tile, as far as a character fits into it */
  solids: readonly NavSolid[];
  /** The areas that touch the tile; where several overlap, the last one counts */
  areas: readonly TileArea[];
}

/**
 * A tile as {@link buildTile} makes it.
 *
 * @internal
 */
export interface TileOutput {
  data: Uint8Array<ArrayBuffer>;
  polygonCount: number;
}

/** Highest a span of voxels can start or end */
const MAX_VOXEL_HEIGHT = 8191;
/** Regions with less ground than this many voxels are dropped: none, as a character can stand on any */
const MIN_REGION_VOXELS = 0;
/** Regions with less ground than a square of this many voxels are joined with others if possible */
const MERGE_REGION_SIZE = 20;
/** How far the outline may be from the voxels it follows, in voxels */
const MAX_SIMPLIFICATION_ERROR = 1.3;
/** Longest edge along walls, in radii of the characters */
const MAX_EDGE_LENGTH = 40;
/** Distance between the points the height is measured at, and its error, in voxels */
const DETAIL_SAMPLE_DISTANCE = 6;
const DETAIL_SAMPLE_ERROR = 1;
/** How far above the ground its voxels end on average, in voxels, as they are filled when it touches them */
const SURFACE_LIFT = 0.5;
/** Most vertices of a polygon, fixed by Detour */
const VERTICES_PER_POLYGON = 6;
/** Keeps sizes that are a whole number of voxels from being rounded to the next one */
const EPSILON = 1e-3;

/** The settings in voxels. */
function inVoxels(settings: NavMeshSettings) {
  return {
    radius: Math.ceil(settings.agentRadius / settings.voxelSize - EPSILON),
    height: Math.max(3, Math.ceil(settings.agentHeight / settings.voxelHeight - EPSILON)),
    step: Math.floor(settings.stepHeight / settings.voxelHeight + EPSILON)
  };
}

/** Voxels around a tile that are measured with it: what the radius takes away comes from there too */
function borderVoxels(settings: NavMeshSettings) {
  return inVoxels(settings).radius + 3;
}

/**
 * How far around a tile triangles count for it, in world units.
 *
 * @internal
 */
export function getTileMargin(settings: NavMeshSettings) {
  return borderVoxels(settings) * settings.voxelSize;
}

function fail(input: TileInput, what: string): never {
  throw new Error(`Could not build nav mesh tile ${input.x}, ${input.z}: ${what}`);
}

/**
 * Builds a tile of a nav mesh: voxelizes the triangles, keeps the voxels characters can stand on
 * and traces them as polygons. The steps are those of the tiled mesh sample that comes with
 * Recast (Mononen, "Recast & Detour", recastnavigation).
 *
 * @returns The tile, or null if there is no ground to walk on.
 * @throws If there is too much for a tile.
 *
 * @internal
 */
export function buildTile(input: TileInput): TileOutput | null {
  const { settings, boundsMin, boundsMax, triangles } = input;
  const triangleCount = triangles.length / 9;
  if (triangleCount === 0) {
    return null;
  }
  const { voxelSize, voxelHeight, tileSize } = settings;
  const voxels = inVoxels(settings);
  const border = borderVoxels(settings);
  const size = tileSize + border * 2;
  let low = Infinity;
  let high = -Infinity;
  for (let i = 1; i < triangles.length; i += 3) {
    triangles[i] -= SURFACE_LIFT * voxelHeight;
    low = Math.min(low, triangles[i]);
    high = Math.max(high, triangles[i]);
  }
  // Heights are counted in steps from the bottom of the volume in every tile, so that the edges of
  // neighbours meet; only the part of them the tile has something in is measured
  const levelOf = (y: number) => (y - boundsMin[1]) / voxelHeight;
  /** Where the span of ground at the bottom and at the top of the volume ends */
  const lowest = Math.ceil(-SURFACE_LIFT);
  const highest = Math.ceil(levelOf(boundsMax[1]) - SURFACE_LIFT + EPSILON);
  const bottom = Math.max(Math.floor(levelOf(low)), lowest) - 1;
  const top = Math.min(Math.ceil(levelOf(high)), highest + voxels.height) + 1;
  if (top <= bottom) {
    return null;
  }
  if (top - bottom > MAX_VOXEL_HEIGHT) {
    const most = Math.floor(MAX_VOXEL_HEIGHT * voxelHeight);
    fail(
      input,
      `the ground spans more than ${most} units in height; make the volume lower or its voxels larger`
    );
  }
  const tileWidth = tileSize * voxelSize;
  const min: [number, number, number] = [
    boundsMin[0] + input.x * tileWidth - border * voxelSize,
    boundsMin[1] + bottom * voxelHeight,
    boundsMin[2] + input.z * tileWidth - border * voxelSize
  ];
  const max: [number, number, number] = [
    min[0] + size * voxelSize,
    boundsMin[1] + top * voxelHeight,
    min[2] + size * voxelSize
  ];

  const context = new RecastBuildContext();
  const cleanup: (() => void)[] = [() => context.destroy()];
  const own = <T>(value: T, free: (value: T) => void) => {
    cleanup.push(() => free(value));
    return value;
  };
  try {
    /** Voxels of a run of the triangles, and which of these can be walked on */
    const voxelize = (
      first: number,
      count: number,
      walkable: 'none' | 'flat' | 'all',
      target: RecastHeightfield
    ) => {
      if (count === 0) {
        return;
      }
      const vertices = own(new VerticesArray(), (a) => a.destroy());
      vertices.copy(triangles.subarray(first * 9, (first + count) * 9));
      const indices = own(new TrianglesArray(), (a) => a.destroy());
      const order = new Int32Array(count * 3);
      for (let i = 0; i < order.length; i++) {
        order[i] = i;
      }
      indices.copy(order);
      const areas = own(new TriangleAreasArray(), (a) => a.destroy());
      areas.resize(count);
      if (walkable === 'flat') {
        markWalkableTriangles(context, settings.maxSlope, vertices, count * 3, indices, count, areas);
      } else if (walkable === 'all') {
        areas.copy(new Uint8Array(count).fill(Recast.RC_WALKABLE_AREA));
      }
      if (!rasterizeTriangles(context, vertices, count * 3, indices, areas, count, target, voxels.step)) {
        fail(input, 'out of memory');
      }
    };
    const allocate = () => {
      const heightfield = own(allocHeightfield(), freeHeightfield);
      if (!createHeightfield(context, heightfield, size, size, min, max, voxelSize, voxelHeight)) {
        fail(input, 'out of memory');
      }
      return heightfield;
    };

    const solid = allocate();
    const walkableCount = triangleCount - input.unwalkableCount;
    voxelize(0, walkableCount, 'flat', solid);
    voxelize(walkableCount, input.unwalkableCount, 'none', solid);
    filterLowHangingWalkableObstacles(context, voxels.step, solid);
    filterLedgeSpans(context, voxels.height, voxels.step, solid);
    filterWalkableLowHeightSpans(context, voxels.height, solid);

    const open = own(allocCompactHeightfield(), freeCompactHeightfield);
    if (!buildCompactHeightfield(context, voxels.height, voxels.step, solid, open)) {
      fail(input, 'out of memory');
    }
    if (input.unwalkableCount > 0) {
      const heightfield = allocate();
      voxelize(walkableCount, input.unwalkableCount, 'all', heightfield);
      const unwalkable = own(allocCompactHeightfield(), freeCompactHeightfield);
      if (!buildCompactHeightfield(context, 1, 0, heightfield, unwalkable)) {
        fail(input, 'out of memory');
      }
      excludeSurface(open, unwalkable, size);
    }
    for (const solid of input.solids) {
      // There is nothing in the way of a character standing in one, no surface either: it is inside as
      // a whole or not at all
      markInside(open, solid, size, min, voxelSize, voxelHeight, voxels.height / 2, Recast.RC_NULL_AREA);
    }
    if (!erodeWalkableArea(context, voxels.radius, open)) {
      fail(input, 'out of memory');
    }
    // The volume ends where it ends rather than like at a wall, so this comes after the radius was
    // taken away
    excludeOutside(context, open, min, [size, top - bottom], {
      right: Math.round((boundsMax[0] - min[0]) / voxelSize),
      front: Math.round((boundsMax[2] - min[2]) / voxelSize),
      bottom: lowest - bottom,
      top: highest - bottom,
      voxelSize,
      voxelHeight
    });
    for (const { solid, number } of input.areas) {
      markInside(open, solid, size, min, voxelSize, voxelHeight, 0, number || Recast.RC_NULL_AREA);
    }

    if (
      !buildDistanceField(context, open) ||
      !buildRegions(context, open, border, MIN_REGION_VOXELS, MERGE_REGION_SIZE ** 2)
    ) {
      fail(input, 'out of memory');
    }
    const contours = own(allocContourSet(), freeContourSet);
    const maxEdge = Math.floor((settings.agentRadius * MAX_EDGE_LENGTH) / voxelSize);
    if (
      !buildContours(
        context,
        open,
        MAX_SIMPLIFICATION_ERROR,
        maxEdge,
        contours,
        Recast.RC_CONTOUR_TESS_WALL_EDGES
      )
    ) {
      fail(input, 'its outline could not be traced');
    }
    const polygons = own(allocPolyMesh(), freePolyMesh);
    if (!buildPolyMesh(context, contours, VERTICES_PER_POLYGON, polygons)) {
      fail(input, 'too many vertices; make the voxels larger');
    }
    const polygonCount = polygons.npolys();
    if (polygonCount === 0) {
      return null;
    }
    const detail = own(allocPolyMeshDetail(), freePolyMeshDetail);
    if (
      !buildPolyMeshDetail(
        context,
        polygons,
        open,
        DETAIL_SAMPLE_DISTANCE * voxelSize,
        DETAIL_SAMPLE_ERROR * voxelHeight,
        detail
      )
    ) {
      fail(input, 'its heights could not be measured');
    }
    // Recast puts these one voxel higher than the corners of the polygons, which Detour takes from
    // the polygons themselves: flat ground would have bumps
    for (let i = 0; i < detail.nverts(); i++) {
      detail.raw.set_verts(i * 3 + 1, detail.verts(i * 3 + 1) - voxelHeight);
    }
    const flags = new Map(input.areas.map((area) => [area.number, area.flags]));
    for (let i = 0; i < polygonCount; i++) {
      const area = polygons.areas(i);
      const number = area === Recast.RC_WALKABLE_AREA ? 0 : area;
      polygons.setAreas(i, number);
      polygons.setFlags(i, GROUND_FLAG | (number ? flags.get(number)! : 0));
    }

    const params = own(new NavMeshCreateParams(), (p) => p.destroy());
    params.setPolyMeshCreateParams(polygons);
    params.setPolyMeshDetailCreateParams(detail);
    params.setWalkableHeight(settings.agentHeight);
    params.setWalkableRadius(settings.agentRadius);
    params.setWalkableClimb(settings.stepHeight);
    params.setCellSize(voxelSize);
    params.setCellHeight(voxelHeight);
    params.setBuildBvTree(true);
    params.setTileX(input.x);
    params.setTileY(input.z);
    const result = createNavMeshData(params);
    if (!result.success) {
      fail(input, 'too many vertices; make the voxels larger');
    }
    const data = result.navMeshData.toTypedArray() as Uint8Array<ArrayBuffer>;
    result.navMeshData.destroy();
    return { data, polygonCount };
  } finally {
    while (cleanup.length > 0) {
      cleanup.pop()!();
    }
  }
}

/**
 * The ground in the columns of a heightfield, read where it is in memory: the binding would make an
 * object of every voxel. Only good until something else is allocated.
 */
function readGround(open: RecastCompactHeightfield) {
  const { HEAPU16, HEAPU32, getPointer } = Raw.Module;
  // struct rcCompactCell { unsigned index : 24, count : 8; }
  const cells = getPointer(open.raw.get_cells(0)) >> 2;
  // struct rcCompactSpan { unsigned short y, reg; unsigned con : 24, h : 8; }
  const spans = getPointer(open.raw.get_spans(0)) >> 1;
  return {
    first: (cell: number) => HEAPU32[cells + cell] & 0xffffff,
    count: (cell: number) => HEAPU32[cells + cell] >>> 24,
    height: (span: number) => HEAPU16[spans + span * 4]
  };
}

/** Takes the ground away where it is that of `unwalkable`. */
function excludeSurface(open: RecastCompactHeightfield, unwalkable: RecastCompactHeightfield, size: number) {
  const ground = readGround(open);
  const other = readGround(unwalkable);
  for (let cell = 0; cell < size * size; cell++) {
    const otherFirst = other.first(cell);
    const otherLast = otherFirst + other.count(cell);
    if (otherFirst === otherLast) {
      continue;
    }
    const first = ground.first(cell);
    for (let i = first; i < first + ground.count(cell); i++) {
      for (let j = otherFirst; j < otherLast; j++) {
        if (Math.abs(ground.height(i) - other.height(j)) <= 1) {
          open.raw.set_areas(i, Recast.RC_NULL_AREA);
        }
      }
    }
  }
}

/**
 * Makes the ground that is inside a solid ground of another kind, or none.
 *
 * @param lift - How far above the ground it has to be inside, in voxels.
 */
function markInside(
  open: RecastCompactHeightfield,
  solid: NavSolid,
  size: number,
  min: readonly [number, number, number],
  voxelSize: number,
  voxelHeight: number,
  lift: number,
  area: number
) {
  const ground = readGround(open);
  const { planes } = solid;
  const first = (axis: 0 | 2) => Math.max(0, Math.floor((solid.min[axis] - min[axis]) / voxelSize));
  const last = (axis: 0 | 2) => Math.min(size - 1, Math.floor((solid.max[axis] - min[axis]) / voxelSize));
  for (let row = first(2); row <= last(2); row++) {
    const z = min[2] + (row + 0.5) * voxelSize;
    for (let column = first(0); column <= last(0); column++) {
      const x = min[0] + (column + 0.5) * voxelSize;
      const cell = row * size + column;
      const start = ground.first(cell);
      for (let i = start; i < start + ground.count(cell); i++) {
        const y = min[1] + (ground.height(i) + lift) * voxelHeight;
        let inside = y > solid.min[1] && y < solid.max[1];
        for (let p = 0; inside && p < planes.length; p += 4) {
          inside = planes[p] * x + planes[p + 1] * y + planes[p + 2] * z < planes[p + 3];
        }
        if (inside && open.raw.get_areas(i) !== Recast.RC_NULL_AREA) {
          open.raw.set_areas(i, area);
        }
      }
    }
  }
}

/** Takes the ground away outside of the volume, which `edges` gives in voxels from `min`. */
function excludeOutside(
  context: RecastBuildContext,
  open: RecastCompactHeightfield,
  min: readonly [number, number, number],
  [size, height]: readonly [number, number],
  edges: { right: number; front: number; bottom: number; top: number; voxelSize: number; voxelHeight: number }
) {
  // Voxel by voxel, so given by the middles of the first and the last one
  const exclude = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => {
    if (x0 <= x1 && y0 <= y1 && z0 <= z1) {
      const corner = (x: number, y: number, z: number): [number, number, number] => [
        min[0] + (x + 0.5) * edges.voxelSize,
        min[1] + (y + 0.5) * edges.voxelHeight,
        min[2] + (z + 0.5) * edges.voxelSize
      ];
      markBoxArea(context, corner(x0, y0, z0), corner(x1, y1, z1), Recast.RC_NULL_AREA, open);
    }
  };
  const last = size - 1;
  exclude(edges.right, last, 0, height, 0, last);
  exclude(0, last, 0, height, edges.front, last);
  exclude(0, last, 0, edges.bottom - 1, 0, last);
  exclude(0, last, edges.top + 1, height, 0, last);
}
