import { GraphNode } from './graph_node';
import type { Camera } from '../camera';
import type { CullVisitor, RenderPass } from '../render';
import { RenderQueue, InstanceBindGroupAllocator } from '../render';
import { InstanceCuller } from '../render/instance_culling';
import type { Scene } from './scene';
import type { Mesh } from './mesh';
import type { SceneNode } from './scene_node';
import { BoundingBox, type BoundingVolume } from '../utility/bounding_volume';
import { Matrix4x4, Vector3 } from '@zephyr3d/base';
import type { Nullable } from '@zephyr3d/base';

const tmpMatrix = new Matrix4x4();
const tmpEye = new Vector3();
/**
 * Relative margin a view must be out of reach of a group by for the group to be left out: instance
 * distances are measured in single precision on the GPU
 */
const REACH_MARGIN = 1e-4;

/** Where the cached meshes of a group can be drawn from, see BatchGroup.outOfReach */
interface BatchGroupReach {
  /** Bounds of the world origins of the meshes, which their draw distances are measured to */
  min: Vector3;
  max: Vector3;
  /** Nearest and farthest draw distances of the meshes */
  near: number;
  far: number;
}

/** Child meshes of a batch group split by how they are drawn, collected at tag */
interface BatchGroupMeshSplit {
  tag: number;
  /** Meshes the cached queues hold, recorded into render bundles */
  cached: Mesh[];
  /**
   * Meshes whose level of detail the CPU selects from the view, culled like any mesh every frame
   * instead: a cached queue holding them would be rebuilt, with all its render bundles recorded
   * again, whenever one switched level, which happens every few frames while the view moves
   */
  dynamic: Mesh[];
  /** Where the cached meshes are drawn from, null at every distance; taken when first needed */
  reach?: Nullable<BatchGroupReach>;
  /** Whether reach is up to date with where the meshes are */
  reachValid: boolean;
}

/**
 * Batch group node
 * @public
 */
export class BatchGroup extends GraphNode {
  private readonly _renderQueueMap: Map<
    RenderPass,
    {
      queue: RenderQueue;
      tag: number;
      /** Whether the queue was built for a camera coloring levels of detail */
      lodColoration: boolean;
    }
  >;
  private readonly _bindGroupAllocator: InstanceBindGroupAllocator;
  private _changeTag: number;
  /**
   * Child meshes split by how they are drawn, keyed by whether GPU instance culling selects the
   * levels of detail of the queue, see getMeshSplit
   */
  private readonly _meshSplits: Map<boolean, BatchGroupMeshSplit>;
  private _staticBV: boolean;
  private _gpuInstanceCulling: boolean;
  /**
   * Creates an instance of mesh node
   * @param scene - The scene to which the mesh node belongs
   */
  constructor(scene: Scene) {
    super(scene);
    this._renderQueueMap = new Map();
    this._changeTag = 0;
    this._meshSplits = new Map();
    this._bindGroupAllocator = new InstanceBindGroupAllocator();
    this._staticBV = false;
    this._gpuInstanceCulling = true;
    const bvCallback = (node: SceneNode) => {
      if (!this._staticBV) {
        this.invalidateBoundingVolume();
      }
      for (const split of this._meshSplits.values()) {
        split.reachValid = false;
      }
      // Bounds of the child mesh, transformed or animated
      if (node?.isMesh()) {
        for (const { queue } of this._renderQueueMap.values()) {
          queue.markInstanceBoundsDirty(node);
        }
      }
    };
    const primitiveCallback = () => {
      if (!this._staticBV) {
        this.invalidateBoundingVolume();
      }
      this.invalidate();
    };
    const materialCallback = () => {
      this.invalidate();
    };
    // A forced level decides whether the view selects the mesh's level, so the meshes are split
    // again; cached queues hold forced levels as they were built with, so they are rebuilt too.
    // Levels selected by GPU culling read the level limits of the mesh with its bounds
    const lodCallback = (mesh: Mesh) => {
      for (const { queue } of this._renderQueueMap.values()) {
        queue.markInstanceBoundsDirty(mesh);
      }
      this.invalidate();
    };
    this.on('visiblechanged', (node) => {
      // The group itself shown or hidden: a hidden group is not culled at all, and shown again its
      // cached queues still hold what it draws. Rebuilding them would record every render bundle
      // again, which a foliage system swapping chunks in and out as the view moves does all the time
      if (node === this) {
        return;
      }
      node.iterate((child) => {
        if (child.isMesh()) {
          this.invalidate();
          return true;
        }
        return false;
      });
    });
    this.on('nodeattached', (node) => {
      node.iterate((child) => {
        if (child.isMesh()) {
          child.placeToOctree = false;
          if (!this._staticBV) {
            this.invalidateBoundingVolume();
          }
          child.on('bvchanged', bvCallback);
          child.on('primitive_changed', primitiveCallback);
          child.on('material_changed', materialCallback);
          child.on('lod_changed', lodCallback);
          this.invalidate();
        }
      });
    });
    this.on('noderemoved', (node) => {
      node.iterate((child) => {
        if (child.isMesh()) {
          child.placeToOctree = true;
          if (!this._staticBV) {
            this.invalidateBoundingVolume();
          }
          child.off('bvchanged', bvCallback);
          child.off('primitive_changed', primitiveCallback);
          child.off('material_changed', materialCallback);
          child.off('lod_changed', lodCallback);
          this.invalidate();
        }
      });
    });
  }
  /**
   * Whether the instances of the child meshes are frustum culled on the GPU, for each view the
   * group is drawn in (WebGPU only). Default true.
   *
   * @remarks
   * The group draws its child meshes as batches recorded once, which the CPU only culls as a whole.
   * With this on, each view also drops the meshes it does not see from the batches before drawing
   * them, which cuts the vertex work of large groups seen in part, shadow cascades included.
   */
  get gpuInstanceCulling() {
    return this._gpuInstanceCulling;
  }
  set gpuInstanceCulling(val: boolean) {
    if (val !== this._gpuInstanceCulling) {
      this._gpuInstanceCulling = val;
      for (const { queue } of this._renderQueueMap.values()) {
        queue.dispose();
      }
      this._renderQueueMap.clear();
    }
  }
  /** Gets the batch group name. */
  getName() {
    return this._name;
  }
  /**
   * {@inheritDoc SceneNode.isBatchGroup}
   */
  isBatchGroup(): this is BatchGroup {
    return true;
  }
  /**
   * Force the batch state to be rebuilt
   */
  invalidate() {
    this._changeTag++;
    // What the group draws changed, so may the shadow it casts
    this._scene?.notifyShadowCasterChanged(this);
  }
  /** Bumped whenever the group's contents change, see {@link BatchGroup.invalidate}. @internal */
  get changeTag() {
    return this._changeTag;
  }
  /** @internal */
  protected _onDetached() {
    super._onDetached();
    // Usually the node will be garbage collected after it is detached,
    // We should reset the render queue to release the render bundles.
    this._renderQueueMap.forEach((val) => {
      val.queue.reset();
    });
    this.invalidate();
  }
  /** @internal */
  protected _onAttached() {
    // Reset the render queue when attached to a new scene.
    this.invalidate();
  }
  /** Release cached queues and their private instance bind groups. */
  protected onDispose() {
    for (const { queue } of this._renderQueueMap.values()) {
      queue.dispose();
    }
    this._renderQueueMap.clear();
    this._bindGroupAllocator.dispose();
    super.onDispose();
  }
  /** @internal */
  computeBoundingVolume() {
    const bv = new BoundingBox();
    const invWorldMatrix = Matrix4x4.invertAffine(this.worldMatrix);
    bv.beginExtend();
    this.iterate((node) => {
      if (node.isMesh()) {
        Matrix4x4.multiplyAffine(invWorldMatrix, node.worldMatrix, tmpMatrix);
        const wb = node.getBoundingVolume()!.transform(tmpMatrix).toAABB();
        bv.extend(wb.minPoint);
        bv.extend(wb.maxPoint);
      }
    });
    return bv.isValid() ? bv : null;
  }
  /** @internal */
  setBoundingVolume(bv: BoundingVolume) {
    this._staticBV = !!bv;
    super.setBoundingVolume(bv);
  }
  /** @internal */
  cull(cullVisitor: CullVisitor) {
    let queueInfo = this._renderQueueMap.get(cullVisitor.renderPass);
    if (!queueInfo) {
      queueInfo = {
        queue: new RenderQueue(cullVisitor.renderPass, this._bindGroupAllocator, this._gpuInstanceCulling),
        tag: -1,
        lodColoration: false
      };
      this._renderQueueMap.set(cullVisitor.renderPass, queueInfo);
    }
    // The cached queue holds its meshes at the levels of detail they were built with, none of
    // which the view selects, so moving the view does not rebuild it
    const lodColoration = !!cullVisitor.camera?.lodColoration;
    const split = this.getMeshSplit(queueInfo.queue.culledOnGpu && !lodColoration);
    if (queueInfo.tag !== this._changeTag || queueInfo.lodColoration !== lodColoration) {
      queueInfo.tag = this._changeTag;
      queueInfo.lodColoration = lodColoration;
      queueInfo.queue.reset();
      const frustumCulling = cullVisitor.frustumCulling;
      const distanceCulling = cullVisitor.distanceCulling;
      const casterFilter = cullVisitor.casterFilter;
      const renderQueue = cullVisitor.renderQueue;
      // Kept for every view: draw distances are applied by GPU culling, see Mesh.drawDistance
      cullVisitor.frustumCulling = false;
      cullVisitor.distanceCulling = false;
      // Kept for every draw of the pass too, whichever casters it picks: the group was picked as a
      // whole, and a queue built while a pass drew only some casters would lack the others for good
      cullVisitor.casterFilter = null;
      cullVisitor.renderQueue = queueInfo.queue;
      for (const mesh of split.cached) {
        cullVisitor.visit(mesh);
      }
      queueInfo.queue.end(cullVisitor.camera, true, cullVisitor.lodCamera);
      cullVisitor.frustumCulling = frustumCulling;
      cullVisitor.distanceCulling = distanceCulling;
      cullVisitor.casterFilter = casterFilter;
      cullVisitor.renderQueue = renderQueue;
    } else if (cullVisitor.camera?.needsObjectColors()) {
      // The queue is kept across frames and was built in one that did not pick, so its drawables
      // have neither their object colors nor a place in the picking lookup
      queueInfo.queue.registerObjectColors();
    }
    // Left out of a view that GPU culling would draw none of it in: every instance out of its draw
    // distance, as with the meshes of a far chunk of foliage, its impostors drawn instead. The
    // draws of its batches would be issued all the same, with no instances
    const outOfReach =
      queueInfo.queue.culledWhole &&
      cullVisitor.distanceCulling &&
      this.outOfReach(split, cullVisitor.lodCamera);
    if (!outOfReach) {
      // Drawn nearest first among the queues pushed to the view, measured to the center of the
      // group's bounds
      const bounds = this.getWorldBoundingVolume()?.toAABB();
      const eye = cullVisitor.camera?.getWorldPosition(tmpEye);
      cullVisitor.pushRenderQueue(queueInfo.queue, bounds && eye ? Vector3.distance(bounds.center, eye) : 0);
    }
    // Culled, and their levels selected, in the view's queue as if they were not in the group
    for (const mesh of split.dynamic) {
      cullVisitor.visit(mesh);
    }
  }
  /**
   * Splits the child meshes into those the cached queues hold and the dynamic ones, whose level of
   * detail the CPU selects from the view: a primitive with levels, no forced level, and GPU culling
   * not selecting the level. Batchable meshes are dynamic too when the CPU selects their level
   * (WebGL, no indirect first instance, or level coloration).
   *
   * @remarks
   * Taken again whenever the group changes. Forcing or freeing the level of a mesh does so through
   * lod_changed; assigning Primitive.lods to a primitive already in the group does not, and it is
   * only picked up with the next change.
   *
   * @param gpuLod - Whether GPU instance culling selects the levels of the queue's batches
   */
  private getMeshSplit(gpuLod: boolean) {
    let split = this._meshSplits.get(gpuLod);
    if (!split || split.tag !== this._changeTag) {
      split = { tag: this._changeTag, cached: [], dynamic: [], reachValid: false };
      this._meshSplits.set(gpuLod, split);
      this.iterate((node) => {
        if (node.isMesh()) {
          const viewLod =
            (node.primitive?.lodCount ?? 1) > 1 &&
            node.forcedLod < 0 &&
            !(gpuLod && node.isBatchable() && InstanceCuller.selectsLod(node));
          (viewLod ? split!.dynamic : split!.cached).push(node);
        }
        return false;
      });
    }
    return split;
  }
  /**
   * Whether the draw distances of the cached meshes keep every one of their instances from being
   * drawn in a view: GPU culling measures them from the view's level of detail camera to the
   * instance's origin, see Mesh.drawDistance. Taken conservatively, from the bounds of the origins.
   *
   * @param split - The meshes, as split for the queue
   * @param camera - The level of detail camera of the view
   */
  private outOfReach(split: BatchGroupMeshSplit, camera: Camera) {
    if (!split.reachValid) {
      split.reach = BatchGroup.getReach(split.cached, split.reach ?? null);
      split.reachValid = true;
    }
    const reach = split.reach;
    if (!reach) {
      return false;
    }
    const eye = camera.getWorldPosition(tmpEye);
    const { min, max } = reach;
    // Beyond the farthest draw distance from the nearest origin
    if (reach.far !== Infinity) {
      const dx = Math.max(min.x - eye.x, 0, eye.x - max.x);
      const dy = Math.max(min.y - eye.y, 0, eye.y - max.y);
      const dz = Math.max(min.z - eye.z, 0, eye.z - max.z);
      const far = reach.far * (1 + REACH_MARGIN);
      if (dx * dx + dy * dy + dz * dz > far * far) {
        return true;
      }
    }
    // Within the nearest draw distance of the farthest origin
    if (reach.near > 0) {
      const dx = Math.max(eye.x - min.x, max.x - eye.x);
      const dy = Math.max(eye.y - min.y, max.y - eye.y);
      const dz = Math.max(eye.z - min.z, max.z - eye.z);
      const near = reach.near / (1 + REACH_MARGIN);
      if (dx * dx + dy * dy + dz * dz < near * near) {
        return true;
      }
    }
    return false;
  }
  /**
   * Where meshes can be drawn from: null if some are drawn at every distance, as those without
   * bounds are by GPU culling (see InstanceCuller.writeBounds)
   *
   * @param meshes - The meshes
   * @param reach - Reused for the result, if any
   */
  private static getReach(meshes: Mesh[], reach: Nullable<BatchGroupReach>): Nullable<BatchGroupReach> {
    let near = Infinity;
    let far = 0;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const mesh of meshes) {
      if (!mesh.clipTestEnabled || !mesh.getBoundingVolume()) {
        return null;
      }
      const [n, f] = mesh.drawDistance;
      near = Math.min(near, n);
      far = Math.max(far, f);
      if (near <= 0 && far === Infinity) {
        return null;
      }
      const m = mesh.worldMatrix;
      minX = Math.min(minX, m.m03);
      minY = Math.min(minY, m.m13);
      minZ = Math.min(minZ, m.m23);
      maxX = Math.max(maxX, m.m03);
      maxY = Math.max(maxY, m.m13);
      maxZ = Math.max(maxZ, m.m23);
    }
    if (meshes.length === 0) {
      return null;
    }
    reach ??= { min: new Vector3(), max: new Vector3(), near: 0, far: 0 };
    reach.min.setXYZ(minX, minY, minZ);
    reach.max.setXYZ(maxX, maxY, maxZ);
    reach.near = near;
    reach.far = far;
    return reach;
  }
}
