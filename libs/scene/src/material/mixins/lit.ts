import type { BindGroup, PBFunctionScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import { REVERSE_Z } from '@zephyr3d/base';
import type { Nullable } from '@zephyr3d/base';
import {
  LIGHT_TYPE_DIRECTIONAL,
  LIGHT_TYPE_POINT,
  LIGHT_TYPE_RECT,
  LIGHT_TYPE_SPOT,
  RENDER_PASS_TYPE_LIGHT,
  RENDER_PASS_TYPE_CAPTURE
} from '../../values';
import type { DrawContext } from '../../render';
import type { MeshMaterial } from '../meshmaterial';
import { applyMaterialMixins } from '../meshmaterial';
import type { TextureMixinInstanceTypes } from './texture';
import { mixinTextureProps } from './texture';

/** Passes the normal map is sampled in: shading, and capturing the surface for impostors */
function usesNormalTexture(renderPassType: number) {
  return renderPassType === RENDER_PASS_TYPE_LIGHT || renderPassType === RENDER_PASS_TYPE_CAPTURE;
}
import type { IMixinAlbedoColor } from './albedocolor';
import { mixinAlbedoColor } from './albedocolor';
import { ShaderHelper } from '../shader/helper';
import { defineLTCEdgeFunctions } from '../../shaders/ltc_rect';

/**
 * Interface for light mixin
 * @public
 */
export type IMixinLight = {
  normalScale: number;
  normalFlipY: boolean;
  normalMapMode: 'tangent-space' | 'object-space';
  doubleSidedLighting: boolean;
  receivesWaterCaustics(): boolean;
  receivesCloudShadow(): boolean;
  needCalculateEnvLight(): boolean;
  getUniformNormalScale(scope: PBInsideFunctionScope): PBShaderExp;
  getEnvLightIrradiance(
    scope: PBInsideFunctionScope,
    normal: PBShaderExp,
    probeIrradiance?: PBShaderExp
  ): PBShaderExp;
  getEnvLightRadiance(
    scope: PBInsideFunctionScope,
    reflectVec: PBShaderExp,
    roughness: PBShaderExp
  ): PBShaderExp;
  getScreenAmbientOcclusion(scope: PBInsideFunctionScope): Nullable<PBShaderExp>;
  calculateViewVector(scope: PBInsideFunctionScope, worldPos: PBShaderExp): PBShaderExp;
  calculateReflectionVector(
    scope: PBInsideFunctionScope,
    normal: PBShaderExp,
    viewVec: PBShaderExp
  ): PBShaderExp;
  calculateTBN(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    worldNormal?: PBShaderExp,
    worldTangent?: PBShaderExp,
    worldBinormal?: PBShaderExp
  ): PBShaderExp;
  calculateNormal(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    worldNormal?: PBShaderExp,
    worldTangent?: PBShaderExp,
    worldBinormal?: PBShaderExp
  ): PBShaderExp;
  calculateNormalAndTBN(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    worldNormal?: PBShaderExp,
    worldTangent?: PBShaderExp,
    worldBinormal?: PBShaderExp
  ): PBShaderExp;
  lightTypeUsed(type: number): boolean;
  branchOnRectLight(
    scope: PBInsideFunctionScope,
    type: PBShaderExp,
    rect: (this: PBInsideFunctionScope) => void,
    punctual: (this: PBInsideFunctionScope) => void
  ): void;
  calculateLightAttenuation(
    scope: PBInsideFunctionScope,
    type: PBShaderExp,
    worldPos: PBShaderExp,
    posRange: PBShaderExp,
    dirCutoff: PBShaderExp,
    extra?: PBShaderExp,
    punctual?: boolean
  ): PBShaderExp;
  calculateLightDirection(
    scope: PBInsideFunctionScope,
    type: PBShaderExp,
    worldPos: PBShaderExp,
    posRange: PBShaderExp,
    dirCutoff: PBShaderExp,
    extra?: PBShaderExp,
    punctual?: boolean
  ): PBShaderExp;
  calculateShadow(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    worldNormal: PBShaderExp,
    NoL: PBShaderExp
  ): PBShaderExp;
  forEachLight(
    scope: PBInsideFunctionScope,
    callback: (
      this: PBInsideFunctionScope,
      type: PBShaderExp,
      posRange: PBShaderExp,
      dirCutoff: PBShaderExp,
      colorIntensity: PBShaderExp,
      extra: PBShaderExp,
      shadow: boolean,
      thickness: PBShaderExp,
      unshadowedColorIntensity: PBShaderExp,
      shadowMask: PBShaderExp
    ) => void
  ): void;
} & TextureMixinInstanceTypes<['normal']> &
  IMixinAlbedoColor;

/** A light type branch: the value of a light of one of `types`. */
type LightTypeBranch = {
  types: number[];
  value: (this: PBInsideFunctionScope) => PBShaderExp;
};

/**
 * Returns, in a function taking `lightType`, the value of the branch for it. The last branch
 * stands for whatever type the others leave, so it carries no test.
 */
function returnByLightType(scope: PBInsideFunctionScope, branches: LightTypeBranch[]) {
  const pb = scope.$builder;
  branches.forEach((branch, i) => {
    if (i === branches.length - 1) {
      scope.$return(branch.value.call(scope));
    } else {
      scope.$if(
        branch.types.map((t) => pb.equal(scope.lightType, t)).reduce((a, b) => pb.or(a, b)),
        function () {
          this.$return(branch.value.call(this));
        }
      );
    }
  });
}

/**
 * The branches of the light types reaching the shader, or all of them where none does.
 */
function usedLightTypeBranches(
  material: { lightTypeUsed(type: number): boolean },
  branches: LightTypeBranch[]
) {
  const used = branches.filter((branch) => branch.types.some((t) => material.lightTypeUsed(t)));
  return used.length > 0 ? used : branches;
}

/**
 * Light mixin
 * @param BaseCls - class to mix in
 * @returns Mixed class
 * @public
 */
export function mixinLight<T extends typeof MeshMaterial>(BaseCls: T) {
  if ((BaseCls as any).lightMixed) {
    return BaseCls as T & { new (...args: any[]): IMixinLight };
  }
  const S = applyMaterialMixins(BaseCls, mixinAlbedoColor, mixinTextureProps('normal'));
  let FEATURE_DOUBLE_SIDED_LIGHTING = 0;
  let FEATURE_OBJECT_SPACE_NORMALMAP = 0;
  const cls = class extends S {
    static readonly lightMixed = true;
    private _normalScale: number;
    private _normalFlipY: boolean;
    constructor() {
      super();
      this._normalScale = 1;
      this._normalFlipY = false;
      this.useFeature(FEATURE_DOUBLE_SIDED_LIGHTING, true);
    }
    copyFrom(other: this) {
      super.copyFrom(other);
      this.normalScale = other.normalScale;
      this.normalFlipY = other.normalFlipY;
      this.normalMapMode = other.normalMapMode;
      this.doubleSidedLighting = other.doubleSidedLighting;
    }
    get normalScale() {
      return this._normalScale;
    }
    set normalScale(val) {
      if (val !== this._normalScale) {
        this._normalScale = val;
        this.uniformChanged();
      }
    }
    get normalFlipY() {
      return this._normalFlipY;
    }
    set normalFlipY(val) {
      const flip = !!val;
      if (flip !== this._normalFlipY) {
        this._normalFlipY = flip;
        this.uniformChanged();
      }
    }
    get normalMapMode() {
      return this.featureUsed<'tangent-space' | 'object-space'>(FEATURE_OBJECT_SPACE_NORMALMAP);
    }
    set normalMapMode(val) {
      this.useFeature(FEATURE_OBJECT_SPACE_NORMALMAP, val);
    }
    /** true if double sided lighting is used */
    get doubleSidedLighting() {
      return this.featureUsed<boolean>(FEATURE_DOUBLE_SIDED_LIGHTING);
    }
    set doubleSidedLighting(val) {
      this.useFeature(FEATURE_DOUBLE_SIDED_LIGHTING, !!val);
    }
    /**
     * Calculates the normalized vector from world coordinates to the viewpoint.
     *
     * @param scope - Shader scope
     *
     * @returns The view vector
     */
    calculateViewVector(scope: PBInsideFunctionScope, worldPos: PBShaderExp) {
      const pb = scope.$builder;
      return pb.normalize(pb.sub(ShaderHelper.getCameraPosition(scope), worldPos.xyz));
    }
    /**
     * Calculate the reflection vector of the view vector with respect to the normal.
     *
     * @param scope - Shader scope
     * @param normal - Surface normal
     * @param viewVec - The view vector
     * @returns The reflection vector
     */
    calculateReflectionVector(scope: PBInsideFunctionScope, normal: PBShaderExp, viewVec: PBShaderExp) {
      const pb = scope.$builder;
      return pb.reflect(pb.neg(viewVec), normal);
    }
    /**
     * Calculate the normal vector for current fragment
     * @param scope - The shader scope
     * @returns Normal vector for current fragment
     */
    calculateNormal(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      worldNormal?: PBShaderExp,
      worldTangent?: PBShaderExp,
      worldBinormal?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const args: PBShaderExp[] = [worldPos];
      const params: PBShaderExp[] = [pb.vec3('worldPos')];
      let funcName = 'Z_calculateNormal';
      if (worldNormal) {
        params.push(pb.vec3('worldNormal'));
        args.push(worldNormal);
        funcName += '_N';
        if (worldTangent && worldBinormal) {
          params.push(pb.vec3('worldTangent'), pb.vec3('worldBinormal'));
          args.push(worldTangent, worldBinormal);
          funcName += '_T';
        }
      }
      pb.func(funcName, params, function () {
        this.$l.uv = that.hasNormalTexture()
          ? (that.getNormalTexCoord(this) ?? pb.vec2(0))
          : that.hasAlbedoTexture()
            ? (that.getAlbedoTexCoord(this) ?? pb.vec2(0))
            : pb.vec2(0);
        this.$l.TBN = that.calculateTBN(
          this,
          this.worldPos,
          this.worldNormal,
          this.worldTangent,
          this.worldBinormal
        );
        if (usesNormalTexture(that.drawContext.renderPass!.type) && that.hasNormalTexture()) {
          if (that.normalMapMode === 'object-space') {
            const pixel = pb.sub(
              pb.mul(
                ShaderHelper.sampleMaterialTexture(this, that.getNormalTextureUniform(this), this.uv).rgb,
                2
              ),
              pb.vec3(1)
            );
            const normalTex = pb.mul(
              pixel,
              pb.vec3(this.zNormalScale, pb.mul(this.zNormalScale, this.zNormalYSign), 1)
            );
            this.$return(pb.normalize(normalTex));
          } else {
            const pixel = pb.sub(
              pb.mul(
                ShaderHelper.sampleMaterialTexture(this, that.getNormalTextureUniform(this), this.uv).rgb,
                2
              ),
              pb.vec3(1)
            );
            const normalTex = pb.mul(
              pixel,
              pb.vec3(this.zNormalScale, pb.mul(this.zNormalScale, this.zNormalYSign), 1)
            );
            this.$return(pb.normalize(pb.mul(this.TBN, normalTex)));
          }
        } else {
          this.$return(this.TBN[2]);
        }
      });
      return pb.getGlobalScope()[funcName](...args) as PBShaderExp;
    }
    /**
     * Normal scale uniform
     * @return Normal scale uniform
     */
    getUniformNormalScale(scope: PBInsideFunctionScope) {
      return scope.zNormalScale as PBShaderExp;
    }
    /**
     * Calculate the normal vector for current fragment
     *
     * @param scope - The shader scope
     * @returns Structure that contains normal vector and TBN matrix
     */
    calculateNormalAndTBN(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      worldNormal?: PBShaderExp,
      worldTangent?: PBShaderExp,
      worldBinormal?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const NormalStruct = pb.defineStruct([pb.mat3('TBN'), pb.vec3('normal')]);
      const that = this;
      const args: PBShaderExp[] = [worldPos.xyz];
      const params: PBShaderExp[] = [pb.vec3('worldPos')];
      let funcName = 'Z_calculateNormalAndTBN';
      if (worldNormal) {
        params.push(pb.vec3('worldNormal'));
        args.push(worldNormal);
        funcName += '_N';
        if (worldTangent && worldBinormal) {
          params.push(pb.vec3('worldTangent'), pb.vec3('worldBinormal'));
          args.push(worldTangent, worldBinormal);
          funcName += '_T';
        }
      }
      pb.func(funcName, params, function () {
        this.$l.uv = that.hasNormalTexture()
          ? (that.getNormalTexCoord(this) ?? pb.vec2(0))
          : that.hasAlbedoTexture()
            ? (that.getAlbedoTexCoord(this) ?? pb.vec2(0))
            : pb.vec2(0);
        this.$l.TBN = that.calculateTBN(
          this,
          this.worldPos,
          this.worldNormal,
          this.worldTangent,
          this.worldBinormal
        );
        if (usesNormalTexture(that.drawContext.renderPass!.type) && that.hasNormalTexture()) {
          if (that.normalMapMode === 'object-space') {
            const pixel = pb.sub(
              pb.mul(
                ShaderHelper.sampleMaterialTexture(this, that.getNormalTextureUniform(this), this.uv).rgb,
                2
              ),
              pb.vec3(1)
            );
            const normalTex = pb.mul(
              pixel,
              pb.vec3(this.zNormalScale, pb.mul(this.zNormalScale, this.zNormalYSign), 1)
            );
            this.$return(NormalStruct(this.TBN, pb.normalize(normalTex)));
          } else {
            const pixel = pb.sub(
              pb.mul(
                ShaderHelper.sampleMaterialTexture(this, that.getNormalTextureUniform(this), this.uv).rgb,
                2
              ),
              pb.vec3(1)
            );
            const normalTex = pb.mul(
              pixel,
              pb.vec3(this.zNormalScale, pb.mul(this.zNormalScale, this.zNormalYSign), 1)
            );
            this.$return(NormalStruct(this.TBN, pb.normalize(pb.mul(this.TBN, normalTex))));
          }
        } else {
          this.$return(NormalStruct(this.TBN, this.TBN[2]));
        }
      });
      return pb.getGlobalScope()[funcName](...args) as PBShaderExp;
    }
    /**
     * Calculate the TBN matrix
     *
     * @param scope - The shader scope
     * @returns TBN matrix
     */
    calculateTBN(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      worldNormal?: PBShaderExp,
      worldTangent?: PBShaderExp,
      worldBinormal?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const args: PBShaderExp[] = [worldPos.xyz];
      const params: PBShaderExp[] = [pb.vec3('worldPos')];
      let funcName = 'Z_calculateTBN';
      if (worldNormal) {
        params.push(pb.vec3('worldNormal'));
        args.push(worldNormal);
        funcName += '_N';
        if (worldTangent && worldBinormal) {
          params.push(pb.vec3('worldTangent'), pb.vec3('worldBinormal'));
          args.push(worldTangent, worldBinormal);
          funcName += '_T';
        }
      }
      pb.func(funcName, params, function () {
        const posW = this.worldPos;
        this.$l.uv = that.hasNormalTexture()
          ? (that.getNormalTexCoord(this) ?? pb.vec2(0))
          : that.hasAlbedoTexture()
            ? (that.getAlbedoTexCoord(this) ?? pb.vec2(0))
            : pb.vec2(0);
        this.$l.TBN = pb.mat3();
        if (!worldNormal) {
          this.$l.uv_dx = pb.dpdx(pb.vec3(this.uv, 0));
          this.$l.uv_dy = pb.dpdy(pb.vec3(this.uv, 0));
          this.$if(
            pb.lessThanEqual(pb.add(pb.length(this.uv_dx), pb.length(this.uv_dy)), 0.000001),
            function () {
              this.uv_dx = pb.vec3(1, 0, 0);
              this.uv_dy = pb.vec3(0, 1, 0);
            }
          );
          // t is normalized below, so any positive scale on t_ is irrelevant.
          // Multiplying by sign(det) instead of dividing by det yields the same
          // direction while staying finite when the screen space UV jacobian
          // degenerates (silhouettes, folds, collapsed UV shells), where the
          // division used to produce Inf and then NaN through the subtraction.
          this.$l.det = pb.sub(pb.mul(this.uv_dx.x, this.uv_dy.y), pb.mul(this.uv_dx.y, this.uv_dy.x));
          this.$l.t_ = pb.mul(
            pb.sub(pb.mul(pb.dpdx(posW), this.uv_dy.y), pb.mul(pb.dpdy(posW), this.uv_dx.y)),
            pb.sign(this.det)
          );
          this.$l.ng = pb.normalize(pb.cross(pb.dpdx(posW), pb.dpdy(posW)));
          // Normalize before the gram-schmidt step so the degeneracy test below
          // is scale independent: the rejection length is then sin(angle) of t_
          // against the normal.
          this.$l.tn = pb.div(this.t_, pb.max(pb.length(this.t_), 1e-20));
          this.$l.tRaw = pb.sub(this.tn, pb.mul(this.ng, pb.dot(this.ng, this.tn)));
          this.$l.tAxis = pb.vec3(1, 0, 0);
          this.$if(pb.greaterThan(pb.abs(this.ng.x), 0.9), function () {
            this.tAxis = pb.vec3(0, 1, 0);
          });
          this.$if(pb.lessThan(pb.dot(this.tRaw, this.tRaw), 1e-8), function () {
            // t_ vanished or is parallel to the normal: no tangent can be
            // recovered from the derivatives, so pick an arbitrary orthogonal
            // one. The normal map detail is misoriented on those few pixels,
            // but the frame stays finite instead of turning the fragment black.
            this.tRaw = pb.sub(this.tAxis, pb.mul(this.ng, pb.dot(this.ng, this.tAxis)));
          });
          this.$l.t = pb.normalize(this.tRaw);
          this.$l.b = pb.cross(this.ng, this.t);
          if (that.doubleSidedLighting && that.cullMode !== 'back') {
            this.$if(pb.not(this.$builtins.frontFacing), function () {
              this.t = pb.mul(this.t, -1);
              this.b = pb.mul(this.b, -1);
              this.ng = pb.mul(this.ng, -1);
            });
          }
          this.TBN = pb.mat3(this.t, this.b, this.ng);
        } else if (!worldTangent) {
          this.$l.uv_dx = pb.dpdx(pb.vec3(this.uv, 0));
          this.$l.uv_dy = pb.dpdy(pb.vec3(this.uv, 0));
          this.$if(
            pb.lessThanEqual(pb.add(pb.length(this.uv_dx), pb.length(this.uv_dy)), 0.000001),
            function () {
              this.uv_dx = pb.vec3(1, 0, 0);
              this.uv_dy = pb.vec3(0, 1, 0);
            }
          );
          // See the comment in the branch above: sign(det) replaces the
          // unguarded division that produced NaN tangents on degenerate screen
          // space UV jacobians.
          this.$l.det = pb.sub(pb.mul(this.uv_dx.x, this.uv_dy.y), pb.mul(this.uv_dx.y, this.uv_dy.x));
          this.$l.t_ = pb.mul(
            pb.sub(pb.mul(pb.dpdx(posW), this.uv_dy.y), pb.mul(pb.dpdy(posW), this.uv_dx.y)),
            pb.sign(this.det)
          );
          this.$l.ng = pb.normalize(this.worldNormal);
          this.$l.tn = pb.div(this.t_, pb.max(pb.length(this.t_), 1e-20));
          this.$l.tRaw = pb.sub(this.tn, pb.mul(this.ng, pb.dot(this.ng, this.tn)));
          this.$l.tAxis = pb.vec3(1, 0, 0);
          this.$if(pb.greaterThan(pb.abs(this.ng.x), 0.9), function () {
            this.tAxis = pb.vec3(0, 1, 0);
          });
          this.$if(pb.lessThan(pb.dot(this.tRaw, this.tRaw), 1e-8), function () {
            this.tRaw = pb.sub(this.tAxis, pb.mul(this.ng, pb.dot(this.ng, this.tAxis)));
          });
          this.$l.t = pb.normalize(this.tRaw);
          this.$l.b = pb.cross(this.ng, this.t);
          if (that.doubleSidedLighting && that.cullMode !== 'back') {
            this.$if(pb.not(this.$builtins.frontFacing), function () {
              this.t = pb.mul(this.t, -1);
              this.b = pb.mul(this.b, -1);
              this.ng = pb.mul(this.ng, -1);
            });
          }
          this.TBN = pb.mat3(this.t, this.b, this.ng);
        } else {
          this.$l.ng = pb.normalize(this.worldNormal);
          this.$l.t = pb.normalize(this.worldTangent);
          this.$l.b = pb.normalize(this.worldBinormal);
          if (that.doubleSidedLighting && that.cullMode !== 'back') {
            this.$if(pb.not(this.$builtins.frontFacing), function () {
              this.t = pb.mul(this.t, -1);
              this.b = pb.mul(this.b, -1);
              this.ng = pb.mul(this.ng, -1);
            });
          }
          this.TBN = pb.mat3(this.t, this.b, this.ng);
        }
        this.$return(this.TBN);
      });
      return pb.getGlobalScope()[funcName](...args) as PBShaderExp;
    }
    /**
     * {@inheritDoc MeshMaterial.applyUniformsValues}
     * @override
     */
    applyUniformValues(bindGroup: BindGroup, ctx: DrawContext, pass: number) {
      super.applyUniformValues(bindGroup, ctx, pass);
      if (usesNormalTexture(ctx.renderPass!.type)) {
        if (this.hasNormalTexture()) {
          bindGroup.setValue('zNormalScale', this._normalScale);
          bindGroup.setValue('zNormalYSign', this._normalFlipY ? -1 : 1);
        }
      }
    }
    /**
     * Check if the environment lighting should be calculated.
     *
     * @returns true Environment lighting should be calculated, otherwise false
     */
    needCalculateEnvLight() {
      return this.drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT && this.drawContext.drawEnvLight;
    }
    /**
     * Get irradiance of current environment light
     *
     * @remarks
     * Darkened by the screen-space ambient occlusion where the frame has it, see
     * {@link LitMaterial.getScreenAmbientOcclusion}.
     *
     * @param scope - Shader scope
     * @param normal - Fragment normal vector
     * @param probeIrradiance - The probe volume's irradiance and coverage along `normal`, if
     *   sampled already, see EnvironmentLighting.sampleProbesAlong
     *
     * @returns Irradiance of current environment light of type vec3
     */
    getEnvLightIrradiance(scope: PBInsideFunctionScope, normal: PBShaderExp, probeIrradiance?: PBShaderExp) {
      if (!this.needCalculateEnvLight()) {
        console.warn('getEnvLightIrradiance(): No need to calculate environment lighting');
        return scope.$builder.vec3(0);
      }
      if (!this.drawContext.env!.light.envLight.hasIrradiance()) {
        return scope.$builder.vec3(0);
      }
      // Already scaled by the environment strength; see EnvironmentLighting.getIrradiance
      const irradiance = this.drawContext.env!.light.envLight.getIrradiance(
        scope,
        normal,
        this.drawContext,
        probeIrradiance
      ).rgb as PBShaderExp;
      const ao = this.getScreenAmbientOcclusion(scope);
      return ao ? scope.$builder.mul(irradiance, ao) : irradiance;
    }
    /**
     * Get Radiance of current environment light
     *
     * @param scope - Shader scope
     * @param reflectVec - The reflection vector
     * @param roughness - Roughness value of current fragment
     *
     * @returns Radiance of current environment light of type vec3
     */
    getEnvLightRadiance(scope: PBInsideFunctionScope, reflectVec: PBShaderExp, roughness: PBShaderExp) {
      if (!this.needCalculateEnvLight()) {
        console.warn('getEnvLightRadiance(): No need to calculate environment lighting');
        return scope.$builder.vec3(0);
      }
      if (!this.drawContext.env!.light.envLight.hasRadiance()) {
        return scope.$builder.vec3(0);
      }
      const radiance = scope.$builder.mul(
        this.drawContext.env!.light.envLight.getRadiance(scope, reflectVec, roughness)!.rgb,
        ShaderHelper.getEnvLightStrength(scope),
        ShaderHelper.getEnvLightSpecularStrength(scope)
      ) as PBShaderExp;
      const ao = this.getScreenAmbientOcclusion(scope);
      return ao ? scope.$builder.mul(radiance, ao) : radiance;
    }
    /**
     * Screen-space ambient occlusion at the fragment, or null when the pass has none.
     *
     * @remarks
     * Computed ahead of the light pass from the depth prepass (GTAO, see Camera.SSAO), it darkens
     * the indirect light only: the environment and probe GI, and the lights casting no shadow
     * (see {@link LitMaterial.forEachLight}). Read through
     * {@link LitMaterial.getEnvLightIrradiance} and {@link LitMaterial.getEnvLightRadiance}
     * already; a material shading its environment light by other means applies it itself.
     *
     * @param scope - Shader scope
     * @returns The visibility, 1 where unoccluded, of type float, or null.
     */
    getScreenAmbientOcclusion(scope: PBInsideFunctionScope): Nullable<PBShaderExp> {
      return this.needCalculateEnvLight() && this.drawContext.screenSpaceAO
        ? ShaderHelper.sampleScreenAO(scope)
        : null;
    }
    /**
     * Checks if shadow should be computed
     *
     * @returns true if shadow should be computed, other wise false
     */
    protected needCalculateShadow() {
      return (
        this.drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT && !!this.drawContext.currentShadowLight
      );
    }
    /**
     * Calculates shadow of current fragment
     *
     * @param scope - Shader scope
     * @param worldPos - World space position of current fragment
     * @param worldNormal - World space normal of current fragment, used for normal
     * offset bias. Pass the interpolated vertex normal rather than the normal
     * mapped shading normal: a normal map would push the shadow lookup along
     * high frequency directions and reintroduce the noise the offset removes.
     * @param NoL - NdotL vector
     * @returns Shadow of current fragment, 1 means no shadow and 0 means full shadowed.
     */
    calculateShadow(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      worldNormal: PBShaderExp,
      NoL: PBShaderExp
    ) {
      const pb = scope.$builder;
      if (!this.needCalculateShadow()) {
        console.warn('calculateShadow(): No need to calculate shadow');
        return pb.float(1);
      }
      return ShaderHelper.calculateShadow(scope, worldPos, worldNormal, NoL, this.drawContext);
    }
    /**
     * Whether this material's fragments are lit through water and so pick up the
     * water caustics.
     *
     * True for ordinary surfaces, which may sit under a water body. A water
     * surface itself must override this to false: the caustic lookup decides
     * whether a fragment is submerged by comparing its own height against the
     * displaced surface height on its *sun ray*, and those are two different
     * points on the water unless the sun is exactly overhead. Under a tilted sun
     * every water fragment has some other part of the surface upstream of it, so
     * a fragment in a trough is read as being under the crest up-sun of it and
     * gets the caustic pattern - whose peaks are well above 1 - painted onto the
     * water as bright blotches that swim with the waves.
     *
     * Only the sampling is gated, not the uniform declarations: the caustic
     * uniforms live in the pass-wide global bind group, whose layout is built
     * once per {@link DrawContext.renderPassHash} and shared by every material
     * drawn in that pass, so it cannot vary per material.
     *
     * @returns True when the water caustics modulate this material's lighting.
     */
    receivesWaterCaustics(): boolean {
      return true;
    }
    /**
     * Whether the volumetric cloud shadow darkens the sun's light on this
     * material.
     *
     * True for ordinary surfaces. A material that already binds nearly every
     * texture unit a device offers can override this to drop the cloud shadow
     * map on such a device. As with {@link IMixinLight.receivesWaterCaustics},
     * only the sampling is gated: the uniforms stay declared in the pass-wide
     * global bind group, and a sampler the shader never reads takes no unit.
     *
     * @returns True when the cloud shadow modulates this material's sunlight.
     */
    receivesCloudShadow(): boolean {
      return true;
    }
    private getClusterIndex(scope: PBInsideFunctionScope, fragCoord: PBShaderExp) {
      const pb = scope.$builder;
      const funcName = 'lm_getClusterIndex';
      pb.func(funcName, [pb.vec3('fragCoord')], function () {
        const clusterParams = ShaderHelper.getClusterParams(this);
        const countParams = ShaderHelper.getCountParams(this);
        // Slice = t * scale + bias, with t = log2(view depth) for perspective (exponential
        // slices) and the view depth itself for orthographic (linear slices), matching the
        // index pass. Orthographic device depth is linear between near and far.
        this.$l.sliceDepth = pb.float();
        this.$if(pb.notEqual(ShaderHelper.getClusterOrthographic(this), 0), function () {
          const nearFar = ShaderHelper.getCameraParams(this);
          this.sliceDepth = REVERSE_Z
            ? pb.mix(nearFar.y, nearFar.x, this.fragCoord.z)
            : pb.mix(nearFar.x, nearFar.y, this.fragCoord.z);
        }).$else(function () {
          this.sliceDepth = pb.log2(ShaderHelper.nonLinearDepthToLinear(this, this.fragCoord.z));
        });
        // Depth at (or jittered past) the far plane would land in slice countParams.z, one past
        // the last row of the index texture, so clamp both ends. Clamped as float before the int
        // conversion because GLSL ES 1.0 has no integer clamp.
        this.$l.zTile = pb.int(
          pb.clamp(
            pb.add(pb.mul(this.sliceDepth, clusterParams.z), clusterParams.w),
            0,
            pb.sub(pb.float(countParams.z), 1)
          )
        );
        // fragCoord holds pixel centers (n + 0.5); flipping to the top-down tile space of the
        // index pass is H - fragCoord.y, with no extra -1 that would shift tile rows by a pixel.
        this.$l.f = pb.vec2(this.fragCoord.x, pb.sub(clusterParams.y, this.fragCoord.y));
        this.$l.xyTile = pb.ivec2(
          pb.clamp(
            pb.div(this.f, pb.div(clusterParams.xy, pb.vec2(countParams.xy))),
            pb.vec2(0),
            pb.sub(pb.vec2(countParams.xy), pb.vec2(1))
          )
        );
        this.$return(pb.ivec3(this.xyTile, this.zTile));
      });
      return pb.getGlobalScope()[funcName](fragCoord);
    }
    protected calculatePointLightAttenuation(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      posRange: PBShaderExp
    ) {
      const pb = scope.$builder;
      const funcName = 'Z_calculatePointLightAttenuation';
      pb.func(funcName, [pb.vec3('worldPos'), pb.vec4('posRange')], function () {
        this.$l.d = pb.sub(this.worldPos, this.posRange.xyz);
        this.$l.dist2 = pb.dot(this.d, this.d);
        this.$l.lightAtten = pb.div(1, pb.max(this.dist2, 0.0001));
        this.$l.range2 = pb.mul(this.posRange.w, this.posRange.w);
        this.$l.f = pb.div(this.dist2, pb.max(this.range2, 0.0001));
        this.$l.f2 = pb.clamp(pb.sub(1, pb.mul(this.f, this.f)), 0, 1);
        this.$return(pb.mul(this.lightAtten, pb.mul(this.f2, this.f2)));
      });
      return pb.getGlobalScope()[funcName](worldPos, posRange);
    }
    protected calculateSpotLightAttenuation(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      posRange: PBShaderExp,
      dirCutoff: PBShaderExp,
      angleScaleOffset?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const physical = this.drawContext.scene.lightingMode === 'physical';
      // The two modes emit different cone-attenuation bodies, so they must not share a cached
      // function under one name.
      const funcName = physical
        ? 'Z_calculateSpotLightAttenuationPhysical'
        : 'Z_calculateSpotLightAttenuation';
      pb.func(
        funcName,
        [pb.vec3('worldPos'), pb.vec4('posRange'), pb.vec4('dirCutoff'), pb.vec2('angleScaleOffset')],
        function () {
          // The point light's distance falloff in both modes: inverse square with the windowing
          // to the range, so a spot and a point light of one intensity light a surface alike
          this.$l.falloff = that.calculatePointLightAttenuation(this, this.worldPos, this.posRange);
          this.$l.cd = pb.dot(pb.normalize(pb.sub(this.worldPos, this.posRange.xyz)), this.dirCutoff.xyz);
          if (physical) {
            // Filament's getAngleAttenuation: saturate(cd * scale + offset) squared. The scale/offset
            // pair is derived CPU-side from the cone half-angles and already guards inner == outer.
            this.$l.spotFactor = pb.clamp(
              pb.add(pb.mul(this.cd, this.angleScaleOffset.x), this.angleScaleOffset.y),
              0,
              1
            );
            this.spotFactor = pb.mul(this.spotFactor, this.spotFactor);
          } else {
            this.$l.spotFactor = pb.smoothStep(this.dirCutoff.w, pb.mix(this.dirCutoff.w, 1, 0.5), this.cd);
          }
          this.$return(pb.mul(this.spotFactor, this.falloff));
        }
      );
      const resolvedScaleOffset = physical && angleScaleOffset ? angleScaleOffset : pb.vec2(0);
      return pb.getGlobalScope()[funcName](worldPos, posRange, dirCutoff, resolvedScaleOffset);
    }
    /**
     * A rect light reduced to one direction and one magnitude, for BxDFs that
     * have no area-light integration of their own.
     *
     * @internal
     */
    protected calculateRectLightVectorIrradiance(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      posRange: PBShaderExp,
      axisX: PBShaderExp,
      axisY: PBShaderExp
    ): PBShaderExp {
      const pb = scope.$builder;
      defineLTCEdgeFunctions(scope);
      pb.func(
        'Z_rectLightVectorIrradiance',
        [pb.vec3('worldPos'), pb.vec4('posRange'), pb.vec3('ax'), pb.vec3('ay')],
        function () {
          this.$l.toCenter = pb.sub(this.posRange.xyz, this.worldPos);
          this.$l.dist = pb.length(this.toCenter);
          this.$l.centerDir = pb.div(this.toCenter, pb.max(this.dist, 1e-6));
          this.$l.planeNormal = pb.cross(this.ax, this.ay);
          // The rect emits along -(ax x ay), so a lit point lies on that side of
          // it, where the vector back to the centre points along +(ax x ay).
          this.$if(
            pb.or(
              pb.lessThan(pb.dot(this.planeNormal, this.planeNormal), 1e-12),
              pb.lessThanEqual(pb.dot(this.planeNormal, this.toCenter), 0)
            ),
            function () {
              this.$return(pb.vec4(this.centerDir, 0));
            }
          );
          this.$l.v0 = pb.normalize(pb.sub(pb.sub(this.toCenter, this.ax), this.ay));
          this.$l.v1 = pb.normalize(pb.sub(pb.add(this.toCenter, this.ax), this.ay));
          this.$l.v2 = pb.normalize(pb.add(pb.add(this.toCenter, this.ax), this.ay));
          this.$l.v3 = pb.normalize(pb.add(pb.sub(this.toCenter, this.ax), this.ay));
          this.$l.F = pb.add(
            this.Z_LTCIntegrateEdgeVec(this.v0, this.v1),
            this.Z_LTCIntegrateEdgeVec(this.v1, this.v2),
            this.Z_LTCIntegrateEdgeVec(this.v2, this.v3),
            this.Z_LTCIntegrateEdgeVec(this.v3, this.v0)
          );
          this.$l.len = pb.length(this.F);
          this.$if(pb.lessThan(this.len, 1e-8), function () {
            this.$return(pb.vec4(this.centerDir, 0));
          });
          this.$l.falloff = pb.float(1);
          this.$if(pb.greaterThan(this.posRange.w, 0), function () {
            this.falloff = pb.sub(1, pb.smoothStep(pb.mul(this.posRange.w, 0.9), this.posRange.w, this.dist));
          });
          this.$return(pb.vec4(pb.div(this.F, this.len), pb.mul(this.len, this.falloff)));
        }
      );
      return pb.getGlobalScope().Z_rectLightVectorIrradiance(worldPos, posRange, axisX, axisY);
    }
    /**
     * Whether a light of `type` can reach the shader being built: false for the types no light
     * of the light pass has, whose code the shader leaves out.
     */
    lightTypeUsed(type: number) {
      const mask = this.drawContext?.lightTypeMask;
      return mask === undefined || (mask & (1 << type)) !== 0;
    }
    /**
     * Emits `rect` for a rect light and `punctual` for the other types, without the test or
     * either branch where the light pass has lights of one side only.
     */
    branchOnRectLight(
      scope: PBInsideFunctionScope,
      type: PBShaderExp,
      rect: (this: PBInsideFunctionScope) => void,
      punctual: (this: PBInsideFunctionScope) => void
    ) {
      const pb = scope.$builder;
      const rectLights = this.lightTypeUsed(LIGHT_TYPE_RECT);
      const punctualLights =
        this.lightTypeUsed(LIGHT_TYPE_DIRECTIONAL) ||
        this.lightTypeUsed(LIGHT_TYPE_POINT) ||
        this.lightTypeUsed(LIGHT_TYPE_SPOT);
      if (rectLights && punctualLights) {
        scope.$if(pb.equal(type, LIGHT_TYPE_RECT), rect).$else(punctual);
      } else if (rectLights) {
        rect.call(scope);
      } else {
        punctual.call(scope);
      }
    }
    calculateLightAttenuation(
      scope: PBInsideFunctionScope,
      type: PBShaderExp,
      worldPos: PBShaderExp,
      posRange: PBShaderExp,
      dirCutoff: PBShaderExp,
      extra?: PBShaderExp,
      punctual = false
    ) {
      const pb = scope.$builder;
      const that = this;
      const physical = this.drawContext.scene.lightingMode === 'physical';
      // Branches rather than a $choice, which would evaluate every light type's
      // attenuation - the rect's vector form factor included - for every light.
      // Named per mode because the spot light body it calls differs by mode, and
      // apart when `punctual`: a caller that has ruled out a rect light carries
      // none of its code. Types no light of the pass has carry none either.
      const funcName = `${physical ? 'Z_calculateLightAttenuationPhysical' : 'Z_calculateLightAttenuation'}${
        punctual ? 'Punctual' : ''
      }`;
      const branches = usedLightTypeBranches(this, [
        {
          types: [LIGHT_TYPE_DIRECTIONAL],
          value() {
            return pb.float(1);
          }
        },
        {
          types: [LIGHT_TYPE_POINT],
          value() {
            return that.calculatePointLightAttenuation(this, this.worldPos, this.posRange);
          }
        },
        ...(punctual
          ? []
          : [
              {
                types: [LIGHT_TYPE_RECT],
                value(this: PBInsideFunctionScope) {
                  // extra.xyz carries the rect's half-height axis; see RectLight.computeUniforms.
                  return pb.mul(
                    that.calculateRectLightVectorIrradiance(
                      this,
                      this.worldPos,
                      this.posRange,
                      this.dirCutoff.xyz,
                      this.extra.xyz
                    ).w,
                    Math.PI
                  );
                }
              }
            ]),
        {
          types: [LIGHT_TYPE_SPOT],
          value() {
            return that.calculateSpotLightAttenuation(
              this,
              this.worldPos,
              this.posRange,
              this.dirCutoff,
              this.extra.xy
            );
          }
        }
      ]);
      pb.func(
        funcName,
        [
          pb.int('lightType'),
          pb.vec3('worldPos'),
          pb.vec4('posRange'),
          pb.vec4('dirCutoff'),
          pb.vec4('extra')
        ],
        function () {
          returnByLightType(this, branches);
        }
      );
      const attenuation = pb
        .getGlobalScope()
        [funcName](type, worldPos.xyz, posRange, dirCutoff, extra ?? pb.vec4(0)) as PBShaderExp;
      // Water caustics ride here rather than on calculateShadow(): every light
      // model already folds this value into its light colour and nothing else
      // reads it, so a vec3 return applies the caustic tint everywhere without
      // touching a single call site. It also covers both lighting paths, which
      // matters because a shadow-casting sun goes through the clustered path
      // when the screen-space shadow mask is on and through a per-light additive
      // pass when it is off.
      // Both are for the sun only.
      const sun = this.lightTypeUsed(LIGHT_TYPE_DIRECTIONAL);
      const caustic =
        sun && this.receivesWaterCaustics()
          ? ShaderHelper.calculateWaterCaustic(scope, worldPos.xyz, type, dirCutoff.xyz, this.drawContext)
          : null;
      // Volumetric cloud shadow of the sun, the same way
      const cloudShadow =
        sun && this.receivesCloudShadow()
          ? ShaderHelper.calculateCloudShadow(scope, worldPos.xyz, type, dirCutoff.xyz, this.drawContext)
          : null;
      const shaded = cloudShadow ? pb.mul(attenuation, cloudShadow) : attenuation;
      return caustic ? pb.mul(caustic, shaded) : shaded;
    }
    /**
     * Unit vector from `worldPos` towards the light.
     *
     * @remarks
     * For a rect light this is the direction of its vector form factor (see
     * {@link calculateRectLightVectorIrradiance}), which needs the rect's second
     * axis from `extra`. Without `extra` a rect light falls back to the direction
     * of its centre. With `punctual` the caller has ruled out a rect light, and the
     * direction carries none of its code.
     */
    calculateLightDirection(
      scope: PBInsideFunctionScope,
      type: PBShaderExp,
      worldPos: PBShaderExp,
      posRange: PBShaderExp,
      dirCutoff: PBShaderExp,
      extra?: PBShaderExp,
      punctual = false
    ) {
      const pb = scope.$builder;
      const that = this;
      // Each type's code only where a light of the pass has it
      const sun = this.lightTypeUsed(LIGHT_TYPE_DIRECTIONAL);
      const rect = !!extra && !punctual && this.lightTypeUsed(LIGHT_TYPE_RECT);
      // Lights shining from their position, a rect light among them where its form factor is
      // not asked for: it falls back to the direction of its centre.
      const positional =
        this.lightTypeUsed(LIGHT_TYPE_POINT) ||
        this.lightTypeUsed(LIGHT_TYPE_SPOT) ||
        (!extra && !punctual && this.lightTypeUsed(LIGHT_TYPE_RECT));
      if (!rect) {
        if (sun !== positional) {
          return sun ? pb.neg(dirCutoff.xyz) : pb.normalize(pb.sub(posRange.xyz, worldPos.xyz));
        }
        return scope.$choice(
          pb.equal(type, LIGHT_TYPE_DIRECTIONAL),
          pb.neg(dirCutoff.xyz),
          pb.normalize(pb.sub(posRange.xyz, worldPos.xyz))
        );
      }
      const branches: LightTypeBranch[] = [];
      if (sun) {
        branches.push({
          types: [LIGHT_TYPE_DIRECTIONAL],
          value() {
            return pb.neg(this.dirCutoff.xyz);
          }
        });
      }
      branches.push({
        types: [LIGHT_TYPE_RECT],
        value() {
          return that.calculateRectLightVectorIrradiance(
            this,
            this.worldPos,
            this.posRange,
            this.dirCutoff.xyz,
            this.extra.xyz
          ).xyz;
        }
      });
      if (positional) {
        branches.push({
          types: [LIGHT_TYPE_POINT, LIGHT_TYPE_SPOT],
          value() {
            return pb.normalize(pb.sub(this.posRange.xyz, this.worldPos));
          }
        });
      }
      pb.func(
        'Z_calculateLightDirection',
        [
          pb.int('lightType'),
          pb.vec3('worldPos'),
          pb.vec4('posRange'),
          pb.vec4('dirCutoff'),
          pb.vec4('extra')
        ],
        function () {
          returnByLightType(this, branches);
        }
      );
      return pb
        .getGlobalScope()
        .Z_calculateLightDirection(type, worldPos.xyz, posRange, dirCutoff, extra!) as PBShaderExp;
    }
    /**
     * Invokes `callback` once per light affecting the fragment.
     *
     * `colorIntensity` already carries the screen-space shadow mask of the light, which is also
     * given alone as `shadowMask` (1 where there is none), and `unshadowedColorIntensity` is the
     * light without it, for shading that does not fall to black in shadow. When `shadow` is
     * true, neither is shadowed and the callback samples the shadow itself.
     *
     * A light that casts no shadow takes the screen-space ambient occlusion as its shadow, as in
     * UE (DeferredLightingCommon.ush: the surface shadow starts at the ambient occlusion and a
     * light's own shadow replaces it): `colorIntensity` and `shadowMask` carry it,
     * `unshadowedColorIntensity` does not.
     */
    forEachLight(
      scope: PBInsideFunctionScope,
      callback: (
        this: PBInsideFunctionScope,
        type: PBShaderExp,
        posRange: PBShaderExp,
        dirCutoff: PBShaderExp,
        colorIntensity: PBShaderExp,
        extra: PBShaderExp,
        shadow: boolean,
        thickness: PBShaderExp,
        unshadowedColorIntensity: PBShaderExp,
        shadowMask: PBShaderExp
      ) => void
    ) {
      const pb = scope.$builder;
      const that = this;
      if (that.drawContext.renderPass!.type !== RENDER_PASS_TYPE_LIGHT) {
        console.warn('LitMaterial.forEachLight(): must be called in forward render pass');
        return;
      }
      if (that.drawContext.currentShadowLight) {
        const posRange = scope.light.positionAndRange;
        const dirCutoff = scope.light.directionAndCutoff;
        const colorIntensity = scope.light.diffuseAndIntensity;
        const extra = scope.light.extraParams ?? pb.vec4(0);
        scope.$scope(function () {
          const lightType = pb.int(extra.w);
          // The per-light additive path has no thickness texture: it is produced
          // for the clustered queue only. 1 is the "no data" sentinel the
          // thickness pass can never write, so consumers read this as "this
          // light contributes no transmission" rather than as zero thickness —
          // which would be the *most* transmissive reading of the encoding.
          callback.call(
            this,
            lightType,
            posRange,
            dirCutoff,
            colorIntensity,
            extra,
            true,
            pb.float(1),
            colorIntensity,
            pb.float(1)
          );
        });
      } else if (that.drawContext.lightTypeMask !== 0) {
        // Emits the shading of the light at buffer index `index` (an int or uint).
        const shadeLight = function (this: PBInsideFunctionScope, index: PBShaderExp) {
          this.$l.positionRange = ShaderHelper.getLightPositionAndRange(this, index);
          this.$l.directionCutoff = ShaderHelper.getLightDirectionAndCutoff(this, index);
          this.$l.diffuseIntensity = ShaderHelper.getLightColorAndIntensity(this, index);
          this.$l.extra = ShaderHelper.getLightExtra(this, index);
          this.$l.unshadowedIntensity = this.diffuseIntensity;
          this.$l.shadowMask = pb.float(1);
          if (that.drawContext.screenSpaceAO) {
            // Without a shadow of its own the light takes the ambient occlusion as its shadow. On
            // the mask path the shadow-casting lights are the first numShadowLights in the buffer;
            // off it they are all lit in passes of their own, and none here casts a shadow.
            this.shadowMask = that.drawContext.screenSpaceShadowMask
              ? pb.select(
                  this.zLightScreenAO,
                  pb.float(1),
                  pb.lessThanEqual(pb.int(index), ShaderHelper.getNumShadowLights(this))
                )
              : this.zLightScreenAO;
            this.diffuseIntensity = pb.vec4(
              pb.mul(this.diffuseIntensity.rgb, this.shadowMask),
              this.diffuseIntensity.w
            );
          }
          if (that.drawContext.screenSpaceShadowMask) {
            // Shadow-casting lights (buffer index <= numShadowLights) attenuate
            // by the pre-rendered screen-space shadow mask; others return 1.0.
            this.$l.lightShadow = ShaderHelper.sampleShadowMask(this, pb.int(index));
            this.shadowMask = pb.mul(this.shadowMask, this.lightShadow);
            this.diffuseIntensity = pb.vec4(
              pb.mul(this.diffuseIntensity.rgb, this.lightShadow),
              this.diffuseIntensity.w
            );
            // A shadow light that a transparent queue leaves to its additive pass is not lit
            // here at all, shadowed or not.
            this.$if(
              pb.and(
                pb.equal(ShaderHelper.getShadowMaskMode(this), 0),
                pb.lessThanEqual(pb.int(index), ShaderHelper.getNumShadowLights(this))
              ),
              function () {
                this.unshadowedIntensity = pb.vec4(0);
              }
            );
          }
          this.$l.thickness = pb.float(1);
          if (that.drawContext.transmissionThickness) {
            this.thickness = ShaderHelper.sampleTransmissionThickness(this, pb.int(index));
          }
          this.$l.lightType = pb.int(this.extra.w);
          this.$scope(function () {
            callback.call(
              this,
              this.lightType,
              this.positionRange,
              this.directionCutoff,
              this.diffuseIntensity,
              this.extra,
              false,
              this.thickness,
              this.unshadowedIntensity,
              this.shadowMask
            );
          });
        };
        scope.$scope(function () {
          // One walk over the lights reaching the fragment: those reaching every fragment
          // (directional), kept out of the clusters as zero-terminated slots, then the
          // cluster's own. Shader compilers inline the shading at each call, so a walk per
          // source carried it twice, the larger program costing registers and instruction
          // cache for every fragment.
          if (that.drawContext.screenSpaceAO) {
            // Read once for all the lights
            this.$l.zLightScreenAO = ShaderHelper.sampleScreenAO(this);
          }
          const globalLights = ShaderHelper.getGlobalLights(this);
          this.$l.globalCount = pb.uint(pb.dot(pb.sign(pb.vec4(globalLights)), pb.vec4(1)));
          const countParams = ShaderHelper.getCountParams(this);
          this.$l.cluster = that.getClusterIndex(this, this.$builtins.fragCoord.xyz);
          this.$l.clusterIndex = pb.add(
            this.cluster.x,
            pb.mul(this.cluster.y, countParams.x),
            pb.mul(this.cluster.z, countParams.x, countParams.y)
          );
          if (ShaderHelper.usesClusterLightLists()) {
            // The cluster's lights are list[offset .. offset + count), however many.
            const grid = ShaderHelper.getClusterGrid(this);
            const list = ShaderHelper.getClusterLightList(this);
            this.$l.cell = pb.mul(pb.uint(this.clusterIndex), 2);
            this.$l.listOffset = grid.at(this.cell);
            this.$l.listCount = grid.at(pb.add(this.cell, 1));
            this.$for(pb.uint('n'), 0, pb.add(this.globalCount, this.listCount), function () {
              this.$l.lightSlot = pb.uint(0);
              this.$if(pb.lessThan(this.n, this.globalCount), function () {
                this.lightSlot = pb.uint(globalLights.at(pb.int(this.n)));
              }).$else(function () {
                this.lightSlot = list.at(pb.add(this.listOffset, pb.sub(this.n, this.globalCount)));
              });
              this.$scope(function () {
                shadeLight.call(this, this.lightSlot);
              });
            });
            return;
          }
          this.$l.texSize = scope.light.lightIndexTexSize;
          this.$l.texCoordX = pb.mod(this.clusterIndex, this.texSize.x);
          this.$l.texCoordY = pb.div(this.clusterIndex, this.texSize.x);
          this.$l.samp = pb.textureLoad(
            ShaderHelper.getClusteredLightIndexTexture(this),
            pb.ivec2(this.texCoordX, this.texCoordY),
            0
          );
          // Slots are packed front to back (slot 0 in the top byte of .r) with a zero tail, so
          // walk them in that order and stop at the first empty one.
          this.$for(pb.uint('n'), 0, pb.add(this.globalCount, 16), function () {
            this.$l.lightSlot = pb.uint(0);
            this.$if(pb.lessThan(this.n, this.globalCount), function () {
              this.lightSlot = pb.uint(globalLights.at(pb.int(this.n)));
            }).$else(function () {
              this.$l.slotIndex = pb.sub(this.n, this.globalCount);
              this.lightSlot = pb.uint(
                pb.compAnd(
                  pb.sar(
                    this.samp.at(pb.div(this.slotIndex, 4)),
                    pb.sub(24, pb.mul(pb.compAnd(this.slotIndex, 3), 8))
                  ),
                  0xff
                )
              );
            });
            this.$if(pb.equal(this.lightSlot, 0), function () {
              this.$break();
            });
            this.$scope(function () {
              shadeLight.call(this, this.lightSlot);
            });
          });
        });
      }
    }
    /**
     * Fragment shader implementation
     *
     * @param scope - Shader scope
     * @returns Calucated fragment color
     */
    fragmentShader(scope: PBFunctionScope) {
      super.fragmentShader(scope);
      const pb = scope.$builder;
      if (usesNormalTexture(this.drawContext.renderPass!.type)) {
        if (this.hasNormalTexture()) {
          scope.zNormalScale = pb.float().uniform(2);
          scope.zNormalYSign = pb.float().uniform(2);
        }
      }
    }
    /**
     * {@inheritDoc Material.supportLighting}
     * @override
     */
    supportLighting() {
      return true;
    }
  } as unknown as T & { new (...args: any[]): IMixinLight };
  FEATURE_DOUBLE_SIDED_LIGHTING = cls.defineFeature();
  FEATURE_OBJECT_SPACE_NORMALMAP = cls.defineFeature();
  return cls;
}
