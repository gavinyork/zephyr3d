import type { Immutable, Nullable, Vector2, Vector4 } from '@zephyr3d/base';
import type { PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';

/**
 * Views {@link Camera.TAADebug} selects between, in place of the resolved image.
 *
 * @remarks
 * Public because the property they name is: a setter taking a bare number whose
 * legal values cannot be spelled is not usable from outside the package, and the
 * editor already surfaces them as an enum.
 *
 * @public
 */
export const TAA_DEBUG_NONE = 0;
/** {@inheritDoc TAA_DEBUG_NONE} @public */
export const TAA_DEBUG_CURRENT_COLOR = 1;
/** {@inheritDoc TAA_DEBUG_NONE} @public */
export const TAA_DEBUG_HISTORY_COLOR = 2;
/** {@inheritDoc TAA_DEBUG_NONE} @public */
export const TAA_DEBUG_VELOCITY = 3;
/** {@inheritDoc TAA_DEBUG_NONE} @public */
export const TAA_DEBUG_EDGE = 4;
/** {@inheritDoc TAA_DEBUG_NONE} @public */
export const TAA_DEBUG_ALAPH = 5;
/** {@inheritDoc TAA_DEBUG_NONE} @public */
export const TAA_DEBUG_MOTION_VECTOR = 6;
/** {@inheritDoc TAA_DEBUG_NONE} @public */
export const TAA_DEBUG_STRENGTH = 7;

const FLT_MIN = 0.00000001;
const FLT_MAX = 32767;
/** Reinhard-space ceiling whose inverse is {@link FLT_MAX}, so clipping in
 * tonemapped space keeps the same linear ceiling the resolve had when it
 * clamped afterwards. */
const TONEMAPPED_MAX = FLT_MAX / (FLT_MAX + 1);
/** Exponent factor of the current frame's reconstruction filter, a Gaussian of
 * sigma 0.47 pixel: exp(FILTER_EXPONENT * d^2). */
const FILTER_EXPONENT = -2.29;

/**
 * Weights of the current frame's reconstruction filter in {@link temporalResolve}.
 *
 * @remarks
 * The projection jitter moves the whole image, so the sample a texel holds does
 * not lie at its centre. The resolve reconstructs each pixel at its centre from
 * the cross of five texels around it, each weighted by a Gaussian of its sample's
 * distance from that centre (Karis, "High Quality Temporal Supersampling",
 * SIGGRAPH 2014). The weights only depend on the jitter, so they are computed once
 * per frame here instead of per pixel.
 *
 * @param jitter - The camera's projection jitter, see `Camera.jitterValue`
 * @param width - Width of the jittered image in pixels
 * @param height - Height of the jittered image in pixels
 * @param out - Receives the weights of the (0, -1), (-1, 0), (1, 0) and (0, 1)
 *   neighbours, normalised with the centre's, which is one minus their sum
 * @returns out
 *
 * @internal
 */
export function computeTemporalFilterWeights(
  jitter: Immutable<Vector2>,
  width: number,
  height: number,
  out: Vector4
) {
  // The jitter is added to the projection's z column, so with a perspective
  // projection (w = -z) it moves the image by -jitter in NDC and by half of that
  // in UV. Texel offset o then holds the sample from o - shift.
  const shiftX = -jitter.x * 0.5 * width;
  const shiftY = -jitter.y * 0.5 * height;
  const weight = (ox: number, oy: number) => {
    const dx = ox - shiftX;
    const dy = oy - shiftY;
    return Math.exp(FILTER_EXPONENT * (dx * dx + dy * dy));
  };
  const up = weight(0, -1);
  const left = weight(-1, 0);
  const right = weight(1, 0);
  const down = weight(0, 1);
  const total = up + left + right + down + weight(0, 0);
  return out.setXYZW(up / total, left / total, right / total, down / total);
}

/**
 * Inputs of an upsampling {@link temporalResolve}, whose current frame is smaller than its output.
 *
 * @public
 */
export interface TemporalUpsampling {
  /** vec2 size of the current frame's textures (colour, depth, motion vectors) in pixels */
  inputSize: PBShaderExp;
  /**
   * vec2 offset of the projection jitter in input pixels, as {@link computeTemporalFilterWeights}
   * derives it: input texel k holds the sample from k + 0.5 - jitterShift
   */
  jitterShift: PBShaderExp;
}

/**
 * Temporal resolve implementation
 *
 * @param scope - The shader scope
 * @param currentColorTex - 2D texture that holds the current color
 * @param historyColorTex - 2D texture that holds the history color
 * @param currentDepthTex - 2D texture that holds the scene depth
 * @param motionVectorTex - 2D texture that holds the motion vector
 * @param prevMotionVectorTex - 2D texture that holds the previous motion vector
 * @param uv - Fragment uv coordinate
 * @param workSize - Target texture size
 * @param debug - Value for debugging
 * @param historyScale - Factor the history color is multiplied by, the ratio of this frame's
 *   pre-exposure to the history's, so a history rendered at another exposure blends at this one;
 *   null for none
 * @param filterWeights - vec4 weights of the current frame's reconstruction filter for the
 *   (0, -1), (-1, 0), (1, 0) and (0, 1) neighbours, normalised with the centre's, which is one
 *   minus their sum; null to blend the jittered centre sample unfiltered. Not used when upsampling
 * @param upsampling - Set when the current frame is smaller than the output (see
 *   Camera.resolutionScale): uv and workSize are then those of the output and the history, and
 *   the current frame is reconstructed at each output pixel from the input texels around it
 * @returns
 *
 * @public
 */
export function temporalResolve(
  scope: PBInsideFunctionScope,
  currentColorTex: PBShaderExp,
  historyColorTex: PBShaderExp,
  currentDepthTex: PBShaderExp,
  motionVectorTex: PBShaderExp,
  prevMotionVectorTex: PBShaderExp,
  uv: PBShaderExp,
  workSize: PBShaderExp,
  debug = TAA_DEBUG_NONE,
  historyScale: Nullable<PBShaderExp> = null,
  filterWeights: Nullable<PBShaderExp> = null,
  upsampling: Nullable<TemporalUpsampling> = null
) {
  const pb = scope.$builder;
  const upsample = !!upsampling;
  // Helpers are defined before the functions calling them: pb emits functions in
  // definition order and GLSL requires a callee to be declared before its caller.
  pb.func('reinhard', [pb.vec3('hdr')], function () {
    // Floor at zero: x / (1 + x) has a pole at -1, and the 3x3 neighbourhood is
    // sampled straight from the scene color, which an upstream effect can leave
    // slightly negative.
    this.$l.c = pb.max(this.hdr, pb.vec3(0));
    this.$return(pb.div(this.c, pb.add(this.c, pb.vec3(1))));
  });
  pb.func('reinhardInv', [pb.vec3('sdr')], function () {
    this.$return(pb.div(this.sdr, pb.sub(pb.vec3(1), this.sdr)));
  });
  pb.func('luminance', [pb.vec3('color')], function () {
    this.$return(pb.max(pb.dot(this.color, pb.vec3(0.299, 0.587, 0.114)), 0.0001));
  });
  pb.func('getClosestVelocity', [pb.vec2('uv'), pb.vec2('texSize')], function () {
    this.$l.minDepth = pb.float(1);
    this.$l.closestUV = this.uv;
    this.$l.tmpDepth = pb.float();
    this.$l.tmpUV = pb.vec2();
    // The centre and the diagonal corners of the 3x3 block, as UE's TemporalAA.usf does (AA_CROSS):
    // a silhouette crossing the block crosses one of them too, and the resolve is bound by its
    // texture reads. The centre goes first, so it wins ties.
    for (const [i, j] of [
      [0, 0],
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1]
    ]) {
      this.tmpUV = pb.add(this.uv, pb.div(pb.vec2(i, j), this.texSize));
      this.tmpDepth = pb.textureSampleLevel(currentDepthTex, this.tmpUV, 0).r;
      this.$if(pb.lessThan(this.tmpDepth, this.minDepth), function () {
        this.minDepth = this.tmpDepth;
        this.closestUV = this.tmpUV;
      });
    }
    this.$l.motionVector = pb.textureSampleLevel(motionVectorTex, this.closestUV, 0);
    this.$return(this.motionVector.xyz);
  });
  pb.func('clipAABB', [pb.vec3('aabbMin'), pb.vec3('aabbMax'), pb.vec3('p'), pb.vec3('q')], function () {
    this.$l.r = pb.sub(this.q, this.p);
    this.$l.rMax = pb.sub(this.aabbMax, this.p);
    this.$l.rMin = pb.sub(this.aabbMin, this.p);
    this.$if(pb.greaterThan(this.r.x, pb.add(this.rMax.x, FLT_MIN)), function () {
      this.r = pb.mul(this.r, pb.div(this.rMax.x, this.r.x));
    });
    this.$if(pb.greaterThan(this.r.y, pb.add(this.rMax.y, FLT_MIN)), function () {
      this.r = pb.mul(this.r, pb.div(this.rMax.y, this.r.y));
    });
    this.$if(pb.greaterThan(this.r.z, pb.add(this.rMax.z, FLT_MIN)), function () {
      this.r = pb.mul(this.r, pb.div(this.rMax.z, this.r.z));
    });
    this.$if(pb.lessThan(this.r.x, pb.sub(this.rMin.x, FLT_MIN)), function () {
      this.r = pb.mul(this.r, pb.div(this.rMin.x, this.r.x));
    });
    this.$if(pb.lessThan(this.r.y, pb.sub(this.rMin.y, FLT_MIN)), function () {
      this.r = pb.mul(this.r, pb.div(this.rMin.y, this.r.y));
    });
    this.$if(pb.lessThan(this.r.z, pb.sub(this.rMin.z, FLT_MIN)), function () {
      this.r = pb.mul(this.r, pb.div(this.rMin.z, this.r.z));
    });
    this.$return(pb.add(this.p, this.r));
  });
  pb.func(
    'clipHistoryColor',
    [pb.vec3('colorAvg'), pb.vec3('colorAvg2'), pb.vec3('historyColor')],
    function () {
      this.$l.dev = pb.mul(
        pb.sqrt(pb.abs(pb.sub(this.colorAvg2, pb.mul(this.colorAvg, this.colorAvg)))),
        1.25
      );
      this.$l.colorMin = pb.sub(this.colorAvg, this.dev);
      this.$l.colorMax = pb.add(this.colorAvg, this.dev);
      this.$l.color = this.clipAABB(
        this.colorMin,
        this.colorMax,
        pb.clamp(this.colorAvg, this.colorMin, this.colorMax),
        this.historyColor
      );
      this.color = pb.clamp(this.color, pb.vec3(0), pb.vec3(TONEMAPPED_MAX));
      this.$return(this.color);
    }
  );
  pb.func('getDisocclusionFactor', [pb.vec2('uv'), pb.vec2('velocity'), pb.vec2('texSize')], function () {
    this.$l.prevVelocitySample = pb.textureSampleLevel(prevMotionVectorTex, this.uv, 0);
    this.$l.prevVelocity = this.prevVelocitySample.xy;
    this.$l.disocclusion = pb.sub(
      pb.length(pb.mul(pb.sub(this.velocity, this.prevVelocity), this.texSize)),
      2.5
    );
    this.$return(pb.clamp(pb.mul(this.disocclusion, 0.01), 0, 1));
  });
  pb.func('sampleHistoryColorCatmulRom9', [pb.vec2('uv'), pb.vec2('texSize')], function () {
    this.$l.samplePos = pb.mul(this.uv, this.texSize);
    this.$l.texPos1 = pb.add(pb.floor(pb.sub(this.samplePos, pb.vec2(0.5))), pb.vec2(0.5));
    this.$l.f = pb.sub(this.samplePos, this.texPos1);
    this.$l.w0 = pb.mul(
      this.f,
      pb.sub(pb.mul(this.f, pb.sub(pb.vec2(1), pb.mul(this.f, 0.5))), pb.vec2(0.5))
    );
    this.$l.w1 = pb.add(pb.vec2(1), pb.mul(this.f, this.f, pb.sub(pb.mul(this.f, 1.5), pb.vec2(2.5))));
    this.$l.w2 = pb.mul(
      this.f,
      pb.add(pb.vec2(0.5), pb.mul(this.f, pb.sub(pb.vec2(2), pb.mul(this.f, 1.5))))
    );
    this.$l.w3 = pb.mul(this.f, this.f, pb.sub(pb.mul(this.f, 0.5), pb.vec2(0.5)));
    this.$l.w12 = pb.add(this.w1, this.w2);
    this.$l.offset12 = pb.div(this.w2, pb.add(this.w1, this.w2));
    this.$l.texPos0 = pb.sub(this.texPos1, pb.vec2(1));
    this.$l.texPos3 = pb.add(this.texPos1, pb.vec2(2));
    this.$l.texPos12 = pb.add(this.texPos1, this.offset12);
    this.texPos0 = pb.div(this.texPos0, this.texSize);
    this.texPos3 = pb.div(this.texPos3, this.texSize);
    this.texPos12 = pb.div(this.texPos12, this.texSize);
    this.$l.result = pb.vec3(0);
    this.$l.weightSum = pb.float(0);
    this.$l.tapMin = pb.vec3(1e30);
    this.$l.tapMax = pb.vec3(-1e30);
    // The cross of the 3x3 bilinear taps (Jimenez, "Filmic SMAA", SIGGRAPH 2016): the four corners
    // weigh a product of two negative lobes, under 0.006 each, and are left out with the rest
    // renormalized, as the resolve is bound by its texture reads.
    const taps: [string, string, string, string][] = [
      ['texPos12', 'w12', 'texPos0', 'w0'],
      ['texPos0', 'w0', 'texPos12', 'w12'],
      ['texPos12', 'w12', 'texPos12', 'w12'],
      ['texPos3', 'w3', 'texPos12', 'w12'],
      ['texPos12', 'w12', 'texPos3', 'w3']
    ];
    this.$l.tapWeight = pb.float(0);
    for (const [px, wx, py, wy] of taps) {
      this.$l.tap = pb.textureSampleLevel(historyColorTex, pb.vec2(this[px].x, this[py].y), 0).rgb;
      this.tapWeight = pb.mul(this[wx].x, this[wy].y);
      this.result = pb.add(this.result, pb.mul(this.tap, this.tapWeight));
      this.weightSum = pb.add(this.weightSum, this.tapWeight);
      this.tapMin = pb.min(this.tapMin, this.tap);
      this.tapMax = pb.max(this.tapMax, this.tap);
    }
    this.result = pb.div(this.result, this.weightSum);
    // Anti-ringing: Catmull-Rom's negative lobes scale with the contrast they straddle. Beside a
    // texel at the sky's output clamp (the sun disk, ~32256) a lobe of -0.07 subtracts thousands
    // from a sky pixel near 1; the result is floored to black, the clip box of a pixel whose
    // neighbourhood mixes disk and sky reaches below zero and keeps it, and the low blend weight a
    // large current/history difference gets holds it there -- dark specks around the disk while the
    // camera moves. Bounding the filter by the texels it read keeps it from inventing values.
    this.$return(pb.clamp(this.result, pb.max(this.tapMin, pb.vec3(0)), this.tapMax));
  });
  if (upsample) {
    // Distance, in Reinhard space, of the history at historyUV from a colour
    pb.func('historyDistanceTo', [pb.vec2('historyUV'), pb.vec3('clippedColor')], function () {
      this.$l.historySample = pb.textureSampleLevel(historyColorTex, this.historyUV, 0).rgb;
      if (historyScale) {
        this.historySample = pb.mul(this.historySample, historyScale);
      }
      this.$return(
        pb.length(
          pb.sub(
            pb.clamp(this.reinhard(this.historySample), pb.vec3(0), pb.vec3(TONEMAPPED_MAX)),
            this.clippedColor
          )
        )
      );
    });
  }
  pb.func(
    'temporalResolve',
    [
      pb.vec2('screenUV'),
      pb.vec2('texSize'),
      ...(upsample ? [pb.vec2('inputSize'), pb.vec2('jitterShift')] : [])
    ],
    function () {
      if (upsample) {
        // The output pixel's centre in input pixels, and the input texel whose jittered sample lands
        // nearest to it: texel k holds the sample from k + 0.5 - jitterShift
        this.$l.inputPos = pb.mul(this.screenUV, this.inputSize);
        this.$l.centreTexel = pb.floor(pb.add(this.inputPos, this.jitterShift));
        this.$l.centreUV = pb.div(pb.add(this.centreTexel, pb.vec2(0.5)), this.inputSize);
        this.$l.outputPerInput = pb.div(this.texSize, this.inputSize);
      }
      // Where the current frame is read, and the size its neighbours step by: the input texel
      // nearest to the pixel when upsampling, the pixel itself otherwise
      const centreUV = upsample ? this.centreUV : this.screenUV;
      const inputSize = upsample ? this.inputSize : this.texSize;
      this.$l.velocitySample = pb.textureSampleLevel(motionVectorTex, centreUV, 0);
      this.$l.velocity = this.velocitySample.xy;
      this.$l.sampleColor = pb.textureSampleLevel(currentColorTex, centreUV, 0).rgb;
      if (!upsample) {
        this.$if(
          pb.and(pb.greaterThanEqual(this.velocity.x, 5e4), pb.greaterThanEqual(this.velocity.y, 5e4)),
          function () {
            this.$return(this.sampleColor);
          }
        );
      }
      // Reproject with the depth-dilated (closest) velocity so silhouette pixels
      // follow the foreground geometry; using the center velocity causes edge
      // crawling/shimmer at object boundaries.
      this.$l.velocityClosest = this.getClosestVelocity(centreUV, inputSize);
      this.$l.reprojectedUV = pb.sub(this.screenUV, this.velocityClosest.xy);
      //this.$l.historyColor = pb.textureSampleLevel(historyColorTex, this.reprojectedUV, 0).rgb;
      this.$l.historyColor = this.sampleHistoryColorCatmulRom9(this.reprojectedUV, this.texSize);
      if (historyScale) {
        this.historyColor = pb.mul(this.historyColor, historyScale);
      }
      this.$l.blendFactor = pb.div(this.velocityClosest.z, 50000);
      // The 3x3 neighbourhood of the current frame, row by row from (-1, -1); c4
      // is the centre.
      for (let j = -1; j <= 1; j++) {
        for (let i = -1; i <= 1; i++) {
          const k = (j + 1) * 3 + i + 1;
          this.$l[`c${k}`] =
            k === 4
              ? this.sampleColor
              : pb.textureSampleLevel(currentColorTex, pb.add(centreUV, pb.div(pb.vec2(i, j), inputSize)), 0)
                  .rgb;
        }
      }
      // Reconstruct the current frame at the pixel centre. Blending the jittered
      // centre sample instead feeds the jitter itself into the history: the small
      // frame-to-frame differences it causes on fine, low contrast texture are
      // exactly the ones the minimum contribution below lets through unattenuated.
      //
      // The weights are purely spatial, without Karis' 1 / (1 + luma) on each
      // tap. Bloom builds its pyramid from this output, so the filter has to keep
      // the HDR energy of the frame: a normalised linear filter does, whatever the
      // jitter. The inverse-luma weights do not -- a texel of the sun disk (~32000)
      // beside sky near 1 gets a weight of 1/32000 against 1/2, so every pixel
      // whose cross reaches past the disk rim collapses to a few times sky level,
      // by an amount that depends on how much weight the jitter gives the sky
      // taps. The disk then loses a ring of pixels whose width changes every
      // frame, and its halo pulses with the jitter cycle; a one-pixel specular
      // glint fares the same. The display does not need the weighting either:
      // the blend below runs in Reinhard space, which already holds a lone bright
      // sample back.
      if (upsample) {
        // Each of the 3x3 input texels weighted by a Gaussian of its sample's distance from the output
        // pixel's centre, measured in output pixels as at 1:1, so the image is as sharp as the output
        // grid allows rather than the input's. Their unnormalised sum tells how well this frame
        // covers the pixel: near 1 where a sample lands on it, far below where the nearest one is
        // most of an input texel away; the history makes up the rest, see the blend below. A
        // vanishing share of the nearest texel keeps the weights from all underflowing at small scales.
        this.$l.filterSum = pb.mul(this.c4, 1e-5);
        this.$l.filterWeightSum = pb.float(1e-5);
        this.$l.tapDelta = pb.vec2();
        this.$l.tapWeight = pb.float();
        for (let j = -1; j <= 1; j++) {
          for (let i = -1; i <= 1; i++) {
            const k = (j + 1) * 3 + i + 1;
            this.tapDelta = pb.mul(
              pb.sub(
                pb.add(this.centreTexel, pb.vec2(i + 0.5, j + 0.5)),
                pb.add(this.jitterShift, this.inputPos)
              ),
              this.outputPerInput
            );
            this.tapWeight = pb.exp(pb.mul(pb.dot(this.tapDelta, this.tapDelta), FILTER_EXPONENT));
            this.filterSum = pb.add(this.filterSum, pb.mul(this[`c${k}`], this.tapWeight));
            this.filterWeightSum = pb.add(this.filterWeightSum, this.tapWeight);
          }
        }
        this.$l.filteredColor = pb.div(this.filterSum, this.filterWeightSum);
        this.$l.coverage = pb.min(this.filterWeightSum, 1);
        // Pixels opted out of TAA take this frame alone, scaled up by the same filter
        this.$if(
          pb.and(pb.greaterThanEqual(this.velocity.x, 5e4), pb.greaterThanEqual(this.velocity.y, 5e4)),
          function () {
            this.$return(this.filteredColor);
          }
        );
      } else if (filterWeights) {
        this.$l.filteredColor = pb.add(
          pb.mul(this.c1, filterWeights.x),
          pb.mul(this.c3, filterWeights.y),
          pb.mul(this.c5, filterWeights.z),
          pb.mul(this.c7, filterWeights.w),
          pb.mul(this.c4, pb.sub(1, pb.dot(filterWeights, pb.vec4(1))))
        );
      } else {
        this.$l.filteredColor = this.sampleColor;
      }
      // The history clipping box. It is built in Reinhard space and the history is
      // tonemapped to match. Gathering it in linear HDR instead makes a single
      // specular texel of a few thousand, sitting next to neighbours near 1, blow
      // the standard deviation up until the AABB contains any history at all --
      // the clip then stops constraining exactly the pixels that flicker, which is
      // where it is needed most. Built from the raw samples, not the filtered color.
      this.$l.colorAvg = pb.vec3(0);
      this.$l.colorAvg2 = pb.vec3(0);
      this.$l.tonemappedTap = pb.vec3(0);
      for (let k = 0; k < 9; k++) {
        this.tonemappedTap = this.reinhard(this[`c${k}`]);
        this.colorAvg = pb.add(this.colorAvg, this.tonemappedTap);
        this.colorAvg2 = pb.add(this.colorAvg2, pb.mul(this.tonemappedTap, this.tonemappedTap));
      }
      this.colorAvg = pb.div(this.colorAvg, 9);
      this.colorAvg2 = pb.div(this.colorAvg2, 9);
      // Tonemap, then clip -- not the other way round. The resolve stays in
      // Reinhard space until the final reinhardInv below.
      if (upsample) {
        // The box only vouches for what its samples saw. A feature thinner than an input pixel,
        // a distant pole or cable, is missed by every one of them in some jitter phases, and the
        // box then holds the background alone: clipping to it would wipe the feature from the
        // history until a later phase hits it again, so it blinks.
        //
        // From one frame that cannot be told from a history gone stale, a shadow that has moved
        // off static ground: both leave a box of the background and a history apart from it. The
        // history around the pixel tells them apart. An input pixel away on both sides along an
        // axis, a thin feature's history already matches the box, since the box spans those
        // places; a stale region's history is as far from it there as here, and the box, which
        // would have seen that colour were it still around, is to be trusted. So the history is
        // kept only where it stands out from its own surroundings, until the centre tap, the
        // nearest sample, lands inside the pixel and the box sees what the pixel holds; and
        // wherever anything moves, now or at the reprojected position a frame earlier, it is
        // clipped so a disocclusion does not ghost.
        this.$l.tonemappedHistory = pb.clamp(
          this.reinhard(this.historyColor),
          pb.vec3(0),
          pb.vec3(TONEMAPPED_MAX)
        );
        this.$l.clippedHistory = this.clipHistoryColor(this.colorAvg, this.colorAvg2, this.tonemappedHistory);
        this.$l.clipDistance = pb.max(pb.distance(this.tonemappedHistory, this.clippedHistory), 1e-4);
        this.$l.inputTexelUV = pb.div(pb.vec2(1), this.inputSize);
        this.$l.historyOffsetX = pb.vec2(this.inputTexelUV.x, 0);
        this.$l.historyOffsetY = pb.vec2(0, this.inputTexelUV.y);
        // Along each axis, how far from the box the history on the farther side is
        this.$l.sideDistanceX = pb.max(
          this.historyDistanceTo(pb.sub(this.reprojectedUV, this.historyOffsetX), this.clippedHistory),
          this.historyDistanceTo(pb.add(this.reprojectedUV, this.historyOffsetX), this.clippedHistory)
        );
        this.$l.sideDistanceY = pb.max(
          this.historyDistanceTo(pb.sub(this.reprojectedUV, this.historyOffsetY), this.clippedHistory),
          this.historyDistanceTo(pb.add(this.reprojectedUV, this.historyOffsetY), this.clippedHistory)
        );
        // 1 where the history on both sides along some axis sits at the box, 0 where it is as far
        this.$l.thinFeature = pb.clamp(
          pb.sub(1, pb.div(pb.min(this.sideDistanceX, this.sideDistanceY), this.clipDistance)),
          0,
          1
        );
        this.$l.centreDelta = pb.abs(
          pb.mul(
            pb.sub(pb.add(this.centreTexel, pb.vec2(0.5)), pb.add(this.jitterShift, this.inputPos)),
            this.outputPerInput
          )
        );
        this.$l.prevVelocity = pb.textureSampleLevel(prevMotionVectorTex, this.reprojectedUV, 0).xy;
        this.$l.motionPixels = pb.max(
          pb.length(pb.mul(this.velocityClosest.xy, this.texSize)),
          pb.length(pb.mul(this.prevVelocity, this.texSize))
        );
        // Full clip from two output pixels of motion a frame
        this.$l.clipStrength = pb.max(
          pb.max(pb.sub(1, this.thinFeature), pb.step(pb.max(this.centreDelta.x, this.centreDelta.y), 0.5)),
          pb.clamp(pb.mul(this.motionPixels, 0.5), 0, 1)
        );
        this.prevColor = pb.mix(this.tonemappedHistory, this.clippedHistory, this.clipStrength);
      } else {
        this.prevColor = this.clipHistoryColor(
          this.colorAvg,
          this.colorAvg2,
          this.reinhard(this.historyColor)
        );
      }
      this.$l.screenFactor = this.$choice(
        pb.or(
          pb.any(pb.lessThan(this.reprojectedUV, pb.vec2(0))),
          pb.any(pb.greaterThan(this.reprojectedUV, pb.vec2(1)))
        ),
        pb.float(1),
        pb.float(0)
      );
      this.$l.disocclusionFactor = this.getDisocclusionFactor(
        this.reprojectedUV,
        this.velocityClosest.xy,
        inputSize
      );
      // prevColor is already tonemapped (and clipped in that space) above.
      this.currentColor = this.reinhard(this.filteredColor);
      // Linear luminances for the agreement test below, not the Reinhard ones
      this.$l.currentLum = this.luminance(this.filteredColor);
      this.$l.prevLum = this.luminance(this.reinhardInv(this.prevColor));
      this.$l.velocityPixels = pb.length(pb.mul(this.velocityClosest.xy, this.texSize));
      this.$l.alpha = pb.max(
        this.blendFactor,
        pb.mix(this.blendFactor, 0.2, pb.clamp(pb.div(this.velocityPixels, 20), 0, 1))
      );
      // Minimum contribution of the current frame where it and the history agree
      // to within about a percent, so convergence never stalls on the last bit.
      // It compares the filtered current color: against the raw jittered sample
      // the jitter alone differs by a few percent on fine texture and would push
      // the weight towards one there.
      //
      // The percent is of linear luminance. Measured in Reinhard space the test is
      // 1 + luma times looser, since the curve's slope there is 1 / (1 + luma)^2:
      // around 1 the difference hardly matters, but it squeezes everything above a
      // few hundred into the last percent below 1, so a sun disk texel at 32000 "agrees"
      // with the 300 the jitter gives it on the rim. Every bright pixel then took the
      // current frame whole, nothing was averaged over the jitter cycle, and bloom,
      // which reads this output, pulsed with it.
      this.alpha = pb.max(
        this.alpha,
        pb.clamp(
          pb.div(pb.mul(this.prevLum, 0.01), pb.max(pb.abs(pb.sub(this.currentLum, this.prevLum)), 1e-6)),
          0,
          1
        )
      );
      // Pixels whose motion vectors carry no strength (the sky) keep a 5% floor
      this.alpha = pb.max(this.alpha, 0.05);
      if (upsample) {
        // This frame counts for as much as it covers the pixel; where the history is invalid the
        // edge and disocclusion terms still take this frame whole
        this.alpha = pb.mul(this.alpha, this.coverage);
      }
      // Blended surfaces over the pixel take at least the share of this frame their TAA strength
      // leaves (w holds the smallest strength of them, 1 where there are none), whatever covers
      // the pixel, so small particles moving across a still background are not faded into it.
      // Read at the pixel itself: they write no depth for the closest tap to find them by.
      this.alpha = pb.max(this.alpha, pb.sub(1, this.velocitySample.w));
      this.alpha = pb.clamp(pb.add(this.alpha, this.screenFactor, this.disocclusionFactor), 0, 1);
      this.$l.resolvedColor = pb.vec3();
      if (debug === TAA_DEBUG_CURRENT_COLOR) {
        this.resolvedColor = this.currentColor.rgb;
        this.resolvedColor = this.reinhardInv(this.resolvedColor);
      } else if (debug === TAA_DEBUG_HISTORY_COLOR) {
        this.resolvedColor = this.prevColor.rgb;
        this.resolvedColor = this.reinhardInv(this.resolvedColor);
      } else if (debug === TAA_DEBUG_EDGE) {
        this.resolvedColor = pb.vec3(this.screenFactor);
      } else if (debug === TAA_DEBUG_ALAPH) {
        this.resolvedColor = pb.vec3(this.alpha);
      } else if (debug === TAA_DEBUG_VELOCITY) {
        this.resolvedColor = pb.abs(pb.sub(this.sampleColor, this.historyColor));
      } else if (debug === TAA_DEBUG_MOTION_VECTOR) {
        // The velocity alone: z holds the material TAA strength, thousands of units that the
        // tone mapper turns every surface white with (see TAA_DEBUG_STRENGTH for it)
        this.resolvedColor = pb.vec3(pb.abs(pb.mul(this.velocityClosest.xy, 20)), 0);
      } else if (debug === TAA_DEBUG_STRENGTH) {
        this.resolvedColor = pb.vec3(this.blendFactor);
      } else {
        this.resolvedColor = pb.mix(this.prevColor.rgb, this.currentColor.rgb, this.alpha);
        this.resolvedColor = this.reinhardInv(this.resolvedColor);
      }
      this.$return(this.resolvedColor);
    }
  );
  return (
    upsampling
      ? scope.temporalResolve(uv, workSize, upsampling.inputSize, upsampling.jitterShift)
      : scope.temporalResolve(uv, workSize)
  ) as PBShaderExp;
}
