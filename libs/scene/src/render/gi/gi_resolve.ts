import type { Nullable } from '@zephyr3d/base';
import { Vector4 } from '@zephyr3d/base';
import type {
  BindGroup,
  GPUProgram,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  Texture2D
} from '@zephyr3d/device';
import type { Camera } from '../../camera/camera';
import type { Scene } from '../../scene/scene';
import type { DrawContext } from '../drawable';
import { ShaderHelper } from '../../material/shader/helper';
import { declareProbeUniforms, sampleProbeSH } from '../../shaders/probes';
import { fetchSampler, getSamplerOptions } from '../../utility/misc';
import { RenderGraphExecutor } from '../rendergraph/executor';
import { buildSDFProgram } from '../sdf/sdf_programs';
import { getActiveProbeVolume, getProbeVolumeForDraw } from './probe_volume';

/**
 * The probe volume resolved per pixel of the opaque scene ahead of the light pass, see
 * GIResolveRenderer. The light pass reads it in place of walking the probes.
 * @public
 */
export interface ScreenGIResult {
  /** Resolved at half the render resolution, upsampled by depth in the light pass. */
  half: boolean;
  /**
   * The four maps at the resolve size:
   * - 0, rgba16f: the scale of the red, green and blue irradiance, and the linear depth resolved
   *   at: the irradiance at a normal is the scale times {@link screenGIShape} there, the scale
   *   such that it is the probes' own irradiance at the geometric normal;
   * - 1, rgba8snorm: the L1 ratio of the red (its L1 over twice its L0), and the sky visibility at
   *   the geometric normal;
   * - 2, rgba8snorm: the same of the green, and the coverage;
   * - 3, rgba8snorm: the same of the blue.
   */
  maps: Texture2D[];
  /** (width, height, 1 / width, 1 / height) of the maps. */
  size: Vector4;
}

/** Formats of the maps, see {@link ScreenGIResult.maps}. */
const SCREEN_GI_FORMATS = ['rgba16f', 'rgba8snorm', 'rgba8snorm', 'rgba8snorm'] as const;
/** Depth difference, relative to the depth, at which an upsample tap is weighted half. */
const UPSAMPLE_DEPTH_TOLERANCE = 0.03;
/** Threads of a resolve workgroup along each axis. */
const RESOLVE_GROUP = 8;
/**
 * Longest an L1 ratio is kept, see {@link screenGIShape}: the back of the shape is
 * (1 - r) / (1 + r) of its mean, which the eight bits of a stored ratio resolve less and less
 * finely as r nears 1.
 */
const SH_RATIO_MAX = 0.95;

const UNIFORM_SCREEN_GI = ['Z_ScreenGI0', 'Z_ScreenGI1', 'Z_ScreenGI2', 'Z_ScreenGI3'];
const UNIFORM_SCREEN_GI_SIZE = 'Z_ScreenGISize';

/**
 * The shape of the irradiance about its mean at a normal, for an L1 ratio (L1 over twice L0, see
 * {@link ScreenGIResult.maps}): Geomerics' non-linear reconstruction of L1 spherical harmonics
 * (Sloan 2008, "Stupid Spherical Harmonics Tricks", addendum). It averages 1 over the sphere, is
 * 1 + 2 dot(ratio, n) while the ratio is short, light from all round, and never negative: as one
 * direction dominates it narrows to a lobe towards it with a floor of (1 - r) / (1 + r) behind,
 * where the linear 1 + 2 dot(ratio, n) goes negative over a third of the sphere.
 * @internal
 */
export function screenGIShape(scope: PBInsideFunctionScope, ratio: PBShaderExp, n: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_screenGIShape';
  pb.func(funcName, [pb.vec3('ratio'), pb.vec3('n')], function () {
    this.$l.len = pb.length(this.ratio);
    this.$if(pb.lessThan(this.len, 1e-4), function () {
      this.$return(pb.float(1));
    });
    this.$l.r = pb.min(this.len, SH_RATIO_MAX);
    this.$l.q = pb.clamp(pb.mul(pb.add(pb.div(pb.dot(this.ratio, this.n), this.len), 1), 0.5), 1e-6, 1);
    this.$l.p = pb.add(1, pb.mul(this.r, 2));
    this.$l.a = pb.div(pb.sub(1, this.r), pb.add(1, this.r));
    this.$return(pb.add(this.a, pb.mul(pb.sub(1, this.a), pb.add(this.p, 1), pb.pow(this.q, this.p))));
  });
  return pb.getGlobalScope()[funcName](ratio, n) as PBShaderExp;
}

/**
 * The irradiance (E/π, rgb, scaled as the probes read) at a normal of the resolved probes
 * {@link screenGISH} read into `shR`, `shG` and `shB`.
 * @internal
 */
export function screenGIIrradianceAt(
  scope: PBInsideFunctionScope,
  shR: PBShaderExp,
  shG: PBShaderExp,
  shB: PBShaderExp,
  n: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_screenGIIrradianceAt';
  pb.func(funcName, [pb.vec4('shR'), pb.vec4('shG'), pb.vec4('shB'), pb.vec3('n')], function () {
    this.$return(
      pb.vec3(
        pb.mul(this.shR.x, screenGIShape(this, this.shR.yzw, this.n)),
        pb.mul(this.shG.x, screenGIShape(this, this.shG.yzw, this.n)),
        pb.mul(this.shB.x, screenGIShape(this, this.shB.yzw, this.n))
      )
    );
  });
  return pb.getGlobalScope()[funcName](shR, shG, shB, n) as PBShaderExp;
}

/**
 * Resolves the probe volume once per pixel of the opaque scene, from the depth prepass: the
 * probes walked at the geometric normal recovered from the depth, read as their maps give the
 * irradiance there (sampleProbeIrradiance) and as L1 spherical harmonics (see sampleProbeSH),
 * which only shape it about that normal for the light pass to evaluate at the shaded normal (see
 * {@link ScreenGIResult.maps}). Replaces the walk every opaque fragment otherwise makes
 * (EnvironmentLighting.sampleProbes), which the light pass pays per fragment, quad overshading
 * included.
 * @internal
 */
export class GIResolveRenderer {
  private static _program: Nullable<GPUProgram> = null;
  private static _bindGroup: Nullable<BindGroup> = null;
  private static readonly _targets = new WeakMap<Camera, ScreenGIResult>();
  /**
   * The resolve mode the frame takes for a scene: its {@link SceneGI.screenResolve} where the
   * probe volume is built and lights the opaque scene, 'off' otherwise.
   */
  static getMode(scene: Scene, deviceType: string): 'off' | 'half' | 'full' {
    const mode = scene.gi.screenResolve;
    if (mode === 'off' || deviceType !== 'webgpu' || !getActiveProbeVolume(scene)) {
      return 'off';
    }
    // The light pass draws the environment light, which the probe GI replaces, see
    // LightPass.renderLightPass
    const light = scene.env.light;
    if (light.type !== 'none' && !light.envLight?.hasRadiance() && !light.envLight?.hasIrradiance()) {
      return 'off';
    }
    return mode;
  }
  /**
   * Resolves the probes for the camera of `ctx` at full or half its render size.
   * @returns What the light pass reads, see {@link ScreenGIResult}
   */
  static render(ctx: DrawContext, half: boolean, linearDepth: Texture2D): Nullable<ScreenGIResult> {
    const probes = getActiveProbeVolume(ctx.scene);
    if (!probes) {
      return null;
    }
    const device = ctx.device;
    const camera = ctx.camera;
    const width = ctx.renderWidth;
    const height = ctx.renderHeight;
    const workWidth = half ? Math.max(1, Math.ceil(width / 2)) : width;
    const workHeight = half ? Math.max(1, Math.ceil(height / 2)) : height;
    const result = this.getTargets(ctx, half, workWidth, workHeight);
    if (!this._program) {
      this._program = this.createProgram();
      this._bindGroup = device.createBindGroup(this._program.bindGroupLayouts[0]);
    }
    const bg = this._bindGroup!;
    probes.applyBindGroup(bg, false, true);
    bg.setTexture('linearDepthTex', linearDepth, fetchSampler('clamp_nearest_nomip'));
    // The depth prepass draws with the TAA jitter, see ShadowMaskPass
    bg.setValue('invVP', ctx.motionVectors ? camera.jitteredInvVPMatrix : camera.invViewProjectionMatrix);
    const eye = camera.getWorldPosition();
    bg.setValue('eye', new Vector4(eye.x, eye.y, eye.z, 0));
    bg.setValue('nearFar', new Vector4(camera.getNearPlane(), camera.getFarPlane(), 0, 0));
    bg.setValue('size', new Vector4(width, height, 1 / width, 1 / height));
    bg.setValue('work', new Vector4(workWidth, workHeight, half ? 2 : 1, 0));
    for (let i = 0; i < 4; i++) {
      bg.setTexture(`out${i}`, result.maps[i]);
    }
    RenderGraphExecutor.profileScope('GIResolve', () => {
      device.setProgram(this._program!);
      device.setBindGroup(0, bg);
      device.compute(Math.ceil(workWidth / RESOLVE_GROUP), Math.ceil(workHeight / RESOLVE_GROUP), 1);
    });
    return result;
  }
  /** The camera's maps at the size given, made anew when it changes. */
  private static getTargets(ctx: DrawContext, half: boolean, width: number, height: number) {
    const camera = ctx.camera;
    let result = this._targets.get(camera);
    if (
      !result ||
      result.maps.some((tex) => tex.disposed) ||
      result.maps[0].width !== width ||
      result.maps[0].height !== height
    ) {
      result?.maps.forEach((tex) => tex.dispose());
      const maps = SCREEN_GI_FORMATS.map((format, i) => {
        const tex = ctx.device.createTexture2D(format, width, height, {
          writable: true,
          mipmapping: false
        })!;
        tex.name = `ScreenGI${i}`;
        return tex;
      });
      result = { half, maps, size: new Vector4(width, height, 1 / width, 1 / height) };
      this._targets.set(camera, result);
    }
    result.half = half;
    return result;
  }
  private static createProgram() {
    return buildSDFProgram({
      label: 'GIResolve',
      workgroupSize: [RESOLVE_GROUP, RESOLVE_GROUP, 1],
      compute(pb) {
        declareProbeUniforms(this, 0, false, false, true);
        this.linearDepthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.invVP = pb.mat4().uniform(0);
        this.eye = pb.vec4().uniform(0);
        this.nearFar = pb.vec4().uniform(0);
        // (render width, height, reciprocals) and (resolve width, height, pixels per texel, 0)
        this.size = pb.vec4().uniform(0);
        this.work = pb.vec4().uniform(0);
        this.out0 = pb.texStorage2D.rgba16float().storage(0);
        this.out1 = pb.texStorage2D.rgba8snorm().storage(0);
        this.out2 = pb.texStorage2D.rgba8snorm().storage(0);
        this.out3 = pb.texStorage2D.rgba8snorm().storage(0);
        // World position and linear depth of a pixel of the depth prepass, as
        // ShaderHelper.samplePositionFromDepth takes it back: texel row y is at NDC y (y + 0.5) / h
        // * 2 - 1, the convention of the offscreen targets the light pass reads at its fragments
        pb.func('loadPos', [pb.ivec2('pix')], function () {
          this.$l.q = pb.clamp(this.pix, pb.ivec2(0), pb.sub(pb.ivec2(this.size.xy), pb.ivec2(1)));
          this.$l.linear = pb.textureLoad(this.linearDepthTex, this.q, 0).r;
          this.$l.nonLinear = ShaderHelper.linearNormalizedToNonLinearDepth(
            this,
            this.linear,
            this.nearFar.xy
          );
          this.$l.uv = pb.mul(pb.add(pb.vec2(this.q), pb.vec2(0.5)), this.size.zw);
          this.$l.clip = pb.vec4(
            pb.sub(pb.mul(this.uv, 2), pb.vec2(1)),
            ShaderHelper.deviceDepthToClipZ(this, pb.clamp(this.nonLinear, 0, 1)),
            1
          );
          this.$l.wp = pb.mul(this.invVP, this.clip);
          this.$return(pb.vec4(pb.div(this.wp.xyz, this.wp.w), this.linear));
        });
        // Ratio of an L1 to twice its L0, at most SH_RATIO_MAX long, and as it is stored: the
        // resolve scales the irradiance by the shape of the ratio the light pass reads
        pb.func('shRatio', [pb.vec4('c')], function () {
          this.$if(pb.lessThanEqual(this.c.x, 1e-8), function () {
            this.$return(pb.vec3(0));
          });
          this.$l.ratio = pb.div(this.c.yzw, pb.mul(this.c.x, 2));
          this.$l.len = pb.length(this.ratio);
          this.$if(pb.greaterThan(this.len, SH_RATIO_MAX), function () {
            this.ratio = pb.mul(this.ratio, pb.div(SH_RATIO_MAX, this.len));
          });
          this.$return(pb.div(pb.round(pb.mul(this.ratio, 127)), 127));
        });
        pb.main(function () {
          this.$l.q = pb.ivec2(this.$builtins.globalInvocationId.xy);
          this.$if(
            pb.or(
              pb.greaterThanEqual(this.q.x, pb.int(this.work.x)),
              pb.greaterThanEqual(this.q.y, pb.int(this.work.y))
            ),
            function () {
              this.$return();
            }
          );
          // Texel q of a half resolution resolve is pixel 2q's, see the upsample in sampleScreenGI
          this.$l.pix = pb.mul(this.q, pb.int(this.work.z));
          this.$l.center = this.loadPos(this.pix);
          this.$l.dst = pb.uvec2(this.q);
          // Nothing drawn: no coverage, and a depth no surface matches
          this.$if(pb.greaterThanEqual(this.center.w, 1), function () {
            pb.textureStore(this.out0, this.dst, pb.vec4(0, 0, 0, this.center.w));
            pb.textureStore(this.out1, this.dst, pb.vec4(0));
            pb.textureStore(this.out2, this.dst, pb.vec4(0));
            pb.textureStore(this.out3, this.dst, pb.vec4(0));
            this.$return();
          });
          // The geometric normal from the nearer neighbour along each axis, which keeps to the
          // surface at a silhouette, as ShadowMaskPass recovers it
          this.$l.right = this.loadPos(pb.add(this.pix, pb.ivec2(1, 0)));
          this.$l.left = this.loadPos(pb.sub(this.pix, pb.ivec2(1, 0)));
          this.$l.up = this.loadPos(pb.add(this.pix, pb.ivec2(0, 1)));
          this.$l.down = this.loadPos(pb.sub(this.pix, pb.ivec2(0, 1)));
          this.$l.edgeX = this.$choice(
            pb.lessThan(
              pb.abs(pb.sub(this.left.w, this.center.w)),
              pb.abs(pb.sub(this.right.w, this.center.w))
            ),
            pb.sub(this.center.xyz, this.left.xyz),
            pb.sub(this.right.xyz, this.center.xyz)
          );
          this.$l.edgeY = this.$choice(
            pb.lessThan(pb.abs(pb.sub(this.down.w, this.center.w)), pb.abs(pb.sub(this.up.w, this.center.w))),
            pb.sub(this.center.xyz, this.down.xyz),
            pb.sub(this.up.xyz, this.center.xyz)
          );
          this.$l.toViewer = pb.sub(this.eye.xyz, this.center.xyz);
          this.$l.cn = pb.cross(this.edgeX, this.edgeY);
          this.$l.cnLen = pb.length(this.cn);
          this.$l.n = this.$choice(
            pb.greaterThan(this.cnLen, 1e-12),
            pb.div(this.cn, pb.max(this.cnLen, 1e-12)),
            pb.normalize(this.toViewer)
          );
          // Facing the viewer: the surface the prepass drew is the side seen
          this.$if(pb.lessThan(pb.dot(this.n, this.toViewer), 0), function () {
            this.n = pb.neg(this.n);
          });
          this.$l.shR = pb.vec4(0);
          this.$l.shG = pb.vec4(0);
          this.$l.shB = pb.vec4(0);
          this.$l.shS = pb.vec4(0);
          this.$l.exact = pb.vec4(0);
          this.$l.coverage = sampleProbeSH(
            this,
            this.center.xyz,
            this.n,
            this.toViewer,
            this.shR,
            this.shG,
            this.shB,
            this.shS,
            this.exact
          );
          this.$l.ratioR = this.shRatio(this.shR);
          this.$l.ratioG = this.shRatio(this.shG);
          this.$l.ratioB = this.shRatio(this.shB);
          // The scale that makes the shape at the geometric normal the maps' irradiance there
          this.$l.scale = pb.div(
            pb.max(this.exact.rgb, pb.vec3(0)),
            pb.vec3(
              screenGIShape(this, this.ratioR, this.n),
              screenGIShape(this, this.ratioG, this.n),
              screenGIShape(this, this.ratioB, this.n)
            )
          );
          pb.textureStore(this.out0, this.dst, pb.vec4(this.scale, this.center.w));
          pb.textureStore(this.out1, this.dst, pb.vec4(this.ratioR, pb.clamp(this.exact.a, 0, 1)));
          pb.textureStore(this.out2, this.dst, pb.vec4(this.ratioG, this.coverage));
          pb.textureStore(this.out3, this.dst, pb.vec4(this.ratioB, 0));
        });
      }
    });
  }
}

/**
 * Whether the draw reads the probe volume from {@link DrawContext.screenGI} rather than walking
 * it: the opaque queue of a light pass the probes light, on a frame that resolved them.
 * @internal
 */
export function usesScreenGI(ctx?: Nullable<DrawContext>): ctx is DrawContext {
  return !!ctx && !!ctx.screenGISample && !!ctx.screenGI && !!getProbeVolumeForDraw(ctx);
}

/** Declares what {@link screenGISH} reads, in place of the probe volume. @internal */
export function declareScreenGIUniforms(scope: PBGlobalScope, ctx: DrawContext) {
  const pb = scope.$builder;
  // One static sampler for the four, shared with the other textures it suits: the light pass of a
  // texture-heavy material is near the 16-sampler limit of WebGPU
  for (const name of UNIFORM_SCREEN_GI) {
    scope[name] = pb.tex2D().uniform(0).withSampler(getSamplerOptions('clamp_linear_nomip'));
  }
  if (ctx.screenGI!.half) {
    scope[UNIFORM_SCREEN_GI_SIZE] = pb.vec4().uniform(0);
  }
}

/** Binds what {@link declareScreenGIUniforms} declared. @internal */
export function applyScreenGIBindGroup(bg: BindGroup, ctx: DrawContext) {
  const gi = ctx.screenGI!;
  for (let i = 0; i < 4; i++) {
    bg.setTexture(UNIFORM_SCREEN_GI[i], gi.maps[i], fetchSampler('clamp_linear_nomip'));
  }
  if (gi.half) {
    bg.setValue(UNIFORM_SCREEN_GI_SIZE, gi.size);
  }
}

/**
 * The resolved probe volume at a pixel, see {@link GIResolveRenderer}: its irradiance into the
 * vec4 (scale, L1 ratio xyz) variables `shR`, `shG` and `shB` (see {@link ScreenGIResult.maps}),
 * which {@link screenGIIrradianceAt} evaluates at a normal; the sky visibility in `shS`, resolved
 * at the geometric normal, as (visibility, 0, 0, 0). Returns the coverage.
 *
 * `pixel` is the pixel of the render size (a vec2 of whole numbers) and `depth` its linear depth,
 * which only the half resolution reads: there the four texels around the pixel are weighted
 * bilinearly and down by how far the depth each was resolved at is from the pixel's.
 * @internal
 */
export function screenGISH(
  scope: PBInsideFunctionScope,
  ctx: DrawContext,
  pixel: PBShaderExp,
  depth: PBShaderExp | number,
  shR: PBShaderExp,
  shG: PBShaderExp,
  shB: PBShaderExp,
  shS: PBShaderExp
) {
  const pb = scope.$builder;
  const half = ctx.screenGI!.half;
  const funcName = half ? 'Z_screenGISHHalf' : 'Z_screenGISH';
  pb.func(
    funcName,
    [
      pb.vec2('pixel'),
      pb.float('depth'),
      pb.vec4('shR').out(),
      pb.vec4('shG').out(),
      pb.vec4('shB').out(),
      pb.vec4('shS').out()
    ],
    function () {
      const maps = UNIFORM_SCREEN_GI.map((name) => this[name] as PBShaderExp);
      if (!half) {
        this.$l.pix = pb.ivec2(this.pixel);
        this.$l.t0 = pb.textureLoad(maps[0], this.pix, 0);
        this.$l.t1 = pb.textureLoad(maps[1], this.pix, 0);
        this.$l.t2 = pb.textureLoad(maps[2], this.pix, 0);
        this.$l.t3 = pb.textureLoad(maps[3], this.pix, 0);
      } else {
        const size = this[UNIFORM_SCREEN_GI_SIZE] as PBShaderExp;
        this.$l.invTolerance = pb.div(1, pb.max(pb.mul(this.depth, UPSAMPLE_DEPTH_TOLERANCE), 1e-8));
        // Texel q was resolved at pixel 2q, so this pixel sits at q = pixel / 2 among them
        this.$l.pos = pb.mul(this.pixel, 0.5);
        this.$l.base = pb.floor(this.pos);
        this.$l.f = pb.sub(this.pos, this.base);
        this.$l.maxTexel = pb.sub(size.xy, pb.vec2(1));
        this.$l.t0 = pb.vec4(0);
        this.$l.wsum = pb.float(0);
        this.$l.farthest = pb.float(0);
        const taps: [number, number][] = [
          [0, 0],
          [1, 0],
          [0, 1],
          [1, 1]
        ];
        taps.forEach(([x, y], i) => {
          this.$l[`tap${i}`] = pb.ivec2(pb.min(pb.add(this.base, pb.vec2(x, y)), this.maxTexel));
          this.$l[`s${i}`] = pb.textureLoad(maps[0], this[`tap${i}`], 0);
          this.$l[`rel${i}`] = pb.mul(pb.abs(pb.sub(this[`s${i}`].a, this.depth)), this.invTolerance);
          this.farthest = pb.max(this.farthest, this[`rel${i}`]);
          // Never quite zero: a pixel on no texel's surface takes the nearest one in depth
          this.$l[`w${i}`] = pb.div(
            pb.mul(x ? this.f.x : pb.sub(1, this.f.x), y ? this.f.y : pb.sub(1, this.f.y)),
            pb.add(1, pb.mul(this[`rel${i}`], this[`rel${i}`]))
          );
          this.t0 = pb.add(this.t0, pb.mul(this[`s${i}`], this[`w${i}`]));
          this.wsum = pb.add(this.wsum, this[`w${i}`]);
        });
        this.$l.invW = pb.div(1, pb.max(this.wsum, 1e-8));
        this.t0 = pb.mul(this.t0, this.invW);
        this.$l.t1 = pb.vec4(0);
        this.$l.t2 = pb.vec4(0);
        this.$l.t3 = pb.vec4(0);
        // All four on the pixel's surface: the filtering samples them, at a quarter of the reads
        this.$if(pb.lessThan(this.farthest, 1), function () {
          this.$l.uv = pb.mul(pb.add(this.pos, pb.vec2(0.5)), size.zw);
          this.t1 = pb.textureSampleLevel(maps[1], this.uv, 0);
          this.t2 = pb.textureSampleLevel(maps[2], this.uv, 0);
          this.t3 = pb.textureSampleLevel(maps[3], this.uv, 0);
        }).$else(function () {
          taps.forEach((_, i) => {
            this.t1 = pb.add(this.t1, pb.mul(pb.textureLoad(maps[1], this[`tap${i}`], 0), this[`w${i}`]));
            this.t2 = pb.add(this.t2, pb.mul(pb.textureLoad(maps[2], this[`tap${i}`], 0), this[`w${i}`]));
            this.t3 = pb.add(this.t3, pb.mul(pb.textureLoad(maps[3], this[`tap${i}`], 0), this[`w${i}`]));
          });
          this.t1 = pb.mul(this.t1, this.invW);
          this.t2 = pb.mul(this.t2, this.invW);
          this.t3 = pb.mul(this.t3, this.invW);
        });
      }
      this.shR = pb.vec4(this.t0.r, this.t1.xyz);
      this.shG = pb.vec4(this.t0.g, this.t2.xyz);
      this.shB = pb.vec4(this.t0.b, this.t3.xyz);
      this.shS = pb.vec4(this.t1.w, 0, 0, 0);
      this.$return(this.t2.w);
    }
  );
  return scope[funcName](pixel, depth, shR, shG, shB, shS) as PBShaderExp;
}

/**
 * {@link screenGISH} at the fragment of a light pass: its pixel, and its linear depth from the
 * fragment depth. @internal
 */
export function screenGIFragmentSH(
  scope: PBInsideFunctionScope,
  ctx: DrawContext,
  shR: PBShaderExp,
  shG: PBShaderExp,
  shB: PBShaderExp,
  shS: PBShaderExp
) {
  const pb = scope.$builder;
  const fragCoord = scope.$builtins.fragCoord as PBShaderExp;
  return screenGISH(
    scope,
    ctx,
    pb.floor(fragCoord.xy),
    ctx.screenGI!.half ? ShaderHelper.nonLinearDepthToLinearNormalized(scope, fragCoord.z) : 0,
    shR,
    shG,
    shB,
    shS
  );
}
