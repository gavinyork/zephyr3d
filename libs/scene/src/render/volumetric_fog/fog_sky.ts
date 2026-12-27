import type { PBGlobalScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';

/**
 * How the fog reads the sky light: from the environment light's irradiance SH, kept in a uniform
 * buffer or a 3x3 texture, or from four vectors made on the CPU for the ambient light types.
 * @internal
 */
export type FogSkyLightMode = 'shBuffer' | 'shTexture' | 'uniform';

/** @internal */
export const FOG_SKY_SH = 'Z_fogSkySH';
/** @internal */
export const FOG_SKY_WINDOW = 'Z_fogSkyWindow';
/** @internal */
export const FOG_SKY_LINEAR = 'Z_fogSkyLinear';

/**
 * Names of the uniforms {@link fogSkyLighting} reads: the spherical harmonics and their window for
 * the 'shBuffer' and 'shTexture' modes, the four vectors for the 'uniform' mode.
 * @internal
 */
export interface FogSkyLightNames {
  sh: string;
  window: string;
  linear: string;
}

/** The uniforms {@link declareFogSkyLight} declares. @internal */
export const FOG_SKY_NAMES: Readonly<FogSkyLightNames> = {
  sh: FOG_SKY_SH,
  window: FOG_SKY_WINDOW,
  linear: FOG_SKY_LINEAR
};

/**
 * Henyey-Greenstein phase function, the PBRT convention: `cosTheta` is between the direction to the
 * light and the direction the light leaves towards the eye, so a positive `g` scatters forward.
 * @internal
 */
export function fogPhaseHG(scope: PBInsideFunctionScope, g: PBShaderExp, cosTheta: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_fogPhaseHG';
  pb.func(funcName, [pb.float('g'), pb.float('cosTheta')], function () {
    this.$l.numer = pb.sub(1, pb.mul(this.g, this.g));
    this.$l.denom = pb.max(pb.add(pb.add(1, pb.mul(this.g, this.g)), pb.mul(this.g, this.cosTheta, 2)), 1e-6);
    this.$return(pb.div(this.numer, pb.mul(4 * Math.PI, this.denom, pb.sqrt(this.denom))));
  });
  return pb.getGlobalScope()[funcName](g, cosTheta) as PBShaderExp;
}

/** Declares what {@link fogSkyLighting} reads for `mode`. @internal */
export function declareFogSkyLight(scope: PBGlobalScope, mode: FogSkyLightMode) {
  const pb = scope.$builder;
  if (mode === 'shBuffer') {
    scope[FOG_SKY_SH] = pb.vec4[9]().uniformBuffer(0);
    scope[FOG_SKY_WINDOW] = pb.vec3().uniform(0);
  } else if (mode === 'shTexture') {
    scope[FOG_SKY_SH] = pb.tex2D().sampleType('unfilterable-float').uniform(0);
    scope[FOG_SKY_WINDOW] = pb.vec3().uniform(0);
  } else {
    // (constant, factor of v.x, factor of v.y, factor of v.z)
    scope[FOG_SKY_LINEAR] = pb.vec4[4]().uniform(0);
  }
}

/**
 * The sky light's diffuse irradiance (E/π, as the environment light gives it) evaluated with its
 * constant and linear spherical harmonic bands only, at `v`, which need not be a unit vector: at
 * v = 0 it is the mean over the sphere. Never negative. `names` says which uniforms hold the sky
 * light, those of {@link declareFogSkyLight} by default.
 * @internal
 */
export function fogSkyLighting(
  scope: PBInsideFunctionScope,
  mode: FogSkyLightMode,
  v: PBShaderExp,
  names: Readonly<FogSkyLightNames> = FOG_SKY_NAMES
) {
  const pb = scope.$builder;
  const funcName = `Z_fogSkyLighting_${mode}_${mode === 'uniform' ? names.linear : names.sh}`;
  pb.func(funcName, [pb.vec3('v')], function () {
    if (mode === 'uniform') {
      const k = this[names.linear];
      this.$l.e = pb.add(
        k[0].xyz,
        pb.mul(k[1].xyz, this.v.x),
        pb.mul(k[2].xyz, this.v.y),
        pb.mul(k[3].xyz, this.v.z)
      );
    } else {
      // The real SH basis of the environment light's evaluation: Y0, then -y, z, -x for band 1
      const coef = (i: number) =>
        mode === 'shBuffer'
          ? this[names.sh][i].xyz
          : pb.textureLoad(this[names.sh], pb.ivec2(i % 3, Math.floor(i / 3)), 0).rgb;
      this.$l.w = this[names.window];
      this.$l.e = pb.mul(coef(0), 0.2820947917, this.w.x);
      this.e = pb.add(
        this.e,
        pb.mul(
          pb.add(
            pb.mul(coef(1), pb.mul(this.v.y, -0.4886025119)),
            pb.mul(coef(2), pb.mul(this.v.z, 0.4886025119)),
            pb.mul(coef(3), pb.mul(this.v.x, -0.4886025119))
          ),
          this.w.y
        )
      );
    }
    this.$return(pb.max(this.e, pb.vec3(0)));
  });
  return pb.getGlobalScope()[funcName](v) as PBShaderExp;
}
