import type { Nullable } from '@zephyr3d/base';
import { DEBUG_VIEWS, DEPTH_CLEAR_VALUE, DEPTH_COMPARE_DEFAULT, Vector4 } from '@zephyr3d/base';
import type {
  AbstractDevice,
  BindGroup,
  FrameBuffer,
  GPUProgram,
  Texture2D,
  Texture2DArray,
  TextureFormat
} from '@zephyr3d/device';
import type { DrawContext } from '../drawable';
import {
  RenderQueue,
  type RenderItemList,
  type RenderItemListInfo,
  type RenderQueueItem
} from '../render_queue';
import type { PunctualLight, Scene } from '../../scene';
import type { Camera } from '../../camera';
import { LightPass } from '../lightpass';
import { ShadowMapPass } from '../shadowmap_pass';
import { DepthPass } from '../depthpass';
import { ClusteredLight } from '../cluster_light';
import { ShadowMaskRenderer } from '../shadow_mask_pass';
import { drawShadowCacheDebug } from '../shadow_cache_debug';
import { TransmissionThicknessRenderer } from '../transmission_thickness_pass';
import { buildHiZ, getHiZFormat } from '../hzb';
import { GTAORenderer } from '../gtao';
import { GIResolveRenderer } from '../gi/gi_resolve';
import { VolumetricFogRenderer } from '../volumetric_fog/volumetric_fog';
import { prepareLocalFogVolumes, updateLocalFogVolumeLighting } from '../local_fog_volume/lfv_renderer';
import { computeSceneColorRegion } from '../scene_color_region';
import { LocalFogVolumeTiles } from '../local_fog_volume/lfv_tiles';
import { CopyBlitter } from '../../blitter';
import { fetchSampler } from '../../utility/misc';
import { MaterialVaryingFlags, SCENE_COLOR_MAX_LOD } from '../../values';
import { MAX_CAUSTIC_WATERS, ShaderHelper } from '../../material/shader/helper';
import { AbstractPostEffect, PostEffectLayer } from '../../posteffect/posteffect';
import { TAA } from '../../posteffect/taa';
import { RenderGraph } from './rendergraph';
import { RenderGraphExecutor } from './executor';
import { RGTextureAffinityCache } from './texture_affinity_cache';
import { DevicePoolAllocator } from './device_pool_allocator';
import { HistoryResourceManager } from './history_resource_manager';
import { RGHistoryResources } from './history_resources';
import { RGBlackboard, FrameResources, type FrameResourceKey } from './blackboard';
import { OrderingScope } from './render_context';
import type { FrameGraphContext } from './frame_graph_context';
import type { RenderModule } from './render_module';
import { RenderPipeline } from './render_pipeline';
import type { FrameResourceRequirements } from './frame_resource_requirements';
import { mergeFrameResourceRequirements } from './frame_resource_requirements';
import type {
  RGExecuteContext,
  RGHandle,
  RGPassBuilder,
  RGResolvedSize,
  RGTextureAttachment,
  RGTextureDesc,
  RGTextureHandle
} from './types';
import { renderObjectColors, renderObjectVisibility } from '../gpu_picking';
import type { Primitive } from '../primitive';
import { BoxShape } from '../../shapes';
import type { Water } from '../../scene/water';
import { WaterCausticsRenderer } from '../water_caustics';
import { selectUnderwaterSource, UnderwaterRenderer } from '../underwater';

const _scenePass = new LightPass();
const _depthPass = new DepthPass();
const _shadowMapPass = new ShadowMapPass();
const _shadowMaskRenderer = new ShadowMaskRenderer();
const _transmissionThicknessRenderer = new TransmissionThicknessRenderer();
const _waterCausticsRenderer = new WaterCausticsRenderer();
const _underwaterRenderer = new UnderwaterRenderer();
/** Resolves the refraction background, see stabilizesSceneColorCopy */
let _sceneColorCopyTAA: Nullable<TAA> = null;
const _sceneColorRegion = new Vector4();
const _devicePoolAllocator = new DevicePoolAllocator();
/** Clear value of the light pass's main target, the scene color */
const LIGHT_PASS_CLEAR_COLOR = new Vector4(0, 0, 0, 1);
/**
 * Clear value of the light pass's surface targets (roughness, normal, subsurface data and mask):
 * zero reads as no surface data, and the subsurface mask's zero alpha as no subsurface scattering.
 */
const SURFACE_DATA_CLEAR_COLOR = new Vector4(0, 0, 0, 0);
/**
 * Sets the light pass clears for a target with the given number of color attachments: the main
 * target to the given value, or left as it is with null, and every surface target to empty.
 */
function setLightPassClearColors(colorTargetCount: number, sceneColorClear: Nullable<Vector4>) {
  if (colorTargetCount > 1) {
    const colors: Nullable<Vector4>[] = new Array(colorTargetCount).fill(SURFACE_DATA_CLEAR_COLOR);
    colors[0] = sceneColorClear;
    _scenePass.clearColors = colors;
  } else {
    _scenePass.clearColor = sceneColorClear;
  }
}
/**
 * Clear value for the depth prepass's skin profile id target.
 *
 * @remarks
 * 0 is "not skin". It has to differ from the depth target's clear, which is the
 * far plane rather than an id.
 */
const SKIN_PROFILE_ID_CLEAR = new Vector4(0, 0, 0, 0);
const _textureAffinityCaches = new WeakMap<
  Camera,
  { device: AbstractDevice; cache: RGTextureAffinityCache<Texture2D> }
>();

function getTextureAffinityCache(camera: Camera, device: AbstractDevice): RGTextureAffinityCache<Texture2D> {
  const current = _textureAffinityCaches.get(camera);
  if (current?.device === device) {
    return current.cache;
  }
  const cache = new RGTextureAffinityCache<Texture2D>();
  _textureAffinityCaches.set(camera, { device, cache });
  return cache;
}

/** Test-only access to the shared scene pass. @internal */
export function _getScenePassForTest(): LightPass {
  return _scenePass;
}

const SURFACE_MRT_FLAGS =
  MaterialVaryingFlags.SCENE_STORE_ROUGHNESS |
  MaterialVaryingFlags.SSS_STORE_PROFILE |
  MaterialVaryingFlags.SSS_STORE_DIFFUSE |
  MaterialVaryingFlags.SCENE_STORE_NORMAL |
  MaterialVaryingFlags.SSS_STORE_TRANSMISSION |
  MaterialVaryingFlags.SKIN_SSS_STORE;

function getCoreMaterial(material: unknown): unknown {
  return (material as { coreMaterial?: unknown } | null | undefined)?.coreMaterial ?? material ?? null;
}

function hasSSSMaterialCore(material: unknown): boolean {
  return !!(getCoreMaterial(material) as { subsurfaceProfile?: unknown } | null)?.subsurfaceProfile;
}

function hasPostSSSMaterialCore(material: unknown): boolean {
  return !!(getCoreMaterial(material) as { postSSS?: unknown } | null)?.postSSS;
}

function renderQueueHasActiveSSS(renderQueue: RenderQueue): boolean {
  const itemList = renderQueue.itemList;
  if (!itemList) {
    return false;
  }
  const lists = [...itemList.opaque.lit, ...itemList.opaque.unlit];
  for (const list of lists) {
    for (const material of list.materialList) {
      if (hasSSSMaterialCore(material)) {
        return true;
      }
    }
  }
  return false;
}

function renderQueueHasActivePostSSS(renderQueue: RenderQueue): boolean {
  const itemList = renderQueue.itemList;
  if (!itemList) {
    return false;
  }
  const lists = [...itemList.opaque.lit, ...itemList.opaque.unlit];
  for (const list of lists) {
    for (const material of list.materialList) {
      if (hasPostSSSMaterialCore(material)) {
        return true;
      }
    }
  }
  return false;
}

/** Whether the frame draws any surface that receives screen-space reflections. */
function renderQueueHasSSRReceiver(renderQueue: RenderQueue): boolean {
  const itemList = renderQueue.itemList;
  if (!itemList) {
    return false;
  }
  const lists = [...itemList.opaque.lit, ...itemList.opaque.unlit];
  for (const list of lists) {
    for (const material of list.materialList) {
      const core = getCoreMaterial(material) as { isSSRReceiver?: () => boolean } | null;
      if (core?.isSSRReceiver?.()) {
        return true;
      }
    }
  }
  return false;
}

function filterActualSSSItemList(items: RenderQueueItem[]): RenderQueueItem[] {
  return items.filter((item) => hasSSSMaterialCore(item.drawable.getMaterial?.()));
}

function filterActualSSSMaterialList(materialList: Set<any>): Set<any> {
  const filtered = new Set<any>();
  materialList.forEach((mat) => {
    if (hasSSSMaterialCore(mat)) {
      filtered.add(mat);
    }
  });
  return filtered;
}

function cloneActualSSSListInfo(source: RenderItemListInfo, _targetQueue: RenderQueue): RenderItemListInfo {
  return {
    itemList: filterActualSSSItemList(source.itemList),
    skinItemList: filterActualSSSItemList(source.skinItemList),
    morphItemList: filterActualSSSItemList(source.morphItemList),
    skinAndMorphItemList: filterActualSSSItemList(source.skinAndMorphItemList),
    instanceItemList: filterActualSSSItemList(source.instanceItemList),
    skinInstanceItemList: filterActualSSSItemList(source.skinInstanceItemList),
    materialList: filterActualSSSMaterialList(source.materialList),
    // Gathered from the filtered lists when drawn
    itemMaterials: new Map(),
    instanceList: {},
    instanceLods: {},
    renderQueue: source.renderQueue
  };
}

function cloneActualSSSBundle(
  source: RenderItemList['opaque'],
  targetQueue: RenderQueue
): RenderItemList['opaque'] {
  return {
    lit: source.lit.map((info) => cloneActualSSSListInfo(info, targetQueue)),
    unlit: source.unlit.map((info) => cloneActualSSSListInfo(info, targetQueue))
  };
}

function hasAnyActualSSSItems(renderItems: RenderItemListInfo[]): boolean {
  return renderItems.some(
    (info) =>
      info.itemList.length > 0 ||
      info.skinItemList.length > 0 ||
      info.morphItemList.length > 0 ||
      info.skinAndMorphItemList.length > 0 ||
      info.instanceItemList.length > 0 ||
      info.skinInstanceItemList.length > 0
  );
}

function createActualSSSRenderQueue(renderQueue: RenderQueue): RenderQueue | null {
  const itemList = renderQueue.itemList;
  if (!itemList) {
    return null;
  }
  const queue = new RenderQueue(_scenePass);
  const sssOpaque = cloneActualSSSBundle(itemList.opaque, queue);
  if (!hasAnyActualSSSItems([...sssOpaque.lit, ...sssOpaque.unlit])) {
    queue.dispose();
    return null;
  }
  const emptyBundle = { lit: [], unlit: [] };
  const target = queue as unknown as {
    _itemList: RenderItemList;
    _shadowedLightList: PunctualLight[];
    _unshadowedLightList: PunctualLight[];
    _sunLight: typeof renderQueue.sunLight;
    _primaryDirectionalLight: typeof renderQueue.primaryDirectionalLight;
    _primaryTransmissionLight: typeof renderQueue.primaryTransmissionLight;
    _needSceneColor: boolean;
    _needSceneDepth: boolean;
    _needSceneColorWithDepth: boolean;
    _drawTransparent: boolean;
  };
  target._itemList = {
    opaque: sssOpaque,
    transmission: emptyBundle,
    transparent: emptyBundle,
    transmission_trans: emptyBundle
  };
  target._shadowedLightList = renderQueue.shadowedLights;
  target._unshadowedLightList = renderQueue.unshadowedLights;
  target._sunLight = renderQueue.sunLight;
  target._primaryDirectionalLight = renderQueue.primaryDirectionalLight;
  target._primaryTransmissionLight = renderQueue.primaryTransmissionLight;
  target._needSceneColor = false;
  target._needSceneDepth = false;
  target._needSceneColorWithDepth = false;
  target._drawTransparent = false;
  return queue;
}

function getSurfaceTextureFormat(ctx: DrawContext): TextureFormat {
  const caps = ctx.device.getDeviceCaps?.();
  return caps?.textureCaps.supportHalfFloatColorBuffer ? 'rgba16f' : 'rgba8unorm';
}

function getTextureFormatBytes(ctx: DrawContext, format: TextureFormat): number {
  return ctx.device.getDeviceCaps().textureCaps.getTextureFormatInfo(format).size;
}

function supportsSSGIRenderTargets(ctx: DrawContext): boolean {
  const caps = ctx.device.getDeviceCaps();
  const rgba16fBytes = caps.textureCaps.getTextureFormatInfo('rgba16f').size;
  return !!(
    caps.textureCaps.supportHalfFloatColorBuffer &&
    caps.framebufferCaps.maxDrawBuffers >= 2 &&
    caps.framebufferCaps.maxColorAttachmentBytesPerSample >= rgba16fBytes * 2
  );
}

function shouldStoreSSSDiffuse(ctx: DrawContext): boolean {
  return ctx.camera.sssStrength > 0 && ctx.camera.sssBlurScale > 0;
}

function shouldStoreSSSTransmission(ctx: DrawContext): boolean {
  return ctx.camera.sssStrength > 0 && ctx.camera.sssTransmissionStrength > 0;
}

function getSSSLightingTextureFormat(
  ctx: DrawContext,
  attachmentCount: number,
  surfaceAttachmentCount: number
): TextureFormat {
  const colorFormat = ctx.colorFormat!;
  if (surfaceAttachmentCount === 0 || attachmentCount === 0) {
    return colorFormat;
  }
  const caps = ctx.device.getDeviceCaps();
  // MRT graph textures are not resolved on DrawContext yet.
  const surfaceFormat = getSurfaceTextureFormat(ctx);
  const colorBytes =
    getTextureFormatBytes(ctx, colorFormat) +
    getTextureFormatBytes(ctx, surfaceFormat) * surfaceAttachmentCount;
  const fullPrecisionBytes = colorBytes + getTextureFormatBytes(ctx, colorFormat) * attachmentCount;
  if (fullPrecisionBytes <= caps.framebufferCaps.maxColorAttachmentBytesPerSample) {
    return colorFormat;
  }
  return 'rgba8unorm';
}

function getFullMipLevelCount(width: number, height: number): number {
  return Math.max(1, Math.floor(Math.log2(Math.max(1, width, height))) + 1);
}

/**
 * Levels the scene colour copy is allocated with.
 *
 * Deep enough to serve the refraction blur of water and of most materials, which
 * clamp their own LOD, and no deeper: every level costs a pass to generate on each
 * grab. Capped against the full chain so a small render target stays legal.
 *
 * Frosted glass spreads the light of what is far behind it over much of the screen.
 * Where a surface asks for it the levels go on until the shorter side is two or three
 * texels: one of them still tells the left from the right and the ground from the sky.
 */
function getSceneColorMipLevelCount(width: number, height: number, deep: boolean): number {
  const count = Math.min(SCENE_COLOR_MAX_LOD + 1, getFullMipLevelCount(width, height));
  return deep ? Math.max(count, Math.floor(Math.log2(Math.max(1, Math.min(width, height))))) : count;
}

/**
 * Whether the scene renders at the size of the final target. Only then may it share the final
 * framebuffer's depth and colour; at a reduced resolution (Camera.resolutionScale) the scene
 * keeps targets of its own and the end of the chain scales up into the final target.
 */
function rendersAtOutputSize(ctx: DrawContext): boolean {
  return ctx.renderWidth === ctx.outputWidth && ctx.renderHeight === ctx.outputHeight;
}

function hasSurfaceMRT(ctx: DrawContext): boolean {
  return !!(ctx.materialFlags & SURFACE_MRT_FLAGS);
}

/**
 * Whether the light pass writes surface targets beside the scene colour (see
 * LightPassModule), from the options alone, before any of them exists.
 */
function lightPassWritesSurfaceTargets(ctx: DrawContext, options: ForwardPlusOptions): boolean {
  return (
    options.sceneRoughness ||
    options.sceneNormal ||
    options.postSSS ||
    (options.sss && (shouldStoreSSSDiffuse(ctx) || shouldStoreSSSTransmission(ctx)))
  );
}

/**
 * Whether the light pass copies the refraction background off its own target once the
 * opaque scene, the sky and the fog are in it, in place of the SceneColorGrab pass
 * rendering them ahead of it. Taken where the light pass writes surface targets: the
 * copy has none, so the light pass would otherwise draw the whole opaque scene a second
 * time to fill them. The background then has the opaque surfaces as the light pass
 * shades them, which is without the reflections SSR adds back afterwards.
 *
 * Not where SSR has put the transmission surfaces into the depth buffer ahead of the
 * light pass: the background is what lies behind them, which the grab pass renders
 * against a depth of its own.
 */
function grabsSceneColorInLightPass(ctx: DrawContext, options: ForwardPlusOptions): boolean {
  return (
    options.needSceneColor &&
    !options.needsTransmissionDepthForSSR &&
    lightPassWritesSurfaceTargets(ctx, options)
  );
}

/**
 * Imports the last frame's TAA output for the geometry drawn over the scene color copy, see
 * DrawContext.prevSceneColorTexture. Only a half float one: an 8-bit history has its highlights
 * clipped. Not while the camera is under water, the history then holding the medium the
 * Underwater module composited over the scene, which what reads it would apply again. WebGPU
 * only: the water that reads it already takes nearly all of WebGL 2's 16 texture units.
 */
function importPrevSceneColor(fg: FrameGraphContext): Nullable<RGHandle> {
  const { graph, ctx, options } = fg;
  if (
    !fg.history ||
    ctx.device.type !== 'webgpu' ||
    !options.needSceneColor ||
    !ctx.camera.TAA ||
    !ctx.motionVectors ||
    ctx.underwater
  ) {
    return null;
  }
  const size = { width: ctx.outputWidth, height: ctx.outputHeight };
  return fg.history.importPreviousIfCompatible(
    graph,
    RGHistoryResources.TAA_COLOR,
    { format: 'rgba16f', sizeMode: 'absolute', ...size },
    size
  );
}

/**
 * Whether the refraction background gets an anti-aliasing of its own, see Material.distortsSceneColor
 */
function stabilizesSceneColorCopy(fg: FrameGraphContext) {
  return (
    !!fg.history &&
    fg.options.needSceneColor &&
    fg.options.motionVectors &&
    fg.ctx.camera.TAA &&
    fg.frame.renderQueue.distortsSceneColor()
  );
}

/** Describes the refraction background texture, see createSceneColorCopy */
function getSceneColorCopyDesc(ctx: DrawContext, options: ForwardPlusOptions): RGTextureDesc {
  const deep = options.needSceneColorMips;
  return {
    format: ctx.colorFormat!,
    label: 'sceneColorCopy',
    mipLevels: getSceneColorMipLevelCount(ctx.renderWidth, ctx.renderHeight, deep),
    allocationKey: `ForwardPlus.SceneColorCopy${deep ? '.Deep' : ''}`
  };
}

/**
 * Declares the refraction background texture, see FrameResources.SceneColorCopy.
 *
 * @remarks
 * A few mip levels, because the refraction background is sampled at a LOD and not
 * only at mip 0: water picks one from how deep and how turbid the column is, so a
 * stone under clear shallows stays sharp while the same stone under metres of silt
 * smears. With a single-level texture the sampler returned mip 0 whatever LOD was
 * asked for, and the blur did nothing.
 *
 * Nothing here generates the chain - both backends do it when the framebuffer is
 * unbound, for any colour attachment with more than one level (WebGL
 * `framebuffer_webgl.ts` unbind, WebGPU `renderpass_webgpu.ts` end), and
 * `generateMipmaps` defaults to true on colour attachments. The level count is the
 * whole precondition.
 *
 * Not the full chain down to 1x1. The consumer clamps its LOD, and the coarsest
 * levels of a full chain average across the whole frame - a sample from one stops
 * being "what is behind the water" and becomes the mean of the image. Generating them
 * would cost bandwidth every frame to produce levels nothing may read.
 */
function createSceneColorCopy(builder: RGPassBuilder, ctx: DrawContext, options: ForwardPlusOptions) {
  return builder.createTexture(getSceneColorCopyDesc(ctx, options));
}

function getLightPassColorAttachments(
  ctx: DrawContext,
  colorAttachment: TextureFormat | Texture2D
): TextureFormat | Texture2D | Array<TextureFormat | Texture2D> {
  const attachments: Array<TextureFormat | Texture2D> = [colorAttachment];
  if (ctx.materialFlags & MaterialVaryingFlags.SCENE_STORE_ROUGHNESS) {
    attachments.push(ctx.SceneRoughnessTexture!);
  }
  if (ctx.materialFlags & MaterialVaryingFlags.SCENE_STORE_NORMAL) {
    attachments.push(ctx.SceneNormalTexture!);
  }
  if (ctx.materialFlags & MaterialVaryingFlags.SSS_STORE_PROFILE) {
    attachments.push(ctx.SSSProfileTexture!, ctx.SSSParamTexture!);
  }
  if (ctx.materialFlags & MaterialVaryingFlags.SSS_STORE_DIFFUSE) {
    attachments.push(ctx.SSSDiffuseTexture!);
  }
  if (ctx.materialFlags & MaterialVaryingFlags.SSS_STORE_TRANSMISSION) {
    attachments.push(ctx.SSSTransmissionTexture!);
  }
  if (ctx.materialFlags & MaterialVaryingFlags.SKIN_SSS_STORE) {
    attachments.push(ctx.SSSMaskTexture!);
  }
  return attachments.length === 1 ? attachments[0] : attachments;
}

/** Per-frame Forward+ feature options. @public */
export interface ForwardPlusOptions {
  /** Enable depth prepass (always true for now). */
  depthPrepass: boolean;
  /** Enable motion vectors (requires TAA or motionBlur). */
  motionVectors: boolean;
  /**
   * Carry a per-pixel skin profile id out of the depth prepass.
   *
   * @remarks
   * Implied by {@link ForwardPlusOptions.postSSS}. The id has to be produced this
   * early because the transmission thickness pass reads it and runs before the
   * light pass.
   */
  sssProfileId: boolean;
  /** Enable Hi-Z pyramid (for SSR ray tracing). */
  hiZ: boolean;
  /**
   * Add the nearest-depth channel to the Hi-Z pyramid (for proximity queries).
   * Implies {@link ForwardPlusOptions.hiZ}.
   */
  hiZNearest: boolean;
  /** Produce opaque-scene world normals. */
  sceneNormal: boolean;
  /** Produce opaque-scene roughness data. */
  sceneRoughness: boolean;
  /** Produce and consume the clustered screen-space shadow mask. */
  shadowMask: boolean;
  /**
   * Compute screen-space ambient occlusion (GTAO) ahead of the light pass, which darkens the
   * indirect light with it. Implies {@link ForwardPlusOptions.hiZ}.
   */
  screenAO: boolean;
  /**
   * Resolve the probe volume per pixel of the opaque scene ahead of the light pass, at half or the
   * full render resolution, see SceneGI.screenResolve.
   */
  screenGI: 'off' | 'half' | 'full';
  /** Enable screen-space reflections. */
  ssr: boolean;
  /** Enable screen-space diffuse global illumination. */
  ssgi: boolean;
  /** Whether GPU picking is requested this frame. */
  gpuPicking: boolean;
  /** Whether transmission/refraction materials are present. */
  needSceneColor: boolean;
  /** Whether one of them reads levels of it above SCENE_COLOR_MAX_LOD. */
  needSceneColorMips: boolean;
  /** Whether scene-color-dependent materials also require scene depth. */
  needSceneColorWithDepth: boolean;
  /** Whether SSR needs transmission depth before the main light pass. */
  needsTransmissionDepthForSSR: boolean;
  /** Enable screen-space subsurface scattering. */
  sss: boolean;
  /** Enable the stylized skin-specific SSS pass. */
  postSSS: boolean;
  /** Whether height fog is composited over the opaque scene this frame. */
  fogPresents: boolean;
}

/** Derive Forward+ options from scene and camera state. @internal */
export function deriveForwardPlusOptions(
  scene: Scene,
  camera: Camera,
  deviceType: string,
  renderQueue: RenderQueue
): ForwardPlusOptions {
  // The camera switch caps it; the queue says whether any visible surface takes it
  const ssr =
    camera.SSR && !!scene.env.light.envLight?.hasRadiance() && renderQueueHasSSRReceiver(renderQueue);
  const ssgi =
    camera.SSGI &&
    camera.HDR &&
    camera.ssgiIntensity > 0 &&
    scene.env.light.type === 'ibl' &&
    !!scene.env.light.envLight?.hasRadiance() &&
    !!scene.env.light.envLight?.hasIrradiance();
  const sss = camera.SSS && renderQueueHasActiveSSS(renderQueue);
  // No camera switch for this one: a skin material always wants its diffusion,
  // and the queue already says whether the frame draws any.
  const postSSS = renderQueueHasActivePostSSS(renderQueue);
  const needSceneColor = renderQueue.needSceneColor();
  const needSceneColorWithDepth = renderQueue.needSceneColorWithDepth();
  // Requested by materials rather than by a post effect, so it is resolved here
  // instead of in resolveFrameResourceRequirements.
  const needHiZNearest = renderQueue.needHiZNearest() || camera.HiZNearest;
  return {
    depthPrepass: true,
    motionVectors: false,
    // The camera's HiZ switch speeds up the screen-space rays of materials (water reflections)
    // as well as those of the SSR effect
    hiZ: needHiZNearest || (camera.HiZ && renderQueue.needHiZ()),
    hiZNearest: needHiZNearest,
    sceneNormal: false,
    sceneRoughness: false,
    shadowMask: false,
    screenAO: !!camera.SSAO,
    screenGI: GIResolveRenderer.getMode(scene, deviceType),
    ssr: !!ssr,
    ssgi: !!ssgi,
    gpuPicking: camera.needsObjectColors(),
    needSceneColor,
    needSceneColorMips: renderQueue.needSceneColorMips(),
    needSceneColorWithDepth,
    needsTransmissionDepthForSSR: !!ssr && needSceneColor && !needSceneColorWithDepth,
    sss: !!sss,
    postSSS: !!postSSS,
    // Driven entirely by postSSS: the id exists to serve the diffusion and the
    // transmission thickness pass, and both are gated on the same condition.
    sssProfileId: !!postSSS,
    fogPresents: !!scene.env.sky?.fogPresents
  };
}

function resolveFrameResourceRequirements(
  ctx: DrawContext,
  options: ForwardPlusOptions,
  requirements: FrameResourceRequirements
): void {
  options.motionVectors ||= !!requirements.motionVector;
  options.hiZNearest ||= !!requirements.hiZNearest;
  // The nearest channel lives on the same pyramid, so asking for it is asking
  // for the pyramid.
  options.hiZ ||= !!requirements.hiZ || options.hiZNearest;
  options.sceneNormal ||= !!requirements.sceneNormal;
  options.sceneRoughness ||= !!requirements.sceneRoughness;
  options.shadowMask ||= !!requirements.shadowMask;

  const surfaceAttachmentCount = Number(options.sceneNormal) + Number(options.sceneRoughness);
  if (surfaceAttachmentCount > 0) {
    const caps = ctx.device.getDeviceCaps();
    const maxDrawBuffers = caps.framebufferCaps.maxDrawBuffers ?? Number.MAX_SAFE_INTEGER;
    if (1 + surfaceAttachmentCount > maxDrawBuffers) {
      throw new Error(
        `Forward+: ${surfaceAttachmentCount} scene surface attachment(s) were requested, ` +
          `but the device supports only ${maxDrawBuffers} color attachments.`
      );
    }
    const bytesPerSample =
      getTextureFormatBytes(ctx, ctx.colorFormat) +
      getTextureFormatBytes(ctx, getSurfaceTextureFormat(ctx)) * surfaceAttachmentCount;
    if (bytesPerSample > caps.framebufferCaps.maxColorAttachmentBytesPerSample) {
      throw new Error(
        `Forward+: requested scene surface attachments require ${bytesPerSample} bytes per sample, ` +
          `but the device limit is ${caps.framebufferCaps.maxColorAttachmentBytesPerSample}.`
      );
    }
  }

  ctx.motionVectors = options.motionVectors;
  ctx.sssProfileId = options.sssProfileId;
  ctx.HiZ = options.hiZ;
  ctx.SSGI = options.ssgi;
  ctx.screenSpaceShadowMask = options.shadowMask;
  ctx.screenSpaceAO = options.screenAO;
  ctx.SSS = options.sss;
}

function validateProducedFrameResources(
  blackboard: RGBlackboard,
  options: ForwardPlusOptions,
  renderQueue: RenderQueue
): void {
  const required: Array<[boolean, FrameResourceKey]> = [
    [options.motionVectors, FrameResources.MotionVector],
    [options.hiZ, FrameResources.HiZ],
    [options.sceneNormal, FrameResources.SceneNormal],
    [options.sceneRoughness, FrameResources.SceneRoughness],
    [options.shadowMask && renderQueue.shadowedLights.length > 0, FrameResources.ShadowMask],
    [options.screenAO, FrameResources.ScreenAO]
  ];
  for (const [needed, resource] of required) {
    if (needed && !blackboard.has(resource)) {
      throw new Error(
        `Forward+: frame resource "${resource}" was requested but no enabled RenderModule produced it.`
      );
    }
  }
}

/** Mutable state shared by pass callbacks for one frame. @public */
export interface FrameState {
  ctx: DrawContext;
  renderQueue: RenderQueue;
  depthFramebuffer: Nullable<FrameBuffer>;
  sunLightColor: Nullable<any>;
  options: ForwardPlusOptions;
  renderQueueDisposed: boolean;
  clusteredLightReleased: boolean;
  sunLightRestored: boolean;
}

interface ForwardPlusGraphBuildResult {
  backbuffer: RGHandle;
  frame: FrameState;
  externalDepthImport?: { handle: RGHandle; texture: Texture2D };
}

interface HistoryReadBinding {
  name: string;
  handle: RGHandle;
}

/** Result of the depth prepass module. @public */
export interface DepthPrepassResult {
  depthHandle: RGHandle;
  motionVectorHandle?: RGHandle;
  graphDepthAttachmentHandle?: RGHandle;
  externalDepthAttachmentHandle?: RGHandle;
  externalDepthAttachment: Nullable<Texture2D>;
  depthFramebufferHandle: RGHandle;
}

/** Result of the main light pass module. @public */
export interface LightPassResult {
  sceneColorHandle: RGHandle;
  sceneColorFramebufferHandle?: RGHandle;
  sceneRoughnessHandle?: RGHandle;
  sceneNormalHandle?: RGHandle;
  sssDiffuseHandle?: RGHandle;
  sssTransmissionHandle?: RGHandle;
  postSSSHandle?: RGHandle;
}

/** Non-resource state shared while Forward+ modules build. @public */
export interface ForwardPlusBuildState {
  /** Depth prepass outputs. */
  depth?: DepthPrepassResult;
  /** Depth attachment used by scene-color/SSS framebuffers (handle or backend texture). */
  renderDepthAttachment: Nullable<RGTextureAttachment>;
  /** True when the scene renders directly into the final framebuffer. */
  useFinalFramebufferAsIntermediate: boolean;
  /** Ordering token from the pre-light transmission-depth pass, if any. */
  preLightTransmissionDepthToken?: RGHandle;
  /** History textures kept in a read scope while the light pass executes. */
  lightHistoryReadBindings: HistoryReadBinding[];
  /** The last frame's TAA output, read by the geometry drawn over the scene color copy. */
  prevSceneColorHandle?: RGHandle;
  /** Main light pass outputs. */
  lightPass?: LightPassResult;
  /** Graph output handle produced by the composite tail. */
  presentedBackbuffer?: RGHandle;
}

/** Require state produced by an earlier module. @internal */
function requireBuildState<K extends keyof ForwardPlusBuildState>(
  fg: FrameGraphContext,
  key: K,
  producerType: string,
  consumerType: string
): NonNullable<ForwardPlusBuildState[K]> {
  const value = fg.state[key];
  if (!value) {
    throw new Error(
      `Forward+ module "${consumerType}" requires module "${producerType}" ` +
        `(build state "${String(key)}" was not produced). Did you remove it from the pipeline?`
    );
  }
  return value;
}

/** @internal */
const SkyUpdateModule: RenderModule<FrameGraphContext> = {
  type: 'SkyUpdate',
  prepare: () => ({ enabled: true }),
  setup({ graph, ctx, frame, ordering }: FrameGraphContext) {
    graph.addPass('SkyUpdate', (builder) => {
      ordering.emit(builder, 'SkyUpdateDone');
      builder.sideEffect();
      // Subpasses so the profiler times each stage of the sky on its own
      builder.addSubpass('Atmosphere', () => ctx.scene.env.sky.updateAtmosphere(ctx));
      builder.addSubpass('CloudCache', () => ctx.scene.env.sky.updateClouds(ctx));
      builder.addSubpass('CloudShadow', () => ctx.scene.env.sky.updateCloudShadow(ctx));
      builder.addSubpass('Environment', () => {
        frame.sunLightColor = ctx.scene.env.sky.updateEnvironment(ctx);
      });
    });
  }
};

/** @internal */
const ClusterLightsModule: RenderModule<FrameGraphContext> = {
  type: 'ClusterLights',
  prepare: () => ({ enabled: true }),
  setup({ graph, ctx, renderQueue, ordering }: FrameGraphContext) {
    graph.addPass('ClusterLights', (builder) => {
      ordering.chainInto(builder);
      ordering.emit(builder, 'ClusterLightsDone');
      builder.sideEffect();
      builder.setExecute(() => {
        ctx.clusteredLight = ClusteredLight.acquire(ctx.renderWidth, ctx.renderHeight);
        // The light passes draw into targets of the render size (see renderOpaqueScenePass).
        ctx.clusteredLight.calculateLightIndex(
          ctx.camera,
          renderQueue,
          ctx.renderWidth,
          ctx.renderHeight,
          ctx.screenSpaceShadowMask,
          ShaderHelper.getPreExposure(ctx)
        );
      });
    });
  }
};

/** @internal */
const GPUPickingModule: RenderModule<FrameGraphContext> = {
  type: 'GPUPicking',
  prepare: ({ options }) => ({ enabled: options.gpuPicking }),
  setup({ graph, ctx, renderQueue, ordering }: FrameGraphContext) {
    graph.addPass('GPUPicking', (builder) => {
      ordering.chainInto(builder);
      ordering.emit(builder, 'GPUPickingDone');
      builder.sideEffect();
      builder.setExecute(() => {
        const pickResolveFunc = ctx.camera.getPickResultResolveFunc();
        if (pickResolveFunc) {
          renderObjectColors(ctx, pickResolveFunc, renderQueue);
        }
        const visibilityResolveFunc = ctx.camera.getVisibilityResolveFunc();
        if (visibilityResolveFunc) {
          renderObjectVisibility(ctx, visibilityResolveFunc);
        }
      });
    });
  }
};

/** @internal */
const ShadowMapsModule: RenderModule<FrameGraphContext> = {
  type: 'ShadowMaps',
  // Light-owned shadow maps are observable side effects.
  prepare: ({ renderQueue }) => ({ enabled: renderQueue.shadowedLights.length > 0 }),
  setup({ graph, ctx, renderQueue, ordering }: FrameGraphContext) {
    graph.addPass('ShadowMaps', (builder) => {
      ordering.chainInto(builder);
      ordering.emit(builder, 'ShadowMapsDone');
      builder.sideEffect();
      builder.setExecute(() => {
        renderShadowMaps(ctx, renderQueue.shadowedLights);
      });
    });
  }
};

/**
 * Picks the water surface and light the caustic map is built from.
 *
 * Only one pair is handled per frame: the caustics ride on a single light's
 * additive pass, and a second water body would need a second map. The largest
 * visible water surface wins, which is the one a camera near several of them is
 * most likely to be looking through.
 * @internal
 */
function selectWaterCausticSource(
  ctx: DrawContext,
  renderQueue: RenderQueue
): Nullable<{ waters: Water[]; light: PunctualLight }> {
  if (renderQueue.waters.length === 0) {
    return null;
  }
  // The caustic light must own an additive shadow pass, because that is the pass
  // the caustic uniforms are declared and bound on.
  const candidate = renderQueue.sunLight ?? renderQueue.primaryDirectionalLight;
  const light =
    candidate && candidate.castShadow && renderQueue.shadowedLights.indexOf(candidate) >= 0
      ? candidate
      : null;
  if (!light) {
    return null;
  }
  const waters = renderQueue.waters.filter((water) => WaterCausticsRenderer.canRender(water, light));
  if (waters.length === 0) {
    return null;
  }
  // Largest first, which decides both what survives the cap and which body's
  // settings describe the shared map. Area is a stand-in for "the one the viewer
  // is most likely to be over"; a camera-distance sort would swap the map's
  // whole configuration as the viewer walks between two pools, and swapping it
  // discards the temporal history every time.
  waters.sort((a, b) => b.surfaceArea - a.surfaceArea);
  return { waters: waters.slice(0, MAX_CAUSTIC_WATERS), light };
}

/** @internal */
const WaterCausticsModule: RenderModule<FrameGraphContext> = {
  type: 'WaterCaustics',
  writes: [FrameResources.WaterCaustics],
  prepare: ({ ctx, renderQueue }) => ({ enabled: !!selectWaterCausticSource(ctx, renderQueue) }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, renderQueue, ordering, blackboard } = fg;
    const source = selectWaterCausticSource(ctx, renderQueue)!;
    // Map-wide settings come from the largest body; see selectWaterCausticSource.
    const material = source.waters[0].material;
    const size = material.causticsResolution;
    const format = WaterCausticsRenderer.getMapFormat(ctx.device);
    const history = fg.history;
    const temporal = material.causticsTemporalStrength > 0;
    const mapDesc: RGTextureDesc = { format, sizeMode: 'absolute', width: size, height: size };
    const mapSize: RGResolvedSize = { width: size, height: size };
    // Null on the first frame, after a resize, and whenever the map format
    // changes; the renderer falls back to the current frame alone.
    const previousHandle =
      temporal && history
        ? history.importPreviousIfCompatible(graph, RGHistoryResources.WATER_CAUSTICS, mapDesc, mapSize)
        : null;
    const result = graph.addPass('WaterCaustics', (builder) => {
      // The wave textures the splat pass samples are updated by the scene, not by
      // the graph, so chain after the passes that have already run rather than
      // declaring a resource dependency on them.
      ordering.chainInto(builder);
      ordering.emit(builder, 'WaterCausticsDone');
      // The map leaves the graph through the draw context rather than through a
      // handle a later pass samples, so nothing would otherwise keep this alive.
      builder.sideEffect();
      // Fixed-size, unlike almost every other graph texture: the map covers a
      // world-space footprint, not the screen.
      const mapHandle = builder.createTexture({
        format,
        sizeMode: 'absolute',
        width: size,
        height: size,
        label: 'waterCaustics',
        allocationKey: 'ForwardPlus.WaterCaustics'
      });
      const scratchHandle = builder.createTexture({
        format,
        sizeMode: 'absolute',
        width: size,
        height: size,
        label: 'waterCausticsScratch',
        allocationKey: 'ForwardPlus.WaterCausticsScratch'
      });
      // The displaced surface height along each map ray, which the receiver
      // gates its depth on. Same slice and size as the map so it shares the
      // map's uv; four channels, one per water slot.
      const heightHandle = builder.createTexture({
        format: WaterCausticsRenderer.getHeightMapFormat(),
        sizeMode: 'absolute',
        width: size,
        height: size,
        label: 'waterCausticHeights',
        allocationKey: 'ForwardPlus.WaterCausticHeights'
      });
      if (previousHandle) {
        builder.read(previousHandle);
      }
      builder.setExecute((rgCtx) => {
        const map = rgCtx.getTexture<Texture2D>(mapHandle);
        const scratch = rgCtx.getTexture<Texture2D>(scratchHandle);
        const heights = rgCtx.getTexture<Texture2D>(heightHandle);
        const previous = previousHandle ? rgCtx.getTexture<Texture2D>(previousHandle) : null;
        const resolved = _waterCausticsRenderer.render(
          ctx,
          source.waters,
          source.light,
          map,
          scratch,
          heights,
          previous,
          (texture: Texture2D) =>
            rgCtx.createFramebuffer({
              width: texture.width,
              height: texture.height,
              colorAttachments: texture,
              depthAttachment: null
            })
        );
        if (temporal && history) {
          // Commit whichever texture the renderer settled on, so the next frame
          // reprojects the map that was actually shown rather than the
          // pre-resolve one.
          history.queueRetainedCommit(RGHistoryResources.WATER_CAUSTICS, mapDesc, mapSize, resolved);
        }
        // Publish only after the map exists: the light pass keys its shader
        // variant on this flag and binds the texture in the same step.
        ctx.waterCaustics = true;
        ctx.waterCausticLight = source.light;
        ctx.waterCausticTexture = resolved;
        ctx.waterCausticHeightTexture = heights;
        ctx.waterCausticUniforms = _waterCausticsRenderer.uniforms;
      });
      return { mapHandle, scratchHandle };
    });
    // Which target holds the result depends on whether the resolve ran. Both are
    // declared by this pass, so either is a valid handle for consumers to read.
    blackboard.set(
      FrameResources.WaterCaustics,
      temporal && previousHandle ? result.scratchHandle : result.mapHandle
    );
  }
};

/** @internal */
const DepthPrepassModule: RenderModule<FrameGraphContext> = {
  type: 'DepthPrepass',
  writes: [
    FrameResources.LinearDepth,
    FrameResources.MotionVector,
    FrameResources.SceneDepthAttachment,
    FrameResources.SSSProfileId
  ],
  prepare: () => ({ enabled: true }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, frame, ordering, blackboard, options } = fg;
    const result = graph.addPass('DepthPrepass', (builder) => {
      ordering.chainInto(builder);
      const format: TextureFormat = 'r32f';
      const mvFormat: TextureFormat = 'rgba16f';

      const depthHandle = builder.createTexture({
        format,
        label: 'linearDepth',
        allocationKey: 'ForwardPlus.LinearDepth'
      });
      const motionVectorHandle = options.motionVectors
        ? builder.createTexture({
            format: mvFormat,
            label: 'motionVector',
            allocationKey: 'ForwardPlus.MotionVector'
          })
        : undefined;
      // r8unorm is exact for this: the material writes `SSSProfile.encodedId`,
      // i.e. `id / 255`, and the table holds 256 rows, so every representable id
      // survives the round trip. 0 means "not skin".
      const sssProfileIdHandle = options.sssProfileId
        ? builder.createTexture({
            format: 'r8unorm',
            label: 'sssProfileId',
            allocationKey: 'ForwardPlus.SSSProfileId'
          })
        : undefined;
      const finalDepthAttachment = rendersAtOutputSize(ctx)
        ? ctx.finalFramebuffer?.getDepthAttachment()
        : null;
      const externalDepthAttachment = finalDepthAttachment?.isTexture2D()
        ? (finalDepthAttachment as Texture2D)
        : null;
      const externalDepthAttachmentHandle = externalDepthAttachment
        ? graph.importTexture('externalSceneDepth')
        : undefined;
      const graphDepthAttachmentHandle = externalDepthAttachment
        ? undefined
        : builder.createTexture({
            format: ctx.depthFormat,
            label: 'sceneDepth',
            allocationKey: 'ForwardPlus.SceneDepth'
          });
      const depthAttachmentOrFormat =
        externalDepthAttachmentHandle ?? graphDepthAttachmentHandle ?? ctx.depthFormat;
      // Order matters and has to agree with the fragment output declaration
      // order in MeshMaterial._createProgram: linear depth, then the motion
      // vector, then the profile id.
      const prepassColorAttachments = [depthHandle];
      if (motionVectorHandle) {
        prepassColorAttachments.push(motionVectorHandle);
      }
      if (sssProfileIdHandle) {
        prepassColorAttachments.push(sssProfileIdHandle);
      }
      const depthFramebufferHandle = builder.createFramebuffer({
        label: 'DepthPrepassFramebuffer',
        width: ctx.renderWidth,
        height: ctx.renderHeight,
        colorAttachments: prepassColorAttachments.length === 1 ? depthHandle : prepassColorAttachments,
        depthAttachment: depthAttachmentOrFormat,
        ignoreDepthStencil: false
      });
      const skyMotionVectorFramebufferHandle = motionVectorHandle
        ? builder.createFramebuffer({
            label: 'SkyMotionVectorFramebuffer',
            width: ctx.renderWidth,
            height: ctx.renderHeight,
            colorAttachments: motionVectorHandle,
            depthAttachment: depthAttachmentOrFormat
          })
        : undefined;

      builder.addSubpass('SceneDepth', (rgCtx) => {
        const depthFramebuffer = rgCtx.getFramebuffer(depthFramebufferHandle);
        frame.depthFramebuffer = renderSceneDepth(
          frame,
          depthFramebuffer,
          rgCtx,
          undefined,
          undefined,
          false
        );
      });
      if (skyMotionVectorFramebufferHandle) {
        builder.addSubpass('SkyMotionVectors', (rgCtx) => {
          renderSkyMotionVectors(ctx, rgCtx, skyMotionVectorFramebufferHandle);
        });
        // After the sky, which writes at the far plane: a blended surface in
        // front of empty background has to replace what the sky put there.
        builder.addSubpass('TransparentMotionVectors', (rgCtx) => {
          renderTransparentMotionVectors(frame, rgCtx, skyMotionVectorFramebufferHandle);
        });
      }

      return {
        depthHandle,
        motionVectorHandle,
        sssProfileIdHandle: sssProfileIdHandle,
        graphDepthAttachmentHandle,
        externalDepthAttachmentHandle,
        externalDepthAttachment,
        depthFramebufferHandle
      };
    });

    fg.state.depth = result;
    // Depth mutations re-register their versions through the blackboard.
    blackboard.set(FrameResources.LinearDepth, result.depthHandle);
    if (result.motionVectorHandle) {
      blackboard.set(FrameResources.MotionVector, result.motionVectorHandle);
    }
    if (result.sssProfileIdHandle) {
      blackboard.set(FrameResources.SSSProfileId, result.sssProfileIdHandle);
    }
    blackboard.set(
      FrameResources.SceneDepthAttachment,
      result.graphDepthAttachmentHandle ?? result.externalDepthAttachmentHandle!
    );
    // Later modules share this attachment without owning it.
    fg.state.renderDepthAttachment =
      result.graphDepthAttachmentHandle ?? result.externalDepthAttachmentHandle ?? null;
    // Opaque effects require a texture and may require surface MRT attachments.
    const opaqueLayerHasEffects = !!ctx.compositor?.layerHasEnabledEffect(PostEffectLayer.opaque);
    fg.state.useFinalFramebufferAsIntermediate =
      !!result.externalDepthAttachment &&
      result.externalDepthAttachment === ctx.finalFramebuffer?.getDepthAttachment() &&
      !opaqueLayerHasEffects;
  }
};

/** @internal */
const ShadowMaskModule: RenderModule<FrameGraphContext> = {
  type: 'ShadowMaskPass',
  writes: [FrameResources.ShadowMask],
  // shadowMapInfo is populated at execute time and cannot gate graph building.
  prepare: ({ ctx, options, renderQueue }) => ({
    enabled: options.shadowMask && renderQueue.shadowedLights.length > 0,
    requirements: {
      shadowMask: ctx.camera.screenSpaceShadowMask && renderQueue.shadowedLights.length > 0
    }
  }),
  setup(fg: FrameGraphContext) {
    // Four shadow lights share each RGBA8 layer in clustered-light order.
    const { graph, ctx, renderQueue, blackboard } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'ShadowMaskPass');
    const numShadowLights = renderQueue.shadowedLights.length;
    const numLayers = ShadowMaskRenderer.getLayerCount(numShadowLights);
    const maskPassResult = graph.addPass('ShadowMaskPass', (builder) => {
      // Capture the depth version declared at this pipeline position.
      const maskDepthHandle = blackboard.expect(FrameResources.LinearDepth);
      builder.read(maskDepthHandle);
      builder.read(depthPassResult.depthFramebufferHandle);
      // Per-layer framebuffers are temporary views of this graph texture.
      const maskHandle = builder.createTexture({
        format: 'rgba8unorm',
        label: 'shadowMask',
        arrayLayers: numLayers,
        allocationKey: 'ForwardPlus.ShadowMask'
      });
      builder.setExecute((rgCtx) => {
        const depthTex = rgCtx.getTexture<Texture2D>(maskDepthHandle);
        const maskTex = rgCtx.getTexture<Texture2DArray>(maskHandle);
        _shadowMaskRenderer.render(ctx, depthTex, renderQueue.shadowedLights, (layer) =>
          rgCtx.createFramebuffer({
            width: maskTex.width,
            height: maskTex.height,
            colorAttachments: maskTex,
            depthAttachment: null,
            attachmentLayer: layer
          })
        );
      });
      return { maskHandle };
    });
    blackboard.set(FrameResources.ShadowMask, maskPassResult.maskHandle);
  }
};

/** Orders a pass drawing scene materials after this camera's virtual texture update. @internal */
function readVirtualTextureToken(builder: RGPassBuilder, blackboard: RGBlackboard) {
  const token = blackboard.get(FrameResources.VirtualTexture);
  if (token) {
    builder.read(token);
  }
  // And after the probes are resolved per pixel, which the opaque queue reads in their place
  const screenGI = blackboard.get(FrameResources.ScreenGI);
  if (screenGI) {
    builder.read(screenGI);
  }
  // And after the volumetric fog, which the fog over the scene and the transparent queue read
  const volumetricFog = blackboard.get(FrameResources.VolumetricFog);
  if (volumetricFog) {
    builder.read(volumetricFog);
  }
  // And after the local fog volumes are culled for the tiles the fog over the scene reads
  const localFogVolumes = blackboard.get(FrameResources.LocalFogVolumes);
  if (localFogVolumes) {
    builder.read(localFogVolumes);
  }
}

/** Scene virtual texture clients active for this camera's frame. @internal */
function activeVirtualTextureClients(ctx: DrawContext, renderQueue: RenderQueue) {
  if (ctx.device.type !== 'webgpu') {
    return [];
  }
  return ctx.scene.virtualTextureClients.filter((c) => c.isActive?.(ctx, renderQueue) ?? true);
}

/**
 * Updates the scene's virtual textures for this camera: mark from the depth prepass, map, fill.
 */
const VirtualTextureModule: RenderModule<FrameGraphContext> = {
  type: 'VirtualTextureUpdate',
  reads: [{ resource: FrameResources.LinearDepth }],
  writes: [FrameResources.VirtualTexture],
  prepare: ({ ctx, renderQueue }) => ({
    enabled: activeVirtualTextureClients(ctx, renderQueue).length > 0
  }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, renderQueue, blackboard } = fg;
    const clients = activeVirtualTextureClients(ctx, renderQueue);
    const token = graph.addPass('VirtualTextureUpdate', (builder) => {
      const depthHandle = blackboard.expect(FrameResources.LinearDepth);
      builder.read(depthHandle);
      // Page tables and pools are scene state the graph does not track
      builder.sideEffect();
      const token = builder.createToken('VirtualTextureDone');
      builder.setExecute((rgCtx) => {
        const depthTex = rgCtx.getTexture<Texture2D>(depthHandle);
        const stamp = ctx.device.frameInfo.frameCounter;
        RenderGraphExecutor.profileScope('VirtualTextureMark', () => {
          for (const client of clients) {
            client.markFromDepth?.(ctx, depthTex);
          }
        });
        for (const client of clients) {
          RenderGraphExecutor.profileScope('VirtualTextureResidency', () =>
            client.virtualTexture.update(stamp)
          );
          RenderGraphExecutor.profileScope('VirtualTextureFill', () => client.fill(ctx));
        }
      });
      return token;
    });
    blackboard.set(FrameResources.VirtualTexture, token);
  }
};

/** @internal */
const TransmissionThicknessModule: RenderModule<FrameGraphContext> = {
  type: 'TransmissionThicknessPass',
  writes: [FrameResources.TransmissionThickness],
  prepare: ({ options, renderQueue }) => ({
    // Not gated on the device: transmission lights the subject directly in the
    // base pass, so it does not depend on the WebGPU-only PostSSS diffusion.
    enabled: options.postSSS && renderQueue.shadowedLights.some((light) => light.transmission)
  }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, renderQueue, blackboard } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'TransmissionThicknessPass');
    // The ordinal space is shared with the shadow mask so that a light's
    // thickness and its shadow factor are found with the same arithmetic; that
    // means the layer count follows the shadow light count, not the (smaller)
    // transmission light count.
    const numShadowLights = renderQueue.shadowedLights.length;
    const numLayers = ShadowMaskRenderer.getLayerCount(numShadowLights);
    const passResult = graph.addPass('TransmissionThicknessPass', (builder) => {
      const depthHandle = blackboard.expect(FrameResources.LinearDepth);
      const sssProfileIdHandle = blackboard.expect(FrameResources.SSSProfileId);
      builder.read(depthHandle);
      builder.read(sssProfileIdHandle);
      builder.read(depthPassResult.depthFramebufferHandle);
      const thicknessHandle = builder.createTexture({
        format: 'rgba8unorm',
        label: 'transmissionThickness',
        arrayLayers: numLayers,
        allocationKey: 'ForwardPlus.TransmissionThickness'
      });
      builder.setExecute((rgCtx) => {
        const depthTex = rgCtx.getTexture<Texture2D>(depthHandle);
        const thicknessTex = rgCtx.getTexture<Texture2DArray>(thicknessHandle);
        _transmissionThicknessRenderer.render(
          ctx,
          depthTex,
          rgCtx.getTexture<Texture2D>(sssProfileIdHandle),
          renderQueue.shadowedLights,
          (layer: number) =>
            rgCtx.createFramebuffer({
              width: thicknessTex.width,
              height: thicknessTex.height,
              colorAttachments: thicknessTex,
              depthAttachment: null,
              attachmentLayer: layer
            })
        );
      });
      return { thicknessHandle };
    });
    blackboard.set(FrameResources.TransmissionThickness, passResult.thicknessHandle);
  }
};

/** @internal */
const TransmissionDepthForSSRModule: RenderModule<FrameGraphContext> = {
  type: 'TransmissionDepthForSSR',
  writes: [FrameResources.LinearDepth],
  prepare: ({ options }) => ({ enabled: options.needsTransmissionDepthForSSR }),
  setup(fg: FrameGraphContext) {
    const { graph, frame, blackboard } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'TransmissionDepthForSSR');
    const transmissionDepthResult = graph.addPass('TransmissionDepthForSSR', (builder) => {
      const currentDepth = blackboard.expect(FrameResources.LinearDepth);
      builder.read(currentDepth);
      builder.read(depthPassResult.depthFramebufferHandle);
      // Version the in-place depth mutation for downstream dependencies.
      const depthOut = builder.write(currentDepth);
      const done = builder.createToken('TransmissionDepthForSSRDone');
      builder.sideEffect();
      builder.setExecute((rgCtx) => {
        renderTransmissionDepthPass(frame, rgCtx);
      });
      return { done, depthOut };
    });
    fg.state.preLightTransmissionDepthToken = transmissionDepthResult.done;
    // Publish the post-transmission depth version.
    blackboard.set(FrameResources.LinearDepth, transmissionDepthResult.depthOut);
  }
};

/** @internal */
const HiZModule: RenderModule<FrameGraphContext> = {
  type: 'HiZ',
  writes: [FrameResources.HiZ],
  prepare: ({ options }) => ({ enabled: options.hiZ }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, frame, blackboard, options } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'HiZ');
    const preLightTransmissionDepthToken = fg.state.preLightTransmissionDepthToken;
    //const hiZWidth = nextPowerOf2(ctx.renderWidth);
    //const hiZHeight = nextPowerOf2(ctx.renderHeight);
    let hiZHandle: RGTextureHandle | undefined;
    graph.addPass('HiZ', (builder) => {
      builder.read(blackboard.expect(FrameResources.LinearDepth));
      builder.read(depthPassResult.depthFramebufferHandle);
      if (preLightTransmissionDepthToken) {
        builder.read(preLightTransmissionDepthToken);
      }
      hiZHandle = builder.createTexture({
        format: getHiZFormat(options.hiZNearest),
        label: 'hiZ',
        sizeMode: 'backbuffer-relative',
        mipLevels: getFullMipLevelCount(ctx.renderWidth, ctx.renderHeight),
        // Keyed on the channel count: a one- and a two-channel pyramid are
        // different textures, and pooling them under one key would hand a
        // consumer a pyramid with no nearest channel in it.
        allocationKey: `ForwardPlus.HiZ${options.hiZNearest ? '.MinMax' : ''}`
      });
      const hiZFramebufferHandle = builder.createFramebuffer({
        label: 'HiZFramebuffer',
        colorAttachments: hiZHandle,
        depthAttachment: null
      });
      builder.setExecute((rgCtx) => {
        const passCtx = frame.ctx;
        // Resolve the declared handle, not mutable framebuffer state.
        const depthFb = rgCtx.getFramebuffer(depthPassResult.depthFramebufferHandle);
        const depthTex = depthFb.getDepthAttachment() as Texture2D;
        if (!depthTex) {
          throw new Error('HiZ pass: depth prepass framebuffer has no depth attachment.');
        }
        const hiZTex = rgCtx.getTexture<Texture2D>(hiZHandle!);
        const HiZFrameBuffer = rgCtx.getFramebuffer(hiZFramebufferHandle);
        buildHiZ(depthTex, HiZFrameBuffer);
        passCtx.HiZTexture = hiZTex;
      });
    });
    if (hiZHandle) {
      blackboard.set(FrameResources.HiZ, hiZHandle);
    }
  }
};

/**
 * Screen-space ambient occlusion (GTAO) of the opaque scene, from the depth prepass and the Hi-Z
 * pyramid. Runs ahead of every pass shading the opaque queue, which darken their indirect light
 * with it through the light bind group (ShaderHelper.sampleScreenAO).
 * @internal
 */
const GTAOModule: RenderModule<FrameGraphContext> = {
  type: 'GTAO',
  reads: [{ resource: FrameResources.LinearDepth }, { resource: FrameResources.HiZ, optional: true }],
  writes: [FrameResources.ScreenAO],
  // The search reads the pyramid past its first steps
  prepare: ({ options }) => ({ enabled: options.screenAO, requirements: { hiZ: options.screenAO } }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, blackboard, history } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'GTAO');
    const linearDepthHandle = blackboard.expect(FrameResources.LinearDepth);
    const hiZHandle = blackboard.get(FrameResources.HiZ);
    const motionHandle = blackboard.get(FrameResources.MotionVector);
    // The noise is accumulated over time where there are motion vectors to reproject it with
    const temporal = !!history && !!motionHandle && GTAORenderer.supportsTemporal(ctx.device);
    // Kept at the size the search runs at, half the render size on the low quality
    const historySize = GTAORenderer.getWorkingSize(
      ctx.device,
      ctx.camera.SSAOQuality,
      temporal,
      ctx.renderWidth,
      ctx.renderHeight
    );
    const historyDesc: RGTextureDesc = {
      format: GTAORenderer.historyFormat,
      sizeMode: 'absolute',
      ...historySize
    };
    const prevHandle = temporal
      ? history!.importPreviousIfCompatible(graph, RGHistoryResources.GTAO, historyDesc, historySize)
      : null;
    const aoHandle = graph.addPass('GTAO', (builder) => {
      builder.read(linearDepthHandle);
      builder.read(depthPassResult.depthFramebufferHandle);
      if (hiZHandle) {
        builder.read(hiZHandle);
      }
      if (temporal) {
        builder.read(motionHandle!);
      }
      if (prevHandle) {
        builder.read(prevHandle);
      }
      const outHandle = builder.createTexture({
        format: GTAORenderer.outputFormat,
        label: 'screenAO',
        allocationKey: 'ForwardPlus.ScreenAO'
      });
      const framebufferHandle = builder.createFramebuffer({
        label: 'ScreenAOFramebuffer',
        width: ctx.renderWidth,
        height: ctx.renderHeight,
        colorAttachments: outHandle,
        depthAttachment: null
      });
      builder.setExecute((rgCtx) => {
        const camera = ctx.camera;
        const depthFb = rgCtx.getFramebuffer(depthPassResult.depthFramebufferHandle);
        const depthTex = depthFb.getDepthAttachment() as Texture2D;
        if (!depthTex) {
          throw new Error('GTAO pass: depth prepass framebuffer has no depth attachment.');
        }
        const historyTex = GTAORenderer.render(
          ctx,
          {
            radius: camera.SSAOOcclusionRadius,
            intensity: camera.SSAOIntensity,
            bias: camera.SSAOBias,
            thickness: camera.SSAOThickness,
            quality: camera.SSAOQuality
          },
          rgCtx.getTexture<Texture2D>(linearDepthHandle),
          depthTex,
          hiZHandle ? rgCtx.getTexture<Texture2D>(hiZHandle) : null,
          temporal ? rgCtx.getTexture<Texture2D>(motionHandle!) : null,
          prevHandle ? rgCtx.getTexture<Texture2D>(prevHandle) : null,
          rgCtx.getFramebuffer(framebufferHandle)
        );
        if (historyTex) {
          // Described by the texture itself, which is what the next frame checks it against
          const size = { width: historyTex.width, height: historyTex.height };
          history!.queueRetainedCommit(
            RGHistoryResources.GTAO,
            { format: historyTex.format, sizeMode: 'absolute', ...size },
            size,
            historyTex
          );
          // The history holds the texture from here on
          ctx.device.pool.releaseTexture(historyTex);
        }
      });
      return outHandle;
    });
    blackboard.set(FrameResources.ScreenAO, aoHandle);
  }
};

/**
 * The probe volume resolved per pixel of the opaque scene (see SceneGI.screenResolve), from the
 * depth prepass, ahead of every pass shading the opaque queue: they read it through the light
 * bind group in place of walking the probes, see GIResolveRenderer.
 * @internal
 */
const GIResolveModule: RenderModule<FrameGraphContext> = {
  type: 'GIResolve',
  reads: [{ resource: FrameResources.LinearDepth }],
  writes: [FrameResources.ScreenGI],
  prepare: ({ options }) => ({ enabled: options.screenGI !== 'off' }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, blackboard, options } = fg;
    const half = options.screenGI === 'half';
    const linearDepthHandle = blackboard.expect(FrameResources.LinearDepth);
    const token = graph.addPass('GIResolve', (builder) => {
      builder.read(linearDepthHandle);
      // Writes the renderer's own storage textures, which the graph does not track
      builder.sideEffect();
      const done = builder.createToken('GIResolveDone');
      builder.setExecute((rgCtx) => {
        ctx.screenGI = GIResolveRenderer.render(ctx, half, rgCtx.getTexture<Texture2D>(linearDepthHandle));
      });
      return done;
    });
    blackboard.set(FrameResources.ScreenGI, token);
  }
};

/**
 * The local fog volumes of the view culled for each tile of the screen (see LocalFogVolumeTiles),
 * ahead of the volumetric fog, which takes them in, and of the passes compositing the fog, which
 * go through only the volumes of their tile.
 * @internal
 */
const LocalFogVolumesModule: RenderModule<FrameGraphContext> = {
  type: 'LocalFogVolumes',
  writes: [FrameResources.LocalFogVolumes],
  prepare: ({ ctx }) => ({ enabled: !!ctx.localFogVolumes }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, blackboard, renderQueue } = fg;
    const token = graph.addPass('LocalFogVolumes', (builder) => {
      // Writes the culler's own masks, which the graph does not track
      builder.sideEffect();
      const done = builder.createToken('LocalFogVolumesDone');
      builder.setExecute(() => {
        if (ctx.localFogVolumes) {
          // With the sun as the sky update tinted it for the frame
          updateLocalFogVolumeLighting(
            ctx,
            ctx.localFogVolumes,
            ctx.sunLight ?? renderQueue.primaryDirectionalLight
          );
          LocalFogVolumeTiles.render(ctx, ctx.localFogVolumes);
        }
      });
      return done;
    });
    blackboard.set(FrameResources.LocalFogVolumes, token);
  }
};

/**
 * The volumetric fog of the view (see SkyRenderer.volumetricFog), from the Hi-Z pyramid, ahead of
 * every pass compositing the fog: the sky pass over the opaque scene, the scene color grab of the
 * refraction and the transparent queue read it from DrawContext.volumetricFog.
 * @internal
 */
const VolumetricFogModule: RenderModule<FrameGraphContext> = {
  type: 'VolumetricFog',
  reads: [{ resource: FrameResources.HiZ }, { resource: FrameResources.LocalFogVolumes, optional: true }],
  writes: [FrameResources.VolumetricFog],
  // Skips the froxels behind the scene with the Hi-Z pyramid; the shadow mask keeps the clustered
  // lights in the layout the fog walks
  prepare: ({ ctx }) =>
    VolumetricFogRenderer.isActive(ctx)
      ? { enabled: true, requirements: { hiZ: true, shadowMask: true } }
      : { enabled: false },
  setup(fg: FrameGraphContext) {
    const { graph, ctx, blackboard, renderQueue } = fg;
    const hiZHandle = blackboard.expect(FrameResources.HiZ);
    const localFogVolumes = blackboard.get(FrameResources.LocalFogVolumes);
    const token = graph.addPass('VolumetricFog', (builder) => {
      builder.read(hiZHandle);
      // Takes in the local fog volumes of the froxels' tiles
      if (localFogVolumes) {
        builder.read(localFogVolumes);
      }
      // Writes the renderer's own volumes, which the graph does not track
      builder.sideEffect();
      const done = builder.createToken('VolumetricFogDone');
      builder.setExecute((rgCtx) => {
        ctx.volumetricFog = VolumetricFogRenderer.render(
          ctx,
          rgCtx.getTexture<Texture2D>(hiZHandle),
          ctx.sunLight ?? renderQueue.primaryDirectionalLight
        );
      });
      return done;
    });
    blackboard.set(FrameResources.VolumetricFog, token);
  }
};

/** @internal */
const SSSProfileModule: RenderModule<FrameGraphContext> = {
  type: 'SSSProfile',
  prepare: ({ options }) => ({ enabled: options.sss }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, frame, blackboard } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'SSSProfile');
    const preLightTransmissionDepthToken = fg.state.preLightTransmissionDepthToken;
    const shadowMaskHandle = blackboard.get(FrameResources.ShadowMask);
    const screenAOHandle = blackboard.get(FrameResources.ScreenAO);
    const thicknessHandle = blackboard.get(FrameResources.TransmissionThickness);
    const waterCausticsHandle = blackboard.get(FrameResources.WaterCaustics);
    const renderDepthAttachment = fg.state.renderDepthAttachment;
    const sssProfileResult = graph.addPass('SSSProfile', (builder) => {
      builder.read(blackboard.expect(FrameResources.LinearDepth));
      readVirtualTextureToken(builder, blackboard);
      builder.read(depthPassResult.depthFramebufferHandle);
      if (preLightTransmissionDepthToken) {
        builder.read(preLightTransmissionDepthToken);
      }
      if (shadowMaskHandle) {
        builder.read(shadowMaskHandle);
      }
      if (screenAOHandle) {
        builder.read(screenAOHandle);
      }
      if (thicknessHandle) {
        builder.read(thicknessHandle);
      }
      if (waterCausticsHandle) {
        // Same reason as the shadow mask: the map reaches the shader through
        // ctx.waterCausticTexture, so only a declared read stops the executor
        // from recycling it while this pass is still sampling it.
        builder.read(waterCausticsHandle);
      }
      const profileHandle = builder.createTexture({
        format: 'rgba16f',
        label: 'sssProfile',
        allocationKey: 'ForwardPlus.SSSProfile'
      });
      const paramHandle = builder.createTexture({
        format: 'rgba8unorm',
        label: 'sssParam',
        allocationKey: 'ForwardPlus.SSSParam'
      });
      const colorAttachments = [ctx.colorFormat!, profileHandle, paramHandle];
      const framebufferHandle = builder.createFramebuffer({
        label: 'SSSProfileFramebuffer',
        width: ctx.renderWidth,
        height: ctx.renderHeight,
        colorAttachments,
        depthAttachment: renderDepthAttachment,
        ignoreDepthStencil: false
      });

      builder.setExecute((rgCtx) => {
        ctx.shadowMaskTexture = shadowMaskHandle ? rgCtx.getTexture<Texture2DArray>(shadowMaskHandle) : null;
        ctx.screenAOTexture = screenAOHandle ? rgCtx.getTexture<Texture2D>(screenAOHandle) : null;
        ctx.transmissionThicknessTexture = thicknessHandle
          ? rgCtx.getTexture<Texture2DArray>(thicknessHandle)
          : null;
        renderForwardSSSProfile(
          frame,
          rgCtx.getFramebuffer(framebufferHandle),
          rgCtx.getTexture<Texture2D>(profileHandle),
          rgCtx.getTexture<Texture2D>(paramHandle),
          null
        );
      });

      return {
        profileHandle,
        paramHandle,
        framebufferHandle
      };
    });
    blackboard.set(FrameResources.SSSProfile, sssProfileResult.profileHandle);
    blackboard.set(FrameResources.SSSParam, sssProfileResult.paramHandle);
  }
};

/** @internal */
const SceneColorGrabModule: RenderModule<FrameGraphContext> = {
  type: 'SceneColorGrab',
  // Unless the light pass takes the background off its own target
  prepare: ({ ctx, options }) => ({
    enabled: options.needSceneColor && !grabsSceneColorInLightPass(ctx, options)
  }),
  setup(fg: FrameGraphContext) {
    // Refraction samples this non-transmission scene copy.
    const { graph, ctx, frame, blackboard, options } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'SceneColorGrab');
    const preLightTransmissionDepthToken = fg.state.preLightTransmissionDepthToken;
    const shadowMaskHandle = blackboard.get(FrameResources.ShadowMask);
    const screenAOHandle = blackboard.get(FrameResources.ScreenAO);
    const thicknessHandle = blackboard.get(FrameResources.TransmissionThickness);
    const waterCausticsHandle = blackboard.get(FrameResources.WaterCaustics);
    const renderDepthAttachment = fg.state.renderDepthAttachment;
    const grabResult = graph.addPass('SceneColorGrab', (builder) => {
      builder.read(blackboard.expect(FrameResources.LinearDepth));
      readVirtualTextureToken(builder, blackboard);
      builder.read(depthPassResult.depthFramebufferHandle);
      if (preLightTransmissionDepthToken) {
        builder.read(preLightTransmissionDepthToken);
      }
      if (shadowMaskHandle) {
        builder.read(shadowMaskHandle);
      }
      if (screenAOHandle) {
        builder.read(screenAOHandle);
      }
      if (thicknessHandle) {
        builder.read(thicknessHandle);
      }
      if (waterCausticsHandle) {
        // Same reason as the shadow mask: the map reaches the shader through
        // ctx.waterCausticTexture, so only a declared read stops the executor
        // from recycling it while this pass is still sampling it.
        builder.read(waterCausticsHandle);
      }
      // Of a background that is resolved after this only the first level is read
      const copyHandle = stabilizesSceneColorCopy(fg)
        ? builder.createTexture({
            format: ctx.colorFormat!,
            label: 'sceneColorGrab',
            allocationKey: 'ForwardPlus.SceneColorGrab'
          })
        : createSceneColorCopy(builder, ctx, options);
      // Isolate depth when SSR inserts transmission depth before LightPass.
      const copyFramebufferHandle = !options.needsTransmissionDepthForSSR
        ? builder.createFramebuffer({
            label: 'SceneColorCopyFramebuffer',
            width: ctx.renderWidth,
            height: ctx.renderHeight,
            colorAttachments: copyHandle,
            depthAttachment: renderDepthAttachment,
            ignoreDepthStencil: false
          })
        : undefined;
      builder.setExecute((rgCtx) => {
        ctx.shadowMaskTexture = shadowMaskHandle ? rgCtx.getTexture<Texture2DArray>(shadowMaskHandle) : null;
        ctx.screenAOTexture = screenAOHandle ? rgCtx.getTexture<Texture2D>(screenAOHandle) : null;
        ctx.transmissionThicknessTexture = thicknessHandle
          ? rgCtx.getTexture<Texture2DArray>(thicknessHandle)
          : null;
        renderSceneColorGrab(frame, rgCtx, copyHandle, copyFramebufferHandle);
      });
      return { copyHandle, copyFramebufferHandle };
    });
    blackboard.set(FrameResources.SceneColorCopy, grabResult.copyHandle);
  }
};

/** @internal */
const LightPassModule: RenderModule<FrameGraphContext> = {
  type: 'LightPass',
  writes: [
    FrameResources.SceneColor,
    FrameResources.SceneRoughness,
    FrameResources.SceneNormal,
    FrameResources.SSSDiffuse,
    FrameResources.SSSTransmission,
    FrameResources.PostSSS
  ],
  prepare: () => ({ enabled: true }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, frame, blackboard, options, backbuffer } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'LightPass');
    const shadowMaskHandle = blackboard.get(FrameResources.ShadowMask);
    const screenAOHandle = blackboard.get(FrameResources.ScreenAO);
    const thicknessHandle = blackboard.get(FrameResources.TransmissionThickness);
    const waterCausticsHandle = blackboard.get(FrameResources.WaterCaustics);
    const preLightTransmissionDepthToken = fg.state.preLightTransmissionDepthToken;
    const hiZHandle = blackboard.get(FrameResources.HiZ);
    const sssProfileHandle = blackboard.get(FrameResources.SSSProfile);
    const sssParamHandle = blackboard.get(FrameResources.SSSParam);
    const sssProfileIdHandle = blackboard.get(FrameResources.SSSProfileId);
    const sceneColorCopyHandle = blackboard.get(FrameResources.SceneColorCopy);
    const grabSceneColor = grabsSceneColorInLightPass(ctx, options);
    const useFinalFramebufferAsIntermediate = fg.state.useFinalFramebufferAsIntermediate;
    const renderDepthAttachment = fg.state.renderDepthAttachment;
    const historyManager = fg.history;
    const stabilizeCopy = stabilizesSceneColorCopy(fg);
    const copySize = { width: ctx.renderWidth, height: ctx.renderHeight };
    const copyDesc = getSceneColorCopyDesc(ctx, options);
    const copyHistoryHandle = stabilizeCopy
      ? historyManager!.importPreviousIfCompatible(
          graph,
          RGHistoryResources.SCENE_COLOR_COPY,
          copyDesc,
          copySize
        )
      : null;
    const prevMotionVectorHandle = stabilizeCopy
      ? historyManager!.importPreviousIfCompatible(
          graph,
          RGHistoryResources.TAA_MOTION_VECTOR,
          { format: 'rgba16f', sizeMode: 'absolute', ...copySize },
          copySize
        )
      : null;

    const lightHistoryReadBindings = fg.state.lightHistoryReadBindings;
    const prevSceneColorHandle = importPrevSceneColor(fg);
    fg.state.prevSceneColorHandle = prevSceneColorHandle ?? undefined;
    if (historyManager && options.ssgi) {
      const ssgiHistorySize = { width: ctx.renderWidth, height: ctx.renderHeight };
      const irradianceHistoryHandle = historyManager.importPreviousIfCompatible(
        graph,
        RGHistoryResources.SSGI_IRRADIANCE,
        {
          format: 'rgba16f',
          sizeMode: 'absolute',
          width: ctx.renderWidth,
          height: ctx.renderHeight
        },
        ssgiHistorySize
      );
      const surfaceHistoryHandle = historyManager.importPreviousIfCompatible(
        graph,
        RGHistoryResources.SSGI_SURFACE,
        {
          format: 'rgba16f',
          sizeMode: 'absolute',
          width: ctx.renderWidth,
          height: ctx.renderHeight
        },
        ssgiHistorySize
      );
      if (irradianceHistoryHandle && surfaceHistoryHandle) {
        lightHistoryReadBindings.push(
          { name: RGHistoryResources.SSGI_IRRADIANCE, handle: irradianceHistoryHandle },
          { name: RGHistoryResources.SSGI_SURFACE, handle: surfaceHistoryHandle }
        );
      }
    }

    const opaquePassResult = graph.addPass('LightPass', (builder) => {
      builder.read(blackboard.expect(FrameResources.LinearDepth));
      readVirtualTextureToken(builder, blackboard);
      builder.read(depthPassResult.depthFramebufferHandle);
      if (shadowMaskHandle) {
        builder.read(shadowMaskHandle);
      }
      if (screenAOHandle) {
        builder.read(screenAOHandle);
      }
      if (thicknessHandle) {
        builder.read(thicknessHandle);
      }
      if (waterCausticsHandle) {
        // Same reason as the shadow mask: the map reaches the shader through
        // ctx.waterCausticTexture, so only a declared read stops the executor
        // from recycling it while this pass is still sampling it.
        builder.read(waterCausticsHandle);
      }
      if (preLightTransmissionDepthToken) {
        builder.read(preLightTransmissionDepthToken);
      }
      if (hiZHandle) {
        builder.read(hiZHandle);
      }
      for (const binding of lightHistoryReadBindings) {
        builder.read(binding.handle);
      }
      if (prevSceneColorHandle) {
        builder.read(prevSceneColorHandle);
      }

      if (sceneColorCopyHandle) {
        builder.read(sceneColorCopyHandle);
      }
      // Direct rendering writes the backbuffer; otherwise create a texture. The one of the grab pass
      // is drawn on in once the background is resolved out of it into a texture of its own.
      const sceneColorHandle = useFinalFramebufferAsIntermediate
        ? builder.write(backbuffer)
        : stabilizeCopy && sceneColorCopyHandle
          ? builder.write(sceneColorCopyHandle)
          : builder.createTexture({
              format: ctx.colorFormat!,
              label: 'sceneColor',
              allocationKey: 'ForwardPlus.SceneColor'
            });

      // The refraction background, taken off the target once the opaque scene is in it
      const grabbedCopyHandle = grabSceneColor ? createSceneColorCopy(builder, ctx, options) : undefined;
      // The background without the jitter of the camera, out of that of this frame and the last
      const stableCopyHandle =
        !stabilizeCopy || grabSceneColor ? undefined : createSceneColorCopy(builder, ctx, options);
      if (stabilizeCopy) {
        builder.read(blackboard.expect(FrameResources.MotionVector));
        for (const handle of [copyHistoryHandle, prevMotionVectorHandle]) {
          if (handle) {
            builder.read(handle);
          }
        }
      }
      if (sssProfileHandle) {
        builder.read(sssProfileHandle);
      }
      if (sssParamHandle) {
        builder.read(sssParamHandle);
      }
      // Reached through ctx.SSSProfileIdTexture, so the read must be declared or
      // the executor may recycle the prepass target before the effect samples it.
      if (sssProfileIdHandle) {
        builder.read(sssProfileIdHandle);
      }
      const surfaceAttachmentCount = Number(options.sceneRoughness) + Number(options.sceneNormal);
      // Surface MRT products are exposed through blackboard handles.
      const sceneRoughnessHandle = options.sceneRoughness
        ? builder.createTexture({
            format: getSurfaceTextureFormat(ctx),
            label: 'sceneRoughness',
            allocationKey: 'ForwardPlus.SceneRoughness'
          })
        : undefined;
      const sceneNormalHandle = options.sceneNormal
        ? builder.createTexture({
            format: getSurfaceTextureFormat(ctx),
            label: 'sceneNormal',
            allocationKey: 'ForwardPlus.SceneNormal'
          })
        : undefined;
      const writeSSSDiffuse = options.sss && shouldStoreSSSDiffuse(ctx);
      let writeSSSTransmission = options.sss && shouldStoreSSSTransmission(ctx);
      if (
        writeSSSDiffuse &&
        writeSSSTransmission &&
        surfaceAttachmentCount > 0 &&
        getSSSLightingTextureFormat(ctx, 2, surfaceAttachmentCount) !== ctx.colorFormat
      ) {
        writeSSSTransmission = false;
      }
      const writePostSSS = options.postSSS;
      const sssLightingAttachmentCount =
        (writeSSSDiffuse ? 1 : 0) + (writeSSSTransmission ? 1 : 0) + (writePostSSS ? 1 : 0);
      const sssLightingFormat = getSSSLightingTextureFormat(
        ctx,
        sssLightingAttachmentCount,
        surfaceAttachmentCount
      );
      const sssDiffuseHandle = writeSSSDiffuse
        ? builder.createTexture({
            format: sssLightingFormat,
            label: 'sssDiffuse',
            allocationKey: 'ForwardPlus.SSSDiffuse'
          })
        : undefined;
      const sssTransmissionHandle = writeSSSTransmission
        ? builder.createTexture({
            format: sssLightingFormat,
            label: 'sssTransmission',
            allocationKey: 'ForwardPlus.SSSTransmission'
          })
        : undefined;
      const postSSSHandle = writePostSSS
        ? builder.createTexture({
            format: sssLightingFormat,
            label: 'postSSS',
            allocationKey: 'ForwardPlus.PostSSS'
          })
        : undefined;
      const sceneColorFramebufferHandle = useFinalFramebufferAsIntermediate
        ? undefined
        : builder.createFramebuffer({
            label: 'SceneColorFramebuffer',
            width: ctx.renderWidth,
            height: ctx.renderHeight,
            colorAttachments: sceneColorHandle,
            depthAttachment: renderDepthAttachment
          });

      builder.setExecute((rgCtx) => {
        const sceneColorTex = rgCtx.getTexture<Texture2D>(sceneColorHandle);
        const copyHandle = sceneColorCopyHandle ?? grabbedCopyHandle;
        const sceneColorCopyTex = copyHandle ? rgCtx.getTexture<Texture2D>(copyHandle) : null;
        // Legacy effects still read resolved MRT textures from DrawContext.
        ctx.shadowMaskTexture = shadowMaskHandle ? rgCtx.getTexture<Texture2DArray>(shadowMaskHandle) : null;
        ctx.screenAOTexture = screenAOHandle ? rgCtx.getTexture<Texture2D>(screenAOHandle) : null;
        ctx.transmissionThicknessTexture = thicknessHandle
          ? rgCtx.getTexture<Texture2DArray>(thicknessHandle)
          : null;
        ctx.HiZTexture = hiZHandle ? rgCtx.getTexture<Texture2D>(hiZHandle) : null;
        ctx.SceneRoughnessTexture = sceneRoughnessHandle
          ? rgCtx.getTexture<Texture2D>(sceneRoughnessHandle)
          : null;
        ctx.SceneNormalTexture = sceneNormalHandle ? rgCtx.getTexture<Texture2D>(sceneNormalHandle) : null;
        ctx.SSSProfileTexture = sssProfileHandle ? rgCtx.getTexture<Texture2D>(sssProfileHandle) : null;
        ctx.SSSParamTexture = sssParamHandle ? rgCtx.getTexture<Texture2D>(sssParamHandle) : null;
        ctx.SSSDiffuseTexture = sssDiffuseHandle ? rgCtx.getTexture<Texture2D>(sssDiffuseHandle) : null;
        ctx.SSSTransmissionTexture = sssTransmissionHandle
          ? rgCtx.getTexture<Texture2D>(sssTransmissionHandle)
          : null;
        ctx.SSSMaskTexture = postSSSHandle ? rgCtx.getTexture<Texture2D>(postSSSHandle) : null;
        ctx.SSSProfileIdTexture = sssProfileIdHandle ? rgCtx.getTexture<Texture2D>(sssProfileIdHandle) : null;
        const prevSceneColorTex = prevSceneColorHandle
          ? rgCtx.getTexture<Texture2D>(prevSceneColorHandle)
          : null;
        const renderLightPass = () =>
          renderOpaqueScenePass(
            frame,
            sceneColorTex,
            sceneColorCopyTex,
            rgCtx,
            sceneColorFramebufferHandle,
            !!grabbedCopyHandle,
            prevSceneColorTex,
            stabilizeCopy
              ? (source) => {
                  const target = stableCopyHandle
                    ? rgCtx.getTexture<Texture2D>(stableCopyHandle)
                    : sceneColorCopyTex!;
                  if (copyHistoryHandle && prevMotionVectorHandle) {
                    (_sceneColorCopyTAA ??= new TAA()).resolveSceneColor(
                      ctx,
                      source,
                      rgCtx.getTexture<Texture2D>(copyHistoryHandle),
                      rgCtx.getTexture<Texture2D>(prevMotionVectorHandle),
                      target,
                      computeSceneColorRegion(
                        frame.renderQueue.sceneColorDistorters,
                        ctx.camera,
                        ctx.renderWidth / ctx.renderHeight,
                        _sceneColorRegion
                      )
                    );
                  } else {
                    new CopyBlitter().blit(source, target, fetchSampler('clamp_nearest_nomip'));
                  }
                  historyManager!.queueRetainedCommit(
                    RGHistoryResources.SCENE_COLOR_COPY,
                    copyDesc,
                    copySize,
                    target
                  );
                  return target;
                }
              : null
          );
        if (historyManager && lightHistoryReadBindings.length > 0) {
          const ssgiIrradianceBinding = lightHistoryReadBindings.find(
            (binding) => binding.name === RGHistoryResources.SSGI_IRRADIANCE
          );
          const ssgiSurfaceBinding = lightHistoryReadBindings.find(
            (binding) => binding.name === RGHistoryResources.SSGI_SURFACE
          );
          ctx.SSGIIrradianceHistoryTexture = ssgiIrradianceBinding
            ? rgCtx.getTexture<Texture2D>(ssgiIrradianceBinding.handle)
            : null;
          ctx.SSGISurfaceHistoryTexture = ssgiSurfaceBinding
            ? rgCtx.getTexture<Texture2D>(ssgiSurfaceBinding.handle)
            : null;
          historyManager.beginReadScope(
            lightHistoryReadBindings.map((binding) => ({
              name: binding.name,
              texture: rgCtx.getTexture<Texture2D>(binding.handle)
            }))
          );
          try {
            renderLightPass();
          } finally {
            historyManager.endReadScope();
            ctx.SSGIIrradianceHistoryTexture = null;
            ctx.SSGISurfaceHistoryTexture = null;
          }
        } else {
          renderLightPass();
        }
      });

      return {
        sceneColorHandle,
        sceneColorFramebufferHandle,
        sceneRoughnessHandle,
        sceneNormalHandle,
        sssDiffuseHandle,
        sssTransmissionHandle,
        postSSSHandle: postSSSHandle,
        copyHandle: grabbedCopyHandle ?? stableCopyHandle
      };
    });
    const { copyHandle, ...lightPassResult } = opaquePassResult;
    fg.state.lightPass = lightPassResult;
    if (copyHandle) {
      // For the passes after this one, as from the grab pass
      blackboard.set(FrameResources.SceneColorCopy, copyHandle);
    }
    blackboard.set(FrameResources.SceneColor, lightPassResult.sceneColorHandle);
    if (lightPassResult.sceneRoughnessHandle) {
      blackboard.set(FrameResources.SceneRoughness, lightPassResult.sceneRoughnessHandle);
    }
    if (lightPassResult.sceneNormalHandle) {
      blackboard.set(FrameResources.SceneNormal, lightPassResult.sceneNormalHandle);
    }
    if (lightPassResult.sssDiffuseHandle) {
      blackboard.set(FrameResources.SSSDiffuse, lightPassResult.sssDiffuseHandle);
    }
    if (lightPassResult.sssTransmissionHandle) {
      blackboard.set(FrameResources.SSSTransmission, lightPassResult.sssTransmissionHandle);
    }
    if (lightPassResult.postSSSHandle) {
      blackboard.set(FrameResources.PostSSS, lightPassResult.postSSSHandle);
    }
  }
};

/** @internal */
const SkyPassModule: RenderModule<FrameGraphContext> = {
  type: 'SkyPass',
  reads: [{ resource: FrameResources.SceneColor, version: 'current' }],
  writes: [FrameResources.SceneColor, FrameResources.SceneColorNoFog],
  prepare: () => ({ enabled: true }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, frame, blackboard, options } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'SkyPass');
    const lightPassResult = requireBuildState(fg, 'lightPass', 'LightPass', 'SkyPass');
    const sceneColorCopyHandle = blackboard.get(FrameResources.SceneColorCopy);
    const sceneColorHandle = blackboard.expect(FrameResources.SceneColor);
    // Screen-space passes must not read fog as surface radiance. Snapshot the lit
    // scene with sky but before fog, and only when fog is actually present and a
    // consumer exists, so fog-free scenes allocate nothing extra. The refraction
    // background path already baked sky and fog into the copy, so no fog-free
    // version can be recovered there and consumers keep their existing input.
    const captureNoFog = !sceneColorCopyHandle && (options.ssgi || options.ssr) && options.fogPresents;

    const skyPassResult = graph.addPass('SkyPass', (builder) => {
      builder.read(sceneColorHandle);
      builder.read(depthPassResult.depthFramebufferHandle);
      if (lightPassResult.sceneColorFramebufferHandle) {
        builder.read(lightPassResult.sceneColorFramebufferHandle);
      }
      const noFog = captureNoFog
        ? builder.createTexture({
            format: ctx.colorFormat!,
            label: 'sceneColorNoFog',
            allocationKey: 'ForwardPlus.SceneColorNoFog'
          })
        : null;
      const out = builder.write(sceneColorHandle);
      builder.setExecute((rgCtx) => {
        // The refraction background already contains sky and fog.
        if (!sceneColorCopyHandle) {
          renderSkyScenePass(
            frame,
            rgCtx,
            lightPassResult.sceneColorFramebufferHandle,
            noFog ? rgCtx.getTexture<Texture2D>(noFog) : null
          );
        }
      });
      return { color: out, noFog };
    });

    lightPassResult.sceneColorHandle = skyPassResult.color;
    blackboard.set(FrameResources.SceneColor, skyPassResult.color);
    if (skyPassResult.noFog) {
      blackboard.set(FrameResources.SceneColorNoFog, skyPassResult.noFog);
    }
  }
};

/** @internal */
const UnderwaterModule: RenderModule<FrameGraphContext> = {
  type: 'Underwater',
  reads: [{ resource: FrameResources.SceneColor, version: 'current' }],
  writes: [FrameResources.SceneColor],
  prepare: ({ ctx }) => ({ enabled: !!ctx.underwater }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, frame, blackboard } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'Underwater');
    const lightPassResult = requireBuildState(fg, 'lightPass', 'LightPass', 'Underwater');
    const sceneColorHandle = blackboard.expect(FrameResources.SceneColor);
    const waterCausticsHandle = blackboard.get(FrameResources.WaterCaustics);
    const state = ctx.underwater!;

    // After the sky, before the transparent pass: the medium has to cover the
    // sky - that is what the horizon fades into underwater - and the opaque
    // scene is the only thing the depth buffer describes, so it is also the only
    // thing this can reach. Transparent geometry is on its own, exactly as it is
    // for atmospheric fog.
    const underwaterColorHandle = graph.addPass('Underwater', (builder) => {
      builder.read(sceneColorHandle);
      builder.read(depthPassResult.depthFramebufferHandle);
      if (lightPassResult.sceneColorFramebufferHandle) {
        builder.read(lightPassResult.sceneColorFramebufferHandle);
      }
      if (waterCausticsHandle) {
        // The light shafts sample the caustic map, which reaches the shader
        // through ctx.waterCausticTexture rather than through a handle. Same
        // lifetime argument as the shadow mask in CompositeTail: only a declared
        // read stops the executor returning it to the pool after LightPass.
        builder.read(waterCausticsHandle);
      }
      const out = builder.write(sceneColorHandle);
      builder.setExecute((rgCtx) => {
        const colorTexture = rgCtx.getTexture<Texture2D>(sceneColorHandle);
        const depthTexture = frame.depthFramebuffer?.getDepthAttachment() as Nullable<Texture2D>;
        if (!colorTexture || !depthTexture) {
          return;
        }
        // Color only. The scene depth is sampled by this pass, which it cannot
        // be while it is still attached to the bound framebuffer.
        const colorFramebuffer = rgCtx.createFramebuffer({
          width: colorTexture.width,
          height: colorTexture.height,
          colorAttachments: colorTexture,
          depthAttachment: null
        });
        _underwaterRenderer.render(ctx, state, colorFramebuffer, depthTexture);
      });
      return out;
    });

    lightPassResult.sceneColorHandle = underwaterColorHandle;
    blackboard.set(FrameResources.SceneColor, underwaterColorHandle);
  }
};

/** @internal */
const CompositeTailModule: RenderModule<FrameGraphContext> = {
  type: 'CompositeTail',
  writes: [FrameResources.SceneColor, FrameResources.LinearDepth, FrameResources.PresentedColor],
  prepare: () => ({ enabled: true }),
  setup(fg: FrameGraphContext) {
    const { graph, ctx, frame, blackboard, options, backbuffer } = fg;
    const depthPassResult = requireBuildState(fg, 'depth', 'DepthPrepass', 'CompositeTail');
    const hiZHandle = blackboard.get(FrameResources.HiZ);
    const sceneColorCopyHandle = blackboard.get(FrameResources.SceneColorCopy);
    const shadowMaskHandle = blackboard.get(FrameResources.ShadowMask);
    const screenAOHandle = blackboard.get(FrameResources.ScreenAO);
    const thicknessHandle = blackboard.get(FrameResources.TransmissionThickness);
    const waterCausticsHandle = blackboard.get(FrameResources.WaterCaustics);
    const lightPassResult = requireBuildState(fg, 'lightPass', 'LightPass', 'CompositeTail');
    const renderDepthAttachment = fg.state.renderDepthAttachment;
    const useFinalFramebufferAsIntermediate = fg.state.useFinalFramebufferAsIntermediate;
    const lightHistoryReadBindings = fg.state.lightHistoryReadBindings;
    const prevSceneColorHandle = fg.state.prevSceneColorHandle;
    const historyManager = fg.history;

    // Opaque effects finish before transparent geometry uses their output.
    const opaqueChainInput = blackboard.expect(FrameResources.SceneColor);
    // Include textures sampled indirectly through DrawContext.
    const opaqueChainDeps: RGHandle[] = [blackboard.expect(FrameResources.LinearDepth)];
    if (hiZHandle) {
      opaqueChainDeps.push(hiZHandle);
    }
    if (lightPassResult.sceneColorFramebufferHandle) {
      opaqueChainDeps.push(lightPassResult.sceneColorFramebufferHandle);
    }
    if (sceneColorCopyHandle) {
      opaqueChainDeps.push(sceneColorCopyHandle);
    }
    for (const handle of [
      blackboard.get(FrameResources.SSSProfile),
      blackboard.get(FrameResources.SSSParam),
      blackboard.get(FrameResources.SceneRoughness),
      blackboard.get(FrameResources.SceneNormal),
      blackboard.get(FrameResources.SSSDiffuse),
      blackboard.get(FrameResources.SSSTransmission),
      blackboard.get(FrameResources.PostSSS),
      // Reached through ctx.SSSProfileIdTexture: without the dependency the
      // allocator may hand the prepass target to a later pass.
      blackboard.get(FrameResources.SSSProfileId)
    ]) {
      if (handle) {
        opaqueChainDeps.push(handle);
      }
    }
    const opaqueChainResult = ctx.compositor
      ? ctx.compositor.buildLayer({
          graph,
          ctx,
          layer: PostEffectLayer.opaque,
          blackboard,
          input: opaqueChainInput,
          finalOutput: null,
          sceneDepthAttachment: renderDepthAttachment,
          dependencies: opaqueChainDeps,
          historyReads: lightHistoryReadBindings,
          history: historyManager
        })
      : { color: opaqueChainInput, wroteFinal: false };
    const opaqueChainRan = opaqueChainResult.color !== opaqueChainInput;

    // Transparent geometry writes a new version of the opaque-chain output.
    const sceneColorHandle = graph.addPass('TransparentPass', (builder) => {
      builder.read(blackboard.expect(FrameResources.LinearDepth));
      readVirtualTextureToken(builder, blackboard);
      builder.read(depthPassResult.depthFramebufferHandle);
      if (hiZHandle) {
        // Transparent materials may ray-march HiZ.
        builder.read(hiZHandle);
      }
      if (lightPassResult.sceneColorFramebufferHandle) {
        builder.read(lightPassResult.sceneColorFramebufferHandle);
      }
      if (sceneColorCopyHandle) {
        builder.read(sceneColorCopyHandle);
      }
      if (shadowMaskHandle) {
        // Transparent geometry goes through the same clustered-light bind group
        // as the opaque pass, which binds ctx.shadowMaskTexture whenever
        // screenSpaceShadowMask is on (ShaderHelper, UNIFORM_NAME_SHADOW_MASK).
        // Declaring the read is what keeps the mask alive: the executor derives
        // each resource's lastUse from declared reads and returns the texture to
        // the pool immediately after, so without this the mask would be recycled
        // after LightPass while this pass is still sampling it.
        builder.read(shadowMaskHandle);
      }
      if (screenAOHandle) {
        // Bound by the same clustered-light bind group, kept alive the same way
        builder.read(screenAOHandle);
      }
      if (thicknessHandle) {
        // Same reasoning as the shadow mask above: the thickness texture is
        // bound by the shared clustered-light bind group, so its lifetime has to
        // reach this pass too.
        builder.read(thicknessHandle);
      }
      if (waterCausticsHandle) {
        // Same lifetime argument as the shadow mask above.
        builder.read(waterCausticsHandle);
      }
      if (prevSceneColorHandle) {
        builder.read(prevSceneColorHandle);
      }
      builder.read(opaqueChainResult.color);
      const out = builder.write(opaqueChainResult.color);
      builder.setExecute((rgCtx) => {
        // Pulled here rather than inherited from LightPass's execute. The value
        // is the same, but relying on the leftover would make this pass depend
        // on execution order instead of on its own declared inputs.
        ctx.shadowMaskTexture = shadowMaskHandle ? rgCtx.getTexture<Texture2DArray>(shadowMaskHandle) : null;
        ctx.screenAOTexture = screenAOHandle ? rgCtx.getTexture<Texture2D>(screenAOHandle) : null;
        ctx.transmissionThicknessTexture = thicknessHandle
          ? rgCtx.getTexture<Texture2DArray>(thicknessHandle)
          : null;
        // Alongside the scene color copy, which the light pass left bound
        ctx.prevSceneColorTexture =
          prevSceneColorHandle && ctx.sceneColorTexture
            ? rgCtx.getTexture<Texture2D>(prevSceneColorHandle)
            : null;
        renderTransparentScenePass(
          frame,
          rgCtx,
          opaqueChainRan ? opaqueChainResult.color : null,
          lightPassResult.sceneColorFramebufferHandle
        );
      });
      return out;
    });
    blackboard.set(FrameResources.SceneColor, sceneColorHandle);

    const chainInput = sceneColorHandle;
    // Track whether the chain input still resides in the final target.
    const backbufferResidentHandle = useFinalFramebufferAsIntermediate ? sceneColorHandle : null;
    const chainDependencies: RGHandle[] = [];
    const finalOutput = { handle: backbuffer, isScreen: !ctx.finalFramebuffer };
    const endLayerHasEffects = !!ctx.compositor?.layerHasEnabledEffect(PostEffectLayer.end);

    // Transparent-layer effects read depth before its transmission mutation.
    const transparentChainResult = ctx.compositor
      ? ctx.compositor.buildLayer({
          graph,
          ctx,
          layer: PostEffectLayer.transparent,
          blackboard,
          input: chainInput,
          finalOutput: endLayerHasEffects ? null : finalOutput,
          inputResidesInFinalTarget: !!backbufferResidentHandle,
          sceneDepthAttachment: renderDepthAttachment,
          dependencies: chainDependencies,
          history: historyManager
        })
      : { color: chainInput, wroteFinal: false };

    // WAR orders this depth mutation after pre-transmission readers.
    let transmissionDepthToken: RGHandle | undefined;
    if (options.needSceneColor && !options.needsTransmissionDepthForSSR) {
      const transmissionDepthResult = graph.addPass('TransmissionDepth', (builder) => {
        const currentDepth = blackboard.expect(FrameResources.LinearDepth);
        builder.read(sceneColorHandle);
        if (transparentChainResult.color !== sceneColorHandle) {
          builder.read(transparentChainResult.color);
        }
        builder.read(currentDepth);
        builder.read(depthPassResult.depthFramebufferHandle);
        const depthOut = builder.write(currentDepth);
        const done = builder.createToken('TransmissionDepthDone');
        builder.sideEffect();
        builder.setExecute((rgCtx) => {
          renderTransmissionDepthPass(frame, rgCtx);
        });
        return { done, depthOut };
      });
      transmissionDepthToken = transmissionDepthResult.done;
      blackboard.set(FrameResources.LinearDepth, transmissionDepthResult.depthOut);
    }

    const endChainDependencies = transmissionDepthToken
      ? [...chainDependencies, transmissionDepthToken]
      : chainDependencies;
    const chainResult = ctx.compositor
      ? ctx.compositor.buildLayer({
          graph,
          ctx,
          layer: PostEffectLayer.end,
          blackboard,
          input: transparentChainResult.color,
          finalOutput,
          inputResidesInFinalTarget:
            !!backbufferResidentHandle && transparentChainResult.color === chainInput,
          sceneDepthAttachment: renderDepthAttachment,
          dependencies: endChainDependencies,
          history: historyManager
        })
      : { color: transparentChainResult.color, wroteFinal: false };
    const finalWroteFinal = chainResult.wroteFinal || transparentChainResult.wroteFinal;

    let presentedBackbuffer: RGHandle;
    if (finalWroteFinal) {
      presentedBackbuffer = chainResult.color;
    } else {
      presentedBackbuffer = graph.addPass('Blit', (builder) => {
        builder.read(chainResult.color);
        for (const dep of endChainDependencies) {
          builder.read(dep);
        }
        const outputBackbuffer = builder.write(backbuffer);
        // Skip copies when the output already resides in the final target.
        const needsBlit = chainResult.color !== backbufferResidentHandle;
        builder.setExecute((rgCtx) => {
          const sourceTex = needsBlit ? rgCtx.getTexture<Texture2D>(chainResult.color) : null;
          if (sourceTex) {
            const blitter = new CopyBlitter();
            blitter.srgbOut = !ctx.finalFramebuffer;
            // A chain still at a reduced resolution, without TAA to scale it up, is stretched
            blitter.blit(
              sourceTex,
              ctx.finalFramebuffer ?? null,
              fetchSampler(
                sourceTex.width === ctx.outputWidth && sourceTex.height === ctx.outputHeight
                  ? 'clamp_nearest_nomip'
                  : 'clamp_linear_nomip'
              )
            );
          }
        });
        return outputBackbuffer;
      });
    }
    // Debug views of raw data go on the presented image, past tone mapping and exposure
    const sky = ctx.scene.env.sky;
    if (sky.cloudDebugViewActive) {
      const presentedBeforeDebug = presentedBackbuffer;
      presentedBackbuffer = graph.addPass('VolumetricCloudDebug', (builder) => {
        const out = builder.write(presentedBeforeDebug);
        builder.sideEffect();
        builder.setExecute(() => {
          const device = ctx.device;
          device.pushDeviceStates();
          try {
            device.setFramebuffer(ctx.finalFramebuffer ?? null);
            device.setViewport(null);
            device.setScissor(null);
            sky.drawCloudDebugView();
          } finally {
            device.popDeviceStates();
          }
        });
        return out;
      });
    }
    const shadowCacheDepth =
      DEBUG_VIEWS && ctx.camera.shadowCacheView ? blackboard.get(FrameResources.LinearDepth) : null;
    if (shadowCacheDepth) {
      const presentedBeforeDebug = presentedBackbuffer;
      presentedBackbuffer = graph.addPass('ShadowCacheDebug', (builder) => {
        builder.read(shadowCacheDepth);
        const out = builder.write(presentedBeforeDebug);
        builder.sideEffect();
        builder.setExecute((rgCtx) => {
          const depthTex = rgCtx.getTexture<Texture2D>(shadowCacheDepth);
          const device = ctx.device;
          device.pushDeviceStates();
          try {
            device.setFramebuffer(ctx.finalFramebuffer ?? null);
            device.setViewport(null);
            device.setScissor(null);
            drawShadowCacheDebug(ctx, depthTex, fg.renderQueue.shadowedLights);
          } finally {
            device.popDeviceStates();
          }
        });
        return out;
      });
    }
    fg.state.presentedBackbuffer = presentedBackbuffer;
    // Downstream modules may replace this sink registration.
    blackboard.set(FrameResources.PresentedColor, presentedBackbuffer);
  }
};

/** Built-in Forward+ modules addressable by pipeline anchors. @public */
export const ForwardPlusModules = {
  SkyUpdate: SkyUpdateModule,
  ClusterLights: ClusterLightsModule,
  GPUPicking: GPUPickingModule,
  ShadowMaps: ShadowMapsModule,
  WaterCaustics: WaterCausticsModule,
  DepthPrepass: DepthPrepassModule,
  VirtualTextureUpdate: VirtualTextureModule,
  ShadowMask: ShadowMaskModule,
  TransmissionThickness: TransmissionThicknessModule,
  TransmissionDepthForSSR: TransmissionDepthForSSRModule,
  HiZ: HiZModule,
  GTAO: GTAOModule,
  GIResolve: GIResolveModule,
  LocalFogVolumes: LocalFogVolumesModule,
  VolumetricFog: VolumetricFogModule,
  SSSProfile: SSSProfileModule,
  SceneColorGrab: SceneColorGrabModule,
  LightPass: LightPassModule,
  SkyPass: SkyPassModule,
  Underwater: UnderwaterModule,
  CompositeTail: CompositeTailModule
} as const;

/** The default module order assembled by {@link createForwardPlusPipeline}. */
const DEFAULT_FORWARD_PLUS_MODULES: readonly RenderModule<FrameGraphContext>[] = [
  SkyUpdateModule,
  ClusterLightsModule,
  GPUPickingModule,
  ShadowMapsModule,
  WaterCausticsModule,
  DepthPrepassModule,
  VirtualTextureModule,
  ShadowMaskModule,
  TransmissionThicknessModule,
  TransmissionDepthForSSRModule,
  HiZModule,
  GTAOModule,
  GIResolveModule,
  LocalFogVolumesModule,
  VolumetricFogModule,
  SSSProfileModule,
  SceneColorGrabModule,
  LightPassModule,
  SkyPassModule,
  UnderwaterModule,
  CompositeTailModule
];

/** @internal */
let _defaultForwardPlusPipeline: RenderPipeline<FrameGraphContext> | null = null;

/** Create an independent pipeline with the built-in Forward+ modules. @public */
export function createForwardPlusPipeline(): RenderPipeline<FrameGraphContext> {
  return new RenderPipeline<FrameGraphContext>(DEFAULT_FORWARD_PLUS_MODULES);
}

/** Return the shared default pipeline. Mutations affect cameras using it. @public */
export function getDefaultForwardPlusPipeline(): RenderPipeline<FrameGraphContext> {
  if (!_defaultForwardPlusPipeline) {
    _defaultForwardPlusPipeline = createForwardPlusPipeline();
  }
  return _defaultForwardPlusPipeline;
}

/** Build the Forward+ render graph and return its backbuffer output. @public */
export function buildForwardPlusGraph(
  graph: RenderGraph,
  ctx: DrawContext,
  renderQueue: RenderQueue,
  options: ForwardPlusOptions
): RGHandle {
  return buildForwardPlusGraphInternal(graph, ctx, renderQueue, options).backbuffer;
}

function buildForwardPlusGraphInternal(
  graph: RenderGraph,
  ctx: DrawContext,
  renderQueue: RenderQueue,
  options: ForwardPlusOptions
): ForwardPlusGraphBuildResult {
  const backbuffer = graph.importTexture('backbuffer');
  // Irradiance, moments and surface history require renderable half-float
  // targets. Keep ordinary IBL active on devices that cannot provide them.
  options.ssgi &&= supportsSSGIRenderTargets(ctx);
  ctx.SSS = !!options.sss;
  ctx.SSGI = !!options.ssgi;
  ctx.postSSS = !!options.postSSS;
  // Before the compositor is consulted below: it collects requirements from,
  // and builds passes for, only the effects that are enabled at that moment.
  ctx.camera?.setPostSSSActive(ctx.postSSS);
  ctx.camera?.setSSRActive(!!options.ssr);
  ctx.SSGIIrradianceHistoryTexture = null;
  ctx.SSGISurfaceHistoryTexture = null;
  ctx.prevSceneColorTexture = null;
  ctx.SSSMaskTexture = null;
  ctx.SSSProfileIdTexture = null;
  // ShadowMask sets this only when it produces a texture.
  ctx.shadowMaskTexture = null;
  ctx.screenAOTexture = null;
  // GIResolve sets this when it resolves the probes
  ctx.screenGI = null;
  // VolumetricFog sets this when it renders the fog
  ctx.volumetricFog = null;
  ctx.transmissionThicknessTexture = null;
  // WaterCaustics turns these on together once it has produced a map; they are
  // read by every light pass, so they must start cleared each frame.
  ctx.waterCaustics = false;
  ctx.waterCausticLight = null;
  ctx.waterCausticTexture = null;
  ctx.waterCausticHeightTexture = null;
  ctx.waterCausticUniforms = null;
  // SkyUpdate sets these when the sun casts volumetric cloud shadows
  ctx.cloudShadowTexture = null;
  ctx.cloudShadowUniforms = null;

  const blackboard = new RGBlackboard();

  const frame: FrameState = {
    ctx,
    renderQueue,
    depthFramebuffer: null,
    sunLightColor: null,
    options,
    renderQueueDisposed: false,
    clusteredLightReleased: false,
    sunLightRestored: false
  };

  const ordering = new OrderingScope();
  const fg: FrameGraphContext = {
    graph,
    ctx,
    finalFramebuffer: ctx.finalFramebuffer,
    renderQueue,
    blackboard,
    frame,
    history: ctx.camera?.getHistoryResourceManager?.() ?? null,
    options,
    ordering,
    backbuffer,
    state: {
      renderDepthAttachment: null,
      useFinalFramebufferAsIntermediate: false,
      lightHistoryReadBindings: []
    }
  };

  const pipeline = ctx.camera?.renderPipeline ?? getDefaultForwardPlusPipeline();
  const requirements = ctx.compositor?.collectRequirements(ctx) ?? {};
  mergeFrameResourceRequirements(requirements, pipeline.collectRequirements(fg));
  resolveFrameResourceRequirements(ctx, options, requirements);
  // Must agree with TransmissionThicknessModule.prepare: the flag decides
  // whether the light pass declares and binds the thickness texture, so a
  // mismatch would leave the shader layout disagreeing with the bind group.
  ctx.transmissionThickness =
    options.postSSS && renderQueue.shadowedLights.some((light) => light.transmission);

  pipeline.build(fg);
  validateProducedFrameResources(blackboard, options, renderQueue);

  const presented = blackboard.get(FrameResources.PresentedColor) ?? fg.state.presentedBackbuffer!;
  const depth = fg.state.depth;
  const externalDepthImport =
    depth?.externalDepthAttachmentHandle && depth.externalDepthAttachment
      ? { handle: depth.externalDepthAttachmentHandle, texture: depth.externalDepthAttachment }
      : undefined;
  return { backbuffer: presented, frame, externalDepthImport };
}

/** @internal */
function renderShadowMaps(ctx: DrawContext, lights: PunctualLight[]): void {
  ctx.renderPass = _shadowMapPass;
  ctx.device.pushDeviceStates();
  try {
    for (const light of lights) {
      light.shadow.render(ctx, _shadowMapPass);
    }
  } finally {
    ctx.device.popDeviceStates();
  }
}

function renderForwardSSSProfile(
  frame: FrameState,
  profileFramebuffer: FrameBuffer,
  profileTexture: Texture2D,
  paramTexture: Texture2D,
  normalTexture: Nullable<Texture2D>
): void {
  const { ctx, renderQueue } = frame;
  if (!ctx.SSS || !ctx.depthTexture) {
    return;
  }
  const sssRenderQueue = createActualSSSRenderQueue(renderQueue);
  if (!sssRenderQueue) {
    return;
  }

  const device = ctx.device;
  const savedMaterialFlags = ctx.materialFlags;
  const savedCompositor = ctx.compositor;
  const savedTransmission = _scenePass.transmission;
  const savedRenderOpaque = _scenePass.renderOpaque;
  const savedRenderTransparent = _scenePass.renderTransparent;
  const savedClearColor = _scenePass.clearColor;
  const savedClearDepth = _scenePass.clearDepth;
  const savedClearStencil = _scenePass.clearStencil;
  const savedCommandBufferReuse = ctx.camera.commandBufferReuse;
  const savedProfileTexture = ctx.SSSProfileTexture;
  const savedParamTexture = ctx.SSSParamTexture;
  const savedNormalTexture = ctx.SceneNormalTexture;

  let profileFlags = MaterialVaryingFlags.SSS_STORE_PROFILE;
  if (normalTexture) {
    profileFlags |= MaterialVaryingFlags.SCENE_STORE_NORMAL;
  }

  device.pushDeviceStates();
  try {
    device.setFramebuffer(profileFramebuffer);
    ctx.SSSProfileTexture = profileTexture;
    ctx.SSSParamTexture = paramTexture;
    ctx.SceneNormalTexture = normalTexture;
    ctx.compositor = null;
    ctx.camera.commandBufferReuse = false;
    ctx.materialFlags =
      (ctx.materialFlags &
        ~(
          MaterialVaryingFlags.SCENE_STORE_ROUGHNESS |
          MaterialVaryingFlags.SSS_STORE_PROFILE |
          MaterialVaryingFlags.SCENE_STORE_NORMAL |
          MaterialVaryingFlags.SSS_STORE_DIFFUSE |
          MaterialVaryingFlags.SSS_STORE_TRANSMISSION |
          MaterialVaryingFlags.SKIN_SSS_STORE
        )) |
      profileFlags;
    _scenePass.transmission = false;
    _scenePass.renderOpaque = true;
    _scenePass.renderTransparent = false;
    _scenePass.clearColor = Vector4.zero();
    _scenePass.clearDepth = null;
    _scenePass.clearStencil = null;
    _scenePass.render(ctx, null, null, sssRenderQueue);
  } finally {
    _scenePass.clearColor = savedClearColor;
    _scenePass.clearDepth = savedClearDepth;
    _scenePass.clearStencil = savedClearStencil;
    _scenePass.renderTransparent = savedRenderTransparent;
    _scenePass.renderOpaque = savedRenderOpaque;
    _scenePass.transmission = savedTransmission;
    ctx.camera.commandBufferReuse = savedCommandBufferReuse;
    ctx.materialFlags = savedMaterialFlags;
    ctx.compositor = savedCompositor;
    ctx.SSSProfileTexture = savedProfileTexture;
    ctx.SSSParamTexture = savedParamTexture;
    ctx.SceneNormalTexture = savedNormalTexture;
    device.popDeviceStates();
    sssRenderQueue.dispose();
  }
}

function releaseIntermediateFramebuffer(frame: FrameState): void {
  // Each pass owns device state; only clear the shared context field.
  frame.ctx.intermediateFramebuffer = null;
}

function releaseDepthFramebuffer(frame: FrameState): void {
  frame.depthFramebuffer = null;
}

function disposeRenderQueue(frame: FrameState): void {
  if (!frame.renderQueueDisposed) {
    frame.renderQueue.dispose();
    frame.renderQueueDisposed = true;
  }
}

function releaseClusteredLight(frame: FrameState): void {
  if (!frame.clusteredLightReleased && frame.ctx.clusteredLight) {
    ClusteredLight.release(frame.ctx.clusteredLight);
    frame.ctx.clusteredLight = undefined;
    frame.clusteredLightReleased = true;
  }
}

function restoreSunLight(frame: FrameState): void {
  if (!frame.sunLightRestored && frame.sunLightColor && frame.ctx.sunLight) {
    frame.ctx.sunLight.color = frame.sunLightColor;
    frame.sunLightRestored = true;
  }
}

function cleanupFrame(frame: FrameState): void {
  const { ctx } = frame;
  ctx.materialFlags &= ~MaterialVaryingFlags.SCENE_STORE_ROUGHNESS;
  ctx.materialFlags &= ~MaterialVaryingFlags.SSS_STORE_PROFILE;
  ctx.materialFlags &= ~MaterialVaryingFlags.SSS_STORE_DIFFUSE;
  ctx.materialFlags &= ~MaterialVaryingFlags.SCENE_STORE_NORMAL;
  ctx.materialFlags &= ~MaterialVaryingFlags.SSS_STORE_TRANSMISSION;
  ctx.materialFlags &= ~MaterialVaryingFlags.SKIN_SSS_STORE;
  releaseIntermediateFramebuffer(frame);
  releaseDepthFramebuffer(frame);
  releaseClusteredLight(frame);
  disposeRenderQueue(frame);
  restoreSunLight(frame);
}

/** @internal */
function renderSceneDepth(
  frame: FrameState,
  existingDepthFb: Nullable<FrameBuffer>,
  rgCtx: RGExecuteContext,
  depthTex?: Texture2D,
  motionVectorTex?: Nullable<Texture2D>,
  transmissionOverride?: boolean
): FrameBuffer {
  const ctx = frame.ctx;
  const renderQueue = frame.renderQueue;
  const transmission = transmissionOverride ?? !!existingDepthFb;
  let depthFramebuffer = existingDepthFb;

  // Current callers must provide the graph-managed prepass framebuffer.
  console.assert(
    !!existingDepthFb,
    'renderSceneDepth: called without an existing depth framebuffer; the ' +
      'self-allocating fallback path is untested in the forward+ pipeline.'
  );

  if (!depthFramebuffer) {
    if (depthTex) {
      const colorAttachments = motionVectorTex ? [depthTex, motionVectorTex] : depthTex;
      const depthAttachment = rendersAtOutputSize(ctx) ? ctx.finalFramebuffer?.getDepthAttachment() : null;
      const depthTexOrFormat = depthAttachment?.isTexture2D() ? depthAttachment : ctx.depthFormat;

      depthFramebuffer = rgCtx.createFramebuffer({
        width: depthTex.width,
        height: depthTex.height,
        colorAttachments,
        depthAttachment: depthTexOrFormat,
        ignoreDepthStencil: false
      });
    } else {
      const format: TextureFormat = 'r32f';
      const mvFormat: TextureFormat = 'rgba16f';
      if (!ctx.finalFramebuffer || !rendersAtOutputSize(ctx)) {
        depthFramebuffer = rgCtx.createFramebuffer({
          width: ctx.renderWidth,
          height: ctx.renderHeight,
          colorAttachments: ctx.motionVectors ? [format, mvFormat] : format,
          depthAttachment: ctx.depthFormat,
          ignoreDepthStencil: false
        });
      } else {
        const originDepth = ctx.finalFramebuffer?.getDepthAttachment();
        if (originDepth?.isTexture2D()) {
          depthFramebuffer = rgCtx.createFramebuffer({
            width: originDepth.width,
            height: originDepth.height,
            colorAttachments: ctx.motionVectors ? [format, mvFormat] : format,
            depthAttachment: originDepth,
            ignoreDepthStencil: false
          });
        } else {
          depthFramebuffer = rgCtx.createFramebuffer({
            width: ctx.renderWidth,
            height: ctx.renderHeight,
            colorAttachments: ctx.motionVectors ? [format, mvFormat] : format,
            depthAttachment: ctx.depthFormat,
            ignoreDepthStencil: false
          });
        }
      }
    }
  }

  if (!transmission) {
    frame.depthFramebuffer = depthFramebuffer!;
  }

  ctx.device.pushDeviceStates();
  try {
    ctx.device.setFramebuffer(depthFramebuffer!);
    _depthPass.encodeDepth = depthFramebuffer!.getColorAttachments()[0].format === 'rgba8unorm';
    _depthPass.clearColor = transmission
      ? null
      : _depthPass.encodeDepth
        ? new Vector4(0, 0, 0, 1)
        : new Vector4(1, 1, 1, 1);
    // That clear value is chosen for the linear depth target, where 1 is the far
    // plane. The profile id target needs the opposite: 0 means "not skin", and
    // every other value addresses a real row of the profile table. Clearing it
    // alongside the depth made each background texel read as profile 255, so a
    // sampling disc wide enough to reach past the silhouette accepted those taps
    // and averaged the background into the skin instead of rejecting it — as
    // dark speckle, since only the pixels whose sequence happened to draw a
    // long radius reached that far.
    //
    // Assigning clearColor above resets the per-target list, so this has to come
    // after it; that also means a frame without the target cannot inherit a
    // stale list.
    if (!transmission && ctx.sssProfileId) {
      const attachmentCount = depthFramebuffer!.getColorAttachments().length;
      if (attachmentCount > 1) {
        // The id is appended last; see DepthPrepassModule.
        const clearColors: Nullable<Vector4>[] = new Array(attachmentCount).fill(_depthPass.clearColor);
        clearColors[attachmentCount - 1] = SKIN_PROFILE_ID_CLEAR;
        _depthPass.clearColors = clearColors;
      }
    }
    _depthPass.clearDepth = transmission ? null : DEPTH_CLEAR_VALUE;
    // The light pass writes per-pixel stencil bits (STENCIL_BIT_SSR_RECEIVER) into
    // this pooled attachment, so they must not survive into the next frame
    _depthPass.clearStencil = transmission ? null : 0;
    _depthPass.transmission = transmission;

    _depthPass.render(ctx, null, null, renderQueue);
  } finally {
    ctx.forceColorState = null;
    ctx.forceCullMode = null;
    ctx.device.popDeviceStates();
  }

  if (!transmission) {
    ctx.motionVectorTexture = ctx.motionVectors
      ? (depthFramebuffer!.getColorAttachments()[1] as Texture2D)
      : null;
    ctx.linearDepthTexture = depthFramebuffer!.getColorAttachments()[0] as Texture2D;
    ctx.depthTexture = depthFramebuffer!.getDepthAttachment() as Texture2D;
    ctx.depthPrepassAttachment = ctx.depthTexture;
  }
  return depthFramebuffer!;
}

let _skyMVProgram: Nullable<GPUProgram> = null;
let _skyMVBindGroup: Nullable<BindGroup> = null;
let _skyMVBox: Nullable<Primitive> = null;

/** @internal */
/**
 * Fills in motion vectors for blended geometry that opted into them.
 *
 * @remarks
 * The transparent queue never reaches the ordinary prepass, so without this a
 * blended surface carries whatever velocity belongs to what is behind it. The
 * framebuffer here holds the motion vector attachment alone, so nothing touches
 * the linear depth the light pass and the screen-space effects read, and the
 * materials run with depth test on and depth write off, so the scene depth is
 * left as the opaque pass built it.
 *
 * Materials that have not opted in write their TAA strength alone, which
 * leaves the velocity beneath them intact. See
 * {@link MeshMaterial.transparentMotionVector} for why that is
 * the right default and where the approximation breaks.
 * @internal
 */
function renderTransparentMotionVectors(
  frame: FrameState,
  rgCtx: RGExecuteContext,
  framebufferHandle: RGHandle
): void {
  const ctx = frame.ctx;
  const renderQueue = frame.renderQueue;
  if (!ctx.motionVectors || !renderQueue.itemList?.transparent) {
    return;
  }
  const device = ctx.device;
  device.pushDeviceStates();
  try {
    device.setFramebuffer(rgCtx.getFramebuffer(framebufferHandle));
    _depthPass.motionVectorOnly = true;
    _depthPass.encodeDepth = false;
    _depthPass.transmission = false;
    // Nothing is cleared: this pass only replaces the pixels its own geometry
    // covers, and everything else in the target is already correct.
    _depthPass.clearColor = null;
    _depthPass.clearDepth = null;
    _depthPass.clearStencil = null;
    _depthPass.render(ctx, null, null, renderQueue);
  } finally {
    _depthPass.motionVectorOnly = false;
    device.popDeviceStates();
  }
}

function renderSkyMotionVectors(
  ctx: DrawContext,
  rgCtx: RGExecuteContext,
  framebufferHandle?: RGHandle
): void {
  if (!ctx.motionVectorTexture) {
    return;
  }

  const device = ctx.device;
  const fb = framebufferHandle
    ? rgCtx.getFramebuffer(framebufferHandle)
    : rgCtx.createFramebuffer({
        colorAttachments: ctx.motionVectorTexture,
        depthAttachment: ctx.depthTexture
      });

  if (!_skyMVProgram) {
    _skyMVProgram = device.buildRenderProgram({
      vertex(pb) {
        this.$inputs.pos = pb.vec3().attrib('position');
        this.VPMatrix = pb.mat4().uniform(0);
        this.prevVPMatrix = pb.mat4().uniform(0);
        this.cameraPos = pb.vec3().uniform(0);
        this.prevCameraPos = pb.vec3().uniform(0);
        pb.main(function () {
          this.$l.worldPos = pb.add(this.$inputs.pos, this.cameraPos);
          this.$l.prevWorldPos = pb.add(this.$inputs.pos, this.prevCameraPos);
          this.$l.clipPos = pb.mul(this.VPMatrix, pb.vec4(this.worldPos, 1));
          this.$l.prevClipPos = pb.mul(this.prevVPMatrix, pb.vec4(this.prevWorldPos, 1));
          this.clipPos.z = ShaderHelper.farthestClipZ(this, this.clipPos.w);
          this.$builtins.position = this.clipPos;
          this.$outputs.currentPos = this.clipPos;
          this.$outputs.prevPos = this.prevClipPos;
        });
      },
      fragment(pb) {
        this.$outputs.color = pb.vec4();
        pb.main(function () {
          this.$l.motionVector = pb.mul(
            pb.sub(
              pb.div(this.$inputs.currentPos.xy, this.$inputs.currentPos.w),
              pb.div(this.$inputs.prevPos.xy, this.$inputs.prevPos.w)
            ),
            0.5
          );
          this.$outputs.color = pb.vec4(this.motionVector, 0, 1);
        });
      }
    })!;
    _skyMVProgram.name = '@TAA_SkyMotionVector';
  }

  if (!_skyMVBindGroup) {
    _skyMVBindGroup = device.createBindGroup(_skyMVProgram.bindGroupLayouts[0]);
  }

  if (!_skyMVBox) {
    _skyMVBox = new BoxShape({ size: 2, needNormal: false, needUV: false });
  }

  _skyMVBindGroup.setValue('VPMatrix', ctx.camera.viewProjectionMatrix);
  _skyMVBindGroup.setValue('prevVPMatrix', ctx.camera.prevVPMatrix!);
  _skyMVBindGroup.setValue('cameraPos', ctx.camera.getWorldPosition());
  _skyMVBindGroup.setValue('prevCameraPos', ctx.camera.prevPosition!);

  device.pushDeviceStates();
  device.setProgram(_skyMVProgram);
  device.setBindGroup(0, _skyMVBindGroup);
  device.setRenderStates(AbstractPostEffect.getDefaultRenderState(ctx, DEPTH_COMPARE_DEFAULT));
  device.setFramebuffer(fb);
  _skyMVBox.draw();
  device.popDeviceStates();
}

function blitToCurrentColorAttachment(ctx: DrawContext, source: Texture2D): void {
  const framebuffer = ctx.device.getFramebuffer();
  const destination = framebuffer?.getColorAttachment<Texture2D>(0) ?? null;
  new CopyBlitter().blit(source, destination, fetchSampler('clamp_nearest_nomip'));
}

/** Render the refraction background before LightPass. @internal */
function renderSceneColorGrab(
  frame: FrameState,
  rgCtx: RGExecuteContext,
  copyHandle: RGHandle,
  copyFramebufferHandle?: RGHandle
): void {
  const { ctx, renderQueue } = frame;
  const device = ctx.device;
  const depthTex = frame.depthFramebuffer?.getDepthAttachment() as Texture2D;
  const copyTex = rgCtx.getTexture<Texture2D>(copyHandle);
  const compositor = ctx.compositor;
  ctx.compositor = null;
  const isolateSceneColorDepth = frame.options.needsTransmissionDepthForSSR;
  const savedDepthPrepassAttachment = ctx.depthPrepassAttachment;
  const savedMaterialFlags = ctx.materialFlags;
  const savedRenderOpaque = _scenePass.renderOpaque;
  const savedRenderTransparent = _scenePass.renderTransparent;

  // The background copy has no surface MRT attachments.
  const sceneColorMaterialFlags = ctx.materialFlags & ~SURFACE_MRT_FLAGS;
  const sceneColorFramebuffer = copyFramebufferHandle
    ? rgCtx.getFramebuffer(copyFramebufferHandle)
    : rgCtx.createFramebuffer({
        width: copyTex.width,
        height: copyTex.height,
        colorAttachments: copyTex,
        depthAttachment: isolateSceneColorDepth ? ctx.depthFormat : depthTex,
        ignoreDepthStencil: false
      });
  let sceneColorStatePushed = false;
  try {
    device.pushDeviceStates();
    sceneColorStatePushed = true;
    device.setFramebuffer(sceneColorFramebuffer);
    _scenePass.transmission = false;
    // The opaque scene, sky and fog only, as renderMainLightPass grabs it when it takes the
    // background off its own target: the light pass seeds the main target with this copy and the
    // transparent pass draws the transparent queue over it, which would blend it twice
    _scenePass.renderOpaque = true;
    _scenePass.renderTransparent = false;
    if (isolateSceneColorDepth) {
      ctx.depthPrepassAttachment = undefined;
      _scenePass.clearDepth = DEPTH_CLEAR_VALUE;
      _scenePass.clearStencil = 0;
    } else {
      _scenePass.clearDepth = depthTex ? null : DEPTH_CLEAR_VALUE;
      _scenePass.clearStencil = depthTex ? null : 0;
    }
    ctx.materialFlags = sceneColorMaterialFlags;
    _scenePass.render(ctx, null, null, renderQueue);
  } finally {
    ctx.materialFlags = savedMaterialFlags;
    _scenePass.renderOpaque = savedRenderOpaque;
    _scenePass.renderTransparent = savedRenderTransparent;
    if (isolateSceneColorDepth) {
      ctx.depthPrepassAttachment = savedDepthPrepassAttachment;
    }
    if (sceneColorStatePushed) {
      device.popDeviceStates();
    }
    ctx.compositor = compositor;
  }
}

/**
 * Renders the opaque scene, then the transmission surfaces over it where any need the
 * refraction background `sceneColorCopyTex`. With `grabSceneColor` it takes the
 * background off the target itself, see grabsSceneColorInLightPass; otherwise the grab
 * pass rendered it.
 * @internal
 */
export function renderOpaqueScenePass(
  frame: FrameState,
  sceneColorTex: Texture2D,
  sceneColorCopyTex: Nullable<Texture2D>,
  rgCtx: RGExecuteContext,
  sceneColorFramebufferHandle?: RGHandle,
  grabSceneColor = false,
  prevSceneColorTex: Nullable<Texture2D> = null,
  stabilizeSceneColor: Nullable<(source: Texture2D) => Texture2D> = null
): void {
  const { ctx, renderQueue } = frame;

  const depthTex = frame.depthFramebuffer?.getDepthAttachment() as Texture2D;

  ctx.materialFlags &= ~(
    MaterialVaryingFlags.SCENE_STORE_ROUGHNESS |
    MaterialVaryingFlags.SSS_STORE_PROFILE |
    MaterialVaryingFlags.SSS_STORE_DIFFUSE |
    MaterialVaryingFlags.SCENE_STORE_NORMAL |
    MaterialVaryingFlags.SSS_STORE_TRANSMISSION |
    MaterialVaryingFlags.SKIN_SSS_STORE
  );

  if (ctx.SceneRoughnessTexture) {
    ctx.materialFlags |= MaterialVaryingFlags.SCENE_STORE_ROUGHNESS;
  }
  if (ctx.SceneNormalTexture) {
    ctx.materialFlags |= MaterialVaryingFlags.SCENE_STORE_NORMAL;
  }
  if (ctx.SSS) {
    if (ctx.SSSDiffuseTexture) {
      ctx.materialFlags |= MaterialVaryingFlags.SSS_STORE_DIFFUSE;
    }
    if (ctx.SSSTransmissionTexture) {
      ctx.materialFlags |= MaterialVaryingFlags.SSS_STORE_TRANSMISSION;
    }
  }
  if (ctx.SSSMaskTexture) {
    ctx.materialFlags |= MaterialVaryingFlags.SKIN_SSS_STORE;
  }

  // Prefer the graph framebuffer; final-target mode has no graph framebuffer.
  if (sceneColorFramebufferHandle && !hasSurfaceMRT(ctx)) {
    ctx.intermediateFramebuffer = rgCtx.getFramebuffer(sceneColorFramebufferHandle);
  } else if (!sceneColorFramebufferHandle && depthTex === ctx.finalFramebuffer?.getDepthAttachment()) {
    ctx.intermediateFramebuffer = ctx.finalFramebuffer;
  } else {
    ctx.intermediateFramebuffer = rgCtx.createFramebuffer({
      width: sceneColorTex.width,
      height: sceneColorTex.height,
      colorAttachments: getLightPassColorAttachments(ctx, sceneColorTex),
      depthAttachment: depthTex
    });
  }

  // Graph passes do not communicate through leftover device state.
  ctx.device.pushDeviceStates();
  try {
    // setFramebuffer may no-op, so reset viewport and scissor explicitly.
    ctx.device.setFramebuffer(ctx.intermediateFramebuffer);
    ctx.device.setViewport(null);
    ctx.device.setScissor(null);

    // The clears are set every frame rather than left to the shared pass, which other passes leave
    // with clears of their own: uncleared, a surface target holds whatever its pooled texture held
    // last - the previous frame's, or another view's - wherever no opaque surface writes it.
    const colorTargetCount = ctx.intermediateFramebuffer?.getColorAttachments().length ?? 1;
    setLightPassClearColors(colorTargetCount, LIGHT_PASS_CLEAR_COLOR);
    _scenePass.transmission = false;
    _scenePass.renderSky = false;
    _scenePass.clearDepth = depthTex ? null : DEPTH_CLEAR_VALUE;
    _scenePass.clearStencil = depthTex ? null : 0;

    if (grabSceneColor && sceneColorCopyTex) {
      // The opaque scene once, with the sky and the fog over it as the grab pass would
      // have drawn them, then the background copied off the target. The sky pass has
      // nothing left to draw, the background being there.
      _scenePass.renderSky = true;
      _scenePass.renderOpaque = true;
      _scenePass.renderTransparent = false;
      _scenePass.render(ctx, null, null, renderQueue);
      _scenePass.renderSky = false;
      if (stabilizeSceneColor) {
        ctx.sceneColorTexture = stabilizeSceneColor(sceneColorTex);
      } else {
        new CopyBlitter().blit(sceneColorTex, sceneColorCopyTex, fetchSampler('clamp_nearest_nomip'));
        ctx.sceneColorTexture = sceneColorCopyTex;
      }
      ctx.prevSceneColorTexture = prevSceneColorTex;
      ctx.device.setFramebuffer(ctx.intermediateFramebuffer);
      ctx.device.setViewport(null);
      ctx.device.setScissor(null);
      // Keeps the surface targets too, which hold the opaque scene's
      _scenePass.transmission = true;
      _scenePass.clearColor = null;
      _scenePass.clearDepth = null;
      _scenePass.clearStencil = null;
    } else if (renderQueue.needSceneColor() && sceneColorCopyTex) {
      // Seed the main target with the refraction background, unless that is what is in it already.
      ctx.sceneColorTexture = stabilizeSceneColor?.(sceneColorCopyTex) ?? sceneColorCopyTex;
      ctx.prevSceneColorTexture = prevSceneColorTex;
      if (sceneColorTex !== sceneColorCopyTex) {
        blitToCurrentColorAttachment(ctx, sceneColorCopyTex);
      }
      if (hasSurfaceMRT(ctx)) {
        // Re-render opaque lists to populate MRT data missing from the copy. The copy is the main
        // target's content, so only the surface targets are cleared.
        setLightPassClearColors(colorTargetCount, null);
        _scenePass.clearDepth = null;
        _scenePass.clearStencil = null;
        _scenePass.renderOpaque = true;
        _scenePass.renderTransparent = false;
        _scenePass.render(ctx, null, null, renderQueue);
      }
      _scenePass.transmission = true;
      _scenePass.clearColor = null;
      _scenePass.clearDepth = null;
      _scenePass.clearStencil = null;
    }
    _scenePass.renderOpaque = true;
    _scenePass.renderTransparent = false;
    _scenePass.render(ctx, null, null, renderQueue);
  } finally {
    // Restore shared pass flags before the next graph pass.
    _scenePass.renderTransparent = true;
    _scenePass.renderSky = true;
    _scenePass.transmission = false;
    ctx.device.popDeviceStates();
  }
}

/** Render sky and fog after opaque geometry. @internal */
export function renderSkyScenePass(
  frame: FrameState,
  rgCtx: RGExecuteContext,
  sceneColorFramebufferHandle?: RGHandle,
  sceneColorNoFog?: Nullable<Texture2D>
): void {
  const { ctx } = frame;
  const framebuffer = sceneColorFramebufferHandle
    ? rgCtx.getFramebuffer(sceneColorFramebufferHandle)
    : ctx.finalFramebuffer;
  const device = ctx.device;
  device.pushDeviceStates();
  try {
    device.setFramebuffer(framebuffer);
    device.setViewport(null);
    device.setScissor(null);
    ctx.scene.env.sky.renderSky(ctx);
    // Not while submerged: the medium between the eye and the scene is water,
    // and the Underwater module composites it. The sky itself is still drawn -
    // that pass then extinguishes it along with everything else at the far
    // plane, which is what makes the horizon read as water rather than as air.
    if ((ctx.scene.env.sky.fogPresents || ctx.localFogVolumes) && !ctx.underwater) {
      // Snapshot between sky and fog. Sky belongs in the copy - a ray that hits
      // the sky should read the sky - while fog does not, because the fog a
      // screen-space pass would sample lies along the camera ray rather than the
      // path it integrates.
      if (sceneColorNoFog) {
        const source = framebuffer?.getColorAttachment<Texture2D>(0) ?? null;
        if (source) {
          new CopyBlitter().blit(source, sceneColorNoFog, fetchSampler('clamp_nearest_nomip'));
          device.setFramebuffer(framebuffer);
          device.setViewport(null);
          device.setScissor(null);
        }
      }
      ctx.scene.env.sky.renderFog(ctx.camera, false, ctx.volumetricFog, ctx.localFogVolumes);
    }
  } finally {
    device.popDeviceStates();
  }
}

/** Render transmission, transparency, and OIT over the opaque result. @internal */
export function renderTransparentScenePass(
  frame: FrameState,
  rgCtx: RGExecuteContext,
  opaqueChainOutput: Nullable<RGHandle>,
  sceneColorFramebufferHandle?: RGHandle
): void {
  const { ctx, renderQueue } = frame;
  const device = ctx.device;
  let framebuffer: Nullable<FrameBuffer>;
  if (opaqueChainOutput) {
    // Opaque effects redirect transparent rendering to their chain output.
    const chainTex = rgCtx.getTexture<Texture2D>(opaqueChainOutput);
    const depthTex = frame.depthFramebuffer?.getDepthAttachment() as Texture2D;
    framebuffer = rgCtx.createFramebuffer({
      width: chainTex.width,
      height: chainTex.height,
      colorAttachments: chainTex,
      depthAttachment: depthTex
    });
    // The chain output has no surface MRT attachments.
    ctx.materialFlags &= ~SURFACE_MRT_FLAGS;
  } else if (sceneColorFramebufferHandle) {
    // Continue in the light pass target when no opaque effect ran.
    framebuffer = rgCtx.getFramebuffer(sceneColorFramebufferHandle);
  } else {
    // Scene color already resides in the final framebuffer.
    framebuffer = ctx.finalFramebuffer;
  }
  device.pushDeviceStates();
  try {
    // setFramebuffer may no-op, so reset viewport and scissor explicitly.
    device.setFramebuffer(framebuffer);
    device.setViewport(null);
    device.setScissor(null);
    // Derive transmission mode instead of inheriting shared pass state.
    _scenePass.transmission = renderQueue.needSceneColor();
    _scenePass.clearColor = null;
    _scenePass.clearDepth = null;
    _scenePass.clearStencil = null;
    _scenePass.renderOpaque = false;
    _scenePass.renderTransparent = true;
    _scenePass.renderSky = false;
    try {
      _scenePass.render(ctx, null, null, renderQueue);
    } finally {
      _scenePass.renderOpaque = true;
      _scenePass.renderSky = true;
    }
  } finally {
    device.popDeviceStates();
  }
}

/** @internal */
function renderTransmissionDepthPass(frame: FrameState, rgCtx: RGExecuteContext): void {
  renderSceneDepth(frame, frame.depthFramebuffer, rgCtx);
}

/** Build and execute the Forward+ graph for one frame. @public */
export function executeForwardPlusGraph(ctx: DrawContext): void {
  const device = ctx.device;
  const graph = new RenderGraph();
  let renderQueue: RenderQueue | null = null;
  let frame: FrameState | null = null;
  let executor: RenderGraphExecutor<Texture2D> | null = null;
  let historyManager: HistoryResourceManager<Texture2D> | null = null;
  let historyFrameStarted = false;
  let motionVectorFramePrepared = false;
  let motionVectorFrameCommitted = false;

  try {
    renderQueue = _scenePass.cullScene(ctx, ctx.camera);

    // Before the options are derived, because being submerged changes them: the
    // atmosphere is not the medium the camera is looking through, so its fog is
    // suppressed for the frame.
    ctx.underwater = selectUnderwaterSource(ctx);
    // Fog like the atmosphere's, so suppressed with it while submerged
    ctx.localFogVolumes = ctx.underwater
      ? null
      : prepareLocalFogVolumes(ctx, ctx.sunLight ?? renderQueue.primaryDirectionalLight);

    const options = deriveForwardPlusOptions(ctx.scene, ctx.camera, device.type, renderQueue);
    // The local fog volumes are composited with the height fog, with or without it
    options.fogPresents ||= !!ctx.localFogVolumes;
    options.ssgi &&= supportsSSGIRenderTargets(ctx);
    // Atmospheric fog describes a column of air, which is not what a submerged
    // camera is looking through. The Underwater module owns the medium instead.
    // Clearing the flag here also stops SkyPass reserving a fog-free snapshot
    // for a frame that composites no fog.
    options.fogPresents &&= !ctx.underwater;
    ctx.SSS = options.sss;

    historyManager = ctx.camera.getHistoryResourceManager();
    if (!historyManager) {
      historyManager = new HistoryResourceManager<Texture2D>(_devicePoolAllocator);
      ctx.camera.setHistoryResourceManager(historyManager);
    }
    if (!options.ssgi) {
      historyManager.invalidate(RGHistoryResources.SSGI_SCENE_COLOR);
      historyManager.invalidate(RGHistoryResources.SSGI_IRRADIANCE);
      historyManager.invalidate(RGHistoryResources.SSGI_SURFACE);
      historyManager.invalidate(RGHistoryResources.SSGI_MOMENTS);
    }
    historyManager.beginFrame();
    historyFrameStarted = true;

    const buildResult = buildForwardPlusGraphInternal(graph, ctx, renderQueue, options);
    frame = buildResult.frame;

    if (options.motionVectors) {
      ctx.camera.prepareMotionVectorFrame(
        ctx.camera.TAA,
        ctx.renderWidth,
        ctx.renderHeight,
        (ctx.outputWidth * ctx.outputHeight) / (ctx.renderWidth * ctx.renderHeight)
      );
      motionVectorFramePrepared = true;
    } else {
      ctx.camera.clearMotionVectorFrame();
    }

    const compiled = graph.compile([buildResult.backbuffer]);

    executor = new RenderGraphExecutor(_devicePoolAllocator, ctx.renderWidth, ctx.renderHeight, {
      textureAffinityCache: getTextureAffinityCache(ctx.camera, device)
    });

    if (ctx.finalFramebuffer) {
      const backbufferTex = ctx.finalFramebuffer.getColorAttachments()[0] as Texture2D;
      executor.setImportedTexture(buildResult.backbuffer, backbufferTex);
    }
    if (buildResult.externalDepthImport) {
      executor.setImportedTexture(
        buildResult.externalDepthImport.handle,
        buildResult.externalDepthImport.texture
      );
    }
    historyManager.bindImportedTextures(executor);

    executor.execute(compiled);
    historyManager.commitFrame();
    historyFrameStarted = false;
    if (motionVectorFramePrepared) {
      ctx.camera.commitMotionVectorFrame();
      motionVectorFrameCommitted = true;
    }
  } finally {
    if (historyFrameStarted) {
      historyManager?.discardFrame();
    }
    if (frame) {
      cleanupFrame(frame);
    } else {
      renderQueue?.dispose();
    }
    executor?.reset();
    if (motionVectorFramePrepared && !motionVectorFrameCommitted) {
      ctx.camera.clearMotionVectorFrame();
    }
  }
}
