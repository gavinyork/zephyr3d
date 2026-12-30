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
import type { HeightFogClearing } from '../../shaders/fog';

/** Most local fog volumes a view draws: past it the farthest and least important are left out. @internal */
export const LOCAL_FOG_VOLUME_MAX_INSTANCES = 32;
/** vec4 per volume in {@link LocalFogVolumeViewData.instances}. @internal */
export const LOCAL_FOG_VOLUME_INSTANCE_VEC4S = 6;
/** Densest a local fog volume gets in the volumetric fog, extinction per meter. @internal */
export const LOCAL_FOG_VOLUME_MAX_FROXEL_EXTINCTION = 1;

/** Marks a volume that adds fog, one that clears a sphere and one that clears a box. @internal */
export const LFV_ADD = 0;
/** @internal */
export const LFV_CLEAR_SPHERE = 1;
/** @internal */
export const LFV_CLEAR_BOX = 2;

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
   * {@link LOCAL_FOG_VOLUME_MAX_INSTANCES}. One that adds fog:
   * - center (xyz) and radius (w), in world units;
   * - the unit x axis of the volume (xyz), the distance from the eye the fog starts at (w);
   * - the unit y axis of the volume, along which the height fog thins (xyz), the height fog offset
   *   in radii (w);
   * - radial and height fog extinction per meter, height fog falloff per radius, phase g;
   * - albedo (rgb), the radius in meters (w);
   * - emissive, pre-exposed (rgb), 0.
   *
   * One that clears fog, that of the volumes before it and the height fog, in world units:
   * - center (xyz) and the radius of a sphere around it (w);
   * - the unit x axis of the volume (xyz), 0;
   * - the unit y axis of the volume (xyz), 0;
   * - half its size along its axes, or its radius three times (xyz), the width of its edge (w);
   * - how much of the fog it takes away, 0, 0, 0;
   * - 0, 0, 0, {@link LFV_CLEAR_SPHERE} or {@link LFV_CLEAR_BOX}.
   */
  instances: Float32Array<ArrayBuffer>;
  /**
   * Three vec4:
   * - the number of volumes, meters per world unit, how many of them clear fog, 0;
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

/** Goes on to the next volume unless `tileMask`, if there is one, has the bit of volume `i`. */
function skipOutsideTile(scope: PBInsideFunctionScope, tileMask: Nullable<PBShaderExp>, i: PBShaderExp) {
  if (tileMask) {
    const pb = scope.$builder;
    scope.$if(pb.equal(pb.compAnd(pb.sar(tileMask, pb.uint(i)), pb.uint(1)), pb.uint(0)), function () {
      this.$continue();
    });
  }
}

/**
 * The span of the ray from `rayPos` along the unit vector `rayDir` that volume `i`, one that clears
 * fog, takes the fog from, as the distances it starts and ends at; it ends no later than it starts
 * for a ray that misses the volume.
 *
 * The volume is taken without the outer half of its edge: along a ray going straight through the
 * edge that clears as much as the edge does, which goes from nothing to all evenly. A box is met as
 * three pairs of planes (Kay and Kajiya 1986, "Ray Tracing Complex Scenes").
 */
function localFogVolumeClearSpan(
  scope: PBInsideFunctionScope,
  i: PBShaderExp,
  rayPos: PBShaderExp,
  rayDir: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_localFogVolumeClearSpan';
  pb.func(funcName, [pb.int('i'), pb.vec3('rayPos'), pb.vec3('rayDir')], function () {
    const inst = this[UNIFORM_NAME_LFV_INSTANCES];
    this.$l.base = pb.mul(this.i, LOCAL_FOG_VOLUME_INSTANCE_VEC4S);
    this.$l.rel = pb.sub(this.rayPos, inst.at(this.base).xyz);
    this.$l.size = inst.at(pb.add(this.base, 3));
    this.$l.extents = pb.sub(this.size.xyz, pb.vec3(pb.mul(this.size.w, 0.5)));
    this.$if(
      pb.lessThan(inst.at(pb.add(this.base, 5)).w, (LFV_CLEAR_SPHERE + LFV_CLEAR_BOX) / 2),
      function () {
        this.$l.b = pb.dot(this.rayDir, this.rel);
        this.$l.h = pb.sub(
          pb.mul(this.b, this.b),
          pb.sub(pb.dot(this.rel, this.rel), pb.mul(this.extents.x, this.extents.x))
        );
        this.$if(pb.lessThan(this.h, 0), function () {
          this.$return(pb.vec2(0));
        });
        this.h = pb.sqrt(this.h);
        this.$return(pb.max(pb.vec2(pb.sub(pb.neg(this.b), this.h), pb.sub(this.h, this.b)), pb.vec2(0)));
      }
    );
    this.$l.axisX = inst.at(pb.add(this.base, 1)).xyz;
    this.$l.axisY = inst.at(pb.add(this.base, 2)).xyz;
    this.$l.axisZ = pb.cross(this.axisX, this.axisY);
    this.$l.o = pb.vec3(
      pb.dot(this.rel, this.axisX),
      pb.dot(this.rel, this.axisY),
      pb.dot(this.rel, this.axisZ)
    );
    this.$l.d = pb.vec3(
      pb.dot(this.rayDir, this.axisX),
      pb.dot(this.rayDir, this.axisY),
      pb.dot(this.rayDir, this.axisZ)
    );
    // Divided by below, so kept away from 0
    this.d = pb.select(
      this.d,
      pb.vec3(1e-6),
      pb.bvec3(
        pb.lessThan(pb.abs(this.d.x), 1e-6),
        pb.lessThan(pb.abs(this.d.y), 1e-6),
        pb.lessThan(pb.abs(this.d.z), 1e-6)
      )
    );
    this.$l.t0 = pb.div(pb.sub(pb.neg(this.extents), this.o), this.d);
    this.$l.t1 = pb.div(pb.sub(this.extents, this.o), this.d);
    this.$l.near = pb.min(this.t0, this.t1);
    this.$l.far = pb.max(this.t0, this.t1);
    this.$return(
      pb.max(
        pb.vec2(
          pb.max(pb.max(this.near.x, this.near.y), this.near.z),
          pb.min(pb.min(this.far.x, this.far.y), this.far.z)
        ),
        pb.vec2(0)
      )
    );
  });
  return pb.getGlobalScope()[funcName](i, rayPos, rayDir) as PBShaderExp;
}

/**
 * Takes the fog out of the height fog that the volumes clearing it do, for calculateFog in a program
 * that has what {@link declareLocalFogVolumeUniforms} declares: as the optical depth of the spans of
 * the ray inside them, which leaves that of the rest, as optical depths add up. With `tileMask`, see
 * {@link localFogVolumeTileMask}, only the volumes it has a bit for are gone through.
 * @internal
 */
export function localFogVolumeHeightFogClearing(tileMask: Nullable<PBShaderExp> = null): HeightFogClearing {
  return {
    mask: tileMask,
    clearedDepth(scope, mask, rayPos, rayDir, spanDepth) {
      const pb = scope.$builder;
      const inst = scope[UNIFORM_NAME_LFV_INSTANCES];
      const params = scope[UNIFORM_NAME_LFV_PARAMS];
      scope.$l.clearedDepth = pb.float(0);
      scope.$if(pb.greaterThan(params[0].z, 0), function () {
        this.$for(pb.int('i'), 0, pb.int(params[0].x), function () {
          skipOutsideTile(this, mask, this.i);
          this.$l.base = pb.mul(this.i, LOCAL_FOG_VOLUME_INSTANCE_VEC4S);
          this.$if(pb.greaterThan(inst.at(pb.add(this.base, 5)).w, LFV_ADD), function () {
            this.$l.span = localFogVolumeClearSpan(this, this.i, rayPos, rayDir);
            this.$if(pb.greaterThan(this.span.y, this.span.x), function () {
              this.clearedDepth = pb.add(
                this.clearedDepth,
                pb.mul(inst.at(pb.add(this.base, 4)).x, spanDepth(this, this.span.x, this.span.y))
              );
            });
          });
        });
      });
      return scope.clearedDepth as PBShaderExp;
    }
  };
}

/**
 * The radial (x) and height (y) optical depths of a local fog volume that adds fog, over its radius,
 * along `lenU` from `startU` in the direction `dirU` in the space of its unit sphere. `fog` is the
 * extinctions of the two, the falloff of the second and the phase, `offset` the height fog's offset.
 */
function localFogVolumeOpticalDepths(
  scope: PBInsideFunctionScope,
  fog: PBShaderExp,
  offset: PBShaderExp,
  startU: PBShaderExp,
  dirU: PBShaderExp,
  lenU: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_localFogVolumeOpticalDepths';
  pb.func(
    funcName,
    [pb.vec4('fog'), pb.float('offset'), pb.vec3('startU'), pb.vec3('dirU'), pb.float('lenU')],
    function () {
      // Radial fog, extinction * (1 - d²)
      this.$l.radialOD = pb.float(0);
      this.$if(pb.greaterThan(this.fog.x, 0), function () {
        this.$l.rb = pb.dot(this.dirU, this.startU);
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
          this.radialOD = pb.max(0, pb.mul(this.fog.x, pb.sub(this.i1, this.i0), 0.75));
        });
      });
      // Height fog, extinction * exp(-falloff * (y - offset))
      this.$l.heightOD = pb.float(0);
      this.$if(pb.greaterThan(this.fog.y, 0), function () {
        this.$l.startHeight = pb.sub(this.startU.y, this.offset);
        // Divided by below, so kept away from 0
        this.$l.dirY = this.$choice(
          pb.lessThan(pb.abs(this.dirU.y), 1e-4),
          this.$choice(pb.greaterThanEqual(this.dirU.y, 0), pb.float(1e-4), pb.float(-1e-4)),
          this.dirU.y
        );
        // Kept from feeding exp more than it can take
        this.$l.f0 = pb.max(-80, pb.mul(this.startHeight, this.fog.z));
        this.$l.f1 = pb.mul(this.dirY, this.lenU, this.fog.z);
        this.heightOD = pb.mul(
          pb.div(this.fog.y, pb.mul(this.fog.z, this.dirY)),
          pb.sub(pb.exp(pb.neg(this.f0)), pb.exp(pb.neg(pb.add(this.f0, this.f1))))
        );
      });
      this.$return(pb.vec2(this.radialOD, this.heightOD));
    }
  );
  return pb.getGlobalScope()[funcName](fog, offset, startU, dirU, lenU) as PBShaderExp;
}

/** The two optical depths of {@link localFogVolumeOpticalDepths} combined through their coverages. */
function combineLocalFogVolumeDepths(scope: PBInsideFunctionScope, depths: PBShaderExp) {
  const pb = scope.$builder;
  const funcName = 'Z_combineLocalFogVolumeDepths';
  pb.func(funcName, [pb.vec2('depths')], function () {
    this.$l.coverage = pb.sub(pb.vec2(1), pb.exp(pb.neg(this.depths)));
    this.$return(pb.neg(pb.log(pb.max(pb.sub(1, pb.mul(this.coverage.x, this.coverage.y)), 1e-30))));
  });
  return pb.getGlobalScope()[funcName](depths) as PBShaderExp;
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
 * A volume that clears fog takes from each one before it what the span of the ray inside both of
 * them adds to its optical depth, as much of it as it clears.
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
      skipOutsideTile(this, tiled ? this.tileMask : null, this.i);
      this.$l.base = pb.mul(this.i, LOCAL_FOG_VOLUME_INSTANCE_VEC4S);
      this.$l.d5 = inst.at(pb.add(this.base, 5));
      this.$if(pb.greaterThan(this.d5.w, LFV_ADD), function () {
        this.$continue();
      });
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
          this.$l.depths = localFogVolumeOpticalDepths(
            this,
            this.d3,
            this.d2.w,
            pb.add(this.rayPosU, pb.mul(this.rayDirU, this.tsU.x)),
            this.rayDirU,
            this.lenU
          );
          this.$l.od = combineLocalFogVolumeDepths(this, this.depths);
          this.$if(pb.greaterThan(params[0].z, 0), function () {
            this.$l.cleared = pb.float(0);
            this.$for(pb.int('j'), pb.add(this.i, 1), pb.int(params[0].x), function () {
              skipOutsideTile(this, tiled ? this.tileMask : null, this.j);
              this.$l.clearBase = pb.mul(this.j, LOCAL_FOG_VOLUME_INSTANCE_VEC4S);
              this.$if(pb.greaterThan(inst.at(pb.add(this.clearBase, 5)).w, LFV_ADD), function () {
                this.$l.span = pb.clamp(
                  pb.mul(localFogVolumeClearSpan(this, this.j, this.camPos, this.rayDir), this.invR),
                  pb.vec2(this.tsU.x),
                  pb.vec2(this.tsU.y)
                );
                this.$if(pb.greaterThan(this.span.y, this.span.x), function () {
                  // What is left of the fog without the span
                  this.$l.rest = pb.max(
                    pb.sub(
                      this.depths,
                      localFogVolumeOpticalDepths(
                        this,
                        this.d3,
                        this.d2.w,
                        pb.add(this.rayPosU, pb.mul(this.rayDirU, this.span.x)),
                        this.rayDirU,
                        pb.sub(this.span.y, this.span.x)
                      )
                    ),
                    pb.vec2(0)
                  );
                  this.cleared = pb.add(
                    this.cleared,
                    pb.mul(
                      inst.at(pb.add(this.clearBase, 4)).x,
                      pb.sub(this.od, combineLocalFogVolumeDepths(this, this.rest))
                    )
                  );
                });
              });
            });
            this.od = pb.max(0, pb.sub(this.od, this.cleared));
          });
          // Over the radius in meters
          this.$l.volumeT = pb.exp(pb.neg(pb.mul(this.od, this.d4.w)));
          if (inScattering) {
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
 * Whether any of the local fog volumes of the view clears fog.
 * @internal
 */
export function localFogVolumesClear(scope: PBInsideFunctionScope): PBShaderExp {
  return scope.$builder.greaterThan(scope[UNIFORM_NAME_LFV_PARAMS][0].z, 0);
}

/**
 * Applies the local fog volumes to the medium of a froxel of the volumetric fog, whose front and back
 * are `frontDistance` and `backDistance` from the eye: those that add fog at the point `pos`, those
 * that clear it at `clearPos`. Those adding fog add their
 * extinction to `medium.a`, the part of it that scatters light (extinction times albedo) to
 * `medium.rgb` and the light they give off (extinction times emissive) to `emissive`, all per world
 * unit. The volumetric fog then lights them as it lights itself. Those clearing fog thin what the
 * medium has by then, the height fog and the volumes before them, evenly more from their edge
 * inwards.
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
export function applyLocalFogVolumesToMedium(
  scope: PBInsideFunctionScope,
  pos: PBShaderExp,
  clearPos: PBShaderExp,
  frontDistance: PBShaderExp,
  backDistance: PBShaderExp,
  medium: PBShaderExp,
  emissive: PBShaderExp,
  tileMask: Nullable<PBShaderExp> = null
) {
  const pb = scope.$builder;
  const tiled = !!tileMask;
  const funcName = `Z_applyLocalFogVolumesToMedium${tiled ? '_tiled' : ''}`;
  const funcParams = [
    pb.vec3('pos'),
    pb.vec3('clearPos'),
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
      skipOutsideTile(this, tiled ? this.tileMask : null, this.i);
      this.$l.base = pb.mul(this.i, LOCAL_FOG_VOLUME_INSTANCE_VEC4S);
      this.$l.d0 = inst.at(this.base);
      this.$l.d1 = inst.at(pb.add(this.base, 1));
      this.$l.d2 = inst.at(pb.add(this.base, 2));
      this.$l.d3 = inst.at(pb.add(this.base, 3));
      this.$l.d4 = inst.at(pb.add(this.base, 4));
      this.$l.d5 = inst.at(pb.add(this.base, 5));
      // Into the space of the volume, its height along y
      this.$l.clears = pb.greaterThan(this.d5.w, LFV_ADD);
      this.$l.rel = pb.sub(this.$choice(this.clears, this.clearPos, this.pos), this.d0.xyz);
      this.$l.localPos = pb.vec3(
        pb.dot(this.rel, this.d1.xyz),
        pb.dot(this.rel, this.d2.xyz),
        pb.dot(this.rel, pb.cross(this.d1.xyz, this.d2.xyz))
      );
      this.$if(this.clears, function () {
        // Distance to the edge of the volume, inwards
        this.$l.toFaces = pb.sub(this.d3.xyz, pb.abs(this.localPos));
        this.$l.inside = this.$choice(
          pb.lessThan(this.d5.w, (LFV_CLEAR_SPHERE + LFV_CLEAR_BOX) / 2),
          pb.sub(this.d3.x, pb.length(this.localPos)),
          pb.min(pb.min(this.toFaces.x, this.toFaces.y), this.toFaces.z)
        );
        this.$l.kept = pb.sub(1, pb.mul(this.d4.x, pb.clamp(pb.div(this.inside, this.d3.w), 0, 1)));
        this.lfvMedium = pb.mul(this.lfvMedium, this.kept);
        this.lfvEmissive = pb.mul(this.lfvEmissive, this.kept);
        this.$continue();
      });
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
      this.$l.unitPos = pb.div(this.localPos, this.d0.w);
      this.$l.sphereFade = pb.clamp(pb.sub(1, pb.length(this.unitPos)), 0, 1);
      this.$if(pb.greaterThan(this.sphereFade, 0), function () {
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
  const args = [pos, clearPos, frontDistance, backDistance, medium, emissive];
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
