import type { PBGlobalScope, PBInsideFunctionScope, PBShaderExp, SamplerOptions } from '@zephyr3d/device';
import type { Texture3D } from '@zephyr3d/device';

/**
 * Debug output of the volumetric fog, drawn in place of the scene where the fog is composited:
 * - `inscatter`: the light the fog scatters towards the eye;
 * - `transmittance`: how much of the scene shows through the fog, white where it all does;
 * - `slices`: the froxel slice each pixel's depth falls in, as alternating colors;
 * - `history`: the in-scattering, with red where the froxels could not reuse the frames before,
 *   as where the view just uncovered them, which then fades as they build up their history again.
 * @public
 */
export type VolumetricFogDebugOutput = 'none' | 'inscatter' | 'transmittance' | 'slices' | 'history';

/** @internal */
export const VOLUMETRIC_FOG_DEBUG_MODES: readonly VolumetricFogDebugOutput[] = [
  'none',
  'inscatter',
  'transmittance',
  'slices',
  'history'
];

/**
 * The volumetric fog of a view, which the passes compositing fog read.
 * @public
 */
export interface VolumetricFogResult {
  /**
   * rgba16f, one texel per froxel: the in-scattered light from the start of the fog to the center
   * of the froxel, pre-exposed (rgb), and the transmittance over the same span (a).
   */
  integrated: Texture3D;
  /**
   * Two vec4 for the shaders reading the volume:
   * - (B, O, S, 1 / slices): the slice of a view depth d is log2(d * B + O) * S;
   * - (start distance, distance the fog ends at, debug output, 0): no volumetric fog before the
   *   start distance, and the analytic height fog takes over past the end; the debug output as its
   *   index among 'none', 'inscatter', 'transmittance', 'slices' and 'history'.
   */
  uniforms: Float32Array<ArrayBuffer>;
}

/** Trilinear, clamped on all three axes. @internal */
export const VOLUMETRIC_FOG_SAMPLER: SamplerOptions = {
  addressU: 'clamp',
  addressV: 'clamp',
  addressW: 'clamp',
  magFilter: 'linear',
  minFilter: 'linear',
  mipFilter: 'none'
};

/** @internal */
export const UNIFORM_NAME_VOLUMETRIC_FOG = 'Z_UniformVolumetricFog';
/** @internal */
export const UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS = 'Z_UniformVolumetricFogParams';

/**
 * Declares the integrated volume and its parameters, see {@link VolumetricFogResult.uniforms}.
 * @internal
 */
export function declareVolumetricFogUniforms(scope: PBGlobalScope) {
  const pb = scope.$builder;
  scope[UNIFORM_NAME_VOLUMETRIC_FOG] = pb.tex3D().uniform(0).withSampler(VOLUMETRIC_FOG_SAMPLER);
  scope[UNIFORM_NAME_VOLUMETRIC_FOG_PARAMS] = pb.vec4[2]().uniform(0);
}

/**
 * Distance along the view ray from the eye to where the analytic height fog starts, so that it
 * picks up where the volumetric fog ends: the fog ends at a plane of constant view depth, which the
 * ray reaches at `endDistance * distance / viewDepth`, for a point `distance` away along the ray at
 * `viewDepth`. 0 for a point behind the eye.
 * @internal
 */
export function volumetricFogExcludeDistance(
  scope: PBInsideFunctionScope,
  endDistance: PBShaderExp,
  distance: PBShaderExp,
  viewDepth: PBShaderExp
) {
  const pb = scope.$builder;
  return scope.$choice(
    pb.greaterThan(viewDepth, 1e-6),
    pb.div(pb.mul(endDistance, distance), pb.max(viewDepth, 1e-6)),
    pb.float(0)
  ) as PBShaderExp;
}

/**
 * The volumetric fog between the eye and a point, composited in front of `fog`, the analytic fog
 * of the point (in-scattering in rgb, transmittance in a), which must leave out the span the
 * volume covers, see {@link volumetricFogExcludeDistance}.
 *
 * `uv` is the point's screen position (0 to 1 across the unjittered view, y as NDC y), `viewDepth`
 * its view depth; a point at the far plane (`isSky`) takes the fog through the whole volume.
 * @internal
 */
export function compositeVolumetricFog(
  scope: PBInsideFunctionScope,
  volume: PBShaderExp,
  zParams: PBShaderExp,
  params: PBShaderExp,
  uv: PBShaderExp,
  viewDepth: PBShaderExp,
  isSky: PBShaderExp | boolean,
  fog: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_compositeVolumetricFog';
  pb.func(
    funcName,
    [
      pb.vec4('zParams'),
      pb.vec4('params'),
      pb.vec2('uv'),
      pb.float('viewDepth'),
      pb.bool('isSky'),
      pb.vec4('fog')
    ],
    function () {
      this.$l.slice = pb.mul(
        pb.log2(pb.max(pb.add(pb.mul(this.viewDepth, this.zParams.x), this.zParams.y), 1e-6)),
        this.zParams.z
      );
      this.$l.w = this.$choice(this.isSky, pb.float(1), pb.mul(this.slice, this.zParams.w));
      this.$l.vf = pb.textureSampleLevel(volume, pb.vec3(this.uv, pb.clamp(this.w, 0, 1)), 0);
      // None in front of the start distance: the soft start is in the volume itself
      this.vf = pb.mix(
        pb.vec4(0, 0, 0, 1),
        this.vf,
        pb.clamp(pb.mul(pb.sub(this.viewDepth, this.params.x), 1e8), 0, 1)
      );
      this.$l.result = pb.vec4(
        pb.add(this.vf.rgb, pb.mul(this.fog.rgb, this.vf.a)),
        pb.mul(this.vf.a, this.fog.a)
      );
      const debugMode = (name: string) =>
        VOLUMETRIC_FOG_DEBUG_MODES.indexOf(name as VolumetricFogDebugOutput);
      // Debug output replaces the scene: alpha 0 under the fog blending. The history view is the
      // in-scattering, which the light scattering pass paints red where it found no history
      this.$if(
        pb.or(pb.equal(this.params.z, debugMode('inscatter')), pb.equal(this.params.z, debugMode('history'))),
        function () {
          this.result = pb.vec4(this.vf.rgb, 0);
        }
      )
        .$elseif(pb.equal(this.params.z, debugMode('transmittance')), function () {
          this.result = pb.vec4(pb.vec3(this.vf.a), 0);
        })
        .$elseif(pb.equal(this.params.z, debugMode('slices')), function () {
          this.$l.index = pb.floor(pb.clamp(this.slice, 0, pb.div(1, this.zParams.w)));
          this.$l.parity = pb.sub(this.index, pb.mul(pb.floor(pb.mul(this.index, 1 / 3)), 3));
          this.$l.tint = this.$choice(
            pb.lessThan(this.parity, 0.5),
            pb.vec3(1, 0.2, 0.2),
            this.$choice(pb.lessThan(this.parity, 1.5), pb.vec3(0.2, 1, 0.2), pb.vec3(0.2, 0.2, 1))
          );
          this.result = pb.vec4(
            pb.mul(this.tint, pb.add(0.25, pb.mul(0.75, pb.mul(this.index, this.zParams.w)))),
            0
          );
        });
      this.$return(this.result);
    }
  );
  return scope[funcName](zParams, params, uv, viewDepth, isSky, fog) as PBShaderExp;
}
