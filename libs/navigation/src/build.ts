import type { AABB } from '@zephyr3d/base';
import type { NavMeshSettings, NavMeshTile, NavMeshVolume } from '@zephyr3d/scene';
import { NavMeshData } from '@zephyr3d/scene';
import type { TileDivider, TileGrid } from './geometry';
import { EVERYWHERE, getTilesAround, makeTileGrid, NavGeometry } from './geometry';
import { getLoadedNavigation } from './init';
import type { CollectedGeometry } from './sources';
import { collectGeometry } from './sources';
import type { TileInput, TileOutput } from './tile_builder';
import { buildTile } from './tile_builder';
import { splitIdBits } from './tile_ids';
import { getWorkerLimit, TileWorkers } from './tile_workers';

/**
 * Options of building a nav mesh.
 *
 * @public
 */
export interface NavMeshBuildOptions {
  /**
   * How many tiles are built at the same time, each by a worker. 0 builds on this thread, which
   * halts the page for the time of a tile. Default: one less than there are processors, at most 8.
   */
  workers?: number;
  /** Stops the build, which then fails with the reason of the signal. */
  signal?: AbortSignal;
  /** Called after each tile with how many of them are done. */
  onProgress?: (done: number, total: number) => void;
  /** Told what has to be left out of the nav mesh, and why. Default: `console.warn`. */
  onWarning?: (message: string) => void;
}

/**
 * Builds the nav mesh of a volume from the scene as it is now.
 *
 * @remarks
 * Needs {@link initNavigation}. The volume is not changed: set the result as its {@link
 * @zephyr3d/scene!NavMeshVolume.navMesh | navMesh} to use it, or keep it in a file with {@link
 * @zephyr3d/scene!writeZnav}.
 *
 * Objects that move by themselves - those with a rigid body that is not static, and characters - are
 * not part of it, not even as an 'obstacle' (see {@link @zephyr3d/scene!SceneNode.walkability}), nor are
 * triggers and hidden nodes, which take no part in the simulation either.
 * What can not be used, such as a mesh collider without a mesh, is left out with a warning.
 *
 * Meshes are hollow, as in the simulation: where one has room for a character inside, there is ground
 * inside too, though no way leads to it. The other shapes are solid.
 *
 * @param volume - The volume, in a scene.
 * @throws If there is too much ground for one nav mesh, which larger voxels help with.
 *
 * @public
 */
export async function buildNavMesh(
  volume: NavMeshVolume,
  options?: NavMeshBuildOptions
): Promise<NavMeshData> {
  await getLoadedNavigation();
  if (!volume.attached) {
    throw new Error('The nav mesh volume is in no scene');
  }
  const settings = volume.getSettings();
  const bounds = volume.getWorldBounds();
  const collected = await collectGeometry(volume, options?.onWarning ?? ((message) => console.warn(message)));
  return build(collected.geometry, bounds, settings, options, collected.marks);
}

/**
 * Whether the nav mesh of a volume is still what {@link buildNavMesh} would make of the scene and of
 * the settings of the volume now.
 *
 * @remarks
 * Goes through all the geometry the nav mesh is made from, which is a small part of the work of
 * building it but not for every frame.
 *
 * @param volume - The volume, in a scene.
 * @returns False too for a volume without a nav mesh, or with one that was not made by {@link
 *   buildNavMesh}.
 *
 * @public
 */
export async function isNavMeshUpToDate(volume: NavMeshVolume): Promise<boolean> {
  const navMesh = volume.navMesh;
  if (!navMesh?.sourceHash || !volume.attached) {
    return false;
  }
  const grid = gridOf(volume.getWorldBounds(), volume.getSettings());
  const { geometry } = await collectGeometry(volume, () => {});
  return geometry.hash(grid) === navMesh.sourceHash;
}

/**
 * Builds a nav mesh from triangles instead of a scene, for levels that are made in code.
 *
 * @remarks
 * Needs {@link initNavigation}.
 *
 * @param positions - Vertices in world space, xyz each.
 * @param indices - Three per triangle, counterclockwise seen from where one stands on it.
 * @param bounds - Where characters can walk, in world space.
 * @param settings - What it is for and how finely; those of a volume are a start, see {@link
 *   @zephyr3d/scene!NavMeshVolume.getSettings}.
 *
 * @public
 */
export async function buildNavMeshFromTriangles(
  positions: Float32Array,
  indices: Uint32Array,
  bounds: AABB,
  settings: NavMeshSettings,
  options?: NavMeshBuildOptions
): Promise<NavMeshData> {
  await getLoadedNavigation();
  const geometry = new NavGeometry();
  geometry.addTriangles(positions, indices, true);
  return build(geometry, bounds, settings, options);
}

function gridOf({ minPoint: min, maxPoint: max }: AABB, settings: NavMeshSettings) {
  return makeTileGrid([min.x, min.y, min.z], [max.x, max.y, max.z], settings);
}

async function build(
  geometry: NavGeometry,
  bounds: AABB,
  settings: NavMeshSettings,
  options: NavMeshBuildOptions = {},
  marks: CollectedGeometry['marks'] | null = null
) {
  const { minPoint: min, maxPoint: max } = bounds;
  if (!(min.x < max.x && min.y <= max.y && min.z < max.z)) {
    throw new Error('The box of the nav mesh is empty');
  }
  const grid = gridOf(bounds, settings);
  const sourceHash = marks ? geometry.hash(grid) : '';
  const areas = geometry.areas;
  const divider = geometry.divide(grid);
  const count = grid.columns * grid.rows;
  const workers = options.workers ?? getWorkerLimit(8);
  const tiles = new Array<NavMeshTile | null>(count).fill(null);
  options.signal?.throwIfAborted();
  let done = 0;
  const finish = (index: number, output: TileOutput | null) => {
    if (output) {
      tiles[index] = { x: index % grid.columns, z: Math.floor(index / grid.columns), ...output };
    }
    options.onProgress?.(++done, count);
  };
  if (workers > 0) {
    await buildInWorkers(grid, divider, count, Math.min(workers, count), options.signal, finish);
  } else {
    for (let i = 0; i < count; i++) {
      const input = makeInput(grid, divider, i);
      finish(i, input && buildTile(input));
      // Lets the page live on between tiles
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      options.signal?.throwIfAborted();
    }
  }
  const built = tiles.filter((tile): tile is NavMeshTile => !!tile);
  const { polygonBits } = splitIdBits(built.length);
  const most = built.reduce((n, tile) => Math.max(n, tile.polygonCount), 0);
  if (polygonBits < 1 || most > 1 << polygonBits) {
    throw new Error(
      `The nav mesh is too large: ${built.length} tiles of up to ${most} polygons. Make its voxels larger, or its box smaller`
    );
  }
  return new NavMeshData({
    settings,
    boundsMin: grid.boundsMin,
    boundsMax: grid.boundsMax,
    tiles: built,
    areas,
    sourceHash,
    sourceMarks: packMarks(grid, marks ?? [])
  });
}

/** The marks of what matters for any tile, as a nav mesh keeps them. @internal */
export function packMarks(grid: TileGrid, marks: CollectedGeometry['marks']) {
  const packed: number[] = [];
  for (const { mark, box } of marks) {
    const range = getTilesAround(grid, box ?? EVERYWHERE);
    if (range) {
      packed.push(mark, range.x0 | (range.z0 << 16), range.x1 | (range.z1 << 16));
    }
  }
  return new Uint32Array(packed);
}

/** What a tile is built from, or null if there is nothing. @internal */
export function makeInput(grid: TileGrid, divider: TileDivider, index: number): TileInput | null {
  const x = index % grid.columns;
  const z = Math.floor(index / grid.columns);
  const content = divider.get(x, z);
  return (
    content && {
      x,
      z,
      settings: grid.settings,
      boundsMin: grid.boundsMin,
      boundsMax: grid.boundsMax,
      ...content
    }
  );
}

/** Builds tiles, each by the next worker that has nothing to do. */
async function buildInWorkers(
  grid: TileGrid,
  divider: TileDivider,
  count: number,
  workerCount: number,
  signal: AbortSignal | undefined,
  finish: (index: number, output: TileOutput | null) => void
) {
  const workers = new TileWorkers(await getLoadedNavigation(), workerCount);
  let onAbort: (() => void) | null = null;
  try {
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal!.reason);
      signal?.addEventListener('abort', onAbort);
      signal?.throwIfAborted();
    });
    let next = 0;
    const work = async () => {
      while (next < count) {
        const index = next++;
        const input = makeInput(grid, divider, index);
        finish(index, input && (await workers.build(input)));
      }
    };
    await Promise.race([aborted, Promise.all(Array.from({ length: workerCount }, work))]);
  } finally {
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }
    workers.destroy();
  }
}
