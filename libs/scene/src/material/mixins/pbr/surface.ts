import type { BindGroup, PBFunctionScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import type { MeshMaterial } from '../../meshmaterial';
import { applyMaterialMixins } from '../../meshmaterial';
import type { Immutable, Nullable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import type { DrawContext } from '../../../render';
import type { EnvProbeSample } from '../../../render/envlight';
import { getGGXLUT } from '../../../utility/textures/ggxlut';
import { getLTCLUT } from '../../../utility/textures/ltclut';
import { getSamplerOptions } from '../../../utility/misc';
import type { TextureMixinInstanceTypes } from '../texture';
import { mixinTextureProps } from '../texture';
import type { IMixinLight } from '../lit';
import { ShaderHelper } from '../../shader/helper';
import { MaterialVaryingFlags } from '../../../values';
import type { IMixinPBRBRDF } from './brdf';
import { mixinPBRBRDF } from './brdf';

/**
 * What the indirect lighting of a surface starts from, see
 * {@link IMixinPBRSurface.prepareIndirectLighting}
 *
 * @public
 */
export type PBRIndirectInputs = {
  /** float: cosine between the normal and the view, above zero */
  NoV: PBShaderExp;
  /** float: occlusion of the surface, or null if nothing occludes it */
  ambientOcclusion: Nullable<PBShaderExp>;
  /** float: occlusion of the surface times the strength of the environment */
  occlusion: PBShaderExp;
  /** What the diffuse light is multiplied by, with the light bouncing in from the occluders */
  diffuseOcclusion: PBShaderExp;
  /** float: what the specular light is multiplied by */
  specularOcclusion: PBShaderExp;
  /** float: what the reflection of the sky is multiplied by */
  skySpecularOcclusion: PBShaderExp;
  /** The probe volume sampled at the normal, or null without one */
  probes: Nullable<EnvProbeSample>;
  /** vec3: colour of the light passing through from behind, or null if none does */
  subsurfaceColor: Nullable<PBShaderExp>;
};

/**
 * Interface for PBR surface mixin
 *
 * @public
 */
export type IMixinPBRSurface = {
  emissiveColor: Vector3;
  emissiveStrength: number;
  emissiveLuminance: number;
  emissiveExposureWeight: number;
  occlusionStrength: number;
  rectSpecularScale: number;
  specularAntiAliasing: boolean;
  calculateEmissiveColor(scope: PBInsideFunctionScope): PBShaderExp;
  getRectSpecularScale(scope: PBInsideFunctionScope): PBShaderExp;
  usesGGXLUT(ctx: DrawContext): boolean;
  calculateGeometricRoughness(scope: PBInsideFunctionScope, geometricNormal: PBShaderExp): PBShaderExp;
  calculateCaptureOcclusion(scope: PBInsideFunctionScope): PBShaderExp;
  calculateShadowedRectLight(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    geometricNormal: PBShaderExp,
    posRange: PBShaderExp,
    colorIntensity: PBShaderExp,
    shadow: boolean
  ): PBShaderExp;
  prepareIndirectLighting(
    scope: PBInsideFunctionScope,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    roughness: PBShaderExp,
    diffuseColor: PBShaderExp
  ): PBRIndirectInputs;
} & TextureMixinInstanceTypes<['occlusion', 'emissive']> &
  IMixinPBRBRDF;

/**
 * What physically based light models share whatever their layers are: the light the surface emits,
 * its ambient occlusion, the lookup tables, specular antialiasing and the inputs of the indirect
 * lighting.
 *
 * @param BaseCls - Class to mix in
 * @returns Mixed class
 *
 * @public
 */
export function mixinPBRSurface<T extends typeof MeshMaterial>(BaseCls: T) {
  if ((BaseCls as any).pbrSurfaceMixed) {
    return BaseCls as T & { new (...args: any[]): IMixinPBRSurface };
  }
  const S = applyMaterialMixins(
    BaseCls,
    mixinPBRBRDF,
    mixinTextureProps('occlusion'),
    mixinTextureProps('emissive')
  );
  let FEATURE_SPECULAR_AA = 0;

  const EMISSIVE_COLOR_UNIFORM = S.defineInstanceUniform('emissiveColor', 'rgb', 'EmissiveColor');
  const EMISSIVE_STRENGTH_UNIFORM = S.defineInstanceUniform('emissiveStrength', 'float', 'EmissiveStrength');
  const EMISSIVE_LUMINANCE_UNIFORM = S.defineInstanceUniform(
    'emissiveLuminance',
    'float',
    'EmissiveLuminance'
  );
  const EMISSIVE_EXPOSURE_WEIGHT_UNIFORM = S.defineInstanceUniform(
    'emissiveExposureWeight',
    'float',
    'EmissiveExposureWeight'
  );
  const RECT_SPECULAR_SCALE_UNIFORM = S.defineInstanceUniform(
    'rectSpecularScale',
    'float',
    'RectSpecularScale'
  );

  const cls = class extends S {
    static readonly pbrSurfaceMixed = true;
    /** The split-sum environment specular can be resolved by SSR. @internal */
    supportsSSR() {
      return true;
    }
    private readonly _emissiveColor: Vector3;
    private _emissiveStrength: number;
    private _emissiveLuminance: number;
    private _emissiveExposureWeight: number;
    private _occlusionStrength: number;
    private _rectSpecularScale: number;
    constructor() {
      super();
      this._occlusionStrength = 1;
      this._emissiveColor = new Vector3(0, 0, 0);
      this._emissiveStrength = 1;
      // 1000 cd/m² is a lit-display-class emitter: clearly visible at interior exposures and still
      // readable under the Sunny-16 default, unlike the 1 nit that `emissiveStrength` would mean.
      this._emissiveLuminance = 1000;
      // Default 1: emissive is a photometric luminance that follows camera exposure, like Filament.
      this._emissiveExposureWeight = 1;
      this._rectSpecularScale = 1;
      // On for new materials; deserialization defaults it off, so materials saved before it
      // existed keep their look.
      this.specularAntiAliasing = true;
    }
    copyFrom(other: this) {
      super.copyFrom(other);
      this.occlusionStrength = other.occlusionStrength;
      this.rectSpecularScale = other.rectSpecularScale;
      this.emissiveColor = other.emissiveColor;
      this.emissiveStrength = other.emissiveStrength;
      this.emissiveLuminance = other.emissiveLuminance;
      this.emissiveExposureWeight = other.emissiveExposureWeight;
      this.specularAntiAliasing = other.specularAntiAliasing;
    }
    /**
     * Whether the roughness is raised where the geometric normal changes quickly between
     * neighbouring pixels, so that highlights on thin or tightly curved parts do not sparkle
     * and flicker under jitter (geometric specular antialiasing)
     */
    get specularAntiAliasing() {
      return this.featureUsed<boolean>(FEATURE_SPECULAR_AA);
    }
    set specularAntiAliasing(val) {
      this.useFeature(FEATURE_SPECULAR_AA, !!val);
    }
    get occlusionStrength() {
      return this._occlusionStrength;
    }
    set occlusionStrength(val) {
      if (val !== this._occlusionStrength) {
        this._occlusionStrength = val;
        this.uniformChanged();
      }
    }
    /**
     * Artistic multiplier on the rect-light specular term.
     *
     * @remarks
     * 1 is neutral and physically correct: the LTC integral is already normalized, so the default
     * needs no calibration fudge in either lighting mode.
     */
    get rectSpecularScale() {
      return this._rectSpecularScale;
    }
    set rectSpecularScale(val) {
      if (val !== this._rectSpecularScale) {
        this._rectSpecularScale = val;
        this.uniformChanged();
      }
    }
    get emissiveColor(): Immutable<Vector3> {
      return this._emissiveColor;
    }
    set emissiveColor(val: Immutable<Vector3>) {
      if (
        val.x !== this._emissiveColor.x ||
        val.y !== this._emissiveColor.y ||
        val.z !== this._emissiveColor.z
      ) {
        this._emissiveColor.set(val);
        this.uniformChanged();
      }
    }
    /**
     * Display-referred multiplier on {@link emissiveColor}, used by legacy lighting.
     *
     * @remarks
     * This is the glTF authoring quantity (`KHR_materials_emissive_strength`) and is unitless: the
     * product with {@link emissiveColor} lands directly in the render target. Physical lighting
     * ignores it and uses {@link emissiveLuminance} instead, exactly as a light's unitless
     * `intensity` gives way to its photometric counterpart.
     */
    get emissiveStrength() {
      return this._emissiveStrength;
    }
    set emissiveStrength(val) {
      if (this._emissiveStrength !== val) {
        this._emissiveStrength = val;
        this.uniformChanged();
      }
    }
    /**
     * Multiplier on {@link emissiveColor} used by physical lighting. Legacy ignores it and uses
     * {@link emissiveStrength}.
     *
     * @remarks
     * The physical counterpart of {@link emissiveStrength}, mirroring how
     * {@link DirectionalLight.illuminance} and {@link RectLight.luminance} shadow a light's unitless
     * `intensity`. Keeping the two separate means switching {@link Scene.lightingMode} never
     * reinterprets one authored number as two different quantities.
     *
     * **Its unit depends on {@link emissiveExposureWeight}**, because the shaded value is
     * `emissiveColor * emissiveLuminance * mix(1, cameraExposure, emissiveExposureWeight)`:
     *
     * - At weight 1 (the constructor default) this is a photometric luminance in cd/m² (nit).
     *   Anchors: an office display is 200-1000, a lit interior wall a few hundred, an overcast sky
     *   ~2000, a neon sign 5,000-20,000. The default is 1000. Values around 1 are genuinely
     *   invisible, since a sunlit white surface is ~25,000 cd/m².
     * - At weight 0 the camera exposure cancels out and this is a display-referred multiplier
     *   landing straight in the render target, so the useful range is around [0, 1] and 1 is very
     *   bright. **Materials imported from glTF/FBX are in this state**: the importer writes weight 0
     *   to preserve glTF's display-referred emissive, matching Filament's gltfio. Raise the weight
     *   to 1 (and rescale to nits) to author such a material photometrically.
     */
    get emissiveLuminance() {
      return this._emissiveLuminance;
    }
    set emissiveLuminance(val) {
      const luminance = Math.max(0, val);
      if (this._emissiveLuminance !== luminance) {
        this._emissiveLuminance = luminance;
        this.uniformChanged();
      }
    }
    /**
     * How strongly the emissive term follows the camera exposure, in [0, 1].
     *
     * @remarks
     * Mirrors Filament's `emissive.w`: the emitter is attenuated by
     * `mix(1, cameraExposure, emissiveExposureWeight)`.
     *
     * At 1, the constructor default, {@link emissiveLuminance} is read as the cd/m² value it claims
     * to be: a neon sign keeps a constant real-world brightness and darkens as the camera stops
     * down, like every other lit surface.
     *
     * At 0 the exposure cancels out of the product and {@link emissiveLuminance} becomes a
     * display-referred multiplier instead — bright at 1, and completely unresponsive to aperture,
     * shutter and ISO. That is what a UI-like overlay wants, and what glTF content expects, so
     * {@link Model} writes 0 on every imported material (Filament's gltfio writes `emissive.w = 0`
     * for the same reason). Keep this in mind when an imported emitter looks far brighter than an
     * authored one at the same {@link emissiveLuminance}.
     *
     * Has no effect in legacy lighting, where the pre-exposure is always 1.
     */
    get emissiveExposureWeight() {
      return this._emissiveExposureWeight;
    }
    set emissiveExposureWeight(val) {
      const weight = Math.max(0, Math.min(1, val));
      if (this._emissiveExposureWeight !== weight) {
        this._emissiveExposureWeight = weight;
        this.uniformChanged();
      }
    }
    vertexShader(scope: PBFunctionScope) {
      super.vertexShader(scope);
      if (this.needFragmentColor() && this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING) {
        scope.$outputs.zEmissiveColor = this.getInstancedUniform(scope, EMISSIVE_COLOR_UNIFORM);
        scope.$outputs.zEmissiveStrength = this.getInstancedUniform(scope, EMISSIVE_STRENGTH_UNIFORM);
        scope.$outputs.zEmissiveLuminance = this.getInstancedUniform(scope, EMISSIVE_LUMINANCE_UNIFORM);
        scope.$outputs.zEmissiveExposureWeight = this.getInstancedUniform(
          scope,
          EMISSIVE_EXPOSURE_WEIGHT_UNIFORM
        );
        scope.$outputs.zRectSpecularScale = this.getInstancedUniform(scope, RECT_SPECULAR_SCALE_UNIFORM);
      }
    }
    fragmentShader(scope: PBFunctionScope) {
      const pb = scope.$builder;
      super.fragmentShader(scope);
      if (this.needFragmentColor()) {
        if (!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING)) {
          scope.zEmissiveColor = pb.vec3().uniform(2);
          scope.zEmissiveStrength = pb.float().uniform(2);
          scope.zEmissiveLuminance = pb.float().uniform(2);
          scope.zEmissiveExposureWeight = pb.float().uniform(2);
          scope.zRectSpecularScale = pb.float().uniform(2);
        }
        if (this.hasOcclusionTexture()) {
          scope.zOcclusionStrength = pb.float().uniform(2);
        }
        if (this.usesGGXLUT(this.drawContext)) {
          scope.zGGXLut = pb.tex2D().uniform(2).withSampler(getSamplerOptions('clamp_linear_nomip'));
        }
        // One sampler for both tables: a shader stage has 16, and the textures of a material
        // take one each
        scope.zLTCLut = pb.tex2DArray().uniform(2).withSampler(getSamplerOptions('clamp_linear_nomip'));
      }
    }
    applyUniformValues(bindGroup: BindGroup, ctx: DrawContext, pass: number) {
      super.applyUniformValues(bindGroup, ctx, pass);
      if (this.needFragmentColor(ctx)) {
        if (!(ctx.materialFlags & MaterialVaryingFlags.INSTANCING)) {
          bindGroup.setValue('zEmissiveColor', this._emissiveColor);
          bindGroup.setValue('zEmissiveStrength', this._emissiveStrength);
          bindGroup.setValue('zEmissiveLuminance', this._emissiveLuminance);
          bindGroup.setValue('zEmissiveExposureWeight', this._emissiveExposureWeight);
          bindGroup.setValue('zRectSpecularScale', this._rectSpecularScale);
        }
        if (this.hasOcclusionTexture()) {
          bindGroup.setValue('zOcclusionStrength', this._occlusionStrength);
        }
        if (this.usesGGXLUT(ctx)) {
          bindGroup.setTexture('zGGXLut', getGGXLUT(1024));
        }
        bindGroup.setTexture('zLTCLut', getLTCLUT());
      }
    }
    /** Whether the shading of a pass reads the GGX lookup table, bound as zGGXLut */
    usesGGXLUT(ctx: DrawContext) {
      return ctx.drawEnvLight;
    }
    getEmissiveColor(scope: PBInsideFunctionScope) {
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      return (instancing ? scope.$inputs.zEmissiveColor : scope.zEmissiveColor) as PBShaderExp;
    }
    getEmissiveLuminance(scope: PBInsideFunctionScope) {
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      return (instancing ? scope.$inputs.zEmissiveLuminance : scope.zEmissiveLuminance) as PBShaderExp;
    }
    getEmissiveStrength(scope: PBInsideFunctionScope) {
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      return (instancing ? scope.$inputs.zEmissiveStrength : scope.zEmissiveStrength) as PBShaderExp;
    }
    getEmissiveExposureWeight(scope: PBInsideFunctionScope) {
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      return (
        instancing ? scope.$inputs.zEmissiveExposureWeight : scope.zEmissiveExposureWeight
      ) as PBShaderExp;
    }
    getRectSpecularScale(scope: PBInsideFunctionScope) {
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      return (instancing ? scope.$inputs.zRectSpecularScale : scope.zRectSpecularScale) as PBShaderExp;
    }
    calculateEmissiveColor(scope: PBInsideFunctionScope) {
      const pb = scope.$builder;
      // Legacy multiplies by the unitless emissiveStrength, physical by the cd/m² emissiveLuminance.
      // Same split as a light's `intensity` vs `illuminance`/`luminance`, so switching lightingMode
      // never reinterprets one authored number as two different quantities. Safe to branch here
      // because emissive is only evaluated in the light pass, whose program hash includes
      // lightingMode (see LightPass._getGlobalBindGroupHash).
      const strength =
        this.drawContext.scene.lightingMode === 'physical'
          ? this.getEmissiveLuminance(scope)
          : this.getEmissiveStrength(scope);
      const base = this.emissiveTexture
        ? pb.mul(this.sampleEmissiveTexture(scope).rgb, this.getEmissiveColor(scope), strength)
        : pb.mul(this.getEmissiveColor(scope), strength);
      // Filament's emissive attenuation: mix(1, exposure, exposureWeight). Lights are pre-exposed on
      // the CPU, but a material-authored emitter is not, so it is exposed here. In legacy the
      // pre-exposure is 1, which leaves this a no-op regardless of the weight.
      const attenuation = pb.mix(
        pb.float(1),
        ShaderHelper.getPreExposureUniform(scope),
        this.getEmissiveExposureWeight(scope)
      );
      return pb.mul(base, attenuation) as PBShaderExp;
    }
    /**
     * Roughness floor from the screen-space curvature of the geometric normal, the interpolated
     * vertex normal without normal mapping, see specularAntiAliasing
     */
    calculateGeometricRoughness(scope: PBInsideFunctionScope, geometricNormal: PBShaderExp) {
      const pb = scope.$builder;
      scope.$l.dNdx = pb.dpdx(geometricNormal);
      scope.$l.dNdy = pb.dpdy(geometricNormal);
      scope.$l.geometricAARoughness = pb.clamp(
        pb.pow(pb.max(pb.dot(scope.dNdx, scope.dNdx), pb.dot(scope.dNdy, scope.dNdy)), 0.333),
        0,
        1
      );
      return scope.geometricAARoughness as PBShaderExp;
    }
    /** Ambient occlusion the surface is captured with: its map and what the material knows itself */
    calculateCaptureOcclusion(scope: PBInsideFunctionScope) {
      const pb = scope.$builder;
      // As the indirect lighting takes it, see prepareIndirectLighting
      if (this.hasOcclusionTexture()) {
        scope.$l.captureOcclusion = pb.add(
          pb.mul(scope.zOcclusionStrength, pb.sub(this.sampleOcclusionTexture(scope).r, 1)),
          1
        );
      } else {
        scope.$l.captureOcclusion = pb.float(1);
      }
      const customOcclusion = this.getAmbientOcclusionFactor(scope);
      if (customOcclusion) {
        scope.captureOcclusion = pb.mul(scope.captureOcclusion, customOcclusion);
      }
      return scope.captureOcclusion as PBShaderExp;
    }
    /**
     * Colour and intensity of a rect light with its shadow applied. The shadow fades out next to
     * the light, where the map can not hold it.
     */
    calculateShadowedRectLight(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      geometricNormal: PBShaderExp,
      posRange: PBShaderExp,
      colorIntensity: PBShaderExp,
      shadow: boolean
    ) {
      const pb = scope.$builder;
      const light = this as unknown as IMixinLight;
      scope.$l.rectColorIntensity = colorIntensity;
      if (shadow) {
        scope.$l.rectL = pb.normalize(pb.sub(posRange.xyz, worldPos));
        scope.$l.rectNoL = pb.clamp(pb.dot(normal, scope.rectL), 0, 1);
        scope.$l.rectShadow = light.calculateShadow(
          scope,
          worldPos,
          geometricNormal,
          pb.max(scope.rectNoL, 1e-5)
        );
        scope.rectShadow = pb.mix(
          1,
          scope.rectShadow,
          ShaderHelper.getRectLightShadowWeight(scope, worldPos, geometricNormal, posRange)
        );
        scope.rectColorIntensity = pb.vec4(colorIntensity.rgb, pb.mul(colorIntensity.a, scope.rectShadow));
      }
      return scope.rectColorIntensity as PBShaderExp;
    }
    /**
     * Occlusion, probes and light from behind, which the indirect lighting of every light model
     * starts from. Leaves what it returns in variables of the scope under the same names.
     *
     * @param scope - Current shader scope
     * @param normal - Normal the surface is lit with
     * @param viewVec - Direction to the viewer
     * @param roughness - Roughness of the highlight
     * @param diffuseColor - Colour the light bouncing between the occluders takes on
     */
    prepareIndirectLighting(
      scope: PBInsideFunctionScope,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      roughness: PBShaderExp,
      diffuseColor: PBShaderExp
    ): PBRIndirectInputs {
      const pb = scope.$builder;
      const ctx = this.drawContext;
      const envLightStrength = ShaderHelper.getEnvLightStrength(scope);
      if (this.hasOcclusionTexture()) {
        const occlusionSample = this.sampleOcclusionTexture(scope).r;
        scope.$l.ambientOcclusion = pb.add(pb.mul(scope.zOcclusionStrength, pb.sub(occlusionSample, 1)), 1);
        scope.$l.occlusion = pb.mul(scope.ambientOcclusion, envLightStrength);
      } else {
        scope.$l.ambientOcclusion = pb.float(1);
        scope.$l.occlusion = envLightStrength;
      }
      const customOcclusion = this.getAmbientOcclusionFactor(scope);
      if (customOcclusion) {
        scope.$l.customOcclusion = customOcclusion;
        scope.ambientOcclusion = pb.mul(scope.ambientOcclusion, scope.customOcclusion);
        scope.occlusion = pb.mul(scope.occlusion, scope.customOcclusion);
      }
      // See LitMaterial.getScreenAmbientOcclusion
      const screenAO = ctx.screenSpaceAO ? ShaderHelper.sampleScreenAO(scope) : null;
      if (screenAO) {
        // The occlusion map and the screen-space occlusion mostly see the same creases:
        // the stronger one wins rather than darkening them twice
        scope.ambientOcclusion = pb.min(scope.ambientOcclusion, screenAO);
        scope.occlusion = pb.mul(scope.ambientOcclusion, envLightStrength);
      }
      const hasOcclusion = this.hasOcclusionTexture() || !!customOcclusion || !!screenAO;
      scope.$l.NoV = pb.clamp(pb.dot(normal, viewVec), 0.0001, 1);
      // Irradiance already carries the environment strength; only specular takes it here.
      // The diffuse occlusion takes back the light bouncing in from the occluders, the
      // specular one goes by the clearance of the reflection lobe.
      if (hasOcclusion) {
        scope.$l.diffuseOcclusion = ShaderHelper.aoMultiBounce(scope, scope.ambientOcclusion, diffuseColor);
        scope.$l.specularOcclusion = ShaderHelper.specularOcclusion(
          scope,
          scope.NoV,
          roughness,
          scope.ambientOcclusion
        );
      } else {
        scope.$l.diffuseOcclusion = scope.ambientOcclusion;
        scope.$l.specularOcclusion = scope.ambientOcclusion;
      }
      // Light through the surface from behind: the sky light reaching its back comes through
      // it, so the irradiance at -N is wanted too, read in the same walk over the probes
      const subsurfaceColor = ctx.env!.light.envLight.hasIrradiance() ? this.getSubsurfaceColor(scope) : null;
      // The probes sampled once, for the sky's specular occlusion and the irradiance below,
      // unless the material has them sampled ahead
      const probes =
        this.getProbeSample(scope, viewVec) ??
        ctx.env!.light.envLight.sampleProbes(scope, normal, ctx, !!subsurfaceColor);
      // Darkens sky reflection where probes see little sky; not what SSR rays hit
      scope.$l.skySpecularOcclusion = ctx.env!.light.envLight.getSkySpecularOcclusion(
        scope,
        normal,
        scope.NoV,
        roughness,
        ctx,
        probes
      );
      return {
        NoV: scope.NoV,
        ambientOcclusion: hasOcclusion ? scope.ambientOcclusion : null,
        occlusion: scope.occlusion,
        diffuseOcclusion: scope.diffuseOcclusion,
        specularOcclusion: scope.specularOcclusion,
        skySpecularOcclusion: scope.skySpecularOcclusion,
        probes,
        subsurfaceColor
      };
    }
  } as unknown as T & { new (...args: any[]): IMixinPBRSurface };
  FEATURE_SPECULAR_AA = cls.defineFeature();
  return cls;
}
