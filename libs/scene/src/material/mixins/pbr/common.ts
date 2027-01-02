import type {
  BindGroup,
  PBFunctionScope,
  PBInsideFunctionScope,
  PBShaderExp,
  ShaderTypeFunc
} from '@zephyr3d/device';
import type { MeshMaterial } from '../../meshmaterial';
import { applyMaterialMixins } from '../../meshmaterial';
import type { Immutable, Nullable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import { Vector4 } from '@zephyr3d/base';
import type { DrawContext } from '../../../render';
import { getSheenLUT } from '../../../utility/textures/sheenlut';
import { evaluateLTCRectLightTerms } from '../../../shaders/ltc_rect';
import { sceneColorFootprint } from '../../../shaders/scene_color';
import type { TextureMixinInstanceTypes } from '../texture';
import { mixinTextureProps } from '../texture';
import { ShaderHelper } from '../../shader/helper';
import { RENDER_PASS_TYPE_LIGHT, SCENE_COLOR_MAX_LOD } from '../../../values';
import type { IMixinPBRSurface } from './surface';
import { mixinPBRSurface } from './surface';

/**
 * Interface for common PBR mixin
 *
 * @public
 */
export type IMixinPBRCommon = {
  ior: number;
  transmission: boolean;
  transmissionFactor: number;
  thicknessFactor: number;
  attenuationColor: Vector3;
  attenuationDistance: number;
  sheen: boolean;
  sheenColorFactor: Vector3;
  sheenRoughnessFactor: number;
  clearcoat: boolean;
  clearcoatIntensity: number;
  clearcoatRoughnessFactor: number;
  iridescence: boolean;
  iridescenceFactor: number;
  iridescenceIor: number;
  iridescenceThicknessMin: number;
  iridescenceThicknessMax: number;
  foliageTransmission: boolean;
  foliageTransmissionColor: Vector3;
  getCommonData(
    scope: PBInsideFunctionScope,
    albedo: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    TBN: PBShaderExp
  ): PBShaderExp;
  calculateCommonData(
    scope: PBInsideFunctionScope,
    albedo: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    TBN: PBShaderExp,
    data: PBShaderExp
  ): void;
  getCommonDatasStruct(scope: PBInsideFunctionScope): ShaderTypeFunc;
  getLightModelDatas(scope: PBInsideFunctionScope): PBShaderExp[];
  captureSurface(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    albedo: PBShaderExp,
    TBN: PBShaderExp
  ): void;
  getF0(scope: PBInsideFunctionScope): PBShaderExp;
  getSheenAlbedoScaling(
    scope: PBInsideFunctionScope,
    Ndot: PBShaderExp,
    sheenColor: PBShaderExp,
    sheenRoughness: PBShaderExp
  ): PBShaderExp;
  getSheenAlbedoScalingForDirect(
    scope: PBInsideFunctionScope,
    NoV: PBShaderExp,
    NoL: PBShaderExp,
    sheenColor: PBShaderExp,
    sheenRoughness: PBShaderExp
  ): PBShaderExp;
  directLighting(
    scope: PBInsideFunctionScope,
    lightDir: PBShaderExp,
    lightColor: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    commonData: PBShaderExp,
    diffuseScale: PBShaderExp,
    specularScale: PBShaderExp,
    sourceRadiusFactor: PBShaderExp,
    outColor: PBShaderExp
  ): void;
  directRectLight(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    commonData: PBShaderExp,
    posRange: PBShaderExp,
    axisX: PBShaderExp,
    axisY: PBShaderExp,
    colorIntensity: PBShaderExp,
    outColor: PBShaderExp
  ): void;
  indirectLighting(
    scope: PBInsideFunctionScope,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    commonData: PBShaderExp,
    outColor: PBShaderExp,
    outRoughness?: PBShaderExp,
    outDiffuseColor?: PBShaderExp
  ): void;
} & TextureMixinInstanceTypes<
  [
    'sheenColor',
    'sheenRoughness',
    'clearcoatIntensity',
    'clearcoatRoughness',
    'clearcoatNormal',
    'transmission',
    'thickness',
    'iridescence',
    'iridescenceThickness',
    'foliageTransmission'
  ]
> &
  IMixinPBRSurface;

/**
 * PBR common stuff mixin
 * @param BaseCls - Class to mix in
 * @returns Mixed class
 *
 * @public
 */
export function mixinPBRCommon<T extends typeof MeshMaterial>(BaseCls: T) {
  if ((BaseCls as any).pbrCommonMixed) {
    return BaseCls as T & { new (...args: any[]): IMixinPBRCommon; FEATURE_TRANSMISSION: number };
  }
  const S = applyMaterialMixins(
    BaseCls,
    mixinPBRSurface,
    mixinTextureProps('sheenColor'),
    mixinTextureProps('sheenRoughness'),
    mixinTextureProps('clearcoatIntensity'),
    mixinTextureProps('clearcoatRoughness'),
    mixinTextureProps('clearcoatNormal'),
    mixinTextureProps('transmission'),
    mixinTextureProps('thickness'),
    mixinTextureProps('iridescence'),
    mixinTextureProps('iridescenceThickness'),
    mixinTextureProps('foliageTransmission')
  );
  let FEATURE_SHEEN = 0;
  let FEATURE_CLEARCOAT = 0;
  let FEATURE_TRANSMISSION = 0;
  let FEATURE_IRIDESCENCE = 0;
  let FEATURE_FOLIAGE_TRANSMISSION = 0;

  const cls = class extends S {
    static readonly pbrCommonMixed = true;
    private readonly _f0: Vector4;
    private readonly _sheenFactor: Vector4;
    private readonly _clearcoatFactor: Vector4;
    private _transmissionFactor: number;
    private _thicknessFactor: number;
    private readonly _attenuationColor: Vector3;
    private _attenuationDistance: number;
    private readonly _iridescenceFactor: Vector4;
    private readonly _foliageTransmissionColor: Vector3;
    constructor() {
      super();
      this._f0 = new Vector4(0.04, 0.04, 0.04, 1.5);
      this._sheenFactor = Vector4.zero();
      this._clearcoatFactor = new Vector4(0, 0, 1, 0);
      this._transmissionFactor = 0;
      this._thicknessFactor = 0;
      this._attenuationColor = Vector3.one();
      this._attenuationDistance = 99999;
      this._iridescenceFactor = new Vector4(0, 1.3, 100, 400);
      this._foliageTransmissionColor = new Vector3(0.4, 0.6, 0.1);
    }
    copyFrom(other: this) {
      super.copyFrom(other);
      this.ior = other.ior;
      this.transmissionFactor = other.transmissionFactor;
      this.thicknessFactor = other.thicknessFactor;
      this.attenuationColor = other.attenuationColor;
      this.attenuationDistance = other.attenuationDistance;
      this.iridescenceFactor = other.iridescenceFactor;
      this.iridescenceIor = other.iridescenceIor;
      this.iridescenceThicknessMin = other.iridescenceThicknessMin;
      this.iridescenceThicknessMax = other.iridescenceThicknessMax;
      this.transmission = other.transmission;
      this.iridescence = other.iridescence;
      this.clearcoat = other.clearcoat;
      this.clearcoatIntensity = other.clearcoatIntensity;
      this.clearcoatRoughnessFactor = other.clearcoatRoughnessFactor;
      this.sheen = other.sheen;
      this.sheenColorFactor = other.sheenColorFactor;
      this.sheenRoughnessFactor = other.sheenRoughnessFactor;
      this.foliageTransmission = other.foliageTransmission;
      this.foliageTransmissionColor = other.foliageTransmissionColor;
    }
    /**
     * Whether light passes through the surface from behind, as through leaves (two-sided
     * foliage shading), see MeshMaterial.getSubsurfaceColor
     */
    get foliageTransmission() {
      return this.featureUsed<boolean>(FEATURE_FOLIAGE_TRANSMISSION);
    }
    set foliageTransmission(val) {
      this.useFeature(FEATURE_FOLIAGE_TRANSMISSION, !!val);
    }
    /**
     * Colour of the light passing through from behind, multiplied by
     * foliageTransmissionTexture when there is one
     */
    get foliageTransmissionColor(): Immutable<Vector3> {
      return this._foliageTransmissionColor;
    }
    set foliageTransmissionColor(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._foliageTransmissionColor)) {
        this._foliageTransmissionColor.set(val);
        this.uniformChanged();
      }
    }
    getSubsurfaceColor(scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
      if (!this.foliageTransmission || !scope.zFoliageTransmissionColor) {
        return super.getSubsurfaceColor(scope);
      }
      const pb = scope.$builder;
      const color = scope.zFoliageTransmissionColor as PBShaderExp;
      return this.hasFoliageTransmissionTexture()
        ? pb.mul(color, this.sampleFoliageTransmissionTexture(scope).rgb)
        : color;
    }
    get ior() {
      return this._f0.w;
    }
    set ior(val) {
      if (val !== this._f0.w) {
        let k = (val - 1) / (val + 1);
        k *= k;
        this._f0.setXYZW(k, k, k, val);
        this.uniformChanged();
      }
    }
    get transmissionFactor() {
      return this._transmissionFactor;
    }
    set transmissionFactor(val) {
      if (val !== this._transmissionFactor) {
        this._transmissionFactor = val;
        this.uniformChanged();
      }
    }
    get thicknessFactor() {
      return this._thicknessFactor;
    }
    set thicknessFactor(val) {
      if (this._thicknessFactor !== val) {
        this._thicknessFactor = val;
        this.uniformChanged();
      }
    }
    get attenuationColor(): Immutable<Vector3> {
      return this._attenuationColor;
    }
    set attenuationColor(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._attenuationColor)) {
        this._attenuationColor.set(val);
        this.uniformChanged();
      }
    }
    get attenuationDistance() {
      return this._attenuationDistance;
    }
    set attenuationDistance(val) {
      if (val !== this._attenuationDistance) {
        this._attenuationDistance = val;
        this.uniformChanged();
      }
    }
    get iridescenceFactor() {
      return this._iridescenceFactor.x;
    }
    set iridescenceFactor(val) {
      if (this._iridescenceFactor.x !== val) {
        this._iridescenceFactor.x = val;
        this.uniformChanged();
      }
    }
    get iridescenceIor() {
      return this._iridescenceFactor.y;
    }
    set iridescenceIor(val) {
      if (this._iridescenceFactor.y !== val) {
        this._iridescenceFactor.y = val;
        this.uniformChanged();
      }
    }
    get iridescenceThicknessMin() {
      return this._iridescenceFactor.z;
    }
    set iridescenceThicknessMin(val) {
      if (this._iridescenceFactor.z !== val) {
        this._iridescenceFactor.z = val;
        this.uniformChanged();
      }
    }
    get iridescenceThicknessMax() {
      return this._iridescenceFactor.w;
    }
    set iridescenceThicknessMax(val) {
      if (this._iridescenceFactor.w !== val) {
        this._iridescenceFactor.w = val;
        this.uniformChanged();
      }
    }
    get transmission() {
      return this.featureUsed<boolean>(FEATURE_TRANSMISSION);
    }
    set transmission(val) {
      this.useFeature(FEATURE_TRANSMISSION, !!val);
    }
    get iridescence() {
      return this.featureUsed<boolean>(FEATURE_IRIDESCENCE);
    }
    set iridescence(val) {
      this.useFeature(FEATURE_IRIDESCENCE, !!val);
    }
    get clearcoat() {
      return this.featureUsed<boolean>(FEATURE_CLEARCOAT);
    }
    set clearcoat(val) {
      this.useFeature(FEATURE_CLEARCOAT, !!val);
    }
    get clearcoatIntensity() {
      return this._clearcoatFactor.x;
    }
    set clearcoatIntensity(val) {
      if (val !== this._clearcoatFactor.x) {
        this._clearcoatFactor.x = val;
        this.uniformChanged();
      }
    }
    get clearcoatRoughnessFactor() {
      return this._clearcoatFactor.y;
    }
    set clearcoatRoughnessFactor(val) {
      if (val !== this._clearcoatFactor.y) {
        this._clearcoatFactor.y = val;
        this.uniformChanged();
      }
    }
    get sheen() {
      return this.featureUsed<boolean>(FEATURE_SHEEN);
    }
    set sheen(val) {
      this.useFeature(FEATURE_SHEEN, !!val);
    }
    get sheenColorFactor(): Immutable<Vector3> {
      return this._sheenFactor.xyz();
    }
    set sheenColorFactor(val: Immutable<Vector3>) {
      if (val.x !== this._sheenFactor.x || val.y !== this._sheenFactor.y || val.z !== this._sheenFactor.z) {
        this._sheenFactor.x = val.x;
        this._sheenFactor.y = val.y;
        this._sheenFactor.z = val.z;
        this.uniformChanged();
      }
    }
    get sheenRoughnessFactor() {
      return this._sheenFactor.w;
    }
    set sheenRoughnessFactor(val) {
      if (val !== this._sheenFactor.w) {
        this._sheenFactor.w = val;
        this.uniformChanged();
      }
    }
    fragmentShader(scope: PBFunctionScope) {
      const pb = scope.$builder;
      super.fragmentShader(scope);
      if (this.needFragmentColor()) {
        scope.zF0 = pb.vec4().uniform(2);
        if (this.sheen) {
          scope.zSheenFactor = pb.vec4().uniform(2);
          scope.zSheenLut = pb.tex2D().uniform(2);
        }
        if (this.clearcoat) {
          scope.zClearcoatFactor = pb.vec4().uniform(2);
        }
        if (this.needsTransmissionData()) {
          scope.zTransmissionFactor = pb.float().uniform(2);
          scope.zThicknessFactor = pb.float().uniform(2);
          scope.zAttenuationColor = pb.vec3().uniform(2);
          scope.zAttenuationDistance = pb.float().uniform(2);
        }
        if (this.iridescence) {
          scope.zIridescenceFactor = pb.vec4().uniform(2);
        }
        if (this.foliageTransmission) {
          scope.zFoliageTransmissionColor = pb.vec3().uniform(2);
        }
      }
    }
    needSceneColor() {
      return this.transmission;
    }
    distortsSceneColor() {
      return this.transmission || super.distortsSceneColor();
    }
    /** No further than the thickness of the body */
    getSceneColorReach() {
      return super.distortsSceneColor() ? super.getSceneColorReach() : Math.abs(this._thicknessFactor);
    }
    applyUniformValues(bindGroup: BindGroup, ctx: DrawContext, pass: number) {
      super.applyUniformValues(bindGroup, ctx, pass);
      if (this.needFragmentColor(ctx)) {
        bindGroup.setValue('zF0', this._f0);
        if (this.sheen) {
          bindGroup.setValue('zSheenFactor', this._sheenFactor);
          bindGroup.setTexture('zSheenLut', getSheenLUT(64));
        }
        if (this.clearcoat) {
          bindGroup.setValue('zClearcoatFactor', this._clearcoatFactor);
        }
        if (this.needsTransmissionData()) {
          bindGroup.setValue('zTransmissionFactor', this._transmissionFactor);
          bindGroup.setValue('zThicknessFactor', this._thicknessFactor);
          bindGroup.setValue('zAttenuationColor', this._attenuationColor);
          bindGroup.setValue('zAttenuationDistance', this._attenuationDistance);
        }
        if (this.iridescence) {
          bindGroup.setValue('zIridescenceFactor', this._iridescenceFactor);
        }
        if (this.foliageTransmission) {
          bindGroup.setValue('zFoliageTransmissionColor', this._foliageTransmissionColor);
        }
      }
    }
    usesGGXLUT(ctx: DrawContext) {
      return super.usesGGXLUT(ctx) || this.showsSceneBehind(ctx);
    }
    getF0(scope: PBInsideFunctionScope) {
      return scope.zF0 as PBShaderExp;
    }
    getCommonDatasStruct(scope: PBInsideFunctionScope) {
      const pb = scope.$builder;
      return pb.defineStruct([
        pb.vec4('f0'),
        pb.vec3('f90'),
        pb.vec4('diffuse'),
        pb.float('metallic'),
        pb.float('roughness'),
        pb.float('specularWeight'),
        ...(this.sheen ? [pb.vec3('sheenColor'), pb.float('sheenRoughness')] : []),
        ...(this.clearcoat
          ? [pb.vec4('ccFactor'), pb.vec3('ccNormal'), pb.float('ccNoV'), pb.float('ccFresnel')]
          : []),
        ...(this.needsTransmissionData()
          ? [
              pb.float('transmissionFactor'),
              pb.float('thicknessFactor'),
              pb.vec3('attenuationColor'),
              pb.float('attenuationDistance')
            ]
          : []),
        // The roughness without what specularAntiAliasing adds, for what is seen through the surface
        ...(this.keepsSightRoughness() ? [pb.float('sightRoughness')] : []),
        ...(this.iridescence
          ? [pb.vec4('iridescenceFactor'), pb.vec3('iridescenceFresnel'), pb.vec3('iridescenceF0')]
          : []),
        ...this.getLightModelDatas(scope)
      ]);
    }
    /**
     * What the light model keeps of the surface besides the common data, which its
     * calculateCommonData() has to fill in
     */
    getLightModelDatas(_scope: PBInsideFunctionScope): PBShaderExp[] {
      return [];
    }
    /**
     * Writes the surface attributes the lighting would use, in the surface capture pass, see
     * MeshMaterial.outputSurfaceCapture
     */
    captureSurface(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      albedo: PBShaderExp,
      TBN: PBShaderExp
    ) {
      scope.$l.captureData = this.getCommonData(scope, albedo, normal, viewVec, TBN);
      const occlusion = this.calculateCaptureOcclusion(scope);
      this.outputSurfaceCapture(
        scope,
        worldPos,
        albedo,
        normal,
        occlusion,
        scope.captureData.roughness,
        scope.captureData.metallic
      );
    }
    getCommonData(
      scope: PBInsideFunctionScope,
      albedo: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      TBN: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_getCommonData';
      pb.func(
        funcName,
        [pb.vec4('albedo'), pb.vec3('normal'), pb.vec3('viewVec'), pb.mat3('TBN')],
        function () {
          this.$l.data = that.getCommonDatasStruct(this)();
          that.calculateCommonData(this, this.albedo, this.normal, this.viewVec, this.TBN, this.data);
          if (that.specularAntiAliasing) {
            // After the whole calculateCommonData chain, since some light models set the roughness
            // only after calling up to here
            const roughnessFloor = that.calculateGeometricRoughness(this, this.TBN[2]);
            if (that.keepsSightRoughness()) {
              this.data.sightRoughness = this.data.roughness;
            }
            this.data.roughness = pb.max(this.data.roughness, roughnessFloor);
            if (that.clearcoat) {
              this.data.ccFactor.y = pb.max(this.data.ccFactor.y, roughnessFloor);
            }
          }
          this.$return(this.data);
        }
      );
      return scope.$g[funcName](albedo, normal, viewVec, TBN) as PBShaderExp;
    }
    calculateCommonData(
      scope: PBInsideFunctionScope,
      albedo: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      TBN: PBShaderExp,
      data: PBShaderExp
    ) {
      const pb = scope.$builder;
      if (this.sheen) {
        if (this.sheenColorTexture) {
          data.sheenColor = pb.mul(this.sampleSheenColorTexture(scope).rgb, scope.zSheenFactor.rgb);
        } else {
          data.sheenColor = scope.zSheenFactor.rgb;
        }
        if (this.sheenRoughnessTexture) {
          data.sheenRoughness = pb.mul(this.sampleSheenRoughnessTexture(scope).a, scope.zSheenFactor.a);
        } else {
          data.sheenRoughness = scope.zSheenFactor.a;
        }
      }
      if (this.clearcoat) {
        if (this.clearcoatNormalTexture) {
          const ccNormal = pb.mul(
            pb.sub(pb.mul(this.sampleClearcoatNormalTexture(scope).rgb, 2), pb.vec3(1)),
            pb.vec3(scope.zClearcoatFactor.zz, 1)
          );
          data.ccNormal = pb.normalize(pb.mul(TBN, ccNormal));
        } else {
          data.ccNormal = TBN[2];
        }
        data.ccNoV = pb.clamp(pb.dot(data.ccNormal, viewVec), 0.0001, 1);
        data.ccFactor = scope.zClearcoatFactor;
        if (this.clearcoatIntensityTexture) {
          data.ccFactor.x = pb.mul(data.ccFactor.x, this.sampleClearcoatIntensityTexture(scope).r);
        }
        if (this.clearcoatRoughnessTexture) {
          data.ccFactor.y = pb.clamp(
            pb.mul(data.ccFactor.y, this.sampleClearcoatRoughnessTexture(scope).g),
            0,
            1
          );
        }
        scope.$l.ccF0Scalar = pb.pow(pb.div(pb.sub(data.f0.a, 1), pb.add(data.f0.a, 1)), 2);
        data.ccFresnel = pb.add(
          scope.ccF0Scalar,
          pb.mul(pb.sub(1, scope.ccF0Scalar), pb.pow(pb.sub(1, data.ccNoV), 5))
        );
      }
      if (this.needsTransmissionData()) {
        if (this.transmissionTexture) {
          data.transmissionFactor = pb.mul(
            this.sampleTransmissionTexture(scope).r,
            scope.zTransmissionFactor
          );
        } else {
          data.transmissionFactor = scope.zTransmissionFactor;
        }
        if (this.thicknessTexture) {
          data.thicknessFactor = pb.mul(this.sampleThicknessTexture(scope).g, scope.zThicknessFactor);
        } else {
          data.thicknessFactor = scope.zThicknessFactor;
        }
        data.attenuationColor = scope.zAttenuationColor;
        data.attenuationDistance = scope.zAttenuationDistance;
      }
      if (this.iridescence) {
        data.iridescenceFactor = scope.zIridescenceFactor;
        if (this.iridescenceTexture) {
          data.iridescenceFactor.x = pb.mul(this.sampleIridescenceTexture(scope).r, data.iridescenceFactor.x);
        }
        if (this.iridescenceThicknessTexture) {
          data.iridescenceFactor.w = pb.mix(
            data.iridescenceFactor.z,
            data.iridescenceFactor.w,
            this.sampleIridescenceThicknessTexture(scope).g
          );
        }
        data.iridescenceFresnel = this.evalIridescence(
          scope,
          1,
          data.iridescenceFactor.y,
          pb.clamp(pb.dot(normal, viewVec), 0, 1),
          data.iridescenceFactor.w,
          data.f0.rgb
        );
        data.iridescenceF0 = this.schlickToF0(
          scope,
          data.iridescenceFresnel,
          pb.vec3(1),
          pb.clamp(pb.dot(normal, viewVec), 0, 1)
        );
      }
    }
    private needsSSSTransmissionData() {
      return (
        !!(this as { subsurfaceProfile?: unknown }).subsurfaceProfile &&
        this.drawContext.renderPass?.type === RENDER_PASS_TYPE_LIGHT
      );
    }
    /**
     * Whether the pass draws the scene behind the surface through it. Only the first light pass
     * does, the others add their light to it.
     */
    private showsSceneBehind(ctx: DrawContext) {
      return (
        this.transmission &&
        !ctx.lightBlending &&
        ctx.renderPass?.type === RENDER_PASS_TYPE_LIGHT &&
        !!ctx.sceneColorTexture
      );
    }
    /**
     * Whether the roughness of the surface is kept beside the one specularAntiAliasing raises it to
     * where the surface is bent. That is to widen the highlights, not to blur the scene behind.
     */
    private keepsSightRoughness() {
      return this.transmission && this.specularAntiAliasing;
    }
    private needsTransmissionData() {
      return this.transmission || this.needsSSSTransmissionData();
    }
    getSheenAlbedoScaling(
      scope: PBInsideFunctionScope,
      Ndot: PBShaderExp,
      sheenColor: PBShaderExp,
      sheenRoughness: PBShaderExp
    ): PBShaderExp {
      const pb = scope.$builder;
      const sheenE = pb.textureSampleLevel(
        scope.zSheenLut,
        pb.clamp(pb.vec2(Ndot, sheenRoughness), pb.vec2(0), pb.vec2(1)),
        0
      ).r;
      const maxSheenColor = pb.max(pb.max(sheenColor.r, sheenColor.g), sheenColor.b);
      return pb.sub(1, pb.mul(maxSheenColor, sheenE)) as PBShaderExp;
    }
    getSheenAlbedoScalingForDirect(
      scope: PBInsideFunctionScope,
      NoV: PBShaderExp,
      NoL: PBShaderExp,
      sheenColor: PBShaderExp,
      sheenRoughness: PBShaderExp
    ): PBShaderExp {
      const pb = scope.$builder;
      const eV = this.getSheenAlbedoScaling(scope, NoV, sheenColor, sheenRoughness);
      const eL = this.getSheenAlbedoScaling(scope, NoL, sheenColor, sheenRoughness);
      return pb.min(eV, eL) as PBShaderExp;
    }
    D_Charlie(scope: PBInsideFunctionScope, NdotH: PBShaderExp, sheenRoughness: PBShaderExp): PBShaderExp {
      const funcNameDCharlie = 'Z_DCharlie';
      const pb = scope.$builder;
      pb.func(funcNameDCharlie, [pb.float('NdotH'), pb.float('sheenRoughness')], function () {
        this.$l.alphaG = pb.mul(pb.max(this.sheenRoughness, 0.000001), pb.max(this.sheenRoughness, 0.000001));
        this.$l.invR = pb.div(1, this.alphaG);
        this.$l.cos2h = pb.mul(this.NdotH, this.NdotH);
        this.$l.sin2h = pb.max(pb.sub(1, this.cos2h), 0.0078125);
        this.$return(
          pb.div(pb.mul(pb.add(this.invR, 2), pb.pow(this.sin2h, pb.mul(this.invR, 0.5))), 2 * Math.PI)
        );
      });
      return scope.$g[funcNameDCharlie](NdotH, sheenRoughness) as PBShaderExp;
    }
    V_Sheen(
      scope: PBInsideFunctionScope,
      NdotL: PBShaderExp,
      NdotV: PBShaderExp,
      sheenRoughness: PBShaderExp
    ) {
      const funcNameVSheen = 'Z_VSheen';
      const pb = scope.$builder;
      pb.func('Z_lambdaSheenNumericHelper', [pb.float('x'), pb.float('alphaG')], function () {
        this.$l.oneMinusAlphaSq = pb.mul(pb.sub(1, this.alphaG), pb.sub(1, this.alphaG));
        this.$l.a = pb.mix(21.5473, 25.3245, this.oneMinusAlphaSq);
        this.$l.b = pb.mix(3.82987, 3.32435, this.oneMinusAlphaSq);
        this.$l.c = pb.mix(0.19823, 0.16801, this.oneMinusAlphaSq);
        this.$l.d = pb.mix(-1.9776, -1.27393, this.oneMinusAlphaSq);
        this.$l.e = pb.mix(-4.32054, -4.85967, this.oneMinusAlphaSq);
        this.$return(
          pb.add(
            pb.div(this.a, pb.add(1, pb.mul(this.b, pb.pow(this.x, this.c)))),
            pb.mul(this.d, this.x),
            this.e
          )
        );
      });
      pb.func('Z_lambdaSheen', [pb.float('cosTheta'), pb.float('alphaG')], function () {
        this.$if(pb.lessThan(pb.abs(this.cosTheta), 0.5), function () {
          this.$return(pb.exp(this.Z_lambdaSheenNumericHelper(pb.abs(this.cosTheta), this.alphaG)));
        });
        this.$return(
          pb.exp(
            pb.sub(
              pb.mul(2, this.Z_lambdaSheenNumericHelper(0.5, this.alphaG)),
              this.Z_lambdaSheenNumericHelper(pb.sub(1, pb.abs(this.cosTheta)), this.alphaG)
            )
          )
        );
      });
      pb.func(
        funcNameVSheen,
        [pb.float('NdotL'), pb.float('NdotV'), pb.float('sheenRoughness')],
        function () {
          this.$l.alphaG = pb.mul(
            pb.max(this.sheenRoughness, 0.000001),
            pb.max(this.sheenRoughness, 0.000001)
          );
          this.$return(
            pb.clamp(
              pb.div(
                1,
                pb.mul(
                  pb.add(
                    1,
                    this.Z_lambdaSheen(this.NdotV, this.alphaG),
                    this.Z_lambdaSheen(this.NdotL, this.alphaG)
                  ),
                  4,
                  this.NdotV,
                  this.NdotL
                )
              ),
              0,
              1
            )
          );
        }
      );
      return scope.$g[funcNameVSheen](NdotL, NdotV, sheenRoughness) as PBShaderExp;
    }
    /**
     * The share of a direct light the clearcoat lets through to the layers below it
     *
     * @param scope - Current shader scope
     * @param VoH - Cosine between the view and the half vector
     * @param data - Common data of the surface
     */
    getClearcoatBaseAttenuation(scope: PBInsideFunctionScope, VoH: PBShaderExp, data: PBShaderExp) {
      const pb = scope.$builder;
      const F0 = this.iorToFresnel0(scope, data.f0.a, pb.float(1));
      const F = this.fresnelSchlick(scope, VoH, pb.vec3(F0), pb.vec3(1)).r;
      return pb.clamp(pb.sub(1, pb.mul(F, data.ccFactor.x)), 0, 1) as PBShaderExp;
    }
    /**
     * The highlight of a direct light on the clearcoat
     *
     * @param scope - Current shader scope
     * @param lightDir - Direction to the light
     * @param specularLightDir - Direction to the point of the light the highlight is taken from
     * @param lightColor - Light arriving, times its cosine with the normal of the base layer
     * @param NoL - The cosine in lightColor, above zero
     * @param H - Half vector of the view and specularLightDir
     * @param VoH - Cosine between the view and the half vector
     * @param data - Common data of the surface
     */
    getClearcoatDirectLighting(
      scope: PBInsideFunctionScope,
      lightDir: PBShaderExp,
      specularLightDir: PBShaderExp,
      lightColor: PBShaderExp,
      NoL: PBShaderExp,
      H: PBShaderExp,
      VoH: PBShaderExp,
      data: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_clearcoatDirectLighting';
      pb.func(
        funcName,
        [
          pb.vec3('L'),
          pb.vec3('specularL'),
          pb.vec3('lightColor'),
          pb.float('NoL'),
          pb.vec3('H'),
          pb.float('VoH'),
          that.getCommonDatasStruct(scope)('data')
        ],
        function () {
          this.$l.alphaRoughness = pb.mul(this.data.ccFactor.y, this.data.ccFactor.y);
          this.$l.ccNoH = pb.clamp(pb.dot(this.data.ccNormal, this.H), 0, 1);
          this.$l.ccSpecularNoL = pb.clamp(pb.dot(this.data.ccNormal, this.specularL), 0, 1);
          this.$l.ccF0 = that.iorToFresnel0(this, this.data.f0.a, pb.float(1));
          this.$l.F = that.fresnelSchlick(this, this.VoH, pb.vec3(this.ccF0), pb.vec3(1));
          this.$l.D = that.distributionGGX(this, this.ccNoH, this.alphaRoughness);
          this.$l.V = that.visGGX(this, this.data.ccNoV, this.ccSpecularNoL, this.alphaRoughness);
          // The light falls on the coat by the cosine with the normal of the coat
          this.$l.cosine = pb.div(
            pb.clamp(pb.dot(this.data.ccNormal, this.L), 0, 1),
            pb.max(this.NoL, 0.0001)
          );
          this.$return(
            pb.mul(this.lightColor, this.F, pb.mul(this.cosine, this.D, this.V, this.data.ccFactor.x))
          );
        }
      );
      return scope.$g[funcName](lightDir, specularLightDir, lightColor, NoL, H, VoH, data) as PBShaderExp;
    }
    V_Ashikhmin(scope: PBInsideFunctionScope, NdotL: PBShaderExp, NdotV: PBShaderExp) {
      const funcNameVAshikhmin = 'Z_VAshikhmin';
      const pb = scope.$builder;
      pb.func(funcNameVAshikhmin, [pb.float('NdotL'), pb.float('NdotV')], function () {
        this.$return(
          pb.clamp(
            pb.div(1, pb.mul(pb.sub(pb.add(this.NdotL, this.NdotV), pb.mul(this.NdotL, this.NdotV)), 4)),
            0,
            1
          )
        );
      });
      return scope.$g[funcNameVAshikhmin](NdotL, NdotV) as PBShaderExp;
    }
    getVolumeTransmissionRay(
      scope: PBInsideFunctionScope,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      thickness: PBShaderExp,
      ior: PBShaderExp
    ) {
      const pb = scope.$builder;
      const funcName = 'getVolumeTransmissionRay';
      pb.func(
        funcName,
        [pb.vec3('normal'), pb.vec3('viewVec'), pb.float('thickness'), pb.float('ior')],
        function () {
          this.$l.refractionVector = pb.refract(pb.neg(this.viewVec), this.normal, pb.div(1, this.ior));
          this.$return(pb.mul(this.refractionVector, this.$inputs.modelScale, this.thickness));
        }
      );
      return pb.getGlobalScope()[funcName](normal, viewVec, thickness, ior) as PBShaderExp;
    }
    getTransmissionSample(
      scope: PBInsideFunctionScope,
      fragCoord: PBShaderExp,
      roughness: PBShaderExp,
      ior: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'getTransmissionSample';
      pb.func(funcName, [pb.vec2('fragCoord'), pb.float('roughness'), pb.float('ior')], function () {
        this.$l.applyIorToRoughness = pb.mul(
          this.roughness,
          pb.clamp(pb.sub(pb.mul(this.ior, 2), 2), 0.0, 1.0)
        );
        this.$l.framebufferLod = pb.min(
          pb.mul(pb.log2(ShaderHelper.getSceneColorTextureSize(this).x), this.applyIorToRoughness),
          SCENE_COLOR_MAX_LOD
        );
        if (that.keepsSightRoughness()) {
          // Towards the outline, where the raised roughness is not there to smooth it
          this.framebufferLod = pb.max(
            this.framebufferLod,
            pb.log2(sceneColorFootprint(this, this.fragCoord))
          );
        }
        this.$return(
          pb.textureSampleLevel(ShaderHelper.getSceneColorTexture(this), this.fragCoord, this.framebufferLod)
            .rgb
        );
      });
      return pb.getGlobalScope()[funcName](fragCoord, roughness, ior) as PBShaderExp;
    }
    getPunctualRadianceTransmission(
      scope: PBInsideFunctionScope,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      lightDir: PBShaderExp,
      alphaRoughness: PBShaderExp,
      f0: PBShaderExp,
      f90: PBShaderExp,
      baseColor: PBShaderExp,
      ior: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'getPunctualRadianceTransmission';
      pb.func(
        funcName,
        [
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          pb.vec3('L'),
          pb.float('alphaRoughness'),
          pb.vec3('f0'),
          pb.vec3('f90'),
          pb.vec3('baseColor'),
          pb.float('ior')
        ],
        function () {
          this.$l.transmissionRoughness = pb.mul(
            this.alphaRoughness,
            pb.clamp(pb.sub(pb.mul(this.ior, 2), 2), 0.0, 1.0)
          );
          this.$l.mirrorL = pb.normalize(
            pb.add(this.L, pb.mul(this.normal, pb.dot(pb.neg(this.L), this.normal), 2))
          );
          this.$l.h = pb.normalize(pb.add(this.viewVec, this.mirrorL));
          this.$l.D = that.distributionGGX(
            this,
            pb.clamp(pb.dot(this.normal, this.h), 0, 1),
            this.transmissionRoughness
          );
          this.$l.F = that.fresnelSchlick(
            this,
            pb.clamp(pb.dot(this.viewVec, this.h), 0, 1),
            this.f0,
            this.f90
          );
          this.$l.V = that.visGGX(
            this,
            pb.clamp(pb.dot(this.normal, this.viewVec), 0, 1),
            pb.clamp(pb.dot(this.normal, this.mirrorL), 0, 1),
            this.transmissionRoughness
          );
          this.$return(pb.mul(pb.sub(pb.vec3(1), this.F), this.baseColor, this.D, this.V));
        }
      );
      return pb
        .getGlobalScope()
        [funcName](normal, viewVec, lightDir, alphaRoughness, f0, f90, baseColor, ior) as PBShaderExp;
    }
    applyVolumeAttenuation(
      scope: PBInsideFunctionScope,
      radiance: PBShaderExp,
      transmissionDistance: PBShaderExp,
      attenuationColor: PBShaderExp,
      attenuationDistance: PBShaderExp
    ) {
      const pb = scope.$builder;
      const funcName = 'applyVolumeAttenuation';
      pb.func(
        funcName,
        [
          pb.vec3('radiance'),
          pb.float('transmissionDistance'),
          pb.vec3('attenuationColor'),
          pb.float('attenuationDistance')
        ],
        function () {
          this.$if(pb.equal(this.attenuationDistance, 0), function () {
            this.$return(this.radiance);
          }).$else(function () {
            this.$l.attenuationCoefficient = pb.div(
              pb.neg(pb.log(this.attenuationColor)),
              this.attenuationDistance
            );
            this.$l.transmittance = pb.exp(
              pb.mul(pb.neg(this.attenuationCoefficient), this.transmissionDistance)
            );
            this.$return(pb.mul(this.radiance, this.transmittance));
          });
        }
      );
      return pb
        .getGlobalScope()
        [funcName](radiance, transmissionDistance, attenuationColor, attenuationDistance) as PBShaderExp;
    }
    getIBLVolumnRefraction(
      scope: PBInsideFunctionScope,
      brdf: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      roughness: PBShaderExp,
      baseColor: PBShaderExp,
      f0: PBShaderExp,
      f90: PBShaderExp,
      position: PBShaderExp,
      ior: PBShaderExp,
      thickness: PBShaderExp,
      attenuationColor: PBShaderExp,
      attenuationDistance: PBShaderExp
    ) {
      const pb = scope.$builder;
      const funcName = 'getIBLVolumeRefraction';
      const that = this;
      pb.func(
        funcName,
        [
          pb.vec2('brdf'),
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          pb.float('roughness'),
          pb.vec3('baseColor'),
          pb.vec3('f0'),
          pb.vec3('f90'),
          pb.vec3('position'),
          pb.float('ior'),
          pb.float('thickness'),
          pb.vec3('attenuationColor'),
          pb.float('attenuationDistance')
        ],
        function () {
          this.$l.transmissionRay = that.getVolumeTransmissionRay(
            this,
            this.normal,
            this.viewVec,
            this.thickness,
            this.ior
          );
          this.$l.transmissionRayLength = pb.length(this.transmissionRay);
          this.$l.refractedRayExit = pb.add(this.position, this.transmissionRay);
          // The copy of the scene is free of the jitter of temporal anti-aliasing
          this.$l.ndcPos = pb.mul(
            ShaderHelper.getUnjitteredViewProjectionMatrix(this),
            pb.vec4(this.refractedRayExit, 1)
          );
          this.$l.refractionCoords = pb.add(pb.mul(pb.div(this.ndcPos.xy, this.ndcPos.w), 0.5), pb.vec2(0.5));
          this.$l.transmittedLight = that.getTransmissionSample(
            this,
            this.refractionCoords,
            this.roughness,
            this.ior
          );
          this.$l.attColor = that.applyVolumeAttenuation(
            this,
            this.transmittedLight,
            this.transmissionRayLength,
            this.attenuationColor,
            this.attenuationDistance
          );
          this.$l.specularColor = pb.add(pb.mul(this.f0, this.brdf.x), pb.mul(this.f90, this.brdf.y));
          this.$return(pb.mul(pb.sub(pb.vec3(1), this.specularColor), this.attColor, this.baseColor));
        }
      );
      return pb
        .getGlobalScope()
        [funcName](
          brdf,
          normal,
          viewVec,
          roughness,
          baseColor,
          f0,
          f90,
          position,
          ior,
          thickness,
          attenuationColor,
          attenuationDistance
        ) as PBShaderExp;
    }
    directLighting(
      scope: PBInsideFunctionScope,
      lightDir: PBShaderExp,
      lightColor: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      commonData: PBShaderExp,
      diffuseScale: PBShaderExp,
      specularScale: PBShaderExp,
      sourceRadiusFactor: PBShaderExp,
      outColor: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_PBRDirectLighting';
      pb.func(
        funcName,
        [
          pb.vec3('L'),
          pb.vec3('lightColor'),
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          that.getCommonDatasStruct(scope)('data'),
          pb.float('diffuseScale'),
          pb.float('specularScale'),
          pb.float('sourceRadiusFactor'),
          pb.vec3('outColor').inout()
        ],
        function () {
          this.$l.NoL = pb.clamp(pb.dot(this.normal, this.L), 0, 1);
          this.$l.NoV = pb.clamp(pb.dot(this.normal, this.viewVec), 0, 1);
          this.$if(pb.greaterThan(this.NoL, 0), function () {
            this.$l.specularLightDir = this.L;
            this.$if(pb.greaterThan(this.sourceRadiusFactor, 0), function () {
              this.$l.reflectionVec = pb.reflect(pb.neg(this.viewVec), this.normal);
              this.$l.centerToRay = pb.sub(
                pb.mul(this.reflectionVec, pb.dot(this.L, this.reflectionVec)),
                this.L
              );
              this.$l.centerToRayLength = pb.length(this.centerToRay);
              this.$l.sphereLightBlend = pb.clamp(
                pb.div(this.sourceRadiusFactor, pb.max(this.centerToRayLength, 0.0001)),
                0,
                1
              );
              this.specularLightDir = pb.normalize(
                pb.add(this.L, pb.mul(this.centerToRay, this.sphereLightBlend))
              );
            });
            this.$l.H = pb.normalize(pb.add(this.viewVec, this.specularLightDir));
            this.$l.NoH = pb.clamp(pb.dot(this.normal, this.H), 0, 1);
            this.$l.specularNoL = pb.clamp(pb.dot(this.normal, this.specularLightDir), 0, 1);
            this.$l.VoH = pb.clamp(pb.dot(this.viewVec, this.H), 0, 1);
            this.$l.schlickFresnel = that.fresnelSchlick(this, this.VoH, this.data.f0.rgb, this.data.f90);
            if (that.iridescence) {
              this.$l.F = pb.mix(
                this.schlickFresnel,
                this.data.iridescenceFresnel,
                this.data.iridescenceFactor.x
              );
            } else {
              this.$l.F = this.schlickFresnel;
            }
            if (that.sheen) {
              this.$l.sheenAlbedoScaling = that.getSheenAlbedoScalingForDirect(
                this,
                this.NoV,
                this.NoL,
                this.data.sheenColor,
                this.data.sheenRoughness
              );
            }
            this.$l.baseLayerAttenuation = pb.float(1);
            if (that.clearcoat) {
              this.baseLayerAttenuation = that.getClearcoatBaseAttenuation(this, this.VoH, this.data);
            }
            this.$l.alphaRoughness = pb.mul(this.data.roughness, this.data.roughness);
            this.$l.specularRoughness = pb.sqrt(this.alphaRoughness);
            this.$l.D = that.distributionGGX(this, this.NoH, this.alphaRoughness);
            this.$l.V = that.visGGX(this, this.NoV, this.specularNoL, this.alphaRoughness);
            this.$l.specular = pb.mul(
              this.lightColor,
              this.D,
              this.V,
              this.F,
              this.data.specularWeight,
              this.specularScale
            );
            this.specular = pb.mul(this.specular, this.baseLayerAttenuation);
            if (that.sheen) {
              this.specular = pb.mul(this.specular, this.sheenAlbedoScaling);
            }
            this.outColor = pb.add(this.outColor, this.specular);
            if (that.iridescence) {
              this.$l.iridescenceFresnelMax = pb.vec3(
                pb.max(
                  pb.max(this.data.iridescenceFresnel.r, this.data.iridescenceFresnel.g),
                  this.data.iridescenceFresnel.b
                )
              );
              this.F = pb.mix(this.schlickFresnel, this.iridescenceFresnelMax, this.data.iridescenceFactor.x);
            }
            this.$l.diffuseBRDF = pb.mul(
              pb.sub(pb.vec3(1), pb.mul(this.F, this.data.specularWeight)),
              pb.div(this.data.diffuse.rgb, Math.PI)
            );
            this.$l.diffuse = pb.mul(
              this.lightColor,
              pb.max(this.diffuseBRDF, pb.vec3(0)),
              this.diffuseScale
            );
            if (that.transmission && that.drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT) {
              this.$l.transmissionRay = that.getVolumeTransmissionRay(
                this,
                this.normal,
                this.viewVec,
                this.data.thicknessFactor,
                this.data.f0.a
              );
              this.$l.pointToLight = pb.normalize(pb.sub(this.L, this.transmissionRay));
              this.$l.transmittedLight = pb.mul(
                this.lightColor,
                that.getPunctualRadianceTransmission(
                  this,
                  this.normal,
                  this.viewVec,
                  this.pointToLight,
                  this.alphaRoughness,
                  this.data.f0.rgb,
                  this.data.f90.rgb,
                  this.data.diffuse.rgb,
                  this.data.f0.a
                )
              );
              this.transmittedLight = that.applyVolumeAttenuation(
                this,
                this.transmittedLight,
                pb.length(this.transmissionRay),
                this.data.attenuationColor,
                this.data.attenuationDistance
              );
              this.diffuse = pb.mix(this.diffuse, this.transmittedLight, this.data.transmissionFactor);
            }
            if (that.sheen) {
              this.diffuse = pb.mul(this.diffuse, this.sheenAlbedoScaling);
            }
            this.diffuse = pb.mul(this.diffuse, this.baseLayerAttenuation);
            this.outColor = pb.add(this.outColor, this.diffuse);
            if (that.sheen) {
              this.$l.sheenD = that.D_Charlie(this, this.NoH, this.data.sheenRoughness);
              this.$l.sheenV = that.V_Sheen(this, this.NoL, this.NoV, this.data.sheenRoughness);
              this.outColor = pb.add(
                this.outColor,
                pb.mul(this.lightColor, this.data.sheenColor, this.sheenD, this.sheenV)
              );
            }
            if (that.clearcoat) {
              this.$l.clearcoatColor = that.getClearcoatDirectLighting(
                this,
                this.L,
                this.specularLightDir,
                this.lightColor,
                this.NoL,
                this.H,
                this.VoH,
                this.data
              );
              this.outColor = pb.add(this.outColor, pb.mul(this.clearcoatColor, this.specularScale));
            }
          });
        }
      );
      scope.$g[funcName](
        lightDir,
        lightColor,
        normal,
        viewVec,
        commonData,
        diffuseScale,
        specularScale,
        sourceRadiusFactor,
        outColor
      );
    }
    directRectLight(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      commonData: PBShaderExp,
      posRange: PBShaderExp,
      axisX: PBShaderExp,
      axisY: PBShaderExp,
      colorIntensity: PBShaderExp,
      outColor: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_PBRRectLight';
      pb.func(
        funcName,
        [
          pb.vec3('worldPos'),
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          that.getCommonDatasStruct(scope)('data'),
          pb.vec4('posRange'),
          pb.vec4('axisX'),
          pb.vec4('axisY'),
          pb.vec4('colorIntensity'),
          pb.vec3('outColor').inout()
        ],
        function () {
          // (specular integral, Fresnel norm, Fresnel bias, diffuse form factor),
          // with the range window and one-sidedness already applied.
          this.$l.terms = evaluateLTCRectLightTerms(
            this,
            this.worldPos,
            this.normal,
            this.viewVec,
            this.data.roughness,
            this.posRange,
            this.axisX.xyz,
            this.axisY.xyz
          );
          this.$l.lightColor = pb.mul(this.colorIntensity.rgb, this.colorIntensity.a);
          this.$l.baseF0 = this.data.f0.rgb;
          this.$l.rectSpecularScale = that.getRectSpecularScale(this);
          this.$l.specularLtc = pb.mul(
            this.terms.x,
            pb.add(pb.mul(this.baseF0, this.terms.y), pb.mul(pb.sub(pb.vec3(1), this.baseF0), this.terms.z)),
            this.data.specularWeight,
            this.rectSpecularScale
          );
          this.$l.diffuseLtc = pb.mul(this.data.diffuse.rgb, this.terms.w);
          this.outColor = pb.add(
            this.outColor,
            pb.mul(this.lightColor, pb.add(this.diffuseLtc, this.specularLtc))
          );
        }
      );
      scope.$g[funcName](
        worldPos,
        normal,
        viewVec,
        commonData,
        posRange,
        axisX,
        axisY,
        colorIntensity,
        outColor
      );
    }
    fresnel0ToIor(scope: PBInsideFunctionScope, fresnel0: PBShaderExp) {
      const pb = scope.$builder;
      const funcName = 'Z_fresnel0ToIor';
      pb.func(funcName, [pb.vec3('fresnel0')], function () {
        this.$l.sqrtF0 = pb.sqrt(this.fresnel0);
        this.$return(pb.div(pb.add(this.sqrtF0, pb.vec3(1)), pb.sub(pb.vec3(1), this.sqrtF0)));
      });
      return pb.getGlobalScope()[funcName](fresnel0) as PBShaderExp;
    }
    iorToFresnel0v(scope: PBInsideFunctionScope, transmittedIor: PBShaderExp, incidentIor: PBShaderExp) {
      const pb = scope.$builder;
      const funcName = 'Z_iorToFresnel0v';
      pb.func(funcName, [pb.vec3('transmittedIor'), pb.float('incidentIor')], function () {
        this.$l.t = pb.div(
          pb.sub(this.transmittedIor, pb.vec3(this.incidentIor)),
          pb.add(this.transmittedIor, pb.vec3(this.incidentIor))
        );
        this.$return(pb.mul(this.t, this.t));
      });
      return pb.getGlobalScope()[funcName](transmittedIor, incidentIor) as PBShaderExp;
    }
    iorToFresnel0(scope: PBInsideFunctionScope, transmittedIor: PBShaderExp, incidentIor: PBShaderExp) {
      const pb = scope.$builder;
      const funcName = 'Z_iorToFresnel0';
      pb.func(funcName, [pb.float('transmittedIor'), pb.float('incidentIor')], function () {
        this.$l.t = pb.div(
          pb.sub(this.transmittedIor, this.incidentIor),
          pb.add(this.transmittedIor, this.incidentIor)
        );
        this.$return(pb.mul(this.t, this.t));
      });
      return pb.getGlobalScope()[funcName](transmittedIor, incidentIor) as PBShaderExp;
    }
    evalSensitivity(scope: PBInsideFunctionScope, OPD: PBShaderExp, shift: PBShaderExp): PBShaderExp {
      const pb = scope.$builder;
      const funcName = 'Z_evalSensitivity';
      pb.func(funcName, [pb.float('OPD'), pb.vec3('shift')], function () {
        this.$l.phase = pb.mul(Math.PI * 2, this.OPD, 1e-9);
        this.$l.val = pb.vec3(5.4856e-13, 4.4201e-13, 5.2481e-13);
        this.$l.pos = pb.vec3(1.681e6, 1.7953e6, 2.2084e6);
        this.$l.va = pb.vec3(4.3278e9, 9.3046e9, 6.6121e9);
        this.$l.xyz = pb.mul(
          this.val,
          pb.sqrt(pb.mul(Math.PI * 2, this.va)),
          pb.cos(pb.add(pb.mul(this.pos, this.phase), this.shift)),
          pb.exp(pb.neg(pb.mul(this.phase, this.phase, this.va)))
        );
        this.xyz.x = pb.add(
          this.xyz.x,
          pb.mul(
            9.747e-14,
            Math.sqrt(Math.PI * 2 * 4.5282e9),
            pb.cos(pb.add(pb.mul(this.phase, 2.2399e6), this.shift.x)),
            pb.exp(pb.mul(-4.5282e9, this.phase, this.phase))
          )
        );
        this.xyz = pb.div(this.xyz, 1.0685e-7);
        this.$return(
          pb.mul(
            pb.mat3(
              3.2404542,
              -0.969266,
              0.0556434,
              -1.5371385,
              1.8760108,
              -0.2040259,
              -0.4985314,
              0.041556,
              1.0572252
            ),
            this.xyz
          )
        );
      });
      return pb.getGlobalScope()[funcName](OPD, shift) as PBShaderExp;
    }
    schlickToF0(scope: PBInsideFunctionScope, f: PBShaderExp, f90: PBShaderExp, VdotH: PBShaderExp) {
      const pb = scope.$builder;
      const funcName = 'Z_schlickToF0';
      pb.func(funcName, [pb.vec3('f'), pb.vec3('f90'), pb.float('VdotH')], function () {
        this.$l.x = pb.clamp(pb.sub(1, this.VdotH), 0, 1);
        this.$l.x2 = pb.mul(this.x, this.x);
        this.$l.x5 = pb.clamp(pb.mul(this.x, this.x2, this.x2), 0, 0.9999);
        this.$return(pb.div(pb.sub(this.f, pb.mul(this.f90, this.x5)), pb.sub(1, this.x5)));
      });
      return pb.getGlobalScope()[funcName](f, f90, VdotH) as PBShaderExp;
    }
    evalIridescence(
      scope: PBInsideFunctionScope,
      outsideIOR: PBShaderExp | number,
      eta2: PBShaderExp,
      cosTheta1: PBShaderExp,
      thinFilmThickness: PBShaderExp,
      baseF0: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_evalIridescence';
      pb.func(
        funcName,
        [
          pb.float('outsideIOR'),
          pb.float('eta2'),
          pb.float('cosTheta1'),
          pb.float('thinFilmThickness'),
          pb.vec3('baseF0')
        ],
        function () {
          this.$l.iridescenceIor = pb.mix(
            this.outsideIOR,
            this.eta2,
            pb.smoothStep(0, 0.03, this.thinFilmThickness)
          );
          this.$l.t = pb.div(this.outsideIOR, this.iridescenceIor);
          this.$l.sinTheta2Sq = pb.mul(this.t, this.t, pb.sub(1, pb.mul(this.cosTheta1, this.cosTheta1)));
          this.$l.cosTheta2Sq = pb.sub(1, this.sinTheta2Sq);
          this.$if(pb.lessThan(this.cosTheta2Sq, 0), function () {
            this.$return(pb.vec3(1));
          });
          this.$l.cosTheta2 = pb.sqrt(this.cosTheta2Sq);

          this.$l.R0 = that.iorToFresnel0(this, this.iridescenceIor, this.outsideIOR);
          this.$l.R12 = that.fresnelSchlick(this, this.cosTheta1, pb.vec3(this.R0), pb.vec3(1)).x;
          this.$l.R21 = this.R12;
          this.$l.T121 = pb.sub(1, this.R12);
          this.$l.phi12 = pb.float(0);
          this.$if(pb.lessThan(this.iridescenceIor, this.outsideIOR), function () {
            this.phi12 = Math.PI;
          });
          this.$l.phi21 = pb.sub(Math.PI, this.phi12);

          this.$l.baseIOR = that.fresnel0ToIor(this, pb.clamp(this.baseF0, pb.vec3(0), pb.vec3(0.9999)));
          this.$l.R1 = that.iorToFresnel0v(this, this.baseIOR, this.iridescenceIor);
          this.$l.R23 = that.fresnelSchlick(this, this.cosTheta2, this.R1, pb.vec3(1));
          this.$l.phi23 = pb.vec3(0);
          this.$if(pb.lessThan(this.baseIOR.x, this.iridescenceIor), function () {
            this.phi23.x = Math.PI;
          });
          this.$if(pb.lessThan(this.baseIOR.y, this.iridescenceIor), function () {
            this.phi23.y = Math.PI;
          });
          this.$if(pb.lessThan(this.baseIOR.z, this.iridescenceIor), function () {
            this.phi23.z = Math.PI;
          });

          this.$l.OPD = pb.mul(this.iridescenceIor, this.thinFilmThickness, this.cosTheta2, 2);
          this.$l.phi = pb.add(pb.vec3(this.phi21), this.phi23);

          this.$l.R123 = pb.clamp(pb.mul(this.R12, this.R23), pb.vec3(1e-5), pb.vec3(0.9999));
          this.$l.r123 = pb.sqrt(this.R123);
          this.$l.Rs = pb.div(pb.mul(this.T121, this.T121, this.R23), pb.sub(pb.vec3(1), this.R123));

          this.$l.C0 = pb.add(pb.vec3(this.R12), this.Rs);
          this.$l.I = this.C0;

          this.$l.Cm = pb.sub(this.Rs, pb.vec3(this.T121));
          this.$for(pb.int('m'), 1, 3, function () {
            this.Cm = pb.mul(this.Cm, this.r123);
            this.$l.Sm = pb.mul(
              that.evalSensitivity(
                this,
                pb.mul(this.OPD, pb.float(this.m)),
                pb.mul(this.phi, pb.float(this.m))
              ),
              2
            );
            this.I = pb.add(this.I, pb.mul(this.Cm, this.Sm));
          });
          this.$return(pb.max(this.I, pb.vec3(0)));
        }
      );
      return pb
        .getGlobalScope()
        [funcName](outsideIOR, eta2, cosTheta1, thinFilmThickness, baseF0) as PBShaderExp;
    }
    indirectLighting(
      scope: PBInsideFunctionScope,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      commonData: PBShaderExp,
      outColor: PBShaderExp,
      outRoughness?: PBShaderExp,
      outDiffuseColor?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const ctx = that.drawContext;
      const funcName = 'Z_PBRIndirectLighting';
      pb.func(
        funcName,
        [
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          that.getCommonDatasStruct(scope)('data'),
          pb.vec3('outColor').inout(),
          ...(outRoughness ? [pb.vec4('outRoughness').out()] : []),
          ...(outDiffuseColor ? [pb.vec3('outDiffuseColor').inout()] : [])
        ],
        function () {
          // What is behind the surface shows through it in place of the light it scatters back
          const mixSceneBehind = function (this: PBInsideFunctionScope) {
            this.$l.iblTransmission = that.getIBLVolumnRefraction(
              this,
              this.ggxLutSample.rg,
              this.normal,
              this.viewVec,
              that.keepsSightRoughness() ? this.data.sightRoughness : this.data.roughness,
              this.data.diffuse.rgb,
              this.data.f0.rgb,
              this.data.f90,
              this.$inputs.worldPos,
              this.data.f0.a,
              this.data.thicknessFactor,
              this.data.attenuationColor,
              this.data.attenuationDistance
            );
            this.iblDiffuse = pb.mix(this.iblDiffuse, this.iblTransmission, this.data.transmissionFactor);
          };
          // The layers on top dim what comes out of the surface, needs sheenAlbedoScaling
          const dimByTopLayers = function (this: PBInsideFunctionScope) {
            if (that.clearcoat) {
              this.$if(pb.greaterThan(this.data.ccFactor.x, 0), function () {
                this.iblDiffuse = pb.mul(
                  this.iblDiffuse,
                  pb.clamp(pb.sub(1, pb.mul(this.data.ccFresnel, this.data.ccFactor.x)), 0, 1)
                );
              });
            }
            if (that.sheen) {
              this.iblDiffuse = pb.mul(this.iblDiffuse, this.sheenAlbedoScaling);
            }
          };
          const showsSceneBehind = that.showsSceneBehind(ctx);
          if (
            !ctx.drawEnvLight ||
            (!ctx.env!.light.envLight.hasRadiance() && !ctx.env!.light.envLight.hasIrradiance())
          ) {
            if (showsSceneBehind) {
              // No environment light, but the scene behind the surface is still seen through it
              this.$l.NoV = pb.clamp(pb.dot(this.normal, this.viewVec), 0.0001, 1);
              this.$l.ggxLutSample = pb.clamp(
                pb.textureSampleLevel(
                  this.zGGXLut,
                  pb.clamp(pb.vec2(this.NoV, this.data.roughness), pb.vec2(0), pb.vec2(1)),
                  0
                ),
                pb.vec4(0),
                pb.vec4(1)
              );
              if (that.sheen) {
                this.$l.sheenAlbedoScaling = that.getSheenAlbedoScaling(
                  this,
                  this.NoV,
                  this.data.sheenColor,
                  this.data.sheenRoughness
                );
              }
              this.$l.iblDiffuse = pb.vec3(0);
              mixSceneBehind.call(this);
              dimByTopLayers.call(this);
              this.outColor = pb.add(this.outColor, this.iblDiffuse);
              if (outDiffuseColor) {
                this.outDiffuseColor = pb.add(this.outDiffuseColor, this.iblDiffuse);
              }
            }
            return;
          }
          const envLightStrength = ShaderHelper.getEnvLightStrength(this);
          const envLightSpecularStrength = ShaderHelper.getEnvLightSpecularStrength(this);
          // Also leaves NoV, occlusion, diffuseOcclusion, specularOcclusion and
          // skySpecularOcclusion in variables
          const { probes, subsurfaceColor } = that.prepareIndirectLighting(
            this,
            this.normal,
            this.viewVec,
            this.data.roughness,
            this.data.diffuse.rgb
          );
          if (that.sheen) {
            this.$l.sheenLutSample = pb.clamp(
              pb.textureSampleLevel(
                this.zSheenLut,
                pb.clamp(pb.vec2(this.NoV, this.data.sheenRoughness), pb.vec2(0), pb.vec2(1)),
                0
              ),
              pb.vec4(0),
              pb.vec4(1)
            );
            this.$l.sheenAlbedoScaling = pb.sub(
              1,
              pb.mul(
                pb.max(pb.max(this.data.sheenColor.r, this.data.sheenColor.g), this.data.sheenColor.b),
                this.sheenLutSample.r
              )
            );
          }
          this.$l.ggxLutSample = pb.clamp(
            pb.textureSampleLevel(
              this.zGGXLut,
              pb.clamp(pb.vec2(this.NoV, this.data.roughness), pb.vec2(0), pb.vec2(1)),
              0
            ),
            pb.vec4(0),
            pb.vec4(1)
          );
          this.$l.f_ab = this.ggxLutSample.rg;
          this.$l.Fr = pb.sub(
            pb.max(pb.vec3(pb.sub(1, this.data.roughness)), this.data.f0.rgb),
            this.data.f0.rgb
          );
          if (that.iridescence) {
            this.$l.k_S = pb.mix(
              pb.add(this.data.f0.rgb, pb.mul(this.Fr, pb.pow(pb.sub(1, this.NoV), 5))),
              this.data.iridescenceFresnel,
              this.data.iridescenceFactor.x
            );
          } else {
            this.$l.k_S = pb.add(this.data.f0.rgb, pb.mul(this.Fr, pb.pow(pb.sub(1, this.NoV), 5)));
          }
          if (outRoughness || ctx.env!.light.envLight.hasRadiance()) {
            this.$l.FssEss = pb.add(pb.mul(this.k_S, this.f_ab.x), pb.vec3(this.f_ab.y));
            // The split-sum BRDF term with its occlusion and layering, but without the
            // environment strength: SSR weights reflected radiance by this, and the
            // environment strength scales the environment, not radiance read off the screen
            this.$l.specularBRDF = pb.mul(this.FssEss, this.data.specularWeight, this.specularOcclusion);
            if (that.clearcoat) {
              this.$if(pb.greaterThan(this.data.ccFactor.x, 0), function () {
                this.specularBRDF = pb.mul(
                  this.specularBRDF,
                  pb.clamp(pb.sub(1, pb.mul(this.data.ccFresnel, this.data.ccFactor.x)), 0, 1)
                );
              });
            }
            if (that.sheen) {
              this.specularBRDF = pb.mul(this.specularBRDF, this.sheenAlbedoScaling);
            }
            this.$l.specularFactor = pb.mul(this.specularBRDF, envLightStrength);
            if (outRoughness) {
              this.outRoughness = pb.vec4(this.specularBRDF, this.data.roughness);
            }
            // Skip specular IBL exactly where SSR resolves it from the BRDF term this
            // writes, see MeshMaterial.receivesSSR; adding it here too would count it
            // twice. That also needs the term to be written at all: a caller passing
            // no `outRoughness` stores none, so its surface keeps the reflection.
            const ssrResolvesSpecular = !!outRoughness && that.receivesSSR(ctx, that.pass);
            if (ssrResolvesSpecular && probes) {
              // The environment SSR falls back to where its rays miss is darkened alike
              that.setSSRSpecularOcclusion(this, this.skySpecularOcclusion);
            }
            if (!ssrResolvesSpecular && ctx.env!.light.envLight.hasRadiance()) {
              this.$l.radiance = ctx.env!.light.envLight.getRadiance(
                this,
                pb.reflect(pb.neg(this.viewVec), this.normal),
                this.data.roughness
              );
              this.outColor = pb.add(
                this.outColor,
                pb.mul(
                  this.radiance,
                  this.specularFactor,
                  envLightSpecularStrength,
                  this.skySpecularOcclusion
                )
              );
            }
          }
          if (ctx.env!.light.envLight.hasIrradiance()) {
            this.$l.irradiance = ctx.env!.light.envLight.getIrradiance(
              this,
              this.normal,
              ctx,
              probes?.irradiance
            );
            if (that.iridescence) {
              this.$l.iridescenceF0Max = pb.vec3(
                pb.max(
                  pb.max(this.data.iridescenceF0.r, this.data.iridescenceF0.g),
                  this.data.iridescenceF0.b
                )
              );
              this.$l.mixedF0 = pb.mix(
                this.data.f0.rgb,
                this.iridescenceF0Max,
                this.data.iridescenceFactor.x
              );
              this.Fr = pb.sub(pb.max(pb.vec3(pb.sub(1, this.data.roughness)), this.mixedF0), this.mixedF0);
              this.k_S = pb.add(this.mixedF0, pb.mul(this.Fr, pb.pow(pb.sub(1, this.NoV), 5)));
            } else {
              this.$l.mixedF0 = this.data.f0.rgb;
            }
            this.$l.FssEss = pb.add(
              pb.mul(this.k_S, this.f_ab.x, this.data.specularWeight),
              pb.vec3(this.f_ab.y)
            );
            this.$l.Ems = pb.sub(1, pb.add(this.f_ab.x, this.f_ab.y));
            this.$l.F_avg = pb.mul(
              pb.add(this.mixedF0, pb.div(pb.sub(pb.vec3(1), this.mixedF0), 21)),
              this.data.specularWeight
            );
            this.$l.FmsEms = pb.div(
              pb.mul(this.FssEss, this.F_avg, this.Ems),
              pb.sub(pb.vec3(1), pb.mul(this.F_avg, this.Ems))
            );
            this.$l.k_D = pb.mul(this.data.diffuse.rgb, pb.add(pb.sub(pb.vec3(1), this.FssEss), this.FmsEms));
            this.$l.iblDiffuse = pb.mul(
              pb.add(this.FmsEms, this.k_D),
              this.irradiance,
              this.diffuseOcclusion
            );
            if (subsurfaceColor) {
              // The sky light reaching the back of the surface comes through it, so the
              // sky is sampled at -N
              this.$l.backIrradiance = ctx.env!.light.envLight.getIrradiance(
                this,
                pb.neg(this.normal),
                ctx,
                probes?.backIrradiance
              );
              this.iblDiffuse = pb.add(
                this.iblDiffuse,
                pb.mul(subsurfaceColor, this.backIrradiance, this.diffuseOcclusion, 1 / Math.PI)
              );
            }
          } else if (showsSceneBehind) {
            this.$l.iblDiffuse = pb.vec3(0);
          }
          if (ctx.env!.light.envLight.hasIrradiance() || showsSceneBehind) {
            if (showsSceneBehind) {
              mixSceneBehind.call(this);
            }
            dimByTopLayers.call(this);
            this.outColor = pb.add(this.outColor, this.iblDiffuse);
            if (outDiffuseColor) {
              this.outDiffuseColor = pb.add(this.outDiffuseColor, this.iblDiffuse);
            }
          }
          if (
            that.sheen &&
            (ctx.env!.light.envLight.hasSheenRadiance() || ctx.env!.light.envLight.hasIrradiance())
          ) {
            this.$l.sheenBRDF = this.sheenLutSample.b;
            if (ctx.env!.light.envLight.hasSheenRadiance()) {
              this.$l.sheenRadiance = ctx.env!.light.envLight.getSheenRadiance(
                this,
                pb.reflect(pb.neg(this.viewVec), this.normal),
                this.data.sheenRoughness
              );
              this.outColor = pb.add(
                this.outColor,
                pb.mul(
                  this.data.sheenColor,
                  this.sheenRadiance,
                  this.sheenBRDF,
                  this.occlusion,
                  this.skySpecularOcclusion
                )
              );
            } else {
              this.outColor = pb.add(
                this.outColor,
                pb.mul(this.data.sheenColor, this.irradiance.rgb, this.sheenBRDF, this.diffuseOcclusion)
              );
            }
          }
          if (that.clearcoat && ctx.env!.light.envLight.hasRadiance()) {
            this.$l.NoV = pb.clamp(pb.dot(this.data.ccNormal, this.viewVec), 0.0001, 1);
            this.$l.ggxLutSample = pb.clamp(
              pb.textureSampleLevel(
                this.zGGXLut,
                pb.clamp(pb.vec2(this.NoV, this.data.ccFactor.y), pb.vec2(0), pb.vec2(1)),
                0
              ),
              pb.vec4(0),
              pb.vec4(1)
            );
            this.$l.f_ab = this.ggxLutSample.rg;
            this.$l.Fr = pb.sub(
              pb.max(
                pb.vec3(pb.sub(1, this.data.ccFactor.y)),
                pb.vec3(pb.pow(pb.div(pb.sub(this.data.f0.a, 1), pb.add(this.data.f0.a, 1)), 2))
              ),
              pb.vec3(pb.pow(pb.div(pb.sub(this.data.f0.a, 1), pb.add(this.data.f0.a, 1)), 2))
            );
            this.$l.ccF0 = pb.vec3(pb.pow(pb.div(pb.sub(this.data.f0.a, 1), pb.add(this.data.f0.a, 1)), 2));
            this.$l.k_S = pb.add(this.ccF0, pb.mul(this.Fr, pb.pow(pb.sub(1, this.NoV), 5)));
            this.$l.radiance = ctx.env!.light.envLight.getRadiance(
              this,
              pb.reflect(pb.neg(this.viewVec), this.data.ccNormal),
              this.data.ccFactor.y
            );
            this.$l.FssEss = pb.add(pb.mul(this.k_S, this.f_ab.x), pb.vec3(this.f_ab.y));
            this.$l.ccSpecular = pb.mul(
              this.radiance,
              this.FssEss,
              this.occlusion,
              envLightSpecularStrength,
              this.skySpecularOcclusion
            );
            this.outColor = pb.add(this.outColor, pb.mul(this.ccSpecular, this.data.ccFactor.x));
          }
        }
      );
      if (outRoughness && outDiffuseColor) {
        scope.$g[funcName](normal, viewVec, commonData, outColor, outRoughness, outDiffuseColor);
      } else if (outRoughness) {
        scope.$g[funcName](normal, viewVec, commonData, outColor, outRoughness);
      } else if (outDiffuseColor) {
        scope.$g[funcName](normal, viewVec, commonData, outColor, outDiffuseColor);
      } else {
        scope.$g[funcName](normal, viewVec, commonData, outColor);
      }
    }
  } as unknown as T & { new (...args: any[]): IMixinPBRCommon };
  FEATURE_SHEEN = cls.defineFeature();
  FEATURE_CLEARCOAT = cls.defineFeature();
  FEATURE_TRANSMISSION = cls.defineFeature();
  FEATURE_IRIDESCENCE = cls.defineFeature();
  FEATURE_FOLIAGE_TRANSMISSION = cls.defineFeature();
  return cls;
}
