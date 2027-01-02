import type {
  BindGroup,
  FrameBuffer,
  TextureFormat,
  PBGlobalScope,
  PBShaderExp,
  PBInsideFunctionScope
} from '@zephyr3d/device';
import { getPackedShadowMapClearColor, getShadowMapFarthestDepth, ShadowImpl } from './shadow_impl';
import type { BlitType } from '../blitter';
import { Blitter, GaussianBlurBlitter } from '../blitter';
import {
  computeShadowMapDepth,
  filterShadowESM,
  isDeviceDepthShadow,
  ndcToShadowCoord,
  shadowCoordDepthInRange
} from '../shaders/shadow';
import { decodeNormalizedFloatFromRGBA, encodeNormalizedFloatToRGBA } from '../shaders/misc';
import { LIGHT_TYPE_POINT } from '../values';
import type { ShadowMapParams, ShadowMapType } from './shadowmapper';
import { ShaderHelper } from '../material/shader/helper';
import { getDevice } from '../app/api';
import { fetchSampler } from '../utility/misc';
import { REVERSE_Z, Vector4, type Nullable } from '@zephyr3d/base';
import { computeShadowBias, computeShadowBiasCSM } from './shader';

type ESMImplData = {
  blurFramebuffer: Nullable<FrameBuffer>;
  blurFramebuffer2: Nullable<FrameBuffer>;
};

class BlurBlitter extends GaussianBlurBlitter {
  protected _packFloat = false;
  protected _negateOutput = false;
  get packFloat() {
    return this._packFloat;
  }
  set packFloat(b) {
    if (this._packFloat !== !!b) {
      this._packFloat = !!b;
      this.invalidateHash();
    }
  }
  /**
   * In logarithmic space, whether the filtered exponent is written with its sign changed. The last
   * pass does so for a map whose depth grows towards the light: its exponents are averaged negated.
   */
  get negateOutput() {
    return this._negateOutput;
  }
  set negateOutput(b) {
    if (this._negateOutput !== !!b) {
      this._negateOutput = !!b;
      this.invalidateHash();
    }
  }
  readTexel(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint'
  ) {
    const pb = scope.$builder;
    const texel = super.readTexel(scope, type, srcTex, srcUV, srcLayer, sampleType);
    if (this.packFloat) {
      return pb.vec4(decodeNormalizedFloatFromRGBA(scope, texel), 1, 0, 1);
    } else {
      return texel;
    }
  }
  filter(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint'
  ) {
    const that = this;
    const pb = scope.$builder;
    scope.incrementalGaussian = pb.vec3();
    scope.incrementalGaussian.x = pb.div(1, pb.mul(scope.sigma, Math.sqrt(2 * Math.PI)));
    scope.incrementalGaussian.y = pb.exp(pb.div(-0.5, pb.mul(scope.sigma, scope.sigma)));
    scope.incrementalGaussian.z = pb.mul(scope.incrementalGaussian.y, scope.incrementalGaussian.y);
    scope.coefficientSum = pb.float(0);
    scope.coverageSum = pb.float(0);
    scope.d0 = that.readTexel(scope, type, srcTex, srcUV, srcLayer, sampleType);
    scope.coverage0 = pb.clamp(scope.d0.y, 0, 1);
    scope.coefficientSum = pb.add(scope.coefficientSum, scope.incrementalGaussian.x);
    scope.coverageSum = pb.add(scope.coverageSum, pb.mul(scope.incrementalGaussian.x, scope.coverage0));

    if (that.logSpace) {
      scope.maxLogValue = pb.float(-1e20);
      scope.logValue0 = that._phase === 'horizonal' ? pb.mul(scope.d0.x, scope.multiplier) : scope.d0.x;
      scope.$if(pb.greaterThan(scope.coverage0, 0.000001), function () {
        this.maxLogValue = this.logValue0;
      });
    } else {
      scope.depthSum = pb.mul(scope.incrementalGaussian.x, scope.coverage0, scope.d0.x);
    }

    scope.incrementalGaussian = pb.vec3(
      pb.mul(scope.incrementalGaussian.xy, scope.incrementalGaussian.yz),
      scope.incrementalGaussian.z
    );
    scope.$for(pb.float('i'), 1, scope.numBlurPixelsPerSide, function () {
      this.$l.blurOffset = pb.mul(this.blurMultiplyVec, this.blurSize, this.i);
      this.$l.d1 = that.readTexel(scope, type, srcTex, pb.sub(srcUV, this.blurOffset), srcLayer, sampleType);
      this.$l.d2 = that.readTexel(scope, type, srcTex, pb.add(srcUV, this.blurOffset), srcLayer, sampleType);
      this.$l.coverage1 = pb.clamp(this.d1.y, 0, 1);
      this.$l.coverage2 = pb.clamp(this.d2.y, 0, 1);
      this.coefficientSum = pb.add(this.coefficientSum, pb.mul(this.incrementalGaussian.x, 2));
      this.coverageSum = pb.add(
        this.coverageSum,
        pb.mul(this.incrementalGaussian.x, pb.add(this.coverage1, this.coverage2))
      );
      if (that.logSpace) {
        this.$l.logValue1 = that._phase === 'horizonal' ? pb.mul(this.d1.x, this.multiplier) : this.d1.x;
        this.$l.logValue2 = that._phase === 'horizonal' ? pb.mul(this.d2.x, this.multiplier) : this.d2.x;
        this.$if(pb.greaterThan(this.coverage1, 0.000001), function () {
          this.maxLogValue = pb.max(this.maxLogValue, this.logValue1);
        });
        this.$if(pb.greaterThan(this.coverage2, 0.000001), function () {
          this.maxLogValue = pb.max(this.maxLogValue, this.logValue2);
        });
      } else {
        this.depthSum = pb.add(
          this.depthSum,
          pb.mul(
            this.incrementalGaussian.x,
            pb.add(pb.mul(this.coverage1, this.d1.x), pb.mul(this.coverage2, this.d2.x))
          )
        );
      }
      this.incrementalGaussian = pb.vec3(
        pb.mul(this.incrementalGaussian.xy, this.incrementalGaussian.yz),
        this.incrementalGaussian.z
      );
    });

    if (that.logSpace) {
      scope.incrementalGaussian.x = pb.div(1, pb.mul(scope.sigma, Math.sqrt(2 * Math.PI)));
      scope.incrementalGaussian.y = pb.exp(pb.div(-0.5, pb.mul(scope.sigma, scope.sigma)));
      scope.incrementalGaussian.z = pb.mul(scope.incrementalGaussian.y, scope.incrementalGaussian.y);
      scope.momentSum = pb.float(0);
      scope.$if(pb.greaterThan(scope.coverage0, 0.000001), function () {
        this.momentSum = pb.add(
          this.momentSum,
          pb.mul(
            this.incrementalGaussian.x,
            this.coverage0,
            pb.exp(pb.min(87, pb.sub(this.logValue0, this.maxLogValue)))
          )
        );
      });
      scope.incrementalGaussian = pb.vec3(
        pb.mul(scope.incrementalGaussian.xy, scope.incrementalGaussian.yz),
        scope.incrementalGaussian.z
      );
      scope.$for(pb.float('i'), 1, scope.numBlurPixelsPerSide, function () {
        this.$l.blurOffset = pb.mul(this.blurMultiplyVec, this.blurSize, this.i);
        this.$l.d1 = that.readTexel(
          scope,
          type,
          srcTex,
          pb.sub(srcUV, this.blurOffset),
          srcLayer,
          sampleType
        );
        this.$l.d2 = that.readTexel(
          scope,
          type,
          srcTex,
          pb.add(srcUV, this.blurOffset),
          srcLayer,
          sampleType
        );
        this.$l.coverage1 = pb.clamp(this.d1.y, 0, 1);
        this.$l.coverage2 = pb.clamp(this.d2.y, 0, 1);
        this.$l.logValue1 = that._phase === 'horizonal' ? pb.mul(this.d1.x, this.multiplier) : this.d1.x;
        this.$l.logValue2 = that._phase === 'horizonal' ? pb.mul(this.d2.x, this.multiplier) : this.d2.x;
        this.$if(pb.greaterThan(this.coverage1, 0.000001), function () {
          this.momentSum = pb.add(
            this.momentSum,
            pb.mul(
              this.incrementalGaussian.x,
              this.coverage1,
              pb.exp(pb.min(87, pb.sub(this.logValue1, this.maxLogValue)))
            )
          );
        });
        this.$if(pb.greaterThan(this.coverage2, 0.000001), function () {
          this.momentSum = pb.add(
            this.momentSum,
            pb.mul(
              this.incrementalGaussian.x,
              this.coverage2,
              pb.exp(pb.min(87, pb.sub(this.logValue2, this.maxLogValue)))
            )
          );
        });
        this.incrementalGaussian = pb.vec3(
          pb.mul(this.incrementalGaussian.xy, this.incrementalGaussian.yz),
          this.incrementalGaussian.z
        );
      });
      scope.$l.moment = pb.float(0);
      scope.$if(pb.greaterThan(scope.coverageSum, 0.000001), function () {
        this.moment = pb.add(this.maxLogValue, pb.log(pb.div(this.momentSum, this.coverageSum)));
      });
      return pb.vec4(
        that._negateOutput ? pb.neg(scope.moment) : scope.moment,
        pb.div(scope.coverageSum, scope.coefficientSum),
        0,
        1
      );
    } else {
      scope.$l.depth = pb.float(1);
      scope.$if(pb.greaterThan(scope.coverageSum, 0.000001), function () {
        this.depth = pb.div(this.depthSum, this.coverageSum);
      });
      return pb.vec4(scope.depth, pb.div(scope.coverageSum, scope.coefficientSum), 0, 1);
    }
  }
  writeTexel(scope: PBInsideFunctionScope, type: BlitType, srcUV: PBShaderExp, texel: PBShaderExp) {
    const outTexel = super.writeTexel(scope, type, srcUV, texel);
    if (this.packFloat) {
      return encodeNormalizedFloatToRGBA(scope, outTexel.r);
    } else {
      return outTexel;
    }
  }
  protected calcHash() {
    return `${super.calcHash()}-${Number(this.packFloat)}-${Number(this._negateOutput)}`;
  }
}

/**
 * Averages blocks of texels of a shadow map into one texel each, with the same weight for every texel:
 * the average of their exponents in logarithmic space, that of their depths otherwise.
 */
class ReduceBlitter extends Blitter {
  private _factor = 1;
  private _logSpace = false;
  private _multiplier = 1;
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
  /** Whether the exponents are averaged, which are then written in place of the depth */
  get logSpace() {
    return this._logSpace;
  }
  set logSpace(val) {
    if (this._logSpace !== !!val) {
      this._logSpace = !!val;
      this.invalidateHash();
    }
  }
  /** What the depth is multiplied by to get the exponent */
  get multiplier() {
    return this._multiplier;
  }
  set multiplier(val) {
    this._multiplier = val;
  }
  setup(scope: PBGlobalScope, _type: BlitType) {
    const pb = scope.$builder;
    if (this._logSpace && pb.shaderKind === 'fragment') {
      scope.multiplier = pb.float().uniform(0);
    }
  }
  setUniforms(bindGroup: BindGroup) {
    if (this._logSpace) {
      bindGroup.setValue('multiplier', this._multiplier);
    }
  }
  filter(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'float' | 'int' | 'uint'
  ) {
    const that = this;
    const pb = scope.$builder;
    // From one texel to the next within a block. The blocks are as far apart as the texels written.
    scope.$l.stepX = pb.div(pb.dpdx(srcUV), this._factor);
    scope.$l.stepY = pb.div(pb.dpdy(srcUV), this._factor);
    scope.$l.largest = pb.float(-1e20);
    scope.$l.sum = pb.float(0);
    scope.$l.coverage = pb.float(0);
    scope.$for(pb.int('y'), 0, this._factor, function () {
      this.$for(pb.int('x'), 0, that._factor, function () {
        this.$l.offset = pb.sub(pb.vec2(pb.float(this.x), pb.float(this.y)), pb.vec2((that._factor - 1) / 2));
        this.$l.uv = pb.add(srcUV, pb.mul(this.stepX, this.offset.x), pb.mul(this.stepY, this.offset.y));
        this.$l.texel = that.readTexel(this, type, srcTex, this.uv, srcLayer, sampleType);
        // Texels without a caster count for the coverage only
        this.$if(pb.greaterThan(this.texel.y, 0), function () {
          this.coverage = pb.add(this.coverage, 1);
          if (that._logSpace) {
            // The sum is relative to the largest exponent so far, the exponential of which may overflow
            this.$l.value = pb.mul(this.texel.x, this.multiplier);
            this.$l.next = pb.max(this.largest, this.value);
            this.sum = pb.add(
              pb.mul(this.sum, pb.exp(pb.sub(this.largest, this.next))),
              pb.exp(pb.sub(this.value, this.next))
            );
            this.largest = this.next;
          } else {
            this.sum = pb.add(this.sum, this.texel.x);
          }
        });
      });
    });
    scope.$l.mean = pb.float(this._logSpace ? 0 : 1);
    scope.$if(pb.greaterThan(scope.coverage, 0), function () {
      this.mean = pb.div(this.sum, this.coverage);
      if (that._logSpace) {
        this.mean = pb.add(this.largest, pb.log(this.mean));
      }
    });
    return pb.vec4(scope.mean, pb.div(scope.coverage, this._factor * this._factor), 0, 1);
  }
  protected calcHash() {
    return `${this._factor}-${Number(this._logSpace)}`;
  }
}

/** Largest number of texels along each side that are averaged into one ahead of the blur */
const MAX_REDUCTION = 16;

/** @internal */
export class ESM extends ShadowImpl {
  /** @internal */
  protected _depthScale: number;
  /** @internal */
  protected _blur: boolean;
  /** @internal */
  protected _kernelSize: number;
  /** @internal */
  protected _blurSize: number;
  /** @internal */
  protected _logSpace: boolean;
  /** @internal */
  protected _blitterH: BlurBlitter;
  /** @internal */
  protected _blitterV: BlurBlitter;
  /** @internal */
  protected _blitterReduce: ReduceBlitter;
  /** @internal */
  protected _mipmap: boolean;
  constructor(kernelSize?: number, blurSize?: number, depthScale?: number) {
    super();
    this._blur = true;
    this._depthScale = depthScale ?? 500;
    this._kernelSize = kernelSize ?? 5;
    this._blurSize = blurSize ?? 1;
    this._logSpace = true;
    this._mipmap = true;
    this._blitterH = new BlurBlitter('horizonal', this._kernelSize, 4, 1 / 1024);
    this._blitterV = new BlurBlitter('vertical', this._kernelSize, 4, 1 / 1024);
    this._blitterReduce = new ReduceBlitter();
  }
  resourceDirty() {
    return this._resourceDirty;
  }
  get blur() {
    return this._blur;
  }
  set blur(val) {
    if (this._blur !== !!val) {
      this._blur = !!val;
      this._resourceDirty = true;
    }
  }
  get mipmap() {
    return this._mipmap;
  }
  set mipmap(b) {
    if (this._mipmap !== !!b) {
      this._mipmap = !!b;
      if (this._blur) {
        this._resourceDirty = true;
      }
    }
  }
  get kernelSize() {
    return this._kernelSize;
  }
  set kernelSize(val) {
    this._kernelSize = val;
  }
  get blurSize() {
    return this._blurSize;
  }
  set blurSize(val) {
    this._blurSize = val;
  }
  get logSpace() {
    return this._logSpace;
  }
  set logSpace(val) {
    if (this._logSpace !== !!val) {
      this._logSpace = !!val;
      this._resourceDirty = true;
    }
  }
  getType() {
    return 'esm' as const;
  }
  /** The pattern they are drawn in would show through the blur of the map */
  supportsPartialCasters() {
    return false;
  }
  getShadowMapBorder(_shadowMapParams: ShadowMapParams) {
    return this._blur ? Math.ceil(((this._kernelSize + 1) / 2) * this._blurSize) : 0;
  }
  getShadowMapClearColor(shadowMapParams: ShadowMapParams) {
    const colorAttachment = shadowMapParams.shadowMapFramebuffer?.getColorAttachments()[0];
    // Empty texels must read as "farthest": under reverse-Z that is 0 for
    // device-encoded directional/rect maps, 1 for linear point/spot maps.
    const farthest = getShadowMapFarthestDepth(shadowMapParams.lightType);
    return colorAttachment
      ? colorAttachment.format === 'rgba8unorm'
        ? getPackedShadowMapClearColor(shadowMapParams.lightType)
        : new Vector4(farthest, 0, 0, 1)
      : null;
  }
  getShadowMap(shadowMapParams: ShadowMapParams) {
    const implData = shadowMapParams.implData as ESMImplData;
    return (
      implData
        ? implData.blurFramebuffer2!.getColorAttachments()[0]
        : shadowMapParams.shadowMapFramebuffer!.getColorAttachments()[0]
    ) as ShadowMapType;
  }
  /** @internal */
  fetchTemporalFramebuffer(
    autoRelease: boolean,
    lightType: number,
    numCascades: number,
    width: number,
    height: number,
    colorFormat: TextureFormat,
    depthFormat: Nullable<TextureFormat>,
    mipmapping?: boolean
  ) {
    const device = getDevice();
    const useTextureArray = numCascades > 1;
    const colorAttachments = colorFormat
      ? useTextureArray
        ? [
            device.pool.fetchTemporalTexture2DArray(
              false,
              colorFormat,
              width,
              height,
              numCascades,
              mipmapping
            )
          ]
        : lightType === LIGHT_TYPE_POINT
          ? [device.pool.fetchTemporalTextureCube(false, colorFormat, width, mipmapping)]
          : [device.pool.fetchTemporalTexture2D(false, colorFormat, width, height, mipmapping)]
      : null;
    const depthAttachment = depthFormat
      ? useTextureArray
        ? device.pool.fetchTemporalTexture2DArray(false, depthFormat, width, height, numCascades, false)
        : lightType === LIGHT_TYPE_POINT
          ? device.pool.fetchTemporalTextureCube(false, depthFormat, width, false)
          : device.pool.fetchTemporalTexture2D(false, depthFormat, width, height, false)
      : null;
    const fb = device.pool.createTemporalFramebuffer(autoRelease, colorAttachments!, depthAttachment);
    if (colorAttachments) {
      device.pool.releaseTexture(colorAttachments[0]);
    }
    if (depthAttachment) {
      device.pool.releaseTexture(depthAttachment);
    }
    return fb;
  }
  /**
   * How many texels along each side of the shadow map become one in the blurred map, a power of two.
   *
   * The blur takes a few samples that are its radius apart, each of which has to stand for everything up
   * to the next: a single texel for each makes as many steps of a soft edge as there are samples. And the
   * blurred map has no detail that is finer than that, so that it does not need more texels either.
   */
  private getReduction(shadowMapParams: ShadowMapParams) {
    const shadowMap = shadowMapParams.shadowMapFramebuffer!.getColorAttachments()[0];
    if (shadowMap.format === 'rgba8unorm') {
      return 1;
    }
    // The faces of a cube are twice as wide in the units the blur is measured in
    const spacing = shadowMapParams.lightType === LIGHT_TYPE_POINT ? this._blurSize / 2 : this._blurSize;
    let reduction = 1;
    while (reduction < spacing && reduction < MAX_REDUCTION && shadowMap.width % (reduction * 2) === 0) {
      reduction *= 2;
    }
    return reduction;
  }
  /** Whether the map that is looked up holds exponents rather than depths */
  private storesExponents(shadowMapParams: ShadowMapParams) {
    return this._blur && this._logSpace && shadowMapParams.shadowMap!.format !== 'rgba8unorm';
  }
  doUpdateResources(shadowMapParams: ShadowMapParams) {
    const implData: ESMImplData = {
      blurFramebuffer: null,
      blurFramebuffer2: null
    };
    shadowMapParams.implData = implData;
    const colorFormat = this.getShadowMapColorFormat(shadowMapParams)!;
    if (this._blur) {
      const shadowMap = shadowMapParams.shadowMapFramebuffer!.getColorAttachments()[0];
      const reduction = this.getReduction(shadowMapParams);
      const blurredWidth = shadowMap.width / reduction;
      const blurredHeight = shadowMap.height / reduction;
      shadowMapParams.implData = {
        blurFramebuffer: this.fetchTemporalFramebuffer(
          true,
          shadowMapParams.lightType,
          shadowMapParams.numShadowCascades,
          blurredWidth,
          blurredHeight,
          colorFormat,
          null,
          false
        ),
        blurFramebuffer2: this.fetchTemporalFramebuffer(
          true,
          shadowMapParams.lightType,
          shadowMapParams.numShadowCascades,
          blurredWidth,
          blurredHeight,
          colorFormat,
          null,
          false
        )
      };
    } else {
      shadowMapParams.implData = null;
    }
    shadowMapParams.shadowMap = this.getShadowMap(shadowMapParams);
    // The texels of a map of exponents are interpolated by the shader
    shadowMapParams.shadowMapSampler = this.storesExponents(shadowMapParams)
      ? fetchSampler('clamp_nearest_nomip')
      : (shadowMapParams.shadowMap?.getDefaultSampler(false) ?? null);
  }
  postRenderShadowMap(shadowMapParams: ShadowMapParams) {
    if (shadowMapParams.implData) {
      const implData = shadowMapParams.implData as ESMImplData;
      const colorAttachment = shadowMapParams.shadowMapFramebuffer!.getColorAttachments()[0];
      const packFloat = colorAttachment.format === 'rgba8unorm';
      const logSpace = this._logSpace && !packFloat;
      // What passes is the average of exp(k * (occluder - receiver)) with depth that grows away from
      // the light. Where it grows towards the light, the exponents to average are those of -k.
      const negate = logSpace && REVERSE_Z && isDeviceDepthShadow(shadowMapParams.lightType);
      const multiplier = negate ? -this._depthScale : this._depthScale;
      const reduction = this.getReduction(shadowMapParams);
      this._blitterH.blurSize = this._blurSize / colorAttachment.width;
      this._blitterH.kernelSize = this._kernelSize;
      this._blitterH.logSpace = logSpace;
      this._blitterH.logSpaceMultiplier = reduction > 1 ? 1 : multiplier;
      this._blitterH.packFloat = packFloat;
      this._blitterV.blurSize = this._blurSize / colorAttachment.height;
      this._blitterV.kernelSize = this._kernelSize;
      this._blitterV.logSpace = logSpace;
      this._blitterV.logSpaceMultiplier = this._depthScale;
      this._blitterV.packFloat = packFloat;
      this._blitterV.negateOutput = negate;
      if (reduction > 1) {
        this._blitterReduce.factor = reduction;
        this._blitterReduce.logSpace = logSpace;
        this._blitterReduce.multiplier = multiplier;
        this._blitterReduce.blit(
          colorAttachment as any,
          implData.blurFramebuffer2!,
          fetchSampler('clamp_nearest_nomip')
        );
      }
      this._blitterH.blit(
        (reduction > 1 ? implData.blurFramebuffer2!.getColorAttachments()[0] : colorAttachment) as any,
        implData.blurFramebuffer!
      );
      this._blitterV.blit(
        implData.blurFramebuffer!.getColorAttachments()[0] as any,
        implData.blurFramebuffer2!
      );
    }
  }
  getDepthScale() {
    return this._depthScale;
  }
  setDepthScale(val: number) {
    this._depthScale = val;
  }
  getShaderHash() {
    return `${this._blur ? 1 : 0}${this._logSpace ? 1 : 0}`;
  }
  getParams(out?: Vector4) {
    return out ?? Vector4.zero();
  }
  getShadowMapColorFormat(_shadowMapParams: ShadowMapParams) {
    const device = getDevice();
    return device.getDeviceCaps().textureCaps.supportFloatColorBuffer &&
      device.getDeviceCaps().textureCaps.supportLinearFloatTexture
      ? 'rg32f'
      : device.getDeviceCaps().textureCaps.supportHalfFloatColorBuffer &&
          device.getDeviceCaps().textureCaps.supportLinearHalfFloatTexture
        ? 'rg16f'
        : 'rgba8unorm';
  }
  getShadowMapDepthFormat(_shadowMapParams: ShadowMapParams) {
    return 'd24s8' as const;
  }
  computeShadowMapDepth(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp
  ) {
    const pb = scope.$builder;
    const depth = computeShadowMapDepth(scope, worldPos, shadowMapParams.shadowMap!.format);
    return shadowMapParams.shadowMap!.format === 'rgba8unorm' ? depth : pb.vec4(depth.x, 1, 0, 1);
  }
  computeShadowCSM(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    shadowVertex: PBShaderExp,
    NdotL: PBShaderExp,
    split: PBShaderExp
  ) {
    const funcNameComputeShadowCSM = 'lib_computeShadowCSM';
    const pb = scope.$builder;
    const logSpace = this.storesExponents(shadowMapParams);
    pb.func(
      funcNameComputeShadowCSM,
      [pb.vec4('shadowVertex'), pb.float('NdotL'), pb.int('split')],
      function () {
        this.$l.shadowCoord = pb.div(this.shadowVertex, this.shadowVertex.w);
        this.$l.shadowCoord = ndcToShadowCoord(this, this.shadowCoord);
        this.$l.inShadow = pb.all(
          pb.bvec2(
            pb.all(
              pb.bvec4(
                pb.greaterThanEqual(this.shadowCoord.x, 0),
                pb.lessThanEqual(this.shadowCoord.x, 1),
                pb.greaterThanEqual(this.shadowCoord.y, 0),
                pb.lessThanEqual(this.shadowCoord.y, 1)
              )
            ),
            shadowCoordDepthInRange(this, this.shadowCoord.z)
          )
        );
        this.$l.shadow = pb.float(1);
        this.$if(this.inShadow, function () {
          this.$l.shadowBias = computeShadowBiasCSM(this, this.NdotL, this.split);
          this.shadow = filterShadowESM(
            this,
            shadowMapParams.lightType,
            shadowMapParams.shadowMap!.format,
            logSpace,
            this.shadowCoord,
            this.split,
            this.shadowBias
          );
        });
        this.$return(this.shadow);
      }
    );
    return pb.getGlobalScope()[funcNameComputeShadowCSM](shadowVertex, NdotL, split) as PBShaderExp;
  }
  computeShadow(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    shadowVertex: PBShaderExp,
    NdotL: PBShaderExp
  ) {
    const funcNameComputeShadow = 'lib_computeShadow';
    const pb = scope.$builder;
    const logSpace = this.storesExponents(shadowMapParams);
    pb.func(funcNameComputeShadow, [pb.vec4('shadowVertex'), pb.float('NdotL')], function () {
      if (shadowMapParams.lightType === LIGHT_TYPE_POINT) {
        this.$l.dir = pb.sub(this.shadowVertex.xyz, ShaderHelper.getLightPositionAndRangeForShadow(this).xyz);
        this.$l.distance = pb.div(
          pb.length(this.dir),
          ShaderHelper.getLightPositionAndRangeForShadow(this).w
        );
        this.$l.shadowBias = computeShadowBias(
          shadowMapParams.lightType,
          this,
          this.distance,
          this.NdotL,
          true
        );
        this.$return(
          filterShadowESM(
            this,
            LIGHT_TYPE_POINT,
            shadowMapParams.shadowMap!.format,
            logSpace,
            this.dir,
            undefined,
            this.shadowBias
          )
        );
      } else {
        this.$l.shadowCoord = pb.div(this.shadowVertex, this.shadowVertex.w);
        this.$l.shadowCoord = ndcToShadowCoord(this, this.shadowCoord);
        this.$l.inShadow = pb.all(
          pb.bvec2(
            pb.all(
              pb.bvec4(
                pb.greaterThanEqual(this.shadowCoord.x, 0),
                pb.lessThanEqual(this.shadowCoord.x, 1),
                pb.greaterThanEqual(this.shadowCoord.y, 0),
                pb.lessThanEqual(this.shadowCoord.y, 1)
              )
            ),
            shadowCoordDepthInRange(this, this.shadowCoord.z)
          )
        );
        this.$l.shadow = pb.float(1);
        this.$if(this.inShadow, function () {
          this.$l.shadowBias = computeShadowBias(
            shadowMapParams.lightType,
            this,
            this.shadowCoord.z,
            this.NdotL,
            false
          );
          this.shadow = filterShadowESM(
            this,
            shadowMapParams.lightType,
            shadowMapParams.shadowMap!.format,
            logSpace,
            this.shadowCoord,
            undefined,
            this.shadowBias
          );
        });
        this.$return(this.shadow);
      }
    });
    return pb.getGlobalScope()[funcNameComputeShadow](shadowVertex, NdotL) as PBShaderExp;
  }
  /**
   * {@inheritDoc ShadowImpl.computeShadowInMedium}
   *
   * The receivers' own lookup: the map is prefiltered, so it takes four fetches at most.
   * @override
   */
  computeShadowInMedium(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    shadowVertex: PBShaderExp,
    split: Nullable<PBShaderExp>
  ): PBShaderExp {
    const pb = scope.$builder;
    return split
      ? this.computeShadowCSM(shadowMapParams, scope, shadowVertex, pb.float(1), split)
      : this.computeShadow(shadowMapParams, scope, shadowVertex, pb.float(1));
  }
  useNativeShadowMap(_shadowMapParams: ShadowMapParams) {
    return false;
  }
}
