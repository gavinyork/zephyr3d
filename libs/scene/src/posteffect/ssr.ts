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
import { BilateralBlurBlitter } from '../blitter/bilateralblur';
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
 * neighbours (blur, temporal clamp) and later frames (history) still read them.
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
  private static _blurBlitterH: Nullable<BilateralBlurBlitter> = null;
  private static _blurBlitterV: Nullable<BilateralBlurBlitter> = null;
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
  requireMotionVectorTexture(ctx: DrawContext) {
    return !!ctx.camera.ssrTemporal;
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
   * Declares SSR's internal steps (trace, resolve, optional bilateral blur,
   * optional temporal resolve, combine) as individual render graph passes.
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
    // pyramid: hit uv, density and confidence, and the lobe footprint for the blur.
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
      const blur = builder.createTexture({ ...traceDesc, format: 'r16f', label: 'SSR:blurRadius' });
      const fb = builder.createFramebuffer({
        label: 'SSR:traceFB',
        width: traceWidth,
        height: traceHeight,
        colorAttachments: [hit, blur],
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
      return { hit, blur };
    });

    // 2. Resolve reflection color from the trace result.
    const resolveHandle = graph.addPass('SSR:Resolve', (builder) => {
      builder.read(s.input);
      if (noFogHandle) {
        builder.read(noFogHandle);
      }
      builder.read(traceResult.hit);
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
          const inputTex = rg.getTexture<Texture2D>(s.input);
          this.resolve(
            ctx,
            noFogHandle ? rg.getTexture<Texture2D>(noFogHandle) : (ctx.sceneColorTexture ?? inputTex),
            getLinearDepth(rg),
            rg.getTexture<Texture2D>(traceResult.hit),
            halfRes ? 2 : 1
          );
        } finally {
          device.popDeviceStates();
        }
      });
      return out;
    });

    // 3. Optional bilateral blur (horizontal + vertical), guided by the
    // per-pixel blur size the trace stored.
    let reflectHandle = resolveHandle;
    if (ctx.camera.ssrBlurScale > 0 && ctx.camera.ssrBlurKernelSize > 0) {
      reflectHandle = graph.addPass('SSR:Blur', (builder) => {
        builder.read(resolveHandle);
        builder.read(traceResult.blur);
        readCommon(builder);
        const middle = builder.createTexture({ ...texDesc, label: 'SSR:blurH' });
        const out = builder.createTexture({ ...texDesc, label: 'SSR:blur' });
        const middleFB = builder.createFramebuffer({
          label: 'SSR:blurHFB',
          width: s.width,
          height: s.height,
          colorAttachments: middle,
          depthAttachment: s.sceneDepthAttachment,
          ignoreDepthStencil: false
        });
        const outFB = builder.createFramebuffer({
          label: 'SSR:blurFB',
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
            const blurSizeTex = rg.getTexture<Texture2D>(traceResult.blur);
            const blurSizeScale = 255 * ctx.camera.ssrBlurScale;
            const kernelRadius = (Math.max(1, ctx.camera.ssrBlurKernelSize >> 0) - 1) >> 1;
            const stdDev = ctx.camera.ssrBlurStdDev;
            const depthCutoff = ctx.camera.ssrBlurDepthCutoff;
            const blitterH = (SSR._blurBlitterH = SSR._blurBlitterH ?? new BilateralBlurBlitter(false));
            blitterH.renderStates = getReceiverRenderState(ctx);
            this.blurPass(
              ctx,
              blitterH,
              blurSizeTex,
              0,
              blurSizeScale,
              kernelRadius,
              stdDev,
              depthCutoff,
              rg.getTexture<Texture2D>(resolveHandle),
              rg.getFramebuffer(middleFB)
            );
            const blitterV = (SSR._blurBlitterV = SSR._blurBlitterV ?? new BilateralBlurBlitter(true));
            blitterV.renderStates = getReceiverRenderState(ctx);
            this.blurPass(
              ctx,
              blitterV,
              blurSizeTex,
              0,
              blurSizeScale,
              kernelRadius,
              stdDev,
              depthCutoff,
              rg.getTexture<Texture2D>(middle),
              rg.getFramebuffer(outFB)
            );
          } finally {
            device.popDeviceStates();
          }
        });
        return out;
      });
    }

    // 4. Optional temporal resolve against last frame's reflection.
    const wantTemporal = !!ctx.camera.ssrTemporal;
    const motionVectorHandle = wantTemporal ? s.blackboard.get(FrameResources.MotionVector) : null;
    const historySize = { width: s.width, height: s.height };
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
      const blurredHandle = reflectHandle;
      reflectHandle = graph.addPass('SSR:Temporal', (builder) => {
        builder.read(blurredHandle);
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
              rg.getTexture<Texture2D>(blurredHandle),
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
      builder.read(finalReflectHandle);
      if (motionVectorHandle) {
        builder.read(motionVectorHandle);
      }
      readCommon(builder);
      const output = s.createOutput(builder, { needDepthAttachment: true });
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
          this.combine(ctx, inputTex, reflectanceTex, output.srgbOutput);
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
  /** @internal */
  blurPass(
    ctx: DrawContext,
    blitter: BilateralBlurBlitter,
    blurSizeTex: Texture2D,
    blurSizeIndex: number,
    blurSizeScale: number,
    kernelRadius: number,
    stdDev: number,
    depthCutoff: number,
    srcTex: Texture2D,
    fbTo: FrameBuffer
  ) {
    const size = new Vector2(srcTex.width, srcTex.height);
    blitter.kernelRadius = kernelRadius;
    blitter.stdDev = stdDev;
    blitter.size = size;
    blitter.depthTex = ctx.linearDepthTexture ?? null;
    blitter.depthCutoff = depthCutoff;
    blitter.blurSizeTex = blurSizeTex;
    blitter.blurSizeIndex = blurSizeIndex;
    blitter.blurSizeScale = blurSizeScale;
    blitter.sampler = fetchSampler('clamp_nearest_nomip');
    blitter.cameraNearFar.setXY(ctx.camera.getNearPlane(), ctx.camera.getFarPlane());
    blitter.srgbOut = false;
    ctx.device.setFramebuffer(fbTo);
    ctx.device.clearFrameBuffer(SSR_CLEAR_COLOR, null, null);
    blitter.blit(srcTex, fbTo, fetchSampler('clamp_linear_nomip'));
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
  combine(ctx: DrawContext, inputColorTexture: Texture2D, reflectanceTex: Texture2D, srgbOut: boolean) {
    const device = ctx.device;
    const probes = ssrFallbackUsesProbes(ctx);
    const hash = this.fallbackHash(ctx, probes);
    let program = SSR._combineProgram[hash];
    if (program === undefined) {
      program = this._createCombineProgrm(ctx, probes);
      SSR._combineProgram[hash] = program;
    }
    let bindGroup = this._combineBindGroup[hash];
    if (!bindGroup) {
      bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
      this._combineBindGroup[hash] = bindGroup;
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
    traceScale: number
  ) {
    const device = ctx.device;
    const probes = ssrFallbackUsesProbes(ctx);
    const hash = this.fallbackHash(ctx, probes);
    let program = SSR._resolveProgram[hash];
    if (program === undefined) {
      program = this._createResolveProgram(ctx, probes);
      SSR._resolveProgram[hash] = program;
    }
    let bindGroup = this._resolveBindGroup[hash];
    if (!bindGroup) {
      bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
      this._resolveBindGroup[hash] = bindGroup;
    }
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
  private _createResolveProgram(ctx: DrawContext, probes: boolean) {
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
        // rgba32f hit data, read with textureLoad
        this.traceTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.traceScale = pb.float().uniform(0);
        this.roughnessTex = pb.tex2D().uniform(0);
        this.normalTex = pb.tex2D().uniform(0);
        this.depthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.cameraNearFar = pb.vec2().uniform(0);
        this.targetSize = pb.vec4().uniform(0);
        this.invViewMatrix = pb.mat4().uniform(0);
        this.invProjMatrix = pb.mat4().uniform(0);
        this.ssrMaxRoughness = pb.float().uniform(0);
        declareEnvFallback(this, ctx, probes);
        this.$outputs.outColor = pb.vec4();
        // The trace texel covering a full-resolution pixel
        pb.func('SSR_loadTrace', [pb.vec2('pixel')], function () {
          this.$l.dims = pb.ivec2(pb.textureDimensions(this.traceTex, 0));
          this.$l.coord = pb.clamp(
            pb.ivec2(pb.floor(pb.div(this.pixel, this.traceScale))),
            pb.ivec2(0),
            pb.sub(this.dims, pb.ivec2(1))
          );
          this.$return(pb.textureLoad(this.traceTex, this.coord, 0));
        });
        // Radiance reflected towards the camera by the surface at each pixel, before
        // its BRDF term: what the ray hit where it hit, else the environment
        pb.main(function () {
          this.$l.screenUV = pb.div(pb.vec2(this.$builtins.fragCoord.xy), this.targetSize.xy);
          this.$l.roughnessInfo = pb.textureSampleLevel(this.roughnessTex, this.screenUV, 0);
          this.$l.intersectSample = pb.vec4(0);
          this.$l.reflectance = pb.vec3(0);
          this.$if(pb.greaterThan(ssrMax3(this, this.roughnessInfo.rgb), 0), function () {
            this.reflectance = ssrEnvFallback(this, ctx, probes, this.screenUV, this.roughnessInfo);
            this.$if(pb.lessThan(this.roughnessInfo.a, this.ssrMaxRoughness), function () {
              this.intersectSample = this.SSR_loadTrace(this.$builtins.fragCoord.xy);
              this.$l.hitAlpha = pb.clamp(this.intersectSample.w, 0, 1);
              this.$if(pb.greaterThan(this.hitAlpha, 0), function () {
                this.$l.hitUV = pb.clamp(this.intersectSample.xy, pb.vec2(0), pb.vec2(1));
                this.$l.hitRadiance = pb.textureSampleLevel(this.colorTex, this.hitUV, 0).rgb;
                this.$l.hitRoughnessInfo = pb.textureSampleLevel(this.roughnessTex, this.hitUV, 0);
                this.$l.hitSpecular = pb.clamp(this.hitRoughnessInfo.rgb, pb.vec3(0), pb.vec3(1));
                // The scene colour left the hit surface's own specular reflection out
                // as it did everywhere: its environment, and where its own ray hit
                // something, what that ray found, one bounce deep
                this.$if(pb.greaterThan(ssrMax3(this, this.hitSpecular), 0), function () {
                  this.$l.hitReflection = ssrEnvFallback(
                    this,
                    ctx,
                    probes,
                    this.hitUV,
                    this.hitRoughnessInfo
                  );
                  this.$if(pb.lessThan(this.hitRoughnessInfo.a, this.ssrMaxRoughness), function () {
                    this.$l.indirectSample = this.SSR_loadTrace(pb.mul(this.hitUV, this.targetSize.xy));
                    this.$l.indirectAlpha = pb.mul(
                      pb.clamp(this.indirectSample.w, 0, 1),
                      ssrRoughnessFade(this, this.hitRoughnessInfo.a, this.ssrMaxRoughness)
                    );
                    this.$if(pb.greaterThan(this.indirectAlpha, 0), function () {
                      this.hitReflection = pb.mix(
                        this.hitReflection,
                        pb.textureSampleLevel(
                          this.colorTex,
                          pb.clamp(this.indirectSample.xy, pb.vec2(0), pb.vec2(1)),
                          0
                        ).rgb,
                        this.indirectAlpha
                      );
                    });
                  });
                  this.hitRadiance = pb.add(this.hitRadiance, pb.mul(this.hitSpecular, this.hitReflection));
                });
                this.reflectance = pb.mix(this.reflectance, this.hitRadiance, this.hitAlpha);
              });
            });
          });
          // Alpha 1 marks a resolved pixel against the zero the pass cleared to
          this.$outputs.outColor = pb.vec4(this.reflectance, 1);
        });
      }
    })!;
    program.name = '@SSR_Resolve';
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
        this.$outputs.outBlur = pb.vec4();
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
          this.$outputs.outBlur = pb.vec4(0);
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
              this.$outputs.outHit = pb.vec4(this.hit.xy, this.pdf, this.hit.w);
              // Footprint of the lobe where the ray landed, in pixels, for the blur
              this.$l.blurRadius = pb.float(0);
              this.$if(pb.greaterThan(this.roughness, 0.001), function () {
                this.$l.coneAngle = pb.mul(pb.min(this.roughness, 0.999), Math.PI * 0.5);
                this.$l.coneLen = this.$choice(
                  pb.greaterThan(this.hit.w, 0),
                  this.hit.z,
                  pb.min(this.targetSize.x, this.targetSize.y)
                );
                this.$l.opLen = pb.mul(pb.tan(this.coneAngle), this.coneLen, 2);
                this.$l.a2 = pb.mul(this.opLen, this.opLen);
                this.$l.fh2 = pb.mul(this.coneLen, this.coneLen, 4);
                this.blurRadius = pb.div(
                  pb.mul(this.opLen, pb.sub(pb.sqrt(pb.add(this.a2, this.fh2)), this.opLen)),
                  pb.max(pb.mul(this.coneLen, 4), 1e-4)
                );
              });
              this.$outputs.outBlur = pb.vec4(pb.div(this.blurRadius, 255), 0, 0, 1);
            });
          });
        });
      }
    })!;
    program.name = `@SSR_Trace${halfRes ? '_Half' : ''}`;
    return program;
  }
}
