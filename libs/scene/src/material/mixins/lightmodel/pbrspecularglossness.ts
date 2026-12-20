import type { BindGroup, PBFunctionScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import type { MeshMaterial } from '../../meshmaterial';
import { applyMaterialMixins } from '../../meshmaterial';
import type { TextureMixinInstanceTypes } from '../texture';
import { mixinTextureProps } from '../texture';
import type { IMixinPBRCommon } from '../pbr/common';
import { mixinPBRCommon } from '../pbr/common';
import type { DrawContext } from '../../../render';
import type { Immutable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import type { IMixinLight } from '../lit';
import { mixinLight } from '../lit';
import { ShaderHelper } from '../../shader/helper';
import { LIGHT_TYPE_POINT, MaterialVaryingFlags } from '../../../values';

/**
 * Interface for PBRSpecularGlossiness mixin
 * @public
 */
export type IMixinPBRSpecularGlossiness = {
  specularFactor: Vector3;
  glossinessFactor: number;
  PBRLight(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    albedo: PBShaderExp,
    TBN: PBShaderExp,
    outRoughness?: PBShaderExp
  ): PBShaderExp;
  calculateCommonData(
    scope: PBInsideFunctionScope,
    albedo: PBShaderExp,
    viewVec: PBShaderExp,
    TBN: PBShaderExp,
    data: PBShaderExp
  ): void;
} & IMixinPBRCommon &
  IMixinLight &
  TextureMixinInstanceTypes<['specular']>;

/**
 * PBRSpecularGlossiness mixin
 *
 * @param BaseCls - Base class to mix in
 * @returns Mixed class
 *
 * @public
 */
export function mixinPBRSpecularGlossness<T extends typeof MeshMaterial>(BaseCls: T) {
  if ((BaseCls as any).pbrSpecularGlossnessMixed) {
    return BaseCls as T & { new (...args: any[]): IMixinPBRSpecularGlossiness };
  }
  const S = applyMaterialMixins(BaseCls, mixinPBRCommon, mixinLight, mixinTextureProps('specular'));
  const SPECULAR_FACTOR_UNFORM = S.defineInstanceUniform('specularFactor', 'rgb', 'SpecularFactor');
  const GLOSSINESS_FACTOR_UNIFORM = S.defineInstanceUniform('glossinessFactor', 'float', 'GlossinessFactor');
  return class extends S {
    static readonly pbrSpecularGlossnessMixed = true;
    private readonly _specularFactor: Vector3;
    private _glossinessFactor: number;
    constructor() {
      super();
      this._specularFactor = Vector3.one();
      this._glossinessFactor = 1;
    }
    copyFrom(other: this) {
      super.copyFrom(other);
      this.specularFactor = other.specularFactor;
      this.glossinessFactor = other.glossinessFactor;
    }
    get specularFactor(): Immutable<Vector3> {
      return this._specularFactor;
    }
    set specularFactor(val: Immutable<Vector3>) {
      if (!val.equalsTo(this._specularFactor)) {
        this._specularFactor.set(val);
        this.uniformChanged();
      }
    }
    get glossinessFactor() {
      return this._glossinessFactor;
    }
    set glossinessFactor(val) {
      if (val !== this._glossinessFactor) {
        this._glossinessFactor = val;
        this.uniformChanged();
      }
    }
    vertexShader(scope: PBFunctionScope) {
      super.vertexShader(scope);
      if (this.needFragmentColor() && this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING) {
        scope.$outputs.zSpecularFactor = this.getInstancedUniform(scope, SPECULAR_FACTOR_UNFORM);
        scope.$outputs.zGlossinessFactor = this.getInstancedUniform(scope, GLOSSINESS_FACTOR_UNIFORM);
      }
    }
    fragmentShader(scope: PBFunctionScope) {
      super.fragmentShader(scope);
      if (this.needFragmentColor() && !(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING)) {
        const pb = scope.$builder;
        scope.zSpecularFactor = pb.vec3().uniform(2);
        scope.zGlossinessFactor = pb.float().uniform(2);
      }
    }
    applyUniformValues(bindGroup: BindGroup, ctx: DrawContext, pass: number) {
      super.applyUniformValues(bindGroup, ctx, pass);
      if (this.needFragmentColor(ctx) && !(ctx.materialFlags & MaterialVaryingFlags.INSTANCING)) {
        bindGroup.setValue('zSpecularFactor', this._specularFactor);
        bindGroup.setValue('zGlossinessFactor', this._glossinessFactor);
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
      const funcName = 'Z_PBRSpecularGlossinessLight';
      const that = this;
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
          this.$l.pbrData = that.getCommonData(this, this.albedo, this.normal, this.viewVec, this.TBN);
          this.$l.lightingColor = pb.vec3(0);
          this.$l.emissiveColor = baseLightPass ? that.calculateEmissiveColor(this) : pb.vec3(0);
          if (baseLightPass) {
            if (outRoughness) {
              that.indirectLighting(
                this,
                this.normal,
                this.viewVec,
                this.pbrData,
                this.lightingColor,
                this.outRoughness
              );
            } else {
              that.indirectLighting(this, this.normal, this.viewVec, this.pbrData, this.lightingColor);
            }
          }
          that.forEachLight(this, function (type, posRange, dirCutoff, colorIntensity, extra, shadow) {
            const rectLight = function (this: PBInsideFunctionScope) {
              this.$l.rectColorIntensity = colorIntensity;
              if (shadow) {
                this.$l.rectL = pb.normalize(pb.sub(posRange.xyz, this.worldPos));
                this.$l.rectNoL = pb.clamp(pb.dot(this.normal, this.rectL), 0, 1);
                this.$l.rectShadow = that.calculateShadow(
                  this,
                  this.worldPos,
                  this.TBN[2],
                  pb.max(this.rectNoL, 1e-5)
                );
                this.rectShadow = pb.mix(
                  1,
                  this.rectShadow,
                  ShaderHelper.getRectLightShadowWeight(this, this.worldPos, this.TBN[2], posRange)
                );
                this.rectColorIntensity = pb.vec4(
                  colorIntensity.rgb,
                  pb.mul(colorIntensity.a, this.rectShadow)
                );
              }
              that.directRectLight(
                this,
                this.worldPos,
                this.normal,
                this.viewVec,
                this.pbrData,
                posRange,
                dirCutoff,
                extra,
                this.rectColorIntensity,
                this.lightingColor
              );
            };
            const punctualLight = function (this: PBInsideFunctionScope) {
              this.$l.diffuse = pb.vec3();
              this.$l.specular = pb.vec3();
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
              // A rect light took the branch above: the punctual forms carry none of its code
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
              this.$l.NoL = pb.clamp(pb.dot(this.normal, this.lightDir), 0, 1);
              this.$l.lightColor = pb.mul(colorIntensity.rgb, colorIntensity.a, this.lightAtten, this.NoL);
              if (shadow) {
                this.lightColor = pb.mul(
                  this.lightColor,
                  that.calculateShadow(this, this.worldPos, this.TBN[2], this.NoL)
                );
              }
              that.directLighting(
                this,
                this.lightDir,
                this.lightColor,
                this.normal,
                this.viewVec,
                this.pbrData,
                this.diffuseScale,
                this.specularScale,
                this.sourceRadiusFactor,
                this.lightingColor
              );
            };
            that.branchOnRectLight(this, type, rectLight, punctualLight);
          });
          this.$return(pb.add(this.lightingColor, this.emissiveColor));
        }
      );
      return (
        outRoughness
          ? pb.getGlobalScope()[funcName](worldPos, normal, TBN, viewVec, albedo, outRoughness)
          : pb.getGlobalScope()[funcName](worldPos, normal, TBN, viewVec, albedo)
      ) as PBShaderExp;
    }
    calculateCommonData(
      scope: PBInsideFunctionScope,
      albedo: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      TBN: PBShaderExp,
      data: PBShaderExp
    ) {
      super.calculateCommonData(scope, albedo, normal, viewVec, TBN, data);
      const pb = scope.$builder;
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      const specularFactor = instancing ? scope.$inputs.zSpecularFactor : scope.zSpecularFactor;
      const glossinessFactor = instancing ? scope.$inputs.zGlossinessFactor : scope.zGlossinessFactor;
      if (this.hasSpecularTexture()) {
        scope.$l.specularTextureSample = this.sampleSpecularTexture(scope);
        data.roughness = pb.sub(1, pb.mul(glossinessFactor, scope.specularTextureSample.a));
        data.f0 = pb.vec4(pb.mul(scope.specularTextureSample.rgb, specularFactor), this.getF0(scope).a);
      } else {
        data.roughness = pb.sub(1, glossinessFactor);
        data.f0 = pb.vec4(specularFactor, this.getF0(scope).a);
      }
      data.metallic = pb.max(pb.max(data.f0.r, data.f0.g), data.f0.b);
      data.diffuse = pb.vec4(pb.mul(albedo.rgb, pb.sub(1, data.metallic)), albedo.a);
      data.specularWeight = 1;
      data.f90 = pb.vec3(1);
    }
  } as unknown as T & { new (...args: any[]): IMixinPBRSpecularGlossiness };
}
