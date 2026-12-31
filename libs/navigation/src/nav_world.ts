import { Vector3 } from '@zephyr3d/base';
import type {
  NavigationWorld,
  NavLink,
  NavMeshData,
  NavMeshVolume,
  NavPath,
  NavQueryOptions,
  NavRaycastResult,
  Scene
} from '@zephyr3d/scene';
import { getDevice } from '@zephyr3d/scene';
import { AgentDriver } from './agent_driver';
import type { LinkPlacement, NavLocation, NavRoute } from './loaded_nav_mesh';
import { LoadedNavMesh } from './loaded_nav_mesh';
import { clipToCircle, pickPoint } from './random_point';

const tmpEnd = new Vector3();

/** What a link is now. */
function place(link: NavLink): LinkPlacement {
  const { worldMatrix, twoWay, cost, area } = link;
  return {
    link,
    start: worldMatrix.transformPointAffine(link.start, new Vector3()),
    end: worldMatrix.transformPointAffine(link.end, new Vector3()),
    twoWay,
    cost,
    area
  };
}

/** Whether a link still is what it was. */
function isPlaced(link: NavLink, { start, end, twoWay, cost, area }: LinkPlacement) {
  const { worldMatrix } = link;
  return (
    link.twoWay === twoWay &&
    link.cost === cost &&
    link.area === area &&
    worldMatrix.transformPointAffine(link.start, tmpEnd).equalsTo(start) &&
    worldMatrix.transformPointAffine(link.end, tmpEnd).equalsTo(end)
  );
}

/**
 * Paths of a scene, found by Detour on the nav meshes its volumes have, and the agents that walk there.
 *
 * @internal
 */
export class RecastNavigation implements NavigationWorld {
  readonly scene: Scene;
  private _disposed: boolean;
  /** What is loaded for each volume, null for a nav mesh that can not be used */
  private readonly _meshes: Map<NavMeshVolume, { data: NavMeshData; loaded: LoadedNavMesh | null }>;
  private readonly _driver: AgentDriver;
  private _enabled: boolean;
  /** The links that can be used, as they were when last looked at; another list once one has changed */
  private _links: LinkPlacement[];
  constructor(scene: Scene) {
    this.scene = scene;
    this._disposed = false;
    this._meshes = new Map();
    this._driver = new AgentDriver(scene, this);
    this._enabled = true;
    this._links = [];
    scene.on('update', this.onUpdate, this);
  }
  get enabled() {
    return this._enabled;
  }
  set enabled(value: boolean) {
    this._enabled = !!value;
  }
  get disposed() {
    return this._disposed;
  }
  dispose() {
    this._disposed = true;
    this.scene.off('update', this.onUpdate, this);
    this._driver.dispose();
    this._meshes.forEach((mesh) => mesh.loaded?.destroy());
    this._meshes.clear();
  }

  update(dt: number) {
    if (!this._disposed && dt > 0) {
      this.refresh();
      this._driver.update(dt);
    }
  }
  private onUpdate() {
    if (this._enabled) {
      this.update(getDevice().frameInfo.elapsedFrame * 0.001);
    }
  }

  findPath(start: Vector3, end: Vector3, options?: NavQueryOptions): NavPath | null {
    return this.route(start, end, options)?.path ?? null;
  }
  findRoute(start: Vector3, end: Vector3, options: NavQueryOptions) {
    return this.route(start, end, options);
  }
  private route(start: Vector3, end: Vector3, options?: NavQueryOptions): NavRoute | null {
    let best: NavRoute | null = null;
    let left = Infinity;
    for (const mesh of this.choose(start, options)) {
      const from = mesh.locate(start, options?.searchExtent, options?.areaCosts);
      const to = from && mesh.locate(end, options?.searchExtent, options?.areaCosts);
      const route = to && mesh.route(from, to, options?.areaCosts);
      if (route) {
        const { path } = route;
        if (path.complete) {
          return route;
        }
        // Where volumes overlap, another one may get nearer
        const gap = Vector3.distance(path.points[path.points.length - 1], to.point);
        if (gap < left) {
          left = gap;
          best = route;
        }
      }
    }
    return best;
  }
  findNearestPoint(point: Vector3, options?: NavQueryOptions): Vector3 | null {
    return this.locate(point, options)?.point ?? null;
  }
  raycast(start: Vector3, end: Vector3, options?: NavQueryOptions): NavRaycastResult | null {
    const from = this.locate(start, options);
    if (!from) {
      return null;
    }
    const ray = from.mesh.cast(from, end, options?.areaCosts);
    if (!ray) {
      return null;
    }
    const hit = ray.t <= 1;
    const point = Vector3.lerp(from.point, end, hit ? ray.t : 1);
    const distance = Math.hypot(point.x - from.point.x, point.z - from.point.z);
    return {
      hit,
      point: from.mesh.settle(ray.polygon, point),
      normal: hit ? ray.normal : null,
      distance
    };
  }
  findRandomPoint(center: Vector3, radius: number, options?: NavQueryOptions): Vector3 | null {
    const from = this.locate(center, options);
    if (!from) {
      return null;
    }
    const { mesh, point } = from;
    const polygons = mesh.around(from, radius, options?.areaCosts);
    const picked = pickPoint(
      polygons.map((polygon) => clipToCircle(mesh.outline(polygon), point.x, point.z, radius))
    );
    return picked ? mesh.settle(polygons[picked.index], new Vector3(picked.x, point.y, picked.z)) : point;
  }

  isLinkConnected(link: NavLink) {
    if (this._disposed || link.scene !== this.scene || !link.attached) {
      return false;
    }
    this.refresh();
    const placement = this._links.find((placement) => placement.link === link) ?? place(link);
    return this.scene.navMeshVolumes.some((volume) => this.load(volume)?.isConnected(placement));
  }

  get loadedMeshes(): LoadedNavMesh[] {
    return [...this._meshes.values()].flatMap(({ loaded }) => loaded ?? []);
  }
  /** Lets go of nav meshes that the volumes of the scene no longer have, and takes over its links. */
  private refresh() {
    const volumes = this.scene.navMeshVolumes;
    if (this._meshes.size > 0) {
      for (const [volume, mesh] of this._meshes) {
        if (volume.navMesh !== mesh.data || !volumes.includes(volume)) {
          mesh.loaded?.destroy();
          this._meshes.delete(volume);
        }
      }
    }
    const links = this.scene.navLinks.filter((link) => link.enabled && !link.hidden);
    const last = this._links;
    if (
      links.length !== last.length ||
      links.some((link, i) => link !== last[i].link || !isPlaced(link, last[i]))
    ) {
      const known = new Map(last.map((placement) => [placement.link, placement]));
      this._links = links.map((link) => {
        const placement = known.get(link);
        return placement && isPlaced(link, placement) ? placement : place(link);
      });
    }
    this._meshes.forEach(({ loaded }) => loaded?.setLinks(this._links));
  }
  /** The nav mesh of a volume, null if it has none that can be used. */
  private load(volume: NavMeshVolume): LoadedNavMesh | null {
    const data = volume.navMesh;
    if (!data) {
      return null;
    }
    let mesh = this._meshes.get(volume);
    if (!mesh) {
      mesh = { data, loaded: null };
      this._meshes.set(volume, mesh);
      try {
        mesh.loaded = new LoadedNavMesh(data);
        mesh.loaded.setLinks(this._links);
      } catch (err) {
        // Once, not with every query
        console.error(`The nav mesh of ${volume.name || 'a volume'} can not be used: ${err}`);
      }
    }
    return mesh.loaded;
  }
  /** The nav meshes of the scene as they are now, those to try first at the front. */
  private choose(point: Vector3, options?: NavQueryOptions): LoadedNavMesh[] {
    if (this._disposed) {
      return [];
    }
    this.refresh();
    let meshes: LoadedNavMesh[] = [];
    for (const volume of this.scene.navMeshVolumes) {
      const mesh = options?.volume && options.volume !== volume ? null : this.load(volume);
      if (mesh) {
        meshes.push(mesh);
      }
    }
    const radius = options?.agentRadius;
    if (radius !== undefined && !options?.volume && meshes.length > 1) {
      const sizes = meshes.map((mesh) => mesh.data.settings.agentRadius);
      const fitting = sizes.filter((size) => size >= radius - 1e-4);
      const size = fitting.length > 0 ? Math.min(...fitting) : Math.max(...sizes);
      meshes = meshes.filter((mesh) => mesh.data.settings.agentRadius === size);
    }
    return meshes.filter(({ data, searchExtent }) => {
      const extent = options?.searchExtent ?? searchExtent;
      return (['x', 'y', 'z'] as const).every(
        (axis, i) =>
          point[axis] >= data.boundsMin[i] - extent[axis] && point[axis] <= data.boundsMax[i] + extent[axis]
      );
    });
  }
  /** Where a point is on the first nav mesh that has something around it. */
  private locate(point: Vector3, options?: NavQueryOptions): NavLocation | null {
    for (const mesh of this.choose(point, options)) {
      const found = mesh.locate(point, options?.searchExtent, options?.areaCosts);
      if (found) {
        return found;
      }
    }
    return null;
  }
}
