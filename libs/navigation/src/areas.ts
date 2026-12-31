import type { NavMeshArea } from '@zephyr3d/scene';

/** Flag of the polygons one walks on */
export const GROUND_FLAG = 1;
/** Flag of the polygons that stand for links */
export const LINK_FLAG = 2;
/** Every flag there is */
export const ALL_FLAGS = 0xffff;

/** Flags used for something else than the names of areas */
const RESERVED_FLAGS = 2;
/** Names there are flags for: a polygon has 16 */
export const MAX_AREA_NAMES = 16 - RESERVED_FLAGS;
/**
 * Highest number of an area; Detour has six bits for it, and 0 is the ordinary ground. The kinds of
 * ground are numbered from 1 up, those of links from here down
 */
export const MAX_AREA_ID = 63;
/** Kinds of ground in a nav mesh: Recast has a number for what can not be walked on and one for the ordinary */
export const MAX_GROUND_AREAS = 62;

/** The names of areas, in the order they have their flags in. */
export function getAreaNames(areas: readonly NavMeshArea[]) {
  return [...new Set(areas.map(({ name }) => name))].filter((name) => name !== '');
}

/** The flag that tells polygons with a name from others, 0 without a name or if there is none left. */
export function getNameFlag(names: readonly string[], name: string) {
  const index = name === '' ? -1 : names.indexOf(name);
  return index < 0 || index >= MAX_AREA_NAMES ? 0 : 1 << (index + RESERVED_FLAGS);
}
