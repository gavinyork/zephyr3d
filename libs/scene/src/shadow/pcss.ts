import type { Nullable } from '@zephyr3d/base';
import { Vector4 } from '@zephyr3d/base';
import type { PBInsideFunctionScope, PBShaderExp, TextureFormat } from '@zephyr3d/device';
import { getPackedShadowMapClearColor, getShadowMapFarthestDepth, ShadowImpl } from './shadow_impl';
import type { ShadowMapParams, ShadowMapType } from './shadowmapper';
import {
  applyShadowDepthBias,
  computeReceiverPlaneDepthBias,
  computeShadowMapDepth,
  filterShadowPCSS,
  ndcToShadowCoord,
  shadowCoordDepthInRange
} from '../shaders/shadow';
import { decodeNormalizedFloatFromRGBA } from '../shaders/misc';
import { LIGHT_TYPE_POINT, LIGHT_TYPE_SPOT } from '../values';
import { ShaderHelper } from '../material/shader/helper';
import { computeShadowBias, computeShadowBiasCSM } from './shader';
import { getDevice } from '../app/api';
import { fetchSampler } from '../utility/misc';

/** @internal */
export class PCSS extends ShadowImpl {
  protected _lightRadius: number;
  protected _blockerSampleCount: number;
  protected _filterSampleCount: number;
  protected _maxFilterRadius: number;
  protected _temporalJitter: boolean;
  protected _physicalLightRadius: number;
  constructor(
    lightRadius?: number,
    blockerSampleCount?: number,
    filterSampleCount?: number,
    maxFilterRadius?: number,
    temporalJitter?: boolean
  ) {
    super();
    this._lightRadius = lightRadius ?? 8;
    this._blockerSampleCount = blockerSampleCount ?? 24;
    this._filterSampleCount = filterSampleCount ?? 32;
    this._maxFilterRadius = maxFilterRadius ?? 32;
    this._temporalJitter = temporalJitter ?? true;
    this._physicalLightRadius = 0;
  }
  /**
   * Source radius in world units, overriding {@link lightRadius} when positive.
   *
   * @remarks
   * {@link lightRadius} is a fixed size in shadow map texels, so the penumbra it
   * produces does not follow the light's actual size or the receiver's distance
   * from it. A physical radius is converted per pixel instead (cube maps only,
   * i.e. point and rect lights); the shadow mapper sets it from a rect light's
   * size. It travels to the shader as a negative `lightRadius`.
   */
  get physicalLightRadius() {
    return this._physicalLightRadius;
  }
  set physicalLightRadius(val) {
    this._physicalLightRadius = Math.max(0, Number(val) || 0);
  }
  get lightRadius() {
    return this._lightRadius;
  }
  set lightRadius(val) {
    this._lightRadius = Math.max(0, Number(val) || 0);
  }
  get blockerSampleCount() {
    return this._blockerSampleCount;
  }
  set blockerSampleCount(val) {
    this._blockerSampleCount = Math.min(Math.max(1, Number(val) >> 0), 64);
  }
  get filterSampleCount() {
    return this._filterSampleCount;
  }
  set filterSampleCount(val) {
    this._filterSampleCount = Math.min(Math.max(1, Number(val) >> 0), 64);
  }
  get maxFilterRadius() {
    return this._maxFilterRadius;
  }
  set maxFilterRadius(val) {
    this._maxFilterRadius = Math.max(1, Number(val) || 1);
  }
  get temporalJitter() {
    return this._temporalJitter;
  }
  set temporalJitter(val) {
    this._temporalJitter = !!val;
  }
  getType() {
    return 'pcss' as const;
  }
  dispose() {}
  resourceDirty() {
    return false;
  }
  getShadowMapBorder(_shadowMapParams: ShadowMapParams) {
    return this._lightRadius > 0 ? Math.ceil(Math.max(this._lightRadius, this._maxFilterRadius) + 2) : 0;
  }
  getPartialCasterLookupReach() {
    // For the smallest filter, with the way to the nearest texel whose turn it is in the pattern. A
    // larger one is added to it as it is looked up.
    return 5;
  }
  getShadowMapClearColor(shadowMapParams: ShadowMapParams) {
    const colorAttachment = shadowMapParams.shadowMapFramebuffer?.getColorAttachments()[0];
    // Empty texels must read as "farthest" (no blocker): under reverse-Z
    // that is 0 for the device-encoded directional/rect maps, while the
    // linear point/spot encodings keep 1 = far.
    const farthest = getShadowMapFarthestDepth(shadowMapParams.lightType);
    return colorAttachment
      ? colorAttachment.format === 'rgba8unorm'
        ? getPackedShadowMapClearColor(shadowMapParams.lightType)
        : new Vector4(farthest, farthest, farthest, 1)
      : null;
  }
  getShadowMap(shadowMapParams: ShadowMapParams) {
    return shadowMapParams.shadowMapFramebuffer!.getColorAttachments()[0] as ShadowMapType;
  }
  doUpdateResources(shadowMapParams: ShadowMapParams) {
    shadowMapParams.shadowMap = this.getShadowMap(shadowMapParams);
    shadowMapParams.shadowMapSampler = shadowMapParams.shadowMap?.getDefaultSampler(false) ?? null;
  }
  postRenderShadowMap(shadowMapParams: ShadowMapParams) {
    // Between a texel of a caster and a missing one there is no depth to interpolate: it would be one
    // in front of the receiver, and the whole of the caster as good as opaque
    if (this.partialCasters) {
      shadowMapParams.shadowMapSampler = fetchSampler('clamp_nearest_nomip');
    }
  }
  getDepthScale() {
    return 1;
  }
  setDepthScale(_val: number) {}
  getShaderHash() {
    return `${Number(this._temporalJitter)}`;
  }
  /** The receiver plane is taken from screen-space derivatives of the lookup */
  blendsCascades() {
    return false;
  }
  getShadowMapColorFormat(_shadowMapParams: ShadowMapParams): Nullable<TextureFormat> {
    const device = getDevice();
    return device.getDeviceCaps().textureCaps.supportHalfFloatColorBuffer
      ? 'r16f'
      : device.getDeviceCaps().textureCaps.supportFloatColorBuffer
        ? 'r32f'
        : 'rgba8unorm';
  }
  getParams(out: Vector4) {
    out = out ?? new Vector4();
    out.setXYZW(
      this._physicalLightRadius > 0 ? -this._physicalLightRadius : this._lightRadius,
      this._blockerSampleCount,
      this._filterSampleCount,
      // Negative for casters that let a part of the light pass
      this.partialCasters ? -this._maxFilterRadius : this._maxFilterRadius
    );
    return out;
  }
  getShadowMapDepthFormat(shadowMapParams: ShadowMapParams): TextureFormat {
    return this.preferredShadowMapDepthFormat(shadowMapParams);
  }
  computeShadowMapDepth(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp
  ) {
    return computeShadowMapDepth(scope, worldPos, shadowMapParams.shadowMap!.format);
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
    const that = this;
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
        this.$l.receiverPlaneDepthBias = computeReceiverPlaneDepthBias(this, this.shadowCoord);
        this.$if(this.inShadow, function () {
          this.$l.shadowBias = computeShadowBiasCSM(this, this.NdotL, this.split);
          this.shadowCoord.z = applyShadowDepthBias(this, this.shadowCoord.z, this.shadowBias, true);
          this.shadow = filterShadowPCSS(
            this,
            shadowMapParams.lightType,
            shadowMapParams.shadowMap!.format,
            this.shadowCoord,
            this.receiverPlaneDepthBias,
            this.split,
            that._temporalJitter,
            shadowMapParams.numShadowCascades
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
    NdotL: PBShaderExp,
    worldNormal?: PBShaderExp
  ) {
    // Only the cube branch reads the normal, so only it gets the extra parameter.
    const withNormal = !!worldNormal && shadowMapParams.lightType === LIGHT_TYPE_POINT;
    const funcNameComputeShadow = withNormal ? 'lib_computeShadow_N' : 'lib_computeShadow';
    const pb = scope.$builder;
    const that = this;
    pb.func(
      funcNameComputeShadow,
      [pb.vec4('shadowVertex'), pb.float('NdotL'), ...(withNormal ? [pb.vec3('worldNormal')] : [])],
      function () {
        if (shadowMapParams.lightType === LIGHT_TYPE_POINT) {
          this.$l.dir = pb.sub(
            this.shadowVertex.xyz,
            ShaderHelper.getLightPositionAndRangeForShadow(this).xyz
          );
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
          this.$l.shadowCoord = pb.vec4(this.dir, pb.sub(this.distance, this.shadowBias));
          this.$return(
            filterShadowPCSS(
              this,
              shadowMapParams.lightType,
              shadowMapParams.shadowMap!.format,
              this.shadowCoord,
              // The receiver's plane, so wide kernels compare each tap against the
              // receiver's own depth there - see pointReceiverPlaneDepth. The
              // geometric normal rather than screen derivatives: no uniform control
              // flow requirement, and no mixing across silhouettes.
              withNormal ? this.worldNormal : undefined,
              undefined,
              that._temporalJitter
            )
          );
        }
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
        if (shadowMapParams.lightType === LIGHT_TYPE_SPOT) {
          this.$l.nearFar = ShaderHelper.getShadowCameraParams(this).xy;
          this.shadowCoord.z = ShaderHelper.nonLinearDepthToLinearNormalized(
            this,
            this.shadowCoord.z,
            this.nearFar
          );
        }
        this.$l.receiverPlaneDepthBias = computeReceiverPlaneDepthBias(this, this.shadowCoord);
        this.$if(this.inShadow, function () {
          if (shadowMapParams.lightType === LIGHT_TYPE_SPOT) {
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
          this.shadow = filterShadowPCSS(
            this,
            shadowMapParams.lightType,
            shadowMapParams.shadowMap!.format,
            this.shadowCoord,
            this.receiverPlaneDepthBias,
            undefined,
            that._temporalJitter
          );
        });
        this.$return(this.shadow);
      }
    );
    return pb
      .getGlobalScope()
      [funcNameComputeShadow](shadowVertex, NdotL, ...(withNormal ? [worldNormal!] : [])) as PBShaderExp;
  }
  useNativeShadowMap(_shadowMapParams: ShadowMapParams) {
    return false;
  }
  /** @internal */
  samplePointShadowMap(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    coords: PBShaderExp,
    z: PBShaderExp,
    bias: PBShaderExp
  ) {
    const funcNameSampleShadowMap = 'lib_samplePointShadowMapPCSS';
    const pb = scope.$builder;
    pb.func(funcNameSampleShadowMap, [pb.vec3('coords'), pb.float('z'), pb.float('bias')], function () {
      const floatDepthTexture = shadowMapParams.shadowMap!.format !== 'rgba8unorm';
      this.$l.shadowTex = pb.textureSampleLevel(ShaderHelper.getShadowMap(this), this.coords, 0);
      if (!floatDepthTexture) {
        this.shadowTex.x = decodeNormalizedFloatFromRGBA(this, this.shadowTex);
      }
      this.$l.distance = pb.sub(this.z, this.bias);
      this.$return(pb.step(this.distance, this.shadowTex.x));
    });
    return pb.getGlobalScope()[funcNameSampleShadowMap](coords, z, bias) as PBShaderExp;
  }
}
