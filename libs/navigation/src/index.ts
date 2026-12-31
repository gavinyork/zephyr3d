/**
 * Nav meshes and pathfinding for zephyr3d: works out where characters can walk in a scene, and
 * finds their way. Built on Recast & Detour through `recast-navigation`.
 *
 * @module navigation
 * @packageDocumentation
 */
export { initNavigation } from './init';
export type { NavigationOptions } from './init';
export { buildNavMesh, buildNavMeshFromTriangles, isNavMeshUpToDate } from './build';
export type { NavMeshBuildOptions } from './build';
export { getNavLinkLine } from './link_motion';
export { getNavMeshShape } from './nav_shape';
export type { NavMeshShape } from './nav_shape';
