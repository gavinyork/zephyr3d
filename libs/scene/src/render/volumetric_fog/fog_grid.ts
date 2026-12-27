import { Vector4 } from '@zephyr3d/base';
import { getDevice } from '../../app/api';

/**
 * Quality of the volumetric fog: the screen pixels a froxel spans across and the froxel slices along
 * the view direction.
 * @public
 */
export type VolumetricFogQuality = 'high' | 'epic';

/** Froxel footprint in pixels and slice count of each quality. @internal */
export const VOLUMETRIC_FOG_QUALITY_PRESETS: Record<
  VolumetricFogQuality,
  { pixelSize: number; sizeZ: number }
> = {
  high: { pixelSize: 16, sizeZ: 64 },
  epic: { pixelSize: 8, sizeZ: 128 }
};

/**
 * Spaces the slices out from the near plane: with G slices the slice depth grows by 2^(G/S) from
 * the first slice to the last.
 * @internal
 */
export const VOLUMETRIC_FOG_DEPTH_DISTRIBUTION_SCALE = 32;

/** Depth past the near plane where the first slice starts, so the slices do not crowd the eye. */
const NEAR_OFFSET = 0.095;

/**
 * Largest 3D texture edge counted on: the WebGL2 minimum of MAX_3D_TEXTURE_SIZE, the WebGPU default
 * of maxTextureDimension3D.
 */
function getMaxVolumeTextureDimension() {
  return getDevice().type === 'webgpu' ? 2048 : 256;
}

/**
 * Froxel grid of a view: its size and the depth of its slices.
 * @internal
 */
export interface FogGridLayout {
  /** Froxels across, down and along the view direction. */
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  /** Screen pixels a froxel spans across. */
  pixelSize: number;
  /**
   * (B, O, S, 1 / sizeZ): the slice of a view depth d is log2(d * B + O) * S, and the depth of a slice
   * z is (2^(z / S) - O) / B.
   */
  zParams: Vector4;
  /** First and last slice depths, the near one past the camera near plane and the start distance. */
  near: number;
  far: number;
}

/**
 * Lays out the froxel grid of a view of `width` by `height` pixels whose fog spans the view depths
 * from `near` (the larger of the camera near plane and the fog start distance) to `far`.
 * @internal
 */
export function computeFogGridLayout(
  width: number,
  height: number,
  quality: VolumetricFogQuality,
  near: number,
  far: number,
  out?: FogGridLayout
): FogGridLayout {
  const preset = VOLUMETRIC_FOG_QUALITY_PRESETS[quality] ?? VOLUMETRIC_FOG_QUALITY_PRESETS.high;
  let pixelSize = preset.pixelSize;
  let sizeX = Math.max(1, Math.ceil(width / pixelSize));
  let sizeY = Math.max(1, Math.ceil(height / pixelSize));
  const maxDim = getMaxVolumeTextureDimension();
  if (sizeX > maxDim || sizeY > maxDim) {
    pixelSize = Math.max(Math.ceil(width / maxDim), Math.ceil(height / maxDim));
    sizeX = Math.max(1, Math.ceil(width / pixelSize));
    sizeY = Math.max(1, Math.ceil(height / pixelSize));
  }
  const sizeZ = preset.sizeZ;
  // slice = log2(d * B + O) * S, with B and O solved for the first slice at N and the last at F
  const S = VOLUMETRIC_FOG_DEPTH_DISTRIBUTION_SCALE;
  const N = near + NEAR_OFFSET;
  const F = Math.max(far, N + 1e-3);
  const O = (F - N * Math.pow(2, sizeZ / S)) / (F - N);
  const B = (1 - O) / N;
  const layout = out ?? ({ zParams: new Vector4() } as FogGridLayout);
  layout.sizeX = sizeX;
  layout.sizeY = sizeY;
  layout.sizeZ = sizeZ;
  layout.pixelSize = pixelSize;
  layout.zParams.setXYZW(B, O, S, 1 / sizeZ);
  layout.near = N;
  layout.far = F;
  return layout;
}

/** Depth of slice coordinate `z` (slices from 0, fractional within a slice). @internal */
export function fogSliceDepth(layout: FogGridLayout, z: number) {
  const p = layout.zParams;
  return (Math.pow(2, z / p.z) - p.y) / p.x;
}
