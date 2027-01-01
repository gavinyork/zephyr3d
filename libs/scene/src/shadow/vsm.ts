import type {
  BindGroup,
  TextureFormat,
  PBShaderExp,
  PBInsideFunctionScope,
  PBGlobalScope,
  FrameBuffer
} from '@zephyr3d/device';
import { ShadowImpl } from './shadow_impl';
import type { BlitType } from '../blitter';
import { Blitter } from '../blitter';
import {
  applyShadowDepthBias,
  computeShadowMapDepth,
  filterShadowVSM,
  ndcToShadowCoord,
  shadowCoordDepthInRange
} from '../shaders/shadow';
import type { ShadowMapParams, ShadowMapType } from './shadowmapper';
import { MomentsPatternAverage } from './pattern_average';
import { decode2HalfFromRGBA, decodeNormalizedFloatFromRGBA, encode2HalfToRGBA } from '../shaders/misc';
import { LIGHT_TYPE_POINT, LIGHT_TYPE_SPOT } from '../values';
import { ShaderHelper } from '../material/shader/helper';
import { computeShadowBias, computeShadowBiasCSM } from './shader';
import { getDevice } from '../app/api';
import { Vector4, type Nullable } from '@zephyr3d/base';

type VSMImplData = {
  blurFramebuffer: FrameBuffer;
  blurFramebuffer2: FrameBuffer;
};

class VSMBlitter extends Blitter {
  protected _phase: 'horizonal' | 'vertical';
  protected _packFloat: boolean;
  protected _blurSize: number;
  protected _kernelSize: number;
  constructor(phase: 'horizonal' | 'vertical', kernelSize: number, blurSize: number, packFloat: boolean) {
    super();
    this._phase = phase;
    this._blurSize = blurSize;
    this._kernelSize = kernelSize;
    this._packFloat = packFloat;
  }
  get blurSize() {
    return this._blurSize;
  }
  set blurSize(val) {
    this._blurSize = val;
  }
  get kernelSize() {
    return this._kernelSize;
  }
  set kernelSize(val) {
    if (val !== this._kernelSize) {
      this._kernelSize = val;
      this.invalidateHash();
    }
  }
  get packFloat() {
    return this._packFloat;
  }
  set packFloat(b) {
    if (this._packFloat !== !!b) {
      this._packFloat = !!b;
      this.invalidateHash();
    }
  }
  setup(scope: PBGlobalScope, type: BlitType) {
    const pb = scope.$builder;
    if (pb.shaderKind === 'fragment') {
      scope.blurSize = pb.float().uniform(0);
      scope.blurMultiplyVec =
        type === 'cube'
          ? this._phase === 'horizonal'
            ? pb.vec3(1, 0, 0)
            : pb.vec3(0, 1, 0)
          : this._phase === 'horizonal'
            ? pb.vec2(1, 0)
            : pb.vec2(0, 1);
      scope.numBlurPixelsPerSide = pb.float((this._kernelSize + 1) / 2);
      scope.blurStep = pb.float(2 / (this._kernelSize - 1));
    }
  }
  setUniforms(bindGroup: BindGroup) {
    bindGroup.setValue('blurSize', this._blurSize);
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
    if (this._packFloat) {
      if (this._phase === 'horizonal') {
        return pb.vec4(decodeNormalizedFloatFromRGBA(scope, texel));
      } else {
        return pb.vec4(decode2HalfFromRGBA(scope, texel), 0, 0);
      }
    } else {
      return texel;
    }
  }
  writeTexel(scope: PBInsideFunctionScope, type: BlitType, srcUV: PBShaderExp, texel: PBShaderExp) {
    const outTexel = super.writeTexel(scope, type, srcUV, texel);
    if (this._packFloat) {
      return encode2HalfToRGBA(scope, outTexel.x, outTexel.y);
    } else {
      return outTexel;
    }
  }
  filter(
    scope: PBInsideFunctionScope,
    type: BlitType,
    srcTex: PBShaderExp,
    srcUV: PBShaderExp,
    srcLayer: PBShaderExp,
    sampleType: 'int' | 'float' | 'uint'
  ) {
    const that = this;
    const pb = scope.$builder;
    scope.d0 = that.readTexel(scope, type, srcTex, srcUV, srcLayer, sampleType);
    if (that._packFloat) {
      scope.moment1 = scope.d0.x;
      scope.moment2 = that._phase === 'horizonal' ? pb.mul(scope.d0.x, scope.d0.x) : scope.d0.y;
    } else {
      scope.moment1 = that._phase === 'horizonal' ? pb.mul(scope.d0.x, scope.d0.z) : scope.d0.x;
      scope.moment2 = that._phase === 'horizonal' ? pb.mul(scope.d0.y, scope.d0.z) : scope.d0.y;
      scope.coverage = scope.d0.z;
    }
    scope.$for(pb.float('i'), 1, scope.numBlurPixelsPerSide, function () {
      this.$l.blurOffset = pb.mul(this.blurMultiplyVec, this.blurSize, this.blurStep, this.i);
      this.d1 = that.readTexel(this, type, srcTex, pb.sub(srcUV, this.blurOffset), srcLayer, sampleType);
      this.d2 = that.readTexel(this, type, srcTex, pb.add(srcUV, this.blurOffset), srcLayer, sampleType);
      if (that._packFloat) {
        this.moment1 = pb.add(this.moment1, this.d1.x);
        this.moment1 = pb.add(this.moment1, this.d2.x);
        if (that._phase === 'horizonal') {
          this.moment2 = pb.add(this.moment2, pb.mul(this.d1.x, this.d1.x));
          this.moment2 = pb.add(this.moment2, pb.mul(this.d2.x, this.d2.x));
        } else {
          this.moment2 = pb.add(this.moment2, this.d1.y);
          this.moment2 = pb.add(this.moment2, this.d2.y);
        }
      } else {
        this.moment1 = pb.add(
          this.moment1,
          that._phase === 'horizonal' ? pb.mul(this.d1.x, this.d1.z) : this.d1.x
        );
        this.moment1 = pb.add(
          this.moment1,
          that._phase === 'horizonal' ? pb.mul(this.d2.x, this.d2.z) : this.d2.x
        );
        this.moment2 = pb.add(
          this.moment2,
          that._phase === 'horizonal' ? pb.mul(this.d1.y, this.d1.z) : this.d1.y
        );
        this.moment2 = pb.add(
          this.moment2,
          that._phase === 'horizonal' ? pb.mul(this.d2.y, this.d2.z) : this.d2.y
        );
        this.coverage = pb.add(this.coverage, this.d1.z);
        this.coverage = pb.add(this.coverage, this.d2.z);
      }
    });
    scope.moment1 = pb.div(scope.moment1, that._kernelSize);
    scope.moment2 = pb.div(scope.moment2, that._kernelSize);
    if (that._packFloat) {
      return pb.vec4(scope.moment1, scope.moment2, 0, 1);
    } else {
      scope.coverage = pb.div(scope.coverage, that._kernelSize);
      return pb.vec4(scope.moment1, scope.moment2, scope.coverage, 1);
    }
  }
  protected calcHash() {
    return `${this._phase}-${this._kernelSize}-${Number(this._packFloat)}`;
  }
}

/** @internal */
export class VSM extends ShadowImpl {
  /** @internal */
  protected _blur: boolean;
  /** @internal */
  protected _kernelSize: number;
  /** @internal */
  protected _blurSize: number;
  /** @internal */
  protected _blitterH: VSMBlitter;
  /** @internal */
  protected _blitterV: VSMBlitter;
  /** @internal */
  protected _mipmap: boolean;
  /** @internal */
  protected _darkness: number;
  private _patternAverage: Nullable<MomentsPatternAverage>;
  constructor(kernelSize?: number, blurSize?: number, darkness?: number) {
    super();
    this._patternAverage = null;
    this._blur = true;
    this._kernelSize = kernelSize ?? 5;
    this._blurSize = blurSize ?? 1;
    this._darkness = darkness ?? 0;
    this._mipmap = true;
    this._blitterH = new VSMBlitter('horizonal', this._kernelSize, 1 / 1024, false);
    this._blitterV = new VSMBlitter('vertical', this._kernelSize, 1 / 1024, false);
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
  getDepthScale() {
    return this._darkness;
  }
  setDepthScale(val: number) {
    this._darkness = val;
  }
  getType() {
    return 'vsm' as const;
  }
  getShadowMapClearColor(_shadowMapParams: ShadowMapParams) {
    return new Vector4(0, 0, 0, 1);
  }
  getShadowMapBorder(_shadowMapParams: ShadowMapParams) {
    return this._blur ? Math.ceil(this._blurSize) + 1 : 0;
  }
  getShadowMap(shadowMapParams: ShadowMapParams) {
    const implData = shadowMapParams.implData as VSMImplData;
    return (
      implData
        ? implData.blurFramebuffer2.getColorAttachments()[0]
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
  doUpdateResources(shadowMapParams: ShadowMapParams) {
    if (this._blur) {
      shadowMapParams.implData = this.fetchBlurFramebuffers(shadowMapParams);
    } else {
      shadowMapParams.implData = null;
    }
    shadowMapParams.shadowMap = this.getShadowMap(shadowMapParams);
    shadowMapParams.shadowMapSampler = shadowMapParams.shadowMap?.getDefaultSampler(false) ?? null;
  }
  private fetchBlurFramebuffers(shadowMapParams: ShadowMapParams): VSMImplData {
    const colorFormat = this.getShadowMapColorFormat(shadowMapParams)!;
    const { width: shadowMapWidth, height: shadowMapHeight } =
      shadowMapParams.shadowMapFramebuffer!.getColorAttachments()[0];
    return {
      blurFramebuffer: this.fetchTemporalFramebuffer(
        true,
        shadowMapParams.lightType,
        shadowMapParams.numShadowCascades,
        shadowMapWidth,
        shadowMapHeight,
        colorFormat,
        null,
        false
      ),
      blurFramebuffer2: this.fetchTemporalFramebuffer(
        true,
        shadowMapParams.lightType,
        shadowMapParams.numShadowCascades,
        shadowMapWidth,
        shadowMapHeight,
        colorFormat,
        null,
        this._mipmap
      )
    };
  }
  /**
   * Averages the pattern of casters that let a part of the light pass out of the map, see
   * {@link ShadowImpl.partialCasters}: a blur would not reach all of it evenly.
   *
   * @returns The map to blur
   */
  private averagePattern(shadowMapParams: ShadowMapParams) {
    const source = shadowMapParams.shadowMapFramebuffer!.getColorAttachments()[0] as ShadowMapType;
    if (!this.partialCasters || source.format === 'rgba8unorm') {
      return source;
    }
    if (!this._blur) {
      shadowMapParams.implData = this.fetchBlurFramebuffers(shadowMapParams);
    }
    const { blurFramebuffer, blurFramebuffer2 } = shadowMapParams.implData as VSMImplData;
    this._patternAverage ??= new MomentsPatternAverage();
    this._patternAverage.render(source, blurFramebuffer!, blurFramebuffer2!);
    const average = blurFramebuffer2!.getColorAttachments()[0] as ShadowMapType;
    if (!this._blur) {
      shadowMapParams.shadowMap = average;
    }
    return average;
  }
  postRenderShadowMap(shadowMapParams: ShadowMapParams) {
    const source = this.averagePattern(shadowMapParams);
    if (this._blur) {
      const implData = shadowMapParams.implData as VSMImplData;
      this._blitterH.blurSize = this._blurSize / shadowMapParams.shadowMap!.width;
      this._blitterH.kernelSize = this._kernelSize;
      this._blitterH.packFloat = shadowMapParams.shadowMap!.format === 'rgba8unorm';
      this._blitterV.blurSize = this._blurSize / shadowMapParams.shadowMap!.height;
      this._blitterV.kernelSize = this._kernelSize;
      this._blitterV.packFloat = shadowMapParams.shadowMap!.format === 'rgba8unorm';
      this._blitterH.blit(source as any, implData.blurFramebuffer);
      this._blitterV.blit(
        implData.blurFramebuffer.getColorAttachments()[0] as any,
        implData.blurFramebuffer2
      );
    }
  }
  getShaderHash() {
    return '';
  }
  getParams(out?: Vector4) {
    return out ?? Vector4.zero();
  }
  getShadowMapColorFormat(_shadowMapParams: ShadowMapParams) {
    const device = getDevice();
    return device.getDeviceCaps().textureCaps.supportFloatColorBuffer &&
      device.getDeviceCaps().textureCaps.supportLinearFloatTexture
      ? 'rgba32f'
      : device.getDeviceCaps().textureCaps.supportHalfFloatColorBuffer &&
          device.getDeviceCaps().textureCaps.supportLinearHalfFloatTexture
        ? 'rgba16f'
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
    return shadowMapParams.shadowMap!.format === 'rgba8unorm'
      ? depth
      : pb.vec4(depth.x, pb.mul(depth.x, depth.x), 1, 1);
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
          this.shadowCoord.z = applyShadowDepthBias(this, this.shadowCoord.z, this.shadowBias, true);
          this.shadow = filterShadowVSM(
            this,
            shadowMapParams.lightType,
            shadowMapParams.shadowMap!.format,
            this.shadowCoord,
            this.split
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
        this.$l.coord = pb.vec4(this.dir, pb.sub(this.distance, this.shadowBias));
        this.$return(
          filterShadowVSM(this, shadowMapParams.lightType, shadowMapParams.shadowMap!.format, this.coord)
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
          if (shadowMapParams.lightType === LIGHT_TYPE_SPOT) {
            this.$l.nearFar = ShaderHelper.getShadowCameraParams(this).xy;
            this.shadowCoord.z = ShaderHelper.nonLinearDepthToLinearNormalized(
              this,
              this.shadowCoord.z,
              this.nearFar
            );
            this.$l.shadowBias = computeShadowBias(
              shadowMapParams.lightType,
              this,
              this.shadowCoord.z,
              this.NdotL,
              true
            );
          } else {
            this.$l.shadowBias = computeShadowBias(
              shadowMapParams.lightType,
              this,
              this.shadowCoord.z,
              this.NdotL,
              false
            );
          }
          this.shadowCoord.z = applyShadowDepthBias(
            this,
            this.shadowCoord.z,
            this.shadowBias,
            shadowMapParams.lightType !== LIGHT_TYPE_SPOT
          );
          this.shadow = filterShadowVSM(
            this,
            shadowMapParams.lightType,
            shadowMapParams.shadowMap!.format,
            this.shadowCoord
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
   * The receivers' own lookup: the map is prefiltered, so it is a single fetch already.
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
