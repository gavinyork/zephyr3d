import type { RequireOptionals, Nullable } from '@zephyr3d/base';
import {
  retainObject,
  DEPTH_CLEAR_VALUE,
  Matrix4x4,
  Vector3,
  Vector4,
  AABB,
  CubeFace,
  Frustum,
  Disposable
} from '@zephyr3d/base';
import type {
  PBShaderExp,
  FrameBuffer,
  Texture2D,
  Texture2DArray,
  TextureCube,
  TextureFormat,
  PBInsideFunctionScope,
  TextureSampler,
  TextureCreationOptions,
  TextureType,
  BaseTexture
} from '@zephyr3d/device';
import { Camera } from '../camera/camera';
import { SSM } from './ssm';
import { ESM } from './esm';
import { VSM } from './vsm';
import type { PCFPD } from './pcf_pd';
import { PCFOPT } from './pcf_opt';
import { PCSS } from './pcss';
import { DOM } from './dom';
import type { DirectionalLight, PunctualLight, SpotLight } from '../scene/light';
import type { ShadowMapPass } from '../render/shadowmap_pass';
import type { Scene } from '../scene/scene';
import type { ShadowImpl } from './shadow_impl';
import type { DrawContext } from '../render';
import { LIGHT_TYPE_DIRECTIONAL, LIGHT_TYPE_NONE, LIGHT_TYPE_POINT } from '../values';
import { getDevice } from '../app/api';
import { RenderGraphExecutor } from '../render/rendergraph/executor';
import { ShadowRegion } from './shadow_region';
import { ShadowCasterBindings } from './shadow_caster_bindings';
import { computePartialShadowCone, computePartialShadowRegion } from './partial_shadow_region';
import { warnUnsupported } from '../utility/unsupported';
import type { SceneNode } from '../scene/scene_node';
import type { CachedCascade } from './shadow_cache';
import {
  CascadedShadowCache,
  ShadowCasterTracker,
  boxOverlapsCascade,
  cascadeTexelsToScissor,
  copyShadowDepth,
  extendCascadeTexels,
  fillShadowDepth,
  forEachRingPiece,
  modulo
} from './shadow_cache';

const tmpMatrix = new Matrix4x4();
const tmpFrustum = new Frustum(Matrix4x4.identity());

/** Texels a cached cascade's window moves by at a time; the window takes half of it either way more */
const CACHED_WINDOW_SNAP_TEXELS = 16;
/**
 * Depth a cached cascade keeps beyond its depth range either way along the light, in radii of its
 * bounds, so the camera can move along the light before the depths it holds have to be measured
 * from a new plane: for 32-bit depth, and for 16-bit depth, whose precision the wider range costs
 * more
 */
const CACHED_DEPTH_GUARD_RADII = 9;
const CACHED_DEPTH_GUARD_RADII_16 = 2;
/** Fraction of the depth kept either way the camera may use up before the plane moves */
const CACHED_DEPTH_GUARD_USE = 0.9;
/**
 * Fraction of a cached cascade's window a move has to keep, and that the regions changed in it
 * may at most cover, for the rest to be drawn alone rather than the cascade whole
 */
const CACHED_KEEP_FRACTION = 0.75;

/** Where a cached cascade's window is in a frame, see {@link ShadowMapper.setupCachedCascade} */
interface CachedCascadeView {
  /** World texel at the window's lower left corner */
  windowX: number;
  windowY: number;
  /** Whether the cached map no longer matches the projection and is drawn whole */
  redraw: boolean;
  /** Why it is, when it is */
  redrawReason: Nullable<ShadowCacheRebuildReason>;
  halfExtent: number;
  radius: number;
  near: number;
  far: number;
  anchorZ: number;
}

/** Whether two sizes are the same but for rounding */
function nearlyEqual(a: number, b: number) {
  return Math.abs(a - b) <= 1e-5 * Math.max(Math.abs(a), Math.abs(b));
}

/**
 * Shadow mapping mode
 * @public
 */
export type ShadowMode =
  | 'hard'
  | 'vsm'
  | 'esm'
  | 'pcf'
  | 'pcss'
  /**
   * Deep opacity map. Fractional occlusion through hair rather than a binary
   * blocked/unblocked test. WebGPU only.
   */
  | 'dom'
  /** @deprecated Use `pcf` instead. */
  | 'pcf-pd'
  /** @deprecated Use `pcf` instead. */
  | 'pcf-opt';
/**
 * Preset shadow quality profiles.
 *
 * @public
 */
export type ShadowQualityPreset = 'character-small' | 'outdoor-large';

/**
 * How a cascade of a directional light caching its shadow map was drawn in a frame, see
 * {@link ShadowMapper.shadowCaching}:
 * - `'kept'`: the cached casters were not drawn, only the casters not cached
 * - `'scrolled'`: the cascade followed the view, and the cached casters were drawn only where it
 *   moved to, and around the cached casters that changed
 * - `'updated'`: the cascade stayed, and the cached casters were drawn only around the cached
 *   casters that changed
 * - `'rebuilt'`: the cached casters were drawn over the whole cascade
 *
 * @public
 */
export type ShadowCacheDrawMode = 'kept' | 'scrolled' | 'updated' | 'rebuilt';

/**
 * Why a cascade of a directional light caching its shadow map was drawn whole, see
 * {@link ShadowCacheDrawMode}:
 * - `'new'`: nothing was cached for it yet
 * - `'projection'`: the light turned, or the cascade changed size, as it does when the camera's
 *   field of view, aspect ratio, near or far plane, the shadow distance or the shadow map size
 *   changes
 * - `'depth'`: the view moved too far toward or away from the light
 * - `'move'`: the view moved or turned too far at once for enough of the cascade to be kept
 * - `'changes'`: cached casters changed over too much of the cascade
 * - `'history'`: the cascade went undrawn for longer than the changes since are remembered
 *
 * @public
 */
export type ShadowCacheRebuildReason = 'new' | 'projection' | 'depth' | 'move' | 'changes' | 'history';

/**
 * How a cascade of a directional light caching its shadow map has been drawn for a camera, see
 * {@link ShadowMapper.getCacheStats}.
 *
 * @public
 */
export interface ShadowCacheCascadeStats {
  /** How the cascade was drawn the last time */
  mode: ShadowCacheDrawMode;
  /** Why it was drawn whole the last time, null if it was not */
  rebuildReason: Nullable<ShadowCacheRebuildReason>;
  /** Frame counter of the frame the cascade was drawn in the last time */
  lastFrame: number;
  /** Frames the cascade has been drawn in for the camera, by how */
  frames: Record<ShadowCacheDrawMode, number>;
  /** Frames the cascade has been drawn whole in for the camera, by why */
  rebuilds: Record<ShadowCacheRebuildReason, number>;
}

/** @internal */
export type ShadowMapParams = {
  lightType: number;
  shaderHash: string;
  numShadowCascades: number;
  depthClampEnabled: boolean;
  cascadeDistances: Vector4;
  depthBiasValues: Vector4[];
  depthBiasScales: Vector4;
  /** Normal offset of each cascade over that of the first, the ratio of their texel sizes */
  normalBiasScales: Vector4;
  /**
   * How far past its split each cascade reaches into the next one, in view depth, where the two
   * blend; zero for the last cascade and with no transition
   */
  cascadeTransitions: Vector4;
  cameraParams: Vector4;
  /**
   * Where lookups may read casters that let a part of the light pass, see
   * {@link computePartialShadowRegion}: four numbers for each cascade, or those of
   * {@link computePartialShadowCone} for a cube
   */
  partialRegions: Float32Array;
  shadowMatrices: Float32Array;
  shadowMapFramebuffer: Nullable<FrameBuffer>;
  shadowMap: Nullable<BaseTexture>;
  shadowMapSampler: Nullable<TextureSampler>;
  impl: Nullable<ShadowImpl>;
  implData: unknown;
  /**
   * Zero-based ordinal of this light within the screen-space shadow mask
   * (`layer = ordinal >> 2`, `channel = ordinal & 3`). Set by
   * {@link ShadowMaskRenderer.render} each frame the mask is built; undefined
   * when the mask is not in use. Consumed by effects that sample the mask
   * instead of recomputing shadows (e.g. the SSS combine pass).
   */
  maskOrdinal?: number;
  /**
   * The cube face being rendered, while a point-projection shadow map draws its
   * casters. Lets an implementation that binds framebuffers of its own target
   * the same face the shared one is on.
   */
  cubeFace?: CubeFace;
  /**
   * The cascade being rendered while a directional shadow map draws its casters, 0 for a shadow
   * map without cascades. Lets a caster draw into some cascades only.
   */
  cascadeIndex?: number;
  /**
   * World distance that a normalized depth of 1 stands for in a point-projection
   * shadow map, whose casters store radial distance over the light's range.
   */
  depthRange?: number;
  /** Whether depth attachments sampled as the shadow map are 16-bit, see {@link ShadowMapper.depth16} */
  depth16?: boolean;
};

/** @internal */
export type ShadowMapType = Texture2D | TextureCube | Texture2DArray;

/** @internal */
export interface ShadowConfig {
  shadowMapSize: number;
  numCascades?: number;
  splitLambda?: number;
  cascadeTransition?: number;
  depthBias?: number;
  normalBias?: number;
  nearClip?: number;
}

/**
 * The shadow map generator
 * @public
 */
export class ShadowMapper extends Disposable {
  /** @internal */
  private static readonly _snapMatrix = new Matrix4x4();
  /** @internal */
  private static readonly _target = new Vector3();
  /** @internal */
  private static readonly _up = new Vector3();
  /** @internal */
  private static readonly _frustumMin = new Vector3();
  /** @internal */
  private static readonly _frustumMax = new Vector3();
  /** @internal */
  private static readonly _frustumCenter = new Vector3();
  /** @internal */
  private static readonly _clipMin = new Vector3();
  /** @internal */
  private static readonly _clipMax = new Vector3();
  /** @internal */
  private static readonly _cameraPos = new Vector3();
  /** Distance of the bounds' center from the camera, set by {@link ShadowMapper.computeCascadeBounds} */
  private static _boundsViewDistance = 0;
  /** Whether the bounds last computed were clamped to the shadow region */
  private static _boundsClamped = false;
  /** Light space axes of a cached cascade */
  private static readonly _axisX = new Vector3();
  private static readonly _axisY = new Vector3();
  private static readonly _axisZ = new Vector3();
  /** Where the cached cascade being drawn has its window */
  private static readonly _cachedView: CachedCascadeView = {
    windowX: 0,
    windowY: 0,
    redraw: true,
    redrawReason: null,
    halfExtent: 0,
    radius: 0,
    near: 0,
    far: 0,
    anchorZ: 0
  };
  /** Scratch view of the cascades while their common culling bounds are found */
  private static readonly _unionView: CachedCascadeView = {
    windowX: 0,
    windowY: 0,
    redraw: true,
    redrawReason: null,
    halfExtent: 0,
    radius: 0,
    near: 0,
    far: 0,
    anchorZ: 0
  };
  /** @internal */
  private static readonly _lightCameras: WeakMap<Scene, Camera[]> = new WeakMap();
  /** @internal */
  private static readonly _shadowMapParams: ShadowMapParams[] = [];
  /** @internal */
  protected _light: PunctualLight;
  /** @internal */
  protected _config: RequireOptionals<ShadowConfig>;
  /** @internal */
  protected _resourceDirty: boolean;
  /** @internal */
  protected _shadowMode: ShadowMode;
  /** @internal */
  protected _shadowDistance: number;
  /** @internal */
  protected _impl: Nullable<ShadowImpl>;
  /** @internal */
  protected _pdSampleCount: number;
  /** @internal */
  protected _pdSampleRadius: number;
  /** @internal */
  protected _pcfKernelSize: number;
  /** @internal */
  protected _pcssLightRadius: number;
  /** @internal */
  protected _pcssBlockerSampleCount: number;
  /** @internal */
  protected _pcssFilterSampleCount: number;
  /** @internal */
  protected _pcssMaxFilterRadius: number;
  /** @internal */
  protected _pcssTemporalJitter: boolean;
  /** @internal */
  protected _domLayerDistance: number;
  /** @internal */
  protected _domDensity: number;
  /** @internal */
  protected _domFilterSize: number;
  /** @internal */
  protected _vsmBlurKernelSize: number;
  /** @internal */
  protected _vsmBlurRadius: number;
  /** @internal */
  protected _vsmDarkness: number;
  /** @internal */
  protected _esmBlur: boolean;
  /** @internal */
  protected _esmLogSpace: boolean;
  /** @internal */
  protected _esmBlurKernelSize: number;
  /** @internal */
  protected _esmBlurRadius: number;
  /** @internal */
  protected _esmDepthScale: number;
  /** @internal */
  protected _shadowStrength: number;
  /** @internal */
  protected _shadowRegion: ShadowRegion;
  /** @internal */
  protected _casterBindings: ShadowCasterBindings;
  /** @internal */
  protected _shadowCaching: boolean;
  /** @internal */
  protected _depth16: boolean;
  /** Cached shadow maps of the static casters, per camera */
  private _caches: Map<Camera, CascadedShadowCache>;
  /**
   * Creates an instance of ShadowMapper
   * @param light - The light that is used to generate shadow map
   */
  constructor(light: PunctualLight) {
    super();
    this._light = light;
    this._config = {
      shadowMapSize: 1024,
      numCascades: 1,
      splitLambda: 0.5,
      cascadeTransition: 0.1,
      depthBias: ShadowMapper.getDefaultDepthBias(light),
      normalBias: 1.5,
      nearClip: ShadowMapper.getDefaultNearClip(light)
    };
    this._resourceDirty = true;
    this._shadowMode = 'pcf';
    this._shadowDistance = 2000;
    this._impl = null;
    this._pdSampleCount = 24;
    this._pdSampleRadius = 3;
    this._pcfKernelSize = 7;
    this._pcssLightRadius = 8;
    this._pcssBlockerSampleCount = 24;
    this._pcssFilterSampleCount = 32;
    this._pcssMaxFilterRadius = 32;
    this._pcssTemporalJitter = true;
    this._domLayerDistance = 0.25;
    this._domDensity = 1;
    this._domFilterSize = 5;
    this._vsmBlurKernelSize = 5;
    this._vsmBlurRadius = 4;
    this._vsmDarkness = 0.3;
    this._esmBlur = true;
    this._esmLogSpace = true;
    this._esmBlurKernelSize = 5;
    this._esmBlurRadius = 4;
    this._esmDepthScale = 200;
    this._shadowStrength = 1;
    this._shadowRegion = new ShadowRegion();
    this._casterBindings = new ShadowCasterBindings();
    this._shadowCaching = false;
    this._depth16 = false;
    this._caches = new Map();
    this.applyMode(this._shadowMode);
  }
  /** The light that is used to generate shadow map */
  get light() {
    return this._light;
  }
  /** Size of the shadow map */
  get shadowMapSize() {
    return this._config.shadowMapSize;
  }
  set shadowMapSize(num) {
    if (!Number.isInteger(num) || num < 1) {
      console.error(`invalid shadow map size: ${num}`);
      return;
    }
    if (this._config.shadowMapSize !== num) {
      this._config.shadowMapSize = num;
      this._resourceDirty = true;
    }
  }
  /** Shadow region for directional light */
  get shadowRegion() {
    return this._shadowRegion;
  }
  /**
   * Nodes, by persistent id, whose meshes are static casters of the {@link ShadowMapper.shadowRegion}
   * of a directional light: the meshes, clipmap terrains and hair nodes of each node's subtree,
   * the node itself included. Unlike casters added to the region directly, they are saved with the
   * light.
   *
   * @remarks
   * The nodes are looked up in the light's scene when the shadow map is drawn, so ids can be set
   * before their nodes are loaded, and nodes added under a listed node later are included. The
   * bounds of a static caster are read once, and again only after it moves. Ids no node has are
   * kept and skipped; an empty id is an entry whose node is not chosen yet.
   */
  get staticCasterNodeIds(): readonly string[] {
    return this._casterBindings.staticIds;
  }
  set staticCasterNodeIds(ids: readonly string[]) {
    this._casterBindings.staticIds = ids;
  }
  /**
   * Nodes, by persistent id, whose meshes are dynamic casters of the
   * {@link ShadowMapper.shadowRegion} of a directional light, tracked as they move: characters,
   * vehicles, physics bodies. Saved with the light; see {@link ShadowMapper.staticCasterNodeIds}.
   * A node in both lists, or under listed nodes of both kinds, is a dynamic caster.
   *
   * @remarks
   * Set a limit with {@link ShadowRegion.setLimit} so that one leaving the play area, a body
   * falling off the edge, does not stretch the shadow map over empty space.
   */
  get dynamicCasterNodeIds(): readonly string[] {
    return this._casterBindings.dynamicIds;
  }
  set dynamicCasterNodeIds(ids: readonly string[]) {
    this._casterBindings.dynamicIds = ids;
  }
  /** @internal */
  updateDirectionalShadowRegion(force = false) {
    if (!this._light.isDirectionLight()) {
      return;
    }
    if (!force) {
      return;
    }
    const scene = this._light.scene;
    if (!scene) {
      return;
    }
    this._shadowRegion.clear();
    scene.rootNode.iterate((child) => {
      if ((child.isMesh() || child.isClipmapTerrain()) && child.castShadow) {
        this._shadowRegion.addDynamicCaster(child);
      }
    });
  }
  /** @internal */
  computeDirectionalShadowRegion(scene: Scene) {
    const aabb = new AABB();
    aabb.beginExtend();
    scene.rootNode.iterate((child) => {
      if ((child.isMesh() || child.isClipmapTerrain()) && child.castShadow) {
        const bbox = child.getWorldBoundingVolume()?.toAABB();
        if (bbox) {
          aabb.extend(bbox.minPoint);
          aabb.extend(bbox.maxPoint);
        }
      }
    });
    return aabb.isValid() ? aabb : null;
  }
  /**
   * Whether the cascades of a directional light keep what static casters draw from frame to
   * frame, and redraw only the casters that move.
   *
   * @remarks
   * How each caster takes part is set by its {@link SceneNode.shadowMobility}. As the view moves, a
   * cascade follows it and draws the cached casters only where it moved to; when a cached caster
   * changes, only the part of the cascade around it is drawn again. A cascade is drawn whole when
   * the light turns, the cascade changes size (with the camera's field of view, for one), or the
   * view jumps or moves far toward or away from the light at once, see
   * {@link ShadowCacheRebuildReason}. Cascades are clamped to the shadow region as without the
   * cache, so where the clamped bounds change from frame to frame, as when the region follows
   * moving casters or the camera nears its edge, they are drawn whole.
   *
   * Takes effect for directional lights with the hard and PCF modes; a cached map keeps the levels
   * of detail its casters had when it was drawn. Each camera the light is cached for keeps two
   * shadow maps, the cached one and the one rendered. Default false.
   */
  get shadowCaching() {
    return this._shadowCaching;
  }
  set shadowCaching(val: boolean) {
    val = !!val;
    if (val !== this._shadowCaching) {
      this._shadowCaching = val;
      if (!val) {
        this.releaseCaches();
      }
    }
  }
  /**
   * Whether the shadow map stores depth in 16 bits rather than 32.
   *
   * @remarks
   * Halves the memory the shadow map and its cache take, and the bandwidth drawing and caching it
   * use, at the cost of depth precision: over the depth range of a directional light's shadow,
   * steps of 1/65536 can show as acne or detached shadows that a larger depth bias hides. Applies
   * to the modes sampling a depth attachment (hard, PCF, PCSS, DOM). Default false.
   */
  get depth16() {
    return this._depth16;
  }
  set depth16(val: boolean) {
    this._depth16 = !!val;
  }
  /** Maximum distance from the camera, shadow will not be rendered beyond this range */
  get shadowDistance() {
    return this._shadowDistance;
  }
  set shadowDistance(val) {
    this._shadowDistance = Math.max(0, val);
  }
  /** Count of the cascades, The maximum value is 4 */
  get numShadowCascades() {
    return this._config.numCascades;
  }
  set numShadowCascades(num) {
    if (num !== 1 && num !== 2 && num !== 3 && num !== 4) {
      console.error(`invalid shadow cascade number: ${num}`);
      return;
    }
    if (!this._light.isDirectionLight() && num > 1) {
      console.error(`only directional light can have more than one shadow cascades`);
      return;
    }
    if (num !== this._config.numCascades) {
      this._config.numCascades = num;
      this._resourceDirty = true;
    }
  }
  /** The split lambda for cascaded shadow mapping */
  get splitLambda() {
    return this._config.splitLambda;
  }
  set splitLambda(val) {
    if (this._config.splitLambda !== val) {
      this._config.splitLambda = val;
    }
  }
  /**
   * How far each cascade reaches past its split into the next one, as a fraction of its own depth
   * range, from 0 to 0.3. Over that band the two cascades blend, so the change in shadow
   * resolution at the split does not show as a line. 0 switches cascades abruptly. Default 0.1.
   *
   * @remarks
   * Pixels in a band look the shadow up in both cascades. Has no effect with the PCSS mode, whose
   * lookup takes screen-space derivatives and so must run for every pixel alike.
   */
  get cascadeTransition() {
    return this._config.cascadeTransition!;
  }
  set cascadeTransition(val: number) {
    this._config.cascadeTransition = Math.min(Math.max(Number(val) || 0, 0), 0.3);
  }
  /**
   * How far receivers are moved toward the light before they are compared with the shadow map, so
   * that a surface does not shadow itself in stripes.
   *
   * @remarks
   * For a directional light it is in shadow map texels: each cascade moves its receivers by that
   * many of its own texels, so the offset in the world grows with the texel size of the cascade
   * and keeps the same proportion to it in every cascade. Default 2.5.
   *
   * For the other lights it is a fraction of the depth range of the shadow map. Default 0.003.
   *
   * Too small leaves stripes; too large detaches the shadows from the objects casting them.
   */
  get depthBias() {
    return this._config.depthBias;
  }
  set depthBias(val) {
    this._config.depthBias = val;
  }
  /**
   * Normal offset bias, in shadow map texels.
   *
   * @remarks
   * Before sampling, the receiver is moved along its normal by this many texel
   * widths, scaled by `sin(theta)` between the normal and the light so the
   * offset is zero facing the light and largest at grazing incidence. This is
   * what removes grazing-angle self-shadowing acne; {@link depthBias} alone
   * cannot, because the depth error over one texel grows without bound as the
   * surface turns away from the light.
   *
   * Useful values are roughly 1 to 4. Too little leaves acne on curved surfaces
   * near the terminator; too much detaches contact shadows from thin geometry.
   */
  get normalBias() {
    return this._config.normalBias;
  }
  set normalBias(val) {
    this._config.normalBias = val;
  }
  /** Near clip plane */
  get nearClip() {
    return this._config.nearClip;
  }
  set nearClip(val) {
    if (this._config.nearClip !== val) {
      this._config.nearClip = val;
    }
  }
  /** Shadow strength, 0 means no shadowing and 1 means full shadowing */
  get shadowStrength() {
    return this._shadowStrength;
  }
  set shadowStrength(val) {
    this._shadowStrength = Math.min(1, Math.max(0, Number(val) || 0));
  }
  /** Shadow map mode */
  get mode() {
    return this._shadowMode;
  }
  set mode(mode) {
    if (mode !== this._shadowMode) {
      this._shadowMode = mode;
      this.applyMode(this._shadowMode);
    }
  }
  /**
   * Applies a practical shadow preset for common scenarios.
   *
   * `character-small`: higher contact quality and tighter distance for character-centric scenes.
   * `outdoor-large`: longer distance coverage for open scenes.
   */
  applyQualityPreset(preset: ShadowQualityPreset) {
    if (preset === 'character-small') {
      this.mode = 'pcf';
      this.shadowMapSize = 2048;
      this.shadowDistance = 120;
      this.splitLambda = 0.75;
      this.depthBias = this._light.isDirectionLight() ? 2.5 : 0.005;
      this.normalBias = 2;
      // Tighter than the default for spot lights; point and rect lights are
      // already at their close-range default.
      this.nearClip = Math.min(0.2, ShadowMapper.getDefaultNearClip(this._light));
      this.pcfKernelSize = 5;
      this.numShadowCascades = this._light.isDirectionLight() ? 3 : 1;
      return;
    }
    this.mode = 'pcf';
    this.shadowMapSize = 2048;
    this.shadowDistance = 800;
    this.splitLambda = 0.6;
    this.depthBias = this._light.isDirectionLight() ? 2.5 : 0.0035;
    this.normalBias = 1.5;
    this.nearClip = ShadowMapper.getDefaultNearClip(this._light);
    this.pcfKernelSize = 3;
    this.numShadowCascades = this._light.isDirectionLight() ? 4 : 1;
  }
  /** @internal */
  getShaderHash(shadowMapParams: ShadowMapParams) {
    return `${shadowMapParams.impl!.constructor.name}_${shadowMapParams.impl!.getShaderHash()}_${
      shadowMapParams.lightType
    }_${shadowMapParams.shadowMap!.target}_${Number(shadowMapParams.numShadowCascades > 1)}_${Number(
      getDevice().getDeviceCaps().textureCaps.getTextureFormatInfo(shadowMapParams.shadowMap!.format)
        .filterable
    )}`;
  }
  /** Sample count for poisson disc PCF */
  get pdSampleCount() {
    return this._pdSampleCount;
  }
  set pdSampleCount(val) {
    val = Math.min(Math.max(1, Number(val) >> 0), 64);
    if (val !== this._pdSampleCount) {
      this._pdSampleCount = val;
      const pcfpd = this.asPCFPD();
      if (pcfpd) {
        pcfpd.tapCount = this._pdSampleCount;
      }
    }
  }
  /** Radius for poisson disc PCF */
  get pdSampleRadius() {
    return this._pdSampleRadius;
  }
  set pdSampleRadius(val) {
    val = Math.max(0, Number(val) >> 0);
    if (val !== this._pdSampleRadius) {
      this._pdSampleRadius = val;
      this.asPCFPD()?.setDepthScale(this._pdSampleRadius);
    }
  }
  /** Kernel size for optimized PCF */
  get pcfKernelSize() {
    return this._pcfKernelSize;
  }
  set pcfKernelSize(val) {
    val = val !== 3 && val !== 5 && val !== 7 ? 5 : val;
    if (val !== this._pcfKernelSize) {
      this._pcfKernelSize = val;
      const pcfopt = this.asPCFOPT();
      if (pcfopt) {
        pcfopt.kernelSize = this._pcfKernelSize;
      }
    }
  }
  /**
   * Light radius for PCSS shadow, measured in shadow-map texels.
   *
   * @remarks
   * Ignored for rect lights, whose penumbra is derived from their actual size
   * and the receiver's distance instead.
   */
  get pcssLightRadius() {
    return this._pcssLightRadius;
  }
  set pcssLightRadius(val) {
    val = Math.max(0, Number(val) || 0);
    if (val !== this._pcssLightRadius) {
      this._pcssLightRadius = val;
      const pcss = this.asPCSS();
      if (pcss) {
        pcss.lightRadius = this._pcssLightRadius;
      }
    }
  }
  /**
   * Depth spanned by the deep opacity map's layers, in world units along the
   * light direction. Only meaningful when the shadow mode is `dom`.
   *
   * @remarks
   * Set it to roughly the thickness of the hair. Too small and everything past
   * the outer strands saturates the last layer, which is a hard shadow again;
   * too large and all three layers fall inside the first strand, leaving the
   * interior unshadowed.
   */
  get domLayerDistance() {
    return this._domLayerDistance;
  }
  set domLayerDistance(val) {
    val = Math.max(0.0001, Number(val) || 0);
    if (val !== this._domLayerDistance) {
      this._domLayerDistance = val;
      const dom = this.asDOM();
      if (dom) {
        dom.layerDistance = this._domLayerDistance;
      }
    }
  }
  /**
   * How strongly accumulated hair coverage attenuates light. Only meaningful when
   * the shadow mode is `dom`.
   *
   * @remarks
   * Raise it to darken the interior of a groom without moving the layers.
   */
  get domDensity() {
    return this._domDensity;
  }
  set domDensity(val) {
    val = Math.max(0, Number(val) || 0);
    if (val !== this._domDensity) {
      this._domDensity = val;
      const dom = this.asDOM();
      if (dom) {
        dom.density = this._domDensity;
      }
    }
  }
  /**
   * Width of the deep opacity map's sampling kernel in texels: 1, 3, 5 or 7. Only
   * meaningful when the shadow mode is `dom`.
   *
   * @remarks
   * The technique's own gradation runs along the light rather than across the
   * map, so without a kernel the silhouette of a groom is as hard an edge as an
   * unfiltered shadow map gives. This is what softens it, at one layer lookup per
   * tap. Defaults to 5.
   */
  get domFilterSize() {
    return this._domFilterSize;
  }
  set domFilterSize(val) {
    val = val !== 1 && val !== 3 && val !== 5 && val !== 7 ? 5 : val;
    if (val !== this._domFilterSize) {
      this._domFilterSize = val;
      const dom = this.asDOM();
      if (dom) {
        dom.filterSize = this._domFilterSize;
      }
    }
  }
  /** Blocker search sample count for PCSS shadow */
  get pcssBlockerSampleCount() {
    return this._pcssBlockerSampleCount;
  }
  set pcssBlockerSampleCount(val) {
    val = Math.min(Math.max(1, Number(val) >> 0), 64);
    if (val !== this._pcssBlockerSampleCount) {
      this._pcssBlockerSampleCount = val;
      const pcss = this.asPCSS();
      if (pcss) {
        pcss.blockerSampleCount = this._pcssBlockerSampleCount;
      }
    }
  }
  /** Filter sample count for PCSS shadow */
  get pcssFilterSampleCount() {
    return this._pcssFilterSampleCount;
  }
  set pcssFilterSampleCount(val) {
    val = Math.min(Math.max(1, Number(val) >> 0), 64);
    if (val !== this._pcssFilterSampleCount) {
      this._pcssFilterSampleCount = val;
      const pcss = this.asPCSS();
      if (pcss) {
        pcss.filterSampleCount = this._pcssFilterSampleCount;
      }
    }
  }
  /** Maximum PCSS filter radius, measured in shadow-map texels */
  get pcssMaxFilterRadius() {
    return this._pcssMaxFilterRadius;
  }
  set pcssMaxFilterRadius(val) {
    val = Math.max(1, Number(val) || 1);
    if (val !== this._pcssMaxFilterRadius) {
      this._pcssMaxFilterRadius = val;
      const pcss = this.asPCSS();
      if (pcss) {
        pcss.maxFilterRadius = this._pcssMaxFilterRadius;
      }
    }
  }
  /** If true, rotates PCSS sampling pattern over frames for TAA accumulation */
  get pcssTemporalJitter() {
    return this._pcssTemporalJitter;
  }
  set pcssTemporalJitter(val) {
    val = !!val;
    if (val !== this._pcssTemporalJitter) {
      this._pcssTemporalJitter = val;
      const pcss = this.asPCSS();
      if (pcss) {
        pcss.temporalJitter = this._pcssTemporalJitter;
      }
    }
  }
  /** Kernel size of VSM */
  get vsmBlurKernelSize() {
    return this._vsmBlurKernelSize;
  }
  set vsmBlurKernelSize(val) {
    val = Math.max(3, Number(val) >> 0) | 1;
    if (val !== this._vsmBlurKernelSize) {
      this._vsmBlurKernelSize = val;
      const vsm = this.asVSM();
      if (vsm) {
        vsm.kernelSize = this._vsmBlurKernelSize;
      }
    }
  }
  /** Blur radius for VSM */
  get vsmBlurRadius() {
    return this._vsmBlurRadius;
  }
  set vsmBlurRadius(val) {
    val = Math.max(0, Number(val) || 0);
    if (val !== this._vsmBlurRadius) {
      this._vsmBlurRadius = val;
      const vsm = this.asVSM();
      if (vsm) {
        vsm.blurSize = this._vsmBlurRadius;
      }
    }
  }
  /** Darkness for VSM */
  get vsmDarkness() {
    return this._vsmDarkness;
  }
  set vsmDarkness(val) {
    val = Math.min(0.999, Math.max(0, Number(val) || 0));
    if (val !== this._vsmDarkness) {
      this._vsmDarkness = val;
      this.asVSM()?.setDepthScale(this._vsmDarkness);
    }
  }
  /** Whether to enable ESM blur */
  get esmBlur() {
    return this._esmBlur;
  }
  set esmBlur(val) {
    if (!!val !== this.esmBlur) {
      this._esmBlur = !!val;
      const esm = this.asESM();
      if (esm) {
        esm.blur = this._esmBlur;
      }
    }
  }
  /** Whether to enable log space ESM blur */
  get esmLogSpace() {
    return this._esmLogSpace;
  }
  set esmLogSpace(val) {
    if (!!val !== this.esmLogSpace) {
      this._esmLogSpace = !!val;
      const esm = this.asESM();
      if (esm) {
        esm.logSpace = this._esmLogSpace;
      }
    }
  }
  /** Kernel size for ESM */
  get esmBlurKernelSize() {
    return this._esmBlurKernelSize;
  }
  set esmBlurKernelSize(val) {
    val = Math.max(3, Number(val) >> 0) | 1;
    if (val !== this._esmBlurKernelSize) {
      this._esmBlurKernelSize = val;
      const esm = this.asESM();
      if (esm) {
        esm.kernelSize = this._esmBlurKernelSize;
      }
    }
  }
  /** Blur radius for ESM */
  get esmBlurRadius() {
    return this._esmBlurRadius;
  }
  set esmBlurRadius(val) {
    val = Math.max(0, Number(val) || 0);
    if (val !== this._esmBlurRadius) {
      this._esmBlurRadius = val;
      const esm = this.asESM();
      if (esm) {
        esm.blurSize = this._esmBlurRadius;
      }
    }
  }
  /** Depth scale for ESM */
  get esmDepthScale() {
    return this._esmDepthScale;
  }
  set esmDepthScale(val) {
    val = Math.max(0, Number(val) || 0);
    if (val !== this._esmDepthScale) {
      this._esmDepthScale = val;
      this.asESM()?.setDepthScale(this._esmDepthScale);
    }
  }
  /** @internal */
  computeShadow(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    shadowVertex: PBShaderExp,
    NdotL: PBShaderExp
  ) {
    return this._impl!.computeShadow(shadowMapParams, scope, shadowVertex, NdotL);
  }
  /** @internal */
  computeShadowCSM(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    shadowVertex: PBShaderExp,
    NdotL: PBShaderExp,
    split: PBShaderExp
  ) {
    return this._impl!.computeShadowCSM(shadowMapParams, scope, shadowVertex, NdotL, split);
  }
  /** @internal */
  static releaseTemporalResources(ctx: DrawContext) {
    if (ctx.shadowMapInfo) {
      for (const k of ctx.shadowMapInfo.keys()) {
        const shadowMapParams = ctx.shadowMapInfo.get(k)!;
        //ctx.device.pool.releaseFrameBuffer(shadowMapParams.shadowMapFramebuffer);
        shadowMapParams.lightType = LIGHT_TYPE_NONE;
        shadowMapParams.depthClampEnabled = false;
        shadowMapParams.shaderHash = '';
        shadowMapParams.numShadowCascades = 1;
        shadowMapParams.shadowMapFramebuffer = null;
        shadowMapParams.impl = null;
        shadowMapParams.shadowMap = null;
        shadowMapParams.shadowMapSampler = null;
        shadowMapParams.implData = null;
        this._shadowMapParams.push(shadowMapParams);
      }
      ctx.shadowMapInfo = null;
    }
  }
  /** @internal */
  protected isTextureInvalid(
    texture: Texture2D | TextureCube | Texture2DArray,
    target: TextureType,
    format: TextureFormat,
    width: number,
    height: number
  ) {
    return (
      texture &&
      (texture.target !== target ||
        texture.format !== format ||
        texture.width !== width ||
        texture.height !== height ||
        texture.depth !== this.numShadowCascades)
    );
  }
  /** @internal */
  protected createTexture(
    target: TextureType,
    format: TextureFormat,
    width: number,
    height: number,
    depth: number
  ) {
    const device = getDevice();
    const options: TextureCreationOptions = {
      mipmapping: false
    };
    switch (target) {
      case '2d':
        return device.createTexture2D(format, width, height, options)!;
      case 'cube':
        return device.createCubeTexture(format, width, options)!;
      case '2darray':
        return device.createTexture2DArray(format, width, height, depth, options)!;
      default:
        throw new Error(`Invalid target ${target}`);
    }
  }
  /** @internal */
  static fetchTemporalFramebuffer(
    autoRelease: boolean,
    lightType: number,
    numCascades: number,
    width: number,
    height: number,
    colorFormat: TextureFormat,
    depthFormat: TextureFormat,
    mipmapping?: boolean
  ) {
    const device = getDevice();
    const useTextureArray = numCascades > 1;
    const colorAttachments = colorFormat
      ? useTextureArray
        ? [
            device.pool.fetchTemporalTexture2DArray(
              false,
              colorFormat,
              width,
              height,
              numCascades,
              mipmapping
            )
          ]
        : lightType === LIGHT_TYPE_POINT
          ? [device.pool.fetchTemporalTextureCube(false, colorFormat, width, mipmapping)]
          : [device.pool.fetchTemporalTexture2D(false, colorFormat, width, height, mipmapping)]
      : null;
    const depthAttachment = depthFormat
      ? useTextureArray
        ? device.pool.fetchTemporalTexture2DArray(false, depthFormat, width, height, numCascades, false)
        : lightType === LIGHT_TYPE_POINT
          ? device.pool.fetchTemporalTextureCube(false, depthFormat, width, false)
          : device.pool.fetchTemporalTexture2D(false, depthFormat, width, height, false)
      : null;
    const fb = device.pool.createTemporalFramebuffer(autoRelease, colorAttachments!, depthAttachment);
    if (colorAttachments) {
      device.pool.releaseTexture(colorAttachments[0]);
    }
    if (depthAttachment) {
      device.pool.releaseTexture(depthAttachment);
    }
    return fb;
  }
  /** @internal */
  protected updateResources(shadowMapParams: ShadowMapParams, framebuffer?: Nullable<FrameBuffer>) {
    const colorFormat = shadowMapParams.impl!.getShadowMapColorFormat(shadowMapParams);
    const depthFormat = shadowMapParams.impl!.getShadowMapDepthFormat(shadowMapParams);
    const numCascades = shadowMapParams.numShadowCascades;
    const shadowMapWidth = this._config.shadowMapSize;
    const shadowMapHeight = this._config.shadowMapSize;
    // A light caching its cascades renders into the shadow map kept with the cache
    shadowMapParams.shadowMapFramebuffer =
      framebuffer ??
      ShadowMapper.fetchTemporalFramebuffer(
        true,
        shadowMapParams.lightType,
        numCascades,
        shadowMapWidth,
        shadowMapHeight,
        colorFormat!,
        depthFormat
      );
    shadowMapParams.impl = this._impl;
    this._impl!.updateResources(shadowMapParams);
  }
  /**
   * Default shadow camera near plane for a light, in world units.
   *
   * @internal
   */
  static getDefaultNearClip(light: PunctualLight) {
    return light.isPointLight() || light.isRectLight() ? 0.1 : 1;
  }
  /**
   * Default depth bias of a light: in shadow map texels for a directional light, as a fraction of
   * the depth range for the others, see {@link ShadowMapper.depthBias}
   * @internal
   */
  static getDefaultDepthBias(light: PunctualLight) {
    return light.isDirectionLight() ? 2.5 : 0.003;
  }
  /**
   * The projection a light's shadow map is rendered with, which is not always the light's own type.
   *
   * @internal
   */
  static getShadowProjectionType(light: PunctualLight) {
    return light.isRectLight() ? LIGHT_TYPE_POINT : light.lightType;
  }
  /** @internal */
  protected createLightCameraPoint(lightCamera: Camera) {
    //lightCamera.reparent(this._light);
    lightCamera.parent = lightCamera.scene!.rootNode;
    lightCamera.position.setXYZ(0, 0, 0);
    lightCamera.rotation.identity();
    lightCamera.scale.setXYZ(1, 1, 1);
    lightCamera.setPerspective(
      Math.PI / 2,
      1,
      this._config.nearClip!,
      Math.min(this._shadowDistance, this._light.positionAndRange.w)
    );
    lightCamera.position.set(this._light.positionAndRange.xyz());
  }
  /** @internal */
  protected createLightCameraSpot(lightCamera: Camera) {
    this._light.worldMatrix.decompose(null, lightCamera.rotation, lightCamera.position);
    lightCamera.parent = this._light.scene?.rootNode ?? null;
    lightCamera.scale.setXYZ(1, 1, 1);
    const spot = this._light as SpotLight;
    // The shadow frustum must match the lit cone. Physical mode defines it by the outer cone
    // half-angle; legacy stores the cosine of its own cutoff angle.
    const fov =
      spot.scene?.lightingMode === 'physical' ? 2 * spot.outerConeAngle : 2 * Math.acos(spot.cutoff);
    lightCamera.setPerspective(
      fov,
      1,
      this._config.nearClip,
      Math.min(this._shadowDistance, spot.positionAndRange.w)
    );
  }
  /** @internal */
  protected createLightCameraDirectional(
    sceneAABB: AABB,
    sceneCamera: Camera,
    lightCamera: Camera,
    cropMatrix?: Nullable<Matrix4x4>,
    border?: number,
    clampToRegion = true
  ) {
    const center = ShadowMapper._frustumCenter;
    const target = ShadowMapper._target;
    const up = ShadowMapper._up;
    const radius = this.computeCascadeBounds(sceneAABB, sceneCamera, border, clampToRegion, center);
    target.setXYZ(
      center.x + this._light.directionAndCutoff.x,
      center.y + this._light.directionAndCutoff.y,
      center.z + this._light.directionAndCutoff.z
    );
    up.setXYZ(0, 1, 0);
    lightCamera.lookAt(center, target, up);
    lightCamera.position.set(center);
    lightCamera.setOrtho(
      -radius,
      radius,
      -radius,
      radius,
      -radius,
      Math.max(Vector3.distance(center, sceneCamera.getWorldPosition()), sceneCamera.getFarPlane())
    );
    center.setXYZ(0, 0, 0);
    lightCamera.viewProjectionMatrix.transformPointP(center, center);
    if (cropMatrix) {
      const tx = center.x * this.shadowMapSize * 0.5;
      const ty = center.y * this.shadowMapSize * 0.5;
      const rx = Math.round(tx);
      const ry = Math.round(ty);
      center.setXYZ(((rx - tx) * 2) / this.shadowMapSize, ((ry - ty) * 2) / this.shadowMapSize, 0);
      cropMatrix.translation(center);
    }
  }
  /**
   * The sphere the shadow map of a view must cover: its center is written to `center`, its radius
   * returned, widened for a border of texels kept around it
   * @internal
   */
  private computeCascadeBounds(
    sceneAABB: Nullable<AABB>,
    sceneCamera: Camera,
    border: Nullable<number> | undefined,
    clampToRegion: boolean,
    center: Vector3
  ) {
    let frustum = sceneCamera.frustumViewSpace;
    if (this._shadowDistance < sceneCamera.getFarPlane()) {
      tmpMatrix.set(sceneCamera.getProjectionMatrix());
      tmpMatrix.setNearFar(tmpMatrix.getNearPlane(), this._shadowDistance);
      tmpFrustum.initWithMatrix(tmpMatrix);
      frustum = tmpFrustum;
    }
    const borderSize = Number.isFinite(border ?? 0) ? Math.max(0, border ?? 0) : 0;
    const clampedBorderSize = Math.min(borderSize, (this.shadowMapSize - 1) * 0.5);
    const paddingScale = this.shadowMapSize / (this.shadowMapSize - 2 * clampedBorderSize);
    const frustumMin = ShadowMapper._frustumMin;
    const frustumMax = ShadowMapper._frustumMax;
    frustumMin.setXYZ(Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE);
    frustumMax.setXYZ(-Number.MAX_VALUE, -Number.MAX_VALUE, -Number.MAX_VALUE);
    frustum.corners.forEach((p) => {
      frustumMin.inplaceMin(p);
      frustumMax.inplaceMax(p);
    });
    let radius = Vector3.distance(frustumMin, frustumMax) * 0.5 * paddingScale;
    Vector3.add(frustumMin, frustumMax, center).scaleBy(0.5);
    // How far the center is from the camera, as the projection alone sets it
    ShadowMapper._boundsViewDistance = center.magnitude;
    ShadowMapper._boundsClamped = false;
    sceneCamera.thisToWorld(center, center);
    if (!clampToRegion || !sceneAABB) {
      return radius;
    }
    // Clamp to the scene bounds, but only to the part of them that is within
    // the shadow distance of the camera. Clipping first is what makes the two
    // settings compose. The clamp replaces the centre as well as the radius, so
    // without the clip a region is taken whole or not at all: one caster
    // wandering off drags the region - and with it the shadow map - after it,
    // however short the shadow distance is, until the region finally outgrows
    // the frustum and the clamp stops applying altogether. Clipped, a caster
    // beyond the shadow distance simply stops counting, which is what the
    // shadow distance means.
    //
    // The clip volume is a box about the camera's position, not about the
    // frustum, so the clipped extents - and the radius taken from them - do not
    // depend on where the camera is looking. That is deliberate: a radius that
    // changed with the view direction would make the shadow edges crawl as the
    // camera turned.
    const clipDistance = Math.min(this._shadowDistance, sceneCamera.getFarPlane());
    const cameraPos = sceneCamera.getWorldPosition(ShadowMapper._cameraPos);
    const clipMin = ShadowMapper._clipMin;
    const clipMax = ShadowMapper._clipMax;
    clipMin.setXYZ(
      Math.max(sceneAABB.minPoint.x, cameraPos.x - clipDistance),
      Math.max(sceneAABB.minPoint.y, cameraPos.y - clipDistance),
      Math.max(sceneAABB.minPoint.z, cameraPos.z - clipDistance)
    );
    clipMax.setXYZ(
      Math.min(sceneAABB.maxPoint.x, cameraPos.x + clipDistance),
      Math.min(sceneAABB.maxPoint.y, cameraPos.y + clipDistance),
      Math.min(sceneAABB.maxPoint.z, cameraPos.z + clipDistance)
    );
    // An empty intersection means nothing within the shadow distance casts a
    // shadow. There is no tighter volume to move to, so the frustum stands.
    if (clipMax.x >= clipMin.x && clipMax.y >= clipMin.y && clipMax.z >= clipMin.z) {
      const sceneRadius = Vector3.distance(clipMin, clipMax) * 0.5 * paddingScale;
      if (sceneRadius < radius) {
        radius = sceneRadius;
        Vector3.add(clipMin, clipMax, center).scaleBy(0.5);
        ShadowMapper._boundsClamped = true;
      }
    }
    return radius;

    /*
    const minx = frustumMin.x;
    const maxx = frustumMax.x;
    const miny = frustumMin.y;
    const maxy = frustumMax.y;
    const minz = frustumMin.z;
    const maxz = frustumMax.z;
    const texelSizeW = (maxx - minx) / this.shadowMapSize;
    const texelSizeH = (maxy - miny) / this.shadowMapSize;
    const cx = Math.floor((minx + maxx) / 2 / texelSizeW) * texelSizeW;
    const cy = Math.floor((miny + maxy) / 2 / texelSizeH) * texelSizeH;
    const cz = (minz + maxz) / 2;
    const hx = Math.floor(((maxx - minx) * (expand + 0.5)) / texelSizeW) * texelSizeW;
    const hy = Math.floor(((maxy - miny) * (expand + 0.5)) / texelSizeH) * texelSizeH;
    lightCamera.position.setXYZ(cx, cy, cz);
    lightCamera.setOrtho(
      -hx,
      hx,
      -hy,
      hy,
      sceneMax.z - maxz,
      sceneMax.z - minz + 1
    );
    if (cropMatrix) {
      // compute crop matrix
      let clipMaxX = 0,
        clipMaxY = 0;
      let clipMinX = Number.MAX_VALUE,
        clipMinY = Number.MAX_VALUE;
      frustum.corners.forEach((p) => {
        const clipPos = lightCamera.viewProjectionMatrix.transformPoint(p);
        clipPos.x = Math.min(1, Math.max(-1, clipPos.x / clipPos.w));
        clipPos.y = Math.min(1, Math.max(-1, clipPos.y / clipPos.w));
        if (clipPos.x > clipMaxX) {
          clipMaxX = clipPos.x;
        }
        if (clipPos.x < clipMinX) {
          clipMinX = clipPos.x;
        }
        if (clipPos.y > clipMaxY) {
          clipMaxY = clipPos.y;
        }
        if (clipPos.y < clipMinY) {
          clipMinY = clipPos.y;
        }
      });
      const clipW = clipMaxX - clipMinX;
      const clipH = clipMaxY - clipMinY;
      clipMinX -= expand * clipW;
      clipMinY -= expand * clipH;
      clipMaxX += expand * clipW;
      clipMaxY += expand * clipH;
      const scaleX = 2 / (clipMaxX - clipMinX);
      const scaleY = 2 / (clipMaxY - clipMinY);
      const offsetX = -0.5 * (clipMaxX + clipMinX) * scaleX;
      const offsetY = -0.5 * (clipMaxY + clipMinY) * scaleY;
      cropMatrix.identity();
      cropMatrix.m00 = scaleX;
      cropMatrix.m11 = scaleY;
      cropMatrix.m03 = offsetX;
      cropMatrix.m13 = offsetY;
    }
    */
  }
  /**
   * Sets up the cameras a cached cascade is drawn and culled with.
   *
   * @remarks
   * The window is a square of the light's view on a grid of texels fixed in the world, moving by
   * whole steps of texels so that what stays in it keeps its texels, and sized for the cascade's
   * bounds wherever in a step they are. Depth is measured from a plane fixed across the light, kept
   * while the bounds stay within a guard band of it, so a move leaves the depths held as they are.
   * The light's axes are made from its direction alone, not from where the window is, so they are
   * the same to the bit from frame to frame.
   *
   * The bounds are clamped to the shadow region as they are without the cache. Where the clamped
   * bounds change from frame to frame, as when the region follows moving casters or the camera is
   * near the edge of the region, the cascade is drawn whole each frame.
   *
   * @internal
   */
  private setupCachedCascade(
    shadowRegion: AABB,
    sceneCamera: Camera,
    cascade: CachedCascade,
    size: number,
    depth16: boolean,
    border: number,
    renderCamera: Camera,
    cullCamera: Camera,
    view: CachedCascadeView
  ) {
    const center = ShadowMapper._frustumCenter;
    let radius = this.computeCascadeBounds(shadowRegion, sceneCamera, border, true, center);
    const guardRadii = depth16 ? CACHED_DEPTH_GUARD_RADII_16 : CACHED_DEPTH_GUARD_RADII;
    let halfExtent = (radius * size) / (size - CACHED_WINDOW_SNAP_TEXELS);
    // How far the center is from the camera, as far as the uncached far plane reaches: a center
    // clamped to the region lies within the box about the camera the region was clipped to, so its
    // distance is bounded by the box's half diagonal, which unlike the distance itself does not
    // change as the camera moves
    const viewDistance = ShadowMapper._boundsClamped
      ? Math.sqrt(3) * Math.min(this._shadowDistance, sceneCamera.getFarPlane())
      : ShadowMapper._boundsViewDistance;
    // The uncached depth range, from the bounds' radius toward the light to the cascade's far
    // plane away from it, widened by the guard band either way
    let near = -radius * (1 + guardRadii);
    let far = Math.max(viewDistance, sceneCamera.getFarPlane()) + radius * guardRadii;
    const dir = this._light.directionAndCutoff;
    const kept =
      cascade.valid &&
      cascade.direction.x === dir.x &&
      cascade.direction.y === dir.y &&
      cascade.direction.z === dir.z &&
      nearlyEqual(cascade.radius, radius) &&
      nearlyEqual(cascade.halfExtent, halfExtent) &&
      nearlyEqual(cascade.near, near) &&
      nearlyEqual(cascade.far, far);
    if (kept) {
      radius = cascade.radius;
      halfExtent = cascade.halfExtent;
      near = cascade.near;
      far = cascade.far;
    }
    const origin = ShadowMapper._cameraPos.setXYZ(0, 0, 0);
    const target = ShadowMapper._target.setXYZ(dir.x, dir.y, dir.z);
    const up = ShadowMapper._up.setXYZ(0, 1, 0);
    renderCamera.lookAt(origin, target, up);
    const m = renderCamera.worldMatrix;
    const ax = ShadowMapper._axisX.setXYZ(m[0], m[1], m[2]);
    const ay = ShadowMapper._axisY.setXYZ(m[4], m[5], m[6]);
    // Toward the light
    const az = ShadowMapper._axisZ.setXYZ(m[8], m[9], m[10]);
    const lx = center.x * ax.x + center.y * ax.y + center.z * ax.z;
    const ly = center.x * ay.x + center.y * ay.y + center.z * ay.z;
    const lz = center.x * az.x + center.y * az.y + center.z * az.z;
    const texel = (2 * halfExtent) / size;
    const snap = CACHED_WINDOW_SNAP_TEXELS;
    const cx = Math.round(lx / texel / snap) * snap;
    const cy = Math.round(ly / texel / snap) * snap;
    let anchorZ = cascade.anchorZ;
    let redraw = !kept;
    let redrawReason: Nullable<ShadowCacheRebuildReason> = kept ? null : cascade.valid ? 'projection' : 'new';
    const guard = radius * guardRadii;
    if (redraw || Math.abs(lz - anchorZ) > CACHED_DEPTH_GUARD_USE * guard) {
      anchorZ = lz;
      redrawReason ??= 'depth';
      redraw = true;
    }
    const px = cx * texel;
    const py = cy * texel;
    renderCamera.position.setXYZ(
      ax.x * px + ay.x * py + az.x * anchorZ,
      ax.y * px + ay.y * py + az.y * anchorZ,
      ax.z * px + ay.z * py + az.z * anchorZ
    );
    renderCamera.setOrtho(-halfExtent, halfExtent, -halfExtent, halfExtent, near, far);
    cullCamera.lookAt(origin, target, up);
    cullCamera.position.set(renderCamera.position);
    cullCamera.setOrtho(-halfExtent, halfExtent, -halfExtent, halfExtent, near, far);
    view.windowX = cx - size / 2;
    view.windowY = cy - size / 2;
    view.redraw = redraw;
    view.redrawReason = redrawReason;
    view.halfExtent = halfExtent;
    view.radius = radius;
    view.near = near;
    view.far = far;
    view.anchorZ = anchorZ;
  }
  /**
   * Sets up a camera culling what any cached cascade of the frame may draw. The cascades look along
   * the same light space axes and cull at their sides only, so the bounds of their windows hold
   * them all; the depth range is left wide, as it does not cull.
   * @internal
   */
  private setupCachedCascadesCullCamera(
    shadowRegion: AABB,
    cascadeCamera: Camera,
    cache: CascadedShadowCache,
    border: number,
    numCascades: number,
    setupCascadeSlice: (split: number) => number,
    renderCamera: Camera,
    cullCamera: Camera,
    camera: Camera
  ) {
    const view = ShadowMapper._unionView;
    const size = cache.size;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let depth = 0;
    for (let split = 0; split < numCascades; split++) {
      setupCascadeSlice(split);
      this.setupCachedCascade(
        shadowRegion,
        cascadeCamera,
        cache.cascades[split],
        size,
        cache.format === 'd16',
        border,
        renderCamera,
        cullCamera,
        view
      );
      const texel = (2 * view.halfExtent) / size;
      minX = Math.min(minX, view.windowX * texel);
      minY = Math.min(minY, view.windowY * texel);
      maxX = Math.max(maxX, (view.windowX + size) * texel);
      maxY = Math.max(maxY, (view.windowY + size) * texel);
      depth = Math.max(depth, Math.abs(view.anchorZ) + Math.abs(view.near) + Math.abs(view.far));
    }
    const dir = this._light.directionAndCutoff;
    camera.lookAt(
      ShadowMapper._cameraPos.setXYZ(0, 0, 0),
      ShadowMapper._target.setXYZ(dir.x, dir.y, dir.z),
      ShadowMapper._up.setXYZ(0, 1, 0)
    );
    // The axes the cascades were set up along
    const ax = ShadowMapper._axisX;
    const ay = ShadowMapper._axisY;
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    camera.position.setXYZ(ax.x * cx + ay.x * cy, ax.y * cx + ay.y * cy, ax.z * cx + ay.z * cy);
    const hx = (maxX - minX) * 0.5;
    const hy = (maxY - minY) * 0.5;
    camera.setOrtho(-hx, hx, -hy, hy, -depth, depth);
    camera.clipMask = AABB.ClipLeft | AABB.ClipRight | AABB.ClipBottom | AABB.ClipTop;
  }
  /**
   * Sets up a camera culling what draws into a rectangle of texels of a cached cascade's window,
   * [minX, minY, maxX, maxY) counted from its lower left corner
   * @internal
   */
  private setupCascadeRectCullCamera(
    renderCamera: Camera,
    view: CachedCascadeView,
    size: number,
    rect: ArrayLike<number>,
    cullCamera: Camera
  ) {
    const texel = (2 * view.halfExtent) / size;
    const h = view.halfExtent;
    cullCamera.lookAt(
      ShadowMapper._cameraPos.setXYZ(0, 0, 0),
      ShadowMapper._target.setXYZ(
        this._light.directionAndCutoff.x,
        this._light.directionAndCutoff.y,
        this._light.directionAndCutoff.z
      ),
      ShadowMapper._up.setXYZ(0, 1, 0)
    );
    cullCamera.position.set(renderCamera.position);
    cullCamera.setOrtho(
      -h + rect[0] * texel,
      -h + rect[2] * texel,
      -h + rect[1] * texel,
      -h + rect[3] * texel,
      view.near,
      view.far
    );
  }
  /** {@inheritDoc Disposable.onDispose} */
  protected onDispose(): void {
    this._casterBindings.dispose(this._shadowRegion);
    this._shadowRegion.dispose();
    this.releaseCaches();
  }
  /** @internal */
  private releaseCaches() {
    for (const cache of this._caches.values()) {
      cache.dispose();
    }
    this._caches.clear();
  }
  /**
   * How the cascades of the light have been drawn for a camera while caching, see
   * {@link ShadowMapper.shadowCaching}.
   *
   * @remarks
   * The counts start when the cache for the camera is made: when caching is turned on, after the
   * shadow map size, cascade count or depth format changes, and after the camera has gone
   * unrendered for a while.
   *
   * @param camera - Camera the light was rendered for
   * @returns One entry per cascade, or null if the light keeps no cache for the camera: caching is
   *   off, does not apply to the light's settings, or did not fit the memory set aside for caches
   */
  getCacheStats(camera: Camera): Nullable<ShadowCacheCascadeStats[]> {
    const cache = this.getCascadedCache(camera);
    if (!cache) {
      return null;
    }
    return cache.cascades.map((cascade) => ({
      mode: cascade.drawnMode,
      rebuildReason: cascade.drawnReason,
      lastFrame: cascade.drawnFrame,
      frames: { ...cascade.frames },
      rebuilds: { ...cascade.rebuilds }
    }));
  }
  /**
   * The cache of the light for a camera, for debug views
   * @internal
   */
  getCascadedCache(camera: Camera): Nullable<CascadedShadowCache> {
    const cache = this._caches.get(camera);
    // Released to make room for another light's
    return cache && !cache.disposed ? cache : null;
  }
  /**
   * The cache of a camera's cascades, null when the light does not cache them or the caches are
   * out of budget. Releases the caches of cameras gone or unused for a while.
   * @internal
   */
  private fetchCascadeCache(camera: Camera, shadowMapParams: ShadowMapParams) {
    const now = getDevice().frameInfo.elapsedOverall;
    const impl = this._impl!;
    const applies =
      this._shadowCaching &&
      shadowMapParams.lightType === LIGHT_TYPE_DIRECTIONAL &&
      impl.getGeometryPassCount(shadowMapParams) <= 1 &&
      !impl.getShadowMapColorFormat(shadowMapParams) &&
      getDevice().getDeviceCaps().shaderCaps.supportFragmentDepth;
    const current = applies ? this._caches.get(camera) : null;
    if (current) {
      // Used again, so kept however long the camera went unrendered
      current.lastUsed = now;
    }
    // Those of every light, this one's included
    CascadedShadowCache.releaseExpired(now);
    for (const [cam, cache] of this._caches) {
      if (cache.disposed || cam.disposed) {
        cache.dispose();
        this._caches.delete(cam);
      }
    }
    if (!applies) {
      return null;
    }
    const size = this._config.shadowMapSize;
    const format = impl.getShadowMapDepthFormat(shadowMapParams);
    let cache = this._caches.get(camera) ?? null;
    if (cache && !cache.matches(size, shadowMapParams.numShadowCascades, format)) {
      cache.dispose();
      this._caches.delete(camera);
      cache = null;
    }
    if (!cache) {
      cache = CascadedShadowCache.create(size, shadowMapParams.numShadowCascades, format, now);
      if (!cache) {
        return null;
      }
      this._caches.set(camera, cache);
    }
    cache.lastUsed = now;
    return cache;
  }
  /** @internal */
  private static fetchShadowMapParams() {
    if (this._shadowMapParams.length > 0) {
      const params = this._shadowMapParams.pop()!;
      // Pooled objects retain last frame's ordinal; clear it so it is only set
      // again by ShadowMaskRenderer for lights actually written to the mask.
      params.maskOrdinal = undefined;
      params.cubeFace = undefined;
      params.depthRange = undefined;
      params.depth16 = false;
      return params;
    } else {
      return {
        lightType: LIGHT_TYPE_NONE,
        depthClampEnabled: false,
        shaderHash: '',
        cameraParams: new Vector4(),
        cascadeDistances: new Vector4(),
        depthBiasScales: new Vector4(),
        normalBiasScales: new Vector4(),
        cascadeTransitions: new Vector4(),
        depthBiasValues: [new Vector4(), new Vector4(), new Vector4(), new Vector4()],
        numShadowCascades: 1,
        partialRegions: new Float32Array(4 * 4),
        shadowMatrices: new Float32Array(16 * 4),
        shadowMap: null,
        shadowMapSampler: null,
        shadowMapFramebuffer: null,
        impl: null,
        implData: null
      };
    }
  }
  /** @internal */
  private static fetchCameraForScene(scene: Scene) {
    const cameras = this._lightCameras.get(scene);
    if (!cameras || cameras.length === 0) {
      const camera = new Camera(scene);
      retainObject(camera);
      return camera;
    } else {
      const camera = cameras.pop()!;
      camera.parent = scene.rootNode;
      camera.position.setXYZ(0, 0, 0);
      camera.rotation.identity();
      camera.scale.setXYZ(1, 1, 1);
      camera.clipMask = 0;
      return camera;
    }
  }
  /** @internal */
  private static releaseCamera(camera: Camera) {
    let cameras = this._lightCameras.get(camera.scene!);
    if (!cameras) {
      cameras = [];
      this._lightCameras.set(camera.scene!, cameras);
    }
    camera.remove();
    cameras.push(camera);
  }
  /**
   * View distances bounding the cascades a directional light's shadow map will be rendered with
   * for a camera, the same ones render() computes: cascade i covers [result[i], result[i + 1]].
   * A shadow map without cascades has one, up to the shadow distance.
   * @internal
   */
  getCascadeDistances(camera: Camera): number[] {
    const numCascades =
      this._light.isDirectionLight() && this._impl!.supportsCascades() ? (this._config.numCascades ?? 1) : 1;
    const near = camera.getNearPlane();
    const far = Math.min(this._shadowDistance, camera.getFarPlane());
    return numCascades > 1
      ? this.calcSplitDistances(near, far, numCascades).slice(0, numCascades + 1)
      : [near, far];
  }
  /** @internal */
  calcSplitDistances(nearPlane: number, farPlane: number, numCascades: number) {
    const result: number[] = [0, 0, 0, 0, 0];
    for (let i = 0; i <= numCascades; ++i) {
      const fIDM = i / numCascades;
      const fLog = nearPlane * Math.pow(farPlane / nearPlane, fIDM);
      const fUniform = nearPlane + (farPlane - nearPlane) * fIDM;
      result[i] = fLog * this._config.splitLambda + fUniform * (1 - this._config.splitLambda);
    }
    return result;
  }
  /** @internal */
  protected calcDepthBiasParams(
    camera: Camera,
    shadowMapSize: number,
    depthBias: number,
    normalBias: number,
    depthScale: number,
    result: Vector4
  ) {
    const sizeNear = Math.min(
      camera.getProjectionMatrix().getNearPlaneWidth(),
      camera.getProjectionMatrix().getNearPlaneHeight()
    );
    const sizeFar = Math.min(
      camera.getProjectionMatrix().getFarPlaneWidth(),
      camera.getProjectionMatrix().getFarPlaneHeight()
    );
    // World-space size of one shadow map texel at the near plane. Both bias
    // terms are expressed in multiples of it, so a tighter cascade automatically
    // gets a proportionally smaller offset.
    const texelWorldSize = sizeNear / shadowMapSize;
    result.setXYZW(
      this._light.isDirectionLight()
        ? // In texels: the depth that many texels make over the camera's depth range, which the
          // receivers' depths span from 0 to 1
          (depthBias * texelWorldSize) / Math.max(camera.getFarPlane() - camera.getNearPlane(), 1e-6)
        : depthBias * texelWorldSize * 2,
      // Normal offset distance in world units. Unlike a depth bias this moves
      // the receiver sideways out of the texel that produces grazing-angle
      // acne, which no amount of depth bias can fix (the required depth offset
      // diverges as NdotL approaches zero).
      normalBias * texelWorldSize,
      depthScale,
      sizeFar / sizeNear
    );
  }
  /** @internal */
  protected postRenderShadowMap(shadowMapParams: ShadowMapParams) {
    this._impl!.postRenderShadowMap(shadowMapParams);
  }
  /**
   * Draws a cascade from its cache.
   *
   * @remarks
   * - When the cached map no longer matches the projection, the window moved too far, or the
   *   regions changed in it cover too much of it, the cached casters are drawn into it whole and
   *   it is copied to the frame map.
   * - Otherwise the frame map gets the cached map back where it no longer holds it: all of it
   *   when the window moved, as the window's texels lie elsewhere in the cached map, which is
   *   addressed toroidally; else where the casters not cached were drawn last. The cached casters
   *   are then drawn into the frame map where the window uncovered texels and where cached
   *   casters changed, each a rectangle drawn alone, and copied from there to the cached map.
   *
   * The casters not cached are drawn over the frame map last.
   *
   * @internal
   */
  private renderCachedCascade(
    ctx: DrawContext,
    renderPass: ShadowMapPass,
    cache: CascadedShadowCache,
    tracker: ShadowCasterTracker,
    split: number,
    framebuffer: FrameBuffer,
    view: CachedCascadeView,
    renderCamera: Camera,
    cullCamera: Camera,
    rectCullCamera: Camera,
    drawCasters: (cullCamera: Camera) => void,
    collectMovableCasters: Nullable<() => SceneNode[]> = null
  ) {
    const device = getDevice();
    const cascade = cache.cascades[split];
    const size = cache.size;
    const viewProjection = renderCamera.viewProjectionMatrix;
    const isCached = (node: SceneNode) => tracker.isCached(node);
    const clearColor = renderPass.clearColor;
    const clearDepth = renderPass.clearDepth;
    const clearStencil = renderPass.clearStencil;
    const farDepth = clearDepth ?? DEPTH_CLEAR_VALUE;
    // Rectangles of the window, [minX, minY, maxX, maxY) from its lower left corner, the cached
    // casters are drawn into alone
    const rects: number[][] = [];
    // Rectangles of the window the casters not cached take this frame, likewise
    const drawnMovable: number[][] = [];
    const dx = view.windowX - cascade.windowX;
    const dy = view.windowY - cascade.windowY;
    let whole = view.redraw || !cascade.valid;
    let reason: Nullable<ShadowCacheRebuildReason> = whole ? (view.redrawReason ?? 'new') : null;
    if (!whole) {
      const keptX = size - Math.abs(dx);
      const keptY = size - Math.abs(dy);
      whole = keptX <= 0 || keptY <= 0 || keptX * keptY <= CACHED_KEEP_FRACTION * size * size;
      if (whole) {
        reason = 'move';
      }
    }
    if (!whole) {
      const changed = tracker.changedSince(cascade.serial, (box) => boxOverlapsCascade(box, viewProjection));
      if (!changed) {
        whole = true;
        reason = 'history';
      } else {
        // The columns the move uncovered, then the rows it uncovered beside them
        if (dx !== 0) {
          rects.push(dx > 0 ? [size - dx, 0, size, size] : [0, 0, -dx, size]);
        }
        if (dy !== 0) {
          const minX = dx < 0 ? -dx : 0;
          const maxX = dx > 0 ? size - dx : size;
          rects.push(dy > 0 ? [minX, size - dy, maxX, size] : [minX, 0, maxX, -dy]);
        }
        if (changed.length > 0) {
          const bound = [size, size, 0, 0];
          for (const box of changed) {
            extendCascadeTexels(box, viewProjection, size, bound);
          }
          if (bound[2] > bound[0] && bound[3] > bound[1]) {
            if ((bound[2] - bound[0]) * (bound[3] - bound[1]) > CACHED_KEEP_FRACTION * size * size) {
              whole = true;
              reason = 'changes';
            } else {
              rects.push(bound);
            }
          }
        }
      }
    }
    try {
      renderPass.casterFilter = isCached;
      renderPass.casterDrawn = (node) => tracker.markBaked(node);
      ctx.shadowCasterSet = 'static';
      ctx.shadowCasterCached = isCached;
      let flip: boolean;
      if (whole) {
        // Window and cached map line up again
        cascade.ringX = view.windowX;
        cascade.ringY = view.windowY;
        cache.framebuffer.setDepthAttachmentLayer(split);
        device.setFramebuffer(cache.framebuffer);
        device.setScissor(null);
        drawCasters(cullCamera);
        cascade.valid = true;
        cascade.direction.setXYZ(
          this._light.directionAndCutoff.x,
          this._light.directionAndCutoff.y,
          this._light.directionAndCutoff.z
        );
        cascade.halfExtent = view.halfExtent;
        cascade.radius = view.radius;
        cascade.near = view.near;
        cascade.far = view.far;
        cascade.anchorZ = view.anchorZ;
        device.setFramebuffer(framebuffer);
        device.setScissor(null);
        copyShadowDepth(cache.depth, split, 0, 0, size);
        flip = renderPass.isAutoFlip(ctx);
      } else {
        // Where column and row 0 of the window are kept in the cached map
        const offsetX = modulo(view.windowX - cascade.ringX, size);
        const offsetY = modulo(view.windowY - cascade.ringY, size);
        device.setFramebuffer(framebuffer);
        flip = renderPass.isAutoFlip(ctx);
        // The frame map holds the cached map but where casters not cached were drawn over it last,
        // unless the window moved
        if (dx !== 0 || dy !== 0 || !cascade.frameValid) {
          device.setScissor(null);
          copyShadowDepth(cache.depth, split, offsetX, offsetY, size);
        } else if (cascade.frameDirty) {
          const dirty = cascade.frameDirty;
          const rect = [
            Math.max(0, dirty[0] - view.windowX),
            Math.max(0, dirty[1] - view.windowY),
            Math.min(size, dirty[2] - view.windowX),
            Math.min(size, dirty[3] - view.windowY)
          ];
          if (rect[2] > rect[0] && rect[3] > rect[1]) {
            device.setScissor(cascadeTexelsToScissor(rect, size, flip));
            copyShadowDepth(cache.depth, split, offsetX, offsetY, size);
            drawnMovable.push(rect);
          }
        }
        if (rects.length > 0) {
          renderPass.clearColor = null;
          renderPass.clearDepth = null;
          renderPass.clearStencil = null;
          for (const rect of rects) {
            device.setFramebuffer(framebuffer);
            device.setScissor(cascadeTexelsToScissor(rect, size, flip));
            fillShadowDepth(cache.depth, farDepth);
            this.setupCascadeRectCullCamera(renderCamera, view, size, rect, rectCullCamera);
            drawCasters(rectCullCamera);
          }
          renderPass.clearColor = clearColor;
          renderPass.clearDepth = clearDepth;
          renderPass.clearStencil = clearStencil;
          // Back to the cached map, where the rectangles may wrap around its edges
          cache.framebuffer.setDepthAttachmentLayer(split);
          device.setFramebuffer(cache.framebuffer);
          const backX = modulo(-offsetX, size);
          const backY = modulo(-offsetY, size);
          for (const rect of rects) {
            forEachRingPiece(rect, offsetX, offsetY, size, (piece) => {
              device.setScissor(cascadeTexelsToScissor(piece, size, flip));
              copyShadowDepth(cache.frame, split, backX, backY, size);
            });
          }
          device.setFramebuffer(framebuffer);
        }
      }
      device.setScissor(null);
      cascade.serial = tracker.serial;
      cascade.windowX = view.windowX;
      cascade.windowY = view.windowY;
      // Valid again once the casters drawn over it are known
      cascade.frameValid = false;
      const light = this._light as DirectionalLight;
      const bound = [size, size, 0, 0];
      const coverAll = () => {
        bound[0] = 0;
        bound[1] = 0;
        bound[2] = size;
        bound[3] = size;
      };
      // Terrains pass both ways: their grass is never cached
      renderPass.casterFilter = (node) => node.isClipmapTerrain() || !tracker.isCached(node);
      // Found with this filter for all the cascades of the frame, when there are several
      renderPass.cullNodes = collectMovableCasters?.() ?? null;
      renderPass.casterDrawn = (node) => {
        // Where the frame map layer will no longer hold the cached map
        if (node.isClipmapTerrain()) {
          // Its blades and, when not cached, its tiles: taken as covering the whole map
          if (!tracker.isCached(node) || node.grassRenderer.castsShadowInto(light, split)) {
            coverAll();
          }
        } else {
          const box = node.getWorldBoundingVolume()?.toAABB();
          if (box) {
            extendCascadeTexels(box, viewProjection, size, bound);
          } else {
            coverAll();
          }
        }
      };
      ctx.shadowCasterSet = 'movable';
      ctx.shadowCasterCached = isCached;
      renderPass.clearColor = null;
      renderPass.clearDepth = null;
      renderPass.clearStencil = null;
      drawCasters(cullCamera);
      const drawnBound = bound[2] > bound[0] && bound[3] > bound[1];
      cascade.frameDirty = drawnBound
        ? [bound[0] + view.windowX, bound[1] + view.windowY, bound[2] + view.windowX, bound[3] + view.windowY]
        : null;
      cascade.frameValid = true;
      if (drawnBound) {
        drawnMovable.push(bound);
      }
      const mode: ShadowCacheDrawMode = whole
        ? 'rebuilt'
        : dx !== 0 || dy !== 0
          ? 'scrolled'
          : rects.length > 0
            ? 'updated'
            : 'kept';
      cascade.drawnFrame = device.frameInfo.frameCounter;
      cascade.drawnMode = mode;
      cascade.drawnReason = reason;
      cascade.drawnCached = whole ? [[0, 0, size, size]] : rects;
      cascade.drawnMovable = drawnMovable;
      cascade.frames[mode]++;
      if (reason) {
        cascade.rebuilds[reason]++;
      }
    } finally {
      renderPass.clearColor = clearColor;
      renderPass.clearDepth = clearDepth;
      renderPass.clearStencil = clearStencil;
      renderPass.casterFilter = null;
      renderPass.casterDrawn = null;
      renderPass.cullNodes = null;
      ctx.shadowCasterSet = null;
      ctx.shadowCasterCached = null;
    }
  }
  /** @internal */
  render(ctx: DrawContext, renderPass: ShadowMapPass) {
    if (!ctx.shadowMapInfo) {
      ctx.shadowMapInfo = new Map();
    }
    const shadowMapParams = ShadowMapper.fetchShadowMapParams();
    shadowMapParams.impl = this._impl;
    shadowMapParams.lightType = ShadowMapper.getShadowProjectionType(this.light);
    if (this._impl instanceof PCSS) {
      // A rect light's penumbra follows its size: the radius of the disc of
      // equal area, in world units. Refreshed every frame so resizing the
      // light is picked up without touching the shadow settings.
      this._impl.physicalLightRadius = this._light.isRectLight()
        ? Math.sqrt((this._light.width * this._light.height) / Math.PI)
        : 0;
    }
    shadowMapParams.numShadowCascades =
      shadowMapParams.lightType === LIGHT_TYPE_DIRECTIONAL && this._impl!.supportsCascades()
        ? (this._config.numCascades ?? 1)
        : 1;
    shadowMapParams.cascadeIndex = 0;
    shadowMapParams.depth16 = this._depth16;
    ctx.shadowMapInfo.set(this.light, shadowMapParams);
    const scene = ctx.scene;
    const camera = ctx.camera;
    renderPass.light = this._light;
    const cache = this.fetchCascadeCache(camera, shadowMapParams);
    const tracker = cache ? ShadowCasterTracker.get(scene) : null;
    tracker?.update();
    this.updateResources(shadowMapParams, cache?.frameFramebuffer);
    shadowMapParams.shaderHash = this.getShaderHash(shadowMapParams);
    renderPass.partialCasters.clear();
    const device = getDevice();
    const fb = shadowMapParams.shadowMapFramebuffer!;
    shadowMapParams.depthClampEnabled = false;
    // Set by the cascades, if any
    shadowMapParams.cascadeTransitions.setXYZW(0, 0, 0, 0);
    shadowMapParams.normalBiasScales.setXYZW(1, 1, 1, 1);
    renderPass.clearColor = this._impl!.getShadowMapClearColor(shadowMapParams);
    const depthScale = this._impl!.getDepthScale();
    const geometryPassCount = Math.max(1, this._impl!.getGeometryPassCount(shadowMapParams) >> 0);
    // Repeats the caster draw for implementations that need more than one look at
    // the geometry (deep opacity maps). Single-pass implementations - every one
    // but DOM - take the `pass === 0` path once and behave exactly as before.
    const renderGeometry = (renderCamera: Camera, cullCamera?: Camera) => {
      if (geometryPassCount === 1) {
        renderPass.render(ctx, renderCamera, cullCamera);
        return;
      }
      // Culling depends only on the camera, so the extra passes reuse the first
      // pass's queue rather than walking the scene graph again per pass.
      const renderQueue = renderPass.cullScene(ctx, cullCamera ?? renderCamera);
      try {
        for (let pass = 0; pass < geometryPassCount; pass++) {
          this._impl!.beginGeometryPass(shadowMapParams, pass);
          // The emitted caster shader differs between passes, and the shadow pass
          // keys its programs on this hash, so it has to be refreshed per pass
          // rather than computed once up front.
          shadowMapParams.shaderHash = this.getShaderHash(shadowMapParams);
          renderPass.clearColor = this._impl!.getShadowMapClearColor(shadowMapParams);
          renderPass.render(ctx, renderCamera, cullCamera, renderQueue);
        }
      } finally {
        renderQueue.dispose();
      }
    };
    if (this._light.isDirectionLight()) {
      this._casterBindings.update(this._shadowRegion, scene.rootNode);
    }
    const directionalShadowRegion = this._shadowRegion.region;
    const shadowRegion =
      this._light.isDirectionLight() && directionalShadowRegion?.isValid()
        ? directionalShadowRegion
        : scene.boundingBox;
    if (shadowMapParams.lightType === LIGHT_TYPE_POINT) {
      const shadowMapRenderCamera = ShadowMapper.fetchCameraForScene(scene);
      this.createLightCameraPoint(shadowMapRenderCamera);
      this.calcDepthBiasParams(
        shadowMapRenderCamera,
        this._config.shadowMapSize,
        this._config.depthBias,
        this._config.normalBias,
        depthScale,
        shadowMapParams.depthBiasValues[0]
      );
      shadowMapParams.cameraParams.setXYZW(
        shadowMapRenderCamera.getNearPlane(),
        shadowMapRenderCamera.getFarPlane(),
        this._config.shadowMapSize,
        this._shadowDistance
      );
      device.setFramebuffer(fb);
      shadowMapParams.shadowMatrices.set(Matrix4x4.transpose(shadowMapRenderCamera.viewMatrix));
      shadowMapParams.depthRange = this._light.positionAndRange.w;
      for (const face of [CubeFace.PX, CubeFace.NX, CubeFace.PY, CubeFace.NY, CubeFace.PZ, CubeFace.NZ]) {
        shadowMapRenderCamera.lookAtCubeFace(face);
        fb.setColorAttachmentCubeFace(0, face);
        fb.setDepthAttachmentCubeFace(face);
        shadowMapParams.cubeFace = face;
        renderGeometry(shadowMapRenderCamera);
      }
      shadowMapParams.shadowMatrices.set(Matrix4x4.identity());
      ShadowMapper.releaseCamera(shadowMapRenderCamera);
    } else {
      // Reads the resolved count, not the configured one: an implementation that
      // cannot store cascades has already collapsed it to a single split, and the
      // cascade path would index array layers its shadow map does not have.
      const numCascades = shadowMapParams.numShadowCascades;
      if (numCascades > 1) {
        const distances = this.calcSplitDistances(
          camera.getNearPlane(),
          Math.min(this._shadowDistance, camera.getFarPlane()),
          numCascades
        );
        const cascadeCamera = ShadowMapper.fetchCameraForScene(scene);
        const shadowMapRenderCamera = ShadowMapper.fetchCameraForScene(scene);
        const shadowMapCullCamera = ShadowMapper.fetchCameraForScene(scene);
        shadowMapCullCamera.clipMask = AABB.ClipLeft | AABB.ClipRight | AABB.ClipBottom | AABB.ClipTop;
        const rectCullCamera = cache ? ShadowMapper.fetchCameraForScene(scene) : null;
        if (rectCullCamera) {
          rectCullCamera.clipMask = shadowMapCullCamera.clipMask;
        }
        const cachedView = cache ? ShadowMapper._cachedView : null;
        cascadeCamera.parent = camera;
        shadowMapParams.depthClampEnabled = getDevice().getDeviceCaps().shaderCaps.supportFragmentDepth;
        // Sets the cascade camera to the part of the view a cascade shadows and returns how far
        // it reaches past its split: every cascade but the last reaches past it by a fraction of
        // its length, and the shadow map covers that too, where pixels blend it with the next one
        const setupCascadeSlice = (split: number) => {
          const transition =
            split < numCascades - 1 && this._impl!.blendsCascades()
              ? (distances[split + 1] - distances[split]) * this._config.cascadeTransition!
              : 0;
          cascadeCamera.setPerspective(
            camera.getFOV(),
            camera.getAspect(),
            distances[split],
            distances[split + 1] + transition
          );
          return transition;
        };
        // The casters not cached are drawn over every cached cascade each frame: found in one
        // walk of the scene within the bounds of all the cascades, which each cull then visits
        let movableCullCamera: Nullable<Camera> = null;
        let movableCasters: Nullable<SceneNode[]> = null;
        if (cache && cachedView) {
          movableCullCamera = ShadowMapper.fetchCameraForScene(scene);
          this.setupCachedCascadesCullCamera(
            shadowRegion,
            cascadeCamera,
            cache,
            shadowMapParams.impl!.getShadowMapBorder(shadowMapParams),
            numCascades,
            setupCascadeSlice,
            shadowMapRenderCamera,
            shadowMapCullCamera,
            movableCullCamera
          );
        }
        const collectMovableCasters = movableCullCamera
          ? () => (movableCasters ??= renderPass.collectCullNodes(ctx, movableCullCamera))
          : null;
        for (let split = 0; split < numCascades; split++) {
          shadowMapParams.cascadeTransitions[split] = setupCascadeSlice(split);
          const snapMatrix = ShadowMapper._snapMatrix;
          const border = shadowMapParams.impl!.getShadowMapBorder(shadowMapParams); //20 / this._config.shadowMapSize;
          if (cache && cachedView) {
            this.setupCachedCascade(
              shadowRegion,
              cascadeCamera,
              cache.cascades[split],
              cache.size,
              cache.format === 'd16',
              border,
              shadowMapRenderCamera,
              shadowMapCullCamera,
              cachedView
            );
          } else {
            this.createLightCameraDirectional(
              shadowRegion,
              cascadeCamera,
              shadowMapRenderCamera,
              snapMatrix,
              border
            );
            this.createLightCameraDirectional(shadowRegion, cascadeCamera, shadowMapCullCamera, null, border);
          }
          this.calcDepthBiasParams(
            shadowMapRenderCamera,
            this._config.shadowMapSize,
            this._config.depthBias,
            this._config.normalBias,
            depthScale,
            shadowMapParams.depthBiasValues[split]
          );
          shadowMapParams.depthBiasScales[split] =
            shadowMapParams.depthBiasValues[0].x !== 0
              ? shadowMapParams.depthBiasValues[split].x / shadowMapParams.depthBiasValues[0].x
              : 1;
          shadowMapParams.normalBiasScales[split] =
            shadowMapParams.depthBiasValues[0].y !== 0
              ? shadowMapParams.depthBiasValues[split].y / shadowMapParams.depthBiasValues[0].y
              : 1;
          shadowMapParams.cameraParams.setXYZW(
            shadowMapRenderCamera.getNearPlane(),
            shadowMapRenderCamera.getFarPlane(),
            this._config.shadowMapSize,
            this._shadowDistance
          );
          let scissor: Nullable<number[]> = null;
          if (
            fb.getColorAttachments()[0]?.isTexture2DArray() ||
            fb.getDepthAttachment()?.isTexture2DArray()
          ) {
            // A cached cascade's window is on the texel grid already
            if (!cache) {
              shadowMapRenderCamera.setProjectionMatrix(
                Matrix4x4.multiply(snapMatrix, shadowMapRenderCamera.getProjectionMatrix())
              );
            }
            fb.setColorAttachmentLayer(0, split);
            fb.setDepthAttachmentLayer(split);
          } else {
            const numRows = numCascades > 2 ? 2 : 1;
            const numCols = numCascades > 1 ? 2 : 1;
            const adjMatrix = new Matrix4x4();
            const col = split % 2;
            const row = split >> 1;
            adjMatrix.setRowXYZW(0, 1.5 - 0.5 * numCols, 0, 0, 0);
            adjMatrix.setRowXYZW(1, 0, 1.5 - 0.5 * numRows, 0, 0);
            adjMatrix.setRowXYZW(2, 0, 0, 1, 0);
            adjMatrix.setRowXYZW(3, col - 0.5 * numCols + 0.5, row - 0.5 * numRows + 0.5, 0, 1);
            shadowMapRenderCamera.setProjectionMatrix(
              Matrix4x4.multiply(
                adjMatrix,
                Matrix4x4.multiply(snapMatrix, shadowMapRenderCamera.getProjectionMatrix())
              )
            );
            if (device.type === 'webgpu') {
              scissor = [
                col * this._config.shadowMapSize,
                (numRows - 1 - row) * this._config.shadowMapSize,
                this._config.shadowMapSize,
                this._config.shadowMapSize
              ];
            } else {
              scissor = [
                col * this._config.shadowMapSize,
                row * this._config.shadowMapSize,
                this._config.shadowMapSize,
                this._config.shadowMapSize
              ];
            }
          }
          shadowMapParams.cascadeIndex = split;
          RenderGraphExecutor.profileScope(`ShadowCascade${split}`, () => {
            if (cache && tracker && cachedView && rectCullCamera) {
              this.renderCachedCascade(
                ctx,
                renderPass,
                cache,
                tracker,
                split,
                fb,
                cachedView,
                shadowMapRenderCamera,
                shadowMapCullCamera,
                rectCullCamera,
                (cullCamera) => renderGeometry(shadowMapRenderCamera, cullCamera),
                collectMovableCasters
              );
            } else {
              device.setFramebuffer(fb);
              device.setScissor(scissor);
              renderGeometry(shadowMapRenderCamera, shadowMapCullCamera);
            }
          });
          shadowMapParams.shadowMatrices.set(
            Matrix4x4.transpose(shadowMapRenderCamera.viewProjectionMatrix),
            split * 16
          );
          shadowMapParams.cascadeDistances[split] = distances[split + 1];
        }
        ShadowMapper.releaseCamera(cascadeCamera);
        ShadowMapper.releaseCamera(shadowMapRenderCamera);
        ShadowMapper.releaseCamera(shadowMapCullCamera);
        if (rectCullCamera) {
          ShadowMapper.releaseCamera(rectCullCamera);
        }
        if (movableCullCamera) {
          ShadowMapper.releaseCamera(movableCullCamera);
        }
      } else if (cache && tracker) {
        // A directional light cached with one cascade: the view up to the shadow distance is it
        const shadowMapRenderCamera = ShadowMapper.fetchCameraForScene(scene);
        const shadowMapCullCamera = ShadowMapper.fetchCameraForScene(scene);
        const rectCullCamera = ShadowMapper.fetchCameraForScene(scene);
        shadowMapCullCamera.clipMask = AABB.ClipLeft | AABB.ClipRight | AABB.ClipBottom | AABB.ClipTop;
        rectCullCamera.clipMask = shadowMapCullCamera.clipMask;
        const cachedView = ShadowMapper._cachedView;
        this.setupCachedCascade(
          shadowRegion,
          camera,
          cache.cascades[0],
          cache.size,
          cache.format === 'd16',
          shadowMapParams.impl!.getShadowMapBorder(shadowMapParams),
          shadowMapRenderCamera,
          shadowMapCullCamera,
          cachedView
        );
        this.calcDepthBiasParams(
          shadowMapRenderCamera,
          this._config.shadowMapSize,
          this._config.depthBias,
          this._config.normalBias,
          depthScale,
          shadowMapParams.depthBiasValues[0]
        );
        shadowMapParams.cameraParams.setXYZW(
          shadowMapRenderCamera.getNearPlane(),
          shadowMapRenderCamera.getFarPlane(),
          this._config.shadowMapSize,
          this._shadowDistance
        );
        this.renderCachedCascade(
          ctx,
          renderPass,
          cache,
          tracker,
          0,
          fb,
          cachedView,
          shadowMapRenderCamera,
          shadowMapCullCamera,
          rectCullCamera,
          (cullCamera) => renderGeometry(shadowMapRenderCamera, cullCamera)
        );
        shadowMapParams.shadowMatrices.set(Matrix4x4.transpose(shadowMapRenderCamera.viewProjectionMatrix));
        // Not read by the shading of a single cascade; tells the debug view where the cascade ends
        shadowMapParams.cascadeDistances[0] = Math.min(this._shadowDistance, camera.getFarPlane());
        ShadowMapper.releaseCamera(shadowMapRenderCamera);
        ShadowMapper.releaseCamera(shadowMapCullCamera);
        ShadowMapper.releaseCamera(rectCullCamera);
      } else {
        const shadowMapRenderCamera = ShadowMapper.fetchCameraForScene(scene)!;
        const snapMatrix = ShadowMapper._snapMatrix;
        snapMatrix.identity();
        shadowMapRenderCamera.clipMask = AABB.ClipLeft | AABB.ClipRight | AABB.ClipBottom | AABB.ClipTop;
        if (this._light.isDirectionLight()) {
          this.createLightCameraDirectional(
            shadowRegion,
            camera,
            shadowMapRenderCamera,
            snapMatrix,
            shadowMapParams.impl!.getShadowMapBorder(shadowMapParams)
          );
        } else {
          this.createLightCameraSpot(shadowMapRenderCamera);
        }
        this.calcDepthBiasParams(
          shadowMapRenderCamera,
          this._config.shadowMapSize,
          this._config.depthBias,
          this._config.normalBias,
          depthScale,
          shadowMapParams.depthBiasValues[0]
        );
        shadowMapParams.cameraParams.setXYZW(
          shadowMapRenderCamera.getNearPlane(),
          shadowMapRenderCamera.getFarPlane(),
          this._config.shadowMapSize,
          this._shadowDistance
        );
        device.setFramebuffer(fb);
        shadowMapRenderCamera.setProjectionMatrix(
          Matrix4x4.multiply(snapMatrix, shadowMapRenderCamera.getProjectionMatrix())
        );
        renderGeometry(shadowMapRenderCamera);
        shadowMapParams.shadowMatrices.set(Matrix4x4.transpose(shadowMapRenderCamera.viewProjectionMatrix));
        ShadowMapper.releaseCamera(shadowMapRenderCamera);
      }
    }
    this.updatePartialCasters(shadowMapParams, renderPass.partialCasters, cache);
    renderPass.partialCasters.clear();
    if (this._impl!.partialCasters && this._config.normalBias > 0) {
      const scale = 1 + this._impl!.getPartialCasterReach() / this._config.normalBias;
      shadowMapParams.depthBiasValues.forEach((values) => (values.y *= scale));
    }
    this.postRenderShadowMap(shadowMapParams);
  }
  /**
   * Tells the lookups of the map whether and where it holds casters that let a part of the light pass
   *
   * @param drawn - Those drawn this frame
   */
  private updatePartialCasters(
    shadowMapParams: ShadowMapParams,
    drawn: Set<SceneNode>,
    cache: Nullable<CascadedShadowCache>
  ) {
    let casters = drawn;
    if (cache) {
      // Those in the cached maps are not drawn every frame, but are where the maps have them
      casters = cache.partialCasters;
      drawn.forEach((node) => casters.add(node));
      casters.forEach((node) => {
        if (node.disposed || !node.attached) {
          casters.delete(node);
        }
      });
    }
    const impl = this._impl!;
    const reach = impl.getPartialCasterLookupReach();
    const size = this._config.shadowMapSize;
    impl.partialCasters = casters.size > 0;
    if (shadowMapParams.lightType === LIGHT_TYPE_POINT) {
      const light = this._light.positionAndRange;
      computePartialShadowCone(casters, light, size, reach, shadowMapParams.partialRegions);
    } else {
      for (let i = 0; i < shadowMapParams.numShadowCascades; i++) {
        computePartialShadowRegion(
          casters,
          shadowMapParams.shadowMatrices,
          i * 16,
          size,
          reach,
          shadowMapParams.partialRegions,
          i * 4
        );
      }
    }
  }
  /** @internal */
  private applyMode(mode: ShadowMode) {
    if (
      mode !== 'hard' &&
      mode !== 'vsm' &&
      mode !== 'esm' &&
      mode !== 'pcf' &&
      mode !== 'pcf-pd' &&
      mode !== 'pcf-opt' &&
      mode !== 'pcss' &&
      mode !== 'dom'
    ) {
      console.error(`ShadowMapper.setShadowMode() failed: invalid mode: ${mode}`);
      return;
    }
    if (mode === 'dom' && getDevice().type !== 'webgpu') {
      // The strand geometry this mode exists to shadow is WebGPU only, so the
      // WebGL paths were never built. Falling back keeps a scene authored with it
      // renderable rather than failing to produce a shadow map at all.
      warnUnsupported("Deep opacity map shadows (shadow mode 'dom')", 'WebGPU', "falling back to 'pcf'");
      this.applyMode('pcf');
      return;
    }
    this._impl = null;
    if (mode === 'hard') {
      this._impl = new SSM();
    } else if (mode === 'vsm') {
      this._impl = new VSM(this._vsmBlurKernelSize, this._vsmBlurRadius, this._vsmDarkness);
    } else if (mode === 'esm') {
      this._impl = new ESM(this._esmBlurKernelSize, this._esmBlurRadius, this._esmDepthScale);
      const esm = this._impl as ESM;
      esm.blur = this._esmBlur;
      esm.logSpace = this._esmLogSpace;
    } else if (mode === 'pcf' || mode === 'pcf-opt' || mode === 'pcf-pd') {
      this._impl = new PCFOPT(this._pcfKernelSize);
    } else if (mode === 'dom') {
      this._impl = new DOM(this._domLayerDistance, this._domDensity, this._domFilterSize);
    } else if (mode === 'pcss') {
      this._impl = new PCSS(
        this._pcssLightRadius,
        this._pcssBlockerSampleCount,
        this._pcssFilterSampleCount,
        this._pcssMaxFilterRadius,
        this._pcssTemporalJitter
      );
    }
  }
  /** @internal */
  private asVSM() {
    return this._impl?.getType() === 'vsm' ? (this._impl as VSM) : null;
  }
  /** @internal */
  private asDOM() {
    return this._impl?.getType() === 'dom' ? (this._impl as DOM) : null;
  }
  /** @internal */
  private asESM() {
    return this._impl?.getType() === 'esm' ? (this._impl as ESM) : null;
  }
  /** @internal */
  private asPCFPD() {
    return this._impl?.getType() === 'pcf-pd' ? (this._impl as PCFPD) : null;
  }
  /** @internal */
  private asPCFOPT() {
    return this._impl?.getType() === 'pcf-opt' ? (this._impl as PCFOPT) : null;
  }
  /** @internal */
  private asPCSS() {
    return this._impl?.getType() === 'pcss' ? (this._impl as PCSS) : null;
  }
}
