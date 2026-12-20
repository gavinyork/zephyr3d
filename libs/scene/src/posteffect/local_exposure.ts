import type {
  AbstractDevice,
  BindGroup,
  GPUProgram,
  PBInsideFunctionScope,
  PBShaderExp,
  Texture2D
} from '@zephyr3d/device';
import type { Nullable } from '@zephyr3d/base';
import { Vector4 } from '@zephyr3d/base';
import { fetchSampler } from '../utility/misc';

/**
 * Range of log2 luminance, in the scene's units (cd/m² in physical lighting), spread over the
 * bins of the bilateral grid: the auto exposure meter's range.
 * @internal
 */
export const LOCAL_EXPOSURE_LOG_MIN = -10;
/** @internal */
export const LOCAL_EXPOSURE_LOG_MAX = 20;
/** Luminance bins of the bilateral grid @internal */
export const LOCAL_EXPOSURE_BINS = 32;
/** Floor of the log2 luminance, so black pixels stay finite @internal */
export const LOCAL_EXPOSURE_LOG_FLOOR = -16;
/** Luminance texels along a side of a first-level block of the grid build */
const BLOCK_TEXELS = 8;
/** First-level blocks along a side of a grid cell: a cell covers 64x64 luminance texels */
const CELL_BLOCKS = 8;
/** Downscale from the input to the blurred luminance, whatever the luminance's resolution */
const BLUR_DOWNSCALE = 32;
/** Most luminance texels along a side of a texel of the blurred luminance (at half resolution) */
const BLUR_TEXELS_MAX = 16;

/**
 * Resolution the local exposure reads the scene at: half, or a quarter for a quarter of the
 * reads. A grid cell covers 64x64 texels of it either way, so 128x128 or 256x256 pixels.
 * @public
 */
export type LocalExposureResolution = 'half' | 'quarter';
/** Widest radius of the luminance blur, in its texels */
const BLUR_MAX_RADIUS = 31;
/** Falloff of the luminance blur's weights, exp(c · (x / radius)²) */
const BLUR_FALLOFF = -16.7;
/** Luminance texels along a side of a grid cell */
const CELL_TEXELS = BLOCK_TEXELS * CELL_BLOCKS;
/** Lanes of a workgroup of the compute build, one per first-level block of a cell */
const GRID_THREADS = CELL_BLOCKS * CELL_BLOCKS;
/** Sums a lane of the compute build keeps per bin: log luminance times weight, and weight */
const GRID_SLOTS = LOCAL_EXPOSURE_BINS * 2;

/**
 * Range of the log2 luminance the auto exposure meters, for the meter the compute build gathers
 * on the side.
 * @internal
 */
export interface LocalExposureMeterRange {
  /** log2 of the luminance floor */
  floor: number;
  min: number;
  max: number;
}

/**
 * Sizes of the textures the local exposure is built in, for an input of a given size.
 * @internal
 */
export interface LocalExposureLayout {
  /** Downscale from the input to the luminance the grid is built from, 2 or 4 */
  downscale: number;
  lumWidth: number;
  lumHeight: number;
  /** Luminance texels along a side of a texel of the blurred luminance */
  blurTexels: number;
  blocksX: number;
  blocksY: number;
  cellsX: number;
  cellsY: number;
  blurWidth: number;
  blurHeight: number;
  /** Fraction of the grid's width and height the input covers; the last cells are partial */
  uvScaleX: number;
  uvScaleY: number;
  /** The same for the blurred luminance */
  blurUvScaleX: number;
  blurUvScaleY: number;
}

/** @internal */
export function getLocalExposureLayout(
  width: number,
  height: number,
  resolution: LocalExposureResolution
): LocalExposureLayout {
  const downscale = resolution === 'half' ? 2 : 4;
  const lumWidth = Math.max(1, Math.ceil(width / downscale));
  const lumHeight = Math.max(1, Math.ceil(height / downscale));
  const blurTexels = BLUR_DOWNSCALE / downscale;
  const blocksX = Math.ceil(lumWidth / BLOCK_TEXELS);
  const blocksY = Math.ceil(lumHeight / BLOCK_TEXELS);
  const cellsX = Math.ceil(blocksX / CELL_BLOCKS);
  const cellsY = Math.ceil(blocksY / CELL_BLOCKS);
  const blurWidth = Math.max(1, Math.ceil(lumWidth / blurTexels));
  const blurHeight = Math.max(1, Math.ceil(lumHeight / blurTexels));
  return {
    downscale,
    lumWidth,
    lumHeight,
    blurTexels,
    blocksX,
    blocksY,
    cellsX,
    cellsY,
    blurWidth,
    blurHeight,
    uvScaleX: lumWidth / (cellsX * CELL_BLOCKS * BLOCK_TEXELS),
    uvScaleY: lumHeight / (cellsY * CELL_BLOCKS * BLOCK_TEXELS),
    blurUvScaleX: lumWidth / (blurWidth * blurTexels),
    blurUvScaleY: lumHeight / (blurHeight * blurTexels)
  };
}

/**
 * Width of the bilateral grid texture: its bins two to a texel (sum of log luminance times
 * weight, sum of weight, then the same for the next bin), side by side as tiles of cellsX.
 * @internal
 */
export function getLocalExposureGridWidth(layout: LocalExposureLayout) {
  return layout.cellsX * (LOCAL_EXPOSURE_BINS / 2);
}

/**
 * Builds the inputs of the local exposure from the scene: a bilateral grid (Chen, Paris & Durand
 * 2007, "Real-time Edge-aware Image Processing with the Bilateral Grid") of the log luminance at
 * half or quarter resolution (cells of 64x64 of its texels, 32 bins, each texel splat linearly into
 * the two bins around it; one bilinear tap at the centre of each 2x2 or 4x4 block of the input)
 * and the log luminance at 1/32 resolution blurred over a share of the view's width. The grid is
 * gathered in two levels, 8x8 texels into a block, 8x8 blocks into a cell, with the sums divided by
 * the texels so that they fit in half floats. The first level keeps a block's bins next to each
 * other, so the texels that gather the same block run together and read it from the cache.
 *
 * With compute shaders the luminance, both levels and the input of the blur are one pass that
 * reads each tap once: a workgroup per cell, a lane per block, each lane with sums of its own per
 * bin in shared memory, which the lanes then add up a bin each. The same pass gathers the auto
 * exposure's meter for every cell, see {@link LocalExposureBuilder.meter}.
 * @internal
 */
export class LocalExposureBuilder {
  private static _programGrid: Nullable<GPUProgram> = null;
  private static _bindgroupGrid: Nullable<BindGroup> = null;
  private static _programLogLum: Nullable<GPUProgram> = null;
  private static _bindgroupLogLum: Nullable<BindGroup> = null;
  private static _programBlocks: Nullable<GPUProgram> = null;
  private static _bindgroupBlocks: Nullable<BindGroup> = null;
  private static _programCells: Nullable<GPUProgram> = null;
  private static _bindgroupCells: Nullable<BindGroup> = null;
  private static _programBlurSetup: Nullable<GPUProgram> = null;
  private static _bindgroupBlurSetup: Nullable<BindGroup> = null;
  private static _programBlur: Nullable<GPUProgram> = null;
  private static _bindgroupBlurH: Nullable<BindGroup> = null;
  private static _bindgroupBlurV: Nullable<BindGroup> = null;
  private readonly _params: Vector4;
  private readonly _params2: Vector4;
  private readonly _params3: Vector4;
  private readonly _params4: Vector4;
  /** Storage textures of the compute build: the grid, copied to the caller's, and the blur's input */
  private _gridStorage: Nullable<Texture2D>;
  private _blurSetupStorage: Nullable<Texture2D>;
  private _meterStorage: Nullable<Texture2D>;
  private _meterBuilt: boolean;
  constructor() {
    this._params = new Vector4();
    this._params2 = new Vector4();
    this._params3 = new Vector4();
    this._params4 = new Vector4();
    this._gridStorage = null;
    this._blurSetupStorage = null;
    this._meterStorage = null;
    this._meterBuilt = false;
  }
  /** Whether the grid is built with compute shaders on the device */
  static usesCompute(device: AbstractDevice) {
    return device.type === 'webgpu';
  }
  /**
   * The auto exposure's meter gathered by the last compute build, until {@link LocalExposureBuilder.build}
   * runs without compute: per grid cell, rgba32f, the sum of the centre-weighted log2 luminance in
   * red and the sum of the weights in green, over every luminance texel of the cell.
   */
  get meter(): Nullable<Texture2D> {
    return this._meterBuilt ? this._meterStorage : null;
  }
  /** Releases the storage textures of the compute build */
  dispose() {
    this._gridStorage?.dispose();
    this._gridStorage = null;
    this._blurSetupStorage?.dispose();
    this._blurSetupStorage = null;
    this._meterStorage?.dispose();
    this._meterStorage = null;
    this._meterBuilt = false;
  }
  /**
   * Renders the grid into `grid` (see {@link getLocalExposureGridWidth}, height cellsY) and the
   * blurred log luminance into `blurred` (blurWidth x blurHeight), both rgba16f.
   * @param device - The device
   * @param draw - Draws a full screen quad into the current framebuffer
   * @param input - The scene, multiplied by `1 / sceneScale`
   * @param sceneScale - What the input is multiplied by to give the scene's luminance units
   * @param kernelSizePercent - Diameter of the blur, in percent of the view's width
   * @param meterRange - Range of the auto exposure's meter, gathered by the compute build
   */
  build(
    device: AbstractDevice,
    draw: () => void,
    input: Texture2D,
    grid: Texture2D,
    blurred: Texture2D,
    layout: LocalExposureLayout,
    sceneScale: number,
    kernelSizePercent: number,
    meterRange: LocalExposureMeterRange
  ) {
    LocalExposureBuilder._prepare(device);
    const pool = device.pool;
    const temps: Texture2D[] = [];
    let blurSetup: Texture2D;
    if (LocalExposureBuilder.usesCompute(device)) {
      blurSetup = this._buildCompute(device, input, grid, layout, sceneScale, meterRange);
    } else {
      this._meterBuilt = false;
      blurSetup = this._buildFragment(device, draw, input, grid, layout, sceneScale, temps);
    }
    const blurMiddle = pool.fetchTemporalTexture2D(
      false,
      'rgba16f',
      layout.blurWidth,
      layout.blurHeight,
      false
    );
    temps.push(blurMiddle);
    // Separable Gaussian over a share of the width: radius = width × percent / 100 / 2
    const radius = Math.min(
      Math.max((layout.blurWidth * Math.max(kernelSizePercent, 0)) / 200, 1e-3),
      BLUR_MAX_RADIUS
    );
    this._params2.setXYZW(layout.blurWidth, layout.blurHeight, radius, Math.ceil(radius));
    this._params.setXYZW(1, 0, 0, 0);
    let bg = LocalExposureBuilder._bindgroupBlurH!;
    bg.setTexture('tex', blurSetup, fetchSampler('clamp_nearest_nomip'));
    bg.setValue('params', this._params);
    bg.setValue('params2', this._params2);
    this._pass(device, draw, blurMiddle, LocalExposureBuilder._programBlur!, bg);
    this._params.setXYZW(0, 1, 0, 0);
    bg = LocalExposureBuilder._bindgroupBlurV!;
    bg.setTexture('tex', blurMiddle, fetchSampler('clamp_nearest_nomip'));
    bg.setValue('params', this._params);
    bg.setValue('params2', this._params2);
    this._pass(device, draw, blurred, LocalExposureBuilder._programBlur!, bg);
    for (const tex of temps) {
      pool.releaseTexture(tex);
    }
  }
  /**
   * The grid and the input of the blur in one compute pass, a workgroup per cell; the grid into
   * `grid` by way of a storage texture.
   * @returns The input of the blur
   */
  private _buildCompute(
    device: AbstractDevice,
    input: Texture2D,
    grid: Texture2D,
    layout: LocalExposureLayout,
    sceneScale: number,
    meterRange: LocalExposureMeterRange
  ): Texture2D {
    LocalExposureBuilder._prepareCompute(device);
    this._gridStorage = this._storage(device, this._gridStorage, 'rgba16f', grid.width, grid.height);
    this._blurSetupStorage = this._storage(
      device,
      this._blurSetupStorage,
      'rgba16f',
      layout.blurWidth,
      layout.blurHeight
    );
    this._meterStorage = this._storage(device, this._meterStorage, 'rgba32f', layout.cellsX, layout.cellsY);
    this._params.setXYZW(1 / input.width, 1 / input.height, sceneScale, layout.downscale);
    this._params2.setXYZW(layout.lumWidth, layout.lumHeight, layout.cellsX, layout.blurTexels);
    this._params3.setXYZW(layout.blurWidth, layout.blurHeight, input.width / Math.max(1, input.height), 0);
    this._params4.setXYZW(meterRange.floor, meterRange.min, meterRange.max, 0);
    const bg = LocalExposureBuilder._bindgroupGrid!;
    bg.setTexture('tex', input, fetchSampler('clamp_linear_nomip'));
    bg.setValue('params', this._params);
    bg.setValue('params2', this._params2);
    bg.setValue('params3', this._params3);
    bg.setValue('params4', this._params4);
    bg.setTexture('grid', this._gridStorage);
    bg.setTexture('blurSetup', this._blurSetupStorage);
    bg.setTexture('meter', this._meterStorage);
    device.setProgram(LocalExposureBuilder._programGrid);
    device.setBindGroup(0, bg);
    device.compute(layout.cellsX, layout.cellsY, 1);
    device.copyTexture2D(this._gridStorage, 0, grid, 0);
    this._meterBuilt = true;
    return this._blurSetupStorage;
  }
  /** A storage texture of the given size, `tex` itself while it fits */
  private _storage(
    device: AbstractDevice,
    tex: Nullable<Texture2D>,
    format: 'rgba16f' | 'rgba32f',
    width: number,
    height: number
  ): Texture2D {
    if (tex && !tex.disposed && tex.width === width && tex.height === height) {
      return tex;
    }
    tex?.dispose();
    const storage = device.createTexture2D(format, width, height, { writable: true, mipmapping: false })!;
    storage.name = 'LocalExposureStorage';
    return storage;
  }
  /**
   * The grid and the input of the blur in fragment passes: the luminance, the two levels of the
   * grid, the input of the blur.
   * @returns The input of the blur, added to `temps` with the other textures to release
   */
  private _buildFragment(
    device: AbstractDevice,
    draw: () => void,
    input: Texture2D,
    grid: Texture2D,
    layout: LocalExposureLayout,
    sceneScale: number,
    temps: Texture2D[]
  ): Texture2D {
    const pool = device.pool;
    const logLum = pool.fetchTemporalTexture2D(false, 'r16f', layout.lumWidth, layout.lumHeight, false);
    const blocks = pool.fetchTemporalTexture2D(
      false,
      'rgba16f',
      layout.blocksX * (LOCAL_EXPOSURE_BINS / 2),
      layout.blocksY,
      false
    );
    const blurSetup = pool.fetchTemporalTexture2D(
      false,
      'rgba16f',
      layout.blurWidth,
      layout.blurHeight,
      false
    );
    temps.push(logLum, blocks, blurSetup);
    // 1. Log luminance at half or quarter resolution: a bilinear tap at the centre of each block
    this._params.setXYZW(1 / input.width, 1 / input.height, sceneScale, layout.downscale);
    let bg = LocalExposureBuilder._bindgroupLogLum!;
    bg.setTexture('tex', input, fetchSampler('clamp_linear_nomip'));
    bg.setValue('params', this._params);
    this._pass(device, draw, logLum, LocalExposureBuilder._programLogLum!, bg);
    // 2. Grid, first level: per bin sums over blocks of 8x8 texels
    this._params.setXYZW(layout.lumWidth, layout.lumHeight, 0, 0);
    bg = LocalExposureBuilder._bindgroupBlocks!;
    bg.setTexture('tex', logLum, fetchSampler('clamp_nearest_nomip'));
    bg.setValue('params', this._params);
    this._pass(device, draw, blocks, LocalExposureBuilder._programBlocks!, bg);
    // 3. Grid, second level: 8x8 blocks into a cell
    this._params.setXYZW(layout.blocksX, layout.blocksY, layout.cellsX, 0);
    bg = LocalExposureBuilder._bindgroupCells!;
    bg.setTexture('tex', blocks, fetchSampler('clamp_nearest_nomip'));
    bg.setValue('params', this._params);
    this._pass(device, draw, grid, LocalExposureBuilder._programCells!, bg);
    // 4. Log of the mean luminance over blocks of 1/32 of the input
    this._params.setXYZW(layout.lumWidth, layout.lumHeight, layout.blurTexels, 0);
    bg = LocalExposureBuilder._bindgroupBlurSetup!;
    bg.setTexture('tex', logLum, fetchSampler('clamp_nearest_nomip'));
    bg.setValue('params', this._params);
    this._pass(device, draw, blurSetup, LocalExposureBuilder._programBlurSetup!, bg);
    return blurSetup;
  }
  private _pass(
    device: AbstractDevice,
    draw: () => void,
    target: Texture2D,
    program: GPUProgram,
    bg: BindGroup
  ) {
    device.setFramebuffer([target]);
    device.setViewport(null);
    device.setScissor(null);
    device.setProgram(program);
    device.setBindGroup(0, bg);
    draw();
  }
  private static _prepare(device: AbstractDevice) {
    if (LocalExposureBuilder._programLogLum) {
      return;
    }
    const vertex = function (this: any, pb: any) {
      this.$inputs.pos = pb.vec2().attrib('position');
      pb.main(function (this: any) {
        this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
      });
    };
    const LOG_RANGE = LOCAL_EXPOSURE_LOG_MAX - LOCAL_EXPOSURE_LOG_MIN;
    const PAIRS = LOCAL_EXPOSURE_BINS / 2;
    LocalExposureBuilder._programLogLum = device.buildRenderProgram({
      vertex,
      fragment(pb) {
        // x, y: 1 / the input's size, z: what the input is multiplied by for scene units,
        // w: input texels along a side of a luminance texel
        this.params = pb.vec4().uniform(0);
        this.tex = pb.tex2D().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.texel = pb.floor(this.$builtins.fragCoord.xy);
          this.$l.uv = pb.mul(pb.mul(pb.add(this.texel, pb.vec2(0.5)), this.params.w), this.params.xy);
          this.$l.rgb = pb.textureSampleLevel(this.tex, this.uv, 0).rgb;
          this.$l.lum = pb.mul(pb.dot(this.rgb, pb.vec3(0.2126, 0.7152, 0.0722)), this.params.z);
          this.$outputs.outColor = pb.vec4(
            pb.max(
              pb.log2(pb.max(this.lum, Math.pow(2, LOCAL_EXPOSURE_LOG_FLOOR))),
              LOCAL_EXPOSURE_LOG_FLOOR
            ),
            0,
            0,
            1
          );
        });
      }
    })!;
    LocalExposureBuilder._programLogLum.name = '@LocalExposureLogLum';
    LocalExposureBuilder._bindgroupLogLum = device.createBindGroup(
      LocalExposureBuilder._programLogLum.bindGroupLayouts[0]
    );
    LocalExposureBuilder._programBlocks = device.buildRenderProgram({
      vertex,
      fragment(pb) {
        // x, y: size of the luminance
        this.params = pb.vec4().uniform(0);
        this.tex = pb.tex2D().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.texel = pb.ivec2(pb.floor(this.$builtins.fragCoord.xy));
          // Two bins to a texel, a block's texels side by side
          this.$l.block = pb.ivec2(pb.div(this.texel.x, pb.int(PAIRS)), this.texel.y);
          this.$l.pair = pb.sub(this.texel.x, pb.mul(this.block.x, pb.int(PAIRS)));
          this.$l.bin0 = pb.float(pb.mul(this.pair, 2));
          this.$l.bin1 = pb.add(this.bin0, 1);
          this.$l.size = pb.ivec2(this.params.xy);
          this.$l.acc = pb.vec4(0);
          this.$for(pb.int('j'), 0, BLOCK_TEXELS, function () {
            this.$for(pb.int('i'), 0, BLOCK_TEXELS, function () {
              this.$l.c = pb.add(pb.mul(this.block, BLOCK_TEXELS), pb.ivec2(this.i, this.j));
              this.$if(
                pb.and(pb.lessThan(this.c.x, this.size.x), pb.lessThan(this.c.y, this.size.y)),
                function () {
                  this.$l.l = pb.textureLoad(this.tex, this.c, 0).r;
                  // Splat into the two bins around the luminance, linearly
                  this.$l.fb = pb.mul(
                    pb.clamp(pb.div(pb.sub(this.l, LOCAL_EXPOSURE_LOG_MIN), LOG_RANGE), 0, 1),
                    LOCAL_EXPOSURE_BINS - 1
                  );
                  this.$l.k0 = pb.floor(this.fb);
                  this.$l.f = pb.sub(this.fb, this.k0);
                  this.$l.k1 = pb.min(pb.add(this.k0, 1), LOCAL_EXPOSURE_BINS - 1);
                  this.$l.w0 = pb.add(
                    this.$choice(pb.equal(this.k0, this.bin0), pb.sub(1, this.f), pb.float(0)),
                    this.$choice(pb.equal(this.k1, this.bin0), this.f, pb.float(0))
                  );
                  this.$l.w1 = pb.add(
                    this.$choice(pb.equal(this.k0, this.bin1), pb.sub(1, this.f), pb.float(0)),
                    this.$choice(pb.equal(this.k1, this.bin1), this.f, pb.float(0))
                  );
                  this.acc = pb.add(
                    this.acc,
                    pb.vec4(pb.mul(this.l, this.w0), this.w0, pb.mul(this.l, this.w1), this.w1)
                  );
                }
              );
            });
          });
          this.$outputs.outColor = pb.div(this.acc, BLOCK_TEXELS * BLOCK_TEXELS);
        });
      }
    })!;
    LocalExposureBuilder._programBlocks.name = '@LocalExposureBlocks';
    LocalExposureBuilder._bindgroupBlocks = device.createBindGroup(
      LocalExposureBuilder._programBlocks.bindGroupLayouts[0]
    );
    LocalExposureBuilder._programCells = device.buildRenderProgram({
      vertex,
      fragment(pb) {
        // x, y: blocks across and down, z: cells across
        this.params = pb.vec4().uniform(0);
        this.tex = pb.tex2D().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.texel = pb.ivec2(pb.floor(this.$builtins.fragCoord.xy));
          this.$l.cellsX = pb.int(this.params.z);
          this.$l.blocksX = pb.int(this.params.x);
          this.$l.blocksY = pb.int(this.params.y);
          this.$l.pair = pb.div(this.texel.x, this.cellsX);
          this.$l.cell = pb.ivec2(pb.sub(this.texel.x, pb.mul(this.pair, this.cellsX)), this.texel.y);
          this.$l.acc = pb.vec4(0);
          this.$for(pb.int('j'), 0, CELL_BLOCKS, function () {
            this.$for(pb.int('i'), 0, CELL_BLOCKS, function () {
              this.$l.b = pb.add(pb.mul(this.cell, CELL_BLOCKS), pb.ivec2(this.i, this.j));
              this.$if(
                pb.and(pb.lessThan(this.b.x, this.blocksX), pb.lessThan(this.b.y, this.blocksY)),
                function () {
                  this.acc = pb.add(
                    this.acc,
                    pb.textureLoad(
                      this.tex,
                      pb.ivec2(pb.add(pb.mul(this.b.x, pb.int(PAIRS)), this.pair), this.b.y),
                      0
                    )
                  );
                }
              );
            });
          });
          this.$outputs.outColor = pb.div(this.acc, CELL_BLOCKS * CELL_BLOCKS);
        });
      }
    })!;
    LocalExposureBuilder._programCells.name = '@LocalExposureCells';
    LocalExposureBuilder._bindgroupCells = device.createBindGroup(
      LocalExposureBuilder._programCells.bindGroupLayouts[0]
    );
    LocalExposureBuilder._programBlurSetup = device.buildRenderProgram({
      vertex,
      fragment(pb) {
        // x, y: size of the luminance, z: its texels along a side of an output texel
        this.params = pb.vec4().uniform(0);
        this.tex = pb.tex2D().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.texel = pb.ivec2(pb.floor(this.$builtins.fragCoord.xy));
          this.$l.size = pb.ivec2(this.params.xy);
          this.$l.n = pb.int(this.params.z);
          this.$l.sum = pb.float(0);
          this.$l.count = pb.float(0);
          this.$for(pb.int('j'), 0, BLUR_TEXELS_MAX, function () {
            this.$for(pb.int('i'), 0, BLUR_TEXELS_MAX, function () {
              this.$l.c = pb.add(pb.mul(this.texel, this.n), pb.ivec2(this.i, this.j));
              this.$if(
                pb.and(
                  pb.and(pb.lessThan(this.i, this.n), pb.lessThan(this.j, this.n)),
                  pb.and(pb.lessThan(this.c.x, this.size.x), pb.lessThan(this.c.y, this.size.y))
                ),
                function () {
                  this.sum = pb.add(this.sum, pb.exp2(pb.textureLoad(this.tex, this.c, 0).r));
                  this.count = pb.add(this.count, 1);
                }
              );
            });
          });
          // The log of the mean luminance, not the mean of its log
          this.$l.mean = pb.div(this.sum, pb.max(this.count, 1));
          this.$outputs.outColor = pb.vec4(
            pb.log2(pb.max(this.mean, Math.pow(2, LOCAL_EXPOSURE_LOG_FLOOR))),
            0,
            0,
            1
          );
        });
      }
    })!;
    LocalExposureBuilder._programBlurSetup.name = '@LocalExposureBlurSetup';
    LocalExposureBuilder._bindgroupBlurSetup = device.createBindGroup(
      LocalExposureBuilder._programBlurSetup.bindGroupLayouts[0]
    );
    LocalExposureBuilder._programBlur = device.buildRenderProgram({
      vertex,
      fragment(pb) {
        // x, y: direction of the blur
        this.params = pb.vec4().uniform(0);
        // x, y: size, z: radius, w: whole texels of the radius
        this.params2 = pb.vec4().uniform(0);
        this.tex = pb.tex2D().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.texel = pb.ivec2(pb.floor(this.$builtins.fragCoord.xy));
          this.$l.dir = pb.ivec2(this.params.xy);
          this.$l.maxCoord = pb.sub(pb.ivec2(this.params2.xy), pb.ivec2(1));
          this.$l.reach = pb.int(this.params2.w);
          this.$l.sum = pb.float(0);
          this.$l.weightSum = pb.float(0);
          this.$for(pb.int('k'), -BLUR_MAX_RADIUS, BLUR_MAX_RADIUS + 1, function () {
            this.$if(pb.lessThanEqual(pb.abs(this.k), this.reach), function () {
              this.$l.x = pb.div(pb.float(this.k), this.params2.z);
              this.$l.w = pb.exp(pb.mul(this.x, this.x, BLUR_FALLOFF));
              this.$l.c = pb.clamp(pb.add(this.texel, pb.mul(this.dir, this.k)), pb.ivec2(0), this.maxCoord);
              this.sum = pb.add(this.sum, pb.mul(pb.textureLoad(this.tex, this.c, 0).r, this.w));
              this.weightSum = pb.add(this.weightSum, this.w);
            });
          });
          this.$outputs.outColor = pb.vec4(pb.div(this.sum, pb.max(this.weightSum, 1e-6)), 0, 0, 1);
        });
      }
    })!;
    LocalExposureBuilder._programBlur.name = '@LocalExposureBlur';
    LocalExposureBuilder._bindgroupBlurH = device.createBindGroup(
      LocalExposureBuilder._programBlur.bindGroupLayouts[0]
    );
    LocalExposureBuilder._bindgroupBlurV = device.createBindGroup(
      LocalExposureBuilder._programBlur.bindGroupLayouts[0]
    );
  }
  private static _prepareCompute(device: AbstractDevice) {
    if (LocalExposureBuilder._programGrid) {
      return;
    }
    const LOG_RANGE = LOCAL_EXPOSURE_LOG_MAX - LOCAL_EXPOSURE_LOG_MIN;
    const PAIRS = LOCAL_EXPOSURE_BINS / 2;
    /** Quads of 2x2 texels along a side of a block */
    const QUADS = BLOCK_TEXELS / 2;
    /** Most lanes along a side of a texel of the blurred luminance */
    const BLUR_LANES_MAX = BLUR_TEXELS_MAX / BLOCK_TEXELS;
    LocalExposureBuilder._programGrid = device.buildComputeProgram({
      label: 'LocalExposureGrid',
      workgroupSize: [CELL_BLOCKS, CELL_BLOCKS, 1],
      compute(pb) {
        const addTo = (scope: PBInsideFunctionScope, index: PBShaderExp, value: PBShaderExp) => {
          scope.hist.setAt(index, pb.add(scope.hist.at(index), value));
        };
        // x, y: 1 / the input's size, z: what the input is multiplied by for scene units,
        // w: input texels along a side of a luminance texel
        this.params = pb.vec4().uniform(0);
        // x, y: size of the luminance, z: grid cells across, w: luminance texels along a side of
        // a texel of the blurred luminance
        this.params2 = pb.vec4().uniform(0);
        // x, y: size of the blurred luminance, z: aspect ratio of the input
        this.params3 = pb.vec4().uniform(0);
        // x: log2 of the meter's luminance floor, y, z: range of its log2
        this.params4 = pb.vec4().uniform(0);
        this.tex = pb.tex2D().uniform(0);
        this.grid = pb.texStorage2D.rgba16float().storage(0);
        this.blurSetup = pb.texStorage2D.rgba16float().storage(0);
        this.meter = pb.texStorage2D.rgba32float().storage(0);
        // Each lane's own sums, slot 2k the log luminance times weight of bin k and slot 2k + 1
        // the weight, slot-major so that the lanes at a slot fall in different banks. Then the
        // totals of the lanes. GRID_SLOTS and GRID_THREADS are equal: a lane adds up a slot
        this.hist = pb.float[GRID_SLOTS * GRID_THREADS]().workgroup();
        pb.main(function () {
          this.$l.lane = pb.ivec2(this.$builtins.localInvocationId.xy);
          this.$l.t = pb.add(pb.mul(this.lane.y, CELL_BLOCKS), this.lane.x);
          this.$l.cell = pb.ivec2(this.$builtins.workGroupId.xy);
          this.$l.size = pb.ivec2(this.params2.xy);
          this.$l.origin = pb.add(pb.mul(this.cell, CELL_TEXELS), pb.mul(this.lane, BLOCK_TEXELS));
          this.$for(pb.int('s'), 0, GRID_SLOTS, function () {
            this.hist.setAt(pb.add(pb.mul(this.s, GRID_THREADS), this.t), 0);
          });
          this.$l.blurSum = pb.float(0);
          this.$l.blurCount = pb.float(0);
          this.$l.meterSum = pb.float(0);
          this.$l.meterWeight = pb.float(0);
          // The lane's block 2x2 texels at a time, their taps issued together
          this.$for(pb.int('q'), 0, QUADS * QUADS, function () {
            this.$l.qy = pb.div(this.q, QUADS);
            this.$l.quadOrigin = pb.add(
              this.origin,
              pb.mul(pb.ivec2(pb.sub(this.q, pb.mul(this.qy, QUADS)), this.qy), 2)
            );
            for (let j = 0; j < 4; j++) {
              this.$l[`c${j}`] = pb.add(this.quadOrigin, pb.ivec2(j & 1, j >> 1));
              // A bilinear tap at the centre of the texel's block of the input
              this.$l[`uv${j}`] = pb.mul(
                pb.mul(pb.add(pb.vec2(this[`c${j}`]), pb.vec2(0.5)), this.params.w),
                this.params.xy
              );
              this.$l[`rgb${j}`] = pb.textureSampleLevel(this.tex, this[`uv${j}`], 0).rgb;
            }
            for (let j = 0; j < 4; j++) {
              this.$if(pb.all(pb.lessThan(this[`c${j}`], this.size)), function () {
                this.$l.lum = pb.mul(pb.dot(this[`rgb${j}`], pb.vec3(0.2126, 0.7152, 0.0722)), this.params.z);
                this.$l.l = pb.max(
                  pb.log2(pb.max(this.lum, Math.pow(2, LOCAL_EXPOSURE_LOG_FLOOR))),
                  LOCAL_EXPOSURE_LOG_FLOOR
                );
                // Splat into the two bins around the luminance, linearly
                this.$l.fb = pb.mul(
                  pb.clamp(pb.div(pb.sub(this.l, LOCAL_EXPOSURE_LOG_MIN), LOG_RANGE), 0, 1),
                  LOCAL_EXPOSURE_BINS - 1
                );
                this.$l.k0 = pb.int(pb.floor(this.fb));
                this.$l.f = pb.sub(this.fb, pb.float(this.k0));
                this.$l.w0 = pb.sub(1, this.f);
                this.$l.a0 = pb.add(pb.mul(this.k0, 2 * GRID_THREADS), this.t);
                this.$l.a1 = pb.add(
                  pb.mul(pb.min(pb.add(this.k0, 1), pb.int(LOCAL_EXPOSURE_BINS - 1)), 2 * GRID_THREADS),
                  this.t
                );
                addTo(this, this.a0, pb.mul(this.l, this.w0));
                addTo(this, pb.add(this.a0, GRID_THREADS), this.w0);
                addTo(this, this.a1, pb.mul(this.l, this.f));
                addTo(this, pb.add(this.a1, GRID_THREADS), this.f);
                this.blurSum = pb.add(this.blurSum, pb.exp2(this.l));
                this.blurCount = pb.add(this.blurCount, 1);
                // The meter: centre-weighted, about three times as much in the middle of the view
                // as at its sides
                this.$l.d = pb.mul(pb.sub(this[`uv${j}`], pb.vec2(0.5)), pb.vec2(this.params3.z, 1));
                this.$l.w = pb.exp(pb.neg(pb.dot(this.d, this.d)));
                this.meterSum = pb.add(
                  this.meterSum,
                  pb.mul(pb.clamp(pb.max(this.l, this.params4.x), this.params4.y, this.params4.z), this.w)
                );
                this.meterWeight = pb.add(this.meterWeight, this.w);
              });
            }
          });
          pb.workgroupBarrier();
          // Slot t over the lanes, each lane starting at its own so that they read different banks
          this.$l.total = pb.float(0);
          this.$for(pb.int('u'), 0, GRID_THREADS, function () {
            this.$l.v = pb.add(this.u, this.t);
            this.$l.idx = this.$choice(
              pb.greaterThanEqual(this.v, GRID_THREADS),
              pb.sub(this.v, GRID_THREADS),
              this.v
            );
            this.total = pb.add(this.total, this.hist.at(pb.add(pb.mul(this.t, GRID_THREADS), this.idx)));
          });
          pb.workgroupBarrier();
          this.hist.setAt(this.t, this.total);
          this.hist.setAt(pb.add(this.t, GRID_THREADS), this.blurSum);
          this.hist.setAt(pb.add(this.t, GRID_THREADS * 2), this.blurCount);
          this.hist.setAt(pb.add(this.t, GRID_THREADS * 3), this.meterSum);
          this.hist.setAt(pb.add(this.t, GRID_THREADS * 4), this.meterWeight);
          pb.workgroupBarrier();
          // The cell's texel of each pair of bins, divided by the texels of a cell
          this.$if(pb.lessThan(this.t, PAIRS), function () {
            this.$l.k = pb.mul(this.t, 4);
            pb.textureStore(
              this.grid,
              pb.uvec2(
                pb.uint(pb.add(pb.mul(this.t, pb.int(this.params2.z)), this.cell.x)),
                pb.uint(this.cell.y)
              ),
              pb.div(
                pb.vec4(
                  this.hist.at(this.k),
                  this.hist.at(pb.add(this.k, 1)),
                  this.hist.at(pb.add(this.k, 2)),
                  this.hist.at(pb.add(this.k, 3))
                ),
                CELL_TEXELS * CELL_TEXELS
              )
            );
          });
          // The log of the mean luminance over a texel of the blurred luminance, from its lanes
          this.$l.span = pb.div(pb.int(this.params2.w), BLOCK_TEXELS);
          this.$l.blurTexel = pb.div(this.lane, pb.ivec2(this.span));
          this.$if(
            pb.and(
              pb.equal(pb.mul(this.blurTexel.x, this.span), this.lane.x),
              pb.equal(pb.mul(this.blurTexel.y, this.span), this.lane.y)
            ),
            function () {
              this.$l.sum = pb.float(0);
              this.$l.count = pb.float(0);
              this.$for(pb.int('dy'), 0, BLUR_LANES_MAX, function () {
                this.$for(pb.int('dx'), 0, BLUR_LANES_MAX, function () {
                  this.$if(
                    pb.and(pb.lessThan(this.dx, this.span), pb.lessThan(this.dy, this.span)),
                    function () {
                      this.$l.idx = pb.add(
                        pb.mul(pb.add(this.lane.y, this.dy), CELL_BLOCKS),
                        this.lane.x,
                        this.dx
                      );
                      this.sum = pb.add(this.sum, this.hist.at(pb.add(this.idx, GRID_THREADS)));
                      this.count = pb.add(this.count, this.hist.at(pb.add(this.idx, GRID_THREADS * 2)));
                    }
                  );
                });
              });
              this.$l.dst = pb.add(
                pb.mul(this.cell, pb.ivec2(pb.div(pb.int(CELL_BLOCKS), this.span))),
                this.blurTexel
              );
              this.$if(
                pb.and(
                  pb.lessThan(this.dst.x, pb.int(this.params3.x)),
                  pb.lessThan(this.dst.y, pb.int(this.params3.y))
                ),
                function () {
                  // The log of the mean luminance, not the mean of its log
                  this.$l.mean = pb.div(this.sum, pb.max(this.count, 1));
                  pb.textureStore(
                    this.blurSetup,
                    pb.uvec2(this.dst),
                    pb.vec4(pb.log2(pb.max(this.mean, Math.pow(2, LOCAL_EXPOSURE_LOG_FLOOR))), 0, 0, 1)
                  );
                }
              );
            }
          );
          this.$if(pb.equal(this.t, GRID_THREADS - 1), function () {
            this.$l.sum = pb.float(0);
            this.$l.weight = pb.float(0);
            this.$for(pb.int('u'), 0, GRID_THREADS, function () {
              this.sum = pb.add(this.sum, this.hist.at(pb.add(this.u, GRID_THREADS * 3)));
              this.weight = pb.add(this.weight, this.hist.at(pb.add(this.u, GRID_THREADS * 4)));
            });
            pb.textureStore(this.meter, pb.uvec2(this.cell), pb.vec4(this.sum, this.weight, 0, 0));
          });
        });
      }
    })!;
    LocalExposureBuilder._programGrid.name = '@LocalExposureGrid';
    LocalExposureBuilder._bindgroupGrid = device.createBindGroup(
      LocalExposureBuilder._programGrid.bindGroupLayouts[0]
    );
  }
}
