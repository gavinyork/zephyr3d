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
import type { FogSkyLightMode } from './fog_shaders';
import {
  declareFogSkyLight,
  FOG_SKY_LINEAR,
  FOG_SKY_SH,
  FOG_SKY_WINDOW,
  fogCellPosition,
  fogDepthFromSlice,
  fogPhaseHG,
  fogSkyLighting,
  getFogGridStruct
} from './fog_shaders';
import type { VolumetricFogResult } from './fog_sampling';
import { VOLUMETRIC_FOG_DEBUG_MODES } from './fog_sampling';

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
 * - light scattering: the medium at each froxel and the light it scatters towards the eye;
 * - final integration: the in-scattering and transmittance from the start of the fog to each froxel.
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

/** What a view keeps from frame to frame. */
interface FogViewState {
  layout: FogGridLayout;
  conservativeDepth: Texture2D;
  scattering: Texture3D;
  integrated: Texture3D;
  /** WebGL2: the conservative depth, a slice of the scattering, and each group of integrated slices */
  conservativeFramebuffer: Nullable<FrameBuffer>;
  scatteringFramebuffer: Nullable<FrameBuffer>;
  integrationFramebuffers: FrameBuffer[];
  result: VolumetricFogResult;
  lastFrame: number;
}

/**
 * Renders the volumetric fog of a view, see the comments at the top of this file.
 * @internal
 */
export class VolumetricFogRenderer {
  private static readonly _states = new Map<Camera, FogViewState>();
  private static _conservativeDepthProgram: Nullable<GPUProgram> = null;
  private static readonly _scatteringPrograms: Partial<Record<FogSkyLightMode, GPUProgram>> = {};
  private static _integrationProgram: Nullable<GPUProgram> = null;
  private static readonly _bindGroups = new Map<GPUProgram, BindGroup>();
  private static _unsupportedWarned = false;
  private static readonly _sizeTmp = new Vector4();
  private static readonly _gridTmp = {
    size: new Vector4(),
    zParams: new Vector4(),
    eye: new Vector4(),
    nearFar: new Vector4(),
    invVP: new Matrix4x4()
  };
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
    state.lastFrame = frame;
    const layout = state.layout;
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
    RenderGraphExecutor.profileScope('VolumetricFog', () => {
      device.pushDeviceStates();
      try {
        this.renderConservativeDepth(device, state, hiZ, ctx.renderWidth, ctx.renderHeight);
        this.renderScattering(ctx, state, light);
        this.renderIntegration(device, state);
      } finally {
        device.popDeviceStates();
      }
    });
    return result;
  }
  /** The farthest depth of the scene over the footprint of each froxel column, see GetMinDepthFromHZB. */
  private static renderConservativeDepth(
    device: AbstractDevice,
    state: FogViewState,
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
      bindGroup.setTexture('dst', state.conservativeDepth);
      device.setProgram(program);
      device.setBindGroup(0, bindGroup);
      device.compute(
        Math.ceil(state.layout.sizeX / COLUMN_GROUP),
        Math.ceil(state.layout.sizeY / COLUMN_GROUP),
        1
      );
    } else {
      drawTexelPass(program, bindGroup, state.conservativeFramebuffer!);
    }
  }
  /** The medium and the light it scatters at each froxel. */
  private static renderScattering(ctx: DrawContext, state: FogViewState, light: Nullable<DirectionalLight>) {
    const device = ctx.device;
    const sky = ctx.scene.env.sky;
    const envLight = ctx.scene.env.light;
    const ibl = envLight.type === 'ibl' && envLight.envLight instanceof EnvShIBL ? envLight.envLight : null;
    const mode: FogSkyLightMode = ibl?.irradianceSHFB
      ? 'shTexture'
      : ibl?.irradianceSH
        ? 'shBuffer'
        : 'uniform';
    const program = (this._scatteringPrograms[mode] ??= this.createScatteringProgram(mode));
    const bindGroup = this.getBindGroup(device, program);
    const preExposure = ctx.scene.lightingMode === 'physical' ? ctx.camera.preExposure : 1;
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
    const scattering = light ? Math.max(light.volumetricScatteringIntensity, 0) : 0;
    if (light && light.emitsLight && scattering > 0) {
      const dir = light.directionAndCutoff;
      const c = light.diffuseAndIntensity;
      const k = c.w * preExposure * scattering;
      bindGroup.setValue('sunDir', new Vector4(-dir.x, -dir.y, -dir.z, 1));
      bindGroup.setValue('sunColor', new Vector4(c.x * k, c.y * k, c.z * k, 0));
    } else {
      bindGroup.setValue('sunDir', new Vector4(0, 1, 0, 0));
      bindGroup.setValue('sunColor', new Vector4(0, 0, 0, 0));
    }
    if (mode === 'uniform') {
      this.setSkyLinear(bindGroup, envLight.type === 'none' ? null : envLight.envLight, skyScale);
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
    bindGroup.setTexture('conservativeDepth', state.conservativeDepth, fetchSampler('clamp_nearest_nomip'));
    const layout = state.layout;
    if (texelPassesUseCompute()) {
      bindGroup.setTexture('dst', state.scattering);
      device.setProgram(program);
      device.setBindGroup(0, bindGroup);
      device.compute(
        Math.ceil(layout.sizeX / SCATTERING_GROUP),
        Math.ceil(layout.sizeY / SCATTERING_GROUP),
        Math.ceil(layout.sizeZ / SCATTERING_GROUP)
      );
    } else {
      const fb = state.scatteringFramebuffer!;
      for (let z = 0; z < layout.sizeZ; z++) {
        fb.setColorAttachmentLayer(0, z);
        bindGroup.setValue('zLayer', z);
        drawTexelPass(program, bindGroup, fb);
      }
    }
  }
  /**
   * The constant and linear terms of the irradiance of an ambient light, which has no spherical
   * harmonics: (constant, factor of x, of y, of z), scaled by `scale`.
   */
  private static setSkyLinear(bindGroup: BindGroup, envLight: Nullable<EnvironmentLighting>, scale: number) {
    const k = this._skyLinear;
    k.fill(0);
    if (envLight instanceof EnvConstantAmbient) {
      const c = envLight.ambientColor;
      k.set([c.x * scale, c.y * scale, c.z * scale], 0);
    } else if (envLight instanceof EnvHemisphericAmbient) {
      // mix(down, up, y * 0.5 + 0.5) = (up + down) / 2 + (up - down) / 2 * y
      const up = envLight.ambientUp;
      const down = envLight.ambientDown;
      const s = scale * 0.5;
      k.set([(up.x + down.x) * s, (up.y + down.y) * s, (up.z + down.z) * s], 0);
      k.set([(up.x - down.x) * s, (up.y - down.y) * s, (up.z - down.z) * s], 8);
    }
    bindGroup.setValue(FOG_SKY_LINEAR, k);
  }
  /** The in-scattering and transmittance from the start of the fog to the center of each froxel. */
  private static renderIntegration(device: AbstractDevice, state: FogViewState) {
    const program = (this._integrationProgram ??= this.createIntegrationProgram(device));
    const bindGroup = this.getBindGroup(device, program);
    bindGroup.setValue('grid', this._gridTmp);
    bindGroup.setTexture('scattering', state.scattering, fetchSampler('clamp_nearest_nomip'));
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
      state.scattering.width === layout.sizeX &&
      state.scattering.height === layout.sizeY &&
      state.scattering.depth === layout.sizeZ &&
      !state.scattering.disposed &&
      !state.integrated.disposed &&
      !state.conservativeDepth.disposed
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
    const scattering = createVolume('VolumetricFogScattering');
    const integrated = createVolume('VolumetricFogIntegrated');
    const conservativeDepth = device.createTexture2D(
      compute ? 'r32f' : getHiZFormat(false),
      layout.sizeX,
      layout.sizeY,
      { writable: compute, mipmapping: false }
    )!;
    conservativeDepth.name = 'VolumetricFogConservativeDepth';
    let conservativeFramebuffer: Nullable<FrameBuffer> = null;
    let scatteringFramebuffer: Nullable<FrameBuffer> = null;
    const integrationFramebuffers: FrameBuffer[] = [];
    if (!compute) {
      conservativeFramebuffer = device.createFrameBuffer([conservativeDepth], null);
      conservativeFramebuffer.setColorAttachmentGenerateMipmaps(0, false);
      scatteringFramebuffer = device.createFrameBuffer([scattering], null);
      scatteringFramebuffer.setColorAttachmentGenerateMipmaps(0, false);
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
      conservativeFramebuffer,
      scatteringFramebuffer,
      integrationFramebuffers,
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
    state.conservativeFramebuffer?.dispose();
    state.scatteringFramebuffer?.dispose();
    state.integrationFramebuffers.forEach((fb) => fb.dispose());
    state.conservativeDepth.dispose();
    state.scattering.dispose();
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
  private static createScatteringProgram(mode: FogSkyLightMode) {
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
        declareFogSkyLight(this, mode);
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
            this.$l.worldPos = fogCellPosition(this, this.grid, this.cell, pb.vec3(0.5)).xyz;
            this.$l.V = pb.normalize(pb.sub(this.worldPos, this.grid.eye.xyz));
            this.$l.density = pb.mul(
              this.medium.x,
              pb.exp2(pb.neg(pb.max(-127, pb.mul(this.medium.y, pb.sub(this.worldPos.y, this.medium.z)))))
            );
            this.$l.extinction = pb.max(pb.mul(this.density, this.medium.w), 0);
            this.$l.scattering = pb.mul(this.albedo.rgb, this.extinction);
            this.$l.g = this.albedo.w;
            this.$l.lighting = pb.mul(
              fogSkyLighting(this, mode, pb.mul(this.V, pb.neg(this.g))),
              this.emissive.w
            );
            this.$if(pb.greaterThan(this.sunDir.w, 0), function () {
              this.lighting = pb.add(
                this.lighting,
                pb.mul(this.sunColor.rgb, fogPhaseHG(this, this.g, pb.dot(this.sunDir.xyz, pb.neg(this.V))))
              );
            });
            this.$l.value = pb.vec4(
              pb.add(pb.mul(this.lighting, this.scattering), this.emissive.rgb),
              this.extinction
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
