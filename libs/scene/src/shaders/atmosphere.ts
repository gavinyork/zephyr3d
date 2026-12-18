import type {
  AbstractDevice,
  BindGroup,
  FrameBuffer,
  GPUDataBuffer,
  GPUProgram,
  PBInsideFunctionScope,
  PBGlobalScope,
  PBShaderExp,
  ProgramBuilder,
  Texture2D
} from '@zephyr3d/device';
import { drawFullscreenQuad } from '../render/fullscreenquad';
import { fetchSampler } from '../utility/misc';
import type { Nullable } from '@zephyr3d/base';
import { Matrix4x4, Vector3, Vector4 } from '@zephyr3d/base';
import { uniformSphereSamples } from '../values';
import { getDevice } from '../app/api';

const TRANSMITTANCE_SAMPLES = 16;
const RAYLEIGH_SIGMA = [5.802, 13.558, 33.1];
const MIE_SIGMA = 3.996;
const MIE_ABSORPTION_SIGMA = 4.4;
const OZONE_ABSORPTION_SIGMA = [0.65, 1.881, 0.085];

/**
 * Lowest observer altitude above the ground, in meters. Keeps the sky visible
 * when the camera is at or below the virtual planet surface.
 * @internal
 */
export const MIN_OBSERVER_ALTITUDE = 5;

/** @internal */
export type AtmosphereParams = {
  plantRadius: number;
  atmosphereHeight: number;
  rayleighScatteringHeight: number;
  mieScatteringHeight: number;
  mieAnstropy: number;
  ozoneCenter: number;
  ozoneWidth: number;
  /** Albedo of the virtual planet ground */
  groundAlbedo: Vector3;
  apDistance: number;
  /**
   * Scales the distances the aerial perspective integrates over, making distant objects hazier (>1)
   * or clearer (<1). Does not affect the sky.
   */
  apViewDistanceScale: number;
  /**
   * Virtual distance of the aerial perspective: surfaces are hazed as if this many times farther
   * away. Does not affect the sky. See {@link AtmosphereParams.apStretchHeight}.
   */
  apHorizontalScale: number;
  /**
   * Altitude in atmosphere meters a line of sight lengthened by
   * {@link AtmosphereParams.apHorizontalScale} levels off towards. One rising from the observer
   * is lengthened along itself, its rise growing by the same factor, until it nears this altitude;
   * one falling is lengthened along the ground, its end at the altitude of the surface. 0 (or an
   * observer above it) lengthens every line of sight along the ground.
   */
  apStretchHeight: number;
  /**
   * Distance from the camera, in atmosphere meters, where aerial perspective starts; nearer
   * surfaces get none. The LUT depth slices cover [apStartDepth, apStartDepth + apDistance]
   */
  apStartDepth: number;
  cameraWorldMatrix: Matrix4x4;
  lightDir: Vector3;
  lightColor: Vector4;
  cameraAspect: number;
  cameraTanHalfFovy: number;
  /** Atmosphere meters per world unit */
  cameraHeightScale: number;
  /**
   * Observer altitude above the ground, in meters. Every atmosphere computation runs in the
   * observer's local frame: planet center at the origin, observer at (0, R + altitude, 0).
   */
  observerAltitude: number;
  /**
   * World to observer-local rotation. Its Y row is the local up; at the world origin it is the
   * identity. `lightDir` and `cameraWorldMatrix` are stored in this frame.
   */
  skyViewReferential: Matrix4x4;
};

/** @internal */
export function getDefaultAtmosphereParams() {
  return {
    plantRadius: 6360000,
    atmosphereHeight: 60000,
    rayleighScatteringHeight: 8000,
    mieScatteringHeight: 1200,
    mieAnstropy: 0.8,
    ozoneCenter: 25000,
    ozoneWidth: 15000,
    groundAlbedo: new Vector3(0.401978, 0.401978, 0.401978),
    apDistance: 96000,
    apViewDistanceScale: 1,
    apHorizontalScale: 1,
    apStretchHeight: 2000,
    apStartDepth: 100,
    cameraWorldMatrix: Matrix4x4.identity(),
    lightDir: new Vector3(1, 0, 0),
    lightColor: new Vector4(1, 1, 1, 10),
    cameraAspect: 1,
    cameraTanHalfFovy: 1,
    cameraHeightScale: 1,
    observerAltitude: MIN_OBSERVER_ALTITUDE,
    skyViewReferential: Matrix4x4.identity()
  } as AtmosphereParams;
}

const defaultAtmosphereParams = getDefaultAtmosphereParams();

let currentAtmosphereParams: Nullable<AtmosphereParams> = null;

/**
 * Compares the parameters the LUTs were last drawn with to the next ones exactly rather than within
 * a tolerance, so the LUTs a frame reads are always the ones its own parameters draw, whatever
 * parameters came before.
 */
function checkParams(other?: Partial<AtmosphereParams>) {
  const result = {
    transmittance: false,
    multiScattering: false,
    skyView: false,
    aerialPerspective: false
  };
  other = { ...defaultAtmosphereParams, ...other };
  if (!currentAtmosphereParams) {
    currentAtmosphereParams = {
      ...defaultAtmosphereParams,
      lightDir: new Vector3(defaultAtmosphereParams.lightDir),
      lightColor: new Vector4(defaultAtmosphereParams.lightColor),
      groundAlbedo: new Vector3(defaultAtmosphereParams.groundAlbedo),
      cameraWorldMatrix: new Matrix4x4(defaultAtmosphereParams.cameraWorldMatrix),
      skyViewReferential: new Matrix4x4(defaultAtmosphereParams.skyViewReferential)
    };
    result.transmittance = true;
    result.multiScattering = true;
    result.skyView = true;
    result.aerialPerspective = true;
  } else {
    result.transmittance =
      currentAtmosphereParams.plantRadius !== other.plantRadius ||
      currentAtmosphereParams.atmosphereHeight !== other.atmosphereHeight ||
      currentAtmosphereParams.rayleighScatteringHeight !== other.rayleighScatteringHeight ||
      currentAtmosphereParams.mieScatteringHeight !== other.mieScatteringHeight ||
      currentAtmosphereParams.ozoneCenter !== other.ozoneCenter ||
      currentAtmosphereParams.ozoneWidth !== other.ozoneWidth;
    // The multi-scattering LUT uses an isotropic phase and a unit light, so it depends on the
    // medium only (see integralMultiScattering).
    result.multiScattering =
      result.transmittance || !currentAtmosphereParams.groundAlbedo.equalsTo(other.groundAlbedo!, 0);
    // The sky view LUT is a full lat-long sphere around the observer in its local frame: the camera
    // orientation does not affect it, its altitude and the local light direction do, and so does
    // the local frame itself where the cloud shadow is traced in planet-fixed space.
    result.skyView =
      result.transmittance ||
      result.multiScattering ||
      currentAtmosphereParams.mieAnstropy !== other.mieAnstropy ||
      currentAtmosphereParams.observerAltitude !== other.observerAltitude ||
      !currentAtmosphereParams.lightDir.equalsTo(other.lightDir!, 0) ||
      !currentAtmosphereParams.lightColor.equalsTo(other.lightColor!, 0) ||
      !currentAtmosphereParams.skyViewReferential.equalsTo(other.skyViewReferential!, 0);
    result.aerialPerspective =
      result.transmittance ||
      result.multiScattering ||
      result.skyView ||
      currentAtmosphereParams.apDistance !== other.apDistance ||
      currentAtmosphereParams.apViewDistanceScale !== other.apViewDistanceScale ||
      currentAtmosphereParams.apHorizontalScale !== other.apHorizontalScale ||
      currentAtmosphereParams.apStretchHeight !== other.apStretchHeight ||
      currentAtmosphereParams.apStartDepth !== other.apStartDepth ||
      currentAtmosphereParams.cameraAspect !== other.cameraAspect ||
      currentAtmosphereParams.cameraTanHalfFovy !== other.cameraTanHalfFovy ||
      !currentAtmosphereParams.cameraWorldMatrix.equalsTo(other.cameraWorldMatrix!, 0);
  }
  if (result.transmittance) {
    currentAtmosphereParams.plantRadius = other.plantRadius!;
    currentAtmosphereParams.atmosphereHeight = other.atmosphereHeight!;
    currentAtmosphereParams.rayleighScatteringHeight = other.rayleighScatteringHeight!;
    currentAtmosphereParams.mieScatteringHeight = other.mieScatteringHeight!;
    currentAtmosphereParams.ozoneCenter = other.ozoneCenter!;
    currentAtmosphereParams.ozoneWidth = other.ozoneWidth!;
  }
  if (result.multiScattering) {
    currentAtmosphereParams.groundAlbedo.set(other.groundAlbedo!);
  }
  if (result.skyView) {
    currentAtmosphereParams.mieAnstropy = other.mieAnstropy!;
    currentAtmosphereParams.observerAltitude = other.observerAltitude!;
    currentAtmosphereParams.lightDir.set(other.lightDir!);
    currentAtmosphereParams.lightColor.set(other.lightColor!);
    currentAtmosphereParams.skyViewReferential.set(other.skyViewReferential!);
  }
  if (result.aerialPerspective) {
    currentAtmosphereParams.apDistance = other.apDistance!;
    currentAtmosphereParams.apViewDistanceScale = other.apViewDistanceScale!;
    currentAtmosphereParams.apHorizontalScale = other.apHorizontalScale!;
    currentAtmosphereParams.apStretchHeight = other.apStretchHeight!;
    currentAtmosphereParams.apStartDepth = other.apStartDepth!;
    currentAtmosphereParams.cameraAspect = other.cameraAspect!;
    currentAtmosphereParams.cameraTanHalfFovy = other.cameraTanHalfFovy!;
    currentAtmosphereParams.cameraWorldMatrix.set(other.cameraWorldMatrix!);
  }
  return result;
}

/** @internal */
export function rayIntersectSphere(
  scope: PBInsideFunctionScope,
  f3Center: PBShaderExp,
  fRadius: PBShaderExp,
  f3RayStart: PBShaderExp,
  f3RayDir: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'z_rayIntersectSphere';
  pb.func(
    funcName,
    [pb.vec3('center'), pb.float('radius'), pb.vec3('rayStart'), pb.vec3('rayDir')],
    function () {
      this.$l.OS = pb.length(pb.sub(this.center, this.rayStart));
      this.$l.SH = pb.dot(pb.sub(this.center, this.rayStart), this.rayDir);
      this.$l.OH = pb.sqrt(pb.max(pb.sub(pb.mul(this.OS, this.OS), pb.mul(this.SH, this.SH)), 0));
      this.$if(pb.greaterThan(this.OH, this.radius), function () {
        this.$return(pb.float(-1));
      });
      this.$l.PH = pb.sqrt(pb.max(pb.sub(pb.mul(this.radius, this.radius), pb.mul(this.OH, this.OH)), 0));
      this.$l.t1 = pb.sub(this.SH, this.PH);
      this.$l.t2 = pb.add(this.SH, this.PH);
      this.$return(this.$choice(pb.lessThan(this.t1, 0), this.t2, this.t1));
    }
  );
  return scope[funcName](f3Center, fRadius, f3RayStart, f3RayDir) as PBShaderExp;
}

/**
 * Far intersection of a ray with a sphere, -1 when missed. For a start inside the sphere this is
 * where the ray leaves it: unlike {@link rayIntersectSphere} it cannot mistake a near root that float
 * error nudged above 0 for the exit in IntegrateSingleScatteredLuminance).
 * @internal
 */
export function rayIntersectSphereFar(
  scope: PBInsideFunctionScope,
  fRadius: PBShaderExp,
  f3RayStart: PBShaderExp,
  f3RayDir: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'z_rayIntersectSphereFar';
  pb.func(funcName, [pb.float('radius'), pb.vec3('rayStart'), pb.vec3('rayDir')], function () {
    this.$l.OS = pb.length(this.rayStart);
    this.$l.SH = pb.neg(pb.dot(this.rayStart, this.rayDir));
    this.$l.OH = pb.sqrt(pb.max(pb.sub(pb.mul(this.OS, this.OS), pb.mul(this.SH, this.SH)), 0));
    this.$if(pb.greaterThan(this.OH, this.radius), function () {
      this.$return(pb.float(-1));
    });
    this.$l.PH = pb.sqrt(pb.max(pb.sub(pb.mul(this.radius, this.radius), pb.mul(this.OH, this.OH)), 0));
    this.$return(pb.add(this.SH, this.PH));
  });
  return scope[funcName](fRadius, f3RayStart, f3RayDir) as PBShaderExp;
}

/** @internal */
export function transmittanceToSky(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f3Pos: PBShaderExp,
  f3Dir: PBShaderExp,
  texLut: PBShaderExp,
  planetShadow = true
) {
  const pb = scope.$builder;
  const funcName = planetShadow ? 'z_transmittanceToSky' : 'z_transmittanceToSkyNoShadow';
  const Params = getAtmosphereParamsStruct(pb);
  pb.func(funcName, [Params('params'), pb.vec3('p'), pb.vec3('dir')], function () {
    this.$l.bottomRadius = this.params.plantRadius;
    this.$l.topRadius = pb.add(this.params.plantRadius, this.params.atmosphereHeight);
    this.$l.upVector = pb.normalize(this.p);
    // Planet shadow. The LUT only parameterizes zenith..horizon: a direction below the horizon
    // would clamp to the horizon texel and keep the sun lit after it has set. Test the planet
    // analytically instead, from a point lifted 1m to stay clear of float error on the sphere.
    // Shadowed when either root lies ahead, i.e. the far one does: near the ground the near root
    // is a few metres, within the float error of the 6000 km radius, and can come out exactly 0
    if (planetShadow) {
      this.$l.tPlanet = rayIntersectSphereFar(
        this,
        this.bottomRadius,
        pb.add(this.p, this.upVector),
        this.dir
      );
      this.$if(pb.greaterThan(this.tPlanet, 0), function () {
        this.$return(pb.vec3(0));
      });
    }
    // Above the atmosphere the LUT has no entry: look it up from where the ray enters it.
    this.$l.pos = this.p;
    this.$if(pb.greaterThan(pb.length(this.p), this.topRadius), function () {
      this.$l.tTop = rayIntersectSphere(this, pb.vec3(0), this.topRadius, this.p, this.dir);
      this.$if(pb.lessThan(this.tTop, 0), function () {
        this.$return(pb.vec3(1));
      });
      this.pos = pb.add(this.p, pb.mul(this.dir, this.tTop));
      this.upVector = pb.normalize(this.pos);
    });
    this.$l.cosTheta = pb.dot(this.upVector, this.dir);
    this.$l.r = pb.min(pb.length(this.pos), this.topRadius);
    this.$l.uv = transmittanceLutToUV(this, this.bottomRadius, this.topRadius, this.cosTheta, this.r);
    this.$return(pb.textureSampleLevel(texLut, this.uv, 0).rgb);
  });
  return scope[funcName](stParams, f3Pos, f3Dir);
}

/** @internal */
export function rayleighCoefficient(
  scope: PBInsideFunctionScope,
  fRayleighScatteringHeight: PBShaderExp,
  fH: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'z_rayleighCoefficient';
  pb.func(funcName, [pb.float('rayleighScatteringHeight'), pb.float('h')], function () {
    this.$l.sigma = pb.mul(pb.vec3(RAYLEIGH_SIGMA[0], RAYLEIGH_SIGMA[1], RAYLEIGH_SIGMA[2]), 1e-6);
    this.$l.rho_h = pb.exp(pb.neg(pb.div(pb.max(this.h, 0), this.rayleighScatteringHeight)));
    this.$return(pb.mul(this.sigma, this.rho_h));
  });
  return scope[funcName](fRayleighScatteringHeight, fH);
}

/** @internal */
export function rayleighPhase(scope: PBInsideFunctionScope, fCosTheta: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'z_rayleighPhase';
  pb.func(funcName, [pb.float('cosTheta')], function () {
    this.$return(pb.mul(3 / (16 * Math.PI), pb.add(1, pb.mul(this.cosTheta, this.cosTheta))));
  });
  return scope[funcName](fCosTheta);
}

/** @internal */
export function mieCoefficient(
  scope: PBInsideFunctionScope,
  fMieScatteringHeight: PBShaderExp,
  fH: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'z_mieCoefficient';
  pb.func(funcName, [pb.float('mieScatteringHeight'), pb.float('h')], function () {
    this.$l.sigma = pb.mul(pb.vec3(MIE_SIGMA), 1e-6);
    this.$l.rho_h = pb.exp(pb.neg(pb.div(pb.max(this.h, 0), this.mieScatteringHeight)));
    this.$return(pb.mul(this.sigma, this.rho_h));
  });
  return scope[funcName](fMieScatteringHeight, fH);
}

/** @internal */
export function miePhase(scope: PBInsideFunctionScope, fMieAnstropy: PBShaderExp, fCosTheta: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'z_miePhase';
  pb.func(funcName, [pb.float('g'), pb.float('cosTheta')], function () {
    this.$l.g2 = pb.mul(this.g, this.g);
    this.$l.denom = pb.sub(pb.add(1, this.g2), pb.mul(this.g, this.cosTheta, 2));
    this.$return(pb.div(pb.sub(1, this.g2), pb.mul(4 * Math.PI, this.denom, pb.sqrt(this.denom))));
  });
  return scope[funcName](fMieAnstropy, fCosTheta);
}

/** @internal */
export function mieAbsorption(
  scope: PBInsideFunctionScope,
  fMieScatteringHeight: PBShaderExp,
  fH: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'z_mieAbsorption';
  pb.func(funcName, [pb.float('mieScatteringHeight'), pb.float('h')], function () {
    this.$l.sigma = pb.mul(pb.vec3(MIE_ABSORPTION_SIGMA), 1e-6);
    this.$l.rho_h = pb.exp(pb.neg(pb.div(pb.max(this.h, 0), this.mieScatteringHeight)));
    this.$return(pb.mul(this.sigma, this.rho_h));
  });
  return scope[funcName](fMieScatteringHeight, fH);
}

/** @internal */
export function ozoneAbsorption(
  scope: PBInsideFunctionScope,
  fOzoneLevelCenterHeight: PBShaderExp,
  fOzoneLevelWidth: PBShaderExp,
  fH: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'z_ozoneAbsorption';
  pb.func(funcName, [pb.float('center'), pb.float('width'), pb.float('h')], function () {
    this.$l.sigma = pb.mul(
      pb.vec3(OZONE_ABSORPTION_SIGMA[0], OZONE_ABSORPTION_SIGMA[1], OZONE_ABSORPTION_SIGMA[2]),
      1e-6
    );
    this.$l.rho_h = pb.max(0, pb.sub(1, pb.div(pb.abs(pb.sub(this.h, this.center)), this.width)));
    this.$return(pb.mul(this.sigma, this.rho_h));
  });
  return scope[funcName](fOzoneLevelCenterHeight, fOzoneLevelWidth, fH);
}

/**
 * Sun light reflected by the virtual planet ground at `groundPos`, per unit illuminance: a Lambertian
 * surface of albedo `groundAlbedo` lit through the atmosphere. Multiply by the throughput from the observer.
 * @internal
 */
export function groundBounce(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f3GroundPos: PBShaderExp,
  f3LightDir: PBShaderExp,
  texTransmittanceLut: PBShaderExp
) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'z_groundBounce';
  pb.func(funcName, [Params('params'), pb.vec3('groundPos'), pb.vec3('lightDir')], function () {
    this.$l.up = pb.normalize(this.groundPos);
    this.$l.NdotL = pb.clamp(pb.dot(this.up, this.lightDir), 0, 1);
    this.$l.transmittanceToLight = transmittanceToSky(
      this,
      this.params,
      this.groundPos,
      this.lightDir,
      texTransmittanceLut,
      false
    );
    this.$return(pb.mul(this.transmittanceToLight, this.params.groundAlbedo, this.NdotL, 1 / Math.PI));
  });
  return scope[funcName](stParams, f3GroundPos, f3LightDir) as PBShaderExp;
}

/**
 * Single scattering along a view ray, plus multiple scattering from the LUT.
 *
 * @param withGround - Stop the ray at the planet ground.
 * @param groundLit - When the ray ends on the ground (not cut short by `maxDis`), add the sun light
 *   the ground reflects. Implies `withGround`.
 * @param apScale - Scale the integrated segment lengths by `params.apViewDistanceScale`, for the
 *   aerial perspective. The medium is still sampled at the true positions.
 */
/**
 * Cloud shadow map a sky view integration samples, see {@link getSkyView}.
 * @public
 */
export interface AtmosphereCloudShadowBindings {
  /** The map: (front depth km, mean extinction 1/m, max optical depth) */
  texture: PBShaderExp;
  /** Struct of {@link getAtmosphereCloudShadowStruct} */
  params: PBShaderExp;
}

/**
 * Uniforms of the cloud shadow map in the atmosphere passes: planet-fixed position to map u, v
 * and depth along the light in km as dot(row.xyz, p) + row.w, and (far depth km, strength).
 * @internal
 */
export function getAtmosphereCloudShadowStruct(pb: ProgramBuilder) {
  return pb.defineStruct([pb.vec4('rowU'), pb.vec4('rowV'), pb.vec4('rowDepth'), pb.vec4('params')]);
}

/**
 * Values of a cloud shadow map for the atmosphere passes.
 * @internal
 */
export interface AtmosphereCloudShadow {
  texture: Texture2D;
  rowU: Vector4;
  rowV: Vector4;
  rowDepth: Vector4;
  /** (far depth km, on atmosphere strength, 0, 0) */
  params: Vector4;
}

/**
 * Cloud shadow factor at an observer-local position, lerped toward 1 by the on-atmosphere
 * strength.
 */
function atmosphereCloudShadow(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  pos: PBShaderExp,
  cloudShadow: AtmosphereCloudShadowBindings
) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'z_atmosphereCloudShadow';
  pb.func(funcName, [Params('params'), pb.vec3('pos')], function () {
    this.$l.cs = cloudShadow.params;
    // Observer-local to planet-fixed, as the clouds are traced
    this.$l.planet = pb.mul(pb.vec4(this.pos, 0), this.params.skyViewReferential).xyz;
    this.$l.uv = pb.vec2(
      pb.add(pb.dot(this.cs.rowU.xyz, this.planet), this.cs.rowU.w),
      pb.add(pb.dot(this.cs.rowV.xyz, this.planet), this.cs.rowV.w)
    );
    this.$l.depthKm = pb.clamp(
      pb.add(pb.dot(this.cs.rowDepth.xyz, this.planet), this.cs.rowDepth.w),
      0,
      this.cs.params.x
    );
    this.$l.data = pb.textureSampleLevel(cloudShadow.texture, this.uv, 0).rgb;
    this.$l.od = pb.min(this.data.z, pb.mul(this.data.y, pb.max(0, pb.sub(this.depthKm, this.data.x)), 1000));
    this.$l.t = pb.clamp(pb.exp(pb.neg(this.od)), 0, 1);
    this.$return(pb.clamp(pb.mix(1, this.t, this.cs.params.y), 0, 1));
  });
  return pb.getGlobalScope()[funcName](stParams, pos) as PBShaderExp;
}

export function getSkyView(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f3EyePos: PBShaderExp,
  f3ViewDir: PBShaderExp,
  fMaxDis: PBShaderExp,
  texTransmittanceLut: PBShaderExp,
  texMultiScatteringLut: PBShaderExp,
  withGround = true,
  groundLit = false,
  apScale = false,
  cloudShadow?: Nullable<AtmosphereCloudShadowBindings>
) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = `z_getSkyView${withGround ? '_G' : ''}${groundLit ? '_L' : ''}${apScale ? '_AP' : ''}${
    cloudShadow ? '_CS' : ''
  }`;
  pb.func(
    funcName,
    [Params('params'), pb.vec3('eyePos'), pb.vec3('viewDir'), pb.float('maxDis')],
    function () {
      const N_SAMPLE = 32;
      this.$l.color = pb.vec3(0);
      this.$l.topRadius = pb.add(this.params.plantRadius, this.params.atmosphereHeight);
      this.$l.eye = this.eyePos;
      this.$l.maxDistance = this.maxDis;
      this.$l.dis = rayIntersectSphere(this, pb.vec3(0), this.topRadius, this.eye, this.viewDir);
      this.$if(pb.lessThan(this.dis, 0), function () {
        this.$return(pb.vec4(0, 0, 0, 1));
      });
      this.$if(pb.greaterThan(pb.length(this.eye), this.topRadius), function () {
        this.$l.tEnter = this.dis;
        this.eye = pb.add(this.eye, pb.mul(this.viewDir, this.tEnter));
        this.eye = pb.sub(this.eye, pb.normalize(this.eye));
        this.$if(pb.greaterThanEqual(this.maxDistance, 0), function () {
          this.maxDistance = pb.sub(this.maxDistance, this.tEnter);
          this.$if(pb.lessThanEqual(this.maxDistance, 0), function () {
            this.$return(pb.vec4(0, 0, 0, 1));
          });
        });
        this.dis = pb.max(rayIntersectSphereFar(this, this.topRadius, this.eye, this.viewDir), 0);
      });
      this.$l.hitGround = pb.bool(false);
      if (withGround || groundLit) {
        this.$l.d = rayIntersectSphere(this, pb.vec3(0), this.params.plantRadius, this.eye, this.viewDir);
        this.$if(pb.and(pb.greaterThan(this.d, 0), pb.lessThanEqual(this.d, this.dis)), function () {
          this.dis = this.d;
          this.hitGround = pb.bool(true);
        });
      }
      this.$if(
        pb.and(pb.greaterThanEqual(this.maxDistance, 0), pb.lessThan(this.maxDistance, this.dis)),
        function () {
          this.dis = this.maxDistance;
          this.hitGround = pb.bool(false);
        }
      );
      this.$l.ds = pb.div(this.dis, N_SAMPLE);
      this.$l.p = pb.add(this.eye, pb.mul(this.viewDir, this.ds, 0.5));
      this.$l.sunLuminance = pb.mul(this.params.lightColor.rgb, this.params.lightColor.a);
      this.$l.throughput = pb.vec3(1);
      this.$for(pb.int('i'), 0, N_SAMPLE, function () {
        this.$l.h = pb.sub(pb.length(this.p), this.params.plantRadius);
        this.$l.extinction = pb.add(
          rayleighCoefficient(this, this.params.rayleighScatteringHeight, this.h),
          mieCoefficient(this, this.params.mieScatteringHeight, this.h),
          ozoneAbsorption(this, this.params.ozoneCenter, this.params.ozoneWidth, this.h),
          mieAbsorption(this, this.params.mieScatteringHeight, this.h)
        );
        this.$l.sampleTransmittance = pb.exp(
          pb.neg(pb.mul(this.extinction, this.ds, apScale ? this.params.apViewDistanceScale : 1))
        );
        this.$l.t1 = transmittanceToSky(this, this.params, this.p, this.params.lightDir, texTransmittanceLut);
        if (cloudShadow) {
          // Cloud shadow on the single scattering only:
          // shadow *= saturate(lerp(1, cloud transmittance, onAtmosphereStrength))
          this.t1 = pb.mul(this.t1, atmosphereCloudShadow(this, this.params, this.p, cloudShadow));
        }
        this.$l.s = scattering(this, this.params, this.p, this.viewDir);
        // Multi-scattering is diffuse light left after single scattering: not planet shadowed.
        this.$l.multiScattering = getMultiScattering(this, this.params, this.p, texMultiScatteringLut);
        this.$l.S = pb.mul(pb.add(pb.mul(this.t1, this.s), this.multiScattering), this.sunLuminance);
        // Integrate the source term analytically over the segment instead of weighting it by the
        // transmittance to the segment end, which darkens long (horizon) steps.
        this.$l.Sint = pb.div(
          pb.sub(this.S, pb.mul(this.S, this.sampleTransmittance)),
          pb.max(this.extinction, pb.vec3(1e-12))
        );
        this.color = pb.add(this.color, pb.mul(this.throughput, this.Sint));
        this.throughput = pb.mul(this.throughput, this.sampleTransmittance);
        this.p = pb.add(this.p, pb.mul(this.viewDir, this.ds));
      });
      if (groundLit) {
        this.$if(this.hitGround, function () {
          this.$l.groundPos = pb.add(this.eye, pb.mul(this.viewDir, this.dis));
          this.color = pb.add(
            this.color,
            pb.mul(
              groundBounce(this, this.params, this.groundPos, this.params.lightDir, texTransmittanceLut),
              this.throughput,
              this.sunLuminance
            )
          );
        });
      }
      this.$return(pb.vec4(this.color, pb.dot(this.throughput, pb.vec3(1 / 3))));
    }
  );
  return scope[funcName](stParams, f3EyePos, f3ViewDir, fMaxDis);
}

/** @internal */
export function getMultiScattering(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f3Pos: PBShaderExp,
  texMultiScatteringLut: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'z_getMultiScattering';
  const Params = getAtmosphereParamsStruct(pb);
  pb.func(funcName, [Params('params'), pb.vec3('p')], function () {
    this.$l.h = pb.sub(pb.length(this.p), this.params.plantRadius);
    this.$l.sigma_s = pb.add(
      rayleighCoefficient(this, this.params.rayleighScatteringHeight, this.h),
      mieCoefficient(this, this.params.mieScatteringHeight, this.h)
    );
    this.$l.zenithAngle = pb.dot(pb.normalize(this.p), this.params.lightDir);
    this.$l.uv = pb.vec2(
      pb.add(pb.mul(this.zenithAngle, 0.5), 0.5),
      pb.div(this.h, this.params.atmosphereHeight)
    );
    this.$l.G_ALL = pb.textureSampleLevel(texMultiScatteringLut, this.uv, 0).rgb;
    this.$return(pb.mul(this.G_ALL, this.sigma_s));
  });
  return scope[funcName](stParams, f3Pos);
}

/** @internal */
export function integralMultiScattering(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f3LightDir: PBShaderExp,
  f3SamplePoint: PBShaderExp,
  texTransmittanceLut: PBShaderExp
) {
  const N_DIRECTION = 64;
  const N_SAMPLE = 32;
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'z_integralMultiScattering';
  pb.func(funcName, [Params('params'), pb.vec3('lightDir'), pb.vec3('samplePoint')], function () {
    const uniformPhase = 1 / (4 * Math.PI);
    this.$l.G_2 = pb.vec3(0);
    this.$l.f_ms = pb.vec3(0);
    this.$for(pb.int('i'), 0, N_DIRECTION, function () {
      this.$l.viewDir = this.uniformSphereSamples.at(this.i).xyz;
      this.$l.dis = rayIntersectSphere(
        this,
        pb.vec3(0),
        pb.add(this.params.plantRadius, this.params.atmosphereHeight),
        this.samplePoint,
        this.viewDir
      );
      this.$l.d = rayIntersectSphere(
        this,
        pb.vec3(0),
        this.params.plantRadius,
        this.samplePoint,
        this.viewDir
      );
      this.$l.hitGround = pb.and(pb.greaterThan(this.d, 0), pb.lessThanEqual(this.d, this.dis));
      this.$if(this.hitGround, function () {
        this.dis = this.d;
      });
      this.$l.ds = pb.div(this.dis, N_SAMPLE);
      this.$l.p = pb.add(this.samplePoint, pb.mul(this.viewDir, this.ds, 0.5));
      this.$l.throughput = pb.vec3(1);
      this.$for(pb.int('j'), 0, N_SAMPLE, function () {
        this.$l.h = pb.sub(pb.length(this.p), this.params.plantRadius);
        this.$l.sigma_s = pb.add(
          rayleighCoefficient(this, this.params.rayleighScatteringHeight, this.h),
          mieCoefficient(this, this.params.mieScatteringHeight, this.h)
        );
        this.$l.sigma_a = pb.add(
          ozoneAbsorption(this, this.params.ozoneCenter, this.params.ozoneWidth, this.h),
          mieAbsorption(this, this.params.mieScatteringHeight, this.h)
        );
        this.$l.sigma_t = pb.add(this.sigma_s, this.sigma_a);
        this.$l.sampleTransmittance = pb.exp(pb.neg(pb.mul(this.sigma_t, this.ds)));
        this.$l.t1 = transmittanceToSky(this, this.params, this.p, this.lightDir, texTransmittanceLut);
        this.$l.S = pb.mul(this.t1, this.sigma_s, uniformPhase);
        this.$l.Sint = pb.div(
          pb.sub(this.S, pb.mul(this.S, this.sampleTransmittance)),
          pb.max(this.sigma_t, pb.vec3(1e-12))
        );
        this.G_2 = pb.add(this.G_2, pb.mul(this.throughput, this.Sint));
        this.f_ms = pb.add(this.f_ms, pb.mul(this.throughput, this.sigma_s, this.ds));
        this.throughput = pb.mul(this.throughput, this.sampleTransmittance);
        this.p = pb.add(this.p, pb.mul(this.viewDir, this.ds));
      });
      this.$if(this.hitGround, function () {
        this.$l.groundPos = pb.add(this.samplePoint, pb.mul(this.viewDir, this.dis));
        this.G_2 = pb.add(
          this.G_2,
          pb.mul(
            groundBounce(this, this.params, this.groundPos, this.lightDir, texTransmittanceLut),
            this.throughput
          )
        );
      });
    });
    // G_2: (4pi / N) * sum(L) is the illuminance, times the isotropic phase 1 / (4pi) gives the
    // in-scattered luminance, i.e. the plain average over the N directions.
    this.G_2 = pb.div(this.G_2, N_DIRECTION);
    this.f_ms = pb.div(this.f_ms, N_DIRECTION);
    this.$return(pb.div(this.G_2, pb.sub(pb.vec3(1), this.f_ms)));
  });
  return scope[funcName](stParams, f3LightDir, f3SamplePoint);
}

/** @internal */
export function scattering(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f3Pos: PBShaderExp,
  f3ViewDir: PBShaderExp
) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'z_scattering';
  pb.func(funcName, [Params('params'), pb.vec3('p'), pb.vec3('viewDir')], function () {
    this.$l.cosTheta = pb.dot(this.params.lightDir, this.viewDir);
    this.$l.h = pb.sub(pb.length(this.p), this.params.plantRadius);
    this.$l.rayleigh = pb.mul(
      rayleighCoefficient(this, this.params.rayleighScatteringHeight, this.h),
      rayleighPhase(this, this.cosTheta)
    );
    this.$l.mie = pb.mul(
      mieCoefficient(this, this.params.mieScatteringHeight, this.h),
      miePhase(this, this.params.mieAnstropy, this.cosTheta)
    );
    this.$return(pb.add(this.rayleigh, this.mie));
  });
  return scope[funcName](stParams, f3Pos, f3ViewDir) as PBShaderExp;
}

/** @internal */
export function transmittance(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f3P1: PBShaderExp,
  f3P2: PBShaderExp
) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'z_transmittance';
  pb.func(funcName, [Params('params'), pb.vec3('p1'), pb.vec3('p2')], function () {
    this.$l.dir = pb.normalize(pb.sub(this.p2, this.p1));
    this.$l.distance = pb.length(pb.sub(this.p2, this.p1));
    this.$l.ds = pb.div(this.distance, TRANSMITTANCE_SAMPLES);
    this.$l.sum = pb.vec3(0);
    this.$l.p = pb.add(this.p1, pb.mul(this.dir, this.ds, 0.5));
    this.$for(pb.int('i'), 0, TRANSMITTANCE_SAMPLES, function () {
      this.$l.h = pb.sub(pb.length(this.p), this.params.plantRadius);
      this.$l.scattering = pb.add(
        rayleighCoefficient(this, this.params.rayleighScatteringHeight, this.h),
        mieCoefficient(this, this.params.mieScatteringHeight, this.h)
      );
      this.$l.absorption = pb.add(
        ozoneAbsorption(this, this.params.ozoneCenter, this.params.ozoneWidth, this.h),
        mieAbsorption(this, this.params.mieScatteringHeight, this.h)
      );
      this.$l.extinction = pb.add(this.scattering, this.absorption);
      this.sum = pb.add(this.sum, pb.mul(this.extinction, this.ds));
      this.p = pb.add(this.p, pb.mul(this.dir, this.ds));
    });
    this.$return(pb.exp(pb.neg(this.sum)));
  });
  return scope[funcName](stParams, f3P1, f3P2) as PBShaderExp;
}

/** @internal */
export function transmittanceLutToUV(
  scope: PBInsideFunctionScope,
  fBottomRadius: PBShaderExp,
  fTopRadius: PBShaderExp,
  fMu: PBShaderExp,
  fR: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'z_transmittanceToUV';
  pb.func(
    funcName,
    [pb.float('bottomRadius'), pb.float('topRadius'), pb.float('mu'), pb.float('r')],
    function () {
      this.$l.H = pb.sqrt(
        pb.max(
          0,
          pb.sub(pb.mul(this.topRadius, this.topRadius), pb.mul(this.bottomRadius, this.bottomRadius))
        )
      );
      this.$l.rho = pb.sqrt(
        pb.max(0, pb.sub(pb.mul(this.r, this.r), pb.mul(this.bottomRadius, this.bottomRadius)))
      );
      this.$l.discriminant = pb.add(
        pb.mul(this.r, this.r, pb.sub(pb.mul(this.mu, this.mu), 1)),
        pb.mul(this.topRadius, this.topRadius)
      );
      // r ~ topRadius (a ray entering from space) makes this top^2 - r^2 difference of two ~4e13 values,
      // which float error can drive negative.
      this.$l.d = pb.max(0, pb.sub(pb.sqrt(pb.max(this.discriminant, 0)), pb.mul(this.mu, this.r)));
      this.$l.d_min = pb.sub(this.topRadius, this.r);
      this.$l.d_max = pb.add(this.rho, this.H);
      this.$l.x_mu = pb.div(pb.sub(this.d, this.d_min), pb.sub(this.d_max, this.d_min));
      this.$l.x_r = pb.div(this.rho, this.H);
      this.$return(pb.vec2(this.x_mu, this.x_r));
    }
  );
  return scope[funcName](fBottomRadius, fTopRadius, fMu, fR) as PBShaderExp;
}

/** @internal */
export const SKY_VIEW_LUT_WIDTH = 256;
/** @internal */
export const SKY_VIEW_LUT_HEIGHT = 128;

/**
 * Zenith angle of the horizon, and the angle from the horizon down to the nadir, seen from the
 * sky view LUT observer.
 */
function skyViewHorizon(scope: PBInsideFunctionScope, stParams: PBShaderExp) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'z_skyViewHorizon';
  pb.func(funcName, [Params('params')], function () {
    this.$l.altitude = this.params.observerAltitude;
    this.$l.viewHeight = pb.add(this.params.plantRadius, this.altitude);
    // sqrt(h^2 - R^2) written as sqrt(a * (2R + a)): at an altitude of meters against a radius of
    // thousands of kilometers, h^2 - R^2 is pure fp32 cancellation.
    this.$l.vHorizon = pb.sqrt(
      pb.mul(this.altitude, pb.add(pb.mul(this.params.plantRadius, 2), this.altitude))
    );
    this.$l.beta = pb.acos(pb.clamp(pb.div(this.vHorizon, this.viewHeight), -1, 1));
    this.$return(pb.vec2(pb.sub(Math.PI, this.beta), this.beta));
  });
  return scope[funcName](stParams) as PBShaderExp;
}

/**
 * Sky view LUT parameterization. Latitude is split at the observer's horizon, which lands exactly on v = 0.5, with texels concentrated towards it on both sides: a
 * uniform latitude mapping interpolates the dark below-horizon texels into the sky just above it.
 * v = 0 is the zenith.
 *
 * @internal
 */
export function viewDirToUV(scope: PBInsideFunctionScope, stParams: PBShaderExp, f3ViewDir: PBShaderExp) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'z_viewDirToUV';
  pb.func(funcName, [Params('params'), pb.vec3('viewDir')], function () {
    this.$l.horizon = skyViewHorizon(this, this.params);
    this.$l.zenithHorizonAngle = this.horizon.x;
    this.$l.beta = this.horizon.y;
    this.$l.viewZenithAngle = pb.acos(pb.clamp(this.viewDir.y, -1, 1));
    this.$l.v = pb.float();
    this.$if(pb.lessThan(this.viewZenithAngle, this.zenithHorizonAngle), function () {
      this.$l.coord = pb.div(this.viewZenithAngle, this.zenithHorizonAngle);
      this.v = pb.mul(pb.sub(1, pb.sqrt(pb.max(pb.sub(1, this.coord), 0))), 0.5);
    }).$else(function () {
      this.$l.coord = pb.div(pb.sub(this.viewZenithAngle, this.zenithHorizonAngle), this.beta);
      this.v = pb.add(pb.mul(pb.sqrt(pb.max(this.coord, 0)), 0.5), 0.5);
    });
    this.$l.u = pb.add(pb.div(pb.atan2(this.viewDir.z, this.viewDir.x), 2 * Math.PI), 0.5);
    // FromUnitToSubUvs: keep lookups inside the texel-center range.
    this.$l.size = pb.vec2(SKY_VIEW_LUT_WIDTH, SKY_VIEW_LUT_HEIGHT);
    this.$return(
      pb.mul(
        pb.add(pb.vec2(this.u, this.v), pb.div(pb.vec2(0.5), this.size)),
        pb.div(this.size, pb.add(this.size, pb.vec2(1)))
      )
    );
  });
  return scope[funcName](stParams, f3ViewDir) as PBShaderExp;
}

/**
 * Inverse of {@link viewDirToUV}.
 *
 * @internal
 */
export function uvToViewDir(scope: PBInsideFunctionScope, stParams: PBShaderExp, f2UV: PBShaderExp) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'z_uvToViewDir';
  pb.func(funcName, [Params('params'), pb.vec2('uv')], function () {
    // FromSubUvsToUnit
    this.$l.size = pb.vec2(SKY_VIEW_LUT_WIDTH, SKY_VIEW_LUT_HEIGHT);
    this.$l.unit = pb.mul(
      pb.sub(this.uv, pb.div(pb.vec2(0.5), this.size)),
      pb.div(this.size, pb.sub(this.size, pb.vec2(1)))
    );
    this.$l.horizon = skyViewHorizon(this, this.params);
    this.$l.zenithHorizonAngle = this.horizon.x;
    this.$l.beta = this.horizon.y;
    this.$l.viewZenithAngle = pb.float();
    this.$if(pb.lessThan(this.unit.y, 0.5), function () {
      this.$l.coord = pb.sub(1, pb.mul(this.unit.y, 2));
      this.viewZenithAngle = pb.mul(this.zenithHorizonAngle, pb.sub(1, pb.mul(this.coord, this.coord)));
    }).$else(function () {
      this.$l.coord = pb.sub(pb.mul(this.unit.y, 2), 1);
      this.viewZenithAngle = pb.add(this.zenithHorizonAngle, pb.mul(this.beta, this.coord, this.coord));
    });
    this.$l.phi = pb.mul(pb.sub(pb.mul(this.unit.x, 2), 1), Math.PI);
    this.$l.sinTheta = pb.sin(this.viewZenithAngle);
    this.$return(
      pb.vec3(
        pb.mul(this.sinTheta, pb.cos(this.phi)),
        pb.cos(this.viewZenithAngle),
        pb.mul(this.sinTheta, pb.sin(this.phi))
      )
    );
  });
  return scope[funcName](stParams, f2UV) as PBShaderExp;
}

/** @internal */
export function uvToTransmittanceLut(
  scope: PBInsideFunctionScope,
  f2UV: PBShaderExp,
  fBottomRadius: PBShaderExp,
  fTopRadius: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'z_uvToTransmittanceLut';
  pb.func(funcName, [pb.vec2('uv'), pb.float('bottomRadius'), pb.float('topRadius')], function () {
    this.$l.x_mu = this.uv.x;
    this.$l.x_r = this.uv.y;
    this.$l.H = pb.sqrt(
      pb.max(0, pb.sub(pb.mul(this.topRadius, this.topRadius), pb.mul(this.bottomRadius, this.bottomRadius)))
    );
    this.$l.rho = pb.mul(this.H, this.x_r);
    this.$l.r = pb.sqrt(
      pb.max(0, pb.add(pb.mul(this.rho, this.rho), pb.mul(this.bottomRadius, this.bottomRadius)))
    );
    this.$l.d_min = pb.sub(this.topRadius, this.r);
    this.$l.d_max = pb.add(this.rho, this.H);
    this.$l.d = pb.add(this.d_min, pb.mul(this.x_mu, pb.sub(this.d_max, this.d_min)));
    this.$l.mu = this.$choice(
      pb.equal(this.d, 0),
      pb.float(1),
      pb.div(
        pb.sub(pb.mul(this.H, this.H), pb.add(pb.mul(this.rho, this.rho), pb.mul(this.d, this.d))),
        pb.mul(this.r, this.d, 2)
      )
    );
    this.mu = pb.clamp(this.mu, -1, 1);
    this.$return(pb.vec2(this.mu, this.r));
  });
  return scope[funcName](f2UV, fBottomRadius, fTopRadius) as PBShaderExp;
}

function sunBloom(
  scope: PBInsideFunctionScope,
  f3ViewDir: PBShaderExp,
  f3LightDir: PBShaderExp,
  f4LightColorAndIntensity: PBShaderExp,
  fSunSolidAngle: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'v_sunBloom';
  pb.func(
    funcName,
    [pb.vec3('viewDir'), pb.vec3('lightDir'), pb.vec4('sunColorAndIntensity'), pb.float('sunSolidAngle')],
    function () {
      this.$l.minSunCosTheta = pb.cos(this.sunSolidAngle);
      this.$l.cosTheta = pb.dot(this.viewDir, this.lightDir);
      this.$l.luminance = pb.mul(this.sunColorAndIntensity.rgb, this.sunColorAndIntensity.a);
      this.$if(pb.lessThan(this.cosTheta, this.minSunCosTheta), function () {
        this.$l.offset = pb.sub(this.minSunCosTheta, this.cosTheta);
        this.$l.gaussianBloom = pb.mul(pb.exp(pb.mul(this.offset, -50000)), 0.5);
        this.$l.invBloom = pb.mul(pb.div(1, pb.add(0.02, pb.mul(this.offset, 300))), 0.01);
        this.luminance = pb.mul(this.luminance, pb.add(this.gaussianBloom, this.invBloom));
      });
      this.$return(this.luminance);
    }
  );
  return scope[funcName](f3ViewDir, f3LightDir, f4LightColorAndIntensity, fSunSolidAngle) as PBShaderExp;
}

/**
 * Default sun angular diameter (DirectionalLight LightSourceAngle), as a half apex angle
 *
 * @internal
 **/
export const SUN_DISK_HALF_APEX_ANGLE = (0.5 * 0.5357 * Math.PI) / 180;

/**
 * @internal
 *
 * Sky luminance along a view direction, plus the sun disk.
 *
 * @remarks
 * `f3LocalDir` is in the observer's local frame (see {@link AtmosphereParams.skyViewReferential}).
 * Inside the atmosphere the luminance comes from the sky view LUT; above it the LUT, which is
 * parameterized around a horizon inside the atmosphere, does not apply and the view ray is marched
 * per pixel instead, starting where it enters the atmosphere. That path draws the planet as seen from
 * space: the lit virtual ground behind the full atmosphere.
 *
 * `sunColor` receives the light color attenuated towards the observer.
 *
 * @param fIncludeSunDisk - 0: no sun disk; 1: legacy stylized disk with glow; 2: physical disk.
 * @param fPixelAngle - Angular size of a screen pixel in radians, for anti-aliasing the physical disk.
 * @param fSunDiskMaxLuminance - Ceiling for the physical disk before its edge coverage is applied, in
 *   the unscaled luminance this function returns (the output clamp divided by the luminance scale).
 */
export function skyBox(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f4SunColor: PBShaderExp,
  f3LocalDir: PBShaderExp,
  fSunSolidAngle: PBShaderExp,
  fIncludeSunDisk: PBShaderExp,
  fPixelAngle: PBShaderExp,
  fSunDiskMaxLuminance: PBShaderExp,
  texTransmittanceLut: PBShaderExp,
  texSkyViewLut: PBShaderExp,
  texMultiScatteringLut: PBShaderExp,
  fSkyViewLutScale: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'v_skybox';
  const Params = getAtmosphereParamsStruct(pb);
  pb.func(
    funcName,
    [
      Params('params'),
      pb.vec4('sunColor').out(),
      pb.vec3('localDir'),
      pb.float('sunSolidAngle'),
      pb.int('includeSunDisk'),
      pb.float('pixelAngle'),
      pb.float('sunDiskMaxLuminance'),
      pb.float('skyViewLutScale')
    ],
    function () {
      this.$l.viewDir = pb.normalize(this.localDir);
      this.$l.eyePos = pb.vec3(0, pb.add(this.params.plantRadius, this.params.observerAltitude), 0);
      this.$l.rgb = pb.vec3(0);
      this.$if(pb.lessThan(this.params.observerAltitude, this.params.atmosphereHeight), function () {
        // The LUT may be drawn at another exposure than the light in params, see skyViewLutScale
        this.rgb = pb.mul(
          pb.textureSampleLevel(texSkyViewLut, viewDirToUV(this, this.params, this.viewDir), 0).rgb,
          this.skyViewLutScale
        );
      }).$else(function () {
        this.rgb = getSkyView(
          this,
          this.params,
          this.eyePos,
          this.viewDir,
          pb.float(-1),
          texTransmittanceLut,
          texMultiScatteringLut,
          true,
          true
        ).rgb;
      });
      this.$l.groundDistance = rayIntersectSphere(
        this,
        pb.vec3(0),
        this.params.plantRadius,
        this.eyePos,
        this.viewDir
      );
      this.$l.sunTransmittance = transmittanceToSky(
        this,
        this.params,
        this.eyePos,
        this.params.lightDir,
        texTransmittanceLut
      );
      this.sunColor = pb.mul(this.params.lightColor, pb.vec4(this.sunTransmittance, 1));
      this.$if(pb.and(pb.equal(this.includeSunDisk, 1), pb.lessThan(this.groundDistance, 0)), function () {
        this.rgb = pb.add(
          this.rgb,
          sunBloom(this, this.viewDir, this.params.lightDir, this.sunColor, this.sunSolidAngle)
        );
      });
      this.$if(pb.equal(this.includeSunDisk, 2), function () {
        const halfApex = SUN_DISK_HALF_APEX_ANGLE;
        const solidAngle = 2 * Math.PI * (1 - Math.cos(halfApex));
        this.$l.theta = pb.distance(this.viewDir, this.params.lightDir);
        this.$l.halfPixel = pb.mul(this.pixelAngle, 0.5);
        this.$if(pb.lessThan(this.theta, pb.add(halfApex, this.halfPixel)), function () {
          this.$l.transmittanceToLight = transmittanceToSky(
            this,
            this.params,
            this.eyePos,
            this.viewDir,
            texTransmittanceLut
          );
          this.$l.edgeTheta = pb.div(pb.max(pb.sub(this.theta, this.halfPixel), 0), halfApex);
          this.$l.softEdge = pb.clamp(pb.mul(pb.sub(1, pb.mul(this.edgeTheta, this.edgeTheta)), 2), 0, 1);
          this.$l.coverage = pb.clamp(
            pb.add(pb.div(pb.sub(halfApex, this.theta), pb.max(this.pixelAngle, 1e-6)), 0.5),
            0,
            1
          );
          this.$l.diskLuminance = pb.mul(
            this.transmittanceToLight,
            this.params.lightColor.rgb,
            pb.div(this.params.lightColor.a, solidAngle),
            this.softEdge
          );
          this.rgb = pb.add(
            this.rgb,
            pb.mul(pb.min(this.diskLuminance, pb.vec3(this.sunDiskMaxLuminance)), this.coverage)
          );
        });
      });
      this.$return(pb.vec4(this.rgb, 1));
    }
  );
  return scope[funcName](
    stParams,
    f4SunColor,
    f3LocalDir,
    fSunSolidAngle,
    fIncludeSunDisk,
    fPixelAngle,
    fSunDiskMaxLuminance,
    fSkyViewLutScale
  ) as PBShaderExp;
}

/** @internal */
export const AP_LUT_SLICE_SIZE = 32;
/** @internal */
export const AP_LUT_DEPTH_SLICES = 32;

/**
 * Samples the aerial perspective LUT.
 * @internal
 */
export function aerialPerspective(
  scope: PBInsideFunctionScope,
  f2UV: PBShaderExp,
  stParams: PBShaderExp,
  f3CameraPos: PBShaderExp,
  f3WorldPos: PBShaderExp,
  f3Dim: PBShaderExp,
  texAerialPerspectiveLut: PBShaderExp
) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'z_aerialPerspective';
  pb.func(
    funcName,
    [Params('params'), pb.vec2('uv'), pb.vec3('cameraPos'), pb.vec3('worldPos'), pb.vec3('dim')],
    function () {
      this.$l.tDepth = pb.max(
        pb.sub(
          pb.mul(pb.distance(this.worldPos, this.cameraPos), this.params.cameraHeightScale),
          this.params.apStartDepth
        ),
        0
      );
      this.$l.linearW = pb.clamp(pb.div(this.tDepth, this.params.apDistance), 0, 1);
      this.$l.nonLinSlice = pb.mul(pb.sqrt(this.linearW), this.dim.z);
      this.$l.weight = pb.clamp(pb.mul(this.nonLinSlice, this.nonLinSlice, 2), 0, 1);
      this.$l.sliceF = pb.clamp(pb.sub(this.nonLinSlice, 0.5), 0, pb.sub(this.dim.z, 1));
      this.$l.slice0 = pb.floor(this.sliceF);
      this.$l.slice1 = pb.min(pb.add(this.slice0, 1), pb.sub(this.dim.z, 1));
      this.$l.factor = pb.sub(this.sliceF, this.slice0);
      this.$l.halfTexel = pb.div(0.5, this.dim.x);
      this.$l.u = pb.clamp(this.uv.x, this.halfTexel, pb.sub(1, this.halfTexel));
      this.$l.uv1 = pb.vec2(pb.div(pb.add(this.slice0, this.u), this.dim.z), this.uv.y);
      this.$l.uv2 = pb.vec2(pb.div(pb.add(this.slice1, this.u), this.dim.z), this.uv.y);
      this.$l.data1 = pb.textureSampleLevel(texAerialPerspectiveLut, this.uv1, 0);
      this.$l.data2 = pb.textureSampleLevel(texAerialPerspectiveLut, this.uv2, 0);
      this.$l.data = pb.mix(this.data1, this.data2, this.factor);
      this.$return(
        pb.vec4(pb.mul(this.data.rgb, this.weight), pb.sub(1, pb.mul(this.weight, pb.sub(1, this.data.a))))
      );
    }
  );
  return scope[funcName](stParams, f2UV, f3CameraPos, f3WorldPos, f3Dim) as PBShaderExp;
}

/**
 * @internal
 *
 * Renders one texel of the aerial perspective LUT atlas: rgb is the in-scattered luminance and a
 * the mean transmittance from the observer to the froxel.
 */
export function aerialPerspectiveLut(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f2UV: PBShaderExp,
  f3VoxelDim: PBShaderExp,
  texTransmittanceLut: PBShaderExp,
  texMultiScatteringLut: PBShaderExp,
  cloudShadow?: Nullable<AtmosphereCloudShadowBindings>
) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = cloudShadow ? 'z_aerialPerspectiveLut_CS' : 'z_aerialPerspectiveLut';
  pb.func(funcName, [Params('params'), pb.vec2('uv'), pb.vec3('dim')], function () {
    // uv arrives at the texel center of the dim.x * dim.z wide atlas.
    this.$l.px = pb.floor(pb.mul(this.uv.x, this.dim.x, this.dim.z));
    this.$l.slice = pb.floor(pb.div(this.px, this.dim.x));
    this.$l.screenUV = pb.vec2(
      pb.div(pb.add(pb.sub(this.px, pb.mul(this.slice, this.dim.x)), 0.5), this.dim.x),
      this.uv.y
    );
    this.$l.w = pb.div(pb.add(this.slice, 0.5), this.dim.z);
    this.$l.ndc = pb.sub(pb.mul(this.screenUV, 2), pb.vec2(1));
    this.$l.viewDir = pb.normalize(
      pb.mul(
        this.params.cameraWorldMatrix,
        pb.vec4(
          pb.mul(this.ndc.x, this.params.cameraTanHalfFovy, this.params.cameraAspect),
          pb.mul(this.ndc.y, this.params.cameraTanHalfFovy),
          -1,
          0
        )
      ).xyz
    );
    this.$l.eyePos = pb.vec3(0, pb.add(this.params.observerAltitude, this.params.plantRadius), 0);
    // Slices start at the start depth (RayStartWorldPos = CamPos + StartDepth * WorldDir).
    this.$l.trueDis = pb.add(this.params.apStartDepth, pb.mul(this.w, this.w, this.params.apDistance));
    // The virtual distance: the froxel moves apHorizontalScale (k) times farther out along the
    // ground (in this frame the observer's up is +y). A rising line of sight keeps its direction,
    // its rise growing k times too, and levels off as it nears apStretchHeight: the lift is
    // h (1 - exp(-k rise / h)) for the headroom h below that height, k times the rise at first and
    // never more than h, nor less than the rise itself. A falling one keeps its drop, ending at the
    // altitude of the surface: k times it would sink under the ground. The two agree on the level,
    // so they meet without a seam.
    this.$l.rise = pb.mul(this.viewDir.y, this.trueDis);
    this.$l.headroom = pb.max(pb.sub(this.params.apStretchHeight, this.params.observerAltitude), 1e-3);
    this.$l.climb = pb.max(this.rise, 0);
    this.$l.lift = pb.add(
      pb.min(this.rise, 0),
      pb.max(
        this.climb,
        pb.mul(
          this.headroom,
          pb.sub(1, pb.exp(pb.div(pb.mul(this.climb, this.params.apHorizontalScale), pb.neg(this.headroom))))
        )
      )
    );
    // Never below the ground plane under the observer: the line of sight is integrated as a
    // straight line, which towards a point on the curved ground would cut under it on the way
    this.lift = pb.max(this.lift, pb.neg(this.params.observerAltitude));
    this.$l.reach = pb.mul(this.trueDis, this.params.apHorizontalScale);
    this.$l.stretchOffset = pb.vec3(
      pb.mul(this.viewDir.x, this.reach),
      this.lift,
      pb.mul(this.viewDir.z, this.reach)
    );
    this.$l.maxDis = pb.length(this.stretchOffset);
    this.viewDir = pb.div(this.stretchOffset, this.maxDis);
    // Where the haze begins, as far along as the start depth is along the true line of sight
    this.$l.startDepth = pb.mul(this.maxDis, pb.div(this.params.apStartDepth, this.trueDis));
    this.$l.voxelPos = pb.add(this.eyePos, pb.mul(this.viewDir, this.maxDis));
    this.$l.underGround = pb.lessThan(pb.length(this.voxelPos), this.params.plantRadius);
    this.$l.planetNearT = rayIntersectSphere(
      this,
      pb.vec3(0),
      this.params.plantRadius,
      this.eyePos,
      this.viewDir
    );
    this.$l.belowHorizon = pb.and(
      pb.greaterThan(this.planetNearT, 0),
      pb.greaterThan(this.maxDis, this.planetNearT)
    );
    // A froxel behind the ground would only integrate up to the ground hit, leaving surfaces seen
    // from above (the observer sits just above the planet) without any aerial perspective. Instead
    // integrate towards the ground point below the froxel.
    this.$if(pb.or(this.underGround, this.belowHorizon), function () {
      this.$l.voxelPosNorm = pb.normalize(this.voxelPos);
      this.$l.camProjOnGround = pb.mul(pb.normalize(this.eyePos), this.params.plantRadius);
      this.$l.voxProjOnGround = pb.mul(this.voxelPosNorm, this.params.plantRadius);
      this.$l.voxelGroundToRayStart = pb.sub(this.eyePos, this.voxProjOnGround);
      this.$if(
        pb.and(
          this.belowHorizon,
          pb.lessThan(pb.dot(pb.normalize(this.voxelGroundToRayStart), this.voxelPosNorm), 0.0001)
        ),
        function () {
          // Behind the planet: evaluate the point mirrored through the horizon point.
          this.$l.middlePoint = pb.mul(pb.add(this.camProjOnGround, this.voxProjOnGround), 0.5);
          this.$l.middlePointOnGround = pb.mul(pb.normalize(this.middlePoint), this.params.plantRadius);
          this.voxelPos = pb.add(this.eyePos, pb.mul(pb.sub(this.middlePointOnGround, this.eyePos), 2));
        }
      ).$elseif(this.underGround, function () {
        this.voxelPos = this.voxProjOnGround;
      });
      this.$l.V = pb.sub(this.voxelPos, this.eyePos);
      this.maxDis = pb.length(this.V);
      this.viewDir = pb.div(this.V, this.maxDis);
    });
    // Integrate from the start depth along the (possibly redirected) ray up to the froxel.
    this.$l.rayStart = pb.add(this.eyePos, pb.mul(this.viewDir, this.startDepth));
    this.$l.segment = pb.sub(this.maxDis, this.startDepth);
    this.$if(pb.lessThanEqual(this.segment, 0), function () {
      this.$return(pb.vec4(0, 0, 0, 1));
    });
    this.$return(
      getSkyView(
        this,
        this.params,
        this.rayStart,
        this.viewDir,
        this.segment,
        texTransmittanceLut,
        texMultiScatteringLut,
        true,
        false,
        true,
        cloudShadow
      )
    );
  });
  return scope[funcName](stParams, f2UV, f3VoxelDim) as PBShaderExp;
}

/** @internal */
export function skyViewLut(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f2UV: PBShaderExp,
  texTransmittanceLut: PBShaderExp,
  texMultiScatteringLut: PBShaderExp,
  cloudShadow?: Nullable<AtmosphereCloudShadowBindings>
) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = cloudShadow ? 'v_skyViewLut_CS' : 'v_skyViewLut';
  pb.func(funcName, [Params('params'), pb.vec2('uv')], function () {
    this.$l.viewDir = uvToViewDir(this, this.params, this.uv);
    this.$l.h = pb.add(this.params.plantRadius, this.params.observerAltitude);
    this.$l.eyePos = pb.vec3(0, this.h, 0);
    this.$l.rgb = getSkyView(
      this,
      this.params,
      this.eyePos,
      this.viewDir,
      pb.float(-1),
      texTransmittanceLut,
      texMultiScatteringLut,
      true,
      true,
      false,
      cloudShadow
    ).rgb;
    this.$return(pb.vec4(this.rgb, 1));
  });
  return scope[funcName](stParams, f2UV) as PBShaderExp;
}

/** @internal */
export function multiScatteringLut(
  scope: PBInsideFunctionScope,
  stParams: PBShaderExp,
  f2UV: PBShaderExp,
  texTransmittanceLut: PBShaderExp
) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'v_multiScatteringLut';
  pb.func(funcName, [Params('params'), pb.vec2('uv')], function () {
    this.$l.mu_s = pb.sub(pb.mul(this.uv.x, 2), 1);
    this.$l.r = pb.add(pb.mul(this.uv.y, this.params.atmosphereHeight), this.params.plantRadius);
    this.$l.cosTheta = this.mu_s;
    this.$l.sinTheta = pb.sqrt(pb.sub(1, pb.mul(this.cosTheta, this.cosTheta)));
    this.$l.lightDir = pb.vec3(this.sinTheta, this.cosTheta, 0);
    this.$l.p = pb.vec3(0, this.r, 0);
    this.$l.rgb = integralMultiScattering(this, this.params, this.lightDir, this.p, texTransmittanceLut);
    this.$return(pb.vec4(this.rgb, 1));
  });
  return scope[funcName](stParams, f2UV) as PBShaderExp;
}

/** @internal */
export function transmittanceLut(scope: PBInsideFunctionScope, stParams: PBShaderExp, f2UV: PBShaderExp) {
  const pb = scope.$builder;
  const Params = getAtmosphereParamsStruct(pb);
  const funcName = 'transmittanceLut';
  pb.func(funcName, [Params('params'), pb.vec2('uv')], function () {
    this.$l.color = pb.vec4(0, 0, 0, 1);
    this.$l.bottomRadius = this.params.plantRadius;
    this.$l.topRadius = pb.add(this.bottomRadius, this.params.atmosphereHeight);
    this.$l.lutParams = uvToTransmittanceLut(this, this.uv, this.bottomRadius, this.topRadius);
    this.$l.cos_theta = this.lutParams.x;
    this.$l.r = this.lutParams.y;
    this.$l.sin_theta = pb.sqrt(pb.sub(1, pb.mul(this.cos_theta, this.cos_theta)));
    this.$l.viewDir = pb.vec3(this.sin_theta, this.cos_theta, 0);
    this.$l.eyePos = pb.vec3(0, this.r, 0);
    this.$l.dis = rayIntersectSphere(this, pb.vec3(0), this.topRadius, this.eyePos, this.viewDir);
    this.$l.hitPoint = pb.add(this.eyePos, pb.mul(this.viewDir, this.dis));
    this.$return(pb.vec4(transmittance(this, this.params, this.eyePos, this.hitPoint), 1));
  });
  return scope[funcName](stParams, f2UV) as PBShaderExp;
}

/** @internal */
export function atmosphereLUTRendered() {
  return !!transmittanceLUT && !!multiScatteringLUT && !!skyViewLUT && !!ApLut;
}

/** @internal */
export function renderAtmosphereLUTs(params?: Partial<AtmosphereParams>, deferViewLUTs = false) {
  const checkResult = checkParams(params);
  if (checkResult.transmittance || !transmittanceLUT) {
    renderTransmittanceLut(currentAtmosphereParams!);
  }
  if (checkResult.multiScattering || !multiScatteringLUT) {
    renderMultiScatteringLut(currentAtmosphereParams!);
  }
  if (deferViewLUTs) {
    // renderAtmosphereViewLUTs() follows this frame
    return;
  }
  // LUTs last drawn with a cloud shadow are drawn again without it
  const force = viewLUTsCloudShadowed;
  viewLUTsCloudShadowed = false;
  if (checkResult.skyView || !skyViewLUT || force) {
    renderSkyViewLut(currentAtmosphereParams!);
  }
  if (checkResult.aerialPerspective || !ApLut || force) {
    renderAPLut(currentAtmosphereParams!);
  }
}

/**
 * Draws the sky view and aerial perspective LUTs with the parameters of the last
 * {@link renderAtmosphereLUTs}, which deferred them, shadowing the single scattering by the
 * volumetric cloud shadow map when given. The map changes every frame, so do they.
 * @internal
 */
export function renderAtmosphereViewLUTs(cloudShadow: Nullable<AtmosphereCloudShadow>) {
  viewLUTsCloudShadowed = !!cloudShadow;
  renderSkyViewLut(currentAtmosphereParams!, cloudShadow);
  renderAPLut(currentAtmosphereParams!, cloudShadow);
}

/** Whether the view LUTs were last drawn with a cloud shadow */
let viewLUTsCloudShadowed = false;

/* For debug */
let transmittanceLutProgram: GPUProgram;
let multiScatteringLutProgram: GPUProgram;
let skyViewLutProgram: GPUProgram;
let APLutProgram: GPUProgram;
let transmittanceLutBindGroup: BindGroup;
let transmittanceLUT: Texture2D;
let transmittanceFramebuffer: FrameBuffer;

let multiScatteringLutBindGroup: BindGroup;
let multiScatteringLUT: Texture2D;
let uniformSphereSampleBuffer: GPUDataBuffer;
let multiScatteringFramebuffer: FrameBuffer;

let skyViewLutBindGroup: BindGroup;
let skyViewLutProgramCS: GPUProgram | undefined;
let skyViewLutBindGroupCS: BindGroup;
let skyViewLUT: Texture2D;
let skyViewFramebuffer: FrameBuffer;

let APLutBindGroup: BindGroup;
let APLutProgramCS: GPUProgram | undefined;
let APLutBindGroupCS: BindGroup;
let ApLut: Texture2D;
let APFramebuffer: FrameBuffer;

/** @internal */
export function getTransmittanceLut() {
  return transmittanceLUT;
}

/** @internal */
export function getMultiScatteringLut() {
  return multiScatteringLUT;
}

/** @internal */
export function getSkyViewLut() {
  return skyViewLUT;
}

/** @internal */
export function getAerialPerspectiveLut() {
  return ApLut;
}

/** @internal */
export function getAtmosphereParamsStruct(pb: ProgramBuilder) {
  return pb.defineStruct([
    pb.mat4('cameraWorldMatrix'),
    pb.vec4('lightColor'),
    pb.vec3('lightDir'),
    pb.float('cameraAspect'),
    pb.vec3('groundAlbedo'),
    pb.float('cameraTanHalfFovy'),
    pb.float('plantRadius'),
    pb.float('atmosphereHeight'),
    pb.float('rayleighScatteringHeight'),
    pb.float('mieScatteringHeight'),
    pb.float('mieAnstropy'),
    pb.float('ozoneCenter'),
    pb.float('ozoneWidth'),
    pb.float('apDistance'),
    pb.float('apViewDistanceScale'),
    pb.float('apHorizontalScale'),
    pb.float('apStretchHeight'),
    pb.float('apStartDepth'),
    pb.float('cameraHeightScale'),
    pb.float('observerAltitude'),
    pb.mat4('skyViewReferential')
  ]);
}

/** Declares the cloud shadow map of the view LUT programs as cloudShadowMap / cloudShadowParams */
function declareAtmosphereCloudShadow(scope: PBGlobalScope, pb: ProgramBuilder) {
  const CloudShadow = getAtmosphereCloudShadowStruct(pb);
  scope.cloudShadowParams = CloudShadow().uniform(0);
  scope.cloudShadowMap = pb.tex2D().uniform(0);
}

/** Binds the cloud shadow map declared by declareAtmosphereCloudShadow */
function bindAtmosphereCloudShadow(bindGroup: BindGroup, cloudShadow: AtmosphereCloudShadow) {
  bindGroup.setValue('cloudShadowParams', {
    rowU: cloudShadow.rowU,
    rowV: cloudShadow.rowV,
    rowDepth: cloudShadow.rowDepth,
    params: cloudShadow.params
  });
  bindGroup.setTexture('cloudShadowMap', cloudShadow.texture, fetchSampler('clamp_linear_nomip'));
}

/** @internal */
export function createTransmittanceLutProgram(device: AbstractDevice) {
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
      const Params = getAtmosphereParamsStruct(pb);
      this.params = Params().uniform(0);
      this.$outputs.outColor = pb.vec4();
      pb.main(function () {
        this.$outputs.outColor = transmittanceLut(this, this.params, this.$inputs.uv);
      });
    }
  })!;
  program.name = '@TransmittanceLutProgram';
  return program;
}

/** @internal */
export function renderTransmittanceLut(params: AtmosphereParams) {
  const device = getDevice();
  if (transmittanceLutProgram === undefined) {
    try {
      transmittanceLutProgram = createTransmittanceLutProgram(device);
      transmittanceLutBindGroup = device.createBindGroup(transmittanceLutProgram.bindGroupLayouts[0]);
      transmittanceLUT = device.createTexture2D('rgba16f', 256, 64, {
        mipmapping: false
      })!;
      transmittanceLUT.name = 'DebugTransmittanceLut';
      transmittanceFramebuffer = device.createFrameBuffer([transmittanceLUT], null);
    } catch (err) {
      console.error(err);
    }
  }
  if (transmittanceLutProgram) {
    transmittanceLutBindGroup.setValue('flip', device.type === 'webgpu' ? 1 : 0);
    transmittanceLutBindGroup.setValue('params', params);
    device.pushDeviceStates();
    device.setFramebuffer(transmittanceFramebuffer);
    device.setProgram(transmittanceLutProgram);
    device.setBindGroup(0, transmittanceLutBindGroup);
    drawFullscreenQuad();
    device.popDeviceStates();
  }
}

/** @internal */
export function createMultiScatteringLutProgram(device: AbstractDevice) {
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
      const Params = getAtmosphereParamsStruct(pb);
      this.params = Params().uniform(0);
      this.uniformSphereSamples = pb.vec4[64]().uniformBuffer(0);
      this.transmittanceLut = pb.tex2D().uniform(0);
      this.$outputs.outColor = pb.vec4();
      pb.main(function () {
        this.$outputs.outColor = multiScatteringLut(
          this,
          this.params,
          this.$inputs.uv,
          this.transmittanceLut
        );
      });
    }
  })!;
  program.name = '@MultiScatteringLutProgram';
  return program;
}

/** @internal */
export function renderMultiScatteringLut(params: AtmosphereParams) {
  const device = getDevice();
  if (multiScatteringLutProgram === undefined) {
    try {
      multiScatteringLutProgram = createMultiScatteringLutProgram(device);
      multiScatteringLutBindGroup = device.createBindGroup(multiScatteringLutProgram.bindGroupLayouts[0]);
      multiScatteringLUT = device.createTexture2D('rgba16f', 32, 32, {
        mipmapping: false
      })!;
      multiScatteringLUT.name = 'DebugMultiScatteringLut';
      multiScatteringFramebuffer = device.createFrameBuffer([multiScatteringLUT], null);
      uniformSphereSampleBuffer = multiScatteringLutBindGroup.getBuffer('uniformSphereSamples', false)!;
      const sphereSamples = new Float32Array(64 * 4);
      for (let i = 0; i < 64; i++) {
        sphereSamples[i * 4 + 0] = uniformSphereSamples[i].x;
        sphereSamples[i * 4 + 1] = uniformSphereSamples[i].y;
        sphereSamples[i * 4 + 2] = uniformSphereSamples[i].z;
        sphereSamples[i * 4 + 3] = 0;
      }
      uniformSphereSampleBuffer.bufferSubData(0, sphereSamples);
    } catch (err) {
      console.error(err);
    }
  }
  if (multiScatteringLutProgram) {
    multiScatteringLutBindGroup.setValue('flip', device.type === 'webgpu' ? 1 : 0);
    multiScatteringLutBindGroup.setValue('params', params);
    //multiScatteringLutBindGroup.setBuffer('uniformSphereSamples', uniformSphereSampleBuffer);
    multiScatteringLutBindGroup.setTexture(
      'transmittanceLut',
      transmittanceLUT,
      fetchSampler('clamp_linear_nomip')
    );
    device.pushDeviceStates();
    device.setFramebuffer(multiScatteringFramebuffer);
    device.setProgram(multiScatteringLutProgram);
    device.setBindGroup(0, multiScatteringLutBindGroup);
    drawFullscreenQuad();
    device.popDeviceStates();
  }
}

/** @internal */
export function createSkyViewLutProgram(device: AbstractDevice, cloudShadow = false) {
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
      const Params = getAtmosphereParamsStruct(pb);
      this.params = Params().uniform(0);
      this.transmittanceLut = pb.tex2D().uniform(0);
      this.multiScatteringLut = pb.tex2D().uniform(0);
      if (cloudShadow) {
        declareAtmosphereCloudShadow(this, pb);
      }
      this.$outputs.outColor = pb.vec4();
      pb.main(function () {
        this.$outputs.outColor = skyViewLut(
          this,
          this.params,
          this.$inputs.uv,
          this.transmittanceLut,
          this.multiScatteringLut,
          cloudShadow ? { texture: this.cloudShadowMap, params: this.cloudShadowParams } : null
        );
      });
    }
  })!;
  program.name = cloudShadow ? '@SkyViewLutProgramCloudShadow' : '@SkyViewLutProgram';
  return program;
}

/** @internal */
export function renderSkyViewLut(params: AtmosphereParams, cloudShadow?: Nullable<AtmosphereCloudShadow>) {
  const device = getDevice();
  if (skyViewLutProgram === undefined) {
    try {
      skyViewLutProgram = createSkyViewLutProgram(device);
      skyViewLutBindGroup = device.createBindGroup(skyViewLutProgram.bindGroupLayouts[0]);
      skyViewLUT = device.createTexture2D('rgba16f', SKY_VIEW_LUT_WIDTH, SKY_VIEW_LUT_HEIGHT, {
        mipmapping: false
      })!;
      skyViewLUT.name = 'DebugSkyViewLut';
      skyViewFramebuffer = device.createFrameBuffer([skyViewLUT], null);
    } catch (err) {
      console.error(err);
    }
  }
  if (cloudShadow && skyViewLutProgramCS === undefined) {
    try {
      skyViewLutProgramCS = createSkyViewLutProgram(device, true);
      skyViewLutBindGroupCS = device.createBindGroup(skyViewLutProgramCS.bindGroupLayouts[0]);
    } catch (err) {
      console.error(err);
    }
  }
  const program = cloudShadow ? skyViewLutProgramCS : skyViewLutProgram;
  const bindGroup = cloudShadow ? skyViewLutBindGroupCS : skyViewLutBindGroup;
  if (program && skyViewFramebuffer) {
    bindGroup.setValue('flip', device.type === 'webgpu' ? 1 : 0);
    bindGroup.setValue('params', params);
    bindGroup.setTexture('transmittanceLut', transmittanceLUT, fetchSampler('clamp_linear_nomip'));
    bindGroup.setTexture('multiScatteringLut', multiScatteringLUT, fetchSampler('clamp_linear_nomip'));
    if (cloudShadow) {
      bindAtmosphereCloudShadow(bindGroup, cloudShadow);
    }
    device.pushDeviceStates();
    device.setFramebuffer(skyViewFramebuffer);
    device.setProgram(program);
    device.setBindGroup(0, bindGroup);
    drawFullscreenQuad();
    device.popDeviceStates();
  }
}

/** @internal */
export function createAPLutProgram(device: AbstractDevice, cloudShadow = false) {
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
      const Params = getAtmosphereParamsStruct(pb);
      this.params = Params().uniform(0);
      this.transmittanceLut = pb.tex2D().uniform(0);
      this.multiScatteringLut = pb.tex2D().uniform(0);
      if (cloudShadow) {
        declareAtmosphereCloudShadow(this, pb);
      }
      this.$outputs.outColor = pb.vec4();
      pb.main(function () {
        this.$outputs.outColor = aerialPerspectiveLut(
          this,
          this.params,
          this.$inputs.uv,
          pb.vec3(AP_LUT_SLICE_SIZE, AP_LUT_SLICE_SIZE, AP_LUT_DEPTH_SLICES),
          this.transmittanceLut,
          this.multiScatteringLut,
          cloudShadow ? { texture: this.cloudShadowMap, params: this.cloudShadowParams } : null
        );
      });
    }
  })!;
  program.name = cloudShadow ? '@APLutProgramCloudShadow' : '@APLutProgram';
  return program;
}

/** @internal */
export function renderAPLut(params: AtmosphereParams, cloudShadow?: Nullable<AtmosphereCloudShadow>) {
  const device = getDevice();
  if (APLutProgram === undefined) {
    try {
      APLutProgram = createAPLutProgram(device);
      APLutBindGroup = device.createBindGroup(APLutProgram.bindGroupLayouts[0]);
      ApLut = device.createTexture2D('rgba16f', AP_LUT_SLICE_SIZE * AP_LUT_DEPTH_SLICES, AP_LUT_SLICE_SIZE, {
        mipmapping: false
      })!;
      ApLut.name = 'DebugAPLut';
      APFramebuffer = device.createFrameBuffer([ApLut], null);
    } catch (err) {
      console.error(err);
    }
  }
  if (cloudShadow && APLutProgramCS === undefined) {
    try {
      APLutProgramCS = createAPLutProgram(device, true);
      APLutBindGroupCS = device.createBindGroup(APLutProgramCS.bindGroupLayouts[0]);
    } catch (err) {
      console.error(err);
    }
  }
  const program = cloudShadow ? APLutProgramCS : APLutProgram;
  const bindGroup = cloudShadow ? APLutBindGroupCS : APLutBindGroup;
  if (program && APFramebuffer) {
    bindGroup.setValue('flip', device.type === 'webgpu' ? 1 : 0);
    bindGroup.setValue('params', params);
    bindGroup.setTexture('transmittanceLut', transmittanceLUT, fetchSampler('clamp_linear_nomip'));
    bindGroup.setTexture('multiScatteringLut', multiScatteringLUT, fetchSampler('clamp_linear_nomip'));
    if (cloudShadow) {
      bindAtmosphereCloudShadow(bindGroup, cloudShadow);
    }
    device.pushDeviceStates();
    device.setFramebuffer(APFramebuffer);
    device.setProgram(program);
    device.setBindGroup(0, bindGroup);
    drawFullscreenQuad();
    device.popDeviceStates();
  }
}
