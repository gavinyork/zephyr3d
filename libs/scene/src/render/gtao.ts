import type {
  AbstractDevice,
  BindGroup,
  FrameBuffer,
  GPUProgram,
  PBGlobalScope,
  RenderStateSet,
  Texture2D,
  TextureFormat
} from '@zephyr3d/device';
import type { Nullable } from '@zephyr3d/base';
import { DEPTH_COMPARE_FARTHER, DEPTH_FARTHEST, Matrix4x4, Vector4 } from '@zephyr3d/base';
import { ShaderHelper } from '../material/shader/helper';
import type { DrawContext } from './drawable';
import { drawFullscreenQuad } from './fullscreenquad';
import { RenderGraphExecutor } from './rendergraph/executor';
import { fetchSampler } from '../utility/misc';

/**
 * Quality of the GTAO horizon search, see {@link Camera.SSAOQuality}.
 *
 * - `low`: one slice of two steps per side, searched at half resolution and upsampled by depth.
 * - `medium`: two slices of two steps, at full resolution.
 * - `high`: three slices of three steps, at full resolution.
 *
 * `auto` picks `low` while the result accumulates its per-frame noise over time (motion vectors
 * available, which TAA turns on) and `medium` otherwise.
 * @public
 */
export type GTAOQuality = 'auto' | 'low' | 'medium' | 'high';

/** Settings of one GTAO render, taken from the camera. @internal */
export interface GTAOSettings {
  /** World-space occlusion radius in metres. */
  radius: number;
  /** Exponent applied to the visibility: values above 1 deepen the occlusion. */
  intensity: number;
  /**
   * Sine of the elevation above the tangent plane below which an occluder does not count, in the
   * range 0..1; hides the self-occlusion of coarsely tessellated curved surfaces.
   */
  bias: number;
  /**
   * Thin occluder compensation in the range 0..1: weighs depth differences more in the falloff, so
   * that thin objects in front of a surface (poles, foliage) occlude less of what lies behind them.
   */
  thickness: number;
  /** Quality of the horizon search. */
  quality: GTAOQuality;
}

/**
 * Slices per pixel, steps per side of each slice and whether the search runs at half resolution,
 * per quality level.
 */
const QUALITY_SETTINGS: Record<Exclude<GTAOQuality, 'auto'>, [number, number, boolean]> = {
  low: [1, 2, true],
  medium: [2, 2, false],
  high: [3, 3, false]
};
/**
 * Relative depth difference at which a half resolution sample counts half as much in the upsample:
 * past a few times this it belongs to another surface.
 */
const UPSAMPLE_DEPTH_TOLERANCE = 0.03;
/**
 * Hard cap on the screen-space search radius, in pixels.
 *
 * @remarks
 * A performance guard: a surface close to the near plane would otherwise search across the whole
 * screen. The falloff keeps using the world-space radius.
 */
const MAX_RADIUS_PIXELS = 256;
/**
 * Steps shorter than this many pixels sample the center pixel's own depth and carry no information,
 * so the step distribution starts here (XeGTAO `pixelTooCloseThreshold`).
 */
const PIXEL_TOO_CLOSE = 1.3;
/**
 * Offset subtracted from log2 of the step length to pick the depth pyramid level: steps within
 * about 10 pixels read full resolution depth, each doubling of the distance one level further up
 * (XeGTAO `DepthMIPSamplingOffset`).
 */
const DEPTH_MIP_OFFSET = 3.3;
/** Highest depth pyramid level read; past it the pyramid is too coarse to tell occluders apart. */
const MAX_DEPTH_MIP = 5;
/** Share of the radius over which an occluder's contribution falls off to nothing (XeGTAO). */
const FALLOFF_RANGE = 0.615;
/** Weight of the center pixel in the denoiser; intermediate passes blur harder (XeGTAO). */
const DENOISE_BETA = 1.2;
/**
 * Visibility is kept divided by this until the final denoise (XeGTAO XE_GTAO_OCCLUSION_TERM_SCALE).
 * A single slice of an open surface can come out above 1, the slices of the neighbours averaging
 * it back to 1; clamped to 1 in the 8-bit target before that, open surfaces would come out dark,
 * the more so the fewer slices there are.
 */
const OCCLUSION_TERM_SCALE = 1.5;
/** Side of the tile the Hilbert curve noise repeats over, in pixels. */
const HILBERT_SIZE = 64;
/** Index stride between frames along the R2 sequence (XeGTAO: found to work best with 64x64). */
const HILBERT_FRAME_STRIDE = 288;
/** The R2 low-discrepancy sequence, see extremelearning.com.au/unreasonable-effectiveness-of-quasirandom-sequences */
const R2_X = 0.7548776662466927;
const R2_Y = 0.5698402909980532;
/** Share of the current frame in the temporal accumulation, about 16 frames of history. */
const TEMPORAL_BLEND = 0.125;
/**
 * Relative depth difference past which a history sample is taken for another surface. Loose
 * enough for the depth change of a moving camera or object from one frame to the next.
 */
const TEMPORAL_DEPTH_TOLERANCE = 0.1;

/**
 * Ground Truth Ambient Occlusion (Jimenez et al. 2016), after Intel's XeGTAO.
 *
 * @remarks
 * Searches the horizon on either side of the pixel along a few screen-space slices and integrates
 * the cosine-weighted visible arc analytically. Normals come from the depth buffer and the search
 * reads the Hi-Z pyramid past the first few pixels, which keeps large radii cache friendly.
 * The slice directions change every frame and the result is accumulated over time before a 3x3
 * edge-aware filter, as UE's GTAO does: TAA alone cannot average the noise away, its neighbourhood
 * clamp holds the history to the noisy current frame.
 *
 * Runs before the light pass, which reads the result through the light bind group: materials
 * darken their indirect light with it, and the lights casting no shadow, see
 * {@link ShaderHelper.sampleScreenAO}.
 *
 * @internal
 */
export class GTAORenderer {
  /** Accumulated visibility and the linear depth it belongs to, kept for the next frame. */
  static readonly historyFormat: TextureFormat = 'rg16f';
  /** Format of the visibility the light pass reads. */
  static readonly outputFormat: TextureFormat = 'r8unorm';
  private static readonly _programs: Map<string, GPUProgram> = new Map();
  private static readonly _bindGroups: Map<string, BindGroup> = new Map();
  private static _renderStateAO: Nullable<RenderStateSet> = null;
  private static _renderStateFull: Nullable<RenderStateSet> = null;
  /** Whether the device can keep the history the noise is accumulated in. */
  static supportsTemporal(device: AbstractDevice) {
    return device.getDeviceCaps().textureCaps.supportHalfFloatColorBuffer;
  }
  /**
   * Slices, steps per side and whether the search runs at half resolution for a quality; `auto`
   * stands for `low` when the noise is accumulated over time. Half resolution passes the depth on
   * to the upsample in a half float target, without which it stays at the render size.
   */
  private static _resolveQuality(
    device: AbstractDevice,
    quality: GTAOQuality,
    temporal: boolean
  ): [number, number, boolean] {
    const resolved = quality === 'auto' ? (temporal ? 'low' : 'medium') : quality;
    const [slices, steps, half] = QUALITY_SETTINGS[resolved] ?? QUALITY_SETTINGS.medium;
    return [slices, steps, half && this.supportsTemporal(device)];
  }
  /**
   * Size the search, the accumulation and the history run at for a render size: half of it on the
   * `low` quality, every pixel of a 2x2 block taking the occlusion found at its first pixel.
   */
  static getWorkingSize(
    device: AbstractDevice,
    quality: GTAOQuality,
    temporal: boolean,
    width: number,
    height: number
  ) {
    const half = this._resolveQuality(device, quality, temporal)[2];
    return half ? { width: (width + 1) >> 1, height: (height + 1) >> 1 } : { width, height };
  }
  /**
   * Renders the ambient occlusion into `output`, a single channel target of the render size.
   *
   * @param depthAttachment - Scene depth: the search runs only where geometry was drawn.
   * @param motionTexture - Motion vectors; without them nothing accumulates over time.
   * @param prevHistory - The history kept by the previous frame, if any.
   * @returns The history to keep for the next frame, or null without temporal accumulation. The
   *   caller owns it and releases it to the pool.
   */
  static render(
    ctx: DrawContext,
    settings: GTAOSettings,
    linearDepthTexture: Texture2D,
    depthAttachment: Texture2D,
    hiZ: Nullable<Texture2D>,
    motionTexture: Nullable<Texture2D>,
    prevHistory: Nullable<Texture2D>,
    output: FrameBuffer
  ): Nullable<Texture2D> {
    const device = ctx.device;
    const camera = ctx.camera;
    const width = depthAttachment.width;
    const height = depthAttachment.height;
    const temporal = !!motionTexture;
    const [slices, steps, half] = this._resolveQuality(device, settings.quality, temporal);
    const { width: workWidth, height: workHeight } = this.getWorkingSize(
      device,
      settings.quality,
      temporal,
      width,
      height
    );
    const ortho = !camera.isPerspective();
    // Offscreen targets: flipped on WebGPU as the post effects are, so that uv * size is the pixel
    // the depth prepass wrote and the light pass reads back at the same fragment position
    const flip = device.type === 'webgpu' ? 1 : 0;
    this._prepareRenderStates(device);

    // Projection the depth prepass drew with, see ShaderHelper.setCameraUniforms
    const proj = new Matrix4x4(camera.getProjectionMatrix());
    if (ctx.motionVectors) {
      const jitter = camera.jitterValue;
      proj[8] += jitter.x;
      proj[9] += jitter.y;
    }
    const invProj = Matrix4x4.invert(proj);
    const near = camera.getNearPlane();
    const far = camera.getFarPlane();
    // View-space xy of a pixel: (ndc * mul + add) * depth for a perspective projection,
    // ndc * mul + add + depth * k for an orthographic one.
    const viewMul = ortho
      ? new Vector4(1 / proj[0], 1 / proj[5], -proj[12] / proj[0], -proj[13] / proj[5])
      : new Vector4(1 / proj[0], 1 / proj[5], proj[8] / proj[0], proj[9] / proj[5]);
    // Orthographic depth is affine in clip z: depth = clipZ * a + b
    const viewK = new Vector4(proj[8] / proj[0], proj[9] / proj[5], -invProj[10], -invProj[14]);
    // A fixed pattern when nothing accumulates it: noise changing every frame would only flicker
    const frame = temporal ? device.frameInfo.frameCounter % 64 : 0;
    const maxMip = hiZ ? Math.min(hiZ.mipLevelCount - 1, MAX_DEPTH_MIP) : 0;
    const size = new Vector4(width, height, 1 / width, 1 / height);
    const workSize = new Vector4(workWidth, workHeight, 1 / workWidth, 1 / workHeight);
    const radius = Math.max(settings.radius, 1e-4);
    const falloffRange = FALLOFF_RANGE * radius;
    const falloffFrom = radius - falloffRange;
    const bias = Math.min(1, Math.max(0, settings.bias));
    const thickness = Math.min(1, Math.max(0, settings.thickness));

    let aoTex = device.pool.fetchTemporalTexture2D(false, 'rg8unorm', workWidth, workHeight, false);
    let historyTex: Nullable<Texture2D> = null;
    device.pushDeviceStates();
    try {
      device.setViewport(null);
      device.setScissor(null);
      // Horizon search, only where geometry was drawn: by the depth test at full resolution, by
      // the depth itself at half resolution, which has no depth buffer of its size
      if (half) {
        device.setFramebuffer([aoTex]);
      } else {
        device.setFramebuffer([aoTex], depthAttachment);
      }
      device.clearFrameBuffer(new Vector4(1 / OCCLUSION_TERM_SCALE, 1, 1, 1), null, null);
      const aoKey = `ao:${slices}:${steps}:${ortho ? 1 : 0}:${hiZ ? 1 : 0}:${half ? 1 : 0}`;
      const aoProgram = this._getProgram(ctx, aoKey, () =>
        this._createAOProgram(ctx, slices, steps, ortho, !!hiZ, half)
      );
      const aoBindGroup = this._bindGroups.get(aoKey)!;
      aoBindGroup.setValue('flip', flip);
      aoBindGroup.setTexture('linearDepthTex', linearDepthTexture, fetchSampler('clamp_nearest_nomip'));
      if (hiZ) {
        aoBindGroup.setTexture('hiZTex', hiZ, fetchSampler('clamp_nearest'));
        aoBindGroup.setValue('hiZSize', new Vector4(hiZ.width, hiZ.height, maxMip, 0));
      }
      aoBindGroup.setValue('size', size);
      if (half) {
        aoBindGroup.setValue('workSize', workSize);
      }
      aoBindGroup.setValue('viewMul', viewMul);
      aoBindGroup.setValue('viewK', viewK);
      aoBindGroup.setValue('nearFar', new Vector4(near, far, 0, 0));
      aoBindGroup.setValue(
        'params0',
        new Vector4(
          radius,
          -1 / falloffRange,
          falloffFrom / falloffRange + 1,
          Math.max(0, settings.intensity)
        )
      );
      aoBindGroup.setValue(
        'params1',
        new Vector4(
          Math.asin(bias),
          thickness,
          (frame * HILBERT_FRAME_STRIDE * R2_X) % 1,
          (frame * HILBERT_FRAME_STRIDE * R2_Y) % 1
        )
      );
      aoBindGroup.setTexture('hilbertTex', getHilbertLUT(ctx), fetchSampler('clamp_nearest_nomip'));
      device.setProgram(aoProgram);
      device.setBindGroup(0, aoBindGroup);
      RenderGraphExecutor.profileScope('GTAO:Search', () =>
        drawFullscreenQuad(half ? this._renderStateFull! : this._renderStateAO!)
      );

      if (temporal) {
        // Accumulation over time, for the denoiser and for the next frame
        const accTex = device.pool.fetchTemporalTexture2D(false, 'rg8unorm', workWidth, workHeight, false);
        historyTex = device.pool.fetchTemporalTexture2D(
          false,
          this.historyFormat,
          workWidth,
          workHeight,
          false
        );
        const history =
          prevHistory && prevHistory.width === workWidth && prevHistory.height === workHeight
            ? prevHistory
            : null;
        device.setFramebuffer([accTex, historyTex]);
        const key = `temporal:${history ? 1 : 0}:${half ? 1 : 0}`;
        const program = this._getProgram(ctx, key, () => this._createTemporalProgram(ctx, !!history, half));
        const bindGroup = this._bindGroups.get(key)!;
        bindGroup.setValue('flip', flip);
        bindGroup.setTexture('aoTex', aoTex, fetchSampler('clamp_nearest_nomip'));
        bindGroup.setTexture('linearDepthTex', linearDepthTexture, fetchSampler('clamp_nearest_nomip'));
        if (history) {
          bindGroup.setTexture('motionTex', motionTexture, fetchSampler('clamp_nearest_nomip'));
          bindGroup.setTexture('historyTex', history, fetchSampler('clamp_nearest_nomip'));
        }
        bindGroup.setValue('size', workSize);
        if (half) {
          bindGroup.setValue('fullSize', size);
        }
        bindGroup.setValue('params', new Vector4(TEMPORAL_BLEND, TEMPORAL_DEPTH_TOLERANCE, 0, 0));
        device.setProgram(program);
        device.setBindGroup(0, bindGroup);
        RenderGraphExecutor.profileScope('GTAO:Temporal', () => drawFullscreenQuad(this._renderStateFull!));
        device.pool.releaseTexture(aoTex);
        aoTex = accTex;
      } else {
        // Without accumulation the fixed noise pattern takes a harder blur
        const tmpTex = device.pool.fetchTemporalTexture2D(false, 'rg8unorm', workWidth, workHeight, false);
        device.setFramebuffer([tmpTex]);
        const key = 'denoise:0';
        const program = this._getProgram(ctx, key, () => this._createDenoiseProgram(ctx, false, false));
        const bindGroup = this._bindGroups.get(key)!;
        bindGroup.setValue('flip', flip);
        bindGroup.setTexture('aoTex', aoTex, fetchSampler('clamp_nearest_nomip'));
        bindGroup.setValue('size', workSize);
        device.setProgram(program);
        device.setBindGroup(0, bindGroup);
        RenderGraphExecutor.profileScope('GTAO:Denoise', () => drawFullscreenQuad(this._renderStateFull!));
        device.pool.releaseTexture(aoTex);
        aoTex = tmpTex;
      }
      // Final denoise pass, into the output unless it still has to be upsampled
      // With the depth each sample was found at, for the upsample to compare against
      const denoisedTex = half
        ? device.pool.fetchTemporalTexture2D(false, 'rg16f', workWidth, workHeight, false)
        : null;
      device.setFramebuffer(denoisedTex ? [denoisedTex] : output);
      const key = `denoise:1:${half ? 1 : 0}`;
      const program = this._getProgram(ctx, key, () => this._createDenoiseProgram(ctx, true, half));
      const bindGroup = this._bindGroups.get(key)!;
      bindGroup.setValue('flip', flip);
      bindGroup.setTexture('aoTex', aoTex, fetchSampler('clamp_nearest_nomip'));
      bindGroup.setValue('size', workSize);
      if (half) {
        bindGroup.setTexture('linearDepthTex', linearDepthTexture, fetchSampler('clamp_nearest_nomip'));
        bindGroup.setValue('fullSize', size);
      }
      device.setProgram(program);
      device.setBindGroup(0, bindGroup);
      RenderGraphExecutor.profileScope('GTAO:Denoise', () => drawFullscreenQuad(this._renderStateFull!));
      if (denoisedTex) {
        device.pool.releaseTexture(aoTex);
        aoTex = denoisedTex;
        // Up to the render size, each pixel from the half resolution samples on its own surface
        device.setFramebuffer(output);
        const key = 'upsample';
        const program = this._getProgram(ctx, key, () => this._createUpsampleProgram(ctx));
        const bindGroup = this._bindGroups.get(key)!;
        bindGroup.setValue('flip', flip);
        bindGroup.setTexture('aoTex', aoTex, fetchSampler('clamp_nearest_nomip'));
        bindGroup.setTexture('linearDepthTex', linearDepthTexture, fetchSampler('clamp_nearest_nomip'));
        bindGroup.setValue('size', size);
        bindGroup.setValue('workSize', workSize);
        bindGroup.setValue('tolerance', 1 / UPSAMPLE_DEPTH_TOLERANCE);
        device.setProgram(program);
        device.setBindGroup(0, bindGroup);
        RenderGraphExecutor.profileScope('GTAO:Upsample', () => drawFullscreenQuad(this._renderStateFull!));
      }
    } finally {
      device.popDeviceStates();
      device.pool.releaseTexture(aoTex);
    }
    return historyTex;
  }

  private static _prepareRenderStates(device: AbstractDevice) {
    if (!this._renderStateAO) {
      // The fullscreen quad sits at the far plane: it passes only where geometry was drawn
      this._renderStateAO = device.createRenderStateSet();
      this._renderStateAO
        .useDepthState()
        .enableTest(true)
        .enableWrite(false)
        .setCompareFunc(DEPTH_COMPARE_FARTHER);
      this._renderStateAO.useRasterizerState().setCullMode('none');
      this._renderStateFull = device.createRenderStateSet();
      this._renderStateFull.useDepthState().enableTest(false).enableWrite(false);
      this._renderStateFull.useRasterizerState().setCullMode('none');
    }
  }
  private static _getProgram(ctx: DrawContext, key: string, create: () => GPUProgram) {
    let program = this._programs.get(key);
    if (!program) {
      program = create();
      program.name = `@GTAO_${key}`;
      this._programs.set(key, program);
      this._bindGroups.set(key, ctx.device.createBindGroup(program.bindGroupLayouts[0]));
    }
    return program;
  }
  private static _createAOProgram(
    ctx: DrawContext,
    slices: number,
    steps: number,
    ortho: boolean,
    hiZ: boolean,
    half: boolean
  ) {
    // Neighbours the normal and the denoiser's edges are taken from: the adjacent pixels of the
    // target, two pixels apart at half resolution
    const d = half ? 2 : 1;
    return ctx.device.buildRenderProgram({
      vertex() {
        fullscreenVertex(this);
      },
      fragment(pb) {
        this.linearDepthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.hilbertTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        if (hiZ) {
          this.hiZTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
          this.hiZSize = pb.vec4().uniform(0);
        }
        // Render size; the target's at half resolution
        this.size = pb.vec4().uniform(0);
        if (half) {
          this.workSize = pb.vec4().uniform(0);
        }
        this.viewMul = pb.vec4().uniform(0);
        this.viewK = pb.vec4().uniform(0);
        this.nearFar = pb.vec4().uniform(0);
        this.params0 = pb.vec4().uniform(0);
        this.params1 = pb.vec4().uniform(0);
        this.$outputs.outColor = pb.vec4();
        // View depth (distance along the view axis) from the prepass linear depth
        pb.func('linearToView', [pb.float('linear')], function () {
          if (ortho) {
            const device = ShaderHelper.linearNormalizedToNonLinearDepth(this, this.linear, this.nearFar.xy);
            this.$return(
              pb.add(pb.mul(ShaderHelper.deviceDepthToClipZ(this, device), this.viewK.z), this.viewK.w)
            );
          } else {
            this.$return(pb.mul(this.linear, this.nearFar.y));
          }
        });
        // View depth from a device depth read from the Hi-Z pyramid
        pb.func('deviceToView', [pb.float('depth')], function () {
          if (ortho) {
            this.$return(
              pb.add(pb.mul(ShaderHelper.deviceDepthToClipZ(this, this.depth), this.viewK.z), this.viewK.w)
            );
          } else {
            this.$return(ShaderHelper.nonLinearDepthToLinear(this, this.depth, this.nearFar.xy));
          }
        });
        pb.func('loadView', [pb.ivec2('pix')], function () {
          this.$return(this.linearToView(pb.textureLoad(this.linearDepthTex, this.pix, 0).r));
        });
        // Position in a view space with +z pointing away from the camera, y up, as XeGTAO's
        pb.func('viewPos', [pb.vec2('uv'), pb.float('depth')], function () {
          this.$l.ndc = pb.sub(pb.mul(this.uv, 2), pb.vec2(1));
          this.$l.xy = pb.add(pb.mul(this.ndc, this.viewMul.xy), this.viewMul.zw);
          if (ortho) {
            this.xy = pb.add(this.xy, pb.mul(this.viewK.xy, this.depth));
          } else {
            this.xy = pb.mul(this.xy, this.depth);
          }
          this.$return(pb.vec3(this.xy, this.depth));
        });
        // View depth at a pixel position of the search, from the pyramid level for its distance
        pb.func('tapDepth', [pb.vec2('pos'), pb.float('mip')], function () {
          this.$l.pc = pb.clamp(this.pos, pb.vec2(0), pb.sub(this.size.xy, pb.vec2(1)));
          if (hiZ) {
            this.$if(pb.lessThan(this.mip, 0.5), function () {
              this.$return(this.loadView(pb.ivec2(this.pc)));
            });
            this.$l.mipSize = pb.max(
              pb.floor(pb.mul(this.hiZSize.xy, pb.exp2(pb.neg(this.mip)))),
              pb.vec2(1)
            );
            this.$l.q = pb.min(
              pb.floor(pb.mul(pb.mul(pb.add(this.pc, pb.vec2(0.5)), this.size.zw), this.mipSize)),
              pb.sub(this.mipSize, pb.vec2(1))
            );
            this.$return(
              this.deviceToView(pb.textureLoad(this.hiZTex, pb.ivec2(this.q), pb.int(this.mip)).r)
            );
          } else {
            this.$return(this.loadView(pb.ivec2(this.pc)));
          }
        });
        // XeGTAO packing: two bits per edge, left/right/up/down
        pb.func('packEdges', [pb.vec4('edges')], function () {
          this.$l.e = pb.floor(
            pb.add(pb.mul(pb.clamp(this.edges, pb.vec4(0), pb.vec4(1)), 2.9), pb.vec4(0.5))
          );
          this.$return(pb.dot(this.e, pb.vec4(64 / 255, 16 / 255, 4 / 255, 1 / 255)));
        });
        pb.main(function () {
          // The pixel of the render size worked on: at half resolution the first of each 2x2
          // block, which the upsample takes the result for (as UE's downsampled GTAO does)
          if (half) {
            this.$l.workPix = pb.floor(pb.mul(this.$inputs.uv, this.workSize.xy));
            this.$l.pixF = pb.min(pb.mul(this.workPix, 2), pb.sub(this.size.xy, pb.vec2(1)));
          } else {
            this.$l.pixF = pb.floor(pb.mul(this.$inputs.uv, this.size.xy));
            this.$l.workPix = this.pixF;
          }
          this.$l.pix = pb.ivec2(this.pixF);
          this.$l.maxPix = pb.ivec2(pb.sub(this.size.xy, pb.vec2(1)));
          this.$l.uv = pb.mul(pb.add(this.pixF, pb.vec2(0.5)), this.size.zw);
          this.$l.dC = this.loadView(this.pix);
          this.$l.dL = this.loadView(pb.max(pb.sub(this.pix, pb.ivec2(d, 0)), pb.ivec2(0)));
          this.$l.dR = this.loadView(pb.min(pb.add(this.pix, pb.ivec2(d, 0)), this.maxPix));
          this.$l.dU = this.loadView(pb.min(pb.add(this.pix, pb.ivec2(0, d)), this.maxPix));
          this.$l.dD = this.loadView(pb.max(pb.sub(this.pix, pb.ivec2(0, d)), pb.ivec2(0)));
          // Depth discontinuities, tolerant of slopes (XeGTAO CalculateEdges)
          this.$l.edges = pb.sub(pb.vec4(this.dL, this.dR, this.dU, this.dD), pb.vec4(this.dC));
          this.$l.slopeLR = pb.mul(pb.sub(this.edges.y, this.edges.x), 0.5);
          this.$l.slopeUD = pb.mul(pb.sub(this.edges.w, this.edges.z), 0.5);
          this.$l.edgesSloped = pb.add(
            this.edges,
            pb.vec4(this.slopeLR, pb.neg(this.slopeLR), this.slopeUD, pb.neg(this.slopeUD))
          );
          this.edges = pb.min(pb.abs(this.edges), pb.abs(this.edgesSloped));
          this.edges = pb.clamp(
            pb.sub(pb.vec4(1.25), pb.div(this.edges, pb.mul(this.dC, 0.011))),
            pb.vec4(0),
            pb.vec4(1)
          );
          this.$l.packedEdges = this.packEdges(this.edges);
          // Normal from the neighbours on the same surface (XeGTAO CalculateNormal)
          this.$l.P = this.viewPos(this.uv, this.dC);
          this.$l.vL = pb.normalize(
            pb.sub(this.viewPos(pb.sub(this.uv, pb.vec2(pb.mul(this.size.z, d), 0)), this.dL), this.P)
          );
          this.$l.vR = pb.normalize(
            pb.sub(this.viewPos(pb.add(this.uv, pb.vec2(pb.mul(this.size.z, d), 0)), this.dR), this.P)
          );
          this.$l.vU = pb.normalize(
            pb.sub(this.viewPos(pb.add(this.uv, pb.vec2(0, pb.mul(this.size.w, d))), this.dU), this.P)
          );
          this.$l.vD = pb.normalize(
            pb.sub(this.viewPos(pb.sub(this.uv, pb.vec2(0, pb.mul(this.size.w, d))), this.dD), this.P)
          );
          this.$l.accepted = pb.clamp(
            pb.add(
              pb.vec4(
                pb.mul(this.edges.x, this.edges.z),
                pb.mul(this.edges.z, this.edges.y),
                pb.mul(this.edges.y, this.edges.w),
                pb.mul(this.edges.w, this.edges.x)
              ),
              pb.vec4(0.01)
            ),
            pb.vec4(0),
            pb.vec4(1)
          );
          this.$l.N = pb.normalize(
            pb.add(
              pb.mul(pb.cross(this.vL, this.vU), this.accepted.x),
              pb.mul(pb.cross(this.vU, this.vR), this.accepted.y),
              pb.mul(pb.cross(this.vR, this.vD), this.accepted.z),
              pb.mul(pb.cross(this.vD, this.vL), this.accepted.w)
            )
          );
          this.$l.V = pb.normalize(pb.neg(this.P));
          // View-space size of a pixel at the center's depth
          this.$l.pixelSize = pb.mul(this.viewMul.x, pb.mul(this.size.z, 2));
          if (!ortho) {
            this.pixelSize = pb.mul(this.pixelSize, this.dC);
          }
          this.$l.screenRadius = pb.div(this.params0.x, this.pixelSize);
          this.$l.visibility = pb.float(1);
          // A radius under a pixel or so finds nothing but the pixel itself. Nothing is drawn where
          // the prepass left its clear value, the far plane: the depth test sees to that at full
          // resolution, this at half resolution.
          this.$l.search = pb.greaterThanEqual(this.screenRadius, PIXEL_TOO_CLOSE);
          if (half) {
            this.search = pb.and(
              this.search,
              pb.lessThan(pb.textureLoad(this.linearDepthTex, this.pix, 0).r, 1)
            );
          }
          this.$if(this.search, function () {
            // Fade out where the radius covers only a few pixels
            this.visibility = pb.mul(pb.clamp(pb.div(pb.sub(10, this.screenRadius), 100), 0, 1), 0.5);
            this.screenRadius = pb.min(this.screenRadius, MAX_RADIUS_PIXELS);
            this.$l.minS = pb.div(PIXEL_TOO_CLOSE, this.screenRadius);
            // Slice angle and step offset: the R2 sequence along a Hilbert curve over 64x64 pixels,
            // offset per frame (XeGTAO SpatioTemporalNoise)
            this.$l.hilbertPix = pb.sub(
              this.workPix,
              pb.mul(pb.floor(pb.div(this.workPix, HILBERT_SIZE)), HILBERT_SIZE)
            );
            this.$l.hilbert = pb.textureLoad(this.hilbertTex, pb.ivec2(this.hilbertPix), 0).r;
            this.$l.noise = pb.fract(
              pb.add(pb.vec2(0.5), pb.mul(pb.vec2(R2_X, R2_Y), this.hilbert), this.params1.zw)
            );
            this.$l.noiseSlice = this.noise.x;
            this.$l.noiseSample = this.noise.y;
            this.$for(pb.int('slice'), 0, slices, function () {
              this.$l.phi = pb.mul(pb.div(pb.add(pb.float(this.slice), this.noiseSlice), slices), Math.PI);
              this.$l.cosPhi = pb.cos(this.phi);
              this.$l.sinPhi = pb.sin(this.phi);
              this.$l.omega = pb.mul(pb.vec2(this.cosPhi, this.sinPhi), this.screenRadius);
              this.$l.dir = pb.vec3(this.cosPhi, this.sinPhi, 0);
              this.$l.orthoDir = pb.sub(this.dir, pb.mul(this.V, pb.dot(this.dir, this.V)));
              this.$l.axis = pb.normalize(pb.cross(this.orthoDir, this.V));
              this.$l.projN = pb.sub(this.N, pb.mul(this.axis, pb.dot(this.N, this.axis)));
              this.$l.signN = pb.sign(pb.dot(this.orthoDir, this.projN));
              this.$l.projNLength = pb.length(this.projN);
              this.$l.cosN = pb.clamp(
                pb.div(pb.dot(this.projN, this.V), pb.max(this.projNLength, 1e-6)),
                0,
                1
              );
              this.$l.n = pb.mul(this.signN, pb.acos(this.cosN));
              this.$l.lowCos0 = pb.cos(pb.add(this.n, Math.PI / 2));
              this.$l.lowCos1 = pb.cos(pb.sub(this.n, Math.PI / 2));
              this.$l.horizonCos0 = this.lowCos0;
              this.$l.horizonCos1 = this.lowCos1;
              this.$for(pb.int('step'), 0, steps, function () {
                this.$l.stepNoise = pb.fract(
                  pb.add(
                    this.noiseSample,
                    pb.mul(pb.add(pb.float(this.slice), pb.mul(pb.float(this.step), steps)), 0.6180339887)
                  )
                );
                this.$l.s = pb.div(pb.add(pb.float(this.step), this.stepNoise), steps);
                this.s = pb.add(pb.mul(this.s, this.s), this.minS);
                this.$l.offset = pb.mul(this.omega, this.s);
                this.$l.mip = pb.clamp(
                  pb.floor(pb.add(pb.sub(pb.log2(pb.length(this.offset)), DEPTH_MIP_OFFSET), 0.5)),
                  0,
                  hiZ ? this.hiZSize.z : 0
                );
                this.offset = pb.floor(pb.add(this.offset, pb.vec2(0.5)));
                this.$l.pos0 = pb.add(this.pixF, this.offset);
                this.$l.pos1 = pb.sub(this.pixF, this.offset);
                this.$l.delta0 = pb.sub(
                  this.viewPos(
                    pb.mul(pb.add(this.pos0, pb.vec2(0.5)), this.size.zw),
                    this.tapDepth(this.pos0, this.mip)
                  ),
                  this.P
                );
                this.$l.delta1 = pb.sub(
                  this.viewPos(
                    pb.mul(pb.add(this.pos1, pb.vec2(0.5)), this.size.zw),
                    this.tapDepth(this.pos1, this.mip)
                  ),
                  this.P
                );
                this.$l.dist0 = pb.max(pb.length(this.delta0), 1e-6);
                this.$l.dist1 = pb.max(pb.length(this.delta1), 1e-6);
                // Thin occluder compensation: depth differences count more in the falloff
                this.$l.thick = pb.add(1, this.params1.y);
                this.$l.weight0 = pb.clamp(
                  pb.add(
                    pb.mul(
                      pb.length(pb.vec3(this.delta0.xy, pb.mul(this.delta0.z, this.thick))),
                      this.params0.y
                    ),
                    this.params0.z
                  ),
                  0,
                  1
                );
                this.$l.weight1 = pb.clamp(
                  pb.add(
                    pb.mul(
                      pb.length(pb.vec3(this.delta1.xy, pb.mul(this.delta1.z, this.thick))),
                      this.params0.y
                    ),
                    this.params0.z
                  ),
                  0,
                  1
                );
                this.$l.shc0 = pb.mix(
                  this.lowCos0,
                  pb.div(pb.dot(this.delta0, this.V), this.dist0),
                  this.weight0
                );
                this.$l.shc1 = pb.mix(
                  this.lowCos1,
                  pb.div(pb.dot(this.delta1, this.V), this.dist1),
                  this.weight1
                );
                this.horizonCos0 = pb.max(this.horizonCos0, this.shc0);
                this.horizonCos1 = pb.max(this.horizonCos1, this.shc1);
              });
              this.projNLength = pb.mix(this.projNLength, 1, 0.05);
              this.$l.h0 = pb.neg(pb.acos(pb.clamp(this.horizonCos1, -1, 1)));
              this.$l.h1 = pb.acos(pb.clamp(this.horizonCos0, -1, 1));
              this.h0 = pb.add(this.n, pb.clamp(pb.sub(this.h0, this.n), -Math.PI / 2, Math.PI / 2));
              this.h1 = pb.add(this.n, pb.clamp(pb.sub(this.h1, this.n), -Math.PI / 2, Math.PI / 2));
              // Bias: horizons this close above the tangent plane do not occlude
              this.h0 = pb.max(pb.sub(this.n, Math.PI / 2), pb.sub(this.h0, this.params1.x));
              this.h1 = pb.min(pb.add(this.n, Math.PI / 2), pb.add(this.h1, this.params1.x));
              this.$l.sinN = pb.sin(this.n);
              this.$l.arc0 = pb.div(
                pb.sub(
                  pb.add(this.cosN, pb.mul(pb.mul(this.h0, 2), this.sinN)),
                  pb.cos(pb.sub(pb.mul(this.h0, 2), this.n))
                ),
                4
              );
              this.$l.arc1 = pb.div(
                pb.sub(
                  pb.add(this.cosN, pb.mul(pb.mul(this.h1, 2), this.sinN)),
                  pb.cos(pb.sub(pb.mul(this.h1, 2), this.n))
                ),
                4
              );
              this.visibility = pb.add(
                this.visibility,
                pb.mul(this.projNLength, pb.add(this.arc0, this.arc1))
              );
            });
            this.visibility = pb.div(this.visibility, slices);
            this.visibility = pb.max(pb.pow(pb.max(this.visibility, 0), this.params0.w), 0.03);
          });
          this.$outputs.outColor = pb.vec4(
            pb.clamp(pb.div(this.visibility, OCCLUSION_TERM_SCALE), 0, 1),
            this.packedEdges,
            0,
            1
          );
        });
      }
    })!;
  }
  private static _createTemporalProgram(ctx: DrawContext, hasHistory: boolean, half: boolean) {
    return ctx.device.buildRenderProgram({
      vertex() {
        fullscreenVertex(this);
      },
      fragment(pb) {
        this.aoTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.linearDepthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        if (hasHistory) {
          this.motionTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
          this.historyTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        }
        // Size of the target; the render size too at half resolution
        this.size = pb.vec4().uniform(0);
        if (half) {
          this.fullSize = pb.vec4().uniform(0);
        }
        this.params = pb.vec4().uniform(0);
        // Order agrees with the framebuffer: denoiser input, then history
        this.$outputs.outAO = pb.vec4();
        this.$outputs.outHistory = pb.vec4();
        pb.main(function () {
          this.$l.pixF = pb.floor(pb.mul(this.$inputs.uv, this.size.xy));
          this.$l.pix = pb.ivec2(this.pixF);
          this.$l.maxPix = pb.ivec2(pb.sub(this.size.xy, pb.vec2(1)));
          // Depth and motion of the pixel the search worked on, see _createAOProgram
          this.$l.fullPix = half
            ? pb.ivec2(pb.min(pb.mul(this.pixF, 2), pb.sub(this.fullSize.xy, pb.vec2(1))))
            : this.pix;
          this.$l.c = pb.textureLoad(this.aoTex, this.pix, 0).xy;
          this.$l.depth = pb.textureLoad(this.linearDepthTex, this.fullPix, 0).r;
          this.$l.result = this.c.x;
          if (hasHistory) {
            // Range of this frame's noisy values around the pixel: the history is held to it, which
            // lets it average the noise while dropping what no longer matches
            this.$l.minAO = this.c.x;
            this.$l.maxAO = this.c.x;
            for (let y = -1; y <= 1; y++) {
              for (let x = -1; x <= 1; x++) {
                if (x === 0 && y === 0) {
                  continue;
                }
                this.$l[`n${x + 1}${y + 1}`] = pb.textureLoad(
                  this.aoTex,
                  pb.clamp(pb.add(this.pix, pb.ivec2(x, y)), pb.ivec2(0), this.maxPix),
                  0
                ).x;
                this.minAO = pb.min(this.minAO, this[`n${x + 1}${y + 1}`]);
                this.maxAO = pb.max(this.maxAO, this[`n${x + 1}${y + 1}`]);
              }
            }
            this.$l.velocity = pb.textureLoad(this.motionTex, this.fullPix, 0).xy;
            // Pixels opted out of TAA carry no motion
            this.$if(
              pb.or(pb.lessThan(this.velocity.x, 5e4), pb.lessThan(this.velocity.y, 5e4)),
              function () {
                // Bilinear history at the previous position, from the taps on the same surface
                this.$l.prevPos = pb.sub(
                  pb.sub(pb.add(this.pixF, pb.vec2(0.5)), pb.mul(this.velocity, this.size.xy)),
                  pb.vec2(0.5)
                );
                this.$l.base = pb.floor(this.prevPos);
                this.$l.f = pb.sub(this.prevPos, this.base);
                this.$l.sum = pb.float(0);
                this.$l.weightSum = pb.float(0);
                this.$l.q = pb.vec2();
                this.$l.h = pb.vec2();
                this.$l.w = pb.float();
                for (let y = 0; y <= 1; y++) {
                  for (let x = 0; x <= 1; x++) {
                    this.q = pb.add(this.base, pb.vec2(x, y));
                    this.h = pb.textureLoad(
                      this.historyTex,
                      pb.clamp(pb.ivec2(this.q), pb.ivec2(0), this.maxPix),
                      0
                    ).xy;
                    this.w = pb.mul(x ? this.f.x : pb.sub(1, this.f.x), y ? this.f.y : pb.sub(1, this.f.y));
                    // Outside the previous frame
                    this.w = pb.mul(
                      this.w,
                      pb.step(0, this.q.x),
                      pb.step(0, this.q.y),
                      pb.step(this.q.x, pb.sub(this.size.x, 1)),
                      pb.step(this.q.y, pb.sub(this.size.y, 1))
                    );
                    // Another surface: disocclusion
                    this.w = pb.mul(
                      this.w,
                      pb.step(pb.abs(pb.sub(this.h.y, this.depth)), pb.mul(this.depth, this.params.y))
                    );
                    this.sum = pb.add(this.sum, pb.mul(this.h.x, this.w));
                    this.weightSum = pb.add(this.weightSum, this.w);
                  }
                }
                this.$if(pb.greaterThan(this.weightSum, 0.01), function () {
                  this.$l.historyAO = pb.clamp(pb.div(this.sum, this.weightSum), this.minAO, this.maxAO);
                  this.result = pb.mix(this.historyAO, this.c.x, this.params.x);
                });
              }
            );
          }
          this.$outputs.outAO = pb.vec4(this.result, this.c.y, 0, 1);
          this.$outputs.outHistory = pb.vec4(this.result, this.depth, 0, 1);
        });
      }
    })!;
  }
  /**
   * Bilateral upsample from half resolution: each pixel blends the half resolution samples
   * bilinearly around it, each weighed down by how far the depth it was found at is from the
   * pixel's, so that the occlusion of one surface does not bleed onto another across a depth edge.
   */
  private static _createUpsampleProgram(ctx: DrawContext) {
    return ctx.device.buildRenderProgram({
      vertex() {
        fullscreenVertex(this);
      },
      fragment(pb) {
        this.aoTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.linearDepthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.size = pb.vec4().uniform(0);
        this.workSize = pb.vec4().uniform(0);
        this.tolerance = pb.float().uniform(0);
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$l.pixF = pb.floor(pb.mul(this.$inputs.uv, this.size.xy));
          this.$l.depth = pb.textureLoad(this.linearDepthTex, pb.ivec2(this.pixF), 0).r;
          this.$l.invDepth = pb.div(this.tolerance, pb.max(this.depth, 1e-6));
          this.$l.maxWork = pb.sub(this.workSize.xy, pb.vec2(1));
          // Sample q was found at pixel 2q, so this pixel sits at q = pixel / 2 among them
          this.$l.pos = pb.mul(this.pixF, 0.5);
          this.$l.base = pb.floor(this.pos);
          this.$l.f = pb.sub(this.pos, this.base);
          this.$l.sum = pb.float(0);
          this.$l.weightSum = pb.float(0);
          this.$l.s = pb.vec2();
          this.$l.w = pb.float();
          this.$l.rel = pb.float();
          for (let y = 0; y <= 1; y++) {
            for (let x = 0; x <= 1; x++) {
              // Visibility and the depth it was found at
              this.s = pb.textureLoad(
                this.aoTex,
                pb.ivec2(pb.min(pb.add(this.base, pb.vec2(x, y)), this.maxWork)),
                0
              ).rg;
              this.rel = pb.mul(pb.abs(pb.sub(this.s.y, this.depth)), this.invDepth);
              // Never quite zero: a pixel on no sample's surface takes the nearest one in depth
              this.w = pb.div(
                pb.mul(x ? this.f.x : pb.sub(1, this.f.x), y ? this.f.y : pb.sub(1, this.f.y)),
                pb.add(1, pb.mul(this.rel, this.rel))
              );
              this.sum = pb.add(this.sum, pb.mul(this.s.x, this.w));
              this.weightSum = pb.add(this.weightSum, this.w);
            }
          }
          this.$outputs.outColor = pb.vec4(pb.div(this.sum, pb.max(this.weightSum, 1e-8)), 0, 0, 1);
        });
      }
    })!;
  }
  /**
   * The XeGTAO edge-aware 3x3 filter. With `withDepth`, at half resolution ahead of the upsample,
   * it passes on the linear depth of the pixel each sample was found at alongside the visibility.
   */
  private static _createDenoiseProgram(ctx: DrawContext, final: boolean, withDepth: boolean) {
    return ctx.device.buildRenderProgram({
      vertex() {
        fullscreenVertex(this);
      },
      fragment(pb) {
        this.aoTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.size = pb.vec4().uniform(0);
        if (withDepth) {
          this.linearDepthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
          this.fullSize = pb.vec4().uniform(0);
        }
        this.$outputs.outColor = pb.vec4();
        pb.func('unpackEdges', [pb.float('packed')], function () {
          this.$l.v = pb.floor(pb.mul(this.packed, 255.5));
          this.$l.l = pb.floor(pb.div(this.v, 64));
          this.v = pb.sub(this.v, pb.mul(this.l, 64));
          this.$l.r = pb.floor(pb.div(this.v, 16));
          this.v = pb.sub(this.v, pb.mul(this.r, 16));
          this.$l.u = pb.floor(pb.div(this.v, 4));
          this.v = pb.sub(this.v, pb.mul(this.u, 4));
          this.$return(pb.clamp(pb.div(pb.vec4(this.l, this.r, this.u, this.v), 3), pb.vec4(0), pb.vec4(1)));
        });
        pb.func('load', [pb.ivec2('pix'), pb.ivec2('offset')], function () {
          this.$return(
            pb.textureLoad(
              this.aoTex,
              pb.clamp(
                pb.add(this.pix, this.offset),
                pb.ivec2(0),
                pb.ivec2(pb.sub(this.size.xy, pb.vec2(1)))
              ),
              0
            ).rg
          );
        });
        pb.main(function () {
          this.$l.pix = pb.ivec2(pb.floor(pb.mul(this.$inputs.uv, this.size.xy)));
          this.$l.c = this.load(this.pix, pb.ivec2(0, 0));
          this.$l.l = this.load(this.pix, pb.ivec2(-1, 0));
          this.$l.r = this.load(this.pix, pb.ivec2(1, 0));
          this.$l.u = this.load(this.pix, pb.ivec2(0, 1));
          this.$l.d = this.load(this.pix, pb.ivec2(0, -1));
          this.$l.ul = this.load(this.pix, pb.ivec2(-1, 1));
          this.$l.ur = this.load(this.pix, pb.ivec2(1, 1));
          this.$l.dl = this.load(this.pix, pb.ivec2(-1, -1));
          this.$l.dr = this.load(this.pix, pb.ivec2(1, -1));
          this.$l.eC = this.unpackEdges(this.c.y);
          this.$l.eL = this.unpackEdges(this.l.y);
          this.$l.eR = this.unpackEdges(this.r.y);
          this.$l.eU = this.unpackEdges(this.u.y);
          this.$l.eD = this.unpackEdges(this.d.y);
          // Symmetric edges, and a little leak where a pixel is cut off on all sides (XeGTAO)
          this.eC = pb.mul(this.eC, pb.vec4(this.eL.y, this.eR.x, this.eU.w, this.eD.z));
          this.$l.edginess = pb.mul(
            pb.div(pb.clamp(pb.sub(1.5, pb.dot(this.eC, pb.vec4(1))), 0, 1), 1.5),
            0.5
          );
          this.eC = pb.clamp(pb.add(this.eC, pb.vec4(this.edginess)), pb.vec4(0), pb.vec4(1));
          this.$l.wUL = pb.mul(pb.add(pb.mul(this.eC.x, this.eL.z), pb.mul(this.eC.z, this.eU.x)), 0.425);
          this.$l.wUR = pb.mul(pb.add(pb.mul(this.eC.z, this.eU.y), pb.mul(this.eC.y, this.eR.z)), 0.425);
          this.$l.wDL = pb.mul(pb.add(pb.mul(this.eC.w, this.eD.x), pb.mul(this.eC.x, this.eL.w)), 0.425);
          this.$l.wDR = pb.mul(pb.add(pb.mul(this.eC.y, this.eR.w), pb.mul(this.eC.w, this.eD.y)), 0.425);
          const beta = final ? DENOISE_BETA : DENOISE_BETA / 5;
          this.$l.sum = pb.add(
            pb.mul(this.c.x, beta),
            pb.dot(pb.vec4(this.l.x, this.r.x, this.u.x, this.d.x), this.eC),
            pb.dot(
              pb.vec4(this.ul.x, this.ur.x, this.dl.x, this.dr.x),
              pb.vec4(this.wUL, this.wUR, this.wDL, this.wDR)
            )
          );
          this.$l.weight = pb.add(
            beta,
            pb.dot(this.eC, pb.vec4(1)),
            pb.add(pb.add(this.wUL, this.wUR), pb.add(this.wDL, this.wDR))
          );
          this.$l.ao = pb.div(this.sum, this.weight);
          if (final) {
            this.ao = pb.clamp(pb.mul(this.ao, OCCLUSION_TERM_SCALE), 0, 1);
          }
          if (withDepth) {
            this.$l.depth = pb.textureLoad(
              this.linearDepthTex,
              pb.ivec2(pb.min(pb.mul(pb.vec2(this.pix), 2), pb.sub(this.fullSize.xy, pb.vec2(1)))),
              0
            ).r;
            this.$outputs.outColor = pb.vec4(this.ao, this.depth, 0, 1);
          } else {
            // The edges go on to the next pass; the light pass reads the visibility alone
            this.$outputs.outColor = pb.vec4(this.ao, final ? 0 : this.c.y, 0, 1);
          }
        });
      }
    })!;
  }
}

let hilbertLUT: Nullable<Texture2D> = null;

/** Index of a pixel along the Hilbert curve filling the noise tile (XeGTAO HilbertIndex). */
function hilbertIndex(x: number, y: number) {
  let index = 0;
  for (let level = HILBERT_SIZE / 2; level > 0; level >>= 1) {
    const regionX = (x & level) > 0 ? 1 : 0;
    const regionY = (y & level) > 0 ? 1 : 0;
    index += level * level * ((3 * regionX) ^ regionY);
    if (regionY === 0) {
      if (regionX === 1) {
        x = HILBERT_SIZE - 1 - x;
        y = HILBERT_SIZE - 1 - y;
      }
      const t = x;
      x = y;
      y = t;
    }
  }
  return index;
}

/** Hilbert curve index of every pixel of the noise tile. */
function getHilbertLUT(ctx: DrawContext) {
  if (!hilbertLUT) {
    const data = new Float32Array(HILBERT_SIZE * HILBERT_SIZE);
    for (let y = 0; y < HILBERT_SIZE; y++) {
      for (let x = 0; x < HILBERT_SIZE; x++) {
        data[y * HILBERT_SIZE + x] = hilbertIndex(x, y);
      }
    }
    hilbertLUT = ctx.device.createTexture2D('r32f', HILBERT_SIZE, HILBERT_SIZE, {
      mipmapping: false,
      samplerOptions: { minFilter: 'nearest', magFilter: 'nearest', mipFilter: 'none' }
    })!;
    hilbertLUT.name = 'GTAOHilbertLUT';
    hilbertLUT.update(data, 0, 0, HILBERT_SIZE, HILBERT_SIZE);
  }
  return hilbertLUT;
}

/** Fullscreen quad at the far plane, with uv flipped as the post effects flip it. */
function fullscreenVertex(scope: PBGlobalScope) {
  const pb = scope.$builder;
  scope.flip = pb.int().uniform(0);
  scope.$inputs.pos = pb.vec2().attrib('position');
  scope.$outputs.uv = pb.vec2();
  pb.main(function () {
    this.$builtins.position = pb.vec4(this.$inputs.pos, DEPTH_FARTHEST, 1);
    this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos.xy, 0.5), pb.vec2(0.5));
    this.$if(pb.notEqual(this.flip, 0), function () {
      this.$builtins.position.y = pb.neg(this.$builtins.position.y);
    });
  });
}
