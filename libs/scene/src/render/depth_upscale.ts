import type { BindGroup, FrameBuffer, GPUProgram, RenderStateSet, Texture2D } from '@zephyr3d/device';
import type { Nullable } from '@zephyr3d/base';
import { getDevice } from '../app/api';
import { drawFullscreenQuad } from './fullscreenquad';
import { fetchSampler } from '../utility/misc';

let upscaleProgram: Nullable<GPUProgram> = null;
let upscaleBindGroup: Nullable<BindGroup> = null;
let upscaleRenderStates: Nullable<RenderStateSet> = null;
const upscaleParams = new Float32Array(4);

/**
 * Scales a depth buffer up to the size of the target's depth attachment, nearest texel.
 *
 * @remarks
 * Effects after the upscaling one (TAA) run at the output size but may still depth-test against
 * the scene, which renders at a reduced resolution (see Camera.resolutionScale): editor gizmos
 * drawn over the image are occluded by it. Each output pixel takes the depth of the scene texel
 * it falls in, as a fragment depth, so the copy keeps the exact device depth the scene wrote.
 *
 * @param source - Scene depth attachment to read
 * @param target - Framebuffer whose depth attachment receives the copy, at the output size
 * @internal
 */
export function upscaleSceneDepth(source: Texture2D, target: FrameBuffer) {
  const device = getDevice();
  if (!upscaleProgram) {
    upscaleProgram = device.buildRenderProgram({
      label: 'UpscaleSceneDepth',
      vertex(pb) {
        this.$inputs.pos = pb.vec2().attrib('position');
        pb.main(function () {
          this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
        });
      },
      fragment(pb) {
        // A depth texture bound to a plain float sampler with compare mode off returns its depth in
        // .r on WebGL2, and WebGPU binds depth formats as unfilterable float
        this.srcDepth = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        // xy: source texels per target pixel, zw: last texel of the source
        this.params = pb.vec4().uniform(0);
        this.$outputs.color = pb.vec4();
        pb.main(function () {
          this.$l.texel = pb.ivec2(
            pb.min(pb.floor(pb.mul(this.$builtins.fragCoord.xy, this.params.xy)), this.params.zw)
          );
          this.$builtins.fragDepth = pb.textureLoad(this.srcDepth, this.texel, 0).x;
          this.$outputs.color = pb.vec4(0);
        });
      }
    })!;
    upscaleBindGroup = device.createBindGroup(upscaleProgram.bindGroupLayouts[0]);
    upscaleRenderStates = device.createRenderStateSet();
    upscaleRenderStates.useRasterizerState().setCullMode('none');
    upscaleRenderStates.useDepthState().enableTest(true).enableWrite(true).setCompareFunc('always');
  }
  const depth = target.getDepthAttachment()!;
  upscaleParams[0] = source.width / depth.width;
  upscaleParams[1] = source.height / depth.height;
  upscaleParams[2] = source.width - 1;
  upscaleParams[3] = source.height - 1;
  device.pushDeviceStates();
  try {
    device.setFramebuffer(target);
    device.setViewport(null);
    device.setScissor(null);
    // Unfilterable: WebGPU rejects the bind group with a filtering sampler
    upscaleBindGroup!.setTexture('srcDepth', source, fetchSampler('clamp_nearest_nomip'));
    upscaleBindGroup!.setValue('params', upscaleParams);
    device.setProgram(upscaleProgram);
    device.setBindGroup(0, upscaleBindGroup!);
    drawFullscreenQuad(upscaleRenderStates!);
  } finally {
    device.popDeviceStates();
  }
}
