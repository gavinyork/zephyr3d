import type { Nullable } from '@zephyr3d/base';
import { halfToFloat, Vector4 } from '@zephyr3d/base';
import type { AbstractDevice, BindGroup, GPUProgram, Texture2D } from '@zephyr3d/device';
import { fetchSampler } from '../utility/misc';
import type { ToneMapOperator } from './tonemap_lut';

/**
 * What {@link Camera.meterExposureAsync} measured of a frame: the luminance across the view, as
 * it reaches the tone mapping, in the scene's own units.
 *
 * @public
 */
export interface ExposureMeterReading {
  /** Columns of the sample grid */
  width: number;
  /** Rows of the sample grid */
  height: number;
  /**
   * log2 of the luminance of each sample, one pixel each, evenly spread over the view: rows from
   * the bottom of the view up, left to right in each. In the scene's units with the camera's
   * pre-exposure taken off, so cd/m² in physical lighting. Black counts as about -40.
   */
  logLuminance: Float32Array<ArrayBuffer>;
  /** log2 of the brightest colour channel of each sample, in the same units and order */
  logMaxChannel: Float32Array<ArrayBuffer>;
  /**
   * log2 of the luminance averaged over the 3x3 pixels at {@link ExposureMeterOptions.spot}, null
   * without a spot or where it is behind the camera or off the view
   */
  spotLogLuminance: Nullable<number>;
  /**
   * log2 of what the luminance was multiplied by before the tone mapping curve: the camera's
   * manual exposure, or with auto exposure the one it has adapted to as last read back (null
   * until it has, and always in legacy lighting)
   */
  exposureLog2: Nullable<number>;
  /** Whether the lighting is physical, the luminance in cd/m² */
  physical: boolean;
  /** Whether auto exposure was on */
  autoExposure: boolean;
  /** Whether local exposure was reshaping the image after the measured exposure */
  localExposure: boolean;
  /** The tone mapping curve the view was shown through */
  operator: ToneMapOperator;
}

/**
 * Options of {@link Camera.meterExposureAsync}.
 *
 * @public
 */
export interface ExposureMeterOptions {
  /** World position to also read the luminance at, see {@link ExposureMeterReading.spotLogLuminance} */
  spot?: Nullable<{ x: number; y: number; z: number }>;
}

/** Columns of the sample grid; the rows follow the aspect ratio of the view */
const METER_COLUMNS = 256;
/** Luminance black is clamped to before the log, so that it stays finite in a half float */
const METER_LUMINANCE_FLOOR = 1e-12;

/**
 * A pending measurement and what it is to report besides the samples.
 * @internal
 */
export interface ExposureMeterRequest {
  options: ExposureMeterOptions;
  resolve: (reading: Nullable<ExposureMeterReading>) => void;
}

/**
 * Samples the input of the tone mapping into a small grid of log2 luminance, plus a 3x3 spot, and
 * reads it back, for {@link Camera.meterExposureAsync}. Costs nothing until a measurement is asked
 * for, then one small draw and a readback.
 * @internal
 */
export class ExposureMeter {
  private static _program: Nullable<GPUProgram> = null;
  private static _bindGroup: Nullable<BindGroup> = null;
  private readonly _params: Vector4;
  private readonly _spot: Vector4;
  constructor() {
    this._params = new Vector4();
    this._spot = new Vector4();
  }
  /** Rows of the sample grid for a view of the given size */
  static rows(width: number, height: number) {
    return Math.min(METER_COLUMNS, Math.max(1, Math.round((METER_COLUMNS * height) / Math.max(1, width))));
  }
  /**
   * Measures `input` and resolves the request once the readback arrives.
   * @param device - The device
   * @param drawQuad - Draws a full screen quad
   * @param input - The tone mapping's input
   * @param invPreExposure - What takes the camera's pre-exposure off the input
   * @param spotUV - Texture coordinates of the spot in the input, null without one
   * @param info - The rest of the reading
   * @param resolve - Receives the reading, null if the readback failed
   */
  measure(
    device: AbstractDevice,
    drawQuad: () => void,
    input: Texture2D,
    invPreExposure: number,
    spotUV: Nullable<[number, number]>,
    info: Pick<
      ExposureMeterReading,
      'exposureLog2' | 'physical' | 'autoExposure' | 'localExposure' | 'operator'
    >,
    resolve: (reading: Nullable<ExposureMeterReading>) => void
  ) {
    this._prepare(device);
    const columns = METER_COLUMNS;
    const rows = ExposureMeter.rows(input.width, input.height);
    // One more row for the spot
    const target = device.pool.fetchTemporalTexture2D(false, 'rgba16f', columns, rows + 1, false);
    device.pushDeviceStates();
    try {
      device.setFramebuffer([target]);
      device.setViewport(null);
      device.setScissor(null);
      const bg = ExposureMeter._bindGroup!;
      this._params.setXYZW(invPreExposure, columns, rows, 0);
      this._spot.setXYZW(spotUV?.[0] ?? 0.5, spotUV?.[1] ?? 0.5, 1 / input.width, 1 / input.height);
      bg.setTexture('tex', input, fetchSampler('clamp_nearest_nomip'));
      bg.setValue('params', this._params);
      bg.setValue('spot', this._spot);
      device.setProgram(ExposureMeter._program);
      device.setBindGroup(0, bg);
      drawQuad();
    } finally {
      device.popDeviceStates();
    }
    const buffer = new Uint16Array(columns * (rows + 1) * 4);
    target
      .readPixels(0, 0, columns, rows + 1, 0, 0, buffer)
      .then(() => {
        const n = columns * rows;
        const logLuminance = new Float32Array(n);
        const logMaxChannel = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          logLuminance[i] = halfToFloat(buffer[i * 4]);
          logMaxChannel[i] = halfToFloat(buffer[i * 4 + 1]);
        }
        resolve({
          width: columns,
          height: rows,
          logLuminance,
          logMaxChannel,
          spotLogLuminance: spotUV ? halfToFloat(buffer[n * 4]) : null,
          ...info
        });
      })
      .catch((err) => {
        console.error('Camera.meterExposureAsync():', err);
        resolve(null);
      })
      .finally(() => {
        device.pool.releaseTexture(target);
      });
  }
  private _prepare(device: AbstractDevice) {
    if (ExposureMeter._program) {
      return;
    }
    ExposureMeter._program = device.buildRenderProgram({
      vertex(pb) {
        this.$inputs.pos = pb.vec2().attrib('position');
        pb.main(function () {
          this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
        });
      },
      fragment(pb) {
        // x: 1 / the pre-exposure of the input, y: columns, z: rows of the grid
        this.params = pb.vec4().uniform(0);
        // xy: texture coordinates of the spot, zw: size of a texel of the input
        this.spot = pb.vec4().uniform(0);
        this.tex = pb.tex2D().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.cell = pb.floor(this.$builtins.fragCoord.xy);
          this.$l.rgb = pb.vec3(0);
          this.$if(pb.lessThan(this.cell.y, this.params.z), function () {
            // One pixel per sample, at the middle of its share of the view
            this.$l.uv = pb.div(pb.add(this.cell, pb.vec2(0.5)), this.params.yz);
            this.rgb = pb.textureSampleLevel(this.tex, this.uv, 0).rgb;
          }).$else(function () {
            // The last row is the spot, 3x3 pixels around it
            this.$for(pb.int('i'), 0, 3, function () {
              this.$for(pb.int('j'), 0, 3, function () {
                this.$l.offset = pb.sub(pb.vec2(pb.float(this.i), pb.float(this.j)), pb.vec2(1));
                this.rgb = pb.add(
                  this.rgb,
                  pb.textureSampleLevel(this.tex, pb.add(this.spot.xy, pb.mul(this.offset, this.spot.zw)), 0)
                    .rgb
                );
              });
            });
            this.rgb = pb.div(this.rgb, 9);
          });
          this.rgb = pb.max(pb.mul(this.rgb, this.params.x), pb.vec3(0));
          this.$l.lum = pb.dot(this.rgb, pb.vec3(0.2126, 0.7152, 0.0722));
          this.$l.peak = pb.max(this.rgb.r, pb.max(this.rgb.g, this.rgb.b));
          this.$outputs.outColor = pb.vec4(
            pb.log2(pb.max(this.lum, METER_LUMINANCE_FLOOR)),
            pb.log2(pb.max(this.peak, METER_LUMINANCE_FLOOR)),
            0,
            1
          );
        });
      }
    })!;
    ExposureMeter._program.name = '@ExposureMeter';
    ExposureMeter._bindGroup = device.createBindGroup(ExposureMeter._program.bindGroupLayouts[0]);
  }
}
