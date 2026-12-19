import type { AABB, Nullable } from '@zephyr3d/base';
import { ClipState } from '@zephyr3d/base';
import { OctreeNode } from '../scene/octree';
import { RENDER_PASS_TYPE_OBJECT_COLOR, RENDER_PASS_TYPE_SHADOWMAP } from '../values';
import type { GraphNode } from '../scene/graph_node';
import type { RenderQueue } from './render_queue';
import type { RenderPass, Drawable } from '.';
import type { Mesh } from '../scene/mesh';
import type { ClipmapTerrain } from '../scene/terrain-cm';
import type { PunctualLight } from '../scene/light';
import type { Visitor } from '../scene/visitor';
import type { Camera } from '../camera/camera';
import type { SceneNode } from '../scene/scene_node';
import type { BatchGroup } from '../scene/batchgroup';
import type { MSDFText, MSDFTextSprite, ParticleEmitter, ParticleSystem, Sprite } from '../scene';
import type { Water } from '../scene/water';
import type { HairNode } from '../scene/hair';
import { getDevice } from '../app/api';
import { warnUnsupported } from '../utility/unsupported';

/**
 * Told of what a cull draws: each drawable pushed, with its node, and each batch group taken
 * whole, with no drawable.
 * @public
 */
export type CullDrawnCallback = (node: SceneNode, drawable: Nullable<Drawable>) => void;

/**
 * Picks the shadow casters a shadow map pass draws: true to draw the node.
 * @public
 */
export type ShadowCasterFilter = (node: SceneNode) => boolean;

/**
 * Node visitor for culling
 * @public
 */
export class CullVisitor implements Visitor<SceneNode | OctreeNode> {
  /** @internal */
  private _camera: Camera;
  /** @internal */
  private _skipClipTest: boolean;
  private _distanceCulling: boolean;
  /** @internal */
  private _renderQueue: RenderQueue;
  /** @internal */
  private readonly _renderPass: RenderPass;
  /** @internal */
  private readonly _isGPUPicking: boolean;
  /** @internal */
  protected readonly _isShadowMapping: boolean;
  /** @internal */
  private _lodCamera: Camera;
  /** @internal */
  private _onDrawn: Nullable<CullDrawnCallback>;
  /** @internal */
  private _casterFilter: Nullable<ShadowCasterFilter>;
  /**
   * Creates an instance of CullVisitor
   * @param renderPass - Render pass for the culling task
   * @param camera - Camera that will be used for culling
   * @param rendeQueue - RenderQueue
   * @param lodCamera - Camera whose view selects the levels of detail, the culling camera by default
   */
  constructor(renderPass: RenderPass, camera: Camera, renderQueue: RenderQueue, lodCamera?: Camera) {
    this._camera = camera;
    this._lodCamera = lodCamera ?? camera;
    this._renderQueue = renderQueue;
    this._skipClipTest = false;
    this._distanceCulling = true;
    this._renderPass = renderPass;
    this._isGPUPicking = this._renderPass.type === RENDER_PASS_TYPE_OBJECT_COLOR;
    this._isShadowMapping = this._renderPass.type === RENDER_PASS_TYPE_SHADOWMAP;
    this._onDrawn = null;
    this._casterFilter = null;
  }
  /** Told of everything the cull draws, see {@link RenderPass.cullScene}. @internal */
  get onDrawn() {
    return this._onDrawn;
  }
  set onDrawn(callback: Nullable<CullDrawnCallback>) {
    this._onDrawn = callback;
  }
  /** Picks the casters a shadow map pass draws among those that cast shadows; null for all. @internal */
  get casterFilter() {
    return this._casterFilter;
  }
  set casterFilter(filter: Nullable<ShadowCasterFilter>) {
    this._casterFilter = filter;
  }
  /** @internal */
  protected castsShadowHere(node: SceneNode) {
    return !this._casterFilter || this._casterFilter(node);
  }
  /** The camera that will be used for culling */
  get camera() {
    return this._camera;
  }
  set camera(camera: Camera) {
    this._camera = camera || null;
  }
  /**
   * The camera whose view selects the levels of detail: the view being rendered, which for shadow
   * maps is not the culling camera
   */
  get lodCamera() {
    return this._lodCamera;
  }
  set lodCamera(camera: Camera) {
    this._lodCamera = camera;
  }
  /**
   * Whether meshes out of their {@link Mesh.drawDistance} are culled. Default true; off while the
   * cached queues of batch groups are built, which serve every view.
   */
  get distanceCulling() {
    return this._distanceCulling;
  }
  set distanceCulling(val: boolean) {
    this._distanceCulling = val;
  }
  /** true if cull with frustum culling, otherwise false. default is true */
  get frustumCulling() {
    return !this._skipClipTest;
  }
  set frustumCulling(val) {
    this._skipClipTest = !val;
  }
  /** Render pass for the culling task */
  get renderPass() {
    return this._renderPass;
  }
  /** The result of culling */
  get renderQueue() {
    return this._renderQueue;
  }
  set renderQueue(renderQueue: RenderQueue) {
    this._renderQueue = renderQueue;
  }
  /** Frustum for culling */
  get frustum() {
    return this._camera?.frustum || null;
  }
  /** @internal */
  push(camera: Camera, drawable: Drawable, lod = 0) {
    this.renderQueue.push(camera, drawable, lod);
    this._onDrawn?.(drawable.getNode(), drawable);
  }
  /** @internal */
  pushRenderQueue(renderQueue: RenderQueue, sortDistance = 0) {
    this.renderQueue.pushRenderQueue(renderQueue, sortDistance);
  }
  /**
   * Visits a node
   * @param target - The node to be visit
   */
  visit(target: SceneNode | OctreeNode) {
    if (target instanceof OctreeNode) {
      return this.visitOctreeNode(target);
    } else if (target.isMesh()) {
      return this.visitMesh(target);
    } else if (target.isSprite()) {
      return this.visitSprite(target);
    } else if (target.isWater()) {
      return this.visitWater(target);
    } else if (target.isHair()) {
      return this.visitHair(target);
    } else if (target.isParticleSystem()) {
      return this.visitParticleSystem(target);
    } else if (target.isParticleEmitter()) {
      return this.visitParticleEmitter(target);
    } else if (target.isClipmapTerrain()) {
      return this.visitClipmapTerrain(target);
    } else if (target.isPunctualLight()) {
      return this.visitPunctualLight(target);
    } else if (target.isBatchGroup()) {
      return this.visitBatchGroup(target);
    } else if (target.isMSDFTextSprite()) {
      return this.visitMSDFTextSprite(target);
    } else if (target.isMSDFText()) {
      return this.visitMSDFText(target);
    } else {
      return false;
    }
  }
  /** @internal */
  visitPunctualLight(node: PunctualLight) {
    if (!node.hidden) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        this.renderQueue.pushLight(node);
        return true;
      }
    }
    return false;
  }
  /** @internal */
  visitClipmapTerrain(node: ClipmapTerrain) {
    if (
      !node.hidden &&
      (!this._isShadowMapping || (node.castShadow && this.castsShadowHere(node))) &&
      (node.gpuPickable || !this._isGPUPicking)
    ) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        this.push(this._camera, node);
        return true;
      }
    }
    return false;
  }
  /** @internal */
  visitBatchGroup(node: BatchGroup) {
    if (!node.hidden && (!this._isShadowMapping || this.castsShadowHere(node))) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        // Its cached meshes are pushed once, when the cached queue is built, not every frame
        this._onDrawn?.(node, null);
        node.cull(this);
        return true;
      }
    }
    return false;
  }
  /** @internal */
  visitParticleSystem(node: ParticleSystem) {
    if (!node.hidden && !this._isShadowMapping && (node.gpuPickable || !this._isGPUPicking)) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        this.push(this._camera, node);
        return true;
      }
    }
    return false;
  }
  /** @internal */
  visitParticleEmitter(node: ParticleEmitter) {
    // Never in shadow maps, like the particle system
    if (!node.hidden && !this._isShadowMapping && (node.gpuPickable || !this._isGPUPicking)) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        this.push(this._camera, node);
        return true;
      }
    }
    return false;
  }
  visitSprite(node: Sprite) {
    if (!node.hidden && !this._isShadowMapping && (node.gpuPickable || !this._isGPUPicking)) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        this.push(this._camera, node);
        return true;
      }
    }
    return false;
  }
  visitMSDFText(node: MSDFText) {
    if (
      !node.hidden &&
      (!this._isShadowMapping || (node.castShadow && this.castsShadowHere(node))) &&
      (node.gpuPickable || !this._isGPUPicking)
    ) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        for (const batch of node.batches) {
          this.push(this._camera, batch);
        }
        return true;
      }
    }
    return false;
  }
  visitMSDFTextSprite(node: MSDFTextSprite) {
    if (!node.hidden && !this._isShadowMapping && (node.gpuPickable || !this._isGPUPicking)) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        for (const batch of node.batches) {
          this.push(this._camera, batch);
        }
        return true;
      }
    }
    return false;
  }
  /** @internal */
  visitMesh(node: Mesh) {
    if (
      !node.hidden &&
      (!this._isShadowMapping || (node.castShadow && this.castsShadowHere(node))) &&
      (node.gpuPickable || !this._isGPUPicking) &&
      (!this._distanceCulling || node.isWithinDrawDistance(this._lodCamera))
    ) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        this.push(this._camera, node, node.selectLod(this._lodCamera));
        return true;
      }
    }
    return false;
  }
  /**
   * Visits a hair node.
   *
   * @remarks
   * Treated like a mesh rather than like water: hair casts shadows, and the
   * strand material has a transparent shadow caster path built for exactly that.
   * @internal
   */
  visitHair(node: HairNode) {
    if (getDevice().type !== 'webgpu') {
      // Kept out of the queue entirely: the strand shader reads storage buffers
      // from the vertex stage, so every pass that drew it would fail to build its
      // program and log an error that does not say why.
      warnUnsupported('Hair strands (Hair node)', 'WebGPU', 'hair is not drawn');
      return false;
    }
    if (
      !node.hidden &&
      (!this._isShadowMapping || (node.castShadow && this.castsShadowHere(node))) &&
      (node.gpuPickable || !this._isGPUPicking)
    ) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        this.push(this._camera, node);
        return true;
      }
    }
    return false;
  }
  /** @internal */
  visitWater(node: Water) {
    if (
      !node.hidden &&
      node.hasSurface &&
      !this._isShadowMapping &&
      (node.gpuPickable || !this._isGPUPicking)
    ) {
      const clipState = this.getClipStateWithNode(node);
      if (clipState !== ClipState.NOT_CLIPPED) {
        this.push(this._camera, node);
        this.renderQueue.pushWater(node);
        return true;
      }
    }
    return false;
  }
  /** @internal */
  visitOctreeNode(node: OctreeNode) {
    const clipState =
      node.getLevel() > 0 ? this.getClipStateWithAABB(node.getBoxLoosed()) : ClipState.CLIPPED;
    if (clipState !== ClipState.NOT_CLIPPED) {
      const saveSkipFlag = this._skipClipTest;
      this._skipClipTest = this._skipClipTest || clipState === ClipState.A_INSIDE_B;
      const nodes = node.getNodes();
      for (let i = 0; i < nodes.length; i++) {
        this.visit(nodes[i]);
      }
      this._skipClipTest = saveSkipFlag;
      return true;
    }
    return false;
  }
  /** @internal */
  protected getClipStateWithNode(node: GraphNode) {
    let clipState: ClipState;
    if (this._skipClipTest) {
      clipState = ClipState.A_INSIDE_B;
    } else if (!node.clipTestEnabled) {
      clipState = ClipState.CLIPPED;
    } else {
      const bv = node.getWorldBoundingVolume();
      clipState = bv ? this.getClipStateWithAABB(bv.toAABB()) : ClipState.CLIPPED;
    }
    return clipState;
  }
  /** @internal */
  protected getClipStateWithAABB(aabb: AABB) {
    return this.camera.clipMask
      ? aabb.getClipStateWithFrustumMask(this.frustum, this.camera.clipMask)
      : aabb.getClipStateWithFrustum(this.frustum);
  }
}

/**
 * Finds the nodes a cull would keep within a camera's frustum, in one walk of the scene, for culls
 * by several views inside that frustum to visit instead of walking the scene each (see
 * RenderPass.collectCullNodes). Takes a node as the cull would, but pushes nothing and leaves batch
 * groups unculled, which keep a queue for each pass they are culled in.
 * @internal
 */
export class CullCandidateCollector extends CullVisitor {
  private readonly _nodes: SceneNode[];
  private readonly _seen: Set<SceneNode>;
  private _taken: boolean;
  constructor(renderPass: RenderPass, camera: Camera, renderQueue: RenderQueue, lodCamera?: Camera) {
    super(renderPass, camera, renderQueue, lodCamera);
    this._nodes = [];
    this._seen = new Set();
    this._taken = false;
  }
  /** The nodes taken, in the order the walk met them */
  get nodes(): SceneNode[] {
    return this._nodes;
  }
  visit(target: SceneNode | OctreeNode) {
    if (target instanceof OctreeNode) {
      return this.visitOctreeNode(target);
    }
    this._taken = false;
    const result = super.visit(target);
    if (this._taken && !this._seen.has(target)) {
      this._seen.add(target);
      this._nodes.push(target);
    }
    return result;
  }
  /** @internal */
  push(_camera: Camera, _drawable: Drawable, _lod = 0) {
    this._taken = true;
  }
  /** @internal */
  pushRenderQueue(_renderQueue: RenderQueue, _sortDistance = 0) {
    this._taken = true;
  }
  /** @internal */
  visitPunctualLight(node: PunctualLight) {
    if (!node.hidden && this.getClipStateWithNode(node) !== ClipState.NOT_CLIPPED) {
      this._taken = true;
      return true;
    }
    return false;
  }
  /** @internal */
  visitBatchGroup(node: BatchGroup) {
    if (
      !node.hidden &&
      (!this._isShadowMapping || this.castsShadowHere(node)) &&
      this.getClipStateWithNode(node) !== ClipState.NOT_CLIPPED
    ) {
      this._taken = true;
      return true;
    }
    return false;
  }
}
