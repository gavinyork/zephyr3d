import type { BindGroup, GPUProgram, Texture2D } from '@zephyr3d/device';
import type { DrawContext, Primitive } from '../render';
import { AbstractPostEffect, PostEffectLayer } from './posteffect';
import type { PostEffectSetupContext } from './posteffect';
import { linearToGamma } from '../shaders/misc';
import { ShaderHelper } from '../material/shader/helper';
import { fetchSampler } from '../utility/misc';
import { BoxShape } from '../shapes';
import { computeTemporalFilterWeights, TAA_DEBUG_NONE, temporalResolve } from '../shaders/temporal';
import type { Nullable } from '@zephyr3d/base';
import { DEPTH_COMPARE_DEFAULT, DEPTH_FARTHEST, Vector2, Vector4 } from '@zephyr3d/base';
import { RGHistoryResources } from '../render/rendergraph/history_resources';
import { FrameResources } from '../render/rendergraph/blackboard';
import type { RGHandle, RGTextureDesc } from '../render/rendergraph/types';

/** @internal */
export class TAA extends AbstractPostEffect {
  /** Resolve programs by debug view, whether they upsample and whether only a region is resolved */
  private static _resolveProgram: Map<string, GPUProgram> = new Map();
  private static _skyMotionVectorProgram: Nullable<GPUProgram> = null;
  private static _box: Primitive;
  private static readonly _texSize = new Vector2();
  private static readonly _inputSize = new Vector2();
  private static readonly _jitterShift = new Vector2();
  private static readonly _filterWeights = new Vector4();
  /** Bind groups of the resolve at 1:1, upsampling and of a region, whose layouts differ */
  private _bindGroup: [Nullable<BindGroup>, Nullable<BindGroup>, Nullable<BindGroup>];
  private _skyMotionVectorBindGroup: Nullable<BindGroup>;
  constructor() {
    super();
    this._bindGroup = [null, null, null];
    this._layer = PostEffectLayer.end;
    this._skyMotionVectorBindGroup = null;
  }
  /**
   * Resolves the opaque scene into a texture of the same size, for what is drawn over it next to show,
   * see Material.distortsSceneColor.
   *
   * @param source - The opaque scene of this frame, as jittered
   * @param history - What this wrote in the last frame
   * @param prevMotionVectors - Motion vectors of the last frame
   * @param target - Receives the scene without jitter
   * @param region - Texture coordinates of the corners of the part that is resolved, (u0, v0, u1, v1).
   *   The rest is only copied.
   * @internal
   */
  resolveSceneColor(
    ctx: DrawContext,
    source: Texture2D,
    history: Texture2D,
    prevMotionVectors: Texture2D,
    target: Texture2D,
    region: Vector4
  ) {
    const device = ctx.device;
    const framebuffer = device.pool.fetchTemporalFramebuffer(false, 0, 0, target, null);
    device.pushDeviceStates();
    try {
      device.setFramebuffer(framebuffer);
      device.setViewport(null);
      device.setScissor(null);
      this._resolve(
        ctx,
        source,
        ctx.linearDepthTexture!,
        ctx.motionVectorTexture!,
        history,
        prevMotionVectors,
        false,
        TAA_DEBUG_NONE,
        region
      );
    } finally {
      device.popDeviceStates();
      device.pool.releaseFrameBuffer(framebuffer);
    }
  }
  renderSkyMotionVectors(ctx: DrawContext) {
    const fb = ctx.device.pool.fetchTemporalFramebuffer(
      false,
      0,
      0,
      ctx.motionVectorTexture!,
      ctx.depthTexture
    );
    const program = TAA._getSkyMotionVectorProgram(ctx);
    if (!this._skyMotionVectorBindGroup) {
      this._skyMotionVectorBindGroup = ctx.device.createBindGroup(program.bindGroupLayouts[0]);
    }
    const box = TAA._getBox(ctx);
    this._skyMotionVectorBindGroup.setValue('VPMatrix', ctx.camera.viewProjectionMatrix);
    this._skyMotionVectorBindGroup.setValue('prevVPMatrix', ctx.camera.prevVPMatrix!);
    this._skyMotionVectorBindGroup.setValue('cameraPos', ctx.camera.getWorldPosition());
    this._skyMotionVectorBindGroup.setValue('prevCameraPos', ctx.camera.prevPosition!);
    ctx.device.pushDeviceStates();
    ctx.device.setProgram(program);
    ctx.device.setBindGroup(0, this._skyMotionVectorBindGroup);
    ctx.device.setRenderStates(AbstractPostEffect.getDefaultRenderState(ctx, DEPTH_COMPARE_DEFAULT));
    ctx.device.setFramebuffer(fb);
    box.draw();
    ctx.device.popDeviceStates();
    ctx.device.pool.releaseFrameBuffer(fb);
  }
  apply(ctx: DrawContext, inputColorTexture: Texture2D, sceneDepthTexture: Texture2D, srgbOutput: boolean) {
    const historyManager = ctx.camera.getHistoryResourceManager();
    const prevColorTex = historyManager!.tryGetPrevious(RGHistoryResources.TAA_COLOR);
    const prevMotionVectorTex = historyManager!.tryGetPrevious(RGHistoryResources.TAA_MOTION_VECTOR);
    const target = ctx.device.getFramebuffer();
    const outputWidth = target ? target.getWidth() : ctx.device.getDrawingBufferWidth();
    const outputHeight = target ? target.getHeight() : ctx.device.getDrawingBufferHeight();
    if (
      !prevColorTex ||
      !prevMotionVectorTex ||
      prevColorTex.width !== outputWidth ||
      prevColorTex.height !== outputHeight ||
      prevMotionVectorTex.width !== ctx.motionVectorTexture!.width ||
      prevMotionVectorTex.height !== ctx.motionVectorTexture!.height
    ) {
      this.passThrough(ctx, inputColorTexture, srgbOutput);
    } else {
      this._resolve(
        ctx,
        inputColorTexture,
        sceneDepthTexture,
        ctx.motionVectorTexture!,
        prevColorTex,
        prevMotionVectorTex,
        srgbOutput
      );
    }
  }
  /** @internal */
  private _resolve(
    ctx: DrawContext,
    inputColorTexture: Texture2D,
    sceneDepthTexture: Texture2D,
    motionVectorTexture: Texture2D,
    prevColorTex: Texture2D,
    prevMotionVectorTex: Texture2D,
    srgbOutput: boolean,
    debug = ctx.camera.TAADebug,
    region: Nullable<Vector4> = null
  ) {
    // The history, and the target, are at the output size; the current frame is smaller when the
    // camera renders at a reduced resolution
    const target = ctx.device.getFramebuffer();
    const outputWidth = target ? target.getWidth() : ctx.device.getDrawingBufferWidth();
    const outputHeight = target ? target.getHeight() : ctx.device.getDrawingBufferHeight();
    const upsample = outputWidth !== inputColorTexture.width || outputHeight !== inputColorTexture.height;
    const key = `${debug}:${upsample ? 1 : 0}:${region ? 1 : 0}`;
    let program = TAA._resolveProgram.get(key);
    if (!program) {
      program = TAA._getResolveProgram(ctx, debug, upsample, !!region);
      TAA._resolveProgram.set(key, program);
    }
    const variant = region ? 2 : upsample ? 1 : 0;
    let bindGroup = this._bindGroup[variant];
    if (!bindGroup) {
      bindGroup = ctx.device.createBindGroup(program.bindGroupLayouts[0]);
      this._bindGroup[variant] = bindGroup;
    }
    bindGroup.setTexture('historyColorTex', prevColorTex, fetchSampler('clamp_linear_nomip'));
    bindGroup.setTexture('currentColorTex', inputColorTexture, fetchSampler('clamp_nearest_nomip'));
    bindGroup.setTexture('currentDepthTex', sceneDepthTexture, fetchSampler('clamp_nearest_nomip'));
    bindGroup.setTexture('motionVector', motionVectorTexture, fetchSampler('clamp_nearest_nomip'));
    bindGroup.setTexture('prevMotionVector', prevMotionVectorTex, fetchSampler('clamp_nearest_nomip'));
    bindGroup.setValue('flip', this.needFlip(ctx.device) ? 1 : 0);
    bindGroup.setValue('srgbOut', srgbOutput ? 1 : 0);
    bindGroup.setValue('historyScale', ctx.camera.historyPreExposureCorrection);
    if (upsample) {
      TAA._texSize.setXY(outputWidth, outputHeight);
      TAA._inputSize.setXY(inputColorTexture.width, inputColorTexture.height);
      // As computeTemporalFilterWeights: the jitter moves the image by half of it in UV
      const jitter = ctx.camera.jitterValue;
      TAA._jitterShift.setXY(
        -jitter.x * 0.5 * inputColorTexture.width,
        -jitter.y * 0.5 * inputColorTexture.height
      );
      bindGroup.setValue('inputSize', TAA._inputSize);
      bindGroup.setValue('jitterShift', TAA._jitterShift);
    } else {
      TAA._texSize.setXY(sceneDepthTexture.width, sceneDepthTexture.height);
      bindGroup.setValue(
        'filterWeights',
        computeTemporalFilterWeights(
          ctx.camera.jitterValue,
          sceneDepthTexture.width,
          sceneDepthTexture.height,
          TAA._filterWeights
        )
      );
    }
    bindGroup.setValue('texSize', TAA._texSize);
    if (region) {
      bindGroup.setValue('region', region);
    }
    ctx.device.setProgram(program);
    ctx.device.setBindGroup(0, bindGroup);
    this.drawFullscreenQuad();
  }
  /** {@inheritDoc AbstractPostEffect.setup}
   *
   * Native implementation: previous-frame color/motion-vector textures are
   * imported as graph resources at build time and this frame's resolve output
   * and motion vectors are queued as retained history commits, making TAA
   * fully self-describing (no builder-side history plumbing).
   */
  setup(s: PostEffectSetupContext): RGHandle {
    const { graph, ctx, history, blackboard } = s;
    const motionVectorHandle = blackboard.get(FrameResources.MotionVector);
    const linearDepthHandle = blackboard.get(FrameResources.LinearDepth);
    if (!history || !motionVectorHandle || !linearDepthHandle) {
      // No temporal inputs available this frame — the legacy path degrades to
      // a pass-through.
      return this._setupFromApply(s);
    }
    // The colour history is at the output size, which this effect scales the chain up to; the
    // motion vectors are the current frame's, at the render size
    const historySize = { width: s.width, height: s.height };
    const motionVectorSize = { width: s.inputWidth, height: s.inputHeight };
    const colorDesc: RGTextureDesc = {
      format: s.colorFormat,
      sizeMode: 'absolute',
      width: s.width,
      height: s.height
    };
    const motionVectorDesc: RGTextureDesc = {
      format: 'rgba16f',
      sizeMode: 'absolute',
      width: s.inputWidth,
      height: s.inputHeight
    };
    const prevColorHandle = history.importPreviousIfCompatible(
      graph,
      RGHistoryResources.TAA_COLOR,
      colorDesc,
      historySize
    );
    const prevMotionVectorHandle = history.importPreviousIfCompatible(
      graph,
      RGHistoryResources.TAA_MOTION_VECTOR,
      motionVectorDesc,
      motionVectorSize
    );

    return graph.addPass('PostEffect:TAA', (builder) => {
      builder.read(s.input);
      builder.read(linearDepthHandle);
      builder.read(motionVectorHandle);
      if (prevColorHandle) {
        builder.read(prevColorHandle);
      }
      if (prevMotionVectorHandle) {
        builder.read(prevMotionVectorHandle);
      }
      for (const dep of s.dependencies) {
        builder.read(dep);
      }
      // An intermediate texture of its own, never the final target: the history commit below
      // keeps it for the next frame.
      const output = s.createOutput(builder, { forceIntermediate: true });
      builder.setExecute((rg) => {
        const device = ctx.device;
        device.pushDeviceStates();
        try {
          device.setFramebuffer(output.framebuffer ? rg.getFramebuffer(output.framebuffer) : null);
          const inputTexture = rg.getTexture<Texture2D>(s.input);
          const depthTexture = rg.getTexture<Texture2D>(linearDepthHandle);
          const motionVectorTexture = rg.getTexture<Texture2D>(motionVectorHandle);
          const prevColorTex = prevColorHandle ? rg.getTexture<Texture2D>(prevColorHandle) : null;
          const prevMotionVectorTex = prevMotionVectorHandle
            ? rg.getTexture<Texture2D>(prevMotionVectorHandle)
            : null;
          if (
            !prevColorTex ||
            !prevMotionVectorTex ||
            prevColorTex.width !== s.width ||
            prevColorTex.height !== s.height ||
            prevMotionVectorTex.width !== motionVectorTexture.width ||
            prevMotionVectorTex.height !== motionVectorTexture.height
          ) {
            this.passThrough(ctx, inputTexture, output.srgbOutput);
          } else {
            this._resolve(
              ctx,
              inputTexture,
              depthTexture,
              motionVectorTexture,
              prevColorTex,
              prevMotionVectorTex,
              output.srgbOutput
            );
          }
          // Queue this frame's history: the TAA resolve output and the frame's
          // motion vectors. Commits are applied only after the graph executes
          // successfully (HistoryResourceManager.commitFrame).
          const outputTexture = rg.getTexture<Texture2D>(output.color);
          history.queueRetainedCommit(
            RGHistoryResources.TAA_COLOR,
            {
              format: outputTexture.format,
              sizeMode: 'absolute',
              width: outputTexture.width,
              height: outputTexture.height
            },
            { width: outputTexture.width, height: outputTexture.height },
            outputTexture
          );
          history.queueRetainedCommit(
            RGHistoryResources.TAA_MOTION_VECTOR,
            {
              format: motionVectorTexture.format,
              sizeMode: 'absolute',
              width: motionVectorTexture.width,
              height: motionVectorTexture.height
            },
            { width: motionVectorTexture.width, height: motionVectorTexture.height },
            motionVectorTexture
          );
        } finally {
          device.popDeviceStates();
        }
      });
      return output.color;
    });
  }
  /** {@inheritDoc AbstractPostEffect.upscales} */
  upscales(_ctx: DrawContext) {
    return true;
  }
  requireLinearDepthTexture(_ctx: DrawContext) {
    return true;
  }
  requireMotionVectorTexture(_ctx: DrawContext) {
    return true;
  }
  private static _getSkyMotionVectorProgram(ctx: DrawContext) {
    if (!this._skyMotionVectorProgram) {
      this._skyMotionVectorProgram = ctx.device.buildRenderProgram({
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
      this._skyMotionVectorProgram.name = '@TAA_SkyMotionVector';
    }
    return this._skyMotionVectorProgram;
  }
  private static _getBox(_ctx: DrawContext) {
    if (!this._box) {
      this._box = new BoxShape({
        size: 2,
        needNormal: false,
        needUV: false
      });
    }
    return this._box;
  }
  private static _getResolveProgram(ctx: DrawContext, debug: number, upsample: boolean, region: boolean) {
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
        this.srgbOut = pb.int().uniform(0);
        // The history is at the last frame's pre-exposure, see Camera.historyPreExposureCorrection
        this.historyScale = pb.float().uniform(0);
        if (upsample) {
          // Size of the current frame, and its jitter in its own pixels, see TemporalUpsampling
          this.inputSize = pb.vec2().uniform(0);
          this.jitterShift = pb.vec2().uniform(0);
        } else {
          // Current frame reconstruction weights, see computeTemporalFilterWeights
          this.filterWeights = pb.vec4().uniform(0);
        }
        if (region) {
          this.region = pb.vec4().uniform(0);
        }
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.screenUV = pb.div(pb.vec2(this.$builtins.fragCoord.xy), this.texSize);
          if (region) {
            this.$if(
              pb.or(
                pb.any(pb.lessThan(this.screenUV, this.region.xy)),
                pb.any(pb.greaterThan(this.screenUV, this.region.zw))
              ),
              function () {
                this.$outputs.outColor = pb.textureSampleLevel(this.currentColorTex, this.screenUV, 0);
                this.$return();
              }
            );
          }
          this.$l.resolvedColor = temporalResolve(
            this,
            this.currentColorTex,
            this.historyColorTex,
            this.currentDepthTex,
            this.motionVector,
            this.prevMotionVector,
            this.screenUV,
            this.texSize,
            debug,
            this.historyScale,
            upsample ? null : this.filterWeights,
            upsample ? { inputSize: this.inputSize, jitterShift: this.jitterShift } : null
          );
          this.$if(pb.equal(this.srgbOut, 0), function () {
            this.$outputs.outColor = pb.vec4(this.resolvedColor, 1);
          }).$else(function () {
            this.$outputs.outColor = pb.vec4(linearToGamma(this, this.resolvedColor), 1);
          });
        });
      }
    })!;
    program.name = region ? '@TAA_ResolveRegion' : upsample ? '@TAA_ResolveUpsample' : '@TAA_Resolve';
    return program;
  }
}
