import { AbstractPostEffect, PostEffectLayer } from './posteffect';
import type { PostEffectSetupContext } from './posteffect';
import { SSR_interleavedGradientNoise } from '../shaders/ssr';
import { linearToGamma } from '../shaders/misc';
import type { ColorAdjust } from './coloradjust';
import { applyColorAdjust } from './coloradjust';
import type {
  AbstractDevice,
  BindGroup,
  GPUProgram,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  ProgramBuilder,
  Texture2D,
  Texture3D
} from '@zephyr3d/device';
import type { Camera } from '../camera';
import type { DrawContext } from '../render';
import type { RGHandle } from '../render/rendergraph/types';
import { fetchSampler } from '../utility/misc';
import type { Nullable } from '@zephyr3d/base';
import { halfToFloat, Interpolator, Vector2, Vector4 } from '@zephyr3d/base';
import { ExposureMeter } from './exposure_meter';
import type { ExposureMeterOptions, ExposureMeterRequest } from './exposure_meter';
import type { ToneMapOperator } from './tonemap_lut';
import {
  bakeTonemapLUT,
  TONEMAP_GREY_INVERSE_LOG2_MAX,
  TONEMAP_GREY_INVERSE_LOG2_MIN,
  TONEMAP_GREY_INVERSE_SAMPLES,
  TONEMAP_LUT_SIZE,
  tonemapGreyInverse,
  tonemapLUTLookup,
  WHITE_BALANCE_NEUTRAL_TEMPERATURE,
  whiteBalanceMatrix
} from './tonemap_lut';
import type { LocalExposureLayout, LocalExposureResolution } from './local_exposure';
import {
  getLocalExposureGridWidth,
  getLocalExposureLayout,
  LOCAL_EXPOSURE_BINS,
  LOCAL_EXPOSURE_CELL_TEXELS,
  LOCAL_EXPOSURE_LOG_FLOOR,
  LOCAL_EXPOSURE_LOG_MAX,
  LOCAL_EXPOSURE_LOG_MIN,
  LocalExposureBuilder
} from './local_exposure';

/**
 * Side of the texture the scene is metered into, without local exposure, before the histogram is
 * gathered from it
 */
const METER_SIZE = 64;
/** Scene luminance exposed to this value, at the input of the tone mapping curve, is middle grey */
const MIDDLE_GREY = 0.18;
/**
 * Luminance floor of the metering, in the scene's units (cd/m² in physical lighting), and the
 * range of its log2, which the histogram's bins span: black pixels count as 2^-10 instead of
 * dragging the log average towards minus infinity, and a sun disk counts no more than 2^20. The
 * range of the local exposure's grid, whose bins are the histogram while it runs.
 */
const METER_LUMINANCE_MIN = 1e-4;
const METER_MIN_LOG2 = LOCAL_EXPOSURE_LOG_MIN;
const METER_MAX_LOG2 = LOCAL_EXPOSURE_LOG_MAX;
/** Bins of the histogram, those of the local exposure's grid, two to a texel */
const HISTOGRAM_BINS = LOCAL_EXPOSURE_BINS;
const HISTOGRAM_PAIRS = HISTOGRAM_BINS / 2;
/** Stops between the centres of neighbouring bins, the first at METER_MIN_LOG2 */
const HISTOGRAM_BIN_STOPS = (METER_MAX_LOG2 - METER_MIN_LOG2) / (HISTOGRAM_BINS - 1);
/** Rows of partial sums of the histogram texture, which the adaptation adds up */
const HISTOGRAM_ROWS = 16;
/** Lanes of the compute pass that adds up the histogram and adapts, one per texel of it */
const ADAPT_THREADS = HISTOGRAM_PAIRS * HISTOGRAM_ROWS;
/**
 * Luminance at EV100 0 of the saturation-based calibration the physical camera uses (see
 * calculatePhysicalExposure): a view whose average luminance is 0.18 × 1.2 × 2^EV100 is the one a
 * camera exposed for that EV100 shows as middle grey.
 */
const LUMINANCE_PER_EV100 = 1.2;
/** Samples of the exposure compensation curve, evenly spread over its EV100 range */
const CURVE_SAMPLES = 64;
const CURVE_MIN_EV100 = -10;
const CURVE_MAX_EV100 = 20;
/**
 * Points (EV100 of the view, stops) of the default exposure compensation curve, linear between:
 * views from EV100 8 up (bright interiors to daylight) come out as the mode picks them, dimmer
 * ones progressively darker, 2 stops at deep dusk (-5) and 5 at a starlit night (-10), so that a
 * night reads as a night. A starting point to adjust per scene.
 */
const DEFAULT_CURVE_POINTS: readonly (readonly [number, number])[] = [
  [-10, -5],
  [-5, -2],
  [8, 0],
  [20, 0]
];
/** Longest frame the adaptation steps over, so a stall does not snap the exposure */
const MAX_ADAPT_DT = 0.25;
/** Codes of the adaptation pass for how the target exposure is picked */
const TARGET_MIDDLE_GREY = 0;
const TARGET_PERCEPTUAL = 1;
const TARGET_CURVE = 2;

/**
 * Declares what the adaptation reads besides the meter, see {@link emitAdapt}.
 * @internal
 */
function declareAdapt(scope: PBGlobalScope, pb: ProgramBuilder) {
  // x, y: log2 of the darkest and brightest average luminance adapted to, z: bias in stops,
  // w: how the target is picked (TARGET_*)
  scope.params = pb.vec4().uniform(0);
  // x: blend towards a brighter scene, y: towards a darker scene, z: 1 to settle at once,
  // w: log2 of middle grey
  scope.params2 = pb.vec4().uniform(0);
  // x: EV100 of the first curve sample, y: curve samples per EV, z: log2 of the average
  // luminance at EV100 0
  scope.params3 = pb.vec4().uniform(0);
  // x, y: the low and high percentiles of the histogram, as shares of its weight
  scope.params4 = pb.vec4().uniform(0);
  // The exposure compensation curve, CURVE_SAMPLES stops packed four to a vec4
  scope.curve = pb.vec4[CURVE_SAMPLES / 4]().uniform(0);
  // Inverse grey response of the operator, TONEMAP_GREY_INVERSE_SAMPLES log2 exposures for
  // display values evenly spaced in log2, packed four to a vec4
  scope.greyInverse = pb.vec4[TONEMAP_GREY_INVERSE_SAMPLES / 4]().uniform(0);
  scope.historyTex = pb.tex2D().uniform(0);
  // Sample i of a table packed four to a vec4
  const packedSample = (name: string, table: string) =>
    pb.func(name, [pb.int('i')], function () {
      this.$l.q = pb.div(this.i, pb.int(4));
      this.$l.v = this[table].at(this.q);
      this.$l.c = pb.sub(this.i, pb.mul(this.q, pb.int(4)));
      this.$l.r = this.v.x;
      this.$if(pb.equal(this.c, pb.int(1)), function () {
        this.r = this.v.y;
      })
        .$elseif(pb.equal(this.c, pb.int(2)), function () {
          this.r = this.v.z;
        })
        .$elseif(pb.equal(this.c, pb.int(3)), function () {
          this.r = this.v.w;
        });
      this.$return(this.r);
    });
  packedSample('curveSample', 'curve');
  packedSample('greyInverseSample', 'greyInverse');
}

/**
 * The metered average of the view from its histogram, into `this.avg` for {@link emitAdapt}: the
 * mean log2 luminance of the weight between the low and high percentiles, as Unreal's auto
 * exposure takes it, so that small bright lights, a patch of sky or a dark corner do not swing the
 * exposure; with 0 and 100 the centre-weighted mean of the whole view. Reads the histogram through
 * `this.histPair(p)`, the sums of pair p of bins over the view: the log2 luminance from the
 * centre of bin 2p times weight, the weight, then the same for bin 2p + 1.
 * @internal
 */
function emitHistogramAverage(this: PBInsideFunctionScope, pb: ProgramBuilder) {
  this.$l.total = pb.float(0);
  this.$for(pb.int('p'), 0, HISTOGRAM_PAIRS, function () {
    this.$l.pair = this.histPair(this.p);
    this.total = pb.add(this.total, this.pair.y, this.pair.w);
  });
  // Weight still to leave out at the low end, and left to take before the high end
  this.$l.low = pb.mul(this.total, this.params4.x);
  this.$l.high = pb.mul(this.total, this.params4.y);
  this.$l.avg = pb.vec2(0);
  this.$for(pb.int('q'), 0, HISTOGRAM_PAIRS, function () {
    this.$l.bins = this.histPair(this.q);
    for (let h = 0; h < 2; h++) {
      const sums = h === 0 ? this.bins.xy : this.bins.zw;
      const w = `w${h}`;
      const cut = `cut${h}`;
      this.$l[w] = sums.y;
      this.$l[cut] = pb.min(this[w], this.low);
      this[w] = pb.sub(this[w], this[cut]);
      this.low = pb.sub(this.low, this[cut]);
      this.high = pb.sub(this.high, this[cut]);
      this[w] = pb.max(pb.min(this[w], this.high), 0);
      this.high = pb.sub(this.high, this[w]);
      // The mean log2 luminance of the bin, within the metered range
      this.$l[`mean${h}`] = pb.clamp(
        pb.add(
          METER_MIN_LOG2,
          pb.mul(pb.float(pb.add(pb.mul(this.q, 2), h)), HISTOGRAM_BIN_STOPS),
          pb.div(sums.x, pb.max(sums.y, 1e-20))
        ),
        METER_MIN_LOG2,
        METER_MAX_LOG2
      );
      this.avg = pb.add(this.avg, pb.vec2(pb.mul(this[`mean${h}`], this[w]), this[w]));
    }
  });
}

/**
 * The adaptation, from `this.avg`, the metered average of the view: the sum of the log2
 * luminance times weight in x and the sum of the weights in y. Returns (adapted log2 exposure,
 * target log2 exposure, log2 average luminance, log2 of the exposed average the target aims at).
 * @internal
 */
function emitAdapt(this: PBInsideFunctionScope, pb: ProgramBuilder): PBShaderExp {
  this.$l.logLum = pb.div(this.avg.x, pb.max(this.avg.y, 1e-6));
  // Views darker or brighter than the range are exposed as its ends
  this.$l.logLumClamped = pb.clamp(this.logLum, this.params.x, this.params.y);
  // Middle grey: the average comes out at 0.18 at the input of the tone mapping curve
  this.$l.targetEV = pb.sub(this.params2.w, this.logLumClamped);
  this.$if(pb.equal(this.params.w, TARGET_PERCEPTUAL), function () {
    // Krawczyk et al. 2005, the key value for the absolute adapting luminance (cd/m²):
    // α(Y) = 1.03 − 2 / (2 + log10(Y + 1)). Their photographic operator shows the average
    // as α / (1 + α); expose so that the operator shows it at that value too
    this.$l.key = pb.sub(
      1.03,
      pb.div(2, pb.add(2, pb.mul(pb.log2(pb.add(pb.exp2(this.logLumClamped), 1)), Math.LOG10E / Math.LOG2E)))
    );
    this.$l.display = pb.div(this.key, pb.add(this.key, 1));
    // α runs from 0.03 to 0.76 over the EV100 range, the display value from 0.029 to 0.43
    this.$l.g = pb.clamp(
      pb.mul(
        pb.sub(pb.log2(this.display), TONEMAP_GREY_INVERSE_LOG2_MIN),
        (TONEMAP_GREY_INVERSE_SAMPLES - 1) / (TONEMAP_GREY_INVERSE_LOG2_MAX - TONEMAP_GREY_INVERSE_LOG2_MIN)
      ),
      0,
      TONEMAP_GREY_INVERSE_SAMPLES - 1
    );
    this.$l.g0 = pb.int(pb.floor(this.g));
    this.$l.g1 = pb.min(pb.add(this.g0, pb.int(1)), pb.int(TONEMAP_GREY_INVERSE_SAMPLES - 1));
    this.$l.exposedLog2 = pb.mix(
      this.greyInverseSample(this.g0),
      this.greyInverseSample(this.g1),
      pb.sub(this.g, pb.float(this.g0))
    );
    this.targetEV = pb.sub(this.exposedLog2, this.logLumClamped);
  });
  // The compensation curve, all zero where it does not apply, is looked up with the view's
  // own EV100, not the clamped one
  this.$l.u = pb.clamp(
    pb.mul(pb.sub(pb.sub(this.logLum, this.params3.z), this.params3.x), this.params3.y),
    0,
    CURVE_SAMPLES - 1
  );
  this.$l.i0 = pb.int(pb.floor(this.u));
  this.$l.i1 = pb.min(pb.add(this.i0, pb.int(1)), pb.int(CURVE_SAMPLES - 1));
  this.$l.f = pb.sub(this.u, pb.float(this.i0));
  this.targetEV = pb.add(this.targetEV, pb.mix(this.curveSample(this.i0), this.curveSample(this.i1), this.f));
  this.targetEV = pb.add(this.targetEV, this.params.z);
  this.$l.previous = pb.textureLoad(this.historyTex, pb.ivec2(0, 0), 0).x;
  // A lower target exposure means the scene got brighter
  this.$l.rate = pb.float(0);
  this.$if(pb.lessThan(this.targetEV, this.previous), function () {
    this.rate = this.params2.x;
  }).$else(function () {
    this.rate = this.params2.y;
  });
  this.$l.adapted = pb.add(this.previous, pb.mul(pb.sub(this.targetEV, this.previous), this.rate));
  this.$if(pb.notEqual(this.params2.z, 0), function () {
    this.adapted = this.targetEV;
  });
  // Alpha: log2 of the exposed average the target aims at, the mid level of local exposure
  return pb.vec4(this.adapted, this.targetEV, this.logLum, pb.add(this.targetEV, this.logLumClamped));
}

/**
 * How auto exposure decides how bright a view looks, before the exposure compensation curve
 * (see {@link Tonemap.autoExposureCurve}) darkens or brightens it further for its brightness.
 *
 * - `'perceptual'`: as eyes see it, after Krawczyk et al. 2005, "Perceptual Effects in Real-time
 *   Tone Mapping": the darker the view in absolute terms, the darker it stays, and a sunny day
 *   looks brighter than an office. Needs physical lighting; in legacy lighting, whose units are
 *   not luminance, every view is brought to middle grey instead, without the curve.
 * - `'curve'`: every view is brought to middle grey, then offset by the curve; without a curve
 *   every view looks equally bright.
 *
 * @public
 */
export type AutoExposureMode = 'perceptual' | 'curve';

/** Which colour adjustment a tone mapping program carries out @internal */
const enum TonemapVariant {
  Plain = 0,
  ColorAdjust = 1,
  ColorAdjustSharpen = 2
}

/**
 * The tonemap post effect
 * @public
 */
export class Tonemap extends AbstractPostEffect {
  /**
   * Creates the default exposure compensation curve: views from EV100 8 up (bright interiors to
   * daylight) as the mode picks them, dimmer ones progressively darker, 2 stops at deep dusk
   * (EV100 -5) and 5 at a starlit night (EV100 -10), linear between.
   * @returns A new curve, for the caller to own and edit
   */
  static createDefaultAutoExposureCurve(): Interpolator {
    return new Interpolator(
      'linear',
      'number',
      new Float32Array(DEFAULT_CURVE_POINTS.map((p) => p[0])),
      new Float32Array(DEFAULT_CURVE_POINTS.map((p) => p[1]))
    );
  }
  /** Tone mapping programs and their bind groups, by {@link TonemapVariant} */
  private static readonly _programsTonemap: Map<
    TonemapVariant,
    { program: GPUProgram; bindGroup: BindGroup }
  > = new Map();
  private static _programMeter: Nullable<GPUProgram> = null;
  private static _bindgroupMeter: Nullable<BindGroup> = null;
  private static _programHistogram: Nullable<GPUProgram> = null;
  private static _bindgroupHistogram: Nullable<BindGroup> = null;
  private static _programReduce: Nullable<GPUProgram> = null;
  private static _bindgroupReduce: Nullable<BindGroup> = null;
  private static _programAdapt: Nullable<GPUProgram> = null;
  private static _bindgroupAdapt: Nullable<BindGroup> = null;
  private static _programAdaptCompute: Nullable<GPUProgram> = null;
  private static _bindgroupAdaptCompute: Nullable<BindGroup> = null;
  private _exposure: number;
  private _dither: boolean;
  private _operator: ToneMapOperator;
  private _whiteBalanceTemperature: number;
  private _whiteBalanceTint: number;
  /** The tone mapping curve, baked for _lutOperator */
  private _lut: Nullable<Texture3D>;
  private _lutOperator: Nullable<ToneMapOperator>;
  /** Inverse grey response of the operator, for the perceptual auto exposure */
  private _greyInverse: Float32Array<ArrayBuffer>;
  private _greyInverseOperator: Nullable<ToneMapOperator>;
  /** Rows of the white balance matrix, null while it needs computing */
  private _whiteBalanceRows: Nullable<[Vector4, Vector4, Vector4]>;
  private _autoExposure: boolean;
  private _autoExposureMode: AutoExposureMode;
  private _autoExposureMinEV100: number;
  private _autoExposureMaxEV100: number;
  private _autoExposureBias: number;
  private _autoExposureLowPercent: number;
  private _autoExposureHighPercent: number;
  private _autoExposureCurve: Nullable<Interpolator>;
  private _autoExposureSpeedUp: number;
  private _autoExposureSpeedDown: number;
  private _localExposureHighlightContrast: number;
  private _localExposureShadowContrast: number;
  private _localExposureDetailStrength: number;
  private _localExposureBlurredLuminanceBlend: number;
  private _localExposureBlurredLuminanceKernelSizePercent: number;
  private _localExposureMiddleGreyBias: number;
  private _localExposureHighlightThreshold: number;
  private _localExposureShadowThreshold: number;
  private _localExposureHighlightThresholdStrength: number;
  private _localExposureShadowThresholdStrength: number;
  private _localExposureResolution: LocalExposureResolution;
  private readonly _localExposureBuilder: LocalExposureBuilder;
  /** Local exposure inputs of this frame, between their pass and the tonemap pass */
  private _localExposureGrid: Nullable<Texture2D>;
  private _localExposureBlurred: Nullable<Texture2D>;
  private _localExposureLayout: Nullable<LocalExposureLayout>;
  /** log2 of what the input is multiplied by before the tone mapping curve without auto exposure */
  private _manualExposureLog2: number;
  private readonly _localExposureParams: Vector4;
  private readonly _localExposureParams2: Vector4;
  private readonly _localExposureParams3: Vector4;
  private readonly _localExposureParams4: Vector4;
  private readonly _localExposureParams5: Vector4;
  /** Adapted exposure of the last frame, carried over to the next */
  private _adaptHistory: Nullable<Texture2D>;
  /**
   * With compute shaders, what the adaptation writes before it becomes the history, swapped with
   * it every update
   */
  private _adaptSpare: Nullable<Texture2D>;
  /** Adapted exposure of this frame, between the auto exposure pass and the tonemap pass */
  private _adaptCurrent: Nullable<Texture2D>;
  /** log2 of the pre-exposure of this frame's input, taken off the adapted exposure when tone mapping */
  private _inputPreExposureLog2: number;
  private _adaptReset: boolean;
  private _adaptFrame: number;
  /** Lighting mode the adapted exposure is in, which a change of starts the adaptation over */
  private _adaptLightingMode: Nullable<string>;
  /** log2 of the adapted exposure last read back, null until one arrives after a reset */
  private _adaptedLog2: Nullable<number>;
  /** Settle at once on the next frame: the first read back exposure has just arrived */
  private _snapAfterReadback: boolean;
  private _readbackPending: boolean;
  /** Bumped on a reset, so a readback requested before it is dropped */
  private _readbackGeneration: number;
  private readonly _readbackBuffer: Uint16Array<ArrayBuffer>;
  private readonly _meterParams: Vector4;
  private readonly _histogramParams: Vector4;
  private readonly _histogramParams2: Vector4;
  private readonly _adaptParams: Vector4;
  private readonly _adaptParams2: Vector4;
  private readonly _adaptParams3: Vector4;
  private readonly _adaptParams4: Vector4;
  private readonly _curveLUT: Float32Array<ArrayBuffer>;
  private _colorAdjust: Nullable<ColorAdjust>;
  private readonly _colorAdjustParams: Vector4;
  private readonly _sharpenParams: Vector4;
  /** Measures the input for Camera.meterExposureAsync */
  private readonly _exposureMeter: ExposureMeter;
  /** The measurement to take of the next frame */
  private _meterRequest: Nullable<ExposureMeterRequest>;
  /**
   * Creates an instance of tonemap post effect
   */
  constructor() {
    super();
    // End layer: the display chain runs after the TAA resolve (see Camera.setupPostEffects).
    this._layer = PostEffectLayer.end;
    this._exposure = 1;
    this._dither = true;
    this._operator = 'aces';
    this._whiteBalanceTemperature = WHITE_BALANCE_NEUTRAL_TEMPERATURE;
    this._whiteBalanceTint = 0;
    this._lut = null;
    this._lutOperator = null;
    this._greyInverse = new Float32Array(TONEMAP_GREY_INVERSE_SAMPLES);
    this._greyInverseOperator = null;
    this._whiteBalanceRows = null;
    this._autoExposure = false;
    this._autoExposureMode = 'perceptual';
    this._autoExposureMinEV100 = -10;
    this._autoExposureMaxEV100 = 20;
    this._autoExposureBias = 0;
    this._autoExposureLowPercent = 10;
    this._autoExposureHighPercent = 90;
    this._autoExposureCurve = Tonemap.createDefaultAutoExposureCurve();
    this._autoExposureSpeedUp = 3;
    this._autoExposureSpeedDown = 1;
    this._localExposureHighlightContrast = 0.8;
    this._localExposureShadowContrast = 0.8;
    this._localExposureDetailStrength = 1;
    this._localExposureBlurredLuminanceBlend = 0.6;
    this._localExposureBlurredLuminanceKernelSizePercent = 50;
    this._localExposureMiddleGreyBias = 0;
    this._localExposureHighlightThreshold = 0;
    this._localExposureShadowThreshold = 0;
    this._localExposureHighlightThresholdStrength = 1;
    this._localExposureShadowThresholdStrength = 1;
    this._localExposureResolution = 'quarter';
    this._localExposureBuilder = new LocalExposureBuilder();
    this._localExposureGrid = null;
    this._localExposureBlurred = null;
    this._localExposureLayout = null;
    this._manualExposureLog2 = 0;
    this._localExposureParams = new Vector4();
    this._localExposureParams2 = new Vector4();
    this._localExposureParams3 = new Vector4();
    this._localExposureParams4 = new Vector4();
    this._localExposureParams5 = new Vector4();
    this._adaptHistory = null;
    this._adaptSpare = null;
    this._adaptCurrent = null;
    this._inputPreExposureLog2 = 0;
    this._adaptReset = true;
    this._adaptFrame = -1;
    this._adaptLightingMode = null;
    this._adaptedLog2 = null;
    this._snapAfterReadback = false;
    this._readbackPending = false;
    this._readbackGeneration = 0;
    this._readbackBuffer = new Uint16Array(4);
    this._meterParams = new Vector4();
    this._histogramParams = new Vector4();
    this._histogramParams2 = new Vector4();
    this._adaptParams = new Vector4();
    this._adaptParams2 = new Vector4();
    this._adaptParams3 = new Vector4();
    this._adaptParams4 = new Vector4();
    this._curveLUT = new Float32Array(CURVE_SAMPLES);
    this._colorAdjust = null;
    this._colorAdjustParams = new Vector4();
    this._sharpenParams = new Vector4();
    this._exposureMeter = new ExposureMeter();
    this._meterRequest = null;
  }
  /**
   * The colour adjustment directly after this effect in the chain, which this pass carries out
   * while both are enabled, saving the adjustment its own full screen pass.
   *
   * @remarks
   * Saturation, contrast and hue come out as they would in a pass of their own. The sharpening
   * works on the HDR colour before the curve instead, and leaves alone edges against content much
   * brighter than display white, which it would otherwise ring around.
   * @internal
   */
  get colorAdjust() {
    return this._colorAdjust;
  }
  set colorAdjust(val: Nullable<ColorAdjust>) {
    if (this._colorAdjust) {
      this._colorAdjust.mergedInto = null;
    }
    this._colorAdjust = val;
    if (val) {
      val.mergedInto = this;
    }
  }
  /**
   * Whether the exposure follows the brightness of the scene, like an eye or a camera adapting.
   *
   * @remarks
   * The scene is metered every frame into a centre-weighted histogram of the log of its luminance,
   * whose mean between {@link Tonemap.autoExposureLowPercent} and
   * {@link Tonemap.autoExposureHighPercent} is the view's average, and the exposure moves towards
   * the one {@link Tonemap.autoExposureMode} picks for it at {@link Tonemap.autoExposureSpeedUp} or
   * {@link Tonemap.autoExposureSpeedDown}. The average is clamped to
   * {@link Tonemap.autoExposureMinEV100}..{@link Tonemap.autoExposureMaxEV100} first, and the
   * result offset by {@link Tonemap.autoExposureCurve} and {@link Tonemap.autoExposureBias}.
   * {@link Tonemap.exposure} no longer applies. The adaptation stays on the GPU; its result is read back a few frames late only for
   * the camera to pre-expose the lighting with it.
   */
  get autoExposure() {
    return this._autoExposure;
  }
  set autoExposure(val: boolean) {
    val = !!val;
    if (val !== this._autoExposure) {
      this._autoExposure = val;
      this.resetAutoExposure();
    }
  }
  /** How auto exposure decides how bright a view looks, see {@link AutoExposureMode}. */
  get autoExposureMode(): AutoExposureMode {
    return this._autoExposureMode;
  }
  set autoExposureMode(val: AutoExposureMode) {
    this._autoExposureMode = val === 'curve' ? 'curve' : 'perceptual';
  }
  /**
   * EV100 of the darkest average luminance auto exposure adapts to: a darker view is exposed as
   * one this bright and shows darker. Default -10
   */
  get autoExposureMinEV100() {
    return this._autoExposureMinEV100;
  }
  set autoExposureMinEV100(val: number) {
    this._autoExposureMinEV100 = val;
  }
  /**
   * EV100 of the brightest average luminance auto exposure adapts to: a brighter view is exposed
   * as one this bright and shows brighter. Default 20
   */
  get autoExposureMaxEV100() {
    return this._autoExposureMaxEV100;
  }
  set autoExposureMaxEV100(val: number) {
    this._autoExposureMaxEV100 = val;
  }
  /**
   * Stops added to the exposure auto exposure settles on: positive brightens, negative darkens.
   * Default 0
   */
  get autoExposureBias() {
    return this._autoExposureBias;
  }
  set autoExposureBias(val: number) {
    this._autoExposureBias = val;
  }
  /**
   * Percentile of the metered histogram below which the darkest part of the view is left out of
   * its average, so that dark corners and shadows do not brighten the exposure. 0 to 100,
   * Default 10
   */
  get autoExposureLowPercent() {
    return this._autoExposureLowPercent;
  }
  set autoExposureLowPercent(val: number) {
    this._autoExposureLowPercent = Math.min(Math.max(Number(val) || 0, 0), 100);
  }
  /**
   * Percentile of the metered histogram above which the brightest part of the view is left out of
   * its average, so that lights, the sun and patches of sky do not darken the exposure. 0 to 100,
   * Default 90
   */
  get autoExposureHighPercent() {
    return this._autoExposureHighPercent;
  }
  set autoExposureHighPercent(val: number) {
    this._autoExposureHighPercent = Math.min(Math.max(Number(val) || 0, 0), 100);
  }
  /**
   * Exposure compensation curve: stops added, in both {@link Tonemap.autoExposureMode}s, for the
   * EV100 of the view's average luminance, evaluated between EV100 -10 and 20. Not applied when
   * the perceptual mode falls back to middle grey in legacy lighting. Null adds none. Defaults to
   * {@link Tonemap.createDefaultAutoExposureCurve}
   */
  get autoExposureCurve(): Nullable<Interpolator> {
    return this._autoExposureCurve;
  }
  set autoExposureCurve(val: Nullable<Interpolator>) {
    this._autoExposureCurve = val ?? null;
  }
  /**
   * How fast auto exposure adapts when the scene gets brighter, as the rate of an exponential
   * approach per second: 3 covers 95% of the change in a second. Default 3
   */
  get autoExposureSpeedUp() {
    return this._autoExposureSpeedUp;
  }
  set autoExposureSpeedUp(val: number) {
    this._autoExposureSpeedUp = Math.max(0, val);
  }
  /**
   * How fast auto exposure adapts when the scene gets darker, as the rate of an exponential
   * approach per second: 1 covers 63% of the change in a second. Default 1
   */
  get autoExposureSpeedDown() {
    return this._autoExposureSpeedDown;
  }
  set autoExposureSpeedDown(val: number) {
    this._autoExposureSpeedDown = Math.max(0, val);
  }
  /**
   * Local exposure, highlights: how much of the brightness of large regions brighter than the
   * exposure's mid level stays, 1 keeping all of it and 0 bringing them down to the mid level;
   * detail within a region is kept (see {@link Tonemap.localExposureDetailStrength}).
   *
   * @remarks
   * Local exposure splits each pixel's log luminance into a base, the mean of its neighbourhood
   * over a bilateral grid (Chen, Paris & Durand 2007; cells of 128x128 or 256x256 pixels, see
   * {@link Tonemap.localExposureResolution}, and 32 luminance bins, so that an edge between bright
   * and dark regions stays sharp) blended with a wide blur (see
   * {@link Tonemap.localExposureBlurredLuminanceBlend}), and the detail on top of it. The base is
   * scaled towards the mid level the exposure aims the view's average at, the detail added back.
   * It runs whenever a contrast or the detail strength is not 1. Default 0.8
   */
  get localExposureHighlightContrast() {
    return this._localExposureHighlightContrast;
  }
  set localExposureHighlightContrast(val: number) {
    this._localExposureHighlightContrast = Math.max(0, val);
  }
  /**
   * Local exposure, shadows: how much of the darkness of large regions darker than the mid level
   * stays, 1 keeping all of it and 0 lifting them to the mid level. Default 0.8
   */
  get localExposureShadowContrast() {
    return this._localExposureShadowContrast;
  }
  set localExposureShadowContrast(val: number) {
    this._localExposureShadowContrast = Math.max(0, val);
  }
  /** Local exposure: scale of the detail on top of the base, 1 keeping it as it is. Default 1 */
  get localExposureDetailStrength() {
    return this._localExposureDetailStrength;
  }
  set localExposureDetailStrength(val: number) {
    this._localExposureDetailStrength = Math.max(0, val);
  }
  /**
   * Local exposure: share of the wide blur in the base, against the bilateral grid; more blur
   * gives softer transitions between regions but halos at their edges. Default 0.6
   */
  get localExposureBlurredLuminanceBlend() {
    return this._localExposureBlurredLuminanceBlend;
  }
  set localExposureBlurredLuminanceBlend(val: number) {
    this._localExposureBlurredLuminanceBlend = Math.min(Math.max(val, 0), 1);
  }
  /** Local exposure: diameter of the wide blur, in percent of the view's width. Default 50 */
  get localExposureBlurredLuminanceKernelSizePercent() {
    return this._localExposureBlurredLuminanceKernelSizePercent;
  }
  set localExposureBlurredLuminanceKernelSizePercent(val: number) {
    this._localExposureBlurredLuminanceKernelSizePercent = Math.min(Math.max(val, 0), 100);
  }
  /** Local exposure: stops added to the mid level the base is scaled towards. Default 0 */
  get localExposureMiddleGreyBias() {
    return this._localExposureMiddleGreyBias;
  }
  set localExposureMiddleGreyBias(val: number) {
    this._localExposureMiddleGreyBias = val;
  }
  /**
   * Local exposure: stops above the mid level within which highlights are left unscaled.
   * Default 0
   */
  get localExposureHighlightThreshold() {
    return this._localExposureHighlightThreshold;
  }
  set localExposureHighlightThreshold(val: number) {
    this._localExposureHighlightThreshold = Math.max(0, val);
  }
  /** Local exposure: stops below the mid level within which shadows are left unscaled. Default 0 */
  get localExposureShadowThreshold() {
    return this._localExposureShadowThreshold;
  }
  set localExposureShadowThreshold(val: number) {
    this._localExposureShadowThreshold = Math.max(0, val);
  }
  /**
   * Local exposure: how hard the highlight threshold cuts in, 1 at once at the threshold, lower
   * values over 1 / (1 - strength) stops past it. Default 1
   */
  get localExposureHighlightThresholdStrength() {
    return this._localExposureHighlightThresholdStrength;
  }
  set localExposureHighlightThresholdStrength(val: number) {
    this._localExposureHighlightThresholdStrength = Math.min(Math.max(val, 0), 1);
  }
  /** Local exposure: as the highlight threshold strength, for the shadows. Default 1 */
  get localExposureShadowThresholdStrength() {
    return this._localExposureShadowThresholdStrength;
  }
  set localExposureShadowThresholdStrength(val: number) {
    this._localExposureShadowThresholdStrength = Math.min(Math.max(val, 0), 1);
  }
  /**
   * Local exposure: resolution the scene is read at, see {@link LocalExposureResolution}. A
   * quarter reads a quarter as much; its grid cells cover 256x256 pixels instead of 128x128, so
   * the regions it tells apart are coarser. Default 'quarter'
   */
  get localExposureResolution(): LocalExposureResolution {
    return this._localExposureResolution;
  }
  set localExposureResolution(val: LocalExposureResolution) {
    this._localExposureResolution = val === 'half' ? 'half' : 'quarter';
  }
  /** Whether local exposure changes the image: a contrast or the detail strength away from 1 */
  private _localExposureActive() {
    return (
      Math.abs(this._localExposureHighlightContrast - 1) > 1e-4 ||
      Math.abs(this._localExposureShadowContrast - 1) > 1e-4 ||
      Math.abs(this._localExposureDetailStrength - 1) > 1e-4
    );
  }
  /**
   * Makes auto exposure settle on the next frame's scene at once instead of adapting to it, for a
   * cut to a different view.
   */
  resetAutoExposure() {
    this._adaptReset = true;
    this._adaptedLog2 = null;
    this._snapAfterReadback = false;
    this._readbackGeneration++;
  }
  /**
   * The exposure auto exposure has adapted to, as last read back from the GPU: what the scene's
   * luminance is multiplied by before the tone mapping curve. Null without auto exposure, outside
   * physical lighting, and until the first readback after a reset.
   * @internal
   */
  get adaptedExposure(): Nullable<number> {
    return this._adaptedLog2 === null ? null : Math.pow(2, this._adaptedLog2);
  }
  /**
   * Measures the input of the next frame this effect tone maps, see {@link Camera.meterExposureAsync}.
   * A request made while one is pending replaces it, which then resolves to null.
   * @internal
   */
  requestExposureMeter(request: ExposureMeterRequest) {
    this._meterRequest?.resolve(null);
    this._meterRequest = request;
  }
  /**
   * Whether to dither the result before it is quantized to an 8-bit target.
   *
   * @remarks
   * Costs a handful of ALU operations and removes the banding that shallow gradients -- bloom
   * halos, smooth skies, fog -- otherwise show once rounded to 8 bits. The added noise is +-1 code
   * value, below the visible threshold on any ordinary display. Only applied when this pass writes
   * the final 8-bit target; a half-float intermediate is left untouched.
   *
   * Turn it off when capturing frames for pixel comparison, where reproducible output matters more
   * than smooth gradients.
   */
  get dither() {
    return this._dither;
  }
  set dither(val) {
    this._dither = !!val;
  }
  /**
   * Curve that maps the exposed scene to the display, see {@link ToneMapOperator}. `aces` by
   * default.
   *
   * @remarks
   * Each curve is baked into a 32³ lookup table when chosen, so they cost the same per pixel.
   * Auto exposure in perceptual mode aims through the chosen curve, so a view keeps about the same
   * brightness across them.
   */
  get operator(): ToneMapOperator {
    return this._operator;
  }
  set operator(val: ToneMapOperator) {
    this._operator = val === 'agx' || val === 'neutral' ? val : 'aces';
  }
  /**
   * Colour temperature, in kelvin, of the light that is to show white. 6500 by default, which
   * leaves the image as it is.
   *
   * @remarks
   * Like the white balance of a camera: a room lit by 3200 K lamps looks neutral at 3200 rather
   * than orange. Lower values cool the image, higher ones warm it. Applied to the exposed scene
   * before {@link Tonemap.operator}, at the cost of a 3x3 matrix per pixel, so it can be animated.
   * Clamped to 1000..15000.
   */
  get whiteBalanceTemperature() {
    return this._whiteBalanceTemperature;
  }
  set whiteBalanceTemperature(val: number) {
    val = Math.min(Math.max(Number(val) || WHITE_BALANCE_NEUTRAL_TEMPERATURE, 1000), 15000);
    if (val !== this._whiteBalanceTemperature) {
      this._whiteBalanceTemperature = val;
      this._whiteBalanceRows = null;
    }
  }
  /**
   * Green to magenta shift of the white balance, -1..1, 0 by default.
   *
   * @remarks
   * Compensates light that is greener (positive) or more magenta (negative) than daylight or a
   * lamp of the {@link Tonemap.whiteBalanceTemperature}: positive values add magenta to the image.
   */
  get whiteBalanceTint() {
    return this._whiteBalanceTint;
  }
  set whiteBalanceTint(val: number) {
    val = Math.min(Math.max(Number(val) || 0, -1), 1);
    if (val !== this._whiteBalanceTint) {
      this._whiteBalanceTint = val;
      this._whiteBalanceRows = null;
    }
  }
  /**
   * Exposure multiplier applied before {@link Tonemap.operator}.
   *
   * @remarks
   * Physical lighting pre-exposes every light quantity on the CPU, so this stays at 1 there and
   * only legacy uses it as a brightness control. Not applied while auto exposure runs.
   */
  get exposure() {
    return this._exposure;
  }
  set exposure(val) {
    this._exposure = val;
  }
  /** {@inheritDoc AbstractPostEffect.requireLinearDepthTexture} */
  requireLinearDepthTexture() {
    return false;
  }
  /** {@inheritDoc AbstractPostEffect.requireDepthAttachment} */
  requireDepthAttachment() {
    return false;
  }
  /** {@inheritDoc AbstractPostEffect.setup} */
  setup(s: PostEffectSetupContext): RGHandle {
    // Metering and local exposure render to half float targets; without them both stay off
    const halfFloat = s.ctx.device.getDeviceCaps().textureCaps.supportHalfFloatColorBuffer;
    const lightingMode = s.ctx.scene.lightingMode;
    const physical = lightingMode === 'physical';
    // What the input is already multiplied by: the camera's pre-exposure in physical lighting
    const preExposure = physical ? s.ctx.camera.preExposure : 1;
    this._inputPreExposureLog2 = Math.log2(preExposure);
    // Without auto exposure the scene reaches the tone mapping curve multiplied by this
    this._manualExposureLog2 = Math.log2(Math.max(preExposure * this._exposure, 1e-30));
    const meterRequest = this._meterRequest;
    if (meterRequest) {
      this._meterRequest = null;
      this._addExposureMeterPass(s, meterRequest, preExposure, physical, halfFloat);
    }
    const dependencies = [...s.dependencies];
    this._localExposureGrid = null;
    this._localExposureBlurred = null;
    this._localExposureLayout = null;
    // The local exposure's grid is the auto exposure's histogram too
    let localExposureHandles: Nullable<RGHandle[]> = null;
    if (halfFloat && this._localExposureActive()) {
      const layout = getLocalExposureLayout(s.width, s.height, this._localExposureResolution);
      this._localExposureLayout = layout;
      const handles = s.graph.addPass('Tonemap:LocalExposure', (builder) => {
        builder.read(s.input);
        for (const dep of s.dependencies) {
          builder.read(dep);
        }
        const grid = builder.createTexture({
          format: 'rgba16f',
          sizeMode: 'absolute',
          width: getLocalExposureGridWidth(layout),
          height: layout.cellsY,
          label: 'Tonemap:localExposureGrid'
        });
        const blurred = builder.createTexture({
          format: 'rgba16f',
          sizeMode: 'absolute',
          width: layout.blurWidth,
          height: layout.blurHeight,
          label: 'Tonemap:localExposureBlurred'
        });
        builder.setExecute((rg) => {
          const device = s.ctx.device;
          const gridTexture = rg.getTexture<Texture2D>(grid);
          const blurredTexture = rg.getTexture<Texture2D>(blurred);
          device.pushDeviceStates();
          try {
            this._localExposureBuilder.build(
              device,
              () => this.drawFullscreenQuad(),
              rg.getTexture<Texture2D>(s.input),
              gridTexture,
              blurredTexture,
              layout,
              1 / preExposure,
              this._localExposureBlurredLuminanceKernelSizePercent
            );
          } finally {
            device.popDeviceStates();
          }
          this._localExposureGrid = gridTexture;
          this._localExposureBlurred = blurredTexture;
        });
        return [grid, blurred];
      });
      dependencies.push(...handles);
      localExposureHandles = handles;
    }
    if (!this._autoExposure || !halfFloat) {
      this._adaptCurrent = null;
      if (this._adaptedLog2 !== null) {
        this.resetAutoExposure();
      }
      return this._setupFromApply({ ...s, dependencies });
    }
    if (lightingMode !== this._adaptLightingMode) {
      // The adapted exposure is in the units of the lighting it metered
      this._adaptLightingMode = lightingMode;
      this.resetAutoExposure();
    }
    // Meter the scene and adapt in a pass of its own; the tonemap pass reads its 1x1 result
    const gridHandle = localExposureHandles ? localExposureHandles[0] : null;
    const gridLayout = this._localExposureLayout;
    const exposure = s.graph.addPass('Tonemap:AutoExposure', (builder) => {
      builder.read(s.input);
      for (const dep of s.dependencies) {
        builder.read(dep);
      }
      if (gridHandle) {
        builder.read(gridHandle);
      }
      const out = builder.createTexture({
        format: 'rgba16f',
        sizeMode: 'absolute',
        width: 1,
        height: 1,
        label: 'Tonemap:exposure'
      });
      builder.setExecute((rg) => {
        const device = s.ctx.device;
        device.pushDeviceStates();
        try {
          this._adaptCurrent = this._updateExposure(
            device,
            rg.getTexture<Texture2D>(s.input),
            rg.getTexture<Texture2D>(out),
            preExposure,
            physical,
            gridHandle && gridLayout
              ? { texture: rg.getTexture<Texture2D>(gridHandle), layout: gridLayout }
              : null
          );
        } finally {
          device.popDeviceStates();
        }
      });
      return out;
    });
    dependencies.push(exposure);
    return this._setupFromApply({ ...s, dependencies });
  }
  /**
   * Adds the pass measuring this frame's input for a request of Camera.meterExposureAsync
   * @internal
   */
  private _addExposureMeterPass(
    s: PostEffectSetupContext,
    request: ExposureMeterRequest,
    preExposure: number,
    physical: boolean,
    halfFloat: boolean
  ) {
    if (!halfFloat) {
      request.resolve(null);
      return;
    }
    const spotUV = Tonemap._spotUV(s.ctx.camera, request.options);
    const info = {
      exposureLog2: this._autoExposure ? this._adaptedLog2 : this._manualExposureLog2,
      physical,
      autoExposure: this._autoExposure,
      localExposure: this._localExposureActive(),
      operator: this._operator
    };
    s.graph.addPass('Tonemap:ExposureMeter', (builder) => {
      builder.read(s.input);
      for (const dep of s.dependencies) {
        builder.read(dep);
      }
      // Its only result is the readback
      builder.sideEffect();
      builder.setExecute((rg) => {
        this._exposureMeter.measure(
          s.ctx.device,
          () => this.drawFullscreenQuad(),
          rg.getTexture<Texture2D>(s.input),
          1 / preExposure,
          spotUV,
          info,
          request.resolve
        );
      });
    });
  }
  /**
   * Texture coordinates in the view of the spot of a measurement: the input is addressed the way
   * clip space is, (0, 0) at its bottom left. Null without a spot, or behind the camera or off the
   * view
   * @internal
   */
  private static _spotUV(camera: Camera, options: ExposureMeterOptions): Nullable<[number, number]> {
    const spot = options.spot;
    if (!spot) {
      return null;
    }
    const m = camera.viewProjectionMatrix;
    const x = m[0] * spot.x + m[4] * spot.y + m[8] * spot.z + m[12];
    const y = m[1] * spot.x + m[5] * spot.y + m[9] * spot.z + m[13];
    const w = m[3] * spot.x + m[7] * spot.y + m[11] * spot.z + m[15];
    if (!(w > 0)) {
      return null;
    }
    const u = (x / w) * 0.5 + 0.5;
    const v = (y / w) * 0.5 + 0.5;
    return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? [u, v] : null;
  }
  /** {@inheritDoc AbstractPostEffect.apply} */
  apply(ctx: DrawContext, inputColorTexture: Texture2D, sceneDepthTexture: Texture2D, srgbOutput: boolean) {
    const device = ctx.device;
    // The colour adjustment carried out here, only its own code compiled in
    const colorAdjust = this._colorAdjust?.enabled ? this._colorAdjust : null;
    const sharpen = Math.max(colorAdjust?.sharpen ?? 0, 0);
    const variant = !colorAdjust
      ? TonemapVariant.Plain
      : sharpen > 0
        ? TonemapVariant.ColorAdjustSharpen
        : TonemapVariant.ColorAdjust;
    const { program, bindGroup } = this._prepare(device, variant);
    this._tonemap(device, inputColorTexture, srgbOutput, program, bindGroup, colorAdjust, sharpen);
    this._adaptCurrent = null;
    this._localExposureGrid = null;
    this._localExposureBlurred = null;
  }
  /** @internal */
  protected onDispose() {
    super.onDispose();
    this._meterRequest?.resolve(null);
    this._meterRequest = null;
    this._adaptHistory?.dispose();
    this._adaptHistory = null;
    this._adaptSpare?.dispose();
    this._adaptSpare = null;
    this._localExposureBuilder.dispose();
    this._lut?.dispose();
    this._lut = null;
    this._lutOperator = null;
    this._adaptCurrent = null;
    this._localExposureGrid = null;
    this._localExposureBlurred = null;
    this.resetAutoExposure();
  }
  /** @internal */
  private _tonemap(
    device: AbstractDevice,
    inputColorTexture: Texture2D,
    sRGBOutput: boolean,
    program: GPUProgram,
    bg: BindGroup,
    colorAdjust: Nullable<ColorAdjust>,
    sharpen: number
  ) {
    // Without auto exposure the adjustment texture is not read; any texture keeps the binding valid
    const adapt = this._adaptCurrent;
    bg.setValue('srgbOut', sRGBOutput ? 1 : 0);
    // Only dither when this pass feeds an 8-bit target. Writing into a half-float intermediate
    // (an effect still follows) has ~11 bits of mantissa to spare, so noise there is pure loss.
    bg.setValue('dither', this._dither && sRGBOutput ? 1 : 0);
    // Auto exposure replaces the authored exposure
    bg.setValue('exposure', adapt ? 1 : this._exposure);
    bg.setTexture('lut', this._getLUT(device), fetchSampler('clamp_nearest_nomip'));
    if (!this._whiteBalanceRows) {
      // Column-major to rows
      const m = whiteBalanceMatrix(this._whiteBalanceTemperature, this._whiteBalanceTint);
      this._whiteBalanceRows = [
        new Vector4(m[0], m[3], m[6], 0),
        new Vector4(m[1], m[4], m[7], 0),
        new Vector4(m[2], m[5], m[8], 0)
      ];
    }
    bg.setValue('wbRow0', this._whiteBalanceRows[0]);
    bg.setValue('wbRow1', this._whiteBalanceRows[1]);
    bg.setValue('wbRow2', this._whiteBalanceRows[2]);
    bg.setValue('flip', this.needFlip(device) ? 1 : 0);
    bg.setTexture('tex', inputColorTexture, fetchSampler('clamp_nearest_nomip'));
    bg.setValue('autoExposure', adapt ? 1 : 0);
    bg.setValue('adaptOffset', adapt ? -this._inputPreExposureLog2 : 0);
    bg.setTexture('adaptTex', adapt ?? inputColorTexture, fetchSampler('clamp_nearest_nomip'));
    // Local exposure; without it the textures are not read
    const grid = this._localExposureGrid;
    const blurred = this._localExposureBlurred;
    const layout = this._localExposureLayout;
    const localExposure = !!grid && !!blurred && !!layout;
    if (localExposure) {
      // A threshold strength of 1 cuts in at once: an unreachable end of the smoothstep
      const width = (strength: number) => (strength >= 1 ? 1e6 : 1 / (1 - strength));
      this._localExposureParams.setXYZW(
        this._localExposureHighlightContrast,
        this._localExposureShadowContrast,
        this._localExposureDetailStrength,
        this._localExposureBlurredLuminanceBlend
      );
      this._localExposureParams2.setXYZW(
        this._localExposureHighlightThreshold,
        this._localExposureShadowThreshold,
        width(this._localExposureHighlightThresholdStrength),
        width(this._localExposureShadowThresholdStrength)
      );
      this._localExposureParams3.setXYZW(layout.cellsX, layout.cellsY, layout.uvScaleX, layout.uvScaleY);
      this._localExposureParams5.setXYZW(layout.blurUvScaleX, layout.blurUvScaleY, 0, 0);
    }
    this._localExposureParams4.setXYZW(
      localExposure ? 1 : 0,
      this._localExposureMiddleGreyBias,
      this._manualExposureLog2,
      -this._inputPreExposureLog2
    );
    bg.setValue('leParams', this._localExposureParams);
    bg.setValue('leParams2', this._localExposureParams2);
    bg.setValue('leParams3', this._localExposureParams3);
    bg.setValue('leParams4', this._localExposureParams4);
    bg.setValue('leParams5', this._localExposureParams5);
    if (colorAdjust) {
      this._colorAdjustParams.setXYZW(
        colorAdjust.saturation,
        colorAdjust.contrast,
        (colorAdjust.hue * Math.PI) / 180,
        0
      );
      bg.setValue('caParams', this._colorAdjustParams);
    }
    if (sharpen > 0) {
      this._sharpenParams.setXYZW(sharpen, 1 / inputColorTexture.width, 1 / inputColorTexture.height, 0);
      bg.setValue('sharpenParams', this._sharpenParams);
    }
    bg.setTexture('leGrid', localExposure ? grid : inputColorTexture, fetchSampler('clamp_linear_nomip'));
    bg.setTexture(
      'leBlurred',
      localExposure ? blurred : inputColorTexture,
      fetchSampler('clamp_linear_nomip')
    );
    device.setProgram(program);
    device.setBindGroup(0, bg);
    this.drawFullscreenQuad();
  }
  /** The LUT of the current operator, baked when the operator changes @internal */
  private _getLUT(device: AbstractDevice): Texture3D {
    if (!this._lut || this._lut.disposed) {
      const n = TONEMAP_LUT_SIZE;
      this._lut = device.createTexture3D('rgba16f', n, n, n, { mipmapping: false })!;
      this._lut.name = 'TonemapLUT';
      this._lutOperator = null;
    }
    if (this._lutOperator !== this._operator) {
      const n = TONEMAP_LUT_SIZE;
      this._lut.update(bakeTonemapLUT(this._operator), 0, 0, 0, n, n, n);
      this._lutOperator = this._operator;
    }
    return this._lut;
  }
  /**
   * Meters the scene into a centre-weighted histogram of its log luminance, takes its mean between
   * the low and high percentiles and moves last frame's exposure towards the one picked for it.
   * Writes the log2 of the exposure to the red channel of `out`, keeps a copy for the next frame
   * and reads it back for the camera's pre-exposure. With compute shaders the histogram is added
   * up and the exposure adapted in one pass.
   * @param grid - The local exposure's grid of this frame's input, when it runs: its cells' bins
   *   are the histogram, weighted for where the cells are in the view
   * @internal
   */
  private _updateExposure(
    device: AbstractDevice,
    input: Texture2D,
    out: Texture2D,
    preExposure: number,
    physical: boolean,
    grid: Nullable<{ texture: Texture2D; layout: LocalExposureLayout }>
  ): Texture2D {
    this._prepareAutoExposure(device);
    const compute = device.type === 'webgpu';
    if (!this._adaptHistory || this._adaptHistory.disposed) {
      this._adaptHistory = this._createAdaptTexture(device, compute);
      this.resetAutoExposure();
    }
    if (compute && (!this._adaptSpare || this._adaptSpare.disposed)) {
      this._adaptSpare = this._createAdaptTexture(device, compute);
    }
    const frame = device.frameInfo.frameCounter;
    // Several views of one camera in a frame adapt once
    const dt =
      frame === this._adaptFrame ? 0 : Math.min(MAX_ADAPT_DT, (device.frameInfo.elapsedFrame || 0) * 0.001);
    this._adaptFrame = frame;
    const temps: Texture2D[] = [];
    const aspect = input.width / Math.max(1, input.height);
    const bgHistogram = Tonemap._bindgroupHistogram!;
    if (grid) {
      // 1. The histogram from the local exposure's grid, weighted cell by cell
      const layout = grid.layout;
      this._histogramParams.setXYZW(1, layout.cellsX, layout.cellsY, aspect);
      this._histogramParams2.setXYZW(layout.lumWidth, layout.lumHeight, 0, 0);
      bgHistogram.setTexture('tex', grid.texture, fetchSampler('clamp_nearest_nomip'));
    } else {
      // 1. Meter: each texel averages the log of a 4x4 grid of bilinear taps over its share of
      // the input, then the histogram is gathered from the texels
      const meter = device.pool.fetchTemporalTexture2D(false, 'rgba16f', METER_SIZE, METER_SIZE, false);
      temps.push(meter);
      device.setFramebuffer([meter]);
      device.setViewport(null);
      device.setScissor(null);
      // Metered in the scene's units, with the pre-exposure taken off
      this._meterParams.setXYZW(1 / preExposure, aspect, METER_SIZE, 0);
      const bgMeter = Tonemap._bindgroupMeter!;
      bgMeter.setTexture('tex', input, fetchSampler('clamp_linear_nomip'));
      bgMeter.setValue('params', this._meterParams);
      device.setProgram(Tonemap._programMeter);
      device.setBindGroup(0, bgMeter);
      this.drawFullscreenQuad();
      this._histogramParams.setXYZW(0, 0, 0, aspect);
      this._histogramParams2.setXYZW(0, 0, 0, 0);
      bgHistogram.setTexture('tex', meter, fetchSampler('clamp_nearest_nomip'));
    }
    // 2. Histogram: rows of partial sums of every pair of bins
    const histogram = device.pool.fetchTemporalTexture2D(
      false,
      'rgba16f',
      HISTOGRAM_PAIRS,
      HISTOGRAM_ROWS,
      false
    );
    temps.push(histogram);
    device.setFramebuffer([histogram]);
    device.setViewport(null);
    device.setScissor(null);
    bgHistogram.setValue('params', this._histogramParams);
    bgHistogram.setValue('params2', this._histogramParams2);
    device.setProgram(Tonemap._programHistogram);
    device.setBindGroup(0, bgHistogram);
    this.drawFullscreenQuad();
    // 3. Adapt from last frame's exposure, then carry the result over to the next frame
    const target =
      this._autoExposureMode === 'curve' ? TARGET_CURVE : physical ? TARGET_PERCEPTUAL : TARGET_MIDDLE_GREY;
    const greyLog2 = Math.log2(MIDDLE_GREY * LUMINANCE_PER_EV100);
    this._adaptParams.setXYZW(
      greyLog2 + this._autoExposureMinEV100,
      greyLog2 + Math.max(this._autoExposureMinEV100, this._autoExposureMaxEV100),
      this._autoExposureBias,
      target
    );
    // Settle at once after a reset, and in physical lighting until the camera pre-exposes with a
    // read back exposure: before that a view far from the camera's own exposure meters coarsely
    const snap = this._adaptReset || this._snapAfterReadback || (physical && this._adaptedLog2 === null);
    this._adaptParams2.setXYZW(
      1 - Math.exp(-dt * this._autoExposureSpeedUp),
      1 - Math.exp(-dt * this._autoExposureSpeedDown),
      snap ? 1 : 0,
      Math.log2(MIDDLE_GREY)
    );
    this._adaptParams3.setXYZW(
      CURVE_MIN_EV100,
      (CURVE_SAMPLES - 1) / (CURVE_MAX_EV100 - CURVE_MIN_EV100),
      greyLog2,
      0
    );
    // The percentiles, at least a thousandth of the weight apart so that some is always taken
    let low = Math.min(this._autoExposureLowPercent, this._autoExposureHighPercent) / 100;
    let high = Math.max(this._autoExposureLowPercent, this._autoExposureHighPercent) / 100;
    if (high - low < 1e-3) {
      low = Math.min(low, 1 - 1e-3);
      high = low + 1e-3;
    }
    this._adaptParams4.setXYZW(low, high, 0, 0);
    this._bakeCurve(target === TARGET_MIDDLE_GREY ? null : this._autoExposureCurve);
    if (this._greyInverseOperator !== this._operator) {
      this._greyInverse = tonemapGreyInverse(this._operator);
      this._greyInverseOperator = this._operator;
    }
    if (compute) {
      // Adds up the histogram and adapts into the spare, which then becomes the history
      const bg = Tonemap._bindgroupAdaptCompute!;
      this._setAdaptValues(bg);
      bg.setTexture('histTex', histogram, fetchSampler('clamp_nearest_nomip'));
      bg.setTexture('adaptOut', this._adaptSpare!);
      device.setProgram(Tonemap._programAdaptCompute);
      device.setBindGroup(0, bg);
      device.compute(1, 1, 1);
      device.copyTexture2D(this._adaptSpare!, 0, out, 0);
      const history = this._adaptHistory;
      this._adaptHistory = this._adaptSpare;
      this._adaptSpare = history;
    } else {
      device.setFramebuffer([out]);
      device.setViewport(null);
      device.setScissor(null);
      const bg = Tonemap._bindgroupAdapt!;
      this._setAdaptValues(bg);
      bg.setTexture('histTex', histogram, fetchSampler('clamp_nearest_nomip'));
      device.setProgram(Tonemap._programAdapt);
      device.setBindGroup(0, bg);
      this.drawFullscreenQuad();
      this._reduce(device, out, this._adaptHistory);
    }
    this._adaptReset = false;
    this._snapAfterReadback = false;
    if (physical) {
      this._readBack(this._adaptHistory!);
    }
    for (const tex of temps) {
      device.pool.releaseTexture(tex);
    }
    return out;
  }
  /** The 1x1 texture the adapted exposure is kept in, a storage texture with compute shaders @internal */
  private _createAdaptTexture(device: AbstractDevice, compute: boolean) {
    const tex = device.createTexture2D('rgba16f', 1, 1, { mipmapping: false, writable: compute })!;
    tex.name = 'TonemapAdaptHistory';
    return tex;
  }
  /** Values the adaptation reads besides the meter @internal */
  private _setAdaptValues(bg: BindGroup) {
    bg.setTexture('historyTex', this._adaptHistory!, fetchSampler('clamp_nearest_nomip'));
    bg.setValue('params', this._adaptParams);
    bg.setValue('params2', this._adaptParams2);
    bg.setValue('params3', this._adaptParams3);
    bg.setValue('params4', this._adaptParams4);
    bg.setValue('curve', this._curveLUT);
    bg.setValue('greyInverse', this._greyInverse);
  }
  /** Samples the exposure compensation curve over its EV100 range, zero without one @internal */
  private _bakeCurve(curve: Nullable<Interpolator>) {
    const lut = this._curveLUT;
    const value = [0];
    for (let i = 0; i < CURVE_SAMPLES; i++) {
      if (curve && curve.target === 'number' && curve.inputs.length > 0) {
        curve.interpolate(
          CURVE_MIN_EV100 + ((CURVE_MAX_EV100 - CURVE_MIN_EV100) * i) / (CURVE_SAMPLES - 1),
          value
        );
        lut[i] = Number.isFinite(value[0]) ? value[0] : 0;
      } else {
        lut[i] = 0;
      }
    }
  }
  /**
   * Reads the adapted exposure back for the camera, one request at a time; a request made before
   * a reset is dropped.
   * @internal
   */
  private _readBack(history: Texture2D) {
    if (this._readbackPending) {
      return;
    }
    this._readbackPending = true;
    const generation = this._readbackGeneration;
    const buffer = this._readbackBuffer;
    history.readPixels(0, 0, 1, 1, 0, 0, buffer).then(
      () => {
        this._readbackPending = false;
        if (generation !== this._readbackGeneration) {
          return;
        }
        const log2 = halfToFloat(buffer[0]);
        if (Number.isFinite(log2)) {
          if (this._adaptedLog2 === null) {
            this._snapAfterReadback = true;
          }
          this._adaptedLog2 = log2;
        }
      },
      () => {
        this._readbackPending = false;
      }
    );
  }
  /**
   * Averages 4x4 texels of `src` into each texel of `dst`, clamping at the edges; copies a 1x1
   * texture @internal
   */
  private _reduce(device: AbstractDevice, src: Texture2D, dst: Texture2D) {
    device.setFramebuffer([dst]);
    device.setViewport(null);
    device.setScissor(null);
    const bg = Tonemap._bindgroupReduce!;
    bg.setTexture('tex', src, fetchSampler('clamp_nearest_nomip'));
    bg.setValue('srcSize', new Vector2(src.width, src.height));
    device.setProgram(Tonemap._programReduce);
    device.setBindGroup(0, bg);
    this.drawFullscreenQuad();
  }
  /** @internal */
  private _prepareAutoExposure(device: AbstractDevice) {
    if (Tonemap._programMeter) {
      return;
    }
    const vertex = function (this: any, pb: any) {
      this.$inputs.pos = pb.vec2().attrib('position');
      pb.main(function (this: any) {
        this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
      });
    };
    Tonemap._programMeter = device.buildRenderProgram({
      vertex,
      fragment(pb) {
        // x: 1 / the pre-exposure of the input, y: aspect ratio of the input, z: meter size
        this.params = pb.vec4().uniform(0);
        this.tex = pb.tex2D().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.cell = pb.floor(this.$builtins.fragCoord.xy);
          // Centre weighting: the middle of the view counts about three times as much as its sides
          this.$l.centre = pb.sub(pb.div(pb.add(this.cell, pb.vec2(0.5)), this.params.z), pb.vec2(0.5));
          this.$l.d = pb.mul(this.centre, pb.vec2(this.params.y, 1));
          this.$l.w = pb.exp(pb.neg(pb.dot(this.d, this.d)));
          this.$l.sum = pb.float(0);
          this.$for(pb.int('i'), 0, 4, function () {
            this.$for(pb.int('j'), 0, 4, function () {
              this.$l.uv = pb.div(
                pb.add(
                  this.cell,
                  pb.div(pb.add(pb.vec2(pb.float(this.i), pb.float(this.j)), pb.vec2(0.5)), 4)
                ),
                this.params.z
              );
              this.$l.rgb = pb.textureSampleLevel(this.tex, this.uv, 0).rgb;
              this.$l.lum = pb.mul(pb.dot(this.rgb, pb.vec3(0.2126, 0.7152, 0.0722)), this.params.x);
              this.sum = pb.add(
                this.sum,
                pb.clamp(pb.log2(pb.max(this.lum, METER_LUMINANCE_MIN)), METER_MIN_LOG2, METER_MAX_LOG2)
              );
            });
          });
          // Mean log luminance and weight
          this.$outputs.outColor = pb.vec4(pb.div(this.sum, 16), this.w, 0, 1);
        });
      }
    })!;
    Tonemap._programMeter.name = '@TonemapMeter';
    Tonemap._bindgroupMeter = device.createBindGroup(Tonemap._programMeter.bindGroupLayouts[0]);
    Tonemap._programHistogram = device.buildRenderProgram({
      vertex,
      fragment(pb) {
        // x: 1 to gather from the local exposure's grid, 0 from the meter, y, z: the grid's cells
        // across and down, w: aspect ratio of the input
        this.params = pb.vec4().uniform(0);
        // x, y: size of the luminance the grid is built from
        this.params2 = pb.vec4().uniform(0);
        this.tex = pb.tex2D().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          // Texel (pair of bins, row of partial sums)
          this.$l.texel = pb.ivec2(pb.floor(this.$builtins.fragCoord.xy));
          this.$l.pair = this.texel.x;
          this.$l.bin0 = pb.float(pb.mul(this.pair, 2));
          this.$l.bin1 = pb.add(this.bin0, 1);
          this.$l.centre0 = pb.add(METER_MIN_LOG2, pb.mul(this.bin0, HISTOGRAM_BIN_STOPS));
          this.$l.centre1 = pb.add(this.centre0, HISTOGRAM_BIN_STOPS);
          // Per bin, the log luminance from the bin's centre times weight, and the weight
          this.$l.acc = pb.vec4(0);
          this.$if(pb.equal(this.params.x, 0), function () {
            // From the meter: the row's share of its texels, each splat linearly into the two
            // bins around its log luminance, as the grid's are
            this.$for(pb.int('j'), 0, METER_SIZE / HISTOGRAM_ROWS, function () {
              this.$for(pb.int('i'), 0, METER_SIZE, function () {
                this.$l.m = pb.textureLoad(
                  this.tex,
                  pb.ivec2(this.i, pb.add(pb.mul(this.texel.y, METER_SIZE / HISTOGRAM_ROWS), this.j)),
                  0
                ).xy;
                this.$l.fb = pb.mul(
                  pb.clamp(pb.div(pb.sub(this.m.x, METER_MIN_LOG2), METER_MAX_LOG2 - METER_MIN_LOG2), 0, 1),
                  HISTOGRAM_BINS - 1
                );
                this.$l.k0 = pb.floor(this.fb);
                this.$l.f = pb.sub(this.fb, this.k0);
                this.$l.k1 = pb.min(pb.add(this.k0, 1), HISTOGRAM_BINS - 1);
                this.$l.w0 = pb.mul(
                  pb.add(
                    this.$choice(pb.equal(this.k0, this.bin0), pb.sub(1, this.f), pb.float(0)),
                    this.$choice(pb.equal(this.k1, this.bin0), this.f, pb.float(0))
                  ),
                  this.m.y
                );
                this.$l.w1 = pb.mul(
                  pb.add(
                    this.$choice(pb.equal(this.k0, this.bin1), pb.sub(1, this.f), pb.float(0)),
                    this.$choice(pb.equal(this.k1, this.bin1), this.f, pb.float(0))
                  ),
                  this.m.y
                );
                this.acc = pb.add(
                  this.acc,
                  pb.vec4(
                    pb.mul(pb.sub(this.m.x, this.centre0), this.w0),
                    this.w0,
                    pb.mul(pb.sub(this.m.x, this.centre1), this.w1),
                    this.w1
                  )
                );
              });
            });
            this.acc = pb.div(this.acc, (METER_SIZE * METER_SIZE) / HISTOGRAM_ROWS);
          }).$else(function () {
            // From the grid: every HISTOGRAM_ROWS-th cell, each weighted as the meter weighs the
            // centre of the cell's part of the view
            this.$l.cellsX = pb.int(this.params.y);
            this.$l.cells = pb.mul(this.cellsX, pb.int(this.params.z));
            this.$l.count = pb.div(
              pb.add(pb.sub(this.cells, this.texel.y), HISTOGRAM_ROWS - 1),
              HISTOGRAM_ROWS
            );
            this.$for(pb.int('k'), 0, this.count, function () {
              this.$l.c = pb.add(this.texel.y, pb.mul(this.k, HISTOGRAM_ROWS));
              this.$l.cy = pb.div(this.c, this.cellsX);
              this.$l.cx = pb.sub(this.c, pb.mul(this.cy, this.cellsX));
              this.$l.first = pb.mul(
                pb.vec2(pb.float(this.cx), pb.float(this.cy)),
                LOCAL_EXPOSURE_CELL_TEXELS
              );
              this.$l.last = pb.min(pb.add(this.first, pb.vec2(LOCAL_EXPOSURE_CELL_TEXELS)), this.params2.xy);
              this.$l.d = pb.mul(
                pb.sub(pb.div(pb.mul(pb.add(this.first, this.last), 0.5), this.params2.xy), pb.vec2(0.5)),
                pb.vec2(this.params.w, 1)
              );
              this.$l.g = pb.mul(
                pb.textureLoad(
                  this.tex,
                  pb.ivec2(pb.add(pb.mul(this.pair, this.cellsX), this.cx), this.cy),
                  0
                ),
                pb.exp(pb.neg(pb.dot(this.d, this.d)))
              );
              // The grid sums the log luminance itself; from the bins' centres instead
              this.acc = pb.add(
                this.acc,
                pb.vec4(
                  pb.sub(this.g.x, pb.mul(this.g.y, this.centre0)),
                  this.g.y,
                  pb.sub(this.g.z, pb.mul(this.g.w, this.centre1)),
                  this.g.w
                )
              );
            });
          });
          this.$outputs.outColor = this.acc;
        });
      }
    })!;
    Tonemap._programHistogram.name = '@TonemapHistogram';
    Tonemap._bindgroupHistogram = device.createBindGroup(Tonemap._programHistogram.bindGroupLayouts[0]);
    Tonemap._programReduce = device.buildRenderProgram({
      vertex,
      fragment(pb) {
        this.srcSize = pb.vec2().uniform(0);
        this.tex = pb.tex2D().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.base = pb.mul(pb.ivec2(pb.floor(this.$builtins.fragCoord.xy)), 4);
          this.$l.maxCoord = pb.sub(pb.ivec2(this.srcSize), pb.ivec2(1));
          this.$l.sum = pb.vec4(0);
          this.$for(pb.int('i'), 0, 4, function () {
            this.$for(pb.int('j'), 0, 4, function () {
              this.$l.coord = pb.min(pb.add(this.base, pb.ivec2(this.i, this.j)), this.maxCoord);
              this.sum = pb.add(this.sum, pb.textureLoad(this.tex, this.coord, 0));
            });
          });
          this.$outputs.outColor = pb.div(this.sum, 16);
        });
      }
    })!;
    Tonemap._programReduce.name = '@TonemapReduce';
    Tonemap._bindgroupReduce = device.createBindGroup(Tonemap._programReduce.bindGroupLayouts[0]);
    Tonemap._programAdapt = device.buildRenderProgram({
      vertex,
      fragment(pb) {
        declareAdapt(this, pb);
        // The histogram: rows of partial sums of every pair of bins
        this.histTex = pb.tex2D().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.func('histPair', [pb.int('p')], function () {
          this.$l.sum = pb.vec4(0);
          this.$for(pb.int('r'), 0, HISTOGRAM_ROWS, function () {
            this.sum = pb.add(this.sum, pb.textureLoad(this.histTex, pb.ivec2(this.p, this.r), 0));
          });
          this.$return(this.sum);
        });
        pb.main(function () {
          emitHistogramAverage.call(this, pb);
          this.$outputs.outColor = emitAdapt.call(this, pb);
        });
      }
    })!;
    Tonemap._programAdapt.name = '@TonemapAdapt';
    Tonemap._bindgroupAdapt = device.createBindGroup(Tonemap._programAdapt.bindGroupLayouts[0]);
    if (device.type === 'webgpu') {
      Tonemap._programAdaptCompute = device.buildComputeProgram({
        label: 'TonemapAdapt',
        workgroupSize: [ADAPT_THREADS, 1, 1],
        compute(pb) {
          declareAdapt(this, pb);
          // The histogram: rows of partial sums of every pair of bins, a texel per lane
          this.histTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
          this.adaptOut = pb.texStorage2D.rgba16float().storage(0);
          this.partial = pb.vec4[ADAPT_THREADS]().workgroup();
          // A pair of bins, its rows added up below
          pb.func('histPair', [pb.int('p')], function () {
            this.$return(this.partial.at(this.p));
          });
          pb.main(function () {
            this.$l.t = pb.int(this.$builtins.localInvocationId.x);
            this.$l.row = pb.div(this.t, HISTOGRAM_PAIRS);
            this.partial.setAt(
              this.t,
              pb.textureLoad(
                this.histTex,
                pb.ivec2(pb.sub(this.t, pb.mul(this.row, HISTOGRAM_PAIRS)), this.row),
                0
              )
            );
            pb.workgroupBarrier();
            // Lanes t and t + stride hold the same pair of bins
            for (let stride = ADAPT_THREADS >> 1; stride >= HISTOGRAM_PAIRS; stride >>= 1) {
              this.$if(pb.lessThan(this.t, stride), function () {
                this.partial.setAt(
                  this.t,
                  pb.add(this.partial.at(this.t), this.partial.at(pb.add(this.t, stride)))
                );
              });
              pb.workgroupBarrier();
            }
            this.$if(pb.equal(this.t, 0), function () {
              emitHistogramAverage.call(this, pb);
              pb.textureStore(this.adaptOut, pb.uvec2(0, 0), emitAdapt.call(this, pb));
            });
          });
        }
      })!;
      Tonemap._programAdaptCompute.name = '@TonemapAdaptCompute';
      Tonemap._bindgroupAdaptCompute = device.createBindGroup(
        Tonemap._programAdaptCompute.bindGroupLayouts[0]
      );
    }
  }
  /** @internal */
  private _prepare(device: AbstractDevice, variant: TonemapVariant) {
    let entry = Tonemap._programsTonemap.get(variant);
    if (!entry) {
      const colorAdjust = variant !== TonemapVariant.Plain;
      const sharpen = variant === TonemapVariant.ColorAdjustSharpen;
      const program = device.buildRenderProgram({
        vertex(pb) {
          this.flip = pb.int().uniform(0);
          this.$inputs.pos = pb.vec2().attrib('position');
          this.$outputs.uv = pb.vec2();
          pb.main(function () {
            this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
            this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
            this.$if(pb.notEqual(this.flip, 0), function () {
              this.$builtins.position.y = pb.neg(this.$builtins.position.y);
            });
          });
        },
        fragment(pb) {
          this.srgbOut = pb.int().uniform(0);
          this.exposure = pb.float().uniform(0);
          this.dither = pb.int().uniform(0);
          this.autoExposure = pb.int().uniform(0);
          // Stops taken off the adapted exposure: the pre-exposure the input already carries
          this.adaptOffset = pb.float().uniform(0);
          // Rows of the white balance matrix, in xyz
          this.wbRow0 = pb.vec4().uniform(0);
          this.wbRow1 = pb.vec4().uniform(0);
          this.wbRow2 = pb.vec4().uniform(0);
          this.tex = pb.tex2D().uniform(0);
          this.adaptTex = pb.tex2D().uniform(0);
          // The tone mapping curve of the operator, see tonemapLUTLookup
          this.lut = pb.tex3D().uniform(0);
          // Local exposure. x, y: highlight and shadow contrast, z: detail strength, w: blurred blend
          this.leParams = pb.vec4().uniform(0);
          // x, y: highlight and shadow threshold, z, w: their smoothstep widths
          this.leParams2 = pb.vec4().uniform(0);
          // x, y: grid cells across and down, z, w: fraction of the grid the view covers
          this.leParams3 = pb.vec4().uniform(0);
          // x: 1 to apply, y: mid level bias, z: log2 exposure without auto exposure, w: log2 of
          // what the input is multiplied by for scene units
          this.leParams4 = pb.vec4().uniform(0);
          // x, y: fraction of the blurred luminance the view covers
          this.leParams5 = pb.vec4().uniform(0);
          this.leGrid = pb.tex2D().uniform(0);
          this.leBlurred = pb.tex2D().uniform(0);
          if (colorAdjust) {
            // Colour adjustment. x: saturation, y: contrast, z: hue rotation in radians
            this.caParams = pb.vec4().uniform(0);
          }
          if (sharpen) {
            // x: sharpen amount, y, z: size of an input texel in uv
            this.sharpenParams = pb.vec4().uniform(0);
          }
          this.$outputs.outColor = pb.vec4();
          // Sums (log luminance times weight, weight) of bin k of the grid at grid position (gx, gy),
          // bilinear across cells; two bins to a texel, the bins' tiles side by side
          pb.func('leGridTap', [pb.float('k'), pb.float('gx'), pb.float('gy')], function () {
            this.$l.pair = pb.floor(pb.mul(this.k, 0.5));
            this.$l.uvGrid = pb.vec2(
              pb.div(
                pb.add(pb.mul(this.pair, this.leParams3.x), this.gx),
                pb.mul(this.leParams3.x, LOCAL_EXPOSURE_BINS / 2)
              ),
              pb.div(this.gy, this.leParams3.y)
            );
            this.$l.t = pb.textureSampleLevel(this.leGrid, this.uvGrid, 0);
            this.$return(
              this.$choice(pb.equal(pb.sub(this.k, pb.mul(this.pair, 2)), 0), this.t.xy, this.t.zw)
            );
          });
          pb.main(function () {
            this.$l.vSample = pb.textureSample(this.tex, this.$inputs.uv);
            this.$l.color = pb.mul(this.vSample.rgb, this.exposure);
            if (sharpen) {
              // What the input is multiplied by, for the sharpening
              this.$l.scale = this.exposure;
            }
            // Adapted exposure in stops, sampled unconditionally to stay in uniform control flow
            this.$l.adapt = pb.textureSampleLevel(this.adaptTex, pb.vec2(0.5), 0);
            this.$if(pb.notEqual(this.autoExposure, 0), function () {
              if (sharpen) {
                this.$l.adaptScale = pb.exp2(pb.add(this.adapt.x, this.adaptOffset));
                this.color = pb.mul(this.color, this.adaptScale);
                this.scale = pb.mul(this.scale, this.adaptScale);
              } else {
                this.color = pb.mul(this.color, pb.exp2(pb.add(this.adapt.x, this.adaptOffset)));
              }
            });
            this.$if(pb.notEqual(this.leParams4.x, 0), function () {
              // Local exposure: the base scaled towards the mid level, the detail kept.
              // The pixel's log luminance in scene units, floored as the grid was built
              this.$l.sceneLog = pb.max(
                pb.add(
                  pb.log2(pb.max(pb.dot(this.vSample.rgb, pb.vec3(0.2126, 0.7152, 0.0722)), 1e-30)),
                  this.leParams4.w
                ),
                LOCAL_EXPOSURE_LOG_FLOOR
              );
              // From scene units to the input of the tone mapping curve, and the mid level
              // the exposure aims the view's average at
              this.$l.exposureLog2 = this.leParams4.z;
              this.$l.pivot = pb.float(Math.log2(MIDDLE_GREY));
              this.$if(pb.notEqual(this.autoExposure, 0), function () {
                this.exposureLog2 = this.adapt.x;
                this.pivot = this.adapt.w;
              });
              this.pivot = pb.add(this.pivot, this.leParams4.y);
              // Base: the grid at the pixel's own luminance, lerped between the two bins around it,
              // blended with the wide blur; the blur where the grid has no samples
              this.$l.fb = pb.mul(
                pb.clamp(
                  pb.div(
                    pb.sub(this.sceneLog, LOCAL_EXPOSURE_LOG_MIN),
                    LOCAL_EXPOSURE_LOG_MAX - LOCAL_EXPOSURE_LOG_MIN
                  ),
                  0,
                  1
                ),
                LOCAL_EXPOSURE_BINS - 1
              );
              this.$l.k0 = pb.floor(this.fb);
              this.$l.k1 = pb.min(pb.add(this.k0, 1), LOCAL_EXPOSURE_BINS - 1);
              this.$l.gx = pb.clamp(
                pb.mul(this.$inputs.uv.x, this.leParams3.z, this.leParams3.x),
                0.5,
                pb.sub(this.leParams3.x, 0.5)
              );
              this.$l.gy = pb.clamp(
                pb.mul(this.$inputs.uv.y, this.leParams3.w, this.leParams3.y),
                0.5,
                pb.sub(this.leParams3.y, 0.5)
              );
              this.$l.g = pb.mix(
                this.leGridTap(this.k0, this.gx, this.gy),
                this.leGridTap(this.k1, this.gx, this.gy),
                pb.sub(this.fb, this.k0)
              );
              this.$l.blurred = pb.textureSampleLevel(
                this.leBlurred,
                pb.mul(this.$inputs.uv, this.leParams5.xy),
                0
              ).r;
              this.$l.bilateral = this.$choice(
                pb.greaterThan(this.g.y, 1e-6),
                pb.div(this.g.x, pb.max(this.g.y, 1e-6)),
                this.blurred
              );
              this.$l.baseLog = pb.add(
                pb.mix(this.bilateral, this.blurred, this.leParams.w),
                this.exposureLog2
              );
              this.$l.lumLog = pb.add(this.sceneLog, this.exposureLog2);
              this.$l.detail = pb.sub(this.lumLog, this.baseLog);
              this.$l.centred = pb.sub(this.baseLog, this.pivot);
              this.$l.contrast = this.$choice(
                pb.greaterThan(this.centred, 0),
                this.leParams.x,
                this.leParams.y
              );
              // Within the threshold the base is left unscaled
              this.$l.m = pb.float(0);
              this.$l.t = pb.float(0);
              this.$if(pb.greaterThan(this.centred, 0), function () {
                this.m = pb.max(pb.sub(this.centred, this.leParams2.x), 0);
                this.t = pb.smoothStep(
                  this.leParams2.x,
                  pb.add(this.leParams2.x, this.leParams2.z),
                  pb.abs(this.centred)
                );
              }).$else(function () {
                this.m = pb.min(pb.add(this.centred, this.leParams2.y), 0);
                this.t = pb.smoothStep(
                  this.leParams2.y,
                  pb.add(this.leParams2.y, this.leParams2.w),
                  pb.abs(this.centred)
                );
              });
              this.$l.thresholdOffset = pb.mul(pb.sub(this.centred, this.m), pb.sub(1, this.t));
              this.centred = pb.sub(this.centred, this.thresholdOffset);
              this.$l.localLog = pb.add(
                this.pivot,
                this.thresholdOffset,
                pb.mul(this.centred, this.contrast),
                pb.mul(this.detail, this.leParams.z)
              );
              if (sharpen) {
                this.$l.localScale = pb.exp2(pb.sub(this.localLog, this.lumLog));
                this.color = pb.mul(this.color, this.localScale);
                this.scale = pb.mul(this.scale, this.localScale);
              } else {
                this.color = pb.mul(this.color, pb.exp2(pb.sub(this.localLog, this.lumLog)));
              }
            });
            if (sharpen) {
              // Sharpening of the HDR colour against its four neighbours, the pixel's exposure
              // applied to all five. Faded out across edges of over a display white in exposed
              // luminance, which it would ring around.
              this.$l.n1 = pb.textureSampleLevel(
                this.tex,
                pb.sub(this.$inputs.uv, pb.vec2(this.sharpenParams.y, 0)),
                0
              ).rgb;
              this.$l.n2 = pb.textureSampleLevel(
                this.tex,
                pb.add(this.$inputs.uv, pb.vec2(this.sharpenParams.y, 0)),
                0
              ).rgb;
              this.$l.n3 = pb.textureSampleLevel(
                this.tex,
                pb.sub(this.$inputs.uv, pb.vec2(0, this.sharpenParams.z)),
                0
              ).rgb;
              this.$l.n4 = pb.textureSampleLevel(
                this.tex,
                pb.add(this.$inputs.uv, pb.vec2(0, this.sharpenParams.z)),
                0
              ).rgb;
              const lum = pb.vec3(0.2126, 0.7152, 0.0722);
              this.$l.lumDiff = pb.abs(
                pb.sub(
                  pb.vec4(
                    pb.dot(this.n1, lum),
                    pb.dot(this.n2, lum),
                    pb.dot(this.n3, lum),
                    pb.dot(this.n4, lum)
                  ),
                  pb.vec4(pb.dot(this.vSample.rgb, lum))
                )
              );
              this.$l.edgeMask = pb.clamp(
                pb.sub(
                  1,
                  pb.mul(
                    this.scale,
                    pb.max(pb.max(this.lumDiff.x, this.lumDiff.y), pb.max(this.lumDiff.z, this.lumDiff.w))
                  )
                ),
                0,
                1
              );
              this.color = pb.add(
                this.color,
                pb.mul(
                  pb.sub(pb.mul(this.vSample.rgb, 4), pb.add(this.n1, this.n2, this.n3, this.n4)),
                  pb.mul(this.sharpenParams.x, this.edgeMask, this.scale)
                )
              );
            }
            // White balance, then the curve; the LUT gives the display colour sRGB encoded
            this.color = pb.vec3(
              pb.dot(this.wbRow0.xyz, this.color),
              pb.dot(this.wbRow1.xyz, this.color),
              pb.dot(this.wbRow2.xyz, this.color)
            );
            this.color = pb.clamp(
              tonemapLUTLookup(this, this.lut, pb.max(this.color, pb.vec3(0))),
              pb.vec3(0),
              pb.vec3(1)
            );
            // Exact sRGB decoding, for a target that encodes on write, an effect that follows or
            // the colour adjustment. mix by step rather than select: WebGL2 has no per-component
            // ternary
            const decode = (scope: PBInsideFunctionScope) =>
              pb.mix(
                pb.div(scope.color, 12.92),
                pb.pow(pb.div(pb.add(scope.color, pb.vec3(0.055)), 1.055), pb.vec3(2.4)),
                pb.step(pb.vec3(0.04045), scope.color)
              );
            if (colorAdjust) {
              this.color = applyColorAdjust(
                this,
                decode(this),
                this.caParams.x,
                this.caParams.y,
                this.caParams.z
              );
              this.$if(pb.notEqual(this.srgbOut, 0), function () {
                this.color = linearToGamma(this, this.color);
              });
            } else {
              this.$if(pb.equal(this.srgbOut, 0), function () {
                this.color = decode(this);
              });
            }
            // Dither before the 8-bit write. This pass ends the HDR chain, so it is where a
            // shallow gradient gets quantized -- and a bloom halo is the shallowest gradient the
            // renderer produces: it can fall by less than 1/255 over several pixels, which
            // rounding turns into wide flat bands. Offsetting each pixel by well under one code
            // value before rounding trades those bands for noise below the visible threshold.
            //
            // The offset is a triangular PDF (sum of two uniforms), which is what audio and video
            // dithering use: unlike a single uniform it leaves no residual correlation between the
            // quantization error and the signal, so the bands do not merely move.
            this.$if(pb.notEqual(this.dither, 0), function () {
              // Interleaved gradient noise, the same helper the SSR and eye passes use. Two
              // decorrelated samples (the second offset by a half-period) sum to the triangular
              // distribution; (n1 + n2 - 1) then spans [-1, 1], scaled here to +-1 code value.
              this.$l.n1 = SSR_interleavedGradientNoise(this, this.$builtins.fragCoord.xy, 0);
              this.$l.n2 = SSR_interleavedGradientNoise(
                this,
                pb.add(this.$builtins.fragCoord.xy, pb.vec2(37, 17)),
                0
              );
              this.color = pb.add(this.color, pb.vec3(pb.div(pb.sub(pb.add(this.n1, this.n2), 1), 255)));
              this.color = pb.clamp(this.color, pb.vec3(0), pb.vec3(1));
            });
            this.$outputs.outColor = pb.vec4(this.color, 1);
          });
        }
      })!;
      program.name = `@Tonemap${colorAdjust ? (sharpen ? '_ColorAdjustSharpen' : '_ColorAdjust') : ''}`;
      entry = { program, bindGroup: device.createBindGroup(program.bindGroupLayouts[0]) };
      Tonemap._programsTonemap.set(variant, entry);
    }
    return entry;
  }
}
