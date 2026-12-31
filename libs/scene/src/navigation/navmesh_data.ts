/**
 * What a nav mesh is made for and how finely, see {@link NavMeshVolume}.
 *
 * @public
 */
export interface NavMeshSettings {
  /** Radius of the characters that walk on it, in world units. */
  agentRadius: number;
  /** Height of the characters, in world units: they walk nowhere with less room above the ground. */
  agentHeight: number;
  /** Steepest ground they walk up, in degrees. */
  maxSlope: number;
  /** Highest step they take without jumping, in world units. */
  stepHeight: number;
  /** Width of the voxels the ground is measured with, in world units. */
  voxelSize: number;
  /** Height of the voxels, in world units. */
  voxelHeight: number;
  /** Voxels along each side of a tile, the unit nav meshes are built in. */
  tileSize: number;
}

/**
 * A kind of ground of a {@link NavMeshData} other than the ordinary, see {@link NavAreaVolume}.
 *
 * @public
 */
export interface NavMeshArea {
  /** Its name, empty for one without. */
  name: string;
  /** How many times its length a way through it counts. */
  cost: number;
}

/**
 * One tile of a {@link NavMeshData}.
 *
 * @public
 */
export interface NavMeshTile {
  /** Column of the tile, counted from {@link NavMeshData.origin} along the X axis. */
  x: number;
  /** Row of the tile, counted along the Z axis. */
  z: number;
  /** How many polygons it has. */
  polygonCount: number;
  /** The polygons, as the navigation package wrote them. */
  data: Uint8Array<ArrayBuffer>;
}

/**
 * Parts of a {@link NavMeshData}.
 *
 * @public
 */
export interface NavMeshDataInit {
  settings: NavMeshSettings;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  tiles: NavMeshTile[];
  areas?: NavMeshArea[];
  sourceHash?: string;
  sourceMarks?: Uint32Array;
}

/**
 * A nav mesh: the ground characters of one size can walk on, as polygons in world space, in
 * square tiles.
 *
 * @remarks
 * Made by `buildNavMesh` of `@zephyr3d/navigation`, kept in a `.znav` file and used by the
 * {@link NavMeshVolume} that has it as its {@link NavMeshVolume.navMesh | navMesh}. It only holds
 * the data; paths on it are found through {@link Scene.navigation}. It does not change once made.
 *
 * @public
 */
export class NavMeshData {
  /** What it was made for and how finely. */
  readonly settings: Readonly<NavMeshSettings>;
  /** Lowest corner of the box it was made for, in world space. */
  readonly boundsMin: readonly [number, number, number];
  /** Highest corner of the box it was made for, in world space. */
  readonly boundsMax: readonly [number, number, number];
  /** The tiles that have any ground to walk on. */
  readonly tiles: readonly NavMeshTile[];
  /** The kinds of ground in it, besides the ordinary. */
  readonly areas: readonly Readonly<NavMeshArea>[];
  /**
   * What tells apart the scenes and settings nav meshes are made from, which is how
   * `isNavMeshUpToDate` of `@zephyr3d/navigation` knows about changes. Empty for one that was not
   * made from a scene.
   */
  readonly sourceHash: string;
  /**
   * What it was made from, thing by thing, by which {@link NavMeshVolume.dynamic} knows what is not as it
   * was. Three numbers each: a hash, and the first and the last tile it matters for, whose rows are in
   * the upper 16 bits. Empty for one that was not made from a scene.
   */
  readonly sourceMarks: Uint32Array;
  constructor(init: NavMeshDataInit) {
    this.settings = { ...init.settings };
    this.boundsMin = [...init.boundsMin];
    this.boundsMax = [...init.boundsMax];
    this.tiles = [...init.tiles];
    this.areas = (init.areas ?? []).map((area) => ({ ...area }));
    this.sourceHash = init.sourceHash ?? '';
    this.sourceMarks = init.sourceMarks ?? new Uint32Array(0);
  }
  /** Corner the tiles are counted from, in world space. */
  get origin(): readonly [number, number, number] {
    return this.boundsMin;
  }
  /** Width of a tile in world units. */
  get tileWidth() {
    return this.settings.tileSize * this.settings.voxelSize;
  }
  /** How many polygons all tiles have. */
  get polygonCount() {
    return this.tiles.reduce((n, tile) => n + tile.polygonCount, 0);
  }
  /** Size of all tiles in bytes. */
  get byteLength() {
    return this.tiles.reduce((n, tile) => n + tile.data.byteLength, 0);
  }
}
