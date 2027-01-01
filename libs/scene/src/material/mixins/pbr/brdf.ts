import type { PBInsideFunctionScope, PBShaderExp, ProgramBuilder } from '@zephyr3d/device';
import type { MeshMaterial } from '../../meshmaterial';

function useShaderF16(pb: ProgramBuilder): boolean {
  return pb.getDevice().getDeviceCaps().shaderCaps.supportShaderF16;
}

/**
 * Interface for common PBR mixin
 *
 * @public
 */
export type IMixinPBRBRDF = {
  fresnelSchlick(
    scope: PBInsideFunctionScope,
    cosTheta: PBShaderExp,
    F0: PBShaderExp,
    F90: PBShaderExp
  ): PBShaderExp;
  distributionGGX(scope: PBInsideFunctionScope, NdotH: PBShaderExp, alphaRoughness: PBShaderExp): PBShaderExp;
  visGGX(
    scope: PBInsideFunctionScope,
    NdotV: PBShaderExp,
    NdotL: PBShaderExp,
    alphaRoughness: PBShaderExp
  ): PBShaderExp;
  distributionGGXAnisotropic(
    scope: PBInsideFunctionScope,
    NdotH: PBShaderExp,
    TdotH: PBShaderExp,
    BdotH: PBShaderExp,
    alphaT: PBShaderExp,
    alphaB: PBShaderExp
  ): PBShaderExp;
  visGGXAnisotropic(
    scope: PBInsideFunctionScope,
    NdotV: PBShaderExp,
    NdotL: PBShaderExp,
    TdotV: PBShaderExp,
    BdotV: PBShaderExp,
    TdotL: PBShaderExp,
    BdotL: PBShaderExp,
    alphaT: PBShaderExp,
    alphaB: PBShaderExp
  ): PBShaderExp;
  getAnisotropyTangent(
    scope: PBInsideFunctionScope,
    normal: PBShaderExp,
    TBN: PBShaderExp,
    angle: PBShaderExp
  ): PBShaderExp;
  getTangentTowards(
    scope: PBInsideFunctionScope,
    normal: PBShaderExp,
    TBN: PBShaderExp,
    direction: PBShaderExp
  ): PBShaderExp;
};

/**
 * PBR common stuff mixin
 * @param BaseCls - Class to mix in
 * @returns Mixed class
 *
 * @public
 */
export function mixinPBRBRDF<T extends typeof MeshMaterial>(BaseCls: T) {
  if ((BaseCls as any).pbrBRDFMixed) {
    return BaseCls as T & { new (...args: any[]): IMixinPBRBRDF };
  }

  const cls = class extends (BaseCls as typeof MeshMaterial) {
    static readonly pbrBRDFMixed = true;
    fresnel0ToIor(scope: PBInsideFunctionScope, fresnel0: PBShaderExp): PBShaderExp {
      const pb = scope.$builder;
      const funcName = 'Z_fresnel0ToIor';
      pb.func(funcName, [pb.vec3('fresnel0')], function () {
        this.$l.sqrtF0 = pb.sqrt(this.fresnel0);
        this.$return(pb.div(pb.add(this.sqrtF0, pb.vec3(1)), pb.sub(pb.vec3(1), this.sqrtF0)));
      });
      return pb.getGlobalScope()[funcName](fresnel0);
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
    evalSensitivity(scope: PBInsideFunctionScope, OPD: PBShaderExp, shift: PBShaderExp) {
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
    fresnelSchlick(scope: PBInsideFunctionScope, cosTheta: PBShaderExp, F0: PBShaderExp, F90: PBShaderExp) {
      const pb = scope.$builder;
      const f16 = useShaderF16(pb);
      const funcName = f16 ? 'Z_fresnelSchlick_h' : 'Z_fresnelSchlick';
      pb.func(funcName, [pb.float('cosTheta'), pb.vec3('f0'), pb.vec3('f90')], function () {
        if (f16) {
          this.$l.hf0 = pb.hvec3(this.f0);
          this.$l.hf90 = pb.hvec3(this.f90);
          this.$l.x = pb.clamp(pb.sub(1, pb.half(this.cosTheta)), 0, 1);
          this.$return(pb.vec3(pb.add(this.hf0, pb.mul(pb.sub(this.hf90, this.hf0), pb.pow(this.x, 5)))));
        } else {
          this.$return(
            pb.add(
              this.f0,
              pb.mul(pb.sub(this.f90, this.f0), pb.pow(pb.clamp(pb.sub(1, this.cosTheta), 0, 1), 5))
            )
          );
        }
      });
      return scope.$g[funcName](cosTheta, F0, F90) as PBShaderExp;
    }
    distributionGGX(scope: PBInsideFunctionScope, NdotH: PBShaderExp, alphaRoughness: PBShaderExp) {
      // Stays f32 even when shader-f16 is available: near the specular peak
      // 1-NdotH^2 suffers catastrophic cancellation in f16, alpha^2 underflows
      // for smooth surfaces (roughness < ~0.09) and the peak value overflows
      // the f16 range (65504)
      const pb = scope.$builder;
      const funcName = 'Z_distributionGGX';
      pb.func(funcName, [pb.float('NdotH'), pb.float('roughness')], function () {
        this.$l.a2 = pb.mul(this.roughness, this.roughness);
        this.$l.NdotH2 = pb.mul(this.NdotH, this.NdotH);
        this.$l.num = this.a2;
        // At the peak of a perfectly smooth surface this is 0 over 0. The floor is below the smallest
        // step of f32 next to 1, so that it changes nothing else.
        this.$l.denom = pb.max(pb.add(pb.mul(this.NdotH2, pb.sub(this.a2, 1)), 1), 5e-8);
        this.denom = pb.mul(pb.mul(3.14159265, this.denom), this.denom);
        this.$return(pb.div(this.num, this.denom));
      });
      return scope.$g[funcName](NdotH, alphaRoughness) as PBShaderExp;
    }
    /**
     * Height-correlated Smith masking-shadowing of GGX over 4 NdotV NdotL, from Heitz,
     * "Understanding the Masking-Shadowing Function in Microfacet-Based BRDFs" (JCGT 2014).
     * Takes alpha, the squared perceptual roughness, as distributionGGX does.
     */
    visGGX(
      scope: PBInsideFunctionScope,
      NdotV: PBShaderExp,
      NdotL: PBShaderExp,
      alphaRoughness: PBShaderExp
    ) {
      const pb = scope.$builder;
      const f16 = useShaderF16(pb);
      const funcName = f16 ? 'Z_visGGX_h' : 'Z_visGGX';
      pb.func(funcName, [pb.float('NdotV'), pb.float('NdotL'), pb.float('roughness')], function () {
        if (f16) {
          this.$l.a = pb.half(this.roughness);
          this.$l.a2 = pb.mul(this.a, this.a);
          this.$l.NoV = pb.half(this.NdotV);
          this.$l.NoL = pb.half(this.NdotL);
          this.$l.ggxV = pb.mul(
            this.NoL,
            pb.sqrt(pb.add(pb.mul(this.NoV, this.NoV, pb.sub(1, this.a2)), this.a2))
          );
          this.$l.ggxL = pb.mul(
            this.NoV,
            pb.sqrt(pb.add(pb.mul(this.NoL, this.NoL, pb.sub(1, this.a2)), this.a2))
          );
          // 1e-5 is below the smallest normal f16 (~6.1e-5) and would flush to
          // zero; 1e-4 keeps 0.5/ggx within the f16 range (<= 5000)
          this.$l.ggx = pb.add(this.ggxV, this.ggxL, pb.half(1e-4));
          this.$if(pb.greaterThan(this.ggx, 0), function () {
            this.$return(pb.float(pb.div(0.5, this.ggx)));
          }).$else(function () {
            this.$return(pb.float(0));
          });
        } else {
          this.$l.a2 = pb.mul(this.roughness, this.roughness);
          this.$l.ggxV = pb.mul(
            this.NdotL,
            pb.sqrt(pb.add(pb.mul(this.NdotV, this.NdotV, pb.sub(1, this.a2)), this.a2))
          );
          this.$l.ggxL = pb.mul(
            this.NdotV,
            pb.sqrt(pb.add(pb.mul(this.NdotL, this.NdotL, pb.sub(1, this.a2)), this.a2))
          );
          this.$l.ggx = pb.add(this.ggxV, this.ggxL, 1e-5);
          this.$if(pb.greaterThan(this.ggx, 0), function () {
            this.$return(pb.div(0.5, this.ggx));
          }).$else(function () {
            this.$return(pb.float(0));
          });
        }
      });
      return scope.$g[funcName](NdotV, NdotL, alphaRoughness) as PBShaderExp;
    }
    /**
     * GGX stretched along the tangent, from Burley, "Physically Based Shading at Disney"
     * (SIGGRAPH 2012 course). Equals distributionGGX where both alphas are the same.
     */
    distributionGGXAnisotropic(
      scope: PBInsideFunctionScope,
      NdotH: PBShaderExp,
      TdotH: PBShaderExp,
      BdotH: PBShaderExp,
      alphaT: PBShaderExp,
      alphaB: PBShaderExp
    ) {
      const pb = scope.$builder;
      const funcName = 'Z_distributionGGXAnisotropic';
      pb.func(
        funcName,
        [pb.float('NdotH'), pb.float('TdotH'), pb.float('BdotH'), pb.float('alphaT'), pb.float('alphaB')],
        function () {
          // Both sides of the usual fraction times alphaT * alphaB: no division by a small alpha
          this.$l.a2 = pb.mul(this.alphaT, this.alphaB);
          this.$l.h = pb.vec3(
            pb.mul(this.alphaB, this.TdotH),
            pb.mul(this.alphaT, this.BdotH),
            pb.mul(this.a2, this.NdotH)
          );
          this.$l.w = pb.div(this.a2, pb.dot(this.h, this.h));
          this.$return(pb.div(pb.mul(this.a2, this.w, this.w), Math.PI));
        }
      );
      return scope.$g[funcName](NdotH, TdotH, BdotH, alphaT, alphaB) as PBShaderExp;
    }
    /**
     * visGGX for distributionGGXAnisotropic, from the same paper. Equals visGGX where both
     * alphas are the same.
     */
    visGGXAnisotropic(
      scope: PBInsideFunctionScope,
      NdotV: PBShaderExp,
      NdotL: PBShaderExp,
      TdotV: PBShaderExp,
      BdotV: PBShaderExp,
      TdotL: PBShaderExp,
      BdotL: PBShaderExp,
      alphaT: PBShaderExp,
      alphaB: PBShaderExp
    ) {
      const pb = scope.$builder;
      const funcName = 'Z_visGGXAnisotropic';
      pb.func(
        funcName,
        [
          pb.float('NdotV'),
          pb.float('NdotL'),
          pb.float('TdotV'),
          pb.float('BdotV'),
          pb.float('TdotL'),
          pb.float('BdotL'),
          pb.float('alphaT'),
          pb.float('alphaB')
        ],
        function () {
          this.$l.ggxV = pb.mul(
            this.NdotL,
            pb.length(pb.vec3(pb.mul(this.alphaT, this.TdotV), pb.mul(this.alphaB, this.BdotV), this.NdotV))
          );
          this.$l.ggxL = pb.mul(
            this.NdotV,
            pb.length(pb.vec3(pb.mul(this.alphaT, this.TdotL), pb.mul(this.alphaB, this.BdotL), this.NdotL))
          );
          this.$return(pb.div(0.5, pb.add(this.ggxV, this.ggxL, 1e-5)));
        }
      );
      return scope.$g[funcName](NdotV, NdotL, TdotV, BdotV, TdotL, BdotL, alphaT, alphaB) as PBShaderExp;
    }
    /**
     * The direction anisotropic highlights stretch along: the tangent of the surface turned by
     * an angle towards its bitangent, perpendicular to the normal the surface is shaded with.
     *
     * @param scope - Current shader scope
     * @param normal - Normal the surface is shaded with
     * @param TBN - Tangent frame of the surface
     * @param angle - The angle, in radians
     */
    getAnisotropyTangent(
      scope: PBInsideFunctionScope,
      normal: PBShaderExp,
      TBN: PBShaderExp,
      angle: PBShaderExp
    ) {
      const pb = scope.$builder;
      const that = this;
      const funcName = 'Z_anisotropyTangent';
      pb.func(funcName, [pb.vec3('normal'), pb.mat3('TBN'), pb.float('angle')], function () {
        this.$return(
          that.getTangentTowards(this, this.normal, this.TBN, pb.vec2(pb.cos(this.angle), pb.sin(this.angle)))
        );
      });
      return scope.$g[funcName](normal, TBN, angle) as PBShaderExp;
    }
    /**
     * A direction in the tangent frame of the surface, in world space and perpendicular to the normal
     * the surface is shaded with.
     *
     * @param scope - Current shader scope
     * @param normal - Normal the surface is shaded with
     * @param TBN - Tangent frame of the surface
     * @param direction - vec2: the direction along the tangent and the bitangent, not zero
     */
    getTangentTowards(
      scope: PBInsideFunctionScope,
      normal: PBShaderExp,
      TBN: PBShaderExp,
      direction: PBShaderExp
    ) {
      const pb = scope.$builder;
      const funcName = 'Z_tangentTowards';
      pb.func(funcName, [pb.vec3('normal'), pb.mat3('TBN'), pb.vec2('direction')], function () {
        this.$l.t = pb.add(pb.mul(this.TBN[0], this.direction.x), pb.mul(this.TBN[1], this.direction.y));
        this.t = pb.sub(this.t, pb.mul(this.normal, pb.dot(this.normal, this.t)));
        this.$if(pb.lessThan(pb.dot(this.t, this.t), 1e-6), function () {
          // A normal map turned the normal onto the direction, which the other axis still gives
          this.$l.b = pb.sub(pb.mul(this.TBN[1], this.direction.x), pb.mul(this.TBN[0], this.direction.y));
          this.t = pb.cross(this.b, this.normal);
        });
        this.$return(pb.normalize(this.t));
      });
      return scope.$g[funcName](normal, TBN, direction) as PBShaderExp;
    }
  } as unknown as T & { new (...args: any[]): IMixinPBRBRDF };
  return cls;
}
