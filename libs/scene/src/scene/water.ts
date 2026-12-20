import { Vector2, Vector4 } from '@zephyr3d/base';
import type { Matrix4x4, Nullable, Ray } from '@zephyr3d/base';
import { applyMixins, Vector3, DRef } from '@zephyr3d/base';
import type { Scene } from './scene';
import { GraphNode } from './graph_node';
import { mixinDrawable } from '../render/drawable_mixin';
import type {
  ClipmapGatherContext,
  Drawable,
  DrawContext,
  PickTarget,
  PrimitiveInstanceInfo,
  RenderQueue
} from '../render';
import { Primitive } from '../render';
import { Clipmap, FBMWaveGenerator } from '../render';
import { setWaterSubmergence } from '../render/underwater';
import { WaterMaterial } from '../material/water';
import { ShaderHelper } from '../material/shader/helper';
import {
  InteractiveWaveGenerator,
  type WaterBathymetry,
  type WaterInteraction
} from '../render/water_interaction';
import type { ClipmapTerrain } from './terrain-cm/terrain-cm';
import type { WaterDebugOutput, WaterRefractionMode, WaterRestSurface } from '../material/water';
import type { AbstractDevice, BindGroup, FrameBuffer, GPUProgram, RenderStateSet } from '@zephyr3d/device';
import type { WaveGenerator } from '../render/wavegenerator';
import { QUEUE_OPAQUE } from '../values';
import { BoundingBox } from '../utility/bounding_volume';
import type { Camera } from '../camera';
import { getDevice } from '../app/api';
import { TerrainWaterlineSource, WaterlineField } from '../render/sdf/waterline';
import { WaterFootprint } from '../render/water_footprint';
import type { WaterFootprintHit } from '../render/water_footprint';
import { RenderGraphExecutor } from '../render/rendergraph/executor';

/** Mean earth radius in meters, for the horizon distance. @internal */
const EARTH_RADIUS = 6371000;
/** Floor on the eye height feeding the horizon distance, in meters. @internal */
const MIN_HORIZON_EYE_HEIGHT = 0.1;
/**
 * How far past the tessellated surface the skirt's outer edge is placed, as a
 * multiple of the view distance. Its depth is pinned to the far plane.
 * @internal
 */
const SKIRT_DISTANCE_FACTOR = 10;
/**
 * Region rectangle standing in for "no bounds", matching the WaterMaterial
 * default. @internal
 */
const WHOLE_DOMAIN = new Vector4(-99999, -99999, 99999, 99999);
/**
 * The shore field's levels around the camera: cells along a side and the
 * finest cell size in metres, each level twice the size of the one before,
 * laid out as the foam field's are.
 */
const SHORE_FIELD_LEVELS = 4;
const SHORE_FIELD_CELLS = 256;
const SHORE_FIELD_CELL_SIZE = 0.5;
/** Shore field levels rebuilt in a frame at most, so the camera crossing every level's cell at once is no spike. */
const SHORE_FIELD_REBUILDS = 2;
/**
 * Cells the camera may stray from a shore field level's centre before it is rebuilt around it:
 * rebuilding every cell would rebuild the finest level each frame while the camera moves fast.
 */
const SHORE_FIELD_RECENTER = 8;
/** No waterline grid: 0 cells. */
const NO_REGIONS: readonly Vector4[] = [new Vector4(0, 0, 1, 0)];
/**
 * Cells of a waterline field by which its distance to the waterline can fall short of the
 * nearest ground above the water: half a cell to a seed's edge, one between the texels a sample
 * blends, and the smoothing's four either side (see WaterlineField), rounded up.
 */
const OPEN_WATER_FIELD_CELLS = 6;

/**
 * One evaluated point of a water surface, in world space.
 *
 * `nx`/`ny`/`nz` are only filled when the caller asked for normals; otherwise
 * they stay at the straight-up default.
 *
 * @public
 */
export interface SurfacePointHit {
  /** World X of the displaced surface. */
  x: number;
  /** World Y of the displaced surface. */
  y: number;
  /** World Z of the displaced surface. */
  z: number;
  /** X component of the surface normal. */
  nx: number;
  /** Y component of the surface normal. */
  ny: number;
  /** Z component of the surface normal. */
  nz: number;
}

/**
 * Water scene node
 * @public
 */
export class Water extends applyMixins(GraphNode, mixinDrawable) implements Drawable {
  private readonly _pickTarget: PickTarget;
  private _clipmap: Clipmap;
  private _renderData: Nullable<PrimitiveInstanceInfo[]>;
  /**
   * For each entry of _renderData, how many of its instances lie near the shore, ahead of the
   * open water's (see WaterMaterial.splitsOpenWater); null to draw them all as near it
   */
  private _openWaterFirst: Nullable<number[]>;
  private _gridScale: number;
  private _viewDistance: number;
  private _animationSpeed: number;
  private _timeStart: number;
  /** Wave clock, in seconds. Advanced by `animationSpeed` per frame. */
  private _waveTime: number;
  /** Elapsed time at the previous update, for the frame delta. */
  private _lastUpdateTime: number;
  private _feedbackProgram: DRef<GPUProgram>;
  /** Hash of the wave generator the feedback program was built for. */
  private _feedbackHash: string;
  private _feedbackBindGroup: DRef<BindGroup>;
  private _feedbackPrimitive: DRef<Primitive>;
  private _feedbackRenderTarget: DRef<FrameBuffer>;
  private _feedbackRenderStates: Nullable<RenderStateSet>;
  /**
   * Tail of the surface-query queue. The feedback pass reuses one vertex buffer
   * and render target, so requests are serialized in issue order.
   */
  private _feedbackQueue: Promise<void>;
  /**
   * Frame numbers of the stages of the most recent surface-point query, for
   * latency diagnostics: when it was requested, when its render was recorded,
   * and when the readback resolved. All are `device.frameInfo.frameCounter`.
   * @public
   */
  lastFeedbackTiming = { issued: 0, recorded: 0, mapped: 0 };
  private readonly _material: DRef<WaterMaterial>;
  /** Mesh drawn in place of the clipmap, or empty for the clipmap. See {@link Water.surfaceMesh}. */
  private readonly _surfaceMesh: DRef<Primitive>;
  /** Outline of the surface mesh, while one is set. */
  private _footprint: Nullable<WaterFootprint> = null;
  /**
   * Lowest and highest world height of the surface mesh's bounds, for a
   * sloped rest surface (see {@link restSurface}); refreshed with the region.
   */
  private readonly _restRange = new Vector2(0, 0);
  /** Scratch for the rest surface's queries. */
  private readonly _restHit: WaterFootprintHit = { triangle: 0, w0: 0, w1: 0, w2: 0 };
  private readonly _restCorners = new Float32Array(9);
  /** {@link getRestHeight}, for the interaction field's disturbers. */
  private readonly _restLevelAt = (x: number, z: number) => this.getRestHeight(x, z);
  /** {@link overlapsXZRect}, for the interaction field's disturbers. */
  private readonly _overlapsRect = (minX: number, minZ: number, maxX: number, maxZ: number) =>
    this.overlapsXZRect(minX, minZ, maxX, maxZ);
  /**
   * Whether each camera was inside this body of water on its previous update;
   * the submerged test has a dead band around the surface, so it needs the
   * crossing direction.
   */
  private readonly _submerged: WeakMap<Camera, boolean>;
  /**
   * Creates an instance of Water node
   * @param scene - Scene object
   */
  constructor(scene: Scene) {
    super(scene);
    this._pickTarget = { node: this };
    this._clipmap = new Clipmap(32, []);
    this._renderData = null;
    this._openWaterFirst = null;
    this._gridScale = 1;
    this._viewDistance = 0;
    this._animationSpeed = 1;
    this._timeStart = 0;
    this._waveTime = 0;
    this._lastUpdateTime = 0;
    this._material = new DRef(new WaterMaterial());
    this._surfaceMesh = new DRef();
    this._material.get()!.region = new Vector4(-1, -1, 1, 1);
    this._material.get()!.TAAStrength = 0.2;
    this.waveGenerator = new FBMWaveGenerator();
    this._feedbackProgram = new DRef();
    this._feedbackHash = '';
    this._feedbackBindGroup = new DRef();
    this._feedbackPrimitive = new DRef();
    this._feedbackRenderTarget = new DRef();
    this._feedbackRenderStates = null;
    this._feedbackQueue = Promise.resolve();
    this._submerged = new WeakMap();
    scene.queuePerCameraUpdateNode(this);
  }
  /** Disposes the water node */
  protected onDispose() {
    super.onDispose();
    this._clipmap.dispose();
    this._shoreField?.dispose();
    this._shoreSource?.dispose();
    this._shoreField = null;
    this._shoreSource = null;
    this._renderData = null;
    this._openWaterFirst = null;
    this._feedbackBindGroup.dispose();
    this._feedbackPrimitive.dispose();
    this._feedbackProgram.dispose();
    this._feedbackRenderStates = null;
    if (this._feedbackRenderTarget.get()) {
      this._feedbackRenderTarget.get()!.getColorAttachment(0).dispose();
      this._feedbackRenderTarget.get()!.getColorAttachment(1).dispose();
      this._feedbackRenderTarget.dispose();
    }
    this._material.dispose();
    this._surfaceMesh.dispose();
    this._footprint?.dispose();
    this._footprint = null;
  }
  /**
   * A mesh drawn as the water surface in place of the clipmap, for a body of
   * water of any outline: a pool, a pond, a moat. Null, the default, for the
   * clipmap, which an open sea needs.
   *
   * The mesh is densely tessellated: its outline is the water's, and its
   * vertices are what the waves displace, so they need to be about as close as
   * the detail the waves are to show. By default it is a plane at its local
   * y = 0, heights the vertices may have are ignored, and the node's world
   * height is the water level; see {@link restSurface} for a mesh whose own
   * heights are the still water.
   *
   * The node is transformed in full while a mesh is set, parents included, and
   * its scale scales the mesh rather than giving the extent of the water. Turn
   * it about Y only: the water stays level whatever its rotation.
   * {@link Water.infinite}, {@link Water.gridScale} and {@link Water.wireframe}
   * have no effect on a mesh.
   */
  get surfaceMesh(): Nullable<Primitive> {
    return this._surfaceMesh.get();
  }
  set surfaceMesh(val: Nullable<Primitive>) {
    this.setSurfaceMesh(val);
  }
  /**
   * Sets {@link surfaceMesh}, optionally with the mesh's triangles on the CPU,
   * which spares reading them back from the GPU for the outline: a mesh built
   * on the CPU knows its outline at once.
   *
   * @param val - The mesh, or null for the clipmap.
   * @param triangles - The mesh's local positions, three floats per vertex, and
   *   its triangle indices.
   */
  setSurfaceMesh(
    val: Nullable<Primitive>,
    triangles?: { positions: ArrayLike<number>; indices: ArrayLike<number> }
  ) {
    if (val !== this._surfaceMesh.get() || triangles) {
      this._surfaceMesh.set(val);
      this._footprint?.dispose();
      this._footprint = val ? new WaterFootprint(val, triangles) : null;
      this.material.surfaceMode = val ? 'mesh' : 'clipmap';
      // Both transforms and the region depend on the surface (_onTransformChanged)
      this.invalidateTransform(true);
      this.invalidateWorldBoundingVolume(false);
    }
  }
  /**
   * Where the still water of a {@link surfaceMesh} lies. `level`, the default,
   * takes the mesh as a plane at its local y = 0 and the node's height as the
   * water level. `mesh` takes the mesh's own heights as the still water, a
   * surface that may slope, as a river descending its course does; the waves
   * are raised over it.
   *
   * A sloped surface needs normals in the mesh, facing up, and is meant for
   * gentle slopes, up to about 15%: the waves are laid out over world XZ and
   * raised along world Y, so they stretch on a steeper one. The shore waves,
   * the caustics and the interaction field's shallow-water depth, which all
   * work from one level, are off on it. No effect on the clipmap.
   */
  get restSurface(): WaterRestSurface {
    return this.material.restSurface;
  }
  set restSurface(val: WaterRestSurface) {
    if (val !== this.material.restSurface) {
      this.material.restSurface = val;
      // The region and the height range take the mesh as its rest surface does
      this.material.region = this.surfaceMeshRegion() ?? this.clipmapRegion();
      this.invalidateWorldBoundingVolume(false);
    }
  }
  /**
   * Whether the still water is a sloped surface: a {@link surfaceMesh} with
   * {@link restSurface} `mesh`.
   */
  get slopedSurface() {
    return !!this.surfaceMesh && this.material.restSurface === 'mesh';
  }
  /**
   * World height of the still water over a world XZ position: the water level,
   * or on a sloped surface (see {@link restSurface}) the mesh's height there.
   * A sloped surface answers the middle of its height range outside its
   * outline, or before the outline is known.
   */
  getRestHeight(x: number, z: number): number {
    if (!this.slopedSurface) {
      return this.worldMatrix.m13;
    }
    return this.restHeightAt(x, z) ?? (this._restRange.x + this._restRange.y) * 0.5;
  }
  /**
   * World height of a sloped surface's still water over a world XZ position,
   * or null outside its outline or before the outline is known.
   * @internal
   */
  restHeightAt(x: number, z: number): Nullable<number> {
    const hit = this.locateRest(x, z);
    if (!hit) {
      return null;
    }
    const c = this._restCorners;
    this._footprint!.getTriangle(hit.triangle, c);
    const lx = c[0] * hit.w0 + c[3] * hit.w1 + c[6] * hit.w2;
    const ly = c[1] * hit.w0 + c[4] * hit.w1 + c[7] * hit.w2;
    const lz = c[2] * hit.w0 + c[5] * hit.w1 + c[8] * hit.w2;
    const m = this.worldMatrix;
    return m.m10 * lx + m.m11 * ly + m.m12 * lz + m.m13;
  }
  /**
   * World normal of a sloped surface's still water over a world XZ position,
   * facing up: that of the mesh triangle there. Straight up outside the outline.
   * @internal
   */
  restNormalAt(x: number, z: number, out: Vector3): Vector3 {
    const hit = this.locateRest(x, z);
    if (!hit) {
      return out.setXYZ(0, 1, 0);
    }
    const c = this._restCorners;
    this._footprint!.getTriangle(hit.triangle, c);
    const m = this.worldMatrix;
    const p = [0, 3, 6].map((o) =>
      m.transformPointAffine(new Vector3(c[o], c[o + 1], c[o + 2]), new Vector3())
    );
    const e1 = Vector3.sub(p[1], p[0], new Vector3());
    const e2 = Vector3.sub(p[2], p[0], new Vector3());
    Vector3.cross(e1, e2, out);
    if (out.y < 0) {
      out.scaleBy(-1);
    }
    const len = out.magnitude;
    return len > 0 ? out.scaleBy(1 / len) : out.setXYZ(0, 1, 0);
  }
  /**
   * World velocity of the water's current over a world XZ position, in meters
   * per second, horizontal: not that of the waves, which move the water to and
   * fro without carrying it. Zero here; a {@link River} answers the flow along
   * its courses.
   * @param x - World X
   * @param z - World Z
   * @param out - Receives the velocity; a new vector if not given
   * @returns The velocity
   */
  getFlowVelocity(x: number, z: number, out?: Vector3): Vector3 {
    return (out ?? new Vector3()).setXYZ(0, 0, 0);
  }
  /** The surface mesh's triangle over a world XZ position, on a sloped surface. @internal */
  private locateRest(x: number, z: number): Nullable<WaterFootprintHit> {
    const footprint = this._footprint;
    if (!this.slopedSurface || !footprint?.ready) {
      return null;
    }
    // Back onto the mesh's local XZ along world Y, as containsWorldXZ does
    const m = this.worldMatrix;
    const det = m.m00 * m.m22 - m.m02 * m.m20;
    if (Math.abs(det) < 1e-12) {
      return null;
    }
    const dx = x - m.m03;
    const dz = z - m.m23;
    const lx = (m.m22 * dx - m.m02 * dz) / det;
    const lz = (m.m00 * dz - m.m20 * dx) / det;
    return footprint.locateLocal(lx, lz, this._restHit) ? this._restHit : null;
  }
  /**
   * Whether a world XZ position is over this water: inside the outline of the
   * {@link surfaceMesh}, or inside the extent of the clipmap. Before the
   * outline of a mesh is known, inside its bounds. An {@link infinite} surface
   * covers every position, which this does not account for.
   * @param x - World X
   * @param z - World Z
   */
  containsXZ(x: number, z: number): boolean {
    const inside = this._footprint?.containsWorldXZ(x, z, this.worldMatrix);
    if (inside !== null && inside !== undefined) {
      return inside;
    }
    const region = this.material.region;
    return x >= region.x && x <= region.z && z >= region.y && z <= region.w;
  }
  /**
   * Whether this water may reach into a world XZ rectangle, erring towards
   * true: the outline of the {@link surfaceMesh} by its triangles' bounds, or
   * the extent of the clipmap. Before the outline of a mesh is known, and for
   * an {@link infinite} surface, true.
   * @internal
   */
  overlapsXZRect(minX: number, minZ: number, maxX: number, maxZ: number): boolean {
    if (this._footprint) {
      return this._footprint.overlapsWorldRect(minX, minZ, maxX, maxZ, this.worldMatrix) ?? true;
    }
    if (this.infinite) {
      return true;
    }
    const region = this.material.region;
    return maxX >= region.x && minX <= region.z && maxZ >= region.y && minZ <= region.w;
  }
  /**
   * World XZ area of the water: of the outline of the {@link surfaceMesh}, or
   * of the extent of the clipmap. Before the outline of a mesh is known, of
   * its bounds.
   * @internal
   */
  get surfaceArea(): number {
    const area = this._footprint?.worldArea(this.worldMatrix) ?? 0;
    if (area > 0) {
      return area;
    }
    const region = this.material.region;
    return Math.max(0, region.z - region.x) * Math.max(0, region.w - region.y);
  }
  /**
   * The outline of the {@link surfaceMesh} drawn into a texture over a world
   * XZ rectangle, which the caustics clip the water to; null for the clipmap,
   * whose extent is its region. Draws on its own framebuffer, so call it
   * outside a render pass.
   * @internal
   */
  getFootprintMask(device: AbstractDevice) {
    return this._footprint?.updateMask(device, this.worldMatrix, this.material.region) ?? null;
  }
  /**
   * Distance along a ray in the node's local space to the rest surface of the
   * {@link surfaceMesh}, the mesh's local y = 0 plane, where it is inside the
   * outline, or on a sloped surface (see {@link restSurface}) the mesh's own
   * triangles; null where it misses, or without a mesh. Before the outline is
   * known, the plane within the mesh's bounds; a sloped surface misses.
   * @internal
   */
  raycastSurface(localRay: Ray): Nullable<number> {
    const surface = this.surfaceMesh;
    const dir = localRay.direction;
    const origin = localRay.origin;
    if (surface && this.material.restSurface === 'mesh') {
      return this._footprint?.raycastLocal(origin.x, origin.y, origin.z, dir.x, dir.y, dir.z) ?? null;
    }
    if (!surface || Math.abs(dir.y) < 1e-8) {
      return null;
    }
    const t = -origin.y / dir.y;
    if (!(t >= 0)) {
      return null;
    }
    const x = origin.x + dir.x * t;
    const z = origin.z + dir.z * t;
    const inside = this._footprint?.containsLocal(x, z);
    if (inside !== null && inside !== undefined) {
      return inside ? t : null;
    }
    const aabb = surface.getBoundingVolume()?.toAABB();
    return aabb &&
      x >= aabb.minPoint.x &&
      x <= aabb.maxPoint.x &&
      z >= aabb.minPoint.z &&
      z <= aabb.maxPoint.z
      ? t
      : null;
  }
  /** Whether water should be drawn with lines */
  get wireframe() {
    return this._clipmap.wireframe;
  }
  set wireframe(val: boolean) {
    this._clipmap.wireframe = !!val;
  }
  /** Material of the water */
  get material() {
    return this._material.get()!;
  }
  /**
   * Wave generator object of the water: the source of the ambient surface.
   *
   * While an {@link interaction} is attached the surface actually drawn is
   * this generator plus the interaction field; this still returns the
   * generator on its own.
   */
  get waveGenerator() {
    return this.material.baseWaveGenerator;
  }
  set waveGenerator(waveGenerator) {
    this.material.waveGenerator = waveGenerator;
    if (this.material.needUpdate()) {
      this.scene?.queueUpdateNode(this);
    }
  }
  /**
   * Dynamic height field layered over the surface, driven by things touching
   * the water, or null for none. See {@link WaterInteraction}.
   *
   * The field is stepped on this water's own clock, so {@link animationSpeed}
   * scales it too; it is added everywhere the surface is evaluated, so
   * {@link getSurfacePoint} and the caustics see it as well.
   */
  get interaction() {
    return this.material.interaction;
  }
  set interaction(val: Nullable<WaterInteraction>) {
    this.material.interaction = val;
    if (this.material.needUpdate()) {
      this.scene?.queueUpdateNode(this);
    }
  }
  /**
   * Whether the surface reads as an unbounded ocean reaching the horizon,
   * rather than a body of water ending at the node's extent.
   *
   * Off by default. The region test is skipped while this is on.
   *
   * The horizon is reached without touching the camera's far plane: the
   * clipmap's outermost ring is drawn as a skirt whose outer vertices are
   * pushed well past it with their depth pinned to the far value.
   *
   * Only the clipmap can be infinite: reads false while a {@link surfaceMesh}
   * is set, which keeps the setting for when it is removed.
   */
  get infinite() {
    return this.material.infinite;
  }
  set infinite(val: boolean) {
    const before = this.material.infinite;
    this.material.infinite = !!val;
    if (this.material.infinite !== before) {
      this.invalidateWorldBoundingVolume(false);
    }
  }
  /**
   * How far the surface is built out from the camera while {@link infinite} is
   * on, in meters. 0 derives it from the true horizon distance for the camera's
   * height above the water.
   *
   * Geometry cost grows only logarithmically. Keep it within the sky's
   * {@link SkyRenderer.aerialPerspectiveDistance}, or the far water stops
   * converging towards the sky colour and shows a hard band.
   */
  get viewDistance() {
    return this._viewDistance;
  }
  set viewDistance(val: number) {
    this._viewDistance = Math.max(0, val);
  }
  /**
   * Animation speed of the water. Zero freezes the surface where it is rather
   * than resetting it: the wave phase is accumulated, and this scales the
   * increment.
   */
  get animationSpeed() {
    return this._animationSpeed;
  }
  set animationSpeed(val) {
    this._animationSpeed = val;
  }
  /**
   * The wave clock the surface is currently at, in seconds.
   *
   * The time the displaced surface was last evaluated with (the value
   * {@link WaterMaterial.update} is handed), not the scene's elapsed time. CPU
   * samplers of the surface should use this clock; it matches `elapsedInSeconds`
   * from {@link SceneNode.update} only while {@link animationSpeed} is 1 and the
   * water has not been paused.
   */
  get waveTime() {
    return this._waveTime;
  }
  /** TAA strength of the water */
  get TAAStrength() {
    return this.material.TAAStrength;
  }
  set TAAStrength(val) {
    this.material.TAAStrength = val;
  }
  /**
   * Whether this water projects caustics onto the geometry below it.
   *
   * Needs a shadow-casting directional light and a WebGL2/WebGPU device; the
   * caustics pass switches itself off when either is missing, and when the sun
   * drops close to the horizon.
   */
  get causticsEnabled() {
    return this.material.causticsEnabled;
  }
  set causticsEnabled(val: boolean) {
    this.material.causticsEnabled = val;
  }
  /** Strength of the caustic contrast. 0 leaves the light unmodulated. */
  get causticsIntensity() {
    return this.material.causticsIntensity;
  }
  set causticsIntensity(val: number) {
    this.material.causticsIntensity = val;
  }
  /** Depth in meters below the surface where the caustics are in focus. */
  get causticsDepth() {
    return this.material.causticsDepth;
  }
  set causticsDepth(val: number) {
    this.material.causticsDepth = val;
  }
  /**
   * Whether caustics land on the scene rather than on a plane at
   * {@link causticsDepth}. WebGL2 keeps the plane regardless.
   */
  get causticsSceneDepth() {
    return this.material.causticsSceneDepth;
  }
  set causticsSceneDepth(val: boolean) {
    this.material.causticsSceneDepth = val;
  }
  /**
   * Furthest distance in meters from the camera the caustic map reaches; the
   * map is fitted to the part of the water within this distance.
   */
  get causticsRange() {
    return this.material.causticsRange;
  }
  set causticsRange(val: number) {
    this.material.causticsRange = val;
  }
  /**
   * Width in meters of the band the caustics fade out over at the edge of the
   * map, or 0 to derive it from {@link causticsRange}.
   */
  get causticsFadeDistance() {
    return this.material.causticsFadeDistance;
  }
  set causticsFadeDistance(val: number) {
    this.material.causticsFadeDistance = val;
  }
  /**
   * How strongly caustic map texels are concentrated near the camera, 0 to
   * spread them evenly. Ignored while the map already fits the water within
   * {@link causticsRange}.
   */
  get causticsWarp() {
    return this.material.causticsWarp;
  }
  set causticsWarp(val: number) {
    this.material.causticsWarp = val;
  }
  /** Water depth in metres below which no caustics show. */
  get causticsMinDepth() {
    return this.material.causticsMinDepth;
  }
  set causticsMinDepth(val: number) {
    this.material.causticsMinDepth = val;
  }
  /**
   * Whether a camera inside this body of water sees the water from the inside:
   * the medium applied to the whole scene, the sky replaced by water, and the
   * surface read from below with its Snell window.
   *
   * Uses the same medium coefficients the surface does ({@link absorption},
   * {@link scattering} and their scales). Atmospheric fog is suppressed while
   * submerged. Only reaches opaque geometry, like the atmospheric fog it
   * replaces.
   */
  get underwaterEnabled() {
    return this.material.underwaterEnabled;
  }
  set underwaterEnabled(val: boolean) {
    this.material.underwaterEnabled = val;
  }
  /**
   * Scale on the downwelling sky light that fills the water column, 1 for the
   * value the sky implies. This is what the water fades to in the distance, so
   * it also sets how bright the underwater haze reads.
   */
  get underwaterAmbientIntensity() {
    return this.material.underwaterAmbientIntensity;
  }
  set underwaterAmbientIntensity(val: number) {
    this.material.underwaterAmbientIntensity = val;
  }
  /**
   * Whether shafts of sunlight are marched through the water column.
   *
   * Reads the caustic map as the surface's transmittance. Needs
   * {@link causticsEnabled}; switches itself off wherever the map is
   * unavailable.
   */
  get underwaterGodRays() {
    return this.material.underwaterGodRays;
  }
  set underwaterGodRays(val: boolean) {
    this.material.underwaterGodRays = val;
  }
  /** Strength of the light shafts, 1 for the value the medium implies. */
  get underwaterGodRayIntensity() {
    return this.material.underwaterGodRayIntensity;
  }
  set underwaterGodRayIntensity(val: number) {
    this.material.underwaterGodRayIntensity = val;
  }
  /**
   * Samples taken along each view ray for the light shafts. Raise it when the
   * shafts read as grain rather than as beams.
   */
  get underwaterGodRaySteps() {
    return this.material.underwaterGodRaySteps;
  }
  set underwaterGodRaySteps(val: number) {
    this.material.underwaterGodRaySteps = val;
  }
  /**
   * Whether geometry standing in the water breaks the light shafts. Off by
   * default.
   *
   * Without it a shaft runs straight through a piling or a hull. Costs a shadow
   * map lookup per march step, roughly doubling the cost of the shafts.
   */
  get underwaterGodRayShadow() {
    return this.material.underwaterGodRayShadow;
  }
  set underwaterGodRayShadow(val: boolean) {
    this.material.underwaterGodRayShadow = val;
  }
  /**
   * Half-width in meters of the dead band around the surface the submerged test
   * uses, so a camera sitting at water level does not flip state every frame.
   * The test is against the rest plane, not the displaced surface.
   */
  get underwaterHysteresis() {
    return this.material.underwaterHysteresis;
  }
  set underwaterHysteresis(val: number) {
    this.material.underwaterHysteresis = val;
  }
  /**
   * Strength of the glow of a backlit wave crest, 0 to disable. Authored, not
   * scaled by the light's intensity; {@link subsurfaceTint} supplies the hue.
   */
  get subsurfaceIntensity() {
    return this.material.subsurfaceIntensity;
  }
  set subsurfaceIntensity(val: number) {
    this.material.subsurfaceIntensity = val;
  }
  /**
   * Height above the still-water level, in meters, over which the lit wall of
   * a crest thins by a factor of `e`. Lower for a calm sea, higher so only the
   * tallest crests glow.
   */
  get subsurfaceCrestHeight() {
    return this.material.subsurfaceCrestHeight;
  }
  set subsurfaceCrestHeight(val: number) {
    this.material.subsurfaceCrestHeight = val;
  }
  /**
   * Colour of the crest glow, before the crest gate tints it with the medium's
   * extinction.
   */
  get subsurfaceTint() {
    return this.material.subsurfaceTint;
  }
  set subsurfaceTint(val: Vector3) {
    this.material.subsurfaceTint = val;
  }
  /**
   * Strength of the sunlight scattered out of the water column towards the eye,
   * 1 for the value the medium coefficients imply. Lets shadows darken the
   * water body and a low sun tint it; 0 leaves it lit by the environment alone.
   */
  get sunScatteringIntensity() {
    return this.material.sunScatteringIntensity;
  }
  set sunScatteringIntensity(val: number) {
    this.material.sunScatteringIntensity = val;
  }
  /**
   * Crest to trough height in metres of the waves rolling in to the shore,
   * breaking and running up the beach, 0 for none. They come square on to the
   * coast whatever its shape, and boats ride them. Needs the scene signed
   * distance field (WebGPU, scene SDF enabled).
   */
  get shoreWaveHeight() {
    return this.material.shoreWaveHeight;
  }
  set shoreWaveHeight(val: number) {
    this.material.shoreWaveHeight = val;
  }
  /** Thickness in metres over which a thin sheet of water fades in from the ground under it; 0 disables it. */
  get edgeFadeWidth() {
    return this.material.edgeFadeWidth;
  }
  set edgeFadeWidth(val: number) {
    this.material.edgeFadeWidth = val;
  }
  /** Distance in metres between shore wave crests at the outer edge of their zone. */
  get shoreWaveLength() {
    return this.material.shoreWaveLength;
  }
  set shoreWaveLength(val: number) {
    this.material.shoreWaveLength = val;
  }
  /** Seconds between successive shore waves. */
  get shoreWavePeriod() {
    return this.material.shoreWavePeriod;
  }
  set shoreWavePeriod(val: number) {
    this.material.shoreWavePeriod = val;
  }
  /** How far out from the waterline the shore waves rise, in metres. */
  get shoreWaveZone() {
    return this.material.shoreWaveZone;
  }
  set shoreWaveZone(val: number) {
    this.material.shoreWaveZone = val;
  }
  /** How sharp the shore wave crests become at the shore, 0 for a sine and towards 1 for a cusp. */
  get shoreWaveSharpness() {
    return this.material.shoreWaveSharpness;
  }
  set shoreWaveSharpness(val: number) {
    this.material.shoreWaveSharpness = val;
  }
  /** How far the shore wave crests lean towards the shore there, 0 for upright, 1 for a steep front face. */
  get shoreWaveLean() {
    return this.material.shoreWaveLean;
  }
  set shoreWaveLean(val: number) {
    this.material.shoreWaveLean = val;
  }
  /** How irregular the shore waves are, 0..1: 0 for parallel crests a fixed wavelength apart, higher for each wave with a period and a bend of its own. */
  get shoreWaveIrregularity() {
    return this.material.shoreWaveIrregularity;
  }
  set shoreWaveIrregularity(val: number) {
    this.material.shoreWaveIrregularity = val;
  }
  /** How fast the foam fades, per second: lower leaves longer trails behind breaking waves. */
  get foamFadeRate() {
    return this.material.foamFadeRate;
  }
  set foamFadeRate(val: number) {
    this.material.foamFadeRate = val;
  }
  /** How much foam the open water's breaking crests leave behind to drift and fade; 0 keeps foam only while a crest breaks. */
  get foamTrailStrength() {
    return this.material.foamTrailStrength;
  }
  set foamTrailStrength(val: number) {
    this.material.foamTrailStrength = val;
  }
  /** Share of the wind speed the foam drifts at, about 0.03 in nature. */
  get foamDrift() {
    return this.material.foamDrift;
  }
  set foamDrift(val: number) {
    this.material.foamDrift = val;
  }
  /** Side in metres of the finest square of water around the view whose foam lingers, in the most detail; coarser squares reach eight times as far, beyond which foam shows only while crests break. */
  get foamFieldSize() {
    return this.material.foamFieldSize;
  }
  set foamFieldSize(val: number) {
    this.material.foamFieldSize = val;
  }
  /** How much foam the breaking shore waves make. */
  get shoreWaveFoamStrength() {
    return this.material.shoreWaveFoamStrength;
  }
  set shoreWaveFoamStrength(val: number) {
    this.material.shoreWaveFoamStrength = val;
  }
  /** How much of the shore waves makes foam, 0..1, higher for more. */
  get shoreWaveFoamCoverage() {
    return this.material.shoreWaveFoamCoverage;
  }
  set shoreWaveFoamCoverage(val: number) {
    this.material.shoreWaveFoamCoverage = val;
  }
  /** Water shallower than this many metres makes foam. */
  get shoreWaveShallowFoamDepth() {
    return this.material.shoreWaveShallowFoamDepth;
  }
  set shoreWaveShallowFoamDepth(val: number) {
    this.material.shoreWaveShallowFoamDepth = val;
  }
  /** How much foam shallow water makes. */
  get shoreWaveShallowFoamStrength() {
    return this.material.shoreWaveShallowFoamStrength;
  }
  set shoreWaveShallowFoamStrength(val: number) {
    this.material.shoreWaveShallowFoamStrength = val;
  }
  /** How opaque the foam is that the water makes against walls, rocks and piers standing in it, 0..1; it always rings them whole. */
  get wallFoamStrength() {
    return this.material.wallFoamStrength;
  }
  set wallFoamStrength(val: number) {
    this.material.wallFoamStrength = val;
  }
  /** Speed in metres per second the water has to hit a wall at before it makes any foam there. */
  get wallFoamMinSpeed() {
    return this.material.wallFoamMinSpeed;
  }
  set wallFoamMinSpeed(val: number) {
    this.material.wallFoamMinSpeed = val;
  }
  /** Speed in metres per second at which water hitting a wall makes the most foam. */
  get wallFoamMaxSpeed() {
    return this.material.wallFoamMaxSpeed;
  }
  set wallFoamMaxSpeed(val: number) {
    this.material.wallFoamMaxSpeed = val;
  }
  /** Speed in metres per second the foam drifts out from walls, rocks and piers at: higher for a wider ring of foam around them. */
  get wallFoamDrift() {
    return this.material.wallFoamDrift;
  }
  set wallFoamDrift(val: number) {
    this.material.wallFoamDrift = val;
  }
  /** Seconds the foam each breaking wave brings in lasts, behind the crest and up the beach. */
  get surfFoamDuration() {
    return this.material.surfFoamDuration;
  }
  set surfFoamDuration(val: number) {
    this.material.surfFoamDuration = val;
  }
  /** Water depth in metres at and below which foam stops drifting and stays where it is. */
  get foamSettleDepth() {
    return this.material.foamSettleDepth;
  }
  set foamSettleDepth(val: number) {
    this.material.foamSettleDepth = val;
  }
  /** Water depth in metres at and beyond which foam drifts freely. */
  get foamDriftDepth() {
    return this.material.foamDriftDepth;
  }
  set foamDriftDepth(val: number) {
    this.material.foamDriftDepth = val;
  }
  /** How fast foam settled in shallow water and on the sand fades, as a share of the foam's fade. */
  get settledFoamFade() {
    return this.material.settledFoamFade;
  }
  set settledFoamFade(val: number) {
    this.material.settledFoamFade = val;
  }
  /**
   * How the refracted view sample is located. Defaults to `march`.
   *
   * `offset` skips the depth-buffer search and displaces the screen UV by the
   * wave normal instead: cheaper, but submerged silhouettes smear. For hardware
   * that cannot afford the search.
   */
  get refractionMode() {
    return this.material.refractionMode;
  }
  set refractionMode(val: WaterRefractionMode) {
    this.material.refractionMode = val;
  }
  /**
   * Which intermediate shading term to display instead of the final colour.
   * A debugging aid; leave it at `none` in production. See
   * {@link WaterDebugOutput} for the available views.
   */
  get debugOutput() {
    return this.material.debugOutput;
  }
  set debugOutput(val: WaterDebugOutput) {
    this.material.debugOutput = val;
  }
  /**
   * Depth in meters the cheap refraction mode assumes the water is, used only
   * when {@link refractionMode} is `offset`.
   *
   * Sets how strong the cheap distortion looks. A constant, because an offset
   * scaled by the real depth paints a second copy of anything breaking the surface.
   */
  get cheapRefractionDepth() {
    return this.material.cheapRefractionDepth;
  }
  set cheapRefractionDepth(val: number) {
    this.material.cheapRefractionDepth = val;
  }
  /**
   * Scale on how much the medium blurs what is seen through it, 1 for the width
   * the scattering coefficient and the path length imply. 0 keeps the background
   * sharp at any depth.
   */
  get refractionBlur() {
    return this.material.refractionBlur;
  }
  set refractionBlur(val: number) {
    this.material.refractionBlur = val;
  }
  /** Absorption coefficient sigma_a in 1/m, per RGB channel. */
  get absorption() {
    return this.material.absorption;
  }
  set absorption(val: Vector3) {
    this.material.absorption = val;
  }
  /** Scale for the absorption coefficient. */
  get absorptionScale() {
    return this.material.absorptionScale;
  }
  set absorptionScale(val: number) {
    this.material.absorptionScale = val;
  }
  /** Scattering coefficient sigma_s in 1/m, per RGB channel. */
  get scattering() {
    return this.material.scattering;
  }
  set scattering(val: Vector3) {
    this.material.scattering = val;
  }
  /** Scale for the scattering coefficient. */
  get scatteringScale() {
    return this.material.scatteringScale;
  }
  set scatteringScale(val: number) {
    this.material.scatteringScale = val;
  }
  /**
   * Mean cosine of a single scattering event in the water, in `[0, 0.95]`.
   *
   * 0 scatters equally in all directions; higher brightens the water when
   * looking towards the sun through it.
   */
  get scatterAnisotropy() {
    return this.material.scatterAnisotropy;
  }
  set scatterAnisotropy(val: number) {
    this.material.scatterAnisotropy = val;
  }
  /**
   * Artistic scale on the refracted view offset. 1 is physical, 0 disables it.
   *
   * The offset comes from refracting the view ray by Snell's law and projecting
   * its hit point back to the screen; this only dials it for a stylised look.
   * Values above 1 exaggerate, and the medium tint may stop matching what is
   * visible through the water.
   */
  get refractionScale() {
    return this.material.refractionScale;
  }
  set refractionScale(val) {
    this.material.refractionScale = val;
  }
  /**
   * Scale on the Fresnel reflectance, 1 for the physical value.
   *
   * Below 1 the surface reflects less and shows more of what is beneath it. The
   * F0 floor is scaled with it, so 0 gives no specular response at all.
   */
  get reflectionStrength() {
    return this.material.reflectionStrength;
  }
  set reflectionStrength(val) {
    this.material.reflectionStrength = val;
  }
  /**
   * How much of a folded texel reads as foam.
   *
   * Scales the wave generator's fold measure into a coverage fraction. 0
   * disables foam.
   */
  get foamAmount() {
    return this.material.foamAmount;
  }
  set foamAmount(val: number) {
    this.material.foamAmount = val;
  }
  /**
   * Falloff applied to foam coverage before it is scaled.
   *
   * Above 1 this pushes light folding towards no foam, so only broken crests
   * show any.
   */
  get foamFalloff() {
    return this.material.foamFalloff;
  }
  set foamFalloff(val: number) {
    this.material.foamFalloff = val;
  }
  /** Diffuse albedo of the foam. */
  get foamColor() {
    return this.material.foamColor;
  }
  set foamColor(val: Vector3) {
    this.material.foamColor = val;
  }
  /** {@inheritDoc SceneNode.update} */
  update(frameId: number, elapsedInSeconds: number) {
    if (this.material.needUpdate()) {
      this.scene?.queueUpdateNode(this);
      if (this.hidden) {
        // Nothing shows the waves, the interaction or the foam: leave them be, and
        // pick the phase up from here once the water shows again
        this._lastUpdateTime = elapsedInSeconds;
        return;
      }
      if (this._timeStart === 0) {
        this._timeStart = elapsedInSeconds;
      }
      // Accumulate the scaled delta so a speed of zero freezes the phase in place.
      this._waveTime +=
        Math.max(0, elapsedInSeconds - Math.max(this._timeStart, this._lastUpdateTime)) *
        this._animationSpeed;
      this._lastUpdateTime = elapsedInSeconds;
      const interaction = this.material.interaction;
      if (interaction) {
        interaction.resolveNodes(this.scene);
        interaction.setWaterLevel(
          this.worldMatrix.m13,
          this.slopedSurface ? this._restLevelAt : null,
          this._overlapsRect
        );
      }
      this.material.update(frameId, this._waveTime);
      this.invalidateWorldBoundingVolume(false);
    }
  }
  /** {@inheritDoc SceneNode.updatePerCamera} */
  updatePerCamera(camera: Camera, _elapsedInSeconds: number, _deltaInSeconds: number) {
    const mat = this._material.get();
    if (mat && (this.hidden || !this.hasSurface)) {
      // Not drawn: no surface to gather, no shore or foam field to step
      if (!this.hasSurface) {
        // Nothing to be under either
        this.updateSubmergence(camera, mat);
      }
      this.scene?.queuePerCameraUpdateNode(this);
      return;
    }
    if (mat) {
      const that = this;
      const infinite = mat.infinite;
      let viewDistance = 0;
      if (infinite) {
        viewDistance = this._viewDistance > 0 ? this._viewDistance : this.horizonDistance(camera);
        // The skirt's outer edge sits beyond the tessellated surface to hide its last ring.
        mat.setSkirtDistance(viewDistance * SKIRT_DISTANCE_FACTOR);
      }
      // Tiles a terrain hides from this camera, such as the sea under an island, are not drawn:
      // the surface writes its depth, so its fragments there would all be shaded before failing
      // the depth test. Any terrain will do, each hides what lies under it.
      const terrains = this.surfaceMesh ? null : this.scene?.terrains;
      const gatherContext: ClipmapGatherContext = {
        camera,
        // An unbounded surface is not clipped to the node's region.
        minMaxWorldPos: infinite ? WHOLE_DOMAIN : mat.region,
        gridScale: Math.max(0.01, this._gridScale),
        userData: this,
        frustumCulling: true,
        viewDistance: infinite ? viewDistance : undefined,
        skirt: infinite,
        calcAABB(userData: unknown, minX, maxX, minZ, maxZ, outAABB) {
          const p = that.worldMatrix.transformPointAffine(Vector3.zero());
          if (mat.waveGenerator) {
            mat.waveGenerator.calcClipmapTileAABB(minX, maxX, minZ, maxZ, p.y, outAABB);
          } else {
            outAABB.minPoint.setXYZ(minX, p.y, minZ);
            outAABB.maxPoint.setXYZ(maxX, p.y + 1, maxZ);
          }
        },
        occluded: terrains?.length
          ? (_userData, aabb) => terrains.some((terrain) => terrain.occludesBox(aabb, camera))
          : undefined
      };
      // A mesh surface is drawn as it is
      this._renderData = this.surfaceMesh ? null : this._clipmap.gather(gatherContext);
      this._openWaterFirst = null;
      this.updateSubmergence(camera, mat);
      const interaction = mat.interaction;
      // Still water that slopes has no one level for the waterline or the
      // shore waves; the field's water depth it has where it flows, under the
      // still water of its flow map
      const level = !this.slopedSurface;
      const flowing = !level && !!mat.flowMap?.hasFlow;
      const wantsDepth = (level || flowing) && !!interaction && interaction.shallowDepth > 0;
      const wantsShore = level && mat.shoreWaveHeight > 0;
      if ((wantsShore || (wantsDepth && level)) && this.scene?.sdf.enabled) {
        // The interaction field and the shore waves read the waterline at the rest level
        this.scene.sdf.global?.waterline.request(this.worldMatrix.m13);
      }
      if (wantsShore) {
        // The waves and the beach's foam follow the terrain alone, in levels
        // out to the foam field's reach; the foam against walls, rocks and
        // piers the scene field's single level. Without a terrain the scene
        // field shapes the waves too.
        const terrainField = this.updateShoreField(camera);
        const waterline = this.scene?.sdf.enabled ? this.scene.sdf.global?.waterline : null;
        const wall = waterline?.ready ? waterline : null;
        const shore = terrainField?.ready ? terrainField : terrainField ? null : wall;
        mat.setShoreWaveFrame(
          shore?.smoothTexture ?? null,
          shore?.regions ?? NO_REGIONS,
          wall?.smoothTexture ?? null,
          wall?.region ?? NO_REGIONS[0],
          this.worldMatrix.m13
        );
        if (this._renderData && mat.splitsOpenWater) {
          this._openWaterFirst = this.findOpenWater(
            gatherContext,
            mat,
            shore,
            shore && shore === terrainField ? (this._shoreSource?.terrain ?? null) : null
          );
        }
      }
      if (interaction) {
        interaction.setBathymetry(wantsDepth ? this.findBathymetry(camera, !level) : null);
      }
      if (interaction && interaction.followMode === 'camera') {
        const focus = this.viewFocus(camera, interaction.windowSize * 0.5);
        interaction.setFocus(focus.x, focus.y);
      }
      // After the shore waves' frame, which the foam field's sources read
      const foamFocus = this.viewFocus(camera, mat.foamFieldSize * 0.5);
      // A flowing water finds the obstacles standing in it in the scene field's static geometry
      const obstacles = this.scene?.sdf.enabled ? (this.scene.sdf.global ?? null) : null;
      RenderGraphExecutor.profileScope('WaterFoamField', () =>
        mat.updateFoamField(foamFocus.x, foamFocus.y, obstacles)
      );
      this.scene?.queuePerCameraUpdateNode(this);
    }
  }
  /**
   * Where the interaction field reads the depth of the water: the scene
   * field's waterline grid when there is one, else the height map of the
   * terrain under the camera (see {@link Scene.getTerrain}), else nothing.
   * Water that slopes reads the height map under the still water of its flow
   * map, there being no one level for the waterline grid.
   * @param sloped - Whether the still water slopes and flows
   * @internal
   */
  private findBathymetry(camera: Camera, sloped: boolean): Nullable<WaterBathymetry> {
    const level = this.worldMatrix.m13;
    const waterline = !sloped && this.scene?.sdf.enabled ? this.scene.sdf.global?.waterline : null;
    if (waterline?.ready && waterline.texture) {
      const r = waterline.region;
      return {
        kind: 'field',
        texture: waterline.texture,
        region: [r.x, r.y, r.z * r.w, r.z * r.w],
        level
      };
    }
    const terrain = this.shoreTerrain(camera);
    const heightMap = terrain?.heightMap;
    if (!terrain || !heightMap) {
      return null;
    }
    const region = terrain.worldRegion;
    return {
      kind: 'height',
      texture: heightMap,
      region: [region.x, region.y, region.z - region.x, region.w - region.y],
      level,
      heightScale: Math.abs(terrain.scale.y),
      heightOffset: terrain.worldMatrix.m13,
      levelFromFlow: sloped
    };
  }
  /**
   * The terrain the shore waves and the interaction's depth are read from: the one under the
   * camera, which the shore field is built around, else the first (see {@link Scene.getTerrain}).
   * @internal
   */
  private shoreTerrain(camera: Camera): Nullable<ClipmapTerrain> {
    const eye = camera.getWorldPosition();
    return this.scene?.getTerrain(eye.x, eye.z) ?? null;
  }
  /**
   * Rebuilds the shore field, the waterline of the terrain alone in levels
   * around the camera, which the shore waves read, and returns it. Null
   * without a terrain or off WebGPU.
   * @internal
   */
  private updateShoreField(camera: Camera): Nullable<WaterlineField> {
    const terrain = this.shoreTerrain(camera);
    const device = getDevice();
    if (!terrain?.heightMap || device.type !== 'webgpu') {
      // Not to hold on to a terrain gone from the scene
      this._shoreSource?.setTerrain(null);
      return null;
    }
    if (!this._shoreField) {
      this._shoreSource = new TerrainWaterlineSource();
      this._shoreField = new WaterlineField(this._shoreSource, {
        levels: SHORE_FIELD_LEVELS,
        resolution: SHORE_FIELD_CELLS,
        cellSize: SHORE_FIELD_CELL_SIZE,
        maxRebuilds: SHORE_FIELD_REBUILDS,
        recenterCells: SHORE_FIELD_RECENTER
      });
    }
    this._shoreSource!.setTerrain(terrain);
    this._shoreField.request(this.worldMatrix.m13);
    device.pushDeviceStates();
    try {
      RenderGraphExecutor.profileScope('WaterShoreField', () =>
        this._shoreField!.update(camera.getWorldPosition())
      );
    } finally {
      device.popDeviceStates();
    }
    return this._shoreField;
  }
  /**
   * Puts the gathered instances of the open water after those near the shore, see
   * WaterMaterial.splitsOpenWater, and returns how many of each entry come first. The open water
   * lies farther from any waterline of the shore field than the shore waves reach, their zone, by
   * what the field's distance can fall short (OPEN_WATER_FIELD_CELLS of its coarsest cells) to
   * spare: off the field there is no waterline; on a field built from a terrain, none where the
   * terrain stays below the water; on one built from the scene, unknown to the CPU, it cannot be
   * told. Without a field the shore waves are off, and all of the water is open.
   * @internal
   */
  private findOpenWater(
    context: ClipmapGatherContext,
    mat: WaterMaterial,
    field: Nullable<WaterlineField>,
    terrain: Nullable<ClipmapTerrain>
  ) {
    const regions = field?.regions.filter((r) => r.z > 0 && r.w > 0) ?? [];
    const cell = regions.reduce((size, r) => Math.max(size, r.z), 0);
    const reach = mat.shoreWaveZone + OPEN_WATER_FIELD_CELLS * cell;
    const level = this.worldMatrix.m13;
    return this._clipmap.partitionInstances(this._renderData!, context, (minX, minZ, maxX, maxZ) => {
      if (!field) {
        return true;
      }
      const x0 = minX - reach;
      const z0 = minZ - reach;
      const x1 = maxX + reach;
      const z1 = maxZ + reach;
      // A region is (min x, min z, cell size, cells)
      if (!regions.some((r) => x1 > r.x && x0 < r.x + r.z * r.w && z1 > r.y && z0 < r.y + r.z * r.w)) {
        return true;
      }
      const highest = terrain?.highestOver(x0, z0, x1, z1) ?? null;
      return highest !== null && highest < level;
    });
  }
  /** @internal */
  private _shoreSource: Nullable<TerrainWaterlineSource> = null;
  /** @internal */
  private _shoreField: Nullable<WaterlineField> = null;
  /**
   * Decide whether `camera` is inside this body of water and publish the result.
   *
   * Run from `updatePerCamera`, which runs every frame regardless of culling, so
   * the state survives the surface leaving the frustum.
   *
   * The test is against the rest plane rather than the displaced surface, which
   * would need a GPU readback. A dead band of
   * {@link WaterMaterial.underwaterHysteresis} around the plane keeps an eye at
   * water level from flipping state every frame.
   * @internal
   */
  private updateSubmergence(camera: Camera, mat: WaterMaterial) {
    const camPos = camera.getWorldPosition();
    // Still water that slopes is taken as level at its height under the camera
    const surfaceY = this.slopedSurface
      ? this.getRestHeight(camPos.x, camPos.z)
      : this.worldMatrix.transformPointAffine(Vector3.zero()).y;
    let submerged = false;
    if (!this.hidden && this.attached && this.hasSurface) {
      // A bounded surface is only entered from within its own outline.
      const inside = mat.infinite || this.containsXZ(camPos.x, camPos.z);
      if (inside) {
        const band = mat.underwaterHysteresis;
        submerged = this._submerged.get(camera) ? camPos.y < surfaceY + band : camPos.y < surfaceY - band;
      }
    }
    this._submerged.set(camera, submerged);
    setWaterSubmergence(camera, this, submerged, surfaceY);
  }
  /**
   * The water the camera is looking at, on which a window that follows the
   * view (the interaction field, the foam field) is centred.
   *
   * Where the view direction meets the rest plane, no further ahead than
   * `reach` (half a window), so the window covers the visible water rather
   * than putting it in the sponge band at its edge.
   * @internal
   */
  private viewFocus(camera: Camera, reach: number) {
    const camPos = camera.getWorldPosition();
    const m = camera.worldMatrix;
    // The camera looks down its local -Z.
    const fx = -m.m02;
    const fy = -m.m12;
    const fz = -m.m22;
    const horizontal = Math.hypot(fx, fz);
    let ahead = reach;
    if (fy < -1e-4) {
      const t = (this.getRestHeight(camPos.x, camPos.z) - camPos.y) / fy;
      if (t > 0) {
        ahead = Math.min(reach, t * horizontal);
      }
    }
    if (horizontal < 1e-6) {
      return new Vector2(camPos.x, camPos.z);
    }
    return new Vector2(camPos.x + (fx / horizontal) * ahead, camPos.z + (fz / horizontal) * ahead);
  }
  /**
   * Distance to the true horizon for the camera's height above this water, in
   * meters.
   *
   * `sqrt(2 * R * h)` for earth's radius: about 5km from an eye 2m up, 25km
   * from 50m.
   * @internal
   */
  private horizonDistance(camera: Camera) {
    const camPos = camera.getWorldPosition();
    const waterLevel = this.worldMatrix.transformPointAffine(Vector3.zero()).y;
    // Floored for cameras at or below the surface.
    const height = Math.max(camPos.y - waterLevel, MIN_HORIZON_EYE_HEIGHT);
    return Math.sqrt(2 * EARTH_RADIUS * height);
  }
  /**
   * {@inheritDoc Drawable.getPickTarget }
   */
  getPickTarget() {
    return this._pickTarget;
  }
  /**
   * {@inheritDoc Drawable.getMorphData}
   */
  getMorphData() {
    return null;
  }
  getSkinInfluenceData() {
    return null;
  }
  /**
   * {@inheritDoc Drawable.getMorphInfo}
   */
  getMorphInfo() {
    return null;
  }
  /**
   * {@inheritDoc Drawable.getQueueType}
   */
  getQueueType() {
    return this._material.get()?.getQueueType() ?? QUEUE_OPAQUE;
  }
  /**
   * {@inheritDoc Drawable.isUnlit}
   */
  isUnlit() {
    return !this._material.get()?.supportLighting();
  }
  /**
   * {@inheritDoc Drawable.needSceneColor}
   */
  needSceneColor() {
    return this._material.get()?.needSceneColor() ?? false;
  }
  /**
   * {@inheritDoc Drawable.needSceneDepth}
   */
  needSceneDepth() {
    return this._material.get()?.needSceneDepth() ?? false;
  }
  /**
   * {@inheritDoc Drawable.needHiZ}
   */
  needHiZ() {
    // The surface's screen-space reflections
    return !!this._material.get();
  }
  /**
   * {@inheritDoc Drawable.getMaterial}
   */
  getMaterial() {
    return this._material.get();
  }
  /**
   * {@inheritDoc Drawable.getPrimitive}
   */
  getPrimitive() {
    return null;
  }
  /**
   * {@inheritDoc SceneNode.isWater}
   */
  isWater(): this is Water {
    return true;
  }
  /**
   * Whether the node builds its {@link surfaceMesh} itself, as a river does
   * from its course: the mesh and {@link restSurface} are then not set from
   * outside or saved.
   * @internal
   */
  get generatesSurface(): boolean {
    return false;
  }
  /**
   * Whether there is a surface to draw: the clipmap, or a mesh. A node that
   * builds its own mesh has none before it is built, or while there is
   * nothing to build it from.
   * @internal
   */
  get hasSurface(): boolean {
    return !this.generatesSurface || !!this.surfaceMesh;
  }
  /**
   * {@inheritDoc SceneNode.computeBoundingVolume}
   */
  computeBoundingVolume() {
    return null;
  }
  /**
   * {@inheritDoc SceneNode.computeWorldBoundingVolume}
   */
  computeWorldBoundingVolume() {
    const p = this.worldMatrix.transformPointAffine(Vector3.zero());
    const mat = this._material?.get();
    if (mat) {
      // Null keeps an unbounded surface in the queue (ClipState.CLIPPED) and
      // leaves culling to the clipmap's per-tile test.
      if (mat.infinite) {
        return null;
      }
      const boundingBox = new BoundingBox();
      // Still water that slopes spans the height range of its mesh
      const sloped = this.slopedSurface;
      const low = sloped ? this._restRange.x : p.y;
      const high = sloped ? this._restRange.y : p.y;
      if (mat.waveGenerator) {
        mat.waveGenerator.calcClipmapTileAABB(
          mat.region.x,
          mat.region.z,
          mat.region.y,
          mat.region.w,
          low,
          boundingBox
        );
        boundingBox.maxPoint.y += high - low;
      } else {
        boundingBox.minPoint.setXYZ(mat.region.x, low, mat.region.y);
        boundingBox.maxPoint.setXYZ(mat.region.z, high + 1, mat.region.w);
      }
      return boundingBox;
    }
    return null;
  }
  /**
   * Grid scale
   */
  get gridScale() {
    return this._gridScale;
  }
  set gridScale(val) {
    this._gridScale = val;
  }
  calculateLocalTransform(outMatrix: Matrix4x4) {
    if (this._surfaceMesh?.get()) {
      // A mesh is placed like any other
      super.calculateLocalTransform(outMatrix);
    } else {
      outMatrix.translation(this._position);
    }
  }
  calculateWorldTransform(outMatrix: Matrix4x4) {
    if (this._surfaceMesh?.get()) {
      super.calculateWorldTransform(outMatrix);
      return;
    }
    outMatrix.set(this.localMatrix);
    if (this.parent) {
      outMatrix.m03 += this.parent.worldMatrix.m03;
      outMatrix.m13 += this.parent.worldMatrix.m13;
      outMatrix.m23 += this.parent.worldMatrix.m23;
    }
  }
  protected _onTransformChanged(invalidateLocal: boolean) {
    super._onTransformChanged(invalidateLocal);
    const material = this._material?.get();
    if (material) {
      material.region = this.surfaceMeshRegion() ?? this.clipmapRegion();
    }
  }
  /** The extent of a clipmap surface: the scale either side of the node's position. @internal */
  private clipmapRegion() {
    const x = Math.abs(this.scale.x);
    const z = Math.abs(this.scale.z);
    const px = this.position.x;
    const pz = this.position.z;
    return new Vector4(px - x, pz - z, px + x, pz + z);
  }
  /**
   * World XZ bounds of the mesh surface, (minX, minZ, maxX, maxZ), or null
   * without a mesh or its bounds. The mesh is taken flat at its local y = 0, as
   * it is drawn, so the corners of its local bounds there are the extremes.
   * @internal
   */
  /**
   * World XZ bounds of the {@link surfaceMesh}, null without one. Takes the
   * mesh as its rest surface does: flattened onto its local y = 0, or with its
   * own heights, whose world range it records in `_restRange`.
   */
  private surfaceMeshRegion(): Nullable<Vector4> {
    const aabb = this._surfaceMesh?.get()?.getBoundingVolume()?.toAABB();
    if (!aabb) {
      return null;
    }
    const m = this.worldMatrix;
    const p = new Vector3();
    const region = new Vector4(Infinity, Infinity, -Infinity, -Infinity);
    const heights = this._material?.get()?.restSurface === 'mesh' ? [aabb.minPoint.y, aabb.maxPoint.y] : [0];
    this._restRange.setXY(Infinity, -Infinity);
    for (const x of [aabb.minPoint.x, aabb.maxPoint.x]) {
      for (const y of heights) {
        for (const z of [aabb.minPoint.z, aabb.maxPoint.z]) {
          m.transformPointAffine(p.setXYZ(x, y, z), p);
          region.setXYZW(
            Math.min(region.x, p.x),
            Math.min(region.y, p.z),
            Math.max(region.z, p.x),
            Math.max(region.w, p.z)
          );
          this._restRange.setXY(Math.min(this._restRange.x, p.y), Math.max(this._restRange.y, p.y));
        }
      }
    }
    return region;
  }
  /**
   * Typical distance in metres between the vertices of the mesh surface, for
   * the wave generators that band-limit their displacement to what the mesh can
   * show: the edge of a triangle of the mesh's average area, which a uniform
   * tessellation would have.
   * @internal
   */
  private surfaceMeshSpacing(surface: Primitive) {
    const triangles = Math.floor(surface.indexCount / 3);
    return triangles > 0 ? Math.sqrt((2 * this.surfaceArea) / triangles) : 0;
  }
  /**
   * {@inheritDoc Drawable.draw}
   */
  draw(ctx: DrawContext, renderQueue: Nullable<RenderQueue>) {
    const mat = this._material?.get();
    if (mat) {
      this.bind(ctx, renderQueue);
      const surface = this.surfaceMesh;
      if (surface) {
        mat.setSurfaceParams(this.surfaceMeshSpacing(surface));
        mat.apply(ctx);
        mat.draw(surface, ctx);
        return;
      }
      mat.setClipmapGridInfo(
        this._gridScale,
        this.worldMatrix.m03,
        this.worldMatrix.m23,
        this._clipmap.tileResolution
      );
      mat.apply(ctx);
      const renderData = this._renderData!;
      // See WaterMaterial.splitsOpenWater
      const openWaterFirst = mat.drawsOpenWaterApart(ctx) ? this._openWaterFirst : null;
      for (let i = 0; i < renderData.length; i++) {
        const info = renderData[i];
        const first = openWaterFirst?.[i] ?? info.numInstances;
        if (first > 0) {
          mat.drawPass(0, info.primitive, ctx, first);
        }
        if (first < info.numInstances) {
          info.primitive.setFirstInstance(first);
          mat.drawPass(WaterMaterial.OPEN_WATER_PASS, info.primitive, ctx, info.numInstances - first);
          info.primitive.setFirstInstance(0);
        }
      }
    }
  }
  /**
   * Retrieve the disturbed world position and normal at water surface.
   * Set includeDisturbers to false for buoyancy: retain ambient waves and
   * external impulses, but exclude waves generated by moving disturbers.
   */
  async getSurfacePoint(
    points: Vector3[],
    outPos?: Vector3[],
    outNorm?: Vector3[],
    includeDisturbers = true
  ) {
    if (!outPos && !outNorm) {
      return;
    }
    const hits = await this._evaluateSurfacePoints(points, !!outNorm, includeDisturbers);
    if (!hits) {
      return;
    }
    for (let i = 0; i < points.length; i++) {
      outPos && outPos[i].setXYZ(hits[i].x, hits[i].y, hits[i].z);
      outNorm && outNorm[i].setXYZ(hits[i].nx, hits[i].ny, hits[i].nz);
    }
  }
  /**
   * Evaluate the disturbed surface over a set of world XZ positions.
   *
   * Evaluated by the same wave generator the material draws with, so it is
   * exact by construction. Costs one point-list draw plus one readback per call.
   * Requests are serialized because the vertex buffer and render target are
   * shared.
   *
   * @param points - World XZ positions to evaluate. Y is ignored.
   * @param withNormal - Whether to also read the surface normal back, which
   * costs a second readback of the same size.
   * @returns One hit per input point, or null if `points` was empty.
   * @internal
   */
  private async _evaluateSurfacePoints(
    points: Vector3[],
    withNormal: boolean,
    includeDisturbers = true
  ): Promise<Nullable<SurfacePointHit[]>> {
    const device = getDevice();
    if (!points || points.length === 0) {
      return null;
    }
    points = points.map((v) => v.clone());
    const timing = { issued: device.frameInfo.frameCounter, recorded: 0, mapped: 0 };
    // Take and replace the queue's tail in one synchronous step before awaiting,
    // so two callers arriving together cannot both pass the same settled tail.
    const previous = this._feedbackQueue;
    let release: () => void = () => {};
    this._feedbackQueue = new Promise<void>((resolve) => (release = resolve));
    await previous;
    const hits: SurfacePointHit[] = points.map(() => ({
      x: 0,
      y: 0,
      z: 0,
      nx: 0,
      ny: 1,
      nz: 0
    }));
    try {
      await device.runNextFrameAsync(async () => {
        timing.recorded = device.frameInfo.frameCounter;
        const renderedGenerator = this.material.waveGenerator;
        const waveGenerator =
          !includeDisturbers && renderedGenerator instanceof InteractiveWaveGenerator
            ? new InteractiveWaveGenerator(renderedGenerator.base, renderedGenerator.interaction, false)
            : renderedGenerator;
        const feedbackHash = waveGenerator?.getHash() ?? '';
        if (this._feedbackProgram.get() && this._feedbackHash !== feedbackHash) {
          // The wave generator changed; rebuild the program for it.
          this._feedbackBindGroup.dispose();
          this._feedbackProgram.dispose();
        }
        if (!this._feedbackProgram.get()) {
          this._feedbackHash = feedbackHash;
          this._feedbackProgram.set(this._createFeedbackProgram(device, waveGenerator));
          this._feedbackBindGroup.set(
            device.createBindGroup(this._feedbackProgram.get()!.bindGroupLayouts[0])
          );
        }
        if (!this._feedbackPrimitive.get()) {
          this._feedbackPrimitive.set(new Primitive());
          this._feedbackPrimitive.get()!.primitiveType = 'point-list';
        }
        if (!this._feedbackRenderStates) {
          this._feedbackRenderStates = device.createRenderStateSet();
          this._feedbackRenderStates.useDepthState().enableTest(false).enableWrite(false);
          this._feedbackRenderStates.useRasterizerState().setCullMode('none');
        }
        const primitive = this._feedbackPrimitive.get()!;
        const vertices = new Float32Array(points.length * 4);
        const restNormal = new Vector3();
        // The generators displace from the still water, so its height replaces the caller's Y.
        const sloped = this.slopedSurface;
        const level = this.worldMatrix.m13;
        for (let i = 0; i < points.length; i++) {
          vertices[i * 4 + 0] = points[i].x;
          vertices[i * 4 + 1] = sloped ? this.getRestHeight(points[i].x, points[i].z) : level;
          vertices[i * 4 + 2] = points[i].z;
          vertices[i * 4 + 3] = i;
        }
        let vb = primitive.getVertexBuffer('position');
        if (!vb || vb.byteLength !== vertices.byteLength) {
          vb = device.createVertexBuffer('position_f32x4', vertices, { dynamic: true })!;
          primitive.setVertexBuffer(vb);
        } else {
          vb.bufferSubData(0, vertices);
        }
        const fb = this._feedbackRenderTarget.get();
        if (!fb || fb.getColorAttachment(0).width < points.length) {
          const rt0 = device.createTexture2D('rgba32f', points.length, 1, {
            mipmapping: false
          })!;
          const rt1 = device.createTexture2D('rgba32f', points.length, 1, {
            mipmapping: false
          })!;
          if (fb) {
            fb.getColorAttachment(0).dispose();
            fb.getColorAttachment(1).dispose();
            this._feedbackRenderTarget.dispose();
          }
          this._feedbackRenderTarget.set(device.createFrameBuffer([rt0, rt1], null));
        }
        primitive.indexCount = points.length;
        const bindGroup = this._feedbackBindGroup.get()!;
        bindGroup.setValue('textureWidth', this._feedbackRenderTarget.get()!.getWidth());
        if (waveGenerator) {
          waveGenerator.applyWaterBindGroup(bindGroup);
          ShaderHelper.setStandaloneCameraTime(bindGroup);
        }
        device.pushDeviceStates();
        device.setProgram(this._feedbackProgram.get());
        device.setBindGroup(0, this._feedbackBindGroup.get()!);
        device.setFramebuffer(this._feedbackRenderTarget.get());
        this._feedbackPrimitive.get()!.draw();
        device.popDeviceStates();
        const pos = new Float32Array(points.length * 4);
        // The normal attachment is only read when wanted, halving the readback otherwise.
        const norm = withNormal ? new Float32Array(points.length * 4) : null;
        // readPixels records its copy synchronously; flushing right after lets the
        // readback start before this frame's main render is recorded. This runs from
        // beginFrame, so the submit carries only the feedback work.
        const readPos = this._feedbackRenderTarget
          .get()!
          .getColorAttachment(0)
          .readPixels(0, 0, points.length, 1, 0, 0, pos);
        const readNorm = norm
          ? this._feedbackRenderTarget
              .get()!
              .getColorAttachment(1)
              .readPixels(0, 0, points.length, 1, 0, 0, norm)
          : Promise.resolve();
        device.flush();
        await Promise.all([readPos, readNorm]);
        timing.mapped = device.frameInfo.frameCounter;
        this.lastFeedbackTiming = timing;
        for (let i = 0; i < points.length; i++) {
          hits[i].x = pos[i * 4 + 0];
          hits[i].y = pos[i * 4 + 1];
          hits[i].z = pos[i * 4 + 2];
          if (norm) {
            hits[i].nx = norm[i * 4 + 0];
            hits[i].ny = norm[i * 4 + 1];
            hits[i].nz = norm[i * 4 + 2];
            if (sloped) {
              // The waves tilt the still water's normal, as the material composes them
              this.composeRestNormal(hits[i], this.restNormalAt(points[i].x, points[i].z, restNormal));
            }
          }
        }
      });
    } finally {
      release();
    }
    return hits;
  }
  /**
   * Tilts a wave normal, worked out over level water, onto the still water's
   * normal: the slopes add. As the material's `composeRestNormal`.
   */
  private composeRestNormal(hit: SurfacePointHit, r: Vector3) {
    const x = hit.nx * r.y + r.x * hit.ny;
    const y = hit.ny * r.y;
    const z = hit.nz * r.y + r.z * hit.ny;
    const len = Math.hypot(x, y, z);
    if (len > 0) {
      hit.nx = x / len;
      hit.ny = y / len;
      hit.nz = z / len;
    }
  }
  /** @internal */
  private _createFeedbackProgram(device: AbstractDevice, waveGenerator: Nullable<WaveGenerator>) {
    const program = device.buildRenderProgram({
      vertex(pb) {
        this.$inputs.position = pb.vec4().attrib('position');
        this.textureWidth = pb.float().uniform(0);
        if (waveGenerator) {
          waveGenerator.setupUniforms(this, 0);
          // A wave generator may animate from camera.elapsedTime, declared standalone here
          ShaderHelper.declareStandaloneCameraTime(this, 0);
        }
        pb.main(function () {
          if (waveGenerator) {
            this.$l.worldPos = pb.vec3();
            this.$l.worldNorm = pb.vec3();
            waveGenerator.calcVertexPositionAndNormal(
              this,
              this.$inputs.position.xyz,
              this.worldPos,
              this.worldNorm
            );
          } else {
            this.$l.worldPos = this.$inputs.position.xyz;
            this.$l.worldNorm = pb.vec3(0, 1, 0);
          }
          this.$outputs.worldPos = this.worldPos;
          this.$outputs.worldNorm = this.worldNorm;
          this.$outputs.xz = this.$inputs.position.xz;
          this.$l.ndcX = pb.sub(
            pb.mul(pb.div(pb.add(this.$inputs.position.w, 0.5), this.textureWidth), 2),
            1
          );
          if (pb.getDevice().type !== 'webgpu') {
            this.$builtins.pointSize = 1;
          }
          this.$l.$builtins.position = pb.vec4(this.ndcX, 0, 0, 1);
        });
      },
      fragment(pb) {
        this.$outputs.worldPos = pb.vec4();
        this.$outputs.worldNorm = pb.vec4();
        if (waveGenerator) {
          waveGenerator.setupUniforms(this, 0);
          ShaderHelper.declareStandaloneCameraTime(this, 0);
        }
        pb.main(function () {
          this.$outputs.worldPos = pb.vec4(this.$inputs.worldPos, 1);
          this.$outputs.worldNorm = waveGenerator
            ? pb.vec4(waveGenerator.calcFragmentNormal(this, this.$inputs.xz, this.$inputs.worldNorm), 1)
            : pb.vec4(0, 1, 0, 1);
        });
      }
    })!;
    program.name = '@Water_Feedback';
    return program;
  }
}
