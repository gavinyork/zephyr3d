import type { Nullable } from '@zephyr3d/base';
import type { NavLink, NavMeshData, NavMeshVolume, PropertyValue, Scene } from '@zephyr3d/scene';
import { getEngine, writeZnav } from '@zephyr3d/scene';
import { buildNavMesh, isNavMeshUpToDate } from '@zephyr3d/navigation';
import { CompositeCommand } from '../command';
import type { Command, CommandManager } from '../command';
import { eventBus } from '../eventbus';
import { PropertyEditCommand } from '../../commands/scenecommands';
import { whileHolding } from '../../helpers/misc';
import { currentAssetPath, occupiedPathError, writeAsset } from './assetfiles';
import { AssetReferenceService } from './assetreferences';
import { ProjectService } from './project';

/** Milliseconds without a change after which nav meshes are compared with the scene */
const QUIET_TIME = 700;
/** Least time between two comparisons, as a multiple of the time the last one took */
const REST_FACTOR = 10;
/** Milliseconds between two looks at the links */
const LINK_INTERVAL = 250;

/**
 * How the nav mesh of a volume stands: it has none, was not compared with the scene yet, is what the
 * scene would give now, or is out of date.
 */
export type NavMeshState = 'none' | 'unknown' | 'current' | 'outdated';

/**
 * How a link stands: it is turned off or hidden, there is no nav mesh yet, both ends are on one, or it
 * can not be used where it is.
 */
export type NavLinkState = 'off' | 'unknown' | 'connected' | 'apart';

/** What came out of building the nav mesh of one volume */
export type NavMeshBuildResult = {
  volume: NavMeshVolume;
  /** File of the nav mesh, empty if there is none */
  path: string;
  /** The nav mesh it has now */
  navMesh: Nullable<NavMeshData>;
  /** Whether it was up to date and left as it was */
  skipped: boolean;
  milliseconds: number;
  /** What had to be left out, and why */
  warnings: string[];
  error: Nullable<string>;
};

export type NavMeshBuildRequest = {
  /** Where to keep the nav mesh, for one volume only, instead of where it is or beside the scene */
  path?: string;
  /** Builds those that are up to date too */
  force?: boolean;
  signal?: AbortSignal;
  onProgress?: (message: string, done: number, total: number) => void;
};

/** The scene being edited */
export type NavMeshContext = {
  scene: Nullable<Scene>;
  /** Its file, beside which new nav meshes are kept; empty while it is not saved */
  scenePath: string;
  commands: CommandManager;
};

/**
 * Builds the nav meshes of the scene being edited, and tells which of them are out of date.
 */
export class NavMeshService {
  private static _scene: Nullable<Scene> = null;
  /** Counts what may have changed the scene */
  private static _changes = 0;
  private static _commandRevision = -1;
  private static _changedAt = 0;
  private static _nextCheck = 0;
  private static _checking = false;
  private static _building = false;
  private static _listening = false;
  private static _states: WeakMap<
    NavMeshVolume,
    { navMesh: NavMeshData; changes: number; state: 'current' | 'outdated' }
  > = new WeakMap();
  private static _linkStates: WeakMap<NavLink, NavLinkState> = new WeakMap();
  private static _nextLinkCheck = 0;
  /** Gives the scene being edited, set by the scene view */
  static context: Nullable<() => NavMeshContext> = null;
  /** Told when the state of a volume or link has become another one */
  static onStateChanged: Nullable<(node: NavMeshVolume | NavLink) => void> = null;

  static get building() {
    return this._building;
  }
  /** How the nav mesh of a volume of the edited scene stands, as far as known */
  static getState(volume: NavMeshVolume): NavMeshState {
    if (!volume.navMesh) {
      return 'none';
    }
    const known = this._states.get(volume);
    return known && known.navMesh === volume.navMesh ? known.state : 'unknown';
  }
  /** How a link of the edited scene stood a moment ago */
  static getLinkState(link: NavLink): NavLinkState {
    return this._linkStates.get(link) ?? 'unknown';
  }
  /** Looks how the links of a scene stand now, which nothing tells when a node above them moves */
  static checkLinks(scene: Scene) {
    const isBuilt = scene.navLinks.length > 0 && scene.navMeshVolumes.some((volume) => !!volume.navMesh);
    const navigation = isBuilt ? scene.navigation : null;
    for (const link of scene.navLinks) {
      const state =
        !link.enabled || link.hidden
          ? 'off'
          : !navigation
            ? 'unknown'
            : navigation.isLinkConnected(link)
              ? 'connected'
              : 'apart';
      if (state !== this.getLinkState(link)) {
        this._linkStates.set(link, state);
        this.onStateChanged?.(link);
      }
    }
  }
  /**
   * Compares the nav meshes with the scene once it was left alone for a moment after a change.
   * Called every frame.
   */
  static update() {
    const context = this.context?.();
    if (!context) {
      return;
    }
    const { scene, commands } = context;
    if (!this._listening) {
      this._listening = true;
      eventBus.on('scene_changed', () => this.noteChange());
    }
    if (scene !== this._scene) {
      this._scene = scene;
      this.noteChange();
    }
    // Agents stay where they are put, and nav meshes as they were built, until the game runs
    if (scene && scene.navMeshVolumes.length > 0 && scene.navigation?.enabled) {
      scene.navigation.enabled = false;
    }
    // Undoing and redoing are not reported as changes of the scene
    if (commands.revision !== this._commandRevision) {
      this._commandRevision = commands.revision;
      this.noteChange();
    }
    const now = performance.now();
    if (scene && now >= this._nextLinkCheck) {
      this._nextLinkCheck = now + LINK_INTERVAL;
      this.checkLinks(scene);
    }
    if (
      !scene ||
      this._checking ||
      this._building ||
      commands.busy ||
      now < this._nextCheck ||
      now - this._changedAt < QUIET_TIME
    ) {
      return;
    }
    const volume = scene.navMeshVolumes.find((volume) => {
      const known = this._states.get(volume);
      return !!volume.navMesh && (known?.navMesh !== volume.navMesh || known.changes !== this._changes);
    });
    if (volume) {
      void this.check(volume);
    }
  }
  private static noteChange() {
    this._changes++;
    this._changedAt = performance.now();
  }
  /** Compares the nav mesh of a volume with the scene now */
  static async check(volume: NavMeshVolume): Promise<NavMeshState> {
    const navMesh = volume.navMesh;
    if (!navMesh) {
      return 'none';
    }
    const changes = this._changes;
    const started = performance.now();
    let state: 'current' | 'outdated' = 'outdated';
    this._checking = true;
    try {
      state = (await whileHolding([volume], () => isNavMeshUpToDate(volume))) ? 'current' : 'outdated';
    } catch (err) {
      console.error(`Could not compare the nav mesh of ${volume.name} with the scene: ${err}`);
    } finally {
      this._checking = false;
    }
    const ended = performance.now();
    this._nextCheck = ended + (ended - started) * REST_FACTOR;
    const before = this.getState(volume);
    this._states.set(volume, { navMesh, changes, state });
    if (this.getState(volume) !== before) {
      this.onStateChanged?.(volume);
    }
    return state;
  }

  /**
   * Builds the nav meshes of volumes, keeps them in files and gives them to the volumes, in one step
   * to undo.
   *
   * @throws The reason of the signal once it is aborted. Nothing is written then.
   */
  static build(
    volumes: readonly NavMeshVolume[],
    request: NavMeshBuildRequest = {}
  ): Promise<NavMeshBuildResult[]> {
    return whileHolding(volumes, () => this.buildHeld(volumes, request));
  }
  private static async buildHeld(volumes: readonly NavMeshVolume[], request: NavMeshBuildRequest) {
    const context = this.context?.();
    if (!context) {
      throw new Error('No scene is being edited');
    }
    if (this._building) {
      throw new Error('Nav meshes are being built already');
    }
    this._building = true;
    try {
      const results: NavMeshBuildResult[] = [];
      for (const [i, volume] of volumes.entries()) {
        const label = `Nav mesh of ${volume.name || 'a volume'}${volumes.length > 1 ? ` (${i + 1} of ${volumes.length})` : ''}`;
        const result: NavMeshBuildResult = {
          volume,
          path: this.pathOf(volume),
          navMesh: volume.navMesh,
          skipped: false,
          milliseconds: 0,
          warnings: [],
          error: null
        };
        results.push(result);
        request.onProgress?.(label, 0, 1);
        try {
          if (!request.force && !request.path && result.path && (await isNavMeshUpToDate(volume))) {
            result.skipped = true;
            continue;
          }
          const started = performance.now();
          result.navMesh = await buildNavMesh(volume, {
            signal: request.signal,
            onProgress: (done, total) => request.onProgress?.(label, done, total),
            onWarning: (message) => result.warnings.push(message)
          });
          result.milliseconds = Math.round(performance.now() - started);
        } catch (err) {
          request.signal?.throwIfAborted();
          result.navMesh = volume.navMesh;
          result.error = err instanceof Error ? err.message : String(err);
        }
      }
      const commands: Command<void>[] = [];
      for (const result of results) {
        if (!result.skipped && !result.error) {
          try {
            const command = await this.keep(result, request.path ?? '', context.scenePath);
            if (command) {
              commands.push(command);
            }
          } catch (err) {
            result.navMesh = result.volume.navMesh;
            result.error = err instanceof Error ? err.message : String(err);
          }
        }
      }
      if (commands.length > 0) {
        await context.commands.execute<unknown>(
          commands.length === 1 ? commands[0] : new CompositeCommand('Build nav meshes', commands)
        );
        eventBus.dispatchEvent('scene_changed');
      }
      for (const { volume, navMesh, error } of results) {
        if (!error && navMesh) {
          // The command, and a file written over, leave it to be loaded
          volume.navMesh = navMesh;
          this._states.set(volume, { navMesh, changes: this._changes, state: 'current' });
        }
      }
      eventBus.dispatchEvent('refresh_properties');
      return results;
    } finally {
      this._building = false;
    }
  }
  /** File of the nav mesh of a volume, empty if there is none */
  static pathOf(volume: NavMeshVolume) {
    const path = volume.navMesh && getEngine().resourceManager.getAssetId(volume.navMesh);
    return path ? currentAssetPath(path) : '';
  }
  /**
   * Writes the nav mesh that was built to its file
   * @returns What sets it as that of the volume, or null if the volume has that file already
   */
  private static async keep(result: NavMeshBuildResult, wanted: string, scenePath: string) {
    const { volume, navMesh } = result;
    const old = result.path;
    const path = wanted || (await this.choosePath(volume, old, scenePath));
    await writeAsset(path, writeZnav(navMesh!));
    const { resourceManager } = getEngine();
    resourceManager.assetManager.invalidateAsset(path);
    result.navMesh = await resourceManager.fetchNavMesh(path);
    result.path = path;
    if (path === old) {
      return null;
    }
    const property = resourceManager.getPropertyByName('/NavMeshVolume/NavMesh')!;
    const value = (path: string): Required<PropertyValue> => ({
      num: [0, 0, 0, 0],
      str: [path],
      bool: [false],
      object: []
    });
    return new PropertyEditCommand(volume, property, value(old), value(path), 'Build nav mesh');
  }
  /**
   * Where the nav mesh of a volume goes: where it is, unless something else uses that file too, such
   * as a copy of the volume or of the scene, or beside the scene.
   */
  private static async choosePath(volume: NavMeshVolume, old: string, scenePath: string) {
    const vfs = ProjectService.VFS;
    if (old) {
      const shared =
        (volume.scene?.navMeshVolumes ?? []).some(
          (other) => other !== volume && this.pathOf(other) === old
        ) ||
        (await AssetReferenceService.findReferencers([old])).some(
          ({ path }) => !scenePath || path !== currentAssetPath(scenePath)
        );
      if (!shared) {
        return old;
      }
    }
    if (!scenePath) {
      throw new Error('Save the scene first: its nav meshes are kept beside it');
    }
    const name = (volume.name || 'NavMesh').replace(/[^\p{L}\p{N}_-]+/gu, '');
    const stem = vfs.join(
      vfs.dirname(scenePath),
      `${vfs.basename(scenePath, vfs.extname(scenePath))}.${name || 'NavMesh'}`
    );
    for (let index = 0; ; index++) {
      const candidate = `${stem}${index > 0 ? `_${index}` : ''}.znav`;
      if (!occupiedPathError(candidate) && !(await vfs.exists(candidate))) {
        return candidate;
      }
    }
  }
}
