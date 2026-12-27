import type { PBInsideFunctionScope, PBShaderExp, ProgramBuilder } from '@zephyr3d/device';
import { ShaderHelper } from '../../material/shader/helper';

/**
 * Layout of the froxel grid shared by the fog passes:
 * - size: froxels across, down and along the view (x, y, z), 0;
 * - zParams: (B, O, S, 1 / size.z), see FogGridLayout.zParams;
 * - eye: camera position, 0;
 * - nearFar: camera near and far plane, 1 / near fade-in distance, 0;
 * - invVP: inverse of the unjittered view projection matrix.
 * @internal
 */
export function getFogGridStruct(pb: ProgramBuilder) {
  return pb.defineStruct([
    pb.vec4('size'),
    pb.vec4('zParams'),
    pb.vec4('eye'),
    pb.vec4('nearFar'),
    pb.mat4('invVP')
  ]);
}

/** View depth of slice coordinate `z`. @internal */
export function fogDepthFromSlice(scope: PBInsideFunctionScope, zParams: PBShaderExp, z: PBShaderExp) {
  const pb = scope.$builder;
  return pb.div(pb.sub(pb.exp2(pb.div(z, zParams.z)), zParams.y), zParams.x);
}

/** Slice coordinate of view depth `d`. @internal */
export function fogSliceFromDepth(scope: PBInsideFunctionScope, zParams: PBShaderExp, d: PBShaderExp) {
  const pb = scope.$builder;
  return pb.mul(pb.log2(pb.max(pb.add(pb.mul(d, zParams.x), zParams.y), 1e-6)), zParams.z);
}

/**
 * World position (xyz) and view depth (w) of the point at `offset` within froxel `cell`, offsets
 * running from 0 to 1 across the froxel. The grid spans the whole of the view in x and y, through
 * the unjittered projection, and its slices are planes of constant view depth.
 * @internal
 */
export function fogCellPosition(
  scope: PBInsideFunctionScope,
  grid: PBShaderExp,
  cell: PBShaderExp,
  offset: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_fogCellPosition';
  const FogGrid = getFogGridStruct(pb);
  pb.func(funcName, [FogGrid('grid'), pb.vec3('cell'), pb.vec3('offset')], function () {
    this.$l.uv = pb.div(pb.add(this.cell.xy, this.offset.xy), this.grid.size.xy);
    this.$l.depth = fogDepthFromSlice(this, this.grid.zParams, pb.max(pb.add(this.cell.z, this.offset.z), 0));
    this.$l.deviceZ = ShaderHelper.linearDepthToNonLinear(this, this.depth, this.grid.nearFar.xy);
    this.$l.clip = pb.vec4(
      pb.sub(pb.mul(this.uv, 2), pb.vec2(1)),
      ShaderHelper.deviceDepthToClipZ(this, this.deviceZ),
      1
    );
    this.$l.p = pb.mul(this.grid.invVP, this.clip);
    this.$return(pb.vec4(pb.div(this.p.xyz, this.p.w), this.depth));
  });
  return pb.getGlobalScope()[funcName](grid, cell, offset) as PBShaderExp;
}
