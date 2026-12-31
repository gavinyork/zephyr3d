import type { Nullable, Vector3 } from '@zephyr3d/base';
import type { Scene } from '../scene/scene';
import type { NavLink } from './nav_link';
import type { NavMeshData } from './navmesh_data';
import type { NavMeshVolume } from './navmesh_volume';

/**
 * Who asks, and how far off the nav mesh the given points may be.
 *
 * @public
 */
export interface NavQueryOptions {
  /**
   * Radius of the character asking, for scenes with nav meshes for several sizes: the one made for
   * the smallest characters that are at least as large is used, or the largest there is. Without
   * it, the nav meshes around the point are tried in the order of the scene.
   */
  agentRadius?: number;
  /** Uses the nav mesh of this volume and no other. */
  volume?: Nullable<NavMeshVolume>;
  /**
   * How far a given point may be from the nav mesh, along each axis in both directions, in world
   * units. By default twice the radius the nav mesh is made for to the sides, and one and a half
   * times the height up and down.
   */
  searchExtent?: Vector3;
  /**
   * What kinds of ground and links cost who asks, by their name, instead of what they are set to:
   * `{ water: 1, lava: Infinity }` for someone who swims as well as walks and never enters lava. See
   * {@link NavAreaVolume.cost} and {@link NavLink.cost}.
   */
  areaCosts?: Readonly<Record<string, number>>;
}

/**
 * Where a {@link NavPath} leads over a link.
 *
 * @public
 */
export interface NavPathLink {
  link: NavLink;
  /** Which point of the path is on this side of the link; the next one is on the other side. */
  index: number;
}

/**
 * A way from one point to another, see {@link NavigationWorld.findPath}.
 *
 * @public
 */
export interface NavPath {
  /**
   * The corners of the way, first the start and last the end, on the nav mesh. Straight between
   * them seen from above; the ground may rise and fall on the way.
   */
  points: Vector3[];
  /** The links it leads over, in order. */
  links: NavPathLink[];
  /** Whether it leads to the end asked for. Otherwise it leads as near to it as one can walk. */
  complete: boolean;
  /** How long it is from corner to corner, in world units. */
  length: number;
}

/**
 * How far one can walk straight ahead, see {@link NavigationWorld.raycast}.
 *
 * @public
 */
export interface NavRaycastResult {
  /** Whether an edge of the nav mesh is in the way. */
  hit: boolean;
  /** Where the edge is, or the end if there is none, on the nav mesh. */
  point: Vector3;
  /** Horizontal direction the edge faces, towards where one can walk; null without a hit. */
  normal: Nullable<Vector3>;
  /** How far the point is from the start, along the ground plane. */
  distance: number;
}

/**
 * Finds ways through a scene on its nav meshes, and walks the {@link NavAgent}s on them: {@link
 * Scene.navigation}.
 *
 * @remarks
 * Made by `@zephyr3d/navigation` once it is loaded with `initNavigation`. It uses the nav meshes
 * the {@link NavMeshVolume} nodes of the scene have at the time of a query, so they can be built,
 * loaded and replaced at any time.
 *
 * Points given are looked up on the nav mesh first, a little way around them (see {@link
 * NavQueryOptions.searchExtent}); points returned are on it. The nav mesh lies on the ground to
 * within the size of its voxels, so a character still has to be kept on the ground by its movement.
 *
 * @public
 */
export interface NavigationWorld {
  /** The scene it is for. */
  readonly scene: Scene;
  /** Whether it has been disposed. */
  readonly disposed: boolean;
  /**
   * Whether the agents of the scene move with each frame, and nav meshes with {@link
   * NavMeshVolume.dynamic} follow the scene. Turn it off to pause both. Default true.
   */
  enabled: boolean;
  /**
   * Moves the agents of the scene on by some seconds, and brings the nav meshes up to date that follow
   * the scene. Called with each frame while {@link NavigationWorld.enabled}. Agents with a character
   * controller walk with the steps of the physics.
   */
  update(dt: number): void;
  /**
   * Whether parts of nav meshes with {@link NavMeshVolume.dynamic} are being built, or wait for it, as
   * far as changes of the scene were seen with the last frame.
   */
  readonly isBuilding: boolean;
  /**
   * Resolves once nav meshes with {@link NavMeshVolume.dynamic} have taken in what the scene is like now,
   * with the next frame if they have already. Things that are moving are not waited for. Wait for it
   * before looking for places in a level that was just made:
   *
   * ```ts
   * buildRooms(scene);
   * await scene.navigation.whenBuilt();
   * const spot = scene.navigation.findRandomPoint(entrance, 30);
   * ```
   */
  whenBuilt(): Promise<void>;
  /**
   * The nav mesh of a volume as it is now, which with {@link NavMeshVolume.dynamic} is another one than
   * {@link NavMeshVolume.navMesh} once the scene has changed. To draw it or to look at it; the same
   * object until something changes.
   */
  getNavMesh(volume: NavMeshVolume): Nullable<NavMeshData>;
  /**
   * Finds the shortest way from one point to another, counting ground and links by their cost.
   *
   * @returns The way, one that ends as near as possible if the end can not be reached (see {@link
   *   NavPath.complete}), or null if there is no nav mesh at the start or at the end.
   */
  findPath(start: Vector3, end: Vector3, options?: NavQueryOptions): Nullable<NavPath>;
  /** The point of the nav mesh nearest to a point, or null if there is none around it. */
  findNearestPoint(point: Vector3, options?: NavQueryOptions): Nullable<Vector3>;
  /**
   * How far one can walk straight from one point towards another, whatever the ground costs. It tells
   * whether a character can take the direct way, not whether it can see the other point.
   *
   * @returns Where it ends, or null if there is no nav mesh at the start.
   */
  raycast(start: Vector3, end: Vector3, options?: NavQueryOptions): Nullable<NavRaycastResult>;
  /**
   * A random point that can be reached from another one, no further from it than a radius, seen from
   * above. The way there may be longer than the radius.
   *
   * @returns The point, or null if there is no nav mesh at the centre.
   */
  findRandomPoint(center: Vector3, radius: number, options?: NavQueryOptions): Nullable<Vector3>;
  /**
   * Whether both ends of a link are on a nav mesh, so that ways can lead over it. Otherwise one of them
   * is too far from ground characters can walk on, or the two are too far apart.
   */
  isLinkConnected(link: NavLink): boolean;
  /** Releases it. */
  dispose(): void;
}

/**
 * Creates the navigation of a scene.
 *
 * @public
 */
export type NavigationWorldFactory = (scene: Scene) => NavigationWorld;

let worldFactory: Nullable<NavigationWorldFactory> = null;

/**
 * Sets how scenes get their {@link Scene.navigation}.
 *
 * @remarks
 * Called by `initNavigation` of `@zephyr3d/navigation`, not usually by applications. Without a
 * factory, scenes have no navigation: volumes and their nav meshes are kept, saved and loaded, but
 * no paths can be found.
 *
 * @public
 */
export function setNavigationWorldFactory(factory: Nullable<NavigationWorldFactory>) {
  worldFactory = factory;
}

/**
 * The factory set with {@link setNavigationWorldFactory}, or null.
 *
 * @public
 */
export function getNavigationWorldFactory() {
  return worldFactory;
}
