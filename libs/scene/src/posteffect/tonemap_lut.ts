import { float2half } from '@zephyr3d/base';
import type { PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';

/**
 * Curve that maps the exposed scene to the display.
 *
 * - `aces`: the RRT+ODT fit of ACES (Stephen Hill), contrasty, hues shifting towards yellow as
 *   they brighten. The default.
 * - `agx`: Blender's AgX, after Godot's approximation of it. Gentle, desaturating bright colours
 *   towards white, so that an overexposed light stays the hue it was.
 * - `neutral`: Khronos PBR Neutral. Leaves base colours as authored up to about 80% brightness
 *   and only compresses above, for product and material views.
 *
 * @public
 */
export type ToneMapOperator = 'aces' | 'agx' | 'neutral';

/** Samples of the tone mapping LUT along each channel */
export const TONEMAP_LUT_SIZE = 32;
/**
 * The LUT is addressed with log2(x + offset): log above the offset, close to linear below it,
 * and 0 lands on the first sample. Spends the samples where the curves bend most - the
 * toe of PBR Neutral sits around 0.04 - while black stays exactly black.
 */
const LUT_OFFSET = 1 / 256;
/** Exposed values from here on look up the last sample; every curve has reached white by then */
const LUT_MAX = 256;
const LUT_LOG2_MIN = Math.log2(LUT_OFFSET);
const LUT_LOG2_MAX = Math.log2(LUT_MAX + LUT_OFFSET);
/** Samples of the inverse grey response the perceptual auto exposure aims with */
export const TONEMAP_GREY_INVERSE_SAMPLES = 64;
/**
 * log2 of the display values the inverse grey response covers, evenly spaced in between: in log
 * to log the response is close to a line, so interpolating it errs by a thousandth of a stop
 */
export const TONEMAP_GREY_INVERSE_LOG2_MIN = -7;
export const TONEMAP_GREY_INVERSE_LOG2_MAX = -1;

type RGB = [number, number, number];

/** Column-major 3x3 matrix times a vector */
function mul3(m: readonly number[], v: RGB): RGB {
  return [
    m[0] * v[0] + m[3] * v[1] + m[6] * v[2],
    m[1] * v[0] + m[4] * v[1] + m[7] * v[2],
    m[2] * v[0] + m[5] * v[1] + m[8] * v[2]
  ];
}

// ACES fit: Stephen Hill's RRT+ODT fit, its input pre-scaled by 1 / 0.6 as Filament's ACESLegacy
const ACES_INPUT_SCALE = 1 / 0.6;
const ACES_INPUT = [0.59719, 0.076, 0.0284, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777];
const ACES_OUTPUT = [1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602];
function acesFit(v: number) {
  return (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081);
}
function aces(c: RGB): RGB {
  const v = mul3(ACES_INPUT, [c[0] * ACES_INPUT_SCALE, c[1] * ACES_INPUT_SCALE, c[2] * ACES_INPUT_SCALE]);
  return mul3(ACES_OUTPUT, [acesFit(v[0]), acesFit(v[1]), acesFit(v[2])]);
}

// AgX: Godot's approximation of Blender's AgX (MIT, servers/rendering/renderer_rd/shaders/effects/
// tonemap.glsl), with the allenwp curve at Godot's defaults for SDR: white 16.29 (Blender's),
// contrast 1.25
const AGX_INSET = [
  0.544814746488245, 0.140416948464053, 0.0888104196149096, 0.373787398372697, 0.754137554567394,
  0.178871756420858, 0.0813978551390581, 0.105445496968552, 0.732317823964232
];
const AGX_OUTSET = [
  1.96488741169489, -0.299313364904742, -0.164352742528393, -0.855988495690215, 1.3263979646198,
  -0.238183969428088, -0.108898916004672, -0.0270845997150571, 1.40253671195648
];
const AGX_CROSSOVER = 0.18;
const AGX_SHOULDER_MAX = 1 - AGX_CROSSOVER;
const AGX_CONTRAST = 1.25;
const AGX_WHITE = 16.29;
const AGX_TOE_A = (1 / AGX_CROSSOVER - 1) * Math.pow(AGX_CROSSOVER, AGX_CONTRAST);
const AGX_SLOPE = (() => {
  const d = Math.pow(AGX_CROSSOVER, AGX_CONTRAST) + AGX_TOE_A;
  return (AGX_CONTRAST * Math.pow(AGX_CROSSOVER, AGX_CONTRAST - 1) * AGX_TOE_A) / (d * d);
})();
const AGX_W = (((AGX_WHITE - AGX_CROSSOVER) * (AGX_WHITE - AGX_CROSSOVER)) / AGX_SHOULDER_MAX) * AGX_SLOPE;
function agxCurve(x: number) {
  if (x < AGX_CROSSOVER) {
    const t = Math.pow(Math.max(x, 0), AGX_CONTRAST);
    return t / (t + AGX_TOE_A);
  }
  const s = x - AGX_CROSSOVER;
  const slopeS = AGX_SLOPE * s;
  return Math.min((slopeS * (1 + s / AGX_W)) / (1 + slopeS / AGX_SHOULDER_MAX) + AGX_CROSSOVER, 1);
}
function agx(c: RGB): RGB {
  const v = mul3(AGX_INSET, [Math.max(c[0], 0), Math.max(c[1], 0), Math.max(c[2], 0)]);
  return mul3(AGX_OUTSET, [agxCurve(v[0]), agxCurve(v[1]), agxCurve(v[2])]);
}

// Khronos PBR Neutral, https://github.com/KhronosGroup/ToneMapping/tree/main/PBR_Neutral
function neutral(c: RGB): RGB {
  const startCompression = 0.8 - 0.04;
  const desaturation = 0.15;
  const x = Math.min(c[0], c[1], c[2]);
  const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  let r = c[0] - offset;
  let g = c[1] - offset;
  let b = c[2] - offset;
  const peak = Math.max(r, g, b);
  if (peak < startCompression) {
    return [r, g, b];
  }
  const d = 1 - startCompression;
  const newPeak = 1 - (d * d) / (peak + d - startCompression);
  const scale = newPeak / peak;
  r *= scale;
  g *= scale;
  b *= scale;
  const t = 1 - 1 / (desaturation * (peak - newPeak) + 1);
  return [r + (newPeak - r) * t, g + (newPeak - g) * t, b + (newPeak - b) * t];
}

/** The curve of an operator, linear in and out, not clamped */
function operatorFunc(op: ToneMapOperator): (c: RGB) => RGB {
  return op === 'agx' ? agx : op === 'neutral' ? neutral : aces;
}

/** sRGB encoding, mirrored for negative values */
function encodeSRGB(x: number) {
  const a = Math.abs(x);
  const e = a <= 0.0031308 ? a * 12.92 : 1.055 * Math.pow(a, 1 / 2.4) - 0.055;
  return x < 0 ? -e : e;
}

/**
 * Bakes the tone mapping LUT of an operator, as rgba16f texels of a TONEMAP_LUT_SIZE³ 3D texture
 * with red varying fastest.
 *
 * @remarks
 * Texel (r, g, b) holds the display colour of the exposed colour whose channels sit at those
 * samples of the log2(x + offset) addressing, sRGB encoded: interpolated there, the error is
 * even across the range rather than piling up in the shadows. The values are not clamped, as a
 * clamp folds the curve and the interpolation would cut across the fold; the lookup clamps.
 *
 * @param op - The operator
 * @returns Four half floats per texel
 * @internal
 */
export function bakeTonemapLUT(op: ToneMapOperator): Uint16Array<ArrayBuffer> {
  const n = TONEMAP_LUT_SIZE;
  const f = operatorFunc(op);
  const samples = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    samples[i] = Math.pow(2, LUT_LOG2_MIN + ((LUT_LOG2_MAX - LUT_LOG2_MIN) * i) / (n - 1)) - LUT_OFFSET;
  }
  samples[0] = 0;
  const data = new Uint16Array(n * n * n * 4);
  const one = float2half(1);
  let k = 0;
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        const c = f([samples[r], samples[g], samples[b]]);
        data[k++] = float2half(encodeSRGB(c[0]));
        data[k++] = float2half(encodeSRGB(c[1]));
        data[k++] = float2half(encodeSRGB(c[2]));
        data[k++] = one;
      }
    }
  }
  return data;
}

/**
 * Display value a grey shows at through a tone mapping curve, sRGB encoded and clamped to 0..1:
 * what the tone mapping makes of a grey exposed to `exposed`, before any colour grading.
 *
 * @param op - The curve
 * @param exposed - The exposed grey, the scene's luminance times the exposure
 * @returns The display value
 *
 * @public
 */
export function tonemapDisplayGrey(op: ToneMapOperator, exposed: number): number {
  const x = Math.max(0, exposed);
  const c = operatorFunc(op)([x, x, x]);
  return Math.min(Math.max(encodeSRGB((c[0] + c[1] + c[2]) / 3), 0), 1);
}

/**
 * Inverse of the grey response of an operator: for display values evenly spaced in log2 from
 * TONEMAP_GREY_INVERSE_LOG2_MIN to TONEMAP_GREY_INVERSE_LOG2_MAX, the log2 of the exposed grey
 * that shows at each.
 *
 * @remarks
 * The perceptual auto exposure picks the display value the average of the view should show at
 * and exposes for it through this. It is the operator's curve alone, not any grading applied
 * after it, which the auto exposure would otherwise undo.
 *
 * @param op - The operator
 * @returns TONEMAP_GREY_INVERSE_SAMPLES values
 * @internal
 */
export function tonemapGreyInverse(op: ToneMapOperator): Float32Array<ArrayBuffer> {
  const f = operatorFunc(op);
  // Grey stays grey through all three operators; average the channels all the same
  const grey = (log2x: number) => {
    const x = Math.pow(2, log2x);
    const c = f([x, x, x]);
    return (c[0] + c[1] + c[2]) / 3;
  };
  const table = new Float32Array(TONEMAP_GREY_INVERSE_SAMPLES);
  for (let i = 0; i < TONEMAP_GREY_INVERSE_SAMPLES; i++) {
    const target = Math.pow(
      2,
      TONEMAP_GREY_INVERSE_LOG2_MIN +
        ((TONEMAP_GREY_INVERSE_LOG2_MAX - TONEMAP_GREY_INVERSE_LOG2_MIN) * i) /
          (TONEMAP_GREY_INVERSE_SAMPLES - 1)
    );
    let lo = -24;
    let hi = 12;
    for (let iter = 0; iter < 48; iter++) {
      const mid = (lo + hi) * 0.5;
      if (grey(mid) < target) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    table[i] = (lo + hi) * 0.5;
  }
  return table;
}

// White balance

/** sRGB (D65) to CIE XYZ, column-major */
const SRGB_TO_XYZ = [
  0.4124564, 0.2126729, 0.0193339, 0.3575761, 0.7151522, 0.119192, 0.1804375, 0.072175, 0.9503041
];
/** CIE XYZ to sRGB (D65), column-major */
const XYZ_TO_SRGB = [
  3.2404542, -0.969266, 0.0556434, -1.5371385, 1.8760108, -0.2040259, -0.4985314, 0.041556, 1.0572252
];
/** Bradford cone response, column-major */
const BRADFORD = [0.8951, -0.7502, 0.0389, 0.2664, 1.7135, -0.0685, -0.1614, 0.0367, 1.0296];
/** How far daylight sits from the blackbody locus, towards green, in CIE 1960 uv (D65: 0.0032) */
const DAYLIGHT_DUV = 0.0032;
/** Shift from the blackbody locus, in CIE 1960 uv, at a tint of 1 */
const TINT_DUV = 0.02;
/** Temperature that leaves the image unchanged */
export const WHITE_BALANCE_NEUTRAL_TEMPERATURE = 6500;

/** Blackbody chromaticity in CIE 1960 uv (Krystek 1985), 1000 K to 15000 K */
function planckianUV(t: number): [number, number] {
  const t2 = t * t;
  return [
    (0.860117757 + 1.54118254e-4 * t + 1.28641212e-7 * t2) / (1 + 8.42420235e-4 * t + 7.08145163e-7 * t2),
    (0.317398726 + 4.22806245e-5 * t + 4.20481691e-8 * t2) / (1 - 2.89741816e-5 * t + 1.61456053e-7 * t2)
  ];
}

/** CIE XYZ, Y = 1, of the white at a temperature and tint */
function whiteXYZ(temperature: number, tint: number): RGB {
  const t = Math.min(Math.max(temperature, 1000), 15000);
  const [u, v] = planckianUV(t);
  // Off the locus along its normal, the isotherm, towards green for a positive offset
  const [u0, v0] = planckianUV(t - 1);
  const [u1, v1] = planckianUV(t + 1);
  const du = u1 - u0;
  const dv = v1 - v0;
  const len = Math.hypot(du, dv);
  const offset = DAYLIGHT_DUV + tint * TINT_DUV;
  const uu = u + (dv / len) * offset;
  const vv = v - (du / len) * offset;
  const d = 2 * uu - 8 * vv + 4;
  const x = (3 * uu) / d;
  const y = (2 * vv) / d;
  return [x / y, 1, (1 - x - y) / y];
}

/** Inverse of a column-major 3x3 matrix */
function inverse3(m: readonly number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    A / det,
    -(b * i - c * h) / det,
    (b * f - c * e) / det,
    B / det,
    (a * i - c * g) / det,
    -(a * f - c * d) / det,
    C / det,
    -(a * h - b * g) / det,
    (a * e - b * d) / det
  ];
}

/** Column-major product a·b */
function mulMat3(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(9);
  for (let col = 0; col < 3; col++) {
    for (let row = 0; row < 3; row++) {
      out[col * 3 + row] = a[row] * b[col * 3] + a[3 + row] * b[col * 3 + 1] + a[6 + row] * b[col * 3 + 2];
    }
  }
  return out;
}

/**
 * Linear sRGB matrix of a white balance, column-major.
 *
 * @remarks
 * Adapts, in Bradford cone space, from the white at the temperature and tint to the white at
 * WHITE_BALANCE_NEUTRAL_TEMPERATURE with no tint, which the identity results for. Whites follow
 * the blackbody locus shifted by how far daylight sits off it, so that they run smoothly
 * through every temperature.
 *
 * @param temperature - Colour temperature of the light that is to show white, in kelvin
 * @param tint - Shift along the isotherm, positive towards magenta in the image
 * @returns The matrix
 * @internal
 */
export function whiteBalanceMatrix(temperature: number, tint: number): number[] {
  const src = mul3(BRADFORD, whiteXYZ(temperature, tint));
  const dst = mul3(BRADFORD, whiteXYZ(WHITE_BALANCE_NEUTRAL_TEMPERATURE, 0));
  const scale = [dst[0] / src[0], 0, 0, 0, dst[1] / src[1], 0, 0, 0, dst[2] / src[2]];
  const cat = mulMat3(inverse3(BRADFORD), mulMat3(scale, BRADFORD));
  return mulMat3(XYZ_TO_SRGB, mulMat3(cat, SRGB_TO_XYZ));
}

/**
 * Looks up the tone mapping LUT, tetrahedrally.
 *
 * @remarks
 * Of the cell around the colour, interpolates the four corners of the tetrahedron it falls in,
 * the cell split along its grey diagonal by the order of the channels. PBR Neutral offsets and
 * compresses by the smallest and the largest channel, so its curve folds where two channels are
 * equal; the faces of the tetrahedra lie on those folds, while a trilinear lookup mixes both
 * sides of them, by up to a third of a cell on grey.
 *
 * @param scope - Current shader scope
 * @param lut - The LUT, a TONEMAP_LUT_SIZE³ 3D texture
 * @param color - Exposed linear colour, not negative
 * @returns The display colour, sRGB encoded and not clamped
 * @internal
 */
export function tonemapLUTLookup(scope: PBInsideFunctionScope, lut: PBShaderExp, color: PBShaderExp) {
  const pb = scope.$builder;
  const n = TONEMAP_LUT_SIZE;
  pb.func('Z_tonemapLUTLookup', [pb.vec3('color')], function () {
    this.$l.p = pb.mul(
      pb.clamp(
        pb.div(
          pb.sub(pb.log2(pb.add(this.color, pb.vec3(LUT_OFFSET))), pb.vec3(LUT_LOG2_MIN)),
          LUT_LOG2_MAX - LUT_LOG2_MIN
        ),
        pb.vec3(0),
        pb.vec3(1)
      ),
      n - 1
    );
    this.$l.base = pb.min(pb.floor(this.p), pb.vec3(n - 2));
    this.$l.f = pb.sub(this.p, this.base);
    // The corners after the first: one channel stepped, then two; and the weights of all four
    this.$l.c1 = pb.vec3(0);
    this.$l.c2 = pb.vec3(0);
    this.$l.w = pb.vec4(0);
    this.$if(pb.greaterThan(this.f.x, this.f.y), function () {
      this.$if(pb.greaterThan(this.f.y, this.f.z), function () {
        this.c1 = pb.vec3(1, 0, 0);
        this.c2 = pb.vec3(1, 1, 0);
        this.w = pb.vec4(
          pb.sub(1, this.f.x),
          pb.sub(this.f.x, this.f.y),
          pb.sub(this.f.y, this.f.z),
          this.f.z
        );
      })
        .$elseif(pb.greaterThan(this.f.x, this.f.z), function () {
          this.c1 = pb.vec3(1, 0, 0);
          this.c2 = pb.vec3(1, 0, 1);
          this.w = pb.vec4(
            pb.sub(1, this.f.x),
            pb.sub(this.f.x, this.f.z),
            pb.sub(this.f.z, this.f.y),
            this.f.y
          );
        })
        .$else(function () {
          this.c1 = pb.vec3(0, 0, 1);
          this.c2 = pb.vec3(1, 0, 1);
          this.w = pb.vec4(
            pb.sub(1, this.f.z),
            pb.sub(this.f.z, this.f.x),
            pb.sub(this.f.x, this.f.y),
            this.f.y
          );
        });
    }).$else(function () {
      this.$if(pb.greaterThan(this.f.z, this.f.y), function () {
        this.c1 = pb.vec3(0, 0, 1);
        this.c2 = pb.vec3(0, 1, 1);
        this.w = pb.vec4(
          pb.sub(1, this.f.z),
          pb.sub(this.f.z, this.f.y),
          pb.sub(this.f.y, this.f.x),
          this.f.x
        );
      })
        .$elseif(pb.greaterThan(this.f.z, this.f.x), function () {
          this.c1 = pb.vec3(0, 1, 0);
          this.c2 = pb.vec3(0, 1, 1);
          this.w = pb.vec4(
            pb.sub(1, this.f.y),
            pb.sub(this.f.y, this.f.z),
            pb.sub(this.f.z, this.f.x),
            this.f.x
          );
        })
        .$else(function () {
          this.c1 = pb.vec3(0, 1, 0);
          this.c2 = pb.vec3(1, 1, 0);
          this.w = pb.vec4(
            pb.sub(1, this.f.y),
            pb.sub(this.f.y, this.f.x),
            pb.sub(this.f.x, this.f.z),
            this.f.z
          );
        });
    });
    this.$l.i0 = pb.ivec3(this.base);
    this.$return(
      pb.add(
        pb.mul(pb.textureLoad(lut, this.i0, 0).rgb, this.w.x),
        pb.mul(pb.textureLoad(lut, pb.add(this.i0, pb.ivec3(this.c1)), 0).rgb, this.w.y),
        pb.mul(pb.textureLoad(lut, pb.add(this.i0, pb.ivec3(this.c2)), 0).rgb, this.w.z),
        pb.mul(pb.textureLoad(lut, pb.add(this.i0, pb.ivec3(1)), 0).rgb, this.w.w)
      )
    );
  });
  return pb.getGlobalScope().Z_tonemapLUTLookup(color) as PBShaderExp;
}
