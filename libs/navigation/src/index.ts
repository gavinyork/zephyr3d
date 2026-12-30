/**
 * Nav meshes and pathfinding for zephyr3d: works out where characters can walk in a scene, and
 * finds their way. Built on Recast & Detour through `recast-navigation`.
 *
 * @packageDocumentation
 */
export { initNavigation } from './init';
export type { NavigationOptions } from './init';
export { buildNavMesh, buildNavMeshFromTriangles } from './build';
export type { NavMeshBuildOptions } from './build';
