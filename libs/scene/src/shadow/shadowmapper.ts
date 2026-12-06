import type { RequireOptionals, Nullable } from '@zephyr3d/base';
import {
  retainObject,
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
import { ShadowRegion } from './shadow_region';
import { warnUnsupported } from '../utility/unsupported';
import type { SceneNode } from '../scene/scene_node';
import {
  CascadedShadowCache,
  ShadowCasterTracker,
  boxOverlapsCascade,
  copyCachedShadowDepth,
  extendCascadeScissor
} from './shadow_cache';

const tmpMatrix = new Matrix4x4();
const tmpFrustum = new Frustum(Matrix4x4.identity());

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

/** @internal */
export type ShadowMapParams = {
  lightType: number;
  shaderHash: string;
  numShadowCascades: number;
  depthClampEnabled: boolean;
  cascadeDistances: Vector4;
  depthBiasValues: Vector4[];
  depthBiasScales: Vector4;
  cameraParams: Vector4;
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
      depthBias: 0.003,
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
   * How each caster takes part is set by its {@link SceneNode.shadowMobility}. A cascade is drawn
   * whole again when the light turns, the view changes it, or a cached caster changes in it.
   * Takes effect for directional lights with more than one cascade, with the hard and PCF modes;
   * a cached map keeps the levels of detail its casters had when it was drawn. Each camera the
   * light is cached for keeps two shadow maps, the cached one and the one rendered. Default false.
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
  /** Depth bias for the shadow map */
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
      this.depthBias = 0.005;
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
    this.depthBias = 0.0035;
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
    let frustum = sceneCamera.frustumViewSpace;
    if (this._shadowDistance < sceneCamera.getFarPlane()) {
      tmpMatrix.set(sceneCamera.getProjectionMatrix());
      tmpMatrix.setNearFar(tmpMatrix.getNearPlane(), this._shadowDistance);
      //tmpMatrix.multiplyRight(sceneCamera.viewMatrix);
      tmpFrustum.initWithMatrix(tmpMatrix);
      frustum = tmpFrustum;
    }
    const borderSize = Number.isFinite(border ?? 0) ? Math.max(0, border ?? 0) : 0;
    const clampedBorderSize = Math.min(borderSize, (this.shadowMapSize - 1) * 0.5);
    const paddingScale = this.shadowMapSize / (this.shadowMapSize - 2 * clampedBorderSize);
    //const frustum = sceneCamera.frustum;
    const frustumMin = ShadowMapper._frustumMin;
    const frustumMax = ShadowMapper._frustumMax;
    const frustumCenter = ShadowMapper._frustumCenter;
    const target = ShadowMapper._target;
    const up = ShadowMapper._up;
    // const frustum = new Frustum(sceneCamera.viewProjectionMatrix);
    frustumMin.setXYZ(Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE);
    frustumMax.setXYZ(-Number.MAX_VALUE, -Number.MAX_VALUE, -Number.MAX_VALUE);
    frustum.corners.forEach((p) => {
      frustumMin.inplaceMin(p);
      frustumMax.inplaceMax(p);
    });
    let radius = Vector3.distance(frustumMin, frustumMax) * 0.5 * paddingScale;
    const center = sceneCamera.thisToWorld(
      Vector3.add(frustumMin, frustumMax, frustumCenter).scaleBy(0.5),
      frustumCenter
    );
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
    // A cached cascade keeps its radius, which the clamp would change as the camera moves
    if (clampToRegion && clipMax.x >= clipMin.x && clipMax.y >= clipMin.y && clipMax.z >= clipMin.z) {
      const sceneRadius = Vector3.distance(clipMin, clipMax) * 0.5 * paddingScale;
      if (sceneRadius < radius) {
        radius = sceneRadius;
        Vector3.add(clipMin, clipMax, center).scaleBy(0.5);
      }
    }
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
  /** {@inheritDoc Disposable.onDispose} */
  protected onDispose(): void {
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
   * The cache of a camera's cascades, null when the light does not cache them or the caches are
   * out of budget. Releases the caches of cameras gone or unused for a while.
   * @internal
   */
  private fetchCascadeCache(camera: Camera, shadowMapParams: ShadowMapParams) {
    const now = getDevice().frameInfo.elapsedOverall;
    for (const [cam, cache] of this._caches) {
      if (cam !== camera && (cam.disposed || cache.expired(now))) {
        cache.dispose();
        this._caches.delete(cam);
      }
    }
    const impl = this._impl!;
    if (
      !this._shadowCaching ||
      shadowMapParams.lightType !== LIGHT_TYPE_DIRECTIONAL ||
      shadowMapParams.numShadowCascades < 2 ||
      impl.getGeometryPassCount(shadowMapParams) > 1 ||
      !!impl.getShadowMapColorFormat(shadowMapParams) ||
      !getDevice().getDeviceCaps().shaderCaps.supportFragmentDepth
    ) {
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
      cache = CascadedShadowCache.create(size, shadowMapParams.numShadowCascades, format);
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
        depthBiasValues: [new Vector4(), new Vector4(), new Vector4(), new Vector4()],
        numShadowCascades: 1,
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
      depthBias * texelWorldSize * 2,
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
   * Draws a cascade from its cache: the cached casters are drawn into the cache first when the
   * cascade's view changed or a cached caster changed in it, then the cache is copied into the
   * shadow map and the casters not cached are drawn over it.
   * @internal
   */
  private renderCachedCascade(
    ctx: DrawContext,
    renderPass: ShadowMapPass,
    cache: CascadedShadowCache,
    tracker: ShadowCasterTracker,
    split: number,
    framebuffer: FrameBuffer,
    renderCamera: Camera,
    drawCasters: () => void
  ) {
    const device = getDevice();
    const cascade = cache.cascades[split];
    const viewProjection = renderCamera.viewProjectionMatrix;
    const reuse =
      cascade.valid &&
      cascade.viewProjection.equalsTo(viewProjection, 0) &&
      !tracker.changedSince(cascade.serial, (box) => boxOverlapsCascade(box, cascade.viewProjection));
    const isCached = (node: SceneNode) => tracker.isCached(node);
    try {
      if (!reuse) {
        cache.framebuffer.setDepthAttachmentLayer(split);
        device.setFramebuffer(cache.framebuffer);
        device.setScissor(null);
        renderPass.casterFilter = isCached;
        renderPass.casterDrawn = (node) => tracker.markBaked(node);
        ctx.shadowCasterSet = 'static';
        ctx.shadowCasterCached = isCached;
        drawCasters();
        cascade.viewProjection.set(viewProjection);
        cascade.valid = true;
      }
      cascade.serial = tracker.serial;
      device.setFramebuffer(framebuffer);
      // The frame map layer holds the cached map but where casters not cached were drawn over it
      // last, unless the cached map was drawn again
      const restore = !reuse || !cascade.frameValid ? null : cascade.frameDirty;
      if (!reuse || !cascade.frameValid || restore) {
        device.setScissor(restore);
        copyCachedShadowDepth(cache.depth, split);
        device.setScissor(null);
      }
      // Valid again once the casters drawn over it are known
      cascade.frameValid = false;
      const size = cache.size;
      const flip = renderPass.isAutoFlip(ctx);
      const light = this._light as DirectionalLight;
      const bound = [size, size, 0, 0];
      // Terrains pass both ways: their grass is never cached
      renderPass.casterFilter = (node) => node.isClipmapTerrain() || !tracker.isCached(node);
      renderPass.casterDrawn = (node) => {
        // Where the frame map layer will no longer hold the cached map
        if (node.isClipmapTerrain()) {
          // Its blades and, when not cached, its tiles: taken as covering the whole map
          if (!tracker.isCached(node) || node.grassRenderer.castsShadowInto(light, split)) {
            bound[0] = 0;
            bound[1] = 0;
            bound[2] = size;
            bound[3] = size;
          }
        } else {
          const box = node.getWorldBoundingVolume()?.toAABB();
          if (box) {
            extendCascadeScissor(box, viewProjection, size, flip, bound);
          } else {
            bound[0] = 0;
            bound[1] = 0;
            bound[2] = size;
            bound[3] = size;
          }
        }
      };
      ctx.shadowCasterSet = 'movable';
      ctx.shadowCasterCached = isCached;
      const clearColor = renderPass.clearColor;
      const clearDepth = renderPass.clearDepth;
      const clearStencil = renderPass.clearStencil;
      renderPass.clearColor = null;
      renderPass.clearDepth = null;
      renderPass.clearStencil = null;
      try {
        drawCasters();
      } finally {
        renderPass.clearColor = clearColor;
        renderPass.clearDepth = clearDepth;
        renderPass.clearStencil = clearStencil;
      }
      cascade.frameDirty =
        bound[2] > bound[0] && bound[3] > bound[1]
          ? [bound[0], bound[1], bound[2] - bound[0], bound[3] - bound[1]]
          : null;
      cascade.frameValid = true;
    } finally {
      renderPass.casterFilter = null;
      renderPass.casterDrawn = null;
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
    const device = getDevice();
    const fb = shadowMapParams.shadowMapFramebuffer!;
    shadowMapParams.depthClampEnabled = false;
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
        cascadeCamera.parent = camera;
        shadowMapParams.depthClampEnabled = getDevice().getDeviceCaps().shaderCaps.supportFragmentDepth;
        for (let split = 0; split < numCascades; split++) {
          cascadeCamera.setPerspective(
            camera.getFOV(),
            camera.getAspect(),
            distances[split],
            distances[split + 1]
          );
          const snapMatrix = ShadowMapper._snapMatrix;
          const border = shadowMapParams.impl!.getShadowMapBorder(shadowMapParams); //20 / this._config.shadowMapSize;
          this.createLightCameraDirectional(
            shadowRegion,
            cascadeCamera,
            shadowMapRenderCamera,
            snapMatrix,
            border,
            !cache
          );
          this.createLightCameraDirectional(
            shadowRegion,
            cascadeCamera,
            shadowMapCullCamera,
            null,
            border,
            !cache
          );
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
            shadowMapRenderCamera.setProjectionMatrix(
              Matrix4x4.multiply(snapMatrix, shadowMapRenderCamera.getProjectionMatrix())
            );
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
          if (cache && tracker) {
            this.renderCachedCascade(ctx, renderPass, cache, tracker, split, fb, shadowMapRenderCamera, () =>
              renderGeometry(shadowMapRenderCamera, shadowMapCullCamera)
            );
          } else {
            device.setFramebuffer(fb);
            device.setScissor(scissor);
            renderGeometry(shadowMapRenderCamera, shadowMapCullCamera);
          }
          shadowMapParams.shadowMatrices.set(
            Matrix4x4.transpose(shadowMapRenderCamera.viewProjectionMatrix),
            split * 16
          );
          shadowMapParams.cascadeDistances[split] = distances[split + 1];
        }
        ShadowMapper.releaseCamera(cascadeCamera);
        ShadowMapper.releaseCamera(shadowMapRenderCamera);
        ShadowMapper.releaseCamera(shadowMapCullCamera);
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
    this.postRenderShadowMap(shadowMapParams);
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
