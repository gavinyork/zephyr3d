import { setNavigationWorldFactory } from '@zephyr3d/scene';
import { RecastNavigation } from './nav_world';
import { fetchRecastModule, instantiateRecast } from './recast_loader';
import { NAV_WORKER_URL, RECAST_WASM_URL } from './recast_location';
import { getWorkerLimit } from './tile_workers';

/**
 * Options of {@link initNavigation}.
 *
 * @public
 */
export interface NavigationOptions {
  /**
   * URL of `recast-navigation.wasm.wasm`. Defaults to the copy shipped beside this package's modules,
   * in `dist/recast`.
   */
  wasmUrl?: string;
  /**
   * URL of `nav_worker.js`, the script of the workers that build nav meshes. Defaults to the copy
   * shipped beside this package's modules, in `dist/recast`. Only loaded by {@link buildNavMesh} and for
   * nav meshes that follow the scene.
   */
  workerUrl?: string;
  /**
   * How many workers build the parts of nav meshes that follow the scene, see {@link
   * @zephyr3d/scene!NavMeshVolume.dynamic}; each is only started once it is needed. 0 builds on this
   * thread, which halts the game for the time of a tile. Default: one less than there are processors,
   * at most 4.
   */
  updateWorkers?: number;
  /**
   * The compiled `recast-navigation.wasm.wasm`. When given, it is not fetched. Used by tests and by
   * applications that load it themselves.
   */
  wasmModule?: WebAssembly.Module;
}

/** What is loaded. @internal */
export interface LoadedNavigation {
  module: WebAssembly.Module;
  workerUrl: string;
  updateWorkers: number;
}

let loading: Promise<LoadedNavigation> | null = null;

/**
 * Loads the navigation library and gives scenes their {@link @zephyr3d/scene!Scene.navigation},
 * through which paths are found.
 *
 * @remarks
 * Without it, nav mesh volumes are kept, edited, saved and loaded, but nothing can be asked of them.
 * Loads a WebAssembly module of about 130 KB compressed. Safe to call more than once; later calls
 * wait for the first.
 *
 * ```ts
 * import { initNavigation } from '@zephyr3d/navigation';
 *
 * await initNavigation();
 * const path = scene.navigation.findPath(from, to);
 * ```
 *
 * @public
 */
export async function initNavigation(options?: NavigationOptions): Promise<void> {
  if (!loading) {
    const started = (async () => {
      const module = options?.wasmModule ?? (await fetchRecastModule(options?.wasmUrl ?? RECAST_WASM_URL));
      await instantiateRecast(module);
      const loaded: LoadedNavigation = {
        module,
        workerUrl: options?.workerUrl ?? NAV_WORKER_URL,
        updateWorkers: options?.updateWorkers ?? getWorkerLimit(4)
      };
      setNavigationWorldFactory((scene) => new RecastNavigation(scene, loaded));
      return loaded;
    })();
    loading = started;
    started.catch(() => {
      // Another call may try again
      loading = null;
    });
  }
  await loading;
}

/** What {@link initNavigation} loaded. @internal */
export function getLoadedNavigation(): Promise<LoadedNavigation> {
  if (!loading) {
    return Promise.reject(new Error('Navigation is not loaded; await initNavigation() first'));
  }
  return loading;
}
