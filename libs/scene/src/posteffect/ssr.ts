import { AbstractPostEffect, PostEffectLayer } from './posteffect';
import type { PostEffectSetupContext } from './posteffect';
import { linearToGamma } from '../shaders/misc';
import type {
  BindGroup,
  FrameBuffer,
  GPUProgram,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  RenderStateSet,
  Texture2D
} from '@zephyr3d/device';
import type { DrawContext } from '../render';
import { screenSpaceRayTracing_MinZ, SSR_sampleGGXReflection, SSR_sampleRandom } from '../shaders/ssr';
import { temporalResolve } from '../shaders/temporal';
import type { Nullable } from '@zephyr3d/base';
import { DEPTH_COMPARE_FARTHER, DEPTH_FARTHEST, Matrix4x4, Vector2, Vector4 } from '@zephyr3d/base';
import { copyTexture, fetchSampler } from '../utility/misc';
import { ShaderHelper } from '../material';
import { RGHistoryResources } from '../render/rendergraph/history_resources';
import { FrameResources } from '../render/rendergraph/blackboard';
import type { RGExecuteContext, RGHandle, RGPassBuilder, RGTextureDesc } from '../render/rendergraph/types';
import { getActiveProbeVolume } from '../render/gi/probe_volume';
import { declareProbeUniforms } from '../shaders/probes';
import { probeSkySpecularOcclusion } from '../render/envlight';
import { STENCIL_BIT_SSR_RECEIVER } from '../values';

/** Frames before the per-pixel sample sequence repeats, small enough to stay exact in a float. */
const SSR_SEQUENCE_LENGTH = 1024;

/** Order in which the pixels of a 2x2 quad take the half-resolution ray, diagonal first. */
const SSR_QUAD_ORDER: readonly (readonly [number, number])[] = [
  [0, 0],
  [1, 1],
  [1, 0],
  [0, 1]
];

/**
 * Lowest GGX alpha a ray is sampled with; below it the lobe is a mirror whose
 * density no longer fits a float. The square of the 0.045 roughness floor of shading.
 */
const SSR_MIN_ALPHA = 0.002;

/**
 * Share of the GGX lobe's visible-normal tail left unsampled, see
 * SSR_sampleGGXReflection. Zero samples the whole lobe.
 */
const SSR_BRDF_BIAS = 0;

/**
 * What the receiver-only passes leave in the pixels the stencil keeps them from:
 * neighbours (the temporal clamp) and later frames (history) still read them.
 */
const SSR_CLEAR_COLOR = new Vector4(0, 0, 0, 0);

let receiverRenderState: Nullable<RenderStateSet> = null;

/**
 * Full-screen state of the passes only receivers need: the sky rejected by depth,
 * every surface without {@link STENCIL_BIT_SSR_RECEIVER} by the stencil test.
 */
function getReceiverRenderState(ctx: DrawContext): RenderStateSet {
  if (!receiverRenderState) {
    receiverRenderState = ctx.device.createRenderStateSet();
    receiverRenderState.useRasterizerState().setCullMode('none');
    receiverRenderState
      .useDepthState()
      .enableTest(true)
      .enableWrite(false)
      .setCompareFunc(DEPTH_COMPARE_FARTHER);
    receiverRenderState
      .useStencilState()
      .enable(true)
      .setFrontCompareFunc('eq')
      .setBackCompareFunc('eq')
      .setFrontOp('keep', 'keep', 'keep')
      .setBackOp('keep', 'keep', 'keep')
      .setReference(STENCIL_BIT_SSR_RECEIVER)
      .setReadMask(STENCIL_BIT_SSR_RECEIVER)
      .setWriteMask(0);
  }
  return receiverRenderState;
}

/**
 * Width of the roughness band below {@link Camera.ssrMaxRoughness} over which the
 * traced reflection hands over to the environment, so the cutoff leaves no edge.
 */
const SSR_ROUGHNESS_FADE = 0.1;

/**
 * Whether the light pass darkens the sky's reflection with probe visibility, which
 * the reflection fallback must then do too.
 */
function ssrFallbackUsesProbes(ctx: DrawContext) {
  return !!getActiveProbeVolume(ctx.scene);
}

/**
 * Declares what {@link ssrEnvFallback} reads beyond the uniforms every SSR resolve
 * program has (`depthTex`, `normalTex`, `cameraNearFar`, `invProjMatrix`,
 * `invViewMatrix`).
 */
function declareEnvFallback(scope: PBGlobalScope, ctx: DrawContext, probes: boolean) {
  const pb = scope.$builder;
  const envLight = ctx.env!.light.envLight;
  if (envLight?.hasRadiance()) {
    scope.envLightStrength = pb.float().uniform(0);
    scope.envLightSpecularStrength = pb.float().uniform(0);
    envLight.initShaderBindings(pb);
    if (probes) {
      declareProbeUniforms(scope, 0);
    }
  }
}

/** Binds what {@link declareEnvFallback} declared. */
function bindEnvFallback(bindGroup: BindGroup, ctx: DrawContext, probes: boolean) {
  const envLight = ctx.env!.light.envLight;
  if (envLight?.hasRadiance()) {
    bindGroup.setValue('envLightStrength', ShaderHelper.getEnvLightLuminance(ctx));
    bindGroup.setValue('envLightSpecularStrength', ctx.env!.light.specularStrength ?? 1);
    envLight.updateBindGroup(bindGroup);
    if (probes) {
      getActiveProbeVolume(ctx.scene)?.applyBindGroup(bindGroup);
    }
  }
}

/** View-space position (xyz) and normalized linear depth (w) of the pixel at `uv`. */
function ssrViewPosition(scope: PBInsideFunctionScope, uv: PBShaderExp): PBShaderExp {
  const pb = scope.$builder;
  pb.func('SSR_viewPosition', [pb.vec2('uv')], function () {
    this.$l.linearDepth = ShaderHelper.sampleLinearDepth(this, this.depthTex, this.uv, 0);
    this.$l.nonLinearDepth = ShaderHelper.linearNormalizedToNonLinearDepth(
      this,
      this.linearDepth,
      this.cameraNearFar
    );
    this.$l.clipSpacePos = pb.vec4(
      pb.sub(pb.mul(this.uv, 2), pb.vec2(1)),
      ShaderHelper.deviceDepthToClipZ(this, pb.clamp(this.nonLinearDepth, 0, 1)),
      1
    );
    this.$l.viewPos4 = pb.mul(this.invProjMatrix, this.clipSpacePos);
    this.$return(pb.vec4(pb.div(this.viewPos4.xyz, this.viewPos4.w), this.linearDepth));
  });
  return scope.SSR_viewPosition(uv);
}

/**
 * Radiance the surface at `uv` reflects where no ray hit: the environment along the
 * mirror direction at its roughness, scaled and occluded exactly as the light pass
 * would have added it, so a miss looks as it does with SSR off.
 */
function ssrEnvFallback(
  scope: PBInsideFunctionScope,
  ctx: DrawContext,
  probes: boolean,
  uv: PBShaderExp,
  roughnessInfo: PBShaderExp
): PBShaderExp {
  const pb = scope.$builder;
  const envLight = ctx.env!.light.envLight;
  pb.func('SSR_envFallback', [pb.vec2('uv'), pb.vec4('roughnessInfo')], function () {
    if (!envLight?.hasRadiance()) {
      this.$return(pb.vec3(0));
      return;
    }
    this.$l.pos = ssrViewPosition(this, this.uv);
    this.$if(pb.greaterThanEqual(this.pos.w, 1), function () {
      this.$return(pb.vec3(0));
    });
    this.$l.N = pb.normalize(
      pb.sub(pb.mul(pb.textureSampleLevel(this.normalTex, this.uv, 0).rgb, 2), pb.vec3(1))
    );
    this.$l.worldPos = pb.mul(this.invViewMatrix, pb.vec4(this.pos.xyz, 1)).xyz;
    this.$l.eyePos = pb.mul(this.invViewMatrix, pb.vec4(0, 0, 0, 1)).xyz;
    this.$l.V = pb.normalize(pb.sub(this.eyePos, this.worldPos));
    this.$l.roughness = pb.clamp(this.roughnessInfo.a, 0, 1);
    this.$l.env = pb.mul(
      envLight.getRadiance(this, pb.reflect(pb.neg(this.V), this.N), this.roughness)!,
      this.envLightStrength,
      this.envLightSpecularStrength
    );
    if (probes) {
      this.$l.NoV = pb.clamp(pb.dot(this.N, this.V), 0.0001, 1);
      this.env = pb.mul(
        this.env,
        probeSkySpecularOcclusion(this, this.N, this.worldPos, this.eyePos, this.NoV, this.roughness)
      );
    }
    this.$return(this.env);
  });
  return scope.SSR_envFallback(uv, roughnessInfo);
}

/** Share of the traced reflection at `roughness`: 1 well below the cutoff, 0 at it. */
function ssrRoughnessFade(scope: PBInsideFunctionScope, roughness: PBShaderExp, maxRoughness: PBShaderExp) {
  const pb = scope.$builder;
  return pb.clamp(
    pb.div(pb.sub(maxRoughness, roughness), pb.max(pb.min(maxRoughness, SSR_ROUGHNESS_FADE), 1e-4)),
    0,
    1
  );
}

/** Largest component, to tell a surface with any specular response from one with none. */
function ssrMax3(scope: PBInsideFunctionScope, v: PBShaderExp) {
  const pb = scope.$builder;
  return pb.max(pb.max(v.r, v.g), v.b);
}

/** Rays the resolve reuses per pixel: those of the 2x2 trace texels around it. */
const SSR_RESOLVE_SAMPLES = 4;

/** Levels of a full mip chain for a size. */
function fullMipLevelCount(width: number, height: number) {
  return Math.max(1, Math.floor(Math.log2(Math.max(1, width, height))) + 1);
}

/** Octahedral encoding of a unit vector into [0, 1]^2. */
function ssrOctEncode(scope: PBInsideFunctionScope, n: PBShaderExp): PBShaderExp {
  const pb = scope.$builder;
  pb.func('SSR_octEncode', [pb.vec3('n')], function () {
    this.$l.p = pb.div(this.n, pb.add(pb.add(pb.abs(this.n.x), pb.abs(this.n.y)), pb.abs(this.n.z)));
    this.$if(pb.lessThan(this.p.z, 0), function () {
      this.$l.signs = pb.vec2(
        this.$choice(pb.greaterThanEqual(this.p.x, 0), pb.float(1), pb.float(-1)),
        this.$choice(pb.greaterThanEqual(this.p.y, 0), pb.float(1), pb.float(-1))
      );
      this.p = pb.vec3(pb.mul(pb.sub(pb.vec2(1), pb.abs(this.p.yx)), this.signs), this.p.z);
    });
    this.$return(pb.add(pb.mul(this.p.xy, 0.5), pb.vec2(0.5)));
  });
  return scope.SSR_octEncode(n) as PBShaderExp;
}

/** Inverse of {@link ssrOctEncode}. */
function ssrOctDecode(scope: PBInsideFunctionScope, e: PBShaderExp): PBShaderExp {
  const pb = scope.$builder;
  pb.func('SSR_octDecode', [pb.vec2('e')], function () {
    this.$l.f = pb.sub(pb.mul(this.e, 2), pb.vec2(1));
    this.$l.n = pb.vec3(this.f, pb.sub(pb.sub(1, pb.abs(this.f.x)), pb.abs(this.f.y)));
    this.$l.fold = pb.clamp(pb.neg(this.n.z), 0, 1);
    this.n = pb.vec3(
      pb.add(this.n.x, this.$choice(pb.greaterThanEqual(this.n.x, 0), pb.neg(this.fold), this.fold)),
      pb.add(this.n.y, this.$choice(pb.greaterThanEqual(this.n.y, 0), pb.neg(this.fold), this.fold)),
      this.n.z
    );
    this.$return(pb.normalize(this.n));
  });
  return scope.SSR_octDecode(e) as PBShaderExp;
}

/**
 * GGX specular BRDF times the cosine, `D Vis NoL` with height-correlated Smith
 * visibility. Without Fresnel: the Fresnel and the lobe's integral are the split-sum
 * term the light pass stored, by which the resolved radiance is weighted later.
 */
function ssrBRDFCosine(
  scope: PBInsideFunctionScope,
  N: PBShaderExp,
  V: PBShaderExp,
  L: PBShaderExp,
  alpha: PBShaderExp,
  NoV: PBShaderExp
): PBShaderExp {
  const pb = scope.$builder;
  pb.func(
    'SSR_brdfCosine',
    [pb.vec3('N'), pb.vec3('V'), pb.vec3('L'), pb.float('alpha'), pb.float('NoV')],
    function () {
      this.$l.NoL = pb.dot(this.N, this.L);
      this.$if(pb.lessThanEqual(this.NoL, 0), function () {
        this.$return(pb.float(0));
      });
      this.$l.H = pb.normalize(pb.add(this.V, this.L));
      this.$l.NoH = pb.clamp(pb.dot(this.N, this.H), 0, 1);
      this.$l.a2 = pb.mul(this.alpha, this.alpha);
      this.$l.d = pb.add(pb.mul(pb.mul(this.NoH, this.NoH), pb.sub(this.a2, 1)), 1);
      this.$l.D = pb.div(this.a2, pb.mul(Math.PI, this.d, this.d));
      this.$l.vis = pb.div(
        0.5,
        pb.max(
          pb.add(
            pb.mul(this.NoL, pb.sqrt(pb.add(pb.mul(this.NoV, this.NoV, pb.sub(1, this.a2)), this.a2))),
            pb.mul(this.NoV, pb.sqrt(pb.add(pb.mul(this.NoL, this.NoL, pb.sub(1, this.a2)), this.a2)))
          ),
          1e-8
        )
      );
      this.$return(pb.mul(this.D, this.vis, this.NoL));
    }
  );
  return scope.SSR_brdfCosine(N, V, L, alpha, NoV) as PBShaderExp;
}

/**
 * SSR post effect
 *
 * @remarks
 * Internal used in light pass
 *
 * @internal
 */
export class SSR extends AbstractPostEffect {
  private static _traceProgram: Record<string, GPUProgram> = {};
  private static _resolveProgram: Record<string, GPUProgram> = {};
  private static _combineProgram: Record<string, GPUProgram> = {};
  private static _temporalProgram?: GPUProgram;
  private _traceBindGroup: Record<string, BindGroup>;
  private _resolveBindGroup: Record<string, BindGroup>;
  private _combineBindGroup: Record<string, BindGroup>;
  private _temporalBindGroup: Nullable<BindGroup>;
  /**
   * Creates an instance of SSR post effect
   */
  constructor() {
    super();
    this._layer = PostEffectLayer.opaque;
    this._traceBindGroup = {};
    this._resolveBindGroup = {};
    this._combineBindGroup = {};
    this._temporalBindGroup = null;
  }
  /** {@inheritDoc AbstractPostEffect.requireLinearDepthTexture} */
  requireLinearDepthTexture() {
    return true;
  }
  /** {@inheritDoc AbstractPostEffect.requireDepthAttachment} */
  requireDepthAttachment() {
    return true;
  }
  /** {@inheritDoc AbstractPostEffect.requireMotionVectorTexture} */
  requireMotionVectorTexture() {
    // Reprojects hits into the last frame's scene color, besides the temporal pass
    return true;
  }
  /** {@inheritDoc AbstractPostEffect.requireHiZTexture} */
  requireHiZTexture() {
    return true;
  }
  /** {@inheritDoc AbstractPostEffect.requireHiZNearest} */
  requireHiZNearest() {
    return true;
  }
  /** {@inheritDoc AbstractPostEffect.requireSceneNormalTexture} */
  requireSceneNormalTexture() {
    return true;
  }
  /** {@inheritDoc AbstractPostEffect.requireSceneRoughnessTexture} */
  requireSceneRoughnessTexture() {
    return true;
  }
  /**
   * Declares SSR's internal steps (trace, resolve, optional temporal resolve,
   * combine) as individual render graph passes.
   */
  setup(s: PostEffectSetupContext): RGHandle {
    const { graph, ctx, history } = s;
    const linearDepthHandle = s.blackboard.get(FrameResources.LinearDepth);
    // Reflected geometry must contribute its own radiance, not the fog the camera
    // ray picked up on the way to it, which would otherwise be applied twice:
    // once inside the reflection and again over the final image. Only published
    // when the scene has fog; without it SceneColor is already fog free.
    const noFogHandle = s.blackboard.get(FrameResources.SceneColorNoFog);
    const texDesc: RGTextureDesc = {
      format: 'rgba16f',
      sizeMode: 'absolute',
      width: s.width,
      height: s.height
    };
    const readCommon = (builder: RGPassBuilder) => {
      if (linearDepthHandle) {
        builder.read(linearDepthHandle);
      }
      // Roughness/normal MRT outputs, HiZ and the scene color copy are reached
      // through DrawContext fields; the dependency list carries their handles.
      for (const dep of s.dependencies) {
        builder.read(dep);
      }
    };
    const getLinearDepth = (rg: RGExecuteContext) =>
      linearDepthHandle ? rg.getTexture<Texture2D>(linearDepthHandle) : ctx.linearDepthTexture!;

    // 1. Trace one GGX-sampled ray per trace texel through the nearest-depth
    // pyramid: hit uv, density and confidence, or the direction of a miss.
    const halfRes = !!ctx.camera.ssrHalfResolution;
    const traceWidth = halfRes ? Math.max(1, Math.ceil(s.width / 2)) : s.width;
    const traceHeight = halfRes ? Math.max(1, Math.ceil(s.height / 2)) : s.height;
    // Hit uv must resolve a pixel at full resolution, past half float's precision
    const halfFloatHit = !ctx.device.getDeviceCaps().textureCaps.supportFloatColorBuffer;
    const traceDesc: RGTextureDesc = {
      format: halfFloatHit ? 'rgba16f' : 'rgba32f',
      sizeMode: 'absolute',
      width: traceWidth,
      height: traceHeight
    };
    const traceResult = graph.addPass('SSR:Trace', (builder) => {
      readCommon(builder);
      const hit = builder.createTexture({ ...traceDesc, label: 'SSR:hit' });
      const fb = builder.createFramebuffer({
        label: 'SSR:traceFB',
        width: traceWidth,
        height: traceHeight,
        colorAttachments: hit,
        depthAttachment: halfRes ? null : s.sceneDepthAttachment,
        ignoreDepthStencil: halfRes
      });
      builder.setExecute((rg) => {
        const device = ctx.device;
        device.pushDeviceStates();
        try {
          device.setFramebuffer(rg.getFramebuffer(fb));
          this.trace(ctx, getLinearDepth(rg), halfRes, halfFloatHit);
        } finally {
          device.popDeviceStates();
        }
      });
      return { hit };
    });

    // 2. Resolve each pixel's reflection from the rays of the trace texels around it,
    // reading the radiance where they hit from the last frame's scene color.
    const motionVectorHandle = s.blackboard.get(FrameResources.MotionVector);
    const historySize = { width: s.width, height: s.height };
    const sceneHistoryDesc: RGTextureDesc = {
      format: 'rgba16f',
      sizeMode: 'absolute',
      width: s.width,
      height: s.height,
      mipLevels: fullMipLevelCount(s.width, s.height)
    };
    const prevSceneHandle =
      history && motionVectorHandle
        ? history.importPreviousIfCompatible(
            graph,
            RGHistoryResources.SSR_SCENE_COLOR,
            sceneHistoryDesc,
            historySize
          )
        : null;
    const getSceneColor = (rg: RGExecuteContext) =>
      noFogHandle
        ? rg.getTexture<Texture2D>(noFogHandle)
        : (ctx.sceneColorTexture ?? rg.getTexture<Texture2D>(s.input));
    const resolveHandle = graph.addPass('SSR:Resolve', (builder) => {
      builder.read(s.input);
      if (noFogHandle) {
        builder.read(noFogHandle);
      }
      builder.read(traceResult.hit);
      if (prevSceneHandle && motionVectorHandle) {
        builder.read(prevSceneHandle);
        builder.read(motionVectorHandle);
      }
      readCommon(builder);
      const out = builder.createTexture({ ...texDesc, label: 'SSR:resolve' });
      const fb = builder.createFramebuffer({
        label: 'SSR:resolveFB',
        width: s.width,
        height: s.height,
        colorAttachments: out,
        depthAttachment: s.sceneDepthAttachment,
        ignoreDepthStencil: false
      });
      builder.setExecute((rg) => {
        const device = ctx.device;
        device.pushDeviceStates();
        try {
          device.setFramebuffer(rg.getFramebuffer(fb));
          this.resolve(
            ctx,
            getSceneColor(rg),
            getLinearDepth(rg),
            rg.getTexture<Texture2D>(traceResult.hit),
            halfRes ? 2 : 1,
            prevSceneHandle ? rg.getTexture<Texture2D>(prevSceneHandle) : null,
            prevSceneHandle && motionVectorHandle ? rg.getTexture<Texture2D>(motionVectorHandle) : null
          );
        } finally {
          device.popDeviceStates();
        }
      });
      return out;
    });
    let reflectHandle = resolveHandle;

    // 4. Optional temporal resolve against last frame's reflection.
    const wantTemporal = !!ctx.camera.ssrTemporal;
    const prevReflectHandle =
      wantTemporal && history && motionVectorHandle
        ? history.importPreviousIfCompatible(graph, RGHistoryResources.SSR_REFLECT, texDesc, historySize)
        : null;
    const prevMotionVectorHandle =
      wantTemporal && history && motionVectorHandle
        ? history.importPreviousIfCompatible(
            graph,
            RGHistoryResources.SSR_MOTION_VECTOR,
            texDesc,
            historySize
          )
        : null;
    if (motionVectorHandle && prevReflectHandle && prevMotionVectorHandle) {
      const resolvedHandle = reflectHandle;
      reflectHandle = graph.addPass('SSR:Temporal', (builder) => {
        builder.read(resolvedHandle);
        builder.read(prevReflectHandle);
        builder.read(prevMotionVectorHandle);
        builder.read(motionVectorHandle);
        readCommon(builder);
        const out = builder.createTexture({ ...texDesc, label: 'SSR:temporal' });
        const fb = builder.createFramebuffer({
          label: 'SSR:temporalFB',
          width: s.width,
          height: s.height,
          colorAttachments: out,
          depthAttachment: s.sceneDepthAttachment,
          ignoreDepthStencil: false
        });
        builder.setExecute((rg) => {
          const device = ctx.device;
          device.pushDeviceStates();
          try {
            this.temporal(
              ctx,
              rg.getTexture<Texture2D>(resolvedHandle),
              getLinearDepth(rg),
              rg.getTexture<Texture2D>(prevReflectHandle),
              rg.getTexture<Texture2D>(prevMotionVectorHandle),
              rg.getFramebuffer(fb)
            );
          } finally {
            device.popDeviceStates();
          }
        });
        return out;
      });
    }

    // 5. Combine reflections with the scene color and queue history commits.
    const finalReflectHandle = reflectHandle;
    return graph.addPass('PostEffect:SSR', (builder) => {
      builder.read(s.input);
      if (noFogHandle) {
        builder.read(noFogHandle);
      }
      builder.read(finalReflectHandle);
      if (motionVectorHandle) {
        builder.read(motionVectorHandle);
      }
      readCommon(builder);
      const output = s.createOutput(builder, { needDepthAttachment: true });
      const sceneHistory = history
        ? builder.createTexture({ ...sceneHistoryDesc, label: 'SSR:sceneHistory' })
        : null;
      const sceneHistoryFB = sceneHistory
        ? builder.createFramebuffer({
            label: 'SSR:sceneHistoryFB',
            width: s.width,
            height: s.height,
            colorAttachments: sceneHistory,
            depthAttachment: null,
            ignoreDepthStencil: true
          })
        : null;
      builder.setExecute((rg) => {
        const device = ctx.device;
        device.pushDeviceStates();
        try {
          device.setFramebuffer(output.framebuffer ? rg.getFramebuffer(output.framebuffer) : null);
          const inputTex = rg.getTexture<Texture2D>(s.input);
          const reflectanceTex = rg.getTexture<Texture2D>(finalReflectHandle);
          copyTexture(
            inputTex,
            device.getFramebuffer()!,
            fetchSampler('clamp_nearest_nomip'),
            AbstractPostEffect.getDefaultRenderState(ctx, 'eq')
          );
          this.combine(ctx, inputTex, reflectanceTex, output.srgbOutput, false);
          if (history && sceneHistory && sceneHistoryFB) {
            // What the next frame's rays see where they land: the fog-free scene with
            // this frame's reflections in it, prefiltered for their cones. Without a
            // depth attachment the combine covers the sky too, which the mips average in.
            // The framebuffer builds the mips when the pass ends
            const sceneHistoryTex = rg.getTexture<Texture2D>(sceneHistory);
            device.setFramebuffer(rg.getFramebuffer(sceneHistoryFB));
            this.combine(ctx, getSceneColor(rg), reflectanceTex, false, true);
            history.queueRetainedCommit(
              RGHistoryResources.SSR_SCENE_COLOR,
              sceneHistoryDesc,
              historySize,
              sceneHistoryTex
            );
          }
          if (wantTemporal && history) {
            history.queueRetainedCommit(
              RGHistoryResources.SSR_REFLECT,
              {
                format: reflectanceTex.format,
                sizeMode: 'absolute',
                width: reflectanceTex.width,
                height: reflectanceTex.height
              },
              { width: reflectanceTex.width, height: reflectanceTex.height },
              reflectanceTex
            );
            if (ctx.motionVectorTexture) {
              history.queueRetainedCommit(
                RGHistoryResources.SSR_MOTION_VECTOR,
                {
                  format: ctx.motionVectorTexture.format,
                  sizeMode: 'absolute',
                  width: ctx.motionVectorTexture.width,
                  height: ctx.motionVectorTexture.height
                },
                { width: ctx.motionVectorTexture.width, height: ctx.motionVectorTexture.height },
                ctx.motionVectorTexture
              );
            }
          }
        } finally {
          device.popDeviceStates();
        }
      });
      return output.color;
    });
  }
  /**
   * Program cache key of the resolve and combine programs, which embed the
   * environment fallback.
   */
  private fallbackHash(ctx: DrawContext, probes: boolean) {
    const hasEnvRadiance = !!ctx.env!.light.envLight?.hasRadiance();
    return `${hasEnvRadiance ? ctx.env!.light.getHash() : ''}:${probes ? 1 : 0}`;
  }
  /** @internal */
  combine(
    ctx: DrawContext,
    inputColorTexture: Texture2D,
    reflectanceTex: Texture2D,
    srgbOut: boolean,
    forHistory: boolean
  ) {
    const device = ctx.device;
    const probes = ssrFallbackUsesProbes(ctx);
    const hash = this.fallbackHash(ctx, probes);
    let program = SSR._combineProgram[hash];
    if (program === undefined) {
      program = this._createCombineProgrm(ctx, probes);
      SSR._combineProgram[hash] = program;
    }
    // A bind group of its own for each draw in the frame, so neither sees the
    // other's bindings
    const bindGroupKey = `${hash}:${forHistory ? 1 : 0}`;
    let bindGroup = this._combineBindGroup[bindGroupKey];
    if (!bindGroup) {
      bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
      this._combineBindGroup[bindGroupKey] = bindGroup;
    }
    const nearestSampler = fetchSampler('clamp_nearest');
    bindGroup.setTexture('colorTex', inputColorTexture, fetchSampler('clamp_linear'));
    bindGroup.setTexture('reflectanceTex', reflectanceTex, fetchSampler('clamp_linear'));
    bindGroup.setTexture('roughnessTex', ctx.SceneRoughnessTexture!, nearestSampler);
    bindGroup.setTexture('normalTex', ctx.SceneNormalTexture!, nearestSampler);
    bindGroup.setTexture('depthTex', ctx.linearDepthTexture!, nearestSampler);
    bindGroup.setValue('ssrMaxRoughness', ctx.camera.ssrMaxRoughness);
    bindGroup.setValue('cameraNearFar', new Vector2(ctx.camera.getNearPlane(), ctx.camera.getFarPlane()));
    bindGroup.setValue('invViewMatrix', ctx.camera.worldMatrix);
    bindGroup.setValue('invProjMatrix', Matrix4x4.invert(ctx.camera.getProjectionMatrix()));
    bindGroup.setValue(
      'targetSize',
      new Vector4(
        inputColorTexture.width,
        inputColorTexture.height,
        inputColorTexture.width,
        inputColorTexture.height
      )
    );
    bindEnvFallback(bindGroup, ctx, probes);
    bindGroup.setValue('flip', this.needFlip(device) ? 1 : 0);
    bindGroup.setValue('srgbOut', srgbOut ? 1 : 0);
    device.setProgram(program);
    device.setBindGroup(0, bindGroup);
    this.drawFullscreenQuad(AbstractPostEffect.getDefaultRenderState(ctx, DEPTH_COMPARE_FARTHER));
  }
  /** @internal */
  resolve(
    ctx: DrawContext,
    inputColorTexture: Texture2D,
    sceneDepthTexture: Texture2D,
    traceTexture: Texture2D,
    traceScale: number,
    sceneHistoryTexture: Nullable<Texture2D>,
    motionVectorTexture: Nullable<Texture2D>
  ) {
    const device = ctx.device;
    const probes = ssrFallbackUsesProbes(ctx);
    const hasHistory = !!sceneHistoryTexture && !!motionVectorTexture;
    const hash = `${this.fallbackHash(ctx, probes)}:${hasHistory ? 1 : 0}`;
    let program = SSR._resolveProgram[hash];
    if (program === undefined) {
      program = this._createResolveProgram(ctx, probes, hasHistory);
      SSR._resolveProgram[hash] = program;
    }
    let bindGroup = this._resolveBindGroup[hash];
    if (!bindGroup) {
      bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
      this._resolveBindGroup[hash] = bindGroup;
    }
    if (hasHistory) {
      bindGroup.setTexture('historyTex', sceneHistoryTexture, fetchSampler('clamp_linear'));
      bindGroup.setTexture('motionTex', motionVectorTexture, fetchSampler('clamp_nearest_nomip'));
      bindGroup.setValue('historyScale', ctx.camera.historyPreExposureCorrection);
      bindGroup.setValue('historyMaxMip', sceneHistoryTexture.mipLevelCount - 1);
    }
    // At full resolution the 2x2 footprint is the pixel and three neighbours, the
    // quadrant cycling per frame so no direction is favoured
    const frame = device.frameInfo.frameCounter;
    bindGroup.setValue(
      'footprintJitter',
      traceScale > 1 ? new Vector2(0, 0) : new Vector2(frame & 1 ? 0.5 : -0.5, frame & 2 ? 0.5 : -0.5)
    );
    const nearestSampler = fetchSampler('clamp_nearest');
    bindGroup.setTexture('colorTex', inputColorTexture, fetchSampler('clamp_linear'));
    bindGroup.setTexture('traceTex', traceTexture, fetchSampler('clamp_nearest_nomip'));
    bindGroup.setValue('traceScale', traceScale);
    bindGroup.setTexture('roughnessTex', ctx.SceneRoughnessTexture!, nearestSampler);
    bindGroup.setTexture('normalTex', ctx.SceneNormalTexture!, nearestSampler);
    bindGroup.setTexture('depthTex', sceneDepthTexture, nearestSampler);
    bindGroup.setValue('ssrMaxRoughness', ctx.camera.ssrMaxRoughness);
    bindGroup.setValue('cameraNearFar', new Vector2(ctx.camera.getNearPlane(), ctx.camera.getFarPlane()));
    bindGroup.setValue(
      'targetSize',
      new Vector4(
        inputColorTexture.width,
        inputColorTexture.height,
        sceneDepthTexture.width,
        sceneDepthTexture.height
      )
    );
    bindGroup.setValue('invProjMatrix', Matrix4x4.invert(ctx.camera.getProjectionMatrix()));
    bindGroup.setValue('viewMatrix', ctx.camera.viewMatrix);
    bindGroup.setValue('invViewMatrix', ctx.camera.worldMatrix);
    bindEnvFallback(bindGroup, ctx, probes);
    bindGroup.setValue('flip', this.needFlip(device) ? 1 : 0);
    device.clearFrameBuffer(SSR_CLEAR_COLOR, null, null);
    device.setProgram(program);
    device.setBindGroup(0, bindGroup);
    this.drawFullscreenQuad(getReceiverRenderState(ctx));
  }
  /** @internal */
  trace(ctx: DrawContext, sceneDepthTexture: Texture2D, halfRes: boolean, halfFloatHit: boolean) {
    const device = ctx.device;
    const hiZ = ctx.HiZTexture!;
    const key = `${halfRes ? 1 : 0}:${halfFloatHit ? 1 : 0}`;
    let program = SSR._traceProgram[key];
    if (program === undefined) {
      program = this._createTraceProgram(ctx, halfRes, halfFloatHit);
      SSR._traceProgram[key] = program;
    }
    let bindGroup = this._traceBindGroup[key];
    if (!bindGroup) {
      bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
      this._traceBindGroup[key] = bindGroup;
    }
    const nearestSampler = fetchSampler('clamp_nearest');
    bindGroup.setTexture('depthTex', sceneDepthTexture, nearestSampler);
    bindGroup.setTexture('roughnessTex', ctx.SceneRoughnessTexture!, nearestSampler);
    bindGroup.setTexture('normalTex', ctx.SceneNormalTexture!, nearestSampler);
    bindGroup.setTexture('hizTex', hiZ, nearestSampler);
    bindGroup.setValue('cameraNearFar', new Vector2(ctx.camera.getNearPlane(), ctx.camera.getFarPlane()));
    bindGroup.setValue('projMatrix', ctx.camera.getProjectionMatrix());
    bindGroup.setValue('invProjMatrix', Matrix4x4.invert(ctx.camera.getProjectionMatrix()));
    bindGroup.setValue('viewMatrix', ctx.camera.viewMatrix);
    bindGroup.setValue('ssrParams', ctx.camera.ssrParams);
    bindGroup.setValue('ssrMaxRoughness', ctx.camera.ssrMaxRoughness);
    bindGroup.setValue(
      'targetSize',
      new Vector4(sceneDepthTexture.width, sceneDepthTexture.height, hiZ.width, hiZ.height)
    );
    bindGroup.setValue('hizMaxMip', hiZ.mipLevelCount - 1);
    const frame = device.frameInfo.frameCounter;
    bindGroup.setValue('frameIndex', frame % SSR_SEQUENCE_LENGTH);
    if (halfRes) {
      // The pixel of each 2x2 quad that traces cycles over four frames, the
      // diagonal first, so a still view gathers a ray from every pixel
      const start = frame % 4;
      const o = (k: number) => SSR_QUAD_ORDER[(start + k) % 4];
      bindGroup.setValue('quadOffsets0', new Vector4(o(0)[0], o(0)[1], o(1)[0], o(1)[1]));
      bindGroup.setValue('quadOffsets1', new Vector4(o(2)[0], o(2)[1], o(3)[0], o(3)[1]));
    }
    bindGroup.setValue('flip', this.needFlip(device) ? 1 : 0);
    device.clearFrameBuffer(SSR_CLEAR_COLOR, null, null);
    device.setProgram(program);
    device.setBindGroup(0, bindGroup);
    // At full resolution the scene depth and receiver stencil cull the pixels; the
    // half-resolution target cannot use them, and its shader tests the quad instead
    this.drawFullscreenQuad(
      halfRes ? AbstractPostEffect.getDefaultRenderState(ctx, 'always') : getReceiverRenderState(ctx)
    );
  }
  /** @internal */
  temporal(
    ctx: DrawContext,
    currentReflectTex: Texture2D,
    sceneDepthTexture: Texture2D,
    prevReflectTex: Texture2D,
    prevMotionVectorTex: Texture2D,
    outFramebuffer: FrameBuffer
  ) {
    const device = ctx.device;
    let program = SSR._temporalProgram;
    if (!program) {
      program = this._createTemporalProgram(ctx);
      SSR._temporalProgram = program;
    }
    if (!this._temporalBindGroup) {
      this._temporalBindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
    }
    this._temporalBindGroup.setTexture('historyColorTex', prevReflectTex, fetchSampler('clamp_linear_nomip'));
    this._temporalBindGroup.setTexture(
      'currentColorTex',
      currentReflectTex,
      fetchSampler('clamp_nearest_nomip')
    );
    this._temporalBindGroup.setTexture(
      'currentDepthTex',
      sceneDepthTexture,
      fetchSampler('clamp_nearest_nomip')
    );
    this._temporalBindGroup.setTexture(
      'motionVector',
      ctx.motionVectorTexture!,
      fetchSampler('clamp_nearest_nomip')
    );
    this._temporalBindGroup.setTexture(
      'prevMotionVector',
      prevMotionVectorTex,
      fetchSampler('clamp_nearest_nomip')
    );
    this._temporalBindGroup.setValue('flip', this.needFlip(device) ? 1 : 0);
    this._temporalBindGroup.setValue(
      'texSize',
      new Vector2(sceneDepthTexture.width, sceneDepthTexture.height)
    );
    this._temporalBindGroup.setValue('temporalWeight', ctx.camera.ssrTemporalWeight);
    this._temporalBindGroup.setValue('historyScale', ctx.camera.historyPreExposureCorrection);
    device.setFramebuffer(outFramebuffer);
    device.clearFrameBuffer(SSR_CLEAR_COLOR, null, null);
    device.setProgram(program);
    device.setBindGroup(0, this._temporalBindGroup);
    this.drawFullscreenQuad(getReceiverRenderState(ctx));
  }
  /** @internal */
  private _createCombineProgrm(ctx: DrawContext, probes: boolean) {
    const program = ctx.device.buildRenderProgram({
      vertex(pb) {
        this.flip = pb.int().uniform(0);
        this.$inputs.pos = pb.vec2().attrib('position');
        this.$outputs.uv = pb.vec2();
        if (ctx.env!.light.envLight?.hasRadiance()) {
          ctx.env!.light.envLight.initShaderBindings(pb);
        }
        pb.main(function () {
          this.$builtins.position = pb.vec4(this.$inputs.pos, DEPTH_FARTHEST, 1);
          this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
          this.$if(pb.notEqual(this.flip, 0), function () {
            this.$builtins.position.y = pb.neg(this.$builtins.position.y);
          });
        });
      },
      fragment(pb) {
        this.colorTex = pb.tex2D().uniform(0);
        this.reflectanceTex = pb.tex2D().uniform(0);
        this.roughnessTex = pb.tex2D().uniform(0);
        this.normalTex = pb.tex2D().uniform(0);
        // Linear depth is r32f/rg32f and is only sampled with nearest
        // filtering, so it must use the non-filtering float sample type on
        // adapters without float32-filterable.
        this.depthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.targetSize = pb.vec4().uniform(0);
        this.cameraNearFar = pb.vec2().uniform(0);
        this.invViewMatrix = pb.mat4().uniform(0);
        this.invProjMatrix = pb.mat4().uniform(0);
        this.ssrMaxRoughness = pb.float().uniform(0);
        this.srgbOut = pb.int().uniform(0);
        declareEnvFallback(this, ctx, probes);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.screenUV = pb.div(pb.vec2(this.$builtins.fragCoord.xy), this.targetSize.xy);
          this.$l.sceneColor = pb.textureSampleLevel(this.colorTex, this.screenUV, 0).rgb;
          this.$l.roughnessInfo = pb.textureSampleLevel(this.roughnessTex, this.screenUV, 0);
          // The split-sum BRDF term the light pass stored; it left the surface's
          // whole specular reflection of its surroundings out of the scene colour
          this.$l.specular = pb.clamp(this.roughnessInfo.rgb, pb.vec3(0), pb.vec3(1));
          this.$l.combined = this.sceneColor;
          this.$if(pb.greaterThan(ssrMax3(this, this.specular), 0), function () {
            this.$l.reflection = ssrEnvFallback(this, ctx, probes, this.screenUV, this.roughnessInfo);
            this.$l.traced = ssrRoughnessFade(this, this.roughnessInfo.a, this.ssrMaxRoughness);
            // Alpha is the share of the filtered value that resolved pixels made up;
            // a pixel the receiver passes never reached reads zero and keeps the
            // environment, so a stencil that disagrees with the term above costs the
            // trace, never the reflection
            this.$l.resolved = pb.textureSampleLevel(this.reflectanceTex, this.screenUV, 0);
            this.$if(
              pb.and(pb.greaterThan(this.traced, 0), pb.greaterThan(this.resolved.a, 1e-3)),
              function () {
                this.reflection = pb.mix(
                  this.reflection,
                  pb.div(this.resolved.rgb, this.resolved.a),
                  this.traced
                );
              }
            );
            this.combined = pb.add(this.sceneColor, pb.mul(this.specular, this.reflection));
          });
          this.$if(pb.equal(this.srgbOut, 0), function () {
            this.$outputs.outColor = pb.vec4(this.combined, 1);
          }).$else(function () {
            this.$outputs.outColor = pb.vec4(linearToGamma(this, this.combined), 1);
          });
        });
      }
    })!;
    program.name = '@SSR_Combine';
    return program;
  }
  /** @internal */
  private _createResolveProgram(ctx: DrawContext, probes: boolean, hasHistory: boolean) {
    const program = ctx.device.buildRenderProgram({
      vertex(pb) {
        this.flip = pb.int().uniform(0);
        this.$inputs.pos = pb.vec2().attrib('position');
        this.$outputs.uv = pb.vec2();
        if (ctx.env!.light.envLight?.hasRadiance()) {
          ctx.env!.light.envLight.initShaderBindings(pb);
        }
        pb.main(function () {
          this.$builtins.position = pb.vec4(this.$inputs.pos, DEPTH_FARTHEST, 1);
          this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
          this.$if(pb.notEqual(this.flip, 0), function () {
            this.$builtins.position.y = pb.neg(this.$builtins.position.y);
          });
        });
      },
      fragment(pb) {
        this.colorTex = pb.tex2D().uniform(0);
        if (hasHistory) {
          this.historyTex = pb.tex2D().uniform(0);
          this.motionTex = pb.tex2D().uniform(0);
          // The history is at the last frame's pre-exposure, see Camera.historyPreExposureCorrection
          this.historyScale = pb.float().uniform(0);
          this.historyMaxMip = pb.float().uniform(0);
        }
        // rgba32f hit data, read with textureLoad
        this.traceTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.traceScale = pb.float().uniform(0);
        this.footprintJitter = pb.vec2().uniform(0);
        this.roughnessTex = pb.tex2D().uniform(0);
        this.normalTex = pb.tex2D().uniform(0);
        this.depthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.cameraNearFar = pb.vec2().uniform(0);
        this.targetSize = pb.vec4().uniform(0);
        this.viewMatrix = pb.mat4().uniform(0);
        this.invViewMatrix = pb.mat4().uniform(0);
        this.invProjMatrix = pb.mat4().uniform(0);
        this.ssrMaxRoughness = pb.float().uniform(0);
        declareEnvFallback(this, ctx, probes);
        this.$outputs.outColor = pb.vec4();
        pb.func('SSR_loadTrace', [pb.vec2('texel')], function () {
          this.$l.dims = pb.ivec2(pb.textureDimensions(this.traceTex, 0));
          this.$l.coord = pb.clamp(pb.ivec2(this.texel), pb.ivec2(0), pb.sub(this.dims, pb.ivec2(1)));
          this.$return(pb.textureLoad(this.traceTex, this.coord, 0));
        });
        // Radiance arriving from a hit: the last frame's lit and reflected scene where
        // the hit reprojects onto it, prefiltered over the footprint of the sample's
        // cone; this frame's unreflected scene where it does not
        pb.func('SSR_hitRadiance', [pb.vec2('hitUV'), pb.float('footprint')], function () {
          if (hasHistory) {
            this.$l.motion = pb.textureSampleLevel(this.motionTex, this.hitUV, 0).xy;
            this.$l.prevUV = pb.sub(this.hitUV, this.motion);
            this.$if(
              pb.and(
                pb.and(
                  pb.all(pb.greaterThanEqual(this.prevUV, pb.vec2(0))),
                  pb.all(pb.lessThanEqual(this.prevUV, pb.vec2(1)))
                ),
                pb.all(pb.lessThan(pb.abs(this.motion), pb.vec2(5e4)))
              ),
              function () {
                this.$l.lod = pb.clamp(pb.log2(pb.max(this.footprint, 1)), 0, this.historyMaxMip);
                this.$return(
                  pb.mul(pb.textureSampleLevel(this.historyTex, this.prevUV, this.lod).rgb, this.historyScale)
                );
              }
            );
          }
          this.$return(pb.textureSampleLevel(this.colorTex, this.hitUV, 0).rgb);
        });
        // Radiance reflected towards the camera by the surface at each pixel, before
        // its BRDF term. Stachowiak's ratio estimator ("Stochastic Screen-Space
        // Reflections", SIGGRAPH 2015): the rays of the trace texels around the pixel,
        // each weighted by this pixel's BRDF towards where it went over the density it
        // was drawn with, so neighbours' rays serve this pixel as its own would, and
        // by 1 / (1 + luminance) against fireflies. A ray that hit brings the radiance
        // there, blended with the environment by its confidence; one that missed
        // brings the environment
        pb.main(function () {
          this.$l.screenUV = pb.div(pb.vec2(this.$builtins.fragCoord.xy), this.targetSize.xy);
          this.$l.roughnessInfo = pb.textureSampleLevel(this.roughnessTex, this.screenUV, 0);
          this.$l.reflectance = pb.vec3(0);
          this.$if(pb.greaterThan(ssrMax3(this, this.roughnessInfo.rgb), 0), function () {
            this.$l.env = ssrEnvFallback(this, ctx, probes, this.screenUV, this.roughnessInfo);
            this.reflectance = this.env;
            this.$if(pb.lessThan(this.roughnessInfo.a, this.ssrMaxRoughness), function () {
              this.$l.pos = ssrViewPosition(this, this.screenUV).xyz;
              this.$l.worldNormal = pb.sub(
                pb.mul(pb.textureSampleLevel(this.normalTex, this.screenUV, 0).rgb, 2),
                pb.vec3(1)
              );
              this.$l.N = pb.normalize(pb.mul(this.viewMatrix, pb.vec4(this.worldNormal, 0)).xyz);
              this.$l.V = pb.normalize(pb.neg(this.pos));
              this.$l.NoV = pb.clamp(pb.dot(this.N, this.V), 1e-4, 1);
              this.$l.alpha = pb.max(pb.mul(this.roughnessInfo.a, this.roughnessInfo.a), SSR_MIN_ALPHA);
              this.$l.base = pb.floor(
                pb.add(
                  pb.sub(pb.div(this.$builtins.fragCoord.xy, this.traceScale), pb.vec2(0.5)),
                  this.footprintJitter
                )
              );
              this.$l.sum = pb.vec3(0);
              this.$l.sumW = pb.float(0);
              for (let k = 0; k < SSR_RESOLVE_SAMPLES; k++) {
                this.$l[`ray${k}`] = this.SSR_loadTrace(pb.add(this.base, pb.vec2(k & 1, k >> 1)));
                this.$l[`pdf${k}`] = pb.abs(this[`ray${k}`].z);
                this.$if(pb.greaterThan(this[`pdf${k}`], 0), function () {
                  const ray = this[`ray${k}`];
                  this.$l[`L${k}`] = pb.vec3(0);
                  this.$l[`S${k}`] = this.env;
                  this.$if(pb.greaterThan(ray.z, 0), function () {
                    this.$l[`hitPos${k}`] = ssrViewPosition(this, ray.xy).xyz;
                    this[`L${k}`] = pb.normalize(pb.sub(this[`hitPos${k}`], this.pos));
                    // Cone of the sample's solid angle 1 / (n pdf), across the screen
                    // distance the ray travelled
                    this.$l[`footprint${k}`] = pb.mul(
                      2,
                      pb.length(pb.mul(pb.sub(ray.xy, this.screenUV), this.targetSize.xy)),
                      pb.sqrt(pb.div(1, pb.mul(SSR_RESOLVE_SAMPLES * Math.PI, this[`pdf${k}`])))
                    );
                    this[`S${k}`] = pb.mix(
                      this.env,
                      this.SSR_hitRadiance(ray.xy, this[`footprint${k}`]),
                      pb.clamp(ray.w, 0, 1)
                    );
                  }).$else(function () {
                    this[`L${k}`] = ssrOctDecode(this, ray.xy);
                  });
                  this.$l[`w${k}`] = pb.div(
                    pb.div(
                      ssrBRDFCosine(this, this.N, this.V, this[`L${k}`], this.alpha, this.NoV),
                      this[`pdf${k}`]
                    ),
                    pb.add(1, pb.dot(this[`S${k}`], pb.vec3(0.2126, 0.7152, 0.0722)))
                  );
                  this.sum = pb.add(this.sum, pb.mul(this[`S${k}`], this[`w${k}`]));
                  this.sumW = pb.add(this.sumW, this[`w${k}`]);
                });
              }
              this.$if(pb.greaterThan(this.sumW, 0), function () {
                this.reflectance = pb.div(this.sum, this.sumW);
              });
            });
          });
          // Alpha 1 marks a resolved pixel against the zero the pass cleared to
          this.$outputs.outColor = pb.vec4(this.reflectance, 1);
        });
      }
    })!;
    program.name = `@SSR_Resolve${hasHistory ? '_History' : ''}`;
    return program;
  }
  /** @internal */
  private _createTemporalProgram(ctx: DrawContext) {
    const program = ctx.device.buildRenderProgram({
      vertex(pb) {
        this.flip = pb.int().uniform(0);
        this.$inputs.pos = pb.vec2().attrib('position');
        this.$outputs.uv = pb.vec2();
        pb.main(function () {
          this.$builtins.position = pb.vec4(this.$inputs.pos, DEPTH_FARTHEST, 1);
          this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
          this.$if(pb.notEqual(this.flip, 0), function () {
            this.$builtins.position.y = pb.neg(this.$builtins.position.y);
          });
        });
      },
      fragment(pb) {
        this.historyColorTex = pb.tex2D().uniform(0);
        this.currentColorTex = pb.tex2D().uniform(0);
        this.currentDepthTex = pb.tex2D().uniform(0);
        this.motionVector = pb.tex2D().uniform(0);
        this.prevMotionVector = pb.tex2D().uniform(0);
        this.texSize = pb.vec2().uniform(0);
        this.temporalWeight = pb.float().uniform(0);
        // The history is at the last frame's pre-exposure, see Camera.historyPreExposureCorrection
        this.historyScale = pb.float().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.screenUV = pb.div(pb.vec2(this.$builtins.fragCoord.xy), this.texSize);
          this.$l.current = pb.textureSampleLevel(this.currentColorTex, this.screenUV, 0);
          this.$l.currentColor = this.current.rgb;
          this.$l.resolvedColor = temporalResolve(
            this,
            this.currentColorTex,
            this.historyColorTex,
            this.currentDepthTex,
            this.motionVector,
            this.prevMotionVector,
            this.screenUV,
            this.texSize,
            0,
            this.historyScale
          );
          this.$l.w = pb.clamp(this.temporalWeight, 0, 1);
          // The current frame's coverage passes through for the combine
          this.$outputs.outColor = pb.vec4(
            pb.mix(this.currentColor, this.resolvedColor, this.w),
            this.current.a
          );
        });
      }
    })!;
    program.name = '@SSR_Temporal';
    return program;
  }
  /** @internal */
  private _createTraceProgram(ctx: DrawContext, halfRes: boolean, halfFloatHit: boolean) {
    const program = ctx.device.buildRenderProgram({
      vertex(pb) {
        this.flip = pb.int().uniform(0);
        this.$inputs.pos = pb.vec2().attrib('position');
        this.$outputs.uv = pb.vec2();
        pb.main(function () {
          this.$builtins.position = pb.vec4(this.$inputs.pos, DEPTH_FARTHEST, 1);
          this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
          this.$if(pb.notEqual(this.flip, 0), function () {
            this.$builtins.position.y = pb.neg(this.$builtins.position.y);
          });
        });
      },
      fragment(pb) {
        this.depthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.roughnessTex = pb.tex2D().uniform(0);
        this.normalTex = pb.tex2D().uniform(0);
        // Hi-Z is read with textureLoad, so it needs no float filtering
        this.hizTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.cameraNearFar = pb.vec2().uniform(0);
        this.projMatrix = pb.mat4().uniform(0);
        this.invProjMatrix = pb.mat4().uniform(0);
        this.viewMatrix = pb.mat4().uniform(0);
        this.ssrParams = pb.vec4().uniform(0);
        this.ssrMaxRoughness = pb.float().uniform(0);
        this.targetSize = pb.vec4().uniform(0);
        this.hizMaxMip = pb.int().uniform(0);
        this.frameIndex = pb.float().uniform(0);
        if (halfRes) {
          this.quadOffsets0 = pb.vec4().uniform(0);
          this.quadOffsets1 = pb.vec4().uniform(0);
        }
        this.$outputs.outHit = pb.vec4();
        // Whether the pixel holds a surface SSR traces: a receiver (non-zero BRDF
        // term), below the roughness cutoff, not the sky
        pb.func('SSR_traceCandidate', [pb.vec2('pixel')], function () {
          this.$if(pb.any(pb.greaterThanEqual(this.pixel, this.targetSize.xy)), function () {
            this.$return(false);
          });
          this.$l.uv = pb.div(pb.add(this.pixel, pb.vec2(0.5)), this.targetSize.xy);
          this.$l.info = pb.textureSampleLevel(this.roughnessTex, this.uv, 0);
          this.$return(
            pb.and(
              pb.and(
                pb.greaterThan(ssrMax3(this, this.info.rgb), 0),
                pb.lessThan(this.info.a, this.ssrMaxRoughness)
              ),
              pb.lessThan(ShaderHelper.sampleLinearDepth(this, this.depthTex, this.uv, 0), 1)
            )
          );
        });
        pb.main(function () {
          this.$outputs.outHit = pb.vec4(0);
          this.$l.texel = pb.floor(this.$builtins.fragCoord.xy);
          this.$l.pixel = pb.vec2(-1);
          if (halfRes) {
            // The first pixel of the quad, in this frame's order, that has a surface
            // to trace from, so a quad only partly covered by receivers still traces
            const offsets = [
              this.quadOffsets0.xy,
              this.quadOffsets0.zw,
              this.quadOffsets1.xy,
              this.quadOffsets1.zw
            ];
            for (let k = 0; k < 4; k++) {
              this.$if(pb.lessThan(this.pixel.x, 0), function () {
                this.$l[`candidate${k}`] = pb.add(pb.mul(this.texel, 2), offsets[k]);
                this.$if(this.SSR_traceCandidate(this[`candidate${k}`]), function () {
                  this.pixel = this[`candidate${k}`];
                });
              });
            }
          } else {
            this.$if(this.SSR_traceCandidate(this.texel), function () {
              this.pixel = this.texel;
            });
          }
          this.$if(pb.greaterThanEqual(this.pixel.x, 0), function () {
            this.$l.uv = pb.div(pb.add(this.pixel, pb.vec2(0.5)), this.targetSize.xy);
            this.$l.roughness = pb.textureSampleLevel(this.roughnessTex, this.uv, 0).a;
            this.$l.viewPos = ssrViewPosition(this, this.uv).xyz;
            this.$l.worldNormal = pb.sub(
              pb.mul(pb.textureSampleLevel(this.normalTex, this.uv, 0).rgb, 2),
              pb.vec3(1)
            );
            this.$l.N = pb.normalize(pb.mul(this.viewMatrix, pb.vec4(this.worldNormal, 0)).xyz);
            this.$l.V = pb.normalize(pb.neg(this.viewPos));
            this.$l.alpha = pb.max(pb.mul(this.roughness, this.roughness), SSR_MIN_ALPHA);
            this.$l.u = SSR_sampleRandom(this, this.pixel, this.frameIndex);
            this.$l.ray = SSR_sampleGGXReflection(this, this.N, this.V, this.alpha, this.u, SSR_BRDF_BIAS);
            this.$if(pb.greaterThan(this.ray.w, 0), function () {
              this.$l.origin = pb.add(
                this.viewPos,
                pb.mul(this.N, pb.max(0.01, pb.mul(pb.neg(this.viewPos.z), 0.002)))
              );
              this.$l.hit = screenSpaceRayTracing_MinZ(
                this,
                this.origin,
                this.ray.xyz,
                this.viewMatrix,
                this.projMatrix,
                this.invProjMatrix,
                this.ssrParams.x,
                this.ssrParams.y,
                this.ssrParams.z,
                this.targetSize,
                this.hizTex,
                this.hizMaxMip,
                this.normalTex
              );
              // A mirror's density exceeds half float's range
              this.$l.pdf = halfFloatHit ? pb.min(this.ray.w, 65000) : this.ray.w;
              // A hit keeps its uv, the resolve finds the direction from it; a miss
              // keeps its direction, marked by a negative density
              this.$if(pb.greaterThan(this.hit.w, 0), function () {
                this.$outputs.outHit = pb.vec4(this.hit.xy, this.pdf, this.hit.w);
              }).$else(function () {
                this.$outputs.outHit = pb.vec4(ssrOctEncode(this, this.ray.xyz), pb.neg(this.pdf), 0);
              });
            });
          });
        });
      }
    })!;
    program.name = `@SSR_Trace${halfRes ? '_Half' : ''}`;
    return program;
  }
}
