import { Matrix4x4, Vector3, Vector4 } from '@zephyr3d/base';
import type { NavLink, NavMeshData, NavMeshVolume } from '@zephyr3d/scene';
import { Primitive } from '@zephyr3d/scene';
import { getNavMeshShape } from '@zephyr3d/navigation';
import { drawNavLink, getGroundColor, NAV_LINK_COLORS } from '../../helpers/navdrawing';
import type { NavMeshState } from '../../core/services/navmeshes';
import { NavMeshService } from '../../core/services/navmeshes';
import type { AALineBatch, FillGizmo, PostGizmoRenderer } from './postgizmo';
import { PostGizmoRenderer as Renderer } from './postgizmo';

const COLORS: Record<'current' | 'outdated', Vector3> = {
  current: new Vector3(0.1, 0.75, 0.45),
  outdated: new Vector3(1, 0.55, 0.1)
};
const FILL_OPACITY = 0.35;
const SEAM_OPACITY = 0.35;
const LINK_WIDTH = 3;
/** How far links are drawn above the ground their ends are on, in world units */
const LINK_LIFT = 0.12;

interface Entry {
  navMesh: NavMeshData;
  state: NavMeshState | null;
  /** The ordinary ground, and that which costs more or less */
  fills: FillGizmo[];
  borders: AALineBatch;
  seams: AALineBatch;
}

/**
 * Draws the nav meshes of volumes in the scene view: the ground characters can walk on, its edges
 * and the polygons it is made of, in another color once it is out of date. Ground that costs more or
 * less has colors of its own. Draws the links between places on them too.
 */
export class NavMeshGizmo {
  private readonly _renderer: PostGizmoRenderer;
  private readonly _entries: Map<NavMeshVolume, Entry>;
  private readonly _links: Map<NavLink, { drawing: readonly Vector3[]; batch: AALineBatch }>;
  constructor(renderer: PostGizmoRenderer) {
    this._renderer = renderer;
    this._entries = new Map();
    this._links = new Map();
  }
  /** Whether anything is drawn, so the gizmo renderer has to run. */
  get active() {
    return this._entries.size > 0 || this._links.size > 0;
  }
  /** Draws the nav meshes of these volumes and no others */
  update(volumes: readonly NavMeshVolume[]) {
    for (const [volume, entry] of this._entries) {
      if (!volumes.includes(volume) || volume.navMesh !== entry.navMesh) {
        this.release(volume, entry);
      }
    }
    for (const volume of volumes) {
      const navMesh = volume.navMesh;
      if (!navMesh || navMesh.polygonCount === 0) {
        continue;
      }
      let entry = this._entries.get(volume);
      if (!entry) {
        entry = this.create(navMesh);
        this._entries.set(volume, entry);
      }
      const state = NavMeshService.getState(volume);
      if (state !== entry.state) {
        entry.state = state;
        const { x, y, z } = COLORS[state === 'outdated' ? 'outdated' : 'current'];
        entry.fills[0].color.setXYZW(x, y, z, FILL_OPACITY);
        entry.borders.color!.setXYZW(x, y, z, 1);
        entry.seams.color!.setXYZW(x, y, z, SEAM_OPACITY);
      }
    }
  }
  /** Draws these links and no others */
  updateLinks(links: readonly NavLink[]) {
    for (const link of this._links.keys()) {
      if (!links.includes(link)) {
        this.releaseLink(link);
      }
    }
    for (const link of links) {
      const drawing = drawNavLink(link);
      let entry = this._links.get(link);
      if (entry?.drawing !== drawing) {
        this.releaseLink(link);
        const batch: AALineBatch = {
          primitive: Renderer.createAALineBatch(
            new Float32Array(drawing.flatMap(({ x, y, z }) => [x, y, z]))
          ),
          count: drawing.length / 2,
          worldMatrix: Matrix4x4.translation(new Vector3(0, LINK_LIFT, 0)),
          width: LINK_WIDTH,
          color: new Vector4(1, 1, 1, 1),
          enabled: true
        };
        this._renderer.addAALineBatch(batch);
        entry = { drawing, batch };
        this._links.set(link, entry);
      }
      entry.batch.color!.set(NAV_LINK_COLORS[NavMeshService.getLinkState(link)]);
    }
  }
  private releaseLink(link: NavLink) {
    const batch = this._links.get(link)?.batch;
    if (batch) {
      this._renderer.removeAALineBatch(batch);
      batch.primitive.dispose();
      this._links.delete(link);
    }
  }
  dispose() {
    this.updateLinks([]);
    for (const [volume, entry] of this._entries) {
      this.release(volume, entry);
    }
  }
  private create(navMesh: NavMeshData): Entry {
    const shape = getNavMeshShape(navMesh);
    // Above the ground, which it is as far below as above in places, and the lines above the fill
    const lift = navMesh.settings.voxelSize;
    const fill = (indices: Uint32Array<ArrayBuffer>, { x, y, z }: Vector3): FillGizmo => {
      const primitive = new Primitive();
      primitive.createAndSetVertexBuffer('position_f32x3', shape.positions);
      primitive.createAndSetIndexBuffer(indices);
      primitive.primitiveType = 'triangle-list';
      primitive.indexStart = 0;
      primitive.indexCount = indices.length;
      return {
        primitive,
        worldMatrix: Matrix4x4.translation(new Vector3(0, lift, 0)),
        color: new Vector4(x, y, z, FILL_OPACITY),
        enabled: true
      };
    };
    // The triangles by the color of their ground
    const groups = new Map<Vector3, number[]>([[COLORS.current, []]]);
    shape.areas.forEach((area, i) => {
      const color = area > 0 ? getGroundColor(navMesh.areas[area - 1].cost) : COLORS.current;
      const group = groups.get(color) ?? [];
      group.push(shape.indices[i * 3], shape.indices[i * 3 + 1], shape.indices[i * 3 + 2]);
      groups.set(color, group);
    });
    const lines = (segments: Float32Array, width: number): AALineBatch => ({
      // One without length where there are none, as there is no empty buffer
      primitive: Renderer.createAALineBatch(segments.length > 0 ? segments : new Float32Array(6)),
      count: segments.length / 6,
      worldMatrix: Matrix4x4.translation(new Vector3(0, lift * 1.2, 0)),
      width,
      color: new Vector4(1, 1, 1, 1),
      enabled: true
    });
    const entry: Entry = {
      navMesh,
      state: null,
      // One without size where there is no ordinary ground, as there is no empty buffer
      fills: [...groups].map(([color, indices]) =>
        fill(new Uint32Array(indices.length > 0 ? indices : [0, 0, 0]), color)
      ),
      borders: lines(shape.borders, 2),
      seams: lines(shape.seams, 1)
    };
    entry.fills.forEach((gizmo) => this._renderer.addFillGizmo(gizmo));
    this._renderer.addAALineBatch(entry.seams);
    this._renderer.addAALineBatch(entry.borders);
    return entry;
  }
  private release(volume: NavMeshVolume, entry: Entry) {
    for (const gizmo of entry.fills) {
      this._renderer.removeFillGizmo(gizmo);
      gizmo.primitive.dispose();
    }
    for (const batch of [entry.borders, entry.seams]) {
      this._renderer.removeAALineBatch(batch);
      batch.primitive.dispose();
    }
    this._entries.delete(volume);
  }
}
