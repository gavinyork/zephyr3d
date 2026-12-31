import type { Vector3 } from '@zephyr3d/base';
import { makeInput } from './build';
import type { GroundBox, TileGrid, TileRange } from './geometry';
import { getTileBox, getTilesAround, makeTileGrid } from './geometry';
import type { LoadedNavMesh } from './loaded_nav_mesh';
import type { SceneGround } from './scene_ground';
import { getMark } from './sources';
import type { TileOutput } from './tile_builder';
import type { TileWorkers } from './tile_workers';

/**
 * Keeps a nav mesh up to date with the scene it was built from: tiles in which something has changed are
 * built again in the background, those near characters first, and put in the place of the old ones.
 */
export class TileUpdater {
  private readonly _mesh: LoadedNavMesh;
  private readonly _ground: SceneGround;
  private readonly _workers: TileWorkers;
  private readonly _grid: TileGrid;
  /** Numbers of the tiles that are out of date */
  private readonly _pending: Set<number>;
  /** These in the order they are built in, the next one last; null once there are others */
  private _order: number[] | null;
  /** Those being built */
  private readonly _running: Set<number>;
  private _built: { tile: number; output: TileOutput | null }[];
  private _disposed: boolean;
  private _lastError: string;
  /**
   * Finds out what is not as it was when the nav mesh was built.
   *
   * @param ground - All of the scene as it is now.
   */
  constructor(mesh: LoadedNavMesh, ground: SceneGround, workers: TileWorkers) {
    this._mesh = mesh;
    this._ground = ground;
    this._workers = workers;
    const { boundsMin, boundsMax, settings, sourceMarks } = mesh.data;
    this._grid = makeTileGrid([...boundsMin], [...boundsMax], settings);
    this._pending = new Set();
    this._order = null;
    this._running = new Set();
    this._built = [];
    this._disposed = false;
    this._lastError = '';
    const last = new Map<string, { range: TileRange; count: number }>();
    for (let i = 0; i < sourceMarks.length; i += 3) {
      const [mark, from, to] = sourceMarks.subarray(i, i + 3);
      const range = { x0: from & 0xffff, z0: from >>> 16, x1: to & 0xffff, z1: to >>> 16 };
      const key = keyOf(mark, range);
      last.set(key, { range, count: (last.get(key)?.count ?? 0) + 1 });
    }
    for (const { source, standing, box } of ground.placements()) {
      const range = getTilesAround(this._grid, box);
      const known = range && last.size > 0 && last.get(keyOf(getMark(source, standing), range));
      if (known && known.count > 0) {
        known.count--;
      } else if (range) {
        this.addRange(range);
      }
    }
    for (const { range, count } of last.values()) {
      if (count > 0) {
        this.addRange(range);
      }
    }
  }
  dispose() {
    this._disposed = true;
  }
  /** Whether there is anything that is not in the nav mesh yet. */
  get busy() {
    return this._pending.size > 0 || this._running.size > 0 || this._built.length > 0;
  }
  /** Tells that something has changed in a box. */
  change(box: GroundBox) {
    const range = getTilesAround(this._grid, box);
    if (range) {
      this.addRange(range);
    }
  }
  private addRange({ x0, x1, z0, z1 }: TileRange) {
    const { columns, rows } = this._grid;
    for (let z = z0; z <= Math.min(z1, rows - 1); z++) {
      for (let x = x0; x <= Math.min(x1, columns - 1); x++) {
        this._pending.add(z * columns + x);
      }
    }
    this._order = null;
  }
  /**
   * Takes in the tiles that are ready, and has the next ones built.
   *
   * @param places - Where characters are; what is near them comes first.
   */
  update(places: readonly Vector3[]) {
    for (const { tile, output } of this._built.splice(0)) {
      const x = tile % this._grid.columns;
      const z = Math.floor(tile / this._grid.columns);
      try {
        this._mesh.replaceTile(x, z, output && { x, z, ...output });
      } catch (err) {
        this.fail(err);
      }
    }
    if (this._pending.size === 0 || this._running.size >= this._workers.capacity) {
      return;
    }
    this._order ??= this.sort(places);
    // One that is being built is built again after that
    for (let i = this._order.length - 1; i >= 0 && this._running.size < this._workers.capacity; i--) {
      const tile = this._order[i];
      if (!this._running.has(tile)) {
        this._order.splice(i, 1);
        this._pending.delete(tile);
        this._running.add(tile);
        void this.build(tile);
      }
    }
  }
  /** The tiles that are out of date, the one nearest to any of some places last. */
  private sort(places: readonly Vector3[]) {
    const { boundsMin, settings, columns } = this._grid;
    const width = settings.tileSize * settings.voxelSize;
    return [...this._pending]
      .map((tile) => {
        const x = boundsMin[0] + ((tile % columns) + 0.5) * width;
        const z = boundsMin[2] + (Math.floor(tile / columns) + 0.5) * width;
        const distance = places.reduce(
          (d, place) => Math.min(d, Math.hypot(place.x - x, place.z - z)),
          Infinity
        );
        return { tile, distance };
      })
      .sort((a, b) => (a.distance === b.distance ? b.tile - a.tile : b.distance - a.distance))
      .map(({ tile }) => tile);
  }
  private async build(tile: number) {
    const grid = this._grid;
    try {
      const x = tile % grid.columns;
      const around = this._ground.around(getTileBox(grid, x, Math.floor(tile / grid.columns)));
      const geometry = around instanceof Promise ? await around : around;
      if (this._disposed) {
        return;
      }
      const { kinds, names } = this._mesh.addAreas(geometry.areas);
      const input = makeInput(grid, geometry.divide(grid, kinds, names), tile);
      const output = input && (await this._workers.build(input));
      this._built.push({ tile, output });
    } catch (err) {
      this.fail(err);
    } finally {
      this._running.delete(tile);
    }
  }
  private fail(err: unknown) {
    const error = err instanceof Error ? err.message : `${err}`;
    if (!this._disposed && error !== this._lastError) {
      this._lastError = error;
      console.error(`A part of a nav mesh stays as it was: ${error}`);
    }
  }
}

function keyOf(mark: number, { x0, x1, z0, z1 }: TileRange) {
  return `${mark},${x0},${x1},${z0},${z1}`;
}
