import type { Nullable } from '@zephyr3d/base';
import type { BindGroup, PBGlobalScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import { declareProbeUniforms, sampleProbeSH } from '../../shaders/probes';
import type { ProbeVolume } from '../gi/probe_volume';
import { getActiveProbeVolume } from '../gi/probe_volume';
import type { DrawContext } from '../drawable';
import { texelPassesUseCompute } from '../texel_pass';

/**
 * Length of the normal a point of the medium is sampled with: none would do, as the medium scatters
 * light from every side, and a vanishing one weighs the probes alike, as their wrap weight does at
 * a right angle, while keeping the read of their maps along it defined.
 */
const MEDIUM_NORMAL_LENGTH = 1e-4;

/**
 * The probe volume of the scene's global illumination the fog takes its indirect light from, or null
 * when there is none to read: global illumination off, its volume not built yet, or not WebGPU.
 * @internal
 */
export function getFogProbeVolume(ctx: DrawContext): Nullable<ProbeVolume> {
  return texelPassesUseCompute() ? getActiveProbeVolume(ctx.scene) : null;
}

/**
 * Declares what {@link fogProbeLighting} reads: the probe volume with its spherical harmonics.
 * @internal
 */
export function declareFogProbes(scope: PBGlobalScope) {
  declareProbeUniforms(scope, 0, false, false, true);
}

/**
 * Binds what {@link declareFogProbes} declares.
 * @internal
 */
export function setFogProbes(bindGroup: BindGroup, probes: ProbeVolume) {
  probes.applyBindGroup(bindGroup, false, true);
}

/**
 * The indirect light of the global illumination's probes at a point of the medium, evaluated as the
 * sky light is: the irradiance of the probes around it (E/π, pre-exposed, with the probes' read scale)
 * from its constant and linear spherical harmonic bands, at `v`, never negative; and how fully the
 * probes cover the point in alpha, for the caller to blend the sky light in where they do not.
 *
 * @param pos - World position of the point.
 * @param toViewer - From the point to the eye.
 * @param v - Where the harmonics are evaluated, see fogSkyLighting.
 * @internal
 */
export function fogProbeLighting(
  scope: PBInsideFunctionScope,
  pos: PBShaderExp,
  toViewer: PBShaderExp,
  v: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_fogProbeLighting';
  pb.func(funcName, [pb.vec3('pos'), pb.vec3('toViewer'), pb.vec3('v')], function () {
    this.$l.shR = pb.vec4(0);
    this.$l.shG = pb.vec4(0);
    this.$l.shB = pb.vec4(0);
    this.$l.shS = pb.vec4(0);
    this.$l.exact = pb.vec4(0);
    this.$l.coverage = sampleProbeSH(
      this,
      this.pos,
      pb.mul(pb.normalize(this.toViewer), MEDIUM_NORMAL_LENGTH),
      this.toViewer,
      this.shR,
      this.shG,
      this.shB,
      this.shS,
      this.exact
    );
    this.$l.basis = pb.vec4(1, this.v);
    this.$return(
      pb.vec4(
        pb.max(
          pb.vec3(pb.dot(this.shR, this.basis), pb.dot(this.shG, this.basis), pb.dot(this.shB, this.basis)),
          pb.vec3(0)
        ),
        pb.clamp(this.coverage, 0, 1)
      )
    );
  });
  return pb.getGlobalScope()[funcName](pos, toViewer, v) as PBShaderExp;
}
