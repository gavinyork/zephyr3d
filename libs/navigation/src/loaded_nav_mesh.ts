import { Vector3 } from '@zephyr3d/base';
import type { NavLink, NavMeshArea, NavMeshTile, NavPath, NavPathLink } from '@zephyr3d/scene';
import { NavMeshData } from '@zephyr3d/scene';
import { getAreaNames, getNameFlag, LINK_FLAG, MAX_AREA_ID, MAX_AREA_NAMES, MAX_GROUND_AREAS } from './areas';
import { makeTileGrid } from './geometry';
import type { AreaCosts } from './nav_filters';
import { NavFilters } from './nav_filters';
import { NavCrowd } from './nav_crowd';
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
import type { Outline } from './random_point';
import { addConnections } from './tile_links';

/** Points asked for at first; more if a path has more */
const PATH_POINTS = 256;
/** Fewest polygons looked at before a search gives up, and the most Detour can keep apart */
const MIN_SEARCH_NODES = 2048;
/** Links a search has room for besides the polygons */
const LINK_NODES = 1024;
const MAX_SEARCH_NODES = 65535;
/** Polygons expected in a tile that is still to come */
const POLYGONS_PER_TILE = 24;
/** Polygons around a point asked for at first; more if there are more */
const AROUND_POLYGONS = 128;

/** Keeps what is just as far as asked for from being lost to rounding, in world units */
const SEARCH_TOLERANCE = 1e-3;

/** A point on a nav mesh: the polygon it is on, and where. */
export interface NavLocation {
  mesh: LoadedNavMesh;
  polygon: number;
  point: Vector3;
}

/** A link of the scene as it is now, in world space. Another object once anything of it has changed. */
export interface LinkPlacement {
  readonly link: NavLink;
  readonly start: Vector3;
  readonly end: Vector3;
  readonly twoWay: boolean;
  readonly cost: number;
  readonly area: string;
}

/** A link that both ends of are on a nav mesh. */
export interface NavConnection {
  readonly placement: LinkPlacement;
  /** Its ends on the nav mesh, and the tiles they are in */
  readonly start: Vector3;
  readonly end: Vector3;
  from: TileSlot;
  to: TileSlot;
}

/** A tile in the memory of Detour. */
interface TileSlot {
  readonly tile: NavMeshTile;
  /** What Detour calls it, also after it was taken out and put back */
  readonly ref: number;
  /** Its data, which Detour reads in place */
  bytes: UnsignedCharArray;
  /** The connections that start in it, in the order of their polygons */
  connections: NavConnection[];
  /** How many connections of other tiles end in it */
  landings: number;
}

/** A part of a way that stays on the ground, up to a link or the end. */
export interface NavLeg {
  /** The polygons it leads through */
  polygons: number[];
  /** Its corners, start and end included */
  points: Vector3[];
  /** The link it leads to, and where that comes down; null for the last leg */
  next: { connection: NavConnection; landing: Vector3 } | null;
  /** From its end to the end of the whole way */
  left: number;
}

/** A way through a nav mesh. */
export interface NavRoute {
  mesh: LoadedNavMesh;
  legs: NavLeg[];
  path: NavPath;
}

/** Where a leg enters a polygon, and how far it is from there to the end of the leg. */
export interface NavCrossing {
  point: Vector3;
  left: number;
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

function isSamePlace(a: NavMeshTile, b: NavMeshTile) {
  return a.x === b.x && a.z === b.z;
}

/** A nav mesh in the memory of Detour, ready to be asked. */
export class LoadedNavMesh {
  /** What it was loaded from; its tiles may have been replaced since, see {@link LoadedNavMesh.current} */
  readonly data: NavMeshData;
  /** Whether tiles can be replaced */
  readonly isDynamic: boolean;
  readonly query: NavMeshQuery;
  /** Half the box a point is looked for in by default */
  readonly searchExtent: Vector3;
  readonly filters: NavFilters;
  private readonly _navMesh: NavMesh;
  /** The tiles by their number, which is part of the ids of their polygons */
  private readonly _tiles: Map<number, TileSlot>;
  /** The kinds of ground, numbered from 1, and the names of these and of links in the order of their flags */
  private _areas: NavMeshArea[];
  private _names: string[];
  private _current: NavMeshData | null;
  private _revision: number;
  /** Bits of an id that tell the polygon in its tile, above which are those of the tile */
  private readonly _polygonBits: number;
  private readonly _tileMask: number;
  /** What the links came to that it was last given, null for those that do not reach it */
  private _connections: Map<LinkPlacement, NavConnection | null>;
  private _placements: readonly LinkPlacement[];
  /** Links whose ends have to be looked up again, as the ground there is another one */
  private readonly _loose: Set<LinkPlacement>;
  /** The kinds of links, numbered from the highest number down */
  private _linkKinds: NavMeshArea[];
  private _crowd: NavCrowd | null;
  private _destroyed: boolean;
  constructor(data: NavMeshData, isDynamic = false) {
    this.data = data;
    this.isDynamic = isDynamic;
    this._areas = [...data.areas];
    this._names = getAreaNames(data.areas);
    this._current = data;
    this._revision = 0;
    this._loose = new Set();
    this._crowd = null;
    this._destroyed = false;
    this._tiles = new Map();
    this._connections = new Map();
    this._placements = [];
    this._linkKinds = [];
    this.filters = new NavFilters();
    this.filters.setKinds(this._areas, [], this._names);
    const { agentRadius, agentHeight, voxelSize } = data.settings;
    const side = Math.max(agentRadius * 2, voxelSize * 2);
    this.searchExtent = new Vector3(side, Math.max(agentHeight * 1.5, voxelSize * 2), side);
    this._navMesh = new NavMesh();
    let capacity = data.tiles.length;
    if (isDynamic) {
      const { columns, rows } = makeTileGrid([...data.boundsMin], [...data.boundsMax], data.settings);
      capacity = columns * rows;
    }
    const { tileBits, polygonBits } = splitIdBits(capacity);
    this._polygonBits = polygonBits;
    this._tileMask = (1 << tileBits) - 1;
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
      const failure = this.addTile(tile);
      if (failure) {
        this.free();
        throw new Error(`Its tile ${tile.x}, ${tile.z} can not be used (${failure}); build it again`);
      }
    }
    // A search keeps a polygon twice at most, once for each side of the edge of its tile
    const polygons = Math.max(data.polygonCount, isDynamic ? capacity * POLYGONS_PER_TILE : 0);
    const nodes = Math.min(MAX_SEARCH_NODES, Math.max(MIN_SEARCH_NODES, polygons * 2 + LINK_NODES));
    this.query = new NavMeshQuery(this._navMesh, { maxNodes: nodes });
  }
  /** Has Detour take a tile in where there is none, and returns why that failed, if it did */
  private addTile(tile: NavMeshTile): string | null {
    if (tile.polygonCount > 1 << this._polygonBits) {
      return 'too many polygons';
    }
    const bytes = new UnsignedCharArray();
    bytes.copy(tile.data);
    const { status, tileRef } = this._navMesh.addTile(bytes, 0, 0);
    if (!statusSucceed(status)) {
      bytes.destroy();
      return statusToReadableString(status);
    }
    this._tiles.set(this.tileNumber(tileRef), { tile, ref: tileRef, bytes, connections: [], landings: 0 });
    return null;
  }
  private removeTile(ref: number) {
    Raw.destroy(this._navMesh.removeTile(ref).raw);
  }
  private free() {
    this._navMesh.destroy();
    this._tiles.forEach(({ bytes }) => bytes.destroy());
    this._tiles.clear();
    this.filters.destroy();
  }
  get destroyed() {
    return this._destroyed;
  }
  destroy() {
    this._destroyed = true;
    this._crowd?.destroy();
    this._crowd = null;
    this.query.destroy();
    this.free();
  }
  /** Who walks on it, or null if nobody has yet. */
  get crowd() {
    return this._crowd;
  }
  /** Who walks on it, ready to be joined. */
  getCrowd() {
    this._crowd ??= new NavCrowd(this._navMesh, this.filters);
    this._crowd.straighten = this._areas.length === 0;
    return this._crowd;
  }
  /** Another number once a tile was replaced. */
  get revision() {
    return this._revision;
  }
  /** The nav mesh as it is now, the same object until something changes. */
  get current(): NavMeshData {
    if (!this._current) {
      const { settings, boundsMin, boundsMax } = this.data;
      this._current = new NavMeshData({
        settings,
        boundsMin: [...boundsMin],
        boundsMax: [...boundsMax],
        tiles: [...this._tiles.values()].map(({ tile }) => tile).sort((a, b) => a.z - b.z || a.x - b.x),
        areas: this._areas
      });
    }
    return this._current;
  }
  /** Whether a polygon is there still, as it was. */
  isValid(polygon: number) {
    return this._navMesh.isValidPolyRef(polygon);
  }
  /**
   * Takes in the kinds of ground a tile to come has.
   *
   * @returns All there are, in the order they are numbered in, and the names in that of their flags.
   * @throws If there are more than there are numbers for.
   */
  addAreas(areas: readonly NavMeshArea[]) {
    const added = areas.filter(
      ({ name, cost }) => !this._areas.some((area) => area.name === name && area.cost === cost)
    );
    if (added.length > 0) {
      const kinds = [...this._areas, ...added];
      const names = this.withNames(added);
      if (kinds.length > MAX_GROUND_AREAS || names.length > MAX_AREA_NAMES) {
        throw new Error('too many kinds of ground; give some area volumes the same cost and name');
      }
      this._areas = kinds;
      this._names = names;
      this.filters.setKinds(kinds, this._linkKinds, names);
      this._crowd?.resetFilters();
    }
    return { kinds: this._areas, names: this._names };
  }
  /** All names with those of some more kinds, which go to the end: the others have their flags already */
  private withNames(areas: readonly NavMeshArea[]) {
    return [...new Set([...this._names, ...getAreaNames(areas)])];
  }
  /**
   * Puts another tile in the place of the one there is, or none. The polygons of the others keep their
   * ids. Links are only led to it by the next {@link LoadedNavMesh.setLinks}.
   *
   * @throws If it can not be used; there is none then.
   */
  replaceTile(x: number, z: number, tile: NavMeshTile | null) {
    for (const [number, slot] of this._tiles) {
      if (slot.tile.x === x && slot.tile.z === z) {
        this.removeTile(slot.ref);
        slot.bytes.destroy();
        this._tiles.delete(number);
        break;
      }
    }
    const failure = tile && this.addTile(tile);
    this._revision++;
    this._current = null;
    const { data, searchExtent } = this;
    const near = (point: Vector3) => {
      const column = (point.x - data.origin[0]) / data.tileWidth;
      const row = (point.z - data.origin[2]) / data.tileWidth;
      const margin = (searchExtent.x + SEARCH_TOLERANCE) / data.tileWidth;
      return column >= x - margin && column <= x + 1 + margin && row >= z - margin && row <= z + 1 + margin;
    };
    for (const placement of this._placements) {
      if (near(placement.start) || near(placement.end)) {
        this._loose.add(placement);
      }
    }
    if (failure) {
      throw new Error(`tile ${x}, ${z} can not be used (${failure})`);
    }
  }
  private tileNumber(ref: number) {
    return (ref >>> this._polygonBits) & this._tileMask;
  }

  /**
   * Takes over the links of the scene. Only the tiles are touched in which something has changed, and
   * the polygons of the ground keep their ids, so that who is on a way can go on.
   */
  setLinks(placements: readonly LinkPlacement[]) {
    if (placements === this._placements && this._loose.size === 0) {
      return;
    }
    this._placements = placements;
    const last = this._connections;
    this._connections = new Map(
      placements.map((placement) => {
        const known = last.get(placement);
        return [
          placement,
          known === undefined || this._loose.has(placement) ? this.connect(placement, known) : known
        ];
      })
    );
    this._loose.clear();
    const connections = [...this._connections.values()].filter((connection) => !!connection);
    const isRenumbered = this.updateLinkKinds(connections);
    const starting = new Map<TileSlot, NavConnection[]>();
    const landing = new Map<TileSlot, number>();
    for (const connection of connections) {
      const { from, to } = connection;
      starting.set(from, [...(starting.get(from) ?? []), connection]);
      if (from !== to) {
        landing.set(to, (landing.get(to) ?? 0) + 1);
      }
    }
    for (const slot of this._tiles.values()) {
      const own = starting.get(slot) ?? [];
      const landings = landing.get(slot) ?? 0;
      if (
        landings !== slot.landings ||
        own.length !== slot.connections.length ||
        own.some((connection, i) => connection !== slot.connections[i]) ||
        (isRenumbered && own.length > 0)
      ) {
        slot.connections = own;
        slot.landings = landings;
        this.reload(slot);
      }
    }
  }
  /** Whether a link can be used between places of this nav mesh. */
  isConnected(placement: LinkPlacement) {
    const known = this._connections.get(placement);
    return !!(known === undefined ? this.connect(placement) : known);
  }
  /** Whether a connection is there still, as it was. */
  hasConnection(connection: NavConnection) {
    return this._connections.get(connection.placement) === connection;
  }
  /**
   * Looks up the ends of a link.
   *
   * @param known - What it came to before, which stays the same if its ends are where they were.
   * @returns Null if there is no ground around an end or they are too far apart.
   */
  private connect(placement: LinkPlacement, known?: NavConnection | null): NavConnection | null {
    const { agentHeight, stepHeight, voxelSize } = this.data.settings;
    const { x: side } = this.searchExtent;
    // Not on another floor than it was put on
    const extent = new Vector3(side, Math.max(agentHeight / 2, stepHeight, voxelSize * 2), side);
    const start = this.locate(placement.start, extent);
    const end = this.locate(placement.end, extent);
    if (!start || !end || Vector3.distance(start.point, end.point) < voxelSize) {
      return null;
    }
    const from = this._tiles.get(this.tileNumber(start.polygon))!;
    const to = this._tiles.get(this.tileNumber(end.polygon))!;
    // Detour looks for the other end in the tiles around only
    if (Math.max(Math.abs(to.tile.x - from.tile.x), Math.abs(to.tile.z - from.tile.z)) > 1) {
      return null;
    }
    if (
      known &&
      Vector3.distance(known.start, start.point) <= SEARCH_TOLERANCE &&
      Vector3.distance(known.end, end.point) <= SEARCH_TOLERANCE &&
      isSamePlace(known.from.tile, from.tile) &&
      isSamePlace(known.to.tile, to.tile)
    ) {
      known.from = from;
      known.to = to;
      return known;
    }
    return { placement, start: start.point, end: end.point, from, to };
  }
  /** Numbers the kinds of links, and tells whether that has changed */
  private updateLinkKinds(connections: readonly NavConnection[]) {
    const kinds = new Map(
      connections.map(({ placement: { cost, area } }) => [`${cost} ${area}`, { name: area, cost }])
    );
    const last = this._linkKinds;
    this._linkKinds = [...kinds].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, kind]) => kind);
    const isSame =
      last.length === this._linkKinds.length &&
      last.every(({ name, cost }, i) => name === this._linkKinds[i].name && cost === this._linkKinds[i].cost);
    if (isSame) {
      return false;
    }
    this._names = this.withNames(this._linkKinds);
    if (this._areas.length + this._linkKinds.length > MAX_AREA_ID || this._names.length > MAX_AREA_NAMES) {
      console.error(
        `Navigation: too many kinds of links; there is room for ${MAX_AREA_NAMES} names and ${MAX_AREA_ID} different costs with those of the ground. Give some links the same`
      );
    }
    this.filters.setKinds(this._areas, this._linkKinds, this._names);
    return true;
  }
  /** Has Detour read a tile again with the connections it has now */
  private reload(slot: TileSlot) {
    const { tile, connections, landings } = slot;
    this.removeTile(slot.ref);
    slot.bytes.destroy();
    slot.bytes = new UnsignedCharArray();
    slot.bytes.copy(
      connections.length === 0 && landings === 0
        ? tile.data
        : addConnections(
            tile.data,
            connections.map(({ placement: { cost, area, twoWay }, start, end, to }) => {
              const kind = this._linkKinds.findIndex((kind) => kind.cost === cost && kind.name === area);
              const number = MAX_AREA_ID - kind;
              return {
                start,
                end,
                offset: [to.tile.x - tile.x, to.tile.z - tile.z] as const,
                twoWay,
                area: number > this._areas.length ? number : 0,
                flags: LINK_FLAG | getNameFlag(this._names, area)
              };
            }),
            landings,
            this.data.settings.voxelSize
          )
    );
    const { status } = this._navMesh.addTile(slot.bytes, 0, slot.ref);
    if (!statusSucceed(status) && connections.length > 0) {
      console.error(
        `Navigation: ${connections.length} links are too many for one tile (${statusToReadableString(status)})`
      );
      slot.connections = [];
      slot.bytes.copy(tile.data);
      this._navMesh.addTile(slot.bytes, 0, slot.ref);
    }
  }
  /** The connection a polygon stands for, or null for ground. */
  private connectionOf(polygon: number) {
    const slot = this._tiles.get(this.tileNumber(polygon))!;
    const index = polygon & ((1 << this._polygonBits) - 1);
    return slot.connections[index - slot.tile.polygonCount] ?? null;
  }

  /** Where a point is on the nav mesh, or null if there is none around it. */
  locate(point: Vector3, extent = this.searchExtent, costs?: AreaCosts): NavLocation | null {
    const filter = this.filters.get(costs).ground;
    const found = this.query.findNearestPoly(point, { filter, halfExtents: extent });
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
    for (const polygon of this.query.queryPolygons(point, extent, { filter }).polyRefs) {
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
  cast(from: NavLocation, end: Vector3, costs?: AreaCosts) {
    const start = from.point;
    const filter = this.filters.get(costs).ground;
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
          filter.raw,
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
  /** The polygons that can be reached on foot from a location through a circle around it. */
  around(from: NavLocation, radius: number, costs?: AreaCosts): number[] {
    const filter = this.filters.get(costs).ground;
    for (let size = AROUND_POLYGONS; ; size *= 4) {
      const options = { filter, maxPolys: size };
      const found = this.query.findPolysAroundCircle(from.polygon, from.point, radius, options);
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
  /**
   * The cheapest way between two locations, or one that ends as near as possible.
   *
   * @param avoided - Links it is not to lead over.
   */
  route(
    from: NavLocation,
    to: NavLocation,
    costs?: AreaCosts,
    avoided?: ReadonlySet<NavLink>
  ): NavRoute | null {
    const open = avoided?.size ? this.shut(avoided) : null;
    try {
      return this.findRoute(from, to, costs);
    } finally {
      open?.();
    }
  }
  /** Closes some links to searches, which are the same for everyone, until the function returned is called. */
  private shut(links: ReadonlySet<NavLink>) {
    const closed: { polygon: number; flags: number }[] = [];
    for (const connection of this._connections.values()) {
      if (connection && links.has(connection.placement.link)) {
        const { connections, tile, ref } = connection.from;
        const index = connections.indexOf(connection);
        if (index >= 0) {
          // The number of its first polygon is that of the tile
          const polygon = ref + tile.polygonCount + index;
          closed.push({ polygon, flags: this._navMesh.getPolyFlags(polygon).flags });
          this._navMesh.setPolyFlags(polygon, 0);
        }
      }
    }
    return () => closed.forEach(({ polygon, flags }) => this._navMesh.setPolyFlags(polygon, flags));
  }
  private findRoute(from: NavLocation, to: NavLocation, costs?: AreaCosts): NavRoute | null {
    const { query } = this;
    const filter = this.filters.get(costs).ways;
    let size = PATH_POINTS;
    const search = () =>
      query.findPath(from.polygon, to.polygon, from.point, to.point, { filter, maxPathPolys: size });
    let corridor = search();
    // Cut short when there is no room for all of it
    while (corridor.success && statusDetail(corridor.status, Detour.DT_BUFFER_TOO_SMALL)) {
      corridor.polys.destroy();
      size *= 4;
      corridor = search();
    }
    const polygons = Array.from(corridor.polys.toTypedArray());
    corridor.polys.destroy();
    // One that gets nowhere may end on a link
    while (polygons.length > 0 && this.connectionOf(polygons[polygons.length - 1])) {
      polygons.pop();
    }
    if (!corridor.success || polygons.length === 0) {
      return null;
    }
    // Without a way to the end, it leads to the polygon nearest to it
    const last = polygons[polygons.length - 1];
    const complete = last === to.polygon;
    const end = complete ? to.point : toVector(query.closestPointOnPoly(last, to.point).closestPoint);
    const legs: NavLeg[] = [];
    const points: Vector3[] = [];
    const links: NavPathLink[] = [];
    let start = from.point;
    let first = 0;
    for (let i = 1; i <= polygons.length; i++) {
      const connection = i < polygons.length ? this.connectionOf(polygons[i]) : null;
      if (!connection && i < polygons.length) {
        continue;
      }
      let next: NavLeg['next'] = null;
      let goal = end;
      if (connection) {
        // Entered from the polygon its start is on, unless it is taken the other way around
        const ends = this._navMesh.getOffMeshConnectionPolyEndPoints(polygons[i - 1], polygons[i]);
        const back =
          Vector3.distance(toVector(ends.start), connection.start) >
          Vector3.distance(toVector(ends.start), connection.end);
        goal = back ? connection.end : connection.start;
        next = { connection, landing: back ? connection.start : connection.end };
      }
      const run = polygons.slice(first, i);
      const corners = this.corners(start, goal, run);
      if (!corners) {
        return null;
      }
      points.push(...corners);
      legs.push({ polygons: run, points: corners, next, left: 0 });
      if (next) {
        links.push({ link: next.connection.placement.link, index: points.length - 1 });
        start = next.landing;
        first = i + 1;
      }
    }
    let length = 0;
    for (let i = legs.length - 1; i >= 0; i--) {
      const { points: corners, next } = legs[i];
      if (next) {
        length += Vector3.distance(corners[corners.length - 1], next.landing);
      }
      legs[i].left = length;
      for (let j = 1; j < corners.length; j++) {
        length += Vector3.distance(corners[j - 1], corners[j]);
      }
    }
    return { mesh: this, legs, path: { points, links, complete, length } };
  }
  /** Where the shortest way through polygons turns, start and end included. */
  private corners(start: Vector3, end: Vector3, polygons: number[]) {
    for (let size = PATH_POINTS; ; size *= 4) {
      const found = this.query.findStraightPath(start, end, polygons, { maxStraightPathPoints: size });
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
          return this.settle(straightPathRefs.get(i), point);
        });
      } finally {
        straightPath.destroy();
        straightPathFlags.destroy();
        straightPathRefs.destroy();
      }
    }
  }
  /** Where a leg of a way enters each of its polygons but the first. */
  crossings({ polygons, points }: NavLeg): NavCrossing[] {
    const start = points[0];
    const end = points[points.length - 1];
    for (let size = PATH_POINTS; ; size *= 4) {
      const found = this.query.findStraightPath(start, end, polygons, {
        maxStraightPathPoints: size,
        straightPathOptions: Detour.DT_STRAIGHTPATH_ALL_CROSSINGS
      });
      const { straightPath, straightPathFlags, straightPathRefs, straightPathCount: count } = found;
      try {
        if (!found.success) {
          return [];
        }
        if (statusDetail(found.status, Detour.DT_BUFFER_TOO_SMALL)) {
          continue;
        }
        const crossings: NavCrossing[] = [];
        const point = (i: number) =>
          new Vector3(straightPath.get(i * 3), straightPath.get(i * 3 + 1), straightPath.get(i * 3 + 2));
        let left = 0;
        let next = point(count - 1);
        // From the end, so that of several points where it enters a polygon the first one is kept
        const entered = new Map(polygons.map((polygon, i) => [polygon, i]));
        for (let i = count - 2; i > 0; i--) {
          const at = point(i);
          left += Vector3.distance(at, next);
          next = at;
          const index = entered.get(straightPathRefs.get(i));
          if (index) {
            crossings[index - 1] = { point: at, left };
          }
        }
        return crossings;
      } finally {
        straightPath.destroy();
        straightPathFlags.destroy();
        straightPathRefs.destroy();
      }
    }
  }
}
