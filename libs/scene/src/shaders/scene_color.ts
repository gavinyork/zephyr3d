import type { PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import { ShaderHelper } from '../material/shader/helper';

/** Most texels of the copy of the scene side by side that one pixel is taken to show of it */
const MAX_FOOTPRINT = 8;

/**
 * How many texels of the copy of the scene one pixel of a surface shows side by side, from 1 up.
 *
 * @remarks
 * Bent surfaces show the scene smaller towards their outline, where it is filtered like any
 * texture: at the level of the logarithm of this. Takes derivatives, so it is for where all pixels
 * get to.
 *
 * @param scope - Current shader scope, which gets the steps and the result as variables
 * @param uv - Where the surface shows the scene
 * @internal
 */
export function sceneColorFootprint(scope: PBInsideFunctionScope, uv: PBShaderExp) {
  const pb = scope.$builder;
  const size = ShaderHelper.getSceneColorTextureSize(scope);
  scope.$l.footprintX = pb.mul(pb.dpdx(uv), size);
  scope.$l.footprintY = pb.mul(pb.dpdy(uv), size);
  scope.$l.footprint = pb.clamp(
    pb.sqrt(pb.max(pb.dot(scope.footprintX, scope.footprintX), pb.dot(scope.footprintY, scope.footprintY))),
    1,
    MAX_FOOTPRINT
  );
  return scope.footprint as PBShaderExp;
}
