import { DEBUG_VIEWS, DRef } from '@zephyr3d/base';
import type { Nullable } from '@zephyr3d/base';
import type { BindGroup, GPUDataBuffer, GPUProgram } from '@zephyr3d/device';
import { Vector3, Vector4 } from '@zephyr3d/base';
import type { Camera } from '../camera/camera';
import type { Mesh } from '../scene/mesh';
import { getDevice } from '../app/api';
import { ShaderHelper } from '../material/shader/helper';
import type { Drawable } from './drawable';
import type { Primitive } from './primitive';
import type { CachedBindGroup, RenderQueue, RenderQueueItem } from './render_queue';
import {
  ARGS_U32,
  BATCH_VEC4S,
  BOUNDS_BYTES,
  BOUNDS_VEC4S,
  INSTANCE_DATA_BYTES,
  INSTANCE_DATA_VEC4S,
  MAX_BOUNDS_SLOTS,
  MAX_LODS,
  MIN_INSTANCE_VEC4S,
  WINDOW_ARGS,
  WINDOW_BATCHES
} from './instance_culling_pool';
import type { CullBatchRun, CullPage, CullWindow } from './instance_culling_pool';

const tmpViewPos = new Vector3();
const tmpViewAxis = new Vector4();

/** Threads of one workgroup, culling the instances of one batch */
const WORKGROUP_SIZE = 64;
/** Most instances one batch can hold */
const MAX_BATCH_INSTANCES = MAX_BOUNDS_SLOTS;
/** Keys a batch sorts, the power of two holding its instances */
const SORT_LOG2 = Math.ceil(Math.log2(MAX_BATCH_INSTANCES));
const SORT_SIZE = 1 << SORT_LOG2;
/** Sort keys each thread looks after */
const SORT_SLOTS = SORT_SIZE / WORKGROUP_SIZE;
/** Key of an instance culled away, sorted after every visible one */
const SORT_CULLED = 0xffffffff;
/** Bits of a sort key below the level of detail, holding the depth */
const SORT_LEVEL_SHIFT = 28;
/** Largest depth part of a sort key */
const SORT_DEPTH_MAX = (1 << SORT_LEVEL_SHIFT) - 1;
/**
 * vec4s of the view instances are culled for: the 6 planes of the cull camera, the level of detail
 * view (position, 1 if perspective), its parameters (screen multiple, distance scale, 0, 0) and the
 * plane through the cull camera facing where it looks, the depths visible instances are sorted by
 */
const VIEW_VEC4S = 9;
const VIEW_LOD = 6;
const VIEW_LOD_PARAMS = 7;
const VIEW_SORT = 8;
/**
 * Worklist buffers kept, used in turn by the dispatches of a frame: a frame dispatching the same
 * worklists as the last one in the same order uploads none
 */
const MAX_DISPATCH_SLOTS = 64;

/**
 * Draw arguments of a batch whose instances are culled on the GPU.
 *
 * @public
 */
export interface InstanceCullingDraw {
  /** Group 3 bind group holding the instances left after culling, laid out as the source */
  bindGroup: BindGroup;
  /** Indirect draw arguments, the instance count written by culling */
  argsBuffer: GPUDataBuffer;
  /** Byte offset of the arguments of the first level */
  argsOffset: number;
  /**
   * Levels of detail the instances are spread over by culling, each drawn from its own arguments
   * following the first, 20 bytes apart; 1 when the level was chosen on the CPU
   */
  lodCount: number;
  /** Primitive the arguments draw */
  primitive: Primitive;
  /**
   * Whether the visible instances are sorted far to near, those of transparent draws, whose levels
   * are then drawn coarsest first; otherwise near to far, finest level first
   */
  backToFront: boolean;
  /**
   * Byte offset of the arguments of the first level for the edges of the primitive in a wireframe
   * view, laid out as the solid ones: culling writes them with twice the index count and first
   * index, see Primitive.drawIndirect. -1 without debug views.
   */
  edgeArgsOffset: number;
}

/** Culling resources of a block of instance data, which the queue's batches draw from */
interface CullGroup {
  source: CachedBindGroup;
  /** Page the block lives in, its instances culled into the same block of the page's output */
  page: CullPage;
  slot: number;
  /** The block of the page's output, bound as the instance data uniform buffer when drawing */
  outputBindGroup: DRef<BindGroup>;
  /**
   * Local bounds of the instances by slot: (center, always visible), (half extent, level of
   * detail limit: the finest level allowed, or -(level + 1) for a forced level)
   */
  boundsData: Float32Array<ArrayBuffer>;
  boundsDirty: boolean;
}

/** Worklist of one dispatch of a frame, see InstanceCuller.cull */
interface CullDispatch {
  /** Batch slots of a window culled by the dispatch, one per workgroup */
  worklist: DRef<GPUDataBuffer>;
  /** What the worklist buffer holds */
  uploaded: Uint32Array<ArrayBuffer>;
  uploadedLength: number;
  window: Nullable<CullWindow>;
  view: Nullable<GPUDataBuffer>;
  bindGroup: DRef<BindGroup>;
}

/**
 * Frustum culling of the instances of batched draws on the GPU, for render queues whose batches
 * are recorded once and replayed (BatchGroup).
 *
 * @remarks
 * Such a queue serves every view it is pushed to (main camera, every shadow cascade and cube
 * face) and replays render bundles recorded once, so what a view sees cannot be baked into the
 * draws. Instead each batch draws indirectly from arguments and instance data that a compute pass
 * fills for the view right before its draws: every instance's local bounds, transformed by the
 * world matrix in its instance data, are tested against the planes of the view's cull camera the
 * same way {@link CullVisitor} tests bounding boxes on the CPU, and the instances left are packed
 * into a copy of the instance data, sorted by depth from the cull camera: near to far for opaque
 * draws, so that the nearest instances of a batch fill the depth buffer first, far to near for
 * transparent ones, so that they blend over what lies behind. Vertex shaders and materials read it
 * as usual.
 *
 * The instance data, its copy, the bounds, the batch descriptors and the draw arguments of all
 * culled queues live in the shared pages of the culling pool (see CullPage). One dispatch culls the
 * batches in one window of a page of every queue a view draws, rather than one dispatch per queue
 * and block of instance data, each waiting for the last.
 *
 * WebGPU only.
 *
 * @internal
 */
export class InstanceCuller {
  private static _program: Nullable<GPUProgram> = null;
  /**
   * The view every dispatch culls for, shared: the dispatches of a view run one after another
   * before it draws, after it is uploaded. An upload after commands have been recorded starts a new
   * command segment, so the uploads of a view all come before its dispatches.
   */
  private static readonly _view = new DRef<GPUDataBuffer>();
  private static readonly _viewData = new Float32Array(VIEW_VEC4S * 4);
  /** What the view buffer holds, NaN until first written */
  private static readonly _viewUploaded = new Float32Array(VIEW_VEC4S * 4).fill(NaN);
  private static readonly _dispatches: CullDispatch[] = [];
  /** Dispatches made in the frame, the next one taking the worklist slot after theirs */
  private static _dispatchCount = 0;
  private static _dispatchFrame = -1;
  /** Windows with batches to cull for the view being culled */
  private static readonly _windows: CullWindow[] = [];
  private readonly _groups: Map<CachedBindGroup, CullGroup>;
  /** Batch slots of the queue's batches */
  private readonly _runs: CullBatchRun[];
  /** Bounds slot of each instance, by drawable */
  private readonly _slots: Map<Drawable, { group: CullGroup; slot: number }>;
  private _lastParent: Nullable<RenderQueue>;
  private _lastFrame: number;
  constructor() {
    this._groups = new Map();
    this._runs = [];
    this._slots = new Map();
    this._lastParent = null;
    this._lastFrame = -1;
  }
  /** Whether the device can cull instances on the GPU */
  static isSupported() {
    const device = getDevice();
    return device.type === 'webgpu' && !!device.getDeviceCaps().miscCaps.supportDrawIndirect;
  }
  /**
   * Whether culling also selects the level of detail of each instance of a drawable, which then
   * joins one batch with all its levels rather than one batch per level. Needs indirect draws to
   * start at a level's first instance, and levels, which are index ranges.
   */
  static selectsLod(drawable: Drawable) {
    const primitive = drawable.getPrimitive();
    return (
      !!primitive &&
      primitive.lodCount > 1 &&
      !!primitive.getIndexBuffer() &&
      !!getDevice().getDeviceCaps().miscCaps.supportIndirectFirstInstance
    );
  }
  /**
   * Set the batches up for culling after the queue built them.
   *
   * @param items - Instanced batches of the queue
   * @param instanceInfo - Instance data block of each batched drawable
   * @param frontToBack - Batches whose visible instances are sorted near to far, those of opaque
   *   draws; those of the others, transparent draws, are sorted far to near
   */
  rebuild(
    items: RenderQueueItem[],
    instanceInfo: Map<Drawable, { bindGroup: CachedBindGroup; offset: number }>,
    frontToBack: ReadonlySet<RenderQueueItem>
  ) {
    this._slots.clear();
    this._lastParent = null;
    this.releaseRuns();
    const used = new Set<CullGroup>();
    // The batches of a page take runs of slots in its windows, which only cull blocks of the page
    const pageItems = new Map<CullPage, RenderQueueItem[]>();
    for (const item of items) {
      const data = item.instanceData!;
      data.culled = null;
      const group = item.drawable.getPrimitive() ? this.getGroup(data.bindGroup) : null;
      if (!group) {
        continue;
      }
      used.add(group);
      let list = pageItems.get(group.page);
      if (!list) {
        list = [];
        pageItems.set(group.page, list);
      }
      list.push(item);
    }
    for (const [page, list] of pageItems) {
      let next = 0;
      while (next < list.length) {
        const run = page.allocateBatches(list.length - next);
        this._runs.push(run);
        for (let i = 0; i < run.count; i++) {
          const item = list[next + i];
          this.describeBatch(item, run.window, run.start + i, frontToBack.has(item));
        }
        // Only the slots of this queue: the other slots of the window hold the instance counts
        // their last culling wrote, which draws still to come in the frame may read
        run.window.upload(run.start, run.count);
        next += run.count;
      }
    }
    for (const [key, group] of this._groups) {
      if (!used.has(group)) {
        group.outputBindGroup.dispose();
        this._groups.delete(key);
      }
    }
    for (const [drawable, info] of instanceInfo) {
      const group = this._groups.get(info.bindGroup);
      if (group) {
        const entry = { group, slot: Math.floor(info.offset / 4 / MIN_INSTANCE_VEC4S) };
        this._slots.set(drawable, entry);
        this.writeBounds(drawable, entry);
      }
    }
  }
  /** Have the local bounds of a batched drawable uploaded again before the next culling */
  markBoundsDirty(drawable: Drawable) {
    const entry = this._slots.get(drawable);
    if (entry) {
      this.writeBounds(drawable, entry);
    }
  }
  /**
   * Cull the batches of queues for the view of the queue they were pushed to, those last culled
   * for it excepted. Levels of detail are selected for the view queue's level of detail camera, the
   * main camera in a shadow view.
   *
   * @param parent - Queue of the view
   * @param cullers - Cullers of the queues pushed to it
   */
  static cull(parent: RenderQueue, cullers: InstanceCuller[]) {
    const camera = parent.cullCamera;
    if (!camera) {
      return;
    }
    const frame = getDevice().frameInfo.frameCounter;
    const windows = this._windows;
    // Uploads before any dispatch: one made after commands were recorded starts a new command
    // segment
    for (const culler of cullers) {
      if (culler._runs.length === 0 || (culler._lastParent === parent && culler._lastFrame === frame)) {
        continue;
      }
      culler._lastParent = parent;
      culler._lastFrame = frame;
      for (const group of culler._groups.values()) {
        if (group.boundsDirty) {
          group.page.bounds.bufferSubData(group.slot * BOUNDS_BYTES, group.boundsData);
          group.boundsDirty = false;
        }
      }
      for (const run of culler._runs) {
        const window = run.window;
        if (window.worklistLength === 0) {
          windows.push(window);
        }
        for (let i = 0; i < run.count; i++) {
          window.worklist[window.worklistLength++] = run.start + i;
        }
      }
    }
    if (windows.length === 0) {
      return;
    }
    this.setPlanes(camera);
    this.setLodView(parent.lodCamera ?? camera);
    const view = this.uploadView();
    const device = getDevice();
    const program = this.getProgram();
    if (this._dispatchFrame !== frame) {
      this._dispatchFrame = frame;
      this._dispatchCount = 0;
    }
    const first = this._dispatchCount;
    for (const window of windows) {
      const dispatch = this.getDispatch(this._dispatchCount++ % MAX_DISPATCH_SLOTS);
      const n = window.worklistLength;
      let same = dispatch.uploadedLength === n;
      for (let i = 0; same && i < n; i++) {
        same = dispatch.uploaded[i] === window.worklist[i];
      }
      if (!same) {
        dispatch.worklist.get()!.bufferSubData(0, window.worklist, 0, n);
        dispatch.uploaded.set(window.worklist.subarray(0, n));
        dispatch.uploadedLength = n;
      }
      if (!dispatch.bindGroup.get() || dispatch.window !== window || dispatch.view !== view) {
        const page = window.page;
        const bindGroup = device.createBindGroup(program.bindGroupLayouts[0]);
        bindGroup.setBuffer('cullView', view);
        bindGroup.setBuffer('worklist', dispatch.worklist.get()!);
        bindGroup.setBuffer('batches', window.batches);
        bindGroup.setBuffer('args', window.args);
        bindGroup.setBuffer('src', page.src);
        bindGroup.setBuffer('dst', page.dst);
        bindGroup.setBuffer('bounds', page.bounds);
        dispatch.bindGroup.set(bindGroup);
        dispatch.window = window;
        dispatch.view = view;
      }
    }
    device.setProgram(program);
    for (let i = 0; i < windows.length; i++) {
      const dispatch = this._dispatches[(first + i) % MAX_DISPATCH_SLOTS];
      device.setBindGroup(0, dispatch.bindGroup.get()!);
      device.compute(windows[i].worklistLength, 1, 1);
      windows[i].worklistLength = 0;
    }
    windows.length = 0;
  }
  /** Release all GPU resources */
  dispose() {
    this.releaseRuns();
    for (const group of this._groups.values()) {
      group.outputBindGroup.dispose();
    }
    this._groups.clear();
    this._slots.clear();
  }
  /** Gives the batch slots back to their windows */
  private releaseRuns() {
    for (const run of this._runs) {
      run.window.release(run.start, run.count);
    }
    this._runs.length = 0;
  }
  /** Writes the descriptor and draw arguments of a batch to its slot, and points its draw at them */
  private describeBatch(item: RenderQueueItem, window: CullWindow, batchSlot: number, frontToBack: boolean) {
    const data = item.instanceData!;
    const primitive = item.drawable.getPrimitive()!;
    const group = this._groups.get(data.bindGroup)!;
    const lodCount = InstanceCuller.selectsLod(item.drawable) ? primitive.lodCount : 1;
    const argsBase = batchSlot * MAX_LODS;
    const args = window.argsData;
    // The one level chosen on the CPU, or every level of the primitive for culling to choose from
    for (let level = 0; level < lodCount; level++) {
      const [first, count] = primitive.getLodRange(lodCount > 1 ? level : (item.lod ?? 0));
      const a = (argsBase + level) * ARGS_U32;
      args[a] = count;
      args[a + 1] = 0;
      args[a + 2] = first;
      args[a + 3] = 0;
      args[a + 4] = 0;
    }
    // Meshes of different draw distances are not batched together, see Mesh.getInstanceId
    const node = item.drawable.getNode();
    const [near, far] = node.isMesh() ? node.drawDistance : [0, Infinity];
    const fade = node.isMesh() ? node.drawDistanceFade : 0;
    const batch = window.batchData;
    const b = batchSlot * BATCH_VEC4S * 4;
    batch[b] = data.offset >> 2;
    batch[b + 1] = data.numInstances;
    batch[b + 2] = data.stride >> 2;
    batch[b + 3] = group.slot;
    batch[b + 4] = lodCount;
    batch[b + 5] = near * near;
    batch[b + 6] = far === Infinity ? -1 : far * far;
    batch[b + 7] = fade;
    batch.fill(0, b + 8, b + 16);
    if (lodCount > 1) {
      primitive.lods.forEach((lod, i) => (batch[b + 8 + i] = lod.screenSize));
    }
    // After the screen sizes, see CullWindow.batchData
    batch[b + 15] = frontToBack ? 1 : -1;
    data.culled = {
      bindGroup: group.outputBindGroup.get()!,
      argsBuffer: window.args,
      argsOffset: argsBase * ARGS_U32 * 4,
      lodCount,
      primitive,
      backToFront: !frontToBack,
      edgeArgsOffset: DEBUG_VIEWS ? (WINDOW_ARGS + argsBase) * ARGS_U32 * 4 : -1
    };
  }
  /**
   * Planes of the cull camera, those masked out by it made ones everything is inside of, and the
   * plane the depths of instances are sorted by
   */
  private static setPlanes(camera: Camera) {
    const planes = this._viewData;
    const frustumPlanes = camera.frustum.planes;
    const mask = camera.clipMask || 0x3f;
    for (let i = 0; i < 6; i++) {
      const p = frustumPlanes[i];
      const enabled = !!(mask & (1 << i));
      planes[i * 4] = enabled ? p.a : 0;
      planes[i * 4 + 1] = enabled ? p.b : 0;
      planes[i * 4 + 2] = enabled ? p.c : 0;
      planes[i * 4 + 3] = enabled ? p.d : 1e30;
    }
    // The camera looks down its -Z axis
    const pos = camera.getWorldPosition(tmpViewPos);
    const axis = camera.worldMatrix.getRow(2, tmpViewAxis);
    const len = Math.hypot(axis.x, axis.y, axis.z) || 1;
    const sort = VIEW_SORT * 4;
    planes[sort] = -axis.x / len;
    planes[sort + 1] = -axis.y / len;
    planes[sort + 2] = -axis.z / len;
    planes[sort + 3] = (axis.x * pos.x + axis.y * pos.y + axis.z * pos.z) / len;
  }
  /** View position and projection scale the levels of detail are measured with, as computeBoundsScreenRadiusSquared */
  private static setLodView(camera: Camera) {
    const pos = camera.getWorldPosition(tmpViewPos);
    const proj = camera.getProjectionMatrix();
    const data = this._viewData;
    const view = VIEW_LOD * 4;
    data[view] = pos.x;
    data[view + 1] = pos.y;
    data[view + 2] = pos.z;
    data[view + 3] = camera.isPerspective() ? 1 : 0;
    const params = VIEW_LOD_PARAMS * 4;
    data[params] = Math.max(0.5 * Math.abs(proj.m00), 0.5 * Math.abs(proj.m11));
    data[params + 1] = camera.lodDistanceScale;
    data[params + 2] = 0;
    data[params + 3] = 0;
  }
  /** The shared view buffer, holding the view just set: uploaded only when it changed */
  private static uploadView() {
    let buffer = this._view.get();
    if (!buffer || buffer.disposed) {
      buffer = getDevice().createBuffer(VIEW_VEC4S * 16, { usage: 'uniform' });
      this._view.set(buffer);
      this._viewUploaded.fill(NaN);
    }
    const data = this._viewData;
    const uploaded = this._viewUploaded;
    for (let i = 0; i < data.length; i++) {
      if (data[i] !== uploaded[i]) {
        buffer.bufferSubData(0, data);
        uploaded.set(data);
        break;
      }
    }
    return buffer;
  }
  /** Worklist slot of a dispatch of the frame */
  private static getDispatch(index: number) {
    let dispatch = this._dispatches[index];
    if (!dispatch) {
      dispatch = {
        worklist: new DRef(getDevice().createBuffer(WINDOW_BATCHES * 4, { usage: 'uniform' })),
        uploaded: new Uint32Array(WINDOW_BATCHES),
        uploadedLength: 0,
        window: null,
        view: null,
        bindGroup: new DRef()
      };
      this._dispatches[index] = dispatch;
    }
    return dispatch;
  }
  private writeBounds(drawable: Drawable, entry: { group: CullGroup; slot: number }) {
    const node = drawable.getNode();
    const bv = node.clipTestEnabled ? (node.getBoundingVolume()?.toAABB() ?? null) : null;
    const data = entry.group.boundsData;
    const o = entry.slot * BOUNDS_VEC4S * 4;
    if (bv) {
      const min = bv.minPoint;
      const max = bv.maxPoint;
      data[o] = (min.x + max.x) * 0.5;
      data[o + 1] = (min.y + max.y) * 0.5;
      data[o + 2] = (min.z + max.z) * 0.5;
      data[o + 3] = 0;
      data[o + 4] = (max.x - min.x) * 0.5;
      data[o + 5] = (max.y - min.y) * 0.5;
      data[o + 6] = (max.z - min.z) * 0.5;
    } else {
      // No bounds, or clip testing turned off for the node: always drawn
      data[o + 3] = 1;
    }
    const mesh = (node.isMesh() ? node : null) as Nullable<Mesh>;
    const forcedLod = mesh?.forcedLod ?? -1;
    data[o + 7] = forcedLod >= 0 ? -(forcedLod + 1) : (mesh?.minLod ?? 0);
    entry.group.boundsDirty = true;
  }
  /** Culling resources of a block of the queue's instance data, null if it is not in the culling pool */
  private getGroup(source: CachedBindGroup) {
    let group = this._groups.get(source) ?? null;
    if (!group && source.cullSlot) {
      const { page, slot } = source.cullSlot;
      const outputBindGroup = getDevice().createBindGroup(source.bindGroup.getLayout());
      outputBindGroup.setBuffer(
        ShaderHelper.getInstanceDataUniformName(),
        page.dst,
        0,
        slot * INSTANCE_DATA_BYTES,
        INSTANCE_DATA_BYTES
      );
      group = {
        source,
        page,
        slot,
        outputBindGroup: new DRef(outputBindGroup),
        boundsData: new Float32Array(MAX_BOUNDS_SLOTS * BOUNDS_VEC4S * 4),
        boundsDirty: true
      };
      this._groups.set(source, group);
    }
    return group;
  }
  private static getProgram() {
    if (!this._program) {
      this._program = getDevice().buildComputeProgram({
        label: 'InstanceCulling',
        workgroupSize: [WORKGROUP_SIZE, 1, 1],
        compute(pb) {
          // Shared by all dispatches, see InstanceCuller._view
          this.cullView = pb.vec4[VIEW_VEC4S]().uniformBuffer(0);
          // Batch slots of the window, one per workgroup, 4 to a vector: uniform like the batch
          // descriptors they index
          this.worklist = pb.uvec4[WINDOW_BATCHES >> 2]().uniformBuffer(0);
          this.batches = pb.vec4[WINDOW_BATCHES * BATCH_VEC4S]().uniformBuffer(0);
          this.args = pb.uint[0]().storageBuffer(0);
          // Instance data, its culled copy and the bounds of every block of the page
          this.src = pb.vec4[0]().storageBufferReadonly(0);
          this.dst = pb.vec4[0]().storageBuffer(0);
          this.bounds = pb.vec4[0]().storageBufferReadonly(0);
          // Sort key of each instance (level of detail, then depth; culled ones last) and the
          // instance it belongs to, sorted together
          this.sortKey = pb.uint[SORT_SIZE]().workgroup();
          this.sortIndex = pb.uint[SORT_SIZE]().workgroup();
          // Range of sorted positions holding the visible instances of each level
          this.levelFirst = pb.uint[MAX_LODS]().workgroup();
          this.levelEnd = pb.uint[MAX_LODS]().workgroup();
          pb.func('classify', [pb.uint('base'), pb.uint('slot'), pb.uint('batchIndex')], function () {
            this.$l.lodView = this.cullView.at(VIEW_LOD);
            this.$l.lodParams = this.cullView.at(VIEW_LOD_PARAMS);
            this.$l.center = this.bounds.at(pb.mul(this.slot, BOUNDS_VEC4S));
            this.$l.visible = true;
            this.$l.extent4 = this.bounds.at(pb.add(pb.mul(this.slot, BOUNDS_VEC4S), 1));
            this.$l.extent = this.extent4.xyz;
            // World matrix by columns, the first four vec4s of the instance
            this.$l.c0 = this.src.at(this.base).xyz;
            this.$l.c1 = this.src.at(pb.add(this.base, 1)).xyz;
            this.$l.c2 = this.src.at(pb.add(this.base, 2)).xyz;
            this.$l.c3 = this.src.at(pb.add(this.base, 3)).xyz;
            this.$l.wc = pb.add(
              pb.mul(this.c0, this.center.x),
              pb.mul(this.c1, this.center.y),
              pb.mul(this.c2, this.center.z),
              this.c3
            );
            this.$l.we = pb.add(
              pb.mul(pb.abs(this.c0), this.extent.x),
              pb.mul(pb.abs(this.c1), this.extent.y),
              pb.mul(pb.abs(this.c2), this.extent.z)
            );
            this.$for(pb.int('i'), 0, 6, function () {
              this.$l.p = this.cullView.at(this.i);
              this.$if(
                pb.lessThan(
                  pb.add(pb.dot(this.p.xyz, this.wc), pb.dot(pb.abs(this.p.xyz), this.we), this.p.w),
                  0
                ),
                function () {
                  this.visible = false;
                }
              );
            });
            // Draw distance of the batch, to the instance's origin as on the CPU
            // (Mesh.isWithinDrawDistance), measured from the level of detail view: the main
            // camera in shadow passes, so an instance casts a shadow exactly where it is drawn
            this.$l.batch1 = this.batches.at(pb.add(this.batchIndex, 1));
            this.$l.toEye = pb.sub(this.c3, this.lodView.xyz);
            this.$l.eyeDistSq = pb.dot(this.toEye, this.toEye);
            this.$if(
              pb.or(
                pb.lessThan(this.eyeDistSq, this.batch1.y),
                pb.and(
                  pb.greaterThanEqual(this.batch1.z, 0),
                  pb.greaterThanEqual(this.eyeDistSq, this.batch1.z)
                )
              ),
              function () {
                this.visible = false;
              }
            );
            // Always drawn without bounds
            this.visible = pb.or(this.visible, pb.greaterThan(this.center.w, 0));
            this.$l.lodCount = pb.int(this.batch1.x);
            this.$l.limit = pb.int(this.extent4.w);
            this.$l.level = pb.int(0);
            this.$if(pb.lessThan(this.limit, 0), function () {
              // Forced level
              this.level = pb.min(pb.sub(pb.neg(this.limit), 1), pb.sub(this.lodCount, 1));
            }).$else(function () {
              this.$l.toView = pb.sub(this.wc, this.lodView.xyz);
              this.$l.distSq = pb.select(
                pb.float(1),
                pb.max(pb.dot(this.toView, this.toView), 1e-4),
                pb.greaterThan(this.lodView.w, 0)
              );
              this.$l.screenRadius = pb.mul(this.lodParams.x, pb.length(this.we));
              this.$l.r2 = pb.div(pb.mul(this.screenRadius, this.screenRadius), this.distSq);
              this.$l.sizes0 = this.batches.at(pb.add(this.batchIndex, 2));
              this.$l.sizes1 = this.batches.at(pb.add(this.batchIndex, 3));
              // Sizes shrink level by level, so the last level still larger than the projected
              // size is the coarsest one, the first ComputeStaticMeshLOD finds from the end
              this.$l.size1 = pb.mul(this.sizes0.x, this.lodParams.y);
              this.$if(
                pb.and(
                  pb.lessThan(1, this.lodCount),
                  pb.greaterThan(pb.mul(pb.mul(this.size1, this.size1), 0.25), this.r2)
                ),
                function () {
                  this.level = 1;
                }
              );
              this.$l.size2 = pb.mul(this.sizes0.y, this.lodParams.y);
              this.$if(
                pb.and(
                  pb.lessThan(2, this.lodCount),
                  pb.greaterThan(pb.mul(pb.mul(this.size2, this.size2), 0.25), this.r2)
                ),
                function () {
                  this.level = 2;
                }
              );
              this.$l.size3 = pb.mul(this.sizes0.z, this.lodParams.y);
              this.$if(
                pb.and(
                  pb.lessThan(3, this.lodCount),
                  pb.greaterThan(pb.mul(pb.mul(this.size3, this.size3), 0.25), this.r2)
                ),
                function () {
                  this.level = 3;
                }
              );
              this.$l.size4 = pb.mul(this.sizes0.w, this.lodParams.y);
              this.$if(
                pb.and(
                  pb.lessThan(4, this.lodCount),
                  pb.greaterThan(pb.mul(pb.mul(this.size4, this.size4), 0.25), this.r2)
                ),
                function () {
                  this.level = 4;
                }
              );
              this.$l.size5 = pb.mul(this.sizes1.x, this.lodParams.y);
              this.$if(
                pb.and(
                  pb.lessThan(5, this.lodCount),
                  pb.greaterThan(pb.mul(pb.mul(this.size5, this.size5), 0.25), this.r2)
                ),
                function () {
                  this.level = 5;
                }
              );
              this.$l.size6 = pb.mul(this.sizes1.y, this.lodParams.y);
              this.$if(
                pb.and(
                  pb.lessThan(6, this.lodCount),
                  pb.greaterThan(pb.mul(pb.mul(this.size6, this.size6), 0.25), this.r2)
                ),
                function () {
                  this.level = 6;
                }
              );
              this.$l.size7 = pb.mul(this.sizes1.z, this.lodParams.y);
              this.$if(
                pb.and(
                  pb.lessThan(7, this.lodCount),
                  pb.greaterThan(pb.mul(pb.mul(this.size7, this.size7), 0.25), this.r2)
                ),
                function () {
                  this.level = 7;
                }
              );
              // Without bounds there is no projected size: the finest level allowed
              this.$if(pb.greaterThan(this.center.w, 0), function () {
                this.level = 0;
              });
              this.level = pb.max(this.level, pb.min(this.limit, pb.sub(this.lodCount, 1)));
            });
            this.$return(pb.select(pb.uint(0), pb.add(pb.uint(this.level), 1), this.visible));
          });
          pb.main(function () {
            this.$l.lid = this.$builtins.localInvocationId.x;
            this.$l.wid = this.$builtins.workGroupId.x;
            this.$l.batchSlot = this.worklist.at(pb.div(this.wid, 4)).at(pb.mod(this.wid, 4));
            this.$l.batchIndex = pb.mul(this.batchSlot, BATCH_VEC4S);
            this.$l.batch = this.batches.at(this.batchIndex);
            // First instance in its block, then in the page
            this.$l.localFirst = pb.uint(this.batch.x);
            this.$l.count = pb.uint(this.batch.y);
            this.$l.stride = pb.uint(this.batch.z);
            this.$l.blockSlot = pb.uint(this.batch.w);
            this.$l.first = pb.add(pb.mul(this.blockSlot, INSTANCE_DATA_VEC4S), this.localFirst);
            this.$l.boundsBase = pb.mul(this.blockSlot, MAX_BOUNDS_SLOTS);
            this.$l.argsBase = pb.mul(this.batchSlot, MAX_LODS);
            this.$l.batchRange = this.batches.at(pb.add(this.batchIndex, 1));
            this.$l.lodCount = pb.uint(this.batchRange.x);
            this.$l.nearSq = this.batchRange.y;
            this.$l.farSq = this.batchRange.z;
            this.$l.fadeWidth = this.batchRange.w;
            // Barriers stay at the top level of the entry point, where control flow is
            // uniform: the loops around them read bounds from buffers WGSL takes for non-uniform
            this.$if(pb.lessThan(this.lid, MAX_LODS), function () {
              this.levelFirst.setAt(this.lid, 0);
              this.levelEnd.setAt(this.lid, 0);
            });
            this.$l.sortView = this.cullView.at(VIEW_SORT);
            this.$l.frontToBack = pb.greaterThan(this.batches.at(pb.add(this.batchIndex, 3)).w, 0);
            this.$for(pb.uint('s'), 0, SORT_SLOTS, function () {
              this.$l.k = pb.add(pb.mul(this.s, WORKGROUP_SIZE), this.lid);
              this.$l.key = pb.uint(SORT_CULLED);
              this.$if(pb.lessThan(this.k, this.count), function () {
                this.$l.rel = pb.mul(this.k, this.stride);
                this.$l.base = pb.add(this.first, this.rel);
                this.$l.v = this.classify(
                  this.base,
                  pb.add(this.boundsBase, pb.div(pb.add(this.localFirst, this.rel), MIN_INSTANCE_VEC4S)),
                  this.batchIndex
                );
                this.$if(pb.notEqual(this.v, 0), function () {
                  // Depth of the instance's origin, whose bits as a float not below zero order as
                  // the depths do: the lowest ones make room for the level. Inverted for batches
                  // drawn far to near.
                  this.$l.depth = pb.max(
                    pb.add(pb.dot(this.sortView.xyz, this.src.at(pb.add(this.base, 3)).xyz), this.sortView.w),
                    0
                  );
                  this.$l.depthBits = pb.sar(pb.floatBitsToUint(this.depth), 32 - SORT_LEVEL_SHIFT);
                  this.key = pb.add(
                    pb.sal(pb.sub(this.v, 1), SORT_LEVEL_SHIFT),
                    pb.select(pb.sub(SORT_DEPTH_MAX, this.depthBits), this.depthBits, this.frontToBack)
                  );
                });
              });
              this.sortKey.setAt(this.k, this.key);
              this.sortIndex.setAt(this.k, this.k);
            });
            pb.workgroupBarrier();
            // Bitonic sort: the visible instances grouped by level, finer levels first, near to
            // far within a level, the culled ones last. Each pass compares half the keys with the
            // other half, a few pairs per thread.
            this.$for(pb.uint('sortStage'), 1, SORT_LOG2 + 1, function () {
              this.$for(pb.uint('sortPass'), 0, this.sortStage, function () {
                // Distance between the keys compared, as a power of two
                this.$l.span = pb.sub(pb.sub(this.sortStage, 1), this.sortPass);
                this.$l.gap = pb.sal(pb.uint(1), this.span);
                this.$for(pb.uint('q'), 0, SORT_SLOTS >> 1, function () {
                  this.$l.pair = pb.add(pb.mul(this.q, WORKGROUP_SIZE), this.lid);
                  this.$l.i = pb.add(
                    pb.sal(pb.sar(this.pair, this.span), pb.add(this.span, 1)),
                    pb.compAnd(this.pair, pb.sub(this.gap, 1))
                  );
                  this.$l.j = pb.add(this.i, this.gap);
                  this.$l.ki = this.sortKey.at(this.i);
                  this.$l.kj = this.sortKey.at(this.j);
                  this.$l.ascending = pb.equal(pb.compAnd(this.i, pb.sal(pb.uint(1), this.sortStage)), 0);
                  this.$if(
                    pb.or(
                      pb.and(this.ascending, pb.greaterThan(this.ki, this.kj)),
                      pb.and(pb.not(this.ascending), pb.lessThan(this.ki, this.kj))
                    ),
                    function () {
                      this.sortKey.setAt(this.i, this.kj);
                      this.sortKey.setAt(this.j, this.ki);
                      this.$l.ii = this.sortIndex.at(this.i);
                      this.sortIndex.setAt(this.i, this.sortIndex.at(this.j));
                      this.sortIndex.setAt(this.j, this.ii);
                    }
                  );
                });
                pb.workgroupBarrier();
              });
            });
            // The instances in their sorted places, and where the instances of each level start
            // and end: each level draws from its own arguments, starting at its first instance
            this.$for(pb.uint('s'), 0, SORT_SLOTS, function () {
              this.$l.p = pb.add(pb.mul(this.s, WORKGROUP_SIZE), this.lid);
              this.$l.key = this.sortKey.at(this.p);
              this.$if(pb.notEqual(this.key, SORT_CULLED), function () {
                this.$l.level = pb.sar(this.key, SORT_LEVEL_SHIFT);
                this.$l.prev = pb.sar(this.sortKey.at(pb.sub(pb.max(this.p, 1), 1)), SORT_LEVEL_SHIFT);
                this.$l.next = pb.sar(
                  this.sortKey.at(pb.min(pb.add(this.p, 1), SORT_SIZE - 1)),
                  SORT_LEVEL_SHIFT
                );
                this.$if(pb.or(pb.equal(this.p, 0), pb.notEqual(this.prev, this.level)), function () {
                  this.levelFirst.setAt(this.level, this.p);
                });
                this.$if(
                  pb.or(pb.equal(this.p, SORT_SIZE - 1), pb.notEqual(this.next, this.level)),
                  function () {
                    this.levelEnd.setAt(this.level, pb.add(this.p, 1));
                  }
                );
                this.$l.src0 = pb.add(this.first, pb.mul(this.sortIndex.at(this.p), this.stride));
                this.$l.dst0 = pb.add(this.first, pb.mul(this.p, this.stride));
                this.$for(pb.uint('j'), 0, this.stride, function () {
                  this.dst.setAt(pb.add(this.dst0, this.j), this.src.at(pb.add(this.src0, this.j)));
                });
                // Dither amount of the instance in the w of its framestamp vector, read by
                // MeshMaterial: 0 drawn whole, toward 1 fading out, from -1 fading in
                this.$if(pb.greaterThan(this.fadeWidth, 0), function () {
                  this.$l.eyeDist = pb.distance(
                    this.src.at(pb.add(this.src0, 3)).xyz,
                    this.cullView.at(VIEW_LOD).xyz
                  );
                  this.$l.dither = pb.float(0);
                  this.$if(pb.greaterThanEqual(this.farSq, 0), function () {
                    this.$l.fadeOut = pb.div(
                      pb.sub(this.eyeDist, pb.sub(pb.sqrt(this.farSq), this.fadeWidth)),
                      this.fadeWidth
                    );
                    this.dither = pb.clamp(this.fadeOut, 0, 1);
                  });
                  this.$if(pb.greaterThan(this.nearSq, 0), function () {
                    this.$l.fadeIn = pb.div(pb.sub(this.eyeDist, pb.sqrt(this.nearSq)), this.fadeWidth);
                    this.$if(pb.lessThan(this.fadeIn, 1), function () {
                      this.dither = pb.sub(pb.clamp(this.fadeIn, 0, 1), 1);
                    });
                  });
                  this.$l.stampAt = pb.add(this.dst0, 4);
                  this.$l.stamp = this.dst.at(this.stampAt);
                  this.dst.setAt(this.stampAt, pb.vec4(this.stamp.xyz, this.dither));
                });
              });
            });
            pb.workgroupBarrier();
            this.$if(pb.lessThan(this.lid, this.lodCount), function () {
              this.$l.a = pb.mul(pb.add(this.argsBase, this.lid), ARGS_U32);
              this.$l.start = this.levelFirst.at(this.lid);
              this.$l.n = pb.sub(this.levelEnd.at(this.lid), this.start);
              this.args.setAt(pb.add(this.a, 1), this.n);
              this.args.setAt(pb.add(this.a, 4), this.start);
              if (DEBUG_VIEWS) {
                // The same instances for the wireframe edges, whose index buffer holds 6 edge
                // indices per triangle, twice the triangle indices
                this.$l.e = pb.add(this.a, WINDOW_ARGS * ARGS_U32);
                this.args.setAt(this.e, pb.mul(this.args.at(this.a), 2));
                this.args.setAt(pb.add(this.e, 1), this.n);
                this.args.setAt(pb.add(this.e, 2), pb.mul(this.args.at(pb.add(this.a, 2)), 2));
                this.args.setAt(pb.add(this.e, 4), this.start);
              }
            });
          });
        }
      })!;
    }
    return this._program;
  }
}
