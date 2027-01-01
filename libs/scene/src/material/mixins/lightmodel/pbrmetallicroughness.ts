import type { BindGroup, PBFunctionScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import type { MeshMaterial } from '../../meshmaterial';
import { applyMaterialMixins } from '../../meshmaterial';
import type { TextureMixinInstanceTypes } from '../texture';
import { mixinTextureProps } from '../texture';
import type { IMixinPBRCommon } from '../pbr/common';
import { mixinPBRCommon } from '../pbr/common';
import type { DrawContext } from '../../../render';
import type { Immutable, Nullable } from '@zephyr3d/base';
import { Vector2, Vector4 } from '@zephyr3d/base';
import type { IMixinLight } from '../lit';
import { mixinLight } from '../lit';
import { ShaderHelper } from '../../shader/helper';
import { LIGHT_TYPE_POINT, MaterialVaryingFlags, RENDER_PASS_TYPE_LIGHT } from '../../../values';

/**
 * Reflection modes for PBRMetallicRoughness material
 * @public
 */
export type PBRReflectionMode = 'none' | 'ggx' | 'anisotropic' | 'glint';

const PBR_REFLECTION_MODE: Record<PBRReflectionMode, number> = {
  none: 0,
  ggx: 1,
  anisotropic: 2,
  glint: 3
};

/**
 * Interface for PBRMetallicRoughness lighting model mixin
 * @public
 */
export type IMixinPBRMetallicRoughness = {
  metallic: number;
  roughness: number;
  specularFactor: Vector4;
  reflectionMode: PBRReflectionMode;
  anisotropy: number;
  anisotropyDirection: number;
  anisotropyDirectionScaleBias: Vector2;
  PBRLight(
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    albedo: PBShaderExp,
    TBN: PBShaderExp,
    outRoughness?: PBShaderExp,
    outSSSDiffuse?: PBShaderExp,
    outSSSTransmission?: PBShaderExp
  ): PBShaderExp;
  calculateMetallic(scope: PBInsideFunctionScope, albedo: PBShaderExp, normal: PBShaderExp): PBShaderExp;
  calculateRoughness(scope: PBInsideFunctionScope, albedo: PBShaderExp, normal: PBShaderExp): PBShaderExp;
  calculateSpecularFactor(
    scope: PBInsideFunctionScope,
    albedo: PBShaderExp,
    normal: PBShaderExp
  ): PBShaderExp;
  calculateCommonData(
    scope: PBInsideFunctionScope,
    albedo: PBShaderExp,
    normal: PBShaderExp,
    viewVec: PBShaderExp,
    TBN: PBShaderExp,
    data: PBShaderExp
  ): void;
} & IMixinPBRCommon &
  IMixinLight &
  TextureMixinInstanceTypes<
    ['metallicRoughness', 'occlusion', 'specular', 'specularColor', 'anisotropyDirection']
  >;

/**
 * PBRMetallicRoughness lighting model mixin
 * @param BaseCls - Class to mix in
 * @returns Mixed class
 * @public
 */
export function mixinPBRMetallicRoughness<T extends typeof MeshMaterial>(BaseCls: T) {
  if ((BaseCls as any).pbrMetallicRoughnessMixed) {
    return BaseCls as T & { new (...args: any[]): IMixinPBRMetallicRoughness };
  }
  const S = applyMaterialMixins(
    BaseCls,
    mixinPBRCommon,
    mixinLight,
    mixinTextureProps('metallicRoughness'),
    mixinTextureProps('specular'),
    mixinTextureProps('specularColor'),
    mixinTextureProps('anisotropyDirection')
  );
  const METALLIC_UNIFORM = S.defineInstanceUniform('metallic', 'float', 'Metallic');
  const ROUGHNESS_UNIFORM = S.defineInstanceUniform('roughness', 'float', 'Roughness');
  const SPECULAR_FACTOR_UNFORM = S.defineInstanceUniform('specularFactor', 'rgba', 'SpecularFactor');

  return class extends S {
    static readonly pbrMetallicRoughnessMixed = true;
    private _metallic: number;
    private _roughness: number;
    private readonly _specularFactor: Vector4;
    private _reflectionMode: PBRReflectionMode;
    private _anisotropy: number;
    private _anisotropyDirection: number;
    private readonly _anisotropyDirectionScaleBias: Vector2;
    constructor() {
      super();
      this._metallic = 1;
      this._roughness = 1;
      this._specularFactor = Vector4.one();
      this._reflectionMode = 'ggx';
      this._anisotropy = 0.75;
      this._anisotropyDirection = 0;
      this._anisotropyDirectionScaleBias = new Vector2(1, 0);
    }
    copyFrom(other: this) {
      super.copyFrom(other);
      this.metallic = other.metallic;
      this.roughness = other.roughness;
      this.specularFactor = other.specularFactor;
      this.reflectionMode = other.reflectionMode;
      this.anisotropy = other.anisotropy;
      this.anisotropyDirection = other.anisotropyDirection;
      this.anisotropyDirectionScaleBias = other.anisotropyDirectionScaleBias;
    }
    get metallic() {
      return this._metallic;
    }
    set metallic(val) {
      if (val !== this._metallic) {
        this._metallic = val;
        this.uniformChanged();
      }
    }
    get roughness() {
      return this._roughness;
    }
    set roughness(val) {
      if (val !== this._roughness) {
        this._roughness = val;
        this.uniformChanged();
      }
    }
    get specularFactor(): Immutable<Vector4> {
      return this._specularFactor;
    }
    set specularFactor(val: Immutable<Vector4>) {
      if (!val.equalsTo(this._specularFactor)) {
        this._specularFactor.set(val);
        this.uniformChanged();
      }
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
      outColor: PBShaderExp,
      outDiffuseColor?: PBShaderExp,
      outTransmissionColor?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this as any;
      const funcName = `Z_PBRMR_DirectLighting${outDiffuseColor ? '_D' : ''}${outTransmissionColor ? '_T' : ''}`;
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
          pb.vec3('outColor').inout(),
          ...(outDiffuseColor ? [pb.vec3('outDiffuseColor').inout()] : []),
          ...(outTransmissionColor ? [pb.vec3('outTransmissionColor').inout()] : [])
        ],
        function () {
          this.$l.reflectionMode = this.zReflectionMode;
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
            if (that.clearcoat) {
              this.$l.baseLayerAttenuation = that.getClearcoatBaseAttenuation(this, this.VoH, this.data);
            }
            this.$l.alphaRoughness = pb.mul(this.data.roughness, this.data.roughness);
            this.$l.specularRoughness = pb.sqrt(this.alphaRoughness);
            this.$l.Dggx = that.distributionGGX(this, this.NoH, this.alphaRoughness);
            this.$l.D = this.Dggx;
            this.$l.V = that.visGGX(this, this.NoV, this.specularNoL, this.alphaRoughness);
            this.$if(pb.equal(this.reflectionMode, PBR_REFLECTION_MODE.anisotropic), function () {
              this.$l.tangent = this.data.anisotropyTangent;
              this.$l.bitangent = pb.cross(this.normal, this.tangent);
              this.$l.anisotropy = that.calculateAnisotropy(this);
              this.$l.at = pb.max(pb.mul(this.alphaRoughness, pb.add(1, this.anisotropy)), 0.0001);
              this.$l.ab = pb.max(pb.mul(this.alphaRoughness, pb.sub(1, this.anisotropy)), 0.0001);
              this.D = that.distributionGGXAnisotropic(
                this,
                this.NoH,
                pb.dot(this.tangent, this.H),
                pb.dot(this.bitangent, this.H),
                this.at,
                this.ab
              );
              this.V = that.visGGXAnisotropic(
                this,
                this.NoV,
                this.specularNoL,
                pb.dot(this.tangent, this.viewVec),
                pb.dot(this.bitangent, this.viewVec),
                pb.dot(this.tangent, this.specularLightDir),
                pb.dot(this.bitangent, this.specularLightDir),
                this.at,
                this.ab
              );
            }).$elseif(pb.equal(this.reflectionMode, PBR_REFLECTION_MODE.glint), function () {
              this.$l.glintNoise = pb.fract(
                pb.mul(
                  pb.sin(pb.add(pb.dot(this.H, pb.vec3(127.1, 311.7, 74.7)), pb.mul(this.NoH, 43.1))),
                  43758.5453
                )
              );
              this.$l.glintMask = pb.smoothStep(0.97, 1, this.glintNoise);
              this.D = pb.mul(this.Dggx, pb.add(1, pb.mul(this.glintMask, 8)));
            });
            this.$l.specular = pb.mul(
              this.lightColor,
              this.D,
              this.V,
              this.F,
              this.data.specularWeight,
              this.specularScale
            );
            if (that.clearcoat) {
              this.specular = pb.mul(this.specular, this.baseLayerAttenuation);
            }
            if (that.sheen) {
              this.specular = pb.mul(this.specular, this.sheenAlbedoScaling);
            }
            this.$if(pb.equal(this.reflectionMode, PBR_REFLECTION_MODE.none), function () {
              this.specular = pb.vec3(0);
            });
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
            if (
              (that.transmission || outTransmissionColor) &&
              that.drawContext.renderPass!.type === RENDER_PASS_TYPE_LIGHT
            ) {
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
              this.$l.transmissionContribution = pb.mul(this.transmittedLight, this.data.transmissionFactor);
              if (outTransmissionColor) {
                this.outTransmissionColor = pb.add(this.outTransmissionColor, this.transmissionContribution);
              }
              if (that.transmission) {
                this.diffuse = pb.mix(this.diffuse, this.transmittedLight, this.data.transmissionFactor);
              }
            }
            if (that.clearcoat) {
              this.diffuse = pb.mul(this.diffuse, this.baseLayerAttenuation);
            }
            if (that.sheen) {
              this.diffuse = pb.mul(this.diffuse, this.sheenAlbedoScaling);
            }
            this.outColor = pb.add(this.outColor, this.diffuse);
            if (outDiffuseColor) {
              this.outDiffuseColor = pb.add(this.outDiffuseColor, this.diffuse);
            }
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
      if (outDiffuseColor && outTransmissionColor) {
        scope.$g[funcName](
          lightDir,
          lightColor,
          normal,
          viewVec,
          commonData,
          diffuseScale,
          specularScale,
          sourceRadiusFactor,
          outColor,
          outDiffuseColor,
          outTransmissionColor
        );
      } else if (outDiffuseColor) {
        scope.$g[funcName](
          lightDir,
          lightColor,
          normal,
          viewVec,
          commonData,
          diffuseScale,
          specularScale,
          sourceRadiusFactor,
          outColor,
          outDiffuseColor
        );
      } else if (outTransmissionColor) {
        scope.$g[funcName](
          lightDir,
          lightColor,
          normal,
          viewVec,
          commonData,
          diffuseScale,
          specularScale,
          sourceRadiusFactor,
          outColor,
          outTransmissionColor
        );
      } else {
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
    }
    get reflectionMode() {
      return this._reflectionMode;
    }
    set reflectionMode(val: PBRReflectionMode) {
      if (val !== this._reflectionMode) {
        this._reflectionMode = val;
        this.uniformChanged();
      }
    }
    get anisotropy() {
      return this._anisotropy;
    }
    set anisotropy(val) {
      const clamped = Math.max(-0.95, Math.min(0.95, val));
      if (clamped !== this._anisotropy) {
        this._anisotropy = clamped;
        this.uniformChanged();
      }
    }
    get anisotropyDirection() {
      return this._anisotropyDirection;
    }
    set anisotropyDirection(val) {
      if (val !== this._anisotropyDirection) {
        this._anisotropyDirection = val;
        this.uniformChanged();
      }
    }
    get anisotropyDirectionScaleBias(): Immutable<Vector2> {
      return this._anisotropyDirectionScaleBias;
    }
    set anisotropyDirectionScaleBias(val: Immutable<Vector2>) {
      if (!val.equalsTo(this._anisotropyDirectionScaleBias)) {
        this._anisotropyDirectionScaleBias.set(val);
        this.uniformChanged();
      }
    }
    calculateAnisotropyDirectionScaleBias(scope: PBInsideFunctionScope) {
      return scope.zAnisotropyDirectionScaleBias as PBShaderExp;
    }
    PBRLight(
      scope: PBInsideFunctionScope,
      worldPos: PBShaderExp,
      normal: PBShaderExp,
      viewVec: PBShaderExp,
      albedo: PBShaderExp,
      TBN: PBShaderExp,
      outRoughness?: PBShaderExp,
      outSSSDiffuse?: PBShaderExp,
      outSSSTransmission?: PBShaderExp
    ) {
      const pb = scope.$builder;
      const funcName = `Z_PBRMetallicRoughnessLight${outRoughness ? '_R' : ''}${outSSSDiffuse ? '_D' : ''}${outSSSTransmission ? '_T' : ''}`;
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
          ...(outRoughness ? [pb.vec4('outRoughness').out()] : []),
          ...(outSSSDiffuse ? [pb.vec4('outSSSDiffuse').out()] : []),
          ...(outSSSTransmission ? [pb.vec4('outSSSTransmission').out()] : [])
        ],
        function () {
          this.$l.pbrData = that.getCommonData(this, this.albedo, this.normal, this.viewVec, this.TBN);
          // Evaluated here, in uniform control flow, rather than per light inside the light loop:
          // it may sample textures, which WGSL forbids in non-uniform control flow
          const subsurfacePre = that.getSubsurfaceColor(this);
          if (subsurfacePre) {
            this.$l.zSubsurfacePre = subsurfacePre;
          }
          this.$l.lightingColor = pb.vec3(0);
          this.$l.sssDiffuseColor = pb.vec3(0);
          this.$l.sssTransmissionColor = pb.vec3(0);
          this.$l.emissiveColor = baseLightPass ? that.calculateEmissiveColor(this) : pb.vec3(0);
          if (baseLightPass) {
            if (outRoughness && outSSSDiffuse) {
              that.indirectLighting(
                this,
                this.normal,
                this.viewVec,
                this.pbrData,
                this.lightingColor,
                this.outRoughness,
                this.sssDiffuseColor
              );
            } else if (outRoughness && outSSSTransmission) {
              that.indirectLighting(
                this,
                this.normal,
                this.viewVec,
                this.pbrData,
                this.lightingColor,
                this.outRoughness
              );
            } else if (outRoughness) {
              that.indirectLighting(
                this,
                this.normal,
                this.viewVec,
                this.pbrData,
                this.lightingColor,
                this.outRoughness
              );
            } else if (outSSSDiffuse) {
              that.indirectLighting(
                this,
                this.normal,
                this.viewVec,
                this.pbrData,
                this.lightingColor,
                undefined,
                this.sssDiffuseColor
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
                this.$l.lightShadow = that.calculateShadow(this, this.worldPos, this.TBN[2], this.NoL);
                this.lightColor = pb.mul(this.lightColor, this.lightShadow);
              }
              const subsurfaceColor = subsurfacePre ? (this.zSubsurfacePre as PBShaderExp) : null;
              if (subsurfaceColor) {
                this.$l.ssWrapNoL = pb.clamp(
                  pb.div(pb.sub(0.5, pb.dot(this.normal, this.lightDir)), 2.25),
                  0,
                  1
                );
                this.$l.ssVoL = pb.clamp(pb.neg(pb.dot(this.viewVec, this.lightDir)), 0, 1);
                this.$l.ssD = pb.add(pb.mul(pb.sub(pb.mul(this.ssVoL, 0.36), this.ssVoL), this.ssVoL), 1);
                this.$l.ssScatter = pb.div(0.36, pb.mul(Math.PI, this.ssD, this.ssD));
                this.$l.ssLight = pb.mul(
                  colorIntensity.rgb,
                  colorIntensity.a,
                  this.lightAtten,
                  this.ssWrapNoL,
                  this.ssScatter,
                  this.diffuseScale
                );
                if (shadow) {
                  this.ssLight = pb.mul(this.ssLight, this.lightShadow);
                }
                this.lightingColor = pb.add(this.lightingColor, pb.mul(this.ssLight, subsurfaceColor));
              }
              if (outSSSDiffuse) {
                if (outSSSTransmission) {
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
                    this.lightingColor,
                    this.sssDiffuseColor,
                    this.sssTransmissionColor
                  );
                } else {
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
                    this.lightingColor,
                    this.sssDiffuseColor
                  );
                }
              } else if (outSSSTransmission) {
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
                  this.lightingColor,
                  undefined,
                  this.sssTransmissionColor
                );
              } else {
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
              }
            };
            that.branchOnRectLight(this, type, rectLight, punctualLight);
          });
          if (outSSSDiffuse) {
            this.outSSSDiffuse = pb.vec4(this.sssDiffuseColor, this.albedo.a);
          }
          if (outSSSTransmission) {
            this.outSSSTransmission = pb.vec4(this.sssTransmissionColor, this.albedo.a);
          }
          this.$return(pb.add(this.lightingColor, this.emissiveColor));
        }
      );
      return (
        outRoughness && outSSSDiffuse && outSSSTransmission
          ? pb
              .getGlobalScope()
              [
                funcName
              ](worldPos, normal, TBN, viewVec, albedo, outRoughness, outSSSDiffuse, outSSSTransmission)
          : outRoughness && outSSSDiffuse
            ? pb
                .getGlobalScope()
                [funcName](worldPos, normal, TBN, viewVec, albedo, outRoughness, outSSSDiffuse)
            : outRoughness && outSSSTransmission
              ? pb
                  .getGlobalScope()
                  [funcName](worldPos, normal, TBN, viewVec, albedo, outRoughness, outSSSTransmission)
              : outRoughness
                ? pb.getGlobalScope()[funcName](worldPos, normal, TBN, viewVec, albedo, outRoughness)
                : outSSSDiffuse && outSSSTransmission
                  ? pb
                      .getGlobalScope()
                      [funcName](worldPos, normal, TBN, viewVec, albedo, outSSSDiffuse, outSSSTransmission)
                  : outSSSDiffuse
                    ? pb.getGlobalScope()[funcName](worldPos, normal, TBN, viewVec, albedo, outSSSDiffuse)
                    : outSSSTransmission
                      ? pb
                          .getGlobalScope()
                          [funcName](worldPos, normal, TBN, viewVec, albedo, outSSSTransmission)
                      : pb.getGlobalScope()[funcName](worldPos, normal, TBN, viewVec, albedo)
      ) as PBShaderExp;
    }
    vertexShader(scope: PBFunctionScope) {
      super.vertexShader(scope);
      if (this.needFragmentColor() && this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING) {
        scope.$outputs.zMetallic = this.getInstancedUniform(scope, METALLIC_UNIFORM);
        scope.$outputs.zRoughness = this.getInstancedUniform(scope, ROUGHNESS_UNIFORM);
        scope.$outputs.zSpecularFactor = this.getInstancedUniform(scope, SPECULAR_FACTOR_UNFORM);
      }
    }
    fragmentShader(scope: PBFunctionScope) {
      super.fragmentShader(scope);
      if (this.needFragmentColor()) {
        const pb = scope.$builder;
        if (!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING)) {
          scope.zMetallic = pb.float().uniform(2);
          scope.zRoughness = pb.float().uniform(2);
          scope.zSpecularFactor = pb.vec4().uniform(2);
        }
        scope.zReflectionMode = pb.float().uniform(2);
        scope.zAnisotropy = pb.float().uniform(2);
        scope.zAnisotropyDirection = pb.float().uniform(2);
        scope.zAnisotropyDirectionScaleBias = pb.vec2().uniform(2);
      }
    }
    applyUniformValues(bindGroup: BindGroup, ctx: DrawContext, pass: number) {
      super.applyUniformValues(bindGroup, ctx, pass);
      if (this.needFragmentColor(ctx)) {
        if (!(ctx.materialFlags & MaterialVaryingFlags.INSTANCING)) {
          bindGroup.setValue('zMetallic', this._metallic);
          bindGroup.setValue('zRoughness', this._roughness);
          bindGroup.setValue('zSpecularFactor', this._specularFactor);
        }
        bindGroup.setValue('zReflectionMode', PBR_REFLECTION_MODE[this._reflectionMode]);
        bindGroup.setValue('zAnisotropy', this._anisotropy);
        bindGroup.setValue('zAnisotropyDirection', this._anisotropyDirection);
        bindGroup.setValue('zAnisotropyDirectionScaleBias', this._anisotropyDirectionScaleBias);
      }
    }
    calculateMetallic(scope: PBInsideFunctionScope, _albedo: PBShaderExp, _normal: PBShaderExp) {
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      return (instancing ? scope.$inputs.zMetallic : scope.zMetallic) as PBShaderExp;
    }
    calculateRoughness(scope: PBInsideFunctionScope, _albedo: PBShaderExp, _normal: PBShaderExp) {
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      return (instancing ? scope.$inputs.zRoughness : scope.zRoughness) as PBShaderExp;
    }
    calculateSpecularFactor(scope: PBInsideFunctionScope, _albedo: PBShaderExp, _normal: PBShaderExp) {
      const instancing = !!(this.drawContext.materialFlags & MaterialVaryingFlags.INSTANCING);
      return (instancing ? scope.$inputs.zSpecularFactor : scope.zSpecularFactor) as PBShaderExp;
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
      const metallic = this.calculateMetallic(scope, albedo, normal);
      const roughness = this.calculateRoughness(scope, albedo, normal);
      const specularFactor = this.calculateSpecularFactor(scope, albedo, normal);
      const reflectionMode = this.calculateReflectionMode(scope) as PBShaderExp;
      if (this.hasMetallicRoughnessTexture()) {
        scope.$l.metallicRoughnessSample = this.sampleMetallicRoughnessTexture(scope);
        data.metallic = pb.mul(metallic, scope.metallicRoughnessSample.z);
        data.roughness = pb.mul(roughness, scope.metallicRoughnessSample.y);
      } else {
        data.metallic = metallic;
        data.roughness = roughness;
      }
      if (this.hasSpecularColorTexture()) {
        scope.$l.specularColor = pb.mul(specularFactor.rgb, this.sampleSpecularColorTexture(scope).rgb);
      } else {
        scope.$l.specularColor = specularFactor.rgb;
      }
      if (this.hasSpecularTexture()) {
        data.specularWeight = pb.mul(specularFactor.a, this.sampleSpecularTexture(scope).a);
      } else {
        data.specularWeight = specularFactor.a;
      }
      data.specularWeight = pb.mul(
        data.specularWeight,
        pb.float(pb.notEqual(reflectionMode, PBR_REFLECTION_MODE.none))
      );
      data.f0 = pb.vec4(
        pb.mix(
          pb.min(pb.mul(this.getF0(scope).rgb, scope.specularColor), pb.vec3(1)),
          albedo.rgb,
          data.metallic
        ),
        this.getF0(scope).a
      );
      data.f90 = pb.vec3(1);
      data.diffuse = pb.vec4(pb.mix(albedo.rgb, pb.vec3(0), data.metallic), albedo.a);
      // Here rather than for each light: textures can not be sampled in a branch on the light
      scope.$l.anisotropyAngle = this.calculateAnisotropyDirection(scope);
      if (this.hasAnisotropyDirectionTexture()) {
        scope.$l.anisotropyScaleBias = this.calculateAnisotropyDirectionScaleBias(scope);
        scope.anisotropyAngle = pb.add(
          pb.mul(this.sampleAnisotropyDirectionTexture(scope).r, scope.anisotropyScaleBias.x),
          scope.anisotropyScaleBias.y
        );
      }
      data.anisotropyTangent = TBN[0];
      const that = this;
      scope.$if(pb.equal(reflectionMode, PBR_REFLECTION_MODE.anisotropic), function () {
        data.anisotropyTangent = that.getAnisotropyTangent(
          this,
          normal,
          TBN,
          pb.mul(this.anisotropyAngle, Math.PI / 180)
        );
      });
      super.calculateCommonData(scope, albedo, normal, viewVec, TBN, data);
    }
    getLightModelDatas(scope: PBInsideFunctionScope): PBShaderExp[] {
      return [...super.getLightModelDatas(scope), scope.$builder.vec3('anisotropyTangent')];
    }
    /** Anisotropic highlights follow the texture axes even if only these textures have them */
    getTangentTexCoord(scope: PBInsideFunctionScope) {
      return (super.getTangentTexCoord(scope) ??
        (this.hasAnisotropyDirectionTexture() ? this.getAnisotropyDirectionTexCoord(scope) : null) ??
        (this.hasMetallicRoughnessTexture()
          ? this.getMetallicRoughnessTexCoord(scope)
          : null)) as Nullable<PBShaderExp>;
    }
    calculateReflectionMode(scope: PBInsideFunctionScope) {
      return scope.zReflectionMode as PBShaderExp;
    }
    calculateAnisotropy(scope: PBInsideFunctionScope) {
      return scope.zAnisotropy as PBShaderExp;
    }
    calculateAnisotropyDirection(scope: PBInsideFunctionScope) {
      return scope.zAnisotropyDirection as PBShaderExp;
    }
  } as unknown as T & { new (...args: any[]): IMixinPBRMetallicRoughness };
}
