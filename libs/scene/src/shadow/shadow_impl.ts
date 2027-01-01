import type {
  BindGroup,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  RenderStateSet,
  TextureFormat
} from '@zephyr3d/device';
import type { ShadowMapParams, ShadowMapType, ShadowMode } from './shadowmapper';
import { REVERSE_Z, Vector4, type Nullable } from '@zephyr3d/base';
import {
  applyShadowDepthBias,
  isDeviceDepthShadow,
  ndcToShadowCoord3,
  sampleShadowMap,
  shadowCoordDepthInRange
} from '../shaders/shadow';
import { computeShadowBias, computeShadowBiasCSM } from './shader';

/** @internal */
export function getShadowMapFarthestDepth(lightType: number) {
  return REVERSE_Z && isDeviceDepthShadow(lightType) ? 0 : 1;
}

/** @internal */
export function getPackedShadowMapClearColor(lightType: number) {
  // The RGBA8 decoder assigns the alpha channel a weight of 1, so the
  // normalized depth endpoints are represented by transparent/opaque black.
  return new Vector4(0, 0, 0, getShadowMapFarthestDepth(lightType));
}

/** @internal */
export abstract class ShadowImpl {
  protected _resourceDirty: boolean;
  /**
   * Whether the shadow map in use holds casters that let a part of the light pass, drawn with that
   * part of their texels missing in a pattern of 4x4 texels, see `MeshMaterial.castsPartialShadow`.
   * Set by the shadow mapper once the map is drawn. A lookup of fewer texels than that widens where
   * it is set, so that the pattern does not show.
   */
  partialCasters: boolean;
  constructor() {
    this._resourceDirty = true;
    this.partialCasters = false;
  }
  /**
   * How many texels further the lookups reach where {@link partialCasters} is set. The normal offset
   * grows by as much, which keeps a surface from shadowing itself there.
   */
  getPartialCasterReach() {
    return 0;
  }
  /**
   * Reach in texels of a blur of the shadow map. Its samples, evenly spaced, cover whole periods of the
   * pattern of {@link partialCasters} where there are such casters, which the blur then leaves nothing of.
   */
  protected getBlurSize(blurSize: number, kernelSize: number) {
    if (!this.partialCasters || kernelSize < 3) {
      return blurSize;
    }
    const period = (2 * (kernelSize - 1)) / kernelSize;
    const count = Math.max(1, Math.round(blurSize / period));
    return (count % kernelSize === 0 ? count + 1 : count) * period;
  }
  invalidateResource() {
    this._resourceDirty = true;
  }
  updateResources(shadowMapParams: ShadowMapParams) {
    this.doUpdateResources(shadowMapParams);
  }
  abstract getType(): ShadowMode;
  abstract getShadowMapBorder(shadowMapParams: ShadowMapParams): number;
  getShadowMapClearColor(shadowMapParams: ShadowMapParams) {
    const colorAttachment = shadowMapParams.shadowMapFramebuffer?.getColorAttachments()[0];
    // Empty texels must read as "farthest": under reverse-Z that is 0 for
    // device-encoded directional/rect maps, 1 for linear point/spot maps.
    const farthest = getShadowMapFarthestDepth(shadowMapParams.lightType);
    return colorAttachment
      ? colorAttachment.isFloatFormat()
        ? new Vector4(farthest, farthest, farthest, 1)
        : getPackedShadowMapClearColor(shadowMapParams.lightType)
      : null;
  }
  /**
   * Depth format for shadow maps rendered into a native depth attachment.
   *
   * Float depth on every backend, so shadow maps share the near-uniform
   * precision distribution of reverse-Z, unless the light asks for 16-bit depth.
   * @internal
   */
  protected preferredShadowMapDepthFormat(shadowMapParams: ShadowMapParams): TextureFormat {
    return shadowMapParams.depth16 ? 'd16' : 'd32f';
  }
  abstract getParams(out?: Vector4): Vector4;
  /**
   * Number of geometry passes this implementation needs over the shadow casters.
   *
   * Almost every technique rasterises the casters once and post-processes the
   * result, which is what {@link postRenderShadowMap} is for - it runs after the
   * geometry is on the map and receives no scene state, so a blur or resolve
   * fits there but a second draw of the casters does not.
   *
   * Deep opacity maps do need that second draw: the first pass establishes the
   * frontmost depth per texel and the second accumulates transmittance in layers
   * measured from it, so the casters must be rasterised again with the first
   * pass's output already available. Returning a count above one makes
   * `ShadowMapper.render` repeat the draw, calling {@link beginGeometryPass}
   * before each one.
   *
   * @returns The number of passes; one unless overridden.
   */
  getGeometryPassCount(_shadowMapParams: ShadowMapParams): number {
    return 1;
  }
  /**
   * Whether this implementation can split a directional light into cascades.
   *
   * Cascades need one shadow map per split, which every depth-based technique
   * gets by rendering into array layers. A technique whose storage is already
   * spoken for - a deep opacity map packs layer depth and coverage into the one
   * texture the receiver is allowed to bind - has nowhere to put them, and asks
   * to be driven with a single split instead.
   *
   * @returns True unless overridden.
   */
  supportsCascades(): boolean {
    return true;
  }
  /**
   * Whether a receiver can blend two cascades where one reaches into the next, see
   * `ShadowMapper.cascadeTransition`.
   *
   * The second cascade is looked up only for the pixels in the band, so a technique whose lookup
   * takes screen-space derivatives, which must run for every pixel alike, cannot; its cascades meet
   * without blending.
   *
   * @returns True unless overridden.
   */
  blendsCascades(): boolean {
    return true;
  }
  /**
   * Prepares state for the given geometry pass.
   *
   * Only called when {@link getGeometryPassCount} returns more than one. The
   * index is zero-based. Implementations that vary the emitted shader between
   * passes must fold the index into {@link getShaderHash} as well, since the
   * shadow pass keys its programs on that hash.
   *
   * @param shadowMapParams - Current shadow map state.
   * @param pass - Zero-based index of the geometry pass about to run.
   */
  beginGeometryPass(_shadowMapParams: ShadowMapParams, _pass: number): void {}
  /**
   * Last say on the render states a shadow caster is drawn with.
   *
   * Runs after the material has set up its own states, in the same spirit as the
   * OIT hook on the transparent pass. Techniques that rasterise the casters once
   * want the defaults - depth test and write on, no blending - and leave this
   * alone. An accumulating pass wants the opposite and overrides it here rather
   * than teaching the material about shadow implementations.
   *
   * @param shadowMapParams - Current shadow map state.
   * @param stateSet - The state set about to be applied, already populated.
   */
  setCasterRenderStates(_shadowMapParams: ShadowMapParams, _stateSet: RenderStateSet): void {}
  /**
   * Declares any extra resources the caster shader needs, in bind group 0.
   *
   * The shadow map pass otherwise gives a caster only the camera and the light,
   * which is all a technique needs when it just records depth. One that reads
   * back its own earlier output - a deep opacity map measuring layers from the
   * frontmost strand - declares that input here instead of the pass hard-coding
   * knowledge of the implementation.
   *
   * @param scope - Global shader scope of the caster program.
   * @param shadowMapParams - Current shadow map state.
   */
  declareCasterUniforms(_scope: PBGlobalScope, _shadowMapParams: ShadowMapParams): void {}
  /**
   * Binds whatever {@link declareCasterUniforms} declared.
   *
   * @param bindGroup - Bind group 0 of the caster program.
   * @param shadowMapParams - Current shadow map state.
   */
  applyCasterUniforms(_bindGroup: BindGroup, _shadowMapParams: ShadowMapParams): void {}
  /**
   * Whether casters should still be alpha-clipped before their shadow output.
   *
   * A depth-recording technique wants the clip: a fragment that fails it is not
   * there, and letting it write depth would block light with geometry the eye
   * never sees. A technique that records coverage instead wants the raw alpha,
   * because the clip destroys exactly the quantity it is accumulating - a
   * dithered caster survives with probability alpha and then contributes alpha,
   * which accumulates alpha squared, and a cutoff drops the thin strands that
   * carry most of a groom's transmittance.
   *
   * @param shadowMapParams - Current shadow map state.
   * @returns True unless overridden.
   */
  clipsCasterAlpha(_shadowMapParams: ShadowMapParams): boolean {
    return true;
  }
  abstract getShadowMap(shadowMapParams: ShadowMapParams): ShadowMapType;
  abstract postRenderShadowMap(shadowMapParams: ShadowMapParams): void;
  abstract getDepthScale(): number;
  abstract setDepthScale(val: number): void;
  abstract resourceDirty(): boolean;
  abstract doUpdateResources(shadowMapParams: ShadowMapParams): void;
  abstract getShaderHash(): string;
  /**
   * Fragment output for a shadow caster.
   *
   * @param shadowMapParams - Current shadow map state.
   * @param scope - Caster fragment scope.
   * @param worldPos - World position of the fragment.
   * @param alpha - The material's own alpha, or null when it computes no fragment
   * colour and the fragment is therefore fully opaque. Depth-recording techniques
   * ignore it - by the time this runs the fragment has already survived whatever
   * alpha test applies - but one that records absorption needs the value itself.
   * It must be passed rather than read out of `scope`, because the caller's
   * `outColor` is local to the material's own shader function and defaults to a
   * zero vector when no colour was computed, which is indistinguishable from a
   * genuinely transparent fragment.
   */
  abstract computeShadowMapDepth(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    worldPos: PBShaderExp,
    alpha: Nullable<PBShaderExp>
  ): PBShaderExp;
  /**
   * Shadow factor for a receiver, 1 meaning fully lit.
   *
   * @param worldNormal - The receiver's geometric normal, when the caller has
   *   one. Implementations filtering a wide kernel over a cube map use it to
   *   compare each tap against the receiver's own plane.
   */
  abstract computeShadow(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    shadowVertex: PBShaderExp,
    NdotL: PBShaderExp,
    worldNormal?: PBShaderExp
  ): PBShaderExp;
  abstract computeShadowCSM(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    shadowVertex: PBShaderExp,
    NdotL: PBShaderExp,
    split: PBShaderExp
  ): PBShaderExp;
  /**
   * Shadow factor of a directional light at a point inside a participating medium, 1 meaning
   * fully lit.
   *
   * A point in a medium has no surface, so there is no normal to offset along, no receiver plane
   * and no N.L; the lookup may run in a compute program, which has no screen-space derivatives;
   * and a froxel volume makes one per froxel, so it must be cheap. The default compares the depth
   * once, which is what a technique filtering a kernel of comparisons comes down to. A technique
   * whose map holds something other than a depth to compare overrides it with its own lookup,
   * which on a prefiltered map is a single fetch already.
   *
   * @param shadowVertex - The point in the light's clip space, see
   *   `ShaderHelper.calculateShadowSpaceVertex`.
   * @param split - The cascade of the point, or null for a shadow map without cascades.
   */
  computeShadowInMedium(
    shadowMapParams: ShadowMapParams,
    scope: PBInsideFunctionScope,
    shadowVertex: PBShaderExp,
    split: Nullable<PBShaderExp>
  ): PBShaderExp {
    const pb = scope.$builder;
    const lightType = shadowMapParams.lightType;
    const shadowMap = shadowMapParams.shadowMap!;
    const layered = !!split && shadowMap.isTexture2DArray();
    const funcName = split ? 'lib_computeShadowInMediumCSM' : 'lib_computeShadowInMedium';
    pb.func(funcName, [pb.vec4('shadowVertex'), ...(split ? [pb.int('split')] : [])], function () {
      this.$l.shadowCoord = ndcToShadowCoord3(this, pb.div(this.shadowVertex.xyz, this.shadowVertex.w));
      this.$l.inRange = pb.all(
        pb.bvec2(
          pb.all(
            pb.bvec4(
              pb.greaterThanEqual(this.shadowCoord.x, 0),
              pb.lessThanEqual(this.shadowCoord.x, 1),
              pb.greaterThanEqual(this.shadowCoord.y, 0),
              pb.lessThanEqual(this.shadowCoord.y, 1)
            )
          ),
          shadowCoordDepthInRange(this, this.shadowCoord.z)
        )
      );
      this.$l.shadow = pb.float(1);
      this.$if(this.inRange, function () {
        this.$l.bias = split
          ? computeShadowBiasCSM(this, pb.float(1), this.split)
          : computeShadowBias(lightType, this, this.shadowCoord.z, pb.float(1), false);
        this.$l.z = applyShadowDepthBias(this, this.shadowCoord.z, this.bias, isDeviceDepthShadow(lightType));
        this.shadow = sampleShadowMap(
          this,
          lightType,
          shadowMap.format,
          this.shadowCoord.xy,
          this.z,
          layered ? this.split : undefined
        );
      });
      this.$return(this.shadow);
    });
    return (
      split ? pb.getGlobalScope()[funcName](shadowVertex, split) : pb.getGlobalScope()[funcName](shadowVertex)
    ) as PBShaderExp;
  }
  abstract getShadowMapColorFormat(shadowMapParams: ShadowMapParams): Nullable<TextureFormat>;
  abstract getShadowMapDepthFormat(shadowMapParams: ShadowMapParams): TextureFormat;
  abstract useNativeShadowMap(shadowMapParams: ShadowMapParams): boolean;
}
