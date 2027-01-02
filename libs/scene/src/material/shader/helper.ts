import {
  DEPTH_FARTHEST,
  DEPTH_REDUCE_CLOSER,
  DEPTH_REDUCE_FARTHER,
  REVERSE_Z,
  Vector2,
  Vector3,
  Vector4
} from '@zephyr3d/base';
import type { Immutable, Nullable } from '@zephyr3d/base';
import type { CloudShadowUniforms } from '../../render/volumetric_cloud/cloud_shadow';
import type { DrawContext } from '../../render/drawable';
import type { ClusteredLight } from '../../render/cluster_light';
import {
  MaterialVaryingFlags,
  MAX_SKIN_EXTRA_INFLUENCE_PAIRS,
  MORPH_ATTRIBUTE_VECTOR_COUNT,
  MORPH_TARGET_NORMAL,
  MORPH_TARGET_POSITION,
  MORPH_TARGET_TANGENT,
  MORPH_WEIGHTS_VECTOR_COUNT,
  RENDER_PASS_TYPE_DEPTH,
  RENDER_PASS_TYPE_LIGHT,
  RENDER_PASS_TYPE_OBJECT_COLOR,
  RENDER_PASS_TYPE_SHADOWMAP,
  RENDER_PASS_TYPE_VOXELIZE,
  RENDER_PASS_TYPE_CAPTURE,
  LIGHT_TYPE_DIRECTIONAL
} from '../../values';
import type {
  AbstractDevice,
  BindGroup,
  PBShaderExp,
  PBInsideFunctionScope,
  Texture2D,
  Texture2DArray,
  TextureCube,
  PBGlobalScope,
  BindGroupLayout
} from '@zephyr3d/device';
import { ProgramBuilder } from '@zephyr3d/device';
import type { PunctualLight } from '../../scene/light';
import { linearToGamma } from '../../shaders/misc';
import { declareVoxelizeUniforms } from '../../shaders/gi';
import { fetchSampler, getSamplerOptions } from '../../utility/misc';
import { getGICacheExposure, PHYSICAL_BAKE_EXPOSURE } from '../../utility/physical';
import type { AtmosphereParams } from '../../shaders';
import { getAtmosphereParamsStruct, getDefaultAtmosphereParams } from '../../shaders';
import type { HeightFogParams } from '../../shaders/fog';
import { calculateFog, getDefaultHeightFogParams, getHeightFogParamsStruct } from '../../shaders/fog';
import type { VolumetricFogResult } from '../../render/volumetric_fog/fog_sampling';
import {
  compositeVolumetricFog,
  declareVolumetricFogUniforms,
  UNIFORM_NAME_VOLUMETRIC_FOG,
  UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS,
  volumetricFogExcludeDistance
} from '../../render/volumetric_fog/fog_sampling';
import type { LocalFogVolumeViewData } from '../../render/local_fog_volume/lfv_shaders';
import {
  compositeLocalFogVolumes,
  declareLocalFogVolumeUniforms,
  getLocalFogVolumeMaterialSkyMode,
  localFogVolumeContribution,
  localFogVolumeHeightFogClearing,
  setLocalFogVolumeUniforms
} from '../../render/local_fog_volume/lfv_shaders';
import { getDevice } from '../../app/api';
import type { Camera } from '../../camera';
import type { ShadowMapPass } from '../../render/shadowmap_pass';
import type { ShadowMapParams } from '../../shadow/shadowmapper';
import { getShadowReceiverBiasFactor, getShadowReceiverNoL } from '../../shadow/receiver_bias';
import {
  declareDynamicSDFUniforms,
  declareGlobalSDFUniforms,
  GLOBAL_SDF_TEXTURE,
  sampleSceneSDF
} from '../../shaders/sdf';
import type { GlobalSDF } from '../../render/sdf/global_sdf';

/** Clipmap levels of the scene field declared in a program, by program builder. */
const sceneSDFLevels = new WeakMap<object, number>();

const UNIFORM_NAME_LIGHT_BUFFER = 'Z_UniformLightBuffer';
const UNIFORM_NAME_LIGHT_INDEX_TEXTURE = 'Z_UniformLightIndexTex';
const UNIFORM_NAME_CLUSTER_GRID = 'Z_ClusterGrid';
const UNIFORM_NAME_CLUSTER_LIGHT_LIST = 'Z_ClusterLightList';
const UNIFORM_NAME_BAKED_SKY_MAP = 'Z_UniformBakedSky';
const UNIFORM_NAME_AERIALPERSPECTIVE_LUT = 'Z_UniformAerialPerspectiveLUT';
const UNIFORM_NAME_SKYDISTANTLIGHT_LUT = 'Z_UniformSkyDistantLightLUT';
const UNIFORM_NAME_FOG_SKYLIGHT_CUBEMAP = 'Z_UniformFogSkyLightCubemap';
const UNIFORM_NAME_SHADOW_MAP = 'Z_UniformShadowMap';
const UNIFORM_NAME_SHADOW_MASK = 'Z_UniformShadowMask';
const UNIFORM_NAME_SHADOW_MASK_MODE = 'Z_UniformShadowMaskMode';
const UNIFORM_NAME_TRANSMISSION_THICKNESS = 'Z_UniformTransmissionThickness';
const UNIFORM_NAME_SCREEN_AO = 'Z_UniformScreenAO';
const UNIFORM_NAME_SCREEN_AO_MODE = 'Z_UniformScreenAOMode';
const UNIFORM_NAME_CAUSTIC_MAP = 'Z_UniformCausticMap';
const UNIFORM_NAME_CAUSTIC_HEIGHT_MAP = 'Z_UniformCausticHeightMap';
const UNIFORM_NAME_CLOUD_SHADOW_MAP = 'Z_UniformCloudShadowMap';
const UNIFORM_NAME_CLOUD_SHADOW_PARAMS = 'Z_UniformCloudShadowParams';
/**
 * Offset added to a surface height before it is stored in the caustic height
 * map, so that a cleared texel - no surface on that ray - is distinguishable
 * from a surface at the rest level. A ray with no water on it must read as
 * dry, not as submerged under a flat surface: on the down-sun side of a
 * footprint edge, a receiver below the rest level but above a trough would
 * otherwise be lit through water that is not there. Eight keeps troughs down
 * to seven metres positive and leaves half floats millimetre precision.
 * @internal
 */
export const CAUSTIC_HEIGHT_BIAS = 8;
/**
 * Water bodies that can cast caustics into one map.
 *
 * They share the map and the slice, so this is not a limit on how much water a
 * scene may hold - only on how many separate surfaces the receiver will test
 * itself against, which it does per fragment. Four covers a lake with a couple
 * of pools beside it; beyond that the renderer keeps the largest four, which
 * are the ones a viewer is most likely to be standing over.
 */
export const MAX_CAUSTIC_WATERS = 4;
const UNIFORM_NAME_CAUSTIC_PARAMS = 'Z_UniformCausticParams';
/**
 * Global uniform of the surface capture pass, see RENDER_PASS_TYPE_CAPTURE
 * @internal
 */
export const SURFACE_CAPTURE_PARAMS = 'Z_SurfaceCaptureParams';
const UNIFORM_NAME_LINEAR_DEPTH_MAP = 'Z_UniformLinearDepth';
const UNIFORM_NAME_LINEAR_DEPTH_MAP_SIZE = 'Z_UniformLinearDepthSize';
const UNIFORM_NAME_SCENE_COLOR_MAP = 'Z_UniformSceneColor';
const UNIFORM_NAME_SCENE_COLOR_MAP_SIZE = 'Z_UniformSceneColorSize';
const UNIFORM_NAME_PREV_SCENE_COLOR_MAP = 'Z_UniformPrevSceneColor';
const UNIFORM_NAME_PREV_SCENE_COLOR_SCALE = 'Z_UniformPrevSceneColorScale';
const UNIFORM_NAME_HIZ_DEPTH_MAP = 'Z_UniformHiZDepth';
const UNIFORM_NAME_HIZ_DEPTH_MAP_INFO = 'Z_UniformHiZDepthInfo';
const UNIFORM_NAME_OBJECT_COLOR = 'Z_ObjectColor';
const UNIFORM_NAME_WORLD_MATRIX = 'Z_UniformWorldMatrix';
const UNIFORM_NAME_PREV_WORLD_MATRIX = 'Z_UniformPrevWorldMatrix';
const UNIFORM_NAME_PREV_WORLD_MATRXI_FRAME = 'Z_UniformPrevWorldMatrixFrame';
const UNIFORM_NAME_INSTANCE_DATA_STRIDE = 'Z_UniformInstanceDataStride';
const UNIFORM_NAME_INSTANCE_DATA = 'Z_UniformInstanceData';
const UNIFORM_NAME_INSTANCE_DATA_OFFSET = 'Z_UniformInstanceDataOffset';
const UNIFORM_NAME_BONE_MATRICES = 'Z_UniformBoneMatrices';
const UNIFORM_NAME_BONE_TEXTURE_SIZE = 'Z_UniformBoneTexSize';
const UNIFORM_NAME_BONE_INV_BIND_MATRIX = 'Z_UniformBoneInvBindMatrix';
const UNIFORM_NAME_SKIN_PALETTE_BASE = 'Z_UniformSkinPaletteBase';
const UNIFORM_NAME_SKIN_INFLUENCE_DATA = 'Z_UniformSkinInfluenceData';
const UNIFORM_NAME_SKIN_INFLUENCE_INFO = 'Z_UniformSkinInfluenceInfo';
const UNIFORM_NAME_MORPH_DATA = 'Z_UniformMorphData';
const UNIFORM_NAME_MORPH_INFO = 'Z_UniformMorphInfo';

/**
 * Helper shader functions for the builtin material system
 * @public
 */
export class ShaderHelper {
  static readonly BILLBOARD_SPHERICAL = 1;
  static readonly BILLBOARD_SYLINDRAL = 2;
  static readonly MATERIAL_INSTANCE_DATA_OFFSET = 9;
  /** @internal */
  static defaultSunDir = Vector3.one().inplaceNormalize();
  /** @internal 1x1x1 fallback bound to the shadow-mask uniform when no mask exists this frame. */
  private static _dummyShadowMask: Nullable<Texture2DArray> = null;
  private static _dummyTransmissionThickness: Nullable<Texture2DArray> = null;
  private static _dummyScreenAO: Nullable<Texture2D> = null;
  /** @internal */
  private static readonly SKIN_MATRIX_NAME = 'Z_SkinMatrix';
  private static readonly SKIN_PREV_MATRIX_NAME = 'Z_PrevSkinMatrix';
  private static readonly SKIN_BONE_OFFSET = 'Z_boneOffset';
  private static readonly RESOLVED_VERTEX_NORMAL_NAME = 'Z_ResolvedVertexNormal';
  /** @internal */
  private static _drawableBindGroupLayouts: Record<string, BindGroupLayout> = {};
  /** @internal */
  private static readonly _lightUniformShadow = {
    sunDir: new Vector3(),
    shadowCascades: 1,
    positionAndRange: new Vector4(),
    directionAndCutoff: new Vector4(),
    diffuseAndIntensity: new Vector4(),
    extraParams: new Vector4(),
    cascadeDistances: new Vector4(),
    depthBiasValues: new Vector4(),
    shadowCameraParams: new Vector4(),
    depthBiasScales: new Vector4(),
    normalBiasScales: new Vector4(),
    cascadeTransitions: new Vector4(),
    implParams: new Vector4(),
    partialRegions: new Float32Array(4 * 4),
    shadowMatrices: new Float32Array(16 * 4),
    shadowStrength: 1,
    envLightStrength: 1,
    envLightSpecularStrength: 1
  };
  /** @internal */
  private static readonly _fogUniforms = {
    withAerialPerspective: 0,
    fogType: 0,
    additive: 0,
    atmosphereParams: getDefaultAtmosphereParams(),
    heightFogParams: getDefaultHeightFogParams()
  };
  static getObjectColorUniformName() {
    return UNIFORM_NAME_OBJECT_COLOR;
  }
  static getWorldMatrixUniformName() {
    return UNIFORM_NAME_WORLD_MATRIX;
  }
  static getPrevWorldMatrixUniformName() {
    return UNIFORM_NAME_PREV_WORLD_MATRIX;
  }
  static getPrevWorldMatrixFrameUniformName() {
    return UNIFORM_NAME_PREV_WORLD_MATRXI_FRAME;
  }
  static getInstanceDataUniformName() {
    return UNIFORM_NAME_INSTANCE_DATA;
  }
  static getInstanceDataOffsetUniformName() {
    return UNIFORM_NAME_INSTANCE_DATA_OFFSET;
  }
  static getInstanceDataStrideUniformName() {
    return UNIFORM_NAME_INSTANCE_DATA_STRIDE;
  }
  static getBoneMatricesUniformName() {
    return UNIFORM_NAME_BONE_MATRICES;
  }
  static getBoneTextureSizeUniformName() {
    return UNIFORM_NAME_BONE_TEXTURE_SIZE;
  }
  static getBoneInvBindMatrixUniformName() {
    return UNIFORM_NAME_BONE_INV_BIND_MATRIX;
  }
  static getSkinPaletteBaseUniformName() {
    return UNIFORM_NAME_SKIN_PALETTE_BASE;
  }
  static getSkinInfluenceDataUniformName() {
    return UNIFORM_NAME_SKIN_INFLUENCE_DATA;
  }
  static getSkinInfluenceInfoUniformName() {
    return UNIFORM_NAME_SKIN_INFLUENCE_INFO;
  }
  static getMorphDataUniformName() {
    return UNIFORM_NAME_MORPH_DATA;
  }
  static getMorphInfoUniformName() {
    return UNIFORM_NAME_MORPH_INFO;
  }
  static getLightBufferUniformName() {
    return UNIFORM_NAME_LIGHT_BUFFER;
  }
  static getDrawableBindGroupLayout(skinning: boolean, morphing: boolean, instancing: boolean) {
    const hash = `${skinning ? 1 : 0}${morphing ? 1 : 0}${instancing ? 1 : 0}`;
    let bindGroupLayout = this._drawableBindGroupLayouts[hash];
    if (!bindGroupLayout) {
      const device = getDevice();
      const buildInfo = new ProgramBuilder(device).buildRender({
        vertex(pb) {
          ShaderHelper.vertexShaderDrawableStuff(this, skinning, morphing, instancing);
          pb.main(function () {});
        },
        fragment(pb) {
          pb.main(function () {});
        }
      });
      bindGroupLayout = buildInfo[2][1];
      this._drawableBindGroupLayouts[hash] = bindGroupLayout;
    }
    return bindGroupLayout;
  }
  /**
   * Prepares the fragment shader which is going to be used in our material system
   *
   * @remarks
   * This function will setup all nessesary uniforms acoording to the drawing context
   *
   * @param pb - The program builder
   * @param ctx - The drawing context
   */
  static prepareFragmentShader(pb: ProgramBuilder, ctx: DrawContext) {
    this.setupGlobalUniforms(pb, ctx);
  }
  /**
   * Prepares the vertex shader which is going to be used in our material system
   *
   * @remarks
   * This function will setup all nessesary uniforms according to the drawing context
   *
   * @param pb - The program builder
   * @param ctx - The drawing context
   */
  static prepareVertexShader(pb: ProgramBuilder, ctx: DrawContext) {
    this.setupGlobalUniforms(pb, ctx);
    this.prepareVertexShaderCommon(pb, ctx);
  }
  /**
   * Whether the camera uniforms carry the last frame's unjittered view projection: for the motion
   * vectors of the depth pass, and for reading the last frame's scene color in the light pass
   * @internal
   */
  private static hasPrevVPMatrix(ctx: DrawContext) {
    return (
      ctx.motionVectors &&
      (ctx.renderPass!.type === RENDER_PASS_TYPE_DEPTH ||
        (ctx.renderPass!.type === RENDER_PASS_TYPE_LIGHT && !!ctx.prevSceneColorTexture))
    );
  }
  /** @internal */
  private static setupGlobalUniforms(pb: ProgramBuilder, ctx: DrawContext) {
    const scope = pb.getGlobalScope();
    const cameraStruct = pb.defineStruct([
      pb.vec4('position'),
      pb.mat4('viewProjectionMatrix'),
      pb.mat4('invViewProjectionMatrix'),
      pb.mat4('unjitteredVPMatrix'),
      pb.mat4('jitteredInvVPMatrix'),
      pb.mat4('viewMatrix'),
      pb.mat4('worldMatrix'),
      pb.mat4('projectionMatrix'),
      pb.mat4('invProjectionMatrix'),
      pb.vec4('params'),
      ...(this.hasPrevVPMatrix(ctx) ? [pb.mat4('prevUnjitteredVPMatrix')] : []),
      pb.vec2('renderSize'),
      pb.vec2('jitterValue'),
      pb.float('shadowDebugCascades'),
      pb.float('frameDeltaTime'),
      pb.float('elapsedTime'),
      pb.float('preExposure'),
      pb.int('framestamp'),
      // See getTextureMipBias
      pb.float('mipBias')
    ]);
    if (ctx.renderPass!.type === RENDER_PASS_TYPE_SHADOWMAP) {
      const lightStruct = pb.defineStruct([
        pb.vec4('positionAndRange'),
        pb.vec4('directionCutoff'),
        pb.mat4('viewMatrix'),
        pb.vec4('depthBias'),
        // Same slot the lighting pass exposes through getShadowImplParams. A
        // caster normally has no use for it, but one that encodes something
        // beyond depth - deep opacity map layers - needs the same parameters the
        // receiver will decode with.
        pb.vec4('implParams'),
        pb.int('lightType')
      ]);
      scope.camera = cameraStruct().uniform(0);
      scope.light = lightStruct().uniform(0);
      // Lets the shadow implementation add its own caster inputs. Only deep
      // opacity maps use this, to read the frontmost depth its first pass wrote.
      const shadowLight = (ctx.renderPass as ShadowMapPass).light;
      const casterParams = shadowLight ? ctx.shadowMapInfo?.get(shadowLight) : null;
      if (casterParams) {
        casterParams.impl?.declareCasterUniforms(scope, casterParams);
      }
    } else if (
      ctx.renderPass!.type === RENDER_PASS_TYPE_DEPTH ||
      ctx.renderPass!.type === RENDER_PASS_TYPE_OBJECT_COLOR ||
      ctx.renderPass!.type === RENDER_PASS_TYPE_VOXELIZE ||
      ctx.renderPass!.type === RENDER_PASS_TYPE_CAPTURE
    ) {
      scope.camera = cameraStruct().uniform(0);
      if (ctx.renderPass!.type === RENDER_PASS_TYPE_CAPTURE && pb.shaderKind === 'fragment') {
        // (centre of the captured bounds, radius), (direction to the capture camera, 0)
        scope[SURFACE_CAPTURE_PARAMS] = pb.vec4[2]().uniform(0);
      }
      // Write-only storage textures are fragment-only in WebGPU
      if (ctx.renderPass!.type === RENDER_PASS_TYPE_VOXELIZE && pb.shaderKind === 'fragment') {
        declareVoxelizeUniforms(scope, 0);
      }
    } else if (ctx.renderPass!.type === RENDER_PASS_TYPE_LIGHT) {
      const useClusteredLighting = !ctx.currentShadowLight;
      if (ctx.materialFlags & MaterialVaryingFlags.APPLY_FOG) {
        const fogStructMembers: PBShaderExp[] = [
          pb.int('withAerialPerspective'),
          pb.int('fogType'),
          pb.int('additive'),
          getAtmosphereParamsStruct(pb)('atmosphereParams'),
          getHeightFogParamsStruct(pb)('heightFogParams')
        ];
        const fogStruct = pb.defineStruct(fogStructMembers);
        scope.fog = fogStruct().uniform(0);
        // Static samplers: LUTs are rgba16f without mipmaps
        scope[UNIFORM_NAME_AERIALPERSPECTIVE_LUT] = pb
          .tex2D()
          .uniform(0)
          .withSampler(getSamplerOptions('clamp_linear_nomip'));
        scope[UNIFORM_NAME_SKYDISTANTLIGHT_LUT] = pb
          .tex2D()
          .uniform(0)
          .withSampler(getSamplerOptions('clamp_linear_nomip'));
        // Mipmapped radiance map, sampled at a roughness-selected LOD
        scope[UNIFORM_NAME_FOG_SKYLIGHT_CUBEMAP] = pb
          .texCube()
          .uniform(0)
          .withSampler(getSamplerOptions('clamp_linear'));
        if (ctx.materialFlags & MaterialVaryingFlags.VOLUMETRIC_FOG) {
          declareVolumetricFogUniforms(scope);
        }
      }
      if (ctx.materialFlags & MaterialVaryingFlags.LOCAL_FOG_VOLUME) {
        declareLocalFogVolumeUniforms(scope, getLocalFogVolumeMaterialSkyMode(ctx) === 'uniform');
      }
      const lightStruct = ctx.currentShadowLight
        ? pb.defineStruct([
            pb.vec3('sunDir'),
            pb.int('shadowCascades'),
            pb.vec4('positionAndRange'),
            pb.vec4('directionAndCutoff'),
            pb.vec4('diffuseAndIntensity'),
            pb.vec4('extraParams'),
            pb.vec4('cascadeDistances'),
            pb.vec4('depthBiasValues'),
            pb.vec4('shadowCameraParams'),
            pb.vec4('depthBiasScales'),
            pb.vec4('normalBiasScales'),
            pb.vec4('cascadeTransitions'),
            pb.vec4('implParams'),
            pb.vec4[4]('partialRegions'),
            pb.vec4[16]('shadowMatrices'),
            pb.float('shadowStrength'),
            pb.float('envLightStrength'),
            pb.float('envLightSpecularStrength')
          ])
        : pb.defineStruct([
            pb.vec3('sunDir'),
            pb.float('envLightStrength'),
            pb.float('envLightSpecularStrength'),
            pb.vec4('clusterParams'),
            pb.ivec4('countParams'),
            // Buffer indices of the lights shaded outside the clusters, zero-terminated.
            pb.ivec4('globalLights'),
            pb.ivec2('lightIndexTexSize'),
            // Nonzero when the clusters were sliced for an orthographic camera
            // (linear depth slices instead of exponential).
            pb.int('clusterOrtho'),
            // Number of shadow-casting lights at the head of the clustered light
            // buffer (indices 1..N). Only present on the screen-space shadow mask
            // path (part of the global bind group hash), so the declared and bound
            // layouts always agree.
            ...(ctx.screenSpaceShadowMask ? [pb.int('numShadowLights')] : [])
          ]);
      scope.camera = cameraStruct().uniform(0);
      scope.light = lightStruct().uniform(0);
      if (useClusteredLighting) {
        if (this.usesClusterLightLists()) {
          // Storage buffers sized to the frame's lights: no cap on the lights in total or
          // per cluster. See ClusteredLight for the layout of the grid and the lists.
          scope[UNIFORM_NAME_LIGHT_BUFFER] = pb.vec4[0]().storageBufferReadonly(0);
          scope[UNIFORM_NAME_CLUSTER_GRID] = pb.uint[0]().storageBufferReadonly(0);
          scope[UNIFORM_NAME_CLUSTER_LIGHT_LIST] = pb.uint[0]().storageBufferReadonly(0);
        } else {
          scope[UNIFORM_NAME_LIGHT_BUFFER] = pb.vec4[(this.getMaxClusterLights() + 1) * 4]().uniformBuffer(0);
          // The light index texture is fetched with textureLoad
          scope[UNIFORM_NAME_LIGHT_INDEX_TEXTURE] = pb.utex2D().noSampler().uniform(0);
        }
        // Screen-space shadow mask array (rgba8unorm, 4 shadow lights per layer).
        // Sampled by clustered lights whose buffer index is <= numShadowLights.
        // Presence is keyed into the global bind group hash, so declared and bound
        // layouts always agree.
        if (ctx.screenSpaceShadowMask) {
          scope[UNIFORM_NAME_SHADOW_MASK] = pb
            .tex2DArray()
            .uniform(0)
            .withSampler(getSamplerOptions('clamp_nearest_nomip'));
          // Cluster shadow-light handling for the current queue: 1 = sample the
          // opaque shadow mask (opaque queue); 0 = skip shadow lights, which are
          // instead lit inline by the per-light additive passes (transparent queue,
          // e.g. OIT hair, where the opaque-depth mask would be incorrect).
          scope[UNIFORM_NAME_SHADOW_MASK_MODE] = pb.int().uniform(0);
        }
        // Light-space thickness for subsurface transmission, packed exactly like
        // the shadow mask. Presence is keyed into the bind group hash through
        // ctx.transmissionThickness, so declared and bound layouts always agree.
        if (ctx.transmissionThickness) {
          scope[UNIFORM_NAME_TRANSMISSION_THICKNESS] = pb.tex2DArray().uniform(0);
        }
      }
      // Screen-space ambient occlusion of the opaque scene (r8), with the queue's mode:
      // 1 = read it (opaque queue), 0 = unoccluded (any other). On the per-light passes too:
      // without the shadow mask the first of them is the base pass, which draws the environment
      // light. Presence is keyed into the global bind group hash through ctx.screenSpaceAO.
      if (ctx.screenSpaceAO) {
        scope[UNIFORM_NAME_SCREEN_AO] = pb
          .tex2D()
          .uniform(0)
          .withSampler(getSamplerOptions('clamp_nearest_nomip'));
        scope[UNIFORM_NAME_SCREEN_AO_MODE] = pb.int().uniform(0);
      }
      // Baked sky cube: rgba16f without mipmaps
      scope[UNIFORM_NAME_BAKED_SKY_MAP] = pb
        .texCube()
        .uniform(0)
        .withSampler(getSamplerOptions('clamp_linear_nomip'));
      if (ctx.currentShadowLight) {
        const scope = pb.getGlobalScope();
        const shadowMapParams = ctx.shadowMapInfo!.get(ctx.currentShadowLight)!;
        const tex = shadowMapParams.shadowMap!.isTextureCube()
          ? shadowMapParams.shadowMap.isDepth()
            ? scope.$builder.texCubeShadow()
            : scope.$builder.texCube()
          : shadowMapParams.shadowMap!.isTexture2D()
            ? shadowMapParams.shadowMap.isDepth()
              ? scope.$builder.tex2DShadow()
              : scope.$builder.tex2D()
            : shadowMapParams.shadowMap!.isDepth()
              ? scope.$builder.tex2DArrayShadow()
              : scope.$builder.tex2DArray();
        if (
          !shadowMapParams.shadowMap!.isDepth() &&
          !ctx.device.getDeviceCaps().textureCaps.getTextureFormatInfo(shadowMapParams.shadowMap!.format)
            .filterable
        ) {
          tex.sampleType('unfilterable-float');
        }
        if (shadowMapParams.shadowMap!.isDepth()) {
          // Depth-format shadow maps are sampled exclusively through the
          // comparison sampler (textureSampleCompareLevel); skip the regular
          // auto-bound sampler.
          tex.noSampler();
        }
        scope[UNIFORM_NAME_SHADOW_MAP] = tex.uniform(0);
      }
      if (this.usesWaterCaustics(ctx)) {
        this.declareWaterCausticUniforms(pb);
      }
      if (this.usesCloudShadow(ctx)) {
        this.declareCloudShadowUniforms(pb);
      }
      if (ctx.drawEnvLight) {
        ctx.env!.light.envLight.initShaderBindings(pb, ctx);
      }
      if (ctx.linearDepthTexture) {
        // Depth values must never be filtered across geometry edges; nearest
        // matches the default sampler for unfilterable float formats.
        scope[UNIFORM_NAME_LINEAR_DEPTH_MAP] = pb
          .tex2D()
          .sampleType('unfilterable-float')
          .uniform(0)
          .withSampler(getSamplerOptions('clamp_nearest_nomip'));
        scope[UNIFORM_NAME_LINEAR_DEPTH_MAP_SIZE] = pb.vec2().uniform(0);
      }
      if (ctx.sceneColorTexture) {
        // Mip-filtered, because the refraction background is read at a LOD and
        // not only at mip 0: the water picks one from how deep and how turbid
        // the column it is looking through is. A `nomip` sampler pins mip 0
        // whatever LOD the shader passes, so this and the copy's level count
        // have to change together - and each backend only honours one of them.
        // WebGPU binds the sampler declared here as a static binding the runtime
        // cannot overwrite; WebGL falls back to the texture's own sampler, whose
        // mip filter follows its level count.
        //
        // Every other reader of this texture passes an explicit LOD 0 (SSR hits,
        // the sky blend), so none of them changes behaviour.
        scope[UNIFORM_NAME_SCENE_COLOR_MAP] = pb
          .tex2D()
          .uniform(0)
          .withSampler(getSamplerOptions('clamp_linear'));
        scope[UNIFORM_NAME_SCENE_COLOR_MAP_SIZE] = pb.vec2().uniform(0);
      }
      if (ctx.prevSceneColorTexture) {
        // Read at mip 0 only, between texels as the reprojection lands
        scope[UNIFORM_NAME_PREV_SCENE_COLOR_MAP] = pb
          .tex2D()
          .uniform(0)
          .withSampler(getSamplerOptions('clamp_linear_nomip'));
        scope[UNIFORM_NAME_PREV_SCENE_COLOR_SCALE] = pb.float().uniform(0);
      }
      if (ctx.HiZTexture) {
        // Matches the fetchSampler('clamp_nearest') previously passed at runtime
        scope[UNIFORM_NAME_HIZ_DEPTH_MAP] = pb
          .tex2D()
          .sampleType('unfilterable-float')
          .uniform(0)
          .withSampler(getSamplerOptions('clamp_nearest'));
        scope[UNIFORM_NAME_HIZ_DEPTH_MAP_INFO] = pb.vec4().uniform(0);
      }
    }
  }
  /**
   * This function checks if the shader needs to process skeletal animation.
   *
   * @param scope - Current shader scope
   *
   * @returns true if the shader needs to process skeletal animation, otherwise false.
   */
  static hasSkinning(scope: PBInsideFunctionScope) {
    return !!scope[UNIFORM_NAME_BONE_MATRICES];
  }
  /**
   * This function checks if the shader needs to process morph target animation.
   *
   * @param scope - Current shader scope
   *
   * @returns true if the shader needs to process morph target animation, otherwise false.
   */
  static hasMorphing(scope: PBInsideFunctionScope) {
    return !!scope[UNIFORM_NAME_MORPH_DATA];
  }
  /**
   * Calculate skinning matrix for current vertex
   *
   * @param scope - Current shader scope
   *
   * @returns Skinning matrix for current vertex, or null if there is not skeletal animation
   */
  static calculateSkinMatrix(scope: PBInsideFunctionScope) {
    if (!this.hasSkinning(scope)) {
      return null;
    }
    if (!scope[this.SKIN_MATRIX_NAME]) {
      this.prepareSkinAnimation(scope);
    }
    return scope[this.SKIN_MATRIX_NAME] as PBShaderExp;
  }
  static calculateMorphDelta(scope: PBInsideFunctionScope, attrib: number) {
    const pb = scope.$builder;
    if (pb.shaderKind !== 'vertex') {
      throw new Error(`ShaderHelper.calculateMorphDelta(): must be called at vertex stage`);
    }
    const funcName = 'Z_calculateMorph';
    const that = this;
    pb.func(funcName, [pb.int('offset')], function () {
      this.$if(pb.lessThan(this.offset, 0), function () {
        this.$return(pb.vec4(0));
      });
      this.$l.vertexIndex = pb.int(scope.$builtins.vertexIndex);
      const morphInfo = scope[that.getMorphInfoUniformName()];
      this.$l.metaData = pb.ivec4(morphInfo[0]);
      this.$l.texWidth = pb.float(this.metaData.x);
      this.$l.texHeight = pb.float(this.metaData.y);
      this.$l.numVertices = this.metaData.z;
      this.$l.numTargets = this.metaData.w;
      this.$l.value = pb.vec4(0);
      this.$for(pb.int('t'), 0, this.numTargets, function () {
        this.$l.i = pb.sar(this.t, 2);
        this.$l.j = pb.compAnd(this.t, 3);
        this.$l.weight = morphInfo.at(pb.add(1, this.i)).at(this.j);
        this.$if(pb.notEqual(this.weight, 0), function () {
          this.$l.targetIndex = pb.int(
            morphInfo.at(pb.add(1 + MORPH_WEIGHTS_VECTOR_COUNT, this.i)).at(this.j)
          );
          this.$l.pixelIndex = pb.float(
            pb.add(this.offset, pb.mul(this.targetIndex, this.numVertices), this.vertexIndex)
          );
          this.$l.xIndex = pb.mod(this.pixelIndex, this.texWidth);
          this.$l.yIndex = pb.floor(pb.div(this.pixelIndex, this.texWidth));
          this.$l.u = pb.div(pb.add(this.xIndex, 0.5), this.texWidth);
          this.$l.v = pb.div(pb.add(this.yIndex, 0.5), this.texHeight);
          this.$l.morphValue = pb.textureSampleLevel(
            this[that.getMorphDataUniformName()],
            pb.vec2(this.u, this.v),
            0
          );
          this.value = pb.add(this.value, pb.mul(this.morphValue, this.weight));
        });
      });
      this.$return(this.value);
    });
    const pos = 1 + MORPH_WEIGHTS_VECTOR_COUNT * 2 + (attrib >> 2);
    const comp = attrib & 3;
    const offset = scope[this.getMorphInfoUniformName()][pos][comp];
    return scope[funcName](pb.int(offset)) as PBShaderExp;
  }
  /**
   * Normalize a morphed direction without allowing cancellation between
   * multiple morph targets to turn a valid base direction into NaN/noise.
   *
   * Morph normal/tangent data is additive. When two targets cancel the base
   * direction, the zero-length result is not a meaningful direction, so the
   * authored vertex direction is the least surprising fallback.
   * @internal
   */
  private static defineNormalizeMorphedDirection(scope: PBInsideFunctionScope): string {
    const pb = scope.$builder;
    const funcName = 'Z_normalizeMorphedDirection';
    pb.func(funcName, [pb.vec3('base'), pb.vec3('delta')], function () {
      this.$l.morphed = pb.add(this.base, this.delta);
      this.$l.lengthSquared = pb.dot(this.morphed, this.morphed);
      this.$if(pb.greaterThan(this.lengthSquared, 1e-6), function () {
        this.$return(pb.mul(this.morphed, pb.inverseSqrt(this.lengthSquared)));
      });
      this.$l.baseLengthSquared = pb.dot(this.base, this.base);
      this.$if(pb.greaterThan(this.baseLengthSquared, 1e-6), function () {
        this.$return(pb.mul(this.base, pb.inverseSqrt(this.baseLengthSquared)));
      });
      this.$return(pb.vec3(0, 0, 1));
    });
    return funcName;
  }
  /**
   * Mixes morph directions according to the amount of positional deformation
   * contributed by each active target. This avoids letting a target with a
   * large authored normal delta dominate a target that actually moves the
   * surface much farther at the current vertex.
   *
   * The additive result remains the fallback for assets without position
   * morph data, and for vertices whose position deltas are all zero.
   * @internal
   */
  private static calculateMorphDirectionByDisplacement(
    scope: PBInsideFunctionScope,
    base: PBShaderExp,
    attrib: number
  ): PBShaderExp {
    const pb = scope.$builder;
    if (pb.shaderKind !== 'vertex') {
      throw new Error(`ShaderHelper.calculateMorphDirectionByDisplacement(): must be called at vertex stage`);
    }
    const that = this;
    const funcName = 'Z_calculateMorphDirectionByDisplacement';
    const normalizeName = this.defineNormalizeMorphedDirection(scope);
    pb.func(funcName, [pb.vec3('base'), pb.int('directionOffset'), pb.int('positionOffset')], function () {
      this.$l.vertexIndex = pb.int(scope.$builtins.vertexIndex);
      const morphInfo = scope[that.getMorphInfoUniformName()];
      this.$l.metaData = pb.ivec4(morphInfo[0]);
      this.$l.texWidth = pb.float(this.metaData.x);
      this.$l.texHeight = pb.float(this.metaData.y);
      this.$l.numVertices = this.metaData.z;
      this.$l.numTargets = this.metaData.w;
      this.$l.directionDelta = pb.vec3(0);
      this.$l.weightedDirection = pb.vec3(0);
      this.$l.weightSum = pb.float(0);

      const accumulateTarget = (targetScope: PBInsideFunctionScope) => {
        targetScope.$if(pb.notEqual(targetScope.weight, 0), function () {
          this.$l.targetIndex = pb.int(targetScope['targetIndex']);
          this.$l.positionValue = pb.vec3(0);
          this.$l.directionValue = pb.vec3(0);
          this.$if(pb.greaterThanEqual(targetScope['directionOffset'], 0), function () {
            this.$l.pixelIndex = pb.float(
              pb.add(
                targetScope['directionOffset'],
                pb.mul(this.targetIndex, targetScope['numVertices']),
                targetScope['vertexIndex']
              )
            );
            this.$l.xIndex = pb.mod(this.pixelIndex, targetScope['texWidth']);
            this.$l.yIndex = pb.floor(pb.div(this.pixelIndex, targetScope['texWidth']));
            this.$l.u = pb.div(pb.add(this.xIndex, 0.5), targetScope['texWidth']);
            this.$l.v = pb.div(pb.add(this.yIndex, 0.5), targetScope['texHeight']);
            this.directionValue = pb.textureSampleLevel(
              scope[that.getMorphDataUniformName()],
              pb.vec2(this.u, this.v),
              0
            ).xyz;
          });
          this.$if(pb.greaterThanEqual(targetScope['positionOffset'], 0), function () {
            this.$l.pixelIndex = pb.float(
              pb.add(
                targetScope['positionOffset'],
                pb.mul(this.targetIndex, targetScope['numVertices']),
                targetScope['vertexIndex']
              )
            );
            this.$l.xIndex = pb.mod(this.pixelIndex, targetScope['texWidth']);
            this.$l.yIndex = pb.floor(pb.div(this.pixelIndex, targetScope['texWidth']));
            this.$l.u = pb.div(pb.add(this.xIndex, 0.5), targetScope['texWidth']);
            this.$l.v = pb.div(pb.add(this.yIndex, 0.5), targetScope['texHeight']);
            this.positionValue = pb.textureSampleLevel(
              scope[that.getMorphDataUniformName()],
              pb.vec2(this.u, this.v),
              0
            ).xyz;
          });
          this.directionDelta = pb.add(this.directionDelta, pb.mul(this.directionValue, targetScope.weight));
          this.$l.targetDirection = scope.$g[normalizeName](
            this.base,
            pb.mul(this.directionValue, targetScope.weight)
          );
          this.$l.displacementWeight = pb.mul(
            pb.abs(targetScope.weight),
            pb.sqrt(pb.dot(this.positionValue, this.positionValue))
          );
          this.weightedDirection = pb.add(
            this.weightedDirection,
            pb.mul(this.targetDirection, this.displacementWeight)
          );
          this.weightSum = pb.add(this.weightSum, this.displacementWeight);
        });
      };

      this.$for(pb.int('t'), 0, this.numTargets, function () {
        this.$l.i = pb.sar(this.t, 2);
        this.$l.j = pb.compAnd(this.t, 3);
        this.$l.weight = morphInfo.at(pb.add(1, this.i)).at(this.j);
        this.$l.targetIndex = pb.int(morphInfo.at(pb.add(1 + MORPH_WEIGHTS_VECTOR_COUNT, this.i)).at(this.j));
        accumulateTarget(this);
      });

      this.$l.fallback = scope.$g[normalizeName](this.base, this.directionDelta);
      this.$if(pb.lessThan(this.weightSum, 1e-6), function () {
        this.$return(this.fallback);
      });
      this.$l.weightedLengthSquared = pb.dot(this.weightedDirection, this.weightedDirection);
      this.$if(pb.greaterThan(this.weightedLengthSquared, 1e-6), function () {
        this.$return(pb.mul(this.weightedDirection, pb.inverseSqrt(this.weightedLengthSquared)));
      });
      this.$return(this.fallback);
    });
    const directionPos = 1 + MORPH_WEIGHTS_VECTOR_COUNT * 2 + (attrib >> 2);
    const directionComp = attrib & 3;
    const positionPos = 1 + MORPH_WEIGHTS_VECTOR_COUNT * 2 + (MORPH_TARGET_POSITION >> 2);
    const positionComp = MORPH_TARGET_POSITION & 3;
    const morphInfo = scope[this.getMorphInfoUniformName()];
    return scope.$g[funcName](
      base.xyz,
      pb.int(morphInfo[directionPos][directionComp]),
      pb.int(morphInfo[positionPos][positionComp])
    ) as PBShaderExp;
  }
  /** @internal */
  private static orthogonalizeMorphedTangent(
    scope: PBInsideFunctionScope,
    normal: PBShaderExp,
    tangent: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    const funcName = 'Z_orthogonalizeMorphedTangent';
    pb.func(funcName, [pb.vec3('normal'), pb.vec3('tangent')], function () {
      this.$l.normalLengthSquared = pb.dot(this.normal, this.normal);
      this.$if(pb.greaterThan(this.normalLengthSquared, 1e-6), function () {
        this.$l.n = pb.mul(this.normal, pb.inverseSqrt(this.normalLengthSquared));
        this.$l.projected = pb.sub(this.tangent, pb.mul(this.n, pb.dot(this.n, this.tangent)));
        this.$l.tangentLengthSquared = pb.dot(this.projected, this.projected);
        this.$if(pb.greaterThan(this.tangentLengthSquared, 1e-6), function () {
          this.$return(pb.mul(this.projected, pb.inverseSqrt(this.tangentLengthSquared)));
        });
      });
      this.$return(this.tangent);
    });
    return scope.$g[funcName](normal.xyz, tangent.xyz) as PBShaderExp;
  }
  /** @internal */
  static prepareSkinAnimation(scope: PBInsideFunctionScope) {
    if (!this.hasSkinning(scope)) {
      return;
    }
    const that = this;
    const pb = scope.$builder;
    const funcNameGetBoneMatrixFromTexture = 'Z_getBoneMatrixFromTexture';
    pb.func(funcNameGetBoneMatrixFromTexture, [pb.float('boneIndex'), pb.float('boneOffset')], function () {
      const boneTexture = this[UNIFORM_NAME_BONE_MATRICES];
      this.$l.w = this[UNIFORM_NAME_BONE_TEXTURE_SIZE].x;
      this.$l.h = this[UNIFORM_NAME_BONE_TEXTURE_SIZE].y;
      this.$l.pixelIndex = pb.mul(pb.add(this.boneIndex, this.boneOffset), 4);
      this.$l.xIndex = pb.mod(this.pixelIndex, this.w);
      this.$l.yIndex = pb.floor(pb.div(this.pixelIndex, this.w));
      this.$l.u1 = pb.div(pb.add(this.xIndex, 0.5), this.w);
      this.$l.u2 = pb.div(pb.add(this.xIndex, 1.5), this.w);
      this.$l.u3 = pb.div(pb.add(this.xIndex, 2.5), this.w);
      this.$l.u4 = pb.div(pb.add(this.xIndex, 3.5), this.w);
      this.$l.v = pb.div(pb.add(this.yIndex, 0.5), this.h);
      this.$l.row1 = pb.textureSampleLevel(boneTexture, pb.vec2(this.u1, this.v), 0);
      this.$l.row2 = pb.textureSampleLevel(boneTexture, pb.vec2(this.u2, this.v), 0);
      this.$l.row3 = pb.textureSampleLevel(boneTexture, pb.vec2(this.u3, this.v), 0);
      this.$l.row4 = pb.textureSampleLevel(boneTexture, pb.vec2(this.u4, this.v), 0);
      this.$return(pb.mat4(this.row1, this.row2, this.row3, this.row4));
    });
    const funcNameGetSkinningMatrix = 'Z_getSkinningMatrix';
    pb.func(funcNameGetSkinningMatrix, [pb.float('boneOffset')], function () {
      const invBindMatrix = this[UNIFORM_NAME_BONE_INV_BIND_MATRIX];
      const blendIndices = scope.$getVertexAttrib('blendIndices')!;
      const blendWeights = scope.$getVertexAttrib('blendWeights')!;
      this.$l.m0 = scope.$g[funcNameGetBoneMatrixFromTexture](blendIndices[0], this.boneOffset);
      this.$l.m1 = scope.$g[funcNameGetBoneMatrixFromTexture](blendIndices[1], this.boneOffset);
      this.$l.m2 = scope.$g[funcNameGetBoneMatrixFromTexture](blendIndices[2], this.boneOffset);
      this.$l.m3 = scope.$g[funcNameGetBoneMatrixFromTexture](blendIndices[3], this.boneOffset);
      this.$l.m = pb.add(
        pb.mul(this.m0, blendWeights.x),
        pb.mul(this.m1, blendWeights.y),
        pb.mul(this.m2, blendWeights.z),
        pb.mul(this.m3, blendWeights.w)
      );
      this.$l.skinInfo = this[UNIFORM_NAME_SKIN_INFLUENCE_INFO];
      this.$if(pb.greaterThan(this.skinInfo.z, 4), function () {
        this.$l.vertexIndex = pb.int(scope.$builtins.vertexIndex);
        this.$l.texWidth = pb.int(this.skinInfo.x);
        this.$l.pairCount = pb.int(this.skinInfo.w);
        this.$for(pb.int('pairIndex'), 0, MAX_SKIN_EXTRA_INFLUENCE_PAIRS, function () {
          this.$if(pb.greaterThanEqual(this.pairIndex, this.pairCount), function () {
            this.$break();
          });
          this.$l.pixelIndex = pb.add(pb.mul(this.vertexIndex, this.pairCount), this.pairIndex);
          this.$l.xIndex = pb.mod(this.pixelIndex, this.texWidth);
          this.$l.yIndex = pb.div(this.pixelIndex, this.texWidth);
          this.$l.extra = pb.textureLoad(
            this[UNIFORM_NAME_SKIN_INFLUENCE_DATA],
            pb.ivec2(this.xIndex, this.yIndex),
            0
          );
          this.$if(pb.greaterThan(this.extra.y, 0), function () {
            this.m = pb.add(
              this.m,
              pb.mul(scope.$g[funcNameGetBoneMatrixFromTexture](this.extra.x, this.boneOffset), this.extra.y)
            );
          });
          this.$if(pb.greaterThan(this.extra.w, 0), function () {
            this.m = pb.add(
              this.m,
              pb.mul(scope.$g[funcNameGetBoneMatrixFromTexture](this.extra.z, this.boneOffset), this.extra.w)
            );
          });
        });
      });
      this.$return(pb.mul(invBindMatrix, this.m));
    });
    const motionVector = !!this.getUnjitteredViewProjectionMatrix(scope);
    // The palette header slot holds the slot indices of the current and previous matrix sets
    const boneTexture = scope[UNIFORM_NAME_BONE_MATRICES];
    const paletteBase = scope[UNIFORM_NAME_SKIN_PALETTE_BASE] ?? this.getInstancedUniform(scope, 4).z;
    const boneTextureSize = scope[UNIFORM_NAME_BONE_TEXTURE_SIZE];
    scope.$l.Z_skinHeaderTexel = pb.mul(paletteBase, 4);
    scope.$l[that.SKIN_BONE_OFFSET] = pb.textureSampleLevel(
      boneTexture,
      pb.div(
        pb.add(
          pb.vec2(
            pb.mod(scope.Z_skinHeaderTexel, boneTextureSize.x),
            pb.floor(pb.div(scope.Z_skinHeaderTexel, boneTextureSize.x))
          ),
          pb.vec2(0.5)
        ),
        boneTextureSize
      ),
      0
    ).xy;
    scope.$l[that.SKIN_MATRIX_NAME] = scope[funcNameGetSkinningMatrix](scope[that.SKIN_BONE_OFFSET].x);
    if (motionVector) {
      scope.$l[that.SKIN_PREV_MATRIX_NAME] = scope[funcNameGetSkinningMatrix](scope[that.SKIN_BONE_OFFSET].y);
    }
  }
  /**
   * Calculates the vertex position of type vec3 in object space
   *
   * @param scope - Current shader scope
   * @param skinMatrix - The skinning matrix if there is skeletal animation, otherwise null
   * @returns The calculated vertex position in object space, or null if pos is null
   */
  static resolveVertexPosition(scope: PBInsideFunctionScope) {
    const pb = scope.$builder;
    if (pb.shaderKind !== 'vertex') {
      throw new Error(`ShaderHelper.resolveVertexPosition(): must be called at vertex stage`);
    }
    if (!pb.getGlobalScope().$getVertexAttrib('position')) {
      pb.getGlobalScope().$inputs.Z_pos = pb.vec3().attrib('position');
    }
    const that = this;
    const params =
      scope[that.SKIN_MATRIX_NAME] && scope[that.SKIN_PREV_MATRIX_NAME]
        ? [pb.mat4('skinMatrix'), pb.mat4('prevSkinMatrix')]
        : scope[that.SKIN_MATRIX_NAME]
          ? [pb.mat4('skinMatrix')]
          : [];
    pb.func('Z_resolveVertexPosition', params, function () {
      this.$l.opos = this.$getVertexAttrib('position')!.xyz;
      if (that.hasMorphing(scope)) {
        this.opos = pb.add(this.opos, that.calculateMorphDelta(this, MORPH_TARGET_POSITION).xyz);
      }
      if (this.skinMatrix) {
        this.$l.pos = pb.mul(this.skinMatrix, pb.vec4(this.opos, 1)).xyz;
      } else {
        this.$l.pos = this.opos;
      }
      const prevUnjitteredVPMatrix = that.getPrevUnjitteredViewProjectionMatrix(this);
      if (prevUnjitteredVPMatrix) {
        this.$l.unjitteredVPMatrix = that.getUnjitteredViewProjectionMatrix(this);
        this.$l.worldPos = pb.mul(that.getWorldMatrix(this), pb.vec4(this.pos, 1));
        if (this.prevSkinMatrix) {
          this.$l.prevWorldPos = pb.mul(
            that.getPrevWorldMatrix(this),
            pb.mul(this.prevSkinMatrix, pb.vec4(this.opos, 1))
          );
        } else {
          this.$l.prevWorldPos = pb.mul(that.getPrevWorldMatrix(this), pb.vec4(this.pos, 1));
        }
        this.$outputs.zMotionVectorPosCurrent = pb.mul(this.unjitteredVPMatrix, this.worldPos);
        this.$outputs.zMotionVectorPosPrev = pb.mul(prevUnjitteredVPMatrix, this.prevWorldPos);
      }
      this.$return(this.pos);
    });
    return (
      scope[that.SKIN_MATRIX_NAME] && scope[that.SKIN_PREV_MATRIX_NAME]
        ? scope.Z_resolveVertexPosition(scope[that.SKIN_MATRIX_NAME], scope[that.SKIN_PREV_MATRIX_NAME])
        : scope[that.SKIN_MATRIX_NAME]
          ? scope.Z_resolveVertexPosition(scope[that.SKIN_MATRIX_NAME])
          : scope.Z_resolveVertexPosition()
    ) as PBShaderExp;
  }
  /**
   * Calculates the vertex position of type vec3 in object space as of the previous frame
   *
   * @remarks
   * A skinned vertex takes the previous bone matrices, which are only set up in passes that
   * output motion vectors; without them this is {@link ShaderHelper.resolveVertexPosition}.
   * Morph targets keep their current weights, as in the motion vector of the vertex itself.
   * Unlike {@link ShaderHelper.resolveVertexPosition}, this does not write the motion vector.
   *
   * @param scope - Current shader scope
   * @returns The previous vertex position in object space
   */
  static resolvePrevVertexPosition(scope: PBInsideFunctionScope): PBShaderExp {
    const pb = scope.$builder;
    if (pb.shaderKind !== 'vertex') {
      throw new Error(`ShaderHelper.resolvePrevVertexPosition(): must be called at vertex stage`);
    }
    const that = this;
    const skinMatrix = scope[that.SKIN_MATRIX_NAME] as PBShaderExp;
    const prevSkinMatrix = scope[that.SKIN_PREV_MATRIX_NAME] as PBShaderExp;
    if (skinMatrix && !prevSkinMatrix) {
      return this.resolveVertexPosition(scope);
    }
    if (!pb.getGlobalScope().$getVertexAttrib('position')) {
      pb.getGlobalScope().$inputs.Z_pos = pb.vec3().attrib('position');
    }
    const morphing = that.hasMorphing(scope);
    pb.func('Z_resolvePrevVertexPosition', prevSkinMatrix ? [pb.mat4('prevSkinMatrix')] : [], function () {
      this.$l.opos = this.$getVertexAttrib('position')!.xyz;
      if (morphing) {
        this.opos = pb.add(this.opos, that.calculateMorphDelta(this, MORPH_TARGET_POSITION).xyz);
      }
      this.$return(prevSkinMatrix ? pb.mul(this.prevSkinMatrix, pb.vec4(this.opos, 1)).xyz : this.opos);
    });
    return (
      prevSkinMatrix ? scope.Z_resolvePrevVertexPosition(prevSkinMatrix) : scope.Z_resolvePrevVertexPosition()
    ) as PBShaderExp;
  }
  /**
   * Resolve motion vector
   *
   * @param scope - Current shader scope
   * @param worldPos - Current object position in world space
   * @param prevWorldPos - Previous object position in world space
   */
  static resolveMotionVector(scope: PBInsideFunctionScope, worldPos: PBShaderExp, prevWorldPos: PBShaderExp) {
    const that = this;
    const pb = scope.$builder;
    const prevUnjitteredVPMatrix = that.getPrevUnjitteredViewProjectionMatrix(scope);
    if (prevUnjitteredVPMatrix) {
      const unjitteredVPMatrix = that.getUnjitteredViewProjectionMatrix(scope);
      scope.$outputs.zMotionVectorPosCurrent = pb.mul(unjitteredVPMatrix, pb.vec4(worldPos.xyz, 1));
      scope.$outputs.zMotionVectorPosPrev = pb.mul(prevUnjitteredVPMatrix, pb.vec4(prevWorldPos.xyz, 1));
    }
  }
  /**
   * Gets the skinning matrix in the vertex shader, if the mesh being drawn is skinned.
   *
   * @remarks
   * Lets a material apply the same skinning transform to its own uniform-supplied
   * object-space vectors that {@link ShaderHelper.resolveVertexNormal} applies to
   * the normal attribute, so such vectors stay attached to the deforming mesh.
   *
   * @param scope - Current shader scope, must be vertex stage
   * @returns The skinning matrix of type mat4, or null when the mesh is not skinned
   */
  static getSkinMatrix(scope: PBInsideFunctionScope): PBShaderExp | null {
    return (scope[this.SKIN_MATRIX_NAME] as PBShaderExp) ?? null;
  }
  /**
   * Calculates the normal vector of type vec3 in object space
   *
   * @param scope - Current shader scope
   * @param normal - Vertex normal input, must be type of vec3, null if no vertex normal input
   * @param skinMatrix - The skinning matrix if there is skeletal animation, otherwise null
   * @returns The calculated normal vector in object space, or null if normal is null
   */
  static resolveVertexNormal(scope: PBInsideFunctionScope, normal?: PBShaderExp) {
    const pb = scope.$builder;
    if (pb.shaderKind !== 'vertex') {
      throw new Error(`ShaderHelper.resolveVertexNormal(): must be called in vertex stage`);
    }
    const funcScope = pb.getCurrentFunctionScope();
    if (!funcScope || !funcScope.$isMain()) {
      throw new Error(`ShaderHelper.resolveVertexNormal(): must be called at entry function`);
    }
    const useVertexAttrib = !normal;
    if (useVertexAttrib && scope[this.RESOLVED_VERTEX_NORMAL_NAME]) {
      return scope[this.RESOLVED_VERTEX_NORMAL_NAME] as PBShaderExp;
    }
    if (!normal) {
      if (!scope.$getVertexAttrib('normal')) {
        scope.$inputs.Z_normal = pb.vec3().attrib('normal');
      }
      normal = scope.$getVertexAttrib('normal')!;
    }
    if (this.hasMorphing(scope)) {
      normal = this.calculateMorphDirectionByDisplacement(scope, normal, MORPH_TARGET_NORMAL);
    }
    let resolvedNormal = normal;
    if (scope[this.SKIN_MATRIX_NAME]) {
      resolvedNormal = pb.mul(scope[this.SKIN_MATRIX_NAME], pb.vec4(normal, 0)).xyz as PBShaderExp;
    }
    if (useVertexAttrib) {
      scope.$l[this.RESOLVED_VERTEX_NORMAL_NAME] = resolvedNormal;
      resolvedNormal = scope[this.RESOLVED_VERTEX_NORMAL_NAME];
    }
    return resolvedNormal;
  }
  /**
   * Calculates the tangent vector of type vec3 in object space
   *
   * @param scope - Current shader scope
   * @param tangent - Vertex tangent input, must be type of vec4, null if no vertex tangent input
   * @param skinMatrix - The skinning matrix if there is skeletal animation, otherwise null
   * @returns The calculated tangent vector of type vec4 in object space, or null if tangent is null
   */
  static resolveVertexTangent(scope: PBInsideFunctionScope, tangent?: PBShaderExp) {
    const pb = scope.$builder;
    if (pb.shaderKind !== 'vertex') {
      throw new Error(`ShaderHelper.resolveVertexTangent(): must be called in vertex stage`);
    }
    const funcScope = pb.getCurrentFunctionScope();
    if (!funcScope || !funcScope.$isMain()) {
      throw new Error(`ShaderHelper.resolveVertexTangent(): must be called at entry function`);
    }
    if (!tangent) {
      if (!scope.$getVertexAttrib('tangent')) {
        scope.$inputs.Z_tangent = pb.vec4().attrib('tangent');
      }
      tangent = scope.$getVertexAttrib('tangent')!;
    }
    if (this.hasMorphing(scope)) {
      tangent = pb.vec4(
        this.calculateMorphDirectionByDisplacement(scope, tangent.xyz, MORPH_TARGET_TANGENT),
        tangent.w
      );
    }
    if (scope[this.SKIN_MATRIX_NAME]) {
      tangent = pb.vec4(
        pb.mul(scope[this.SKIN_MATRIX_NAME], pb.vec4(tangent.xyz, 0)).xyz,
        tangent.w
      ) as PBShaderExp;
    }
    if (this.hasMorphing(scope) && scope.$getVertexAttrib('normal')) {
      const resolvedNormal = scope[this.RESOLVED_VERTEX_NORMAL_NAME] ?? this.resolveVertexNormal(scope);
      tangent = pb.vec4(this.orthogonalizeMorphedTangent(scope, resolvedNormal, tangent.xyz), tangent.w);
    }
    return tangent;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the world matrix of current object to be drawn
   * @param scope - Current shader scope
   * @returns The world matrix of current object to be drawn
   */
  /**
   * Dither amount of the instance being drawn, written by GPU instance culling into the w of the
   * framestamp vector of its instance data: 0 drawn whole, toward 1 fading out, from -1 fading in.
   * See Mesh.drawDistanceFade. Vertex stage, instanced draws only.
   * @internal
   */
  static getInstanceLodDither(scope: PBInsideFunctionScope) {
    return this.getInstancedUniform(scope, 4).w as PBShaderExp;
  }
  static getWorldMatrix(scope: PBInsideFunctionScope) {
    const pb = scope.$builder;
    return (scope[UNIFORM_NAME_WORLD_MATRIX] ??
      pb.mat4(
        this.getInstancedUniform(scope, 0),
        this.getInstancedUniform(scope, 1),
        this.getInstancedUniform(scope, 2),
        this.getInstancedUniform(scope, 3)
      )) as PBShaderExp;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the world matrix at previous frame of current object to be drawn
   * @param scope - Current shader scope
   * @returns The world matrix at previous frame of current object to be drawn
   */
  static getPrevWorldMatrix(scope: PBInsideFunctionScope) {
    const pb = scope.$builder;
    const that = this;
    const framestamp = this.getFramestamp(scope);
    if (scope[UNIFORM_NAME_WORLD_MATRIX]) {
      if (pb.getDevice().type === 'webgpu') {
        pb.func('Z_getPrevWorldMatrix', [pb.int('framestamp')], function () {
          this.$if(pb.equal(this.framestamp, this[UNIFORM_NAME_PREV_WORLD_MATRXI_FRAME]), function () {
            this.$return(this[UNIFORM_NAME_PREV_WORLD_MATRIX]);
          }).$else(function () {
            this.$return(this[UNIFORM_NAME_WORLD_MATRIX]);
          });
        });
        return scope.Z_getPrevWorldMatrix(framestamp);
      } else {
        return scope.$choice(
          pb.equal(framestamp, scope[UNIFORM_NAME_PREV_WORLD_MATRXI_FRAME]),
          scope[UNIFORM_NAME_PREV_WORLD_MATRIX],
          scope[UNIFORM_NAME_WORLD_MATRIX]
        );
      }
    } else {
      pb.func('Z_getPrevWorldMatrix', [pb.int('framestamp')], function () {
        this.$l.prevFrame = pb.floatBitsToInt(that.getInstancedUniform(this, 4).x);
        this.$l.index = this.$choice(pb.equal(this.framestamp, this.prevFrame), pb.int(5), pb.int(0));
        this.$return(
          pb.mat4(
            that.getInstancedUniform(scope, this.index),
            that.getInstancedUniform(scope, pb.add(this.index, 1)),
            that.getInstancedUniform(scope, pb.add(this.index, 2)),
            that.getInstancedUniform(scope, pb.add(this.index, 3))
          )
        );
      });
      return scope.Z_getPrevWorldMatrix(framestamp) as PBShaderExp;
    }
  }
  /**
   * Gets the instance uniform value of type vec4 by uniform index
   * @param scope - Current shader scope
   * @returns instance uniform value
   */
  static getInstancedUniform(scope: PBInsideFunctionScope, uniformIndex: number | PBShaderExp) {
    const pb = scope.$builder;
    return scope[UNIFORM_NAME_INSTANCE_DATA].at(
      pb.add(
        pb.mul(scope[UNIFORM_NAME_INSTANCE_DATA_STRIDE], pb.uint(scope.$builtins.instanceIndex)),
        scope[UNIFORM_NAME_INSTANCE_DATA_OFFSET],
        pb.uint(uniformIndex)
      )
    ) as PBShaderExp;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the normal matrix of current object to be drawn
   *
   * @param scope - Current shader scope
   * @returns The normal matrix of current object to be drawn
   */
  static getNormalMatrix(scope: PBInsideFunctionScope) {
    return this.getWorldMatrix(scope);
  }
  /**
   * Vertex shader drawable stuff
   *
   * @param scope - Current shader scope
   * @param skinning - true if skinning is used, otherwise false.
   * @param instanced - true if instancing is used, otherwise false.
   */
  static vertexShaderDrawableStuff(
    scope: PBGlobalScope,
    skinning: boolean,
    morphing: boolean,
    instanced: boolean
  ): void {
    const pb = scope.$builder;
    if (instanced) {
      scope[UNIFORM_NAME_INSTANCE_DATA_STRIDE] = pb.uint().uniform(1);
      scope[UNIFORM_NAME_INSTANCE_DATA_OFFSET] = pb.uint().uniform(1);
      scope[UNIFORM_NAME_INSTANCE_DATA] = pb.vec4[65536 >> 4]().uniformBuffer(3);
    } else {
      scope[UNIFORM_NAME_WORLD_MATRIX] = pb.mat4().uniform(1);
      scope[UNIFORM_NAME_PREV_WORLD_MATRIX] = pb.mat4().uniform(1);
      scope[UNIFORM_NAME_PREV_WORLD_MATRXI_FRAME] = pb.int().uniform(1);
      scope[UNIFORM_NAME_OBJECT_COLOR] = pb.vec4().uniform(1);
    }
    if (skinning) {
      scope[UNIFORM_NAME_BONE_MATRICES] = pb.tex2D().uniform(1).sampleType('unfilterable-float');
      scope[UNIFORM_NAME_BONE_INV_BIND_MATRIX] = pb.mat4().uniform(1);
      scope[UNIFORM_NAME_BONE_TEXTURE_SIZE] = pb.vec2().uniform(1);
      if (!instanced) {
        scope[UNIFORM_NAME_SKIN_PALETTE_BASE] = pb.float().uniform(1);
      }
      scope[UNIFORM_NAME_SKIN_INFLUENCE_DATA] = pb.tex2D().uniform(1).sampleType('unfilterable-float');
      scope[UNIFORM_NAME_SKIN_INFLUENCE_INFO] = pb.vec4().uniform(1);
    }
    if (morphing) {
      scope[UNIFORM_NAME_MORPH_DATA] = pb.tex2D().uniform(1).sampleType('unfilterable-float');
      scope[UNIFORM_NAME_MORPH_INFO] =
        pb.vec4[1 + MORPH_WEIGHTS_VECTOR_COUNT * 2 + MORPH_ATTRIBUTE_VECTOR_COUNT]().uniformBuffer(1);
    }
  }
  /** @internal */
  static prepareVertexShaderCommon(pb: ProgramBuilder, ctx: DrawContext) {
    this.vertexShaderDrawableStuff(
      pb.getGlobalScope(),
      !!(ctx.materialFlags & MaterialVaryingFlags.SKIN_ANIMATION),
      !!(ctx.materialFlags & MaterialVaryingFlags.MORPH_ANIMATION),
      !!(ctx.materialFlags & MaterialVaryingFlags.INSTANCING)
    );
  }
  /** @internal */
  static setCameraUniforms(bindGroup: BindGroup, ctx: DrawContext, camera: Camera, linear: boolean) {
    const pos = camera.getWorldPosition();
    const useJitter =
      ctx.motionVectors &&
      ctx.renderPass!.type !== RENDER_PASS_TYPE_SHADOWMAP &&
      ctx.renderPass!.type !== RENDER_PASS_TYPE_OBJECT_COLOR &&
      ctx.renderPass!.type !== RENDER_PASS_TYPE_VOXELIZE &&
      ctx.renderPass!.type !== RENDER_PASS_TYPE_CAPTURE;
    const cameraStruct = {
      position: new Vector4(pos.x, pos.y, pos.z, 0),
      renderSize: new Vector2(ctx.renderWidth, ctx.renderHeight),
      viewProjectionMatrix: useJitter ? camera.jitteredVPMatrix : camera.viewProjectionMatrix,
      unjitteredVPMatrix: camera.viewProjectionMatrix,
      jitteredInvVPMatrix: useJitter ? camera.jitteredInvVPMatrix : camera.invViewProjectionMatrix,
      jitterValue: camera.jitterValue,
      invViewProjectionMatrix: camera.invViewProjectionMatrix,
      projectionMatrix: camera.getProjectionMatrix(),
      invProjectionMatrix: camera.getInvProjectionMatrix(),
      viewMatrix: camera.viewMatrix,
      worldMatrix: camera.worldMatrix,
      params: new Vector4(camera.getNearPlane(), camera.getFarPlane(), ctx.flip ? -1 : 1, linear ? 0 : 1),
      shadowDebugCascades: camera.shadowDebugCascades ? 1 : 0,
      frameDeltaTime: ctx.device.frameInfo.elapsedFrame * 0.001,
      elapsedTime: ctx.device.frameInfo.elapsedOverall * 0.001,
      preExposure: this.getPreExposure(ctx),
      framestamp: ctx.device.frameInfo.frameCounter,
      // The depth prepass and the light pass alike, so alpha tested coverage matches between them
      mipBias: useJitter ? this.getTextureMipBias(ctx) : 0
    } as any;
    if (this.hasPrevVPMatrix(ctx)) {
      cameraStruct.prevUnjitteredVPMatrix = camera.prevVPMatrix;
    }
    if (ctx.renderPass!.type === RENDER_PASS_TYPE_LIGHT) {
      if (ctx.linearDepthTexture) {
        bindGroup.setTexture(UNIFORM_NAME_LINEAR_DEPTH_MAP, ctx.linearDepthTexture);
        bindGroup.setValue(
          UNIFORM_NAME_LINEAR_DEPTH_MAP_SIZE,
          new Vector2(ctx.linearDepthTexture.width, ctx.linearDepthTexture.height)
        );
      }
      if (ctx.sceneColorTexture) {
        bindGroup.setTexture(UNIFORM_NAME_SCENE_COLOR_MAP, ctx.sceneColorTexture);
        bindGroup.setValue(
          UNIFORM_NAME_SCENE_COLOR_MAP_SIZE,
          new Vector2(ctx.sceneColorTexture.width, ctx.sceneColorTexture.height)
        );
      }
      if (ctx.prevSceneColorTexture) {
        bindGroup.setTexture(UNIFORM_NAME_PREV_SCENE_COLOR_MAP, ctx.prevSceneColorTexture);
        bindGroup.setValue(UNIFORM_NAME_PREV_SCENE_COLOR_SCALE, camera.historyPreExposureCorrection);
      }
      if (ctx.HiZTexture) {
        bindGroup.setTexture(UNIFORM_NAME_HIZ_DEPTH_MAP, ctx.HiZTexture, fetchSampler('clamp_nearest'));
        bindGroup.setValue(
          UNIFORM_NAME_HIZ_DEPTH_MAP_INFO,
          new Vector4(ctx.HiZTexture.width, ctx.HiZTexture.height, ctx.HiZTexture.mipLevelCount, 0)
        );
      }
    }
    bindGroup.setValue('camera', cameraStruct);
  }
  /** @internal */
  static setLightUniformsShadowMap(bindGroup: BindGroup, ctx: DrawContext, light: PunctualLight) {
    if (light) {
      const shadowMapParams = ctx.shadowMapInfo!.get(light)!;
      bindGroup.setValue('light', {
        positionAndRange: light.positionAndRange,
        directionCutoff: light.directionAndCutoff,
        viewMatrix: light.viewMatrix,
        depthBias: shadowMapParams.depthBiasValues[0],
        implParams: shadowMapParams.impl!.getParams(this._lightUniformShadow.implParams),
        // The shadow projection, not the light's own type: a rect light renders a point light's
        // cube, so its casters must write the point light's radial depth.
        lightType: shadowMapParams.lightType
      });
      shadowMapParams.impl?.applyCasterUniforms(bindGroup, shadowMapParams);
    }
  }
  /** @internal */
  static setFogUniforms(
    bindGroup: BindGroup,
    withAerialPerspective: number,
    fogType: number,
    additive: number,
    atmosphereParams: AtmosphereParams,
    heightFogParams: HeightFogParams,
    aerialPerspectiveLUT: Texture2D,
    skyDistantLightLUT: Texture2D,
    skyLightCubemap: TextureCube,
    volumetricFog?: Nullable<VolumetricFogResult>
  ) {
    this._fogUniforms.withAerialPerspective = withAerialPerspective;
    this._fogUniforms.fogType = fogType;
    this._fogUniforms.additive = additive;
    this._fogUniforms.atmosphereParams = atmosphereParams;
    this._fogUniforms.heightFogParams = heightFogParams;
    bindGroup.setValue('fog', this._fogUniforms);
    bindGroup.setTexture(UNIFORM_NAME_AERIALPERSPECTIVE_LUT, aerialPerspectiveLUT);
    bindGroup.setTexture(UNIFORM_NAME_SKYDISTANTLIGHT_LUT, skyDistantLightLUT);
    bindGroup.setTexture(UNIFORM_NAME_FOG_SKYLIGHT_CUBEMAP, skyLightCubemap);
    if (volumetricFog) {
      bindGroup.setTexture(UNIFORM_NAME_VOLUMETRIC_FOG, volumetricFog.integrated);
      bindGroup.setValue(UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS, volumetricFog.uniforms);
    }
  }
  /**
   * @internal
   * Sets the local fog volumes of the view for a light pass whose materials composite them, see
   * MaterialVaryingFlags.LOCAL_FOG_VOLUME.
   */
  static setLocalFogVolumeUniforms(bindGroup: BindGroup, ctx: DrawContext, data: LocalFogVolumeViewData) {
    setLocalFogVolumeUniforms(bindGroup, data, getLocalFogVolumeMaterialSkyMode(ctx) === 'uniform');
  }
  /**
   * @internal
   *
   * Camera pre-exposure factor for scene-linear lighting quantities.
   *
   * @remarks
   * Physical lighting authors light intensities in photometric units (lux, candela, cd/m²), whose
   * magnitudes (~1e5 for daylight) neither fit an rgba16f render target nor leave usable headroom
   * for specular highlights. Following Filament, the camera exposure is folded into every light
   * quantity on the CPU so the HDR target stays near 1.0 and downstream passes need no unit
   * awareness. With auto exposure it follows the adapted exposure, see Camera.preExposure. Legacy
   * returns 1 so its uploads stay byte-identical.
   */
  static getPreExposure(ctx: DrawContext) {
    // The voxelize pass writes the global illumination's caches, kept at a fixed exposure
    if (ctx.renderPass?.type === RENDER_PASS_TYPE_VOXELIZE) {
      return getGICacheExposure(ctx.scene.lightingMode);
    }
    return ctx.scene.lightingMode === 'physical' ? ctx.camera.preExposure : 1;
  }
  /**
   * @internal
   *
   * Light color/intensity vector with the camera pre-exposure folded into the intensity component.
   *
   * @remarks
   * Only the intensity (`w`) is scaled; the color stays untouched. The light's own cached vector
   * is never mutated because it is shared across every camera rendering the scene.
   */
  static getPreExposedColorIntensity(light: PunctualLight, ctx: DrawContext, out?: Vector4) {
    const src = light.diffuseAndIntensity;
    const result = out ?? new Vector4();
    result.setXYZW(src.x, src.y, src.z, src.w * this.getPreExposure(ctx));
    return result;
  }
  /**
   * @internal
   *
   * Environment lighting scale uploaded as `light.envLightStrength`.
   *
   * @remarks
   * Legacy uses the unitless {@link EnvLightWrapper.strength}.
   *
   * Physical returns the ratio that converts the cached sky bake from its fixed storage exposure
   * (`SkyRenderer.PHYSICAL_BAKE_EXPOSURE`) to the live camera exposure. Every environment source is
   * normalized into that one space before it reaches the IBL -- the scattering atmosphere emits
   * photometric luminance, authored 0..1 skyboxes/panoramas are lifted by
   * {@link EnvLightWrapper.intensity} -- so no pass consuming `envLightStrength` has to know the
   * sky type.
   *
   * The bake cannot simply hold raw cd/m²: the environment cubemap is `rg11b10uf`/`rgba16f` and a
   * daylight sun overflows it to Inf, which `prefilterCubemap` then spreads across the whole IBL.
   *
   * {@link EnvLightWrapper.strength} multiplies the result in both modes. It is the only per-frame
   * dimmer for environment lighting: the photometric `intensity` reaches the image solely through
   * the cached bake, and a `scatter` sky does not even consult it (its brightness comes from the
   * sun), so without this factor there would be no way to turn the IBL down without re-baking.
   */
  static getEnvLightLuminance(ctx: DrawContext) {
    const env = ctx.env;
    if (!env) {
      return 0;
    }
    const strength = env.light.strength ?? 0;
    return ctx.scene.lightingMode === 'physical'
      ? (this.getPreExposure(ctx) / PHYSICAL_BAKE_EXPOSURE) * strength
      : strength;
  }
  /** @internal */
  static setLightUniforms(bindGroup: BindGroup, ctx: DrawContext, clusteredLight: ClusteredLight) {
    const envLightStrength = this.getEnvLightLuminance(ctx);
    const lightIndexTexture = clusteredLight.lightIndexTexture;
    bindGroup.setValue('light', {
      sunDir: ctx.sunLight ? ctx.sunLight.directionAndCutoff.xyz().scaleBy(-1) : this.defaultSunDir,
      clusterParams: clusteredLight.clusterParam,
      countParams: clusteredLight.countParam,
      globalLights: clusteredLight.globalLights,
      envLightStrength,
      envLightSpecularStrength: ctx.env!.light.specularStrength ?? 1,
      lightIndexTexSize: clusteredLight.lightIndexTexSize,
      clusterOrtho: clusteredLight.orthographic ? 1 : 0,
      ...(ctx.screenSpaceShadowMask ? { numShadowLights: clusteredLight.numShadowLights } : {})
    });
    bindGroup.setBuffer(UNIFORM_NAME_LIGHT_BUFFER, clusteredLight.lightBuffer!);
    if (this.usesClusterLightLists()) {
      bindGroup.setBuffer(UNIFORM_NAME_CLUSTER_GRID, clusteredLight.clusterGridBuffer!);
      bindGroup.setBuffer(UNIFORM_NAME_CLUSTER_LIGHT_LIST, clusteredLight.lightListBuffer!);
    } else {
      bindGroup.setTexture(UNIFORM_NAME_LIGHT_INDEX_TEXTURE, lightIndexTexture!);
    }
    if (ctx.screenSpaceShadowMask) {
      // The mask array is declared for the clustered light pass whenever the flag is
      // on (keyed into the global bind group hash). When there are no shadow lights
      // this frame the mask is never sampled, but a valid array texture must still
      // be bound: fall back to a 1x1 dummy.
      bindGroup.setTexture(
        UNIFORM_NAME_SHADOW_MASK,
        ctx.shadowMaskTexture ?? this.getDummyShadowMask(ctx.device),
        fetchSampler('clamp_nearest_nomip')
      );
    }
    if (ctx.transmissionThickness) {
      // Falls back to a white dummy, not the shadow mask's zero one: 0 encodes
      // maximum optical depth here, which would read as full transmission.
      bindGroup.setTexture(
        UNIFORM_NAME_TRANSMISSION_THICKNESS,
        ctx.transmissionThicknessTexture ?? this.getDummyTransmissionThickness(ctx.device),
        fetchSampler('clamp_nearest')
      );
    }
    bindGroup.setTexture(UNIFORM_NAME_BAKED_SKY_MAP, ctx.scene.env.sky.getBakedSkyTexture(ctx));
    if (this.usesWaterCaustics(ctx)) {
      this.setWaterCausticUniforms(bindGroup, ctx);
    }
    if (this.usesCloudShadow(ctx)) {
      this.setCloudShadowUniforms(bindGroup, ctx);
    }
    if (ctx.drawEnvLight) {
      ctx.env!.light.envLight.updateBindGroup(bindGroup, ctx);
    }
  }
  /**
   * Whether the pass being built modulates its light with the water caustic map.
   *
   * True for every light pass of a frame that produced a map; which light the
   * caustics actually attach to is decided per-fragment by
   * {@link ShaderHelper.calculateWaterCaustic}. Both the shader variant hash and
   * the global bind group hash fold this in, so a program that declares the
   * caustic uniforms is always paired with a bind group that supplies them.
   *
   * Deliberately a function of the draw context alone, with no material input.
   * The caustic uniforms sit in the global bind group, whose layout is built
   * once per {@link DrawContext.renderPassHash} and shared by every material in
   * the pass, so the declarations have to be uniform across the pass. A material
   * that must not receive caustics - water itself - opts out of the sampling
   * instead, through `receivesWaterCaustics()`; the uniforms stay declared and
   * simply go unread.
   *
   * @param ctx - Current draw context.
   * @returns True when the caustic uniforms take part in this pass.
   * @internal
   */
  /**
   * The scene's signed distance field as light-pass materials see it, or null
   * when it is off or cannot be built (WebGL2). Part of the light pass's global
   * bind group and shader variant hashes.
   * @internal
   */
  static getSceneSDF(ctx: DrawContext): Nullable<GlobalSDF> {
    if (ctx.renderPass?.type !== RENDER_PASS_TYPE_LIGHT || !ctx.scene?.sdf.enabled) {
      return null;
    }
    return ctx.scene.sdf.global;
  }
  /**
   * Declares the scene signed distance field in a material's bind group, when
   * the scene has one for this draw ({@link ShaderHelper.getSceneSDF}).
   * Opt-in per material, so the textures it binds only count against the
   * shaders that read them. Bind it with {@link ShaderHelper.applySceneSDF}.
   *
   * @returns Whether it was declared; without it, fall back to something else.
   */
  static declareSceneSDF(scope: PBGlobalScope, ctx: DrawContext, group: number): boolean {
    const sdf = this.getSceneSDF(ctx);
    if (!sdf) {
      return false;
    }
    declareGlobalSDFUniforms(scope, group, sdf.levels);
    declareDynamicSDFUniforms(scope, group);
    sceneSDFLevels.set(scope.$builder, sdf.levels);
    return true;
  }
  /**
   * Binds what {@link ShaderHelper.declareSceneSDF} declared. The values change
   * every frame (the clipmap follows the camera, dynamic meshes move), so call
   * it from `applyUniforms` on every draw, not from `applyUniformValues`, which
   * only runs when the material itself changed.
   */
  static applySceneSDF(bindGroup: BindGroup, ctx: DrawContext) {
    this.getSceneSDF(ctx)?.applyBindGroup(bindGroup);
  }
  /** Whether {@link ShaderHelper.declareSceneSDF} declared the field in this program. */
  static hasSceneSDF(scope: PBInsideFunctionScope): boolean {
    return !!scope[GLOBAL_SDF_TEXTURE];
  }
  /**
   * Signed distance in world units from a world position to the scene's
   * geometry: static meshes and terrain from the global clipmap, merged with
   * the nearest dynamic meshes at their current transforms. Negative inside.
   * Only valid when {@link ShaderHelper.hasSceneSDF} is true.
   *
   * Near surfaces the value is accurate to a fraction of the finest voxel
   * (0.25 m by default); farther away it is a lower bound clamped to a few
   * voxels of the level covering the point, safe for sphere tracing.
   */
  static sampleSceneSDF(scope: PBInsideFunctionScope, worldPos: PBShaderExp): PBShaderExp {
    const levels = sceneSDFLevels.get(scope.$builder);
    if (!levels) {
      throw new Error('ShaderHelper.sampleSceneSDF(): the scene SDF is not bound in this program');
    }
    return sampleSceneSDF(scope, worldPos, levels);
  }
  /**
   * Whether the light pass being built shades the sun with the volumetric cloud shadow map.
   * Folded into both light pass hashes, like {@link ShaderHelper.usesWaterCaustics}.
   * @internal
   */
  static usesCloudShadow(ctx: DrawContext): boolean {
    return (
      !!ctx.cloudShadowTexture && !!ctx.cloudShadowUniforms && ctx.renderPass?.type === RENDER_PASS_TYPE_LIGHT
    );
  }
  /** @internal */
  static declareCloudShadowUniforms(pb: ProgramBuilder) {
    const scope = pb.getGlobalScope();
    const cloudShadowStruct = pb.defineStruct([
      pb.vec4('rowU'),
      pb.vec4('rowV'),
      pb.vec4('rowDepth'),
      // (direction the light travels, far depth km)
      pb.vec4('lightDir'),
      // (on surface strength, 0, 0, 0)
      pb.vec4('params')
    ]);
    scope[UNIFORM_NAME_CLOUD_SHADOW_PARAMS] = cloudShadowStruct().uniform(0);
    // Bilinear and clamped: receivers outside the map read its border
    scope[UNIFORM_NAME_CLOUD_SHADOW_MAP] = pb
      .tex2D()
      .uniform(0)
      .withSampler(getSamplerOptions('clamp_linear_nomip'));
  }
  /** @internal */
  static setCloudShadowUniforms(bindGroup: BindGroup, ctx: DrawContext) {
    this.bindCloudShadow(
      bindGroup,
      ctx.cloudShadowTexture!,
      ctx.cloudShadowUniforms!,
      ctx.cloudShadowSurfaceStrength ?? 1
    );
  }
  /**
   * Binds what {@link ShaderHelper.declareCloudShadowUniforms} declared.
   * @internal
   */
  static bindCloudShadow(
    bindGroup: BindGroup,
    texture: Texture2D,
    u: Immutable<CloudShadowUniforms>,
    surfaceStrength: number
  ) {
    bindGroup.setValue(UNIFORM_NAME_CLOUD_SHADOW_PARAMS, {
      rowU: u.rowU,
      rowV: u.rowV,
      rowDepth: u.rowDepth,
      lightDir: u.lightDir,
      params: new Vector4(surfaceStrength, 0, 0, 0)
    });
    bindGroup.setTexture(UNIFORM_NAME_CLOUD_SHADOW_MAP, texture, fetchSampler('clamp_linear_nomip'));
  }
  /**
   * Whether a directional light travelling along `lightDirection` is the one the cloud shadow map
   * declared by {@link ShaderHelper.declareCloudShadowUniforms} was traced for.
   * @internal
   */
  static isCloudShadowLight(scope: PBInsideFunctionScope, lightDirection: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    return pb.greaterThanEqual(
      pb.dot(lightDirection, scope[UNIFORM_NAME_CLOUD_SHADOW_PARAMS].lightDir.xyz),
      0.999
    );
  }
  /**
   * Cloud shadow of the sun at a world position from the map
   * {@link ShaderHelper.declareCloudShadowUniforms} declared, with the on-surface strength
   * applied, for a pass that already knows it shades the sun.
   * @internal
   */
  static sampleCloudShadow(scope: PBInsideFunctionScope, worldPos: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    const funcName = 'Z_sampleCloudShadow';
    pb.func(funcName, [pb.vec3('worldPos')], function () {
      this.$l.cs = this[UNIFORM_NAME_CLOUD_SHADOW_PARAMS];
      this.$l.uv = pb.vec2(
        pb.add(pb.dot(this.cs.rowU.xyz, this.worldPos), this.cs.rowU.w),
        pb.add(pb.dot(this.cs.rowV.xyz, this.worldPos), this.cs.rowV.w)
      );
      this.$l.sampleDepthKm = pb.clamp(
        pb.add(pb.dot(this.cs.rowDepth.xyz, this.worldPos), this.cs.rowDepth.w),
        0,
        this.cs.lightDir.w
      );
      // (front depth km, mean extinction 1/m, max optical depth)
      this.$l.data = pb.textureSampleLevel(this[UNIFORM_NAME_CLOUD_SHADOW_MAP], this.uv, 0).rgb;
      this.$l.opticalDepth = pb.min(
        this.data.z,
        pb.mul(this.data.y, pb.max(0, pb.sub(this.sampleDepthKm, this.data.x)), 1000)
      );
      this.$l.transmittance = pb.clamp(pb.exp(pb.neg(this.opticalDepth)), 0, 1);
      this.$return(pb.mix(1, this.transmittance, this.cs.params.x));
    });
    return pb.getGlobalScope()[funcName](worldPos) as PBShaderExp;
  }
  /**
   * Volumetric cloud shadow of the sun at a world position, with the on-surface strength applied;
   * 1 for every other light.
   *
   * @param lightDirection - Direction the light travels, i.e. `directionAndCutoff.xyz`.
   * @returns A float multiplier, or null when this pass has no cloud shadow.
   * @internal
   */
  static calculateCloudShadow(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    lightType: PBShaderExp,
    lightDirection: PBShaderExp,
    ctx: DrawContext
  ): Nullable<PBShaderExp> {
    if (!this.usesCloudShadow(ctx)) {
      return null;
    }
    const pb = scope.$builder;
    const funcName = 'Z_calculateCloudShadow';
    pb.func(funcName, [pb.vec3('worldPos'), pb.int('lightType'), pb.vec3('lightDirection')], function () {
      this.$l.cs = this[UNIFORM_NAME_CLOUD_SHADOW_PARAMS];
      // Only the sun the map was traced for
      this.$if(
        pb.or(
          pb.notEqual(this.lightType, LIGHT_TYPE_DIRECTIONAL),
          pb.lessThan(pb.dot(this.lightDirection, this.cs.lightDir.xyz), 0.999)
        ),
        function () {
          this.$return(pb.float(1));
        }
      );
      this.$return(ShaderHelper.sampleCloudShadow(this, this.worldPos));
    });
    return pb.getGlobalScope()[funcName](worldPos, lightType, lightDirection) as PBShaderExp;
  }
  static usesWaterCaustics(ctx: DrawContext): boolean {
    return !!ctx.waterCaustics && !!ctx.waterCausticLight && ctx.renderPass!.type === RENDER_PASS_TYPE_LIGHT;
  }
  /**
   * Declares the global uniforms {@link ShaderHelper.calculateWaterCaustic} reads.
   *
   * Split out of the global uniform setup so a test can build a program that
   * exercises the sampling code without standing up a whole light pass.
   *
   * @param pb - Program builder whose global scope receives the uniforms.
   * @internal
   */
  /**
   * Warps a linear caustic-map coordinate so texels concentrate near the centre.
   *
   * The map covers a fixed footprint, so its world texel size is the range
   * divided by the resolution and a range large enough to light the scene is
   * already too coarse to resolve a caustic cell. This trades the edge of the
   * map, which is far from the camera, for the middle, which is not:
   *
   * ```
   * warp(u)   = u (1 + k) / (1 + k |u|)
   * unwarp(w) = w / ((1 + k) - k |w|)
   * ```
   *
   * Texel density is `1 + k` times uniform at the centre and `1 / (1 + k)` times
   * it at the border, and `k = 0` is exactly the identity, so the pass can apply
   * this unconditionally. Both ends of `[-1, 1]` are fixed points, which is what
   * lets the warp sit inside the existing parameterisation without moving the
   * footprint the receiver gates on. The first derivative is continuous at the
   * centre; the second flips sign there, which is not visible in a pattern this
   * noisy.
   *
   * Applied per axis rather than radially: the photon grid, the map and the blur
   * are all axis-aligned, so a separable warp keeps photon `(i,j)` on texel
   * `(i,j)` for calm water and leaves the map's normalisation to 1.0 intact.
   *
   * @param scope - Current shader scope.
   * @param ndc - Linear map coordinate in `[-1, 1]`.
   * @param strength - Warp strength `k`; 0 is the identity.
   * @returns The warped coordinate, also in `[-1, 1]`.
   * @internal
   */
  static warpCausticNDC(scope: PBInsideFunctionScope, ndc: PBShaderExp, strength: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    const funcName = 'Z_warpCausticNDC';
    pb.func(funcName, [pb.vec2('ndc'), pb.float('k')], function () {
      this.$return(
        pb.div(pb.mul(this.ndc, pb.add(this.k, 1)), pb.add(pb.vec2(1), pb.mul(pb.abs(this.ndc), this.k)))
      );
    });
    return pb.getGlobalScope()[funcName](ndc, strength) as PBShaderExp;
  }
  /**
   * Inverse of {@link ShaderHelper.warpCausticNDC}.
   *
   * The denominator is `1` at the border and `1 + k` at the centre, so it stays
   * positive for any input the passes feed it - all of which come from `[-1, 1]`.
   *
   * @param scope - Current shader scope.
   * @param warped - Warped map coordinate in `[-1, 1]`.
   * @param strength - Warp strength `k`; 0 is the identity.
   * @returns The linear coordinate the warp came from.
   * @internal
   */
  static unwarpCausticNDC(
    scope: PBInsideFunctionScope,
    warped: PBShaderExp,
    strength: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    const funcName = 'Z_unwarpCausticNDC';
    pb.func(funcName, [pb.vec2('warped'), pb.float('k')], function () {
      this.$return(
        pb.div(this.warped, pb.sub(pb.vec2(pb.add(this.k, 1)), pb.mul(pb.abs(this.warped), this.k)))
      );
    });
    return pb.getGlobalScope()[funcName](warped, strength) as PBShaderExp;
  }
  /** @internal */
  static declareWaterCausticUniforms(pb: ProgramBuilder) {
    const scope = pb.getGlobalScope();
    const causticStruct = pb.defineStruct([
      pb.vec4('frameX'),
      pb.vec4('frameY'),
      pb.vec4('center'),
      pb.vec4('lightDir'),
      pb.vec4('params'),
      pb.vec4('extinction'),
      // Per water body, because the slice is shared but the water is not: each
      // has its own surface height, footprint and medium, and none of the three
      // means anything until a receiver has resolved which water is above it.
      pb.int('waterCount'),
      pb.vec4[MAX_CAUSTIC_WATERS]('waterRegions'),
      // (sigma_t.xyz, surface height)
      pb.vec4[MAX_CAUSTIC_WATERS]('waterMedia')
    ]);
    scope[UNIFORM_NAME_CAUSTIC_PARAMS] = causticStruct().uniform(0);
    // The map is single mip and read bilinearly; clamping keeps receivers
    // outside the covered area reading the border rather than wrapping.
    scope[UNIFORM_NAME_CAUSTIC_MAP] = pb
      .tex2D()
      .uniform(0)
      .withSampler(getSamplerOptions('clamp_linear_nomip'));
    // Displaced surface height per water slot, on the same slice as the map.
    // Read with the map's uv, so it shares the map's sampling.
    scope[UNIFORM_NAME_CAUSTIC_HEIGHT_MAP] = pb
      .tex2D()
      .uniform(0)
      .withSampler(getSamplerOptions('clamp_linear_nomip'));
  }
  /**
   * Attenuation the water caustics apply to one light at a world position.
   *
   * Returns the product of two effects: the caustic pattern focused by the waves,
   * and the Beer-Lambert transmittance of the water column the light travelled
   * through to reach the point. The result is 1 for any light that is not the
   * caustic light, above the surface, and outside the water region, so the caller
   * can multiply unconditionally.
   *
   * The caustic light is identified at runtime by comparing directions rather
   * than by which pass is running. Shadow-casting lights reach the opaque queue
   * through the clustered path when the screen-space shadow mask is on (the
   * default) and through a per-light additive pass when it is off; only a runtime
   * test covers both. Two directional lights pointing the same way would both
   * pick up the caustics, but they are physically the same light.
   *
   * @param scope - Current shader scope.
   * @param worldPos - World position of the shaded fragment.
   * @param lightType - The light's type constant.
   * @param lightDirection - Direction the light travels, i.e. `directionAndCutoff.xyz`.
   * @param ctx - Current draw context.
   * @returns A `vec3` multiplier, or null when this pass has no caustics.
   */
  static calculateWaterCaustic(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    lightType: PBShaderExp,
    lightDirection: PBShaderExp,
    ctx: DrawContext
  ): Nullable<PBShaderExp> {
    if (!this.usesWaterCaustics(ctx)) {
      return null;
    }
    return this.sampleWaterCaustic(scope, worldPos, lightType, lightDirection);
  }
  /**
   * {@link ShaderHelper.calculateWaterCaustic} without the pass gate.
   *
   * The gate asks whether the *light pass* has caustics, which is the right
   * question for a material and the wrong one for a standalone full-screen pass
   * that declared the same uniforms itself. Such a pass has already decided it
   * has a map; this is the sampling half on its own.
   *
   * @param scope - Current shader scope.
   * @param worldPos - World position of the shaded fragment.
   * @param lightType - The light's type constant.
   * @param lightDirection - Direction the light travels, i.e. `directionAndCutoff.xyz`.
   * @param defocus - Whether to fade the pattern's contrast by how far the point
   * is from the map's focal depth. True for a receiver surface, which is what
   * that fade describes. False for a point inside the water column: see the
   * comment on the term itself.
   * @returns A `vec3` multiplier.
   * @internal
   */
  static sampleWaterCaustic(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    lightType: PBShaderExp,
    lightDirection: PBShaderExp,
    defocus = true
  ): PBShaderExp {
    const pb = scope.$builder;
    const funcName = defocus ? 'Z_calculateWaterCaustic' : 'Z_calculateWaterCausticVolume';
    pb.func(funcName, [pb.vec3('worldPos'), pb.int('lightType'), pb.vec3('lightDirection')], function () {
      this.$l.cu = this[UNIFORM_NAME_CAUSTIC_PARAMS];
      // Only the one light the map was built for casts caustics.
      this.$if(
        pb.or(
          pb.notEqual(this.lightType, LIGHT_TYPE_DIRECTIONAL),
          pb.lessThan(pb.dot(this.lightDirection, this.cu.lightDir.xyz), 0.999)
        ),
        function () {
          this.$return(pb.vec3(1));
        }
      );
      // Project into the map: frameX/frameY are orthonormal and perpendicular to
      // the light, so the same two dot products the splat pass used invert it.
      this.$l.rel = pb.sub(this.worldPos, this.cu.center.xyz);
      // Per-axis inverse extents: the slice is fitted to the water, so it is
      // only square in texels, not in meters.
      this.$l.mapNDC = pb.mul(
        pb.vec2(pb.dot(this.rel, this.cu.frameX.xyz), pb.dot(this.rel, this.cu.frameY.xyz)),
        pb.vec2(this.cu.frameX.w, this.cu.frameY.w)
      );
      // Texels are concentrated towards the middle of the map, so the lookup
      // goes through the same warp the splat laid the photons out under.
      this.$l.warpedNDC = ShaderHelper.warpCausticNDC(this, this.mapNDC, this.cu.extinction.w);
      this.$l.uv = pb.add(pb.mul(this.warpedNDC, 0.5), pb.vec2(0.5));
      // The displaced surface height of each water slot on this fragment's own
      // sun ray, biased by CAUSTIC_HEIGHT_BIAS. The height map rasterises the
      // displaced surface into the same light-space slice as the pattern, so
      // the texel under this uv holds the surface the ray through this fragment
      // passed through - no entry point has to be estimated. Beyond the map the
      // sampler would repeat its border, which is some other ray's wave; the
      // surface is taken as flat there.
      this.$l.insideMap = pb.all(pb.lessThanEqual(pb.abs(this.mapNDC), pb.vec2(1)));
      // How far this fragment is towards the map border, and how much the map is
      // therefore trusted. Hoisted above the water loop because the wave height
      // is faded by it too, not just the pattern.
      //
      // Measured on the linear coordinate, not the warped one. The warp fixes
      // both ends of [-1, 1], so the border is in the same world place either
      // way, but the band between them is not: warping it would make its world
      // width depend on the warp strength, and the CPU sized it in meters.
      //
      // Distance is measured under an L4 norm rather than per-axis. A per-axis
      // fade is a rectangle in light space, and the sun tilts that rectangle, so
      // its border lands on the sea bed as straight lines - which the eye picks
      // out of a caustic pattern however wide the gradient is. An L2 circle has
      // no straight part anywhere but discards the 21% of the map outside its
      // inscribed disc; L4 gives up 7% instead and still curves everywhere.
      this.$l.ndcSq = pb.mul(this.mapNDC, this.mapNDC);
      this.$l.edgeDist = pb.sqrt(pb.sqrt(pb.dot(this.ndcSq, this.ndcSq)));
      this.$l.edge = pb.sub(1, pb.smoothStep(this.cu.params.w, 1, this.edgeDist));
      this.$l.waveHeights = pb.textureSampleLevel(this[UNIFORM_NAME_CAUSTIC_HEIGHT_MAP], this.uv, 0);
      // Find the water above this point. Several can qualify - a pool inside a
      // lake, water on terraces - and the one that matters is the lowest of
      // them, because that is the last surface the sun crossed on its way here.
      this.$l.depth = pb.float(-1);
      this.$l.medium = pb.vec3(0);
      this.$for(pb.int('i'), 0, MAX_CAUSTIC_WATERS, function () {
        this.$if(pb.greaterThanEqual(this.i, this.cu.waterCount), function () {
          this.$break();
        });
        this.$l.slotMedium = this.cu.waterMedia.at(this.i);
        // Where the sun ray that lights this point crossed that water's rest
        // plane, for the footprint test. The splat pass clips photons by that
        // same crossing, so the receiver must ask the same question: a point
        // under the footprint that the sun reaches from outside it saw no water
        // at all, and a point beyond the footprint that the sun reaches through
        // it did. Testing the point's own xz gets both wrong by the offset
        // depth / tan(elevation). Only the footprint is decided here; the depth
        // itself comes from the height map, which needs no crossing point.
        this.$l.slotFlat = pb.sub(this.slotMedium.w, this.worldPos.y);
        this.$l.slotPath = pb.mul(this.slotFlat, this.cu.lightDir.w);
        this.$l.slotEntry = pb.sub(this.worldPos.xz, pb.mul(this.cu.lightDir.xz, this.slotPath));
        this.$l.slotRegion = this.cu.waterRegions.at(this.i);
        this.$if(
          pb.and(
            pb.all(pb.greaterThanEqual(this.slotEntry, this.slotRegion.xy)),
            pb.all(pb.lessThanEqual(this.slotEntry, this.slotRegion.zw))
          ),
          function () {
            // Depth under the *displaced* surface on this ray, which is what
            // the splat refracted the photons through. Gating on the rest plane
            // instead cut the caustics off at a flat line across any receiver
            // that pokes above it under a crest. Slot i lives in channel i.
            this.$l.slotMask = pb.vec4(
              pb.float(pb.equal(this.i, 0)),
              pb.float(pb.equal(this.i, 1)),
              pb.float(pb.equal(this.i, 2)),
              pb.float(pb.equal(this.i, 3))
            );
            this.$l.slotSample = pb.dot(this.waveHeights, this.slotMask);
            // A cleared texel inside the map means this ray never meets that
            // body's surface - it crosses the rest plane beyond the footprint,
            // or the surface is on the far side of the receiver - and the
            // receiver is dry as far as this body is concerned. Outside the map
            // nothing is known and the surface is taken as flat.
            this.$l.slotCovered = pb.or(pb.not(this.insideMap), pb.greaterThan(this.slotSample, 0.5));
            this.$if(this.slotCovered, function () {
              // Faded into the rest plane over the same band the pattern fades
              // on, rather than switched off at the border. Beyond the map the
              // surface is taken as flat, and exp(-sigma * depth) is convex, so
              // a hard switch makes the wavy side systematically brighter than
              // the flat side - E[exp(-sigma*w)] > 1 - and the step lands as a
              // mean brightness seam that grows with both the swell and the
              // turbidity. Ramping the wave to zero puts the two sides on the
              // same value at the border.
              this.$l.slotWave = pb.mul(
                pb.sub(this.slotSample, CAUSTIC_HEIGHT_BIAS),
                pb.float(this.insideMap),
                this.edge
              );
              this.$l.slotDepth = pb.sub(pb.add(this.slotMedium.w, this.slotWave), this.worldPos.y);
              this.$if(pb.greaterThan(this.slotDepth, 0), function () {
                this.$if(
                  pb.or(pb.lessThan(this.depth, 0), pb.lessThan(this.slotDepth, this.depth)),
                  function () {
                    this.depth = this.slotDepth;
                    this.medium = this.slotMedium.xyz;
                  }
                );
              });
            });
          }
        );
      });
      this.$if(pb.lessThanEqual(this.depth, 0), function () {
        this.$return(pb.vec3(1));
      });
      this.$l.pathLength = pb.mul(this.depth, this.cu.lightDir.w);
      this.$l.transmittance = pb.exp(pb.neg(pb.mul(this.medium, this.pathLength)));
      this.$l.pattern = pb.textureSampleLevel(this[UNIFORM_NAME_CAUSTIC_MAP], this.uv, 0).x;
      if (defocus) {
        // Receivers away from the focal plane see a defocused, lower-contrast
        // pattern rather than a displaced one.
        this.$l.defocus = pb.div(
          1,
          pb.add(1, pb.mul(pb.abs(pb.sub(this.depth, this.cu.params.y)), this.cu.params.z))
        );
      } else {
        // A point inside the water column is not a receiver, and has no depth of
        // its own to be out of focus at - the volumetric march visits every
        // depth along the ray. Charging it the receiver's fade makes the light
        // shafts fade according to where the *sea bed* was told to be sharpest:
        // the open-ocean preset focuses the map at 26m for its bed, which at the
        // default defocus leaves a point 2m down at 26% contrast, and the shafts
        // dissolve into grain. The shafts instead take the pattern as the map
        // holds it and fade with the edge and the transmittance like everything
        // else in the column.
        this.$l.defocus = pb.float(1);
      }
      // None in water shallower than the minimum depth, faded in across it:
      // where the water thins out on a beach the surface is too coarse to
      // say where the water ends, and the pattern there would come from
      // photons that never reached it
      this.$l.minDepth = this.cu.extinction.x;
      this.$l.shallow = pb.smoothStep(
        pb.mul(this.minDepth, 0.5),
        pb.add(pb.mul(this.minDepth, 1.5), 1e-4),
        this.depth
      );
      this.$l.weight = pb.mul(this.cu.params.x, this.defocus, this.edge, this.shallow);
      this.$l.caustic = pb.add(1, pb.mul(pb.sub(this.pattern, 1), this.weight));
      // Soften the waterline so the transmittance does not switch on abruptly.
      this.$l.submerged = pb.smoothStep(0, 0.05, this.depth);
      this.$return(pb.mix(pb.vec3(1), pb.mul(pb.vec3(this.caustic), this.transmittance), this.submerged));
    });
    return pb.getGlobalScope()[funcName](worldPos, lightType, lightDirection) as PBShaderExp;
  }
  /** @internal */
  static setWaterCausticUniforms(bindGroup: BindGroup, ctx: DrawContext) {
    const uniforms = ctx.waterCausticUniforms!;
    bindGroup.setValue(UNIFORM_NAME_CAUSTIC_PARAMS, {
      frameX: uniforms.frameX,
      frameY: uniforms.frameY,
      center: uniforms.center,
      lightDir: uniforms.lightDir,
      params: uniforms.params,
      extinction: uniforms.extinction,
      waterCount: uniforms.waterCount,
      waterRegions: uniforms.waterRegions,
      waterMedia: uniforms.waterMedia
    });
    bindGroup.setTexture(
      UNIFORM_NAME_CAUSTIC_MAP,
      ctx.waterCausticTexture!,
      fetchSampler('clamp_linear_nomip')
    );
    bindGroup.setTexture(
      UNIFORM_NAME_CAUSTIC_HEIGHT_MAP,
      ctx.waterCausticHeightTexture!,
      fetchSampler('clamp_linear_nomip')
    );
  }
  /** @internal */
  static setLightUniformsShadow(bindGroup: BindGroup, ctx: DrawContext, light: PunctualLight) {
    const shadowMapParams = ctx.shadowMapInfo!.get(light)!;
    this._lightUniformShadow.sunDir = ctx.sunLight
      ? ctx.sunLight.directionAndCutoff.xyz().scaleBy(-1)
      : this.defaultSunDir;
    this._lightUniformShadow.shadowCascades = shadowMapParams.numShadowCascades;
    this._lightUniformShadow.positionAndRange.set(light.positionAndRange);
    this._lightUniformShadow.directionAndCutoff.set(light.directionAndCutoff);
    this.getPreExposedColorIntensity(light, ctx, this._lightUniformShadow.diffuseAndIntensity);
    this._lightUniformShadow.extraParams.set(light.extraParams);
    this._lightUniformShadow.cascadeDistances.set(shadowMapParams.cascadeDistances);
    this._lightUniformShadow.depthBiasValues.set(shadowMapParams.depthBiasValues[0]);
    this._lightUniformShadow.shadowCameraParams.set(shadowMapParams.cameraParams);
    this._lightUniformShadow.depthBiasScales.set(shadowMapParams.depthBiasScales);
    this._lightUniformShadow.normalBiasScales.set(shadowMapParams.normalBiasScales);
    this._lightUniformShadow.cascadeTransitions.set(shadowMapParams.cascadeTransitions);
    shadowMapParams.impl!.getParams(this._lightUniformShadow.implParams);
    this._lightUniformShadow.partialRegions.set(shadowMapParams.partialRegions);
    this._lightUniformShadow.shadowMatrices.set(shadowMapParams.shadowMatrices);
    this._lightUniformShadow.shadowStrength = light.shadow.shadowStrength;
    this._lightUniformShadow.envLightStrength = this.getEnvLightLuminance(ctx);
    this._lightUniformShadow.envLightSpecularStrength = ctx.env?.light.specularStrength ?? 1;
    bindGroup.setValue('light', this._lightUniformShadow);
    bindGroup.setTexture(
      UNIFORM_NAME_SHADOW_MAP,
      shadowMapParams.shadowMap!,
      shadowMapParams.shadowMapSampler
    );
    if (this.usesWaterCaustics(ctx)) {
      this.setWaterCausticUniforms(bindGroup, ctx);
    }
    if (this.usesCloudShadow(ctx)) {
      this.setCloudShadowUniforms(bindGroup, ctx);
    }
    bindGroup.setTexture(UNIFORM_NAME_BAKED_SKY_MAP, ctx.scene.env.sky.getBakedSkyTexture(ctx));
    if (ctx.drawEnvLight) {
      ctx.env!.light.envLight.updateBindGroup(bindGroup, ctx);
    }
  }
  /**
   * Gets the uniform variable of type float which holds the strength of the environment light
   *
   * @remarks
   * This function can only be used in the fragment shader
   *
   * @param scope - Current shader scope
   * @returns The uniform variable of which presents the strength of the environment light
   */
  static getEnvLightStrength(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.envLightStrength;
  }
  /**
   * Gets the uniform variable of type float which holds the specular strength of the environment light
   *
   * @remarks
   * This function can only be used in the fragment shader
   *
   * @param scope - Current shader scope
   * @returns The uniform variable which presents the specular strength of the environment light
   */
  static getEnvLightSpecularStrength(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.envLightSpecularStrength ?? scope.$builder.float(1);
  }
  /**
   * Gets current scene color texture
   * @param scope - Current shader scope
   * @returns current scene color texture
   */
  static getSceneColorTexture(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_SCENE_COLOR_MAP];
  }
  /**
   * Gets the size of current scene color texture
   * @param scope - Current shader scope
   * @returns The size of current scene color texture
   */
  static getSceneColorTextureSize(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_SCENE_COLOR_MAP_SIZE];
  }
  /**
   * Gets the last frame's temporally anti-aliased scene color, see DrawContext.prevSceneColorTexture.
   * Undefined unless the pass binds one; at a point of this frame, it is read where
   * {@link ShaderHelper.getPrevUnjitteredViewProjectionMatrix} projects the point and scaled by
   * {@link ShaderHelper.getPrevSceneColorScale}.
   * @param scope - Current shader scope
   * @returns The last frame's scene color texture
   */
  static getPrevSceneColorTexture(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_PREV_SCENE_COLOR_MAP];
  }
  /**
   * Gets the factor bringing the last frame's scene color to this frame's pre-exposure
   * @param scope - Current shader scope
   * @returns The factor
   */
  static getPrevSceneColorScale(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_PREV_SCENE_COLOR_SCALE];
  }
  /**
   * Gets current linear depth texture
   * @param scope - Current shader scope
   * @returns current linear depth texture
   */
  static getLinearDepthTexture(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_LINEAR_DEPTH_MAP];
  }
  /**
   * Gets the size of current linear depth texture
   * @param scope - Current shader scope
   * @returns The size of current linear depth texture
   */
  static getLinearDepthTextureSize(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_LINEAR_DEPTH_MAP_SIZE];
  }
  /**
   * Gets current HiZ depth texture
   * @param scope - Current shader scope
   * @returns current HiZ depth texture
   */
  static getHiZDepthTexture(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_HIZ_DEPTH_MAP];
  }
  /**
   * Gets the size of current HiZ depth texture
   * @param scope - Current shader scope
   * @returns The size of current HiZ depth texture
   */
  static getHiZDepthTextureSize(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_HIZ_DEPTH_MAP_INFO].xy;
  }
  /**
   * Gets the mipmap levels count of current HiZ depth texture
   * @param scope - Current shader scope
   * @returns The mipmap levels count of current HiZ depth texture
   */
  static getHiZDepthTextureMipLevelCount(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_HIZ_DEPTH_MAP_INFO].z;
  }
  /**
   * Gets current baked skybox texture
   * @param scope - Current shader scope
   * @returns current baked skybox texture
   */
  static getBakedSkyTexture(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_BAKED_SKY_MAP];
  }
  /**
   * Samples the baked sky cubemap in the same pre-exposed space as the scene color buffer.
   *
   * @remarks
   * The bake is cached and therefore exposure-independent, stored at the fixed
   * `PHYSICAL_BAKE_EXPOSURE`. Anything that blends it against already-pre-exposed lit color (water
   * reflection, blueprint sky lookups) must first convert it to the live exposure.
   * `envLightStrength` carries exactly that ratio in physical mode, and the legacy environment
   * strength (its established meaning) otherwise.
   *
   * @param scope - Current shader scope
   * @param direction - Sampling direction
   * @returns Pre-exposed sky radiance
   */
  static sampleBakedSkyPreExposed(scope: PBInsideFunctionScope, direction: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    return pb.mul(
      pb.textureSampleLevel(this.getBakedSkyTexture(scope), direction, 0).rgb,
      this.getEnvLightStrength(scope)
    ) as PBShaderExp;
  }
  /**
   * Gets the camera pre-exposure factor.
   *
   * @remarks
   * The multiplier every photometric quantity is scaled by before it reaches the HDR target. 1 in
   * legacy. Use it for material-authored emitters (emissive), which are not covered by the CPU-side
   * light pre-exposure.
   *
   * @param scope - Current shader scope
   * @returns The pre-exposure factor
   */
  static getPreExposureUniform(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.preExposure;
  }
  /**
   * Gets the elapsed time in seconds
   * @param scope - Current shader scope
   * @returns The elapsed time in seconds
   */
  static getElapsedTime(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.elapsedTime;
  }
  /**
   * Declares the one camera field {@link ShaderHelper.getElapsedTime} reads.
   *
   * Wave generators animate off `camera.elapsedTime`, which the light and depth
   * passes provide as part of the full camera struct. A standalone program that
   * drives a wave generator - the caustics splat pass - has no such struct, so it
   * declares that single field under the same name. Any generator that starts
   * reading a second camera field will need it added here.
   *
   * The three padding floats round the struct up to 16 bytes. std140 aligns a
   * struct to a vec4 boundary, so a lone float leaves the GLSL block larger than
   * the buffer the engine sizes from the struct's own members - WebGL2 then
   * rejects every draw with "uniform buffer that is too small" and rasterises
   * nothing, while WebGPU is unaffected.
   *
   * @param scope - Global scope of the standalone program.
   * @param uniformGroup - Bind group the uniform belongs to.
   * @internal
   */
  static declareStandaloneCameraTime(scope: PBGlobalScope, uniformGroup: number) {
    const pb = scope.$builder;
    scope.camera = pb
      .defineStruct([pb.float('elapsedTime'), pb.float('_pad0'), pb.float('_pad1'), pb.float('_pad2')])()
      .uniform(uniformGroup);
  }
  /**
   * Uploads the value declared by {@link ShaderHelper.declareStandaloneCameraTime}.
   *
   * Must be the same clock the light pass uses, or a wave generator's caustics
   * would animate out of step with the surface they are refracted through.
   *
   * @param bindGroup - Bind group of the standalone program.
   * @param ctx - Current draw context; the current device when omitted, for
   *   a program run outside drawing.
   * @internal
   */
  static setStandaloneCameraTime(bindGroup: BindGroup, ctx?: DrawContext) {
    bindGroup.setValue('camera', {
      elapsedTime: (ctx?.device ?? getDevice()).frameInfo.elapsedOverall * 0.001,
      _pad0: 0,
      _pad1: 0,
      _pad2: 0
    });
  }
  /**
   * Gets the elapsed time since last frame in seconds
   * @param scope - Current shader scope
   * @returns The elapsed time since last frame in seconds
   */
  static getElapsedTimeFrame(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.frameDeltaTime;
  }
  /**
   * Gets the uniform variable of type vec3 which holds the camera position
   * @param scope - Current shader scope
   * @returns The camera position
   */
  static getCameraPosition(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.position.xyz;
  }
  /**
   * Formerly the camera's factor on material roughness while SSR was on.
   * @param scope - Current shader scope
   * @returns Always 1
   * @deprecated Material roughness is no longer scaled by the camera; this returns 1.
   */
  static getCameraRoughnessFactor(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.$builder.float(1);
  }
  /**
   * Gets framebuffer size for rendering
   * @param scope - Current shader scope
   * @returns The roughness factor
   */
  static getRenderSize(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.renderSize;
  }
  /**
   * Gets the uniform variable of type uint which holds the framestamp
   * @param scope - Current shader scope
   * @returns The framestamp
   */
  static getFramestamp(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.framestamp;
  }
  /**
   * Mip bias of material textures in the passes of a frame.
   *
   * @remarks
   * When the camera renders at a reduced resolution (Camera.resolutionScale) and TAA reconstructs
   * the output from the jittered frames, textures are to keep the detail of the output, not of
   * the rendered pixels: each one covers 1 / scale output pixels across, so the mip the hardware
   * picks from the rendered pixel's footprint is log2(1 / scale) levels too coarse, and the
   * reconstruction would recover geometry edges at full sharpness over textures blurred to the
   * render resolution. The texture aliasing the finer mip brings is what the jitter and the
   * history average out, as they do at 1:1. Camera.TAAMipBias is added on top, for the
   * filtering the accumulation does itself. Zero without TAA, where nothing would average it.
   *
   * @param ctx - The drawing context
   * @returns The bias, in mip levels: log2(render width / output width) + Camera.TAAMipBias, or 0
   */
  static getTextureMipBias(ctx: DrawContext): number {
    if (!ctx.camera?.TAA || !ctx.motionVectors) {
      return 0;
    }
    const scale = ctx.outputWidth > ctx.renderWidth ? Math.log2(ctx.renderWidth / ctx.outputWidth) : 0;
    return scale + ctx.camera.TAAMipBias;
  }
  /**
   * Gets the mip bias of material textures, see {@link ShaderHelper.getTextureMipBias}
   * @param scope - Current shader scope
   * @returns The float bias, or null outside fragment shaders and the passes that declare it
   */
  static getMipBias(scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
    if (scope.$builder.shaderKind !== 'fragment') {
      return null;
    }
    // Absent from passes with programs of their own, whose camera struct leaves it out
    const camera = scope.$builder.getGlobalScope().camera as PBShaderExp | undefined;
    return (camera?.mipBias as PBShaderExp | undefined) ?? null;
  }
  /**
   * Samples a material texture with the frame's mip bias, see {@link ShaderHelper.getTextureMipBias}.
   * Like textureSample, fragment shaders only, in uniform control flow.
   * @param scope - Current shader scope
   * @param tex - The 2D texture
   * @param coord - Texture coordinates
   * @param sampler - Explicit sampler, WebGPU only
   * @returns The sampled vec4
   */
  static sampleMaterialTexture(
    scope: PBInsideFunctionScope,
    tex: PBShaderExp,
    coord: PBShaderExp,
    sampler: Nullable<PBShaderExp> = null
  ): PBShaderExp {
    const pb = scope.$builder;
    const bias = this.getMipBias(scope);
    if (sampler) {
      return bias ? pb.textureSampleBias(tex, sampler, coord, bias) : pb.textureSample(tex, sampler, coord);
    }
    return bias ? pb.textureSampleBias(tex, coord, bias) : pb.textureSample(tex, coord);
  }
  /**
   * Gets the clip plane flag
   * @param scope - Current shader scope
   * @returns A float value of 1 indices the clip plane presents, otherwise 0
   */
  static getCameraClipPlaneFlag(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.position.w;
  }
  /**
   * Gets the clip plane
   * @param scope - Current shader scope
   * @returns A vec4 presents the clip plane
   */
  static getCameraClipPlane(scope: PBInsideFunctionScope) {
    return scope.camera.clipPlane;
  }
  /**
   * Gets the uniform variable of type vec4 which holds the camera parameters
   * @param scope - Current shader scope
   * @returns The camera parameters
   */
  static getCameraParams(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.params;
  }
  /** @internal */
  static getClusterParams(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.clusterParams;
  }
  /** @internal */
  static getCountParams(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.countParams;
  }
  /**
   * Buffer indices of the clustered lights every fragment shades regardless of its
   * cluster, zero-terminated.
   * @internal
   */
  static getGlobalLights(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.globalLights;
  }
  /**
   * Nonzero when the clusters were sliced for an orthographic camera: depth slices
   * are then linear in view depth rather than exponential.
   * @internal
   */
  static getClusterOrthographic(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.clusterOrtho;
  }
  /**
   * Number of shadow-casting lights at the head of the clustered light buffer.
   * Only defined on the screen-space shadow mask path (ctx.screenSpaceShadowMask);
   * a clustered light whose buffer index is `<= N` samples the shadow mask.
   * @internal
   */
  static getNumShadowLights(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.numShadowLights;
  }
  /**
   * Cluster shadow-mask mode for the current queue: 1 = sample the opaque shadow
   * mask for shadow lights; 0 = skip shadow lights (they are lit inline by the
   * additive passes, used for the transparent queue). Only defined on the
   * screen-space shadow mask path.
   * @internal
   */
  static getShadowMaskMode(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_SHADOW_MASK_MODE];
  }
  /**
   * Bind the per-queue cluster shadow-mask mode. Call in the clustered light pass
   * only when the screen-space shadow mask path is active.
   * @internal
   */
  static setShadowMaskMode(bindGroup: BindGroup, sampleMask: boolean) {
    bindGroup.setValue(UNIFORM_NAME_SHADOW_MASK_MODE, sampleMask ? 1 : 0);
  }
  /**
   * Lazily-created 1x1x1 rgba8unorm array texture used as the shadow-mask binding
   * fallback when the screen-space shadow mask path is enabled but no mask was
   * produced this frame (no shadow-casting lights). It is never sampled in that
   * case, but the declared uniform still requires a valid binding.
   * @internal
   */
  static getDummyShadowMask(device: AbstractDevice): Texture2DArray {
    let tex = this._dummyShadowMask;
    if (!tex || tex.disposed) {
      tex = device.createTexture2DArray('rgba8unorm', 1, 1, 1, {
        mipmapping: false
      })!;
      tex.name = 'DummyShadowMask';
      this._dummyShadowMask = tex;
    }
    return tex;
  }
  /**
   * Lazily-created 1x1x1 rgba8unorm array texture used as the transmission
   * thickness binding fallback.
   *
   * @remarks
   * Filled with 1, not left at the zero-initialised default. The thickness
   * channel encodes `1 - opticalDepth / 5`, so 0 is *maximum* optical depth —
   * the worst possible value to fall back to, and the opposite of what the real
   * pass clears its unused channels to. {@link ShaderHelper.getDummyShadowMask}
   * gets away with zeroes because 0 reads as "fully shadowed" there.
   *
   * On the default pipeline this is never sampled: `ctx.transmissionThickness`
   * and the thickness module's `enabled` are computed from the same condition.
   * A custom `camera.renderPipeline` that omits the module can break that tie,
   * and this fallback is what keeps that from turning into full-strength
   * transmission across the whole screen.
   * @internal
   */
  static getDummyTransmissionThickness(device: AbstractDevice): Texture2DArray {
    let tex = this._dummyTransmissionThickness;
    if (!tex || tex.disposed) {
      tex = device.createTexture2DArray('rgba8unorm', 1, 1, 1, {
        mipmapping: false
      })!;
      tex.name = 'DummyTransmissionThickness';
      tex.update(new Uint8Array([255, 255, 255, 255]), 0, 0, 0, 1, 1, 1);
      this._dummyTransmissionThickness = tex;
    }
    return tex;
  }
  /**
   * Bind the screen-space ambient occlusion and whether the current queue reads it. Call in every
   * light pass while {@link DrawContext.screenSpaceAO} is on: one bind group serves the opaque
   * queue, which reads it, and the transparent one, which does not.
   * @internal
   */
  static setScreenAOUniforms(bindGroup: BindGroup, ctx: DrawContext) {
    // White when the frame produced none (a pipeline without the module): unoccluded
    bindGroup.setTexture(
      UNIFORM_NAME_SCREEN_AO,
      ctx.screenAOTexture ?? this.getDummyScreenAO(ctx.device),
      fetchSampler('clamp_nearest_nomip')
    );
    bindGroup.setValue(UNIFORM_NAME_SCREEN_AO_MODE, ctx.screenAOSample ? 1 : 0);
  }
  /**
   * Lazily-created 1x1 white texture bound to the screen-space ambient occlusion uniform when the
   * frame produced no occlusion: reads as unoccluded.
   * @internal
   */
  static getDummyScreenAO(device: AbstractDevice): Texture2D {
    let tex = this._dummyScreenAO;
    if (!tex || tex.disposed) {
      tex = device.createTexture2D('rgba8unorm', 1, 1, { mipmapping: false })!;
      tex.name = 'DummyScreenAO';
      tex.update(new Uint8Array([255, 255, 255, 255]), 0, 0, 1, 1);
      this._dummyScreenAO = tex;
    }
    return tex;
  }
  /**
   * Screen-space ambient occlusion at the fragment, 1 where there is none.
   *
   * @remarks
   * Computed ahead of the light pass from the depth prepass (GTAO), so it belongs to the opaque
   * surfaces of the prepass: on any other queue this returns 1. Materials darken their indirect
   * light with it, and the lights casting no shadow (see LitMaterial.forEachLight). Only valid in
   * the light pass while {@link DrawContext.screenSpaceAO} is on.
   * @internal
   */
  static sampleScreenAO(scope: PBInsideFunctionScope): PBShaderExp {
    const pb = scope.$builder;
    const that = this;
    const funcName = 'Z_sampleScreenAO';
    pb.func(funcName, [], function () {
      this.$if(pb.equal(this[UNIFORM_NAME_SCREEN_AO_MODE], 0), function () {
        this.$return(pb.float(1));
      });
      this.$l.uv = pb.div(pb.vec2(this.$builtins.fragCoord.xy), that.getRenderSize(this));
      this.$return(pb.textureSampleLevel(this[UNIFORM_NAME_SCREEN_AO], this.uv, 0).r);
    });
    return pb.getGlobalScope()[funcName]();
  }
  /**
   * Occlusion of the diffuse indirect light with the light it bounces back in: a bright surface
   * gets back much of the light its creases trap, so its ambient occlusion does not turn grey
   * (Jimenez et al. 2016, "Practical Realtime Strategies for Accurate Indirect Occlusion").
   *
   * @param ao - Ambient occlusion, float.
   * @param albedo - Diffuse albedo, vec3.
   * @returns The occlusion per channel, vec3.
   * @internal
   */
  static aoMultiBounce(scope: PBInsideFunctionScope, ao: PBShaderExp, albedo: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    const funcName = 'Z_aoMultiBounce';
    pb.func(funcName, [pb.float('ao'), pb.vec3('albedo')], function () {
      this.$l.a = pb.sub(pb.mul(this.albedo, 2.0404), pb.vec3(0.3324));
      this.$l.b = pb.add(pb.mul(this.albedo, -4.7951), pb.vec3(0.6417));
      this.$l.c = pb.add(pb.mul(this.albedo, 2.7552), pb.vec3(0.6903));
      this.$return(
        pb.max(
          pb.vec3(this.ao),
          pb.mul(pb.add(pb.mul(pb.add(pb.mul(this.a, this.ao), this.b), this.ao), this.c), this.ao)
        )
      );
    });
    return pb.getGlobalScope()[funcName](ao, albedo);
  }
  /**
   * Occlusion of the specular indirect light from the ambient occlusion: the reflection lobe of a
   * smooth surface seen head-on clears most occluders around it, a rough or grazing one does not
   * (Lagarde and de Rousiers 2014, in UE's form, ReflectionEnvironmentShared.ush).
   *
   * @param NoV - Cosine of the view angle, float.
   * @param roughness - Perceptual roughness, float.
   * @param ao - Ambient occlusion, float.
   * @internal
   */
  static specularOcclusion(
    scope: PBInsideFunctionScope,
    NoV: PBShaderExp,
    roughness: PBShaderExp,
    ao: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    return pb.clamp(pb.add(pb.sub(pb.pow(pb.add(NoV, ao), pb.mul(roughness, roughness)), 1), ao), 0, 1);
  }
  /** @internal */
  static getClusteredLightIndexTexture(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_LIGHT_INDEX_TEXTURE];
  }
  /**
   * Whether clusters hold variable-length light lists in storage buffers (WebGPU),
   * rather than 16 byte-sized slots in a texture.
   * @internal
   */
  static usesClusterLightLists() {
    return getDevice().type === 'webgpu';
  }
  /**
   * Per cluster, the offset of its light list and the number of lights in it, two
   * uints each. Only on {@link ShaderHelper.usesClusterLightLists}.
   * @internal
   */
  static getClusterGrid(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_CLUSTER_GRID];
  }
  /**
   * Light buffer indices of every cluster's lights, one list after another. Only on
   * {@link ShaderHelper.usesClusterLightLists}.
   * @internal
   */
  static getClusterLightList(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_CLUSTER_LIGHT_LIST];
  }
  /**
   * Clustered shadow factor for a light, in `[0,1]` (1 = fully lit).
   *
   * - Lights whose clustered buffer index is greater than `numShadowLights` are not
   *   shadow-casters and return 1.0.
   * - Shadow-casting lights on the opaque queue (shadow mask mode 1) return the
   *   screen-space mask value. Layer/channel are derived from the zero-based light
   *   ordinal `s = index-1`: `layer = s >> 2`, `channel = s & 3`, matching the
   *   ShadowMaskPass packing.
   * - Shadow-casting lights on a transparent queue (mode 0) return 0: their clustered
   *   contribution is suppressed because they are lit inline by the additive passes,
   *   where shadows are sampled at the true (transparent) surface depth rather than
   *   from the opaque-depth mask.
   *
   * Only valid on the screen-space shadow mask path (ctx.screenSpaceShadowMask).
   * @internal
   */
  static sampleShadowMask(scope: PBInsideFunctionScope, lightIndex: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    const that = this;
    const funcName = 'Z_sampleShadowMask';
    pb.func(funcName, [pb.int('lightIndex')], function () {
      this.$if(pb.greaterThan(this.lightIndex, that.getNumShadowLights(this)), function () {
        this.$return(pb.float(1));
      });
      // Shadow light on a transparent queue: suppressed here, lit inline by additive.
      this.$if(pb.equal(that.getShadowMaskMode(this), 0), function () {
        this.$return(pb.float(0));
      });
      this.$l.ordinal = pb.sub(this.lightIndex, 1);
      this.$l.layer = pb.div(this.ordinal, 4);
      this.$l.channel = pb.sub(this.ordinal, pb.mul(this.layer, 4));
      this.$l.uv = pb.div(pb.vec2(this.$builtins.fragCoord.xy), that.getRenderSize(this));
      this.$l.texel = pb.textureArraySampleLevel(this[UNIFORM_NAME_SHADOW_MASK], this.uv, this.layer, 0);
      // Select the light's channel via a dot with a one-hot mask (dynamic vector
      // component indexing is not portable across GLSL ES / WGSL).
      this.$l.selector = pb.vec4(
        pb.float(pb.equal(this.channel, 0)),
        pb.float(pb.equal(this.channel, 1)),
        pb.float(pb.equal(this.channel, 2)),
        pb.float(pb.equal(this.channel, 3))
      );
      this.$return(pb.dot(this.texel, this.selector));
    });
    return pb.getGlobalScope()[funcName](lightIndex);
  }
  /**
   * Encoded light-space thickness for a light.
   *
   * @internal
   */
  static sampleTransmissionThickness(scope: PBInsideFunctionScope, lightIndex: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    const that = this;
    const funcName = 'Z_sampleTransmissionThickness';
    pb.func(funcName, [pb.int('lightIndex')], function () {
      this.$if(pb.greaterThan(this.lightIndex, that.getNumShadowLights(this)), function () {
        this.$return(pb.float(1));
      });
      this.$l.ordinal = pb.sub(this.lightIndex, 1);
      this.$l.layer = pb.div(this.ordinal, 4);
      this.$l.channel = pb.sub(this.ordinal, pb.mul(this.layer, 4));
      this.$l.uv = pb.div(pb.vec2(this.$builtins.fragCoord.xy), that.getRenderSize(this));
      this.$l.texel = pb.textureArraySampleLevel(
        this[UNIFORM_NAME_TRANSMISSION_THICKNESS],
        this.uv,
        this.layer,
        0
      );
      this.$l.selector = pb.vec4(
        pb.float(pb.equal(this.channel, 0)),
        pb.float(pb.equal(this.channel, 1)),
        pb.float(pb.equal(this.channel, 2)),
        pb.float(pb.equal(this.channel, 3))
      );
      this.$return(pb.dot(this.texel, this.selector));
    });
    return pb.getGlobalScope()[funcName](lightIndex);
  }
  /**
   * Gets the uniform variable that contains atmosphere parameters
   * @param scope - Current shader scope
   * @returns The atmosphere parameters
   */
  static getAtmosphereParams(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.fog.atmosphereParams;
  }
  /**
   * Gets the aerial perspective LUT
   * @param scope - Current shader scope
   * @returns The aerial perspective LUT texture
   */
  static getAerialPerspectiveLUT(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_AERIALPERSPECTIVE_LUT];
  }
  /**
   * Gets the uniform variable of type mat4 which holds the view projection matrix of current camera
   * @param scope - Current shader scope
   * @returns The view projection matrix of current camera
   */
  static getViewProjectionMatrix(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.viewProjectionMatrix;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the inversed view projection matrix of current camera
   * @param scope - Current shader scope
   * @returns The inversed view projection matrix of current camera
   */
  static getInvViewProjectionMatrix(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.invViewProjectionMatrix;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the projection matrix of current camera
   * @param scope - Current shader scope
   * @returns The projection matrix of current camera
   */
  static getProjectionMatrix(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.projectionMatrix;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the inversed projection matrix of current camera
   * @param scope - Current shader scope
   * @returns The inversed projection matrix of current camera
   */
  static getInvProjectionMatrix(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.invProjectionMatrix;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the unjittered view projection matrix of current camera
   * @param scope - Current shader scope
   * @returns The unjittered view projection matrix of current camera
   */
  static getUnjitteredViewProjectionMatrix(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.unjitteredVPMatrix;
  }
  /**
   * Gets the uniform variable of type vec2 which holds the jitter value of the projection matrix of current camera
   * @param scope - Current shader scope
   * @returns The jitter value of projection matrix of current camera
   */
  static getProjectionMatrixJitterValue(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.jitterValue;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the jittered inversed view-projection matrix
   * @param scope - Current shader scope
   * @returns The jittered inversed view-projection matrix
   */
  static getJitteredInvVPMatrix(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.jitteredInvVPMatrix;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the unjittered view projection at previous frame matrix of current camera
   * @param scope - Current shader scope
   * @returns The unjittered view projection matrix at previous frame of current camera
   */
  static getPrevUnjitteredViewProjectionMatrix(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.prevUnjitteredVPMatrix;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the view matrix of current camera (world space to camera space)
   * @param scope - Current shader scope
   * @returns The view matrix of current camera
   */
  static getViewMatrix(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.viewMatrix;
  }
  /**
   * Gets the uniform variable of type mat4 which holds the inv-view matrix of current camera (camera space to world space)
   * @param scope - Current shader scope
   * @returns The inv-view matrix of current camera
   */
  static getInvViewMatrix(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.camera.worldMatrix;
  }
  /** @internal */
  static getCascadeDistances(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.cascadeDistances;
  }
  /** @internal */
  static getShadowImplParams(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.implParams;
  }
  /** `ShadowMapParams.partialRegions`, undefined in passes that do not have them @internal */
  static getPartialShadowRegions(scope: PBInsideFunctionScope): PBShaderExp | undefined {
    return scope.light.partialRegions;
  }
  /** @internal */
  static getDepthBiasValues(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.depthBiasValues;
  }
  /** @internal */
  static getShadowCameraParams(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.shadowCameraParams;
  }
  /** @internal */
  static getDepthBiasScales(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.depthBiasScales;
  }
  /** @internal */
  static getNormalBiasScales(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.normalBiasScales;
  }
  /** @internal */
  static getCascadeTransitions(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.cascadeTransitions;
  }
  /** @internal */
  static getNumLights(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.numLights;
  }
  /** @internal */
  static getSunLightDir(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.sunDir;
  }
  /** @internal */
  static getLightTypeForShadow(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.lightType;
  }
  /** @internal */
  static getLightPositionAndRangeForShadow(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.positionAndRange;
  }
  /** Direction to the light the shadow map is drawn for. @internal */
  static getLightDirectionForShadow(scope: PBInsideFunctionScope, worldPos: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    return scope.$choice(
      pb.equal(this.getLightTypeForShadow(scope), LIGHT_TYPE_DIRECTIONAL),
      pb.neg(scope.light.directionCutoff.xyz),
      pb.normalize(pb.sub(this.getLightPositionAndRangeForShadow(scope).xyz, worldPos))
    ) as PBShaderExp;
  }
  /** @internal */
  static getLightViewMatrixForShadow(scope: PBInsideFunctionScope): PBShaderExp {
    return scope.light.viewMatrix;
  }
  /** @internal */
  static calculateShadowSpaceVertex(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    cascade: PBShaderExp | number = 0
  ): PBShaderExp {
    const pb = scope.$builder;
    if (typeof cascade === 'number') {
      return pb.vec4(
        pb.dot(scope.light.shadowMatrices.at(cascade * 4 + 0), worldPos),
        pb.dot(scope.light.shadowMatrices.at(cascade * 4 + 1), worldPos),
        pb.dot(scope.light.shadowMatrices.at(cascade * 4 + 2), worldPos),
        pb.dot(scope.light.shadowMatrices.at(cascade * 4 + 3), worldPos)
      );
    } else {
      return pb.vec4(
        pb.dot(scope.light.shadowMatrices.at(pb.add(pb.mul(cascade, 4), 0)), worldPos),
        pb.dot(scope.light.shadowMatrices.at(pb.add(pb.mul(cascade, 4), 1)), worldPos),
        pb.dot(scope.light.shadowMatrices.at(pb.add(pb.mul(cascade, 4), 2)), worldPos),
        pb.dot(scope.light.shadowMatrices.at(pb.add(pb.mul(cascade, 4), 3)), worldPos)
      );
    }
  }
  /** @internal */
  static getLightPositionAndRange(
    scope: PBInsideFunctionScope,
    lightIndex: PBShaderExp | number
  ): PBShaderExp {
    return this.getLightVector(scope, lightIndex, 0);
  }
  /** @internal */
  static getLightDirectionAndCutoff(
    scope: PBInsideFunctionScope,
    lightIndex: PBShaderExp | number
  ): PBShaderExp {
    return this.getLightVector(scope, lightIndex, 1);
  }
  /** @internal */
  static getLightColorAndIntensity(
    scope: PBInsideFunctionScope,
    lightIndex: PBShaderExp | number
  ): PBShaderExp {
    return this.getLightVector(scope, lightIndex, 2);
  }
  /** @internal */
  static getLightExtra(scope: PBInsideFunctionScope, lightIndex: PBShaderExp | number): PBShaderExp {
    return this.getLightVector(scope, lightIndex, 3);
  }
  /** Vector `k` of the 4 of a clustered light, read from the light buffer. */
  private static getLightVector(scope: PBInsideFunctionScope, lightIndex: PBShaderExp | number, k: number) {
    const pb = scope.$builder;
    const buffer = scope[UNIFORM_NAME_LIGHT_BUFFER];
    return buffer.at(pb.add(pb.mul(lightIndex, 4), k));
  }
  /**
   * Sets the clip space position in vertex shader
   *
   * @remarks
   * Use this function instead of using
   * <pre>
   * // Do not use this
   * this.$builtins.position = some_value;
   * // Use this
   * ShaderFramework.setClipSpacePosition(some_value);
   * </pre>,
   *
   * @param scope - Current shader scope
   * @param pos - The clip space position to be set
   */
  static setClipSpacePosition(scope: PBInsideFunctionScope, pos: PBShaderExp): void {
    const pb = scope.$builder;
    const cameraParams = this.getCameraParams(scope);
    if (cameraParams) {
      scope.$builtins.position = pb.mul(pos, pb.vec4(1, cameraParams.z, 1, 1));
    } else {
      scope.$builtins.position = pos;
    }
  }
  /**
   * Get shadow map uniform value
   *
   * @param scope - Shader scope
   * @returns The shadow map texture uniform
   */
  static getShadowMap(scope: PBInsideFunctionScope): PBShaderExp {
    return scope[UNIFORM_NAME_SHADOW_MAP];
  }
  /**
   * Per-cascade scale for both bias terms.
   *
   * @remarks
   * Only `depthBiasValues[0]` is uploaded; every cascade's value is recovered by
   * multiplying with this ratio. It is derived from the `.x` components, but
   * since `.x` and the normal offset `.y` are both proportional to the cascade's
   * texel world size, the same ratio applies to either.
   * @internal
   */
  static getShadowCascadeBiasScale(scope: PBInsideFunctionScope, split: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    const splitFlags = pb.vec4(
      pb.float(pb.equal(split, 0)),
      pb.float(pb.equal(split, 1)),
      pb.float(pb.equal(split, 2)),
      pb.float(pb.equal(split, 3))
    );
    return pb.dot(this.getDepthBiasScales(scope), splitFlags) as PBShaderExp;
  }
  /**
   * The component of a per-cascade vec4 for a cascade
   * @internal
   */
  static getCascadeComponent(scope: PBInsideFunctionScope, v: PBShaderExp, split: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    return pb.dot(
      v,
      pb.vec4(
        pb.float(pb.equal(split, 0)),
        pb.float(pb.equal(split, 1)),
        pb.float(pb.equal(split, 2)),
        pb.float(pb.equal(split, 3))
      )
    ) as PBShaderExp;
  }
  /**
   * Normal offset of a cascade over that of the first: the ratio of their texel sizes
   * @internal
   */
  static getShadowCascadeNormalScale(scope: PBInsideFunctionScope, split: PBShaderExp): PBShaderExp {
    return this.getCascadeComponent(scope, this.getNormalBiasScales(scope), split);
  }
  /**
   * Shadow of a receiver from a directional light's cascades, before the fade with distance.
   *
   * @remarks
   * Looked up in the cascade the view depth falls in. Where the cascade before it reaches past its
   * split into this one, see `ShadowMapper.cascadeTransition`, the two are blended, the weight of
   * the nearer one falling from 1 at the split to 0 where its reach ends, so that the change in
   * resolution between them does not show as a line.
   *
   * @param linearDepth - View depth of the receiver
   * @param split - Cascade the view depth falls in
   * @internal
   */
  static computeCascadedShadow(
    scope: PBInsideFunctionScope,
    shadowMapParams: ShadowMapParams,
    worldPos: PBShaderExp,
    worldNormal: PBShaderExp,
    NoL: PBShaderExp,
    linearDepth: PBShaderExp,
    split: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    const that = this;
    const funcNameLookup = 'Z_cascadeShadowLookup';
    pb.func(
      funcNameLookup,
      [pb.vec3('worldPos'), pb.vec3('worldNormal'), pb.float('NoL'), pb.int('split')],
      function () {
        // Normal offset bias: move the receiver out of the shadow texel that would self-occlude it
        // before projecting into shadow space. Scaled per cascade, because each cascade has its own
        // texel world size.
        this.$l.biasedPos = that.applyShadowNormalOffset(
          shadowMapParams.lightType,
          this,
          this.worldPos,
          this.worldNormal,
          this.NoL,
          that.getShadowCascadeNormalScale(this, this.split)
        );
        this.$l.shadowVertex = that.calculateShadowSpaceVertex(this, pb.vec4(this.biasedPos, 1), this.split);
        this.$return(
          shadowMapParams.impl!.computeShadowCSM(
            shadowMapParams,
            this,
            this.shadowVertex,
            this.NoL,
            this.split
          )
        );
      }
    );
    const funcName = 'Z_cascadedShadow';
    pb.func(
      funcName,
      [
        pb.vec3('worldPos'),
        pb.vec3('worldNormal'),
        pb.float('NoL'),
        pb.float('linearDepth'),
        pb.int('split')
      ],
      function () {
        this.$l.shadow = pb
          .getGlobalScope()
          [funcNameLookup](this.worldPos, this.worldNormal, this.NoL, this.split);
        if (shadowMapParams.impl!.blendsCascades()) {
          this.$if(pb.greaterThan(this.split, 0), function () {
            // The cascade before ends its reach this far past its split, where this one starts
            this.$l.prev = pb.sub(this.split, 1);
            this.$l.start = that.getCascadeComponent(this, that.getCascadeDistances(this), this.prev);
            this.$l.transition = that.getCascadeComponent(this, that.getCascadeTransitions(this), this.prev);
            this.$if(
              pb.and(
                pb.greaterThan(this.transition, 0),
                pb.lessThan(this.linearDepth, pb.add(this.start, this.transition))
              ),
              function () {
                this.$l.weight = pb.sub(
                  1,
                  pb.clamp(pb.div(pb.sub(this.linearDepth, this.start), this.transition), 0, 1)
                );
                this.$l.prevShadow = pb
                  .getGlobalScope()
                  [funcNameLookup](this.worldPos, this.worldNormal, this.NoL, this.prev);
                this.shadow = pb.mix(this.shadow, this.prevShadow, this.weight);
              }
            );
          });
        }
        this.$return(this.shadow);
      }
    );
    return pb.getGlobalScope()[funcName](worldPos, worldNormal, NoL, linearDepth, split);
  }
  /**
   * Moves the receiver along its normal before the shadow lookup.
   *
   * @remarks
   * Grazing-angle self-shadowing cannot be fixed with a depth bias: the depth
   * spanned by one shadow texel is `texelWorldSize * tan(theta)`, which diverges
   * as NdotL approaches zero. Offsetting the sample position sideways moves it
   * out of the offending texel instead, and the required distance is bounded.
   *
   * `depthBiasValues.y` carries the world-space distance of one `normalBias`
   * unit (see `ShadowMapper.calcDepthBiasParams`).
   * @internal
   */
  static applyShadowNormalOffset(
    lightType: number,
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    worldNormal: PBShaderExp,
    NdotL: PBShaderExp,
    cascadeScale?: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    const depthBiasParam = this.getDepthBiasValues(scope);
    const receiverNoL = getShadowReceiverNoL(scope, NdotL, lightType);
    // sin(theta): 0 when facing the light, 1 at grazing incidence.
    const sinTheta = pb.sqrt(pb.clamp(pb.sub(1, pb.mul(receiverNoL, receiverNoL)), 0, 1));
    let offset = pb.mul(depthBiasParam.y, getShadowReceiverBiasFactor(scope), sinTheta) as PBShaderExp;
    if (cascadeScale) {
      offset = pb.mul(offset, cascadeScale) as PBShaderExp;
    }
    if (lightType !== LIGHT_TYPE_DIRECTIONAL) {
      // Perspective shadow cameras: one texel covers more world space further
      // from the light. depthBiasValues.w is the far/near footprint ratio.
      const posRange = this.getLightPositionAndRangeForShadow(scope);
      const linearDepth = pb.clamp(
        pb.div(pb.distance(worldPos, posRange.xyz), pb.max(posRange.w, 1e-6)),
        0,
        1
      );
      offset = pb.mul(offset, pb.mix(1, depthBiasParam.w, linearDepth)) as PBShaderExp;
    }
    // Guard against a degenerate interpolated normal rather than normalize()ing
    // a possibly-zero vector into NaN.
    const unitNormal = pb.mul(worldNormal, pb.div(1, pb.max(pb.length(worldNormal), 1e-6)));
    return pb.add(worldPos, pb.mul(unitNormal, offset)) as PBShaderExp;
  }
  /**
   * How far a rect light's shadow lookup can be trusted at a receiver, as a
   * weight for `mix(1, shadow, weight)`.
   *
   * @remarks
   * A rect light's shadow is a cube map rendered from its centre, but its
   * lighting integrates the whole panel. Where the surface turns away from the
   * centre the panel's far edge still lights it, while the centre already sees
   * the receiver occlude itself - so the centre's shadow cuts a hard, texel
   * stepped terminator through lit surface. The weight fades that lookup out as
   * the centre sinks to the receiver's horizon.
   *
   * The band is a fixed, narrow cosine range rather than one scaled by the
   * panel's size: the stepped edge only lives where the centre grazes the
   * surface, and its width is set by shadow bias and texel footprint, not by
   * the panel. A band as wide as the panel's angular radius also caught flat
   * receivers - a floor seen low from a large upright panel - and faded their
   * cast shadows, which have no terminator to hide.
   *
   * @param worldNormal - Geometric normal; the terminator follows the surface,
   * not its normal map.
   * @param posRange - Light position (xyz).
   * @internal
   */
  static getRectLightShadowWeight(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    worldNormal: PBShaderExp,
    posRange: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    const toCenter = pb.sub(posRange.xyz, worldPos);
    const unitNormal = pb.mul(worldNormal, pb.div(1, pb.max(pb.length(worldNormal), 1e-6)));
    const cosCenter = pb.div(pb.dot(unitNormal, toCenter), pb.max(pb.length(toCenter), 1e-6));
    return pb.smoothStep(0, 0.01, cosCenter) as PBShaderExp;
  }
  /**
   * Calculates shadow of current fragment
   *
   * @param scope - Shader scope
   * @param NoL - NdotL vector
   * @returns Shadow of current fragment, 1 means no shadow and 0 means full shadowed.
   */
  static calculateShadow(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    worldNormal: PBShaderExp,
    NoL: PBShaderExp,
    ctx: DrawContext
  ): PBShaderExp {
    const pb = scope.$builder;
    const that = this;
    const shadowMapParams = ctx.shadowMapInfo!.get(ctx.currentShadowLight!)!;
    const funcName = 'Z_calculateShadow';
    pb.func(funcName, [pb.vec3('worldPos'), pb.vec3('worldNormal'), pb.float('NoL')], function () {
      if (shadowMapParams.numShadowCascades > 1) {
        this.$l.shadowCascades = this.light.shadowCascades;
        this.$l.shadowBound = pb.vec4(0, 0, 1, 1);
        this.$l.linearDepth = that.nonLinearDepthToLinear(this, this.$builtins.fragCoord.z);
        this.$l.splitDistances = that.getCascadeDistances(this);
        this.$l.comparison = pb.vec4(pb.greaterThan(pb.vec4(this.linearDepth), this.splitDistances));
        this.$l.cascadeFlags = pb.vec4(
          pb.float(pb.greaterThan(this.shadowCascades, 0)),
          pb.float(pb.greaterThan(this.shadowCascades, 1)),
          pb.float(pb.greaterThan(this.shadowCascades, 2)),
          pb.float(pb.greaterThan(this.shadowCascades, 3))
        );
        this.$l.split = pb.int(pb.dot(this.comparison, this.cascadeFlags));
        this.$l.shadow = that.computeCascadedShadow(
          this,
          shadowMapParams,
          this.worldPos,
          this.worldNormal,
          this.NoL,
          this.linearDepth,
          this.split
        );
        this.shadow = pb.clamp(this.shadow, 0, 1);
        this.$l.shadowDistance = that.getShadowCameraParams(scope).w;
        this.shadow = pb.mix(
          this.shadow,
          1,
          pb.smoothStep(
            pb.mul(this.shadowDistance, 0.8),
            this.shadowDistance,
            pb.distance(that.getCameraPosition(this), this.worldPos)
          )
        );
        this.shadow = pb.mix(1, this.shadow, this.light.shadowStrength);
        this.shadow = pb.clamp(this.shadow, 0, 1);
        this.$if(pb.greaterThan(this.camera.shadowDebugCascades, 0.5), function () {
          this.shadow = pb.add(pb.mul(pb.float(this.split), 0.2), 0.2);
        });
        this.$return(this.shadow);
      } else {
        // Normal offset bias - see the cascaded branch above.
        this.$l.biasedPos = that.applyShadowNormalOffset(
          shadowMapParams.lightType,
          this,
          this.worldPos,
          this.worldNormal,
          this.NoL
        );
        this.$l.shadowVertex = that.calculateShadowSpaceVertex(this, pb.vec4(this.biasedPos, 1));
        this.$l.shadow = shadowMapParams.impl!.computeShadow(
          shadowMapParams,
          this,
          this.shadowVertex,
          this.NoL,
          this.worldNormal
        );
        this.shadow = pb.clamp(this.shadow, 0, 1);
        this.$l.shadowDistance = that.getShadowCameraParams(scope).w;
        this.shadow = pb.mix(
          this.shadow,
          1,
          pb.smoothStep(
            pb.mul(this.shadowDistance, 0.8),
            this.shadowDistance,
            pb.distance(that.getCameraPosition(this), this.worldPos)
          )
        );
        this.shadow = pb.mix(1, this.shadow, this.light.shadowStrength);
        this.shadow = pb.clamp(this.shadow, 0, 1);
        this.$return(this.shadow);
      }
    });
    return pb.getGlobalScope()[funcName](worldPos, worldNormal, NoL);
  }
  static applyFog(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    color: PBShaderExp,
    ctx: DrawContext,
    premultiplied = true,
    coverage?: Nullable<PBShaderExp>
  ) {
    const pb = scope.$builder;
    const that = this;
    const analytic = !!(ctx.materialFlags & MaterialVaryingFlags.APPLY_FOG);
    const local = !!(ctx.materialFlags & MaterialVaryingFlags.LOCAL_FOG_VOLUME) && !!ctx.localFogVolumes;
    if (analytic || local) {
      const volumetric = analytic && !!(ctx.materialFlags & MaterialVaryingFlags.VOLUMETRIC_FOG);
      const localSkyMode = local ? getLocalFogVolumeMaterialSkyMode(ctx) : 'none';
      const localSkyNames = ctx.localFogVolumes?.envSkyNames;
      // The passes adding the light of one more light each only dim what is behind the fog
      const inScattering = !ctx.lightBlending;
      const funcName = `Z_applyFog${premultiplied ? '' : 'Straight'}${coverage ? 'Covering' : ''}`;
      const params = [
        pb.vec3('worldPos'),
        pb.vec4('color').inout(),
        ...(coverage ? [pb.vec3('coverage')] : [])
      ];
      pb.func(funcName, params, function () {
        this.$l.uv = pb.div(pb.vec2(this.$builtins.fragCoord.xy), that.getRenderSize(this));
        if (volumetric) {
          // The volume is laid over the unjittered view
          this.$l.vfClip = pb.mul(that.getUnjitteredViewProjectionMatrix(this), pb.vec4(this.worldPos, 1));
          this.$l.vfDepth = this.vfClip.w;
          this.$l.vfUV = pb.add(
            pb.mul(pb.div(this.vfClip.xy, pb.max(this.vfDepth, 1e-6)), 0.5),
            pb.vec2(0.5)
          );
          // The analytic fog leaves out the span the volume covers
          this.$l.vfExclude = volumetricFogExcludeDistance(
            this,
            this[UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS][1].y,
            pb.length(pb.sub(this.worldPos, that.getCameraPosition(this).xyz)),
            this.vfDepth
          );
        }
        if (analytic) {
          this.$l.fogging = calculateFog(
            this,
            this.fog.withAerialPerspective,
            this.fog.fogType,
            this.fog.atmosphereParams,
            this.fog.heightFogParams,
            this.uv,
            false,
            that.getCameraPosition(this).xyz,
            this.worldPos,
            this.fog.additive,
            this[UNIFORM_NAME_AERIALPERSPECTIVE_LUT],
            this[UNIFORM_NAME_SKYDISTANTLIGHT_LUT],
            this[UNIFORM_NAME_FOG_SKYLIGHT_CUBEMAP],
            volumetric ? this.vfExclude : 0,
            local ? localFogVolumeHeightFogClearing() : null
          );
        } else {
          this.$l.fogging = pb.vec4(0, 0, 0, 1);
        }
        if (local) {
          // In front of the analytic fog, behind the volumetric fog, which takes in the span of
          // the volumes it covers
          this.fogging = compositeLocalFogVolumes(
            this,
            localFogVolumeContribution(
              this,
              localSkyMode,
              localSkyNames!,
              inScattering,
              that.getCameraPosition(this).xyz,
              this.worldPos,
              volumetric ? this.vfExclude : 0
            ),
            this.fogging
          );
        }
        if (volumetric) {
          this.fogging = compositeVolumetricFog(
            this,
            this[UNIFORM_NAME_VOLUMETRIC_FOG],
            this[UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS][0],
            this[UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS][1],
            this.vfUV,
            this.vfDepth,
            false,
            this.fogging
          );
          // Additive light passes add no in-scattering, as calculateFog does for the analytic fog
          this.$if(pb.notEqual(this.fog.additive, 0), function () {
            this.fogging = pb.vec4(pb.vec3(0), this.fogging.a);
          });
        }
        // Premultiplied color: attenuate by the fog transmittance and add the in-scattering weighted
        // by coverage. Additive light passes and additive blending (alpha 0) get attenuation only --
        // calculateFog already zeroes the in-scattering for the former. Straight (non-premultiplied)
        // color is scaled by coverage later, so the in-scattering is added unweighted. Where the
        // scene behind shows through it is weighted by what the surface leaves of it: the scene
        // behind has this light already.
        if (coverage) {
          this.fogging = pb.vec4(pb.mul(this.fogging.rgb, this.coverage), this.fogging.a);
        }
        this.color = pb.vec4(
          pb.add(
            pb.mul(this.color.rgb, this.fogging.a),
            premultiplied ? pb.mul(this.fogging.rgb, this.color.a) : this.fogging.rgb
          ),
          this.color.a
        );
      });
      if (coverage) {
        scope[funcName](worldPos, color, coverage);
      } else {
        scope[funcName](worldPos, color);
      }
    }
  }
  /**
   * Calculates the non-linear depth from linear depth
   *
   * @param scope - Current shader scope
   * @param depth - The linear depth
   * @param nearFar - A vector that contains the near clip plane in x component and the far clip plane in y component
   * @returns The calculated non-linear depth
   */
  static linearDepthToNonLinear(
    scope: PBInsideFunctionScope,
    depth: PBShaderExp,
    nearFar?: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    nearFar = nearFar ?? this.getCameraParams(scope);
    if (REVERSE_Z) {
      return pb.div(
        pb.sub(pb.div(pb.mul(nearFar.x, nearFar.y), depth), nearFar.x),
        pb.sub(nearFar.y, nearFar.x)
      );
    }
    return pb.div(
      pb.sub(nearFar.y, pb.div(pb.mul(nearFar.x, nearFar.y), depth)),
      pb.sub(nearFar.y, nearFar.x)
    );
  }
  /**
   * Calculates the linear depth from non-linear depth
   *
   * @param scope - Current shader scope
   * @param depth - The non-linear depth
   * @param nearFar - A vector that contains the near clip plane in x component and the far clip plane in y component
   * @returns The calculated linear depth
   */
  static nonLinearDepthToLinear(
    scope: PBInsideFunctionScope,
    depth: PBShaderExp,
    nearFar?: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    nearFar = nearFar ?? this.getCameraParams(scope);
    if (REVERSE_Z) {
      return pb.div(pb.mul(nearFar.x, nearFar.y), pb.mix(nearFar.x, nearFar.y, depth));
    }
    return pb.div(pb.mul(nearFar.x, nearFar.y), pb.mix(nearFar.y, nearFar.x, depth));
  }
  /**
   * Calculates the normalized linear depth from non-linear depth
   *
   * @param scope - Current shader scope
   * @param depth - The non-linear depth
   * @param nearFar - A vector that contains the near clip plane in x component and the far clip plane in y component
   * @returns The calculated normalized linear depth
   */
  static nonLinearDepthToLinearNormalized(
    scope: PBInsideFunctionScope,
    depth: PBShaderExp,
    nearFar?: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    nearFar = nearFar ?? this.getCameraParams(scope);
    if (REVERSE_Z) {
      return pb.div(nearFar.x, pb.mix(nearFar.x, nearFar.y, depth));
    }
    return pb.div(nearFar.x, pb.mix(nearFar.y, nearFar.x, depth));
  }
  /**
   * Converts normalized linear depth back to device non-linear depth.
   *
   * @remarks
   * The normalized linear depth convention (range [near/far, 1] with 1 at
   * the far plane, as produced by {@link ShaderHelper.nonLinearDepthToLinearNormalized})
   * is independent of the engine depth convention; only the mapping to
   * device depth flips under reverse-Z.
   *
   * @param scope - Current shader scope
   * @param depth - The normalized linear depth
   * @param nearFar - A vector that contains the near clip plane in x component and the far clip plane in y component
   * @returns The device non-linear depth
   */
  static linearNormalizedToNonLinearDepth(
    scope: PBInsideFunctionScope,
    depth: PBShaderExp,
    nearFar?: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    nearFar = nearFar ?? this.getCameraParams(scope);
    if (REVERSE_Z) {
      return pb.div(pb.sub(pb.div(nearFar.x, depth), nearFar.x), pb.sub(nearFar.y, nearFar.x));
    }
    return pb.div(pb.sub(pb.div(nearFar.x, depth), nearFar.y), pb.sub(nearFar.x, nearFar.y));
  }
  /**
   * Maps a device depth value to the canonical clip-space z coordinate
   * (GL [-1,1] under standard-Z, zero-to-one under reverse-Z), suitable for
   * unprojection with the engine's inverse projection matrices.
   *
   * @param scope - Current shader scope
   * @param depth - The device depth value
   * @returns The canonical clip-space z
   */
  static deviceDepthToClipZ(scope: PBInsideFunctionScope, depth: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    return REVERSE_Z ? depth : pb.sub(pb.mul(depth, 2), 1);
  }
  /**
   * Clip-space z that places a vertex exactly on the far plane (sky domes,
   * background geometry).
   *
   * @param scope - Current shader scope
   * @param w - The clip-space w coordinate of the vertex
   * @returns The clip-space z value for the far plane
   */
  static farthestClipZ(scope: PBInsideFunctionScope, w: PBShaderExp): PBShaderExp | number {
    return REVERSE_Z ? 0 : w;
  }
  /**
   * Tests whether a device depth value equals the cleared (farthest) depth,
   * i.e. no geometry was rendered at this position.
   *
   * @param scope - Current shader scope
   * @param depth - The device depth value
   * @returns Boolean expression, true for background pixels
   */
  static isFarthestDepth(scope: PBInsideFunctionScope, depth: PBShaderExp): PBShaderExp {
    return scope.$builder.equal(depth, DEPTH_FARTHEST);
  }
  /**
   * Selects the closer of two device depth values.
   *
   * @param scope - Current shader scope
   * @param a - First device depth value
   * @param b - Second device depth value
   * @returns The value closer to the camera
   */
  static closerDepth(scope: PBInsideFunctionScope, a: PBShaderExp, b: PBShaderExp): PBShaderExp {
    return scope.$builder[DEPTH_REDUCE_CLOSER](a, b);
  }
  /**
   * Selects the farther of two device depth values.
   *
   * @param scope - Current shader scope
   * @param a - First device depth value
   * @param b - Second device depth value
   * @returns The value farther from the camera
   */
  static fartherDepth(scope: PBInsideFunctionScope, a: PBShaderExp, b: PBShaderExp): PBShaderExp {
    return scope.$builder[DEPTH_REDUCE_FARTHER](a, b);
  }
  /**
   * Sample linear depth from linear depth texture
   * @param scope - Current shader scope
   * @param tex - The linear depth texture
   * @param uv - The uv coordinates
   * @param level - The mipmap level to sample
   * @returns Linear depth value
   */
  static sampleLinearDepth(
    scope: PBInsideFunctionScope,
    tex: PBShaderExp,
    uv: PBShaderExp,
    level: PBShaderExp | number
  ): PBShaderExp {
    const pb = scope.$builder;
    const depth = pb.textureSampleLevel(tex, uv, level);
    return depth.r;
  }
  static samplePositionFromDepth(
    scope: PBInsideFunctionScope,
    depthTex: PBShaderExp,
    uv: PBShaderExp,
    mat: PBShaderExp,
    cameraNearFar: PBShaderExp
  ): PBShaderExp {
    const pb = scope.$builder;
    const that = this;
    pb.func(
      'zSamplePositionFromDepth',
      [pb.vec2('uv'), pb.vec2('cameraNearFar'), pb.mat4('mat')],
      function () {
        this.$l.linearDepth = that.sampleLinearDepth(this, depthTex, this.uv, 0);
        this.$l.nonLinearDepth = that.linearNormalizedToNonLinearDepth(
          this,
          this.linearDepth,
          this.cameraNearFar
        );
        this.$l.clipSpacePos = pb.vec4(
          pb.sub(pb.mul(this.uv, 2), pb.vec2(1)),
          that.deviceDepthToClipZ(this, pb.clamp(this.nonLinearDepth, 0, 1)),
          1
        );
        this.$l.wPos = pb.mul(this.mat, this.clipSpacePos);
        this.$return(pb.vec4(pb.div(this.wPos.xyz, this.wPos.w), this.linearDepth));
      }
    );
    return scope.zSamplePositionFromDepth(uv, cameraNearFar, mat);
  }
  /**
   * Sample linear depth from linear depth texture with backface
   * @param scope - Current shader scope
   * @param tex - The linear depth texture
   * @param uv - The uv coordinates
   * @param level - The mipmap level to sample
   * @returns Linear depth value
   */
  static sampleLinearDepthWithBackface(
    scope: PBInsideFunctionScope,
    tex: PBShaderExp,
    uv: PBShaderExp,
    level: PBShaderExp | number
  ): PBShaderExp {
    const pb = scope.$builder;
    return pb.textureSampleLevel(tex, uv, level).rg;
  }
  /**
   * Transform color to sRGB color space if nessesary
   *
   * @param scope - Current shader scope
   * @param outputColor - The color to be transformed
   * @returns The transformed color
   */
  static encodeColorOutput(scope: PBInsideFunctionScope, outputColor: PBShaderExp): PBShaderExp {
    const pb = scope.$builder;
    const that = this;
    const funcName = 'Z_encodeColorOutput';
    pb.func(funcName, [pb.vec4('outputColor')], function () {
      const params = that.getCameraParams(this);
      this.$if(pb.notEqual(params.w, 0), function () {
        this.$return(pb.vec4(linearToGamma(this, this.outputColor.rgb), this.outputColor.w));
      }).$else(function () {
        this.$return(this.outputColor);
      });
    });
    return pb.getGlobalScope()[funcName](outputColor);
  }
  /**
   * Capacity of the clustered light buffer, excluding the unused slot 0.
   *
   * @remarks
   * On WebGPU the buffers are storage buffers grown to fit and light indices are 32
   * bits, so this only bounds the CPU-side work. On WebGL2 the buffer is 4 vec4 per
   * light in a uniform block, and 255 is the most a byte-sized cluster slot can address.
   * @internal
   */
  static getMaxClusterLights() {
    const device = getDevice();
    return device.type === 'webgpu' ? 65535 : 255;
  }
}
