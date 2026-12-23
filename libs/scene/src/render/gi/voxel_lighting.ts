import type {
  BindGroup,
  GPUDataBuffer,
  GPUProgram,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  Texture3D
} from '@zephyr3d/device';
import type { Nullable } from '@zephyr3d/base';
import { Vector3, Vector4 } from '@zephyr3d/base';
import { getDevice } from '../../app/api';
import type { Scene } from '../../scene/scene';
import type { Camera } from '../../camera/camera';
import type { DirectionalLight, PunctualLight } from '../../scene/light';
import type { GlobalSDF } from '../sdf/global_sdf';
import { buildSDFProgram } from '../sdf/sdf_programs';
import { fetchSampler } from '../../utility/misc';
import { getGICacheExposure } from '../../utility/physical';
import { LIGHT_TYPE_DIRECTIONAL, LIGHT_TYPE_RECT, LIGHT_TYPE_SPOT } from '../../values';
import { defineLTCEdgeFunctions } from '../../shaders/ltc_rect';
import {
  declareDynamicSDFUniforms,
  declareGlobalSDFUniforms,
  GLOBAL_SDF_LEVELS,
  GLOBAL_SDF_PARAMS,
  sampleGlobalSDFWithVoxel
} from '../../shaders/sdf';
import { sdfConeShadow } from '../../shaders/gi';
import { declareGISunShadowUniforms, GISunShadow, sampleGISunShadow } from './gi_sun_shadow';
import { declareProbeUniforms, PROBE_FEEDBACK_AXES, sampleProbeIrradiance } from '../../shaders/probes';
import { getActiveProbeVolume } from './probe_volume';
import { wrapIVec3 } from '../../shaders/misc';
import { ShaderHelper } from '../../material/shader/helper';
import { RenderGraphExecutor } from '../rendergraph/executor';

/** Most lights the voxels are lit by, the sun aside. */
export const MAX_VOXEL_LIGHTS = 64;
/**
 * vec4s per packed light: (position, range), (direction, cutoff), (colour, intensity), extra,
 * (shadowed, 0, 0, 0).
 */
const LIGHT_VEC4S = 5;
/** Material voxels along a brick edge of the global field, whose bricks are 8³ field voxels. */
const BRICK_VOXELS = 4;
/** Threads of a lighting workgroup, a listed voxel each. */
const LIGHT_GROUP = 64;
/** The lighting's arguments before listing: (workgroups, 1, 1) to dispatch, then the voxels listed. */
const LIST_ARGS_RESET = new Uint32Array([0, 1, 1, 0]);
/**
 * Format of the second aniso texture, two faces (-y, -z): rg8unorm where the
 * device can write it from a shader (texture-formats-tier1), else rgba8unorm.
 */
function aniso1Format(): 'rg8unorm' | 'rgba8unorm' {
  return getDevice().getDeviceCaps().textureCaps.getTextureFormatInfo('rg8unorm')?.writable
    ? 'rg8unorm'
    : 'rgba8unorm';
}
/** Most local lights whose voxel lighting is shadowed, the nearest the camera first. */
export const MAX_SHADOWED_VOXEL_LIGHTS = 8;
/**
 * Cone of a local light shadow ray: a vanishing cone through {@link sdfConeShadow} makes it a hard
 * hit test with the expanded surfaces.
 */
const HARD_SHADOW_TAN = 1e-4;
/** Cone tracing steps of the sun shadow and the local light shadows. */
const SHADOW_STEPS = 24;
/** The axis faces of a voxel, in the order of the aniso textures. */
const ANISO_DIRS: [number, number, number][] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [-1, 0, 0],
  [0, -1, 0],
  [0, 0, -1]
];
/** Index of each face's direction among the probes' feedback axes. */
const FEEDBACK_AXIS = ANISO_DIRS.map((d) =>
  PROBE_FEEDBACK_AXES.findIndex((a) => a[0] === d[0] && a[1] === d[1] && a[2] === d[2])
);

/** The radiance and the face shares the voxel lighting writes, see {@link VoxelLighting}. */
function declareLightingOutputs(scope: PBGlobalScope) {
  const pb = scope.$builder;
  scope.radianceOut = pb.texStorage3D.rgba16float().storage(0);
  scope.aniso0Out = pb.texStorage3D.rgba8unorm().storage(0);
  scope.aniso1Out =
    aniso1Format() === 'rg8unorm'
      ? pb.texStorage3D.rg8unorm().storage(0)
      : pb.texStorage3D.rgba8unorm().storage(0);
}

/**
 * `value(face)` for a face index only known at run time, as a chain of selects. The per-face work
 * runs in a loop over the faces, as the six unrolled copies of the field and probe reads, all
 * inlined, made the shader too large for the instruction cache.
 */
function pickByFace(
  scope: PBInsideFunctionScope,
  face: PBShaderExp,
  value: (face: number) => PBShaderExp
): PBShaderExp {
  const pb = scope.$builder;
  let e = value(ANISO_DIRS.length - 1);
  for (let j = ANISO_DIRS.length - 2; j >= 0; j--) {
    e = scope.$choice(pb.equal(face, j), value(j), e) as PBShaderExp;
  }
  return e;
}

/**
 * Settings of the voxel lighting, on {@link SceneGI}.
 * @public
 */
export interface VoxelLightingOptions {
  /** Half angle of the sun shadow cone in degrees; wider is softer. */
  sunShadowConeAngle: number;
  /** Z slices of every clipmap level lit per frame; a level is refreshed every `resolution / slices` frames. Default 8. */
  slicesPerFrame: number;
  /**
   * Whether local lights that cast shadows also shadow the voxel lighting, up to
   * {@link MAX_SHADOWED_VOXEL_LIGHTS} of them. Default true.
   */
  localLightShadows: boolean;
  /**
   * What decides whether a voxel sees the sun. `field` cone-traces the global distance field
   * (soft, but an opening narrower than about two of the field's voxels is closed to it);
   * `shadowMap` reads a depth map of the scene rendered along the sun around the camera, which
   * lets in what the screen's shadows let in, a dome's oculus or a window's tracery, at the cost
   * of drawing the scene's shadow casters once more each frame. Beyond the map the field is used.
   * Default `field`.
   */
  sunShadowSource?: 'field' | 'shadowMap';
  /**
   * Brightens the voxel albedo the lighting reads, 1 to 4: its luminance is raised to the power
   * `1 / boost` with the hue kept, and capped below 1 so the bounces converge. Not physical; an art
   * direction control for more bounced light. Default 1 (the material colour as is).
   */
  diffuseColorBoost?: number;
}

/**
 * Lights the voxel scene: per material voxel, the sun (cone-traced field shadow, see
 * {@link sdfConeShadow}), punctual lights in range (rect lights by their one-sided
 * polygon form factor per voxel face, as surfaces shade them; shadowed by one hard field ray for
 * the nearest {@link MAX_SHADOWED_VOXEL_LIGHTS} local lights casting shadows) and sky irradiance,
 * times albedo,
 * plus emissive, into the radiance clipmap. Kept at the fixed cache exposure
 * (getGICacheExposure) so probes accumulating it don't drift with camera exposure.
 *
 * Two compute passes. The first goes over a slab of z slices of every level, rotating so that the
 * scene refreshes over a few frames, and over the bricks the field composited this frame: it
 * clears the voxels without material and lists the others. The second lights the listed voxels,
 * a thread each, dispatched by their count: most voxels are air, and lit where they lie, the few
 * with material among them ran the lighting in warps of mostly idle lanes.
 *
 * @internal
 */
export class VoxelLighting {
  private readonly _scene: Scene;
  private _radiance: Nullable<Texture3D>;
  private _aniso0: Nullable<Texture3D>;
  private _aniso1: Nullable<Texture3D>;
  private _resolution: number;
  private _levels: number;
  private _program: Nullable<GPUProgram>;
  private _programKey: string;
  private _bindGroup: Nullable<BindGroup>;
  private _listProgram: Nullable<GPUProgram>;
  private _listBindGroup: Nullable<BindGroup>;
  private _brickProgram: Nullable<GPUProgram>;
  private _brickBindGroup: Nullable<BindGroup>;
  private _brickBuffer: Nullable<GPUDataBuffer>;
  private _voxelList: Nullable<GPUDataBuffer>;
  private _listArgs: Nullable<GPUDataBuffer>;
  private readonly _lightData: Float32Array<ArrayBuffer>;
  private _zStart: number;
  private _passes: number;
  private readonly _sunDir: Vector4;
  private readonly _sunColor: Vector4;
  private readonly _params: Vector4;
  private readonly _slab: Vector4;
  private _sunShadow: Nullable<GISunShadow>;
  constructor(scene: Scene) {
    this._scene = scene;
    this._radiance = null;
    this._aniso0 = null;
    this._aniso1 = null;
    this._resolution = 0;
    this._levels = 0;
    this._program = null;
    this._programKey = '';
    this._bindGroup = null;
    this._listProgram = null;
    this._listBindGroup = null;
    this._brickProgram = null;
    this._brickBindGroup = null;
    this._brickBuffer = null;
    this._voxelList = null;
    this._listArgs = null;
    this._lightData = new Float32Array(MAX_VOXEL_LIGHTS * LIGHT_VEC4S * 4);
    this._zStart = 0;
    this._passes = 0;
    this._sunDir = new Vector4();
    this._sunColor = new Vector4();
    this._params = new Vector4();
    this._slab = new Vector4();
    this._sunShadow = null;
  }
  /** Outgoing radiance clipmap, rgba16f, laid out like the albedo. */
  get radiance() {
    if (!this._radiance) {
      throw new Error('VoxelLighting: no radiance before the first update');
    }
    return this._radiance;
  }
  /** Share of the radiance each voxel face carries, (+x, +y, +z, -x); see declareVoxelSceneUniforms. */
  get aniso0() {
    if (!this._aniso0) {
      throw new Error('VoxelLighting: no radiance before the first update');
    }
    return this._aniso0;
  }
  /** Share of the radiance each voxel face carries, (-y, -z) in rg. */
  get aniso1() {
    if (!this._aniso1) {
      throw new Error('VoxelLighting: no radiance before the first update');
    }
    return this._aniso1;
  }
  get ready() {
    return !!this._radiance;
  }
  /** Lighting passes run so far. */
  get passes() {
    return this._passes;
  }
  /**
   * Lights the next slab of every level.
   * @param albedo - The albedo clipmap, `resolution`³ per level.
   * @param emissive - The emissive clipmap.
   */
  update(
    global: GlobalSDF,
    albedo: Texture3D,
    emissive: Texture3D,
    resolution: number,
    camera: Camera,
    options: VoxelLightingOptions
  ) {
    const device = getDevice();
    const scene = this._scene;
    if (!this._radiance || this._resolution !== resolution || this._levels !== global.levels) {
      this._radiance?.dispose();
      this._aniso0?.dispose();
      this._aniso1?.dispose();
      this._resolution = resolution;
      this._levels = global.levels;
      const depth = resolution * global.levels;
      this._radiance = device.createTexture3D('rgba16f', resolution, resolution, depth, {
        mipmapping: false,
        writable: true
      })!;
      this._radiance.name = '@VoxelSceneRadiance';
      this._aniso0 = device.createTexture3D('rgba8unorm', resolution, resolution, depth, {
        mipmapping: false,
        writable: true
      })!;
      this._aniso0.name = '@VoxelSceneAniso0';
      this._aniso1 = device.createTexture3D(aniso1Format(), resolution, resolution, depth, {
        mipmapping: false,
        writable: true
      })!;
      this._aniso1.name = '@VoxelSceneAniso1';
      this._zStart = 0;
    }
    const envLight = scene.env.light.envLight;
    const physical = scene.lightingMode === 'physical';
    // Fixed cache exposure; the sky bake uses the same exposure, so it takes the strength alone
    const cacheExposure = getGICacheExposure(scene.lightingMode);
    const envStrength = scene.env.light.strength ?? 0;
    // No sky without an environment light (its stand-in carries only the probes)
    const skyIrradiance = scene.env.light.type !== 'none' && envLight.hasIrradiance();
    const probes = getActiveProbeVolume(scene);
    // The sky traces this frame's cloud shadow map later in the frame: the voxels take the last one
    const cloudShadow = scene.env.sky.lastSurfaceCloudShadow;
    const numLights = this.collectLights(camera, cacheExposure, options.localLightShadows);
    // The sun shadow map, rendered now: covers the coarsest level's window around the camera
    const sunShadowMap = options.sunShadowSource === 'shadowMap' && this._sunDir.w > 0.5;
    if (sunShadowMap) {
      if (!this._sunShadow) {
        this._sunShadow = new GISunShadow(scene);
      }
      const coarse = global.voxelSize(global.levels - 1) * global.resolution;
      const fine = global.voxelSize(0) * 2;
      // A texel per finest material voxel, up to 4096 per side
      const size = Math.min(4096, Math.max(1024, Math.ceil(coarse / fine) * 2));
      const half = coarse * 0.5;
      const dir = new Vector3(this._sunDir.x, this._sunDir.y, this._sunDir.z);
      RenderGraphExecutor.profileScope('GISunShadow', () =>
        this._sunShadow!.update(camera.getWorldPosition(), dir, half, coarse * 2, size)
      );
    } else if (this._sunShadow) {
      this._sunShadow.dispose();
      this._sunShadow = null;
    }
    const key = `${global.levels}:${scene.lightingMode}:${skyIrradiance ? envLight.getType() : 'none'}:${
      skyIrradiance ? this.envVariant() : ''
    }:probes${probes ? 1 : 0}:cs${cloudShadow ? 1 : 0}:sm${sunShadowMap ? 1 : 0}`;
    if (!this._program || this._programKey !== key) {
      this.disposePrograms();
      this._program = this.createProgram(
        global.levels,
        physical,
        skyIrradiance,
        !!probes,
        !!cloudShadow,
        sunShadowMap
      );
      this._programKey = key;
      this._bindGroup = device.createBindGroup(this._program.bindGroupLayouts[0]);
    }
    const slices = Math.max(1, Math.min(resolution, Math.floor(options.slicesPerFrame)));
    const tanHalf = Math.tan((Math.max(0.1, options.sunShadowConeAngle) * Math.PI) / 180);
    const boost = Math.max(1, Math.min(4, options.diffuseColorBoost ?? 1));
    this._params.setXYZW(numLights, envStrength, tanHalf, 1 / boost);
    this._slab.setXYZW(resolution, global.levels, slices, this._zStart);
    const levels = global.levels;
    // A listed voxel is its texel packed in an i32, x + y 2^10 + (z + level resolution) 2^20
    if (resolution > 1024 || resolution * levels > 2048) {
      throw new Error(`VoxelLighting: ${levels} levels of ${resolution}³ voxels are too many to list`);
    }
    const fresh = global.freshMaterialBricks;
    const listBytes = (resolution * resolution * slices * levels + fresh.count * BRICK_VOXELS ** 3) * 4;
    if (!this._voxelList || this._voxelList.byteLength < listBytes) {
      this._voxelList?.dispose();
      this._voxelList = device.createBuffer(listBytes, { usage: 'uniform', storage: true })!;
    }
    if (!this._listArgs) {
      this._listArgs = device.createBuffer(LIST_ARGS_RESET.byteLength, { usage: 'indirect', storage: true })!;
    }
    this._listArgs.bufferSubData(0, LIST_ARGS_RESET);
    const bindList = (bg: BindGroup) => {
      bg.setTexture('albedoTex', albedo, fetchSampler('clamp_nearest_nomip'));
      bg.setTexture('radianceOut', this._radiance!);
      bg.setTexture('aniso0Out', this._aniso0!);
      bg.setTexture('aniso1Out', this._aniso1!);
      bg.setValue('slab', this._slab);
      bg.setBuffer('voxelList', this._voxelList!);
      bg.setBuffer('listArgs', this._listArgs!);
    };
    // The slab, in blocks of BRICK_VOXELS³ voxels
    if (!this._listProgram) {
      this._listProgram = this.createListProgram(false);
      this._listBindGroup = device.createBindGroup(this._listProgram.bindGroupLayouts[0]);
    }
    bindList(this._listBindGroup!);
    device.setProgram(this._listProgram);
    device.setBindGroup(0, this._listBindGroup!);
    const blocks = Math.ceil(resolution / BRICK_VOXELS);
    device.compute(blocks, blocks, Math.ceil(slices / BRICK_VOXELS) * levels);
    // Bricks the field composited this frame hold stale radiance; list them too rather
    // than leave them for up to resolution / slices frames
    if (fresh.count > 0) {
      if (!this._brickProgram) {
        this._brickProgram = this.createListProgram(true);
        this._brickBindGroup = device.createBindGroup(this._brickProgram.bindGroupLayouts[0]);
      }
      const bytes = fresh.data.byteLength;
      if (!this._brickBuffer || this._brickBuffer.byteLength < bytes) {
        this._brickBuffer?.dispose();
        this._brickBuffer = device.createBuffer(bytes, { usage: 'uniform', storage: true })!;
      }
      this._brickBuffer.bufferSubData(0, fresh.data, 0, fresh.count * 4);
      const bg = this._brickBindGroup!;
      bindList(bg);
      bg.setBuffer('bricks', this._brickBuffer);
      device.setProgram(this._brickProgram);
      device.setBindGroup(0, bg);
      device.compute(fresh.count, 1, 1);
    }
    // The listed voxels lit
    const bg = this._bindGroup!;
    global.applyBindGroup(bg);
    bg.setTexture('albedoTex', albedo, fetchSampler('clamp_nearest_nomip'));
    bg.setTexture('emissiveTex', emissive, fetchSampler('clamp_nearest_nomip'));
    bg.setTexture('radianceOut', this._radiance!);
    bg.setTexture('aniso0Out', this._aniso0!);
    bg.setTexture('aniso1Out', this._aniso1!);
    bg.setValue('lights', this._lightData);
    bg.setValue('sunDir', this._sunDir);
    bg.setValue('sunColor', this._sunColor);
    bg.setValue('params', this._params);
    bg.setValue('slab', this._slab);
    bg.setBuffer('voxelList', this._voxelList);
    bg.setBuffer('listArgs', this._listArgs);
    if (skyIrradiance) {
      envLight.updateBindGroup(bg);
    }
    probes?.applyBindGroup(bg, true);
    if (cloudShadow) {
      ShaderHelper.bindCloudShadow(
        bg,
        cloudShadow.texture,
        cloudShadow.uniforms,
        cloudShadow.surfaceStrength
      );
    }
    if (sunShadowMap) {
      this._sunShadow!.applyBindGroup(bg);
    }
    device.setProgram(this._program);
    device.setBindGroup(0, bg);
    device.computeIndirect(this._listArgs, 0);
    this._zStart = (this._zStart + slices) % resolution;
    this._passes++;
  }
  dispose() {
    this._radiance?.dispose();
    this._radiance = null;
    this._aniso0?.dispose();
    this._aniso0 = null;
    this._aniso1?.dispose();
    this._aniso1 = null;
    this.disposePrograms();
    this._listBindGroup?.dispose();
    this._listBindGroup = null;
    this._listProgram?.dispose();
    this._listProgram = null;
    this._brickBindGroup?.dispose();
    this._brickBindGroup = null;
    this._brickProgram?.dispose();
    this._brickProgram = null;
    this._brickBuffer?.dispose();
    this._brickBuffer = null;
    this._voxelList?.dispose();
    this._voxelList = null;
    this._listArgs?.dispose();
    this._listArgs = null;
    this._sunShadow?.dispose();
    this._sunShadow = null;
  }
  /** @internal */
  private disposePrograms() {
    this._bindGroup?.dispose();
    this._bindGroup = null;
    this._program?.dispose();
    this._program = null;
    this._programKey = '';
  }
  /** What of the environment light's bindings the program depends on. @internal */
  private envVariant() {
    const envLight = this._scene.env.light.envLight as unknown as {
      irradianceSHFB?: unknown;
      irradianceSH?: unknown;
    };
    return `${envLight.irradianceSHFB ? 'fb' : envLight.irradianceSH ? 'buf' : ''}`;
  }
  /**
   * Packs the visible punctual lights: the sun apart (the marked sun light, else the
   * first attached directional), the rest nearest the camera first, up to {@link MAX_VOXEL_LIGHTS}.
   * The first {@link MAX_SHADOWED_VOXEL_LIGHTS} local lights casting shadows are flagged for a
   * shadow ray when `localShadows` is on.
   * Only the intensity carries the cache exposure, as in the clustered light buffer.
   * @internal
   */
  private collectLights(camera: Camera, exposure: number, localShadows: boolean) {
    const scene = this._scene;
    const cameraPos = camera.getWorldPosition();
    let sunLight: Nullable<DirectionalLight> = null;
    const others: { light: PunctualLight; d: number }[] = [];
    // The scene keeps its attached lights: walking the whole graph each frame costs with its size
    for (const node of scene.lights) {
      // A light giving off nothing lights no voxel; a sun that does not traces no shadows
      if (node.hidden || !node.emitsLight) {
        continue;
      }
      if (node.isDirectionLight()) {
        // The marked sun light wins; else the first directional light
        if (!sunLight || node.sunLight) {
          if (sunLight) {
            others.push({ light: sunLight, d: 0 });
          }
          sunLight = node;
        } else {
          others.push({ light: node, d: 0 });
        }
      } else {
        const p = node.positionAndRange;
        others.push({
          light: node,
          d: Math.hypot(p.x - cameraPos.x, p.y - cameraPos.y, p.z - cameraPos.z)
        });
      }
    }
    if (sunLight) {
      const dir = sunLight.directionAndCutoff;
      const c = sunLight.diffuseAndIntensity;
      // The frame's rendering dims the sky's sun light by the atmosphere only between its sky
      // update and its end, after this runs; without the same factor the voxels stay lit by the
      // full sun at sunset and after it has set
      const t = sunLight.sunLight ? scene.env.sky.sunLightTransmittance(sunLight) : Vector3.one();
      const s = c.w * exposure;
      this._sunDir.setXYZW(dir.x, dir.y, dir.z, 1);
      this._sunColor.setXYZW(c.x * t.x * s, c.y * t.y * s, c.z * t.z * s, 0);
    } else {
      this._sunDir.setXYZW(0, -1, 0, 0);
      this._sunColor.setXYZW(0, 0, 0, 0);
    }
    others.sort((a, b) => a.d - b.d);
    const count = Math.min(others.length, MAX_VOXEL_LIGHTS);
    const data = this._lightData;
    let shadowedCount = 0;
    for (let i = 0; i < count; i++) {
      const light = others[i].light;
      const o = i * LIGHT_VEC4S * 4;
      data.set(light.positionAndRange, o);
      data.set(light.directionAndCutoff, o + 4);
      const c = light.diffuseAndIntensity;
      data[o + 8] = c.x;
      data[o + 9] = c.y;
      data[o + 10] = c.z;
      data[o + 11] = c.w * exposure;
      data.set(light.extraParams, o + 12);
      // Local lights only; a directional light besides the sun stays unshadowed
      const shadowed =
        localShadows &&
        shadowedCount < MAX_SHADOWED_VOXEL_LIGHTS &&
        !light.isDirectionLight() &&
        light.castShadow;
      if (shadowed) {
        shadowedCount++;
      }
      data[o + 16] = shadowed ? 1 : 0;
      data[o + 17] = 0;
      data[o + 18] = 0;
      data[o + 19] = 0;
    }
    return count;
  }
  /**
   * The listing program: a workgroup per block of {@link BRICK_VOXELS}³ voxels of the slab, or with
   * `bricks` per listed brick. It clears the voxels without material and appends the others to
   * the list, a block's together, counting the workgroups that light them.
   * @internal
   */
  private createListProgram(bricks: boolean) {
    return buildSDFProgram({
      label: bricks ? 'VoxelListBricks' : 'VoxelList',
      workgroupSize: [BRICK_VOXELS, BRICK_VOXELS, BRICK_VOXELS],
      compute(pb) {
        this.albedoTex = pb.tex3D().sampleType('unfilterable-float').uniform(0);
        declareLightingOutputs(this);
        // (resolution, levels, slices per pass, first slice)
        this.slab = pb.vec4().uniform(0);
        if (bricks) {
          // Per brick: (first material voxel within its level, level)
          this.bricks = pb.vec4[0]().storageBufferReadonly(0);
        }
        // The material voxels to light, packed as the lighting program unpacks them
        this.voxelList = pb.int[0]().storageBuffer(0);
        // (workgroups of the lighting, 1, 1, voxels listed)
        this.listArgs = pb.atomic_uint[0]().storageBuffer(0);
        this.blockCount = pb.atomic_uint().workgroup();
        this.blockBase = pb.uint().workgroup();
        pb.main(function () {
          this.$l.res = pb.int(this.slab.x);
          this.$l.local = pb.ivec3(this.$builtins.localInvocationId);
          if (bricks) {
            this.$l.brick = this.bricks.at(this.$builtins.workGroupId.x);
            this.$l.level = pb.int(this.brick.w);
            this.$l.t = pb.add(pb.ivec3(this.brick.xyz), this.local);
            this.$l.inside = pb.bool(true);
          } else {
            // Workgroups along z: the slab's blocks of slices, level after level
            this.$l.slices = pb.int(this.slab.z);
            this.$l.zBlocks = pb.div(pb.add(this.slices, BRICK_VOXELS - 1), BRICK_VOXELS);
            this.$l.wz = pb.int(this.$builtins.workGroupId.z);
            this.$l.level = pb.div(this.wz, this.zBlocks);
            this.$l.slice = pb.add(
              pb.mul(pb.sub(this.wz, pb.mul(this.level, this.zBlocks)), BRICK_VOXELS),
              this.local.z
            );
            this.$l.t = pb.ivec3(
              pb.int(this.$builtins.globalInvocationId.x),
              pb.int(this.$builtins.globalInvocationId.y),
              pb.mod(pb.add(pb.int(this.slab.w), this.slice), this.res)
            );
            this.$l.inside = pb.and(
              pb.lessThan(this.slice, this.slices),
              pb.and(pb.lessThan(this.t.x, this.res), pb.lessThan(this.t.y, this.res))
            );
          }
          this.$l.tz = pb.add(this.t.z, pb.mul(this.level, this.res));
          this.$l.texel = pb.ivec3(this.t.x, this.t.y, this.tz);
          this.$l.listed = pb.bool(false);
          this.$l.slot = pb.uint(0);
          this.$if(this.inside, function () {
            this.$if(pb.greaterThan(pb.textureLoad(this.albedoTex, this.texel, 0).a, 0), function () {
              this.listed = true;
              this.slot = pb.atomicAdd(this.blockCount, pb.uint(1));
            }).$else(function () {
              // No material, no light: cleared, as the voxel may have had some
              pb.textureStore(this.radianceOut, pb.uvec3(this.texel), pb.vec4(0, 0, 0, 1));
              pb.textureStore(this.aniso0Out, pb.uvec3(this.texel), pb.vec4(0));
              pb.textureStore(this.aniso1Out, pb.uvec3(this.texel), pb.vec4(0));
            });
          });
          // One append per block keeps its voxels together in the list, so that a warp of the
          // lighting covers a compact group of voxels
          pb.workgroupBarrier();
          this.$if(pb.equal(this.local, pb.ivec3(0)), function () {
            this.$l.count = pb.atomicLoad(this.blockCount);
            this.$if(pb.greaterThan(this.count, pb.uint(0)), function () {
              this.blockBase = pb.atomicAdd(this.listArgs.at(3), this.count);
              pb.atomicMax(
                this.listArgs.at(0),
                pb.div(pb.add(this.blockBase, this.count, pb.uint(LIGHT_GROUP - 1)), pb.uint(LIGHT_GROUP))
              );
            });
          });
          pb.workgroupBarrier();
          this.$if(this.listed, function () {
            this.voxelList.setAt(
              pb.add(this.blockBase, this.slot),
              pb.add(this.t.x, pb.mul(this.t.y, 1 << 10), pb.mul(this.tz, 1 << 20))
            );
          });
        });
      }
    });
  }
  /**
   * The lighting program: a thread per listed voxel.
   * @internal
   */
  private createProgram(
    levels: number,
    physical: boolean,
    skyIrradiance: boolean,
    useProbes: boolean,
    cloudShadow: boolean,
    sunShadowMap: boolean
  ) {
    const scene = this._scene;
    const envLight = scene.env.light.envLight;
    return buildSDFProgram({
      label: 'VoxelLighting',
      workgroupSize: [LIGHT_GROUP, 1, 1],
      compute(pb) {
        declareGlobalSDFUniforms(this, 0, levels);
        // Bound by the field alongside the global uniforms, unused here
        declareDynamicSDFUniforms(this, 0);
        this.albedoTex = pb.tex3D().sampleType('unfilterable-float').uniform(0);
        this.emissiveTex = pb.tex3D().sampleType('unfilterable-float').uniform(0);
        declareLightingOutputs(this);
        this.lights = pb.vec4[MAX_VOXEL_LIGHTS * LIGHT_VEC4S]().uniform(0);
        // (direction the light travels, 1 when there is a sun)
        this.sunDir = pb.vec4().uniform(0);
        this.sunColor = pb.vec4().uniform(0);
        // (light count, environment strength, tan of the shadow cone half angle, 1 / diffuse colour boost)
        this.params = pb.vec4().uniform(0);
        // (resolution, levels, slices per pass, first slice)
        this.slab = pb.vec4().uniform(0);
        this.voxelList = pb.int[0]().storageBufferReadonly(0);
        // (workgroups, 1, 1, voxels listed)
        this.listArgs = pb.uint[0]().storageBufferReadonly(0);
        if (skyIrradiance) {
          envLight.initShaderBindings(pb);
        }
        if (useProbes) {
          declareProbeUniforms(this, 0, false, true);
        }
        if (cloudShadow) {
          ShaderHelper.declareCloudShadowUniforms(pb);
        }
        if (sunShadowMap) {
          declareGISunShadowUniforms(this, 0);
        }
        pb.func('Z_pointAttenuation', [pb.vec3('p'), pb.vec4('posRange')], function () {
          this.$l.d = pb.sub(this.p, this.posRange.xyz);
          this.$l.dist2 = pb.dot(this.d, this.d);
          this.$l.atten = pb.div(1, pb.max(this.dist2, 0.0001));
          this.$l.range2 = pb.mul(this.posRange.w, this.posRange.w);
          this.$l.f = pb.div(this.dist2, pb.max(this.range2, 0.0001));
          this.$l.f2 = pb.clamp(pb.sub(1, pb.mul(this.f, this.f)), 0, 1);
          this.$return(pb.mul(this.atten, this.f2, this.f2));
        });
        // Rect lights as the surfaces shade their diffuse part (see evaluateLTCRectLightTerms):
        // the polygon form factor clipped to the horizon (LTC with the identity matrix, Heitz et
        // al. 2016), one-sided about the light plane, with the same range window
        defineLTCEdgeFunctions(this);
        pb.func(
          'Z_rectFormFactor',
          [pb.vec3('p'), pb.vec3('N'), pb.vec3('V'), pb.vec4('posRange'), pb.vec3('ax'), pb.vec3('ay')],
          function () {
            this.$l.lightNormal = pb.neg(pb.normalize(pb.cross(this.ax, this.ay)));
            this.$l.toPoint = pb.sub(this.p, this.posRange.xyz);
            this.$if(pb.lessThanEqual(pb.dot(this.lightNormal, this.toPoint), 0), function () {
              this.$return(pb.float(0));
            });
            this.$l.falloff = pb.float(1);
            this.$if(pb.greaterThan(this.posRange.w, 0), function () {
              this.falloff = pb.sub(
                1,
                pb.smoothStep(pb.mul(this.posRange.w, 0.9), this.posRange.w, pb.length(this.toPoint))
              );
            });
            this.$l.c = this.posRange.xyz;
            this.$l.ff = this.Z_LTCEvaluateRect(
              this.N,
              this.V,
              this.p,
              pb.mat3(pb.vec3(1, 0, 0), pb.vec3(0, 1, 0), pb.vec3(0, 0, 1)),
              pb.sub(pb.sub(this.c, this.ax), this.ay),
              pb.add(pb.sub(this.c, this.ay), this.ax),
              pb.add(pb.add(this.c, this.ax), this.ay),
              pb.add(pb.sub(this.c, this.ax), this.ay)
            ).x;
            this.$return(pb.mul(this.ff, this.falloff));
          }
        );
        pb.func(
          'Z_spotAttenuation',
          [pb.vec3('p'), pb.vec4('posRange'), pb.vec4('dirCutoff'), pb.vec2('angleScaleOffset')],
          function () {
            // The point light's distance falloff in both modes, as the surfaces light them
            this.$l.falloff = this.Z_pointAttenuation(this.p, this.posRange);
            this.$l.cd = pb.dot(pb.normalize(pb.sub(this.p, this.posRange.xyz)), this.dirCutoff.xyz);
            if (physical) {
              this.$l.spot = pb.clamp(
                pb.add(pb.mul(this.cd, this.angleScaleOffset.x), this.angleScaleOffset.y),
                0,
                1
              );
              this.spot = pb.mul(this.spot, this.spot);
            } else {
              this.$l.spot = pb.smoothStep(this.dirCutoff.w, pb.mix(this.dirCutoff.w, 1, 0.5), this.cd);
            }
            this.$return(pb.mul(this.spot, this.falloff));
          }
        );
        // 1 where the light gets from where a shadow ray of the voxel starts sampling, `firstSample`,
        // back to the voxel faces open to it, else 0. The ray starts off the voxel corner toward the
        // light and skips a voxel more to clear the surface the voxel holds, some 0.75 voxel in
        // all, which steps over a wall or roof thinner than that: the faces under a sunlit roof,
        // open to the room below, took the sun of its top. From the centre of those faces, by
        // their cosines, to `firstSample`: a dip of the field along the way, a `stride` below both
        // ends, is geometry in between, as the probes test their moves (ProbeVolume). Sphere traced, a
        // `stride` at least
        pb.func(
          'Z_lightReachesFaces',
          [
            pb.vec3('p'),
            pb.vec3('L'),
            pb.vec3('firstSample'),
            pb.float('half'),
            pb.vec3('openPos'),
            pb.vec3('openNeg'),
            pb.float('stride'),
            pb.int('minLevel')
          ],
          function () {
            this.$l.wPos = pb.mul(this.openPos, pb.max(this.L, pb.vec3(0)));
            this.$l.wNeg = pb.mul(this.openNeg, pb.max(pb.neg(this.L), pb.vec3(0)));
            this.$l.wSum = pb.add(pb.dot(this.wPos, pb.vec3(1)), pb.dot(this.wNeg, pb.vec3(1)));
            // No face open to the light: it lights none
            this.$if(pb.lessThanEqual(this.wSum, 0), function () {
              this.$return(pb.float(1));
            });
            this.$l.faceCentre = pb.add(
              this.p,
              pb.mul(pb.sub(this.wPos, this.wNeg), pb.div(this.half, this.wSum))
            );
            this.$l.seg = pb.sub(this.firstSample, this.faceCentre);
            this.$l.len = pb.length(this.seg);
            this.$l.d = sampleGlobalSDFWithVoxel(this, this.faceCentre, levels, this.minLevel).x;
            this.$l.dipBelow = pb.sub(
              pb.min(this.d, sampleGlobalSDFWithVoxel(this, this.firstSample, levels, this.minLevel).x),
              this.stride
            );
            this.$l.t = pb.float(0);
            this.$for(pb.int('i'), 0, 16, function () {
              this.t = pb.add(this.t, pb.max(this.d, this.stride));
              this.$if(pb.greaterThanEqual(this.t, this.len), function () {
                this.$break();
              });
              this.d = sampleGlobalSDFWithVoxel(
                this,
                pb.add(this.faceCentre, pb.mul(this.seg, pb.div(this.t, this.len))),
                levels,
                this.minLevel
              ).x;
              this.$if(pb.lessThan(this.d, this.dipBelow), function () {
                this.$return(pb.float(0));
              });
            });
            this.$return(pb.float(1));
          }
        );
        pb.main(function () {
          this.$l.index = this.$builtins.globalInvocationId.x;
          this.$if(pb.greaterThanEqual(this.index, this.listArgs.at(3)), function () {
            this.$return();
          });
          this.$l.res = pb.int(this.slab.x);
          // The listed voxel's texel, (x, y, z + level resolution), and its address in the level
          this.$l.code = this.voxelList.at(this.index);
          this.$l.tz = pb.div(this.code, 1 << 20);
          this.$l.level = pb.div(this.tz, this.res);
          this.$l.texel = pb.ivec3(
            pb.mod(this.code, 1 << 10),
            pb.mod(pb.div(this.code, 1 << 10), 1 << 10),
            this.tz
          );
          this.$l.t = pb.ivec3(this.texel.xy, pb.sub(this.tz, pb.mul(this.level, this.res)));
          this.$l.a = pb.textureLoad(this.albedoTex, this.texel, 0);
          // World voxel of the texel: the one in the level's window with this toroidal address
          this.$l.info = pb.vec4(0);
          this.$l.fineVs = pb.float(0);
          for (let i = 0; i < levels; i++) {
            this.$if(pb.equal(this.level, i), function () {
              this.info = this[GLOBAL_SDF_LEVELS].at(i);
            });
          }
          this.$l.originC = pb.ivec3(pb.floor(pb.div(this.info.xyz, 2)));
          this.$l.resV = pb.ivec3(this.res);
          this.$l.w = pb.add(this.originC, wrapIVec3(this, pb.sub(this.t, this.originC), this.resV));
          this.$l.vs = pb.mul(this.info.w, 2);
          this.$l.p = pb.mul(pb.add(pb.vec3(this.w), pb.vec3(0.5)), this.vs);
          // Light per axis face of the voxel, so a floor thinner than the voxel is lit
          // on top and dark below. A face counts as open where the field at its centre
          // is outside the solid.
          this.$l.half = pb.mul(this.vs, 0.5);
          for (let k = 0; k < 6; k++) {
            this.$l[`open${k}`] = pb.bool(false);
            this.$l[`acc${k}`] = pb.vec3(0);
          }
          // Read from the voxel's own level on: a finer level resolves more geometry
          this.$for(pb.int('k'), 0, 6, function () {
            this.$l.isOpen = pb.greaterThan(
              sampleGlobalSDFWithVoxel(
                this,
                pb.add(
                  this.p,
                  pb.mul(
                    pickByFace(this, this.k, (j) => pb.vec3(...ANISO_DIRS[j])),
                    this.half
                  )
                ),
                levels,
                this.level
              ).x,
              0
            );
            for (let j = 0; j < 6; j++) {
              this[`open${j}`] = pb.or(this[`open${j}`], pb.and(this.isOpen, pb.equal(this.k, j)));
            }
          });
          // The open faces as masks, (+x, +y, +z) and (-x, -y, -z), and a quarter field voxel, for
          // Z_lightReachesFaces
          const mask = (scope: PBInsideFunctionScope, k: number) =>
            scope.$choice(scope[`open${k}`], pb.float(1), pb.float(0)) as PBShaderExp;
          this.$l.openPos = pb.vec3(mask(this, 0), mask(this, 1), mask(this, 2));
          this.$l.openNeg = pb.vec3(mask(this, 3), mask(this, 4), mask(this, 5));
          this.$l.reachStep = pb.mul(this.info.w, 0.25);
          this.$l.albedo = this.a.rgb;
          // Diffuse colour boost: luminance to the power 1 / boost, hue kept, held under 1 so the
          // multi-bounce feedback cannot run away
          this.$if(pb.lessThan(this.params.w, 1), function () {
            this.$l.lum = pb.dot(this.albedo, pb.vec3(0.2126390059, 0.7151686788, 0.0721923154));
            this.$l.lumBoost = pb.pow(this.lum, this.params.w);
            this.albedo = pb.min(
              pb.clamp(
                pb.mul(this.albedo, pb.div(this.lumBoost, pb.max(this.lum, 1e-8))),
                pb.vec3(0),
                pb.vec3(1)
              ),
              pb.vec3(0.99)
            );
          });
          // Sun: one shadow ray for all faces, started near the voxel corner toward the
          // light and offset along it
          this.$if(pb.greaterThan(this.sunDir.w, 0.5), function () {
            this.$l.L = pb.neg(this.sunDir.xyz);
            this.$l.ps = pb.add(this.p, pb.mul(pb.sign(this.L), this.vs, 0.48), pb.mul(this.L, this.vs, 0.4));
            const coneShadow = (scope: PBInsideFunctionScope) => {
              scope.$l.sunShadow = scope.Z_lightReachesFaces(
                scope.p,
                scope.L,
                pb.add(scope.ps, pb.mul(scope.L, scope.vs)),
                scope.half,
                scope.openPos,
                scope.openNeg,
                scope.reachStep,
                scope.level
              );
              scope.$if(pb.greaterThan(scope.sunShadow, 0), function () {
                this.sunShadow = sdfConeShadow(
                  this,
                  this.ps,
                  this.L,
                  this.params.z,
                  this.vs,
                  pb.mul(this[GLOBAL_SDF_PARAMS].x, this[GLOBAL_SDF_LEVELS].at(levels - 1).w, 0.5),
                  levels,
                  SHADOW_STEPS,
                  this.level
                );
              });
              return scope.sunShadow as PBShaderExp;
            };
            if (sunShadowMap) {
              // The depth map along the sun; a voxel is lit as far as any of its open faces is,
              // so test from its centre pushed half a voxel towards the light, the PCF spanning
              // the voxel. Outside the map, the field
              this.$l.shadow = sampleGISunShadow(
                this,
                pb.add(this.p, pb.mul(this.L, this.half)),
                this.half,
                this.half
              );
              this.$if(pb.lessThan(this.shadow, -0.5), function () {
                this.shadow = coneShadow(this);
              });
            } else {
              this.$l.shadow = coneShadow(this);
            }
            if (cloudShadow) {
              // Volumetric cloud shadow, as surfaces take it, for the sun the map was traced for
              this.$if(ShaderHelper.isCloudShadowLight(this, this.sunDir.xyz), function () {
                this.shadow = pb.mul(this.shadow, ShaderHelper.sampleCloudShadow(this, this.p));
              });
            }
            this.$if(pb.greaterThan(this.shadow, 0), function () {
              this.$l.sun = pb.mul(this.albedo, this.sunColor.rgb, this.shadow, 1 / Math.PI);
              for (let k = 0; k < 6; k++) {
                this.$if(this[`open${k}`], function () {
                  this[`acc${k}`] = pb.add(
                    this[`acc${k}`],
                    pb.mul(this.sun, pb.max(pb.dot(pb.vec3(...ANISO_DIRS[k]), this.L), 0))
                  );
                });
              }
            });
          });
          this.$l.count = pb.int(this.params.x);
          this.$for(pb.int('li'), 0, MAX_VOXEL_LIGHTS, function () {
            this.$if(pb.greaterThanEqual(this.li, this.count), function () {
              this.$break();
            });
            this.$l.base = pb.mul(this.li, LIGHT_VEC4S);
            this.$l.posRange = this.lights.at(this.base);
            this.$l.dirCutoff = this.lights.at(pb.add(this.base, 1));
            this.$l.colorIntensity = this.lights.at(pb.add(this.base, 2));
            this.$l.extra = this.lights.at(pb.add(this.base, 3));
            this.$l.shadowInfo = this.lights.at(pb.add(this.base, 4));
            this.$l.ltype = pb.int(this.extra.w);
            // This light's share of each open face, before the shadow
            for (let k = 0; k < 6; k++) {
              this.$l[`lf${k}`] = pb.vec3(0);
            }
            this.$if(pb.equal(this.ltype, LIGHT_TYPE_RECT), function () {
              // Radiance times the form factor seen by each face; (dirCutoff, extra) hold the
              // half-extent axes
              this.$l.rc = pb.mul(this.albedo, this.colorIntensity.rgb, this.colorIntensity.w);
              this.$for(pb.int('k'), 0, 6, function () {
                this.$if(
                  pickByFace(this, this.k, (j) => this[`open${j}`]),
                  function () {
                    // Any direction off the normal: the identity-matrix integral does not
                    // depend on the tangent frame
                    this.$l.ff = pb.mul(
                      this.rc,
                      this.Z_rectFormFactor(
                        this.p,
                        pickByFace(this, this.k, (j) => pb.vec3(...ANISO_DIRS[j])),
                        pickByFace(this, this.k, (j) =>
                          ANISO_DIRS[j][1] !== 0 ? pb.vec3(1, 0, 0) : pb.vec3(0, 1, 0)
                        ),
                        this.posRange,
                        this.dirCutoff.xyz,
                        this.extra.xyz
                      )
                    );
                    for (let j = 0; j < 6; j++) {
                      this[`lf${j}`] = this.$choice(pb.equal(this.k, j), this.ff, this[`lf${j}`]);
                    }
                  }
                );
              });
            }).$else(function () {
              this.$l.atten = pb.float(0);
              this.$l.Ld = pb.vec3(0, 1, 0);
              this.$if(pb.equal(this.ltype, LIGHT_TYPE_DIRECTIONAL), function () {
                this.atten = 1;
                this.Ld = pb.neg(this.dirCutoff.xyz);
              })
                .$elseif(pb.equal(this.ltype, LIGHT_TYPE_SPOT), function () {
                  this.atten = this.Z_spotAttenuation(this.p, this.posRange, this.dirCutoff, this.extra.xy);
                  this.Ld = pb.normalize(pb.sub(this.posRange.xyz, this.p));
                })
                .$else(function () {
                  this.atten = this.Z_pointAttenuation(this.p, this.posRange);
                  this.Ld = pb.normalize(pb.sub(this.posRange.xyz, this.p));
                });
              this.$l.lc = pb.mul(
                this.albedo,
                this.colorIntensity.rgb,
                pb.mul(this.colorIntensity.w, this.atten, 1 / Math.PI)
              );
              for (let k = 0; k < 6; k++) {
                this.$if(this[`open${k}`], function () {
                  this[`lf${k}`] = pb.mul(this.lc, pb.max(pb.dot(pb.vec3(...ANISO_DIRS[k]), this.Ld), 0));
                });
              }
            });
            // Local light shadow through the global field: one hard ray from the voxel to the
            // light position (a rect light's centre), stopping one field voxel short of the
            // light so geometry right next to it does not shadow it. Traced only where it
            // lights a face.
            this.$l.lightSum = pb.add(this.lf0, this.lf1, this.lf2, this.lf3, this.lf4, this.lf5);
            this.$l.lightShadow = pb.float(1);
            this.$if(
              pb.and(
                pb.greaterThan(this.shadowInfo.x, 0.5),
                pb.greaterThan(pb.max(pb.max(this.lightSum.r, this.lightSum.g), this.lightSum.b), 0)
              ),
              function () {
                this.$l.toLight = pb.sub(this.posRange.xyz, this.p);
                this.$l.SL = pb.normalize(this.toLight);
                // Started as the sun's ray: near the voxel corner toward the light
                this.$l.sps = pb.add(
                  this.p,
                  pb.mul(pb.sign(this.SL), this.vs, 0.48),
                  pb.mul(this.SL, this.vs, 0.4)
                );
                this.$l.slen = pb.sub(pb.dot(pb.sub(this.posRange.xyz, this.sps), this.SL), this.info.w);
                this.lightShadow = this.Z_lightReachesFaces(
                  this.p,
                  this.SL,
                  pb.add(this.sps, pb.mul(this.SL, pb.clamp(this.slen, 0, this.vs))),
                  this.half,
                  this.openPos,
                  this.openNeg,
                  this.reachStep,
                  this.level
                );
                this.$if(
                  pb.and(pb.greaterThan(this.slen, 0), pb.greaterThan(this.lightShadow, 0)),
                  function () {
                    this.lightShadow = sdfConeShadow(
                      this,
                      this.sps,
                      this.SL,
                      pb.float(HARD_SHADOW_TAN),
                      this.vs,
                      this.slen,
                      levels,
                      SHADOW_STEPS,
                      this.level
                    );
                  }
                );
              }
            );
            for (let k = 0; k < 6; k++) {
              this[`acc${k}`] = pb.add(this[`acc${k}`], pb.mul(this[`lf${k}`], this.lightShadow));
            }
          });
          // Ambient per open face: sky, or probe irradiance where covered, carrying every
          // earlier bounce (Majercik et al. 2019 sec. 3.2). Albedo clamped below 1 keeps
          // the feedback loop convergent. Emissive leaves every open face.
          this.$l.feedback = pb.min(this.albedo, pb.vec3(0.9));
          this.$l.emissive = pb.textureLoad(this.emissiveTex, this.texel, 0).rgb;
          this.$for(pb.int('k'), 0, 6, function () {
            this.$if(
              pickByFace(this, this.k, (j) => this[`open${j}`]),
              function () {
                this.$l.faceDir = pickByFace(this, this.k, (j) => pb.vec3(...ANISO_DIRS[j]));
                this.$l.ambient = pb.vec3(0);
                if (skyIrradiance) {
                  this.ambient = pb.mul(envLight.getIrradiance(this, this.faceDir).rgb, this.params.y);
                }
                if (useProbes) {
                  // The probes' fast feedback history, so the bounce follows a lighting change
                  // within a few updates instead of the irradiance's long history
                  this.$l.bounce = sampleProbeIrradiance(
                    this,
                    pb.add(this.p, pb.mul(this.faceDir, this.half)),
                    this.faceDir,
                    this.faceDir,
                    'feedback',
                    pickByFace(this, this.k, (j) => pb.int(FEEDBACK_AXIS[j]))
                  );
                  this.ambient = pb.mix(this.ambient, this.bounce.rgb, this.bounce.a);
                }
                this.$l.faceLight = pb.add(pb.mul(this.feedback, this.ambient), this.emissive);
                for (let j = 0; j < 6; j++) {
                  this[`acc${j}`] = pb.add(
                    this[`acc${j}`],
                    this.$choice(pb.equal(this.k, j), this.faceLight, pb.vec3(0))
                  );
                }
              }
            );
          });
          // Stored as the sum, with the share of each face by luminance
          this.$l.radiance = pb.add(this.acc0, this.acc1, this.acc2, this.acc3, this.acc4, this.acc5);
          this.$l.lumaTotal = pb.max(pb.max(this.radiance.r, this.radiance.g), this.radiance.b);
          this.$l.invLuma = this.$choice(
            pb.greaterThan(this.lumaTotal, 0),
            pb.div(1, pb.max(this.lumaTotal, 1e-8)),
            pb.float(0)
          );
          for (let k = 0; k < 6; k++) {
            this.$l[`luma${k}`] = pb.mul(
              pb.max(pb.max(this[`acc${k}`].r, this[`acc${k}`].g), this[`acc${k}`].b),
              this.invLuma
            );
          }
          pb.textureStore(this.radianceOut, pb.uvec3(this.texel), pb.vec4(this.radiance, 1));
          pb.textureStore(
            this.aniso0Out,
            pb.uvec3(this.texel),
            pb.vec4(this.luma0, this.luma1, this.luma2, this.luma3)
          );
          pb.textureStore(this.aniso1Out, pb.uvec3(this.texel), pb.vec4(this.luma4, this.luma5, 0, 0));
        });
      }
    });
  }
}
