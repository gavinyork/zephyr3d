import type { Nullable } from '@zephyr3d/base';
import type { PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import { ShaderHelper } from '../material/shader/helper';
import { SSR_interleavedGradientNoise } from './ssr';

/** Width of the border of the screen over which refraction fades out, as a share of its height */
const SCREEN_BORDER = 0.05;
/** Distance behind the surface at which refraction sets in, as a share of that to the camera */
const FOREGROUND_RANGE = 0.005;
/** Radius of the circle the distance of the scene behind is averaged over, as a share of the height of the screen */
const DEPTH_RADIUS = 1 / 64;
/** Blur in pixels, as a standard deviation, below which the scene behind is taken to be sharp */
const SHARP_BLUR = 0.25;
/** Most texels of the copy of the scene side by side that one pixel is taken to show of it */
const MAX_FOOTPRINT = 8;
/** Blur in pixels that stands for none at all */
const MIN_BLUR = 0.01;
/** Standard deviation of openPBRSmoothSample in texels: a third of a texel squared for the spline, a twelfth for the texel */
const SPLINE_BLUR = Math.sqrt(1 / 3 + 1 / 12);
/**
 * How far the index of refraction is from that at 587.6 nm, at the wavelengths the three colours stand
 * for: 650, 550 and 450 nm. In units of the difference between 486.1 and 656.3 nm, by the formula of
 * Cauchy, in which the index changes with one over the square of the wavelength.
 */
const DISPERSION_OFFSETS = [-0.277, 0.214, 1.069] as const;
/** Distance between the samples of a colour, which stands for a band of wavelengths, in the same units */
const DISPERSION_STEPS = [0.164, 0.2, 0.286] as const;
/** Largest anisotropy of the scattering: one that goes straight on only would be none at all */
const MAX_SCATTER_ANISOTROPY = 0.98;

/**
 * Roughness of the lobe of the light that has passed two rough surfaces, as alpha of a GGX lobe of
 * reflection mirrored to the other side, from Kulla and Conty, "Revisiting Physically Based Shading
 * at Imageworks" (2017).
 *
 * @param alpha - Alpha of the surfaces
 * @param ior - Index of refraction of what is between them
 *
 * @internal
 */
export function openPBRTransmissionAlpha(scope: PBInsideFunctionScope, alpha: PBShaderExp, ior: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRTransmissionAlpha';
  pb.func(funcName, [pb.float('alpha'), pb.float('ior')], function () {
    // The slides have 3.7 for the two surfaces of 1.7 each
    this.$l.d = pb.sub(this.ior, 0.5);
    this.$l.scale = pb.div(
      pb.mul(3.4, pb.sub(this.ior, 1), this.d, this.d),
      pb.mul(this.ior, this.ior, this.ior)
    );
    this.$return(pb.clamp(pb.mul(this.alpha, this.scale), 0, 1));
  });
  return scope.$g[funcName](alpha, ior) as PBShaderExp;
}

/**
 * Where a ray from the camera leaves a solid body, and the way it takes through it. The body is taken
 * for a ball that touches the surface from behind: its thickness is its diameter, and towards its
 * outline the way gets shorter.
 *
 * @param normal - Normal of the surface, towards the camera
 * @param viewVec - Direction to the camera
 * @param ior - Index of refraction of the body
 * @param thickness - Thickness of the body
 * @returns vec4: from the point on the surface to the one where the ray leaves, and the distance
 *
 * @internal
 */
export function openPBRRefractedPath(
  scope: PBInsideFunctionScope,
  normal: PBShaderExp,
  viewVec: PBShaderExp,
  ior: PBShaderExp,
  thickness: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRRefractedPath';
  pb.func(
    funcName,
    [pb.vec3('normal'), pb.vec3('viewVec'), pb.float('ior'), pb.float('thickness')],
    function () {
      this.$l.ray = pb.refract(pb.neg(this.viewVec), this.normal, pb.div(1, this.ior));
      this.$l.len = pb.mul(this.thickness, pb.clamp(pb.neg(pb.dot(this.ray, this.normal)), 0, 1));
      this.$return(pb.vec4(pb.mul(this.ray, this.len), this.len));
    }
  );
  return scope.$g[funcName](normal, viewVec, ior, thickness) as PBShaderExp;
}

/**
 * Indices of refraction of a body for red and for blue light, from the specification of OpenPBR
 * Surface, "Translucent base".
 *
 * @param ior - Index of refraction for yellow light, at 587.6 nm
 * @param dispersion - One over the Abbe number
 * @returns vec2
 *
 * @internal
 */
export function openPBRDispersedIor(scope: PBInsideFunctionScope, ior: PBShaderExp, dispersion: PBShaderExp) {
  const pb = scope.$builder;
  return pb.max(
    pb.add(
      pb.vec2(ior),
      pb.mul(pb.vec2(DISPERSION_OFFSETS[0], DISPERSION_OFFSETS[2]), pb.mul(pb.sub(ior, 1), dispersion))
    ),
    pb.vec2(1)
  ) as PBShaderExp;
}

/**
 * Where a cloudy body sends the light that it scatters, as shares of the light that enters along the
 * ray from the viewer, or of light from all around that leaves along it.
 *
 * The two-stream solution for a layer, from Meador and Weaver, "Two-Stream Approximations to Radiative
 * Transfer in Planetary Atmospheres" (1980), with the coefficients of Eddington and, for scattering
 * that mostly goes on in the same direction, the scaling of Joseph, Wiscombe and Weinman, "The
 * Delta-Eddington Approximation for Radiative Flux Transfer" (1976). Reflections from the inside of
 * the surface are left out, which for a ball is closer to what a random walk gives.
 *
 * @param albedo - vec3: what is scattered of the light that hits something, the rest is absorbed
 * @param anisotropy - Mean cosine of the angle the light is scattered by
 * @param depth - vec3: length of the ray through the body in mean free paths
 * @param outBack - vec3: receives the share that leaves on the far side, without what was not scattered
 * @returns vec3: the share that leaves on the side it came from
 *
 * @internal
 */
export function openPBRScattering(
  scope: PBInsideFunctionScope,
  albedo: PBShaderExp,
  anisotropy: PBShaderExp,
  depth: PBShaderExp,
  outBack: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRScattering';
  pb.func(
    funcName,
    [pb.vec3('albedo'), pb.float('anisotropy'), pb.vec3('depth'), pb.vec3('back').out()],
    function () {
      // What is scattered straight on counts as not scattered
      this.$l.g = pb.clamp(this.anisotropy, -MAX_SCATTER_ANISOTROPY, MAX_SCATTER_ANISOTROPY);
      this.$l.ahead = pb.mul(pb.max(this.g, 0), this.g);
      this.$l.rest = pb.sub(pb.vec3(1), pb.mul(this.albedo, this.ahead));
      this.$l.t = pb.mul(this.rest, this.depth);
      // The solution has another form where nothing is absorbed
      this.$l.w = pb.min(pb.div(pb.mul(this.albedo, pb.sub(1, this.ahead)), this.rest), pb.vec3(0.99999));
      this.g = pb.div(pb.sub(this.g, this.ahead), pb.sub(1, this.ahead));
      const squaredRate = () =>
        pb.mul(pb.sub(pb.vec3(1), this.w), pb.sub(pb.vec3(1), pb.mul(this.w, this.g)), 3) as PBShaderExp;
      this.$l.k2 = squaredRate();
      // A zero over zero at a rate of 1
      this.w = pb.add(
        this.w,
        pb.mul(pb.sub(pb.vec3(1), pb.step(pb.vec3(0.002), pb.abs(pb.sub(this.k2, pb.vec3(1))))), 0.002)
      );
      this.k2 = squaredRate();
      this.$l.k = pb.sqrt(this.k2);
      this.$l.g1 = pb.mul(pb.sub(pb.vec3(7), pb.mul(this.w, pb.add(4, pb.mul(this.g, 3)))), 0.25);
      this.$l.g2 = pb.mul(pb.sub(pb.mul(this.w, pb.sub(4, pb.mul(this.g, 3))), pb.vec3(1)), 0.25);
      this.$l.g3 = pb.mul(pb.sub(2, pb.mul(this.g, 3)), 0.25);
      this.$l.g4 = pb.sub(1, this.g3);
      this.$l.a1 = pb.add(pb.mul(this.g1, this.g4), pb.mul(this.g2, this.g3));
      this.$l.a2 = pb.add(pb.mul(this.g1, this.g3), pb.mul(this.g2, this.g4));
      this.$l.e = pb.exp(pb.neg(pb.mul(this.k, this.t)));
      this.$l.e2 = pb.mul(this.e, this.e);
      this.$l.x = pb.exp(pb.neg(this.t));
      this.$l.faster = pb.add(pb.vec3(1), this.k);
      this.$l.slower = pb.sub(pb.vec3(1), this.k);
      this.$l.scale = pb.div(
        this.w,
        pb.mul(
          pb.sub(pb.vec3(1), this.k2),
          pb.add(pb.add(this.k, this.g1), pb.mul(pb.sub(this.k, this.g1), this.e2))
        )
      );
      this.$l.k3 = pb.mul(this.k, this.g3);
      this.$l.k4 = pb.mul(this.k, this.g4);
      this.$l.front = pb.mul(
        this.scale,
        pb.sub(
          pb.sub(
            pb.mul(this.slower, pb.add(this.a2, this.k3)),
            pb.mul(this.faster, pb.sub(this.a2, this.k3), this.e2)
          ),
          pb.mul(this.k, pb.sub(pb.vec3(this.g3), this.a2), this.x, this.e, 2)
        )
      );
      this.back = pb.mul(
        this.scale,
        pb.sub(
          pb.mul(
            this.x,
            pb.sub(
              pb.mul(this.faster, pb.add(this.a1, this.k4)),
              pb.mul(this.slower, pb.sub(this.a1, this.k4), this.e2)
            )
          ),
          pb.mul(this.k, pb.add(pb.vec3(this.g4), this.a1), this.e, 2)
        )
      );
      this.back = pb.max(pb.sub(pb.sub(this.x, this.back), pb.exp(pb.neg(this.depth))), pb.vec3(0));
      this.$return(pb.max(this.front, pb.vec3(0)));
    }
  );
  return scope.$g[funcName](albedo, anisotropy, depth, outBack) as PBShaderExp;
}

/**
 * Light of a distant source that a cloudy body scatters towards the viewer, times pi.
 *
 * Each side of a body that is close to opaque is lit like a matt surface. The more light passes, the
 * more the two sides blend into each other, as in the first two terms of their expansion in spherical
 * harmonics. How fast is fitted to random walks through balls.
 *
 * @param NoL - Cosine from the surface normal to the light, below 0 for one behind the body
 * @param front - vec3: see openPBRScattering
 * @param back - vec3: see openPBRScattering
 * @returns vec3
 *
 * @internal
 */
export function openPBRScatteredLight(
  scope: PBInsideFunctionScope,
  NoL: PBShaderExp,
  front: PBShaderExp,
  back: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRScatteredLight';
  pb.func(funcName, [pb.float('NoL'), pb.vec3('front'), pb.vec3('back')], function () {
    this.$l.both = pb.add(this.front, this.back);
    this.$l.difference = pb.sub(this.front, this.back);
    this.$l.opaque = pb.div(this.difference, pb.max(this.both, pb.vec3(1e-5)));
    this.$return(
      pb.mix(
        pb.max(pb.add(pb.mul(this.both, 0.25), pb.mul(this.difference, pb.mul(this.NoL, 0.5))), pb.vec3(0)),
        pb.add(pb.mul(this.front, pb.max(this.NoL, 0)), pb.mul(this.back, pb.max(pb.neg(this.NoL), 0))),
        pb.mul(this.opaque, this.opaque)
      )
    );
  });
  return scope.$g[funcName](NoL, front, back) as PBShaderExp;
}

/**
 * What a sheet reflects that lets light through, with everything that bounces between its two sides:
 * the sum of the series in the specification of OpenPBR Surface, "Thin-walled mode".
 *
 * @param reflectance - vec3: what one side reflects
 * @param passedTwice - vec3: what the inside leaves of the light on the way through it and back
 * @returns vec3
 *
 * @internal
 */
export function openPBRSheetReflection(
  scope: PBInsideFunctionScope,
  reflectance: PBShaderExp,
  passedTwice: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRSheetReflection';
  pb.func(funcName, [pb.vec3('R'), pb.vec3('passedTwice')], function () {
    this.$l.entered = pb.sub(pb.vec3(1), this.R);
    this.$l.bounces = pb.sub(pb.vec3(1), pb.mul(this.R, this.R, this.passedTwice));
    this.$return(
      pb.mul(
        this.R,
        pb.add(
          pb.vec3(1),
          pb.div(pb.mul(this.entered, this.entered, this.passedTwice), pb.max(this.bounces, pb.vec3(1e-5)))
        )
      )
    );
  });
  return scope.$g[funcName](reflectance, passedTwice) as PBShaderExp;
}

/**
 * What a sheet lets through, see openPBRSheetReflection
 *
 * @param reflectance - vec3: what one side reflects
 * @param passed - vec3: what the inside leaves of the light on the way through it
 * @returns vec3
 *
 * @internal
 */
export function openPBRSheetTransmission(
  scope: PBInsideFunctionScope,
  reflectance: PBShaderExp,
  passed: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_openPBRSheetTransmission';
  pb.func(funcName, [pb.vec3('R'), pb.vec3('passed')], function () {
    this.$l.entered = pb.sub(pb.vec3(1), this.R);
    this.$l.back = pb.mul(this.R, this.passed);
    this.$l.bounces = pb.sub(pb.vec3(1), pb.mul(this.back, this.back));
    this.$return(
      pb.div(pb.mul(this.entered, this.entered, this.passed), pb.max(this.bounces, pb.vec3(1e-5)))
    );
  });
  return scope.$g[funcName](reflectance, passed) as PBShaderExp;
}

/**
 * Samples a level of a texture through a cubic B-spline, which has no corners between the texels, unlike
 * linear interpolation. Four samples between the texels do, see Sigg and Hadwiger, "Fast Third-Order
 * Texture Filtering", GPU Gems 2 (2005).
 *
 * @param sample - Samples the texture with linear interpolation
 * @param uv - Where to sample
 * @param size - Size of the level in texels
 */
function smoothSample(
  scope: PBInsideFunctionScope,
  sample: (uv: PBShaderExp) => PBShaderExp,
  uv: PBShaderExp,
  size: PBShaderExp
) {
  const pb = scope.$builder;
  scope.$l.levelSize = size;
  scope.$l.position = pb.sub(pb.mul(uv, scope.levelSize), pb.vec2(0.5));
  scope.$l.corner = pb.floor(scope.position);
  scope.$l.f = pb.sub(scope.position, scope.corner);
  scope.$l.g = pb.sub(pb.vec2(1), scope.f);
  // Of the four texels in a row, the weights of the second, of the last, and of the first two together
  scope.$l.second = pb.div(
    pb.add(pb.vec2(4), pb.mul(scope.f, scope.f, pb.sub(pb.mul(scope.f, 3), pb.vec2(6)))),
    6
  );
  scope.$l.last = pb.div(pb.mul(scope.f, scope.f, scope.f), 6);
  scope.$l.before = pb.add(pb.div(pb.mul(scope.g, scope.g, scope.g), 6), scope.second);
  scope.$l.after = pb.sub(pb.vec2(1), scope.before);
  scope.$l.uv0 = pb.div(
    pb.add(scope.corner, pb.vec2(-0.5), pb.div(scope.second, scope.before)),
    scope.levelSize
  );
  scope.$l.uv1 = pb.div(pb.add(scope.corner, pb.vec2(1.5), pb.div(scope.last, scope.after)), scope.levelSize);
  const row = (y: PBShaderExp) =>
    pb.add(
      pb.mul(sample(pb.vec2(scope.uv0.x, y)), scope.before.x),
      pb.mul(sample(pb.vec2(scope.uv1.x, y)), scope.after.x)
    );
  return pb.add(
    pb.mul(row(scope.uv0.y), scope.before.y),
    pb.mul(row(scope.uv1.y), scope.after.y)
  ) as PBShaderExp;
}

/**
 * The scene behind a surface as it is seen through it, out of the copy of the scene drawn so far.
 *
 * The blur is that of a cone which opens at the surface: what touches the surface stays sharp, and the
 * further away something is the more it is blurred.
 *
 * @param worldPos - Point on the surface
 * @param exit - Point where the ray from the camera leaves the body, in world space, or null for a
 * sheet, which displaces nothing
 * @param alpha - See openPBRTransmissionAlpha
 * @param dispersedExits - The points where red and blue light leave, for a body that bends them
 * differently, see openPBRDispersedIor
 * @returns vec3
 *
 * @internal
 */
export function openPBRSceneBehind(
  scope: PBInsideFunctionScope,
  worldPos: PBShaderExp,
  exit: Nullable<PBShaderExp>,
  alpha: PBShaderExp,
  dispersedExits?: [PBShaderExp, PBShaderExp]
) {
  const pb = scope.$builder;
  const funcName = exit ? 'Z_openPBRSceneBehind' : 'Z_openPBRSceneBehindSheet';
  const smoothFuncName = dispersedExits ? 'Z_openPBRSmoothSpectrum' : 'Z_openPBRSmoothScene';
  if (dispersedExits) {
    pb.func('Z_openPBRSpectrum', [pb.vec2('uv'), pb.vec2('spread'), pb.float('lod')], function () {
      const channelAt = (offset: number) =>
        pb.textureSampleLevel(
          ShaderHelper.getSceneColorTexture(this),
          pb.add(this.uv, pb.mul(this.spread, offset)),
          this.lod
        );
      const sample = (offsets: readonly number[]) =>
        pb.vec3(channelAt(offsets[0]).r, channelAt(offsets[1]).g, channelAt(offsets[2]).b) as PBShaderExp;
      this.$l.color = sample(DISPERSION_OFFSETS);
      // One sample for each colour shows as three images where they are further apart than a texel
      this.$if(
        pb.greaterThan(
          pb.mul(
            pb.length(pb.mul(this.spread, ShaderHelper.getSceneColorTextureSize(this))),
            DISPERSION_STEPS[2]
          ),
          pb.mul(pb.exp2(this.lod), 0.5)
        ),
        function () {
          this.color = pb.div(
            pb.add(
              this.color,
              sample(DISPERSION_OFFSETS.map((offset, i) => offset - DISPERSION_STEPS[i])),
              sample(DISPERSION_OFFSETS.map((offset, i) => offset + DISPERSION_STEPS[i]))
            ),
            3
          );
        }
      );
      this.$return(this.color);
    });
  }
  // Where the copy of the scene has a point. It is free of the jitter of temporal anti-aliasing.
  pb.func('Z_openPBRScreenPos', [pb.vec3('pos')], function () {
    this.$l.clip = pb.mul(ShaderHelper.getUnjitteredViewProjectionMatrix(this), pb.vec4(this.pos, 1));
    this.$return(pb.add(pb.mul(pb.div(this.clip.xy, pb.max(this.clip.w, 1e-4)), 0.5), pb.vec2(0.5)));
  });
  // What the linear depth texture holds, without a filter, which would make up distances at the outline
  // of objects
  pb.func('Z_openPBRStoredDepth', [pb.vec2('uv')], function () {
    this.$l.size = ShaderHelper.getLinearDepthTextureSize(this);
    this.$l.texel = pb.clamp(pb.mul(this.uv, this.size), pb.vec2(0), pb.sub(this.size, pb.vec2(1)));
    this.$return(
      pb.max(pb.textureLoad(ShaderHelper.getLinearDepthTexture(this), pb.ivec2(this.texel), 0).r, 1e-7)
    );
  });
  pb.func('Z_openPBRBlurAround', [pb.float('center'), pb.float('around'), pb.float('gap')], function () {
    this.$return(
      pb.mix(
        pb.log2(this.center),
        pb.log2(this.around),
        pb.clamp(pb.div(pb.min(this.center, this.around), this.gap), 0, 1)
      )
    );
  });
  // A level of the copy of the scene through a spline
  pb.func(
    smoothFuncName,
    [pb.vec2('uv'), pb.float('lod'), ...(dispersedExits ? [pb.vec2('spread')] : [])],
    function () {
      this.$return(
        smoothSample(
          this,
          (uv) =>
            (dispersedExits
              ? this.Z_openPBRSpectrum(uv, this.spread, this.lod)
              : pb.textureSampleLevel(ShaderHelper.getSceneColorTexture(this), uv, this.lod)
                  .rgb) as PBShaderExp,
          this.uv,
          pb.max(
            pb.floor(pb.div(ShaderHelper.getSceneColorTextureSize(this), pb.exp2(this.lod))),
            pb.vec2(1)
          ) as PBShaderExp
        )
      );
    }
  );
  const params = [
    pb.vec3('worldPos'),
    pb.float('alpha'),
    ...(exit ? [pb.vec3('exit')] : []),
    ...(dispersedExits ? [pb.vec3('redExit'), pb.vec3('blueExit')] : [])
  ];
  pb.func(funcName, params, function () {
    const sceneColor = (uv: PBShaderExp, lod: PBShaderExp | number) =>
      (dispersedExits
        ? this.Z_openPBRSpectrum(uv, this.dispersed, lod)
        : pb.textureSampleLevel(ShaderHelper.getSceneColorTexture(this), uv, lod).rgb) as PBShaderExp;
    const smoothScene = (lod: PBShaderExp) =>
      this[smoothFuncName](this.uv, lod, ...(dispersedExits ? [this.dispersed] : [])) as PBShaderExp;
    const storedDepth = (uv: PBShaderExp) =>
      this.Z_openPBRStoredDepth(pb.add(uv, this.jitter)) as PBShaderExp;
    this.$l.size = ShaderHelper.getSceneColorTextureSize(this);
    this.$l.projection = ShaderHelper.getProjectionMatrix(this);
    this.$l.perspective = pb.sub(1, this.projection[3].w);
    this.$l.straight = this.Z_openPBRScreenPos(this.worldPos);
    this.$l.uv = exit ? this.Z_openPBRScreenPos(this.exit) : this.straight;
    if (exit) {
      // Bent surfaces show the scene smaller towards their outline, where it is filtered like any texture
      this.$l.stepX = pb.mul(pb.dpdx(this.uv), this.size);
      this.$l.stepY = pb.mul(pb.dpdy(this.uv), this.size);
      this.$l.footprint = pb.clamp(
        pb.sqrt(pb.max(pb.dot(this.stepX, this.stepX), pb.dot(this.stepY, this.stepY))),
        1,
        MAX_FOOTPRINT
      );
    }
    // The depth has the jitter, as the pixels of this surface do
    this.$l.clip = pb.mul(ShaderHelper.getViewProjectionMatrix(this), pb.vec4(this.worldPos, 1));
    this.$l.pixel = pb.add(pb.mul(pb.div(this.clip.xy, pb.max(this.clip.w, 1e-4)), 0.5), pb.vec2(0.5));
    this.$l.jitter = pb.sub(this.pixel, this.straight);
    this.$l.depth = pb.neg(pb.mul(ShaderHelper.getViewMatrix(this), pb.vec4(this.worldPos, 1)).z);
    this.$l.nearFar = ShaderHelper.getCameraParams(this).xy;

    if (exit) {
      // There is nothing to see beyond the border of the screen
      this.$l.border = pb.vec2(pb.mul(pb.div(this.size.y, this.size.x), SCREEN_BORDER), SCREEN_BORDER);
      this.$l.inside = pb.mul(
        pb.smoothStep(pb.vec2(0), this.border, this.uv),
        pb.smoothStep(pb.vec2(0), this.border, pb.sub(pb.vec2(1), this.uv))
      );
      this.$l.displaced = pb.mul(this.inside.x, this.inside.y);
      this.uv = pb.mix(this.straight, this.uv, this.displaced);
      // What is in front of the surface is not to be seen in it. The texture is made for a perspective
      // projection, whichever the camera has.
      this.$l.stored = storedDepth(this.uv);
      this.$l.depthBehind = pb.mix(
        pb.sub(pb.add(this.nearFar.x, this.nearFar.y), pb.div(this.nearFar.x, this.stored)),
        pb.mul(this.stored, this.nearFar.y),
        this.perspective
      );
      this.$l.unobstructed = pb.clamp(
        pb.div(pb.sub(this.depthBehind, this.depth), pb.mul(this.depth, FOREGROUND_RANGE)),
        0,
        1
      );
      this.uv = pb.mix(this.straight, this.uv, this.unobstructed);
      if (dispersedExits) {
        // Where the scene is displaced to for light that is bent one unit more, see DISPERSION_OFFSETS
        this.$l.dispersed = pb.mul(
          pb.sub(this.Z_openPBRScreenPos(this.blueExit), this.Z_openPBRScreenPos(this.redExit)),
          pb.mul(this.displaced, this.unobstructed, 1 / (DISPERSION_OFFSETS[2] - DISPERSION_OFFSETS[0]))
        );
      }
    }

    // A GGX lobe has no variance: the Gaussian is the one that half of the light is as close to the
    // centre in, whose deviation is the median over 1.177
    this.$l.a = pb.min(this.alpha, 0.8);
    this.$l.spread = pb.div(pb.mul(this.a, 2 / 1.177), pb.sub(1, pb.mul(this.a, this.a)));
    // Pixels for a unit of length at the distance 1, or at any without perspective
    this.$l.scale = pb.mul(this.spread, pb.abs(this.projection[1].y), this.size.y, 0.5);
    // The blur of what is at a distance is the scale times how far it is behind the surface, divided by
    // its distance with perspective. In terms of what the depth texture holds, that is one value less
    // another over the stored one with either projection, so the two are worked out once for all samples.
    this.$l.blurRange = pb.mul(
      pb.mix(
        pb.vec2(pb.sub(pb.add(this.nearFar.x, this.nearFar.y), this.depth), this.nearFar.x),
        pb.vec2(1, pb.div(this.depth, this.nearFar.y)),
        this.perspective
      ),
      this.scale
    );
    const blurAt = (uv: PBShaderExp) =>
      pb.max(pb.sub(this.blurRange.x, pb.div(this.blurRange.y, storedDepth(uv))), MIN_BLUR) as PBShaderExp;
    const sharpScene = () =>
      sceneColor(this.uv, exit ? (pb.log2(this.footprint) as PBShaderExp) : dispersedExits ? pb.float(0) : 0);
    // Nothing is blurred more than what is as far away as can be
    this.$if(pb.lessThan(pb.sub(this.blurRange.x, this.blurRange.y), SHARP_BLUR), function () {
      this.$return(sharpScene());
    });

    // The distance jumps at the outline of objects, where the blur is not to. What is next to the
    // point counts as far as its light and that of the point are spread over the gap between them:
    // what touches the surface keeps its outline. The circle of samples is turned by a different angle
    // at each pixel, so that it does not show. The angle stays the same from frame to frame: temporal
    // anti-aliasing does not average more than a few frames, and what it leaves of noise that changes
    // is seen to move.
    this.$l.angle = pb.mul(
      SSR_interleavedGradientNoise(this, pb.floor(pb.mul(this.pixel, this.size)), pb.float(0)),
      Math.PI * 0.25
    );
    this.$l.radius = pb.mul(this.size.y, DEPTH_RADIUS);
    this.$l.centerBlur = blurAt(this.uv);
    this.$l.blur = pb.float(0);
    // Eight points an eighth of a turn apart follow from one: the sine and cosine of each would cost
    // more than reading its depth
    this.$l.cosSin = pb.vec2(pb.cos(this.angle), pb.sin(this.angle));
    this.$l.axis0 = pb.div(pb.mul(this.cosSin, this.radius), this.size);
    this.$l.axis2 = pb.div(pb.mul(pb.vec2(pb.neg(this.cosSin.y), this.cosSin.x), this.radius), this.size);
    this.$l.axis1 = pb.mul(pb.add(this.axis0, this.axis2), Math.SQRT1_2);
    this.$l.axis3 = pb.mul(pb.sub(this.axis2, this.axis0), Math.SQRT1_2);
    for (const axis of [this.axis0, this.axis1, this.axis2, this.axis3]) {
      for (const around of [pb.add(this.uv, axis), pb.sub(this.uv, axis)]) {
        this.blur = pb.add(
          this.blur,
          this.Z_openPBRBlurAround(this.centerBlur, blurAt(around as PBShaderExp), this.radius)
        );
      }
    }
    this.blur = pb.exp2(pb.mul(this.blur, 0.125));
    if (exit) {
      // The variance of a box as wide as the footprint, without that of a single texel
      this.blur = pb.sqrt(
        pb.add(pb.mul(this.blur, this.blur), pb.div(pb.sub(pb.mul(this.footprint, this.footprint), 1), 12))
      );
    }
    // Two levels, mixed for the squares of their deviations to make up that of the blur. Nothing less
    // than the blur of the first level comes out of it: below, it is mixed with the scene as it is.
    this.$l.relative = pb.div(this.blur, SPLINE_BLUR);
    this.$l.lastLod = pb.sub(pb.floor(pb.log2(pb.min(this.size.x, this.size.y))), 1);
    this.$l.lod = pb.clamp(pb.floor(pb.log2(this.relative)), 0, this.lastLod);
    this.relative = pb.div(this.relative, pb.exp2(this.lod));
    this.$l.blurred = pb.mix(
      smoothScene(this.lod as PBShaderExp),
      smoothScene(pb.min(pb.add(this.lod, 1), this.lastLod) as PBShaderExp),
      pb.clamp(pb.div(pb.sub(pb.mul(this.relative, this.relative), 1), 3), 0, 1)
    );
    this.$if(pb.lessThan(this.relative, 1), function () {
      this.blurred = pb.mix(sharpScene(), this.blurred, pb.mul(this.relative, this.relative));
    });
    this.$return(this.blurred);
  });
  return scope.$g[funcName](
    worldPos,
    alpha,
    ...(exit ? [exit] : []),
    ...(dispersedExits ?? [])
  ) as PBShaderExp;
}
