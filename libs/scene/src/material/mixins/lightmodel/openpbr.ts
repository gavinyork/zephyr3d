import type { BindGroup, PBFunctionScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import type { Immutable } from '@zephyr3d/base';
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
  openPBRDielectricF90,
  openPBREnergyCompensation,
  openPBRFresnelDielectric,
  openPBRFresnelMetal,
  openPBRMetalEdge,
  openPBRModulateIor,
  openPBRRoughDiffuse,
  openPBRRoughDiffuseSetup
} from '../../../shaders/openpbr_bsdf';

/** Smallest roughness the highlight of a light is drawn with: a sharper one would not be seen */
const MIN_LIGHT_ROUGHNESS = 0.045;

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
  PBRLight(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    albedo: PBShaderExp,
    TBN: PBShaderExp,
    outRoughness?: PBShaderExp
  ): PBShaderExp;
  calculateCaptureColor(scope: PBInsideFunctionScope, albedo: PBShaderExp): PBShaderExp;
  captureSurface(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    albedo: PBShaderExp,
    TBN: PBShaderExp
  ): void;
} & TextureMixinInstanceTypes<['metalnessRoughness', 'specularColor']> &
  IMixinPBRSurface &
  IMixinLight;

/**
 * Lighting model of the OpenPBR Surface specification: a metal and a dielectric base mixed by the
 * metalness, the dielectric one a glossy coating over a diffuse body.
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
    mixinTextureProps('specularColor')
  );
  let FEATURE_DIFFUSE_ROUGHNESS = 0;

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
    constructor() {
      super();
      this.albedoColor = new Vector4(0.8, 0.8, 0.8, 1);
      this._baseMetalness = 0;
      this._specularRoughness = 0.3;
      this._specularColor = new Vector3(1, 1, 1);
      this._baseParams = new Vector4(1, 0, 1, 1.5);
      this.useFeature(FEATURE_DIFFUSE_ROUGHNESS, false);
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
      }
    }
    /**
     * Metalness and roughness of the surface, each times its channel of the texture
     *
     * @returns vec2
     */
    calculateMetalnessRoughness(scope: PBInsideFunctionScope, geometricNormal: PBShaderExp) {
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
      if (this.specularAntiAliasing) {
        scope.metalnessRoughness.y = pb.max(
          scope.metalnessRoughness.y,
          this.calculateGeometricRoughness(scope, geometricNormal)
        );
      }
      return pb.clamp(scope.metalnessRoughness, pb.vec2(0), pb.vec2(1)) as PBShaderExp;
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
          : [])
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
        [pb.vec3('baseColor'), pb.vec3('normal'), pb.vec3('viewVec'), pb.vec3('geometricNormal')],
        function () {
          this.$l.data = that.getSurfaceStruct(this)();
          this.$l.mr = that.calculateMetalnessRoughness(this, this.geometricNormal);
          this.$l.metalness = this.mr.x;
          this.data.roughness = this.mr.y;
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
          this.$l.dielectric = openPBRModulateIor(this, this.zBaseParams.w, this.specularWeight);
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
          this.$return(this.data);
        }
      );
      return scope.$g[funcName](albedo.rgb, normal, viewVec, TBN[2]) as PBShaderExp;
    }
    /** The colour that stands for the whole surface where one is all that is kept of it */
    calculateCaptureColor(scope: PBInsideFunctionScope, albedo: PBShaderExp) {
      const pb = scope.$builder;
      return pb.vec4(pb.mul(albedo.rgb, scope.zBaseParams.x), albedo.a) as PBShaderExp;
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
      scope.$l.captureMR = this.calculateMetalnessRoughness(scope, TBN[2]);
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
          this.$l.NoL = pb.clamp(pb.dot(this.normal, this.L), 0, 1);
          this.$if(pb.greaterThan(this.NoL, 0), function () {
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
            this.$l.VoH = pb.clamp(pb.dot(this.viewVec, this.H), 0, 1);
            this.$l.specularNoL = pb.clamp(pb.dot(this.normal, this.specularL), 0, 1);
            this.$l.lightRoughness = pb.max(this.data.roughness, MIN_LIGHT_ROUGHNESS);
            this.$l.alpha = pb.mul(this.lightRoughness, this.lightRoughness);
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
            this.$l.specular = pb.mul(
              this.fresnel,
              pb.mul(
                that.distributionGGX(this, this.NoH, this.alpha),
                that.visGGX(this, this.data.NoV, this.specularNoL, this.alpha),
                this.specularNoL,
                this.specularScale
              )
            );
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
            this.outColor = pb.add(
              this.outColor,
              pb.mul(this.lightColor, pb.add(this.diffuse, this.specular))
            );
          });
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
            const integrate = (matrix: PBShaderExp) =>
              this.Z_LTCEvaluateRect(
                this.normal,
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
              pb.mul(integrate(this.Minv), that.getRectSpecularScale(this))
            );
            this.$l.diffuse = pb.mul(
              this.data.diffuseAlbedo,
              integrate(pb.mat3(pb.vec3(1, 0, 0), pb.vec3(0, 1, 0), pb.vec3(0, 0, 1)))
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
          // What screen space reflections weight the radiance they find with
          this.$l.specularWeight = this.data.specularAlbedo;
          const envLight = ctx.env!.light.envLight;
          if (!ctx.drawEnvLight || (!envLight.hasRadiance() && !envLight.hasIrradiance())) {
            if (outRoughness) {
              this.outRoughness = pb.vec4(this.specularWeight, this.data.roughness);
            }
            return;
          }
          const { probes, diffuseOcclusion, specularOcclusion, skySpecularOcclusion } =
            that.prepareIndirectLighting(
              this,
              this.normal,
              this.viewVec,
              this.data.roughness,
              this.data.diffuseAlbedo
            );
          this.specularWeight = pb.mul(this.specularWeight, specularOcclusion);
          if (outRoughness) {
            this.outRoughness = pb.vec4(this.specularWeight, this.data.roughness);
          }
          // Left to the reflections in screen space where they add it, see MeshMaterial.receivesSSR
          const ssrResolvesSpecular = !!outRoughness && that.receivesSSR(ctx, that.pass);
          if (ssrResolvesSpecular && probes) {
            that.setSSRSpecularOcclusion(this, skySpecularOcclusion);
          }
          if (!ssrResolvesSpecular && envLight.hasRadiance()) {
            this.$l.radiance = envLight.getRadiance(
              this,
              pb.reflect(pb.neg(this.viewVec), this.normal),
              this.data.roughness
            );
            this.outColor = pb.add(
              this.outColor,
              pb.mul(
                this.radiance,
                this.specularWeight,
                pb.mul(
                  ShaderHelper.getEnvLightStrength(this),
                  ShaderHelper.getEnvLightSpecularStrength(this),
                  skySpecularOcclusion
                )
              )
            );
          }
          if (envLight.hasIrradiance()) {
            // Carries the strength of the environment already
            this.$l.irradiance = envLight.getIrradiance(this, this.normal, ctx, probes?.irradiance);
            this.outColor = pb.add(
              this.outColor,
              pb.mul(this.data.diffuseAlbedo, this.irradiance, diffuseOcclusion)
            );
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
      outRoughness?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = outRoughness ? 'Z_openPBRLight_R' : 'Z_openPBRLight';
      const baseLightPass = !that.drawContext.lightBlending;
      pb.func(
        funcName,
        [
          pb.vec3('worldPos'),
          pb.vec3('normal'),
          pb.mat3('TBN'),
          pb.vec3('viewVec'),
          pb.vec4('albedo'),
          ...(outRoughness ? [pb.vec4('outRoughness').out()] : [])
        ],
        function () {
          this.$l.surface = that.getSurface(this, this.albedo, this.normal, this.viewVec, this.TBN);
          this.$l.lightingColor = pb.vec3(0);
          if (baseLightPass) {
            this.lightingColor = that.calculateEmissiveColor(this);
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
      return (
        outRoughness
          ? scope.$g[funcName](worldPos, normal, TBN, viewVec, albedo, outRoughness)
          : scope.$g[funcName](worldPos, normal, TBN, viewVec, albedo)
      ) as PBShaderExp;
    }
  } as unknown as T & { new (...args: any[]): IMixinOpenPBR };
  FEATURE_DIFFUSE_ROUGHNESS = cls.defineFeature();
  return cls;
}
