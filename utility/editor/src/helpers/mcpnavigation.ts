/**
 * Navigation tools of the editor MCP bridge: building the nav meshes of the scene, and asking them
 * for ways and places as a game does.
 */
import type { Nullable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import type { NavLink, NavMeshData, NavMeshVolume, NavQueryOptions, Scene } from '@zephyr3d/scene';
import { getNavMeshShape, initNavigation } from '@zephyr3d/navigation';
import type { SceneController } from '../controllers/scenecontroller';
import type { NavMeshBuildResult } from '../core/services/navmeshes';
import { NavMeshService } from '../core/services/navmeshes';
import { ProjectService } from '../core/services/project';
import { findMcpNode, mcpNodeId } from './mcpnodeid';
import { whileHolding } from './misc';

const round = (v: number) => Math.round(v * 1000) / 1000;
const toArray = (v: Vector3) => [round(v.x), round(v.y), round(v.z)];

/** The links of a scene that can not be used because an end is not on a nav mesh */
function findLooseLinks(scene: Scene): NavLink[] {
  const { navigation } = scene;
  return scene.navLinks.filter((link) => link.enabled && !link.hidden && !navigation?.isLinkConnected(link));
}

const describeLink = (link: NavLink) => ({ node_id: mcpNodeId(link), name: link.name });

/** The volume with an id, or an error text */
function findVolume(scene: Scene, id: unknown): NavMeshVolume | string {
  const node = findMcpNode(scene, String(id));
  if (!node) {
    return `Node not found in current scene: ${id}`;
  }
  return node.isNavMeshVolume()
    ? node
    : `${node.name || id} is a ${node.constructor.name}, not a NavMeshVolume`;
}

/** Area of a nav mesh as seen from above */
function areaOf(navMesh: NavMeshData) {
  const { positions: p, indices } = getNavMeshShape(navMesh);
  let area = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = [indices[i] * 3, indices[i + 1] * 3, indices[i + 2] * 3];
    area += (p[b + 2] - p[a + 2]) * (p[c] - p[a]) - (p[b] - p[a]) * (p[c + 2] - p[a + 2]);
  }
  return area / 2;
}

function describeResult({
  volume,
  path,
  navMesh,
  skipped,
  milliseconds,
  warnings,
  error
}: NavMeshBuildResult) {
  const result = { node_id: mcpNodeId(volume), name: volume.name, path: path || null, skipped };
  if (error) {
    return { ...result, warnings, err: error };
  }
  const empty =
    navMesh!.polygonCount === 0
      ? [
          `There is no ground to walk on in the box.${
            volume.source === 'colliders'
              ? ' Ground is taken from colliders that do not move: give the floor one (node_set_physics, preset static_collider), or set Source to meshes'
              : ''
          }`
        ]
      : [];
  return {
    ...result,
    polygons: navMesh!.polygonCount,
    tiles: navMesh!.tiles.length,
    bytes: navMesh!.byteLength,
    area: Math.round(areaOf(navMesh!) * 10) / 10,
    milliseconds,
    warnings: [...empty, ...warnings],
    err: null
  };
}

/** Builds the nav mesh of a volume, or those of all volumes of the scene that are out of date */
export async function buildSceneNavMeshes(controller: SceneController | null, params: any) {
  const scene = controller?.model?.scene ?? null;
  if (!scene) {
    return { results: null, err: 'No scene is currently opened' };
  }
  let volumes = [...scene.navMeshVolumes];
  if (params.node_id) {
    const volume = findVolume(scene, params.node_id);
    if (typeof volume === 'string') {
      return { results: null, err: volume };
    }
    volumes = [volume];
  }
  if (volumes.length === 0) {
    return {
      results: null,
      err: 'The scene has no NavMeshVolume: create one with node_create and set its Size to cover the ground'
    };
  }
  let path = '';
  if (params.path) {
    path = ProjectService.VFS.normalizePath(String(params.path));
    if (volumes.length > 1) {
      return { results: null, err: '`path` is for one volume: pass its node_id too' };
    }
    if (!path.startsWith('/assets/') || !path.endsWith('.znav')) {
      return { results: null, err: '`path` must be a .znav file under /assets' };
    }
  }
  const results = await whileHolding(volumes, async () => {
    await initNavigation();
    return NavMeshService.build(volumes, { force: !!params.force, path });
  });
  return {
    results: results.map(describeResult),
    unconnected_links: scene.disposed ? [] : findLooseLinks(scene).map(describeLink),
    err: null
  };
}

/** Where a way or a search starts or ends: a position, or the id of the node that is there */
function resolvePoint(scene: Scene, value: unknown, name: string): Vector3 | string {
  if (Array.isArray(value)) {
    return value.length === 3 && value.every((v) => Number.isFinite(v))
      ? new Vector3(value[0], value[1], value[2])
      : `\`${name}\` must be [x, y, z]`;
  }
  if (typeof value === 'string' && value.trim()) {
    const node = findMcpNode(scene, value.trim());
    return node ? node.getWorldPosition() : `\`${name}\`: node not found in current scene: ${value}`;
  }
  return `Pass \`${name}\` as a world position [x, y, z] or the id of a node`;
}

/**
 * Asks the nav meshes of the edited scene: with `to` for the way there, with `radius` for random
 * places that can be reached, otherwise for the nearest point one can stand on.
 */
export async function queryNavigation(controller: SceneController | null, params: any) {
  const scene = controller?.model?.scene ?? null;
  if (!scene) {
    return { err: 'No scene is currently opened' };
  }
  const from = resolvePoint(scene, params.from, 'from');
  if (typeof from === 'string') {
    return { err: from };
  }
  let to: Nullable<Vector3> = null;
  if (params.to !== undefined && params.to !== null) {
    const point = resolvePoint(scene, params.to, 'to');
    if (typeof point === 'string') {
      return { err: point };
    }
    to = point;
  }
  const options: NavQueryOptions = {};
  let volumes: readonly NavMeshVolume[] = scene.navMeshVolumes;
  if (params.node_id) {
    const volume = findVolume(scene, params.node_id);
    if (typeof volume === 'string') {
      return { err: volume };
    }
    options.volume = volume;
    volumes = [volume];
  }
  volumes = volumes.filter((volume) => volume.navMesh);
  if (volumes.length === 0) {
    return { err: 'There is no nav mesh: create a NavMeshVolume and run nav_build' };
  }
  if (typeof params.agent_radius === 'number') {
    options.agentRadius = params.agent_radius;
  }
  if (params.search_extent !== undefined) {
    const extent = resolvePoint(scene, params.search_extent, 'search_extent');
    if (typeof extent === 'string') {
      return { err: '`search_extent` must be [x, y, z]' };
    }
    options.searchExtent = extent;
  }
  if (params.area_costs) {
    const costs = Object.entries(params.area_costs as Record<string, number | null>);
    if (costs.some(([, cost]) => cost !== null && !(cost >= 0))) {
      return { err: '`area_costs` must give a number of 0 or more for each area, or null to keep off it' };
    }
    options.areaCosts = Object.fromEntries(costs.map(([area, cost]) => [area, cost ?? Infinity]));
  }
  const outdated: string[] = [];
  await whileHolding(volumes, async () => {
    await initNavigation();
    for (const volume of volumes) {
      if ((await NavMeshService.check(volume)) === 'outdated') {
        outdated.push(mcpNodeId(volume));
      }
    }
  });
  if (scene.disposed || volumes.some((volume) => !volume.attached)) {
    return { err: 'The scene was changed or closed meanwhile' };
  }
  const navigation = scene.navigation!;
  const start = navigation.findNearestPoint(from, options);
  const notes: string[] = [];
  const nowhere = (name: string) =>
    `No nav mesh around \`${name}\`: it is off the walkable ground, too close to a wall or ledge, or outside the box of the volume`;
  if (!start) {
    notes.push(nowhere('from'));
  }
  const result: Record<string, unknown> = { start: start && toArray(start) };
  if (to) {
    const end = navigation.findNearestPoint(to, options);
    if (!end) {
      notes.push(nowhere('to'));
    }
    const path = navigation.findPath(from, to, options);
    const last = path?.points[path.points.length - 1];
    if (path && !path.complete) {
      notes.push(
        'No way leads there: the path ends at the nearest point that can be reached. A gap may be narrower than twice AgentRadius, a step higher than StepHeight, or a slope steeper than MaxSlope. A NavLink joins places one can jump, climb or go through a door between'
      );
      const loose = findLooseLinks(scene).map(({ name }) => name);
      if (loose.length > 0) {
        notes.push(
          `These links are not connected, as an end is not near the nav mesh or the ends are too far apart: ${loose.join(', ')}`
        );
      }
    }
    const direct = navigation.raycast(from, to, options);
    result.end = end && toArray(end);
    result.path = path && {
      complete: path.complete,
      length: round(path.length),
      points: path.points.map(toArray),
      links: path.links.map(({ link, index }) => ({ ...describeLink(link), index })),
      left_over: path.complete ? 0 : round(Vector3.distance(last!, end ?? to))
    };
    result.direct = direct && { clear: !direct.hit, point: toArray(direct.point) };
  }
  if (typeof params.radius === 'number') {
    const count = Math.min(100, Math.max(1, Math.round(Number(params.count ?? 1))));
    const points = Array.from({ length: start ? count : 0 }, () =>
      navigation.findRandomPoint(from, params.radius, options)
    );
    result.random_points = points.filter((point) => !!point).map((point) => toArray(point!));
  }
  if (outdated.length > 0) {
    notes.push('The scene has changed since the nav mesh was built: run nav_build');
  }
  return { ...result, outdated_volumes: outdated, notes, err: null };
}
