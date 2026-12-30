import { Vector3 } from '@zephyr3d/base';
import type {
  NavigationWorld,
  NavMeshData,
  NavMeshVolume,
  NavPath,
  NavQueryOptions,
  NavRaycastResult,
  Scene
} from '@zephyr3d/scene';
import type { Outline } from './random_point';
import { clipToCircle, pickPoint } from './random_point';
import { splitIdBits } from './tile_ids';
import {
  Detour,
  NavMesh,
  NavMeshParams,
  NavMeshQuery,
  Raw,
  statusDetail,
  statusSucceed,
  statusToReadableString,
  UnsignedCharArray,
  UnsignedIntArray
} from './recast_bundle';

/** Points asked for at first; more if a path has more */
const PATH_POINTS = 256;
/** Fewest polygons looked at before a search gives up, and the most Detour can keep apart */
const MIN_SEARCH_NODES = 2048;
const MAX_SEARCH_NODES = 65535;
/** Polygons around a point asked for at first; more if there are more */
const AROUND_POLYGONS = 128;

/** Keeps what is just as far as asked for from being lost to rounding, in world units */
const SEARCH_TOLERANCE = 1e-3;

/** A point on a nav mesh: the polygon it is on, and where. */
interface NavLocation {
  mesh: LoadedNavMesh;
  polygon: number;
  point: Vector3;
}

function toVector(p: { x: number; y: number; z: number }) {
  return new Vector3(p.x, p.y, p.z);
}

/** Whether a point is no further from another one than an extent, along each axis. */
function isWithin(point: Vector3, center: Vector3, extent: Vector3) {
  return (['x', 'y', 'z'] as const).every(
    (axis) => Math.abs(point[axis] - center[axis]) <= extent[axis] + SEARCH_TOLERANCE
  );
}

/** A nav mesh in the memory of Detour, ready to be asked. */
class LoadedNavMesh {
  readonly data: NavMeshData;
  readonly query: NavMeshQuery;
  /** Half the box a point is looked for in by default */
  readonly searchExtent: Vector3;
  private readonly _navMesh: NavMesh;
  /** The tiles, which Detour reads in place */
  private readonly _tiles: UnsignedCharArray[];
  constructor(data: NavMeshData) {
    this.data = data;
    this._tiles = [];
    const { agentRadius, agentHeight, voxelSize } = data.settings;
    const side = Math.max(agentRadius * 2, voxelSize * 2);
    this.searchExtent = new Vector3(side, Math.max(agentHeight * 1.5, voxelSize * 2), side);
    this._navMesh = new NavMesh();
    const { tileBits, polygonBits } = splitIdBits(data.tiles.length);
    const [x, y, z] = data.origin;
    const params = NavMeshParams.create({
      orig: { x, y, z },
      tileWidth: data.tileWidth,
      tileHeight: data.tileWidth,
      maxTiles: 1 << tileBits,
      maxPolys: 1 << polygonBits
    });
    if (!this._navMesh.initTiled(params)) {
      this.free();
      throw new Error('Out of memory');
    }
    for (const tile of data.tiles) {
      const bytes = new UnsignedCharArray();
      this._tiles.push(bytes);
      bytes.copy(tile.data);
      const { status } = this._navMesh.addTile(bytes, 0, 0);
      if (!statusSucceed(status)) {
        const reason = statusToReadableString(status);
        this.free();
        throw new Error(`Its tile ${tile.x}, ${tile.z} can not be used (${reason}); build it again`);
      }
    }
    // A search keeps a polygon twice at most, once for each side of the edge of its tile
    const nodes = Math.min(MAX_SEARCH_NODES, Math.max(MIN_SEARCH_NODES, data.polygonCount * 2));
    this.query = new NavMeshQuery(this._navMesh, { maxNodes: nodes });
  }
  private free() {
    this._navMesh.destroy();
    this._tiles.forEach((tile) => tile.destroy());
    this._tiles.length = 0;
  }
  destroy() {
    this.query.destroy();
    this.free();
  }
  /** Where a point is on the nav mesh, or null if there is none around it. */
  locate(point: Vector3, extent = this.searchExtent): NavLocation | null {
    const found = this.query.findNearestPoly(point, { halfExtents: extent });
    if (!found.success || !found.nearestRef) {
      return null;
    }
    const nearest = toVector(found.nearestPoint);
    if (isWithin(nearest, point, extent)) {
      return { mesh: this, polygon: found.nearestRef, point: nearest };
    }
    // Detour looks at every polygon whose box is near, so the nearest one may be further off than
    // asked for while another is not
    let best: NavLocation | null = null;
    let left = Infinity;
    for (const polygon of this.query.queryPolygons(point, extent).polyRefs) {
      const closest = this.query.closestPointOnPoly(polygon, point);
      const candidate = toVector(closest.closestPoint);
      const distance = Vector3.distance(candidate, point);
      if (closest.success && distance < left && isWithin(candidate, point, extent)) {
        left = distance;
        best = { mesh: this, polygon, point: candidate };
      }
    }
    return best;
  }
  /**
   * Goes straight from a location towards a point.
   *
   * @returns How far it gets, 1 or less for an edge in the way, and the polygon it ends on.
   */
  cast(from: NavLocation, end: Vector3) {
    const start = from.point;
    for (let size = PATH_POINTS; ; size *= 4) {
      const passed = new UnsignedIntArray();
      const ray = new Raw.Module.dtRaycastHit();
      try {
        passed.resize(size);
        // The binding has no way to give it room for the polygons it passes, and without them there is
        // no telling on which floor it ends: struct { float t, hitNormal[3]; int hitEdgeIndex; path* }
        Raw.Module.HEAPU32[(Raw.Module.getPointer(ray) >> 2) + 5] = passed.raw.getDataPointer();
        ray.maxPath = size;
        const status = this.query.raw.raycast(
          from.polygon,
          [start.x, start.y, start.z],
          [end.x, end.y, end.z],
          this.query.defaultFilter.raw,
          0,
          ray,
          0
        );
        if (!statusSucceed(status)) {
          return null;
        }
        if (statusDetail(status, Detour.DT_BUFFER_TOO_SMALL)) {
          continue;
        }
        return {
          t: ray.t,
          normal: new Vector3(ray.get_hitNormal(0), ray.get_hitNormal(1), ray.get_hitNormal(2)),
          polygon: ray.pathCount > 0 ? passed.get(ray.pathCount - 1) : from.polygon
        };
      } finally {
        Raw.destroy(ray);
        passed.destroy();
      }
    }
  }
  /** The polygons that can be reached from a location through a circle around it. */
  around(from: NavLocation, radius: number): number[] {
    for (let size = AROUND_POLYGONS; ; size *= 4) {
      const found = this.query.findPolysAroundCircle(from.polygon, from.point, radius, { maxPolys: size });
      if (!found.success) {
        return [];
      }
      if (!statusDetail(found.status, Detour.DT_BUFFER_TOO_SMALL)) {
        return found.resultRefs.slice(0, found.resultCount);
      }
    }
  }
  outline(polygon: number): Outline {
    const { tile, poly } = this._navMesh.getTileAndPolyByRef(polygon);
    return Array.from({ length: poly.vertCount() }, (_, i) => poly.verts(i) * 3).flatMap((v) => [
      tile.verts(v),
      tile.verts(v + 2)
    ]);
  }
  /** Puts a point that is on a polygon seen from above onto its surface. */
  settle(polygon: number, point: Vector3) {
    const { success, height } = this.query.getPolyHeight(polygon, point);
    if (success) {
      point.y = height;
      return point;
    }
    // On its very edge, where the height is that of the edge
    const closest = this.query.closestPointOnPoly(polygon, point);
    return closest.success ? toVector(closest.closestPoint) : point;
  }
}

/**
 * Paths of a scene, found by Detour on the nav meshes its volumes have.
 *
 * @internal
 */
export class RecastNavigation implements NavigationWorld {
  readonly scene: Scene;
  private _disposed: boolean;
  /** What is loaded for each volume, null for a nav mesh that can not be used */
  private readonly _meshes: Map<NavMeshVolume, { data: NavMeshData; loaded: LoadedNavMesh | null }>;
  constructor(scene: Scene) {
    this.scene = scene;
    this._disposed = false;
    this._meshes = new Map();
  }
  get disposed() {
    return this._disposed;
  }
  dispose() {
    this._disposed = true;
    this._meshes.forEach((mesh) => mesh.loaded?.destroy());
    this._meshes.clear();
  }

  findPath(start: Vector3, end: Vector3, options?: NavQueryOptions): NavPath | null {
    let best: NavPath | null = null;
    let left = Infinity;
    for (const mesh of this.choose(start, options)) {
      const from = mesh.locate(start, options?.searchExtent);
      const to = from && mesh.locate(end, options?.searchExtent);
      const path = to && this.pathBetween(from, to);
      if (path) {
        if (path.complete) {
          return path;
        }
        // Where volumes overlap, another one may get nearer
        const gap = Vector3.distance(path.points[path.points.length - 1], to.point);
        if (gap < left) {
          left = gap;
          best = path;
        }
      }
    }
    return best;
  }
  findNearestPoint(point: Vector3, options?: NavQueryOptions): Vector3 | null {
    return this.locate(point, options)?.point ?? null;
  }
  raycast(start: Vector3, end: Vector3, options?: NavQueryOptions): NavRaycastResult | null {
    const from = this.locate(start, options);
    if (!from) {
      return null;
    }
    const ray = from.mesh.cast(from, end);
    if (!ray) {
      return null;
    }
    const hit = ray.t <= 1;
    const point = Vector3.lerp(from.point, end, hit ? ray.t : 1);
    const distance = Math.hypot(point.x - from.point.x, point.z - from.point.z);
    return {
      hit,
      point: from.mesh.settle(ray.polygon, point),
      normal: hit ? ray.normal : null,
      distance
    };
  }
  findRandomPoint(center: Vector3, radius: number, options?: NavQueryOptions): Vector3 | null {
    const from = this.locate(center, options);
    if (!from) {
      return null;
    }
    const { mesh, point } = from;
    const polygons = mesh.around(from, radius);
    const picked = pickPoint(
      polygons.map((polygon) => clipToCircle(mesh.outline(polygon), point.x, point.z, radius))
    );
    return picked ? mesh.settle(polygons[picked.index], new Vector3(picked.x, point.y, picked.z)) : point;
  }

  /** The nav meshes of the scene as they are now, those to try first at the front. */
  private choose(point: Vector3, options?: NavQueryOptions): LoadedNavMesh[] {
    if (this._disposed) {
      return [];
    }
    const volumes = this.scene.navMeshVolumes;
    if (this._meshes.size > 0) {
      for (const [volume, mesh] of this._meshes) {
        if (volume.navMesh !== mesh.data || !volumes.includes(volume)) {
          mesh.loaded?.destroy();
          this._meshes.delete(volume);
        }
      }
    }
    let meshes: LoadedNavMesh[] = [];
    for (const volume of volumes) {
      const data = volume.navMesh;
      if (!data || (options?.volume && options.volume !== volume)) {
        continue;
      }
      let mesh = this._meshes.get(volume);
      if (!mesh) {
        mesh = { data, loaded: null };
        this._meshes.set(volume, mesh);
        try {
          mesh.loaded = new LoadedNavMesh(data);
        } catch (err) {
          // Once, not with every query
          console.error(`The nav mesh of ${volume.name || 'a volume'} can not be used: ${err}`);
        }
      }
      if (mesh.loaded) {
        meshes.push(mesh.loaded);
      }
    }
    const radius = options?.agentRadius;
    if (radius !== undefined && !options?.volume && meshes.length > 1) {
      const sizes = meshes.map((mesh) => mesh.data.settings.agentRadius);
      const fitting = sizes.filter((size) => size >= radius - 1e-4);
      const size = fitting.length > 0 ? Math.min(...fitting) : Math.max(...sizes);
      meshes = meshes.filter((mesh) => mesh.data.settings.agentRadius === size);
    }
    return meshes.filter(({ data, searchExtent }) => {
      const extent = options?.searchExtent ?? searchExtent;
      return (['x', 'y', 'z'] as const).every(
        (axis, i) =>
          point[axis] >= data.boundsMin[i] - extent[axis] && point[axis] <= data.boundsMax[i] + extent[axis]
      );
    });
  }
  /** Where a point is on the first nav mesh that has something around it. */
  private locate(point: Vector3, options?: NavQueryOptions): NavLocation | null {
    for (const mesh of this.choose(point, options)) {
      const found = mesh.locate(point, options?.searchExtent);
      if (found) {
        return found;
      }
    }
    return null;
  }
  private pathBetween(from: NavLocation, to: NavLocation): NavPath | null {
    const { mesh } = from;
    const { query } = mesh;
    let size = PATH_POINTS;
    let corridor = query.findPath(from.polygon, to.polygon, from.point, to.point, { maxPathPolys: size });
    // Cut short when there is no room for all of it
    while (corridor.success && statusDetail(corridor.status, Detour.DT_BUFFER_TOO_SMALL)) {
      corridor.polys.destroy();
      size *= 4;
      corridor = query.findPath(from.polygon, to.polygon, from.point, to.point, { maxPathPolys: size });
    }
    const polygons = Array.from(corridor.polys.toTypedArray());
    corridor.polys.destroy();
    if (!corridor.success || polygons.length === 0) {
      return null;
    }
    // Without a way to the end, it leads to the polygon nearest to it
    const last = polygons[polygons.length - 1];
    const complete = last === to.polygon;
    const end = complete ? to.point : toVector(query.closestPointOnPoly(last, to.point).closestPoint);
    const points = this.corners(mesh, from.point, end, polygons);
    if (!points) {
      return null;
    }
    let length = 0;
    for (let i = 1; i < points.length; i++) {
      length += Vector3.distance(points[i - 1], points[i]);
    }
    return { points, complete, length };
  }
  /** Where the shortest way through polygons turns, start and end included. */
  private corners(mesh: LoadedNavMesh, start: Vector3, end: Vector3, polygons: number[]) {
    for (let size = PATH_POINTS; ; size *= 4) {
      const found = mesh.query.findStraightPath(start, end, polygons, { maxStraightPathPoints: size });
      const { straightPath, straightPathFlags, straightPathRefs, straightPathCount: count } = found;
      try {
        if (!found.success) {
          return null;
        }
        if (statusDetail(found.status, Detour.DT_BUFFER_TOO_SMALL)) {
          continue;
        }
        return Array.from({ length: count }, (_, i) => {
          if (i === 0) {
            return start.clone();
          }
          if (i === count - 1) {
            return end.clone();
          }
          const point = new Vector3(
            straightPath.get(i * 3),
            straightPath.get(i * 3 + 1),
            straightPath.get(i * 3 + 2)
          );
          // Corners come with the height of the outline, which is coarser than that of the surface
          return mesh.settle(straightPathRefs.get(i), point);
        });
      } finally {
        straightPath.destroy();
        straightPathFlags.destroy();
        straightPathRefs.destroy();
      }
    }
  }
}
