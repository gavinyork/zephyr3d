import type { Immutable, Vector4 } from '@zephyr3d/base';
import type { SceneNode } from '../scene/scene_node';

/**
 * Texels over which the lookups go from as wide as the pattern of casters that let a part of the light
 * pass takes to as wide as they are without, so that the shadows of others do not show where that is
 * @internal
 */
export const PARTIAL_SHADOW_FADE = 12;

/**
 * Where in a shadow map lookups may hit casters that let a part of the light pass, see
 * `ShadowImpl.partialCasters`.
 *
 * @param casters - Those casters
 * @param matrix - Rows of the matrix from world space to the clip space of the map
 * @param matrixOffset - Index of the first element of the matrix
 * @param size - Size of the map in texels
 * @param reach - How many texels from its center a lookup reaches
 * @param out - Receives the least and the largest coordinates in the map, (u0, v0, u1, v1). None are in
 *   between where there are no such casters.
 * @param outOffset - Index of the first element that is written
 * @internal
 */
export function computePartialShadowRegion(
  casters: Iterable<SceneNode>,
  matrix: Float32Array,
  matrixOffset: number,
  size: number,
  reach: number,
  out: Float32Array,
  outOffset: number
) {
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  const m = matrix;
  const o = matrixOffset;
  for (const node of casters) {
    const box = node.getWorldBoundingVolume()?.toAABB();
    for (let i = 0; i < 8; i++) {
      const x = box ? (i & 1 ? box.maxPoint.x : box.minPoint.x) : 0;
      const y = box ? (i & 2 ? box.maxPoint.y : box.minPoint.y) : 0;
      const z = box ? (i & 4 ? box.maxPoint.z : box.minPoint.z) : 0;
      const w = m[o + 12] * x + m[o + 13] * y + m[o + 14] * z + m[o + 15];
      if (!box || w < 1e-4) {
        // All of the map
        out.set([-1e4, -1e4, 1e4, 1e4], outOffset);
        return;
      }
      const u = ((m[o] * x + m[o + 1] * y + m[o + 2] * z + m[o + 3]) / w) * 0.5 + 0.5;
      const v = ((m[o + 4] * x + m[o + 5] * y + m[o + 6] * z + m[o + 7]) / w) * 0.5 + 0.5;
      minU = Math.min(minU, u);
      minV = Math.min(minV, v);
      maxU = Math.max(maxU, u);
      maxV = Math.max(maxV, v);
    }
  }
  const margin = reach / size;
  // Finite and out of reach where there are none
  out[outOffset] = Math.min(minU - margin, 1e4);
  out[outOffset + 1] = Math.min(minV - margin, 1e4);
  out[outOffset + 2] = Math.max(maxU + margin, -1e4);
  out[outOffset + 3] = Math.max(maxV + margin, -1e4);
}

/**
 * {@link computePartialShadowRegion} for a cube shadow map: a cone around the casters.
 *
 * @param light - Position of the light
 * @param out - Receives the axis of the cone and the angle between that and its side
 * @internal
 */
export function computePartialShadowCone(
  casters: Iterable<SceneNode>,
  light: Immutable<Vector4>,
  size: number,
  reach: number,
  out: Float32Array
) {
  const cones: number[][] = [];
  const axis = [0, 0, 0];
  let everywhere = false;
  for (const node of casters) {
    const box = node.getWorldBoundingVolume()?.toAABB();
    if (!box) {
      everywhere = true;
      break;
    }
    const { minPoint: min, maxPoint: max } = box;
    const x = (min.x + max.x) * 0.5 - light.x;
    const y = (min.y + max.y) * 0.5 - light.y;
    const z = (min.z + max.z) * 0.5 - light.z;
    const radius = Math.hypot(max.x - min.x, max.y - min.y, max.z - min.z) * 0.5;
    const distance = Math.hypot(x, y, z);
    if (distance <= radius) {
      everywhere = true;
      break;
    }
    const cone = [x / distance, y / distance, z / distance, Math.asin(radius / distance)];
    cones.push(cone);
    axis[0] += cone[0];
    axis[1] += cone[1];
    axis[2] += cone[2];
  }
  if (!everywhere && cones.length === 0) {
    out.set([0, 0, 0, -1e4]);
    return;
  }
  const length = Math.hypot(axis[0], axis[1], axis[2]);
  if (everywhere || length < 1e-3) {
    out.set([0, 0, 0, 1e4]);
    return;
  }
  let angle = 0;
  for (const [x, y, z, halfAngle] of cones) {
    const cos = (x * axis[0] + y * axis[1] + z * axis[2]) / length;
    angle = Math.max(angle, Math.acos(Math.min(Math.max(cos, -1), 1)) + halfAngle);
  }
  // A texel spans the largest angle at the center of a face
  out.set([axis[0] / length, axis[1] / length, axis[2] / length, angle + (reach * 2) / size]);
}
