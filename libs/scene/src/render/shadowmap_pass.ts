import { RenderPass } from './renderpass';
import { RENDER_PASS_TYPE_SHADOWMAP } from '../values';
import type { PunctualLight } from '../scene/light';
import type { RenderQueue } from './render_queue';
import type { DrawContext } from './drawable';
import { ShaderHelper } from '../material/shader/helper';
import type { Nullable } from '@zephyr3d/base';
import type { Camera } from '../camera';
import type { CullDrawnCallback, ShadowCasterFilter } from './cull_visitor';
import type { SceneNode } from '../scene/scene_node';
import type { MeshMaterial } from '../material/meshmaterial';

/**
 * Shadow map render pass
 *
 * @public
 */
export class ShadowMapPass extends RenderPass {
  /** @internal */
  protected _currentLight: Nullable<PunctualLight>;
  /** @internal */
  protected _casterFilter: Nullable<ShadowCasterFilter>;
  /** @internal */
  protected _casterDrawn: Nullable<CullDrawnCallback>;
  /** @internal */
  protected _cullNodes: Nullable<readonly SceneNode[]>;
  /** @internal */
  protected _partialCasters: boolean;
  /**
   * Creates an instance of ShadowMapPass
   */
  constructor() {
    super(RENDER_PASS_TYPE_SHADOWMAP);
    this._currentLight = null;
    this._casterFilter = null;
    this._casterDrawn = null;
    this._cullNodes = null;
    this._partialCasters = false;
  }
  /**
   * Whether any caster drawn since this was last reset lets a part of the light pass, see
   * `ShadowImpl.partialCasters`.
   * @internal
   */
  get partialCasters() {
    return this._partialCasters;
  }
  set partialCasters(val) {
    this._partialCasters = val;
  }
  /**
   * Picks the casters drawn among those that cast shadows, while a light caching its shadow map
   * draws either the cached or the uncached ones; null for all.
   * @internal
   */
  get casterFilter() {
    return this._casterFilter;
  }
  set casterFilter(filter: Nullable<ShadowCasterFilter>) {
    this._casterFilter = filter;
  }
  /** Told of every caster the pass draws; null for none. @internal */
  get casterDrawn() {
    return this._casterDrawn;
  }
  set casterDrawn(callback: Nullable<CullDrawnCallback>) {
    this._casterDrawn = callback;
  }
  /**
   * The nodes the pass's culls visit instead of walking the scene, found once for several views
   * by {@link RenderPass.collectCullNodes}; null to walk the scene.
   * @internal
   */
  get cullNodes() {
    return this._cullNodes;
  }
  set cullNodes(nodes: Nullable<readonly SceneNode[]>) {
    this._cullNodes = nodes;
  }
  /** @internal */
  protected getCasterFilter(_ctx: DrawContext): Nullable<ShadowCasterFilter> {
    return this._casterFilter;
  }
  /** @internal */
  protected getCullNodes(_ctx: DrawContext): Nullable<readonly SceneNode[]> {
    return this._cullNodes;
  }
  /** @internal */
  protected getCullDrawnCallback(_ctx: DrawContext): Nullable<CullDrawnCallback> {
    return this._casterDrawn;
  }
  /** The light that will be used to render shadow map */
  get light() {
    return this._currentLight;
  }
  set light(light) {
    this._currentLight = light;
  }
  /** @internal */
  protected _getGlobalBindGroupHash(ctx: DrawContext) {
    return `${ctx.shadowMapInfo!.get(this.light!)!.shaderHash}`;
  }
  /** @internal */
  protected renderItems(ctx: DrawContext, camera: Camera, renderQueue: RenderQueue) {
    const items = renderQueue.itemList;
    if (items) {
      ctx.drawEnvLight = false;
      ctx.env = null;
      ctx.flip = this.isAutoFlip(ctx);
      ctx.renderPassHash = this.getGlobalBindGroupHash(ctx, camera);
      const bindGroup = ctx.globalBindGroupAllocator.getGlobalBindGroup(ctx);
      ctx.device.setBindGroup(0, bindGroup);
      ShaderHelper.setLightUniformsShadowMap(bindGroup, ctx, this._currentLight!);
      ShaderHelper.setCameraUniforms(bindGroup, ctx, camera, true);
      const reverseWinding = camera.worldMatrixDet < 0;
      for (const lit of items.opaque.lit) {
        this.drawItemList(lit, ctx, reverseWinding);
      }
      for (const unlit of items.opaque.unlit) {
        this.drawItemList(unlit, ctx, reverseWinding);
      }
      for (const lit of items.transmission.lit) {
        this.drawItemList(lit, ctx, reverseWinding);
        if (!this._partialCasters) {
          for (const material of lit.materialList) {
            if ((material as MeshMaterial).castsPartialShadow?.(ctx)) {
              this._partialCasters = true;
              break;
            }
          }
        }
      }
      for (const unlit of items.transmission.unlit) {
        this.drawItemList(unlit, ctx, reverseWinding);
      }
    }
  }
}
