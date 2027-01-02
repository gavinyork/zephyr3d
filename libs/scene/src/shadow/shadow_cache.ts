import type { Matrix4x4, Nullable } from '@zephyr3d/base';
import { AABB, Vector3 } from '@zephyr3d/base';
import type {
  BindGroup,
  FrameBuffer,
  GPUProgram,
  RenderStateSet,
  Texture2D,
  Texture2DArray,
  TextureFormat
} from '@zephyr3d/device';
import type { Scene } from '../scene/scene';
import type { SceneNode } from '../scene/scene_node';
import type { BatchGroup } from '../scene/batchgroup';
import type { ShadowCacheDrawMode, ShadowCacheRebuildReason } from './shadowmapper';
import { getDevice } from '../app/api';
import { drawFullscreenQuad } from '../render/fullscreenquad';

/**
 * Frames a node under 'auto' mobility has to go unchanged after a change before it is cached
 * again.
 */
export const SHADOW_CACHE_FRAMES_STATIC = 100;
/**
 * Frames the regions changed casters left or entered are kept for the caches to read. A cache
 * that has not looked for longer redraws whatever it holds.
 */
const DIRTY_LOG_FRAMES = 120;
/** Seconds a cache may go unused before its textures are released */
const CACHE_RELEASE_SECONDS = 2;
/** Bytes all the caches may take together; past it a light renders uncached */
const CACHE_BUDGET_BYTES = 150 * 1024 * 1024;

/** What the tracker knows of a caster it has seen change or drawn into a cache */
interface CasterState {
  /** Frame of the last change */
  lastChange: number;
  /** Drawn afresh every frame until it has gone unchanged for long enough */
  dynamic: boolean;
  /** World bounds the caster had when last drawn into a cached map, null if it is in none */
  baked: Nullable<AABB>;
}

interface DirtyRegion {
  serial: number;
  frame: number;
  box: AABB;
}

/**
 * Which shadow casters of a scene the lights caching their shadow maps hold in their caches, and
 * where the cached maps no longer match the scene.
 *
 * @remarks
 * A caster under 'auto' mobility that changes is drawn afresh every frame from then on, and the
 * region it was cached at is marked changed; once it has gone unchanged for
 * {@link SHADOW_CACHE_FRAMES_STATIC} frames, it is cached again where it is. A caster under
 * 'static' is cached at once where it is now; under 'movable' it is never cached. Casters that
 * move or deform by themselves are never cached under 'auto' either.
 *
 * @internal
 */
export class ShadowCasterTracker {
  private static readonly _trackers: WeakMap<Scene, ShadowCasterTracker> = new WeakMap();
  private readonly _states: WeakMap<SceneNode, CasterState>;
  private readonly _dynamic: Set<SceneNode>;
  private readonly _pending: Set<SceneNode>;
  private readonly _dirty: DirtyRegion[];
  private _serial: number;
  private _droppedSerial: number;
  private _frame: number;
  /** The tracker of a scene, created and hooked to it on first use */
  static get(scene: Scene) {
    let tracker = this._trackers.get(scene);
    if (!tracker) {
      tracker = new ShadowCasterTracker();
      this._trackers.set(scene, tracker);
      scene._shadowCasterTracker = tracker;
    }
    return tracker;
  }
  private constructor() {
    this._states = new WeakMap();
    this._dynamic = new Set();
    this._pending = new Set();
    this._dirty = [];
    this._serial = 0;
    this._droppedSerial = 0;
    this._frame = -1;
  }
  /** Serial of the latest changed region */
  get serial() {
    return this._serial;
  }
  /** Told by the scene that a node may cast a different shadow now */
  onNodeChanged(node: SceneNode) {
    this._pending.add(node);
  }
  /** Brings the cached states up to date with the changes of this frame; once per frame */
  update() {
    const frame = getDevice().frameInfo.frameCounter;
    if (frame === this._frame) {
      return;
    }
    this._frame = frame;
    for (const changed of this._pending) {
      const node = ShadowCasterTracker.casterOf(changed);
      let state = this._states.get(node);
      if (!state) {
        state = { lastChange: frame, dynamic: false, baked: null };
        this._states.set(node, state);
      }
      state.lastChange = frame;
      // Whatever the cached maps hold of it is stale
      if (state.baked) {
        this.markChanged(state.baked);
        state.baked = null;
      }
      const mobility = node.shadowMobility;
      if (mobility === 'auto') {
        state.dynamic = true;
        this._dynamic.add(node);
      } else {
        state.dynamic = false;
        this._dynamic.delete(node);
        if (mobility === 'static') {
          this.markChangedAt(node);
        }
      }
    }
    this._pending.clear();
    // Cached again once they have stayed put long enough
    for (const node of this._dynamic) {
      const state = this._states.get(node);
      if (!state || node.disposed) {
        this._dynamic.delete(node);
        continue;
      }
      if (frame - state.lastChange > SHADOW_CACHE_FRAMES_STATIC) {
        state.dynamic = false;
        this._dynamic.delete(node);
        if (this.isCached(node)) {
          this.markChangedAt(node);
        }
      }
    }
    while (this._dirty.length > 0 && frame - this._dirty[0].frame > DIRTY_LOG_FRAMES) {
      this._droppedSerial = this._dirty.shift()!.serial;
    }
  }
  /**
   * Whether the cached shadow maps hold the caster, or it is to be drawn afresh every frame. A mesh
   * of a batch group is drawn with the group, so the group decides for it.
   */
  isCached(node: SceneNode) {
    const caster = ShadowCasterTracker.casterOf(node);
    switch (caster.shadowMobility) {
      case 'movable':
        return false;
      case 'static':
        return true;
      default:
        return !ShadowCasterTracker.movesOnItsOwn(caster) && !this._states.get(caster)?.dynamic;
    }
  }
  /** Told that a caster was drawn into a cached map */
  markBaked(node: SceneNode) {
    const box = node.getWorldBoundingVolume()?.toAABB();
    if (!box) {
      return;
    }
    let state = this._states.get(node);
    if (!state) {
      state = { lastChange: -Infinity, dynamic: false, baked: null };
      this._states.set(node, state);
    }
    if (state.baked) {
      state.baked.extend(box.minPoint);
      state.baked.extend(box.maxPoint);
    } else {
      state.baked = new AABB(box);
    }
  }
  /**
   * The regions changed since a serial that overlap a cached map, or null if the regions reaching
   * that far back have been dropped
   *
   * @param serial - Serial the cached map was checked against last
   * @param overlaps - Whether a world box overlaps the cached map
   */
  changedSince(serial: number, overlaps: (box: AABB) => boolean): Nullable<AABB[]> {
    if (serial < this._droppedSerial) {
      return null;
    }
    const boxes: AABB[] = [];
    for (let i = this._dirty.length - 1; i >= 0 && this._dirty[i].serial > serial; i--) {
      if (overlaps(this._dirty[i].box)) {
        boxes.push(this._dirty[i].box);
      }
    }
    return boxes;
  }
  private markChangedAt(node: SceneNode) {
    if (ShadowCasterTracker.castsShadow(node) && node.attached && !node.hidden) {
      const box = node.getWorldBoundingVolume()?.toAABB();
      if (box) {
        this.markChanged(box);
      }
    }
  }
  private markChanged(box: AABB) {
    this._dirty.push({ serial: ++this._serial, frame: this._frame, box: new AABB(box) });
  }
  /** The node drawn for a changed node: meshes of a batch group are drawn by the group */
  private static casterOf(node: SceneNode): SceneNode {
    return node.batchGroupAbove ?? node;
  }
  /** Whether a node draws into shadow maps, so that the regions it enters need redrawing */
  private static castsShadow(node: SceneNode) {
    if (node.isBatchGroup()) {
      return true;
    }
    if (node.isMesh() || node.isHair() || node.isClipmapTerrain() || node.isMSDFText()) {
      return node.castShadow;
    }
    return false;
  }
  /** Whether the shape or place of a caster changes by itself, so that it is never cached under 'auto' */
  private static movesOnItsOwn(node: SceneNode): boolean {
    if (node.isMesh()) {
      return node.movesOnItsOwn() || !!node.material?.coreMaterial.displacesVertices();
    }
    if (node.isBatchGroup()) {
      // The group is drawn as one: drawn every frame if any of its meshes moves by itself
      let entry = ShadowCasterTracker._groupMoves.get(node);
      if (!entry || entry.tag !== node.changeTag) {
        let moves = false;
        node.iterate((child) => {
          moves ||= child.isMesh() && ShadowCasterTracker.movesOnItsOwn(child);
          return moves;
        });
        entry = { tag: node.changeTag, moves };
        ShadowCasterTracker._groupMoves.set(node, entry);
      }
      return entry.moves;
    }
    return node.isHair();
  }
  /** Whether a batch group holds a mesh moving by itself, as of the group's change tag */
  private static readonly _groupMoves = new WeakMap<BatchGroup, { tag: number; moves: boolean }>();
}

/**
 * The cached state of one cascade.
 *
 * @remarks
 * A cascade covers a square window of the light's view, `size` texels a side, on a grid of texels
 * fixed in the world: texel (i, j) spans light space x from i to i + 1 texel sizes and y likewise,
 * so a window is named by the texel at its lower left corner. Depth is measured from a plane fixed
 * across the light at the anchor depth, so a window can move without the depths it holds changing.
 *
 * The cached map is addressed toroidally: the texel at world (i, j) is kept at
 * ((i - ringX) mod size, (j - ringY) mod size), so the part of the window a move keeps stays where it
 * is and only what the move uncovers is drawn. The frame map holds the window as it is, the cached
 * map with the casters not cached drawn over it.
 *
 * @internal
 */
export interface CachedCascade {
  valid: boolean;
  /** Light direction the cached map was drawn along */
  readonly direction: Vector3;
  /** Half the side of the window in world units */
  halfExtent: number;
  /** Radius of the cascade's bounds the window was sized for */
  radius: number;
  /** Near and far planes of the light's projection, measured from the anchor depth */
  near: number;
  far: number;
  /** Light space depth of the plane depths are measured from */
  anchorZ: number;
  /** World texel held at texel (0, 0) of the cached map */
  ringX: number;
  ringY: number;
  /** World texel at the lower left corner of the window the cached map and the frame map hold */
  windowX: number;
  windowY: number;
  /** Serial of the changed regions the cached map has been checked against */
  serial: number;
  /** Whether the layer of the frame map holds the cached map, but for {@link CachedCascade.frameDirty} */
  frameValid: boolean;
  /**
   * World texels, [minX, minY, maxX, maxY) the casters not cached were drawn over last in the frame
   * map, null if none were
   */
  frameDirty: Nullable<number[]>;
  /** Frame counter of the frame the cascade was drawn in the last time, -1 if never */
  drawnFrame: number;
  /** How it was drawn then */
  drawnMode: ShadowCacheDrawMode;
  /** Why it was drawn whole then, null if it was not */
  drawnReason: Nullable<ShadowCacheRebuildReason>;
  /**
   * Rectangles of the window the cached casters were drawn into then, [minX, minY, maxX, maxY) in
   * texels from its lower left corner
   */
  drawnCached: number[][];
  /**
   * Rectangles of the window the casters not cached were drawn into then, or the cached map was
   * brought back into for them, likewise
   */
  drawnMovable: number[][];
  /** Frames the cascade has been drawn in, by how */
  readonly frames: Record<ShadowCacheDrawMode, number>;
  /** Frames it has been drawn whole in, by why */
  readonly rebuilds: Record<ShadowCacheRebuildReason, number>;
}

/**
 * The shadow map of a directional light's static casters, cascade by cascade, kept across frames
 * for one camera, with the shadow map the light renders into for that camera.
 *
 * @remarks
 * The shadow map rendered is kept too: it holds the cached map with the casters not cached drawn
 * over it, so a frame only has to bring back the cached map where those were drawn the frame
 * before, rather than all of it.
 *
 * @internal
 */
export class CascadedShadowCache {
  private static _totalBytes = 0;
  /** Every cache not yet released, of every light */
  private static readonly _live = new Set<CascadedShadowCache>();
  readonly size: number;
  readonly numCascades: number;
  readonly format: TextureFormat;
  readonly depth: Texture2DArray;
  readonly framebuffer: FrameBuffer;
  /**
   * The shadow map the light renders into for the camera: a 2D texture for a single cascade, as
   * an uncached light would render into
   */
  readonly frame: Texture2D | Texture2DArray;
  readonly frameFramebuffer: FrameBuffer;
  readonly cascades: CachedCascade[];
  /** The casters that let a part of the light pass and are still there, see ShadowImpl.partialCasters */
  readonly partialCasters: Set<SceneNode>;
  private readonly _bytes: number;
  private _disposed: boolean;
  lastUsed: number;
  private constructor(size: number, numCascades: number, format: TextureFormat, bytes: number) {
    const device = getDevice();
    this.size = size;
    this.numCascades = numCascades;
    this.partialCasters = new Set();
    this.format = format;
    this.depth = device.createTexture2DArray(format, size, size, numCascades, { mipmapping: false })!;
    this.depth.name = 'CachedShadowMap';
    this.framebuffer = device.createFrameBuffer([], this.depth);
    this.frame =
      numCascades > 1
        ? device.createTexture2DArray(format, size, size, numCascades, { mipmapping: false })!
        : device.createTexture2D(format, size, size, { mipmapping: false })!;
    this.frame.name = 'CachedShadowMapFrame';
    this.frameFramebuffer = device.createFrameBuffer([], this.frame);
    this.cascades = [];
    for (let i = 0; i < numCascades; i++) {
      this.cascades.push({
        valid: false,
        direction: new Vector3(),
        halfExtent: 0,
        radius: 0,
        near: 0,
        far: 0,
        anchorZ: 0,
        ringX: 0,
        ringY: 0,
        windowX: 0,
        windowY: 0,
        serial: 0,
        frameValid: false,
        frameDirty: null,
        drawnFrame: -1,
        drawnMode: 'rebuilt',
        drawnReason: null,
        drawnCached: [],
        drawnMovable: [],
        frames: { kept: 0, scrolled: 0, updated: 0, rebuilt: 0 },
        rebuilds: { new: 0, projection: 0, depth: 0, move: 0, changes: 0, history: 0 }
      });
    }
    this._bytes = bytes;
    this._disposed = false;
    this.lastUsed = 0;
    CascadedShadowCache._totalBytes += bytes;
    CascadedShadowCache._live.add(this);
  }
  /**
   * A cache of the given layout, or null if it would not fit the budget
   *
   * @param now - Current time in milliseconds, against which the caches gone unused are found
   */
  static create(size: number, numCascades: number, format: TextureFormat, now: number) {
    // The cached map and the frame map
    const bytes = 2 * size * size * numCascades * (format === 'd16' ? 2 : 4);
    CascadedShadowCache.releaseExpired(now);
    if (CascadedShadowCache._totalBytes + bytes > CACHE_BUDGET_BYTES) {
      return null;
    }
    return new CascadedShadowCache(size, numCascades, format, bytes);
  }
  /**
   * Releases the caches of every light gone unused for a while. A light's own caches are not only
   * released by the light: one that no longer renders shadows, having stopped casting them or left
   * the scene, would otherwise keep them for good.
   *
   * @param now - Current time in milliseconds
   */
  static releaseExpired(now: number) {
    for (const cache of CascadedShadowCache._live) {
      if (cache.expired(now)) {
        cache.dispose();
      }
    }
  }
  /** Whether the cache was released, by its light or to make room for another light's */
  get disposed() {
    return this._disposed;
  }
  /** Whether the cache has the given layout */
  matches(size: number, numCascades: number, format: TextureFormat) {
    return this.size === size && this.numCascades === numCascades && this.format === format;
  }
  /** Whether the cache has gone unused for long enough to be released */
  expired(now: number) {
    return now - this.lastUsed > CACHE_RELEASE_SECONDS * 1000;
  }
  dispose() {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    this.framebuffer.dispose();
    this.depth.dispose();
    this.frameFramebuffer.dispose();
    this.frame.dispose();
    CascadedShadowCache._totalBytes -= this._bytes;
    CascadedShadowCache._live.delete(this);
  }
}

/** Texels kept around the casters a rectangle is worked out for, for rounding and caster bias */
const RECT_MARGIN_TEXELS = 2;

/**
 * Extends a bound, [minX, minY, maxX, maxY) in texels of a cascade's window counted from its lower
 * left corner (light space x and y), to the texels a world box covers, with a margin of texels
 * around, clamped to the window
 *
 * @param box - World box
 * @param viewProjection - View projection the cascade is drawn with
 * @param size - Side of the window in texels
 * @param bound - Bound to extend
 * @internal
 */
export function extendCascadeTexels(box: AABB, viewProjection: Matrix4x4, size: number, bound: number[]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const p = tmpCorner;
  for (let i = 0; i < 8; i++) {
    p.setXYZ(
      i & 1 ? box.maxPoint.x : box.minPoint.x,
      i & 2 ? box.maxPoint.y : box.minPoint.y,
      i & 4 ? box.maxPoint.z : box.minPoint.z
    );
    viewProjection.transformPointAffine(p, p);
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  if (maxX < -1 || minX > 1 || maxY < -1 || minY > 1) {
    return;
  }
  const margin = RECT_MARGIN_TEXELS;
  bound[0] = Math.min(bound[0], Math.max(0, Math.floor(((minX + 1) / 2) * size) - margin));
  bound[1] = Math.min(bound[1], Math.max(0, Math.floor(((minY + 1) / 2) * size) - margin));
  bound[2] = Math.max(bound[2], Math.min(size, Math.ceil(((maxX + 1) / 2) * size) + margin));
  bound[3] = Math.max(bound[3], Math.min(size, Math.ceil(((maxY + 1) / 2) * size) + margin));
}

/**
 * The scissor rectangle, [x, y, width, height], of a rectangle of texels of a cascade's window,
 * [minX, minY, maxX, maxY) counted from its lower left corner
 *
 * @param rect - Rectangle of texels
 * @param size - Side of the window in texels
 * @param flip - Whether the shadow pass flips clip space y, as rendering to a texture on WebGPU
 *   does: scissor rectangles count rows from the bottom, where a flipped pass puts the top of the
 *   window
 * @internal
 */
export function cascadeTexelsToScissor(rect: ArrayLike<number>, size: number, flip: boolean) {
  return [rect[0], flip ? size - rect[3] : rect[1], rect[2] - rect[0], rect[3] - rect[1]];
}

/**
 * Calls back with the pieces a rectangle of texels of a window falls into in a toroidally
 * addressed map, the window's texel (x, y) being kept at ((x + offsetX) mod size, (y + offsetY) mod
 * size): up to four rectangles [minX, minY, maxX, maxY) of the map
 *
 * @param rect - Rectangle of texels of the window, within it
 * @param offsetX - Where column 0 of the window is kept, in [0, size)
 * @param offsetY - Where row 0 of the window is kept, in [0, size)
 * @param size - Side of the window and the map in texels
 * @param callback - Called with each piece
 * @internal
 */
export function forEachRingPiece(
  rect: ArrayLike<number>,
  offsetX: number,
  offsetY: number,
  size: number,
  callback: (piece: number[]) => void
) {
  const spansX = ringSpans(rect[0], rect[2], offsetX, size);
  const spansY = ringSpans(rect[1], rect[3], offsetY, size);
  for (let i = 0; i < spansY.length; i += 2) {
    for (let j = 0; j < spansX.length; j += 2) {
      callback([spansX[j], spansY[i], spansX[j + 1], spansY[i + 1]]);
    }
  }
}
/** Where a span of a window, [min, max), is kept in a ring: one or two spans */
function ringSpans(min: number, max: number, offset: number, size: number) {
  if (max <= min) {
    return [];
  }
  const start = (min + offset) % size;
  const end = start + (max - min);
  return end <= size ? [start, end] : [start, size, 0, end - size];
}

/**
 * Integer modulo whose result is in [0, n) for negative operands too
 * @internal
 */
export function modulo(a: number, n: number) {
  return ((a % n) + n) % n;
}

/**
 * Whether a world box overlaps the area a cascade's map covers, seen from the light: along the
 * light every caster counts, the shadow pass clamps the depth of those before the near plane
 *
 * @internal
 */
export function boxOverlapsCascade(box: AABB, viewProjection: Matrix4x4) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const p = tmpCorner;
  for (let i = 0; i < 8; i++) {
    p.setXYZ(
      i & 1 ? box.maxPoint.x : box.minPoint.x,
      i & 2 ? box.maxPoint.y : box.minPoint.y,
      i & 4 ? box.maxPoint.z : box.minPoint.z
    );
    viewProjection.transformPointAffine(p, p);
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  return maxX >= -1 && minX <= 1 && maxY >= -1 && minY <= 1;
}
const tmpCorner = new Vector3();

/** Copying programs, reading from an array of maps and from a single map */
const copyPrograms: [Nullable<CopyProgram>, Nullable<CopyProgram>] = [null, null];
let copyRenderStates: Nullable<RenderStateSet> = null;
const copyOffset = new Int32Array(4);

interface CopyProgram {
  program: GPUProgram;
  bindGroup: BindGroup;
}

function getCopyProgram(array: boolean): CopyProgram {
  const device = getDevice();
  let copy = copyPrograms[array ? 0 : 1];
  if (!copy) {
    // WebGL2 has no depth sampler type that allows a non-comparison read: a depth texture bound
    // to a plain float sampler with compare mode off returns its depth in .r
    const webgpu = device.type === 'webgpu';
    const program = device.buildRenderProgram({
      label: array ? 'CachedShadowCopy' : 'CachedShadowCopy2D',
      vertex(pb) {
        this.$inputs.pos = pb.vec2().attrib('position');
        pb.main(function () {
          this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
        });
      },
      fragment(pb) {
        if (array) {
          this.srcDepth = webgpu
            ? pb.tex2DArrayShadow().uniform(0).noSampler()
            : pb.tex2DArray().sampleType('unfilterable-float').uniform(0);
          this.srcLayer = pb.int().uniform(0);
        } else {
          this.srcDepth = webgpu
            ? pb.tex2DShadow().uniform(0).noSampler()
            : pb.tex2D().sampleType('unfilterable-float').uniform(0);
        }
        // (column copied to column 0, row copied to row 0, side of the maps, unused)
        this.srcOffset = pb.ivec4().uniform(0);
        // Depth written instead of a copy, negative to copy
        this.fillDepth = pb.float().uniform(0);
        this.$outputs.color = pb.vec4();
        pb.main(function () {
          this.$if(pb.greaterThanEqual(this.fillDepth, 0), function () {
            this.$builtins.fragDepth = this.fillDepth;
          }).$else(function () {
            this.$l.texel = pb.mod(
              pb.add(pb.ivec2(this.$builtins.fragCoord.xy), this.srcOffset.xy),
              pb.ivec2(this.srcOffset.z)
            );
            this.$l.depth = array
              ? pb.textureArrayLoad(this.srcDepth, this.texel, this.srcLayer, 0)
              : pb.textureLoad(this.srcDepth, this.texel, 0);
            this.$builtins.fragDepth = webgpu ? this.depth : this.depth.x;
          });
          this.$outputs.color = pb.vec4(0);
        });
      }
    })!;
    copy = { program, bindGroup: device.createBindGroup(program.bindGroupLayouts[0]) };
    copyPrograms[array ? 0 : 1] = copy;
  }
  return copy;
}

/** Draws the copying quad: copies from a map with an offset, or writes a depth if fill is not negative */
function drawShadowDepthQuad(
  source: Texture2D | Texture2DArray,
  layer: number,
  offsetX: number,
  offsetY: number,
  size: number,
  fill: number
) {
  const device = getDevice();
  const array = source.isTexture2DArray();
  const { program, bindGroup } = getCopyProgram(array);
  if (!copyRenderStates) {
    copyRenderStates = device.createRenderStateSet();
    copyRenderStates.useRasterizerState().setCullMode('none');
    copyRenderStates.useDepthState().enableTest(true).enableWrite(true).setCompareFunc('always');
  }
  bindGroup.setTexture('srcDepth', source);
  if (array) {
    bindGroup.setValue('srcLayer', layer);
  }
  copyOffset[0] = offsetX;
  copyOffset[1] = offsetY;
  copyOffset[2] = size;
  bindGroup.setValue('srcOffset', copyOffset);
  bindGroup.setValue('fillDepth', fill);
  device.setProgram(program);
  device.setBindGroup(0, bindGroup);
  drawFullscreenQuad(copyRenderStates);
}

/**
 * Copies one layer of a cascade's shadow map to the depth attachment of the current framebuffer,
 * a map of the same size, within the current scissor rectangle: texel (x, y) of the target takes
 * texel ((x + offsetX) mod size, (y + offsetY) mod size) of the source.
 *
 * @param source - Map to copy from, not the target
 * @param layer - Layer of the source to copy
 * @param offsetX - Column of the source copied to column 0, in [0, size)
 * @param offsetY - Row of the source copied to row 0, in [0, size)
 * @param size - Side of the maps in texels
 * @internal
 */
export function copyShadowDepth(
  source: Texture2D | Texture2DArray,
  layer: number,
  offsetX: number,
  offsetY: number,
  size: number
) {
  drawShadowDepthQuad(source, layer, offsetX, offsetY, size, -1);
}

/**
 * Sets the depth attachment of the current framebuffer to a depth within the current scissor
 * rectangle, as clearing would but for the rectangle only: a render pass clears the whole
 * attachment whatever the scissor rectangle.
 *
 * @param unbound - A shadow map that is not the target, bound but not read
 * @param depth - Depth to write, in [0, 1]
 * @internal
 */
export function fillShadowDepth(unbound: Texture2D | Texture2DArray, depth: number) {
  drawShadowDepthQuad(unbound, 0, 0, 0, 1, depth);
}
