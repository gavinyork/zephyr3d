import type { Nullable } from '@zephyr3d/base';
import type { Camera } from '../../camera';
import type { DirectionalLight } from '../../scene/light';
import type { LocalFogVolume } from '../../scene/local_fog_volume';
import { ShaderHelper } from '../../material/shader/helper';
import { PHYSICAL_BAKE_EXPOSURE } from '../../utility/physical';
import type { DrawContext } from '../drawable';
import { EnvShIBL } from '../envlight';
import { getAmbientSkyLinear } from '../volumetric_fog/volumetric_fog';
import type { LocalFogVolumeSkyMode, LocalFogVolumeViewData } from './lfv_shaders';
import {
  LFV_CLEAR_BOX,
  LFV_CLEAR_SPHERE,
  LOCAL_FOG_VOLUME_INSTANCE_VEC4S,
  LOCAL_FOG_VOLUME_MAX_INSTANCES,
  UNIFORM_NAME_LFV_SKY_LINEAR
} from './lfv_shaders';

/** A volume in the view, with what it is sorted by. */
interface ViewVolume {
  volume: LocalFogVolume;
  index: number;
  distance: number;
}

/** Per camera, so that views rendered one after another keep their own. */
const viewDataCache = new WeakMap<Camera, LocalFogVolumeViewData>();
const viewVolumes: ViewVolume[] = [];

/** Narrowest edge of a volume that clears fog, in world units: divided by in the shaders. */
const MIN_CLEAR_FADE = 1e-3;

/** Whether the volume does anything to the fog of the scene. */
function takesPart(volume: LocalFogVolume) {
  if (volume.hidden) {
    return false;
  }
  return volume.mode === 'clear'
    ? volume.clearAmount > 0
    : volume.radialFogExtinction > 0 || volume.heightFogExtinction > 0;
}

/**
 * The local fog volumes the view of `ctx` draws, null for none: those that are shown, do anything
 * and reach into the view frustum. They are ordered from back to front, that is by sort priority,
 * the lower first, then by distance from the eye, the farther first; at the same priority those that
 * clear fog come after all that add it, as each clears the ones before it. Past
 * {@link LOCAL_FOG_VOLUME_MAX_INSTANCES} the first ones adding fog are left out, then the first ones
 * clearing it. `sun` lights them.
 * @internal
 */
export function prepareLocalFogVolumes(
  ctx: DrawContext,
  sun: Nullable<DirectionalLight>
): Nullable<LocalFogVolumeViewData> {
  const volumes = ctx.scene.localFogVolumes;
  if (volumes.length === 0) {
    return null;
  }
  const camera = ctx.camera;
  const planes = camera.frustum.planes;
  const eye = camera.getWorldPosition();
  viewVolumes.length = 0;
  for (let i = 0; i < volumes.length; i++) {
    const volume = volumes[i];
    if (!takesPart(volume)) {
      continue;
    }
    const m = volume.worldMatrix;
    const radius = volume.radius;
    let culled = false;
    for (const plane of planes) {
      if (plane[0] * m[12] + plane[1] * m[13] + plane[2] * m[14] + plane[3] < -radius) {
        culled = true;
        break;
      }
    }
    if (!culled) {
      viewVolumes.push({
        volume,
        index: i,
        distance: Math.hypot(m[12] - eye.x, m[13] - eye.y, m[14] - eye.z)
      });
    }
  }
  const clears = (v: ViewVolume) => v.volume.mode === 'clear';
  // Clearing volumes alone have nothing to clear without the height fog
  if (ctx.scene.env.sky.fogType !== 'height_fog' && viewVolumes.every(clears)) {
    viewVolumes.length = 0;
  }
  if (viewVolumes.length === 0) {
    return null;
  }
  viewVolumes.sort(
    (a, b) =>
      a.volume.fogSortPriority - b.volume.fogSortPriority ||
      Number(clears(a)) - Number(clears(b)) ||
      b.distance - a.distance ||
      b.index - a.index
  );
  while (viewVolumes.length > LOCAL_FOG_VOLUME_MAX_INSTANCES) {
    viewVolumes.splice(
      Math.max(
        0,
        viewVolumes.findIndex((v) => !clears(v))
      ),
      1
    );
  }
  let data = viewDataCache.get(camera);
  if (!data) {
    data = {
      count: 0,
      instances: new Float32Array(LOCAL_FOG_VOLUME_MAX_INSTANCES * LOCAL_FOG_VOLUME_INSTANCE_VEC4S * 4),
      params: new Float32Array(12),
      skyLinear: new Float32Array(16),
      skyMode: 'none',
      ibl: null,
      envSkyNames: {
        sh: EnvShIBL.UNIFORM_NAME_IBL_IRRADIANCE_SH,
        window: EnvShIBL.UNIFORM_NAME_IBL_IRRADIANCE_WINDOW,
        linear: UNIFORM_NAME_LFV_SKY_LINEAR
      },
      tiles: null,
      tileParams: new Float32Array(4)
    };
    viewDataCache.set(camera, data);
  }
  const physical = ctx.scene.lightingMode === 'physical';
  const preExposure = ShaderHelper.getPreExposure(ctx);
  const envLight = ctx.scene.env.light;
  // The authored colors are lifted into the pre-exposed space as the height fog's are
  const emissiveScale = physical ? envLight.intensity * preExposure : 1;
  const metersPerUnit = ctx.scene.metersPerUnit || 1;
  // Culled for the tiles later in the frame
  data.tiles = null;
  const inst = data.instances;
  inst.fill(0);
  data.count = viewVolumes.length;
  let clearCount = 0;
  for (let i = 0; i < data.count; i++) {
    const volume = viewVolumes[i].volume;
    const m = volume.worldMatrix;
    // Unit x and y axes, y made square to x should the node be sheared
    let xx = m[0],
      xy = m[1],
      xz = m[2];
    const xl = Math.hypot(xx, xy, xz) || 1;
    xx /= xl;
    xy /= xl;
    xz /= xl;
    const d = m[4] * xx + m[5] * xy + m[6] * xz;
    let yx = m[4] - d * xx,
      yy = m[5] - d * xy,
      yz = m[6] - d * xz;
    const yl = Math.hypot(yx, yy, yz) || 1;
    yx /= yl;
    yy /= yl;
    yz /= yl;
    const radius = volume.radius;
    const albedo = volume.fogAlbedo;
    const emissive = volume.fogEmissive;
    const o = i * LOCAL_FOG_VOLUME_INSTANCE_VEC4S * 4;
    inst[o + 0] = m[12];
    inst[o + 1] = m[13];
    inst[o + 2] = m[14];
    inst[o + 3] = radius;
    inst[o + 4] = xx;
    inst[o + 5] = xy;
    inst[o + 6] = xz;
    inst[o + 8] = yx;
    inst[o + 9] = yy;
    inst[o + 10] = yz;
    if (volume.mode === 'clear') {
      const half = volume.halfExtents;
      const fade = Math.min(volume.clearFade, half.x, half.y, half.z);
      inst[o + 12] = half.x;
      inst[o + 13] = half.y;
      inst[o + 14] = half.z;
      inst[o + 15] = Math.max(fade, MIN_CLEAR_FADE);
      inst[o + 16] = volume.clearAmount;
      inst[o + 23] = volume.isBox ? LFV_CLEAR_BOX : LFV_CLEAR_SPHERE;
      clearCount++;
      continue;
    }
    inst[o + 7] = volume.fogStartDistance;
    inst[o + 11] = volume.heightFogOffset;
    inst[o + 12] = volume.radialFogExtinction;
    inst[o + 13] = volume.heightFogExtinction;
    // Kept from thinning so fast that the fog flickers looking along the offset plane
    inst[o + 14] = Math.max(volume.heightFogFalloff, 1) * 0.01;
    inst[o + 15] = volume.fogPhaseG;
    inst[o + 16] = albedo.x;
    inst[o + 17] = albedo.y;
    inst[o + 18] = albedo.z;
    inst[o + 19] = radius * metersPerUnit;
    inst[o + 20] = emissive.x * emissiveScale;
    inst[o + 21] = emissive.y * emissiveScale;
    inst[o + 22] = emissive.z * emissiveScale;
  }
  viewVolumes.length = 0;
  const params = data.params;
  params.fill(0);
  params[0] = data.count;
  params[1] = metersPerUnit;
  params[2] = clearCount;
  updateLocalFogVolumeLighting(ctx, data, sun);
  return data;
}

/**
 * Sets the light of `data`: the sun `sun` and the sky light of the environment. The frame tints
 * the sun by the atmosphere and the clouds only once it updates the sky, so this is done again
 * after that, ahead of the tile culling.
 * @internal
 */
export function updateLocalFogVolumeLighting(
  ctx: DrawContext,
  data: LocalFogVolumeViewData,
  sun: Nullable<DirectionalLight>
) {
  const physical = ctx.scene.lightingMode === 'physical';
  const preExposure = ShaderHelper.getPreExposure(ctx);
  const envLight = ctx.scene.env.light;
  const params = data.params;
  params.fill(0, 4);
  if (sun?.emitsLight) {
    const dir = sun.directionAndCutoff;
    const c = sun.diffuseAndIntensity;
    const k = c.w * preExposure;
    params[4] = -dir.x;
    params[5] = -dir.y;
    params[6] = -dir.z;
    params[8] = c.x * k;
    params[9] = c.y * k;
    params[10] = c.z * k;
  } else {
    params[5] = 1;
  }
  // The sky light at the exposure of the environment lighting, see ShaderHelper.getEnvLightLuminance
  const sky = ctx.scene.env.sky;
  const skyScale =
    (physical ? preExposure / PHYSICAL_BAKE_EXPOSURE : 1) *
    (envLight.strength ?? 0) *
    Math.max(sky.volumetricFogSkyLightIntensity, 0);
  params[11] = skyScale;
  const ibl = envLight.type === 'ibl' && envLight.envLight instanceof EnvShIBL ? envLight.envLight : null;
  let skyMode: LocalFogVolumeSkyMode = 'none';
  data.skyLinear.fill(0);
  if (ibl) {
    skyMode = ibl.irradianceSHFB ? 'shTexture' : ibl.irradianceSH ? 'shBuffer' : 'none';
  } else if (envLight.type !== 'none') {
    getAmbientSkyLinear(envLight.envLight, skyScale, data.skyLinear);
    skyMode = 'uniform';
  }
  data.skyMode = skyMode;
  data.ibl = skyMode === 'shTexture' || skyMode === 'shBuffer' ? ibl : null;
}
