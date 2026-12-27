import type { PBGlobalScope, PBInsideFunctionScope, PBShaderExp, ProgramBuilder } from '@zephyr3d/device';
import { ShaderHelper } from '../../material/shader/helper';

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
 * Layout of the froxel grid shared by the fog passes:
 * - size: froxels across, down and along the view (x, y, z), 0;
 * - zParams: (B, O, S, 1 / size.z), see FogGridLayout.zParams;
 * - eye: camera position, 0;
 * - nearFar: camera near and far plane, 1 / near fade-in distance, 0;
 * - invVP: inverse of the unjittered view projection matrix.
 * @internal
 */
export function getFogGridStruct(pb: ProgramBuilder) {
  return pb.defineStruct([
    pb.vec4('size'),
    pb.vec4('zParams'),
    pb.vec4('eye'),
    pb.vec4('nearFar'),
    pb.mat4('invVP')
  ]);
}

/** View depth of slice coordinate `z`. @internal */
export function fogDepthFromSlice(scope: PBInsideFunctionScope, zParams: PBShaderExp, z: PBShaderExp) {
  const pb = scope.$builder;
  return pb.div(pb.sub(pb.exp2(pb.div(z, zParams.z)), zParams.y), zParams.x);
}

/** Slice coordinate of view depth `d`. @internal */
export function fogSliceFromDepth(scope: PBInsideFunctionScope, zParams: PBShaderExp, d: PBShaderExp) {
  const pb = scope.$builder;
  return pb.mul(pb.log2(pb.max(pb.add(pb.mul(d, zParams.x), zParams.y), 1e-6)), zParams.z);
}

/**
 * World position (xyz) and view depth (w) of the point at `offset` within froxel `cell`, offsets
 * running from 0 to 1 across the froxel. The grid spans the whole of the view in x and y, through
 * the unjittered projection, and its slices are planes of constant view depth.
 * @internal
 */
export function fogCellPosition(
  scope: PBInsideFunctionScope,
  grid: PBShaderExp,
  cell: PBShaderExp,
  offset: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_fogCellPosition';
  const FogGrid = getFogGridStruct(pb);
  pb.func(funcName, [FogGrid('grid'), pb.vec3('cell'), pb.vec3('offset')], function () {
    this.$l.uv = pb.div(pb.add(this.cell.xy, this.offset.xy), this.grid.size.xy);
    this.$l.depth = fogDepthFromSlice(this, this.grid.zParams, pb.max(pb.add(this.cell.z, this.offset.z), 0));
    this.$l.deviceZ = ShaderHelper.linearDepthToNonLinear(this, this.depth, this.grid.nearFar.xy);
    this.$l.clip = pb.vec4(
      pb.sub(pb.mul(this.uv, 2), pb.vec2(1)),
      ShaderHelper.deviceDepthToClipZ(this, this.deviceZ),
      1
    );
    this.$l.p = pb.mul(this.grid.invVP, this.clip);
    this.$return(pb.vec4(pb.div(this.p.xyz, this.p.w), this.depth));
  });
  return pb.getGlobalScope()[funcName](grid, cell, offset) as PBShaderExp;
}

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
 * v = 0 it is the mean over the sphere. Never negative.
 * @internal
 */
export function fogSkyLighting(scope: PBInsideFunctionScope, mode: FogSkyLightMode, v: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = `Z_fogSkyLighting_${mode}`;
  pb.func(funcName, [pb.vec3('v')], function () {
    if (mode === 'uniform') {
      const k = this[FOG_SKY_LINEAR];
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
          ? this[FOG_SKY_SH][i].xyz
          : pb.textureLoad(this[FOG_SKY_SH], pb.ivec2(i % 3, Math.floor(i / 3)), 0).rgb;
      this.$l.w = this[FOG_SKY_WINDOW];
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
