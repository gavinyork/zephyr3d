import { Matrix4x4, Vector3, Vector4 } from '@zephyr3d/base';
import type { NavMeshData, NavMeshVolume } from '@zephyr3d/scene';
import { Primitive } from '@zephyr3d/scene';
import { getNavMeshShape } from '@zephyr3d/navigation';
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

interface Entry {
  navMesh: NavMeshData;
  state: NavMeshState | null;
  fill: FillGizmo;
  borders: AALineBatch;
  seams: AALineBatch;
}

/**
 * Draws the nav meshes of volumes in the scene view: the ground characters can walk on, its edges
 * and the polygons it is made of, in another color once it is out of date.
 */
export class NavMeshGizmo {
  private readonly _renderer: PostGizmoRenderer;
  private readonly _entries: Map<NavMeshVolume, Entry>;
  constructor(renderer: PostGizmoRenderer) {
    this._renderer = renderer;
    this._entries = new Map();
  }
  /** Whether anything is drawn, so the gizmo renderer has to run. */
  get active() {
    return this._entries.size > 0;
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
        entry.fill.color.setXYZW(x, y, z, FILL_OPACITY);
        entry.borders.color!.setXYZW(x, y, z, 1);
        entry.seams.color!.setXYZW(x, y, z, SEAM_OPACITY);
      }
    }
  }
  dispose() {
    for (const [volume, entry] of this._entries) {
      this.release(volume, entry);
    }
  }
  private create(navMesh: NavMeshData): Entry {
    const shape = getNavMeshShape(navMesh);
    // Above the ground, which it is as far below as above in places, and the lines above the fill
    const lift = navMesh.settings.voxelSize;
    const primitive = new Primitive();
    primitive.createAndSetVertexBuffer('position_f32x3', shape.positions);
    primitive.createAndSetIndexBuffer(shape.indices);
    primitive.primitiveType = 'triangle-list';
    primitive.indexStart = 0;
    primitive.indexCount = shape.indices.length;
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
      fill: {
        primitive,
        worldMatrix: Matrix4x4.translation(new Vector3(0, lift, 0)),
        color: new Vector4(1, 1, 1, 1),
        enabled: true
      },
      borders: lines(shape.borders, 2),
      seams: lines(shape.seams, 1)
    };
    this._renderer.addFillGizmo(entry.fill);
    this._renderer.addAALineBatch(entry.seams);
    this._renderer.addAALineBatch(entry.borders);
    return entry;
  }
  private release(volume: NavMeshVolume, entry: Entry) {
    this._renderer.removeFillGizmo(entry.fill);
    entry.fill.primitive.dispose();
    for (const batch of [entry.borders, entry.seams]) {
      this._renderer.removeAALineBatch(batch);
      batch.primitive.dispose();
    }
    this._entries.delete(volume);
  }
}
