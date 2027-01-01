import type { BindGroup, PBFunctionScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import type { Immutable, Nullable } from '@zephyr3d/base';
import { Vector3, Vector4 } from '@zephyr3d/base';
import type { MeshMaterial } from '../../meshmaterial';
import { applyMaterialMixins } from '../../meshmaterial';
import type { DrawContext } from '../../../render';
import type { IMixinLight } from '../lit';
import { mixinLight } from '../lit';
import type { TextureMixinInstanceTypes } from '../texture';
import { mixinTextureProps } from '../texture';
import type { IMixinPBRSurface } from '../pbr/surface';
import { mixinPBRSurface } from '../pbr/surface';
import { ShaderHelper } from '../../shader/helper';
import { LIGHT_TYPE_POINT, MaterialVaryingFlags, RENDER_PASS_TYPE_LIGHT } from '../../../values';
import { defineLTCRectLightFunctions } from '../../../shaders/ltc_rect';
import {
  openPBRCoatConstants,
  openPBRCoatDarkening,
  openPBRCoatTransmittance,
  openPBRDielectricF90,
  openPBREnergyCompensation,
  openPBRFresnelDielectric,
  openPBRFresnelMetal,
  openPBRFuzzLobe,
  openPBRFuzzMatrix,
  openPBRFuzzMeanAlbedo,
  openPBRFuzzShape,
  openPBRMetalEdge,
  openPBRModulateIor,
  openPBRRoughDiffuse,
  openPBRRoughDiffuseSetup
} from '../../../shaders/openpbr_bsdf';

/** Smallest roughness the highlight of a light is drawn with: a sharper one would not be seen */
const MIN_LIGHT_ROUGHNESS = 0.045;
/** Largest share of the light a coat is taken to send back to the base, so that a white base stays white */
const MAX_INTERNAL_REFLECTION = 0.999;
/** Smallest roughness fuzz is drawn with: a smoother one would not be seen but at the very outline */
const MIN_FUZZ_ROUGHNESS = 0.01;

/**
 * Interface for OpenPBR lighting model mixin
 *
 * @public
 */
export type IMixinOpenPBR = {
  /** Scale of the base colour, from 0 to 1 */
  baseWeight: number;
  /** 0 for a dielectric such as plastic, wood or stone, 1 for a metal */
  baseMetalness: number;
  /** Roughness of the diffuse reflection: 0 for paper, 1 for clay, plaster or dust */
  baseDiffuseRoughness: number;
  /** Strength of the highlight, 0 for none */
  specularWeight: number;
  /** Colour of the edge of a metal, tint of the highlight of a dielectric */
  specularColor: Vector3;
  /** Roughness of the highlight, 0 for a mirror */
  specularRoughness: number;
  /** Index of refraction, which sets how much a dielectric reflects. Not used by metals. */
  specularIor: number;
  /** How much of the surface a coat of clear varnish covers, 0 for no coat */
  coatWeight: number;
  /** Colour the coat gives to what lies below it, which deepens towards the edges */
  coatColor: Vector3;
  /** Roughness of the coat, which blurs the highlight of the surface below it too */
  coatRoughness: number;
  /** Index of refraction of the coat, from 1 to 3 */
  coatIor: number;
  /** How much the coat darkens and saturates the surface below it: 1 as in reality, 0 not at all */
  coatDarkening: number;
  /** Strength of the normal map of the coat */
  coatNormalScale: number;
  /** How much of the surface is covered with fuzz, such as velvet or dust, 0 for none */
  fuzzWeight: number;
  /** Colour of the fuzz. What lies below it keeps its own. */
  fuzzColor: Vector3;
  /** 0 for fine fibres that only light up the outline, 1 for dust that covers everything evenly */
  fuzzRoughness: number;
  PBRLight(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    albedo: PBShaderExp,
    TBN: PBShaderExp,
    outRoughness?: PBShaderExp,
    outNormal?: PBShaderExp
  ): PBShaderExp;
  calculateCaptureColor(scope: PBInsideFunctionScope, albedo: PBShaderExp): PBShaderExp;
  captureSurface(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    albedo: PBShaderExp,
    TBN: PBShaderExp
  ): void;
} & TextureMixinInstanceTypes<['metalnessRoughness', 'specularColor', 'coat', 'coatNormal', 'fuzz']> &
  IMixinPBRSurface &
  IMixinLight;

/**
 * Lighting model of the OpenPBR Surface specification: a metal and a dielectric base mixed by the
 * metalness, the dielectric one a glossy coating over a diffuse body, a clear or coloured coat over
 * both, and fuzz on top of everything.
 *
 * Whatever part of the light a lobe reflects is taken from the one below it. Both come from the
 * same albedo, calculated once for each pixel, so a white surface in a white environment can not
 * be told from it at any roughness.
 *
 * @param BaseCls - Class to mix in
 * @returns Mixed class
 *
 * @public
 */
export function mixinOpenPBR<T extends typeof MeshMaterial>(BaseCls: T) {
  if ((BaseCls as any).openPBRMixed) {
    return BaseCls as T & { new (...args: any[]): IMixinOpenPBR };
  }
  const S = applyMaterialMixins(
    BaseCls,
    mixinPBRSurface,
    mixinLight,
    mixinTextureProps('metalnessRoughness'),
    mixinTextureProps('specularColor'),
    mixinTextureProps('coat'),
    mixinTextureProps('coatNormal'),
    mixinTextureProps('fuzz')
  );
  let FEATURE_DIFFUSE_ROUGHNESS = 0;
  let FEATURE_COAT = 0;
  let FEATURE_COAT_COLOR = 0;
  let FEATURE_FUZZ = 0;

  const BASE_METALNESS_UNIFORM = S.defineInstanceUniform('baseMetalness', 'float', 'BaseMetalness');
  const SPECULAR_ROUGHNESS_UNIFORM = S.defineInstanceUniform(
    'specularRoughness',
    'float',
    'SpecularRoughness'
  );

  const cls = class extends S {
    static readonly openPBRMixed = true;
    private _baseMetalness: number;
    private _specularRoughness: number;
    private readonly _specularColor: Vector3;
    /** Base weight, diffuse roughness, specular weight and index of refraction */
    private readonly _baseParams: Vector4;
    private _coatWeight: number;
    private readonly _coatColor: Vector3;
    private _coatRoughness: number;
    private _coatIor: number;
    private _coatDarkening: number;
    private _coatNormalScale: number;
    /** Weight, roughness, index of refraction and darkening of the coat */
    private readonly _coatParams: Vector4;
    /** See openPBRCoatConstants */
    private readonly _coatConstants: Vector4;
    /** Binary logarithm of the transmittance of the coat at normal incidence */
    private readonly _coatLogTransmittance: Vector3;
    private _fuzzWeight: number;
    private readonly _fuzzColor: Vector3;
    private _fuzzRoughness: number;
    /** Colour and roughness of the fuzz */
    private readonly _fuzzParams: Vector4;
    constructor() {
      super();
      this.albedoColor = new Vector4(0.8, 0.8, 0.8, 1);
      this._baseMetalness = 0;
      this._specularRoughness = 0.3;
      this._specularColor = new Vector3(1, 1, 1);
      this._baseParams = new Vector4(1, 0, 1, 1.5);
      this._coatWeight = 0;
      this._coatColor = new Vector3(1, 1, 1);
      this._coatRoughness = 0;
      this._coatIor = 1.6;
      this._coatDarkening = 1;
      this._coatNormalScale = 1;
      this._coatParams = new Vector4();
      this._coatConstants = new Vector4();
      this._coatLogTransmittance = new Vector3();
      this._fuzzWeight = 0;
      this._fuzzColor = new Vector3(1, 1, 1);
      this._fuzzRoughness = 0.5;
      this._fuzzParams = new Vector4();
      this.useFeature(FEATURE_DIFFUSE_ROUGHNESS, false);
      this.useFeature(FEATURE_COAT, false);
      this.useFeature(FEATURE_COAT_COLOR, false);
      this.useFeature(FEATURE_FUZZ, false);
    }
    copyFrom(other: this) {
      super.copyFrom(other);
      this.baseWeight = other.baseWeight;
      this.baseMetalness = other.baseMetalness;
      this.baseDiffuseRoughness = other.baseDiffuseRoughness;
      this.specularWeight = other.specularWeight;
      this.specularColor = other.specularColor;
      this.specularRoughness = other.specularRoughness;
      this.specularIor = other.specularIor;
      this.coatWeight = other.coatWeight;
      this.coatColor = other.coatColor;
      this.coatRoughness = other.coatRoughness;
      this.coatIor = other.coatIor;
      this.coatDarkening = other.coatDarkening;
      this.coatNormalScale = other.coatNormalScale;
      this.fuzzWeight = other.fuzzWeight;
      this.fuzzColor = other.fuzzColor;
      this.fuzzRoughness = other.fuzzRoughness;
    }
    get baseWeight() {
      return this._baseParams.x;
    }
    set baseWeight(val: number) {
      if (val !== this._baseParams.x) {
        this._baseParams.x = val;
        this.uniformChanged();
      }
    }
    get baseMetalness() {
      return this._baseMetalness;
    }
    set baseMetalness(val: number) {
      if (val !== this._baseMetalness) {
        this._baseMetalness = val;
        this.uniformChanged();
      }
    }
    get baseDiffuseRoughness() {
      return this._baseParams.y;
    }
    set baseDiffuseRoughness(val: number) {
      if (val !== this._baseParams.y) {
        this._baseParams.y = val;
        this.useFeature(FEATURE_DIFFUSE_ROUGHNESS, val > 0);
        this.uniformChanged();
      }
    }
    get specularWeight() {
      return this._baseParams.z;
    }
    set specularWeight(val: number) {
      if (val !== this._baseParams.z) {
        this._baseParams.z = val;
        this.uniformChanged();
      }
    }
    get specularColor(): Immutable<Vector3> {
      return this._specularColor;
    }
    set specularColor(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._specularColor)) {
        this._specularColor.set(val);
        this.uniformChanged();
      }
    }
    get specularRoughness() {
      return this._specularRoughness;
    }
    set specularRoughness(val: number) {
      if (val !== this._specularRoughness) {
        this._specularRoughness = val;
        this.uniformChanged();
      }
    }
    get specularIor() {
      return this._baseParams.w;
    }
    set specularIor(val: number) {
      if (val !== this._baseParams.w) {
        this._baseParams.w = val;
        this.uniformChanged();
      }
    }
    get coatWeight() {
      return this._coatWeight;
    }
    set coatWeight(val: number) {
      if (val !== this._coatWeight) {
        this._coatWeight = val;
        this.useFeature(FEATURE_COAT, val > 0);
        this.uniformChanged();
      }
    }
    get coatColor(): Immutable<Vector3> {
      return this._coatColor;
    }
    set coatColor(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._coatColor)) {
        this._coatColor.set(val);
        this.useFeature(FEATURE_COAT_COLOR, val.x !== 1 || val.y !== 1 || val.z !== 1);
        this.uniformChanged();
      }
    }
    get coatRoughness() {
      return this._coatRoughness;
    }
    set coatRoughness(val: number) {
      if (val !== this._coatRoughness) {
        this._coatRoughness = val;
        this.uniformChanged();
      }
    }
    get coatIor() {
      return this._coatIor;
    }
    set coatIor(val: number) {
      if (val !== this._coatIor) {
        this._coatIor = val;
        this.uniformChanged();
      }
    }
    get coatDarkening() {
      return this._coatDarkening;
    }
    set coatDarkening(val: number) {
      if (val !== this._coatDarkening) {
        this._coatDarkening = val;
        this.uniformChanged();
      }
    }
    get coatNormalScale() {
      return this._coatNormalScale;
    }
    set coatNormalScale(val: number) {
      if (val !== this._coatNormalScale) {
        this._coatNormalScale = val;
        this.uniformChanged();
      }
    }
    get fuzzWeight() {
      return this._fuzzWeight;
    }
    set fuzzWeight(val: number) {
      if (val !== this._fuzzWeight) {
        this._fuzzWeight = val;
        this.useFeature(FEATURE_FUZZ, val > 0);
        this.uniformChanged();
      }
    }
    get fuzzColor(): Immutable<Vector3> {
      return this._fuzzColor;
    }
    set fuzzColor(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._fuzzColor)) {
        this._fuzzColor.set(val);
        this.uniformChanged();
      }
    }
    get fuzzRoughness() {
      return this._fuzzRoughness;
    }
    set fuzzRoughness(val: number) {
      if (val !== this._fuzzRoughness) {
        this._fuzzRoughness = val;
        this.uniformChanged();
      }
    }
    getTangentTexCoord(scope: PBInsideFunctionScope) {
      return (super.getTangentTexCoord(scope) ??
        (this.hasCoatNormalTexture() ? this.getCoatNormalTexCoord(scope) : null)) as Nullable<PBShaderExp>;
    }
    /** The textures of a layer that is not there take no texture unit */
    isMaterialTextureEnabled(name: string) {
      return (
        ((name !== 'coat' && name !== 'coatNormal') || this.featureUsed<boolean>(FEATURE_COAT)) &&
        (name !== 'fuzz' || this.featureUsed<boolean>(FEATURE_FUZZ)) &&
        super.isMaterialTextureEnabled(name)
      );
    }
    /** The albedo of the highlight weights the light of every light and what lies below it */
    usesGGXLUT(ctx: DrawContext) {
      return ctx.renderPass?.type === RENDER_PASS_TYPE_LIGHT;
    }
    vertexShader(scope: PBFunctionScope) {
      super.vertexShader(scope);
      if (this.needFragmentColor() && this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING) {
        scope.$outputs.zBaseMetalness = this.getInstancedUniform(scope, BASE_METALNESS_UNIFORM);
        scope.$outputs.zSpecularRoughness = this.getInstancedUniform(scope, SPECULAR_ROUGHNESS_UNIFORM);
      }
    }
    fragmentShader(scope: PBFunctionScope) {
      super.fragmentShader(scope);
      if (this.needFragmentColor()) {
        const pb = scope.$builder;
        if (!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING)) {
          scope.zBaseMetalness = pb.float().uniform(2);
          scope.zSpecularRoughness = pb.float().uniform(2);
        }
        scope.zBaseParams = pb.vec4().uniform(2);
        scope.zSpecularColor = pb.vec3().uniform(2);
        if (this.featureUsed<boolean>(FEATURE_COAT)) {
          scope.zCoatParams = pb.vec4().uniform(2);
          scope.zCoatConstants = pb.vec4().uniform(2);
          if (this.featureUsed<boolean>(FEATURE_COAT_COLOR)) {
            scope.zCoatLogTransmittance = pb.vec3().uniform(2);
          }
          if (this.hasCoatNormalTexture()) {
            scope.zCoatNormalScale = pb.float().uniform(2);
          }
        }
        if (this.featureUsed<boolean>(FEATURE_FUZZ)) {
          scope.zFuzzParams = pb.vec4().uniform(2);
          scope.zFuzzWeight = pb.float().uniform(2);
        }
      }
    }
    applyUniformValues(bindGroup: BindGroup, ctx: DrawContext, pass: number) {
      super.applyUniformValues(bindGroup, ctx, pass);
      if (this.needFragmentColor(ctx)) {
        if (!(ctx.materialFlags & MaterialVaryingFlags.INSTANCING)) {
          bindGroup.setValue('zBaseMetalness', this._baseMetalness);
          bindGroup.setValue('zSpecularRoughness', this._specularRoughness);
        }
        bindGroup.setValue('zBaseParams', this._baseParams);
        bindGroup.setValue('zSpecularColor', this._specularColor);
        if (this.featureUsed<boolean>(FEATURE_COAT)) {
          const ior = Math.min(Math.max(this._coatIor, 1), 3);
          this._coatParams.setXYZW(this._coatWeight, this._coatRoughness, ior, this._coatDarkening);
          bindGroup.setValue('zCoatParams', this._coatParams);
          this._coatConstants.setXYZW(...openPBRCoatConstants(ior));
          bindGroup.setValue('zCoatConstants', this._coatConstants);
          if (this.featureUsed<boolean>(FEATURE_COAT_COLOR)) {
            // The colour is what passes on the way in and out again
            const log = (c: number) => 0.5 * Math.log2(Math.min(Math.max(c, 1e-4), 1));
            this._coatLogTransmittance.setXYZ(
              log(this._coatColor.x),
              log(this._coatColor.y),
              log(this._coatColor.z)
            );
            bindGroup.setValue('zCoatLogTransmittance', this._coatLogTransmittance);
          }
          if (this.hasCoatNormalTexture()) {
            bindGroup.setValue('zCoatNormalScale', this._coatNormalScale);
          }
        }
        if (this.featureUsed<boolean>(FEATURE_FUZZ)) {
          this._fuzzParams.setXYZW(
            this._fuzzColor.x,
            this._fuzzColor.y,
            this._fuzzColor.z,
            this._fuzzRoughness
          );
          bindGroup.setValue('zFuzzParams', this._fuzzParams);
          bindGroup.setValue('zFuzzWeight', Math.min(this._fuzzWeight, 1));
        }
      }
    }
    /**
     * How much of the surface the coat covers and its roughness, each times its channel of the
     * texture. Leaves them in scope.coat.
     *
     * @returns vec2, or null without a coat
     */
    calculateCoat(scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
      if (!this.featureUsed<boolean>(FEATURE_COAT)) {
        return null;
      }
      const pb = scope.$builder;
      scope.$l.coat = scope.zCoatParams.xy;
      if (this.hasCoatTexture()) {
        scope.coat = pb.mul(scope.coat, this.sampleCoatTexture(scope).xy);
      }
      scope.coat = pb.clamp(scope.coat, pb.vec2(0), pb.vec2(1));
      return scope.coat as PBShaderExp;
    }
    /**
     * Metalness and roughness of the surface, each times its channel of the texture. Leaves the
     * roughness without the blur of the coat in scope.roughnessBelow.
     *
     * @param coat - What calculateCoat returned
     * @returns vec2
     */
    calculateMetalnessRoughness(scope: PBInsideFunctionScope, coat: Nullable<PBShaderExp>) {
      const pb = scope.$builder;
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      scope.$l.metalnessRoughness = instancing
        ? pb.vec2(scope.$inputs.zBaseMetalness, scope.$inputs.zSpecularRoughness)
        : pb.vec2(scope.zBaseMetalness, scope.zSpecularRoughness);
      if (this.hasMetalnessRoughnessTexture()) {
        scope.metalnessRoughness = pb.mul(
          scope.metalnessRoughness,
          this.sampleMetalnessRoughnessTexture(scope).zy
        );
      }
      scope.metalnessRoughness = pb.clamp(scope.metalnessRoughness, pb.vec2(0), pb.vec2(1));
      scope.$l.roughnessBelow = scope.metalnessRoughness.y;
      if (coat) {
        // Light crosses the coat on its way in and out, and is spread by it both times
        scope.$l.spread = pb.mul(scope.roughnessBelow, scope.roughnessBelow);
        scope.$l.coatSpread = pb.mul(coat.y, coat.y);
        scope.$l.blurred = pb.sqrt(
          pb.sqrt(
            pb.min(
              pb.add(pb.mul(scope.spread, scope.spread), pb.mul(scope.coatSpread, scope.coatSpread, 2)),
              1
            )
          )
        );
        scope.metalnessRoughness.y = pb.mix(scope.roughnessBelow, scope.blurred, coat.x);
      }
      return scope.metalnessRoughness as PBShaderExp;
    }
    /**
     * How much the coat darkens the surface below it
     *
     * @param coat - What calculateCoat returned
     * @param metalness - Metalness of the surface
     * @param roughness - Roughness of the surface, as if it had no coat
     * @param metalAlbedo - vec3: what the surface reflects at normal incidence if it is metal
     * @param dielectricAlbedo - vec3: the same if it is not
     * @param dielectricF0 - Share of the latter that is its highlight
     * @param coatFresnel - Fresnel term of the coat at the view
     * @returns vec3
     */
    calculateCoatDarkening(
      scope: PBInsideFunctionScope,
      coat: PBShaderExp,
      metalness: PBShaderExp,
      roughness: PBShaderExp,
      metalAlbedo: PBShaderExp,
      dielectricAlbedo: PBShaderExp,
      dielectricF0: PBShaderExp,
      coatFresnel: PBShaderExp
    ) {
      const pb = scope.$builder;
      // A smooth base sends the light back out the way it came in, which the coat mostly lets
      // through. From a rough one it leaves at all angles, many of which the coat reflects.
      scope.$l.spreading = pb.mix(pb.mix(pb.float(1), roughness, dielectricF0), roughness, metalness);
      scope.$l.internalReflection = pb.min(
        pb.mix(coatFresnel, scope.zCoatConstants.y, scope.spreading),
        MAX_INTERNAL_REFLECTION
      );
      return pb.mix(
        pb.vec3(1),
        openPBRCoatDarkening(
          scope,
          pb.mix(dielectricAlbedo, metalAlbedo, metalness),
          scope.internalReflection
        ),
        pb.mul(coat.x, scope.zCoatParams.w)
      ) as PBShaderExp;
    }
    /** Whether the light the surface emits has to pass anything */
    hasLayersOnTop() {
      return this.featureUsed<boolean>(FEATURE_COAT) || this.featureUsed<boolean>(FEATURE_FUZZ);
    }
    /** Whether the coat absorbs light */
    coatHasColor() {
      return this.featureUsed<boolean>(FEATURE_COAT) && this.featureUsed<boolean>(FEATURE_COAT_COLOR);
    }
    /**
     * Colour and roughness of the fuzz, each times its channels of the texture. Leaves them in
     * scope.fuzz.
     *
     * @returns vec4, or null without fuzz
     */
    calculateFuzz(scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
      if (!this.featureUsed<boolean>(FEATURE_FUZZ)) {
        return null;
      }
      const pb = scope.$builder;
      scope.$l.fuzz = scope.zFuzzParams;
      if (this.hasFuzzTexture()) {
        scope.fuzz = pb.mul(scope.fuzz, this.sampleFuzzTexture(scope));
      }
      scope.fuzz.w = pb.clamp(scope.fuzz.w, MIN_FUZZ_ROUGHNESS, 1);
      return scope.fuzz as PBShaderExp;
    }
    /** Whether the fuzz stands on a surface that is bent in another way than the base */
    fuzzHasNormal() {
      return (
        this.featureUsed<boolean>(FEATURE_FUZZ) &&
        this.featureUsed<boolean>(FEATURE_COAT) &&
        (this.hasNormalTexture() || this.hasCoatNormalTexture())
      );
    }
    /** What the lights have in common at a pixel */
    getSurfaceStruct(scope: PBInsideFunctionScope) {
      const pb = scope.$builder;
      return pb.defineStruct([
        pb.float('NoV'),
        pb.float('roughness'),
        // Scales of the two Fresnel terms, with everything that does not depend on the light
        pb.vec3('dielectricScale'),
        pb.float('dielectricIor'),
        pb.vec3('metalScale'),
        pb.vec3('metalF0'),
        pb.vec3('metalEdge'),
        // Share of the light that the highlight and the body send to the viewer from all around
        pb.vec3('specularAlbedo'),
        pb.vec3('diffuseAlbedo'),
        // Body under what the highlight leaves, scattering the light once
        pb.vec3('diffuse'),
        ...(this.featureUsed<boolean>(FEATURE_DIFFUSE_ROUGHNESS)
          ? [pb.vec3('diffuseMultiple'), pb.float('diffuseRoughness')]
          : []),
        ...(this.featureUsed<boolean>(FEATURE_COAT)
          ? [
              pb.vec3('coatNormal'),
              pb.float('coatNoV'),
              pb.float('coatRoughness'),
              pb.float('coatWeight'),
              // Scale of the Fresnel term and share of the light from all around, like above
              pb.float('coatScale'),
              pb.float('coatAlbedo')
            ]
          : []),
        ...(this.featureUsed<boolean>(FEATURE_FUZZ)
          ? [
              // Share of the light that the fuzz sends to the viewer from all around
              pb.vec3('fuzzAlbedo'),
              // See openPBRFuzzShape
              pb.vec2('fuzzShape'),
              ...(this.fuzzHasNormal() ? [pb.vec3('fuzzNormal'), pb.float('fuzzNoV')] : [])
            ]
          : []),
        // What the layers on top let out of the light the surface emits
        ...(this.hasLayersOnTop() ? [pb.vec3('emissionScale')] : []),
        // What a light loses in the coat on its way out, where the coat is and where it is not.
        // Without a colour both are in the terms above.
        ...(this.coatHasColor() ? [pb.vec3('coated'), pb.vec3('uncoated')] : [])
      ]);
    }
    /**
     * Everything that is the same for all lights. The textures are sampled here, as they can not
     * be in a branch on the light.
     */
    getSurface(
      scope: PBInsideFunctionScope,
      albedo: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      TBN: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_openPBRSurface';
      pb.func(
        funcName,
        [pb.vec3('baseColor'), pb.vec3('normal'), pb.vec3('viewVec'), pb.mat3('TBN')],
        function () {
          this.$l.data = that.getSurfaceStruct(this)();
          const coat = that.calculateCoat(this);
          this.$l.mr = that.calculateMetalnessRoughness(this, coat);
          this.$l.metalness = this.mr.x;
          this.data.roughness = this.mr.y;
          if (coat) {
            this.data.coatRoughness = coat.y;
          }
          if (that.specularAntiAliasing) {
            this.$l.geometricRoughness = that.calculateGeometricRoughness(this, this.TBN[2]);
            this.data.roughness = pb.max(this.data.roughness, this.geometricRoughness);
            if (coat) {
              this.data.coatRoughness = pb.max(this.data.coatRoughness, this.geometricRoughness);
            }
          }
          this.data.NoV = pb.clamp(pb.dot(this.normal, this.viewVec), 0.0001, 1);
          this.$l.specularColor = this.zSpecularColor;
          this.$l.specularWeight = this.zBaseParams.z;
          if (that.hasSpecularColorTexture()) {
            this.$l.specularSample = that.sampleSpecularColorTexture(this);
            this.specularColor = pb.mul(this.specularColor, this.specularSample.rgb);
            this.specularWeight = pb.mul(this.specularWeight, this.specularSample.a);
          }
          // Albedo of a GGX lobe by the parts of its Fresnel term, see getGGXLUT
          this.$l.lobe = pb.textureSampleLevel(this.zGGXLut, pb.vec2(this.data.NoV, this.data.roughness), 0);
          this.$l.lobeAlbedo = pb.max(pb.add(this.lobe.x, this.lobe.y), 0.0001);

          // Metal
          this.$l.metalWeight = pb.min(this.specularWeight, 1);
          this.data.metalF0 = pb.mul(this.baseColor, this.zBaseParams.x);
          this.data.metalEdge = openPBRMetalEdge(this, this.data.metalF0, this.specularColor);
          this.$l.metalCompensation = openPBREnergyCompensation(
            this,
            this.lobeAlbedo,
            openPBRFresnelMetal(this, this.data.NoV, this.data.metalF0, this.data.metalEdge)
          );
          this.data.metalScale = pb.mul(this.metalCompensation, this.metalness, this.metalWeight);
          this.$l.metalAlbedo = pb.max(
            pb.sub(
              pb.add(pb.mul(this.data.metalF0, this.lobe.x), pb.vec3(this.lobe.y)),
              pb.mul(this.data.metalEdge, this.lobe.z)
            ),
            pb.vec3(0)
          );

          // Dielectric
          this.$l.ior = this.zBaseParams.w;
          if (coat) {
            // Light comes to it out of the coat. The ratio is turned over where the coat is the
            // denser one: light from outside is bent too much by the coat to be reflected totally.
            this.$l.coatedIor = pb.div(this.ior, this.zCoatParams.z);
            this.ior = pb.mix(this.ior, pb.max(this.coatedIor, pb.div(1, this.coatedIor)), coat.x);
          }
          this.$l.dielectric = openPBRModulateIor(this, this.ior, this.specularWeight);
          this.data.dielectricIor = this.dielectric.y;
          this.$l.dielectricCompensation = openPBREnergyCompensation(
            this,
            this.lobeAlbedo,
            openPBRFresnelDielectric(this, this.data.NoV, this.dielectric.y)
          );
          this.$l.dielectricAlbedo = pb.clamp(
            pb.mul(
              pb.add(
                pb.mul(this.dielectric.x, this.lobe.x),
                pb.mul(openPBRDielectricF90(this, this.dielectric.x), this.lobe.y)
              ),
              this.dielectricCompensation
            ),
            0,
            1
          );
          this.$l.dielectricWeight = pb.sub(1, this.metalness);
          // The tint colours the reflection only, not what the body is left with
          this.$l.dielectricTint = pb.mul(this.specularColor, this.dielectricWeight);
          this.data.dielectricScale = pb.mul(this.dielectricTint, this.dielectricCompensation);
          this.data.specularAlbedo = pb.add(
            pb.mul(this.metalAlbedo, this.data.metalScale),
            pb.mul(this.dielectricTint, this.dielectricAlbedo)
          );

          // Body of the dielectric
          this.$l.bodyWeight = pb.mul(
            this.zBaseParams.x,
            this.dielectricWeight,
            pb.sub(1, this.dielectricAlbedo)
          );
          if (that.featureUsed<boolean>(FEATURE_DIFFUSE_ROUGHNESS)) {
            this.$l.single = pb.vec3();
            this.$l.multiple = pb.vec3();
            this.data.diffuseRoughness = pb.clamp(this.zBaseParams.y, 0, 1);
            this.$l.bodyAlbedo = openPBRRoughDiffuseSetup(
              this,
              this.data.NoV,
              this.baseColor,
              this.data.diffuseRoughness,
              this.single,
              this.multiple
            );
            this.data.diffuseAlbedo = pb.mul(this.bodyAlbedo, this.bodyWeight);
            this.data.diffuse = pb.mul(this.single, this.bodyWeight);
            this.data.diffuseMultiple = pb.mul(this.multiple, this.bodyWeight);
          } else {
            this.data.diffuseAlbedo = pb.mul(this.baseColor, this.bodyWeight);
            this.data.diffuse = this.data.diffuseAlbedo;
          }
          if (coat) {
            that.applyCoat(this, coat);
          }
          const fuzz = that.calculateFuzz(this);
          if (fuzz) {
            that.applyFuzz(this, fuzz);
          }
          this.$return(this.data);
        }
      );
      return scope.$g[funcName](albedo.rgb, normal, viewVec, TBN) as PBShaderExp;
    }
    /**
     * Adds the coat to the surface: part of getSurface, whose variables it takes
     *
     * @param coat - What calculateCoat returned
     */
    applyCoat(scope: PBInsideFunctionScope, coat: PBShaderExp) {
      const pb = scope.$builder;
      const data = scope.data;
      if (this.hasCoatNormalTexture()) {
        scope.$l.coatNormalSample = pb.mul(
          pb.sub(pb.mul(this.sampleCoatNormalTexture(scope).rgb, 2), pb.vec3(1)),
          pb.vec3(scope.zCoatNormalScale, scope.zCoatNormalScale, 1)
        );
        data.coatNormal = pb.normalize(pb.mul(scope.TBN, scope.coatNormalSample));
      } else {
        // Varnish fills the bumps of what it covers
        data.coatNormal = scope.TBN[2];
      }
      data.coatNoV = pb.clamp(pb.dot(data.coatNormal, scope.viewVec), 0.0001, 1);
      data.coatWeight = coat.x;
      scope.$l.coatLobe = pb.textureSampleLevel(scope.zGGXLut, pb.vec2(data.coatNoV, data.coatRoughness), 0);
      scope.$l.coatFresnel = openPBRFresnelDielectric(scope, data.coatNoV, scope.zCoatParams.z);
      scope.$l.coatCompensation = openPBREnergyCompensation(
        scope,
        pb.max(pb.add(scope.coatLobe.x, scope.coatLobe.y), 0.0001),
        scope.coatFresnel
      );
      scope.$l.coatReflected = pb.clamp(
        pb.mul(
          pb.add(
            pb.mul(scope.zCoatConstants.x, scope.coatLobe.x),
            pb.mul(openPBRDielectricF90(scope, scope.zCoatConstants.x), scope.coatLobe.y)
          ),
          scope.coatCompensation
        ),
        0,
        1
      );
      data.coatScale = pb.mul(coat.x, scope.coatCompensation);
      data.coatAlbedo = pb.mul(coat.x, scope.coatReflected);

      // What is left for the surface below
      scope.$l.bodyColor = pb.mul(scope.baseColor, scope.zBaseParams.x);
      scope.$l.coatDarkening = this.calculateCoatDarkening(
        scope,
        coat,
        scope.metalness,
        scope.roughnessBelow,
        pb.mul(scope.bodyColor, scope.metalWeight),
        pb.mix(scope.bodyColor, pb.vec3(1), scope.dielectric.x),
        scope.dielectric.x,
        scope.coatFresnel
      );
      scope.$l.uncovered = pb.sub(1, coat.x);
      scope.$l.covered = pb.mul(coat.x, pb.sub(1, scope.coatReflected));
      if (this.coatHasColor()) {
        const constants = scope.zCoatConstants;
        scope.$l.viewTransmittance = openPBRCoatTransmittance(
          scope,
          scope.zCoatLogTransmittance,
          data.coatNoV,
          constants.z
        );
        data.emissionScale = pb.add(pb.vec3(scope.uncovered), pb.mul(scope.viewTransmittance, scope.covered));
        data.uncoated = pb.mul(scope.coatDarkening, scope.uncovered);
        data.coated = pb.mul(scope.coatDarkening, scope.viewTransmittance, scope.covered);
        // A reflection comes in at the angle it leaves at, diffuse light from everywhere
        data.specularAlbedo = pb.mul(
          data.specularAlbedo,
          pb.add(data.uncoated, pb.mul(data.coated, scope.viewTransmittance))
        );
        data.diffuseAlbedo = pb.mul(
          data.diffuseAlbedo,
          pb.add(
            data.uncoated,
            pb.mul(data.coated, pb.exp2(pb.mul(scope.zCoatLogTransmittance, constants.w)))
          )
        );
      } else {
        data.emissionScale = pb.vec3(pb.add(scope.uncovered, scope.covered));
        scope.$l.below = pb.mul(scope.coatDarkening, pb.add(scope.uncovered, scope.covered));
        this.dimBase(scope, scope.below);
      }
    }
    /** Scales everything the base reflects: part of getSurface */
    dimBase(scope: PBInsideFunctionScope, scale: PBShaderExp) {
      const pb = scope.$builder;
      const data = scope.data;
      data.dielectricScale = pb.mul(data.dielectricScale, scale);
      data.metalScale = pb.mul(data.metalScale, scale);
      data.specularAlbedo = pb.mul(data.specularAlbedo, scale);
      data.diffuseAlbedo = pb.mul(data.diffuseAlbedo, scale);
      data.diffuse = pb.mul(data.diffuse, scale);
      if (this.featureUsed<boolean>(FEATURE_DIFFUSE_ROUGHNESS)) {
        data.diffuseMultiple = pb.mul(data.diffuseMultiple, scale);
      }
    }
    /**
     * Adds the fuzz to the surface: part of getSurface, whose variables it takes
     *
     * @param fuzz - What calculateFuzz returned
     */
    applyFuzz(scope: PBInsideFunctionScope, fuzz: PBShaderExp) {
      const pb = scope.$builder;
      const data = scope.data;
      const coated = this.featureUsed<boolean>(FEATURE_COAT);
      if (this.fuzzHasNormal()) {
        data.fuzzNormal = pb.normalize(pb.mix(scope.normal, data.coatNormal, data.coatWeight));
        data.fuzzNoV = pb.clamp(pb.dot(data.fuzzNormal, scope.viewVec), 0.0001, 1);
      }
      scope.$l.fuzzTerms = openPBRFuzzShape(
        scope,
        this.fuzzHasNormal() ? data.fuzzNoV : data.NoV,
        fuzz.w as PBShaderExp
      );
      scope.$l.fuzzReflected = pb.mul(scope.zFuzzWeight, scope.fuzzTerms.z);
      data.fuzzShape = scope.fuzzTerms.xy;
      data.fuzzAlbedo = pb.mul(fuzz.rgb, scope.fuzzReflected);
      // The fibres only scatter: what they do not send back passes, whatever their colour is
      scope.$l.belowFuzz = pb.sub(1, scope.fuzzReflected);
      this.dimBase(scope, scope.belowFuzz);
      if (coated) {
        data.coatScale = pb.mul(data.coatScale, scope.belowFuzz);
        data.coatAlbedo = pb.mul(data.coatAlbedo, scope.belowFuzz);
      }
      data.emissionScale = coated ? pb.mul(data.emissionScale, scope.belowFuzz) : pb.vec3(scope.belowFuzz);
    }
    /** The colour that stands for the whole surface where one is all that is kept of it */
    calculateCaptureColor(scope: PBInsideFunctionScope, albedo: PBShaderExp) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_openPBRCaptureColor';
      pb.func(funcName, [pb.vec3('baseColor')], function () {
        this.$l.color = pb.mul(this.baseColor, this.zBaseParams.x);
        const coat = that.calculateCoat(this);
        if (coat) {
          this.$l.mr = that.calculateMetalnessRoughness(this, null);
          this.$l.coatDarkening = that.calculateCoatDarkening(
            this,
            coat,
            this.mr.x,
            this.mr.y,
            this.color,
            this.color,
            pb.float(0),
            this.zCoatConstants.x
          );
          this.color = pb.mul(this.color, this.coatDarkening);
          if (that.coatHasColor()) {
            this.color = pb.mul(
              this.color,
              pb.mix(pb.vec3(1), pb.exp2(pb.mul(this.zCoatLogTransmittance, 2)), coat.x)
            );
          }
        }
        const fuzz = that.calculateFuzz(this);
        if (fuzz) {
          this.color = pb.mix(
            this.color,
            fuzz.rgb,
            pb.mul(this.zFuzzWeight, openPBRFuzzMeanAlbedo(this, fuzz.w as PBShaderExp))
          );
        }
        this.$return(this.color);
      });
      return pb.vec4(scope.$g[funcName](albedo.rgb), albedo.a) as PBShaderExp;
    }
    /**
     * Writes the surface attributes the lighting would use, in the surface capture pass, see
     * MeshMaterial.outputSurfaceCapture
     */
    captureSurface(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      albedo: PBShaderExp,
      TBN: PBShaderExp
    ) {
      scope.$l.captureMR = this.calculateMetalnessRoughness(scope, this.calculateCoat(scope));
      if (this.specularAntiAliasing) {
        scope.captureMR.y = scope.$builder.max(
          scope.captureMR.y,
          this.calculateGeometricRoughness(scope, TBN[2])
        );
      }
      const occlusion = this.calculateCaptureOcclusion(scope);
      this.outputSurfaceCapture(
        scope,
        worldPos,
        this.calculateCaptureColor(scope, albedo),
        normal,
        occlusion,
        scope.captureMR.y,
        scope.captureMR.x
      );
    }
    /**
     * The GGX lobe of one light without its Fresnel term, times the cosine to the light
     *
     * @param outVoH - Receives the cosine the Fresnel term goes by
     */
    highlight(
      scope: PBInsideFunctionScope,
      lightDir: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      NoV: PBShaderExp,
      roughness: PBShaderExp,
      sourceRadiusFactor: PBShaderExp,
      outVoH: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_openPBRHighlight';
      pb.func(
        funcName,
        [
          pb.vec3('L'),
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          pb.float('NoV'),
          pb.float('roughness'),
          pb.float('sourceRadiusFactor'),
          pb.float('VoH').out()
        ],
        function () {
          // A sphere light shines from its point closest to the reflected view
          this.$l.specularL = this.L;
          this.$if(pb.greaterThan(this.sourceRadiusFactor, 0), function () {
            this.$l.R = pb.reflect(pb.neg(this.viewVec), this.normal);
            this.$l.centerToRay = pb.sub(pb.mul(this.R, pb.dot(this.L, this.R)), this.L);
            this.$l.towardsRay = pb.clamp(
              pb.div(this.sourceRadiusFactor, pb.max(pb.length(this.centerToRay), 0.0001)),
              0,
              1
            );
            this.specularL = pb.normalize(pb.add(this.L, pb.mul(this.centerToRay, this.towardsRay)));
          });
          this.$l.H = pb.normalize(pb.add(this.viewVec, this.specularL));
          this.$l.NoH = pb.clamp(pb.dot(this.normal, this.H), 0, 1);
          this.VoH = pb.clamp(pb.dot(this.viewVec, this.H), 0, 1);
          this.$l.specularNoL = pb.clamp(pb.dot(this.normal, this.specularL), 0, 1);
          this.$l.lightRoughness = pb.max(this.roughness, MIN_LIGHT_ROUGHNESS);
          this.$l.alpha = pb.mul(this.lightRoughness, this.lightRoughness);
          this.$return(
            pb.mul(
              that.distributionGGX(this, this.NoH, this.alpha),
              that.visGGX(this, this.NoV, this.specularNoL, this.alpha),
              this.specularNoL
            )
          );
        }
      );
      return scope.$g[funcName](
        lightDir,
        normal,
        viewVec,
        NoV,
        roughness,
        sourceRadiusFactor,
        outVoH
      ) as PBShaderExp;
    }
    /** Adds the light of a directional, point or spot light */
    directLighting(
      scope: PBInsideFunctionScope,
      lightDir: PBShaderExp,
      lightColor: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      surface: PBShaderExp,
      diffuseScale: PBShaderExp,
      specularScale: PBShaderExp,
      sourceRadiusFactor: PBShaderExp,
      outColor: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_openPBRDirectLight';
      pb.func(
        funcName,
        [
          pb.vec3('L'),
          pb.vec3('lightColor'),
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          that.getSurfaceStruct(scope)('data'),
          pb.float('diffuseScale'),
          pb.float('specularScale'),
          pb.float('sourceRadiusFactor'),
          pb.vec3('outColor').inout()
        ],
        function () {
          const fuzzy = that.featureUsed<boolean>(FEATURE_FUZZ);
          const fuzzLight = function (this: PBInsideFunctionScope, NoV: PBShaderExp, NoL: PBShaderExp) {
            return pb.mul(
              this.data.fuzzAlbedo,
              pb.mul(
                openPBRFuzzLobe(this, NoV, NoL, pb.dot(this.L, this.viewVec), this.data.fuzzShape),
                this.specularScale
              )
            ) as PBShaderExp;
          };
          this.$l.NoL = pb.clamp(pb.dot(this.normal, this.L), 0, 1);
          this.$if(pb.greaterThan(this.NoL, 0), function () {
            this.$l.VoH = pb.float();
            this.$l.lobe = that.highlight(
              this,
              this.L,
              this.normal,
              this.viewVec,
              this.data.NoV,
              this.data.roughness,
              this.sourceRadiusFactor,
              this.VoH
            );
            this.$l.fresnel = pb.add(
              pb.mul(
                this.data.dielectricScale,
                openPBRFresnelDielectric(this, this.VoH, this.data.dielectricIor)
              ),
              pb.mul(
                this.data.metalScale,
                openPBRFresnelMetal(this, this.VoH, this.data.metalF0, this.data.metalEdge)
              )
            );
            this.$l.specular = pb.mul(this.fresnel, pb.mul(this.lobe, this.specularScale));
            if (that.featureUsed<boolean>(FEATURE_DIFFUSE_ROUGHNESS)) {
              this.$l.diffuse = openPBRRoughDiffuse(
                this,
                this.data.NoV,
                this.NoL,
                pb.dot(this.L, this.viewVec),
                this.data.diffuseRoughness,
                this.data.diffuse,
                this.data.diffuseMultiple
              );
            } else {
              this.$l.diffuse = this.data.diffuse;
            }
            this.diffuse = pb.mul(this.diffuse, pb.mul(this.NoL, this.diffuseScale, 1 / Math.PI));
            this.$l.reflected = pb.add(this.diffuse, this.specular);
            if (that.coatHasColor()) {
              this.$l.lightTransmittance = openPBRCoatTransmittance(
                this,
                this.zCoatLogTransmittance,
                pb.clamp(pb.dot(this.data.coatNormal, this.L), 0, 1),
                this.zCoatConstants.z
              );
              this.reflected = pb.mul(
                this.reflected,
                pb.add(this.data.uncoated, pb.mul(this.data.coated, this.lightTransmittance))
              );
            }
            if (fuzzy && !that.fuzzHasNormal()) {
              this.reflected = pb.add(this.reflected, fuzzLight.call(this, this.data.NoV, this.NoL));
            }
            this.outColor = pb.add(this.outColor, pb.mul(this.lightColor, this.reflected));
          });
          if (that.fuzzHasNormal()) {
            this.$l.fuzzNoL = pb.clamp(pb.dot(this.data.fuzzNormal, this.L), 0, 1);
            this.$if(pb.greaterThan(this.fuzzNoL, 0), function () {
              this.outColor = pb.add(
                this.outColor,
                pb.mul(this.lightColor, fuzzLight.call(this, this.data.fuzzNoV, this.fuzzNoL))
              );
            });
          }
          if (that.featureUsed<boolean>(FEATURE_COAT)) {
            // The coat can face the light where the bumps below it do not
            this.$if(pb.greaterThan(pb.dot(this.data.coatNormal, this.L), 0), function () {
              this.$l.coatVoH = pb.float();
              this.$l.coatLobe = that.highlight(
                this,
                this.L,
                this.data.coatNormal,
                this.viewVec,
                this.data.coatNoV,
                this.data.coatRoughness,
                this.sourceRadiusFactor,
                this.coatVoH
              );
              this.$l.coatFresnel = openPBRFresnelDielectric(this, this.coatVoH, this.zCoatParams.z);
              this.outColor = pb.add(
                this.outColor,
                pb.mul(
                  this.lightColor,
                  pb.mul(this.coatFresnel, this.coatLobe, this.data.coatScale, this.specularScale)
                )
              );
            });
          }
        }
      );
      scope.$g[funcName](
        lightDir,
        lightColor,
        normal,
        viewVec,
        surface,
        diffuseScale,
        specularScale,
        sourceRadiusFactor,
        outColor
      );
    }
    /** Adds the light of a rect light, with the lobes integrated over its area */
    directRectLight(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      surface: PBShaderExp,
      posRange: PBShaderExp,
      axisX: PBShaderExp,
      axisY: PBShaderExp,
      colorIntensity: PBShaderExp,
      outColor: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      defineLTCRectLightFunctions(scope);
      const funcName = 'Z_openPBRRectLight';
      pb.func(
        funcName,
        [
          pb.vec3('worldPos'),
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          that.getSurfaceStruct(scope)('data'),
          pb.vec4('posRange'),
          pb.vec3('axisX'),
          pb.vec3('axisY'),
          pb.vec4('colorIntensity'),
          pb.vec3('outColor').inout()
        ],
        function () {
          this.$l.p0 = pb.vec3();
          this.$l.p1 = pb.vec3();
          this.$l.p2 = pb.vec3();
          this.$l.p3 = pb.vec3();
          this.$l.falloff = this.Z_LTCRectLightCorners(
            this.worldPos,
            this.posRange,
            this.axisX,
            this.axisY,
            this.p0,
            this.p1,
            this.p2,
            this.p3
          );
          this.$if(pb.greaterThan(this.falloff, 0), function () {
            const integrate = (matrix: PBShaderExp, lobeNormal: PBShaderExp) =>
              this.Z_LTCEvaluateRect(
                lobeNormal,
                this.viewVec,
                this.worldPos,
                matrix,
                this.p0,
                this.p1,
                this.p2,
                this.p3
              ).x as PBShaderExp;
            // The share of the lobe the light covers, times the albedo of the whole lobe: what the
            // table of the matrices knows of the albedo is not needed
            this.$l.Minv = pb.mat3();
            this.Z_LTCSpecularLobe(this.data.NoV, this.data.roughness, this.Minv);
            this.$l.specular = pb.mul(
              this.data.specularAlbedo,
              pb.mul(integrate(this.Minv, this.normal), that.getRectSpecularScale(this))
            );
            if (that.featureUsed<boolean>(FEATURE_COAT)) {
              this.Z_LTCSpecularLobe(this.data.coatNoV, this.data.coatRoughness, this.Minv);
              this.specular = pb.add(
                this.specular,
                pb.vec3(
                  pb.mul(
                    this.data.coatAlbedo,
                    integrate(this.Minv, this.data.coatNormal),
                    that.getRectSpecularScale(this)
                  )
                )
              );
            }
            if (that.featureUsed<boolean>(FEATURE_FUZZ)) {
              const ownNormal = that.fuzzHasNormal();
              this.$l.fuzzMinv = openPBRFuzzMatrix(
                this,
                ownNormal ? this.data.fuzzNoV : this.data.NoV,
                this.data.fuzzShape
              );
              this.specular = pb.add(
                this.specular,
                pb.mul(
                  this.data.fuzzAlbedo,
                  pb.mul(
                    integrate(this.fuzzMinv, ownNormal ? this.data.fuzzNormal : this.normal),
                    that.getRectSpecularScale(this)
                  )
                )
              );
            }
            this.$l.diffuse = pb.mul(
              this.data.diffuseAlbedo,
              integrate(pb.mat3(pb.vec3(1, 0, 0), pb.vec3(0, 1, 0), pb.vec3(0, 0, 1)), this.normal)
            );
            this.outColor = pb.add(
              this.outColor,
              pb.mul(
                this.colorIntensity.rgb,
                pb.mul(this.colorIntensity.a, this.falloff),
                pb.add(this.diffuse, this.specular)
              )
            );
          });
        }
      );
      scope.$g[funcName](
        worldPos,
        normal,
        viewVec,
        surface,
        posRange,
        axisX.xyz,
        axisY.xyz,
        colorIntensity,
        outColor
      );
    }
    /** Adds the light of the environment, the probes and the screen space effects */
    indirectLighting(
      scope: PBInsideFunctionScope,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      surface: PBShaderExp,
      outColor: PBShaderExp,
      outRoughness?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const ctx = this.drawContext;
      const funcName = outRoughness ? 'Z_openPBRIndirectLight_R' : 'Z_openPBRIndirectLight';
      pb.func(
        funcName,
        [
          pb.vec3('normal'),
          pb.vec3('viewVec'),
          that.getSurfaceStruct(scope)('data'),
          pb.vec3('outColor').inout(),
          ...(outRoughness ? [pb.vec4('outRoughness').out()] : [])
        ],
        function () {
          const coated = that.featureUsed<boolean>(FEATURE_COAT);
          const fuzzy = that.featureUsed<boolean>(FEATURE_FUZZ);
          // What screen space reflections weight the radiance they find with. They resolve one
          // lobe: the more coat there is the more they belong to it rather than to the surface
          // below, whose reflection of the environment is then added here.
          this.$l.specularWeight = this.data.specularAlbedo;
          if (coated) {
            this.$l.coatSpecularWeight = this.data.coatAlbedo;
          }
          const writeReflection = function (this: PBInsideFunctionScope) {
            if (outRoughness) {
              this.outRoughness = coated
                ? pb.vec4(
                    pb.add(
                      pb.mul(this.specularWeight, pb.sub(1, this.data.coatWeight)),
                      pb.vec3(this.coatSpecularWeight)
                    ),
                    pb.mix(this.data.roughness, this.data.coatRoughness, this.data.coatWeight)
                  )
                : pb.vec4(this.specularWeight, this.data.roughness);
            }
          };
          const envLight = ctx.env!.light.envLight;
          if (!ctx.drawEnvLight || (!envLight.hasRadiance() && !envLight.hasIrradiance())) {
            writeReflection.call(this);
            return;
          }
          const { probes, ambientOcclusion, diffuseOcclusion, specularOcclusion, skySpecularOcclusion } =
            that.prepareIndirectLighting(
              this,
              this.normal,
              this.viewVec,
              this.data.roughness,
              fuzzy ? pb.add(this.data.diffuseAlbedo, this.data.fuzzAlbedo) : this.data.diffuseAlbedo
            );
          this.specularWeight = pb.mul(this.specularWeight, specularOcclusion);
          if (coated) {
            if (ambientOcclusion) {
              this.coatSpecularWeight = pb.mul(
                this.coatSpecularWeight,
                ShaderHelper.specularOcclusion(
                  this,
                  this.data.coatNoV,
                  this.data.coatRoughness,
                  ambientOcclusion
                )
              );
            }
            this.$l.coatSkyOcclusion = envLight.getSkySpecularOcclusion(
              this,
              this.data.coatNormal,
              this.data.coatNoV,
              this.data.coatRoughness,
              ctx,
              probes
            );
          }
          writeReflection.call(this);
          // Left to the reflections in screen space where they add it, see MeshMaterial.receivesSSR
          const ssrResolvesSpecular = !!outRoughness && that.receivesSSR(ctx, that.pass);
          if (ssrResolvesSpecular && probes) {
            that.setSSRSpecularOcclusion(
              this,
              coated
                ? pb.mix(skySpecularOcclusion, this.coatSkyOcclusion, this.data.coatWeight)
                : skySpecularOcclusion
            );
          }
          if (envLight.hasRadiance() && (coated || !ssrResolvesSpecular)) {
            const addReflection = function (
              this: PBInsideFunctionScope,
              normal: PBShaderExp,
              roughness: PBShaderExp,
              weight: PBShaderExp,
              skyOcclusion: PBShaderExp
            ) {
              this.outColor = pb.add(
                this.outColor,
                pb.mul(
                  envLight.getRadiance(this, pb.reflect(pb.neg(this.viewVec), normal), roughness)!,
                  weight,
                  pb.mul(
                    ShaderHelper.getEnvLightStrength(this),
                    ShaderHelper.getEnvLightSpecularStrength(this),
                    skyOcclusion
                  )
                )
              );
            };
            addReflection.call(
              this,
              this.normal,
              this.data.roughness,
              ssrResolvesSpecular ? pb.mul(this.specularWeight, this.data.coatWeight) : this.specularWeight,
              skySpecularOcclusion
            );
            if (coated && !ssrResolvesSpecular) {
              addReflection.call(
                this,
                this.data.coatNormal,
                this.data.coatRoughness,
                pb.vec3(this.coatSpecularWeight),
                this.coatSkyOcclusion
              );
            }
          }
          if (envLight.hasIrradiance()) {
            // Carries the strength of the environment already
            this.$l.irradiance = envLight.getIrradiance(this, this.normal, ctx, probes?.irradiance);
            this.$l.scattered = pb.mul(this.data.diffuseAlbedo, this.irradiance);
            if (fuzzy) {
              // Its lobe is wide enough for the irradiance to stand for the light it gathers
              this.scattered = pb.add(
                this.scattered,
                pb.mul(
                  this.data.fuzzAlbedo,
                  that.fuzzHasNormal()
                    ? envLight.getIrradiance(this, this.data.fuzzNormal, ctx)
                    : this.irradiance
                )
              );
            }
            this.outColor = pb.add(this.outColor, pb.mul(this.scattered, diffuseOcclusion));
          }
        }
      );
      if (outRoughness) {
        scope.$g[funcName](normal, viewVec, surface, outColor, outRoughness);
      } else {
        scope.$g[funcName](normal, viewVec, surface, outColor);
      }
    }
    PBRLight(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      albedo: PBShaderExp,
      TBN: PBShaderExp,
      outRoughness?: PBShaderExp,
      outNormal?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = `Z_openPBRLight${outRoughness ? '_R' : ''}${outNormal ? '_N' : ''}`;
      const baseLightPass = !that.drawContext.lightBlending;
      pb.func(
        funcName,
        [
          pb.vec3('worldPos'),
          pb.vec3('normal'),
          pb.mat3('TBN'),
          pb.vec3('viewVec'),
          pb.vec4('albedo'),
          ...(outRoughness ? [pb.vec4('outRoughness').out()] : []),
          ...(outNormal ? [pb.vec3('outNormal').out()] : [])
        ],
        function () {
          const coated = that.featureUsed<boolean>(FEATURE_COAT);
          this.$l.surface = that.getSurface(this, this.albedo, this.normal, this.viewVec, this.TBN);
          if (outNormal) {
            this.outNormal = coated
              ? pb.normalize(pb.mix(this.normal, this.surface.coatNormal, this.surface.coatWeight))
              : this.normal;
          }
          this.$l.lightingColor = pb.vec3(0);
          if (baseLightPass) {
            this.lightingColor = that.calculateEmissiveColor(this);
            if (that.hasLayersOnTop()) {
              this.lightingColor = pb.mul(this.lightingColor, this.surface.emissionScale);
            }
            that.indirectLighting(
              this,
              this.normal,
              this.viewVec,
              this.surface,
              this.lightingColor,
              outRoughness ? this.outRoughness : undefined
            );
          }
          that.forEachLight(this, function (type, posRange, dirCutoff, colorIntensity, extra, shadow) {
            const rectLight = function (this: PBInsideFunctionScope) {
              const rectColorIntensity = that.calculateShadowedRectLight(
                this,
                this.worldPos,
                this.normal,
                this.TBN[2],
                posRange,
                colorIntensity,
                !!shadow
              );
              that.directRectLight(
                this,
                this.worldPos,
                this.normal,
                this.viewVec,
                this.surface,
                posRange,
                dirCutoff,
                extra,
                rectColorIntensity,
                this.lightingColor
              );
            };
            const punctualLight = function (this: PBInsideFunctionScope) {
              this.$l.diffuseScale = pb.float(1);
              this.$l.specularScale = pb.float(1);
              this.$l.sourceRadiusFactor = pb.float(0);
              if (that.lightTypeUsed(LIGHT_TYPE_POINT)) {
                this.$if(pb.equal(type, LIGHT_TYPE_POINT), function () {
                  this.diffuseScale = extra.x;
                  this.specularScale = extra.y;
                  this.sourceRadiusFactor = pb.div(
                    extra.z,
                    pb.max(pb.distance(posRange.xyz, this.worldPos), 0.0001)
                  );
                });
              }
              this.$l.lightAtten = that.calculateLightAttenuation(
                this,
                type,
                this.worldPos,
                posRange,
                dirCutoff,
                extra,
                true
              );
              this.$l.lightDir = that.calculateLightDirection(
                this,
                type,
                this.worldPos,
                posRange,
                dirCutoff,
                extra,
                true
              );
              this.$l.lightColor = pb.mul(colorIntensity.rgb, colorIntensity.a, this.lightAtten);
              if (shadow) {
                this.$l.shadowNoL = pb.clamp(pb.dot(this.normal, this.lightDir), 0, 1);
                this.lightColor = pb.mul(
                  this.lightColor,
                  that.calculateShadow(this, this.worldPos, this.TBN[2], this.shadowNoL)
                );
              }
              that.directLighting(
                this,
                this.lightDir,
                this.lightColor,
                this.normal,
                this.viewVec,
                this.surface,
                this.diffuseScale,
                this.specularScale,
                this.sourceRadiusFactor,
                this.lightingColor
              );
            };
            that.branchOnRectLight(this, type, rectLight, punctualLight);
          });
          this.$return(this.lightingColor);
        }
      );
      return scope.$g[funcName](
        worldPos,
        normal,
        TBN,
        viewVec,
        albedo,
        ...(outRoughness ? [outRoughness] : []),
        ...(outNormal ? [outNormal] : [])
      ) as PBShaderExp;
    }
  } as unknown as T & { new (...args: any[]): IMixinOpenPBR };
  FEATURE_DIFFUSE_ROUGHNESS = cls.defineFeature();
  FEATURE_COAT = cls.defineFeature();
  FEATURE_COAT_COLOR = cls.defineFeature();
  FEATURE_FUZZ = cls.defineFeature();
  return cls;
}
