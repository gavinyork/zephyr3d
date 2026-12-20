import type { Nullable } from '@zephyr3d/base';
import { Vector2 } from '@zephyr3d/base';
import { AbstractPostEffect, PostEffectLayer } from './posteffect';
import { linearToGamma } from '../shaders/misc';
import type {
  AbstractDevice,
  BindGroup,
  GPUProgram,
  PBInsideFunctionScope,
  PBShaderExp,
  Texture2D
} from '@zephyr3d/device';
import type { DrawContext } from '../render';
import { fetchSampler } from '../utility/misc';

/**
 * Saturation, contrast and hue of a linear colour in [0, 1], clamped to [0, 1]. The hue is a
 * rotation in radians.
 * @internal
 */
export function applyColorAdjust(
  scope: PBInsideFunctionScope,
  color: PBShaderExp,
  saturation: PBShaderExp,
  contrast: PBShaderExp,
  hue: PBShaderExp
): PBShaderExp {
  const pb = scope.$builder;
  pb.func(
    'Z_applyColorAdjust',
    [pb.vec3('color'), pb.float('saturation'), pb.float('contrast'), pb.float('hue')],
    function () {
      this.$l.luma = pb.dot(this.color, pb.vec3(0.299, 0.587, 0.114));
      // A local: parameters are read-only
      this.$l.c = pb.mix(pb.vec3(this.luma), this.color, this.saturation);
      // Contrast pivots on sRGB-encoded 0.5 (linear ~0.21, near mid-grey). Pivoting on linear
      // 0.5 -- a bright value, sRGB ~0.74 -- pulled nearly the whole frame darker and clipped
      // linear values below 0.5 - 0.5 / contrast to black (0.041 at contrast 1.09, which
      // took out shadows and the sky). In sRGB the clip point at 1.09 is linear 0.0032.
      // Exact transfer functions: the cheap pow-only encode is far off near black, which
      // is the range this is meant to protect.
      this.$if(pb.notEqual(this.contrast, 1), function () {
        this.$l.enc = pb.max(this.c, pb.vec3(0));
        this.enc = pb.mix(
          pb.mul(this.enc, 12.92),
          pb.sub(pb.mul(pb.pow(this.enc, pb.vec3(1 / 2.4)), 1.055), pb.vec3(0.055)),
          pb.step(pb.vec3(0.0031308), this.enc)
        );
        this.enc = pb.max(
          pb.add(pb.mul(pb.sub(this.enc, pb.vec3(0.5)), this.contrast), pb.vec3(0.5)),
          pb.vec3(0)
        );
        // mix by step rather than select: WebGL2 has no per-component ternary
        this.c = pb.mix(
          pb.div(this.enc, 12.92),
          pb.pow(pb.div(pb.add(this.enc, pb.vec3(0.055)), 1.055), pb.vec3(2.4)),
          pb.step(pb.vec3(0.04045), this.enc)
        );
      });

      this.$l.cosHue = pb.cos(this.hue);
      this.$l.sinHue = pb.sin(this.hue);
      this.$l.r = pb.dot(
        this.c,
        pb.vec3(
          pb.add(pb.add(0.299, pb.mul(0.701, this.cosHue)), pb.mul(0.168, this.sinHue)),
          pb.add(pb.sub(0.587, pb.mul(0.587, this.cosHue)), pb.mul(0.33, this.sinHue)),
          pb.sub(pb.sub(0.114, pb.mul(0.114, this.cosHue)), pb.mul(0.497, this.sinHue))
        )
      );
      this.$l.g = pb.dot(
        this.c,
        pb.vec3(
          pb.sub(pb.sub(0.299, pb.mul(0.299, this.cosHue)), pb.mul(0.328, this.sinHue)),
          pb.add(pb.add(0.587, pb.mul(0.413, this.cosHue)), pb.mul(0.035, this.sinHue)),
          pb.add(pb.sub(0.114, pb.mul(0.114, this.cosHue)), pb.mul(0.292, this.sinHue))
        )
      );
      this.$l.b = pb.dot(
        this.c,
        pb.vec3(
          pb.add(pb.sub(0.299, pb.mul(0.3, this.cosHue)), pb.mul(1.25, this.sinHue)),
          pb.sub(pb.sub(0.587, pb.mul(0.588, this.cosHue)), pb.mul(1.05, this.sinHue)),
          pb.sub(pb.add(0.114, pb.mul(0.886, this.cosHue)), pb.mul(0.203, this.sinHue))
        )
      );
      this.$return(pb.clamp(pb.vec3(this.r, this.g, this.b), pb.vec3(0), pb.vec3(1)));
    }
  );
  return pb.getGlobalScope().Z_applyColorAdjust(color, saturation, contrast, hue) as PBShaderExp;
}

/**
 * Color adjustment post effect with optional sharpen.
 *
 * @remarks
 * Directly after a tone mapping pass that takes it over (see `Tonemap.colorAdjust`), the
 * adjustment runs in that pass while both are enabled, and the sharpening works on the HDR colour
 * before the curve.
 * @public
 */
export class ColorAdjust extends AbstractPostEffect {
  private static _program: Nullable<GPUProgram> = null;
  private static _bindgroup: Nullable<BindGroup> = null;
  private readonly _invTexSize: Vector2;
  private _saturation: number;
  private _contrast: number;
  private _hue: number;
  private _sharpen: number;
  private _mergedInto: Nullable<AbstractPostEffect>;
  /**
   * Creates an instance of color adjust post effect.
   */
  constructor() {
    super();
    // End layer: the display chain runs after the TAA resolve (see Camera.setupPostEffects).
    this._layer = PostEffectLayer.end;
    this._invTexSize = new Vector2();
    this._saturation = 1;
    this._contrast = 1;
    this._hue = 0;
    this._sharpen = 0;
    this._mergedInto = null;
  }
  /**
   * The effect whose pass carries out this one while both are enabled, see
   * `Tonemap.colorAdjust`.
   * @internal
   */
  get mergedInto() {
    return this._mergedInto;
  }
  set mergedInto(val: Nullable<AbstractPostEffect>) {
    this._mergedInto = val;
  }
  /** {@inheritDoc AbstractPostEffect.active} @internal */
  get active() {
    return this._enabled && !this._mergedInto?.enabled;
  }
  /** Saturation multiplier, 1 means unchanged. */
  get saturation() {
    return this._saturation;
  }
  set saturation(val: number) {
    this._saturation = val;
  }
  /** Contrast multiplier about sRGB-encoded 0.5 (close to mid-grey), 1 means unchanged. */
  get contrast() {
    return this._contrast;
  }
  set contrast(val: number) {
    this._contrast = val;
  }
  /** Hue rotation in degrees. */
  get hue() {
    return this._hue;
  }
  set hue(val: number) {
    this._hue = val;
  }
  /**
   * Sharpen amount, 0 means disabled. Run in the tone mapping pass, edges against much brighter
   * areas are left unsharpened.
   */
  get sharpen() {
    return this._sharpen;
  }
  set sharpen(val: number) {
    this._sharpen = val;
  }
  /** {@inheritDoc AbstractPostEffect.requireLinearDepthTexture} */
  requireLinearDepthTexture() {
    return false;
  }
  /** {@inheritDoc AbstractPostEffect.requireDepthAttachment} */
  requireDepthAttachment() {
    return false;
  }
  /** {@inheritDoc AbstractPostEffect.apply} */
  apply(ctx: DrawContext, inputColorTexture: Texture2D, _sceneDepthTexture: Texture2D, srgbOutput: boolean) {
    const device = ctx.device;
    try {
      this._prepare(device);
    } catch (err) {
      console.error(err);
      // Fail-safe: if shader compilation fails, disable this effect and pass through
      // so the editor/render loop keeps running.
      this.enabled = false;
      this.passThrough(ctx, inputColorTexture, srgbOutput);
      return;
    }
    this._invTexSize.setXY(1 / inputColorTexture.width, 1 / inputColorTexture.height);
    ColorAdjust._bindgroup!.setTexture('srcTex', inputColorTexture, fetchSampler('clamp_linear_nomip'));
    ColorAdjust._bindgroup!.setValue('flip', this.needFlip(device) ? 1 : 0);
    ColorAdjust._bindgroup!.setValue('srgbOut', srgbOutput ? 1 : 0);
    ColorAdjust._bindgroup!.setValue('invTexSize', this._invTexSize);
    ColorAdjust._bindgroup!.setValue('saturation', this._saturation);
    ColorAdjust._bindgroup!.setValue('contrast', this._contrast);
    ColorAdjust._bindgroup!.setValue('hue', (this._hue * Math.PI) / 180);
    ColorAdjust._bindgroup!.setValue('sharpen', this._sharpen);
    device.setProgram(ColorAdjust._program);
    device.setBindGroup(0, ColorAdjust._bindgroup!);
    this.drawFullscreenQuad();
  }
  /** @internal */
  private _prepare(device: AbstractDevice) {
    if (!ColorAdjust._program) {
      ColorAdjust._program = device.buildRenderProgram({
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
          this.srcTex = pb.tex2D().uniform(0);
          this.srgbOut = pb.int().uniform(0);
          this.invTexSize = pb.vec2().uniform(0);
          this.saturation = pb.float().uniform(0);
          this.contrast = pb.float().uniform(0);
          this.hue = pb.float().uniform(0);
          this.sharpen = pb.float().uniform(0);
          this.$outputs.outColor = pb.vec4();
          pb.main(function () {
            this.$l.sample0 = pb.textureSampleLevel(this.srcTex, this.$inputs.uv, 0);
            this.$l.color3 = this.sample0.rgb;
            this.$l.alpha = this.sample0.a;

            this.$if(pb.greaterThan(this.sharpen, 0), function () {
              this.$l.north = pb.textureSampleLevel(
                this.srcTex,
                pb.add(this.$inputs.uv, pb.mul(pb.vec2(0, -1), this.invTexSize)),
                0
              ).rgb;
              this.$l.south = pb.textureSampleLevel(
                this.srcTex,
                pb.add(this.$inputs.uv, pb.mul(pb.vec2(0, 1), this.invTexSize)),
                0
              ).rgb;
              this.$l.west = pb.textureSampleLevel(
                this.srcTex,
                pb.add(this.$inputs.uv, pb.mul(pb.vec2(-1, 0), this.invTexSize)),
                0
              ).rgb;
              this.$l.east = pb.textureSampleLevel(
                this.srcTex,
                pb.add(this.$inputs.uv, pb.mul(pb.vec2(1, 0), this.invTexSize)),
                0
              ).rgb;
              this.$l.lap = pb.sub(
                pb.mul(this.color3, 4),
                pb.add(pb.add(this.north, this.south), pb.add(this.west, this.east))
              );
              this.color3 = pb.add(this.color3, pb.mul(this.lap, this.sharpen));
            });

            this.$l.result = applyColorAdjust(this, this.color3, this.saturation, this.contrast, this.hue);
            this.$if(pb.notEqual(this.srgbOut, 0), function () {
              this.result = linearToGamma(this, this.result);
            });
            this.$outputs.outColor = pb.vec4(this.result, this.alpha);
          });
        }
      });
      if (!ColorAdjust._program) {
        throw new Error('ColorAdjust: failed to build GPU program');
      }
      ColorAdjust._program.name = '@ColorAdjust';
      ColorAdjust._bindgroup = device.createBindGroup(ColorAdjust._program.bindGroupLayouts[0]);
    }
  }
}
