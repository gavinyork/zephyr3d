import type { AbstractDevice, BindGroup, GPUProgram, Texture2D } from '@zephyr3d/device';
import type { Nullable } from '@zephyr3d/base';
import { AbstractPostEffect, PostEffectLayer } from './posteffect';
import type { PostEffectSetupContext } from './posteffect';
import { FrameResources } from '../render/rendergraph/blackboard';
import type { RGHandle } from '../render/rendergraph/types';
import { linearToGamma } from '../shaders/misc';
import { fetchSampler } from '../utility/misc';

/**
 * Shows the screen-space ambient occlusion the light pass read, in place of the scene.
 *
 * @remarks
 * The occlusion is computed ahead of the light pass and only darkens the indirect light there, so
 * the final image cannot show it alone; see {@link Camera.SSAODebugView}. Last in the chain, after
 * tone mapping, so that the values are shown as they are.
 *
 * @internal
 */
export class ScreenAOView extends AbstractPostEffect {
  private static _program: Nullable<GPUProgram> = null;
  private static _bindGroup: Nullable<BindGroup> = null;
  constructor() {
    super();
    this._layer = PostEffectLayer.end;
  }
  /** {@inheritDoc AbstractPostEffect.requireLinearDepthTexture} */
  requireLinearDepthTexture() {
    return false;
  }
  /** {@inheritDoc AbstractPostEffect.requireDepthAttachment} */
  requireDepthAttachment() {
    return false;
  }
  /** {@inheritDoc AbstractPostEffect.setup} */
  setup(s: PostEffectSetupContext): RGHandle {
    const aoHandle = s.blackboard.get(FrameResources.ScreenAO);
    if (!aoHandle) {
      return s.input;
    }
    return s.graph.addPass('PostEffect:ScreenAOView', (builder) => {
      builder.read(s.input);
      for (const dep of s.dependencies) {
        builder.read(dep);
      }
      builder.read(aoHandle);
      const output = s.createOutput(builder);
      builder.setExecute((rg) => {
        const device = s.ctx.device;
        device.pushDeviceStates();
        try {
          device.setFramebuffer(output.framebuffer ? rg.getFramebuffer(output.framebuffer) : null);
          device.setViewport(null);
          device.setScissor(null);
          this._prepare(device);
          const bindGroup = ScreenAOView._bindGroup!;
          // Sampled by uv: past an upscaling TAA the chain is larger than the render size
          bindGroup.setTexture(
            'aoTex',
            rg.getTexture<Texture2D>(aoHandle),
            fetchSampler('clamp_nearest_nomip')
          );
          bindGroup.setValue('flip', this.needFlip(device) ? 1 : 0);
          bindGroup.setValue('srgbOut', output.srgbOutput ? 1 : 0);
          device.setProgram(ScreenAOView._program);
          device.setBindGroup(0, bindGroup);
          this.drawFullscreenQuad();
        } finally {
          device.popDeviceStates();
        }
      });
      return output.color;
    });
  }
  /** @internal */
  private _prepare(device: AbstractDevice) {
    if (!ScreenAOView._program) {
      ScreenAOView._program = device.buildRenderProgram({
        vertex(pb) {
          this.flip = pb.int().uniform(0);
          this.$inputs.pos = pb.vec2().attrib('position');
          this.$outputs.uv = pb.vec2();
          pb.main(function () {
            this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
            this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
            this.$if(pb.notEqual(this.flip, 0), function () {
              this.$builtins.position.y = pb.neg(this.$builtins.position.y);
            });
          });
        },
        fragment(pb) {
          this.aoTex = pb.tex2D().uniform(0);
          this.srgbOut = pb.int().uniform(0);
          this.$outputs.outColor = pb.vec4();
          pb.main(function () {
            this.$l.ao = pb.vec3(pb.textureSampleLevel(this.aoTex, this.$inputs.uv, 0).r);
            this.$if(pb.notEqual(this.srgbOut, 0), function () {
              this.ao = linearToGamma(this, this.ao);
            });
            this.$outputs.outColor = pb.vec4(this.ao, 1);
          });
        }
      })!;
      ScreenAOView._program.name = '@ScreenAOView';
      ScreenAOView._bindGroup = device.createBindGroup(ScreenAOView._program.bindGroupLayouts[0]);
    }
  }
}
