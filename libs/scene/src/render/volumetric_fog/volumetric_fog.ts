import type { Nullable } from '@zephyr3d/base';
import { DEPTH_NEAREST, Matrix4x4, Vector4 } from '@zephyr3d/base';
import type {
  AbstractDevice,
  BindGroup,
  FrameBuffer,
  GPUProgram,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  ProgramBuilder,
  Texture2D,
  Texture3D
} from '@zephyr3d/device';
import type { Camera } from '../../camera/camera';
import type { DirectionalLight } from '../../scene/light';
import type { ShadowMapParams } from '../../shadow/shadowmapper';
import type { DrawContext } from '../drawable';
import { ShaderHelper } from '../../material/shader/helper';
import type { EnvironmentLighting } from '../envlight';
import { EnvConstantAmbient, EnvHemisphericAmbient, EnvShIBL } from '../envlight';
import { PHYSICAL_BAKE_EXPOSURE } from '../../utility/physical';
import { fetchSampler } from '../../utility/misc';
import { getHiZFormat } from '../hzb';
import { RenderGraphExecutor } from '../rendergraph/executor';
import {
  buildFullscreenProgram,
  buildTexelProgram,
  drawTexelPass,
  texelPassesUseCompute
} from '../texel_pass';
import type { FogGridLayout, VolumetricFogQuality } from './fog_grid';
import { computeFogGridLayout } from './fog_grid';
import { fogCellPosition, fogDepthFromSlice, fogSliceFromDepth, getFogGridStruct } from './fog_shaders';
import type { FogSkyLightMode } from './fog_sky';
import {
  declareFogSkyLight,
  FOG_SKY_LINEAR,
  FOG_SKY_SH,
  FOG_SKY_WINDOW,
  fogPhaseHG,
  fogSkyLighting
} from './fog_sky';
import type { VolumetricFogResult } from './fog_sampling';
import { VOLUMETRIC_FOG_DEBUG_MODES, VOLUMETRIC_FOG_SAMPLER } from './fog_sampling';
import { declareFogShadow, FogShadowUniforms, fogShadow, getFogShadowKey } from './fog_shadow';
import type { FogLocalLights } from './fog_lights';
import {
  declareFogLocalLights,
  fogLocalLighting,
  getFogLocalLights,
  getFogLocalLightsKey,
  setFogLocalLights
} from './fog_lights';
import { declareFogProbes, fogProbeLighting, getFogProbeVolume, setFogProbes } from './fog_gi';
import {
  applyLocalFogVolumesToMedium,
  declareLocalFogVolumeTiles,
  declareLocalFogVolumeUniforms,
  localFogVolumesClear,
  localFogVolumeTileMask,
  setLocalFogVolumeTiles,
  setLocalFogVolumeUniforms
} from '../local_fog_volume/lfv_shaders';

/*
 * Froxel volumetric fog: the height fog medium and the light it scatters evaluated in a grid of
 * froxels over the view frustum, then integrated front to back along each froxel column, after
 * Wronski 2014, "Volumetric Fog: Unified compute shader based solution to atmospheric scattering"
 * (SIGGRAPH Advances), with the energy conserving integration of Hillaire 2015, "Physically Based
 * and Unified Volumetric Rendering in Frostbite" (SIGGRAPH Advances).
 *
 * Three passes a frame:
 * - conservative depth: the farthest scene depth over each froxel column's footprint, from the
 *   Hi-Z pyramid, so the froxels behind everything are skipped;
 * - light scattering: the medium at each froxel and the light it scatters towards the eye, from the
 *   directional light, the sky light, and the point, spot and rect lights of the light cluster the
 *   point lies in;
 * - final integration: the in-scattering and transmittance from the start of the fog to each froxel.
 *
 * The light scattering is sampled at a point of the froxel that moves from frame to frame along a
 * Halton sequence, and blended with what the froxel scattered the frames before, found by
 * reprojecting it into the last frame's grid, as an exponential moving average; a froxel with no
 * history takes several of the points at once instead.
 *
 * WebGPU runs them as compute programs. WebGL2 draws the first as a full-screen pass, the second
 * one slice at a time, and the third into a group of slices at a time through multiple render
 * targets, every fragment walking its column from the first slice.
 */

/** Threads of a light scattering workgroup along each axis. */
const SCATTERING_GROUP = 4;
/** Threads of a conservative depth or integration workgroup along x and y. */
const COLUMN_GROUP = 8;
/** Halves the density of the height fog, which the analytic fog reads differently. */
const MATCH_HEIGHT_FOG_FACTOR = 0.5;
/**
 * Emissive is not weighted by the density, so the colors artists set, per meter of fog, are
 * scaled down to keep them out of tiny numbers.
 */
const EMISSIVE_UNIT_SCALE = 0.01;
/** Largest value a half float stores, which the volumes are kept below. */
const HALF_FLOAT_MAX = 65504;
/** Weight of the history in the blend of each frame's light scattering. */
const HISTORY_WEIGHT = 0.9;
/** Points of a froxel the light scattering takes when the froxel has no history. */
const HISTORY_MISS_SAMPLES = 4;
/**
 * The fraction of a slice in front of the scene depth a point is moved to, when a slice or less
 * behind it, so the light reaching a surface does not leak through it into the fog in front.
 */
const DEPTH_CONSTRAINT_OFFSET = 0.5;
/** Slices behind the scene depth a point can be beyond and still be moved in front of it. */
const DEPTH_CONSTRAINT_THRESHOLD = 1;

/** What a view keeps from frame to frame. */
interface FogViewState {
  layout: FogGridLayout;
  /**
   * The conservative depth and light scattering, two of each: the ones of the last frame, at
   * `history`, which the frame reprojects and blends with, and the ones it writes
   */
  conservativeDepth: [Texture2D, Texture2D];
  scattering: [Texture3D, Texture3D];
  integrated: Texture3D;
  /**
   * WebGL2: each conservative depth, a slice of each light scattering, and each group of
   * integrated slices
   */
  conservativeFramebuffers: FrameBuffer[];
  scatteringFramebuffers: FrameBuffer[];
  integrationFramebuffers: FrameBuffer[];
  /** Which of the two conservative depths and light scatterings the last frame wrote */
  history: number;
  /** Whether there is a last frame, and what it was made with */
  hasHistory: boolean;
  prevViewProjection: Matrix4x4;
  prevNearFar: Vector4;
  prevZParams: Vector4;
  prevPreExposure: number;
  prevCameraCuts: number;
  result: VolumetricFogResult;
  lastFrame: number;
}

/** Whether the fog takes in the local fog volumes, and goes through those of the froxel's tile or all of them. */
type LocalFogMode = 'none' | 'tiled' | 'all';

/** Whether float `x` is neither negative, infinite nor NaN, from its bits. */
function isPositiveFinite(pb: ProgramBuilder, x: PBShaderExp) {
  return pb.lessThan(pb.floatBitsToUint(x), pb.uint(0x7f800000));
}

/** The radical inverse of `index` in `base`, the Halton sequence. */
function halton(index: number, base: number) {
  let result = 0;
  let f = 1;
  while (index > 0) {
    f /= base;
    result += f * (index % base);
    index = Math.floor(index / base);
  }
  return result;
}

/**
 * Renders the volumetric fog of a view, see the comments at the top of this file.
 * @internal
 */
export class VolumetricFogRenderer {
  private static readonly _states = new Map<Camera, FogViewState>();
  private static _conservativeDepthProgram: Nullable<GPUProgram> = null;
  private static readonly _scatteringPrograms = new Map<string, GPUProgram>();
  private static _integrationProgram: Nullable<GPUProgram> = null;
  private static readonly _bindGroups = new Map<GPUProgram, BindGroup>();
  private static readonly _shadowUniforms = new FogShadowUniforms();
  private static _unsupportedWarned = false;
  private static readonly _sizeTmp = new Vector4();
  private static readonly _gridTmp = {
    size: new Vector4(),
    zParams: new Vector4(),
    eye: new Vector4(),
    nearFar: new Vector4(),
    invVP: new Matrix4x4()
  };
  /** (history weight, history pre-exposure correction, whether to paint misses red, 0) */
  private static readonly _temporalTmp = new Vector4();
  /** (render width, render height, near and far plane of the history) */
  private static readonly _depthParamsTmp = new Vector4();
  /** vec4[4], the point of a froxel each of the last four frames took */
  private static readonly _jitter = new Float32Array(16);
  /** vec4[4] (constant, factor of x, of y, of z), see setSkyLinear */
  private static readonly _skyLinear = new Float32Array(16);
  /**
   * Whether the device can render the fog: its volumes are half float, rendered to a slice at a
   * time on WebGL2.
   */
  static isSupported(device: AbstractDevice) {
    if (device.type === 'webgpu') {
      return true;
    }
    const supported = device.getDeviceCaps().textureCaps.supportHalfFloatColorBuffer;
    if (!supported && !this._unsupportedWarned) {
      this._unsupportedWarned = true;
      console.warn(
        'Volumetric fog needs half float render targets, which this device lacks, drawing the height fog without it'
      );
    }
    return supported;
  }
  /**
   * Whether the frame of `ctx` renders the volumetric fog: the scene's height fog asks for it, the
   * camera is a perspective one and the device can.
   */
  static isActive(ctx: DrawContext) {
    const sky = ctx.scene.env?.sky;
    return (
      !!sky &&
      sky.volumetricFog &&
      sky.fogType === 'height_fog' &&
      !!ctx.camera?.isPerspective() &&
      !ctx.underwater &&
      this.isSupported(ctx.device)
    );
  }
  /** Releases what every view keeps. */
  static releaseAll() {
    for (const state of this._states.values()) {
      this.disposeState(state);
    }
    this._states.clear();
  }
  /**
   * Renders the fog of the view of `ctx`.
   * @param hiZ - The farthest depth pyramid of the depth prepass
   * @param light - The directional light that lights the fog
   * @returns What the passes compositing the fog read
   */
  static render(
    ctx: DrawContext,
    hiZ: Texture2D,
    light: Nullable<DirectionalLight>
  ): Nullable<VolumetricFogResult> {
    const device = ctx.device;
    const camera = ctx.camera;
    const sky = ctx.scene.env.sky;
    const frame = device.frameInfo.frameCounter;
    this.releaseStale(frame);
    const near = camera.getNearPlane();
    const start = Math.max(sky.volumetricFogStartDistance, 0);
    const end = Math.max(start + sky.volumetricFogViewDistance, 0);
    const state = this.getState(ctx, sky.volumetricFogQuality, Math.max(near, start), end);
    const layout = state.layout;
    const preExposure = ctx.scene.lightingMode === 'physical' ? camera.preExposure : 1;
    // The last frame's grid lines up with this one's only if the slices are the same and nothing
    // came between them
    const historyValid =
      state.hasHistory &&
      frame - state.lastFrame <= 1 &&
      state.prevCameraCuts === sky.cameraCutCount &&
      state.prevPreExposure > 0 &&
      state.prevZParams.equalsTo(layout.zParams, 0);
    state.lastFrame = frame;
    const result = state.result;
    const debugMode = Math.max(VOLUMETRIC_FOG_DEBUG_MODES.indexOf(sky.volumetricFogDebug), 0);
    result.uniforms.set(layout.zParams);
    result.uniforms.set([start, end, debugMode, 0], 4);
    const grid = this._gridTmp;
    grid.size.setXYZW(layout.sizeX, layout.sizeY, layout.sizeZ, 0);
    grid.zParams.set(layout.zParams);
    const eye = camera.getWorldPosition();
    grid.eye.setXYZW(eye.x, eye.y, eye.z, 0);
    const nearFadeIn = sky.volumetricFogNearFadeInDistance;
    grid.nearFar.setXYZW(near, camera.getFarPlane(), nearFadeIn > 0 ? 1 / nearFadeIn : 1e8, 0);
    // The fog is evaluated without the TAA jitter and stays put while it moves the scene about
    grid.invVP.set(camera.invViewProjectionMatrix);
    this._temporalTmp.setXYZW(
      historyValid ? HISTORY_WEIGHT : 0,
      historyValid ? preExposure / state.prevPreExposure : 1,
      sky.volumetricFogDebug === 'history' ? 1 : 0,
      0
    );
    // The point of the froxel this frame takes, and the ones of the frames before, for a froxel
    // taking several
    for (let i = 0; i < HISTORY_MISS_SAMPLES; i++) {
      const index = (frame - i) & 1023;
      this._jitter.set([halton(index, 2), halton(index, 3), halton(index, 5), 0], i * 4);
    }
    const write = state.history ^ 1;
    RenderGraphExecutor.profileScope('VolumetricFog', () => {
      device.pushDeviceStates();
      try {
        this.renderConservativeDepth(device, state, write, hiZ, ctx.renderWidth, ctx.renderHeight);
        this.renderScattering(ctx, state, write, hiZ, light);
        this.renderIntegration(device, state, write);
      } finally {
        device.popDeviceStates();
      }
    });
    state.history = write;
    state.hasHistory = true;
    state.prevViewProjection.set(camera.viewProjectionMatrix);
    state.prevNearFar.setXYZW(near, camera.getFarPlane(), 0, 0);
    state.prevZParams.set(layout.zParams);
    state.prevPreExposure = preExposure;
    state.prevCameraCuts = sky.cameraCutCount;
    return result;
  }
  /** The farthest depth of the scene over the footprint of each froxel column, see GetMinDepthFromHZB. */
  private static renderConservativeDepth(
    device: AbstractDevice,
    state: FogViewState,
    write: number,
    hiZ: Texture2D,
    width: number,
    height: number
  ) {
    const program = (this._conservativeDepthProgram ??= this.createConservativeDepthProgram());
    const bindGroup = this.getBindGroup(device, program);
    bindGroup.setValue('size', this._sizeTmp.setXYZW(state.layout.sizeX, state.layout.sizeY, width, height));
    bindGroup.setValue('maxLevel', hiZ.mipLevelCount - 1);
    bindGroup.setTexture('hiZ', hiZ, fetchSampler('clamp_nearest_nomip'));
    if (texelPassesUseCompute()) {
      bindGroup.setTexture('dst', state.conservativeDepth[write]);
      device.setProgram(program);
      device.setBindGroup(0, bindGroup);
      device.compute(
        Math.ceil(state.layout.sizeX / COLUMN_GROUP),
        Math.ceil(state.layout.sizeY / COLUMN_GROUP),
        1
      );
    } else {
      drawTexelPass(program, bindGroup, state.conservativeFramebuffers[write]);
    }
  }
  /** The medium and the light it scatters at each froxel, blended with the last frame's. */
  private static renderScattering(
    ctx: DrawContext,
    state: FogViewState,
    write: number,
    hiZ: Texture2D,
    light: Nullable<DirectionalLight>
  ) {
    const device = ctx.device;
    const camera = ctx.camera;
    const sky = ctx.scene.env.sky;
    const envLight = ctx.scene.env.light;
    const ibl = envLight.type === 'ibl' && envLight.envLight instanceof EnvShIBL ? envLight.envLight : null;
    const mode: FogSkyLightMode = ibl?.irradianceSHFB
      ? 'shTexture'
      : ibl?.irradianceSH
        ? 'shBuffer'
        : 'uniform';
    const scattering = light ? Math.max(light.volumetricScatteringIntensity, 0) : 0;
    const sunLight = light && light.emitsLight && scattering > 0 ? light : null;
    // The light's shadows, and the clouds' when it is the sun, reach into the fog if it casts them
    const volumetricShadow = !!sunLight?.castVolumetricShadow;
    const shadowParams = volumetricShadow ? (ctx.shadowMapInfo?.get(sunLight!) ?? null) : null;
    const shadow = shadowParams?.shadowMap && shadowParams.impl ? shadowParams : null;
    const cloudShadow =
      volumetricShadow && sunLight === ctx.sunLight && !!ctx.cloudShadowTexture && !!ctx.cloudShadowUniforms;
    const localLights = getFogLocalLights(ctx);
    const probes = getFogProbeVolume(ctx);
    // The local fog volumes of the view, culled for the tiles if they were
    const localFog = ctx.localFogVolumes ?? null;
    const localFogMode: LocalFogMode = localFog ? (localFog.tiles ? 'tiled' : 'all') : 'none';
    const key = `${mode}|${shadow ? getFogShadowKey(shadow) : ''}|${cloudShadow ? 1 : 0}|${
      localLights ? getFogLocalLightsKey(localLights) : ''
    }|${probes ? 1 : 0}|${localFogMode}`;
    let program = this._scatteringPrograms.get(key);
    if (!program) {
      program = this.createScatteringProgram(mode, shadow, cloudShadow, localLights, !!probes, localFogMode);
      this._scatteringPrograms.set(key, program);
    }
    const bindGroup = this.getBindGroup(device, program);
    const preExposure = ctx.scene.lightingMode === 'physical' ? camera.preExposure : 1;
    bindGroup.setValue('grid', this._gridTmp);
    bindGroup.setValue(
      'medium',
      new Vector4(
        sky.heightFogDensity * MATCH_HEIGHT_FOG_FACTOR,
        sky.heightFogFalloff,
        sky.heightFogStartHeight,
        Math.max(sky.volumetricFogExtinctionScale, 0)
      )
    );
    const albedo = sky.volumetricFogAlbedo;
    const g = Math.min(Math.max(sky.volumetricFogScatteringDistribution, -0.99), 0.99);
    bindGroup.setValue('albedo', new Vector4(albedo.x, albedo.y, albedo.z, g));
    // The authored colors are lifted into the pre-exposed space as the height fog's are
    const emissive = sky.volumetricFogEmissive;
    const emissiveScale = EMISSIVE_UNIT_SCALE * sky.fogLuminanceScale;
    // The sky light at the exposure of the environment lighting, see ShaderHelper.getEnvLightLuminance
    const skyScale =
      (ctx.scene.lightingMode === 'physical' ? preExposure / PHYSICAL_BAKE_EXPOSURE : 1) *
      (envLight.strength ?? 0) *
      Math.max(sky.volumetricFogSkyLightIntensity, 0);
    bindGroup.setValue(
      'emissive',
      new Vector4(
        Math.max(emissive.x, 0) * emissiveScale,
        Math.max(emissive.y, 0) * emissiveScale,
        Math.max(emissive.z, 0) * emissiveScale,
        skyScale
      )
    );
    if (sunLight) {
      const dir = sunLight.directionAndCutoff;
      const c = sunLight.diffuseAndIntensity;
      const k = c.w * preExposure * scattering;
      bindGroup.setValue('sunDir', new Vector4(-dir.x, -dir.y, -dir.z, 1));
      bindGroup.setValue('sunColor', new Vector4(c.x * k, c.y * k, c.z * k, 0));
    } else {
      bindGroup.setValue('sunDir', new Vector4(0, 1, 0, 0));
      bindGroup.setValue('sunColor', new Vector4(0, 0, 0, 0));
    }
    if (shadow) {
      this._shadowUniforms.set(bindGroup, ctx, sunLight!, shadow);
    }
    if (cloudShadow) {
      ShaderHelper.setCloudShadowUniforms(bindGroup, ctx);
    }
    if (localLights) {
      setFogLocalLights(bindGroup, ctx);
    }
    if (probes) {
      setFogProbes(bindGroup, probes);
    }
    if (localFog) {
      setLocalFogVolumeUniforms(bindGroup, localFog, false);
      if (localFogMode === 'tiled') {
        setLocalFogVolumeTiles(bindGroup, localFog);
      }
    }
    if (mode === 'uniform') {
      // Unscaled: the shader scales the sky light by skyScale in every mode
      this.setSkyLinear(bindGroup, envLight.type === 'none' ? null : envLight.envLight, 1);
    } else if (mode === 'shTexture') {
      bindGroup.setTexture(
        FOG_SKY_SH,
        ibl!.irradianceSHFB!.getColorAttachments()[0],
        fetchSampler('clamp_nearest_nomip')
      );
      bindGroup.setValue(FOG_SKY_WINDOW, ibl!.irradianceWindow);
    } else {
      bindGroup.setBuffer(FOG_SKY_SH, ibl!.irradianceSH!);
      bindGroup.setValue(FOG_SKY_WINDOW, ibl!.irradianceWindow);
    }
    const history = state.history;
    bindGroup.setTexture(
      'conservativeDepth',
      state.conservativeDepth[write],
      fetchSampler('clamp_nearest_nomip')
    );
    bindGroup.setValue('temporal', this._temporalTmp);
    bindGroup.setValue('jitter', this._jitter);
    bindGroup.setValue('prevVP', state.prevViewProjection);
    // The depth prepass draws with the TAA jitter, so a point is looked up in it the same way
    bindGroup.setValue('depthVP', ctx.motionVectors ? camera.jitteredVPMatrix : camera.viewProjectionMatrix);
    bindGroup.setValue(
      'depthParams',
      this._depthParamsTmp.setXYZW(hiZ.width, hiZ.height, state.prevNearFar.x, state.prevNearFar.y)
    );
    bindGroup.setTexture('sceneDepth', hiZ, fetchSampler('clamp_nearest_nomip'));
    bindGroup.setTexture(
      'prevConservativeDepth',
      state.conservativeDepth[history],
      fetchSampler('clamp_nearest_nomip')
    );
    bindGroup.setTexture('history', state.scattering[history]);
    const layout = state.layout;
    if (texelPassesUseCompute()) {
      bindGroup.setTexture('dst', state.scattering[write]);
      device.setProgram(program);
      device.setBindGroup(0, bindGroup);
      device.compute(
        Math.ceil(layout.sizeX / SCATTERING_GROUP),
        Math.ceil(layout.sizeY / SCATTERING_GROUP),
        Math.ceil(layout.sizeZ / SCATTERING_GROUP)
      );
    } else {
      const fb = state.scatteringFramebuffers[write];
      for (let z = 0; z < layout.sizeZ; z++) {
        fb.setColorAttachmentLayer(0, z);
        bindGroup.setValue('zLayer', z);
        drawTexelPass(program, bindGroup, fb);
      }
    }
  }
  /** The ambient light's sky light terms for the 'uniform' mode, see {@link getAmbientSkyLinear}. */
  private static setSkyLinear(bindGroup: BindGroup, envLight: Nullable<EnvironmentLighting>, scale: number) {
    bindGroup.setValue(FOG_SKY_LINEAR, getAmbientSkyLinear(envLight, scale, this._skyLinear));
  }
  /** The in-scattering and transmittance from the start of the fog to the center of each froxel. */
  private static renderIntegration(device: AbstractDevice, state: FogViewState, write: number) {
    const program = (this._integrationProgram ??= this.createIntegrationProgram(device));
    const bindGroup = this.getBindGroup(device, program);
    bindGroup.setValue('grid', this._gridTmp);
    bindGroup.setTexture('scattering', state.scattering[write], fetchSampler('clamp_nearest_nomip'));
    const layout = state.layout;
    if (texelPassesUseCompute()) {
      bindGroup.setTexture('dst', state.integrated);
      device.setProgram(program);
      device.setBindGroup(0, bindGroup);
      device.compute(Math.ceil(layout.sizeX / COLUMN_GROUP), Math.ceil(layout.sizeY / COLUMN_GROUP), 1);
    } else {
      const group = this.getIntegrationGroupSize(device);
      state.integrationFramebuffers.forEach((fb, i) => {
        bindGroup.setValue('baseSlice', i * group);
        drawTexelPass(program, bindGroup, fb);
      });
    }
  }
  /** Slices the WebGL2 integration writes at a time, one per render target. */
  private static getIntegrationGroupSize(device: AbstractDevice) {
    return device.getDeviceCaps().framebufferCaps.maxDrawBuffers >= 8 ? 8 : 4;
  }
  private static getBindGroup(device: AbstractDevice, program: GPUProgram) {
    let bindGroup = this._bindGroups.get(program);
    if (!bindGroup) {
      bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
      this._bindGroups.set(program, bindGroup);
    }
    return bindGroup;
  }
  /** The camera's state for a grid of the quality and depth range given, made anew when its size changes. */
  private static getState(ctx: DrawContext, quality: VolumetricFogQuality, near: number, far: number) {
    const device = ctx.device;
    const camera = ctx.camera;
    let state = this._states.get(camera);
    const layout = computeFogGridLayout(ctx.renderWidth, ctx.renderHeight, quality, near, far, state?.layout);
    if (
      state &&
      state.integrated.width === layout.sizeX &&
      state.integrated.height === layout.sizeY &&
      state.integrated.depth === layout.sizeZ &&
      !state.integrated.disposed &&
      state.scattering.every((tex) => !tex.disposed) &&
      state.conservativeDepth.every((tex) => !tex.disposed)
    ) {
      return state;
    }
    if (state) {
      this.disposeState(state);
    }
    const compute = texelPassesUseCompute();
    const createVolume = (name: string) => {
      const tex = device.createTexture3D('rgba16f', layout.sizeX, layout.sizeY, layout.sizeZ, {
        writable: compute,
        mipmapping: false
      })!;
      tex.name = name;
      return tex;
    };
    const createDepth = (name: string) => {
      const tex = device.createTexture2D(compute ? 'r32f' : getHiZFormat(false), layout.sizeX, layout.sizeY, {
        writable: compute,
        mipmapping: false
      })!;
      tex.name = name;
      return tex;
    };
    const scattering: [Texture3D, Texture3D] = [
      createVolume('VolumetricFogScattering0'),
      createVolume('VolumetricFogScattering1')
    ];
    const integrated = createVolume('VolumetricFogIntegrated');
    const conservativeDepth: [Texture2D, Texture2D] = [
      createDepth('VolumetricFogConservativeDepth0'),
      createDepth('VolumetricFogConservativeDepth1')
    ];
    const conservativeFramebuffers: FrameBuffer[] = [];
    const scatteringFramebuffers: FrameBuffer[] = [];
    const integrationFramebuffers: FrameBuffer[] = [];
    if (!compute) {
      for (let i = 0; i < 2; i++) {
        const depthFramebuffer = device.createFrameBuffer([conservativeDepth[i]], null);
        depthFramebuffer.setColorAttachmentGenerateMipmaps(0, false);
        conservativeFramebuffers.push(depthFramebuffer);
        const scatteringFramebuffer = device.createFrameBuffer([scattering[i]], null);
        scatteringFramebuffer.setColorAttachmentGenerateMipmaps(0, false);
        scatteringFramebuffers.push(scatteringFramebuffer);
      }
      const group = this.getIntegrationGroupSize(device);
      for (let first = 0; first < layout.sizeZ; first += group) {
        const fb = device.createFrameBuffer(
          Array.from({ length: group }, () => integrated),
          null
        );
        for (let i = 0; i < group; i++) {
          fb.setColorAttachmentLayer(i, first + i);
          fb.setColorAttachmentGenerateMipmaps(i, false);
        }
        integrationFramebuffers.push(fb);
      }
    }
    state = {
      layout,
      conservativeDepth,
      scattering,
      integrated,
      conservativeFramebuffers,
      scatteringFramebuffers,
      integrationFramebuffers,
      history: 0,
      hasHistory: false,
      prevViewProjection: new Matrix4x4(),
      prevNearFar: new Vector4(),
      prevZParams: new Vector4(),
      prevPreExposure: 0,
      prevCameraCuts: 0,
      result: { integrated, uniforms: new Float32Array(8) },
      lastFrame: 0
    };
    this._states.set(camera, state);
    return state;
  }
  /** Releases the views that are gone or have not rendered the fog for a while. */
  private static releaseStale(frame: number) {
    for (const [camera, state] of this._states) {
      if (camera.disposed || frame - state.lastFrame > 120) {
        this.disposeState(state);
        this._states.delete(camera);
      }
    }
  }
  private static disposeState(state: FogViewState) {
    state.conservativeFramebuffers.forEach((fb) => fb.dispose());
    state.scatteringFramebuffers.forEach((fb) => fb.dispose());
    state.integrationFramebuffers.forEach((fb) => fb.dispose());
    state.conservativeDepth.forEach((tex) => tex.dispose());
    state.scattering.forEach((tex) => tex.dispose());
    state.integrated.dispose();
  }
  private static createConservativeDepthProgram() {
    return buildTexelProgram({
      label: 'VolumetricFogConservativeDepth',
      workgroupSize: [COLUMN_GROUP, COLUMN_GROUP, 1],
      storage: (pb) => pb.texStorage2D.r32float().storage(0),
      declare(pb) {
        // (grid width, grid height, render width, render height)
        this.size = pb.vec4().uniform(0);
        this.maxLevel = pb.int().uniform(0);
        this.hiZ = pb.tex2D().sampleType('unfilterable-float').uniform(0);
      },
      main(pb, id, emit) {
        this.$if(
          pb.and(pb.lessThan(id.x, pb.uint(this.size.x)), pb.lessThan(id.y, pb.uint(this.size.y))),
          function () {
            // The column's footprint widened by half a froxel each side, in the pixels whose
            // centers it covers
            this.$l.renderSize = this.size.zw;
            this.$l.uvMin = pb.clamp(
              pb.div(pb.sub(pb.vec2(id.xy), pb.vec2(0.5)), this.size.xy),
              pb.vec2(0),
              pb.vec2(1)
            );
            this.$l.uvMax = pb.clamp(
              pb.div(pb.add(pb.vec2(id.xy), pb.vec2(1.5)), this.size.xy),
              pb.vec2(0),
              pb.vec2(1)
            );
            this.$l.maxPixel = pb.sub(pb.ivec2(this.renderSize), pb.ivec2(1));
            this.$l.texMin = pb.clamp(
              pb.ivec2(pb.add(pb.mul(this.uvMin, this.renderSize), pb.vec2(0.5))),
              pb.ivec2(0),
              this.maxPixel
            );
            this.$l.texMax = pb.max(
              pb.clamp(
                pb.ivec2(pb.sub(pb.mul(this.uvMax, this.renderSize), pb.vec2(0.5))),
                pb.ivec2(0),
                this.maxPixel
              ),
              this.texMin
            );
            // The finest level where the footprint spans at most four texels each way
            this.$l.level = pb.int(0);
            this.$for(pb.int('i'), 0, 16, function () {
              this.$l.stepShift = pb.uvec2(pb.uint(this.level));
              this.$l.span = pb.sub(pb.sar(this.texMax, this.stepShift), pb.sar(this.texMin, this.stepShift));
              this.$if(
                pb.and(
                  pb.lessThan(this.level, this.maxLevel),
                  pb.or(pb.greaterThan(this.span.x, 3), pb.greaterThan(this.span.y, 3))
                ),
                function () {
                  this.level = pb.add(this.level, 1);
                }
              );
            });
            this.$l.levelShift = pb.uvec2(pb.uint(this.level));
            this.$l.levelMax = pb.sub(
              pb.max(pb.sar(pb.ivec2(this.renderSize), this.levelShift), pb.ivec2(1)),
              pb.ivec2(1)
            );
            this.$l.first = pb.sar(this.texMin, this.levelShift);
            this.$l.last = pb.min(pb.sar(this.texMax, this.levelShift), this.levelMax);
            this.$l.farthest = pb.float(DEPTH_NEAREST);
            for (let y = 0; y < 4; y++) {
              for (let x = 0; x < 4; x++) {
                this.farthest = ShaderHelper.fartherDepth(
                  this,
                  this.farthest,
                  pb.textureLoad(this.hiZ, pb.min(pb.add(this.first, pb.ivec2(x, y)), this.last), this.level)
                    .r
                );
              }
            }
            emit(this, pb.uvec2(id.xy), pb.vec4(this.farthest, 0, 0, 1));
          }
        );
      }
    });
  }
  private static createScatteringProgram(
    mode: FogSkyLightMode,
    shadow: Nullable<ShadowMapParams>,
    cloudShadow: boolean,
    localLights: Nullable<FogLocalLights>,
    probes: boolean,
    localFog: LocalFogMode
  ) {
    return buildTexelProgram({
      label: `VolumetricFogScattering_${mode}`,
      workgroupSize: [SCATTERING_GROUP, SCATTERING_GROUP, SCATTERING_GROUP],
      storage: (pb) => pb.texStorage3D.rgba16float().storage(0),
      layered: true,
      declare(pb) {
        const FogGrid = getFogGridStruct(pb);
        this.grid = FogGrid().uniform(0);
        // (density, falloff, fog height, extinction scale)
        this.medium = pb.vec4().uniform(0);
        // (albedo, phase g)
        this.albedo = pb.vec4().uniform(0);
        // (pre-exposed emissive, sky light scale)
        this.emissive = pb.vec4().uniform(0);
        // (direction to the light, whether there is one) and its pre-exposed color
        this.sunDir = pb.vec4().uniform(0);
        this.sunColor = pb.vec4().uniform(0);
        this.conservativeDepth = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        // (history weight, 0 without a history; pre-exposure over the history's; 1 to paint the
        // froxels without a history red, 0)
        this.temporal = pb.vec4().uniform(0);
        // The point of a froxel each of the last frames took, this frame's first
        this.jitter = pb.vec4[HISTORY_MISS_SAMPLES]().uniform(0);
        // Unjittered view projection of the history
        this.prevVP = pb.mat4().uniform(0);
        // View projection the scene depth was drawn with
        this.depthVP = pb.mat4().uniform(0);
        // (render width, render height, near and far plane of the history)
        this.depthParams = pb.vec4().uniform(0);
        // Level 0 of the Hi-Z pyramid, the scene depth
        this.sceneDepth = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.prevConservativeDepth = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.history = pb.tex3D().uniform(0).withSampler(VOLUMETRIC_FOG_SAMPLER);
        declareFogSkyLight(this, mode);
        if (shadow) {
          declareFogShadow(this, shadow);
        }
        if (cloudShadow) {
          ShaderHelper.declareCloudShadowUniforms(pb);
        }
        if (localLights) {
          declareFogLocalLights(this);
        }
        if (probes) {
          declareFogProbes(this);
        }
        if (localFog !== 'none') {
          declareLocalFogVolumeUniforms(this, false);
          if (localFog === 'tiled') {
            declareLocalFogVolumeTiles(this);
          }
        }
        // Slice coordinate of the scene depth behind `offset`, a point of froxel `cell`
        pb.func('Z_fogSceneSlice', [pb.vec3('cell'), pb.vec3('offset')], function () {
          this.$l.p = fogCellPosition(this, this.grid, this.cell, this.offset).xyz;
          this.$l.clip = pb.mul(this.depthVP, pb.vec4(this.p, 1));
          this.$l.uv = pb.add(pb.mul(pb.div(this.clip.xy, this.clip.w), 0.5), pb.vec2(0.5));
          this.$l.maxPixel = pb.sub(pb.ivec2(this.depthParams.xy), pb.ivec2(1));
          this.$l.pixel = pb.clamp(
            pb.ivec2(pb.mul(this.uv, this.depthParams.xy)),
            pb.ivec2(0),
            this.maxPixel
          );
          this.$l.depth = ShaderHelper.nonLinearDepthToLinear(
            this,
            pb.textureLoad(this.sceneDepth, this.pixel, 0).r,
            this.grid.nearFar.xy
          );
          this.$return(fogSliceFromDepth(this, this.grid.zParams, this.depth));
        });
        // Moves `offset`, a point of froxel `cell`, in front of the scene depth where it is no more
        // than a slice behind it, so a lit surface does not leak into the fog in front of it
        pb.func('Z_fogDepthConstraint', [pb.vec3('cell'), pb.vec3('offset')], function () {
          this.$l.toDepth = pb.sub(
            pb.sub(this.Z_fogSceneSlice(this.cell, this.offset), DEPTH_CONSTRAINT_OFFSET),
            pb.add(this.cell.z, this.offset.z)
          );
          this.$l.result = this.offset;
          this.$if(
            pb.and(
              pb.lessThan(this.toDepth, 0),
              pb.lessThan(pb.neg(this.toDepth), DEPTH_CONSTRAINT_THRESHOLD)
            ),
            function () {
              this.result.z = pb.add(this.result.z, this.toDepth);
            }
          );
          this.$return(this.result);
        });
        if (localFog !== 'none') {
          // The point of froxel `cell` to clear the fog of: its center, `offset`, in front of the
          // scene. Where a surface hides the center by more, the trilinear filtering of the composite
          // still shows the froxel, half a slice behind that surface and as far aside as the centers
          // of the next froxels: then the point in front of the farthest scene depth there, on the
          // side of the walls the froxel is seen from.
          pb.func('Z_fogClearingOffset', [pb.vec3('cell'), pb.vec3('offset')], function () {
            this.$l.result = this.offset;
            this.$if(
              pb.and(
                localFogVolumesClear(this),
                pb.lessThanEqual(this.Z_fogSceneSlice(this.cell, pb.vec3(0.5)), this.cell.z)
              ),
              function () {
                this.$l.farthest = pb.sub(this.cell.z, 0.5);
                this.$for(pb.int('i'), 0, 5, function () {
                  // The center, then the corners
                  this.$l.corner = pb.vec2(0.5);
                  this.$if(pb.greaterThan(this.i, 0), function () {
                    this.corner = pb.vec2(
                      this.$choice(pb.equal(pb.compAnd(this.i, 1), 0), pb.float(-0.5), pb.float(1.5)),
                      this.$choice(pb.lessThan(this.i, 3), pb.float(-0.5), pb.float(1.5))
                    );
                  });
                  this.$l.sceneSlice = this.Z_fogSceneSlice(this.cell, pb.vec3(this.corner, 0.5));
                  this.$if(pb.greaterThan(this.sceneSlice, this.farthest), function () {
                    this.farthest = this.sceneSlice;
                    this.result = pb.vec3(
                      this.corner,
                      pb.min(pb.sub(pb.sub(this.sceneSlice, DEPTH_CONSTRAINT_OFFSET), this.cell.z), 0.5)
                    );
                  });
                });
              }
            );
            this.$return(this.result);
          });
        }
        // Moves `uv` within the last frame's grid onto the froxels the scene did not hide last
        // frame, among the four its trilinear lookup reads, for the front of a froxel at view
        // depth `prevDepth` then. (uv, 1), or (uv, 0) if the scene hid all four.
        pb.func('Z_fogFixupHistoryUV', [pb.vec2('uv'), pb.float('prevDepth')], function () {
          this.$l.size = this.grid.size.xy;
          this.$l.texel = pb.sub(pb.mul(this.uv, this.size), pb.vec2(0.5));
          this.$l.base = pb.floor(this.texel);
          this.$l.f = pb.add(pb.sub(this.texel, this.base), pb.vec2(0.5));
          this.$l.maxTexel = pb.sub(pb.ivec2(this.size), pb.ivec2(1));
          const visible = (dx: number, dy: number) =>
            pb.greaterThan(
              ShaderHelper.nonLinearDepthToLinear(
                this,
                pb.textureLoad(
                  this.prevConservativeDepth,
                  pb.clamp(pb.add(pb.ivec2(this.base), pb.ivec2(dx, dy)), pb.ivec2(0), this.maxTexel),
                  0
                ).r,
                this.depthParams.zw
              ),
              this.prevDepth
            );
          this.$l.v00 = visible(0, 0);
          this.$l.v10 = visible(1, 0);
          this.$l.v01 = visible(0, 1);
          this.$l.v11 = visible(1, 1);
          const at = (x: PBShaderExp | number, y: PBShaderExp | number) =>
            pb.vec3(pb.div(pb.add(this.base, pb.vec2(x, y)), this.size), 1);
          this.$if(pb.and(pb.and(this.v00, this.v10), pb.and(this.v01, this.v11)), function () {
            this.$return(pb.vec3(this.uv, 1));
          });
          // Both of a row or a column, then any one of them
          this.$if(pb.and(this.v00, this.v10), function () {
            this.$return(at(this.f.x, 0.5));
          });
          this.$if(pb.and(this.v01, this.v11), function () {
            this.$return(at(this.f.x, 1.5));
          });
          this.$if(pb.and(this.v00, this.v01), function () {
            this.$return(at(0.5, this.f.y));
          });
          this.$if(pb.and(this.v10, this.v11), function () {
            this.$return(at(1.5, this.f.y));
          });
          this.$if(this.v01, function () {
            this.$return(at(0.5, 1.5));
          });
          this.$if(this.v11, function () {
            this.$return(at(1.5, 1.5));
          });
          this.$if(this.v00, function () {
            this.$return(at(0.5, 0.5));
          });
          this.$if(this.v10, function () {
            this.$return(at(1.5, 0.5));
          });
          this.$return(pb.vec3(this.uv, 0));
        });
      },
      main(pb, id, emit) {
        this.$if(pb.all(pb.lessThan(id, pb.uvec3(this.grid.size.xyz))), function () {
          this.$l.cell = pb.vec3(id);
          // Behind the scene all over the froxel's footprint, its front pulled half a froxel nearer
          // for the trilinear filtering of the composite
          this.$l.sceneDepth = ShaderHelper.nonLinearDepthToLinear(
            this,
            pb.textureLoad(this.conservativeDepth, pb.ivec2(id.xy), 0).r,
            this.grid.nearFar.xy
          );
          this.$l.frontDepth = fogDepthFromSlice(
            this,
            this.grid.zParams,
            pb.max(pb.sub(this.cell.z, 0.5), 0)
          );
          this.$if(pb.lessThan(this.sceneDepth, this.frontDepth), function () {
            emit(this, id, pb.vec4(0));
          }).$else(function () {
            // Where the froxel was last frame: its center through the last frame's view, in a
            // grid of this frame's slices
            this.$l.historyAlpha = this.temporal.x;
            this.$l.historyUV = pb.vec3(0);
            this.$if(pb.greaterThan(this.historyAlpha, 0), function () {
              this.$l.prevClip = pb.mul(
                this.prevVP,
                pb.vec4(fogCellPosition(this, this.grid, this.cell, pb.vec3(0.5)).xyz, 1)
              );
              this.$l.prevFront = pb.mul(
                this.prevVP,
                pb.vec4(fogCellPosition(this, this.grid, this.cell, pb.vec3(0.5, 0.5, -0.5)).xyz, 1)
              );
              this.$l.fixup = this.Z_fogFixupHistoryUV(
                pb.add(pb.mul(pb.div(this.prevClip.xy, this.prevClip.w), 0.5), pb.vec2(0.5)),
                this.prevFront.w
              );
              this.historyUV = pb.vec3(
                this.fixup.xy,
                pb.mul(fogSliceFromDepth(this, this.grid.zParams, this.prevClip.w), this.grid.zParams.w)
              );
              this.$if(
                pb.or(
                  pb.or(pb.lessThan(this.fixup.z, 0.5), pb.lessThanEqual(this.prevClip.w, 0)),
                  pb.or(
                    pb.any(pb.lessThan(this.historyUV, pb.vec3(0))),
                    pb.any(pb.greaterThanEqual(this.historyUV, pb.vec3(1)))
                  )
                ),
                function () {
                  this.historyAlpha = pb.float(0);
                }
              );
            });
            // A froxel without a history takes the points of the last frames at once
            this.$l.numSamples = this.$choice(
              pb.lessThan(this.historyAlpha, 0.001),
              pb.int(HISTORY_MISS_SAMPLES),
              pb.int(1)
            );
            this.$l.g = this.albedo.w;
            this.$l.lighting = pb.vec3(0);
            this.$for(pb.int('i'), 0, this.numSamples, function () {
              this.$l.offset = this.Z_fogDepthConstraint(this.cell, this.jitter.at(this.i).xyz);
              this.$l.samplePos = fogCellPosition(this, this.grid, this.cell, this.offset);
              this.$l.V = pb.normalize(pb.sub(this.samplePos.xyz, this.grid.eye.xyz));
              this.$l.skyLighting = pb.mul(
                fogSkyLighting(this, mode, pb.mul(this.V, pb.neg(this.g))),
                this.emissive.w
              );
              if (probes) {
                // The global illumination's probes in place of the sky light where they cover the
                // point, unscaled by the sky light intensity: they hold the sky light as it reaches
                // the point, shadowed, besides the light the scene bounces
                this.$l.probeLighting = fogProbeLighting(
                  this,
                  this.samplePos.xyz,
                  pb.sub(this.grid.eye.xyz, this.samplePos.xyz),
                  pb.mul(this.V, pb.neg(this.g))
                );
                this.skyLighting = pb.mix(this.skyLighting, this.probeLighting.rgb, this.probeLighting.a);
              }
              this.lighting = pb.add(this.lighting, this.skyLighting);
              this.$if(pb.greaterThan(this.sunDir.w, 0), function () {
                this.$l.shadowFactor = pb.float(1);
                if (shadow) {
                  this.shadowFactor = fogShadow(this, shadow, this.samplePos.xyz, this.samplePos.w);
                }
                if (cloudShadow) {
                  this.shadowFactor = pb.mul(
                    this.shadowFactor,
                    ShaderHelper.sampleCloudShadow(this, this.samplePos.xyz)
                  );
                }
                this.lighting = pb.add(
                  this.lighting,
                  pb.mul(
                    this.sunColor.rgb,
                    this.shadowFactor,
                    fogPhaseHG(this, this.g, pb.dot(this.sunDir.xyz, pb.neg(this.V)))
                  )
                );
              });
              if (localLights) {
                this.lighting = pb.add(
                  this.lighting,
                  fogLocalLighting(this, localLights, this.cell, this.offset, this.samplePos, this.V, this.g)
                );
              }
            });
            this.lighting = pb.div(this.lighting, pb.float(this.numSamples));
            // The medium at the center of the froxel, kept in front of the scene the same way
            this.$l.mediumOffset = this.Z_fogDepthConstraint(this.cell, pb.vec3(0.5));
            this.$l.mediumPos = fogCellPosition(this, this.grid, this.cell, this.mediumOffset).xyz;
            this.$l.density = pb.mul(
              this.medium.x,
              pb.exp2(pb.neg(pb.max(-127, pb.mul(this.medium.y, pb.sub(this.mediumPos.y, this.medium.z)))))
            );
            this.$l.extinction = pb.max(pb.mul(this.density, this.medium.w), 0);
            this.$l.scattering = pb.mul(this.albedo.rgb, this.extinction);
            this.$l.totalEmissive = this.emissive.rgb;
            if (localFog !== 'none') {
              // The local fog volumes there, from the froxel's distance range along its center ray
              this.$l.localMedium = pb.vec4(this.scattering, this.extinction);
              this.$l.cellFront = pb.length(
                pb.sub(
                  fogCellPosition(this, this.grid, this.cell, pb.vec3(0.5, 0.5, 0)).xyz,
                  this.grid.eye.xyz
                )
              );
              this.$l.cellBack = pb.length(
                pb.sub(
                  fogCellPosition(this, this.grid, this.cell, pb.vec3(0.5, 0.5, 1)).xyz,
                  this.grid.eye.xyz
                )
              );
              applyLocalFogVolumesToMedium(
                this,
                this.mediumPos,
                fogCellPosition(
                  this,
                  this.grid,
                  this.cell,
                  this.Z_fogClearingOffset(this.cell, this.mediumOffset)
                ).xyz,
                this.cellFront,
                this.cellBack,
                this.localMedium,
                this.totalEmissive,
                localFog === 'tiled'
                  ? localFogVolumeTileMask(
                      this,
                      pb.div(pb.add(this.cell.xy, pb.vec2(0.5)), this.grid.size.xy)
                    )
                  : null
              );
              this.scattering = this.localMedium.rgb;
              this.extinction = this.localMedium.a;
            }
            this.$l.value = pb.vec4(
              pb.add(pb.mul(this.lighting, this.scattering), this.totalEmissive),
              this.extinction
            );
            this.$if(pb.greaterThan(this.historyAlpha, 0), function () {
              this.$l.historyValue = pb.textureSampleLevel(this.history, this.historyUV, 0);
              // To this frame's exposure; the extinction is not exposed
              this.historyValue = pb.vec4(
                pb.mul(this.historyValue.rgb, this.temporal.y),
                this.historyValue.a
              );
              this.value = pb.mix(this.value, this.historyValue, this.historyAlpha);
            }).$elseif(pb.greaterThan(this.temporal.z, 0), function () {
              // As bright as it is, so the red fades at the pace the history builds up again
              this.value = pb.vec4(
                pb.max(pb.max(this.value.r, this.value.g), this.value.b),
                0,
                0,
                this.extinction
              );
            });
            // Nothing negative, infinite or NaN gets into the history, and nothing a half float
            // does not hold
            this.value = pb.select(
              pb.vec4(0),
              this.value,
              pb.bvec4(
                isPositiveFinite(pb, this.value.x),
                isPositiveFinite(pb, this.value.y),
                isPositiveFinite(pb, this.value.z),
                isPositiveFinite(pb, this.value.w)
              )
            );
            emit(this, id, pb.min(this.value, pb.vec4(HALF_FLOAT_MAX)));
          });
        });
      }
    });
  }
  private static createIntegrationProgram(device: AbstractDevice) {
    const declare = function (this: PBGlobalScope, pb: ProgramBuilder) {
      const FogGrid = getFogGridStruct(pb);
      this.grid = FogGrid().uniform(0);
      this.scattering = pb.tex3D().sampleType('unfilterable-float').uniform(0);
      // Folds slice k of a column into the in-scattering and transmittance `acc` up to the slice
      // before it, `prev` holding the position the last step ended at and the distance walked
      pb.func(
        'integrateSlice',
        [pb.vec2('column'), pb.int('k'), pb.vec4('acc').inout(), pb.vec4('prev').inout()],
        function () {
          this.$l.s = pb.textureLoad(this.scattering, pb.ivec3(pb.ivec2(this.column), this.k), 0);
          this.$l.p = fogCellPosition(
            this,
            this.grid,
            pb.vec3(this.column, pb.float(this.k)),
            pb.vec3(0.5)
          ).xyz;
          this.$l.stepLength = pb.length(pb.sub(this.p, this.prev.xyz));
          this.$l.transmittance = pb.exp(pb.neg(pb.mul(this.s.w, this.stepLength)));
          this.$l.walked = pb.add(this.prev.w, this.stepLength);
          this.$l.fade = pb.clamp(pb.mul(this.walked, this.grid.nearFar.z), 0, 1);
          // The in-scattering over the step, with the extinction along it
          this.$l.inscattering = pb.div(
            pb.sub(this.s.rgb, pb.mul(this.s.rgb, this.transmittance)),
            pb.max(this.s.w, 1e-5)
          );
          this.acc = pb.vec4(
            pb.add(this.acc.rgb, pb.mul(this.inscattering, this.fade, this.acc.a)),
            pb.mul(this.acc.a, pb.mix(pb.float(1), this.transmittance, this.fade))
          );
          this.prev = pb.vec4(this.p, this.walked);
        }
      );
    };
    // The walk starts at the front of the first slice
    const begin = (scope: PBInsideFunctionScope, pb: ProgramBuilder, column: PBShaderExp) => {
      scope.$l.acc = pb.vec4(0, 0, 0, 1);
      scope.$l.prev = pb.vec4(
        fogCellPosition(scope, scope.grid, pb.vec3(column, 0), pb.vec3(0.5, 0.5, 0)).xyz,
        0
      );
    };
    if (texelPassesUseCompute()) {
      return device.buildComputeProgram({
        label: 'VolumetricFogIntegration',
        workgroupSize: [COLUMN_GROUP, COLUMN_GROUP, 1],
        compute(pb) {
          declare.call(this, pb);
          this.dst = pb.texStorage3D.rgba16float().storage(0);
          pb.main(function () {
            this.$l.id = this.$builtins.globalInvocationId;
            this.$if(
              pb.and(
                pb.lessThan(this.id.x, pb.uint(this.grid.size.x)),
                pb.lessThan(this.id.y, pb.uint(this.grid.size.y))
              ),
              function () {
                this.$l.column = pb.vec2(this.id.xy);
                begin(this, pb, this.column);
                this.$for(pb.int('k'), 0, pb.int(this.grid.size.z), function () {
                  this.integrateSlice(this.column, this.k, this.acc, this.prev);
                  pb.textureStore(this.dst, pb.uvec3(this.id.xy, pb.uint(this.k)), this.acc);
                });
              }
            );
          });
        }
      })!;
    }
    const group = this.getIntegrationGroupSize(device);
    return buildFullscreenProgram('VolumetricFogIntegration', function (pb) {
      declare.call(this, pb);
      this.baseSlice = pb.int().uniform(0);
      for (let i = 0; i < group; i++) {
        this.$outputs[`slice${i}`] = pb.vec4();
      }
      pb.main(function () {
        this.$l.column = pb.floor(this.$builtins.fragCoord.xy);
        begin(this, pb, this.column);
        // The slices in front of the group, then the group's own
        this.$for(pb.int('k'), 0, this.baseSlice, function () {
          this.integrateSlice(this.column, this.k, this.acc, this.prev);
        });
        for (let i = 0; i < group; i++) {
          this.integrateSlice(this.column, pb.add(this.baseSlice, i), this.acc, this.prev);
          this.$outputs[`slice${i}`] = this.acc;
        }
      });
    });
  }
}

/**
 * The constant and linear terms of the irradiance of an ambient light, which has no spherical
 * harmonics, as four vectors (constant, factor of x, of y, of z) scaled by `scale`, written to `out`
 * (16 floats); all zero for any other environment light.
 * @internal
 */
export function getAmbientSkyLinear(
  envLight: Nullable<EnvironmentLighting>,
  scale: number,
  out: Float32Array<ArrayBuffer>
) {
  out.fill(0);
  if (envLight instanceof EnvConstantAmbient) {
    const c = envLight.ambientColor;
    out.set([c.x * scale, c.y * scale, c.z * scale], 0);
  } else if (envLight instanceof EnvHemisphericAmbient) {
    // mix(down, up, y * 0.5 + 0.5) = (up + down) / 2 + (up - down) / 2 * y
    const up = envLight.ambientUp;
    const down = envLight.ambientDown;
    const s = scale * 0.5;
    out.set([(up.x + down.x) * s, (up.y + down.y) * s, (up.z + down.z) * s], 0);
    out.set([(up.x - down.x) * s, (up.y - down.y) * s, (up.z - down.z) * s], 8);
  }
  return out;
}
