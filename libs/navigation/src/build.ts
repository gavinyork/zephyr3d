import type { AABB } from '@zephyr3d/base';
import type { NavMeshSettings, NavMeshTile, NavMeshVolume } from '@zephyr3d/scene';
import { NavMeshData } from '@zephyr3d/scene';
import type { TileDivider, TileGrid } from './geometry';
import { collectGeometry, makeTileGrid, NavGeometry } from './geometry';
import { getLoadedNavigation } from './init';
import type { NavWorkerRequest, NavWorkerResponse } from './nav_worker';
import type { TileInput, TileOutput } from './tile_builder';
import { buildTile } from './tile_builder';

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
}

/** Bits there are to tell the tiles of a nav mesh and the polygons of a tile apart */
const ID_BITS = 22;

/** Bits needed to number as many things. */
function bitsFor(count: number) {
  return Math.ceil(Math.log2(Math.max(1, count)));
}

/**
 * How many bits of a polygon's id tell its tile, and how many the polygon in it.
 *
 * @internal
 */
export function splitIdBits(tileCount: number) {
  const tileBits = bitsFor(tileCount);
  return { tileBits, polygonBits: ID_BITS - tileBits };
}

/**
 * Builds the nav mesh of a volume from the scene as it is now.
 *
 * @remarks
 * Needs {@link initNavigation}. The volume is not changed: set the result as its {@link
 * @zephyr3d/scene#NavMeshVolume.navMesh | navMesh} to use it, or keep it in a file with {@link
 * @zephyr3d/scene#writeZnav}.
 *
 * Objects that move by themselves - those with a rigid body that is not static, and characters - are
 * not part of it, nor are triggers and hidden nodes, which take no part in the simulation either.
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
  if (!volume.attached) {
    throw new Error('The nav mesh volume is in no scene');
  }
  await getLoadedNavigation();
  const settings = volume.getSettings();
  const bounds = volume.getWorldBounds();
  const geometry = await collectGeometry(volume, (message) => console.warn(message));
  return build(geometry, bounds, settings, options);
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
 *   @zephyr3d/scene#NavMeshVolume.getSettings}.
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

async function build(
  geometry: NavGeometry,
  bounds: AABB,
  settings: NavMeshSettings,
  options: NavMeshBuildOptions = {}
) {
  const { minPoint: min, maxPoint: max } = bounds;
  if (!(min.x < max.x && min.y <= max.y && min.z < max.z)) {
    throw new Error('The box of the nav mesh is empty');
  }
  const grid = makeTileGrid([min.x, min.y, min.z], [max.x, max.y, max.z], settings);
  const divider = geometry.divide(grid);
  const count = grid.columns * grid.rows;
  const workers =
    options.workers ?? Math.min(8, Math.max(1, (globalThis.navigator?.hardwareConcurrency ?? 4) - 1));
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
    tiles: built
  });
}

function makeInput(grid: TileGrid, divider: TileDivider, index: number): TileInput | null {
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

/** Starts a worker, also from a script on another site, which browsers only allow by way of an import. */
function startWorker(url: string) {
  if (new URL(url, location.href).origin === location.origin) {
    return new Worker(url, { type: 'module' });
  }
  const script = new Blob([`import ${JSON.stringify(url)};`], { type: 'text/javascript' });
  const scriptUrl = URL.createObjectURL(script);
  const worker = new Worker(scriptUrl, { type: 'module' });
  setTimeout(() => URL.revokeObjectURL(scriptUrl), 60000);
  return worker;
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
  const { module, workerUrl } = await getLoadedNavigation();
  const workers: Worker[] = [];
  let onAbort: (() => void) | null = null;
  try {
    await new Promise<void>((resolve, reject) => {
      onAbort = () => reject(signal!.reason);
      signal?.addEventListener('abort', onAbort);
      let next = 0;
      let running = 0;
      const start = (worker: Worker) => {
        while (next < count) {
          const index = next++;
          const input = makeInput(grid, divider, index);
          if (!input) {
            finish(index, null);
            continue;
          }
          running++;
          worker.onmessage = (e: MessageEvent<NavWorkerResponse>) => {
            running--;
            if (e.data.type === 'error') {
              reject(new Error(e.data.message));
              return;
            }
            try {
              finish(index, e.data.output);
              start(worker);
            } catch (err) {
              reject(err);
            }
          };
          const request: NavWorkerRequest = { type: 'tile', input };
          worker.postMessage(request, [input.triangles.buffer]);
          return;
        }
        if (running === 0) {
          resolve();
        }
      };
      for (let i = 0; i < workerCount && next < count; i++) {
        const worker = startWorker(workerUrl);
        workers.push(worker);
        worker.onerror = (e) => {
          e.preventDefault();
          reject(
            new Error(`A worker building the nav mesh failed: ${e.message || `could not load ${workerUrl}`}`)
          );
        };
        const request: NavWorkerRequest = { type: 'init', module };
        worker.postMessage(request);
        start(worker);
      }
      // Nothing to build in any tile
      if (running === 0) {
        resolve();
      }
    });
  } finally {
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }
    workers.forEach((worker) => worker.terminate());
  }
}
