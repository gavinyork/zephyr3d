import { Vector4 } from '@zephyr3d/base';
import type { Camera } from '../camera/camera';
import type { Drawable } from './drawable';

/**
 * How far around the surfaces the scene still counts as seen through them, as a part of the height of
 * the screen. Frosted glass blurs over more than that, but what it takes from further away is spread so
 * thin that it does not matter whether the scene is anti-aliased there.
 */
const BLUR_MARGIN = 0.1;

const tmpCorner = new Vector4();

/**
 * The part of the screen that surfaces which show the scene behind bent or blurred can show, see
 * {@link Material.distortsSceneColor}.
 *
 * @param drawables - The surfaces
 * @param camera - The camera that sees them
 * @param aspect - Width of the screen over its height
 * @param out - Receives the least and the largest texture coordinates: (u0, v0, u1, v1)
 * @returns `out`, all of the screen where a surface is too close to tell
 * @internal
 */
export function computeSceneColorRegion(
  drawables: readonly Drawable[],
  camera: Camera,
  aspect: number,
  out: Vector4
): Vector4 {
  let minU = 1;
  let minV = 1;
  let maxU = 0;
  let maxV = 0;
  const viewProjection = camera.viewProjectionMatrix;
  for (const drawable of drawables) {
    const node = drawable.getNode();
    const bounds = node.getWorldBoundingVolume()?.toAABB();
    let reach = drawable.getMaterial()?.getSceneColorReach() ?? Infinity;
    if (reach > 0) {
      const m = node.worldMatrix;
      reach *= Math.max(
        Math.hypot(m[0], m[1], m[2]),
        Math.hypot(m[4], m[5], m[6]),
        Math.hypot(m[8], m[9], m[10])
      );
    }
    if (!bounds || !Number.isFinite(reach)) {
      return out.setXYZW(0, 0, 1, 1);
    }
    for (let i = 0; i < 8; i++) {
      tmpCorner.setXYZW(
        i & 1 ? bounds.maxPoint.x + reach : bounds.minPoint.x - reach,
        i & 2 ? bounds.maxPoint.y + reach : bounds.minPoint.y - reach,
        i & 4 ? bounds.maxPoint.z + reach : bounds.minPoint.z - reach,
        1
      );
      viewProjection.transform(tmpCorner, tmpCorner);
      if (tmpCorner.w < 1e-4) {
        return out.setXYZW(0, 0, 1, 1);
      }
      const u = (tmpCorner.x / tmpCorner.w) * 0.5 + 0.5;
      const v = (tmpCorner.y / tmpCorner.w) * 0.5 + 0.5;
      minU = Math.min(minU, u);
      minV = Math.min(minV, v);
      maxU = Math.max(maxU, u);
      maxV = Math.max(maxV, v);
    }
  }
  const marginU = BLUR_MARGIN / aspect;
  return out.setXYZW(
    Math.max(minU - marginU, 0),
    Math.max(minV - BLUR_MARGIN, 0),
    Math.min(maxU + marginU, 1),
    Math.min(maxV + BLUR_MARGIN, 1)
  );
}
