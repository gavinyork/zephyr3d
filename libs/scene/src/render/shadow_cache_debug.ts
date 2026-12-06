import type { Nullable } from '@zephyr3d/base';
import { Vector2, Vector4 } from '@zephyr3d/base';
import type { BindGroup, GPUProgram, RenderStateSet, Texture2D } from '@zephyr3d/device';
import type { DrawContext } from './drawable';
import type { PunctualLight } from '../scene/light';
import type { CascadedShadowCache } from '../shadow/shadow_cache';
import type { ShadowMapParams } from '../shadow/shadowmapper';
import { ShaderHelper } from '../material/shader/helper';
import { drawFullscreenQuad } from './fullscreenquad';
import { fetchSampler } from '../utility/misc';
import { getDevice } from '../app/api';

const MAX_CASCADES = 4;
/** Rectangles per cascade: those the casters not cached took, then those the cached ones were drawn into */
const MOVABLE_RECTS = 2;
const CACHED_RECTS = 3;
const RECTS = MOVABLE_RECTS + CACHED_RECTS;
/** Opacity of the tint over the view */
const TINT_ALPHA = 0.6;

let program: Nullable<GPUProgram> = null;
let bindGroup: Nullable<BindGroup> = null;
let renderStates: Nullable<RenderStateSet> = null;
const rectData = new Float32Array(4 * RECTS * MAX_CASCADES);
const cascadeData = new Float32Array(4 * MAX_CASCADES);
const matrixData = new Float32Array(16 * MAX_CASCADES);
const nearFar = new Vector2();
const params = new Vector4();

function getProgram() {
  if (!program) {
    const device = getDevice();
    const webgpu = device.type === 'webgpu';
    program = device.buildRenderProgram({
      label: 'ShadowCacheDebug',
      vertex(pb) {
        this.$inputs.pos = pb.vec2().attrib('position');
        this.$outputs.uv = pb.vec2();
        pb.main(function () {
          this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
          this.$outputs.uv = pb.add(pb.mul(this.$inputs.pos, 0.5), pb.vec2(0.5));
          if (webgpu) {
            this.$builtins.position.y = pb.neg(this.$builtins.position.y);
          }
        });
      },
      fragment(pb) {
        this.depthTex = pb.tex2D().sampleType('unfilterable-float').uniform(0);
        this.invViewProjMatrix = pb.mat4().uniform(0);
        this.cameraNearFar = pb.vec2().uniform(0);
        this.shadowMatrices = pb.vec4[4 * MAX_CASCADES]().uniform(0);
        this.cascadeDistances = pb.vec4().uniform(0);
        // x: cascade count, y: shadow map size, z: 1 if the target is upside down to the depth
        this.params = pb.vec4().uniform(0);
        // x: 1 if the cascade was drawn from the cache this frame
        this.cascades = pb.vec4[MAX_CASCADES]().uniform(0);
        // [minX, minY, maxX, maxY) in texels of the cascade's window
        this.rects = pb.vec4[RECTS * MAX_CASCADES]().uniform(0);
        this.$outputs.color = pb.vec4();
        pb.main(function () {
          this.$l.uv = this.$inputs.uv;
          this.$if(pb.notEqual(this.params.z, 0), function () {
            this.uv.y = pb.sub(1, this.uv.y);
          });
          this.$l.pos = ShaderHelper.samplePositionFromDepth(
            this,
            this.depthTex,
            this.uv,
            this.invViewProjMatrix,
            this.cameraNearFar
          );
          // Nothing drawn there
          this.$if(pb.greaterThanEqual(this.pos.w, 1), function () {
            pb.discard();
          });
          this.$l.count = pb.int(this.params.x);
          this.$l.cascadeFlags = pb.vec4(
            pb.float(pb.greaterThan(this.count, 0)),
            pb.float(pb.greaterThan(this.count, 1)),
            pb.float(pb.greaterThan(this.count, 2)),
            pb.float(pb.greaterThan(this.count, 3))
          );
          this.$l.linearDepth = pb.mul(this.pos.w, this.cameraNearFar.y);
          this.$l.split = pb.int(
            pb.dot(
              pb.vec4(pb.greaterThan(pb.vec4(this.linearDepth), this.cascadeDistances)),
              this.cascadeFlags
            )
          );
          this.$if(pb.greaterThanEqual(this.split, this.count), function () {
            pb.discard();
          });
          this.$if(pb.lessThan(this.cascades.at(this.split).x, 0.5), function () {
            pb.discard();
          });
          this.$l.worldPos = pb.vec4(this.pos.xyz, 1);
          this.$l.base = pb.mul(this.split, 4);
          this.$l.shadowPos = pb.vec4(
            pb.dot(this.shadowMatrices.at(this.base), this.worldPos),
            pb.dot(this.shadowMatrices.at(pb.add(this.base, 1)), this.worldPos),
            pb.dot(this.shadowMatrices.at(pb.add(this.base, 2)), this.worldPos),
            pb.dot(this.shadowMatrices.at(pb.add(this.base, 3)), this.worldPos)
          );
          this.$l.coord = pb.add(pb.mul(pb.div(this.shadowPos.xy, this.shadowPos.w), 0.5), pb.vec2(0.5));
          this.$if(
            pb.any(
              pb.bvec2(
                pb.any(pb.lessThan(this.coord, pb.vec2(0))),
                pb.any(pb.greaterThan(this.coord, pb.vec2(1)))
              )
            ),
            function () {
              pb.discard();
            }
          );
          // Texel of the window, counted from its lower left corner like the rectangles
          this.$l.texel = pb.mul(this.coord, this.params.y);
          // From the cache unless a rectangle says otherwise; the cached casters' rectangles come
          // last, so they win over the others'
          this.$l.color = pb.vec3(0, 1, 0);
          this.$l.first = pb.mul(this.split, RECTS);
          this.$for(pb.int('i'), 0, RECTS, function () {
            this.$l.rect = this.rects.at(pb.add(this.first, this.i));
            this.$if(
              pb.all(
                pb.bvec4(
                  pb.greaterThanEqual(this.texel.x, this.rect.x),
                  pb.greaterThanEqual(this.texel.y, this.rect.y),
                  pb.lessThan(this.texel.x, this.rect.z),
                  pb.lessThan(this.texel.y, this.rect.w)
                )
              ),
              function () {
                this.$if(pb.lessThan(this.i, MOVABLE_RECTS), function () {
                  this.color = pb.vec3(0, 0, 1);
                }).$else(function () {
                  this.color = pb.vec3(1, 0, 0);
                });
              }
            );
          });
          this.$outputs.color = pb.vec4(this.color, TINT_ALPHA);
        });
      }
    })!;
    bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
    renderStates = device.createRenderStateSet();
    renderStates.useRasterizerState().setCullMode('none');
    renderStates.useDepthState().enableTest(false).enableWrite(false);
    renderStates
      .useBlendingState()
      .enable(true)
      .setBlendFuncRGB('src-alpha', 'inv-src-alpha')
      .setBlendFuncAlpha('zero', 'one');
  }
  return program;
}

/** The first light among the given ones whose cascades were drawn from a cache for the camera this frame */
function findCachedLight(
  ctx: DrawContext,
  lights: PunctualLight[]
): Nullable<{ cache: CascadedShadowCache; shadowMapParams: ShadowMapParams }> {
  const frame = ctx.device.frameInfo.frameCounter;
  for (const light of lights) {
    if (!light.isDirectionLight() || !light.castShadow || !light.shadow.shadowCaching) {
      continue;
    }
    const cache = light.shadow.getCascadedCache(ctx.camera);
    const shadowMapParams = ctx.shadowMapInfo?.get(light);
    if (cache && shadowMapParams && cache.cascades.some((cascade) => cascade.drawnFrame === frame)) {
      return { cache, shadowMapParams };
    }
  }
  return null;
}

/**
 * Tints the current framebuffer by how the shadow of the first directional light caching its
 * shadow map was drawn this frame, see Camera.shadowCacheView: red where the cached casters were
 * drawn, blue where only the casters not cached were, green where the shadow came from the cache.
 *
 * @param ctx - Draw context of the camera's frame
 * @param depthTex - Linear depth of the frame
 * @param lights - Lights casting shadows this frame
 * @returns Whether a light was found to show
 * @internal
 */
export function drawShadowCacheDebug(ctx: DrawContext, depthTex: Texture2D, lights: PunctualLight[]) {
  const found = findCachedLight(ctx, lights);
  if (!found) {
    return false;
  }
  const { cache, shadowMapParams } = found;
  const device = ctx.device;
  const frame = device.frameInfo.frameCounter;
  const numCascades = Math.min(MAX_CASCADES, cache.numCascades);
  rectData.fill(0);
  cascadeData.fill(0);
  for (let i = 0; i < numCascades; i++) {
    const cascade = cache.cascades[i];
    if (cascade.drawnFrame !== frame) {
      continue;
    }
    cascadeData[i * 4] = 1;
    const write = (rects: number[][], first: number, max: number) => {
      for (let j = 0; j < Math.min(rects.length, max); j++) {
        rectData.set(rects[j], (i * RECTS + first + j) * 4);
      }
    };
    write(cascade.drawnMovable, 0, MOVABLE_RECTS);
    write(cascade.drawnCached, MOVABLE_RECTS, CACHED_RECTS);
  }
  const camera = ctx.camera;
  nearFar.setXY(camera.getNearPlane(), camera.getFarPlane());
  params.setXYZW(numCascades, cache.size, !device.getFramebuffer() && device.type === 'webgpu' ? 1 : 0, 0);
  getProgram();
  // Positions are taken back through the matrices the depth was drawn with, jittered or not
  bindGroup!.setValue(
    'invViewProjMatrix',
    ctx.motionVectors ? camera.jitteredInvVPMatrix : camera.invViewProjectionMatrix
  );
  bindGroup!.setValue('cameraNearFar', nearFar);
  matrixData.set(shadowMapParams.shadowMatrices.subarray(0, matrixData.length));
  bindGroup!.setValue('shadowMatrices', matrixData);
  bindGroup!.setValue('cascadeDistances', shadowMapParams.cascadeDistances);
  bindGroup!.setValue('params', params);
  bindGroup!.setValue('cascades', cascadeData);
  bindGroup!.setValue('rects', rectData);
  bindGroup!.setTexture('depthTex', depthTex, fetchSampler('clamp_nearest_nomip'));
  device.setProgram(program);
  device.setBindGroup(0, bindGroup!);
  drawFullscreenQuad(renderStates!);
  return true;
}
