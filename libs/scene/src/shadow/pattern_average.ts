import type {
  BindGroup,
  FrameBuffer,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  Texture2D
} from '@zephyr3d/device';
import type { Nullable } from '@zephyr3d/base';
import type { BlitType } from '../blitter';
import { Blitter } from '../blitter';
import { cubeFaceAxes } from '../shaders/shadow';
import type { ShadowMapType } from './shadowmapper';

/**
 * Offsets of the texels of an average, which is over 4 of them, half of each of the two outer ones of
 * five. Done along both axes, it leaves nothing of the pattern of 4x4 texels that casters which let a
 * part of the light pass are drawn with, see `ShadowImpl.partialCasters`.
 */
const OFFSETS = [-2, -1, 0, 1, 2];
const WEIGHTS = [0.125, 0.25, 0.25, 0.25, 0.125];

/** Standard deviation of the blur of a map of depths, in texels of the blur */
const BLUR_SIGMA = 4;

/** Reads the texels around the one that is drawn */
abstract class PatternBlitter extends Blitter {
  /** Size of a texel, where the map is 1 wide */
  private _texelSize = 0;
  setup(scope: PBGlobalScope, _type: BlitType) {
    const pb = scope.$builder;
    if (pb.shaderKind === 'fragment') {
      scope.patternTexelSize = pb.float().uniform(0);
    }
  }
  setUniforms(bindGroup: BindGroup) {
    bindGroup.setValue('patternTexelSize', this._texelSize);
  }
  render(source: ShadowMapType, target: FrameBuffer) {
    this._texelSize = 1 / source.width;
    this.blit(source as Texture2D, target);
  }
  protected texelReader(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint'
  ) {
    const pb = scope.$builder;
    if (type === 'cube') {
      // The sides of a face are 2 long where its distance is 1
      cubeFaceAxes(scope, srcUV);
      scope.$l.texelU = pb.mul(scope.axisU, pb.mul(scope.faceAxis, scope.patternTexelSize, 2));
      scope.$l.texelV = pb.mul(scope.axisV, pb.mul(scope.faceAxis, scope.patternTexelSize, 2));
    } else {
      scope.$l.texelU = pb.vec2(scope.patternTexelSize, 0);
      scope.$l.texelV = pb.vec2(0, scope.patternTexelSize);
    }
    return (u: number | PBShaderExp, v: number | PBShaderExp) =>
      this.readTexel(
        scope,
        type,
        srcTex,
        pb.add(srcUV, pb.mul(scope.texelU, u), pb.mul(scope.texelV, v)),
        srcLayer,
        sampleType
      );
  }
}

/** One axis of the average of a map of two moments of the depth and the coverage */
class MomentsAverageBlitter extends PatternBlitter {
  private readonly _horizontal: boolean;
  constructor(horizontal: boolean) {
    super();
    this._horizontal = horizontal;
  }
  filter(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint'
  ) {
    const pb = scope.$builder;
    const read = this.texelReader(scope, type, srcTex, srcUV, srcLayer, sampleType);
    scope.$l.texel = pb.vec4();
    scope.$l.sum = pb.vec3(0);
    OFFSETS.forEach((offset, i) => {
      scope.texel = this._horizontal ? read(offset, 0) : read(0, offset);
      scope.sum = pb.add(
        scope.sum,
        pb.mul(pb.vec3(pb.mul(scope.texel.xy, scope.texel.z), scope.texel.z), WEIGHTS[i])
      );
    });
    return pb.vec4(pb.div(scope.sum.xy, pb.max(scope.sum.z, 1e-6)), scope.sum.z, 1) as PBShaderExp;
  }
  protected calcHash() {
    return `${Number(this._horizontal)}`;
  }
}

/**
 * The slope of the surface that each texel of a map of the depth and the coverage shows. Gives the
 * exponent of an exponential map, how unsure the slope is or -1 for no coverage, and the slope.
 */
class DepthSlopeBlitter extends PatternBlitter {
  /** What the depth is multiplied with in the exponent, below 0 where it grows towards the light */
  exponent = 1;
  setup(scope: PBGlobalScope, type: BlitType) {
    super.setup(scope, type);
    const pb = scope.$builder;
    if (pb.shaderKind === 'fragment') {
      scope.exponent = pb.float().uniform(0);
    }
  }
  setUniforms(bindGroup: BindGroup) {
    super.setUniforms(bindGroup);
    bindGroup.setValue('exponent', this.exponent);
  }
  filter(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint'
  ) {
    const pb = scope.$builder;
    const read = this.texelReader(scope, type, srcTex, srcUV, srcLayer, sampleType);
    scope.$l.texel = read(0, 0);
    // From the same texel of the next patterns, which shows the same surface unless it is across an edge:
    // the two slopes that agree best
    scope.$l.slope = pb.vec2(0);
    scope.$l.difference = pb.vec2(1e20);
    (['x', 'y'] as const).forEach((axis) => {
      const slopes = [-8, -4, 4, 8].map((distance, i) => {
        const name = `${axis}Slope${i}`;
        const texel = axis === 'x' ? read(distance, 0) : read(0, distance);
        scope.$l[name] = pb.mul(pb.sub(texel.x, scope.texel.x), pb.div(scope.exponent, distance));
        return scope[name] as PBShaderExp;
      });
      slopes.forEach((slope1, i) =>
        slopes.slice(i + 1).forEach((slope2) => {
          scope.$if(pb.lessThan(pb.abs(pb.sub(slope1, slope2)), scope.difference[axis]), function () {
            this.difference[axis] = pb.abs(pb.sub(slope1, slope2));
            this.slope[axis] = pb.mul(pb.add(slope1, slope2), 0.5);
          });
        })
      );
    });
    scope.$l.unsure = pb.add(scope.difference.x, scope.difference.y);
    scope.$if(pb.lessThanEqual(scope.texel.y, 0), function () {
      this.unsure = -1;
    });
    return pb.vec4(pb.mul(scope.texel.x, scope.exponent), scope.unsure, scope.slope) as PBShaderExp;
  }
  protected calcHash() {
    return '';
  }
}

/**
 * The average of what {@link DepthSlopeBlitter} gives, as the light that an exponential map lets pass.
 * Gives the logarithm of it, the coverage and the slope of the surface that the light ends up on.
 */
class DepthAverageBlitter extends PatternBlitter {
  /** What the logarithm is multiplied with in the end */
  scale = 1;
  setup(scope: PBGlobalScope, type: BlitType) {
    super.setup(scope, type);
    const pb = scope.$builder;
    if (pb.shaderKind === 'fragment') {
      scope.scale = pb.float().uniform(0);
    }
  }
  setUniforms(bindGroup: BindGroup) {
    super.setUniforms(bindGroup);
    bindGroup.setValue('scale', this.scale);
  }
  filter(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint'
  ) {
    const pb = scope.$builder;
    const read = this.texelReader(scope, type, srcTex, srcUV, srcLayer, sampleType);
    scope.$l.furthest = pb.float(-1e20);
    const texels = OFFSETS.flatMap((v, j) =>
      OFFSETS.map((u, i) => {
        const name = `texel${i}${j}`;
        scope.$l[name] = read(u, v);
        const texel = scope[name] as PBShaderExp;
        scope.$if(pb.greaterThanEqual(texel.y, 0), function () {
          this.furthest = pb.max(this.furthest, texel.x);
        });
        return { texel, weight: WEIGHTS[i] * WEIGHTS[j], u, v };
      })
    );
    // The surface that is the furthest away, which is where the light that passes ends up, by a texel
    // that is sure of its slope
    scope.$l.surface = pb.vec3(0);
    scope.$l.rating = pb.float(1e20);
    texels.forEach(({ texel, u, v }) => {
      scope.$if(pb.greaterThanEqual(texel.y, 0), function () {
        this.$l.texelRating = pb.add(pb.mul(pb.min(texel.y, 1), 100), pb.sub(this.furthest, texel.x));
        this.$if(pb.lessThan(this.texelRating, this.rating), function () {
          this.rating = this.texelRating;
          this.surface = pb.vec3(pb.sub(texel.x, pb.dot(texel.zw, pb.vec2(u, v))), texel.zw);
        });
      });
    });
    // How much of the light that reaches this surface passes. Of the light that reaches a single point
    // of it, it would depend on the slope, and on which of the texels are those the pattern shows.
    scope.$l.sum = pb.vec2(0);
    texels.forEach(({ texel, weight, u, v }) => {
      scope.$if(pb.greaterThanEqual(texel.y, 0), function () {
        this.$l.behind = pb.add(this.surface.x, pb.dot(this.surface.yz, pb.vec2(u, v)));
        this.sum = pb.add(
          this.sum,
          pb.mul(pb.vec2(pb.exp(pb.min(pb.sub(texel.x, this.behind), 0)), 1), weight)
        );
      });
    });
    scope.$l.light = texels[texels.length >> 1].texel.x;
    scope.$if(pb.greaterThan(scope.sum.y, 0), function () {
      this.light = pb.add(this.surface.x, pb.log(pb.max(pb.div(this.sum.x, this.sum.y), 1e-20)));
    });
    return pb.vec4(pb.mul(scope.light, scope.scale), scope.sum.y, scope.surface.yz) as PBShaderExp;
  }
  protected calcHash() {
    return '';
  }
}

/** One axis of the blur of what {@link DepthAverageBlitter} gives, in the same form */
class DepthBlurBlitter extends PatternBlitter {
  private readonly _horizontal: boolean;
  /** How many texels of the blur there are to each side */
  reach = 0;
  /** How many texels of the map the ones of the blur are apart */
  spacing = 1;
  /** What the logarithm is multiplied with in the end */
  scale = 1;
  constructor(horizontal: boolean) {
    super();
    this._horizontal = horizontal;
  }
  setup(scope: PBGlobalScope, type: BlitType) {
    super.setup(scope, type);
    const pb = scope.$builder;
    if (pb.shaderKind === 'fragment') {
      scope.reach = pb.float().uniform(0);
      scope.spacing = pb.float().uniform(0);
      scope.scale = pb.float().uniform(0);
    }
  }
  setUniforms(bindGroup: BindGroup) {
    super.setUniforms(bindGroup);
    bindGroup.setValue('reach', this.reach);
    bindGroup.setValue('spacing', this.spacing);
    bindGroup.setValue('scale', this.scale);
  }
  filter(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint'
  ) {
    const pb = scope.$builder;
    const horizontal = this._horizontal;
    const texelAt = this.texelReader(scope, type, srcTex, srcUV, srcLayer, sampleType);
    const read = (offset: PBShaderExp) => (horizontal ? texelAt(offset, 0) : texelAt(0, offset));
    const slopeOf = (texel: PBShaderExp) => (horizontal ? texel.z : texel.w) as PBShaderExp;
    scope.$l.middle = texelAt(0, 0);
    // The surface that is the furthest away, see DepthAverageBlitter
    scope.$l.furthest = pb.vec4(-1e20, 0, 0, 0);
    scope.$l.furthestOffset = pb.float(0);
    scope.$l.count = pb.add(pb.mul(scope.reach, 2), 1);
    scope.$for(pb.float('i'), 0, scope.count, function () {
      this.$l.offset = pb.mul(pb.sub(this.i, this.reach), this.spacing);
      this.$l.texel = read(this.offset);
      this.$if(
        pb.and(pb.greaterThan(this.texel.y, 0), pb.greaterThan(this.texel.x, this.furthest.x)),
        function () {
          this.furthest = this.texel;
          this.furthestOffset = this.offset;
        }
      );
    });
    scope.$l.slope = slopeOf(scope.furthest);
    scope.$l.surface = pb.sub(scope.furthest.x, pb.mul(scope.slope, scope.furthestOffset));
    scope.$l.sum = pb.vec3(0);
    scope.$for(pb.float('i'), 0, scope.count, function () {
      this.$l.step = pb.sub(this.i, this.reach);
      this.$l.offset = pb.mul(this.step, this.spacing);
      this.$l.texel = read(this.offset);
      this.$l.weight = pb.exp(pb.div(pb.mul(this.step, this.step), -2 * BLUR_SIGMA * BLUR_SIGMA));
      // More light than at the furthest one passes next to what it is in the partial shadow of
      this.$l.light = pb.exp(
        pb.min(pb.sub(this.texel.x, pb.add(this.surface, pb.mul(this.slope, this.offset))), 3)
      );
      this.$l.covered = pb.mul(this.weight, this.texel.y);
      this.sum = pb.add(this.sum, pb.vec3(pb.mul(this.light, this.covered), this.covered, this.weight));
    });
    scope.$if(pb.greaterThan(scope.sum.y, 0), function () {
      this.middle.x = pb.add(this.surface, pb.log(pb.max(pb.div(this.sum.x, this.sum.y), 1e-20)));
    });
    return pb.vec4(
      pb.mul(scope.middle.x, scope.scale),
      pb.div(scope.sum.y, scope.sum.z),
      scope.furthest.zw
    ) as PBShaderExp;
  }
  protected calcHash() {
    return `${Number(this._horizontal)}`;
  }
}

/**
 * Averages the pattern out of a shadow map of moments.
 * @internal
 */
export class MomentsPatternAverage {
  private readonly _horizontal = new MomentsAverageBlitter(true);
  private readonly _vertical = new MomentsAverageBlitter(false);
  /** Draws the average of a shadow map, in the same form, by way of a target for the first of two passes */
  render(source: ShadowMapType, temporary: FrameBuffer, target: FrameBuffer) {
    this._horizontal.render(source, temporary);
    this._vertical.render(temporary.getColorAttachments()[0] as ShadowMapType, target);
  }
}

/**
 * Averages the pattern out of a shadow map of depths, and blurs it.
 * @internal
 */
export class DepthPatternAverage {
  private readonly _slope = new DepthSlopeBlitter();
  private readonly _average = new DepthAverageBlitter();
  private readonly _horizontal = new DepthBlurBlitter(true);
  private readonly _vertical = new DepthBlurBlitter(false);
  /**
   * Draws the average of a shadow map.
   *
   * @param source - The shadow map
   * @param target - Target of the average
   * @param exponent - What the depth is multiplied with in the exponent, below 0 where it grows towards
   * the light
   * @param scale - What the depth is multiplied with in the average
   * @param temporary - Two targets with four channels for what is drawn on the way
   * @param blur - The number of texels of the blur and how many of the map they are apart, or null for
   * no blur
   */
  render(
    source: ShadowMapType,
    target: FrameBuffer,
    exponent: number,
    scale: number,
    temporary: [FrameBuffer, FrameBuffer],
    blur: Nullable<{ kernelSize: number; spacing: number }>
  ) {
    const mapOf = (framebuffer: FrameBuffer) => framebuffer.getColorAttachments()[0] as ShadowMapType;
    const [temporary1, temporary2] = temporary;
    this._slope.exponent = exponent;
    this._slope.render(source, temporary1);
    this._average.scale = blur ? 1 : scale / exponent;
    this._average.render(mapOf(temporary1), blur ? temporary2 : target);
    if (blur) {
      this._horizontal.reach = this._vertical.reach = Math.ceil((blur.kernelSize - 1) / 2);
      this._horizontal.spacing = this._vertical.spacing = blur.spacing;
      this._vertical.scale = scale / exponent;
      this._horizontal.render(mapOf(temporary2), temporary1);
      this._vertical.render(mapOf(temporary1), target);
    }
  }
}
