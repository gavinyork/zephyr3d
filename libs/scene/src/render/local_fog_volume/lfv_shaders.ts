import type { Nullable } from '@zephyr3d/base';
import type {
  BindGroup,
  PBGlobalScope,
  PBInsideFunctionScope,
  PBShaderExp,
  Texture2D
} from '@zephyr3d/device';
import type { DrawContext } from '../drawable';
import type { EnvShIBL } from '../envlight';
import type { FogSkyLightMode, FogSkyLightNames } from '../volumetric_fog/fog_sky';
import { FOG_SKY_SH, FOG_SKY_WINDOW, fogPhaseHG, fogSkyLighting } from '../volumetric_fog/fog_sky';

/** Most local fog volumes a view draws: past it the farthest and least important are left out. @internal */
export const LOCAL_FOG_VOLUME_MAX_INSTANCES = 32;
/** vec4 per volume in {@link LocalFogVolumeViewData.instances}. @internal */
export const LOCAL_FOG_VOLUME_INSTANCE_VEC4S = 6;
/** Densest a local fog volume gets in the volumetric fog, extinction per meter. @internal */
export const LOCAL_FOG_VOLUME_MAX_FROXEL_EXTINCTION = 1;

/** @internal */
export const UNIFORM_NAME_LFV_INSTANCES = 'Z_lfvInstances';
/** @internal */
export const UNIFORM_NAME_LFV_PARAMS = 'Z_lfvParams';
/** @internal */
export const UNIFORM_NAME_LFV_SKY_LINEAR = 'Z_lfvSkyLinear';
/** @internal */
export const UNIFORM_NAME_LFV_TILES = 'Z_lfvTiles';
/** @internal */
export const UNIFORM_NAME_LFV_TILE_PARAMS = 'Z_lfvTileParams';

/**
 * Uniforms a pass reads the sky light from when it declares the spherical harmonics with
 * declareFogSkyLight, and the four vectors with {@link declareLocalFogVolumeUniforms}.
 * @internal
 */
export const LFV_FOG_PASS_SKY_NAMES: Readonly<FogSkyLightNames> = {
  sh: FOG_SKY_SH,
  window: FOG_SKY_WINDOW,
  linear: UNIFORM_NAME_LFV_SKY_LINEAR
};

/** How the local fog volumes read the sky light, 'none' for no sky light. @internal */
export type LocalFogVolumeSkyMode = FogSkyLightMode | 'none';

/**
 * The local fog volumes a view draws, see prepareLocalFogVolumes.
 * @internal
 */
export interface LocalFogVolumeViewData {
  /** Volumes drawn, at most {@link LOCAL_FOG_VOLUME_MAX_INSTANCES} */
  count: number;
  /**
   * {@link LOCAL_FOG_VOLUME_INSTANCE_VEC4S} vec4 per volume, back to front, room for
   * {@link LOCAL_FOG_VOLUME_MAX_INSTANCES}:
   * - center (xyz) and radius (w), in world units;
   * - the unit x axis of the volume (xyz), the distance from the eye the fog starts at (w);
   * - the unit y axis of the volume, along which the height fog thins (xyz), the height fog offset
   *   in radii (w);
   * - radial and height fog extinction per meter, height fog falloff per radius, phase g;
   * - albedo (rgb), the radius in meters (w);
   * - emissive, pre-exposed (rgb), 0.
   */
  instances: Float32Array<ArrayBuffer>;
  /**
   * Three vec4:
   * - the number of volumes, meters per world unit, 0, 0;
   * - the direction to the sun (xyz), 0;
   * - the sun color, pre-exposed (rgb), the scale of the sky light in the spherical harmonic modes (w).
   */
  params: Float32Array<ArrayBuffer>;
  /** The sky light in the 'uniform' mode as four vectors, see getAmbientSkyLinear, scaled */
  skyLinear: Float32Array<ArrayBuffer>;
  /** How the environment light gives the sky light */
  skyMode: LocalFogVolumeSkyMode;
  /** The environment light in the spherical harmonic modes, for passes binding them themselves */
  ibl: Nullable<EnvShIBL>;
  /** Uniforms the environment light declares its spherical harmonics under, for the light pass */
  envSkyNames: Readonly<FogSkyLightNames>;
  /**
   * Which volumes may cover each tile of the screen, null until they are culled for the frame,
   * see LocalFogVolumeTiles
   */
  tiles: Nullable<Texture2D>;
  /** (tiles per unit of uv across, up, the number of tiles across, up) */
  tileParams: Float32Array<ArrayBuffer>;
}

/**
 * How the materials of the light pass read the sky light for the local fog volumes: from the
 * environment light bound for the pass, so only on the pass that draws it. The others, which add
 * the light of one more light each, scatter no light in the fog.
 * @internal
 */
export function getLocalFogVolumeMaterialSkyMode(ctx: DrawContext): LocalFogVolumeSkyMode {
  const data = ctx.localFogVolumes;
  return data && ctx.drawEnvLight ? data.skyMode : 'none';
}

/**
 * Declares the volumes of {@link LocalFogVolumeViewData}, with the four vectors of the 'uniform'
 * sky light mode if `skyLinear`.
 * @internal
 */
export function declareLocalFogVolumeUniforms(scope: PBGlobalScope, skyLinear: boolean) {
  const pb = scope.$builder;
  scope[UNIFORM_NAME_LFV_INSTANCES] =
    pb.vec4[LOCAL_FOG_VOLUME_MAX_INSTANCES * LOCAL_FOG_VOLUME_INSTANCE_VEC4S]().uniform(0);
  scope[UNIFORM_NAME_LFV_PARAMS] = pb.vec4[3]().uniform(0);
  if (skyLinear) {
    scope[UNIFORM_NAME_LFV_SKY_LINEAR] = pb.vec4[4]().uniform(0);
  }
}

/** Sets what {@link declareLocalFogVolumeUniforms} declares. @internal */
export function setLocalFogVolumeUniforms(
  bindGroup: BindGroup,
  data: LocalFogVolumeViewData,
  skyLinear: boolean
) {
  bindGroup.setValue(UNIFORM_NAME_LFV_INSTANCES, data.instances);
  bindGroup.setValue(UNIFORM_NAME_LFV_PARAMS, data.params);
  if (skyLinear) {
    bindGroup.setValue(UNIFORM_NAME_LFV_SKY_LINEAR, data.skyLinear);
  }
}

/** Declares the tiles of {@link LocalFogVolumeViewData}. @internal */
export function declareLocalFogVolumeTiles(scope: PBGlobalScope) {
  const pb = scope.$builder;
  scope[UNIFORM_NAME_LFV_TILES] = pb.utex2D().noSampler().uniform(0);
  scope[UNIFORM_NAME_LFV_TILE_PARAMS] = pb.vec4().uniform(0);
}

/** Sets what {@link declareLocalFogVolumeTiles} declares. @internal */
export function setLocalFogVolumeTiles(bindGroup: BindGroup, data: LocalFogVolumeViewData) {
  bindGroup.setTexture(UNIFORM_NAME_LFV_TILES, data.tiles!);
  bindGroup.setValue(UNIFORM_NAME_LFV_TILE_PARAMS, data.tileParams);
}

/**
 * The volumes that may cover the tile of the screen at `uv`, a bit each, for
 * {@link localFogVolumeContribution}.
 * @internal
 */
export function localFogVolumeTileMask(scope: PBInsideFunctionScope, uv: PBShaderExp) {
  const pb = scope.$builder;
  const params = scope[UNIFORM_NAME_LFV_TILE_PARAMS];
  const tile = pb.min(pb.uvec2(pb.mul(uv, params.xy)), pb.sub(pb.uvec2(params.zw), pb.uvec2(1)));
  return pb.textureLoad(scope[UNIFORM_NAME_LFV_TILES], pb.ivec2(tile), 0).r as PBShaderExp;
}

/**
 * The local fog volumes between the eye at `cameraPos` and `worldPos`: the light they scatter
 * towards the eye, pre-exposed (rgb), and how much of the light from the point gets through them
 * (a), the volumes laid over one another from back to front.
 *
 * Each volume is a sphere whose fog is the sum of two densities in the space of its unit sphere: a
 * radial one, `extinction * (1 - d²)` at distance d from the center, and a height one,
 * `extinction * exp(-falloff * (y - offset))` along its y axis, both integrated in closed form
 * along the ray (Quílez, "Sphere density", https://iquilezles.org/articles/spheredensity/, and
 * "Better fog", https://iquilezles.org/articles/fog/). The two are combined through their
 * coverages, so that either one fading out at the edge of the sphere fades the volume out. With
 * the extinction taken as the scattering, the light scattered along the ray is that of a single
 * point weighted by the coverage. Each volume starts no nearer than its start distance and
 * `excludeDistance` along the ray.
 *
 * `skyMode` and `skyNames` say how to read the sky light; without `inScattering` the volumes only
 * dim the point. With `tileMask`, see {@link localFogVolumeTileMask}, only the volumes it has a bit
 * for are gone through.
 * @internal
 */
export function localFogVolumeContribution(
  scope: PBInsideFunctionScope,
  skyMode: LocalFogVolumeSkyMode,
  skyNames: Readonly<FogSkyLightNames>,
  inScattering: boolean,
  cameraPos: PBShaderExp,
  worldPos: PBShaderExp,
  excludeDistance: PBShaderExp | number,
  tileMask: Nullable<PBShaderExp> = null
) {
  const pb = scope.$builder;
  const tiled = !!tileMask;
  const funcName = `Z_localFogVolumes_${inScattering ? skyMode : 'dim'}${tiled ? '_tiled' : ''}`;
  const funcParams = [pb.vec3('camPos'), pb.vec3('worldPos'), pb.float('excludeDistance')];
  if (tiled) {
    funcParams.push(pb.uint('tileMask'));
  }
  pb.func(funcName, funcParams, function () {
    const inst = this[UNIFORM_NAME_LFV_INSTANCES];
    const params = this[UNIFORM_NAME_LFV_PARAMS];
    this.$l.toPoint = pb.sub(this.worldPos, this.camPos);
    this.$l.pointDistance = pb.length(this.toPoint);
    this.$l.rayDir = pb.div(this.toPoint, pb.max(this.pointDistance, 1e-6));
    this.$l.luminance = pb.vec3(0);
    this.$l.transmittance = pb.float(1);
    if (inScattering) {
      this.$l.cosSun = pb.dot(this.rayDir, params[1].xyz);
    }
    this.$for(pb.int('i'), 0, pb.int(params[0].x), function () {
      if (tiled) {
        this.$if(
          pb.equal(pb.compAnd(pb.sar(this.tileMask, pb.uint(this.i)), pb.uint(1)), pb.uint(0)),
          function () {
            this.$continue();
          }
        );
      }
      this.$l.base = pb.mul(this.i, LOCAL_FOG_VOLUME_INSTANCE_VEC4S);
      this.$l.d0 = inst.at(this.base);
      // Where the ray meets the sphere, the volume left out if it misses it
      this.$l.eye = pb.sub(this.camPos, this.d0.xyz);
      this.$l.b = pb.dot(this.rayDir, this.eye);
      this.$l.h = pb.sub(
        pb.mul(this.b, this.b),
        pb.sub(pb.dot(this.eye, this.eye), pb.mul(this.d0.w, this.d0.w))
      );
      this.$if(pb.lessThan(this.h, 0), function () {
        this.$continue();
      });
      this.$l.d1 = inst.at(pb.add(this.base, 1));
      this.$l.d2 = inst.at(pb.add(this.base, 2));
      this.$l.d3 = inst.at(pb.add(this.base, 3));
      this.$l.d4 = inst.at(pb.add(this.base, 4));
      this.$l.invR = pb.div(1, this.d0.w);
      // Into the space of the unit sphere, its height along y
      this.$l.axisZ = pb.cross(this.d1.xyz, this.d2.xyz);
      this.$l.rayPosU = pb.mul(
        pb.vec3(pb.dot(this.eye, this.d1.xyz), pb.dot(this.eye, this.d2.xyz), pb.dot(this.eye, this.axisZ)),
        this.invR
      );
      this.$l.rayDirU = pb.normalize(
        pb.vec3(
          pb.dot(this.rayDir, this.d1.xyz),
          pb.dot(this.rayDir, this.d2.xyz),
          pb.dot(this.rayDir, this.axisZ)
        )
      );
      // Where the ray enters and leaves the sphere in the unit sphere's space
      this.$l.sq = pb.sqrt(this.h);
      this.$l.tsU = pb.mul(pb.vec2(pb.sub(pb.neg(this.b), this.sq), pb.sub(this.sq, this.b)), this.invR);
      // In front of the eye from the start distance on, and in front of the point
      this.tsU = pb.max(pb.vec2(pb.mul(this.d1.w, this.invR)), this.tsU);
      this.tsU = pb.min(this.tsU, pb.vec2(pb.mul(this.pointDistance, this.invR)));
      this.$if(pb.any(pb.greaterThan(this.tsU, pb.vec2(0))), function () {
        this.tsU = pb.max(this.tsU, pb.vec2(pb.mul(this.excludeDistance, this.invR)));
        this.$l.lenU = pb.max(0, pb.abs(pb.sub(this.tsU.y, this.tsU.x)));
        this.$if(pb.greaterThan(this.lenU, 0), function () {
          this.$l.startU = pb.add(this.rayPosU, pb.mul(this.rayDirU, this.tsU.x));
          // Radial fog, extinction * (1 - d²)
          this.$l.radialOD = pb.float(0);
          this.$if(pb.greaterThan(this.d3.x, 0), function () {
            this.$l.rb = pb.dot(this.rayDirU, this.startU);
            this.$l.rc = pb.sub(pb.dot(this.startU, this.startU), 1);
            this.$l.rh = pb.sub(pb.mul(this.rb, this.rb), this.rc);
            this.$if(pb.greaterThanEqual(this.rh, 0), function () {
              this.rh = pb.sqrt(this.rh);
              this.$l.l0 = pb.max(pb.sub(pb.neg(this.rb), this.rh), 0);
              this.$l.l1 = pb.min(pb.max(pb.add(pb.neg(this.rb), this.rh), 0), this.lenU);
              this.$l.l0Sq = pb.mul(this.l0, this.l0);
              this.$l.l1Sq = pb.mul(this.l1, this.l1);
              this.$l.i0 = pb.neg(
                pb.add(
                  pb.mul(this.rc, this.l0),
                  pb.mul(this.rb, this.l0Sq),
                  pb.div(pb.mul(this.l0Sq, this.l0), 3)
                )
              );
              this.$l.i1 = pb.neg(
                pb.add(
                  pb.mul(this.rc, this.l1),
                  pb.mul(this.rb, this.l1Sq),
                  pb.div(pb.mul(this.l1Sq, this.l1), 3)
                )
              );
              this.radialOD = pb.max(0, pb.mul(this.d3.x, pb.sub(this.i1, this.i0), 0.75));
            });
          });
          // Height fog, extinction * exp(-falloff * (y - offset))
          this.$l.heightOD = pb.float(0);
          this.$if(pb.greaterThan(this.d3.y, 0), function () {
            this.$l.startHeight = pb.sub(this.startU.y, this.d2.w);
            // Divided by below, so kept away from 0
            this.$l.dirY = this.$choice(
              pb.lessThan(pb.abs(this.rayDirU.y), 1e-4),
              this.$choice(pb.greaterThanEqual(this.rayDirU.y, 0), pb.float(1e-4), pb.float(-1e-4)),
              this.rayDirU.y
            );
            // Kept from feeding exp more than it can take
            this.$l.f0 = pb.max(-80, pb.mul(this.startHeight, this.d3.z));
            this.$l.f1 = pb.mul(this.dirY, this.lenU, this.d3.z);
            this.heightOD = pb.mul(
              pb.div(this.d3.y, pb.mul(this.d3.z, this.dirY)),
              pb.sub(pb.exp(pb.neg(this.f0)), pb.exp(pb.neg(pb.add(this.f0, this.f1))))
            );
          });
          // Combined through their coverages, then over the radius in meters
          this.$l.coverage = pb.mul(
            pb.sub(1, pb.exp(pb.neg(this.radialOD))),
            pb.sub(1, pb.exp(pb.neg(this.heightOD)))
          );
          this.$l.od = pb.neg(pb.log(pb.max(pb.sub(1, this.coverage), 1e-30)));
          this.$l.volumeT = pb.exp(pb.neg(pb.mul(this.od, this.d4.w)));
          if (inScattering) {
            this.$l.d5 = inst.at(pb.add(this.base, 5));
            this.$l.g = this.d3.w;
            this.$l.inScatter = pb.mul(params[2].xyz, fogPhaseHG(this, pb.neg(this.g), this.cosSun));
            if (skyMode !== 'none') {
              this.$l.sky = fogSkyLighting(this, skyMode, pb.mul(this.rayDir, pb.neg(this.g)), skyNames);
              this.inScatter = pb.add(
                this.inScatter,
                skyMode === 'uniform' ? this.sky : pb.mul(this.sky, params[2].w)
              );
            }
            this.inScatter = pb.add(pb.mul(this.inScatter, this.d4.xyz), this.d5.xyz);
            this.luminance = pb.add(
              pb.mul(this.luminance, this.volumeT),
              pb.mul(this.inScatter, pb.sub(1, this.volumeT))
            );
          }
          this.transmittance = pb.mul(this.transmittance, this.volumeT);
        });
      });
    });
    this.$return(pb.vec4(this.luminance, this.transmittance));
  });
  const args = [cameraPos, worldPos, excludeDistance];
  if (tileMask) {
    args.push(tileMask);
  }
  return pb.getGlobalScope()[funcName](...args) as PBShaderExp;
}

/**
 * Adds the local fog volumes at `pos` to the medium of a froxel of the volumetric fog, whose front
 * and back are `frontDistance` and `backDistance` from the eye: their extinction to `medium.a`,
 * the part of it that scatters light (extinction times albedo) to `medium.rgb` and the light they
 * give off (extinction times emissive) to `emissive`, all per world unit. The volumetric fog then
 * lights them as it lights itself.
 *
 * The density of a volume at a point is that of {@link localFogVolumeContribution}, combined from
 * the radial and height densities through their coverages: with `A = exp(-height)` and
 * `B = exp(-radial)`, `-log(A - A * B + B)`. The radial density here is
 * `extinction * (1 - d)^0.82`, an empirical falloff bringing it close to the analytic one along a
 * ray, and the density is capped at {@link LOCAL_FOG_VOLUME_MAX_FROXEL_EXTINCTION}. A volume
 * leaves out the froxels before its start distance and fades in across the one it falls in.
 *
 * With `tileMask`, see {@link localFogVolumeTileMask}, only the volumes it has a bit for are gone
 * through.
 * @internal
 */
export function addLocalFogVolumesToMedium(
  scope: PBInsideFunctionScope,
  pos: PBShaderExp,
  frontDistance: PBShaderExp,
  backDistance: PBShaderExp,
  medium: PBShaderExp,
  emissive: PBShaderExp,
  tileMask: Nullable<PBShaderExp> = null
) {
  const pb = scope.$builder;
  const tiled = !!tileMask;
  const funcName = `Z_addLocalFogVolumesToMedium${tiled ? '_tiled' : ''}`;
  const funcParams = [
    pb.vec3('pos'),
    pb.float('frontDistance'),
    pb.float('backDistance'),
    pb.vec4('lfvMedium').inout(),
    pb.vec3('lfvEmissive').inout()
  ];
  if (tiled) {
    funcParams.push(pb.uint('tileMask'));
  }
  pb.func(funcName, funcParams, function () {
    const inst = this[UNIFORM_NAME_LFV_INSTANCES];
    const params = this[UNIFORM_NAME_LFV_PARAMS];
    this.$for(pb.int('i'), 0, pb.int(params[0].x), function () {
      if (tiled) {
        this.$if(
          pb.equal(pb.compAnd(pb.sar(this.tileMask, pb.uint(this.i)), pb.uint(1)), pb.uint(0)),
          function () {
            this.$continue();
          }
        );
      }
      this.$l.base = pb.mul(this.i, LOCAL_FOG_VOLUME_INSTANCE_VEC4S);
      this.$l.d1 = inst.at(pb.add(this.base, 1));
      // Not before the volume starts, faded in across the froxel the start falls in
      this.$if(pb.lessThan(this.backDistance, this.d1.w), function () {
        this.$continue();
      });
      this.$l.fadeIn = pb.min(
        pb.div(
          pb.sub(this.backDistance, this.d1.w),
          pb.max(pb.sub(this.backDistance, this.frontDistance), 1e-4)
        ),
        1
      );
      this.$l.d0 = inst.at(this.base);
      this.$l.d2 = inst.at(pb.add(this.base, 2));
      // Into the space of the unit sphere, its height along y
      this.$l.rel = pb.sub(this.pos, this.d0.xyz);
      this.$l.unitPos = pb.div(
        pb.vec3(
          pb.dot(this.rel, this.d1.xyz),
          pb.dot(this.rel, this.d2.xyz),
          pb.dot(this.rel, pb.cross(this.d1.xyz, this.d2.xyz))
        ),
        this.d0.w
      );
      this.$l.sphereFade = pb.clamp(pb.sub(1, pb.length(this.unitPos)), 0, 1);
      this.$if(pb.greaterThan(this.sphereFade, 0), function () {
        this.$l.d3 = inst.at(pb.add(this.base, 3));
        this.$l.d4 = inst.at(pb.add(this.base, 4));
        this.$l.d5 = inst.at(pb.add(this.base, 5));
        // The exponent kept finite, so that no density of 0 is multiplied by an infinity
        this.$l.heightExtinction = pb.mul(
          this.d3.y,
          pb.exp(pb.min(pb.mul(pb.neg(this.d3.z), pb.sub(this.unitPos.y, this.d2.w)), 80))
        );
        this.$l.radialExtinction = pb.mul(this.d3.x, pb.pow(this.sphereFade, 0.82));
        this.$l.a = pb.exp(pb.neg(this.heightExtinction));
        this.$l.b = pb.exp(pb.neg(this.radialExtinction));
        this.$l.extinction = pb.max(
          0,
          pb.neg(pb.log(pb.max(pb.add(pb.sub(this.a, pb.mul(this.a, this.b)), this.b), 1e-30)))
        );
        // Per meter, capped, then per world unit
        this.extinction = pb.mul(
          pb.min(this.extinction, LOCAL_FOG_VOLUME_MAX_FROXEL_EXTINCTION),
          this.fadeIn,
          params[0].y
        );
        this.lfvMedium = pb.add(
          this.lfvMedium,
          pb.vec4(pb.mul(this.d4.xyz, this.extinction), this.extinction)
        );
        this.lfvEmissive = pb.add(this.lfvEmissive, pb.mul(this.d5.xyz, this.extinction));
      });
    });
  });
  const args = [pos, frontDistance, backDistance, medium, emissive];
  if (tileMask) {
    args.push(tileMask);
  }
  scope[funcName](...args);
}

/**
 * `fog` (in-scattering in rgb, transmittance in a) seen through `localFog`, the local fog volumes
 * in front of it, see {@link localFogVolumeContribution}.
 * @internal
 */
export function compositeLocalFogVolumes(
  scope: PBInsideFunctionScope,
  localFog: PBShaderExp,
  fog: PBShaderExp
) {
  const pb = scope.$builder;
  return pb.vec4(pb.add(localFog.rgb, pb.mul(fog.rgb, localFog.a)), pb.mul(localFog.a, fog.a));
}
