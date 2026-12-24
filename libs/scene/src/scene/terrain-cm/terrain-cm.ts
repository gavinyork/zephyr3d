import type { AABB, Immutable, Matrix4x4, Nullable } from '@zephyr3d/base';
import { Vector4, applyMixins, Vector3, DRef, randomUUID, half2float, nextPowerOf2 } from '@zephyr3d/base';
import type {
  BaseTexture,
  BindGroup,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  Texture2D
} from '@zephyr3d/device';
import type { Scene } from '../scene';
import { GraphNode } from '../graph_node';
import { mixinDrawable } from '../../render/drawable_mixin';
import type {
  ClipmapGatherContext,
  Drawable,
  DrawContext,
  PickTarget,
  PrimitiveInstanceInfo,
  RenderQueue
} from '../../render';
import { Clipmap } from '../../render';
import { ClipmapTerrainMaterial } from '../../material/terrain-cm';
import { BoundingBox } from '../../utility/bounding_volume';
import {
  MAX_TERRAIN_MIPMAP_LEVELS,
  QUEUE_OPAQUE,
  RENDER_PASS_TYPE_OBJECT_COLOR,
  RENDER_PASS_TYPE_SHADOWMAP
} from '../../values';
import type { BlitType } from '../../blitter';
import { CopyBlitter } from '../../blitter';
import { fetchSampler } from '../../utility/misc';
import { RenderMipmap } from '../../utility/rendermipmap';
import { GrassRenderer } from './grass';
import type { Camera } from '../../camera';
import { getDevice } from '../../app/api';
import type { TerrainVirtualTextureOptions } from './terrain_rvt';
import type { VirtualTexture } from '../../render/virtualtexture/virtual_texture';
import { TerrainVirtualTexture } from './terrain_rvt';
import { TerrainGIAlbedo } from './terrain_gi_albedo';
import { warnUnsupported } from '../../utility/unsupported';

class HeightMinMaxBlitter extends CopyBlitter {
  filter(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint'
  ) {
    return this.readTexel(scope, type, srcTex, srcUV, srcLayer, sampleType).xxxx as PBShaderExp;
  }
}

/**
 * Copies the height map into the top-left of a power-of-two target, repeating the last row and
 * column into the padding. The min/max reduction halves each level with a 2x2 footprint, which
 * drops the last row or column of an odd sized level; padding with edge copies avoids that
 * without affecting either extreme.
 */
class HeightPadBlitter extends CopyBlitter {
  /** (dest width, dest height, source width, source height) */
  readonly sizes = new Vector4();
  setup(scope: PBGlobalScope, _type: BlitType) {
    const pb = scope.$builder;
    if (pb.shaderKind === 'fragment') {
      scope.padSizes = pb.vec4().uniform(0);
    }
  }
  setUniforms(bindGroup: BindGroup, _sourceTex: BaseTexture) {
    bindGroup.setValue('padSizes', this.sizes);
  }
  filter(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint'
  ) {
    const pb = scope.$builder;
    const sizes = scope.padSizes as PBShaderExp;
    const texel = pb.min(pb.floor(pb.mul(srcUV, sizes.xy)), pb.sub(sizes.zw, pb.vec2(1)));
    const uv = pb.div(pb.add(texel, pb.vec2(0.5)), sizes.zw);
    return this.readTexel(scope, type, srcTex, uv, srcLayer, sampleType).xxxx as PBShaderExp;
  }
}

class HeightBoundingGenerator extends RenderMipmap {
  renderPixel(
    scope: PBInsideFunctionScope,
    leftTop: PBShaderExp,
    rightTop: PBShaderExp,
    leftBottom: PBShaderExp,
    rightBottom: PBShaderExp
  ) {
    const pb = scope.$builder;
    scope.$l.maxHeight = pb.max(pb.max(leftTop.r, rightTop.r), pb.max(leftBottom.r, rightBottom.r));
    scope.$l.minHeight = pb.min(pb.min(leftTop.g, rightTop.g), pb.min(leftBottom.g, rightBottom.g));
    return pb.vec4(scope.maxHeight, scope.minHeight, leftTop.r, 1);
  }
}

/** A level of a pyramid of the CPU heights, see ClipmapTerrain.getHeightPyramid */
type HeightPyramidLevel = { data: Float32Array; width: number; height: number };

/** Levels reducing the 2 x 2 texels of the one below by `reduce`, from `base` to a single texel */
function buildHeightPyramid(base: HeightPyramidLevel, reduce: (...values: number[]) => number) {
  const levels = [base];
  let { data, width, height } = base;
  while (width > 1 || height > 1) {
    const w = Math.ceil(width / 2);
    const h = Math.ceil(height / 2);
    const next = new Float32Array(w * h);
    for (let z = 0; z < h; z++) {
      const z0 = z * 2;
      const z1 = Math.min(z0 + 1, height - 1);
      for (let x = 0; x < w; x++) {
        const x0 = x * 2;
        const x1 = Math.min(x0 + 1, width - 1);
        next[z * w + x] = reduce(
          data[z0 * width + x0],
          data[z0 * width + x1],
          data[z1 * width + x0],
          data[z1 * width + x1]
        );
      }
    }
    data = next;
    width = w;
    height = h;
    levels.push({ data, width, height });
  }
  return levels;
}

/**
 * Texels [x0, x1] x [z0, z1] of the heights reduced by `reduce`, the pyramid's own, from the
 * first of its levels a few texels of which cover them
 */
function reduceHeightPyramid(
  pyramid: HeightPyramidLevel[],
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  reduce: (a: number, b: number) => number,
  initial: number
) {
  let k = 0;
  while (k < pyramid.length - 1 && ((x1 >> k) - (x0 >> k) > 4 || (z1 >> k) - (z0 >> k) > 4)) {
    k++;
  }
  const lv = pyramid[k];
  let result = initial;
  for (let z = z0 >> k; z <= z1 >> k; z++) {
    for (let x = x0 >> k; x <= x1 >> k; x++) {
      result = reduce(result, lv.data[z * lv.width + x]);
    }
  }
  return result;
}

/**
 * ClipmapTerrain implements an efficient terrain rendering system using clipmaps.
 *
 * Clipmaps provide level-of-detail (LOD) rendering for large terrains by using
 * multiple nested grids at different resolutions. The terrain automatically
 * adjusts detail levels based on camera distance, providing high detail near
 * the camera and lower detail in the distance.
 *
 * Key features:
 * - Automatic LOD management based on camera position
 * - Support for height maps, splat maps, and detail textures
 * - Integrated grass rendering system
 *
 * @public
 */
export class ClipmapTerrain extends applyMixins(GraphNode, mixinDrawable) implements Drawable {
  private static readonly _heightBoundingGenerator = new HeightBoundingGenerator();
  private static readonly _copyBlitter = new HeightMinMaxBlitter();
  private static readonly _padBlitter = new HeightPadBlitter();
  private static readonly _tmpBuffer = new Float32Array(MAX_TERRAIN_MIPMAP_LEVELS * 2 * 4);
  private readonly _pickTarget: PickTarget;
  private _clipmap: Clipmap;
  private _shadowClipmap: Clipmap;
  private _renderData: Nullable<PrimitiveInstanceInfo[]>;
  private _shadowRenderData: Nullable<PrimitiveInstanceInfo[]>;
  private _shadowGatherContext: Nullable<ClipmapGatherContext>;
  private _gridScale: number;
  /**
   * World position of clipmap grid point (0, 0): the centre of the first height map texel.
   * Texel i holds the height at the centre of cell i (the convention the height sampling,
   * brushes and grass placement all share), so this is what puts the finest level's vertices
   * on the samples instead of halfway between them.
   */
  private _gridOriginX: number;
  private _gridOriginZ: number;
  private _material: DRef<ClipmapTerrainMaterial>;
  private _grassRenderer: DRef<GrassRenderer>;
  private _castShadow: boolean;
  private _sizeX: number;
  private _sizeZ: number;
  private _heightMapAssetId: string;
  private _splatMapAssetId: string;
  private _grassAssetId: string;
  private _minHeight: number;
  private _maxHeight: number;
  /** Bumped by every height range update, so a read back overtaken by a newer one is dropped */
  private _heightRangeSerial: number;
  private _heightData: Nullable<{ data: Uint16Array; width: number; height: number }>;
  private _heightReadBack: Nullable<{
    version: number;
    promise: Promise<Nullable<{ data: Uint16Array; width: number; height: number }>>;
  }>;
  private _heightVersion: number;
  /**
   * Min and max pyramids of {@link ClipmapTerrain.heightData} for occludesBox and highestOver,
   * built from the copy they are keyed by when first needed after the heights change
   */
  private _heightPyramid: Nullable<{
    source: object;
    min: HeightPyramidLevel[];
    max: HeightPyramidLevel[];
  }>;
  private _tmpTexture: DRef<Texture2D>;
  private _virtualTexture: Nullable<TerrainVirtualTexture>;
  private _giAlbedo: Nullable<TerrainGIAlbedo>;
  /**
   * Creates a new clipmap terrain instance.
   *
   * @param scene - Scene to add the terrain to
   * @param sizeX - Terrain width in world units (default: 256)
   * @param sizeZ - Terrain depth in world units (default: 256)
   * @param clipMapTileSize - Size of each clipmap tile in vertices (default: 64)
   *                         Larger values use more memory but reduce draw calls
   *
   */
  constructor(scene: Scene, sizeX = 256, sizeZ = 256, clipMapTileSize = 64) {
    super(scene);
    this._pickTarget = { node: this };
    this._clipmap = new Clipmap(clipMapTileSize, ['tex1_f32'], MAX_TERRAIN_MIPMAP_LEVELS);
    this._shadowClipmap = new Clipmap(clipMapTileSize, ['tex1_f32'], MAX_TERRAIN_MIPMAP_LEVELS);
    this._renderData = null;
    this._shadowRenderData = null;
    this._shadowGatherContext = null;
    this._grassRenderer = new DRef(new GrassRenderer(this));
    this._gridScale = 1;
    this._gridOriginX = 0;
    this._gridOriginZ = 0;
    this._castShadow = true;
    this._sizeX = sizeX;
    this._sizeZ = sizeZ;
    this._heightMapAssetId = `assets/.embedded.dir/${this.persistentId}-heightmap.bin`;
    this._grassAssetId = `assets/.embedded.dir/${this.persistentId}-grass.bin`;
    this._splatMapAssetId = `assets/.embedded.dir/${this.persistentId}-splatmap.bin`;
    this._minHeight = 0;
    this._maxHeight = 0;
    this._heightRangeSerial = 0;
    this._heightData = null;
    this._heightPyramid = null;
    this._heightReadBack = null;
    this._heightVersion = 0;
    this._material = new DRef(
      new ClipmapTerrainMaterial(this.createHeightMapTexture(this._sizeX, this._sizeZ))
    );
    this._tmpTexture = new DRef();
    this._virtualTexture = null;
    this._giAlbedo = null;
    this.updateRegion();
    this.updateHeightPyramid();
    scene.queuePerCameraUpdateNode(this);
  }
  /**
   * Gets the integrated grass renderer for this terrain.
   * The grass renderer handles vegetation rendering on the terrain surface.
   *
   * @returns The grass renderer instance
   */
  get grassRenderer() {
    return this._grassRenderer.get()!;
  }
  /**
   * Gets the maximum number of detail maps supported by the terrain material.
   * Detail maps provide surface texturing (grass, rock, sand, etc.).
   *
   * @returns Maximum number of detail maps
   */
  get MAX_DETAIL_MAP_COUNT() {
    return ClipmapTerrainMaterial.MAX_DETAIL_MAP_COUNT;
  }
  /**
   * Gets the asset ID for the height map texture.
   * Generates a random UUID if not previously set.
   *
   * @returns Height map asset ID
   * @internal
   */
  get heightMapAssetId() {
    if (!this._heightMapAssetId) {
      this._heightMapAssetId = randomUUID();
    }
    return this._heightMapAssetId;
  }
  /** @internal */
  set heightMapAssetId(val: string) {
    this._heightMapAssetId = val;
  }
  /**
   * Gets the asset ID for the splat map texture.
   * Generates a random UUID if not previously set.
   *
   * @returns Splat map asset ID
   * @internal
   */
  get splatMapAssetId() {
    if (!this._splatMapAssetId) {
      this._splatMapAssetId = randomUUID();
    }
    return this._splatMapAssetId;
  }
  /** @internal */
  set splatMapAssetId(val: string) {
    this._splatMapAssetId = val;
  }
  /**
   * Gets the asset ID for grass configuration.
   * Generates a random UUID if not previously set.
   *
   * @returns Grass asset ID
   * @internal
   */
  get grassAssetId() {
    if (!this._grassAssetId) {
      this._grassAssetId = randomUUID();
    }
    return this._grassAssetId;
  }
  /** @internal */
  set grassAssetId(val: string) {
    this._grassAssetId = val;
  }
  /**
   * The current number of active detail maps.
   * Detail maps define different surface materials (grass, rock, etc.).
   *
   * @returns Number of active detail maps
   */
  get numDetailMaps() {
    return this.material?.numDetailMaps ?? 0;
  }
  set numDetailMaps(val) {
    if (this.material) {
      this.material.numDetailMaps = val;
    }
  }
  /** {@inheritDoc SceneNode.clone} */
  async clone(): Promise<this> {
    throw new Error('Cloning clipmap terrain not implemented');
  }
  /**
   * Sets the terrain size.
   * Triggers height map resize if dimensions change.
   *
   * @param sizeX - New width
   * @param sizeZ - New depth
   */
  setSize(sizeX: number, sizeZ: number) {
    if (sizeX !== this._sizeX || sizeZ !== this._sizeZ) {
      this._sizeX = sizeX;
      this._sizeZ = sizeZ;
      this.resizeHeightMap(this._sizeX, this._sizeZ);
    }
  }
  /**
   * Whether the detail layers are blended into a runtime virtual texture instead of per pixel.
   * Pages are blended once, as the camera needs them, so shading costs the same whatever the
   * number of layers. WebGPU only, ignored elsewhere; has no effect without detail layers.
   *
   * Code writing into the splat map or the height map directly must call
   * {@link ClipmapTerrain.invalidateRuntimeVirtualTexture} for the area it changed.
   */
  get runtimeVirtualTexture() {
    return !!this._virtualTexture;
  }
  set runtimeVirtualTexture(val: boolean) {
    if (!!val !== this.runtimeVirtualTexture) {
      this.setRuntimeVirtualTexture(val ? {} : null);
    }
  }
  /**
   * Enables the runtime virtual texture with the given options, or disables it with null.
   * See {@link ClipmapTerrain.runtimeVirtualTexture}.
   */
  setRuntimeVirtualTexture(options: Nullable<TerrainVirtualTextureOptions>) {
    if (options && getDevice().type !== 'webgpu') {
      warnUnsupported(
        'Terrain runtime virtual texture (ClipmapTerrain.runtimeVirtualTexture)',
        'WebGPU',
        'the terrain is shaded directly every frame'
      );
      return;
    }
    if (options && !this.scene) {
      return;
    }
    if (this._virtualTexture && options) {
      this._virtualTexture.setOptions(options);
      return;
    }
    if (this._virtualTexture) {
      this.scene?.removeVirtualTextureClient(this._virtualTexture);
      this._virtualTexture.dispose();
      this._virtualTexture = null;
      if (this.material) {
        this.material.virtualTexture = null;
      }
    }
    if (options && this.material) {
      this._virtualTexture = new TerrainVirtualTexture(this, options);
      this.material.virtualTexture = this._virtualTexture.virtualTexture;
      this.scene!.addVirtualTextureClient(this._virtualTexture);
    }
  }
  /**
   * The options the runtime virtual texture was enabled with, defaults filled in, or null when it
   * is disabled. See {@link ClipmapTerrain.setRuntimeVirtualTexture}.
   */
  get runtimeVirtualTextureOptions(): Nullable<Readonly<Required<TerrainVirtualTextureOptions>>> {
    return this._virtualTexture?.options ?? null;
  }
  /**
   * Refills the runtime virtual texture over a world XZ rectangle, or everywhere without
   * arguments, and recaptures the albedo global illumination reads there. Needed after writing
   * into the splat map or the height map directly (brushes); replacing textures or changing
   * layer parameters through the material is picked up automatically.
   */
  invalidateRuntimeVirtualTexture(x0?: number, z0?: number, x1?: number, z1?: number) {
    this._giAlbedo?.invalidate(x0, z0, x1, z1);
    if (!this._virtualTexture) {
      return;
    }
    if (x0 === undefined || z0 === undefined || x1 === undefined || z1 === undefined) {
      this._virtualTexture.invalidate();
    } else {
      this._virtualTexture.invalidateWorldRegion(x0, z0, x1, z1);
    }
  }
  /**
   * Top-down capture of the material albedo read by global illumination, created on first use.
   * WebGPU only.
   * @internal
   */
  get giAlbedo() {
    if (!this._giAlbedo) {
      this._giAlbedo = new TerrainGIAlbedo(this);
    }
    return this._giAlbedo;
  }
  /**
   * The virtual texture behind {@link ClipmapTerrain.runtimeVirtualTexture}, null when disabled.
   * For inspection: {@link VirtualTexture.stats}, {@link VirtualTexture.renderDebugTexture}.
   * It is recreated when the terrain aspect or the options change.
   */
  get runtimeVirtualTextureData(): Nullable<VirtualTexture> {
    return this._virtualTexture?.virtualTexture ?? null;
  }
  /** Wether the mesh node casts shadows */
  get castShadow() {
    return this._castShadow;
  }
  set castShadow(val) {
    if (!!val !== this._castShadow) {
      this._castShadow = !!val;
      this.scene?.notifyShadowCasterChanged(this);
    }
  }
  /** The terrain width. */
  get sizeX() {
    return this._sizeX;
  }
  set sizeX(val) {
    if (val !== this._sizeX) {
      this._sizeX = val;
      this.resizeHeightMap(this._sizeX, this._sizeZ);
    }
  }
  /** The terrain depth. */
  get sizeZ() {
    return this._sizeZ;
  }
  set sizeZ(val) {
    if (val !== this._sizeZ) {
      this._sizeZ = val;
      this.resizeHeightMap(this._sizeX, this._sizeZ);
    }
  }
  /** The current height map texture. */
  get heightMap() {
    return this.material?.heightMap ?? null;
  }
  set heightMap(val) {
    if (this.material && val) {
      this.material.heightMap = val;
      this._heightData = null;
      this.updateRegion();
      this.updateHeightPyramid();
      this._heightVersion++;
      this.scene?.notifyShadowCasterChanged(this);
      this.readBackHeightData();
    }
  }
  /**
   * Goes up whenever the heights change: a new height map, or edits to the
   * current one once {@link ClipmapTerrain.updateBoundingBox} is called after
   * them. Lets CPU-side users such as physics notice they are out of date.
   */
  get heightVersion() {
    return this._heightVersion;
  }
  /**
   * CPU copy of the heights, half floats row by row (height map texel values, before the terrain
   * scale and translation); null while unknown.
   *
   * @remarks
   * Lets CPU-side users such as physics and prop placement read heights without a GPU read back.
   * Known at once when loaded or set with {@link ClipmapTerrain.setHeights}; after other edits
   * it is null until a read back started by {@link ClipmapTerrain.updateBoundingBox} lands, which
   * {@link ClipmapTerrain.whenHeightDataReady} waits for.
   */
  get heightData(): Nullable<{
    readonly data: Uint16Array;
    readonly width: number;
    readonly height: number;
  }> {
    return this._heightData;
  }
  /**
   * Records the CPU copy of the heights just uploaded to the height map.
   * @internal
   */
  setHeightData(data: Uint16Array, width: number, height: number) {
    this._heightData = { data, width, height };
    this._heightVersion++;
    this.scene?.notifyShadowCasterChanged(this);
  }
  /**
   * Resolves once {@link ClipmapTerrain.heightData} is known, reading the heights back from the
   * GPU if needed. Resolves to null when the height map format cannot be read back.
   */
  whenHeightDataReady(): Promise<
    Nullable<{ readonly data: Uint16Array; readonly width: number; readonly height: number }>
  > {
    if (this._heightData) {
      return Promise.resolve(this._heightData);
    }
    return this.readBackHeightData() ?? Promise.resolve(null);
  }
  /**
   * World height of the terrain surface at a world position, bilinearly interpolated, or null
   * outside the terrain or while {@link ClipmapTerrain.heightData} is unknown.
   */
  getHeightAt(x: number, z: number): Nullable<number> {
    const data = this._heightData;
    const region = this.worldRegion;
    if (!data || region.z <= region.x || region.w <= region.y) {
      return null;
    }
    const u = (x - region.x) / (region.z - region.x);
    const v = (z - region.y) / (region.w - region.y);
    if (u < 0 || u > 1 || v < 0 || v > 1) {
      return null;
    }
    return this.sampleHeightTexel(data, u, v) * this.scale.y + this.worldMatrix.m13;
  }
  /**
   * Unit surface normal of the terrain at a world position, from central differences one height
   * map texel apart, or null where {@link ClipmapTerrain.getHeightAt} is.
   */
  getNormalAt(x: number, z: number, out?: Vector3): Nullable<Vector3> {
    const data = this._heightData;
    const region = this.worldRegion;
    if (!data || region.z <= region.x || region.w <= region.y) {
      return null;
    }
    const rw = region.z - region.x;
    const rh = region.w - region.y;
    const u = (x - region.x) / rw;
    const v = (z - region.y) / rh;
    if (u < 0 || u > 1 || v < 0 || v > 1) {
      return null;
    }
    const du = 1 / data.width;
    const dv = 1 / data.height;
    const sy = this.scale.y;
    const dx = (this.sampleHeightTexel(data, u + du, v) - this.sampleHeightTexel(data, u - du, v)) * sy;
    const dz = (this.sampleHeightTexel(data, u, v + dv) - this.sampleHeightTexel(data, u, v - dv)) * sy;
    out = out ?? new Vector3();
    out.setXYZ(-dx / (2 * du * rw), 1, -dz / (2 * dv * rh));
    return out.inplaceNormalize();
  }
  /**
   * Whether the terrain hides the whole of a world-space box from a camera: every point of the
   * surface the terrain draws over the box's footprint stands above the box, and the camera above
   * the surface, so any line of sight to the box crosses the surface first.
   *
   * @remarks
   * Conservative, false wherever that cannot be told: while the heights are not on the CPU (see
   * {@link ClipmapTerrain.heightData}), for a footprint not wholly on the terrain, a box reaching
   * past the camera's far plane, where the terrain is not drawn, or a camera that is not a
   * perspective one above the surface. The surface is taken as low as the clipmap may draw it:
   * away from the camera its coarser levels sample averaged mip levels of the height map some
   * cells around each vertex (see ClipmapTerrainMaterial), so the footprint is widened by as many
   * cells as the level drawing it reaches before the lowest height under it is looked up.
   * @param box - World-space box
   * @param camera - Camera the box would be seen from
   * @internal
   */
  occludesBox(box: Immutable<AABB>, camera: Camera): boolean {
    const sy = this.scale.y;
    if (!this.attached || this.hidden || !this.material || sy < 0 || !camera.isPerspective()) {
      return false;
    }
    const region = this.worldRegion;
    const minX = box.minPoint.x;
    const minZ = box.minPoint.z;
    const maxX = box.maxPoint.x;
    const maxZ = box.maxPoint.z;
    if (minX < region.x || minZ < region.y || maxX > region.z || maxZ > region.w) {
      return false;
    }
    const eye = camera.getWorldPosition();
    // Above the surface by the near plane at least, so the near plane is too
    const eyeHeight = this.getHeightAt(eye.x, eye.z);
    if (eyeHeight === null || eye.y <= eyeHeight + camera.getNearPlane()) {
      return false;
    }
    const dx = Math.max(eye.x - minX, maxX - eye.x);
    const dy = Math.max(eye.y - box.minPoint.y, box.maxPoint.y - eye.y);
    const dz = Math.max(eye.z - minZ, maxZ - eye.z);
    if (Math.hypot(dx, dy, dz) >= camera.getFarPlane()) {
      return false;
    }
    const pyramid = this.getHeightPyramid()?.min;
    if (!pyramid) {
      return false;
    }
    // Level of the clipmap drawing the footprint's farthest point: level l reaches 2T 2^l cells
    // from the camera, less up to 2^l the snapping takes, T the tile resolution
    const cells = Math.max(dx, dz) / this._gridScale;
    const tileResolution = this._clipmap.tileResolution;
    const level = Math.max(0, Math.ceil(Math.log2(Math.max(cells, 1) / (2 * tileResolution - 1))));
    // A vertex of level l samples mip l, and across its morph band mip l + 1 a spacing away
    // (see ClipmapTerrainMaterial): no farther than 3 * 2^l cells, the surface between vertices
    // another 2^l
    const widen = 8 * Math.pow(2, level) * this._gridScale;
    const base = pyramid[0];
    const sx = base.width / (region.z - region.x);
    const sz = base.height / (region.w - region.y);
    // Texel i holds the height at the centre of cell i: the texels around a position, and the
    // widening, in texels
    const x0 = Math.max(0, Math.floor((minX - widen - region.x) * sx - 0.5));
    const x1 = Math.min(base.width - 1, Math.ceil((maxX + widen - region.x) * sx - 0.5));
    const z0 = Math.max(0, Math.floor((minZ - widen - region.y) * sz - 0.5));
    const z1 = Math.min(base.height - 1, Math.ceil((maxZ + widen - region.y) * sz - 0.5));
    const lowest = reduceHeightPyramid(pyramid, x0, z0, x1, z1, Math.min, Number.POSITIVE_INFINITY);
    return lowest * sy + this.worldMatrix.m13 > box.maxPoint.y;
  }
  /**
   * Highest the height map raises the terrain over a world-space rectangle: what the surface
   * drawn there, or anything sampling the height map between its texels, can reach.
   *
   * @param minX - Minimum world x of the rectangle
   * @param minZ - Minimum world z of the rectangle
   * @param maxX - Maximum world x of the rectangle
   * @param maxZ - Maximum world z of the rectangle
   * @returns The world height, -Infinity for a rectangle off the terrain, null while the heights
   *   are not on the CPU (see {@link ClipmapTerrain.heightData}) or with the terrain upside down
   * @internal
   */
  highestOver(minX: number, minZ: number, maxX: number, maxZ: number): Nullable<number> {
    const sy = this.scale.y;
    if (sy < 0) {
      return null;
    }
    const region = this.worldRegion;
    if (maxX < region.x || maxZ < region.y || minX > region.z || minZ > region.w) {
      return Number.NEGATIVE_INFINITY;
    }
    const pyramid = this.getHeightPyramid()?.max;
    if (!pyramid) {
      return null;
    }
    const base = pyramid[0];
    const sx = base.width / (region.z - region.x);
    const sz = base.height / (region.w - region.y);
    // Texel i holds the height at the centre of cell i: the texels around the rectangle
    const x0 = Math.max(0, Math.floor((minX - region.x) * sx - 0.5));
    const x1 = Math.min(base.width - 1, Math.ceil((maxX - region.x) * sx - 0.5));
    const z0 = Math.max(0, Math.floor((minZ - region.y) * sz - 0.5));
    const z1 = Math.min(base.height - 1, Math.ceil((maxZ - region.y) * sz - 0.5));
    const highest = reduceHeightPyramid(pyramid, x0, z0, x1, z1, Math.max, Number.NEGATIVE_INFINITY);
    return highest * sy + this.worldMatrix.m13;
  }
  /**
   * Min and max pyramids of the CPU heights, null while they are unknown: level k + 1 holds the
   * lowest (highest) of the 2 x 2 texels of level k it covers, so texel j of level k the lowest
   * (highest) of texels [j * 2^k, (j + 1) * 2^k) of the heights. Level 0, the heights, is shared.
   */
  private getHeightPyramid() {
    const source = this._heightData;
    if (!source) {
      return null;
    }
    if (this._heightPyramid?.source !== source) {
      const data = new Float32Array(source.width * source.height);
      for (let i = 0; i < data.length; i++) {
        data[i] = half2float(source.data[i]);
      }
      const base = { data, width: source.width, height: source.height };
      this._heightPyramid = {
        source,
        min: buildHeightPyramid(base, Math.min),
        max: buildHeightPyramid(base, Math.max)
      };
    }
    return this._heightPyramid;
  }
  private sampleHeightTexel(
    data: { data: Uint16Array; width: number; height: number },
    u: number,
    v: number
  ) {
    // Texel i holds the height at the centre of cell i, at u = (i + 0.5) / width
    const w = data.width;
    const h = data.height;
    const fx = Math.min(Math.max(u * w - 0.5, 0), w - 1);
    const fz = Math.min(Math.max(v * h - 0.5, 0), h - 1);
    const x0 = Math.floor(fx);
    const z0 = Math.floor(fz);
    const x1 = Math.min(x0 + 1, w - 1);
    const z1 = Math.min(z0 + 1, h - 1);
    const tx = fx - x0;
    const tz = fz - z0;
    const d = data.data;
    const h00 = half2float(d[z0 * w + x0]);
    const h10 = half2float(d[z0 * w + x1]);
    const h01 = half2float(d[z1 * w + x0]);
    const h11 = half2float(d[z1 * w + x1]);
    const a = h00 + (h10 - h00) * tx;
    const b = h01 + (h11 - h01) * tx;
    return a + (b - a) * tz;
  }
  /**
   * Reads the half float heights back from the GPU into {@link ClipmapTerrain.heightData}.
   * A read back overtaken by another height change is dropped.
   */
  private readBackHeightData() {
    const map = this.heightMap;
    if (!map || (map.format !== 'r16f' && map.format !== 'rgba16f')) {
      return null;
    }
    if (this._heightReadBack && this._heightReadBack.version === this._heightVersion) {
      return this._heightReadBack.promise;
    }
    const version = this._heightVersion;
    const w = map.width;
    const h = map.height;
    const channels = map.format === 'r16f' ? 1 : 4;
    const buffer = new Uint16Array(w * h * channels);
    const promise = map
      .readPixels(0, 0, w, h, 0, 0, buffer)
      .then(() => {
        if (version !== this._heightVersion || this.heightMap !== map) {
          return this._heightData;
        }
        let data = buffer;
        if (channels !== 1) {
          // The height is in the red channel
          data = new Uint16Array(w * h);
          for (let i = 0; i < data.length; i++) {
            data[i] = buffer[i * channels];
          }
        }
        // Same heights as on the GPU: the version stays, physics need not rebuild
        this._heightData = { data, width: w, height: h };
        return this._heightData;
      })
      .catch((err) => {
        console.error(`Terrain height read back failed: ${err}`);
        return null;
      })
      .finally(() => {
        if (this._heightReadBack?.promise === promise) {
          this._heightReadBack = null;
        }
      });
    this._heightReadBack = { version, promise };
    return promise;
  }
  /** The splat map texture */
  get splatMap() {
    return this.material?.getSplatMap() ?? null;
  }
  /** Material instance of the terrain */
  get material() {
    return this._material?.get() ?? null;
  }
  /** whether wireframe rendering is enabled */
  get wireframe() {
    return this._clipmap.wireframe;
  }
  set wireframe(val) {
    this._clipmap.wireframe = val;
    this._shadowClipmap.wireframe = val;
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
    return this.material?.getQueueType() ?? QUEUE_OPAQUE;
  }
  /**
   * {@inheritDoc Drawable.isUnlit}
   */
  isUnlit() {
    return this.material ? !this.material.supportLighting() : false;
  }
  /**
   * {@inheritDoc Drawable.needSceneColor}
   */
  needSceneColor() {
    return this.material?.needSceneColor() ?? false;
  }
  /**
   * {@inheritDoc Drawable.needSceneDepth}
   */
  needSceneDepth() {
    return this.material?.needSceneDepth() ?? false;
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
   * Enters the scene's terrains (see {@link Scene.terrains}). Called from the base constructor
   * when the terrain is made with a scene, before the fields of this class are set.
   * @internal
   */
  protected _onAttached() {
    super._onAttached();
    this.scene!._addTerrain(this);
  }
  /** Leaves the scene's terrains. @internal */
  protected _onDetached() {
    super._onDetached();
    this.scene?._removeTerrain(this);
  }
  /**
   * {@inheritDoc SceneNode.isClipmapTerrain}
   */
  isClipmapTerrain(): this is ClipmapTerrain {
    return true;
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
    if (this.material) {
      const p = this.worldMatrix.transformPointAffine(Vector3.zero());
      const minHeight = this._minHeight * this.scale.y;
      const maxHeight = this._maxHeight * this.scale.y;
      return new BoundingBox(
        new Vector3(this.material.region.x, p.y + Math.min(minHeight, maxHeight), this.material.region.y),
        new Vector3(this.material.region.z, p.y + Math.max(minHeight, maxHeight), this.material.region.w)
      );
    } else {
      return null;
    }
  }
  /**
   * the actual world-space region covered by this terrain (After applying world transform).
   */
  get worldRegion(): Immutable<Vector4> {
    return this.material?.region ?? Vector4.zero();
  }
  /**
   * Calculates the local transformation matrix.
   * For terrains, this only includes translation.
   *
   * @param outMatrix - Output matrix to store the result
   */
  calculateLocalTransform(outMatrix: Matrix4x4) {
    outMatrix.translation(this._position);
  }
  /**
   * Calculates the world transformation matrix.
   * Terrains inherit only translation from parent nodes.
   *
   * @param outMatrix - Output matrix to store the result
   */
  calculateWorldTransform(outMatrix: Matrix4x4) {
    outMatrix.set(this.localMatrix);
    if (this.parent) {
      outMatrix.m03 += this.parent.worldMatrix.m03;
      outMatrix.m13 += this.parent.worldMatrix.m13;
      outMatrix.m23 += this.parent.worldMatrix.m23;
    }
  }
  /**
   * Updates the terrain's bounding box by analyzing the height map.
   * This is an asynchronous operation that reads back GPU data.
   *
   * @param tmpTexture - Optional temporary texture to reuse (optimization)
   *
   * @example
   * ```typescript
   * // Update bounding box after changing height map
   * terrain.heightMap = newHeightMap;
   * terrain.updateBoundingBox();
   * ```
   */
  updateBoundingBox() {
    // Called after the heights changed on the GPU: a CPU copy is stale now.
    this._heightData = null;
    this._heightVersion++;
    this.scene?.notifyShadowCasterChanged(this);
    this.readBackHeightData();
    const tmp = this.updateHeightPyramid();
    if (!tmp) {
      return;
    }
    const data = new Float32Array(4);
    const serial = ++this._heightRangeSerial;
    tmp
      .readPixels(0, 0, 1, 1, 0, tmp.mipLevelCount - 1, data)
      .then(() => {
        // Loading sets the range synchronously right after a resize has started a read back of
        // the empty height map; that stale result must not land on top of it.
        if (serial !== this._heightRangeSerial) {
          return;
        }
        // The reduction stores (max, min) in (r, g)
        this._maxHeight = data[0];
        this._minHeight = data[1];
        this.invalidateWorldBoundingVolume(false);
      })
      .catch((_err) => {
        console.error('Read pixels failed');
      });
  }
  /**
   * Replaces every height of an r16f height map with heights from the CPU.
   *
   * Unlike writing into {@link ClipmapTerrain.heightMap} and calling
   * {@link ClipmapTerrain.updateBoundingBox}, the bounds are right at once and the heights stay
   * available as {@link ClipmapTerrain.heightData}, so physics colliders need no GPU read back.
   *
   * @param data - Half float heights, one per height map texel, row by row
   */
  setHeights(data: Uint16Array<ArrayBuffer>) {
    const heightMap = this.heightMap;
    if (!heightMap || heightMap.format !== 'r16f' || data.length !== heightMap.width * heightMap.height) {
      console.error('setHeights() needs one half float per texel of an r16f height map');
      return;
    }
    heightMap.update(data, 0, 0, heightMap.width, heightMap.height);
    this.updateHeightPyramid();
    this.setHeightRangeFromHalfData(data);
    this.setHeightData(data, heightMap.width, heightMap.height);
    this.invalidateRuntimeVirtualTexture();
  }
  /**
   * The min/max height pyramid of the height map: (max, min) in (r, g), mip 0 padded to a power
   * of two by repeating the last row and column, so texel j of mip m covers height map texels
   * [j * 2^m, (j + 1) * 2^m). Null until built.
   * @internal
   */
  get heightPyramid() {
    return this._tmpTexture.get() ?? null;
  }
  /**
   * Tile resolution of the clipmap, in grid cells
   * @internal
   */
  get clipmapTileResolution() {
    return this._clipmap.tileResolution;
  }
  /**
   * Rebuilds the min/max height pyramid from the current height map.
   * Called when the height map is replaced and by {@link ClipmapTerrain.updateBoundingBox}; code
   * that writes into the height map directly must call one of them afterwards.
   * @internal
   */
  updateHeightPyramid() {
    const heightMap = this.heightMap;
    if (!heightMap) {
      return null;
    }
    const device = getDevice();
    const width = nextPowerOf2(heightMap.width);
    const height = nextPowerOf2(heightMap.height);
    let tmp = this._tmpTexture.get();
    if (tmp && (tmp.width !== width || tmp.height !== height)) {
      this._tmpTexture.dispose();
    }
    if (!this._tmpTexture.get()) {
      tmp = getDevice().createTexture2D('rg32f', width, height)!;
      tmp.name = 'TerrainBoundingBoxTexture';
      this._tmpTexture.set(tmp);
    }
    const tmpFB = device.createFrameBuffer([tmp!], null);
    ClipmapTerrain._padBlitter.sizes.setXYZW(width, height, heightMap.width, heightMap.height);
    ClipmapTerrain._padBlitter.blit(heightMap, tmpFB, fetchSampler('clamp_nearest_nomip'));
    tmpFB.dispose();
    ClipmapTerrain._heightBoundingGenerator.render(tmp!);
    return tmp!;
  }
  /**
   * Sets the height range from height map data already on the CPU, e.g. when loading.
   *
   * {@link ClipmapTerrain.updateBoundingBox} reads the range back from the GPU, which lands a
   * few frames later; until then the bounds would stay flat and cull the terrain wrongly.
   *
   * @param data - Half float heights, one per texel
   * @param stride - Number of half floats per texel, the height being the first
   * @internal
   */
  setHeightRangeFromHalfData(data: Uint16Array, stride = 1) {
    let minHeight = Number.POSITIVE_INFINITY;
    let maxHeight = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < data.length; i += stride) {
      const h = half2float(data[i]);
      if (h < minHeight) {
        minHeight = h;
      }
      if (h > maxHeight) {
        maxHeight = h;
      }
    }
    if (minHeight <= maxHeight) {
      this._heightRangeSerial++;
      this._minHeight = minHeight;
      this._maxHeight = maxHeight;
      this.invalidateWorldBoundingVolume(false);
    }
  }
  /** @internal */
  createHeightMapTexture(width: number, height: number) {
    return getDevice().createTexture2D('r16f', width, height)!;
  }
  /** @internal */
  protected _onTransformChanged(invalidateLocal: boolean) {
    super._onTransformChanged(invalidateLocal);
    this.updateRegion();
  }
  /** {@inheritDoc SceneNode.updatePerCamera} */
  updatePerCamera(camera: Camera, _elapsedInSeconds: number, _deltaInSeconds: number) {
    const mat = this._material.get();
    if (!mat) {
      return;
    }
    const bv = this.getWorldBoundingVolume()?.toAABB() ?? null;
    const originY = this.worldMatrix.m13;
    const calcAABB = (
      _userData: unknown,
      minX: number,
      maxX: number,
      minZ: number,
      maxZ: number,
      outAABB: AABB
    ) => {
      outAABB.minPoint.setXYZ(minX, bv ? bv.minPoint.y : originY - 9999, minZ);
      outAABB.maxPoint.setXYZ(maxX, bv ? bv.maxPoint.y : originY + 9999, maxZ);
    };
    // Passes rendered from this camera only need the tiles inside its frustum. Shadow passes
    // render from the light and need casters outside of it too, so they get an unculled set
    // built around the same camera (same levels, so the level data below serves both).
    this._renderData = this._clipmap.gather({
      camera: camera,
      minMaxWorldPos: mat.region,
      gridScale: this._gridScale,
      gridOriginX: this._gridOriginX,
      gridOriginZ: this._gridOriginZ,
      userData: this,
      frustumCulling: true,
      calcAABB
    });
    // Each shadow map camera (cascade, cube face) culls this set again in draw()
    this._shadowGatherContext = this.castShadow
      ? {
          camera: camera,
          minMaxWorldPos: mat.region,
          gridScale: this._gridScale,
          gridOriginX: this._gridOriginX,
          gridOriginZ: this._gridOriginZ,
          userData: this,
          frustumCulling: false,
          calcAABB
        }
      : null;
    this._shadowRenderData = this._shadowGatherContext
      ? this._shadowClipmap.gather(this._shadowGatherContext)
      : null;
    let maxMipLevel = 0;
    for (const renderData of [this._renderData, this._shadowRenderData]) {
      for (const info of renderData ?? []) {
        const buffer = info.primitive.getVertexBuffer('texCoord1')!;
        buffer.bufferSubData(0, info.mipLevels, 0, info.numInstances);
        if (info.maxMiplevel > maxMipLevel) {
          maxMipLevel = info.maxMiplevel;
        }
      }
    }
    const levelAABB = this._clipmap.calcLevelAABB(
      camera,
      mat.region,
      this._gridScale,
      this._gridOriginX,
      this._gridOriginZ
    );
    const cameraPos = camera.getWorldPosition();
    const tmpBuffer = ClipmapTerrain._tmpBuffer;

    for (let i = 0; i <= maxMipLevel; i++) {
      if (i === 0) {
        tmpBuffer[i * 8 + 0] = cameraPos.x;
        tmpBuffer[i * 8 + 1] = cameraPos.z;
        tmpBuffer[i * 8 + 2] = cameraPos.x;
        tmpBuffer[i * 8 + 3] = cameraPos.z;
      } else {
        const prevAABB = levelAABB[i - 1];
        tmpBuffer[i * 8 + 0] = prevAABB.minPoint.x;
        tmpBuffer[i * 8 + 1] = prevAABB.minPoint.z;
        tmpBuffer[i * 8 + 2] = prevAABB.maxPoint.x;
        tmpBuffer[i * 8 + 3] = prevAABB.maxPoint.z;
      }
      const currentAABB = levelAABB[i];
      tmpBuffer[i * 8 + 4] = 1 / (currentAABB.minPoint.x - tmpBuffer[i * 8 + 0]);
      tmpBuffer[i * 8 + 5] = 1 / (currentAABB.minPoint.z - tmpBuffer[i * 8 + 1]);
      tmpBuffer[i * 8 + 6] = 1 / (currentAABB.maxPoint.x - tmpBuffer[i * 8 + 2]);
      tmpBuffer[i * 8 + 7] = 1 / (currentAABB.maxPoint.z - tmpBuffer[i * 8 + 3]);
    }
    mat.setLevelData(tmpBuffer, 8 * (maxMipLevel + 1));
    // Grass placed on the GPU is generated around this camera, outside of any render pass
    this.grassRenderer.updatePerCamera(camera);

    this.scene?.queuePerCameraUpdateNode(this);
  }
  /**
   * Updates the terrain material region based on current position and scale.
   * Should be called after changing position, scale, or height map.
   */
  updateRegion() {
    if (this.material) {
      const x = Math.abs(this.scale.x);
      const z = Math.abs(this.scale.z);
      const px = this.position.x + (this.parent?.worldMatrix.m03 ?? 0);
      const pz = this.position.z + (this.parent?.worldMatrix.m23 ?? 0);
      const cellX = (x * this._sizeX) / this.material.heightMap.width;
      const cellZ = (z * this._sizeZ) / this.material.heightMap.height;
      this._gridScale = Math.max(cellX, cellZ);
      this._gridOriginX = px + cellX * 0.5;
      this._gridOriginZ = pz + cellZ * 0.5;
      this.material.update(new Vector4(px, pz, px + x * this._sizeX, pz + z * this._sizeZ), this.scale);
      this.grassRenderer.updateMaterial();
    }
  }
  /** {@inheritDoc Drawable.draw} */
  draw(ctx: DrawContext, renderQueue: Nullable<RenderQueue>) {
    const mat = this._material?.get();
    if (mat) {
      this.bind(ctx, renderQueue);
      // The shader places vertices at grid * gridScale - offset, then adds the world translation
      mat.setClipmapGridInfo(
        this._gridScale,
        this.worldMatrix.m03 - this._gridOriginX,
        this.worldMatrix.m23 - this._gridOriginZ
      );
      mat.apply(ctx);
      const isShadowPass = ctx.renderPass!.type === RENDER_PASS_TYPE_SHADOWMAP;
      // A cached shadow map holds the ground; the grass sways, so it is drawn afresh every frame
      const casterSet = isShadowPass ? (ctx.shadowCasterSet ?? null) : null;
      if (casterSet !== 'movable' || !ctx.shadowCasterCached?.(this)) {
        let renderData = isShadowPass ? this._shadowRenderData : this._renderData;
        const cullCamera = renderQueue?.cullCamera;
        if (isShadowPass && renderData && cullCamera && this._shadowGatherContext) {
          this._shadowGatherContext.camera = cullCamera;
          renderData = this._shadowClipmap.cullInstances(renderData, this._shadowGatherContext);
          for (const info of renderData) {
            info.primitive
              .getVertexBuffer('texCoord1')!
              .bufferSubData(0, info.mipLevels, 0, info.numInstances);
          }
        }
        for (const info of renderData ?? []) {
          mat.draw(info.primitive, ctx, info.numInstances);
        }
      }
      // In shadow map passes the grass renderer draws the blades that cast shadows only
      if (ctx.renderPass!.type !== RENDER_PASS_TYPE_OBJECT_COLOR && casterSet !== 'static') {
        this.grassRenderer.draw(ctx);
      }
    }
  }
  /** @internal */
  private resizeHeightMap(sizeX: number, sizeZ: number) {
    if (this.material) {
      const oldHeightMap = this.material.heightMap;
      const device = getDevice();
      const maxTextureSize = device.getDeviceCaps().textureCaps.maxTextureSize;
      sizeX = Math.min(Math.max(sizeX, 1), maxTextureSize) >> 0;
      sizeZ = Math.min(Math.max(sizeZ, 1), maxTextureSize) >> 0;
      if (sizeX !== oldHeightMap.width || sizeZ !== oldHeightMap.height) {
        const newHeightMap = device.createTexture2D('r16f', sizeX, sizeZ)!;
        const fb = device.createFrameBuffer([newHeightMap], null);
        ClipmapTerrain._copyBlitter.blit(oldHeightMap, fb, fetchSampler('clamp_linear_nomip'));
        fb.dispose();
        this.heightMap = newHeightMap;
        this.updateBoundingBox();
      }
    }
  }
  /*
  private calcNormalHeightMap(): Texture2D {
    const device = getDevice();
    if (!ClipmapTerrain._normalHeightMapProgram) {
      ClipmapTerrain._normalHeightMapProgram = device.buildRenderProgram({
        vertex(pb) {
          this.$inputs.pos = pb.vec2().attrib('position');
          this.$outputs.uv = pb.vec2();
          pb.main(function () {
            this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
            this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
            if (device.type === 'webgpu') {
              this.$builtins.position.y = pb.neg(this.$builtins.position.y);
            }
          });
        },
        fragment(pb) {
          this.heightMap = pb.tex2D().uniform(0);
          this.texelSize = pb.vec2().uniform(0);
          this.terrainScale = pb.vec3().uniform(0);
          this.$outputs.outColor = pb.vec4();
          pb.func('calcNormal', [pb.vec2('texCoord')], function () {
            this.$l.t = pb.textureSample(
              this.heightMap,
              pb.sub(this.texCoord, pb.vec2(0, this.texelSize.y))
            ).r;
            this.$l.l = pb.textureSample(
              this.heightMap,
              pb.sub(this.texCoord, pb.vec2(this.texelSize.x, 0))
            ).r;
            this.$l.r = pb.textureSample(
              this.heightMap,
              pb.add(this.texCoord, pb.vec2(this.texelSize.x, 0))
            ).r;
            this.$l.b = pb.textureSample(
              this.heightMap,
              pb.add(this.texCoord, pb.vec2(0, this.texelSize.y))
            ).r;
            this.$l.tx = pb.vec3(this.terrainScale.x, pb.mul(pb.sub(this.r, this.l), this.terrainScale.y), 0);
            this.$l.tz = pb.vec3(0, pb.mul(pb.sub(this.b, this.t), this.terrainScale.y), this.terrainScale.z);
            this.$l.normal = pb.normalize(pb.cross(this.tz, this.tx));
            this.$return(this.normal);
          });
          pb.main(function () {
            this.$l.normal = this.calcNormal(this.$inputs.uv);
            this.$outputs.outColor = pb.vec4(pb.add(pb.mul(this.normal, 0.5), pb.vec3(0.5)), 1);
          });
        }
      });
    }
  }
  */
  /**
   * Disposes of all resources used by this terrain.
   * Should be called when the terrain is no longer needed.
   */
  protected onDispose() {
    super.onDispose();
    this.setRuntimeVirtualTexture(null);
    this._giAlbedo?.dispose();
    this._giAlbedo = null;
    this._clipmap?.dispose();
    this._shadowClipmap?.dispose();
    this._material?.dispose();
    this._grassRenderer?.dispose();
    this._tmpTexture.dispose();
  }
}
