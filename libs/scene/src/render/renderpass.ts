import type { Immutable, Nullable } from '@zephyr3d/base';
import { DEBUG_VIEWS, DEPTH_CLEAR_VALUE, Disposable, Vector4 } from '@zephyr3d/base';
import { CullCandidateCollector, CullVisitor } from './cull_visitor';
import type { CullDrawnCallback, ShadowCasterFilter } from './cull_visitor';
import type { RenderItemListInfo, RenderQueueItem } from './render_queue';
import { getItemListMaterials, RenderQueue } from './render_queue';
import type { Camera } from '../camera/camera';
import type { DrawContext } from './drawable';
import type { SceneNode } from '../scene/scene_node';
import { RenderBundleWrapper } from './renderbundle_wrapper';
import { MaterialVaryingFlags, RENDER_PASS_TYPE_LIGHT } from '../values';
import type { BindGroup, FrameBufferClearColors } from '@zephyr3d/device';
import { getDevice, getEngine } from '../app/api';
import { beginWireframe, endWireframe, isWireframePass } from './debug_views';

/**
 * Applies the materials the items of an item list draw with. Every kind of item of a render item
 * list (plain, skinned, instanced...) draws with shader flags of its own, so a material is applied
 * for the kinds it has items in, not for each kind the list holds: that would also set up variants
 * that never draw, such as a skinned one for a static mesh.
 */
function applyItemListMaterials(info: RenderItemListInfo, items: RenderQueueItem[], ctx: DrawContext) {
  for (const material of getItemListMaterials(info, items)) {
    material.apply(ctx);
  }
}

/** Inputs of the hash that keys the render bundles of the item lists a pass draws */
interface DrawHashInputs {
  hash: string;
  reverseWinding: boolean;
  bindGroup: string;
  framebuffer: string;
  sceneColor: number;
  linearDepth: number;
  renderPassHash: Nullable<string>;
}

/**
 * Name of the draws of a render item for frame capture tools, see AbstractDevice.debugDrawLabel:
 * the drawable's class, the names of its node and its nearest named ancestors (three at most, the
 * unnamed in between left out), the material's class and asset, and the instance count.
 */
function drawDebugLabel(item: RenderQueueItem) {
  const drawable = item.drawable;
  let path = '';
  let named = 0;
  let node: Nullable<SceneNode> = drawable.getNode();
  for (; node?.parent && named < 3; node = node.parent) {
    if (node.name) {
      path = path ? `${node.name}/${path}` : node.name;
      named++;
    }
  }
  if (node?.parent) {
    path = `.../${path}`;
  }
  let label = `${drawable.constructor.name} ${path}`;
  const material = drawable.getMaterial();
  if (material) {
    const asset = getEngine().resourceManager.getAssetId(material.coreMaterial);
    label += ` [${material.constructor.name}${asset ? ' ' + asset : ''}]`;
  }
  if (item.instanceData) {
    label += ` x${item.instanceData.numInstances}${item.instanceData.culled ? ' culled' : ''}`;
  }
  return label;
}

/**
 * Base class for any kind of render passes
 * @public
 */
export abstract class RenderPass extends Disposable {
  /** @internal */
  protected _type: number;
  /** @internal */
  protected _globalBindGroups: Record<string, BindGroup>;
  /** @internal */
  protected _clearColor: Nullable<Vector4>;
  /** @internal */
  protected _clearColors: Nullable<readonly Nullable<Vector4>[]>;
  /** @internal */
  protected _clearDepth: Nullable<number>;
  /** @internal */
  protected _clearStencil: Nullable<number>;
  /** @internal The draw hash last built and what it was built from */
  private readonly _drawHash: DrawHashInputs;
  /**
   * Creates an instanceof RenderPass
   * @param type - Render pass type
   */
  constructor(type: number) {
    super();
    this._type = type;
    this._clearColor = new Vector4(0, 0, 0, 1);
    this._clearColors = null;
    this._clearDepth = DEPTH_CLEAR_VALUE;
    this._clearStencil = 0;
    this._globalBindGroups = {};
    this._drawHash = {
      hash: '',
      reverseWinding: false,
      bindGroup: '',
      framebuffer: '',
      sceneColor: 0,
      linearDepth: 0,
      renderPassHash: null
    };
  }
  /** Color value that is used to clear the frame buffer  */
  get clearColor(): Nullable<Immutable<Vector4>> {
    return this._clearColor;
  }
  set clearColor(color: Nullable<Immutable<Vector4>>) {
    this._clearColor = color;
    this._clearColors = null;
  }
  /** Per-target color values that are used to clear the frame buffer */
  get clearColors(): Nullable<readonly Nullable<Immutable<Vector4>>[]> {
    return this._clearColors;
  }
  set clearColors(colors: Nullable<readonly Nullable<Immutable<Vector4>>[]>) {
    this._clearColors = colors as Nullable<readonly Nullable<Vector4>[]>;
  }
  /** Depth value that is used to clear the frame buffer */
  get clearDepth() {
    return this._clearDepth;
  }
  set clearDepth(depth) {
    this._clearDepth = depth;
  }
  /** Stencil value that is used to clear the frame buffer */
  get clearStencil() {
    return this._clearStencil;
  }
  set clearStencil(stencil) {
    this._clearStencil = stencil;
  }
  /**
   * The render pass type
   */
  get type() {
    return this._type;
  }
  /** @internal */
  isAutoFlip(ctx: DrawContext) {
    return !!(ctx.device.getFramebuffer() && ctx.device.type === 'webgpu');
  }
  /**
   * Renders a scene
   * @param ctx - Drawing context
   */
  render(
    ctx: DrawContext,
    renderCamera?: Nullable<Camera>,
    cullCamera?: Nullable<Camera>,
    renderQueue?: RenderQueue
  ) {
    ctx.renderPass = this;
    this.drawScene(ctx, renderCamera ?? ctx.camera, cullCamera ?? renderCamera ?? ctx.camera, renderQueue);
  }
  /** @internal */
  getGlobalBindGroupHash(ctx: DrawContext, camera: Camera) {
    return `${this.constructor.name}:${this._getGlobalBindGroupHash(ctx, camera)}`;
  }
  /** @internal */
  protected abstract _getGlobalBindGroupHash(ctx: DrawContext, camera: Camera): string;
  /** Told of what {@link RenderPass.cullScene} draws; none by default. @internal */
  protected getCullDrawnCallback(_ctx: DrawContext): Nullable<CullDrawnCallback> {
    return null;
  }
  /** Picks the shadow casters {@link RenderPass.cullScene} keeps; null, all of them, by default. @internal */
  protected getCasterFilter(_ctx: DrawContext): Nullable<ShadowCasterFilter> {
    return null;
  }
  /**
   * The nodes {@link RenderPass.cullScene} visits instead of walking the scene, as found by
   * {@link RenderPass.collectCullNodes}; null, walking the scene, by default.
   * @internal
   */
  protected getCullNodes(_ctx: DrawContext): Nullable<readonly SceneNode[]> {
    return null;
  }
  /** @internal */
  protected abstract renderItems(ctx: DrawContext, renderCamera: Camera, renderQueue: RenderQueue): void;
  /** @internal */
  protected drawScene(ctx: DrawContext, renderCamera: Camera, cullCamera: Camera, renderQueue?: RenderQueue) {
    const device = ctx.device;
    const rq = renderQueue ?? this.cullScene(ctx, cullCamera);
    // Compute passes culling batched instances for this view run before the framebuffer is
    // cleared, so they do not split the render pass
    rq?.cullInstances();
    this.clearFramebuffer();
    if (rq) {
      const windingReversed = device.isWindingOrderReversed();
      device.reverseVertexWindingOrder(this.isAutoFlip(ctx) ? !windingReversed : windingReversed);
      this.renderItems(ctx, renderCamera, rq);
      device.reverseVertexWindingOrder(windingReversed);
      if (rq !== renderQueue) {
        rq.dispose();
      }
    }
  }
  /**
   * Culls a scene by a given camera
   * @param ctx - The draw context
   * @param cullCamera - The camera that will be used to cull the scene
   * @returns The cull result
   */
  cullScene(ctx: DrawContext, cullCamera: Camera) {
    const renderQueue = new RenderQueue(this);
    // Levels of detail follow the view being rendered, shadow cascades included
    const cullVisitor = new CullVisitor(this, cullCamera, renderQueue, ctx.camera);
    cullVisitor.onDrawn = this.getCullDrawnCallback(ctx);
    cullVisitor.casterFilter = this.getCasterFilter(ctx);
    const nodes = this.getCullNodes(ctx);
    if (nodes) {
      for (const node of nodes) {
        cullVisitor.visit(node);
      }
    } else {
      this.walkScene(ctx, cullVisitor);
    }
    renderQueue.end(cullCamera, false, ctx.camera);
    ctx.sunLight = renderQueue.sunLight;
    ctx.primaryDirectionalLight = renderQueue.primaryDirectionalLight;
    ctx.primaryTransmissionLight = renderQueue.primaryTransmissionLight;
    return renderQueue;
  }
  /**
   * The nodes a {@link RenderPass.cullScene} by any camera inside the frustum of `cullCamera` would
   * keep, found in one walk of the scene, for the culls of several such cameras to visit instead
   * of walking the scene each. Only valid while what the culls keep stays as it is: the same
   * caster filter, and nothing moved or changed.
   * @internal
   */
  collectCullNodes(ctx: DrawContext, cullCamera: Camera): SceneNode[] {
    const renderQueue = new RenderQueue(this);
    try {
      const collector = new CullCandidateCollector(this, cullCamera, renderQueue, ctx.camera);
      collector.casterFilter = this.getCasterFilter(ctx);
      this.walkScene(ctx, collector);
      return collector.nodes;
    } finally {
      renderQueue.dispose();
    }
  }
  /** @internal */
  private walkScene(ctx: DrawContext, visitor: CullVisitor) {
    if (ctx.scene.octree) {
      ctx.scene.octree.getRootNode().traverse(visitor);
    } else {
      ctx.scene.rootNode.traverse(visitor);
    }
  }
  /** @internal */
  private internalDrawItemList(
    ctx: DrawContext,
    items: RenderQueueItem[],
    renderQueue: Nullable<RenderQueue>,
    renderBundle: Nullable<RenderBundleWrapper>,
    reverseWinding: boolean,
    hash: string
  ) {
    let recording = false;
    // A wireframe view draws everything as edges (debug views only)
    const wireframe = DEBUG_VIEWS && !!ctx.camera?.wireframe && isWireframePass(ctx);
    // Edges are built asynchronously, so a bundle recorded before they are ready would keep
    // drawing triangles; the bundle key does not know the camera setting either
    const disableRenderBundles = this.shouldDisableRenderBundles(ctx) || wireframe;
    if (wireframe) {
      beginWireframe();
    }
    if (renderBundle && ctx.camera.commandBufferReuse && !disableRenderBundles) {
      const bundle = renderBundle.getRenderBundle(hash);
      if (bundle) {
        ctx.device.executeRenderBundle(bundle);
        return;
      }
      recording = true;
      renderBundle.beginRenderBundle();
    }
    const labels = ctx.device.debugGroupsEnabled;
    for (const item of items) {
      ctx.instanceData = item.instanceData;
      ctx.primitiveLod = item.lod ?? 0;
      if (labels) {
        ctx.device.debugDrawLabel = drawDebugLabel(item);
      }
      const reverse = reverseWinding !== item.drawable.getNode().worldMatrixDet < 0;
      if (reverse) {
        ctx.device.reverseVertexWindingOrder(!ctx.device.isWindingOrderReversed());
      }
      if (recording) {
        RenderBundleWrapper.addDrawable(
          item.drawable,
          item.drawable.getMaterial()?.coreMaterial!,
          item.drawable.getPrimitive()!,
          renderBundle!,
          hash
        );
      }
      item.drawable.draw(ctx, renderQueue, recording || disableRenderBundles ? undefined : hash);
      if (reverse) {
        ctx.device.reverseVertexWindingOrder(!ctx.device.isWindingOrderReversed());
      }
    }
    ctx.primitiveLod = 0;
    if (labels) {
      ctx.device.debugDrawLabel = null;
    }
    if (wireframe) {
      endWireframe();
    }
    if (renderBundle && ctx.camera.commandBufferReuse && !disableRenderBundles) {
      renderBundle.endRenderBundle(hash);
    }
  }
  private shouldDisableRenderBundles(ctx: DrawContext) {
    return (
      ctx.renderPass?.type === RENDER_PASS_TYPE_LIGHT &&
      (!!ctx.SSS || !!ctx.currentShadowLight || !!ctx.lightBlending)
    );
  }
  /**
   * Gets the hash that keys the render bundles of the item lists drawn with the current state.
   *
   * @remarks
   * A pass draws all its lists with the same state, so the hash is built again only when that
   * state changes, and the lookups keyed by it get the same string every time.
   */
  private getDrawHash(ctx: DrawContext, reverseWinding: boolean) {
    const inputs = this._drawHash;
    const bindGroup = ctx.device.getBindGroup(0)[0].getGPUId();
    const framebuffer = ctx.device.getFramebuffer()?.getHash() ?? '';
    const sceneColor = ctx.sceneColorTexture?.uid ?? 0;
    const linearDepth = ctx.linearDepthTexture?.uid ?? 0;
    if (
      !inputs.hash ||
      inputs.reverseWinding !== reverseWinding ||
      inputs.bindGroup !== bindGroup ||
      inputs.framebuffer !== framebuffer ||
      inputs.sceneColor !== sceneColor ||
      inputs.linearDepth !== linearDepth ||
      inputs.renderPassHash !== ctx.renderPassHash
    ) {
      inputs.reverseWinding = reverseWinding;
      inputs.bindGroup = bindGroup;
      inputs.framebuffer = framebuffer;
      inputs.sceneColor = sceneColor;
      inputs.linearDepth = linearDepth;
      inputs.renderPassHash = ctx.renderPassHash;
      inputs.hash = `${reverseWinding ? '1' : '0'}-${bindGroup}-${framebuffer}-${sceneColor}-${linearDepth}-${
        ctx.renderPassHash
      }`;
    }
    return inputs.hash;
  }
  /** @internal */
  protected drawItemList(itemList: RenderItemListInfo, ctx: DrawContext, reverseWinding: boolean) {
    ctx.instanceData = null;
    const hash = this.getDrawHash(ctx, reverseWinding);
    if (itemList) {
      if (itemList.itemList.length > 0) {
        ctx.materialFlags &= ~(
          MaterialVaryingFlags.SKIN_ANIMATION |
          MaterialVaryingFlags.INSTANCING |
          MaterialVaryingFlags.MORPH_ANIMATION
        );
        applyItemListMaterials(itemList, itemList.itemList, ctx);
        this.internalDrawItemList(
          ctx,
          itemList.itemList,
          itemList.renderQueue,
          itemList.renderBundle ?? null,
          reverseWinding,
          hash
        );
      }
      if (itemList.skinItemList.length > 0) {
        ctx.materialFlags |= MaterialVaryingFlags.SKIN_ANIMATION;
        ctx.materialFlags &= ~(MaterialVaryingFlags.MORPH_ANIMATION | MaterialVaryingFlags.INSTANCING);
        applyItemListMaterials(itemList, itemList.skinItemList, ctx);
        this.internalDrawItemList(
          ctx,
          itemList.skinItemList,
          itemList.renderQueue,
          itemList.skinRenderBundle ?? null,
          reverseWinding,
          hash
        );
      }
      if (itemList.morphItemList.length > 0) {
        ctx.materialFlags |= MaterialVaryingFlags.MORPH_ANIMATION;
        ctx.materialFlags &= ~(MaterialVaryingFlags.SKIN_ANIMATION | MaterialVaryingFlags.INSTANCING);
        applyItemListMaterials(itemList, itemList.morphItemList, ctx);
        this.internalDrawItemList(
          ctx,
          itemList.morphItemList,
          itemList.renderQueue,
          itemList.morphRenderBundle ?? null,
          reverseWinding,
          hash
        );
      }
      if (itemList.skinAndMorphItemList.length > 0) {
        ctx.materialFlags |= MaterialVaryingFlags.SKIN_ANIMATION | MaterialVaryingFlags.MORPH_ANIMATION;
        ctx.materialFlags &= ~MaterialVaryingFlags.INSTANCING;
        applyItemListMaterials(itemList, itemList.skinAndMorphItemList, ctx);
        this.internalDrawItemList(
          ctx,
          itemList.skinAndMorphItemList,
          itemList.renderQueue,
          itemList.skinAndMorphRenderBundle ?? null,
          reverseWinding,
          hash
        );
      }
      if (itemList.instanceItemList.length > 0) {
        ctx.materialFlags |= MaterialVaryingFlags.INSTANCING;
        ctx.materialFlags &= ~(MaterialVaryingFlags.SKIN_ANIMATION | MaterialVaryingFlags.MORPH_ANIMATION);
        applyItemListMaterials(itemList, itemList.instanceItemList, ctx);
        this.internalDrawItemList(
          ctx,
          itemList.instanceItemList,
          itemList.renderQueue,
          itemList.instanceRenderBundle ?? null,
          reverseWinding,
          hash
        );
      }
      if (itemList.skinInstanceItemList.length > 0) {
        ctx.materialFlags |= MaterialVaryingFlags.SKIN_ANIMATION | MaterialVaryingFlags.INSTANCING;
        ctx.materialFlags &= ~MaterialVaryingFlags.MORPH_ANIMATION;
        applyItemListMaterials(itemList, itemList.skinInstanceItemList, ctx);
        this.internalDrawItemList(
          ctx,
          itemList.skinInstanceItemList,
          itemList.renderQueue,
          itemList.skinInstanceRenderBundle ?? null,
          reverseWinding,
          hash
        );
      }
    }
  }
  /**
   * Disposes the render pass
   */
  protected onDispose() {
    super.onDispose();
    this._globalBindGroups = {};
  }
  /** @internal */
  private clearFramebuffer() {
    const clearColor = (this._clearColors ?? this._clearColor) as FrameBufferClearColors;
    if (clearColor || this._clearDepth != null || this._clearStencil != null) {
      getDevice().clearFrameBuffer(clearColor, this._clearDepth, this._clearStencil);
    }
  }
}
