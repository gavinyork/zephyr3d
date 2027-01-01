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
/** Blur in pixels that stands for none at all */
const MIN_BLUR = 0.01;
/** Frames after which the pattern of the noise comes back */
const NOISE_FRAMES = 64;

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
 * The scene behind a surface as it is seen through it, out of the copy of the scene drawn so far.
 *
 * The blur is that of a cone which opens at the surface: what touches the surface stays sharp, and the
 * further away something is the more it is blurred.
 *
 * @param worldPos - Point on the surface
 * @param exit - Point where the ray from the camera leaves the body, in world space, or null for a
 * sheet, which displaces nothing
 * @param alpha - See openPBRTransmissionAlpha
 * @returns vec3
 *
 * @internal
 */
export function openPBRSceneBehind(
  scope: PBInsideFunctionScope,
  worldPos: PBShaderExp,
  exit: Nullable<PBShaderExp>,
  alpha: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = exit ? 'Z_openPBRSceneBehind' : 'Z_openPBRSceneBehindSheet';
  pb.func('Z_openPBRScreenPos', [pb.vec3('pos')], function () {
    this.$l.clip = pb.mul(ShaderHelper.getViewProjectionMatrix(this), pb.vec4(this.pos, 1));
    this.$return(pb.add(pb.mul(pb.div(this.clip.xy, pb.max(this.clip.w, 1e-4)), 0.5), pb.vec2(0.5)));
  });
  // Read without a filter, which would make up distances at the outline of objects
  pb.func('Z_openPBRDepthBehind', [pb.vec2('uv'), pb.float('perspective')], function () {
    this.$l.size = ShaderHelper.getLinearDepthTextureSize(this);
    this.$l.texel = pb.clamp(pb.mul(this.uv, this.size), pb.vec2(0), pb.sub(this.size, pb.vec2(1)));
    this.$l.depth = pb.textureLoad(ShaderHelper.getLinearDepthTexture(this), pb.ivec2(this.texel), 0).r;
    this.$l.nearFar = ShaderHelper.getCameraParams(this).xy;
    // The texture is made for a perspective projection, whichever the camera has
    this.$return(
      pb.mix(
        pb.sub(pb.add(this.nearFar.x, this.nearFar.y), pb.div(this.nearFar.x, pb.max(this.depth, 1e-7))),
        pb.mul(this.depth, this.nearFar.y),
        this.perspective
      )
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
  const params = [pb.vec3('worldPos'), pb.float('alpha'), ...(exit ? [pb.vec3('exit')] : [])];
  pb.func(funcName, params, function () {
    const sceneColor = (uv: PBShaderExp, lod: PBShaderExp | number) =>
      pb.textureSampleLevel(ShaderHelper.getSceneColorTexture(this), uv, lod).rgb as PBShaderExp;
    const depthBehind = (uv: PBShaderExp) => this.Z_openPBRDepthBehind(uv, this.perspective) as PBShaderExp;
    this.$l.size = ShaderHelper.getSceneColorTextureSize(this);
    this.$l.projection = ShaderHelper.getProjectionMatrix(this);
    this.$l.perspective = pb.sub(1, this.projection[3].w);
    this.$l.straight = this.Z_openPBRScreenPos(this.worldPos);
    this.$l.uv = exit ? this.Z_openPBRScreenPos(this.exit) : this.straight;
    this.$l.depth = pb.neg(pb.mul(ShaderHelper.getViewMatrix(this), pb.vec4(this.worldPos, 1)).z);

    if (exit) {
      // There is nothing to see beyond the border of the screen
      this.$l.border = pb.vec2(pb.mul(pb.div(this.size.y, this.size.x), SCREEN_BORDER), SCREEN_BORDER);
      this.$l.inside = pb.mul(
        pb.smoothStep(pb.vec2(0), this.border, this.uv),
        pb.smoothStep(pb.vec2(0), this.border, pb.sub(pb.vec2(1), this.uv))
      );
      this.uv = pb.mix(this.straight, this.uv, pb.mul(this.inside.x, this.inside.y));
      // What is in front of the surface is not to be seen in it
      this.uv = pb.mix(
        this.straight,
        this.uv,
        pb.clamp(pb.div(pb.sub(depthBehind(this.uv), this.depth), pb.mul(this.depth, FOREGROUND_RANGE)), 0, 1)
      );
    }

    // A GGX lobe has no variance: the Gaussian is the one that half of the light is as close to the
    // centre in, whose deviation is the median over 1.177
    this.$l.a = pb.min(this.alpha, 0.8);
    this.$l.spread = pb.div(pb.mul(this.a, 2 / 1.177), pb.sub(1, pb.mul(this.a, this.a)));
    // Pixels for a unit of length at the distance 1, or at any without perspective
    this.$l.scale = pb.mul(this.spread, pb.abs(this.projection[1].y), this.size.y, 0.5);
    const blurAt = (depth: PBShaderExp) =>
      pb.div(
        pb.mul(this.scale, pb.max(pb.sub(depth, this.depth), 0)),
        pb.mix(pb.float(1), pb.max(depth, 1e-4), this.perspective)
      ) as PBShaderExp;
    // Nothing is blurred more than what is as far away as can be
    this.$if(
      pb.lessThan(blurAt(ShaderHelper.getCameraParams(this).y as PBShaderExp), SHARP_BLUR),
      function () {
        this.$return(sceneColor(this.uv, 0));
      }
    );

    // Four samples in a square, turned by a different angle at each pixel, and in each frame too
    // where the camera moves within the pixel for temporal anti-aliasing
    this.$l.frame = pb.float(0);
    this.$if(
      pb.notEqual(pb.dot(ShaderHelper.getProjectionMatrixJitterValue(this), pb.vec2(1)), 0),
      function () {
        this.frame = pb.mod(pb.float(ShaderHelper.getFramestamp(this)), NOISE_FRAMES);
      }
    );
    this.$l.angle = pb.mul(
      SSR_interleavedGradientNoise(this, pb.floor(pb.mul(this.straight, this.size)), this.frame),
      Math.PI * 0.5
    );
    this.$l.side = pb.vec2(pb.cos(this.angle), pb.sin(this.angle));
    this.$l.across = pb.vec2(pb.neg(this.side.y), this.side.x);
    const corners = (offset: PBShaderExp, sample: (uv: PBShaderExp) => PBShaderExp) =>
      pb.add(
        sample(pb.add(this.uv, pb.mul(this.side, offset)) as PBShaderExp),
        sample(pb.sub(this.uv, pb.mul(this.side, offset)) as PBShaderExp),
        sample(pb.add(this.uv, pb.mul(this.across, offset)) as PBShaderExp),
        sample(pb.sub(this.uv, pb.mul(this.across, offset)) as PBShaderExp)
      ) as PBShaderExp;
    // The distance jumps at the outline of objects, where the blur is not to. What is next to the
    // point counts as far as its light and that of the point are spread over the gap between them:
    // what touches the surface keeps its outline.
    this.$l.radius = pb.mul(this.size.y, DEPTH_RADIUS);
    this.$l.centerBlur = pb.max(blurAt(depthBehind(this.uv)), MIN_BLUR);
    this.$l.blur = pb.exp2(
      pb.mul(
        corners(pb.div(pb.vec2(this.radius), this.size) as PBShaderExp, (uv) =>
          this.Z_openPBRBlurAround(this.centerBlur, pb.max(blurAt(depthBehind(uv)), MIN_BLUR), this.radius)
        ),
        0.25
      )
    );
    // Deviation of the samples together: half a texel for the texture, half for where they are
    this.$l.texel = pb.mul(this.blur, Math.SQRT2);
    this.$l.lod = pb.clamp(
      pb.log2(pb.max(this.texel, 1e-4)),
      0,
      pb.sub(pb.floor(pb.log2(pb.min(this.size.x, this.size.y))), 1)
    );
    this.$l.offset = pb.div(pb.vec2(pb.mul(pb.min(this.texel, pb.exp2(this.lod)), Math.SQRT1_2)), this.size);
    this.$return(
      pb.mul(
        corners(this.offset, (uv) => sceneColor(uv, this.lod)),
        0.25
      )
    );
  });
  return scope.$g[funcName](worldPos, alpha, ...(exit ? [exit] : [])) as PBShaderExp;
}
