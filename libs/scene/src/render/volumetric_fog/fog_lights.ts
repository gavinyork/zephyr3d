import type { Nullable } from '@zephyr3d/base';
import { Vector4 } from '@zephyr3d/base';
import type { BindGroup, PBGlobalScope, PBInsideFunctionScope, PBShaderExp } from '@zephyr3d/device';
import { LIGHT_TYPE_DIRECTIONAL, LIGHT_TYPE_POINT, LIGHT_TYPE_RECT, LIGHT_TYPE_SPOT } from '../../values';
import { ShaderHelper } from '../../material/shader/helper';
import type { DrawContext } from '../drawable';
import { fogCellPosition } from './fog_shaders';
import { fogPhaseHG } from './fog_sky';

/** Light types the froxels take from the light clusters, as bits `1 << type`. */
const LOCAL_LIGHT_TYPES = (1 << LIGHT_TYPE_POINT) | (1 << LIGHT_TYPE_SPOT) | (1 << LIGHT_TYPE_RECT);
/**
 * Shortest distance the inverse square falloff of a point or spot light is biased by, in meters, so
 * the froxels right at a light do not blow up.
 */
const MIN_DISTANCE_BIAS_METERS = 0.01;

const CLUSTER_UNIFORM = 'Z_fogCluster';
const LIGHT_BUFFER = 'Z_fogLightBuffer';
const LIGHT_SCATTERING = 'Z_fogLightScattering';
const CLUSTER_GRID = 'Z_fogClusterGrid';
const CLUSTER_LIST = 'Z_fogClusterList';
const LIGHT_INDEX_TEXTURE = 'Z_fogLightIndexTex';

/**
 * The local lights a view's froxels take from its light clusters: the light types present, and the
 * lighting mode, which picks the spot cone falloff.
 * @internal
 */
export interface FogLocalLights {
  types: number;
  physical: boolean;
}

/**
 * The local lights of the view, or null if it has none: no point, spot or rect light in its light
 * clusters.
 * @internal
 */
export function getFogLocalLights(ctx: DrawContext): Nullable<FogLocalLights> {
  const types = (ctx.clusteredLight?.lightTypeMask ?? 0) & LOCAL_LIGHT_TYPES;
  return types ? { types, physical: ctx.scene.lightingMode === 'physical' } : null;
}

/**
 * Part of the light scattering program's identity the local lights bring.
 * @internal
 */
export function getFogLocalLightsKey(lights: FogLocalLights) {
  // The lighting mode only changes the spot cone
  return lights.types & (1 << LIGHT_TYPE_SPOT)
    ? `${lights.types}${lights.physical ? 'p' : 'l'}`
    : `${lights.types}`;
}

/**
 * Declares what {@link fogLocalLighting} reads: the light clusters, the light buffer, and the
 * volumetric scattering intensity of each light.
 * @internal
 */
export function declareFogLocalLights(scope: PBGlobalScope) {
  const pb = scope.$builder;
  const clusterStruct = pb.defineStruct([
    // (slice scale, slice bias, shortest distance bias, 0): the slice of view depth d is
    // log2(d) * scale + bias
    pb.vec4('params'),
    // Clusters across, down and in depth, and the light count plus one
    pb.ivec4('counts'),
    // Size of the light index texture
    pb.ivec4('texSize')
  ]);
  scope[CLUSTER_UNIFORM] = clusterStruct().uniform(0);
  if (ShaderHelper.usesClusterLightLists()) {
    scope[LIGHT_BUFFER] = pb.vec4[0]().storageBufferReadonly(0);
    scope[LIGHT_SCATTERING] = pb.vec4[0]().storageBufferReadonly(0);
    scope[CLUSTER_GRID] = pb.uint[0]().storageBufferReadonly(0);
    scope[CLUSTER_LIST] = pb.uint[0]().storageBufferReadonly(0);
  } else {
    const slots = ShaderHelper.getMaxClusterLights() + 1;
    scope[LIGHT_BUFFER] = pb.vec4[slots * 4]().uniformBuffer(0);
    scope[LIGHT_SCATTERING] = pb.vec4[slots >> 2]().uniformBuffer(0);
    scope[LIGHT_INDEX_TEXTURE] = pb.utex2D().noSampler().uniform(0);
  }
}

/**
 * What a rect light lights a point with, per unit of its luminance: the vector irradiance of the
 * rect (its edge integral, with an approximation of the arc cosines) halved, which is the solid
 * angle it covers weighted by the cosine to its normal. 0 behind it.
 *
 * @param toLight - From the point to the center of the rect.
 * @param axisX - Half the rect along its width.
 * @param axisY - Half the rect along its height; the rect shines along -(axisX x axisY).
 */
function fogRectIrradiance(
  scope: PBInsideFunctionScope,
  toLight: PBShaderExp,
  axisX: PBShaderExp,
  axisY: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_fogRectIrradiance';
  pb.func(funcName, [pb.vec3('toLight'), pb.vec3('axisX'), pb.vec3('axisY')], function () {
    this.$l.extent = pb.vec2(pb.length(this.axisX), pb.length(this.axisY));
    this.$l.normal = pb.cross(this.axisX, this.axisY);
    this.$l.normalLength = pb.length(this.normal);
    this.$if(pb.lessThanEqual(this.normalLength, 0), function () {
      this.$return(pb.float(0));
    });
    // The point in the frame of the rect, the normal pointing from the rect towards the lit side
    this.$l.local = pb.vec3(
      pb.div(pb.dot(this.axisX, this.toLight), this.extent.x),
      pb.div(pb.dot(this.axisY, this.toLight), this.extent.y),
      pb.div(pb.dot(this.normal, this.toLight), this.normalLength)
    );
    this.$if(pb.lessThan(this.local.z, 0), function () {
      this.$return(pb.float(0));
    });
    this.$l.x0 = pb.sub(this.local.x, this.extent.x);
    this.$l.x1 = pb.add(this.local.x, this.extent.x);
    this.$l.y0 = pb.sub(this.local.y, this.extent.y);
    this.$l.y1 = pb.add(this.local.y, this.extent.y);
    this.$l.L0 = pb.normalize(pb.vec3(this.x0, this.y0, this.local.z));
    this.$l.L1 = pb.normalize(pb.vec3(this.x1, this.y0, this.local.z));
    this.$l.L2 = pb.normalize(pb.vec3(this.x1, this.y1, this.local.z));
    this.$l.L3 = pb.normalize(pb.vec3(this.x0, this.y1, this.local.z));
    // Each edge's arc cosine over the sine of its angle: acos(c) / sqrt(1 - c^2), approximated
    const edge = (c: PBShaderExp) =>
      pb.mul(pb.sub(1.5708, pb.mul(c, 0.175)), pb.inverseSqrt(pb.max(pb.add(c, 1), 1e-4)));
    this.$l.w01 = edge(pb.dot(this.L0, this.L1));
    this.$l.w12 = edge(pb.dot(this.L1, this.L2));
    this.$l.w23 = edge(pb.dot(this.L2, this.L3));
    this.$l.w30 = edge(pb.dot(this.L3, this.L0));
    this.$l.vectorIrradiance = pb.add(
      pb.cross(this.L1, pb.sub(pb.mul(this.L2, this.w12), pb.mul(this.L0, this.w01))),
      pb.cross(this.L3, pb.sub(pb.mul(this.L0, this.w30), pb.mul(this.L2, this.w23)))
    );
    this.$return(pb.mul(pb.length(this.vectorIrradiance), 0.5));
  });
  return pb.getGlobalScope()[funcName](toLight, axisX, axisY) as PBShaderExp;
}

/** The light of slot `slot` of the light buffer scattered at `pos` towards the eye along `V`. */
function fogLocalLight(
  scope: PBInsideFunctionScope,
  lights: FogLocalLights,
  slot: PBShaderExp,
  pos: PBShaderExp,
  V: PBShaderExp,
  g: PBShaderExp,
  biasSq: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_fogLocalLight';
  const rect = !!(lights.types & (1 << LIGHT_TYPE_RECT));
  const spot = !!(lights.types & (1 << LIGHT_TYPE_SPOT));
  const punctual = spot || !!(lights.types & (1 << LIGHT_TYPE_POINT));
  pb.func(
    funcName,
    [pb.int('slot'), pb.vec3('pos'), pb.vec3('V'), pb.float('g'), pb.float('biasSq')],
    function () {
      this.$l.extra = this[LIGHT_BUFFER].at(pb.add(pb.mul(this.slot, 4), 3));
      this.$l.scatteringGroup = this[LIGHT_SCATTERING].at(pb.div(this.slot, 4));
      this.$l.scattering = this.scatteringGroup.at(pb.compAnd(this.slot, 3));
      this.$l.lightType = pb.int(this.extra.w);
      // The directional light that lights the fog is applied apart from the clusters
      this.$if(
        pb.or(pb.lessThanEqual(this.scattering, 0), pb.equal(this.lightType, LIGHT_TYPE_DIRECTIONAL)),
        function () {
          this.$return(pb.vec3(0));
        }
      );
      this.$l.posRange = this[LIGHT_BUFFER].at(pb.mul(this.slot, 4));
      this.$l.dirCutoff = this[LIGHT_BUFFER].at(pb.add(pb.mul(this.slot, 4), 1));
      this.$l.color = this[LIGHT_BUFFER].at(pb.add(pb.mul(this.slot, 4), 2));
      this.$l.toLight = pb.sub(this.posRange.xyz, this.pos);
      this.$l.distSq = pb.dot(this.toLight, this.toLight);
      this.$l.L = pb.mul(this.toLight, pb.inverseSqrt(pb.max(this.distSq, 1e-12)));
      // Windowed to the range of the light
      this.$l.f = pb.div(this.distSq, pb.max(pb.mul(this.posRange.w, this.posRange.w), 0.0001));
      this.$l.mask = pb.clamp(pb.sub(1, pb.mul(this.f, this.f)), 0, 1);
      this.mask = pb.mul(this.mask, this.mask);
      this.$l.falloff = pb.float(0);
      const rectFalloff = function (this: PBInsideFunctionScope) {
        this.falloff = fogRectIrradiance(this, this.toLight, this.dirCutoff.xyz, this.extra.xyz);
      };
      const punctualFalloff = function (this: PBInsideFunctionScope) {
        // Inverse square, biased by the size of a froxel against the aliasing right at the light
        this.falloff = pb.div(1, pb.add(this.distSq, this.biasSq));
        if (spot) {
          this.$if(pb.equal(this.lightType, LIGHT_TYPE_SPOT), function () {
            // The cone falloff the surfaces are lit with
            this.$l.cd = pb.dot(pb.neg(this.L), this.dirCutoff.xyz);
            this.$l.cone = pb.float();
            if (lights.physical) {
              this.cone = pb.clamp(pb.add(pb.mul(this.cd, this.extra.x), this.extra.y), 0, 1);
              this.cone = pb.mul(this.cone, this.cone);
            } else {
              this.cone = pb.smoothStep(this.dirCutoff.w, pb.mix(this.dirCutoff.w, 1, 0.5), this.cd);
            }
            this.mask = pb.mul(this.mask, this.cone);
          });
        }
      };
      if (rect && punctual) {
        this.$if(pb.equal(this.lightType, LIGHT_TYPE_RECT), rectFalloff).$else(punctualFalloff);
      } else if (rect) {
        rectFalloff.call(this);
      } else {
        punctualFalloff.call(this);
      }
      this.$return(
        pb.mul(
          this.color.rgb,
          pb.mul(
            this.color.w,
            this.scattering,
            this.mask,
            this.falloff,
            fogPhaseHG(this, this.g, pb.dot(this.L, pb.neg(this.V)))
          )
        )
      );
    }
  );
  return pb.getGlobalScope()[funcName](slot, pos, V, g, biasSq) as PBShaderExp;
}

/**
 * The local lights scattered towards the eye at a point of a froxel: the point, spot and rect lights
 * of the light cluster the point lies in, unshadowed, each with the volumetric scattering intensity
 * of its light.
 *
 * @param cell - The froxel.
 * @param offset - The point within it.
 * @param pos - World position of the point and its view depth, see fogCellPosition.
 * @param V - Direction from the eye to the point.
 * @param g - Phase function asymmetry.
 * @internal
 */
export function fogLocalLighting(
  scope: PBInsideFunctionScope,
  lights: FogLocalLights,
  cell: PBShaderExp,
  offset: PBShaderExp,
  pos: PBShaderExp,
  V: PBShaderExp,
  g: PBShaderExp
) {
  const pb = scope.$builder;
  const funcName = 'Z_fogLocalLighting';
  pb.func(
    funcName,
    [pb.vec3('cell'), pb.vec3('offset'), pb.vec4('pos'), pb.vec3('V'), pb.float('g')],
    function () {
      const cluster = this[CLUSTER_UNIFORM];
      // The cluster of the point, as the lit surfaces find theirs: the clusters tile the screen
      // top down and slice the view depth exponentially
      this.$l.uv = pb.div(pb.add(this.cell.xy, this.offset.xy), this.grid.size.xy);
      this.$l.counts = pb.vec2(cluster.counts.xy);
      this.$l.xyTile = pb.ivec2(
        pb.clamp(
          pb.mul(pb.vec2(this.uv.x, pb.sub(1, this.uv.y)), this.counts),
          pb.vec2(0),
          pb.sub(this.counts, pb.vec2(1))
        )
      );
      this.$l.zTile = pb.int(
        pb.clamp(
          pb.add(pb.mul(pb.log2(pb.max(this.pos.w, 1e-6)), cluster.params.x), cluster.params.y),
          0,
          pb.sub(pb.float(cluster.counts.z), 1)
        )
      );
      this.$l.clusterIndex = pb.add(
        this.xyTile.x,
        pb.mul(this.xyTile.y, cluster.counts.x),
        pb.mul(this.zTile, cluster.counts.x, cluster.counts.y)
      );
      // The size of a froxel at the point, which the inverse square falloff is biased by
      this.$l.cellRadius = pb.length(
        pb.sub(this.pos.xyz, fogCellPosition(this, this.grid, pb.add(this.cell, pb.vec3(1)), this.offset).xyz)
      );
      this.$l.bias = pb.max(this.cellRadius, cluster.params.z);
      this.$l.biasSq = pb.mul(this.bias, this.bias);
      this.$l.lighting = pb.vec3(0);
      if (ShaderHelper.usesClusterLightLists()) {
        // The cluster's lights are list[offset .. offset + count)
        this.$l.gridCell = pb.mul(pb.uint(this.clusterIndex), 2);
        this.$l.listOffset = this[CLUSTER_GRID].at(this.gridCell);
        this.$l.listCount = this[CLUSTER_GRID].at(pb.add(this.gridCell, 1));
        this.$for(pb.uint('n'), 0, this.listCount, function () {
          this.$l.slot = pb.int(this[CLUSTER_LIST].at(pb.add(this.listOffset, this.n)));
          this.lighting = pb.add(
            this.lighting,
            fogLocalLight(this, lights, this.slot, this.pos.xyz, this.V, this.g, this.biasSq)
          );
        });
      } else {
        // Up to 16 slots a byte each, the first in the top byte of .r, ended by a zero
        this.$l.texSize = cluster.texSize.xy;
        this.$l.slots = pb.textureLoad(
          this[LIGHT_INDEX_TEXTURE],
          pb.ivec2(pb.mod(this.clusterIndex, this.texSize.x), pb.div(this.clusterIndex, this.texSize.x)),
          0
        );
        this.$for(pb.uint('n'), 0, 16, function () {
          this.$l.slot = pb.int(
            pb.compAnd(
              pb.sar(this.slots.at(pb.div(this.n, 4)), pb.sub(24, pb.mul(pb.compAnd(this.n, 3), 8))),
              0xff
            )
          );
          this.$if(pb.equal(this.slot, 0), function () {
            this.$break();
          });
          this.lighting = pb.add(
            this.lighting,
            fogLocalLight(this, lights, this.slot, this.pos.xyz, this.V, this.g, this.biasSq)
          );
        });
      }
      this.$return(this.lighting);
    }
  );
  return pb.getGlobalScope()[funcName](cell, offset, pos, V, g) as PBShaderExp;
}

const _clusterParams = new Vector4();
const _texSize = new Int32Array(4);

/**
 * Binds what {@link declareFogLocalLights} declares, from the light clusters of the view.
 * @internal
 */
export function setFogLocalLights(bindGroup: BindGroup, ctx: DrawContext) {
  const clusteredLight = ctx.clusteredLight!;
  const clusterParam = clusteredLight.clusterParam;
  const metersPerUnit = ctx.scene.metersPerUnit || 1;
  _clusterParams.setXYZW(clusterParam.z, clusterParam.w, MIN_DISTANCE_BIAS_METERS / metersPerUnit, 0);
  _texSize[0] = clusteredLight.lightIndexTexSize[0];
  _texSize[1] = clusteredLight.lightIndexTexSize[1];
  bindGroup.setValue(CLUSTER_UNIFORM, {
    params: _clusterParams,
    counts: clusteredLight.countParam,
    texSize: _texSize
  });
  bindGroup.setBuffer(LIGHT_BUFFER, clusteredLight.lightBuffer!);
  bindGroup.setBuffer(LIGHT_SCATTERING, clusteredLight.volumetricScatteringBuffer);
  if (ShaderHelper.usesClusterLightLists()) {
    bindGroup.setBuffer(CLUSTER_GRID, clusteredLight.clusterGridBuffer!);
    bindGroup.setBuffer(CLUSTER_LIST, clusteredLight.lightListBuffer!);
  } else {
    bindGroup.setTexture(LIGHT_INDEX_TEXTURE, clusteredLight.lightIndexTexture!);
  }
}
