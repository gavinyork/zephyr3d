import { DEBUG_VIEWS } from '@zephyr3d/base';
import type { Nullable } from '@zephyr3d/base';
import type { GPUDataBuffer } from '@zephyr3d/device';
import { getDevice } from '../app/api';
import { ShaderHelper } from '../material/shader/helper';

/** Bytes of one block of instance data, the most one uniform binding holds */
export const INSTANCE_DATA_BYTES = 65536;
/** vec4s in one block of instance data */
export const INSTANCE_DATA_VEC4S = INSTANCE_DATA_BYTES >> 4;
/**
 * Fewest vec4s an instance takes in the instance data, its world and previous world matrices and
 * framestamp. Instances start at least this far apart, so their vec4 offset divided by it numbers
 * them, which indexes their bounds.
 */
export const MIN_INSTANCE_VEC4S = ShaderHelper.MATERIAL_INSTANCE_DATA_OFFSET;
/** Bounds of one block of instance data, one per instance it can hold */
export const MAX_BOUNDS_SLOTS = Math.ceil(INSTANCE_DATA_VEC4S / MIN_INSTANCE_VEC4S);
/** vec4s of the bounds of one instance, see InstanceCuller.writeBounds */
export const BOUNDS_VEC4S = 2;
/** Bytes of the bounds of one block of instance data */
export const BOUNDS_BYTES = MAX_BOUNDS_SLOTS * BOUNDS_VEC4S * 16;
/** uint32 in the indirect arguments of one draw: indexCount, instanceCount, firstIndex, baseVertex, firstInstance */
export const ARGS_U32 = 5;
/** vec4s describing one batch, see CullWindow.batchData */
export const BATCH_VEC4S = 4;
/** Most levels of detail a batch selects among, MAX_MESH_LODS */
export const MAX_LODS = 8;
/** Sets of arguments: the solid ones, and with debug views those of the wireframe edges */
export const EDGE_ARGS_SETS = DEBUG_VIEWS ? 2 : 1;
/** Batches of one window, whose descriptors fill a 64 KB uniform buffer */
export const WINDOW_BATCHES = INSTANCE_DATA_BYTES / (BATCH_VEC4S * 16);
/**
 * Draw arguments of the solid set of one window: each batch has those of all levels, the arguments of
 * the first level of batch k at k * MAX_LODS. With debug views those of the edges follow, as many.
 */
export const WINDOW_ARGS = WINDOW_BATCHES * MAX_LODS;
/** Blocks of instance data of the first pages, those of the next ones as many as the last */
const PAGE_CAPACITIES = [16, 32, 64, 128];

/**
 * Batch slots of a window, whose descriptors and draw arguments are culled by one dispatch per view.
 *
 * @internal
 */
export class CullWindow {
  readonly page: CullPage;
  /** Batch descriptors, uniform: loop bounds around workgroup barriers must be uniform */
  readonly batches: GPUDataBuffer;
  /** Indirect draw arguments, the instance counts and first instances written by culling */
  readonly args: GPUDataBuffer;
  /**
   * Per batch, BATCH_VEC4S vec4s: (first vec4 of the instances in their block, instance count,
   * vec4s per instance, slot of the block in the page), (level count, squared nearest draw distance,
   * squared farthest draw distance or -1 for none, draw distance fade width), then the screen sizes
   * of levels 1 to 7, and last 1 if the visible instances are sorted near to far, -1 if far to near
   */
  readonly batchData: Float32Array<ArrayBuffer>;
  /** The solid draw arguments as uploaded, instance counts and first instances left 0 */
  readonly argsData: Uint32Array<ArrayBuffer>;
  /** Batch slots of the view being culled, see InstanceCuller.cull */
  readonly worklist: Uint32Array<ArrayBuffer>;
  worklistLength: number;
  /** Free runs of batch slots by start, as start and count pairs */
  private readonly _free: number[];
  constructor(page: CullPage) {
    const device = getDevice();
    this.page = page;
    this.batchData = new Float32Array(WINDOW_BATCHES * BATCH_VEC4S * 4);
    this.argsData = new Uint32Array(WINDOW_ARGS * ARGS_U32);
    this.batches = device.createBuffer(this.batchData.byteLength, { usage: 'uniform' });
    this.args = device.createBuffer(this.argsData.byteLength * EDGE_ARGS_SETS, {
      usage: 'indirect',
      storage: true
    });
    this.worklist = new Uint32Array(WINDOW_BATCHES);
    this.worklistLength = 0;
    this._free = [0, WINDOW_BATCHES];
  }
  /** Takes the first run of free slots that holds count of them, -1 if none does */
  allocate(count: number) {
    for (let i = 0; i < this._free.length; i += 2) {
      const start = this._free[i];
      const length = this._free[i + 1];
      if (length >= count) {
        if (length === count) {
          this._free.splice(i, 2);
        } else {
          this._free[i] = start + count;
          this._free[i + 1] = length - count;
        }
        return start;
      }
    }
    return -1;
  }
  /** Gives back a run of slots, merged with the free runs it touches */
  release(start: number, count: number) {
    const free = this._free;
    let i = 0;
    while (i < free.length && free[i] < start) {
      i += 2;
    }
    free.splice(i, 0, start, count);
    if (i + 2 < free.length && start + count === free[i + 2]) {
      free[i + 1] += free[i + 3];
      free.splice(i + 2, 2);
    }
    if (i > 0 && free[i - 2] + free[i - 1] === start) {
      free[i - 1] += free[i + 1];
      free.splice(i, 2);
    }
  }
  /** Uploads the descriptors and draw arguments of a run of slots */
  upload(start: number, count: number) {
    const batchFloats = BATCH_VEC4S * 4;
    this.batches.bufferSubData(
      start * batchFloats * 4,
      this.batchData,
      start * batchFloats,
      count * batchFloats
    );
    const argsU32 = MAX_LODS * ARGS_U32;
    this.args.bufferSubData(start * argsU32 * 4, this.argsData, start * argsU32, count * argsU32);
  }
}

/**
 * Batch slots of a culler in one window, see CullPage.allocateBatches.
 *
 * @internal
 */
export interface CullBatchRun {
  window: CullWindow;
  start: number;
  count: number;
}

/**
 * Blocks of instance data culled together: one dispatch per view culls the batches of all of them
 * in one window, so the buffers it reads and writes hold the blocks of the whole page. Never grows
 * or moves, which would break the render bundles binding them.
 *
 * @internal
 */
export class CullPage {
  readonly capacity: number;
  /** Instance data of the blocks, each bound as the instance data of its draws */
  readonly src: GPUDataBuffer;
  /** Instance data left after culling, laid out as the source */
  readonly dst: GPUDataBuffer;
  /** Local bounds of the instances, by block then instance, see InstanceCuller.writeBounds */
  readonly bounds: GPUDataBuffer;
  readonly windows: CullWindow[];
  /** Free blocks, the lowest last */
  private readonly _free: number[];
  constructor(capacity: number) {
    const device = getDevice();
    this.capacity = capacity;
    // Dynamic keeps the CPU copy an upload is staged from, which a buffer this size would
    // otherwise allocate anew for each frame that writes to it
    this.src = device.createBuffer(capacity * INSTANCE_DATA_BYTES, {
      usage: 'uniform',
      storage: true,
      dynamic: true
    });
    this.dst = device.createBuffer(capacity * INSTANCE_DATA_BYTES, { usage: 'uniform', storage: true });
    this.bounds = device.createBuffer(capacity * BOUNDS_BYTES, {
      usage: 'uniform',
      storage: true,
      dynamic: true
    });
    this.windows = [];
    this._free = [];
    for (let i = capacity - 1; i >= 0; i--) {
      this._free.push(i);
    }
  }
  get full() {
    return this._free.length === 0;
  }
  allocateSlot() {
    return this._free.pop()!;
  }
  releaseSlot(slot: number) {
    this._free.push(slot);
  }
  /**
   * Takes a run of batch slots in the first window with room for count of them, or a new window,
   * as many as one window holds at most
   */
  allocateBatches(count: number): CullBatchRun {
    count = Math.min(count, WINDOW_BATCHES);
    for (const window of this.windows) {
      const start = window.allocate(count);
      if (start >= 0) {
        return { window, start, count };
      }
    }
    const window = new CullWindow(this);
    this.windows.push(window);
    return { window, start: window.allocate(count), count };
  }
}

/**
 * Block of instance data in the culling pool.
 *
 * @internal
 */
export interface CullSlot {
  page: CullPage;
  slot: number;
}

const pages: CullPage[] = [];

/**
 * Takes a block of instance data from the culling pool.
 *
 * @param near - Page of the blocks the new one is culled with, taken from when it has room
 * @internal
 */
export function allocateCullSlot(near?: Nullable<CullPage>): CullSlot {
  let page = near && !near.full ? near : pages.find((p) => !p.full);
  if (!page) {
    page = new CullPage(PAGE_CAPACITIES[Math.min(pages.length, PAGE_CAPACITIES.length - 1)]);
    pages.push(page);
  }
  return { page, slot: page.allocateSlot() };
}

/**
 * Gives a block of instance data back to the culling pool.
 *
 * @internal
 */
export function releaseCullSlot(slot: CullSlot) {
  slot.page.releaseSlot(slot.slot);
}
