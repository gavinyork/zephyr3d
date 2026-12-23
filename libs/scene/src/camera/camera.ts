import type { CubeFace, Immutable, Interpolator, Nullable, Plane } from '@zephyr3d/base';
import {
  DEBUG_VIEWS,
  DEPTH_CLEAR_VALUE,
  REVERSE_Z,
  DRef,
  Vector2,
  Matrix4x4,
  Frustum,
  Vector4,
  Vector3,
  Ray,
  halton23
} from '@zephyr3d/base';
import { SceneNode } from '../scene/scene_node';
import type { Drawable, PickTarget } from '../render/drawable';
import type { BaseTexture } from '@zephyr3d/device';
import { Compositor } from '../posteffect/compositor';
import type { Scene } from '../scene/scene';
import type {
  BaseCameraController,
  CameraControllerUpdatePhase,
  IBaseEvent,
  IControllerKeyboardEvent,
  IControllerMouseEvent,
  IControllerWheelEvent
} from './base';
import type { OIT } from '../render/oit';
import { TAA } from '../posteffect/taa';
import { SSGI } from '../posteffect/ssgi';
import { SSR } from '../posteffect/ssr';
import { SSS } from '../posteffect/sss';
import { PostSSS, type SSSDebugOutput } from '../posteffect/postsss';
import { Tonemap } from '../posteffect/tonemap';
import type { AutoExposureMode } from '../posteffect/tonemap';
import type { ExposureMeterOptions, ExposureMeterReading } from '../posteffect/exposure_meter';
import type { ToneMapOperator } from '../posteffect/tonemap_lut';
import type { LocalExposureResolution } from '../posteffect/local_exposure';
import { FXAA } from '../posteffect/fxaa';
import { Bloom } from '../posteffect/bloom';
import type { GTAOQuality } from '../render/gtao';
import { ScreenAOView } from '../posteffect/screen_ao_view';
import { MotionBlur } from '../posteffect/motionblur';
import { ColorAdjust } from '../posteffect/coloradjust';
import { getDevice } from '../app/api';
import type { ScreenConfig } from '../app/screen';
import { ScreenAdapter } from '../app/screen';
import { ABufferOIT } from '../render/abuffer_oit';
import { WeightedBlendedOIT } from '../render/weightedblended_oit';
import { DualDepthPeelingOIT } from '../render/dualdepthpeeling_oit';
import type { HistoryResourceManager } from '../render';
import type { FrameGraphContext, RenderPipeline } from '../render';
import { RGHistoryResources } from '../render/rendergraph/history_resources';
import { calculateEV100, calculateExposureFromEV100 } from '../utility/physical';
import type { CameraExposureMode, LightingMode } from '../utility/physical';
import { checkDebugViews } from '../render/debug_views';

/**
 * Result of a camera picking operation.
 *
 * Used by GPU/CPU picking flows to report what was intersected.
 *
 * @public
 */
export type PickResult = {
  /** Distance from ray origin to intersection point (world units). */
  distance: number;
  /** Intersection point in world space. */
  intersectedPoint: Vector3;
  /** The intersected drawable, if known. */
  drawable: Drawable;
  /** Logical pick target information. */
  target: PickTarget;
};

/**
 * What a camera draws against what it shows, see {@link Camera.measureVisibilityAsync}.
 *
 * @remarks
 * Counts are of drawables, a batched instance being one; triangles are those of the level of
 * detail each was culled at. Only nodes with {@link SceneNode.gpuPickable} take part, as
 * occluders and as occludees. Instances that GPU culling drops later still count as drawn.
 *
 * @public
 */
export type ObjectVisibilityStats = {
  /** Size of the object id buffer, the camera's render size */
  width: number;
  height: number;
  /** Drawables that passed culling and were drawn, and their triangles */
  drawnDrawables: number;
  drawnTriangles: number;
  /** Drawn drawables with at least one pixel in the final image, and their triangles */
  visibleDrawables: number;
  visibleTriangles: number;
  /** The hidden drawables with the most triangles, by node */
  hidden: { node: string; triangles: number; drawables: number }[];
};

/**
 * Temporal history resources used by reprojection (TAA, motion blur).
 *
 * @public
 */
export type CameraHistoryData = {
  prevColorTex: Nullable<BaseTexture>;
  prevMotionVectorTex: Nullable<BaseTexture>;
  prevSSRReflectTex: Nullable<BaseTexture>;
  prevSSRMotionVectorTex: Nullable<BaseTexture>;
};

/**
 * Camera render path mode.
 * @public
 */
export type RenderPath = 'forward';
/**
 * Camera Order-Independent Transparency mode.
 * @public
 */
export type CameraOITMode = 'none' | 'weighted' | 'abuffer' | 'dual-depth';
/**
 * How SSR intersects its rays with the depth buffer, see Camera.ssrTraceMethod.
 * @public
 */
export type SSRTraceMethod = 'hierarchical' | 'march';
/**
 * Subsurface Scattering debug visualization modes (implementation-defined).
 * @public
 */
export type SSSDebugView =
  | 'none'
  | 'scatter_mask'
  | 'scatter_softness'
  | 'scatter_radius'
  | 'scatter_falloff'
  | 'profile_energy'
  | 'profile_transmission'
  | 'profile_boundary'
  | 'diffuse'
  | 'blur'
  | 'screen_thinness'
  | 'thin_transmission_mask'
  | 'thin_lighting'
  | 'transmission_shadow';
/**
 * Subsurface Scattering quality presets that resolve multiple internal settings for convenience.
 * @public
 */
export type SSSQualityPreset = 'quality' | 'balanced' | 'performance';
/**
 * Resolved Subsurface Scattering settings after applying the quality preset. These are the actual settings used by the SSS post effect.
 * @public
 */
export type SSSResolvedSettings = {
  halfRes: boolean;
  blurKernelSize: number;
  blurStdDev: number;
  blurDepthCutoff: number;
  normalCutoff: number;
};

/** Screen Space Global Illumination quality preset. @public */
export type SSGIQualityPreset = 'quality' | 'balanced' | 'performance' | 'custom';

/** Resolved trace and denoise settings used by the SSGI post effect. @public */
export type SSGIResolvedSettings = {
  halfRes: boolean;
  raysPerPixel: number;
  maxSteps: number;
  denoisePasses: number;
};

const SSGI_QUALITY_PRESET_SETTINGS: Record<Exclude<SSGIQualityPreset, 'custom'>, SSGIResolvedSettings> = {
  quality: { halfRes: false, raysPerPixel: 2, maxSteps: 64, denoisePasses: 4 },
  balanced: { halfRes: true, raysPerPixel: 1, maxSteps: 48, denoisePasses: 4 },
  performance: { halfRes: true, raysPerPixel: 1, maxSteps: 24, denoisePasses: 4 }
};

type SSSDefaultSettings = {
  blurScale: number;
  strength: number;
  transmissionStrength: number;
  transmissionPower: number;
  multiScatter: number;
};

const SSS_DEFAULT_SETTINGS: SSSDefaultSettings = {
  blurScale: 11,
  strength: 0.65,
  transmissionStrength: 0.18,
  transmissionPower: 2.1,
  multiScatter: 0.08
};

const SSS_QUALITY_PRESET_SETTINGS: Record<SSSQualityPreset, SSSResolvedSettings> = {
  quality: {
    halfRes: false,
    blurKernelSize: 11,
    blurStdDev: 3.5,
    blurDepthCutoff: 0.24,
    normalCutoff: 0.82
  },
  balanced: {
    halfRes: false,
    blurKernelSize: 9,
    blurStdDev: 3,
    blurDepthCutoff: 0.26,
    normalCutoff: 0.78
  },
  performance: {
    halfRes: true,
    blurKernelSize: 7,
    blurStdDev: 2.4,
    blurDepthCutoff: 0.32,
    normalCutoff: 0.72
  }
};

/**
 * A renderable camera node that manages view/projection math, frusta,
 * input control, picking, and a post-processing chain via a compositor.
 *
 * Key features:
 * - Maintains projection, view, VP, and inverse VP matrices and lazily recomputes them when invalidated.
 * - Provides world- and view-space frusta for culling and clipping.
 * - Supports perspective and orthographic projections.
 * - Integrates with post effects (Tonemap, FXAA, TAA, Bloom, SSR, SSS, SSAO, Motion Blur) through an internal `Compositor`.
 * - Handles temporal jitter and history state when TAA or motion blur are enabled.
 * - Emits picking rays from screen coordinates and supports async GPU picking.
 * - Optional controller integration for user input handling.
 *
 * Performance notes:
 * - Matrices/frusta are computed on demand and cached until invalidation.
 * - Temporal jitter and history are set up only when required by enabled features and device support.
 *
 * @public
 */
export class Camera extends SceneNode {
  /** @internal Halton 2-3 sequence used for TAA jittering. An 8-phase cycle
   * repeats faster than the history accumulation window, so residual jitter
   * ripple is attenuated further than with a 16-phase cycle. */
  private static readonly _halton23 = halton23(8);
  /**
   * @internal Longer Halton cycles for upsampling TAA, by length: every output pixel needs a
   * sample of its own landing near it within the cycle, and an input pixel covers 1 / scale² of
   * them.
   */
  private static readonly _halton23Upsampling: Map<number, [number, number][]> = new Map();
  /** @internal Per-camera history resources. */
  private static readonly _historyData: WeakMap<Camera, CameraHistoryData> = new WeakMap();
  /** @internal Per-camera history resource manager. */
  private static readonly _historyResourceManager: WeakMap<Camera, HistoryResourceManager> = new WeakMap();
  /** @internal Screen adapter for this camera */
  protected _screenAdapter: ScreenAdapter;
  /** @internal Whether the camera is adapted */
  protected _adapted: boolean;
  /** @internal Adapted viewport */
  protected _adaptedViewport: Nullable<number[]>;
  /** @internal Adapted relative viewport */
  protected _adaptedRelativeViewport: Nullable<number[]>;
  /** @internal RenderTarget version */
  protected _adaptedVersion: number;
  /** @internal Projection matrix. */
  protected _projMatrix: Matrix4x4;
  /** @internal Inverse projection matrix. */
  protected _invProjMatrix: Matrix4x4;
  /** @internal View matrix (world -\> camera). */
  protected _viewMatrix: Matrix4x4;
  /** @internal View-projection matrix. */
  protected _viewProjMatrix: Matrix4x4;
  /** @internal Inverse view-projection matrix. */
  protected _invViewProjMatrix: Matrix4x4;
  /** @internal Framebuffer clear color, disabled when null. Default is null */
  protected _clearColor: Vector4;
  /** @internal Framebuffer depth clear value, disabled when null. Default is 1 */
  protected _clearDepth: number;
  /** @internal Framebuffer stencil clear value, disabled when null. Default is 0 */
  protected _clearStencil: number;
  /** @internal Optional clip plane in camera space. */
  protected _clipPlane: Nullable<Plane>;
  /** @internal Camera controller (input). */
  protected _controller: Nullable<BaseCameraController>;
  /** @internal World-space frustum (from VP). */
  protected _frustum: Nullable<Frustum>;
  /** @internal View-space frustum (from P). */
  protected _frustumV: Nullable<Frustum>;
  /** @internal Dirty flag indicating derived matrices/frusta need recompute. */
  protected _dirty: boolean;
  /** @internal Viewport [x, y, w, h]; null uses full framebuffer. */
  protected _viewport: Nullable<number[]>;
  /** @internal Scissor rectangle [x, y, w, h]; null uses viewport. */
  protected _scissor: Nullable<number[]>;
  /** @internal Clip plane mask for custom clipping schemes. */
  protected _clipMask: number;
  /** @internal Order-Independent Transparency reference. */
  protected _oit: DRef<OIT>;
  /** @internal OIT algorithm selection mode. */
  protected _oitMode: CameraOITMode;
  /** @internal ABuffer OIT layer budget. */
  protected _oitABufferLayers: number;
  /** @internal Dual depth peeling OIT peel iteration count. */
  protected _oitDualDepthPeels: number;
  /** @internal Whether to perform a depth pre-pass. */
  protected _depthPrePass: boolean;
  /** @internal Render path selection for scene renderer. */
  protected _renderPath: RenderPath;
  /** @internal Whether command buffers may be reused for optimization. */
  protected _commandBufferReuse: boolean;
  /** @internal Scale of mesh level of detail screen sizes. */
  protected _lodDistanceScale: number;
  /** @internal Whether meshes are drawn as wireframes in this view. */
  protected _wireframe: boolean;
  /** @internal Whether meshes are colored by their level of detail in this view. */
  protected _lodColoration: boolean;
  /** @internal Whether the shadow cache debug view is drawn over this view. */
  protected _shadowCacheView: boolean;
  /** @internal Hi-Z acceleration enable (primarily for SSR). */
  protected _HiZ: boolean;
  protected _HiZNearest: boolean;
  /** @internal Screen-space shadow mask enable (Forward+ deferred shadows). */
  protected _screenSpaceShadowMask: boolean;
  /** @internal */
  protected _contactShadows: boolean;
  /** @internal If true, a float point backbuffer will be used. The default value is true */
  protected _HDR: boolean;
  /** @internal Tonemap enable flag (via post effect). */
  protected _toneMap: boolean;
  /** @internal Tonemap post effect reference. */
  protected _postEffectTonemap: DRef<Tonemap>;
  /** @internal Tonemap exposure. */
  protected _tonemapExposure: number;
  /** @internal Lens aperture expressed as an f-number. */
  protected _aperture: number;
  /** @internal Shutter-open time in seconds. */
  protected _shutterSpeed: number;
  /** @internal Sensor sensitivity. */
  protected _ISO: number;
  /** @internal Exposure compensation in stops. */
  protected _exposureCompensation: number;
  /** @internal Where the manual exposure comes from in physical lighting. */
  protected _exposureMode: CameraExposureMode;
  /** @internal EV100 of the manual exposure in ev100 mode. */
  protected _exposureEV100: number;
  /** @internal Tone mapping curve and white balance, synced to the tonemap effect every frame. */
  protected _toneMapOperator: ToneMapOperator;
  protected _whiteBalanceTemperature: number;
  protected _whiteBalanceTint: number;
  /** @internal Auto exposure settings, synced to the tonemap effect every frame. */
  protected _autoExposure: boolean;
  protected _autoExposureMode: AutoExposureMode;
  protected _autoExposureMinEV100: number;
  protected _autoExposureMaxEV100: number;
  protected _autoExposureBias: number;
  protected _autoExposureLowPercent: number;
  protected _autoExposureHighPercent: number;
  protected _autoExposureCurve: Nullable<Interpolator>;
  protected _autoExposureSpeedUp: number;
  protected _autoExposureSpeedDown: number;
  protected _localExposureHighlightContrast: number;
  protected _localExposureShadowContrast: number;
  protected _localExposureDetailStrength: number;
  protected _localExposureBlurredLuminanceBlend: number;
  protected _localExposureBlurredLuminanceKernelSizePercent: number;
  protected _localExposureMiddleGreyBias: number;
  protected _localExposureHighlightThreshold: number;
  protected _localExposureShadowThreshold: number;
  protected _localExposureHighlightThresholdStrength: number;
  protected _localExposureShadowThresholdStrength: number;
  protected _localExposureResolution: LocalExposureResolution;
  /** @internal Pre-exposure latched for the frame it was last read in, and that frame */
  protected _preExposure: number;
  protected _preExposureFrame: number;
  /** @internal Pre-exposure of the last frame this camera rendered, which its histories are at; 0 for none */
  protected _historyPreExposure: number;
  /** @internal {@link Camera.historyPreExposureCorrection} of the frame being rendered, and that frame */
  protected _historyPreExposureCorrection: number;
  protected _historyPreExposureCorrectionFrame: number;
  /** @internal Lighting mode currently reflected by the post effect ordering. */
  protected _postProcessingLightingMode: Nullable<LightingMode>;
  /** @internal Motion blur enable flag (via post effect). */
  protected _motionBlur: boolean;
  /** @internal Motion blur post effect reference. */
  protected _postEffectMotionBlur: DRef<MotionBlur>;
  /** @internal Motion blur strength. */
  protected _motionBlurStrength: number;
  /** @internal Motion blur shutter bias. */
  protected _motionBlurShutterBias: number;
  /** @internal Motion blur maximum streak length in pixels. */
  protected _motionBlurMaxLength: number;
  /** @internal Bloom enable flag (via post effect). */
  protected _bloom: boolean;
  /** @internal Bloom post effect reference. */
  protected _postEffectBloom: DRef<Bloom>;
  /** @internal Bloom downsample level cap. */
  protected _bloomMaxDownsampleLevels: number;
  /** @internal Bloom downsample resolution limit. */
  protected _bloomDownsampleLimit: number;
  /** @internal Bloom threshold. */
  protected _bloomThreshold: number;
  /** @internal Bloom threshold knee (soft thresholding). */
  protected _bloomThresholdKnee: number;
  /** @internal Bloom intensity. */
  protected _bloomIntensity: number;
  /** @internal */
  protected _bloomFilterRadius: number;
  /** @internal */
  protected _bloomKarisAverage: boolean;
  /** @internal Color adjustment enable flag (via post effect). */
  protected _colorAdjustEnabled: boolean;
  /** @internal Color adjustment post effect reference. */
  protected _postEffectColorAdjust: DRef<ColorAdjust>;
  /** @internal Color adjustment saturation. */
  protected _colorAdjustSaturation: number;
  /** @internal Color adjustment contrast. */
  protected _colorAdjustContrast: number;
  /** @internal Color adjustment hue (degrees). */
  protected _colorAdjustHue: number;
  /** @internal Color adjustment sharpen amount. */
  protected _colorAdjustSharpen: number;

  /** @internal FXAA enable flag (via post effect). */
  protected _FXAA: boolean;
  /** @internal FXAA post effect reference. */
  protected _postEffectFXAA: DRef<FXAA>;

  /** @internal TAA enable flag (via post effect). */
  protected _TAA: boolean;
  /** @internal TAA post effect reference. */
  protected _postEffectTAA: DRef<TAA>;
  /** @internal TAA debug mode (implementation-defined). */
  protected _TAADebug: number;
  /** @internal Mip bias added to material textures while TAA accumulates jittered frames. */
  protected _TAAMipBias: number;
  /** @internal Fraction of the output resolution the scene renders at. */
  protected _resolutionScale: number;
  /** @internal Cascaded shadow debug visualization flag. */
  protected _shadowDebugCascades: boolean;

  /** @internal SSR enable flag (via post effect). */
  protected _SSR: boolean;
  /** @internal SSR post effect reference. */
  protected _postEffectSSR: DRef<SSR>;
  /** @internal SSR parameter vector: (maxDistance, iterations, thickness, reserved). */
  protected _ssrParams: Vector4;
  /** @internal SSR roughness cutoff; above this SSR is suppressed. */
  protected _ssrMaxRoughness: number;
  /** @internal SSR roughness factor scaling. */
  protected _ssrRoughnessFactor: number;
  /** @internal SSR stride for ray marching. */
  protected _ssrStride: number;
  /** @internal Whether SSR thickness is computed automatically. */
  protected _ssrCalcThickness: boolean;
  /** @internal SSR blur scale. */
  protected _ssrBlurriness: number;
  /** @internal SSR blur depth cutoff. */
  protected _ssrBlurDepthCutoff: number;
  /** @internal SSR blur kernel size. */
  protected _ssrBlurKernelSize: number;
  /** @internal SSR Gaussian blur standard deviation. */
  protected _ssrBlurStdDev: number;
  /** @internal Whether SSR temporal accumulation is enabled. */
  protected _ssrTemporal: boolean;
  /** @internal SSR temporal blending weight in [0, 1]. */
  protected _ssrTemporalWeight: number;
  protected _ssrHalfResolution: boolean;
  protected _ssrBRDFBias: number;
  protected _ssrTraceMethod: SSRTraceMethod;
  /** @internal SSGI enable flag (via post effect). */
  protected _SSGI: boolean;
  /** @internal SSGI post effect reference. */
  protected _postEffectSSGI: DRef<SSGI>;
  /** @internal SSGI quality preset. */
  protected _ssgiQualityPreset: SSGIQualityPreset;
  /** @internal Resolved SSGI trace/denoise settings. */
  protected _ssgiResolvedSettings: SSGIResolvedSettings;
  /** @internal SSGI irradiance composite strength. */
  protected _ssgiIntensity: number;
  /** @internal Strength of the ambient occlusion traced alongside SSGI. */
  protected _ssgiAOIntensity: number;
  /** @internal Contrast curve of the SSGI ambient occlusion. */
  protected _ssgiAOPower: number;
  /** @internal Fraction of environment irradiance removed by an occluding hit. */
  protected _ssgiSkyOcclusion: number;
  /** @internal Maximum view-space ray distance. */
  protected _ssgiMaxDistance: number;
  /** @internal Ray hit thickness. */
  protected _ssgiThickness: number;
  /** @internal Linear trace stride. */
  protected _ssgiStride: number;
  /** @internal Firefly clamp applied to sampled radiance. */
  protected _ssgiMaxRayIntensity: number;
  /** @internal Whether SSGI temporal accumulation is enabled. */
  protected _ssgiTemporal: boolean;
  /** @internal Weight of valid reprojected irradiance. */
  protected _ssgiTemporalWeight: number;
  /** @internal Maximum linear-depth delta in scene units accepted by reprojection. */
  protected _ssgiDepthReject: number;
  /** @internal Minimum normal dot product accepted by reprojection. */
  protected _ssgiNormalReject: number;
  /** @internal SSS enable flag (via post effect). */
  protected _SSS: boolean;
  /** @internal SSS post effect reference. */
  protected _postEffectSSS: DRef<SSS>;
  /** @internal SSS blur scale in pixels per authored width unit. */
  protected _sssBlurScale: number;
  /** @internal High-level preset that resolves SSS blur quality controls. */
  protected _sssQualityPreset: SSSQualityPreset;
  /** @internal SSS composite strength. */
  protected _sssStrength: number;
  /** @internal SSS thin-shell transmission strength. */
  protected _sssTransmissionStrength: number;
  /** @internal SSS thin-shell transmission exponent. */
  protected _sssTransmissionPower: number;
  /** @internal SSS multi-scatter energy compensation. */
  protected _sssMultiScatter: number;
  /** @internal Cached runtime SSS settings after applying the quality preset. */
  protected _sssResolvedSettings: SSSResolvedSettings;
  /** @internal SSS debug visualization mode. */
  protected _sssDebugView: SSSDebugView;
  /** @internal Skin SSS post effect reference. */
  protected _postEffectPostSSS: DRef<PostSSS>;
  protected _SSSDebugOutput: SSSDebugOutput;
  /** @internal SSAO enable flag. */
  protected _SSAO: boolean;
  /** @internal SSAO occlusion radius in world units. */
  protected _SSAOOcclusionRadius: number;
  /** @internal SSAO bias (self-shadowing reduction). */
  protected _SSAOBias: number;
  /** @internal SSAO intensity. */
  protected _SSAOIntensity: number;
  /** @internal Deprecated SSAO blur depth cutoff, kept for the property only. */
  protected _SSAOBlurDepthCutoff: number;
  /** @internal Shows the screen-space ambient occlusion, see {@link Camera.SSAODebugView}. */
  protected _postEffectAOView: DRef<ScreenAOView>;
  /** @internal GTAO search quality. */
  protected _SSAOQuality: GTAOQuality;
  /** @internal GTAO thin occluder compensation. */
  protected _SSAOThickness: number;
  /** @internal Shows the GTAO term instead of the scene. */
  protected _SSAODebugView: boolean;

  /** @internal Pending GPU-pick promise (one-shot). */
  protected _pickResultPromise: Nullable<Promise<Nullable<PickResult>>>;
  /** @internal Resolver for the pending pick promise. */
  protected _pickResultResolve: Nullable<(result: Nullable<PickResult>) => void>;
  /** Whether the pending pick was drawn, its readback still running @internal */
  protected _pickIssued: boolean;
  /** @internal Last pick X position (viewport-relative). */
  protected _pickPosX: number;
  /** @internal Last pick Y position (viewport-relative). */
  protected _pickPosY: number;
  /** @internal Last resolved pick result (optional cache). */
  protected _pickResult: Nullable<PickResult>;
  /** @internal Pending visibility measurement, see measureVisibilityAsync */
  protected _visibilityPromise: Nullable<Promise<Nullable<ObjectVisibilityStats>>>;
  /** @internal Pending exposure measurement, see meterExposureAsync */
  protected _exposureMeterPromise: Nullable<Promise<Nullable<ExposureMeterReading>>>;
  /** @internal Resolver of the pending visibility measurement */
  protected _visibilityResolve: Nullable<(result: Nullable<ObjectVisibilityStats>) => void>;
  /** Whether the pending visibility measurement was drawn, its readback still running @internal */
  protected _visibilityIssued: boolean;

  /** @internal Current jitter value in clip space (x, y). */
  protected _jitterValue: Vector2;
  /** @internal Previous frame’s jitter value. */
  protected _prevJitterValue: Nullable<Vector2>;
  /** @internal Current jittered VP matrix. */
  protected _jitteredVPMatrix: Matrix4x4;
  /** @internal Inverse of the current jittered VP matrix. */
  protected _jitteredInvVPMatrix: Matrix4x4;
  /** @internal Previous frame’s non-jittered VP matrix. */
  protected _prevVPMatrix: Nullable<Matrix4x4>;
  /** @internal Previous frame’s camera world position. */
  protected _prevPosition: Nullable<Vector3>;
  /** @internal Previous frame’s jittered VP matrix. */
  protected _prevJitteredVPMatrix: Nullable<Matrix4x4>;
  /** @internal Post-processing compositor attached to this camera. */
  protected _compositor: Compositor;
  /** @internal Pointer interaction rectangle in css pixels (relative to canvas) */
  protected _interactionRect: Nullable<[left: number, top: number, width: number, height: number]>;
  /** @internal captured by which mouse button (-1 if not captured) */
  protected _capturedButton: number;
  /**
   * Creates a new camera node.
   *
   * Initializes projection/view matrices, temporal fields, controller linkage, and
   * builds the default post-processing pipeline on the internal compositor.
   *
   * @param scene - The scene that owns this camera.
   * @param projectionMatrix - Optional projection matrix to initialize with.
   */
  constructor(scene: Nullable<Scene>, projectionMatrix?: Matrix4x4) {
    super(scene);
    this._projMatrix = projectionMatrix || Matrix4x4.identity();
    this._invProjMatrix = Matrix4x4.invert(this._projMatrix);
    this._viewMatrix = Matrix4x4.identity();
    this._viewProjMatrix = Matrix4x4.identity();
    this._invViewProjMatrix = Matrix4x4.identity();
    this._clipPlane = null;
    this._clearColor = new Vector4(0, 0, 0, 1);
    this._clearDepth = DEPTH_CLEAR_VALUE;
    this._clearStencil = 0;
    this._dirty = true;
    this._controller = null;
    this._viewport = null;
    this._adaptedViewport = null;
    this._adaptedRelativeViewport = null;
    this._adaptedVersion = 0;
    this._scissor = null;
    this._clipMask = 0;
    this._frustum = null;
    this._frustumV = null;
    this._oit = new DRef();
    this._oitMode = 'none';
    this._oitABufferLayers = 20;
    this._oitDualDepthPeels = 8;
    this._depthPrePass = false;
    this._renderPath = 'forward';
    this._screenAdapter = new ScreenAdapter();
    this._adapted = false;
    this._HiZ = false;
    this._HiZNearest = false;
    this._screenSpaceShadowMask = true;
    this._contactShadows = true;
    this._HDR = true;
    this._toneMap = true;
    this._postEffectTonemap = new DRef();
    this._tonemapExposure = 1;
    this._aperture = 16;
    this._shutterSpeed = 1 / 125;
    this._ISO = 100;
    this._exposureCompensation = 0;
    this._exposureMode = 'physicalCamera';
    // Sunny 16, as the default aperture, shutter time and ISO
    this._exposureEV100 = 15;
    this._toneMapOperator = 'aces';
    this._whiteBalanceTemperature = 6500;
    this._whiteBalanceTint = 0;
    this._autoExposure = false;
    this._autoExposureMode = 'perceptual';
    this._autoExposureMinEV100 = -10;
    this._autoExposureMaxEV100 = 20;
    this._autoExposureBias = 0;
    this._autoExposureLowPercent = 10;
    this._autoExposureHighPercent = 90;
    this._autoExposureCurve = Tonemap.createDefaultAutoExposureCurve();
    this._autoExposureSpeedUp = 3;
    this._autoExposureSpeedDown = 1;
    this._localExposureHighlightContrast = 0.8;
    this._localExposureShadowContrast = 0.8;
    this._localExposureDetailStrength = 1;
    this._localExposureBlurredLuminanceBlend = 0.6;
    this._localExposureBlurredLuminanceKernelSizePercent = 50;
    this._localExposureMiddleGreyBias = 0;
    this._localExposureHighlightThreshold = 0;
    this._localExposureShadowThreshold = 0;
    this._localExposureHighlightThresholdStrength = 1;
    this._localExposureShadowThresholdStrength = 1;
    this._localExposureResolution = 'quarter';
    this._preExposure = 1;
    this._preExposureFrame = -1;
    this._historyPreExposure = 0;
    this._historyPreExposureCorrection = 1;
    this._historyPreExposureCorrectionFrame = -1;
    this._postProcessingLightingMode = null;
    this._motionBlur = false;
    this._postEffectMotionBlur = new DRef();
    this._motionBlurStrength = 1;
    this._motionBlurShutterBias = 0.5;
    this._motionBlurMaxLength = 40;
    this._bloom = false;
    this._postEffectBloom = new DRef();
    this._bloomMaxDownsampleLevels = 4;
    this._bloomDownsampleLimit = 32;
    this._bloomThreshold = 0.8;
    this._bloomThresholdKnee = 0;
    this._bloomIntensity = 1;
    this._bloomFilterRadius = 1;
    this._bloomKarisAverage = true;
    this._colorAdjustEnabled = false;
    this._postEffectColorAdjust = new DRef();
    this._colorAdjustSaturation = 1;
    this._colorAdjustContrast = 1;
    this._colorAdjustHue = 0;
    this._colorAdjustSharpen = 0;
    this._FXAA = false;
    this._postEffectFXAA = new DRef();
    this._TAA = false;
    this._postEffectTAA = new DRef();
    this._TAADebug = 0;
    this._TAAMipBias = 0;
    this._resolutionScale = 1;
    this._shadowDebugCascades = false;
    this._SSR = false;
    this._postEffectSSR = new DRef();
    this._ssrParams = new Vector4(64, 96, 0.9, 0);
    this._ssrMaxRoughness = 0.55;
    this._ssrRoughnessFactor = 1;
    this._ssrStride = 1;
    this._ssrCalcThickness = false;
    this._ssrBlurriness = 0.008;
    this._ssrBlurDepthCutoff = 2;
    this._ssrBlurKernelSize = 5;
    this._ssrBlurStdDev = 4;
    this._ssrTemporal = true;
    this._ssrTemporalWeight = 0.95;
    this._ssrHalfResolution = true;
    this._ssrBRDFBias = 0.3;
    this._ssrTraceMethod = 'march';
    this._SSGI = false;
    this._postEffectSSGI = new DRef();
    this._ssgiQualityPreset = 'quality';
    const defaultSSGIQualityPreset = SSGI_QUALITY_PRESET_SETTINGS.quality;
    this._ssgiResolvedSettings = { ...defaultSSGIQualityPreset };
    this._ssgiIntensity = 0.7;
    this._ssgiAOIntensity = 0.8;
    this._ssgiAOPower = 1;
    this._ssgiSkyOcclusion = 1;
    this._ssgiMaxDistance = 32;
    this._ssgiThickness = 0.5;
    this._ssgiStride = 1;
    this._ssgiMaxRayIntensity = 10;
    this._ssgiTemporal = true;
    this._ssgiTemporalWeight = 0.94;
    this._ssgiDepthReject = 0.5;
    this._ssgiNormalReject = 0.75;
    this._SSS = false;
    this._postEffectSSS = new DRef();
    this._sssBlurScale = SSS_DEFAULT_SETTINGS.blurScale;
    this._sssQualityPreset = 'balanced';
    this._sssStrength = SSS_DEFAULT_SETTINGS.strength;
    this._sssTransmissionStrength = SSS_DEFAULT_SETTINGS.transmissionStrength;
    this._sssTransmissionPower = SSS_DEFAULT_SETTINGS.transmissionPower;
    this._sssMultiScatter = SSS_DEFAULT_SETTINGS.multiScatter;
    const defaultSSSQualityPreset = SSS_QUALITY_PRESET_SETTINGS.balanced;
    this._sssResolvedSettings = {
      halfRes: defaultSSSQualityPreset.halfRes,
      blurKernelSize: defaultSSSQualityPreset.blurKernelSize,
      blurStdDev: defaultSSSQualityPreset.blurStdDev,
      blurDepthCutoff: defaultSSSQualityPreset.blurDepthCutoff,
      normalCutoff: defaultSSSQualityPreset.normalCutoff
    };
    this.updateSSSResolvedSettings();
    this._sssDebugView = 'none';
    this._postEffectPostSSS = new DRef();
    this._SSSDebugOutput = 'none';
    this._SSAO = false;
    this._SSAOOcclusionRadius = 0.25;
    this._SSAOBias = 0.05;
    this._SSAOIntensity = 1;
    this._SSAOBlurDepthCutoff = 2;
    this._postEffectAOView = new DRef();
    this._SSAOQuality = 'auto';
    this._SSAOThickness = 0;
    this._SSAODebugView = false;
    this._pickResult = null;
    this._commandBufferReuse = true;
    this._lodDistanceScale = 1;
    this._wireframe = false;
    this._lodColoration = false;
    this._shadowCacheView = false;
    this._jitteredVPMatrix = new Matrix4x4();
    this._jitteredInvVPMatrix = new Matrix4x4();
    this._jitterValue = new Vector2(0, 0);
    this._prevVPMatrix = null;
    this._prevPosition = null;
    this._prevJitteredVPMatrix = null;
    this._prevJitterValue = null;
    this._pickResultPromise = null;
    this._pickResultResolve = null;
    this._pickIssued = false;
    this._visibilityPromise = null;
    this._exposureMeterPromise = null;
    this._visibilityResolve = null;
    this._visibilityIssued = false;
    this._pickPosX = 0;
    this._pickPosY = 0;
    this._compositor = new Compositor();
    this._capturedButton = -1;
    this._interactionRect = null;
    this.updatePostProcessing();
    if (scene && !scene.mainCamera) {
      scene.mainCamera = this;
    }
  }
  /**
   * The compositor that owns and runs the camera's post-processing chain.
   */
  get compositor() {
    return this._compositor;
  }
  /**
   * Pointer interaction rectangle in css pixels (relative to canvas)
   */
  get interactionRect() {
    return this._interactionRect;
  }
  set interactionRect(rect) {
    this._interactionRect = rect;
  }
  /**
   * Framebuffer clear color, or `null` to disable.
   */
  get clearColor() {
    return this._clearColor;
  }
  set clearColor(v) {
    this._clearColor = v?.clone() ?? null;
  }
  /**
   * Framebuffer stencil clear value, disabled when null. Default is 0.
   */
  get clearDepth() {
    return this._clearDepth;
  }
  set clearDepth(v) {
    this._clearDepth = v;
  }
  /**
   * Framebuffer stencil clear value, disabled when null. Default is 0.
   */
  get clearStencil() {
    return this._clearStencil;
  }
  set clearStencil(v) {
    this._clearStencil = v;
  }
  /**
   * Whether Hi-Z acceleration is enabled.
   *
   * Often improves SSR performance with little quality impact when supported.
   */
  get HiZ() {
    return this._HiZ;
  }
  set HiZ(val) {
    this._HiZ = !!val;
  }
  /**
   * Whether the Hi-Z pyramid carries its nearest-depth channel.
   *
   * The pyramid's own channel answers "what is the farthest thing in this screen
   * region", which is what occlusion and ray marching want; this one answers
   * "what is the nearest", which is what a proximity query wants. It doubles the
   * pyramid's bandwidth, so it is off unless something asks for it.
   *
   * Materials that query it - water's shoreline foam - turn it on by themselves,
   * the way a transmissive material turns on the scene colour copy, so this only
   * has to be set to force the channel on for something the renderer cannot see
   * coming.
   */
  get HiZNearest() {
    return this._HiZNearest;
  }
  set HiZNearest(val) {
    this._HiZNearest = !!val;
  }
  /**
   * Whether the screen-space shadow mask is enabled.
   *
   * When enabled, shadow-casting lights are lit through the clustered pass and
   * sample a pre-rendered screen-space shadow mask instead of each casting an
   * additional full-scene additive light pass. Requires the depth prepass
   * (always on in Forward+).
   */
  get screenSpaceShadowMask() {
    return this._screenSpaceShadowMask;
  }
  set screenSpaceShadowMask(val) {
    this._screenSpaceShadowMask = !!val;
  }
  /**
   * Whether lights with a non-zero {@link PunctualLight.contactShadowLength}
   * trace contact shadows.
   *
   * Contact shadows are traced inside the screen-space shadow mask, so they
   * also require {@link Camera.screenSpaceShadowMask}.
   */
  get contactShadows() {
    return this._contactShadows;
  }
  set contactShadows(val) {
    this._contactShadows = !!val;
  }
  /**
   * Render path used by the scene renderer.
   */
  get renderPath() {
    return this._renderPath;
  }
  set renderPath(_val: RenderPath) {
    this._renderPath = 'forward';
  }
  /**
   * Whether HDR backbuffer is enabled.
   *
   * Tonemap should be disabled when not using HDR backbuffer.
   */
  get HDR() {
    return this._HDR;
  }
  set HDR(val) {
    this._HDR = !!val;
  }
  /**
   * Whether tonemapping is enabled via the post effect.
   */
  get toneMap() {
    return this._postEffectTonemap.get()!.enabled;
  }
  set toneMap(val) {
    this._postEffectTonemap.get()!.enabled = !!val;
  }
  /**
   * Whether motion blur is enabled via the post effect.
   */
  get motionBlur() {
    return this._postEffectMotionBlur.get()!.enabled;
  }
  set motionBlur(val) {
    this._postEffectMotionBlur.get()!.enabled = !!val;
  }
  /** Motion blur strength */
  get motionBlurStrength() {
    return this._motionBlurStrength;
  }
  set motionBlurStrength(val) {
    this._motionBlurStrength = val;
    if (this._postEffectMotionBlur.get()) {
      this._postEffectMotionBlur.get()!.strength = this._motionBlurStrength;
    }
  }
  /**
   * How much of the motion blur streak lies ahead of where an object is now,
   * as a fraction of its length. 0 trails the streak fully behind the object,
   * 0.5 (the default) centres it. See {@link MotionBlur.shutterBias}.
   */
  get motionBlurShutterBias() {
    return this._motionBlurShutterBias;
  }
  set motionBlurShutterBias(val) {
    this._motionBlurShutterBias = val;
    if (this._postEffectMotionBlur.get()) {
      this._postEffectMotionBlur.get()!.shutterBias = val;
      // The effect clamps; read it back so the camera and the effect cannot
      // disagree about what was actually applied.
      this._motionBlurShutterBias = this._postEffectMotionBlur.get()!.shutterBias;
    }
  }
  /**
   * Longest motion blur streak, in pixels at render resolution. This is the
   * ceiling {@link Camera.motionBlurStrength} runs into; raising it costs
   * samples in proportion. See {@link MotionBlur.maxBlurLength}.
   */
  get motionBlurMaxLength() {
    return this._motionBlurMaxLength;
  }
  set motionBlurMaxLength(val) {
    this._motionBlurMaxLength = val;
    if (this._postEffectMotionBlur.get()) {
      this._postEffectMotionBlur.get()!.maxBlurLength = val;
      // The effect clamps; read it back so the camera and the effect cannot
      // disagree about what was actually applied.
      this._motionBlurMaxLength = this._postEffectMotionBlur.get()!.maxBlurLength;
    }
  }
  /**
   * Gets whether Bloom is enabled.
   */
  get bloom() {
    return this._postEffectBloom.get()!.enabled;
  }
  set bloom(val) {
    this._postEffectBloom.get()!.enabled = !!val;
  }
  /**
   * Maximum bloom downsample levels
   */
  get bloomMaxDownsampleLevels() {
    return this._bloomMaxDownsampleLevels;
  }
  set bloomMaxDownsampleLevels(val) {
    this._bloomMaxDownsampleLevels = val;
    if (this._postEffectBloom.get()) {
      this._postEffectBloom.get()!.maxDownsampleLevel = val;
    }
  }
  /**
   * Bloom downsample limit
   */
  get bloomDownsampleLimit() {
    return this._bloomDownsampleLimit;
  }
  set bloomDownsampleLimit(val) {
    this._bloomDownsampleLimit = val;
    if (this._postEffectBloom.get()) {
      this._postEffectBloom.get()!.downsampleLimit = val;
    }
  }
  /**
   * Bloom threshold
   */
  get bloomThreshold() {
    return this._bloomThreshold;
  }
  set bloomThreshold(val) {
    this._bloomThreshold = val;
    if (this._postEffectBloom.get()) {
      this._postEffectBloom.get()!.threshold = val;
    }
  }
  /**
   * Bloom threshold knee
   */
  get bloomThresholdKnee() {
    return this._bloomThresholdKnee;
  }
  set bloomThresholdKnee(val) {
    this._bloomThresholdKnee = val;
    if (this._postEffectBloom.get()) {
      this._postEffectBloom.get()!.thresholdKnee = val;
    }
  }
  /**
   * Bloom intensity
   */
  get bloomIntensity() {
    return this._bloomIntensity;
  }
  set bloomIntensity(val) {
    this._bloomIntensity = val;
    if (this._postEffectBloom.get()) {
      this._postEffectBloom.get()!.intensity = val;
    }
  }
  /**
   * Radius of the tent filter used to upsample the bloom pyramid, in source texels.
   *
   * @remarks
   * See {@link Bloom.filterRadius}. 1 is the natural width; raising it softens the halo but past
   * ~2 the tent's taps stop overlapping and a grid pattern reappears.
   */
  get bloomFilterRadius() {
    return this._bloomFilterRadius;
  }
  set bloomFilterRadius(val) {
    this._bloomFilterRadius = Math.max(0, val);
    if (this._postEffectBloom.get()) {
      this._postEffectBloom.get()!.filterRadius = this._bloomFilterRadius;
    }
  }
  /**
   * Whether the first bloom downsample uses the Karis average to suppress fireflies.
   *
   * @remarks
   * See {@link Bloom.karisAverage}. On by default; costs a little halo reach in exchange for
   * stability on high-frequency speculars. Legacy lighting only: physical lighting always averages
   * linearly.
   */
  get bloomKarisAverage() {
    return this._bloomKarisAverage;
  }
  set bloomKarisAverage(val) {
    this._bloomKarisAverage = !!val;
    if (this._postEffectBloom.get()) {
      this._postEffectBloom.get()!.karisAverage = this._bloomKarisAverage;
    }
  }
  /**
   * Whether tone mapping dithers its result before the 8-bit write.
   *
   * @remarks
   * See {@link Tonemap.dither}. On by default; removes the banding shallow gradients such as bloom
   * halos otherwise show once quantized. Turn it off for reproducible pixel captures.
   */
  get toneMapDither() {
    return this._postEffectTonemap.get()!.dither;
  }
  set toneMapDither(val) {
    this._postEffectTonemap.get()!.dither = !!val;
  }
  /** Whether color adjustment is enabled. */
  get colorAdjust() {
    return this._postEffectColorAdjust.get()!.enabled;
  }
  set colorAdjust(val) {
    this._postEffectColorAdjust.get()!.enabled = !!val;
  }
  /** Color adjustment saturation, 1 means unchanged. */
  get colorAdjustSaturation() {
    return this._colorAdjustSaturation;
  }
  set colorAdjustSaturation(val) {
    this._colorAdjustSaturation = val;
    if (this._postEffectColorAdjust.get()) {
      this._postEffectColorAdjust.get()!.saturation = val;
    }
  }
  /** Color adjustment contrast, 1 means unchanged. */
  get colorAdjustContrast() {
    return this._colorAdjustContrast;
  }
  set colorAdjustContrast(val) {
    this._colorAdjustContrast = val;
    if (this._postEffectColorAdjust.get()) {
      this._postEffectColorAdjust.get()!.contrast = val;
    }
  }
  /** Color adjustment hue in degrees. */
  get colorAdjustHue() {
    return this._colorAdjustHue;
  }
  set colorAdjustHue(val) {
    this._colorAdjustHue = val;
    if (this._postEffectColorAdjust.get()) {
      this._postEffectColorAdjust.get()!.hue = val;
    }
  }
  /**
   * Color adjustment sharpen amount, 0 means disabled. With tone mapping on, edges against much
   * brighter areas are left unsharpened.
   */
  get colorAdjustSharpen() {
    return this._colorAdjustSharpen;
  }
  set colorAdjustSharpen(val) {
    this._colorAdjustSharpen = val;
    if (this._postEffectColorAdjust.get()) {
      this._postEffectColorAdjust.get()!.sharpen = val;
    }
  }
  /**
   * Gets whether FXAA is enabled.
   */
  get FXAA() {
    return this._postEffectFXAA.get()!.enabled;
  }
  set FXAA(val) {
    this._postEffectFXAA.get()!.enabled = !!val;
  }
  /**
   * Tonemap exposure
   */
  get toneMapExposure() {
    return this._tonemapExposure;
  }
  set toneMapExposure(val) {
    // syncPostProcessingMode() re-uploads the resolved exposure every frame, so this only needs to
    // record the authored value. Legacy scenes read it back verbatim; physical scenes ignore it.
    this._tonemapExposure = val;
  }
  /**
   * Curve that maps the exposed scene to the display, see {@link ToneMapOperator} and
   * {@link Tonemap.operator}. Default `'aces'`
   */
  get toneMapOperator(): ToneMapOperator {
    return this._toneMapOperator;
  }
  set toneMapOperator(val: ToneMapOperator) {
    this._toneMapOperator = val === 'agx' || val === 'neutral' ? val : 'aces';
  }
  /**
   * Colour temperature, in kelvin, of the light that is to show white, see
   * {@link Tonemap.whiteBalanceTemperature}: lower values cool the image, higher ones warm it.
   * Default 6500, which leaves the image as it is
   */
  get whiteBalanceTemperature() {
    return this._whiteBalanceTemperature;
  }
  set whiteBalanceTemperature(val: number) {
    this._whiteBalanceTemperature = Math.min(Math.max(Number(val) || 6500, 1000), 15000);
  }
  /**
   * Green to magenta shift of the white balance, -1..1, see {@link Tonemap.whiteBalanceTint}:
   * positive values add magenta to the image. Default 0
   */
  get whiteBalanceTint() {
    return this._whiteBalanceTint;
  }
  set whiteBalanceTint(val: number) {
    this._whiteBalanceTint = Math.min(Math.max(Number(val) || 0, -1), 1);
  }
  /**
   * Where the manual exposure comes from in physical lighting, see {@link CameraExposureMode}.
   * Default `'physicalCamera'`
   */
  get exposureMode(): CameraExposureMode {
    return this._exposureMode;
  }
  set exposureMode(val: CameraExposureMode) {
    this._exposureMode = val === 'ev100' ? 'ev100' : 'physicalCamera';
  }
  /**
   * EV100 of the manual exposure in the `'ev100'` {@link Camera.exposureMode}: the higher, the
   * darker the image, one stop per unit; 15 suits a sunny day, 7 a lit room, -4 a moonlit night.
   * Default 15
   */
  get exposureEV100() {
    return this._exposureEV100;
  }
  set exposureEV100(val: number) {
    if (Number.isFinite(val)) {
      this._exposureEV100 = val;
    }
  }
  /**
   * Lens aperture as an f-number. With the shutter time and ISO it sets the exposure in the
   * `'physicalCamera'` {@link Camera.exposureMode}; nothing else reads it.
   */
  get aperture() {
    return this._aperture;
  }
  set aperture(val: number) {
    this._aperture = Math.max(0.0001, val);
  }
  /** Shutter-open time in seconds. */
  get shutterSpeed() {
    return this._shutterSpeed;
  }
  set shutterSpeed(val: number) {
    this._shutterSpeed = Math.max(0.000001, val);
  }
  /** Sensor sensitivity in ISO units. */
  get ISO() {
    return this._ISO;
  }
  set ISO(val: number) {
    this._ISO = Math.max(0.0001, val);
  }
  /** Exposure compensation in stops (EV). */
  get exposureCompensation() {
    return this._exposureCompensation;
  }
  set exposureCompensation(val: number) {
    this._exposureCompensation = val;
  }
  /**
   * Whether the exposure adapts to the brightness of the view, like an eye or a camera.
   *
   * @remarks
   * Meters the view every frame (centre-weighted histogram of the log luminance, averaged between
   * {@link Camera.autoExposureLowPercent} and {@link Camera.autoExposureHighPercent}) and moves the
   * exposure towards the one {@link Camera.autoExposureMode} picks for that luminance, clamped to
   * {@link Camera.autoExposureMinEV100} and {@link Camera.autoExposureMaxEV100}, then offset by
   * {@link Camera.autoExposureBias}. The camera's own exposure (aperture, shutter, ISO and
   * compensation in physical lighting, {@link Camera.toneMapExposure} in legacy) then no longer
   * changes the image; it only starts the adaptation. Needs tone mapping. Default false.
   */
  get autoExposure() {
    return this._autoExposure;
  }
  set autoExposure(val: boolean) {
    this._autoExposure = !!val;
  }
  /**
   * How auto exposure decides how bright a view looks, see {@link AutoExposureMode}. Default
   * `'perceptual'`
   */
  get autoExposureMode(): AutoExposureMode {
    return this._autoExposureMode;
  }
  set autoExposureMode(val: AutoExposureMode) {
    this._autoExposureMode = val === 'curve' ? 'curve' : 'perceptual';
  }
  /**
   * Darkest view auto exposure still adapts to, as the EV100 of its average luminance: darker
   * views are exposed as this one and look darker. Default -10
   */
  get autoExposureMinEV100() {
    return this._autoExposureMinEV100;
  }
  set autoExposureMinEV100(val: number) {
    this._autoExposureMinEV100 = val;
  }
  /**
   * Brightest view auto exposure still adapts to, as the EV100 of its average luminance: brighter
   * views are exposed as this one and look brighter. Default 20
   */
  get autoExposureMaxEV100() {
    return this._autoExposureMaxEV100;
  }
  set autoExposureMaxEV100(val: number) {
    this._autoExposureMaxEV100 = val;
  }
  /** Stops added to the exposure auto exposure settles on; positive brightens. Default 0 */
  get autoExposureBias() {
    return this._autoExposureBias;
  }
  set autoExposureBias(val: number) {
    this._autoExposureBias = val;
  }
  /**
   * Percentile of the view's metered brightness below which its darkest part is left out of the
   * average auto exposure adapts to, so that dark corners and shadows do not brighten the view.
   * 0 to 100, default 10
   */
  get autoExposureLowPercent() {
    return this._autoExposureLowPercent;
  }
  set autoExposureLowPercent(val: number) {
    this._autoExposureLowPercent = Math.min(Math.max(Number(val) || 0, 0), 100);
  }
  /**
   * Percentile of the view's metered brightness above which its brightest part is left out of the
   * average auto exposure adapts to, so that lights, the sun and patches of sky do not darken the
   * view. 0 to 100, default 90
   */
  get autoExposureHighPercent() {
    return this._autoExposureHighPercent;
  }
  set autoExposureHighPercent(val: number) {
    this._autoExposureHighPercent = Math.min(Math.max(Number(val) || 0, 0), 100);
  }
  /**
   * Stops added to the exposure for the brightness of the view, in both
   * {@link Camera.autoExposureMode}s: the curve's input is the EV100 of the view's average
   * luminance, its output the stops. Null adds none. Defaults to
   * {@link Tonemap.createDefaultAutoExposureCurve}, which leaves views from EV100 8 up as they are
   * and darkens dimmer ones progressively
   */
  get autoExposureCurve(): Nullable<Interpolator> {
    return this._autoExposureCurve;
  }
  set autoExposureCurve(val: Nullable<Interpolator>) {
    this._autoExposureCurve = val ?? null;
  }
  /** How fast auto exposure adapts to a brighter view, as an exponential rate per second. Default 3 */
  get autoExposureSpeedUp() {
    return this._autoExposureSpeedUp;
  }
  set autoExposureSpeedUp(val: number) {
    this._autoExposureSpeedUp = Math.max(0, val);
  }
  /** How fast auto exposure adapts to a darker view, as an exponential rate per second. Default 1 */
  get autoExposureSpeedDown() {
    return this._autoExposureSpeedDown;
  }
  set autoExposureSpeedDown(val: number) {
    this._autoExposureSpeedDown = Math.max(0, val);
  }
  /**
   * Local exposure, highlights: how much of the brightness of large regions brighter than the
   * exposure's mid level stays, 1 keeping all of it (off) and 0 bringing them down to it. Local
   * exposure runs when either contrast or the detail strength is not 1, see
   * {@link Tonemap.localExposureHighlightContrast}. Default 0.8
   */
  get localExposureHighlightContrast() {
    return this._localExposureHighlightContrast;
  }
  set localExposureHighlightContrast(val: number) {
    this._localExposureHighlightContrast = val;
  }
  /**
   * Local exposure, shadows: how much of the darkness of large regions darker than the mid level
   * stays, 1 keeping all of it (off) and 0 lifting them to it. Default 0.8
   */
  get localExposureShadowContrast() {
    return this._localExposureShadowContrast;
  }
  set localExposureShadowContrast(val: number) {
    this._localExposureShadowContrast = val;
  }
  /**
   * Local exposure: scale of the detail on top of the regions' brightness. Default 1
   */
  get localExposureDetailStrength() {
    return this._localExposureDetailStrength;
  }
  set localExposureDetailStrength(val: number) {
    this._localExposureDetailStrength = val;
  }
  /**
   * Local exposure: share of the wide blur against the edge-preserving grid. Default 0.6
   */
  get localExposureBlurredLuminanceBlend() {
    return this._localExposureBlurredLuminanceBlend;
  }
  set localExposureBlurredLuminanceBlend(val: number) {
    this._localExposureBlurredLuminanceBlend = val;
  }
  /**
   * Local exposure: diameter of the wide blur, in percent of the view's width. Default 50
   */
  get localExposureBlurredLuminanceKernelSizePercent() {
    return this._localExposureBlurredLuminanceKernelSizePercent;
  }
  set localExposureBlurredLuminanceKernelSizePercent(val: number) {
    this._localExposureBlurredLuminanceKernelSizePercent = val;
  }
  /**
   * Local exposure: stops added to the mid level regions are pulled towards. Default 0
   */
  get localExposureMiddleGreyBias() {
    return this._localExposureMiddleGreyBias;
  }
  set localExposureMiddleGreyBias(val: number) {
    this._localExposureMiddleGreyBias = val;
  }
  /**
   * Local exposure: stops above the mid level left unscaled. Default 0
   */
  get localExposureHighlightThreshold() {
    return this._localExposureHighlightThreshold;
  }
  set localExposureHighlightThreshold(val: number) {
    this._localExposureHighlightThreshold = val;
  }
  /**
   * Local exposure: stops below the mid level left unscaled. Default 0
   */
  get localExposureShadowThreshold() {
    return this._localExposureShadowThreshold;
  }
  set localExposureShadowThreshold(val: number) {
    this._localExposureShadowThreshold = val;
  }
  /**
   * Local exposure: how hard the highlight threshold cuts in, 1 at once. Default 1
   */
  get localExposureHighlightThresholdStrength() {
    return this._localExposureHighlightThresholdStrength;
  }
  set localExposureHighlightThresholdStrength(val: number) {
    this._localExposureHighlightThresholdStrength = val;
  }
  /**
   * Local exposure: how hard the shadow threshold cuts in, 1 at once. Default 1
   */
  get localExposureShadowThresholdStrength() {
    return this._localExposureShadowThresholdStrength;
  }
  set localExposureShadowThresholdStrength(val: number) {
    this._localExposureShadowThresholdStrength = val;
  }
  /**
   * Local exposure: resolution the scene is read at, see {@link LocalExposureResolution}.
   * Default 'quarter'
   */
  get localExposureResolution(): LocalExposureResolution {
    return this._localExposureResolution;
  }
  set localExposureResolution(val: LocalExposureResolution) {
    this._localExposureResolution = val === 'half' ? 'half' : 'quarter';
  }
  /** Makes auto exposure settle on the next frame at once instead of adapting, after a cut. */
  resetAutoExposure() {
    this._postEffectTonemap.get()?.resetAutoExposure();
  }
  /**
   * Exposure the lighting of this frame is multiplied by before it is rendered in physical
   * lighting (legacy lighting uses 1): {@link Camera.exposure}, or with auto exposure the exposure
   * it has adapted to, read back from the GPU a few frames late. Following the adaptation keeps a
   * night as close to 1 in the half float targets as a day; the tone mapping makes up the
   * difference to the exposure of the moment. Fixed for a frame on its first read.
   * @internal
   */
  get preExposure(): number {
    const frame = getDevice().frameInfo.frameCounter;
    if (frame !== this._preExposureFrame) {
      this._preExposureFrame = frame;
      const tonemap = this._autoExposure ? this._postEffectTonemap.get() : null;
      this._preExposure = (tonemap?.enabled ? tonemap.adaptedExposure : null) ?? this.exposure;
    }
    return this._preExposure;
  }
  /**
   * Ratio of the pre-exposure of the frame being rendered to the one of the last frame this camera
   * rendered, which temporal histories multiply what they kept by so it blends at this frame's
   * exposure. 1 outside {@link Camera.render}.
   * @internal
   */
  get historyPreExposureCorrection(): number {
    return this._historyPreExposureCorrectionFrame === getDevice().frameInfo.frameCounter
      ? this._historyPreExposureCorrection
      : 1;
  }
  /**
   * EV100 of the manual exposure before {@link Camera.exposureCompensation}: {@link Camera.exposureEV100}
   * in the `'ev100'` {@link Camera.exposureMode}, otherwise the photographic EV100 of the aperture,
   * shutter time and ISO.
   */
  get EV100() {
    return this._exposureMode === 'ev100'
      ? this._exposureEV100
      : calculateEV100(this._aperture, this._shutterSpeed, this._ISO);
  }
  /** Scene-linear physical exposure multiplier, including exposure compensation. */
  get exposure() {
    return calculateExposureFromEV100(this.EV100, this._exposureCompensation);
  }
  /**
   * Gets whether TAA is enabled.
   */
  get TAA() {
    return this._postEffectTAA.get()!.enabled;
  }
  set TAA(val) {
    this._postEffectTAA.get()!.enabled = !!val;
  }
  /**
   * Gets the debug flag for TAA
   */
  get TAADebug() {
    return this._TAADebug;
  }
  set TAADebug(val) {
    this._TAADebug = val;
  }
  /**
   * Mip bias added to material textures while TAA is on, -2 to 0. Default 0.
   *
   * @remarks
   * The jittered frames TAA accumulates sample each pixel at many points, so the reconstruction
   * filters the image as supersampling would; textures sampled at the mip a single sample's
   * footprint picks are filtered once more, which softens them. A negative bias picks finer mips
   * and leaves the filtering to the accumulation, at the cost of more shimmer in the jittered
   * frames, which the history then has to average out. Added to the bias of a reduced
   * {@link Camera.resolutionScale}; unused without TAA.
   */
  get TAAMipBias() {
    return this._TAAMipBias;
  }
  set TAAMipBias(val: number) {
    this._TAAMipBias = Math.min(Math.max(Number(val) || 0, -2), 0);
  }
  /**
   * Fraction of the output resolution the scene renders at, 0.25 to 1. Default 1.
   *
   * @remarks
   * Below 1 every scene pass and the effects ahead of TAA (SSAO, SSGI, SSR, SSS) run at the
   * output size times this, which takes their cost down with the square of it: 0.67 renders 45%
   * of the pixels. {@link Camera.TAA} then accumulates the jittered frames into a history at the
   * full output size, recovering most of the detail, and the effects after it (motion blur,
   * bloom, tone mapping, FXAA) run at the output size. Without TAA the image is stretched up
   * bilinearly instead. The output is the camera viewport, or the drawing buffer, which the
   * device pixel ratio sizes.
   */
  get resolutionScale() {
    return this._resolutionScale;
  }
  set resolutionScale(val: number) {
    this._resolutionScale = Math.min(Math.max(Number(val) || 1, 0.25), 1);
  }
  /**
   * Enables cascade debug visualization for directional shadows.
   */
  get shadowDebugCascades() {
    return this._shadowDebugCascades;
  }
  set shadowDebugCascades(val) {
    this._shadowDebugCascades = !!val;
  }
  /**
   * Gets whether Screen Space Reflections (SSR) is enabled.
   *
   * @remarks
   * An upper bound rather than a command: the effect runs in a frame only when this is
   * on and the frame draws a surface whose material receives SSR
   * (`MeshMaterial.receiveSSR`).
   */
  get SSR() {
    return this._SSR;
  }
  set SSR(val) {
    this._SSR = !!val;
  }
  /**
   * Switches the reflection effect on or off for the coming frame.
   *
   * @remarks
   * Driven by the render graph: on when {@link Camera.SSR} is and the frame draws a
   * surface that receives screen-space reflections.
   *
   * @internal
   */
  setSSRActive(active: boolean) {
    const effect = this._postEffectSSR.get();
    if (effect) {
      effect.enabled = active;
    }
  }
  /** Gets whether Screen Space Global Illumination is enabled for this camera. */
  get SSGI() {
    return this._postEffectSSGI.get()!.enabled;
  }
  set SSGI(val) {
    const next = !!val;
    if (next !== this._postEffectSSGI.get()!.enabled) {
      this._postEffectSSGI.get()!.enabled = next;
      this.invalidateSSGIHistory();
    }
  }
  /** High-level SSGI trace and denoise quality preset. */
  get ssgiQualityPreset() {
    return this._ssgiQualityPreset;
  }
  set ssgiQualityPreset(val: SSGIQualityPreset) {
    const next = Camera.resolveSSGIQualityPreset(val);
    if (next !== this._ssgiQualityPreset) {
      this._ssgiQualityPreset = next;
      if (next !== 'custom') {
        this._ssgiResolvedSettings = { ...SSGI_QUALITY_PRESET_SETTINGS[next] };
      }
      this.invalidateSSGIHistory();
    }
  }
  /** Resolved trace and denoise settings for the current SSGI preset. */
  get ssgiResolvedSettings(): Readonly<SSGIResolvedSettings> {
    return this._ssgiResolvedSettings;
  }
  /** Whether the custom SSGI trace runs at half resolution. */
  get ssgiHalfResolution() {
    return this._ssgiResolvedSettings.halfRes;
  }
  set ssgiHalfResolution(val) {
    this.updateSSGICustomSettings({ halfRes: !!val });
  }
  /** Number of diffuse rays traced per pixel by the custom SSGI preset. */
  get ssgiRaysPerPixel() {
    return this._ssgiResolvedSettings.raysPerPixel;
  }
  set ssgiRaysPerPixel(val) {
    this.updateSSGICustomSettings({
      raysPerPixel: Math.max(1, Math.min(4, Math.round(val ?? 1)))
    });
  }
  /** Maximum screen-space ray-march iterations used by the custom SSGI preset. */
  get ssgiMaxSteps() {
    return this._ssgiResolvedSettings.maxSteps;
  }
  set ssgiMaxSteps(val) {
    this.updateSSGICustomSettings({
      maxSteps: Math.max(1, Math.min(256, Math.round(val ?? 1)))
    });
  }
  /** Number of cross-bilateral a-trous passes used by the custom SSGI preset. */
  get ssgiDenoisePasses() {
    return this._ssgiResolvedSettings.denoisePasses;
  }
  set ssgiDenoisePasses(val) {
    this.updateSSGICustomSettings({
      denoisePasses: Math.max(0, Math.min(5, Math.round(val ?? 0)))
    });
  }
  /** SSGI diffuse irradiance multiplier. */
  get ssgiIntensity() {
    return this._ssgiIntensity;
  }
  set ssgiIntensity(val) {
    const next = Math.max(0, val ?? 0);
    if (next !== this._ssgiIntensity) {
      this._ssgiIntensity = next;
      this.invalidateSSGIHistory();
    }
  }
  /**
   * How much environment irradiance an occluding hit removes, in [0, 1].
   *
   * A screen-space ray that hits geometry blocks the sky for that direction. At 1
   * the environment contribution is removed in full, which is what produces sky
   * occlusion in interiors and corners; lower values dim the sky less than the
   * geometry implies, for art direction or to compensate for the hemisphere a
   * screen-space trace cannot see. Only the removal is scaled — bounce light
   * measured at the hit is always kept, so lowering this brightens without ever
   * discarding indirect light. {@link Camera.ssgiIntensity} still bounds how dark
   * the result can get, so full occlusion also needs an intensity of 1.
   */
  get ssgiSkyOcclusion() {
    return this._ssgiSkyOcclusion;
  }
  set ssgiSkyOcclusion(val) {
    const next = Math.max(0, Math.min(1, val ?? 0));
    if (next !== this._ssgiSkyOcclusion) {
      this._ssgiSkyOcclusion = next;
      this.invalidateSSGIHistory();
    }
  }
  /**
   * How strongly the ambient occlusion traced alongside SSGI darkens the scene,
   * in [0, 1]. 0 disables the composite entirely.
   *
   * The occlusion comes from the same rays that produce the irradiance, at no
   * extra trace cost, and is multiplied into the final opaque color, direct light
   * included. {@link Camera.SSAO} darkens the indirect light as well, so **enabling
   * both at once darkens twice.** Its range is the SSGI trace range
   * ({@link Camera.ssgiMaxDistance}), so this is long-range occlusion rather than
   * the small-radius contact darkening a dedicated AO pass produces.
   *
   * Defaults to 0.8 rather than 1: SSGI irradiance already has sky occlusion
   * subtracted, so diffuse is partly occluded before this multiply is applied.
   */
  get ssgiAOIntensity() {
    return this._ssgiAOIntensity;
  }
  set ssgiAOIntensity(val) {
    this._ssgiAOIntensity = Math.max(0, Math.min(1, val ?? 0));
  }
  /**
   * Contrast curve applied to the SSGI ambient occlusion before it is composited.
   *
   * Values above 1 deepen the occluded regions, below 1 lift them. Purely an art
   * direction control on an already-traced quantity.
   */
  get ssgiAOPower() {
    return this._ssgiAOPower;
  }
  set ssgiAOPower(val) {
    this._ssgiAOPower = Math.max(0.01, val ?? 1);
  }
  /** Maximum SSGI ray length in view-space units. */
  get ssgiMaxDistance() {
    return this._ssgiMaxDistance;
  }
  set ssgiMaxDistance(val) {
    const next = Math.max(0, val ?? 0);
    if (next !== this._ssgiMaxDistance) {
      this._ssgiMaxDistance = next;
      this.invalidateSSGIHistory();
    }
  }
  /** Depth thickness used by screen-space ray intersection tests. */
  get ssgiThickness() {
    return this._ssgiThickness;
  }
  set ssgiThickness(val) {
    const next = Math.max(0.0001, val ?? 0.0001);
    if (next !== this._ssgiThickness) {
      this._ssgiThickness = next;
      this.invalidateSSGIHistory();
    }
  }
  /** Pixel stride of the linear ray marcher, used when no Hi-Z pyramid is available. */
  get ssgiStride() {
    return this._ssgiStride;
  }
  set ssgiStride(val) {
    const next = Math.max(1, Math.round(val ?? 1));
    if (next !== this._ssgiStride) {
      this._ssgiStride = next;
      this.invalidateSSGIHistory();
    }
  }
  /** Maximum per-ray radiance before temporal accumulation (firefly clamp). */
  get ssgiMaxRayIntensity() {
    return this._ssgiMaxRayIntensity;
  }
  set ssgiMaxRayIntensity(val) {
    const next = Math.max(0, val ?? 0);
    if (next !== this._ssgiMaxRayIntensity) {
      this._ssgiMaxRayIntensity = next;
      this.invalidateSSGIHistory();
    }
  }
  /** Whether SSGI temporal accumulation is enabled. */
  get ssgiTemporal() {
    return this._ssgiTemporal;
  }
  set ssgiTemporal(val) {
    const next = !!val;
    if (next !== this._ssgiTemporal) {
      this._ssgiTemporal = next;
      this.invalidateSSGIHistory();
    }
  }
  /** Weight assigned to valid reprojected SSGI history. */
  get ssgiTemporalWeight() {
    return this._ssgiTemporalWeight;
  }
  set ssgiTemporalWeight(val) {
    this._ssgiTemporalWeight = Math.max(0, Math.min(1, val ?? 0));
  }
  /** Relative linear-depth rejection threshold for SSGI reprojection. */
  get ssgiDepthReject() {
    return this._ssgiDepthReject;
  }
  set ssgiDepthReject(val) {
    this._ssgiDepthReject = Math.max(0, val ?? 0);
  }
  /** Minimum world-normal dot product accepted by SSGI reprojection. */
  get ssgiNormalReject() {
    return this._ssgiNormalReject;
  }
  set ssgiNormalReject(val) {
    this._ssgiNormalReject = Math.max(-1, Math.min(1, val ?? 0));
  }
  /**
   * Gets the maximum roughness value for screen space reflections.
   * Controls the cutoff point where surfaces are considered too rough for SSR.
   */
  get ssrMaxRoughness() {
    return this._ssrMaxRoughness;
  }
  set ssrMaxRoughness(val) {
    this._ssrMaxRoughness = val;
  }
  /**
   * Formerly a factor on every material's roughness while SSR was on.
   *
   * @deprecated SSR no longer alters material shading; this has no effect.
   */
  get ssrRoughnessFactor() {
    return this._ssrRoughnessFactor;
  }
  set ssrRoughnessFactor(val) {
    this._ssrRoughnessFactor = val;
  }
  /**
   * Formerly the pixel stride of SSR's linear ray march.
   *
   * @deprecated SSR no longer marches its rays linearly; this has no effect.
   */
  get ssrStride() {
    return this._ssrStride;
  }
  set ssrStride(val) {
    this._ssrStride = val;
  }
  /**
   * Gets the maximum distance for SSR ray marching.
   * Defines how far rays will travel when searching for reflection intersections.
   */
  get ssrMaxDistance() {
    return this._ssrParams.x;
  }
  set ssrMaxDistance(val) {
    this._ssrParams.x = val;
  }
  /**
   * Gets the number of iterations for SSR ray marching.
   * Higher values provide more accurate reflections but impact performance.
   */
  get ssrIterations() {
    return this._ssrParams.y;
  }
  set ssrIterations(val) {
    this._ssrParams.y = val;
  }
  /**
   * Gets the thickness value for SSR calculations.
   * How far behind a surface, in scene units, a ray passing it still counts as hitting it.
   *
   * @remarks
   * Read only by the `'hierarchical'` trace (see {@link Camera.ssrTraceMethod}). The `'march'`
   * trace takes a hit wherever a step lands behind the depth within a step of the ray, as it is.
   */
  get ssrThickness() {
    return this._ssrParams.z;
  }
  set ssrThickness(val) {
    this._ssrParams.z = val;
  }
  /**
   * Formerly whether SSR rendered back-face depth to estimate surface thickness.
   *
   * @deprecated The SSR trace no longer reads back-face depth; this has no effect.
   */
  get ssrCalcThickness() {
    return this._ssrCalcThickness;
  }
  set ssrCalcThickness(val) {
    this._ssrCalcThickness = !!val;
  }
  /**
   * Formerly the scale of SSR's roughness blur.
   *
   * @deprecated SSR resolves its reflections from reused rays and a temporal filter rather than a blur; this has no effect.
   */
  get ssrBlurScale() {
    return this._ssrBlurriness;
  }
  set ssrBlurScale(val) {
    this._ssrBlurriness = val;
  }
  /**
   * Formerly the depth cutoff of SSR's roughness blur.
   *
   * @deprecated SSR resolves its reflections from reused rays and a temporal filter rather than a blur; this has no effect.
   */
  get ssrBlurDepthCutoff() {
    return this._ssrBlurDepthCutoff;
  }
  set ssrBlurDepthCutoff(val) {
    this._ssrBlurDepthCutoff = val;
  }
  /**
   * Formerly the kernel size of SSR's roughness blur.
   *
   * @deprecated SSR resolves its reflections from reused rays and a temporal filter rather than a blur; this has no effect.
   */
  get ssrBlurKernelSize() {
    return this._ssrBlurKernelSize;
  }
  set ssrBlurKernelSize(val) {
    this._ssrBlurKernelSize = val;
  }
  /**
   * Formerly the standard deviation of SSR's roughness blur.
   *
   * @deprecated SSR resolves its reflections from reused rays and a temporal filter rather than a blur; this has no effect.
   */
  get ssrBlurStdDev() {
    return this._ssrBlurStdDev;
  }
  set ssrBlurStdDev(val) {
    this._ssrBlurStdDev = val;
  }
  /**
   * Gets whether SSR temporal accumulation is enabled.
   */
  get ssrTemporal() {
    return this._ssrTemporal;
  }
  set ssrTemporal(val) {
    this._ssrTemporal = !!val;
  }
  /**
   * Upper bound, in [0, 1], of the share of the reprojected history in SSR's temporal
   * accumulation. Default 0.95.
   *
   * @remarks
   * The accumulation is a running average over the frames the history holds, so a
   * pixel converges quickly at first and is capped here; higher values rely more on
   * history, smoothing the noise of the stochastic rays at the cost of slower response.
   */
  get ssrTemporalWeight() {
    return this._ssrTemporalWeight;
  }
  set ssrTemporalWeight(val) {
    this._ssrTemporalWeight = Math.max(0, Math.min(1, val ?? 0));
  }
  /**
   * Whether SSR traces its rays at half resolution, one per 2x2 pixel quad.
   *
   * @remarks
   * A quarter of the rays. The pixel of each quad that traces changes every frame,
   * so with temporal accumulation a still view gathers a ray from every pixel.
   * Default true.
   */
  get ssrHalfResolution() {
    return this._ssrHalfResolution;
  }
  set ssrHalfResolution(val) {
    this._ssrHalfResolution = !!val;
  }
  /**
   * Share, in [0, 0.95], of the tail of the GGX lobe SSR leaves unsampled (Stachowiak's
   * BRDF bias). Default 0.3.
   *
   * @remarks
   * Rays are drawn only from the visible microfacet normals nearest the mirror
   * direction. The rare rays of the tail are what make the reflection noisy, as their
   * low density gives them large weights; leaving them out trades a little blur,
   * rough reflections reading slightly sharper than the BRDF, for less noise.
   */
  get ssrBRDFBias() {
    return this._ssrBRDFBias;
  }
  set ssrBRDFBias(val) {
    this._ssrBRDFBias = Math.max(0, Math.min(0.95, val ?? 0));
  }
  /**
   * How SSR intersects its rays with the depth buffer. Default `'march'`.
   *
   * @remarks
   * `'march'` steps the ray a fixed number of times through the depth pyramid, the level
   * rising with roughness. `'hierarchical'` traverses the nearest-depth pyramid (min-Z,
   * as AMD FidelityFX SSSR): finer on sharp reflections, at about three times the trace cost
   * in fragment shaders, where each of its steps waits on the last one's depth fetch.
   */
  get ssrTraceMethod(): SSRTraceMethod {
    return this._ssrTraceMethod;
  }
  set ssrTraceMethod(val: SSRTraceMethod) {
    this._ssrTraceMethod = val === 'hierarchical' ? 'hierarchical' : 'march';
  }
  /**
   * Gets whether Screen Space Subsurface Scattering (SSS) is enabled.
   */
  get SSS() {
    return this._postEffectSSS.get()!.enabled;
  }
  set SSS(val) {
    this._postEffectSSS.get()!.enabled = !!val;
  }
  /** Global blur scale for screen-space SSS. */
  get sssBlurScale() {
    return this._sssBlurScale;
  }
  set sssBlurScale(val) {
    this._sssBlurScale = Math.max(0, val ?? 0);
  }
  /**
   * High-level quality preset for SSS blur controls.
   *
   * This is the primary user-facing SSS quality control and only affects
   * the blur sampling quality/performance tradeoff, not the authored look.
   */
  get sssQualityPreset() {
    return this._sssQualityPreset;
  }
  set sssQualityPreset(val: SSSQualityPreset) {
    const next = Camera.resolveSSSQualityPreset(val);
    if (next !== this._sssQualityPreset) {
      this._sssQualityPreset = next;
      this.updateSSSResolvedSettings();
    }
  }
  /** Final SSS composite strength. */
  get sssStrength() {
    return this._sssStrength;
  }
  set sssStrength(val) {
    this._sssStrength = Math.max(0, val ?? 0);
  }
  /** Thin-shell transmission strength. */
  get sssTransmissionStrength() {
    return this._sssTransmissionStrength;
  }
  set sssTransmissionStrength(val) {
    this._sssTransmissionStrength = Math.max(0, val ?? 0);
  }
  /** Thin-shell transmission exponent. */
  get sssTransmissionPower() {
    return this._sssTransmissionPower;
  }
  set sssTransmissionPower(val) {
    this._sssTransmissionPower = Math.max(0.1, val ?? 0.1);
  }
  /** Multi-scatter energy compensation factor. */
  get sssMultiScatter() {
    return this._sssMultiScatter;
  }
  set sssMultiScatter(val) {
    this._sssMultiScatter = Math.max(0, val ?? 0);
  }
  /** Resolved SSS blur settings after applying the quality preset. */
  get sssResolvedSettings(): Readonly<SSSResolvedSettings> {
    return this._sssResolvedSettings;
  }
  /** Debug visualization for screen-space SSS buffers. */
  get sssDebugView() {
    return this._sssDebugView;
  }
  set sssDebugView(val: SSSDebugView) {
    this._sssDebugView = val ?? 'none';
  }
  /**
   * Switches the skin diffusion on or off for the coming frame.
   *
   * @remarks
   * Driven by the render graph from whether the frame actually draws a skin
   * material, not by the application: an effect with nothing to scatter would
   * only cost a blit.
   *
   * @internal
   */
  setPostSSSActive(active: boolean) {
    const effect = this._postEffectPostSSS.get();
    if (effect) {
      effect.enabled = active;
    }
  }
  /**
   * Intermediate Skin SSS quantity to visualize instead of the shaded result.
   *
   * @remarks
   * `'none'` renders normally. Use this to tell an input problem from a kernel
   * problem when the diffusion does not look right.
   */
  get SSSDebugOutput(): SSSDebugOutput {
    return this._SSSDebugOutput;
  }
  set SSSDebugOutput(val: SSSDebugOutput) {
    this._SSSDebugOutput = val ?? 'none';
    if (this._postEffectPostSSS.get()) {
      this._postEffectPostSSS.get()!.debugOutput = this._SSSDebugOutput;
    }
  }
  /** @internal */
  get ssrParams(): Immutable<Vector4> {
    return this._ssrParams;
  }
  /**
   * Whether screen-space ambient occlusion is enabled.
   *
   * @remarks
   * Ground Truth Ambient Occlusion (Jimenez et al. 2016), computed ahead of the light pass from
   * the depth prepass. It darkens the indirect light only: the environment and probe GI, and the
   * lights casting no shadow, as UE does. A light casting a shadow is not darkened by it. Combined
   * with a material's occlusion map by taking the lower of the two, with the multiple bounce and
   * specular occlusion approximations applied to the result.
   */
  get SSAO() {
    return this._SSAO;
  }
  set SSAO(val) {
    this._SSAO = !!val;
    this.syncSSAOEffects();
  }
  /**
   * Quality of the GTAO horizon search, see {@link GTAOQuality}; `auto` picks `low` (half
   * resolution) when the frame has motion vectors (TAA on) to accumulate the noise over time,
   * `medium` otherwise.
   */
  get SSAOQuality(): GTAOQuality {
    return this._SSAOQuality;
  }
  set SSAOQuality(val: GTAOQuality) {
    this._SSAOQuality = val ?? 'auto';
  }
  /**
   * GTAO thin occluder compensation, 0..1: thin objects in front of a surface (poles, foliage)
   * occlude less of what lies behind them.
   */
  get SSAOThickness() {
    return this._SSAOThickness;
  }
  set SSAOThickness(val) {
    this._SSAOThickness = Math.min(1, Math.max(0, val ?? 0));
  }
  /**
   * Shows the GTAO term the light pass read, in place of the scene. Only the indirect light is
   * darkened by it, so the final image cannot show it alone.
   */
  get SSAODebugView() {
    return this._SSAODebugView;
  }
  set SSAODebugView(val) {
    this._SSAODebugView = !!val;
    this.syncSSAOEffects();
  }
  /**
   * Enables the GTAO debug view when asked for. GTAO itself is no post effect: the render
   * pipeline runs it ahead of the light pass.
   * @internal
   */
  private syncSSAOEffects() {
    const aoView = this._postEffectAOView.get();
    if (aoView) {
      aoView.enabled = this._SSAO && this._SSAODebugView;
    }
  }
  /**
   * SSAO occlusion radius, in world units (metres).
   *
   * @remarks
   * Replaces the old `SSAOScale`, which was a far-plane-relative multiplier and
   * carried no physical meaning.
   */
  get SSAOOcclusionRadius() {
    return this._SSAOOcclusionRadius;
  }
  set SSAOOcclusionRadius(val) {
    this._SSAOOcclusionRadius = val;
  }
  /**
   * Sine of the elevation above the surface below which an occluder does not count, 0..1, default
   * 0.05: hides the self occlusion of coarsely tessellated curved surfaces.
   */
  get SSAOBias() {
    return this._SSAOBias;
  }
  set SSAOBias(val) {
    this._SSAOBias = val;
  }
  /**
   * Exponent applied to the visibility, default 1: above 1 deepens the occlusion, below 1 lightens
   * it.
   */
  get SSAOIntensity() {
    return this._SSAOIntensity;
  }
  set SSAOIntensity(val) {
    this._SSAOIntensity = val;
  }
  /**
   * @deprecated The GTAO denoiser finds the depth edges from the depth itself; this has no effect.
   */
  get SSAOBlurDepthCutoff() {
    return this._SSAOBlurDepthCutoff;
  }
  set SSAOBlurDepthCutoff(val) {
    this._SSAOBlurDepthCutoff = val;
  }
  /** Whether to perform a depth pass */
  get depthPrePass() {
    return this._depthPrePass;
  }
  set depthPrePass(val) {
    this._depthPrePass = !!val;
  }
  /** Whether to allow command buffer reuse optimization */
  get commandBufferReuse() {
    return this._commandBufferReuse;
  }
  set commandBufferReuse(val) {
    this._commandBufferReuse = !!val;
  }
  /**
   * Scale of the mesh level of detail switch sizes in this view: above 1 meshes switch to
   * coarser levels closer to the camera, below 1 farther away. Default 1.
   */
  get lodDistanceScale() {
    return this._lodDistanceScale;
  }
  set lodDistanceScale(val) {
    this._lodDistanceScale = Math.max(0, Number(val) || 0);
  }
  /**
   * Whether everything in this view is drawn as the edges of its triangles, at the level of detail
   * in use, to inspect geometry; shadows and picking keep the triangles. A debug view, see
   * DEBUG_VIEWS, not saved with the camera. Default false.
   */
  get wireframe() {
    return DEBUG_VIEWS && this._wireframe;
  }
  set wireframe(val) {
    if (val) {
      checkDebugViews('Camera.wireframe');
    }
    this._wireframe = !!val;
  }
  /**
   * Whether every mesh of this view is shaded in the color of the level of detail it is drawn at,
   * white, red, green, blue, yellow, fuchsia, cyan and purple for levels 0 to 7. A debug view, not
   * saved with the camera; meshes are not batched while it is on. Default false.
   */
  get lodColoration() {
    return DEBUG_VIEWS && this._lodColoration;
  }
  set lodColoration(val) {
    if (val) {
      checkDebugViews('Camera.lodColoration');
    }
    this._lodColoration = !!val;
  }
  /**
   * Whether the view is tinted by how the shadow of the first directional light caching its shadow
   * map was drawn there this frame, see {@link ShadowMapper.shadowCaching}: red where the cached
   * casters were drawn again, blue where only the casters not cached were, green where the shadow
   * came from the cache. Surfaces outside the cached cascades are left as they are. A debug view,
   * not saved with the camera. Default false.
   */
  get shadowCacheView() {
    return DEBUG_VIEWS && this._shadowCacheView;
  }
  set shadowCacheView(val) {
    if (val) {
      checkDebugViews('Camera.shadowCacheView');
    }
    this._shadowCacheView = !!val;
  }
  /** Whether this camera is adapted to screen settins */
  get adapted() {
    return this._adapted;
  }
  set adapted(val) {
    if (val !== this._adapted) {
      this._adapted = !!val;
      this._adaptedViewport = null;
      this._adaptedRelativeViewport = null;
      this._invalidate(true);
    }
  }
  /** OIT */
  get oit() {
    return this._oit.get();
  }
  set oit(val) {
    this._oit.set(val);
    const inferredMode = this.inferOITMode(val);
    if (inferredMode) {
      this._oitMode = inferredMode;
    }
  }
  /** OIT mode */
  get oitMode() {
    return this._oitMode;
  }
  set oitMode(val: CameraOITMode) {
    const mode = val ?? 'none';
    if (mode !== this._oitMode) {
      this._oitMode = mode;
      this._oit.set(this.createOITForMode(mode));
    }
  }
  /** ABuffer OIT layer budget. */
  get oitABufferLayers() {
    return this._oitABufferLayers;
  }
  set oitABufferLayers(val: number) {
    const layers = Math.max(1, Math.floor(val || 0));
    if (layers !== this._oitABufferLayers) {
      this._oitABufferLayers = layers;
      if (this._oitMode === 'abuffer') {
        this._oit.set(this.createOITForMode('abuffer'));
      }
    }
  }
  /** Dual depth peeling OIT peel iteration count. */
  get oitDualDepthPeels() {
    return this._oitDualDepthPeels;
  }
  set oitDualDepthPeels(val: number) {
    const peels = Math.max(1, Math.floor(val || 0));
    if (peels !== this._oitDualDepthPeels) {
      this._oitDualDepthPeels = peels;
      // Peel count only drives the per-frame pass loop, so update the live
      // instance in place instead of rebuilding it.
      const oit = this._oit.get();
      if (oit instanceof DualDepthPeelingOIT) {
        oit.numPeels = peels;
      }
    }
  }
  /** Clip plane mask */
  get clipMask() {
    return this._clipMask;
  }
  set clipMask(val) {
    this._clipMask = val;
  }
  /** Viewport used for rendering, if null, use full framebuffer size */
  get viewport(): Nullable<Immutable<number[]>> {
    if (this._adapted) {
      if (!this._adaptedViewport) {
        this._adaptedViewport = this.calcAdaptedViewport(this._adaptedViewport);
      }
      return this._adaptedViewport;
    }
    return this._viewport;
  }
  set viewport(rect: Nullable<Immutable<number[]>>) {
    this._viewport = rect?.slice() ?? null;
  }
  /** Scissor rectangle used for rendering, if null, use viewport value */
  get scissor(): Nullable<Immutable<number[]>> {
    return this._adapted ? this.viewport : this._scissor;
  }
  set scissor(rect: Nullable<Immutable<number[]>>) {
    this._scissor = rect?.slice() ?? null;
  }
  get relativeViewport(): Nullable<Immutable<number[]>> {
    if (this._adapted) {
      if (!this._adaptedRelativeViewport) {
        this._adaptedRelativeViewport = this.calcRelativeAdaptedViewport(this._adaptedRelativeViewport);
      }
      return this._adaptedRelativeViewport;
    }
    return this._viewport;
  }
  /**
   * Screen configuration used for adapting the camera viewport
   */
  get screenConfig(): Immutable<ScreenConfig> {
    return this._screenAdapter.config;
  }
  set screenConfig(config: Immutable<ScreenConfig>) {
    this._screenAdapter.config = config;
  }
  /**
   * Screen viewport used for adapting the camera viewport
   */
  get screenViewport(): Nullable<Immutable<number[]>> {
    return this._screenAdapter.viewport;
  }
  set screenViewport(viewport: Nullable<Immutable<number[]>>) {
    this._screenAdapter.viewport = viewport;
  }
  /**
   * Handle input events
   * @param ev - input event object
   * @param type - event type, default to ev.type
   * @returns Boolean value indicates whether the event was handled.
   */
  handleEvent<T extends IBaseEvent>(ev: T, type?: string) {
    let handled = false;
    if (this._controller) {
      if (
        this._capturedButton < 0 &&
        (ev instanceof PointerEvent || ev instanceof WheelEvent) &&
        !this.posInViewport(ev.offsetX, ev.offsetY)
      ) {
        return false;
      }
      type = type ?? ev.type;
      if (type === 'pointerdown') {
        if (this._capturedButton < 0) {
          this._capturedButton = (ev as unknown as IControllerMouseEvent).button;
        }
        handled = this._controller.onMouseDown(ev as unknown as IControllerMouseEvent);
      } else if (type === 'pointerup') {
        handled = this._controller.onMouseUp(ev as unknown as IControllerMouseEvent);
        if (this._capturedButton === (ev as unknown as IControllerMouseEvent).button) {
          this._capturedButton = -1;
        }
      } else if (type === 'pointermove') {
        handled = this._controller.onMouseMove(ev as unknown as IControllerMouseEvent);
      } else if (type === 'wheel') {
        handled = this._controller.onMouseWheel(ev as unknown as IControllerWheelEvent);
      } else if (type === 'keydown') {
        handled = this._controller.onKeyDown(ev as unknown as IControllerKeyboardEvent);
      } else if (type === 'keyup') {
        handled = this._controller.onKeyUp(ev as unknown as IControllerKeyboardEvent);
      }
      if (handled && ev.preventDefault) {
        ev.preventDefault();
      }
    }
    return handled;
  }
  /**
   * Constructs a ray based on the given screen coordinates.
   *
   * @param x - The x-component of the screen coordinates, relative to the top-left corner of the viewport.
   * @param y - The y-component of the screen coordinates, relative to the top-left corner of the viewport.
   * @returns The ray originating from the camera position and passing through the given screen coordinates.
   */
  constructRay(x: number, y: number) {
    const width = this.viewport ? this.viewport[2] : getDevice().getViewport().width;
    const height = this.viewport ? this.viewport[3] : getDevice().getViewport().height;
    const ndcX = (2 * x) / width - 1;
    const ndcY = 1 - (2 * y) / height;
    const nearClip = new Vector4(ndcX, ndcY, REVERSE_Z ? 1 : -1, 1);
    const farClip = new Vector4(ndcX, ndcY, REVERSE_Z ? 0 : 1, 1);
    const nearWorld = this.invViewProjectionMatrix.transform(nearClip);
    const farWorld = this.invViewProjectionMatrix.transform(farClip);
    if (this.isPerspective()) {
      nearWorld.scaleBy(1 / nearWorld.w);
      farWorld.scaleBy(1 / farWorld.w);
    }
    const vEye = this.isPerspective() ? this.getWorldPosition() : nearWorld.xyz();
    const vDir = Vector3.sub(farWorld.xyz(), vEye).inplaceNormalize();
    return new Ray(vEye, vDir);
  }
  /**
   * Place the camera by specifying the camera position and the target point
   * @param eye - The camera position
   * @param target - The target point to look at
   * @param up - The up vector
   * @returns self
   */
  lookAt(eye: Vector3, target: Vector3, up: Vector3) {
    return this.setLocalTransform(Matrix4x4.lookAt(eye, target, up));
  }
  /**
   * Place the camera to look at a given cube face at a given camera position
   * @param face - The cube face to look at
   * @param position - The camera position
   * @returns self
   */
  lookAtCubeFace(face: CubeFace, position?: Vector3) {
    return this.setLocalTransform(Matrix4x4.lookAtCubeFace(face, position ?? this.position));
  }
  /**
   * Setup a perspective projection matrix for the camera
   * @param fovY - The vertical field of view in radians.
   * @param aspect - The aspect ratio
   * @param zNear - The near clip plane
   * @param zFar - The far clip plane
   * @returns self
   */
  setPerspective(fovY: number, aspect: number, zNear: number, zFar: number) {
    this._projMatrix.perspective(fovY, aspect, zNear, zFar);
    Matrix4x4.invert(this._projMatrix, this._invProjMatrix);
    this._invalidate(true);
    return this;
  }
  /**
   * Setup a orthogonal projection matrix for the camera
   * @param left - Left bound of the frustum
   * @param right - Right bound of the frustum
   * @param bottom - Bottom bound of the frustum
   * @param top - Top bound of the frustum
   * @param near - Near bound of the frustum.
   * @param far - Far bound of the frustum.
   * @returns self
   */
  setOrtho(left: number, right: number, bottom: number, top: number, near: number, far: number) {
    this._projMatrix.ortho(left, right, bottom, top, near, far);
    Matrix4x4.invert(this._projMatrix, this._invProjMatrix);
    this._invalidate(true);
    return this;
  }
  /**
   * Setup a projection matrix for the camera
   * @param matrix - The projection matrix
   */
  setProjectionMatrix(matrix: Matrix4x4) {
    if (matrix && matrix !== this._projMatrix) {
      this._projMatrix = matrix;
      Matrix4x4.invert(this._projMatrix, this._invProjMatrix);
      this._invalidate(true);
    }
  }
  /**
   * Gets the projection matrix of the camera
   * @returns The projection matrix
   */
  getProjectionMatrix(): Immutable<Matrix4x4> {
    if (this.dirtyCheck()) {
      this._compute();
    }
    return this._projMatrix;
  }
  /**
   * Gets the inverse projection matrix of the camera
   * @returns The projection matrix
   */
  getInvProjectionMatrix(): Immutable<Matrix4x4> {
    if (this.dirtyCheck()) {
      this._compute();
    }
    return this._invProjMatrix;
  }
  getRotationMatrix() {
    const rotationMatrix = new Matrix4x4();
    this.worldMatrix.decompose(null, rotationMatrix, null);
    const xAxis = rotationMatrix.getRow(0).xyz().scaleBy(-1);
    const yAxis = rotationMatrix.getRow(1).xyz();
    const zAxis = rotationMatrix.getRow(2).xyz().scaleBy(-1);
    rotationMatrix.setRow(0, new Vector4(xAxis.x, xAxis.y, xAxis.z, 0));
    rotationMatrix.setRow(1, new Vector4(yAxis.x, yAxis.y, yAxis.z, 0));
    rotationMatrix.setRow(2, new Vector4(zAxis.x, zAxis.y, zAxis.z, 0));
    return rotationMatrix;
  }
  /**
   * View matrix of the camera
   *
   * @remarks
   * Camera's view matrix will transform a point from the world space to the camera space
   */
  get viewMatrix(): Immutable<Matrix4x4> {
    if (this.dirtyCheck()) {
      this._compute();
    }
    return this._viewMatrix;
  }
  get viewProjectionMatrix(): Immutable<Matrix4x4> {
    if (this.dirtyCheck()) {
      this._compute();
    }
    return this._viewProjMatrix;
  }
  /**
   * The inverse-view-projection matrix of the camera
   *
   * @remarks
   * The inverse-view-projection matrix transforms a point from the clip space to the camera space
   */
  get invViewProjectionMatrix(): Immutable<Matrix4x4> {
    if (this.dirtyCheck()) {
      this._compute();
    }
    return this._invViewProjMatrix;
  }
  /** Gets the frustum of the camera */
  get frustum(): Immutable<Frustum> {
    if (this.dirtyCheck()) {
      this._compute();
    }
    return this._frustum!;
  }
  get frustumViewSpace(): Immutable<Frustum> {
    if (this.dirtyCheck()) {
      this._compute();
    }
    if (!this._frustumV) {
      this._frustumV = new Frustum(this._projMatrix);
    }
    return this._frustumV!;
  }
  /** The camera controller  */
  get controller() {
    return this._controller;
  }
  set controller(controller) {
    this.setController(controller);
  }
  /** {@inheritDoc SceneNode.isCamera} */
  isCamera(): this is Camera {
    return true;
  }
  /** Gets the near clip plane of the camera */
  getNearPlane() {
    return this.getProjectionMatrix().getNearPlane();
  }
  /** Gets the far clip plane of the camera */
  getFarPlane() {
    return this.getProjectionMatrix().getFarPlane();
  }
  /** Gets the vertical field of view of the camera */
  getFOV() {
    return this.getProjectionMatrix().getFov();
  }
  /** Gets the tangent of half of the vertical field of view */
  getTanHalfFovy() {
    return this.getProjectionMatrix().getTanHalfFov();
  }
  /** Gets the aspect ratio */
  getAspect() {
    return this.getProjectionMatrix().getAspect();
  }
  /** Returns true if the camera is perspective */
  isPerspective() {
    return this.getProjectionMatrix().isPerspective();
  }
  /** Returns true if the camera is orthographic */
  isOrtho() {
    return this.getProjectionMatrix().isOrtho();
  }
  /**
   * Gets the camera history data which is used in temporal reprojection
   * @returns Camera history data
   */
  getHistoryData() {
    let data = Camera._historyData.get(this);
    if (!data) {
      data = {
        prevColorTex: null,
        prevMotionVectorTex: null,
        prevSSRReflectTex: null,
        prevSSRMotionVectorTex: null
      };
      Camera._historyData.set(this, data);
    }
    return data;
  }
  /**
   * Clears the camera history data which is used in temporal reprojection
   */
  clearHistoryData() {
    const data = Camera._historyData.get(this);
    if (data) {
      if (data.prevColorTex) {
        getDevice().pool.releaseTexture(data.prevColorTex);
      }
      if (data.prevMotionVectorTex) {
        getDevice().pool.releaseTexture(data.prevMotionVectorTex);
      }
      if (data.prevSSRReflectTex) {
        getDevice().pool.releaseTexture(data.prevSSRReflectTex);
      }
      if (data.prevSSRMotionVectorTex) {
        getDevice().pool.releaseTexture(data.prevSSRMotionVectorTex);
      }
      Camera._historyData.delete(this);
    }
    const historyResourceManager = Camera._historyResourceManager.get(this);
    if (historyResourceManager) {
      historyResourceManager.dispose();
      Camera._historyResourceManager.delete(this);
    }
    this._prevVPMatrix = null;
    this._prevPosition = null;
    this._prevJitteredVPMatrix = null;
    this._prevJitterValue = null;
  }
  /** @internal */
  private updatePostProcessing() {
    this._compositor.clear();
    if (!this._postEffectSSGI.get()) {
      const ssgi = new SSGI();
      ssgi.enabled = false;
      this._postEffectSSGI.set(ssgi);
      // SSGI resolves opaque linear HDR before SSR, transparency and AA.
      this._compositor.appendPostEffect(ssgi);
    }
    if (!this._postEffectSSR.get()) {
      const ssr = new SSR();
      ssr.enabled = false;
      this._postEffectSSR.set(ssr);
      this._compositor.appendPostEffect(ssr);
    }
    if (!this._postEffectSSS.get()) {
      const sss = new SSS();
      sss.enabled = false;
      this._postEffectSSS.set(sss);
      this._compositor.appendPostEffect(sss);
    }
    if (!this._postEffectPostSSS.get()) {
      const postSSS = new PostSSS();
      postSSS.enabled = false;
      postSSS.debugOutput = this._SSSDebugOutput;
      this._postEffectPostSSS.set(postSSS);
      this._compositor.appendPostEffect(postSSS);
    }

    // Every effect from here down shares the `end` layer, and appendPostEffect keeps insertion
    // order within a layer, so the chain is TAA -> MotionBlur -> Bloom -> Tonemap -> ColorAdjust
    // -> FXAA.
    //
    // The resolve leads because everything after it spreads energy -- Bloom spatially, MotionBlur
    // along the velocity field -- and doing that to an unconverged frame turns the per-frame
    // brightness swing of a sub-pixel specular highlight into a pulsing halo that no later pass can
    // take back: the halo is low frequency, so the 3x3 neighbourhood TAA's history clip is built
    // from pulses in step with it and admits the pulsing value as valid.
    //
    // The display chain sits in `end` rather than `transparent` specifically so that TAA does not
    // have to move. Effects in the transparent layer read the linear depth from before the
    // TransmissionDepth pass rewrites it with the full scene depth, and TAA dilates its velocities
    // by that depth; run there, it reads opaque-only depth and picks up its neighbours' motion on
    // any geometry the prepass never saw (alpha-blended hair, most visibly). None of the display
    // effects read depth at all, so moving them instead is free.
    if (!this._postEffectTAA.get()) {
      const taa = new TAA();
      taa.enabled = false;
      this._postEffectTAA.set(taa);
      this._compositor.appendPostEffect(taa);
    }
    if (!this._postEffectMotionBlur.get()) {
      const motionBlur = new MotionBlur();
      motionBlur.enabled = false;
      motionBlur.strength = this._motionBlurStrength;
      motionBlur.shutterBias = this._motionBlurShutterBias;
      motionBlur.maxBlurLength = this._motionBlurMaxLength;
      this._postEffectMotionBlur.set(motionBlur);
      this._compositor.appendPostEffect(motionBlur);
    }
    // Bloom is created before Tonemap because it must see scene-linear radiance:
    // its threshold, its blur and its additive compose are all only meaningful in linear light.
    // Running it after the ACES curve compressed everything into [0, 1] flattened the emitter range
    // (a 100x brighter emitter produced the same halo) and made the compose hard-clip.
    if (!this._postEffectBloom.get()) {
      const bloom = new Bloom();
      bloom.enabled = false;
      bloom.maxDownsampleLevel = this._bloomMaxDownsampleLevels;
      bloom.downsampleLimit = this._bloomDownsampleLimit;
      bloom.threshold = this._bloomThreshold;
      bloom.thresholdKnee = this._bloomThresholdKnee;
      bloom.intensity = this._bloomIntensity;
      bloom.filterRadius = this._bloomFilterRadius;
      bloom.karisAverage = this._bloomKarisAverage;
      this._postEffectBloom.set(bloom);
      this._compositor.appendPostEffect(bloom);
    }
    if (!this._postEffectTonemap.get()) {
      const tonemap = new Tonemap();
      tonemap.enabled = true;
      tonemap.exposure = this._tonemapExposure;
      this._postEffectTonemap.set(tonemap);
      this._compositor.appendPostEffect(tonemap);
    }
    if (!this._postEffectColorAdjust.get()) {
      const colorAdjust = new ColorAdjust();
      colorAdjust.enabled = false;
      colorAdjust.saturation = this._colorAdjustSaturation;
      colorAdjust.contrast = this._colorAdjustContrast;
      colorAdjust.hue = this._colorAdjustHue;
      colorAdjust.sharpen = this._colorAdjustSharpen;
      this._postEffectColorAdjust.set(colorAdjust);
      this._compositor.appendPostEffect(colorAdjust);
    }
    // Next to each other in the chain: the tone mapping pass carries out the colour adjustment
    this._postEffectTonemap.get()!.colorAdjust = this._postEffectColorAdjust.get();
    if (!this._postEffectFXAA.get()) {
      const fxaa = new FXAA();
      fxaa.enabled = false;
      this._postEffectFXAA.set(fxaa);
      this._compositor.appendPostEffect(fxaa);
    }
    // Last, so that nothing after it alters the values shown
    if (!this._postEffectAOView.get()) {
      const aoView = new ScreenAOView();
      aoView.enabled = false;
      this._postEffectAOView.set(aoView);
      this._compositor.appendPostEffect(aoView);
    }
    this.syncSSAOEffects();
  }

  /** @internal */
  private syncPostProcessingMode(scene: Scene) {
    const tonemap = this._postEffectTonemap.get()!;
    // Physical lighting pre-exposes every light quantity on the CPU (see ShaderHelper.getPreExposure),
    // so the HDR buffer already sits near 1.0 and tonemapping only applies its curve. Legacy keeps
    // its plain exposure multiplier.
    const usePhysicalExposure = scene.lightingMode === 'physical';
    tonemap.exposure = usePhysicalExposure ? 1 : this._tonemapExposure;
    tonemap.operator = this._toneMapOperator;
    tonemap.whiteBalanceTemperature = this._whiteBalanceTemperature;
    tonemap.whiteBalanceTint = this._whiteBalanceTint;
    tonemap.autoExposure = this._autoExposure;
    tonemap.autoExposureMode = this._autoExposureMode;
    tonemap.autoExposureMinEV100 = this._autoExposureMinEV100;
    tonemap.autoExposureMaxEV100 = this._autoExposureMaxEV100;
    tonemap.autoExposureBias = this._autoExposureBias;
    tonemap.autoExposureLowPercent = this._autoExposureLowPercent;
    tonemap.autoExposureHighPercent = this._autoExposureHighPercent;
    tonemap.autoExposureCurve = this._autoExposureCurve;
    tonemap.autoExposureSpeedUp = this._autoExposureSpeedUp;
    tonemap.autoExposureSpeedDown = this._autoExposureSpeedDown;
    tonemap.localExposureHighlightContrast = this._localExposureHighlightContrast;
    tonemap.localExposureShadowContrast = this._localExposureShadowContrast;
    tonemap.localExposureDetailStrength = this._localExposureDetailStrength;
    tonemap.localExposureBlurredLuminanceBlend = this._localExposureBlurredLuminanceBlend;
    tonemap.localExposureBlurredLuminanceKernelSizePercent =
      this._localExposureBlurredLuminanceKernelSizePercent;
    tonemap.localExposureMiddleGreyBias = this._localExposureMiddleGreyBias;
    tonemap.localExposureHighlightThreshold = this._localExposureHighlightThreshold;
    tonemap.localExposureShadowThreshold = this._localExposureShadowThreshold;
    tonemap.localExposureHighlightThresholdStrength = this._localExposureHighlightThresholdStrength;
    tonemap.localExposureShadowThresholdStrength = this._localExposureShadowThresholdStrength;
    tonemap.localExposureResolution = this._localExposureResolution;
    // The chain order no longer depends on the lighting mode: Bloom always precedes Tonemap, so it
    // always works on scene-linear radiance. Only the SSGI histories still care about the switch.
    if (this._postProcessingLightingMode !== scene.lightingMode) {
      // SSGI histories contain scene-linear radiance. Never reuse them across lighting unit models.
      this.invalidateSSGIHistory();
      this._postProcessingLightingMode = scene.lightingMode;
    }
  }

  private static resolveSSSQualityPreset(val: SSSQualityPreset) {
    switch (val) {
      case 'quality':
      case 'balanced':
      case 'performance':
        return val;
      default:
        return 'balanced';
    }
  }

  private static resolveSSGIQualityPreset(val: SSGIQualityPreset) {
    switch (val) {
      case 'quality':
      case 'balanced':
      case 'performance':
      case 'custom':
        return val;
      default:
        return 'quality';
    }
  }

  private updateSSGICustomSettings(settings: Partial<SSGIResolvedSettings>) {
    const next = { ...this._ssgiResolvedSettings, ...settings };
    if (
      this._ssgiQualityPreset !== 'custom' ||
      next.halfRes !== this._ssgiResolvedSettings.halfRes ||
      next.raysPerPixel !== this._ssgiResolvedSettings.raysPerPixel ||
      next.maxSteps !== this._ssgiResolvedSettings.maxSteps ||
      next.denoisePasses !== this._ssgiResolvedSettings.denoisePasses
    ) {
      this._ssgiQualityPreset = 'custom';
      this._ssgiResolvedSettings = next;
      this.invalidateSSGIHistory();
    }
  }

  /** @internal Invalidate only the histories owned by SSGI. */
  private invalidateSSGIHistory() {
    const history = Camera._historyResourceManager.get(this);
    history?.invalidate(RGHistoryResources.SSGI_SCENE_COLOR);
    history?.invalidate(RGHistoryResources.SSGI_IRRADIANCE);
    history?.invalidate(RGHistoryResources.SSGI_SURFACE);
    history?.invalidate(RGHistoryResources.SSGI_MOMENTS);
    history?.invalidate(RGHistoryResources.SSGI_AO);
  }

  private updateSSSResolvedSettings() {
    const source = SSS_QUALITY_PRESET_SETTINGS[this._sssQualityPreset];
    this._sssResolvedSettings.halfRes = source.halfRes;
    this._sssResolvedSettings.blurKernelSize = source.blurKernelSize;
    this._sssResolvedSettings.blurStdDev = source.blurStdDev;
    this._sssResolvedSettings.blurDepthCutoff = source.blurDepthCutoff;
    this._sssResolvedSettings.normalCutoff = source.normalCutoff;
  }
  /**
   * Renders a scene
   * @param scene - The scene to be rendered
   * @param compositor - Compositor instance that will be used to apply postprocess effects
   */
  render(scene: Scene) {
    const device = getDevice();
    this.syncPostProcessingMode(scene);
    // The histories the last render wrote are at its pre-exposure
    const preExposure = scene.lightingMode === 'physical' ? this.preExposure : 1;
    this._historyPreExposureCorrection =
      this._historyPreExposure > 0 ? preExposure / this._historyPreExposure : 1;
    this._historyPreExposureCorrectionFrame = device.frameInfo.frameCounter;
    scene.dispatchEvent('startrender', scene, this, this._compositor);
    device.pushDeviceStates();
    device.reverseVertexWindingOrder(false);
    scene.getRenderer().renderScene(scene, this);
    device.popDeviceStates();
    this._historyPreExposure = preExposure;
    scene.dispatchEvent('endrender', scene, this, this._compositor);
  }
  /**
   * Prepare current/previous camera transforms used by a motion-vector pass.
   *
   * @param useTAA - Whether to jitter the projection
   * @param width - Width the scene renders at
   * @param height - Height the scene renders at
   * @param upsampling - Output pixels per rendered pixel, see {@link Camera.resolutionScale}
   * @internal
   */
  prepareMotionVectorFrame(useTAA: boolean, width: number, height: number, upsampling = 1): void {
    const device = getDevice();
    if (useTAA) {
      let sequence = Camera._halton23;
      if (upsampling > 1.001) {
        const length = Math.min(Math.max(Math.ceil(8 * upsampling), 8), 64);
        let upsamplingSequence = Camera._halton23Upsampling.get(length);
        if (!upsamplingSequence) {
          upsamplingSequence = halton23(length);
          Camera._halton23Upsampling.set(length, upsamplingSequence);
        }
        sequence = upsamplingSequence;
      }
      const halton = sequence[device.frameInfo.frameCounter % sequence.length];
      this._jitterValue.setXY((halton[0] * 2) / width, (halton[1] * 2) / height);
    } else {
      this._jitterValue.setXY(0, 0);
    }
    this._jitteredVPMatrix.set(this.getProjectionMatrix());
    this._jitteredVPMatrix[8] += this._jitterValue.x;
    this._jitteredVPMatrix[9] += this._jitterValue.y;
    this._jitteredVPMatrix.multiplyRight(this.viewMatrix);
    Matrix4x4.invert(this._jitteredVPMatrix, this._jitteredInvVPMatrix);
    if (!this._prevJitteredVPMatrix) {
      this._prevJitteredVPMatrix = new Matrix4x4();
      this._prevJitteredVPMatrix.set(this._jitteredVPMatrix);
      this._prevJitterValue = new Vector2(this._jitterValue);
    }
    if (!this._prevVPMatrix) {
      this._prevVPMatrix = new Matrix4x4();
      this._prevVPMatrix.set(this.viewProjectionMatrix);
      this._prevPosition = this.getWorldPosition();
    }
  }
  /** Commit camera transforms after a motion-vector frame completes. @internal */
  commitMotionVectorFrame(): void {
    this._prevJitteredVPMatrix!.set(this._jitteredVPMatrix);
    this._prevJitterValue!.set(this._jitterValue);
    this._prevVPMatrix!.set(this.viewProjectionMatrix);
    this._prevPosition = this.getWorldPosition();
  }
  /** Clear temporal camera transforms when motion vectors are not in use. @internal */
  clearMotionVectorFrame(): void {
    this._jitterValue.setXY(0, 0);
    this._prevVPMatrix = null;
    this._prevPosition = null;
    this._prevJitteredVPMatrix = null;
    this._prevJitterValue = null;
    this._jitteredInvVPMatrix.set(this.invViewProjectionMatrix);
  }
  async pickAsync(posX: number, posY: number) {
    this._pickPosX = posX;
    this._pickPosY = posY;
    if (!this._pickResultPromise) {
      this._pickResultPromise = new Promise<Nullable<PickResult>>((resolve) => {
        this._pickResultResolve = (result: Nullable<PickResult>) => {
          resolve(result);
          this._pickResultPromise = null;
          this._pickResultResolve = null;
          this._pickIssued = false;
        };
      });
    }
    return this._pickResultPromise;
  }
  /**
   * The function resolving the pending pick, while it is yet to be drawn. Once drawn it is null
   * until its readback resolves it: a pick waits for the GPU to finish the frames ahead of it, and
   * drawing it again every frame meanwhile piles up one framebuffer per frame of that wait.
   * @internal
   */
  getPickResultResolveFunc() {
    return this._pickIssued ? null : this._pickResultResolve;
  }
  /** Records that the pending pick was drawn, see getPickResultResolveFunc @internal */
  markPickIssued() {
    this._pickIssued = true;
  }
  /**
   * Measures how much of what this camera draws in its next frame is hidden behind other
   * geometry, a diagnostic for occlusion culling: the drawables that pass culling are drawn into
   * an object id buffer at the render size, which is read back to tell which of them show.
   *
   * @remarks
   * Costs a full resolution object id pass and its readback, once. Resolves to null when the
   * camera does not render.
   *
   * @returns The counts, see {@link ObjectVisibilityStats}
   */
  measureVisibilityAsync(): Promise<Nullable<ObjectVisibilityStats>> {
    if (!this._visibilityPromise) {
      this._visibilityPromise = new Promise<Nullable<ObjectVisibilityStats>>((resolve) => {
        this._visibilityResolve = (result: Nullable<ObjectVisibilityStats>) => {
          resolve(result);
          this._visibilityPromise = null;
          this._visibilityResolve = null;
          this._visibilityIssued = false;
        };
      });
    }
    return this._visibilityPromise;
  }
  /**
   * Measures the luminance across the view in the next frame this camera renders, as it reaches
   * the tone mapping, to judge the exposure by: a grid of single pixel samples evenly spread over
   * the view, and optionally the luminance at a world position.
   *
   * @remarks
   * Costs a small draw and its readback, once. The luminance is in the scene's units, cd/m² in
   * physical lighting, whatever the exposure. Needs tone mapping and half float render targets;
   * resolves to null without them. A call while a measurement is pending returns that one.
   *
   * @param options - What to measure besides the grid
   * @returns The measurement, see {@link ExposureMeterReading}
   */
  meterExposureAsync(options?: ExposureMeterOptions): Promise<Nullable<ExposureMeterReading>> {
    if (this._exposureMeterPromise) {
      return this._exposureMeterPromise;
    }
    const tonemap = this._postEffectTonemap.get();
    if (!tonemap?.enabled) {
      return Promise.resolve(null);
    }
    const spot = options?.spot ?? null;
    const promise = new Promise<Nullable<ExposureMeterReading>>((resolve) => {
      tonemap.requestExposureMeter({
        options: { spot: spot ? { x: spot.x, y: spot.y, z: spot.z } : null },
        resolve: (reading) => {
          if (this._exposureMeterPromise === promise) {
            this._exposureMeterPromise = null;
          }
          resolve(reading);
        }
      });
    });
    this._exposureMeterPromise = promise;
    return promise;
  }
  /** The function resolving the pending visibility measurement while it is yet to be drawn @internal */
  getVisibilityResolveFunc() {
    return this._visibilityIssued ? null : this._visibilityResolve;
  }
  /** Records that the pending visibility measurement was drawn @internal */
  markVisibilityIssued() {
    this._visibilityIssued = true;
  }
  /**
   * Whether the drawables culled for this camera this frame need their object colors, for a
   * pending pick or visibility measurement
   * @internal
   */
  needsObjectColors() {
    return !!this.getPickResultResolveFunc() || !!this.getVisibilityResolveFunc();
  }
  /** @internal */
  getPickPosX() {
    return this._pickPosX;
  }
  /** @internal */
  getPickPosY() {
    return this._pickPosY;
  }
  /**
   * Updates the controller state.
   *
   * The scene calls this for its main camera twice per frame, once per phase;
   * the controller is updated only in the phase it declares. Called without a
   * phase, the controller is updated unconditionally.
   *
   * @param deltaTime - Time since the last frame in seconds; defaults to the device's frame time.
   * @param phase - Only update a controller whose `updatePhase` is this.
   */
  updateController(deltaTime?: number, phase?: CameraControllerUpdatePhase) {
    const controller = this._controller;
    if (controller && (!phase || controller.updatePhase === phase)) {
      controller.update(deltaTime);
    }
  }
  /**
   * Reset the controller
   */
  resetController() {
    this._controller?.reset();
  }
  /** @internal */
  get jitteredVPMatrix(): Immutable<Matrix4x4> {
    return this._jitteredVPMatrix;
  }
  /** @internal */
  get jitteredInvVPMatrix(): Immutable<Matrix4x4> {
    return this._jitteredInvVPMatrix;
  }
  /** @internal */
  get jitterValue(): Immutable<Vector2> {
    return this._jitterValue;
  }
  /** @internal */
  get prevJitteredVPMatrix(): Nullable<Immutable<Matrix4x4>> {
    return this._prevJitteredVPMatrix;
  }
  /** @internal */
  get prevJitterValue(): Nullable<Immutable<Vector2>> {
    return this._prevJitterValue;
  }
  /** @internal */
  get prevVPMatrix(): Nullable<Immutable<Matrix4x4>> {
    return this._prevVPMatrix;
  }
  /** @internal */
  get prevPosition(): Nullable<Immutable<Vector3>> {
    return this._prevPosition;
  }
  /**
   * Gets the camera history resource manager for temporal effects.
   */
  getHistoryResourceManager(): Nullable<HistoryResourceManager> {
    return Camera._historyResourceManager.get(this) ?? null;
  }
  /**
   * Sets the camera history resource manager for temporal effects.
   *
   * @internal
   */
  setHistoryResourceManager(manager: HistoryResourceManager): void {
    const current = Camera._historyResourceManager.get(this);
    if (current && current !== manager) {
      current.dispose();
    }
    Camera._historyResourceManager.set(this, manager);
  }
  /** @internal */
  private _renderPipeline: Nullable<RenderPipeline<FrameGraphContext>> = null;
  /**
   * The render pipeline that assembles this camera's frame graph. When null
   * (the default), the shared default Forward+ pipeline is used. Assign a
   * customized pipeline to override rendering for this camera only, e.g.
   * `camera.renderPipeline = createForwardPlusPipeline().insertAfter('SkyPass', myModule)`.
   */
  get renderPipeline(): Nullable<RenderPipeline<FrameGraphContext>> {
    return this._renderPipeline;
  }
  set renderPipeline(pipeline: Nullable<RenderPipeline<FrameGraphContext>>) {
    this._renderPipeline = pipeline;
  }
  /** @internal */
  private setController(controller: Nullable<BaseCameraController>) {
    if (this._controller !== controller) {
      if (controller && controller._getCamera() && controller._getCamera() !== this) {
        throw new Error(
          'Camera.setController failed: one camera controller object cannot be assigned to multiple camera'
        );
      }
      this._controller?._setCamera(null);
      this._controller = controller;
      this._controller?._setCamera(this);
    }
    return this;
  }
  /** @internal */
  protected _invalidate(projectMatrixChanged: boolean) {
    this._dirty = true;
    if (projectMatrixChanged) {
      this._frustumV = null;
    }
  }
  /** @internal */
  protected _compute() {
    this._computeProj();
    Matrix4x4.invertAffine(this.worldMatrix, this._viewMatrix);
    Matrix4x4.multiply(this._projMatrix, this._viewMatrix, this._viewProjMatrix);
    Matrix4x4.invert(this._viewProjMatrix, this._invViewProjMatrix);
    if (!this._frustum) {
      this._frustum = new Frustum(this._viewProjMatrix);
    } else {
      this._frustum.initWithMatrix(this._viewProjMatrix);
    }
  }
  /** @internal */
  protected _computeProj() {}
  /** @internal */
  protected _onTransformChanged(invalidateLocal: boolean) {
    super._onTransformChanged(invalidateLocal);
    this._invalidate(false);
  }
  /** {@inheritdoc SceneNode.onDispose} */
  protected onDispose() {
    super.onDispose();
    this.setController(null);
    this.clearHistoryData();
    this._postEffectBloom.dispose();
    this._postEffectFXAA.dispose();
    this._postEffectMotionBlur.dispose();
    this._postEffectAOView.dispose();
    this._postEffectSSS.dispose();
    this._postEffectPostSSS.dispose();
    this._postEffectSSGI.dispose();
    this._postEffectSSR.dispose();
    this._postEffectTAA.dispose();
    this._postEffectTonemap.dispose();
    this._postEffectColorAdjust.dispose();
    this._oit.dispose();
  }
  /** @internal */
  private createOITForMode(mode: CameraOITMode): OIT | null {
    if (mode === 'abuffer') {
      return new ABufferOIT(this._oitABufferLayers);
    }
    if (mode === 'weighted') {
      return new WeightedBlendedOIT();
    }
    if (mode === 'dual-depth') {
      return new DualDepthPeelingOIT(this._oitDualDepthPeels);
    }
    return null;
  }
  /** @internal */
  private inferOITMode(oit: Nullable<OIT>): Nullable<CameraOITMode> {
    if (!oit) {
      return 'none';
    }
    const type = oit.getType();
    if (type === ABufferOIT.type) {
      return 'abuffer';
    }
    if (type === WeightedBlendedOIT.type) {
      return 'weighted';
    }
    if (type === DualDepthPeelingOIT.type) {
      return 'dual-depth';
    }
    return null;
  }
  /** @internal */
  private posInViewport(x: number, y: number) {
    let rect = this._interactionRect;
    if (!rect && this.viewport) {
      const cvs = getDevice().canvas;
      const vp = this.viewport;
      const vp_x = vp[0];
      const vp_y = cvs.clientHeight - vp[1] - vp[3];
      const vp_w = vp[2];
      const vp_h = vp[3];
      rect = [vp_x, vp_y, vp_w, vp_h];
    }
    if (!rect) {
      return true;
    }
    x -= rect[0];
    y -= rect[1];
    return x >= 0 && x < rect[2] && y >= 0 && y < rect[3];
  }
  /** @internal */
  private dirtyCheck() {
    if (this._adapted) {
      const version = this._screenAdapter.version;
      if (this._adaptedVersion !== version) {
        this._dirty = true;
        this._adaptedViewport = null;
        this._adaptedRelativeViewport = null;
        this._adaptedVersion = version;
      }
    }
    if (this._dirty) {
      this._dirty = false;
      return true;
    }
    return false;
  }
  /** @internal */
  private calcAdaptedViewport(outViewport?: Nullable<number[]>): number[] {
    outViewport = outViewport ?? [];
    const transform = this._screenAdapter.transform;
    outViewport[0] = transform.croppedViewport.x;
    outViewport[1] = transform.croppedViewport.y;
    outViewport[2] = transform.croppedViewport.width;
    outViewport[3] = transform.croppedViewport.height;
    return outViewport;
  }
  /** @internal */
  private calcRelativeAdaptedViewport(outViewport?: Nullable<number[]>): number[] {
    outViewport = outViewport ?? [];
    const transform = this._screenAdapter.transform;
    outViewport[0] = transform.croppedViewport.x - transform.viewportX;
    outViewport[1] = transform.croppedViewport.y - transform.viewportY;
    outViewport[2] = transform.croppedViewport.width;
    outViewport[3] = transform.croppedViewport.height;
    return outViewport;
  }
  /** @internal */
  protected calcAdaptedOrthographicProjection(
    nearClip: number,
    farClip: number,
    outMatrix?: Matrix4x4
  ): Matrix4x4 {
    const matrix = outMatrix ?? new Matrix4x4();
    const transform = this._screenAdapter.transform;
    const scaleX = this._screenAdapter.config.designWidth / transform.viewportWidth;
    const scaleY = this._screenAdapter.config.designHeight / transform.viewportHeight;
    const left = -transform.croppedViewport.width * scaleX * 0.5;
    const right = -left;
    const bottom = transform.croppedViewport.height * scaleY * 0.5;
    const top = -bottom;
    return matrix.ortho(left, right, bottom, top, nearClip, farClip);
  }
  /** @internal */
  protected calcAdaptedPerspectiveProjection(
    fov: number,
    nearClip: number,
    farClip: number,
    outMatrix?: Matrix4x4
  ): Matrix4x4 {
    const matrix = outMatrix ?? new Matrix4x4();
    const transform = this._screenAdapter.transform;
    const aspect = transform.viewportHeight !== 0 ? transform.viewportWidth / transform.viewportHeight : 1;
    const h = nearClip * Math.tan(fov * 0.5);
    const w = h * aspect;
    let left = -w + (2 * w * (transform.croppedViewport.x - transform.viewportX)) / transform.viewportWidth;
    let right =
      w -
      (2 *
        w *
        (transform.viewportX +
          transform.viewportWidth -
          transform.croppedViewport.x -
          transform.croppedViewport.width)) /
        transform.viewportWidth;
    let bottom =
      -h + (2 * w * (transform.croppedViewport.y - transform.viewportY)) / transform.viewportHeight;
    let top =
      h -
      (2 *
        h *
        (transform.viewportY +
          transform.viewportHeight -
          transform.croppedViewport.y -
          transform.croppedViewport.height)) /
        transform.viewportHeight;
    return matrix.frustum(left, right, bottom, top, nearClip, farClip);
  }
}
