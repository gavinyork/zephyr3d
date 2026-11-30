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
import type { SSRTraceMethod } from '../camera/camera';
import {
  screenSpaceRayTracing_HiZ,
  screenSpaceRayTracing_MinZ,
  SSR_interleavedGradientNoise,
  SSR_sampleGGXReflection,
  SSR_sampleRandom
} from '../shaders/ssr';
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
import { BLUE_NOISE_SIZE, getBlueNoiseTexture } from '../utility/textures/bluenoise';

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

/** Rays the resolve reuses per pixel, from trace texels on a disc around it. */
const SSR_RESOLVE_SAMPLES = 8;

/**
 * Outer radius, in trace texels, of the ring the resolve reuses rays from besides the
 * pixel's own texel, for a mirror and for a surface at the roughness cutoff. The ring
 * starts one texel out, so its rays come from texels other than the pixel's own and,
 * at a mirror, from its immediate neighbours, whose lobe singles out the nearest rays
 * anyway; a rough surface gathers more independent rays the wider the ring, and the
 * neighbours' rings overlap less, so their estimates are less alike.
 */
const SSR_REUSE_RADIUS = [1.5, 4] as const;

/**
 * Roughness from which the hierarchical traversal stops at pyramid level 1, and from
 * which at level 2: a rough reflection is blurred over many pixels, so a hit found to a
 * cell of two or four pixels is as good as one found to a pixel, at fewer steps.
 */
const SSR_COARSE_HIT_ROUGHNESS = [0.2, 0.4] as const;

/** The golden angle, which spaces the points of a Vogel disc. */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * Hit distance of a pixel whose rays all missed: the environment, far enough that
 * reprojecting it follows the camera's rotation alone. Within half float's range.
 */
const SSR_MISS_DISTANCE = 1e4;

/**
 * Roughness range over which the temporal pass hands over from reprojecting the
 * reflected image (by its parallax) to reprojecting the surface.
 */
const SSR_PARALLAX_ROUGHNESS = [0.1, 0.4] as const;

/** Standard deviations around the mean the temporal history is clipped to. */
const SSR_VARIANCE_CLIP_GAMMA = 1.25;

/** Frames the temporal running average counts up to before its share is capped. */
const SSR_MAX_HISTORY_LENGTH = 64;

/**
 * Frames a mirror's temporal running average counts up to. A mirror's reflection is
 * nearly noise free and sharp, where lag shows most, so it keeps a short history; the
 * count grows towards {@link SSR_MAX_HISTORY_LENGTH} with roughness as FidelityFX's
 * reflection denoiser has it, `8 + (64 - 8)(1 - exp(-100 alpha))`.
 */
const SSR_MIRROR_HISTORY_LENGTH = 8;

/**
 * Relative difference of depth up to which a reprojected history pixel is taken for the
 * same surface (FidelityFX's disocclusion test, `exp(-|dz| / z) > 0.9`).
 */
const SSR_DEPTH_TOLERANCE = 0.1;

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
 * Weight of a reused ray in the ratio estimator: this pixel's GGX specular BRDF times
 * the cosine, `D Vis NoL` with height-correlated Smith visibility, over the density
 * the ray was drawn with. Without Fresnel: the Fresnel and the lobe's integral are the
 * split-sum term the light pass stored, by which the resolved radiance is weighted later.
 *
 * Capped at the weight the ray would have had if this pixel had drawn it, the density
 * being the larger of the two (a defensive mixture): a neighbour's rare ray, from the
 * tail of its own lobe, that lands in the peak of this pixel's would otherwise outweigh
 * all the others. The cap `f / pdfOwn` reduces to `2 Vis NoL (NoV + sqrt(a2 + (1 - a2) NoV^2))`.
 */
function ssrReuseWeight(
  scope: PBInsideFunctionScope,
  N: PBShaderExp,
  V: PBShaderExp,
  L: PBShaderExp,
  alpha: PBShaderExp,
  NoV: PBShaderExp,
  pdf: PBShaderExp
): PBShaderExp {
  const pb = scope.$builder;
  pb.func(
    'SSR_reuseWeight',
    [pb.vec3('N'), pb.vec3('V'), pb.vec3('L'), pb.float('alpha'), pb.float('NoV'), pb.float('pdf')],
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
      this.$l.visNoL = pb.mul(this.vis, this.NoL);
      this.$l.ownCap = pb.mul(
        2,
        this.visNoL,
        pb.add(this.NoV, pb.sqrt(pb.add(this.a2, pb.mul(pb.sub(1, this.a2), this.NoV, this.NoV))))
      );
      this.$return(pb.min(pb.div(pb.mul(this.D, this.visNoL), this.pdf), this.ownCap));
    }
  );
  return scope.SSR_reuseWeight(N, V, L, alpha, NoV, pdf) as PBShaderExp;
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
  private static _temporalProgram: Record<number, GPUProgram> = {};
  private _traceBindGroup: Record<string, BindGroup>;
  private _resolveBindGroup: Record<string, BindGroup>;
  private _combineBindGroup: Record<string, BindGroup>;
  private _temporalBindGroup: Record<number, BindGroup>;
  /**
   * Creates an instance of SSR post effect
   */
  constructor() {
    super();
    this._layer = PostEffectLayer.opaque;
    this._traceBindGroup = {};
    this._resolveBindGroup = {};
    this._combineBindGroup = {};
    this._temporalBindGroup = {};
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

    // 3. Optional temporal accumulation against last frame's reflection and moments;
    // without history it passes the resolve through and seeds the moments.
    const wantTemporal = !!ctx.camera.ssrTemporal && !!motionVectorHandle;
    const prevReflectHandle =
      wantTemporal && history
        ? history.importPreviousIfCompatible(graph, RGHistoryResources.SSR_REFLECT, texDesc, historySize)
        : null;
    const prevMomentsHandle =
      wantTemporal && history
        ? history.importPreviousIfCompatible(graph, RGHistoryResources.SSR_MOMENTS, texDesc, historySize)
        : null;
    let momentsHandle: Nullable<RGHandle> = null;
    if (wantTemporal && motionVectorHandle) {
      const resolvedHandle = reflectHandle;
      const prevReflect = prevMomentsHandle ? prevReflectHandle : null;
      const prevMoments = prevReflectHandle ? prevMomentsHandle : null;
      const temporalResult = graph.addPass('SSR:Temporal', (builder) => {
        builder.read(resolvedHandle);
        if (prevReflect && prevMoments) {
          builder.read(prevReflect);
          builder.read(prevMoments);
        }
        builder.read(motionVectorHandle);
        readCommon(builder);
        const out = builder.createTexture({ ...texDesc, label: 'SSR:temporal' });
        const moments = builder.createTexture({ ...texDesc, label: 'SSR:moments' });
        const fb = builder.createFramebuffer({
          label: 'SSR:temporalFB',
          width: s.width,
          height: s.height,
          colorAttachments: [out, moments],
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
              prevReflect ? rg.getTexture<Texture2D>(prevReflect) : null,
              prevMoments ? rg.getTexture<Texture2D>(prevMoments) : null,
              halfRes ? 2 : 1,
              rg.getFramebuffer(fb)
            );
          } finally {
            device.popDeviceStates();
          }
        });
        return { out, moments };
      });
      reflectHandle = temporalResult.out;
      momentsHandle = temporalResult.moments;
    }

    // 4. Combine reflections with the scene color and queue history commits.
    const finalReflectHandle = reflectHandle;
    return graph.addPass('PostEffect:SSR', (builder) => {
      builder.read(s.input);
      if (noFogHandle) {
        builder.read(noFogHandle);
      }
      builder.read(finalReflectHandle);
      if (momentsHandle) {
        builder.read(momentsHandle);
      }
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
            if (momentsHandle) {
              history.queueRetainedCommit(
                RGHistoryResources.SSR_MOMENTS,
                texDesc,
                historySize,
                rg.getTexture<Texture2D>(momentsHandle)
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
    // Rotates each pixel's reuse disc per frame
    bindGroup.setValue('frameIndex', device.frameInfo.frameCounter % SSR_SEQUENCE_LENGTH);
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
    const traceMethod = ctx.camera.ssrTraceMethod;
    const key = `${halfRes ? 1 : 0}:${halfFloatHit ? 1 : 0}:${traceMethod}`;
    let program = SSR._traceProgram[key];
    if (program === undefined) {
      program = this._createTraceProgram(ctx, halfRes, halfFloatHit, traceMethod);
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
    bindGroup.setValue('brdfBias', ctx.camera.ssrBRDFBias);
    bindGroup.setTexture('blueNoiseTex', getBlueNoiseTexture(), fetchSampler('clamp_nearest_nomip'));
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
    prevReflectTex: Nullable<Texture2D>,
    prevMomentsTex: Nullable<Texture2D>,
    traceScale: number,
    outFramebuffer: FrameBuffer
  ) {
    const device = ctx.device;
    const hasHistory = !!prevReflectTex && !!prevMomentsTex;
    const key = hasHistory ? 1 : 0;
    let program = SSR._temporalProgram[key];
    if (!program) {
      program = this._createTemporalProgram(ctx, hasHistory);
      SSR._temporalProgram[key] = program;
    }
    let bindGroup = this._temporalBindGroup[key];
    if (!bindGroup) {
      bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
      this._temporalBindGroup[key] = bindGroup;
    }
    const nearestSampler = fetchSampler('clamp_nearest_nomip');
    bindGroup.setTexture('currentTex', currentReflectTex, nearestSampler);
    bindGroup.setValue('texSize', new Vector2(currentReflectTex.width, currentReflectTex.height));
    bindGroup.setTexture('depthTex', sceneDepthTexture, nearestSampler);
    bindGroup.setValue('cameraNearFar', new Vector2(ctx.camera.getNearPlane(), ctx.camera.getFarPlane()));
    bindGroup.setValue('invProjMatrix', Matrix4x4.invert(ctx.camera.getProjectionMatrix()));
    if (hasHistory) {
      bindGroup.setValue('traceScale', traceScale);
      const linearSampler = fetchSampler('clamp_linear_nomip');
      bindGroup.setTexture('historyTex', prevReflectTex, linearSampler);
      bindGroup.setTexture('prevMomentsTex', prevMomentsTex, linearSampler);
      bindGroup.setTexture('motionTex', ctx.motionVectorTexture!, nearestSampler);
      bindGroup.setTexture('roughnessTex', ctx.SceneRoughnessTexture!, nearestSampler);
      bindGroup.setValue('invViewMatrix', ctx.camera.worldMatrix);
      // Unjittered, as the motion vectors are
      bindGroup.setValue('currVPMatrix', ctx.camera.viewProjectionMatrix);
      bindGroup.setValue('prevVPMatrix', ctx.camera.prevVPMatrix ?? ctx.camera.viewProjectionMatrix);
      bindGroup.setValue('temporalWeight', ctx.camera.ssrTemporalWeight);
      bindGroup.setValue('historyScale', ctx.camera.historyPreExposureCorrection);
    }
    bindGroup.setValue('flip', this.needFlip(device) ? 1 : 0);
    device.setFramebuffer(outFramebuffer);
    device.clearFrameBuffer(SSR_CLEAR_COLOR, null, null);
    device.setProgram(program);
    device.setBindGroup(0, bindGroup);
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
            // Alpha is non-zero where the resolve ran (one plus the hit distance); a
            // pixel the receiver passes never reached reads zero and keeps the
            // environment, so a stencil that disagrees with the term above costs the
            // trace, never the reflection
            this.$l.resolved = pb.textureSampleLevel(this.reflectanceTex, this.screenUV, 0);
            this.$if(pb.and(pb.greaterThan(this.traced, 0), pb.greaterThan(this.resolved.a, 0)), function () {
              this.reflection = pb.mix(this.reflection, this.resolved.rgb, this.traced);
            });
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
        this.frameIndex = pb.float().uniform(0);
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
          this.$l.hitDistance = pb.float(SSR_MISS_DISTANCE);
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
              // The pixel's own trace texel, then a Vogel ring of texels around it, its
              // outer radius growing with the roughness and its rotation random per pixel
              // and frame, so neither neighbours nor successive frames reuse the same rays
              this.$l.tracePos = pb.div(this.$builtins.fragCoord.xy, this.traceScale);
              this.$l.reuseRadius = pb.mix(
                SSR_REUSE_RADIUS[0],
                SSR_REUSE_RADIUS[1],
                pb.clamp(pb.div(this.roughnessInfo.a, pb.max(this.ssrMaxRoughness, 1e-4)), 0, 1)
              );
              this.$l.discRotation = pb.mul(
                SSR_interleavedGradientNoise(this, this.$builtins.fragCoord.xy, this.frameIndex),
                2 * Math.PI
              );
              this.$l.sum = pb.vec3(0);
              this.$l.sumW = pb.float(0);
              this.$l.distanceSum = pb.float(0);
              this.$l.distanceW = pb.float(0);
              for (let k = 0; k < SSR_RESOLVE_SAMPLES; k++) {
                if (k === 0) {
                  this.$l[`ray${k}`] = this.SSR_loadTrace(pb.floor(this.tracePos));
                } else {
                  // From one texel out to the outer radius, evenly in area
                  const j = k - 1;
                  const ringFraction = Math.sqrt(j / (SSR_RESOLVE_SAMPLES - 2));
                  this.$l[`angle${k}`] = pb.add(this.discRotation, j * GOLDEN_ANGLE);
                  this.$l[`ray${k}`] = this.SSR_loadTrace(
                    pb.floor(
                      pb.add(
                        this.tracePos,
                        pb.mul(
                          pb.vec2(pb.cos(this[`angle${k}`]), pb.sin(this[`angle${k}`])),
                          pb.add(1, pb.mul(pb.sub(this.reuseRadius, 1), ringFraction))
                        )
                      )
                    )
                  );
                }
                this.$l[`pdf${k}`] = pb.abs(this[`ray${k}`].z);
                this.$if(pb.greaterThan(this[`pdf${k}`], 0), function () {
                  const ray = this[`ray${k}`];
                  this.$l[`L${k}`] = pb.vec3(0);
                  this.$l[`S${k}`] = this.env;
                  this.$l[`hitDistance${k}`] = pb.float(0);
                  this.$l[`confidence${k}`] = pb.float(0);
                  this.$if(pb.greaterThan(ray.z, 0), function () {
                    this.$l[`hitPos${k}`] = ssrViewPosition(this, ray.xy).xyz;
                    this[`hitDistance${k}`] = pb.length(pb.sub(this[`hitPos${k}`], this.pos));
                    this[`L${k}`] = pb.div(
                      pb.sub(this[`hitPos${k}`], this.pos),
                      pb.max(this[`hitDistance${k}`], 1e-6)
                    );
                    this[`confidence${k}`] = pb.clamp(ray.w, 0, 1);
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
                    ssrReuseWeight(
                      this,
                      this.N,
                      this.V,
                      this[`L${k}`],
                      this.alpha,
                      this.NoV,
                      this[`pdf${k}`]
                    ),
                    pb.add(1, pb.dot(this[`S${k}`], pb.vec3(0.2126, 0.7152, 0.0722)))
                  );
                  this.sum = pb.add(this.sum, pb.mul(this[`S${k}`], this[`w${k}`]));
                  this.sumW = pb.add(this.sumW, this[`w${k}`]);
                  this.$l[`hitWeight${k}`] = pb.mul(this[`w${k}`], this[`confidence${k}`]);
                  this.distanceSum = pb.add(
                    this.distanceSum,
                    pb.mul(this[`hitDistance${k}`], this[`hitWeight${k}`])
                  );
                  this.distanceW = pb.add(this.distanceW, this[`hitWeight${k}`]);
                });
              }
              this.$if(pb.greaterThan(this.sumW, 0), function () {
                this.reflectance = pb.div(this.sum, this.sumW);
              });
              this.$if(pb.greaterThan(this.distanceW, 0), function () {
                this.hitDistance = pb.min(pb.div(this.distanceSum, this.distanceW), SSR_MISS_DISTANCE);
              });
            });
          });
          // Alpha marks a resolved pixel against the zero the pass cleared to, and
          // carries the average distance to the hits for the temporal reprojection
          this.$outputs.outColor = pb.vec4(this.reflectance, pb.add(this.hitDistance, 1));
        });
      }
    })!;
    program.name = `@SSR_Resolve${hasHistory ? '_History' : ''}`;
    return program;
  }
  /** @internal */
  private _createTemporalProgram(ctx: DrawContext, hasHistory: boolean) {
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
        this.currentTex = pb.tex2D().uniform(0);
        this.depthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.cameraNearFar = pb.vec2().uniform(0);
        this.invProjMatrix = pb.mat4().uniform(0);
        if (hasHistory) {
          this.traceScale = pb.float().uniform(0);
          this.historyTex = pb.tex2D().uniform(0);
          this.prevMomentsTex = pb.tex2D().uniform(0);
          this.motionTex = pb.tex2D().uniform(0);
          this.roughnessTex = pb.tex2D().uniform(0);
          this.invViewMatrix = pb.mat4().uniform(0);
          this.currVPMatrix = pb.mat4().uniform(0);
          this.prevVPMatrix = pb.mat4().uniform(0);
          this.temporalWeight = pb.float().uniform(0);
          // The history is at the last frame's pre-exposure, see Camera.historyPreExposureCorrection
          this.historyScale = pb.float().uniform(0);
        }
        this.texSize = pb.vec2().uniform(0);
        this.$outputs.outColor = pb.vec4();
        this.$outputs.outMoments = pb.vec4();
        // Luminance-compressed YCoCg: compressed so a firefly cannot dominate the
        // statistics, YCoCg so the box hugs the colours' spread. Its Y is the
        // luminance the moments track
        pb.func('SSR_toClipSpace', [pb.vec3('c')], function () {
          this.$l.k = pb.div(this.c, pb.add(1, pb.dot(this.c, pb.vec3(0.2126, 0.7152, 0.0722))));
          this.$return(
            pb.vec3(
              pb.add(pb.mul(this.k.g, 0.5), pb.mul(pb.add(this.k.r, this.k.b), 0.25)),
              pb.mul(pb.sub(this.k.r, this.k.b), 0.5),
              pb.sub(pb.mul(this.k.g, 0.5), pb.mul(pb.add(this.k.r, this.k.b), 0.25))
            )
          );
        });
        pb.func('SSR_fromClipSpace', [pb.vec3('y')], function () {
          this.$l.k = pb.vec3(
            pb.add(this.y.x, pb.sub(this.y.y, this.y.z)),
            pb.add(this.y.x, this.y.z),
            pb.sub(pb.sub(this.y.x, this.y.y), this.y.z)
          );
          this.$return(
            pb.div(this.k, pb.max(pb.sub(1, pb.dot(this.k, pb.vec3(0.2126, 0.7152, 0.0722))), 1e-4))
          );
        });
        pb.func('SSR_onScreen', [pb.vec2('uv')], function () {
          this.$return(
            pb.and(
              pb.all(pb.greaterThanEqual(this.uv, pb.vec2(0))),
              pb.all(pb.lessThanEqual(this.uv, pb.vec2(1)))
            )
          );
        });
        pb.main(function () {
          this.$l.uv = pb.div(pb.vec2(this.$builtins.fragCoord.xy), this.texSize);
          this.$l.pixel = pb.ivec2(this.$builtins.fragCoord.xy);
          this.$l.current = pb.textureLoad(this.currentTex, this.pixel, 0);
          this.$l.result = this.current.rgb;
          this.$l.moments = pb.vec4(0);
          this.$if(pb.greaterThan(this.current.a, 0), function () {
            this.$l.currentClip = this.SSR_toClipSpace(this.current.rgb);
            this.$l.currentMoment = pb.vec2(
              this.currentClip.x,
              pb.mul(this.currentClip.x, this.currentClip.x)
            );
            // The surface's view depth goes with the moments, for the next frame's
            // disocclusion test
            this.$l.viewPos = ssrViewPosition(this, this.uv).xyz;
            this.$l.viewDepth = pb.neg(this.viewPos.z);
            // A pixel without history starts its moments from itself
            this.moments = pb.vec4(this.currentMoment, 1, this.viewDepth);
            if (hasHistory) {
              // Spatial statistics of the resolved pixels of a 3x3 neighbourhood spaced a
              // trace texel apart, so it covers nine texels' rays rather than the two or
              // three that adjacent pixels mostly share, and its mean and spread are those
              // of independent estimates
              this.$l.maxPixel = pb.sub(pb.ivec2(this.texSize), pb.ivec2(1));
              this.$l.m1 = pb.vec3(0);
              this.$l.m2 = pb.vec3(0);
              this.$l.n = pb.float(0);
              for (let dy = -1; dy <= 1; dy++) {
                for (let dx = -1; dx <= 1; dx++) {
                  const s = `s${dx + 1}${dy + 1}`;
                  this.$l[s] = pb.textureLoad(
                    this.currentTex,
                    pb.clamp(
                      pb.add(this.pixel, pb.ivec2(pb.mul(pb.vec2(dx, dy), this.traceScale))),
                      pb.ivec2(0),
                      this.maxPixel
                    ),
                    0
                  );
                  this.$if(pb.greaterThan(this[s].a, 0), function () {
                    this.$l.c = this.SSR_toClipSpace(this[s].rgb);
                    this.m1 = pb.add(this.m1, this.c);
                    this.m2 = pb.add(this.m2, pb.mul(this.c, this.c));
                    this.n = pb.add(this.n, 1);
                  });
                }
              }
              this.$l.mean = pb.div(this.m1, this.n);
              this.$l.sigma = pb.sqrt(
                pb.max(pb.sub(pb.div(this.m2, this.n), pb.mul(this.mean, this.mean)), pb.vec3(0))
              );
              // Where the surface was last frame
              this.$l.motion = pb.textureSampleLevel(this.motionTex, this.uv, 0).xy;
              this.$l.surfacePrev = pb.sub(this.uv, this.motion);
              this.$l.surfaceValid = pb.and(
                this.SSR_onScreen(this.surfacePrev),
                pb.all(pb.lessThan(pb.abs(this.motion), pb.vec2(5e4)))
              );
              // Where the reflected image was last frame: the virtual point behind the
              // reflector, the hit distance further along the view ray, which is where
              // a mirror shows it and so moves as the reflection does under parallax
              this.$l.worldPos = pb.mul(this.invViewMatrix, pb.vec4(this.viewPos, 1)).xyz;
              this.$l.eyePos = pb.mul(this.invViewMatrix, pb.vec4(0, 0, 0, 1)).xyz;
              this.$l.toSurface = pb.sub(this.worldPos, this.eyePos);
              this.$l.surfaceDistance = pb.max(pb.length(this.toSurface), 1e-4);
              this.$l.virtualPos = pb.add(
                this.eyePos,
                pb.mul(
                  this.toSurface,
                  pb.div(pb.add(this.surfaceDistance, pb.sub(this.current.a, 1)), this.surfaceDistance)
                )
              );
              this.$l.virtualCurr = pb.mul(this.currVPMatrix, pb.vec4(this.virtualPos, 1));
              this.$l.virtualPrevH = pb.mul(this.prevVPMatrix, pb.vec4(this.virtualPos, 1));
              this.$l.virtualValid = pb.and(
                pb.greaterThan(this.virtualCurr.w, 0),
                pb.greaterThan(this.virtualPrevH.w, 0)
              );
              this.$l.virtualPrev = pb.sub(
                this.uv,
                pb.mul(
                  pb.sub(
                    pb.div(this.virtualCurr.xy, pb.max(this.virtualCurr.w, 1e-6)),
                    pb.div(this.virtualPrevH.xy, pb.max(this.virtualPrevH.w, 1e-6))
                  ),
                  0.5
                )
              );
              this.virtualValid = pb.and(this.virtualValid, this.SSR_onScreen(this.virtualPrev));
              this.$l.virtualUV = pb.clamp(this.virtualPrev, pb.vec2(0), pb.vec2(1));
              this.$l.surfaceUV = pb.clamp(this.surfacePrev, pb.vec2(0), pb.vec2(1));
              this.$l.virtualMoments = pb.textureSampleLevel(this.prevMomentsTex, this.virtualUV, 0);
              this.$l.surfaceMoments = pb.textureSampleLevel(this.prevMomentsTex, this.surfaceUV, 0);
              // A candidate holds this surface's history only where the surface there
              // last frame lay at about this depth, which also fails where that pixel was
              // no receiver, its moments cleared; a disoccluded pixel starts afresh instead
              // of borrowing the occluder's reflection
              this.virtualValid = pb.and(
                this.virtualValid,
                pb.lessThan(
                  pb.abs(pb.sub(this.virtualMoments.w, this.viewDepth)),
                  pb.mul(this.viewDepth, SSR_DEPTH_TOLERANCE)
                )
              );
              this.surfaceValid = pb.and(
                this.surfaceValid,
                pb.lessThan(
                  pb.abs(pb.sub(this.surfaceMoments.w, this.viewDepth)),
                  pb.mul(this.viewDepth, SSR_DEPTH_TOLERANCE)
                )
              );
              this.$l.roughness = pb.textureSampleLevel(this.roughnessTex, this.uv, 0).a;
              this.$l.maxHistory = pb.mix(
                SSR_MIRROR_HISTORY_LENGTH,
                SSR_MAX_HISTORY_LENGTH,
                pb.sub(1, pb.exp(pb.mul(-100, this.roughness, this.roughness)))
              );
              // A sharp reflection follows its image, a blurred one the surface it is
              // on, whose own motion (a moving reflector) the virtual point misses
              this.$l.surfaceShare = pb.smoothStep(
                SSR_PARALLAX_ROUGHNESS[0],
                SSR_PARALLAX_ROUGHNESS[1],
                this.roughness
              );
              this.$l.virtualWeight = this.$choice(
                this.virtualValid,
                this.$choice(this.surfaceValid, pb.sub(1, this.surfaceShare), pb.float(1)),
                pb.float(0)
              );
              this.$l.surfaceWeight = this.$choice(
                this.surfaceValid,
                this.$choice(this.virtualValid, this.surfaceShare, pb.float(1)),
                pb.float(0)
              );
              this.$if(pb.greaterThan(pb.add(this.virtualWeight, this.surfaceWeight), 0), function () {
                this.$l.history = pb.mul(
                  pb.add(
                    pb.mul(pb.textureSampleLevel(this.historyTex, this.virtualUV, 0).rgb, this.virtualWeight),
                    pb.mul(pb.textureSampleLevel(this.historyTex, this.surfaceUV, 0).rgb, this.surfaceWeight)
                  ),
                  this.historyScale
                );
                this.$l.prevMoments = pb.add(
                  pb.mul(this.virtualMoments, this.virtualWeight),
                  pb.mul(this.surfaceMoments, this.surfaceWeight)
                );
                // The window the history may lie in, from the neighbourhood's spread. The
                // resolve reuses rays from a disc rotated per pixel, so neighbours' estimates
                // are nearly independent and their spread is the noise of one. Not the
                // pixel's spread over time: a change raises it, which would widen the window
                // and let the stale history through, the more so the larger the change
                this.$l.halfSize = pb.add(pb.mul(this.sigma, SSR_VARIANCE_CLIP_GAMMA), pb.vec3(1e-5));
                // Variance clipping (Salvi, "An Excursion in Temporal Supersampling", GDC
                // 2016): the history pulled towards the mean onto the window
                this.$l.historyClip = this.SSR_toClipSpace(this.history);
                this.$l.offset = pb.sub(this.historyClip, this.mean);
                this.$l.unit = pb.div(pb.abs(this.offset), this.halfSize);
                this.$l.outside = pb.max(pb.max(pb.max(this.unit.x, this.unit.y), this.unit.z), 1);
                this.$l.clipped = pb.add(this.mean, pb.div(this.offset, this.outside));
                // The new sample is clipped to the window too: a one-frame spike would
                // otherwise enter at the current share and take the whole history to fade
                this.$l.currentOffset = pb.sub(this.currentClip, this.mean);
                this.$l.currentUnit = pb.div(pb.abs(this.currentOffset), this.halfSize);
                this.$l.currentOutside = pb.max(
                  pb.max(pb.max(this.currentUnit.x, this.currentUnit.y), this.currentUnit.z),
                  1
                );
                this.$l.currentClipped = pb.add(this.mean, pb.div(this.currentOffset, this.currentOutside));
                // A running average over the frames the history holds, up to the
                // configured share. The clip alone answers a change: discounting the
                // history for lying outside the window would also discount it for the
                // noise of each frame's estimate, which keeps it outside half the time
                this.$l.historyLength = pb.min(this.prevMoments.z, this.maxHistory);
                this.$l.weight = pb.min(
                  pb.clamp(this.temporalWeight, 0, 1),
                  pb.div(this.historyLength, pb.add(this.historyLength, 1))
                );
                this.result = this.SSR_fromClipSpace(pb.mix(this.currentClipped, this.clipped, this.weight));
                this.moments = pb.vec4(
                  pb.mix(this.currentMoment, this.prevMoments.xy, this.weight),
                  pb.min(pb.add(this.historyLength, 1), this.maxHistory),
                  this.viewDepth
                );
              });
            }
          });
          // Coverage and hit distance pass through for the combine
          this.$outputs.outColor = pb.vec4(this.result, this.current.a);
          this.$outputs.outMoments = this.moments;
        });
      }
    })!;
    program.name = `@SSR_Temporal${hasHistory ? '' : '_Seed'}`;
    return program;
  }
  /** @internal */
  private _createTraceProgram(
    ctx: DrawContext,
    halfRes: boolean,
    halfFloatHit: boolean,
    traceMethod: SSRTraceMethod
  ) {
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
        this.brdfBias = pb.float().uniform(0);
        this.blueNoiseTex = pb.tex2D().uniform(0);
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
            // Per trace texel, so neighbouring rays differ as much as possible
            this.$l.u = SSR_sampleRandom(
              this,
              pb.textureLoad(this.blueNoiseTex, pb.ivec2(pb.mod(this.texel, pb.vec2(BLUE_NOISE_SIZE))), 0).rg,
              this.frameIndex
            );
            this.$l.ray = SSR_sampleGGXReflection(this, this.N, this.V, this.alpha, this.u, this.brdfBias);
            this.$if(pb.greaterThan(this.ray.w, 0), function () {
              this.$l.origin = pb.add(
                this.viewPos,
                pb.mul(this.N, pb.max(0.01, pb.mul(pb.neg(this.viewPos.z), 0.002)))
              );
              this.$l.hit =
                traceMethod === 'march'
                  ? // The fixed-step HZB march (UE's screen-space ray cast), with the
                    // mip rising with roughness and a per-pixel, per-frame step offset
                    screenSpaceRayTracing_HiZ(
                      this,
                      this.origin,
                      this.ray.xyz,
                      this.viewMatrix,
                      this.projMatrix,
                      this.invProjMatrix,
                      this.cameraNearFar,
                      pb.add(this.hizMaxMip, 1),
                      this.ssrParams.y,
                      this.ssrParams.x,
                      this.ssrParams.z,
                      this.targetSize,
                      this.hizTex,
                      this.normalTex,
                      undefined,
                      this.roughness,
                      pb.sub(SSR_interleavedGradientNoise(this, this.texel, this.frameIndex), 0.5)
                    )
                  : screenSpaceRayTracing_MinZ(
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
                      this.normalTex,
                      this.depthTex,
                      this.cameraNearFar,
                      this.$choice(
                        pb.lessThan(this.roughness, SSR_COARSE_HIT_ROUGHNESS[0]),
                        pb.int(0),
                        this.$choice(
                          pb.lessThan(this.roughness, SSR_COARSE_HIT_ROUGHNESS[1]),
                          pb.int(1),
                          pb.int(2)
                        )
                      )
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
