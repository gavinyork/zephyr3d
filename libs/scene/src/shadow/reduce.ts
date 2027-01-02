import type { BaseTexture, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import { Blitter } from '../blitter';

/** Largest number of texels along each side that are averaged into one ahead of the blur */
const MAX_REDUCTION = 16;

/**
 * How many texels along each side of a shadow map become one in the blurred map, a power of two.
 *
 * The blur takes a few samples some texels apart, each of which has to stand for everything up to the
 * next: a single texel for each makes as many steps of a soft edge as there are samples. And the blurred
 * map has no detail that is finer than that, so that it does not need more texels either.
 *
 * @param shadowMap - The shadow map
 * @param spacing - How far apart the samples of the blur are, in the units of its radius
 * @internal
 */
export function getShadowMapReduction(shadowMap: BaseTexture, spacing: number) {
  if (shadowMap.format === 'rgba8unorm') {
    return 1;
  }
  // The faces of a cube are twice as wide in the units the blur is measured in
  const texels = shadowMap.isTextureCube() ? spacing / 2 : spacing;
  let reduction = 1;
  while (reduction < texels && reduction < MAX_REDUCTION && shadowMap.width % (reduction * 2) === 0) {
    reduction *= 2;
  }
  return reduction;
}

/**
 * Base of what averages blocks of texels of a shadow map into one texel each, with the same weight for
 * every texel.
 *
 * @internal
 */
export abstract class ShadowMapReduceBlitter extends Blitter {
  private _factor = 1;
  /** Texels along each side of a block */
  get factor() {
    return this._factor;
  }
  set factor(val) {
    if (this._factor !== val) {
      this._factor = val;
      this.invalidateHash();
    }
  }
  /**
   * Goes over samples that are spread evenly over the block
   *
   * @param srcUV - The middle of the block
   * @param count - Samples along each side of the block
   * @param body - Called with where the sample is to be taken
   */
  protected forEachSample(
    scope: PBInsideFunctionScope,
    srcUV: PBShaderExp,
    count: number,
    body: (scope: PBInsideFunctionScope, uv: PBShaderExp) => void
  ) {
    const pb = scope.$builder;
    // From one sample to the next. The blocks are as far apart as the texels written.
    scope.$l.stepX = pb.div(pb.dpdx(srcUV), count);
    scope.$l.stepY = pb.div(pb.dpdy(srcUV), count);
    scope.$for(pb.int('y'), 0, count, function () {
      this.$for(pb.int('x'), 0, count, function () {
        this.$l.offset = pb.sub(pb.vec2(pb.float(this.x), pb.float(this.y)), pb.vec2((count - 1) / 2));
        this.$l.uv = pb.add(srcUV, pb.mul(this.stepX, this.offset.x), pb.mul(this.stepY, this.offset.y));
        body(this, this.uv as PBShaderExp);
      });
    });
  }
  protected calcHash() {
    return `${this._factor}`;
  }
}
