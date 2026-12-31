import { Matrix4x4, Quaternion, Vector3, Vector4, DRef, DWeakRef, Disposable } from '@zephyr3d/base';
import type {
  LocalFogVolume,
  NavAreaVolume,
  NavLink,
  NavMeshVolume,
  Scene,
  SceneNode
} from '@zephyr3d/scene';
import { TetrahedronFrameShape } from '@zephyr3d/scene';
import {
  BoundingBox,
  Mesh,
  Primitive,
  UnlitMaterial,
  PerspectiveCamera,
  SoundEmitter
} from '@zephyr3d/scene';
import type { EditorPluginManager } from '../core/plugin';
import { NavMeshService } from '../core/services/navmeshes';
import { drawNavLink, getGroundColor, NAV_LINK_COLORS } from './navdrawing';

const PROXY_NAME = '$__PROXY__$';
const PROXY_FACTORY_ID_KEY = '$__PROXY_FACTORY_ID__$';
/** Color of the wireframe drawn for a local fog volume that adds fog */
const FOG_VOLUME_PROXY_COLOR = new Vector4(200 / 255, 1, 1, 1);
/** Color of the wireframe drawn for one that clears fog */
const FOG_CLEARING_PROXY_COLOR = new Vector4(1, 0.7, 0.25, 1);
/** Color of the wireframe inside that one, where its fade ends */
const FOG_CLEARING_FADE_PROXY_COLOR = new Vector4(0.55, 0.38, 0.14, 1);
/** Color of the wireframe drawn for the box of a nav mesh volume */
const NAV_MESH_VOLUME_PROXY_COLOR = new Vector4(0.35, 0.85, 0.45, 1);
/** Edges of a box between its corners, numbered with a bit for each axis */
const BOX_EDGES = [0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7];
/** Segments of each great circle of the local fog volume's wireframe sphere */
const FOG_VOLUME_PROXY_SEGMENTS = 48;
/** Color of the loudspeaker drawn for a sound emitter */
export const SOUND_EMITTER_PROXY_COLOR = new Vector4(0.2, 0.7, 1, 1);
/** Scale of the loudspeaker drawn for a sound emitter */
const SOUND_EMITTER_PROXY_SIZE = 1.6;

type NodeProxyPluginRegistry = Pick<EditorPluginManager, 'tryCreateNodeProxy' | 'updateNodeProxy'>;

/** Whether a node is the gizmo the editor puts under a light or camera to draw and pick it */
export function isEditorProxyNode(node: SceneNode) {
  return !!node && node.name === PROXY_NAME && node.sealed;
}

/**
 * Lines of the loudspeaker drawn for a sound emitter, facing -Z: the magnet, the cone widening
 * forward, and two waves in front
 * @returns Points of three floats, pairs of indices of points, and how far from the origin it reaches
 */
function buildSoundEmitterIcon() {
  const size = SOUND_EMITTER_PROXY_SIZE;
  const vertices: number[] = [];
  const indices: number[] = [];
  const add = (x: number, y: number, z: number) => vertices.push(x * size, y * size, z * size) / 3 - 1;
  const m = 0.06;
  const back = [add(-m, -m, 0.1), add(m, -m, 0.1), add(m, m, 0.1), add(-m, m, 0.1)];
  const front = [add(-m, -m, 0), add(m, -m, 0), add(m, m, 0), add(-m, m, 0)];
  const r = 0.16;
  const rim = [add(-r, -r, -0.14), add(r, -r, -0.14), add(r, r, -0.14), add(-r, r, -0.14)];
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    indices.push(back[i], back[j], front[i], front[j], rim[i], rim[j], back[i], front[i], front[i], rim[i]);
  }
  const waveSegments = 6;
  const spread = Math.PI / 6;
  for (const radius of [0.24, 0.32]) {
    for (const axis of [0, 1]) {
      let prev = -1;
      for (let i = 0; i <= waveSegments; i++) {
        const a = -spread + (2 * spread * i) / waveSegments;
        const s = Math.sin(a) * radius;
        const c = -Math.cos(a) * radius;
        const index = axis === 0 ? add(s, 0, c) : add(0, s, c);
        if (prev >= 0) {
          indices.push(prev, index);
        }
        prev = index;
      }
    }
  }
  return { vertices, indices, extent: 0.32 * size };
}

/**
 * The loudspeaker of a sound emitter as segments, two points of three floats each in the space of the
 * emitter, to draw it with wider lines than the proxy mesh has
 */
export function getSoundEmitterIconSegments() {
  const { vertices, indices } = buildSoundEmitterIcon();
  const segments = new Float32Array(indices.length * 3);
  for (let i = 0; i < indices.length; i++) {
    segments.set(vertices.slice(indices[i] * 3, indices[i] * 3 + 3), i * 3);
  }
  return segments;
}

export class NodeProxy extends Disposable {
  private readonly _diamondPrimitive: DRef<Primitive>;
  private readonly _spotLightPrimitive: DRef<Primitive>;
  private readonly _directionalLightPrimitive: DRef<Primitive>;
  private readonly _rectLightPrimitive: DRef<Primitive>;
  private readonly _perspectiveCameraPrimitive: DRef<TetrahedronFrameShape>;
  private readonly _fogVolumePrimitive: DRef<Primitive>;
  private readonly _fogBoxPrimitive: DRef<Primitive>;
  private readonly _soundEmitterPrimitive: DRef<Primitive>;
  private readonly _lightProxyMaterial: DRef<UnlitMaterial>;
  private _fogVolumesVisible: boolean;
  /** Corners of the wireframes of nav mesh volumes, in the space of their nodes */
  private readonly _navMeshCorners: WeakMap<Mesh, number[]>;
  /** What the lines of links show */
  private readonly _navLinkDrawings: WeakMap<Mesh, readonly Vector3[]>;
  private _soundEmittersVisible: boolean;
  private _soundEmitterSources: DWeakRef<SceneNode>[];
  private _scene: Scene;
  private readonly _plugins: NodeProxyPluginRegistry | null;
  private _proxyList: DWeakRef<SceneNode>[];
  constructor(scene: Scene, plugins?: NodeProxyPluginRegistry | null) {
    super();
    this._scene = scene;
    this._plugins = plugins ?? null;
    this._diamondPrimitive = new DRef();
    this._spotLightPrimitive = new DRef();
    this._directionalLightPrimitive = new DRef();
    this._rectLightPrimitive = new DRef();
    this._perspectiveCameraPrimitive = new DRef();
    this._fogVolumePrimitive = new DRef();
    this._fogBoxPrimitive = new DRef();
    this._soundEmitterPrimitive = new DRef();
    this._lightProxyMaterial = new DRef(new UnlitMaterial());
    this._proxyList = [];
    this._fogVolumesVisible = true;
    this._soundEmittersVisible = true;
    this._soundEmitterSources = [];
    this._navMeshCorners = new WeakMap();
    this._navLinkDrawings = new WeakMap();
  }
  /** The sound emitters that have a loudspeaker, with it */
  getSoundEmitterProxies() {
    const result: { emitter: SceneNode; proxy: SceneNode }[] = [];
    this._soundEmitterSources = this._soundEmitterSources.filter((ref) => {
      const emitter = ref.get();
      const proxy =
        emitter && !emitter.disposed ? emitter.children.find((child) => this.isProxy(child)) : null;
      if (!proxy) {
        ref.dispose();
        return false;
      }
      if (emitter!.attached) {
        result.push({ emitter: emitter!, proxy });
      }
      return true;
    });
    return result;
  }
  /** Whether the loudspeakers of sound emitters are drawn, and so can be clicked */
  get soundEmittersVisible() {
    return this._soundEmittersVisible;
  }
  set soundEmittersVisible(val: boolean) {
    if (val !== this._soundEmittersVisible) {
      this._soundEmittersVisible = val;
      this._scene?.rootNode.iterate((node) => {
        if (node instanceof SoundEmitter) {
          const proxy = node.children.find((child) => this.isProxy(child));
          if (proxy) {
            proxy.showState = val ? 'inherit' : 'hidden';
          }
        }
        return false;
      });
    }
  }
  /** Whether the wireframes of local fog volumes are drawn, and so can be clicked */
  get fogVolumesVisible() {
    return this._fogVolumesVisible;
  }
  set fogVolumesVisible(val: boolean) {
    if (val !== this._fogVolumesVisible) {
      this._fogVolumesVisible = val;
      for (const volume of this._scene?.localFogVolumes ?? []) {
        const proxy = volume.children.find((child) => this.isProxy(child));
        if (proxy) {
          proxy.showState = val ? 'inherit' : 'hidden';
        }
      }
    }
  }
  /**
   * Brings the wireframes of the local fog volumes and of what navigation goes by up to date. Their size
   * depends on the world transform and on properties that also change by undo, by animation and by
   * tools, so the view does this every frame.
   */
  updateVolumes() {
    if (this._fogVolumesVisible) {
      for (const volume of this._scene?.localFogVolumes ?? []) {
        this.updateProxy(volume);
      }
    }
    if (this._scene) {
      const { navMeshVolumes, navAreaVolumes, navLinks } = this._scene;
      for (const node of [...navMeshVolumes, ...navAreaVolumes, ...navLinks]) {
        this.updateProxy(node);
      }
    }
  }
  getProto(proxy: SceneNode) {
    return this.isProxy(proxy) ? proxy.parent : proxy;
  }
  isProxy(node: SceneNode) {
    return isEditorProxyNode(node);
  }
  createProxy(src: SceneNode) {
    if (this.isProxy(src)) {
      return;
    }
    const children = src.children;
    const index = children.findIndex((val) => this.isProxy(val));
    if (index >= 0) {
      return;
    }
    let proxy: SceneNode = this.createBuiltinProxy(src);
    let proxyFactoryId: string | null = null;
    if (!proxy) {
      const created = this._plugins?.tryCreateNodeProxy(src);
      proxy = created?.proxy ?? null;
      proxyFactoryId = created?.factoryId ?? null;
    }
    if (proxy) {
      proxy.sealed = true;
      proxy.parent = src;
      proxy.showState =
        (src.isLocalFogVolume() && !this._fogVolumesVisible) ||
        (src instanceof SoundEmitter && !this._soundEmittersVisible)
          ? 'hidden'
          : 'inherit';
      if ('castShadow' in proxy) {
        (proxy as any).castShadow = false;
      }
      proxy.name = PROXY_NAME;
      if (proxyFactoryId) {
        (proxy as any)[PROXY_FACTORY_ID_KEY] = proxyFactoryId;
      } else {
        delete (proxy as any)[PROXY_FACTORY_ID_KEY];
      }
      this.updateProxy(src);
      this._proxyList.push(new DWeakRef(proxy));
      if (src instanceof SoundEmitter && !this._soundEmitterSources.some((ref) => ref.get() === src)) {
        this._soundEmitterSources.push(new DWeakRef(src));
      }
    }
    return proxy;
  }
  updateProxy(src: SceneNode) {
    if (src) {
      const children = src.children;
      const index = children.findIndex((val) => this.isProxy(val));
      if (index >= 0) {
        const proxy = children[index];
        const proxyFactoryId = this.getProxyFactoryId(proxy);
        if (proxyFactoryId) {
          if (!this._plugins?.updateNodeProxy(proxyFactoryId, src, proxy)) {
            proxy.remove();
            this.createProxy(src);
          }
          return;
        }
        if (!(proxy instanceof Mesh)) {
          return;
        }
        const material = proxy.material;
        const primitive = proxy.primitive;
        if (src.isPunctualLight()) {
          (material as UnlitMaterial).albedoColor = new Vector4(src.color.x, src.color.y, src.color.z, 1);
          if (src.isPointLight()) {
            const range = src.range;
            primitive.setBoundingVolume(
              new BoundingBox(new Vector3(-range, -range, -range), new Vector3(range, range, range))
            );
          } else if (src.isSpotLight()) {
            const s = Math.tan(Math.acos(src.cutoff)) / 0.2;
            proxy.scale.setXYZ(s, s, 1);
          } else if (src.isRectLight()) {
            proxy.scale.setXYZ(src.width, src.height, 1);
          }
        } else if (src.isLocalFogVolume()) {
          this.updateFogVolumeProxy(src, proxy);
        } else if (src.isNavMeshVolume()) {
          this.updateNavMeshVolumeProxy(src, proxy);
        } else if (src.isNavAreaVolume()) {
          this.updateNavAreaVolumeProxy(src, proxy);
        } else if (src.isNavLink()) {
          this.updateNavLinkProxy(src, proxy);
        } else if (src instanceof SoundEmitter) {
          (material as UnlitMaterial).albedoColor = SOUND_EMITTER_PROXY_COLOR;
        } else if (src instanceof PerspectiveCamera) {
          proxy.scale.z = src.getFarPlane();
          proxy.scale.y = src.getTanHalfFovy() * src.getFarPlane();
          proxy.scale.x = proxy.scale.y * src.getAspect();
        }
      }
    }
  }
  hideProxy(src: SceneNode) {
    if (src) {
      const children = src.children;
      const index = children.findIndex((val) => this.isProxy(val));
      if (index >= 0) {
        const proxy = children[index];
        proxy.showState = 'hidden';
      }
    }
  }
  showProxy(src: SceneNode) {
    if (src) {
      const children = src.children;
      const index = children.findIndex((val) => this.isProxy(val));
      if (index >= 0) {
        const proxy = children[index];
        proxy.showState = 'visible';
      }
    }
  }
  protected onDispose() {
    super.onDispose();
    this._scene = null;
    this._diamondPrimitive.dispose();
    this._spotLightPrimitive.dispose();
    this._directionalLightPrimitive.dispose();
    this._rectLightPrimitive.dispose();
    this._perspectiveCameraPrimitive.dispose();
    this._fogVolumePrimitive.dispose();
    this._fogBoxPrimitive.dispose();
    this._soundEmitterPrimitive.dispose();
    this._lightProxyMaterial.dispose();
    for (const ref of this._proxyList) {
      ref.dispose();
    }
    this._proxyList = [];
    for (const ref of this._soundEmitterSources) {
      ref.dispose();
    }
    this._soundEmitterSources = [];
  }
  /** Touches only what has changed, being called every frame */
  private updateFogVolumeProxy(src: LocalFogVolume, proxy: Mesh) {
    const clears = src.mode === 'clear';
    const primitive = src.isBox ? this.getFogBoxPrimitive() : this.getFogSpherePrimitive();
    const setMesh = (mesh: Mesh, color: Vector4, scale: Vector3) => {
      if (mesh.primitive !== primitive) {
        mesh.primitive = primitive;
      }
      const material = mesh.material as UnlitMaterial;
      if (!material.albedoColor.equalsTo(color)) {
        material.albedoColor = color;
      }
      if (!mesh.scale.equalsTo(scale)) {
        mesh.scale.set(scale);
      }
    };
    // A unit sphere or box scaled against the volume's own world scale, so that its world size is
    // that of the fog along every axis
    const m = src.worldMatrix;
    const half = src.halfExtents;
    const scales = [
      Math.hypot(m[0], m[1], m[2]),
      Math.hypot(m[4], m[5], m[6]),
      Math.hypot(m[8], m[9], m[10])
    ];
    setMesh(
      proxy,
      clears ? FOG_CLEARING_PROXY_COLOR : FOG_VOLUME_PROXY_COLOR,
      new Vector3(
        scales[0] > 0 ? half.x / scales[0] : 0,
        scales[1] > 0 ? half.y / scales[1] : 0,
        scales[2] > 0 ? half.z / scales[2] : 0
      )
    );
    // Where the fade ends, inside of it
    const fade = clears ? Math.min(src.clearFade, half.x, half.y, half.z) : 0;
    let inner = proxy.children[0] as Mesh | undefined;
    if (fade > 0) {
      if (!inner) {
        inner = new Mesh(this._scene, primitive, this._lightProxyMaterial.get().createInstance());
        inner.name = PROXY_NAME;
        inner.sealed = true;
        inner.castShadow = false;
        inner.gpuPickable = false;
        inner.parent = proxy;
      }
      setMesh(
        inner,
        FOG_CLEARING_FADE_PROXY_COLOR,
        new Vector3((half.x - fade) / half.x, (half.y - fade) / half.y, (half.z - fade) / half.z)
      );
    }
    if (inner) {
      inner.showState = fade > 0 ? 'inherit' : 'hidden';
    }
  }
  /**
   * The box stays along the axes of the world while the wireframe turns and scales with the node,
   * so its corners are put where they come out right.
   */
  private updateNavMeshVolumeProxy(src: NavMeshVolume, proxy: Mesh) {
    const { minPoint: min, maxPoint: max } = src.getWorldBounds();
    const m = src.invWorldMatrix;
    const corners: number[] = [];
    for (let i = 0; i < 8; i++) {
      const world = new Vector3(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z);
      const local = m.transformPointAffine(world, new Vector3());
      corners.push(local.x, local.y, local.z);
    }
    // Not to be drawn when scaled to nothing
    if (!corners.every((c) => Number.isFinite(c))) {
      return;
    }
    const drawn = this._navMeshCorners.get(proxy);
    const tolerance = 1e-4 * Math.max(...corners.map(Math.abs));
    if (drawn && corners.every((c, i) => Math.abs(c - drawn[i]) <= tolerance)) {
      return;
    }
    this._navMeshCorners.set(proxy, corners);
    const axis = (k: number) => corners.filter((_, i) => i % 3 === k);
    proxy.primitive = NodeProxy.createLinePrimitive(
      corners,
      BOX_EDGES,
      new BoundingBox(
        new Vector3(Math.min(...axis(0)), Math.min(...axis(1)), Math.min(...axis(2))),
        new Vector3(Math.max(...axis(0)), Math.max(...axis(1)), Math.max(...axis(2)))
      )
    );
  }
  private updateNavAreaVolumeProxy(src: NavAreaVolume, proxy: Mesh) {
    const { x, y, z } = getGroundColor(src.walkable ? src.cost : null);
    this.setProxyColor(proxy, new Vector4(x, y, z, 1));
    const scale = Vector3.scale(src.size, 0.5);
    if (!proxy.scale.equalsTo(scale)) {
      proxy.scale.set(scale);
    }
  }
  private updateNavLinkProxy(src: NavLink, proxy: Mesh) {
    this.setProxyColor(proxy, NAV_LINK_COLORS[NavMeshService.getLinkState(src)]);
    const drawing = drawNavLink(src);
    if (drawing === this._navLinkDrawings.get(proxy)) {
      return;
    }
    const local = drawing.map((point) => src.invWorldMatrix.transformPointAffine(point, new Vector3()));
    // Not to be drawn when scaled to nothing
    if (!local.every(({ x, y, z }) => Number.isFinite(x + y + z))) {
      return;
    }
    this._navLinkDrawings.set(proxy, drawing);
    const min = new Vector3(local[0]);
    const max = new Vector3(local[0]);
    local.forEach((point) => {
      Vector3.min(min, point, min);
      Vector3.max(max, point, max);
    });
    proxy.primitive = NodeProxy.createLinePrimitive(
      local.flatMap(({ x, y, z }) => [x, y, z]),
      local.map((_, i) => i),
      new BoundingBox(min, max)
    );
  }
  private setProxyColor(proxy: Mesh, color: Vector4) {
    const material = proxy.material as UnlitMaterial;
    if (!material.albedoColor.equalsTo(color)) {
      material.albedoColor = color;
    }
  }
  private createBuiltinProxy(src: SceneNode) {
    if (src.isPunctualLight() && src.isDirectionLight()) {
      return this.getDirectionalLightProxyMesh();
    }
    if (src.isPunctualLight() && src.isSpotLight()) {
      return this.getSpotLightProxyMesh();
    }
    if (src.isPunctualLight() && src.isPointLight()) {
      return this.getPointLightProxyMesh();
    }
    if (src.isPunctualLight() && src.isRectLight()) {
      return this.getRectLightProxyMesh();
    }
    if (src instanceof PerspectiveCamera) {
      return this.getPerspectiveCameraProxyMesh();
    }
    if (src.isLocalFogVolume()) {
      return this.getLocalFogVolumeProxyMesh();
    }
    if (src instanceof SoundEmitter) {
      return this.getSoundEmitterProxyMesh();
    }
    if (src.isNavMeshVolume()) {
      const material = this._lightProxyMaterial.get().createInstance();
      material.albedoColor = NAV_MESH_VOLUME_PROXY_COLOR;
      return new Mesh(this._scene, this.getFogBoxPrimitive(), material);
    }
    if (src.isNavAreaVolume() || src.isNavLink()) {
      return new Mesh(
        this._scene,
        this.getFogBoxPrimitive(),
        this._lightProxyMaterial.get().createInstance()
      );
    }
    return null;
  }
  private getProxyFactoryId(proxy: SceneNode) {
    const factoryId = (proxy as any)?.[PROXY_FACTORY_ID_KEY];
    return typeof factoryId === 'string' && factoryId.trim() ? factoryId : null;
  }
  public static createLinePrimitive(vertices: number[], indices: number[], bbox: BoundingBox) {
    const primitive = new Primitive();
    primitive.createAndSetVertexBuffer('position_f32x3', new Float32Array(vertices));
    primitive.createAndSetIndexBuffer(new Uint16Array(indices));
    primitive.primitiveType = 'line-list';
    primitive.indexStart = 0;
    primitive.indexCount = indices.length;
    primitive.setBoundingVolume(bbox);
    return primitive;
  }
  private getDirectionalLightProxyMesh() {
    if (!this._directionalLightPrimitive.get()) {
      const vertices = [
        -0.095, -0.095, 0, -0.095, -0.095, 0.5, 0.095, -0.095, 0.5, 0.095, -0.095, 0, -0.095, 0.095, 0,
        -0.095, 0.095, 0.5, 0.095, 0.095, 0.5, 0.095, 0.095, 0, -0.18, -0.18, 0, -0.18, 0.18, 0, 0.18, 0.18,
        0, 0.18, -0.18, 0, 0, 0, -0.34, 0, 0, 0.5
      ];
      const indices = [
        0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7, 8, 9, 9, 10, 10, 11, 11, 8, 8,
        12, 9, 12, 10, 12, 11, 12, 13
      ];
      const primitive = NodeProxy.createLinePrimitive(
        vertices,
        indices,
        new BoundingBox(new Vector3(-0.18, -0.18, -0.34), new Vector3(0.18, 0.18, 0.5))
      );
      this._directionalLightPrimitive.set(primitive);
    }
    return new Mesh(
      this._scene,
      this._directionalLightPrimitive.get(),
      this._lightProxyMaterial.get().createInstance()
    );
  }
  private getSpotLightProxyMesh() {
    if (!this._spotLightPrimitive.get()) {
      const vertices: number[] = [0, 0, 0];
      const indices: number[] = [];
      const segmentCount = 8;
      for (let i = 0; i < segmentCount; i++) {
        const angle = (i / segmentCount) * Math.PI * 2;
        vertices.push(Math.cos(angle) * 0.2, Math.sin(angle) * 0.2, -1);
      }
      for (let i = 0; i < segmentCount; i++) {
        const thisIndex = i + 1;
        const nextIndex = ((i + 1) % segmentCount) + 1;
        indices.push(0, thisIndex);
        indices.push(thisIndex, nextIndex);
      }
      this._spotLightPrimitive.set(
        NodeProxy.createLinePrimitive(
          vertices,
          indices,
          new BoundingBox(new Vector3(-0.2, -0.2, -1), new Vector3(0.2, 0.2, 0))
        )
      );
    }
    return new Mesh(
      this._scene,
      this._spotLightPrimitive.get(),
      this._lightProxyMaterial.get().createInstance()
    );
  }
  private getPointLightProxyMesh() {
    if (!this._diamondPrimitive.get()) {
      const primitive = new Primitive();
      primitive.createAndSetVertexBuffer(
        'position_f32x3',
        new Float32Array([0, 0.2, 0, -0.1, 0, 0.1, 0.1, 0, 0.1, 0.1, 0, -0.1, -0.1, 0, -0.1, 0, -0.2, 0])
      );
      primitive.createAndSetIndexBuffer(
        new Uint16Array([0, 1, 0, 2, 0, 3, 0, 4, 5, 1, 5, 2, 5, 3, 5, 4, 1, 2, 2, 3, 3, 4, 4, 1])
      );
      primitive.primitiveType = 'line-list';
      primitive.indexStart = 0;
      primitive.indexCount = primitive.getIndexBuffer().length;
      primitive.setBoundingVolume(new BoundingBox(new Vector3(-0.1, -0.2, -0.1), new Vector3(0.1, 0.2, 0.1)));
      this._diamondPrimitive.set(primitive);
    }
    return new Mesh(
      this._scene,
      this._diamondPrimitive.get(),
      this._lightProxyMaterial.get().createInstance()
    );
  }
  private getRectLightProxyMesh() {
    if (!this._rectLightPrimitive.get()) {
      const primitive = NodeProxy.createLinePrimitive(
        [-0.5, -0.5, 0, -0.5, 0.5, 0, 0.5, 0.5, 0, 0.5, -0.5, 0, 0, 0, 0, 0, 0, -0.25],
        [0, 1, 1, 2, 2, 3, 3, 0, 4, 5],
        new BoundingBox(new Vector3(-0.5, -0.5, -0.25), new Vector3(0.5, 0.5, 0))
      );
      this._rectLightPrimitive.set(primitive);
    }
    return new Mesh(
      this._scene,
      this._rectLightPrimitive.get(),
      this._lightProxyMaterial.get().createInstance()
    );
  }
  private getLocalFogVolumeProxyMesh() {
    return new Mesh(
      this._scene,
      this.getFogSpherePrimitive(),
      this._lightProxyMaterial.get().createInstance()
    );
  }
  /** Edges of a box reaching from -1 to 1 */
  private getFogBoxPrimitive() {
    if (!this._fogBoxPrimitive.get()) {
      this._fogBoxPrimitive.set(
        NodeProxy.createLinePrimitive(
          [-1, -1, -1, 1, -1, -1, 1, -1, 1, -1, -1, 1, -1, 1, -1, 1, 1, -1, 1, 1, 1, -1, 1, 1],
          [0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7],
          new BoundingBox(new Vector3(-1, -1, -1), new Vector3(1, 1, 1))
        )
      );
    }
    return this._fogBoxPrimitive.get();
  }
  private getFogSpherePrimitive() {
    if (!this._fogVolumePrimitive.get()) {
      // Three great circles of a unit sphere, one about each axis
      const vertices: number[] = [];
      const indices: number[] = [];
      const n = FOG_VOLUME_PROXY_SEGMENTS;
      for (let axis = 0; axis < 3; axis++) {
        const base = axis * n;
        for (let i = 0; i < n; i++) {
          const angle = (i / n) * Math.PI * 2;
          const c = Math.cos(angle);
          const s = Math.sin(angle);
          if (axis === 0) {
            vertices.push(0, c, s);
          } else if (axis === 1) {
            vertices.push(c, 0, s);
          } else {
            vertices.push(c, s, 0);
          }
          indices.push(base + i, base + ((i + 1) % n));
        }
      }
      this._fogVolumePrimitive.set(
        NodeProxy.createLinePrimitive(
          vertices,
          indices,
          new BoundingBox(new Vector3(-1, -1, -1), new Vector3(1, 1, 1))
        )
      );
    }
    return this._fogVolumePrimitive.get();
  }
  private getSoundEmitterProxyMesh() {
    if (!this._soundEmitterPrimitive.get()) {
      const { vertices, indices, extent } = buildSoundEmitterIcon();
      this._soundEmitterPrimitive.set(
        NodeProxy.createLinePrimitive(
          vertices,
          indices,
          new BoundingBox(new Vector3(-extent, -extent, -extent), new Vector3(extent, extent, extent))
        )
      );
    }
    return new Mesh(
      this._scene,
      this._soundEmitterPrimitive.get(),
      this._lightProxyMaterial.get().createInstance()
    );
  }
  private getPerspectiveCameraProxyMesh() {
    if (!this._perspectiveCameraPrimitive.get()) {
      const primitive = new TetrahedronFrameShape({
        height: 1,
        sizeX: 1,
        sizeZ: 1,
        transform: Matrix4x4.translation(new Vector3(0, 0, -1)).rotateRight(
          Quaternion.fromAxisAngle(Vector3.axisPX(), Math.PI * 0.5)
        )
      });
      this._perspectiveCameraPrimitive.set(primitive);
    }
    return new Mesh(
      this._scene,
      this._perspectiveCameraPrimitive.get(),
      this._lightProxyMaterial.get().createInstance()
    );
  }
}
