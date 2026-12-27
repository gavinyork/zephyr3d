import type { DRef, Immutable, Nullable, TypedArray, Vector4 } from '@zephyr3d/base';
import type {
  AbstractDevice,
  ColorState,
  FaceMode,
  FrameBuffer,
  GPUDataBuffer,
  Texture2D,
  Texture2DArray,
  TextureFormat
} from '@zephyr3d/device';
import type { Camera } from '../camera/camera';
import type { Primitive, RenderPass } from '.';
import type { DrawableInstanceInfo, InstanceData, RenderQueue, RenderQueueRef } from './render_queue';
import type { ShadowMapParams } from '../shadow';
import type { Environment } from '../scene/environment';
import type { DirectionalLight, PunctualLight, Scene, SceneNode } from '../scene';
import type { Compositor } from '../posteffect';
import type { ClusteredLight } from './cluster_light';
import type { MeshMaterial } from '../material';
import type { GlobalBindGroupAllocator } from './globalbindgroup_allocator';
import type { OIT } from './oit';
import type { WaterCausticUniforms } from './water_caustics';
import type { CloudShadowUniforms } from './volumetric_cloud/cloud_shadow';
import type { UnderwaterState } from './underwater';
import type { ScreenGIResult } from './gi/gi_resolve';
import type { VolumetricFogResult } from './volumetric_fog/fog_sampling';
import type { LocalFogVolumeViewData } from './local_fog_volume/lfv_shaders';

/**
 * Picking result target container.
 *
 * Use to override/annotate which scene node (and optional label) a drawable should report
 * when GPU picking or raycast returns a hit.
 *
 * @public
 */
export type PickTarget = { node: SceneNode; label?: string };

/**
 * Context object passed to draw calls and render helpers.
 *
 * It aggregates all per-frame, per-pass, and per-draw state derived from the engine and renderer,
 * including device handles, textures, passes, flags, and post-processing links.
 *
 * Notes:
 * - Not all textures/fields are present for every pass; check for undefined when optional.
 * - Values like `HiZ`, `TAA`, `SSR` signal features the renderer has activated for the current pass.
 *
 * @public
 */
export interface DrawContext {
  /** Render device used for issuing GPU commands. */
  readonly device: AbstractDevice;
  /**
   * Width the scene is rendered at, in pixels: the output width scaled by
   * {@link Camera.resolutionScale}. Every scene pass and every post effect before the upscaling
   * one (TAA) runs at this size.
   */
  readonly renderWidth: number;
  /** Height the scene is rendered at, in pixels, see {@link DrawContext.renderWidth}. */
  readonly renderHeight: number;
  /**
   * Width of the image the frame presents, in pixels: the camera viewport or the drawing buffer.
   * Equals {@link DrawContext.renderWidth} unless the camera renders at a reduced resolution.
   */
  readonly outputWidth: number;
  /** Height of the image the frame presents, in pixels, see {@link DrawContext.outputWidth}. */
  readonly outputHeight: number;
  /** Allocator for global (frame/pass) bind groups and descriptor resources. */
  readonly globalBindGroupAllocator: GlobalBindGroupAllocator;
  /** The camera associated with the current drawing task (may differ from primaryCamera). */
  readonly camera: Camera;
  /** Order-Independent Transparency interface for transparent passes. */
  oit: Nullable<OIT>;
  /** Whether motion vectors are being written this pass (used by TAA/MotionBlur). */
  motionVectors: boolean;
  /** Motion vector texture target when motion vectors are active. */
  motionVectorTexture?: Nullable<Texture2D>;
  /** Whether the depth prepass carries a per-pixel skin profile id this frame. */
  sssProfileId: boolean;
  /** Whether hierarchical depth (Hi-Z) is enabled for the current pass. */
  HiZ: boolean;
  /** Hi-Z (hierarchical Z) depth texture, when generated. */
  HiZTexture: Nullable<Texture2D>;
  /**
   * Whether the screen-space shadow mask path is active for this pass. When true,
   * shadow-casting lights occupy the head of the clustered light buffer and are
   * shaded through the clustered pass sampling a pre-rendered shadow mask, rather
   * than via per-light additive passes.
   */
  screenSpaceShadowMask: boolean;
  /**
   * Screen-space shadow mask array, produced by the ShadowMaskPass when
   * {@link DrawContext.screenSpaceShadowMask} is active. Each RGBA8 layer packs
   * four shadow lights (one per channel); a clustered light at buffer index `i`
   * (1..N) samples `layer = (i-1) >> 2`, `channel = (i-1) & 3`.
   */
  shadowMaskTexture?: Nullable<Texture2DArray>;
  /**
   * Whether light-space thickness was produced this frame. Keyed into the light
   * pass shader/bind group hashes, so the declared and bound global layouts
   * always agree.
   */
  transmissionThickness?: boolean;
  /**
   * Screen-space light-space thickness, produced by the TransmissionThicknessPass
   * for lights with `transmission` enabled. Uses exactly the same packing as
   * {@link DrawContext.shadowMaskTexture} — four lights per RGBA8 layer, indexed
   * by the same clustered-buffer ordinal — so a light's thickness is recovered
   * with the same arithmetic as its shadow factor. Each channel holds
   * `1 - opticalDepth / 5`, so 1 means nothing is in the way.
   */
  transmissionThicknessTexture?: Nullable<Texture2DArray>;
  /**
   * Whether the current clustered light pass should sample the opaque shadow mask
   * for shadow-casting lights. True for the opaque queue; false for transparent
   * queues (e.g. OIT hair), where shadow lights are instead lit inline by the
   * additive passes because the opaque-depth mask does not represent transparent
   * surfaces. Only meaningful while {@link DrawContext.screenSpaceShadowMask} is on.
   */
  shadowMaskClusterSample?: boolean;
  /**
   * Whether screen-space ambient occlusion was computed for this pass. Keyed into the light pass
   * shader/bind group hashes, so the declared and bound global layouts always agree.
   */
  screenSpaceAO?: boolean;
  /**
   * Screen-space ambient occlusion of the opaque scene at the render size (r8, 1 = unoccluded),
   * computed from this camera's depth prepass ahead of the light pass.
   */
  screenAOTexture?: Nullable<Texture2D>;
  /**
   * Whether the current clustered light pass reads {@link DrawContext.screenAOTexture}. True for
   * the opaque queue only: the occlusion belongs to the surfaces of the depth prepass, not to the
   * transparent ones drawn over them. Only meaningful while {@link DrawContext.screenSpaceAO} is on.
   */
  screenAOSample?: boolean;
  /**
   * The probe volume resolved per pixel of the opaque scene ahead of the light pass (see
   * SceneGI.screenResolve), null when the frame resolved none.
   */
  screenGI?: Nullable<ScreenGIResult>;
  /**
   * Whether the current light pass reads {@link DrawContext.screenGI} in place of walking the
   * probes: the opaque queue only, as for {@link DrawContext.screenAOSample}.
   */
  screenGISample?: boolean;
  /**
   * The volumetric fog of the view (see SkyRenderer.volumetricFog), null when the frame renders
   * none. The passes compositing the fog lay it in front of the height fog.
   */
  volumetricFog?: Nullable<VolumetricFogResult>;
  /**
   * @internal
   * The local fog volumes of the view, null when it shows none. The passes compositing the fog lay
   * them between the height fog and the volumetric fog.
   */
  localFogVolumes?: Nullable<LocalFogVolumeViewData>;
  /**
   * Whether a water caustic map was produced this frame and should modulate the
   * caustic light. Keyed into the light pass shader/bind group hashes, so the
   * declared and bound global layouts always agree.
   */
  waterCaustics: boolean;
  /**
   * The light whose additive shadow pass receives the caustics. Only that pass
   * applies them; every other light is unaffected.
   */
  waterCausticLight?: Nullable<PunctualLight>;
  /** Caustic map produced by the WaterCaustics pass. */
  waterCausticTexture?: Nullable<Texture2D>;
  /**
   * Displaced water surface height per water slot, on the same slice as
   * {@link DrawContext.waterCausticTexture}. Produced alongside the map.
   */
  waterCausticHeightTexture?: Nullable<Texture2D>;
  /** Parameters describing the projection of {@link DrawContext.waterCausticTexture}. */
  waterCausticUniforms?: Nullable<WaterCausticUniforms>;
  /**
   * Volumetric cloud shadow map of the sun produced this frame, or null. Keyed into the light pass
   * shader/bind group hashes, so the declared and bound global layouts always agree.
   */
  cloudShadowTexture?: Nullable<Texture2D>;
  /** Projection of {@link DrawContext.cloudShadowTexture}. @internal */
  cloudShadowUniforms?: Nullable<Immutable<CloudShadowUniforms>>;
  /** How much of the cloud shadow reaches lit surfaces, 0 to 1. */
  cloudShadowSurfaceStrength?: number;
  /**
   * The body of water the camera is inside this frame, or null when it is above
   * all of them.
   *
   * Resolved once per frame before the graph is built, because it gates work as
   * early as the light pass: atmospheric fog is suppressed while submerged, the
   * medium being water rather than air.
   */
  underwater: Nullable<UnderwaterState>;
  /** The scene currently being drawn. */
  readonly scene: Scene;
  /** The render pass to which this drawing task belongs. */
  renderPass: Nullable<RenderPass>;
  /** Resource-aware hash for the current pass/draw state, including runtime texture identities. */
  renderPassHash: Nullable<string>;
  /** Shader-only variant hash; excludes runtime resource identities when possible. */
  shaderVariantHash: Nullable<string>;
  /** Whether the output orientation is flipped vertically (e.g., due to framebuffer conventions). */
  flip: boolean;
  /** Whether this is the base lighting pass that draws environment lighting. */
  drawEnvLight: boolean;
  /** Scene environment (sky, IBL, exposure, etc.) used for shading. */
  env: Nullable<Environment>;
  /** Current sub-queue index within the render queue (e.g., opaque, transparent). */
  queue: number;
  /** Whether the current lighting pass is blending light accumulations. */
  lightBlending: boolean;
  /** Scene (non-linear) depth texture bound for sampling. */
  depthTexture?: Texture2D;
  /** Linearized depth texture bound for sampling. */
  linearDepthTexture?: Texture2D;
  /** Depth attachment populated by the scene depth prepass, when current target reuses it. */
  depthPrepassAttachment?: Texture2D;
  /** Scene color texture bound for sampling (previous pass or resolved color). */
  sceneColorTexture?: Texture2D;
  /**
   * The last frame's temporally anti-aliased scene color, linear, at the last frame's
   * pre-exposure (see Camera.historyPreExposureCorrection), and at the output size. Bound
   * alongside {@link DrawContext.sceneColorTexture} while TAA keeps a history of it; screen-space
   * reflections read it where their hits lie in the last frame, free of the aliasing the current
   * frame shows on thin geometry.
   * @internal
   */
  prevSceneColorTexture?: Nullable<Texture2D>;
  /** Default depth buffer format for targets created in this pass. */
  readonly depthFormat: TextureFormat;
  /** Default color buffer format for targets created in this pass. */
  readonly colorFormat: TextureFormat;
  /** Instance data buffer/metadata for the current drawing task (instanced rendering). */
  instanceData?: Nullable<InstanceData>;
  /**
   * Level of detail of the current drawing task's primitive, chosen when it was culled. Set per
   * render queue item, 0 elsewhere.
   */
  primitiveLod?: number;
  /** Compositor used to apply post-processing effects at the end of the frame/pass. */
  compositor?: Nullable<Compositor>;
  /** @internal Map of punctual lights to their shadow map parameters for this pass. */
  shadowMapInfo?: Nullable<Map<PunctualLight, ShadowMapParams>>;
  /** @internal The punctual light currently rendering shadows (shadow pass). */
  currentShadowLight?: Nullable<PunctualLight>;
  /**
   * @internal Which shadow casters a shadow map pass draws, when its light caches shadow maps:
   * 'static' the ones cached, 'movable' the ones drawn afresh every frame; null for all.
   */
  shadowCasterSet?: Nullable<'static' | 'movable'>;
  /**
   * @internal Whether a caster is held by the cached shadow map, while shadowCasterSet is set: a
   * node drawing parts of both sets draws the parts that belong to the pass.
   */
  shadowCasterCached?: Nullable<(node: SceneNode) => boolean>;
  /** Sun/directional light reference for passes that need it. */
  sunLight?: Nullable<DirectionalLight>;
  /** Primary directional light fallback when no explicit sun light is marked. */
  primaryDirectionalLight?: Nullable<DirectionalLight>;
  /** Primary punctual light fallback used by effects that need a representative thin-transmission light. */
  primaryTransmissionLight?: Nullable<PunctualLight>;
  /** Clustered light index/structure for lighting in forward+, clustered shading, etc. */
  clusteredLight?: ClusteredLight;
  /**
   * Light types the light pass shades, as bits `1 << type` (see LIGHT_TYPE_DIRECTIONAL and the
   * others): the lit shaders carry the code of these types only. Keyed into the light pass shader
   * and bind group hashes. Unset outside the light pass.
   */
  lightTypeMask?: number;
  /** Material varying bit flags that influence shader selection. */
  materialFlags: number;
  /** Force cull mode override for special passes (optional). */
  forceCullMode?: Nullable<FaceMode>;
  /** Force color mask state override for special passes (optional). */
  forceColorState?: Nullable<ColorState>;
  /** Screen-space reflections are active this frame/pass. */
  readonly SSR: boolean;
  /** Screen-space diffuse global illumination is active for this frame. */
  SSGI: boolean;
  /** Previous denoised SSGI irradiance, scoped to the opaque light pass. */
  SSGIIrradianceHistoryTexture: Nullable<Texture2D>;
  /** Previous SSGI normal/depth surface data, scoped to the opaque light pass. */
  SSGISurfaceHistoryTexture: Nullable<Texture2D>;
  /** Screen-space subsurface scattering is active this frame/pass. */
  SSS: boolean;
  /** Per-pixel perceptual roughness and reflection data for opaque scene surfaces. */
  SceneRoughnessTexture: Nullable<Texture2D>;
  /** Encoded world-space normal for opaque scene surfaces. */
  SceneNormalTexture: Nullable<Texture2D>;
  /** SSS profile texture (rgb = scatter strength, a = transmission mask). */
  SSSProfileTexture: Nullable<Texture2D>;
  /** SSS param texture (r = normalized profile slot, g = blur width). */
  SSSParamTexture: Nullable<Texture2D>;
  /** SSS diffuse-lighting texture used so scattering can preserve specular detail. */
  SSSDiffuseTexture: Nullable<Texture2D>;
  /** SSS transmission-lighting texture used for thin-shell/backscatter contributions. */
  SSSTransmissionTexture: Nullable<Texture2D>;
  /** SSS mask texture. */
  SSSMaskTexture: Nullable<Texture2D>;
  /**
   * Per-pixel skin profile id written by the depth prepass, `0` where the pixel
   * is not skin.
   *
   * @remarks
   * Normalized as `id / 255`, matching {@link SSSProfile.encodedId}, and stored
   * in an `r8unorm` target so the round trip is exact.
   */
  SSSProfileIdTexture: Nullable<Texture2D>;
  /** Skin screen-space scattering is active this frame. */
  postSSS: boolean;
  /** SSR SDF proxy uniform buffer (pair of vec4: min.xyz / max.xyz for each box). */
  ssrSDFBoxBuffer: Nullable<GPUDataBuffer>;
  /** Number of valid SDF proxy boxes in `ssrSDFBoxBuffer`. */
  ssrSDFBoxCount: number;
  /** Final framebuffer target where the last stage renders. */
  finalFramebuffer: Nullable<FrameBuffer>;
  /** Intermediate framebuffer used by the compositor or multi-pass pipelines. */
  intermediateFramebuffer: Nullable<FrameBuffer>;
}

/**
 * Morph Data
 * @public
 */
export type MorphData = {
  width: number;
  height: number;
  data: Float32Array<ArrayBuffer>;
  texture?: DRef<Texture2D>;
};

/**
 * Additional skinning influence data beyond the base 4 vertex attributes.
 * @public
 */
export type SkinInfluenceData = {
  width: number;
  height: number;
  influenceCount: number;
  data: Float32Array<ArrayBuffer>;
  texture?: DRef<Texture2D>;
};

/**
 * Morph information
 * @public
 */
export type MorphInfo = { data: TypedArray; buffer?: DRef<GPUDataBuffer>; names: Record<string, number> };

/**
 * Base interface for a drawable (renderable) object.
 *
 * A drawable encapsulates geometry, material, and GPU-resident data required to be rendered.
 * Implementations integrate with render queues, batching, and instancing.
 *
 * @public
 */
export interface Drawable {
  /** Gets the display name of the drawable object (for debugging/UI). */
  getName(): string;
  /** Unique, stable identifier for the drawable, used in caches and picking. */
  getDrawableId(): number;
  /** Returns the owning scene node (transform and hierarchy). */
  getNode(): SceneNode;
  /**
   * Returns the pick target override to be reported when this object is picked.
   *
   * If not set, a default target derived from the node/material may be used.
   */
  getPickTarget(): PickTarget;
  /** Returns the texture containing bone matrices for skinned meshes. */
  getBoneMatrices(): Nullable<Texture2D>;
  /** Returns additional per-vertex skinning influences packed in a texture, if needed. */
  getSkinInfluenceData(): Nullable<SkinInfluenceData>;
  /** Returns the unique color used for GPU picking (object ID in color). */
  getObjectColor(): Vector4;
  /** Returns the morph target data texture (if morphing is used). */
  getMorphData(): Nullable<MorphData>;
  /** Returns the morph information buffer (weights, ranges, etc.). */
  getMorphInfo(): Nullable<MorphInfo>;
  /**
   * Computes the distance used for sorting (e.g., transparent draw order).
   *
   * @param camera - Camera from which to compute distance (usually camera -\> object).
   */
  getSortDistance(camera: Camera): number;
  /** Returns the type/category of render queue this object belongs to. */
  getQueueType(): number;
  /** Whether the object requires access to the scene color buffer. */
  needSceneColor(): boolean;
  /** Whether the object requires access to the scene depth (linear or non-linear). */
  needSceneDepth(): boolean;
  /**
   * Whether the object queries the Hi-Z pyramid's nearest-depth channel.
   *
   * Turns that channel on for the frame, which doubles the pyramid's bandwidth,
   * so only a drawable that actually samples it should say yes.
   *
   * Optional: almost nothing needs it, and requiring it would break every
   * external Drawable implementation for the sake of a `return false`.
   */
  needHiZNearest?(): boolean;
  /**
   * Whether the object traces screen-space rays its shader can march through the Hi-Z pyramid
   * instead of the linear depth. The pyramid is built for such a frame when the camera has
   * {@link Camera.HiZ} on.
   *
   * Optional, like {@link Drawable.needHiZNearest}.
   */
  needHiZ?(): boolean;
  /** True if shading is unlit (does not depend on scene lighting). */
  isUnlit(): boolean;
  /** Returns the bound material driving shading for this drawable. */
  getMaterial(): Nullable<MeshMaterial>;
  /** Returns the geometry primitive to be drawn. */
  getPrimitive(): Nullable<Primitive>;
  /**
   * Pushes a reference to the current render queue for cleanup or back-references.
   *
   * Useful for batching or delayed state application.
   */
  pushRenderQueueRef(ref: RenderQueueRef): void;
  /**
   * Applies transform-related uniforms to the active bind group or pipeline.
   *
   * @param renderQueue - The current render queue issuing this draw.
   */
  applyTransformUniforms(renderQueue: RenderQueue): void;
  /**
   * Issues draw commands for this object.
   *
   * @param ctx - Full draw context for the current pass.
   * @param renderQueue - The current render queue issuing this draw.
   * @param hash - Optional hash key for render bundle or pipeline caching.
   */
  draw(ctx: DrawContext, renderQueue: Nullable<RenderQueue>, hash?: string): void;
  /**
   * Updates internal state or GPU resources for this drawable, if needed.
   */
  updateState(): void;
  /**
   * Returns true if the object supports instanced rendering.
   *
   * When true, the object should also implement the {@link BatchDrawable} methods.
   */
  isBatchable(): this is BatchDrawable;
  /** Releases all GPU resources and detaches from the renderer. */
  dispose(): void;
}

/**
 * Interface for drawables that support hardware instancing.
 *
 * Instanced drawables supply instance-specific uniforms, offsets, and strides
 * to allow a single draw call to render many instances efficiently.
 *
 * @public
 */
export interface BatchDrawable extends Drawable {
  /**
   * Returns a stable instance ID string for use with the given render pass.
   *
   * Used to group compatible instances into batches within a pass.
   *
   * @param renderPass - The render pass to which current drawing task belongs.
   * @internal
   */
  getInstanceId(renderPass: RenderPass): string;
  /**
   * Returns a tightly-packed float array of instance uniforms for GPU upload.
   *
   * The returned memory should be compatible with ArrayBuffer views used by the renderer.
   *
   * @internal
   */
  getInstanceUniforms(): Float32Array<ArrayBuffer>;
  /**
   * Applies instance stride and starting offset to the active bind group.
   *
   * This informs the shader how to index into the instance buffer for this batch.
   *
   * @param renderQueue - Render queue associated with the bind group or pipeline.
   * @param stride - Per-instance stride in bytes or floats (renderer-defined).
   * @param offset - Starting instance offset within the instance buffer.
   * @internal
   */
  applyInstanceOffsetAndStride(renderQueue: RenderQueue, stride: number, offset: number): void;
  /**
   * Applies material uniforms for a single instance group.
   *
   * @param instanceInfo - Instance data information for this batch.
   * @internal
   */
  applyMaterialUniforms(instanceInfo: DrawableInstanceInfo): void;
  /**
   * Applies material uniforms across all grouped instance informations belonging to this material.
   *
   * Useful when batching merges multiple instance groups sharing the same material.
   *
   * @internal
   */
  applyMaterialUniformsAll(): void;
}
