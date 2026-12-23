import type { Nullable } from '@zephyr3d/base';
import type { PBGlobalScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import { getSamplerOptions } from '../utility/misc';
import { wrapIVec3 } from './misc';

/**
 * Uniform names of the probe volume, see {@link declareProbeUniforms}.
 * @internal
 */
export const PROBE_IRRADIANCE = 'zProbeIrradiance';
/** @internal */
export const PROBE_VISIBILITY = 'zProbeVisibility';
/** @internal */
export const PROBE_DATA = 'zProbeData';
/** @internal */
export const PROBE_PARAMS = 'zProbeParams';
/** @internal */
export const PROBE_READABLE = 'zProbeReadable';
/** @internal */
export const PROBE_FEEDBACK = 'zProbeFeedback';
/** @internal */
export const PROBE_SH = 'zProbeSH';
/**
 * u32s per probe of {@link PROBE_SH}: sixteen halves, the L0 and L1 of the red, green, blue and sky
 * visibility channels, see {@link declareProbeUniforms}.
 * @internal
 */
export const PROBE_SH_WORDS = 8;
/**
 * Axes of the fast feedback irradiance of a probe, see {@link declareProbeUniforms}, in the
 * order of the voxel scene's aniso faces.
 * @internal
 */
export const PROBE_FEEDBACK_AXES: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [-1, 0, 0],
  [0, -1, 0],
  [0, 0, -1]
];
/** Most clipmap levels of a probe volume. @internal */
export const PROBE_MAX_LEVELS = 4;
/** vec4s of {@link PROBE_PARAMS}. @internal */
export const PROBE_PARAM_VEC4S = 4 + 2 * PROBE_MAX_LEVELS;

/**
 * Declares the probe volume uniforms.
 *
 * - irradiance: rgba16f atlas of octahedral tiles, `irrTexels`² each with a one-texel border;
 *   rgb E/π at the fixed cache exposure (getGICacheExposure), a = cosine-weighted sky visibility.
 * - visibility: rgba16f atlas of `visTexels`² tiles, (mean distance, mean squared distance).
 * - data: storage buffer, one vec4 per probe (relocation offset, state); writable when `writable`.
 * - readable: storage buffer, one bit per probe by tile index (bit `i & 31` of word `i >> 5`), set
 *   for a probe with geometry within its reach, or not classified yet. The others are kept
 *   current only by an occasional update, so reads skip them as they skip buried ones and the
 *   level above answers there (Majercik et al. 2021, probe classification).
 * - feedback, when `feedback`: storage buffer, six vec4 per probe along {@link PROBE_FEEDBACK_AXES},
 *   (E/π rgb at the cache exposure, updates accumulated): the irradiance of the last couple of
 *   updates the next voxel bounce reads, see ProbeVolume.
 * - sh, when `sh`, besides the irradiance atlas: storage buffer, two uvec4 per probe by tile
 *   index: the probe's irradiance map
 *   (rgb, and the sky visibility in alpha) fitted with L1 spherical harmonics, f(n) ≈ L0 + L1·n
 *   with the basis constants folded in, as sixteen halves packed in pairs: (L0 r, L0 g),
 *   (L0 b, L0 sky), then L1 xyz of r, g, b and sky in turn. See {@link sampleProbeSH}.
 * - params[0]: (levels, tiles per atlas row, irrTexels, visTexels),
 *   params[1]: (irradiance atlas size, visibility atlas size),
 *   params[2]: (read scale = GI intensity, normal bias, view bias, max ray distance),
 *   params[3]: (window anchor: the camera position the windows were last placed around),
 *   params[4 + 2l]: (world index of level l's first probe, spacing),
 *   params[5 + 2l]: (probes per axis of level l, first tile).
 *
 * Levels are camera-centred clipmap windows addressed toroidally by world index; tile index
 * (also indexing `data`) = first tile + `x + nx (y + ny z)` of the texel. A window moves a
 * spacing at a time with its centre within half a spacing of the anchor on each axis.
 * @internal
 */
export function declareProbeUniforms(
  scope: PBGlobalScope,
  group: number,
  writable = false,
  feedback = false,
  sh = false
) {
  const pb = scope.$builder;
  // Static sampler so both share one sampler binding on WebGPU (texture-heavy materials
  // such as water are near the 16-sampler limit)
  scope[PROBE_IRRADIANCE] = pb.tex2D().uniform(group).withSampler(getSamplerOptions('clamp_linear_nomip'));
  scope[PROBE_VISIBILITY] = pb.tex2D().uniform(group).withSampler(getSamplerOptions('clamp_linear_nomip'));
  scope[PROBE_DATA] = writable
    ? pb.vec4[0]().storageBuffer(group)
    : pb.vec4[0]().storageBufferReadonly(group);
  scope[PROBE_READABLE] = pb.uint[0]().storageBufferReadonly(group);
  scope[PROBE_PARAMS] = pb.vec4[PROBE_PARAM_VEC4S]().uniform(group);
  if (feedback) {
    scope[PROBE_FEEDBACK] = pb.vec4[0]().storageBufferReadonly(group);
  }
  if (sh) {
    scope[PROBE_SH] = pb.uvec4[0]().storageBufferReadonly(group);
  }
}

/** True for a probe a read may use, see {@link PROBE_READABLE}. @internal */
export function probeReadable(scope: PBInsideFunctionScope, index: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_probeReadable';
  pb.func(funcName, [pb.int('i')], function () {
    this.$l.u = pb.uint(this.i);
    this.$l.word = this[PROBE_READABLE].at(pb.sar(this.u, pb.uint(5)));
    this.$return(
      pb.notEqual(pb.compAnd(pb.sar(this.word, pb.compAnd(this.u, pb.uint(31))), pb.uint(1)), pb.uint(0))
    );
  });
  return scope[funcName](index) as PBShaderExp;
}

/** (world index of the level's first probe, spacing). @internal */
export function probeLevelOrigin(scope: PBInsideFunctionScope, level: PBShaderExp | number) {
  const pb = scope.$builder;
  return scope[PROBE_PARAMS].at(pb.add(pb.mul(pb.int(level), 2), 4)) as PBShaderExp;
}

/** (probes per axis, first tile) of a level. @internal */
export function probeLevelGrid(scope: PBInsideFunctionScope, level: PBShaderExp | number) {
  const pb = scope.$builder;
  return scope[PROBE_PARAMS].at(pb.add(pb.mul(pb.int(level), 2), 5)) as PBShaderExp;
}

/** Octahedral encoding of a unit vector to [-1, 1]² (Cigolle et al. 2014). @internal */
export function octEncode(scope: PBInsideFunctionScope, v: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_octEncode';
  pb.func(funcName, [pb.vec3('v')], function () {
    this.$l.l1 = pb.add(pb.abs(this.v.x), pb.abs(this.v.y), pb.abs(this.v.z));
    this.$l.p = pb.div(this.v.xy, pb.max(this.l1, 1e-6));
    this.$l.sgn = pb.vec2(
      this.$choice(pb.greaterThanEqual(this.p.x, 0), pb.float(1), pb.float(-1)),
      this.$choice(pb.greaterThanEqual(this.p.y, 0), pb.float(1), pb.float(-1))
    );
    this.$return(
      this.$choice(pb.lessThan(this.v.z, 0), pb.mul(pb.sub(pb.vec2(1), pb.abs(this.p.yx)), this.sgn), this.p)
    );
  });
  return scope[funcName](v) as PBShaderExp;
}

/** Inverse of {@link octEncode}. @internal */
export function octDecode(scope: PBInsideFunctionScope, uv: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_octDecode';
  pb.func(funcName, [pb.vec2('uv')], function () {
    this.$l.v = pb.vec3(this.uv.x, this.uv.y, pb.sub(pb.sub(1, pb.abs(this.uv.x)), pb.abs(this.uv.y)));
    this.$l.sgn = pb.vec2(
      this.$choice(pb.greaterThanEqual(this.v.x, 0), pb.float(1), pb.float(-1)),
      this.$choice(pb.greaterThanEqual(this.v.y, 0), pb.float(1), pb.float(-1))
    );
    this.$if(pb.lessThan(this.v.z, 0), function () {
      this.v = pb.vec3(pb.mul(pb.sub(pb.vec2(1), pb.abs(this.v.yx)), this.sgn), this.v.z);
    });
    this.$return(pb.normalize(this.v));
  });
  return scope[funcName](uv) as PBShaderExp;
}

/** The i-th of n directions of a spherical Fibonacci set. @internal */
export function sphericalFibonacci(scope: PBInsideFunctionScope, i: PBShaderExp, n: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_sphericalFibonacci';
  pb.func(funcName, [pb.float('i'), pb.float('n')], function () {
    this.$l.phi = pb.mul(pb.fract(pb.mul(this.i, 0.6180339887498949)), 2 * Math.PI);
    this.$l.z = pb.sub(1, pb.div(pb.add(pb.mul(this.i, 2), 1), this.n));
    this.$l.r = pb.sqrt(pb.max(pb.sub(1, pb.mul(this.z, this.z)), 0));
    this.$return(pb.vec3(pb.mul(pb.cos(this.phi), this.r), pb.mul(pb.sin(this.phi), this.r), this.z));
  });
  return scope[funcName](i, n) as PBShaderExp;
}

/** Rotates a vector by a unit quaternion (xyz, w). @internal */
export function quatRotate(scope: PBInsideFunctionScope, q: PBShaderExp, v: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_quatRotate';
  pb.func(funcName, [pb.vec4('q'), pb.vec3('v')], function () {
    this.$l.t = pb.mul(pb.cross(this.q.xyz, this.v), 2);
    this.$return(pb.add(this.v, pb.mul(this.t, this.q.w), pb.cross(this.q.xyz, this.t)));
  });
  return scope[funcName](q, v) as PBShaderExp;
}

/** Tile index of a probe from its level and texel. @internal */
export function probeTileIndex(
  scope: PBInsideFunctionScope,
  level: PBShaderExp | number,
  texel: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_probeTileIndex';
  pb.func(funcName, [pb.int('level'), pb.ivec3('t')], function () {
    this.$l.g = probeLevelGrid(this, this.level);
    this.$return(
      pb.add(
        pb.int(this.g.w),
        this.t.x,
        pb.mul(pb.int(this.g.x), pb.add(this.t.y, pb.mul(pb.int(this.g.y), this.t.z)))
      )
    );
  });
  return scope[funcName](level, texel) as PBShaderExp;
}

/** Texel of a probe from its level and tile index. @internal */
export function probeTexelFromIndex(scope: PBInsideFunctionScope, level: PBShaderExp, index: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_probeTexelFromIndex';
  pb.func(funcName, [pb.int('level'), pb.int('i')], function () {
    this.$l.g = probeLevelGrid(this, this.level);
    this.$l.nx = pb.int(this.g.x);
    this.$l.ny = pb.int(this.g.y);
    this.$l.local = pb.sub(this.i, pb.int(this.g.w));
    this.$l.x = pb.mod(this.local, this.nx);
    this.$l.yz = pb.div(this.local, this.nx);
    this.$return(pb.ivec3(this.x, pb.mod(this.yz, this.ny), pb.div(this.yz, this.ny)));
  });
  return scope[funcName](level, index) as PBShaderExp;
}

/** World index of the probe at a toroidal texel of a level. @internal */
export function probeWorldFromTexel(scope: PBInsideFunctionScope, level: PBShaderExp, texel: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_probeWorldFromTexel';
  pb.func(funcName, [pb.int('level'), pb.ivec3('t')], function () {
    this.$l.o = pb.ivec3(probeLevelOrigin(this, this.level).xyz);
    this.$l.n = pb.ivec3(probeLevelGrid(this, this.level).xyz);
    this.$return(pb.add(this.o, wrapIVec3(this, pb.sub(this.t, this.o), this.n)));
  });
  return scope[funcName](level, texel) as PBShaderExp;
}

/**
 * Texel of the probe of a level at a world index.
 *
 * @remarks
 * Wrapped by {@link wrapIVec3}'s float division: integer remainders, emulated by GPUs in many
 * instructions each, were a good part of a level's fixed cost to every surface reading the volume.
 * @internal
 */
export function probeTexelFromWorld(
  scope: PBInsideFunctionScope,
  level: PBShaderExp | number,
  world: PBShaderExp
) {
  return wrapIVec3(scope, world, probeLevelGrid(scope, level).xyz);
}

/** World position of a probe: world index times level spacing plus relocation offset. @internal */
export function probePosition(
  scope: PBInsideFunctionScope,
  level: PBShaderExp | number,
  world: PBShaderExp,
  data: PBShaderExp
) {
  const pb = scope.$builder;
  return pb.add(pb.mul(pb.vec3(world), probeLevelOrigin(scope, level).w), data.xyz) as PBShaderExp;
}

/**
 * Column and row of a probe's tile in the atlases, as floats.
 *
 * @remarks
 * By float division: GPUs emulate integer division and remainder, many instructions each. It is
 * exact, (index + 0.5) / cols lying at least 0.5 / cols from a whole number while the rounding
 * errs by under (index + 0.5) / cols · 2⁻²³, for any index below 2²².
 * @internal
 */
export function probeTileCoord(scope: PBInsideFunctionScope, index: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_probeTileCoord';
  pb.func(funcName, [pb.int('index')], function () {
    this.$l.atlasCols = this[PROBE_PARAMS].at(0).y;
    this.$l.tileIndex = pb.float(this.index);
    this.$l.tileRow = pb.floor(pb.mul(pb.add(this.tileIndex, 0.5), pb.div(1, this.atlasCols)));
    this.$return(pb.vec2(pb.sub(this.tileIndex, pb.mul(this.tileRow, this.atlasCols)), this.tileRow));
  });
  return scope[funcName](pb.int(index)) as PBShaderExp;
}

/** Texel origin of a probe's tile in an atlas of `texels`² tiles. @internal */
export function probeTileOrigin(scope: PBInsideFunctionScope, index: PBShaderExp, texels: PBShaderExp) {
  const pb = scope.$builder;
  return pb.mul(pb.ivec2(probeTileCoord(scope, index)), pb.int(texels)) as PBShaderExp;
}

/**
 * Atlas UV of a direction in a probe's tile: `tile` the tile's (column, row), see
 * {@link probeTileCoord}, `oct` the direction's octahedral position in 0..1, `texels` the tile
 * size and `invTexSize` the reciprocal atlas size. Border texels make the bilinear filter wrap.
 * @internal
 */
export function probeTileUV(
  scope: PBInsideFunctionScope,
  tile: PBShaderExp,
  oct: PBShaderExp,
  texels: PBShaderExp,
  invTexSize: PBShaderExp
) {
  const pb = scope.$builder;
  return pb.mul(
    pb.add(pb.mul(tile, texels), pb.vec2(1), pb.mul(oct, pb.sub(texels, 2))),
    invTexSize
  ) as PBShaderExp;
}

/** Octahedral position of a unit vector in 0..1, the coordinate within a probe tile. @internal */
export function probeTileOct(scope: PBInsideFunctionScope, dir: PBShaderExp) {
  const pb = scope.$builder;
  return pb.add(pb.mul(octEncode(scope, dir), 0.5), pb.vec2(0.5)) as PBShaderExp;
}

/**
 * Bilinear sample of a probe's tile in a direction; border texels make the filter wrap.
 * @internal
 */
export function sampleProbeTile(
  scope: PBInsideFunctionScope,
  tex: PBShaderExp,
  index: PBShaderExp,
  texels: PBShaderExp,
  texSize: PBShaderExp,
  dir: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = `Z_sampleProbeTile_${tex.$str}`;
  pb.func(funcName, [pb.int('index'), pb.float('texels'), pb.vec2('texSize'), pb.vec3('dir')], function () {
    this.$l.uv = probeTileUV(
      this,
      probeTileCoord(this, this.index),
      probeTileOct(this, this.dir),
      this.texels,
      pb.div(pb.vec2(1), this.texSize)
    );
    this.$return(pb.textureSampleLevel(tex, this.uv, 0));
  });
  return scope[funcName](index, texels, texSize, dir) as PBShaderExp;
}

/**
 * Probe state in data.w: 0 = no data (never updated or just reactivated), 1 = updated,
 * {@link PROBE_STATE_INACTIVE} = buried in geometry.
 * @internal
 */
export const PROBE_STATE_INACTIVE = 2;

/** True for a probe whose maps a surface may read. @internal */
export function probeActive(scope: PBInsideFunctionScope, data: PBShaderExp) {
  const pb = scope.$builder;
  return pb.and(pb.greaterThan(data.w, 0.5), pb.lessThan(data.w, PROBE_STATE_INACTIVE - 0.5)) as PBShaderExp;
}

/**
 * A probe starting over counts its updates in its state: 1 + count / PROBE_AGE_SCALE while young,
 * exactly 1 once mature (and in states saved before ages were kept). See ProbeVolume.
 * @internal
 */
export const PROBE_AGE_SCALE = 128;
/**
 * Updates over which a young probe's share of its level ramps up when read, the level above
 * answering for the rest: a few updates' worth of rays are far noisier than a converged probe.
 * @internal
 */
export const PROBE_FADE_UPDATES = 16;

/** How far a probe has converged for reading, 0..1, from its state. @internal */
export function probeMaturity(scope: PBInsideFunctionScope, data: PBShaderExp) {
  const pb = scope.$builder;
  return scope.$choice(
    pb.and(pb.greaterThan(data.w, 1.001), pb.lessThan(data.w, 1.5)),
    pb.clamp(pb.div(pb.mul(pb.sub(data.w, 1), PROBE_AGE_SCALE), PROBE_FADE_UPDATES), 0, 1),
    pb.float(1)
  ) as PBShaderExp;
}

/**
 * Irradiance from one volume level: the eight surrounding probes weighted by trilinear,
 * wrap-facing and Chebyshev visibility (DDGI), and by their maturity, see {@link probeMaturity}.
 * Returns (irradiance, maturity): the maturity is the weighted mean of the probes', 0 when outside
 * the window or no probe is active. With `axis` the probes' fast feedback irradiance along that
 * axis of {@link PROBE_FEEDBACK_AXES} is read instead of their maps. The `sky` channel reads the
 * sky visibility in place of the irradiance; `both` reads the irradiance and also gives the sky
 * visibility, weighted alike, in `skyVisibility`.
 *
 * With `backIrradiance` (`both` only) the irradiance at -n comes out there too, from the same
 * probes: each reads one more texel, weighted as for n but for the wrap term, which favours the
 * probes behind the surface. It stands in for a second walk at -n from a point biased the other
 * way, which only thin surfaces lit through from behind ask for, where the two points are close.
 * @internal
 */
function sampleProbeLevel(
  scope: PBInsideFunctionScope,
  level: PBShaderExp,
  p: PBShaderExp,
  biased: PBShaderExp,
  n: PBShaderExp,
  channel: 'irradiance' | 'sky' | 'both',
  axis: Nullable<PBShaderExp> = null,
  skyVisibility: Nullable<PBShaderExp> = null,
  backIrradiance: Nullable<PBShaderExp> = null
) {
  const pb = scope.$builder;
  const feedback = !!axis;
  const sky = channel === 'sky';
  const both = channel === 'both';
  const back = !!backIrradiance;
  if (both && (feedback || !skyVisibility)) {
    throw new Error('sampleProbeLevel(): both channels are read from the maps into skyVisibility');
  }
  if (back && !both) {
    throw new Error('sampleProbeLevel(): the irradiance at -n is read along with both channels only');
  }
  const funcName = feedback
    ? 'Z_sampleProbeLevelFeedback'
    : sky
      ? 'Z_sampleProbeLevelSky'
      : both
        ? back
          ? 'Z_sampleProbeLevelAndSkyBack'
          : 'Z_sampleProbeLevelAndSky'
        : 'Z_sampleProbeLevel';
  const params = [pb.int('level'), pb.vec3('p'), pb.vec3('biased'), pb.vec3('n')];
  if (feedback) {
    params.push(pb.int('axis'));
  }
  if (both) {
    params.push(pb.float('skyVisibility').out());
  }
  if (back) {
    params.push(pb.vec3('backIrradiance').out());
  }
  pb.func(funcName, params, function () {
    this.$l.p0 = this[PROBE_PARAMS].at(0);
    this.$l.p1 = this[PROBE_PARAMS].at(1);
    this.$l.lo = probeLevelOrigin(this, this.level);
    this.$l.lg = probeLevelGrid(this, this.level);
    this.$l.spacing = this.lo.w;
    this.$l.origin = pb.ivec3(this.lo.xyz);
    this.$l.n3 = pb.ivec3(this.lg.xyz);
    this.$l.g = pb.sub(pb.div(this.biased, this.spacing), pb.vec3(this.origin));
    this.$l.sum = pb.vec3(0);
    if (both) {
      this.$l.skySum = pb.float(0);
    }
    if (back) {
      this.$l.backSum = pb.vec3(0);
      this.$l.wsumBack = pb.float(0);
    }
    this.$l.wsum = pb.float(0);
    this.$l.wfull = pb.float(0);
    this.$l.inside = pb.and(
      pb.all(pb.greaterThanEqual(this.g, pb.vec3(0))),
      pb.all(pb.lessThanEqual(this.g, pb.sub(pb.vec3(this.n3), pb.vec3(1))))
    );
    this.$if(this.inside, function () {
      this.$l.base = pb.ivec3(pb.clamp(pb.floor(this.g), pb.vec3(0), pb.sub(pb.vec3(this.n3), pb.vec3(2))));
      this.$l.alpha = pb.clamp(pb.sub(this.g, pb.vec3(this.base)), pb.vec3(0), pb.vec3(1));
      // The corners are addressed from the first: along an axis the next one's toroidal texel is
      // one on, wrapping at the window's end, which moves its tile index, first tile +
      // x + nx (y + ny z), by one stride or back to the start. GPUs emulate integer remainders,
      // many instructions each, and they were most of the reading when each corner made its own
      this.$l.cornerWorld = pb.add(this.origin, this.base);
      this.$l.cornerTexel = probeTexelFromWorld(this, this.level, this.cornerWorld);
      this.$l.strideZ = pb.mul(this.n3.x, this.n3.y);
      this.$l.tileX0 = pb.add(pb.int(this.lg.w), this.cornerTexel.x);
      this.$l.tileX1 = this.$choice(
        pb.lessThan(pb.add(this.cornerTexel.x, 1), this.n3.x),
        pb.add(this.tileX0, 1),
        pb.int(this.lg.w)
      );
      this.$l.tileY0 = pb.mul(this.cornerTexel.y, this.n3.x);
      this.$l.tileY1 = this.$choice(
        pb.lessThan(pb.add(this.cornerTexel.y, 1), this.n3.y),
        pb.add(this.tileY0, this.n3.x),
        pb.int(0)
      );
      this.$l.tileZ0 = pb.mul(this.cornerTexel.z, this.strideZ);
      this.$l.tileZ1 = this.$choice(
        pb.lessThan(pb.add(this.cornerTexel.z, 1), this.n3.z),
        pb.add(this.tileZ0, this.strideZ),
        pb.int(0)
      );
      // Per cell: the atlases' reciprocal sizes, and the normal's position in the irradiance
      // tiles, read along it for every corner
      this.$l.invVisSize = pb.div(pb.vec2(1), this.p1.zw);
      if (!feedback) {
        this.$l.invIrrSize = pb.div(pb.vec2(1), this.p1.xy);
        this.$l.normalOct = probeTileOct(this, this.n);
        if (back) {
          this.$l.backOct = probeTileOct(this, pb.neg(this.n));
        }
      }
      // The corners in a loop rather than unrolled: eight copies of the corner, and those again
      // for each level the caller's loop unrolls into, made the shaders of every surface reading
      // the volume large enough to miss the instruction cache most of the time (PIX: issue stalls
      // on no instruction took ~40% of the terrain's shading)
      this.$for(pb.int('corner'), 0, 8, function () {
        this.$l.off = pb.ivec3(
          pb.compAnd(this.corner, 1),
          pb.compAnd(pb.sar(this.corner, 1), 1),
          pb.sar(this.corner, 2)
        );
        this.$l.ci = pb.add(
          this.$choice(pb.greaterThan(this.off.x, 0), this.tileX1, this.tileX0),
          this.$choice(pb.greaterThan(this.off.y, 0), this.tileY1, this.tileY0),
          this.$choice(pb.greaterThan(this.off.z, 0), this.tileZ1, this.tileZ0)
        );
        this.$l.cd = this[PROBE_DATA].at(this.ci);
        // Skip inactive (buried) probes and those with no geometry within reach (Majercik et al.
        // 2021, probe classification): the latter are barely kept current
        this.$if(pb.and(probeActive(this, this.cd), probeReadable(this, this.ci)), function () {
          this.$l.pp = probePosition(this, this.level, pb.add(this.cornerWorld, this.off), this.cd);
          // Per axis alpha towards the corner's side, 1 - alpha away from it
          this.$l.tri3 = pb.mix(pb.sub(pb.vec3(1), this.alpha), this.alpha, pb.vec3(this.off));
          this.$l.tri = pb.mul(this.tri3.x, this.tri3.y, this.tri3.z);
          this.$l.dirToProbe = pb.normalize(pb.sub(this.pp, this.p));
          // Wrap shading: a probe behind the surface still contributes a little
          this.$l.wrap = pb.mul(pb.add(pb.dot(this.dirToProbe, this.n), 1), 0.5);
          this.$l.w = pb.add(pb.mul(this.wrap, this.wrap), 0.2);
          if (back) {
            // The same for -n: the probes behind the surface face its back
            this.$l.wrapBack = pb.sub(1, this.wrap);
            this.$l.wBack = pb.add(pb.mul(this.wrapBack, this.wrapBack), 0.2);
          }
          // Chebyshev visibility of the point as the probe sees the surface
          this.$l.toBiased = pb.sub(this.biased, this.pp);
          this.$l.dist = pb.length(this.toBiased);
          this.$l.tile = probeTileCoord(this, this.ci);
          this.$l.vis = pb.textureSampleLevel(
            this[PROBE_VISIBILITY],
            probeTileUV(
              this,
              this.tile,
              probeTileOct(this, pb.div(this.toBiased, pb.max(this.dist, 1e-6))),
              this.p0.w,
              this.invVisSize
            ),
            0
          );
          this.$l.mean = this.vis.x;
          this.$l.variance = pb.abs(pb.sub(pb.mul(this.mean, this.mean), this.vis.y));
          this.$if(pb.greaterThan(this.dist, this.mean), function () {
            this.$l.dd = pb.sub(this.dist, this.mean);
            this.$l.cheb = pb.div(this.variance, pb.add(this.variance, pb.mul(this.dd, this.dd)));
            this.$l.chebWeight = pb.max(pb.mul(this.cheb, this.cheb, this.cheb), 0.05);
            this.w = pb.mul(this.w, this.chebWeight);
            if (back) {
              this.wBack = pb.mul(this.wBack, this.chebWeight);
            }
          });
          // Crush tiny weights to avoid noise from a nearly-blocked probe
          this.$if(pb.lessThan(this.w, 0.2), function () {
            this.w = pb.mul(this.w, pb.div(pb.mul(this.w, this.w), 0.04));
          });
          this.w = pb.mul(this.w, this.tri);
          if (back) {
            // The crush above without a branch: w * w^2 / 0.04 below 0.2, w from there on
            this.wBack = pb.mul(
              this.wBack,
              pb.min(pb.div(pb.mul(this.wBack, this.wBack), 0.04), 1),
              this.tri
            );
          }
          this.$l.irr = feedback
            ? this[PROBE_FEEDBACK].at(pb.add(pb.mul(this.ci, 6), this.axis))
            : pb.textureSampleLevel(
                this[PROBE_IRRADIANCE],
                probeTileUV(this, this.tile, this.normalOct, this.p0.z, this.invIrrSize),
                0
              );
          this.wfull = pb.add(this.wfull, this.w);
          this.$l.maturityWeight = probeMaturity(this, this.cd);
          this.w = pb.mul(this.w, this.maturityWeight);
          this.sum = pb.add(this.sum, pb.mul(sky ? pb.vec3(this.irr.a) : this.irr.rgb, this.w));
          if (both) {
            this.skySum = pb.add(this.skySum, pb.mul(this.irr.a, this.w));
          }
          this.wsum = pb.add(this.wsum, this.w);
          if (back) {
            this.wBack = pb.mul(this.wBack, this.maturityWeight);
            this.$l.irrBack = pb.textureSampleLevel(
              this[PROBE_IRRADIANCE],
              probeTileUV(this, this.tile, this.backOct, this.p0.z, this.invIrrSize),
              0
            );
            this.backSum = pb.add(this.backSum, pb.mul(this.irrBack.rgb, this.wBack));
            this.wsumBack = pb.add(this.wsumBack, this.wBack);
          }
        });
      });
    });
    if (both) {
      this.skyVisibility = pb.div(this.skySum, pb.max(this.wsum, 1e-5));
    }
    if (back) {
      this.backIrradiance = pb.div(this.backSum, pb.max(this.wsumBack, 1e-5));
    }
    this.$return(
      pb.vec4(
        pb.div(this.sum, pb.max(this.wsum, 1e-5)),
        this.$choice(pb.greaterThan(this.wfull, 1e-5), pb.div(this.wsum, this.wfull), pb.float(0))
      )
    );
  });
  return (
    feedback
      ? scope[funcName](level, p, biased, n, axis)
      : both
        ? back
          ? scope[funcName](level, p, biased, n, skyVisibility, backIrradiance)
          : scope[funcName](level, p, biased, n, skyVisibility)
        : scope[funcName](level, p, biased, n)
  ) as PBShaderExp;
}

/**
 * Probe volume irradiance (E/π, rgb) at a surface; `a` = coverage, for callers to blend their
 * fallback by. The finest level holding the point answers, fading to the next over its outer
 * 0.5-2.5 probe spacings and where its probes have yet to converge (a level just scrolled over
 * a place, see {@link probeMaturity}); past the last level the fade is left in the coverage, so the volume
 * fades into the fallback instead of cutting to it. The fade is measured from the anchor, not
 * the window, which moves a whole spacing at a time and would step the fade with it: the window
 * edge lies at least (n - 1) / 2 - 0.5 probes from the anchor (Godot SDFGI's cascade blend
 * likewise). The window edge still bounds it should the anchor stray. DDGI (Majercik et al.,
 * JCGT 2019, §4);
 *
 * Normal/view biases of params[2] are in probe spacings, scaled per level; the view bias fades
 * out within one spacing of the viewer. `toViewer` runs from point to viewer; feedback mode
 * applies the full view bias.
 *
 * Modes: `surface` applies the read scale; `feedback` returns, for the next voxel bounce, the fast
 * feedback irradiance (see {@link declareProbeUniforms}) along `axis`, an index into
 * {@link PROBE_FEEDBACK_AXES} (a constant or an int expression), with `normal` that axis; `sky` interpolates sky visibility (0..1)
 * with the same weights.
 * @internal
 */
export function sampleProbeIrradiance(
  scope: PBInsideFunctionScope,
  worldPos: PBShaderExp,
  normal: PBShaderExp,
  toViewer: PBShaderExp,
  mode: 'surface' | 'feedback' | 'sky' = 'surface',
  axis?: number | PBShaderExp
) {
  if (
    mode === 'feedback' &&
    (axis === undefined || (typeof axis === 'number' && (axis < 0 || axis >= PROBE_FEEDBACK_AXES.length)))
  ) {
    throw new Error('sampleProbeIrradiance(): feedback mode needs an axis');
  }
  return probeSample(scope, worldPos, normal, toViewer, mode, axis ?? 0, null);
}

/**
 * Probe volume irradiance at a surface as {@link sampleProbeIrradiance} returns it in `surface`
 * mode, and in `skyVisibility` (a float variable) the sky visibility its `sky` mode does, from one
 * walk over the probes: the two read the same texels with the same weights, and sampling the
 * volume is most of the cost of shading a surface it covers.
 *
 * With `backIrradiance` (a vec3 variable) the irradiance at -normal comes out there too, scaled
 * like the returned one and covered as far, from the same walk (see {@link sampleProbeLevel}):
 * for surfaces lit through from behind, which otherwise walk the probes a second time.
 * @internal
 */
export function sampleProbeIrradianceAndSky(
  scope: PBInsideFunctionScope,
  worldPos: PBShaderExp,
  normal: PBShaderExp,
  toViewer: PBShaderExp,
  skyVisibility: PBShaderExp,
  backIrradiance?: PBShaderExp
) {
  return probeSample(
    scope,
    worldPos,
    normal,
    toViewer,
    'surfaceAndSky',
    0,
    skyVisibility,
    backIrradiance ?? null
  );
}

function probeSample(
  scope: PBInsideFunctionScope,
  worldPos: PBShaderExp,
  normal: PBShaderExp,
  toViewer: PBShaderExp,
  mode: 'surface' | 'feedback' | 'sky' | 'surfaceAndSky',
  axis: number | PBShaderExp,
  skyVisibility: Nullable<PBShaderExp>,
  backIrradiance: Nullable<PBShaderExp> = null
) {
  const pb = scope.$builder;
  const feedback = mode === 'feedback';
  const both = mode === 'surfaceAndSky';
  const back = both && !!backIrradiance;
  const funcName =
    mode === 'surface'
      ? 'Z_sampleProbeIrradiance'
      : feedback
        ? 'Z_sampleProbeIrradianceFeedback'
        : both
          ? back
            ? 'Z_sampleProbeIrradianceAndSkyBack'
            : 'Z_sampleProbeIrradianceAndSky'
          : 'Z_sampleProbeSkyVisibility';
  const params = [pb.vec3('p'), pb.vec3('n'), pb.vec3('toViewer')];
  if (feedback) {
    params.push(pb.int('axis'));
  }
  if (both) {
    params.push(pb.float('skyVisibility').out());
  }
  if (back) {
    params.push(pb.vec3('backIrradiance').out());
  }
  pb.func(funcName, params, function () {
    this.$l.p0 = this[PROBE_PARAMS].at(0);
    this.$l.p2 = this[PROBE_PARAMS].at(2);
    this.$l.anchor = this[PROBE_PARAMS].at(3).xyz;
    this.$l.levels = pb.int(this.p0.x);
    this.$l.viewDist = pb.length(this.toViewer);
    this.$l.v = pb.div(this.toViewer, pb.max(this.viewDist, 1e-6));
    this.$l.acc = pb.vec3(0);
    this.$l.accW = pb.float(0);
    if (both) {
      this.$l.accSky = pb.float(0);
    }
    if (back) {
      this.$l.accBack = pb.vec3(0);
    }
    // Bounded by the uniform level count, not the constant maximum, so the compiler keeps a loop
    // instead of unrolling the level's probe walk once per possible level (see the corners in
    // sampleProbeLevel)
    this.$for(pb.int('l'), 0, pb.min(this.levels, PROBE_MAX_LEVELS), function () {
      this.$if(pb.greaterThanEqual(this.accW, 0.999), function () {
        this.$break();
      });
      this.$l.lo = probeLevelOrigin(this, this.l);
      this.$l.viewFade = mode === 'feedback' ? pb.float(1) : pb.clamp(pb.div(this.viewDist, this.lo.w), 0, 1);
      this.$l.biased = pb.add(
        this.p,
        pb.mul(pb.add(pb.mul(this.n, this.p2.y), pb.mul(this.v, this.p2.z, this.viewFade)), this.lo.w)
      );
      // Distance in probes to the edge of the window centred on the anchor, (n - 1) / 2 - 0.5
      // probes each way, bounded by the actual window's
      this.$l.lg = probeLevelGrid(this, this.l);
      this.$l.g = pb.sub(pb.div(this.biased, this.lo.w), this.lo.xyz);
      this.$l.edge = pb.min(this.g, pb.sub(pb.sub(this.lg.xyz, pb.vec3(1)), this.g));
      this.edge = pb.min(
        this.edge,
        pb.sub(
          pb.sub(pb.mul(this.lg.xyz, 0.5), pb.vec3(1)),
          pb.abs(pb.div(pb.sub(this.biased, this.anchor), this.lo.w))
        )
      );
      this.$l.t = pb.smoothStep(0.5, 2.5, pb.min(pb.min(this.edge.x, this.edge.y), this.edge.z));
      // A level faded out here answers nothing: its probes are not read
      this.$if(pb.greaterThan(this.t, 0), function () {
        if (both) {
          this.$l.levelSky = pb.float(0);
        }
        if (back) {
          this.$l.levelBack = pb.vec3(0);
        }
        this.$l.s = sampleProbeLevel(
          this,
          this.l,
          this.p,
          this.biased,
          this.n,
          mode === 'sky' ? 'sky' : both ? 'both' : 'irradiance',
          feedback ? this.axis : null,
          both ? this.levelSky : null,
          back ? this.levelBack : null
        );
        this.$if(pb.greaterThan(this.s.a, 1e-5), function () {
          // The last level has none above to answer for its young probes
          this.$l.maturity = this.$choice(pb.equal(this.l, pb.sub(this.levels, 1)), pb.float(1), this.s.a);
          this.$l.share = pb.mul(this.t, this.maturity, pb.sub(1, this.accW));
          this.acc = pb.add(this.acc, pb.mul(this.s.rgb, this.share));
          if (both) {
            this.accSky = pb.add(this.accSky, pb.mul(this.levelSky, this.share));
          }
          if (back) {
            this.accBack = pb.add(this.accBack, pb.mul(this.levelBack, this.share));
          }
          this.accW = pb.add(this.accW, this.share);
        });
      });
    });
    this.$l.e = pb.div(this.acc, pb.max(this.accW, 1e-4));
    if (both) {
      this.skyVisibility = pb.div(this.accSky, pb.max(this.accW, 1e-4));
    }
    if (back) {
      this.backIrradiance = pb.mul(pb.div(this.accBack, pb.max(this.accW, 1e-4)), this.p2.x);
    }
    this.$return(pb.vec4(mode === 'surface' || both ? pb.mul(this.e, this.p2.x) : this.e, this.accW));
  });
  return (
    feedback
      ? scope[funcName](worldPos, normal, toViewer, axis)
      : both
        ? back
          ? scope[funcName](worldPos, normal, toViewer, skyVisibility, backIrradiance)
          : scope[funcName](worldPos, normal, toViewer, skyVisibility)
        : scope[funcName](worldPos, normal, toViewer)
  ) as PBShaderExp;
}

/**
 * The irradiance of one volume level along each of `dirs`, from the eight surrounding probes
 * weighted once, for `n`, exactly as {@link sampleProbeLevel} weights them: one more texel per probe
 * for each direction, into the vec3 variables `outs`. Returns the probes' weighted mean maturity,
 * 0 when outside the window or no probe is active.
 * @internal
 */
function sampleProbeLevelAlong(
  scope: PBInsideFunctionScope,
  level: PBShaderExp,
  p: PBShaderExp,
  biased: PBShaderExp,
  n: PBShaderExp,
  dirs: PBShaderExp[],
  outs: PBShaderExp[]
) {
  const pb = scope.$builder;
  const count = dirs.length;
  const funcName = `Z_sampleProbeLevelAlong${count}`;
  const params = [pb.int('level'), pb.vec3('p'), pb.vec3('biased'), pb.vec3('n')];
  for (let k = 0; k < count; k++) {
    params.push(pb.vec3(`d${k}`));
  }
  for (let k = 0; k < count; k++) {
    params.push(pb.vec3(`e${k}`).out());
  }
  pb.func(funcName, params, function () {
    this.$l.p0 = this[PROBE_PARAMS].at(0);
    this.$l.p1 = this[PROBE_PARAMS].at(1);
    this.$l.lo = probeLevelOrigin(this, this.level);
    this.$l.lg = probeLevelGrid(this, this.level);
    this.$l.origin = pb.ivec3(this.lo.xyz);
    this.$l.n3 = pb.ivec3(this.lg.xyz);
    this.$l.g = pb.sub(pb.div(this.biased, this.lo.w), pb.vec3(this.origin));
    for (let k = 0; k < count; k++) {
      this.$l[`sum${k}`] = pb.vec3(0);
    }
    this.$l.wsum = pb.float(0);
    this.$l.wfull = pb.float(0);
    this.$l.inside = pb.and(
      pb.all(pb.greaterThanEqual(this.g, pb.vec3(0))),
      pb.all(pb.lessThanEqual(this.g, pb.sub(pb.vec3(this.n3), pb.vec3(1))))
    );
    this.$if(this.inside, function () {
      this.$l.base = pb.ivec3(pb.clamp(pb.floor(this.g), pb.vec3(0), pb.sub(pb.vec3(this.n3), pb.vec3(2))));
      this.$l.alpha = pb.clamp(pb.sub(this.g, pb.vec3(this.base)), pb.vec3(0), pb.vec3(1));
      // Corner tile indices from the first, as sampleProbeLevel finds them
      this.$l.cornerWorld = pb.add(this.origin, this.base);
      this.$l.cornerTexel = probeTexelFromWorld(this, this.level, this.cornerWorld);
      this.$l.strideZ = pb.mul(this.n3.x, this.n3.y);
      this.$l.tileX0 = pb.add(pb.int(this.lg.w), this.cornerTexel.x);
      this.$l.tileX1 = this.$choice(
        pb.lessThan(pb.add(this.cornerTexel.x, 1), this.n3.x),
        pb.add(this.tileX0, 1),
        pb.int(this.lg.w)
      );
      this.$l.tileY0 = pb.mul(this.cornerTexel.y, this.n3.x);
      this.$l.tileY1 = this.$choice(
        pb.lessThan(pb.add(this.cornerTexel.y, 1), this.n3.y),
        pb.add(this.tileY0, this.n3.x),
        pb.int(0)
      );
      this.$l.tileZ0 = pb.mul(this.cornerTexel.z, this.strideZ);
      this.$l.tileZ1 = this.$choice(
        pb.lessThan(pb.add(this.cornerTexel.z, 1), this.n3.z),
        pb.add(this.tileZ0, this.strideZ),
        pb.int(0)
      );
      this.$l.invVisSize = pb.div(pb.vec2(1), this.p1.zw);
      this.$l.invIrrSize = pb.div(pb.vec2(1), this.p1.xy);
      // Each direction's position in the irradiance tiles, read along it for every corner
      for (let k = 0; k < count; k++) {
        this.$l[`oct${k}`] = probeTileOct(this, this[`d${k}`]);
      }
      this.$for(pb.int('corner'), 0, 8, function () {
        this.$l.off = pb.ivec3(
          pb.compAnd(this.corner, 1),
          pb.compAnd(pb.sar(this.corner, 1), 1),
          pb.sar(this.corner, 2)
        );
        this.$l.ci = pb.add(
          this.$choice(pb.greaterThan(this.off.x, 0), this.tileX1, this.tileX0),
          this.$choice(pb.greaterThan(this.off.y, 0), this.tileY1, this.tileY0),
          this.$choice(pb.greaterThan(this.off.z, 0), this.tileZ1, this.tileZ0)
        );
        this.$l.cd = this[PROBE_DATA].at(this.ci);
        this.$if(pb.and(probeActive(this, this.cd), probeReadable(this, this.ci)), function () {
          this.$l.pp = probePosition(this, this.level, pb.add(this.cornerWorld, this.off), this.cd);
          this.$l.tri3 = pb.mix(pb.sub(pb.vec3(1), this.alpha), this.alpha, pb.vec3(this.off));
          this.$l.tri = pb.mul(this.tri3.x, this.tri3.y, this.tri3.z);
          this.$l.dirToProbe = pb.normalize(pb.sub(this.pp, this.p));
          this.$l.wrap = pb.mul(pb.add(pb.dot(this.dirToProbe, this.n), 1), 0.5);
          this.$l.w = pb.add(pb.mul(this.wrap, this.wrap), 0.2);
          this.$l.toBiased = pb.sub(this.biased, this.pp);
          this.$l.dist = pb.length(this.toBiased);
          this.$l.tile = probeTileCoord(this, this.ci);
          this.$l.vis = pb.textureSampleLevel(
            this[PROBE_VISIBILITY],
            probeTileUV(
              this,
              this.tile,
              probeTileOct(this, pb.div(this.toBiased, pb.max(this.dist, 1e-6))),
              this.p0.w,
              this.invVisSize
            ),
            0
          );
          this.$l.mean = this.vis.x;
          this.$l.variance = pb.abs(pb.sub(pb.mul(this.mean, this.mean), this.vis.y));
          this.$if(pb.greaterThan(this.dist, this.mean), function () {
            this.$l.dd = pb.sub(this.dist, this.mean);
            this.$l.cheb = pb.div(this.variance, pb.add(this.variance, pb.mul(this.dd, this.dd)));
            this.w = pb.mul(this.w, pb.max(pb.mul(this.cheb, this.cheb, this.cheb), 0.05));
          });
          this.$if(pb.lessThan(this.w, 0.2), function () {
            this.w = pb.mul(this.w, pb.div(pb.mul(this.w, this.w), 0.04));
          });
          this.w = pb.mul(this.w, this.tri);
          this.wfull = pb.add(this.wfull, this.w);
          this.w = pb.mul(this.w, probeMaturity(this, this.cd));
          for (let k = 0; k < count; k++) {
            this[`sum${k}`] = pb.add(
              this[`sum${k}`],
              pb.mul(
                pb.textureSampleLevel(
                  this[PROBE_IRRADIANCE],
                  probeTileUV(this, this.tile, this[`oct${k}`], this.p0.z, this.invIrrSize),
                  0
                ).rgb,
                this.w
              )
            );
          }
          this.wsum = pb.add(this.wsum, this.w);
        });
      });
    });
    this.$l.inv = pb.div(1, pb.max(this.wsum, 1e-5));
    for (let k = 0; k < count; k++) {
      this[`e${k}`] = pb.mul(this[`sum${k}`], this.inv);
    }
    this.$return(this.$choice(pb.greaterThan(this.wfull, 1e-5), pb.div(this.wsum, this.wfull), pb.float(0)));
  });
  return scope[funcName](level, p, biased, n, ...dirs, ...outs) as PBShaderExp;
}

/**
 * Probe volume irradiance at a surface along each of `dirs` (vec3 expressions), from one walk over
 * the probes weighted for `normal`: walks the levels as {@link sampleProbeIrradiance} does in
 * `surface` mode, with the same weights and fades, and reads one more texel per probe for each
 * direction, see {@link sampleProbeLevelAlong}. For materials whose irradiance is wanted along
 * several directions, which would otherwise walk the volume once for each. Writes the irradiance
 * (E/π, scaled as `surface` mode scales it) into the vec3 variables `outs`, one per direction, and
 * returns the coverage.
 * @internal
 */
export function sampleProbeIrradianceAlong(
  scope: PBInsideFunctionScope,
  worldPos: PBShaderExp,
  normal: PBShaderExp,
  toViewer: PBShaderExp,
  dirs: PBShaderExp[],
  outs: PBShaderExp[]
) {
  const pb = scope.$builder;
  const count = dirs.length;
  if (count === 0 || outs.length !== count) {
    throw new Error('sampleProbeIrradianceAlong(): one output per direction, at least one');
  }
  const funcName = `Z_sampleProbeIrradianceAlong${count}`;
  const params = [pb.vec3('p'), pb.vec3('n'), pb.vec3('toViewer')];
  for (let k = 0; k < count; k++) {
    params.push(pb.vec3(`d${k}`));
  }
  for (let k = 0; k < count; k++) {
    params.push(pb.vec3(`e${k}`).out());
  }
  pb.func(funcName, params, function () {
    this.$l.p0 = this[PROBE_PARAMS].at(0);
    this.$l.p2 = this[PROBE_PARAMS].at(2);
    this.$l.anchor = this[PROBE_PARAMS].at(3).xyz;
    this.$l.levels = pb.int(this.p0.x);
    this.$l.viewDist = pb.length(this.toViewer);
    this.$l.v = pb.div(this.toViewer, pb.max(this.viewDist, 1e-6));
    for (let k = 0; k < count; k++) {
      this.$l[`acc${k}`] = pb.vec3(0);
    }
    this.$l.accW = pb.float(0);
    this.$for(pb.int('l'), 0, pb.min(this.levels, PROBE_MAX_LEVELS), function () {
      this.$if(pb.greaterThanEqual(this.accW, 0.999), function () {
        this.$break();
      });
      this.$l.lo = probeLevelOrigin(this, this.l);
      this.$l.viewFade = pb.clamp(pb.div(this.viewDist, this.lo.w), 0, 1);
      this.$l.biased = pb.add(
        this.p,
        pb.mul(pb.add(pb.mul(this.n, this.p2.y), pb.mul(this.v, this.p2.z, this.viewFade)), this.lo.w)
      );
      this.$l.lg = probeLevelGrid(this, this.l);
      this.$l.g = pb.sub(pb.div(this.biased, this.lo.w), this.lo.xyz);
      this.$l.edge = pb.min(this.g, pb.sub(pb.sub(this.lg.xyz, pb.vec3(1)), this.g));
      this.edge = pb.min(
        this.edge,
        pb.sub(
          pb.sub(pb.mul(this.lg.xyz, 0.5), pb.vec3(1)),
          pb.abs(pb.div(pb.sub(this.biased, this.anchor), this.lo.w))
        )
      );
      this.$l.t = pb.smoothStep(0.5, 2.5, pb.min(pb.min(this.edge.x, this.edge.y), this.edge.z));
      this.$if(pb.greaterThan(this.t, 0), function () {
        const levelOuts: PBShaderExp[] = [];
        for (let k = 0; k < count; k++) {
          this.$l[`level${k}`] = pb.vec3(0);
          levelOuts.push(this[`level${k}`]);
        }
        this.$l.levelMaturity = sampleProbeLevelAlong(
          this,
          this.l,
          this.p,
          this.biased,
          this.n,
          Array.from({ length: count }, (_, k) => this[`d${k}`] as PBShaderExp),
          levelOuts
        );
        this.$if(pb.greaterThan(this.levelMaturity, 1e-5), function () {
          this.$l.maturity = this.$choice(
            pb.equal(this.l, pb.sub(this.levels, 1)),
            pb.float(1),
            this.levelMaturity
          );
          this.$l.share = pb.mul(this.t, this.maturity, pb.sub(1, this.accW));
          for (let k = 0; k < count; k++) {
            this[`acc${k}`] = pb.add(this[`acc${k}`], pb.mul(this[`level${k}`], this.share));
          }
          this.accW = pb.add(this.accW, this.share);
        });
      });
    });
    this.$l.scale = pb.div(this.p2.x, pb.max(this.accW, 1e-4));
    for (let k = 0; k < count; k++) {
      this[`e${k}`] = pb.mul(this[`acc${k}`], this.scale);
    }
    this.$return(this.accW);
  });
  return scope[funcName](worldPos, normal, toViewer, ...dirs, ...outs) as PBShaderExp;
}

/**
 * The L1 spherical harmonics of one volume level's irradiance at a point: those of the eight
 * surrounding probes (see {@link PROBE_SH}) weighted exactly as {@link sampleProbeLevel} weights
 * their maps, into the four vec4 (L0, L1 xyz) `shR`, `shG`, `shB` and `shS` (sky visibility);
 * and in `exact` their maps read along `n` with the same weights, the irradiance (rgb) and sky
 * visibility (a) {@link sampleProbeLevel} gives there. Returns the probes' weighted mean maturity, 0
 * when outside the window or no probe is active.
 * @internal
 */
function sampleProbeLevelSH(
  scope: PBInsideFunctionScope,
  level: PBShaderExp,
  p: PBShaderExp,
  biased: PBShaderExp,
  n: PBShaderExp,
  shR: PBShaderExp,
  shG: PBShaderExp,
  shB: PBShaderExp,
  shS: PBShaderExp,
  exact: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_sampleProbeLevelSH';
  pb.func(
    funcName,
    [
      pb.int('level'),
      pb.vec3('p'),
      pb.vec3('biased'),
      pb.vec3('n'),
      pb.vec4('shR').out(),
      pb.vec4('shG').out(),
      pb.vec4('shB').out(),
      pb.vec4('shS').out(),
      pb.vec4('exact').out()
    ],
    function () {
      this.$l.p0 = this[PROBE_PARAMS].at(0);
      this.$l.p1 = this[PROBE_PARAMS].at(1);
      this.$l.lo = probeLevelOrigin(this, this.level);
      this.$l.lg = probeLevelGrid(this, this.level);
      this.$l.origin = pb.ivec3(this.lo.xyz);
      this.$l.n3 = pb.ivec3(this.lg.xyz);
      this.$l.g = pb.sub(pb.div(this.biased, this.lo.w), pb.vec3(this.origin));
      this.$l.sumR = pb.vec4(0);
      this.$l.sumG = pb.vec4(0);
      this.$l.sumB = pb.vec4(0);
      this.$l.sumS = pb.vec4(0);
      this.$l.sumExact = pb.vec4(0);
      this.$l.wsum = pb.float(0);
      this.$l.wfull = pb.float(0);
      this.$l.inside = pb.and(
        pb.all(pb.greaterThanEqual(this.g, pb.vec3(0))),
        pb.all(pb.lessThanEqual(this.g, pb.sub(pb.vec3(this.n3), pb.vec3(1))))
      );
      this.$if(this.inside, function () {
        this.$l.base = pb.ivec3(pb.clamp(pb.floor(this.g), pb.vec3(0), pb.sub(pb.vec3(this.n3), pb.vec3(2))));
        this.$l.alpha = pb.clamp(pb.sub(this.g, pb.vec3(this.base)), pb.vec3(0), pb.vec3(1));
        // Corner tile indices from the first, as sampleProbeLevel finds them
        this.$l.cornerWorld = pb.add(this.origin, this.base);
        this.$l.cornerTexel = probeTexelFromWorld(this, this.level, this.cornerWorld);
        this.$l.strideZ = pb.mul(this.n3.x, this.n3.y);
        this.$l.tileX0 = pb.add(pb.int(this.lg.w), this.cornerTexel.x);
        this.$l.tileX1 = this.$choice(
          pb.lessThan(pb.add(this.cornerTexel.x, 1), this.n3.x),
          pb.add(this.tileX0, 1),
          pb.int(this.lg.w)
        );
        this.$l.tileY0 = pb.mul(this.cornerTexel.y, this.n3.x);
        this.$l.tileY1 = this.$choice(
          pb.lessThan(pb.add(this.cornerTexel.y, 1), this.n3.y),
          pb.add(this.tileY0, this.n3.x),
          pb.int(0)
        );
        this.$l.tileZ0 = pb.mul(this.cornerTexel.z, this.strideZ);
        this.$l.tileZ1 = this.$choice(
          pb.lessThan(pb.add(this.cornerTexel.z, 1), this.n3.z),
          pb.add(this.tileZ0, this.strideZ),
          pb.int(0)
        );
        this.$l.invVisSize = pb.div(pb.vec2(1), this.p1.zw);
        this.$l.invIrrSize = pb.div(pb.vec2(1), this.p1.xy);
        this.$l.normalOct = probeTileOct(this, this.n);
        this.$for(pb.int('corner'), 0, 8, function () {
          this.$l.off = pb.ivec3(
            pb.compAnd(this.corner, 1),
            pb.compAnd(pb.sar(this.corner, 1), 1),
            pb.sar(this.corner, 2)
          );
          this.$l.ci = pb.add(
            this.$choice(pb.greaterThan(this.off.x, 0), this.tileX1, this.tileX0),
            this.$choice(pb.greaterThan(this.off.y, 0), this.tileY1, this.tileY0),
            this.$choice(pb.greaterThan(this.off.z, 0), this.tileZ1, this.tileZ0)
          );
          this.$l.cd = this[PROBE_DATA].at(this.ci);
          this.$if(pb.and(probeActive(this, this.cd), probeReadable(this, this.ci)), function () {
            this.$l.pp = probePosition(this, this.level, pb.add(this.cornerWorld, this.off), this.cd);
            this.$l.tri3 = pb.mix(pb.sub(pb.vec3(1), this.alpha), this.alpha, pb.vec3(this.off));
            this.$l.tri = pb.mul(this.tri3.x, this.tri3.y, this.tri3.z);
            this.$l.dirToProbe = pb.normalize(pb.sub(this.pp, this.p));
            this.$l.wrap = pb.mul(pb.add(pb.dot(this.dirToProbe, this.n), 1), 0.5);
            this.$l.w = pb.add(pb.mul(this.wrap, this.wrap), 0.2);
            this.$l.toBiased = pb.sub(this.biased, this.pp);
            this.$l.dist = pb.length(this.toBiased);
            this.$l.tile = probeTileCoord(this, this.ci);
            this.$l.vis = pb.textureSampleLevel(
              this[PROBE_VISIBILITY],
              probeTileUV(
                this,
                this.tile,
                probeTileOct(this, pb.div(this.toBiased, pb.max(this.dist, 1e-6))),
                this.p0.w,
                this.invVisSize
              ),
              0
            );
            this.$l.mean = this.vis.x;
            this.$l.variance = pb.abs(pb.sub(pb.mul(this.mean, this.mean), this.vis.y));
            this.$if(pb.greaterThan(this.dist, this.mean), function () {
              this.$l.dd = pb.sub(this.dist, this.mean);
              this.$l.cheb = pb.div(this.variance, pb.add(this.variance, pb.mul(this.dd, this.dd)));
              this.w = pb.mul(this.w, pb.max(pb.mul(this.cheb, this.cheb, this.cheb), 0.05));
            });
            this.$if(pb.lessThan(this.w, 0.2), function () {
              this.w = pb.mul(this.w, pb.div(pb.mul(this.w, this.w), 0.04));
            });
            this.w = pb.mul(this.w, this.tri);
            this.wfull = pb.add(this.wfull, this.w);
            this.w = pb.mul(this.w, probeMaturity(this, this.cd));
            // The map along the normal, as sampleProbeLevel reads it
            this.sumExact = pb.add(
              this.sumExact,
              pb.mul(
                pb.textureSampleLevel(
                  this[PROBE_IRRADIANCE],
                  probeTileUV(this, this.tile, this.normalOct, this.p0.z, this.invIrrSize),
                  0
                ),
                this.w
              )
            );
            // The probe's sixteen halves, see declareProbeUniforms
            this.$l.shIndex = pb.mul(this.ci, 2);
            this.$l.u0 = this[PROBE_SH].at(this.shIndex);
            this.$l.u1 = this[PROBE_SH].at(pb.add(this.shIndex, 1));
            this.$l.h0 = pb.unpack2x16float(this.u0.x);
            this.$l.h1 = pb.unpack2x16float(this.u0.y);
            this.$l.h2 = pb.unpack2x16float(this.u0.z);
            this.$l.h3 = pb.unpack2x16float(this.u0.w);
            this.$l.h4 = pb.unpack2x16float(this.u1.x);
            this.$l.h5 = pb.unpack2x16float(this.u1.y);
            this.$l.h6 = pb.unpack2x16float(this.u1.z);
            this.$l.h7 = pb.unpack2x16float(this.u1.w);
            this.sumR = pb.add(
              this.sumR,
              pb.mul(pb.vec4(this.h0.x, this.h2.x, this.h2.y, this.h3.x), this.w)
            );
            this.sumG = pb.add(
              this.sumG,
              pb.mul(pb.vec4(this.h0.y, this.h3.y, this.h4.x, this.h4.y), this.w)
            );
            this.sumB = pb.add(
              this.sumB,
              pb.mul(pb.vec4(this.h1.x, this.h5.x, this.h5.y, this.h6.x), this.w)
            );
            this.sumS = pb.add(
              this.sumS,
              pb.mul(pb.vec4(this.h1.y, this.h6.y, this.h7.x, this.h7.y), this.w)
            );
            this.wsum = pb.add(this.wsum, this.w);
          });
        });
      });
      this.$l.inv = pb.div(1, pb.max(this.wsum, 1e-5));
      this.shR = pb.mul(this.sumR, this.inv);
      this.shG = pb.mul(this.sumG, this.inv);
      this.shB = pb.mul(this.sumB, this.inv);
      this.shS = pb.mul(this.sumS, this.inv);
      this.exact = pb.mul(this.sumExact, this.inv);
      this.$return(
        this.$choice(pb.greaterThan(this.wfull, 1e-5), pb.div(this.wsum, this.wfull), pb.float(0))
      );
    }
  );
  return scope[funcName](level, p, biased, n, shR, shG, shB, shS, exact) as PBShaderExp;
}

/**
 * The probe volume's irradiance at a surface as L1 spherical harmonics, for evaluating at a normal
 * other than the one the probes were weighted by: walks the levels as
 * {@link sampleProbeIrradiance} does in `surface` mode, with the same weights and fades, and
 * interpolates the probes' harmonics (see {@link PROBE_SH}) along with reading their maps along
 * `normal`. Writes four vec4 (L0, L1 xyz), E(n)/π ≈ L0 + dot(L1, n): `shR`, `shG`, `shB` with
 * the read scale applied, and `shS` the sky visibility; and into `exact` the irradiance (rgb, read
 * scale applied) and sky visibility (a) at `normal` itself, as {@link sampleProbeIrradiance} and
 * its `sky` mode give them. The harmonics only shape the irradiance around `normal`: an L1 fit
 * of a map lit from one side, by a bright window, goes negative well before the back of it, where
 * the map holds what the rest of the scene bounces. Returns the coverage, as the alpha of
 * {@link sampleProbeIrradiance}. Needs {@link declareProbeUniforms} with `sh`.
 * @internal
 */
export function sampleProbeSH(
  scope: PBInsideFunctionScope,
  worldPos: PBShaderExp,
  normal: PBShaderExp,
  toViewer: PBShaderExp,
  shR: PBShaderExp,
  shG: PBShaderExp,
  shB: PBShaderExp,
  shS: PBShaderExp,
  exact: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_sampleProbeSH';
  pb.func(
    funcName,
    [
      pb.vec3('p'),
      pb.vec3('n'),
      pb.vec3('toViewer'),
      pb.vec4('shR').out(),
      pb.vec4('shG').out(),
      pb.vec4('shB').out(),
      pb.vec4('shS').out(),
      pb.vec4('exact').out()
    ],
    function () {
      this.$l.p0 = this[PROBE_PARAMS].at(0);
      this.$l.p2 = this[PROBE_PARAMS].at(2);
      this.$l.anchor = this[PROBE_PARAMS].at(3).xyz;
      this.$l.levels = pb.int(this.p0.x);
      this.$l.viewDist = pb.length(this.toViewer);
      this.$l.v = pb.div(this.toViewer, pb.max(this.viewDist, 1e-6));
      this.$l.accR = pb.vec4(0);
      this.$l.accG = pb.vec4(0);
      this.$l.accB = pb.vec4(0);
      this.$l.accS = pb.vec4(0);
      this.$l.accExact = pb.vec4(0);
      this.$l.accW = pb.float(0);
      this.$for(pb.int('l'), 0, pb.min(this.levels, PROBE_MAX_LEVELS), function () {
        this.$if(pb.greaterThanEqual(this.accW, 0.999), function () {
          this.$break();
        });
        this.$l.lo = probeLevelOrigin(this, this.l);
        this.$l.viewFade = pb.clamp(pb.div(this.viewDist, this.lo.w), 0, 1);
        this.$l.biased = pb.add(
          this.p,
          pb.mul(pb.add(pb.mul(this.n, this.p2.y), pb.mul(this.v, this.p2.z, this.viewFade)), this.lo.w)
        );
        this.$l.lg = probeLevelGrid(this, this.l);
        this.$l.g = pb.sub(pb.div(this.biased, this.lo.w), this.lo.xyz);
        this.$l.edge = pb.min(this.g, pb.sub(pb.sub(this.lg.xyz, pb.vec3(1)), this.g));
        this.edge = pb.min(
          this.edge,
          pb.sub(
            pb.sub(pb.mul(this.lg.xyz, 0.5), pb.vec3(1)),
            pb.abs(pb.div(pb.sub(this.biased, this.anchor), this.lo.w))
          )
        );
        this.$l.t = pb.smoothStep(0.5, 2.5, pb.min(pb.min(this.edge.x, this.edge.y), this.edge.z));
        this.$if(pb.greaterThan(this.t, 0), function () {
          this.$l.levelR = pb.vec4(0);
          this.$l.levelG = pb.vec4(0);
          this.$l.levelB = pb.vec4(0);
          this.$l.levelS = pb.vec4(0);
          this.$l.levelExact = pb.vec4(0);
          this.$l.levelMaturity = sampleProbeLevelSH(
            this,
            this.l,
            this.p,
            this.biased,
            this.n,
            this.levelR,
            this.levelG,
            this.levelB,
            this.levelS,
            this.levelExact
          );
          this.$if(pb.greaterThan(this.levelMaturity, 1e-5), function () {
            this.$l.maturity = this.$choice(
              pb.equal(this.l, pb.sub(this.levels, 1)),
              pb.float(1),
              this.levelMaturity
            );
            this.$l.share = pb.mul(this.t, this.maturity, pb.sub(1, this.accW));
            this.accR = pb.add(this.accR, pb.mul(this.levelR, this.share));
            this.accG = pb.add(this.accG, pb.mul(this.levelG, this.share));
            this.accB = pb.add(this.accB, pb.mul(this.levelB, this.share));
            this.accS = pb.add(this.accS, pb.mul(this.levelS, this.share));
            this.accExact = pb.add(this.accExact, pb.mul(this.levelExact, this.share));
            this.accW = pb.add(this.accW, this.share);
          });
        });
      });
      this.$l.inv = pb.div(1, pb.max(this.accW, 1e-4));
      this.$l.scale = pb.mul(this.inv, this.p2.x);
      this.shR = pb.mul(this.accR, this.scale);
      this.shG = pb.mul(this.accG, this.scale);
      this.shB = pb.mul(this.accB, this.scale);
      this.shS = pb.mul(this.accS, this.inv);
      this.exact = pb.vec4(pb.mul(this.accExact.rgb, this.scale), pb.mul(this.accExact.a, this.inv));
      this.$return(this.accW);
    }
  );
  return scope[funcName](worldPos, normal, toViewer, shR, shG, shB, shS, exact) as PBShaderExp;
}
