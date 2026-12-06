import type { Nullable } from '@zephyr3d/base';
import { AABB, Matrix4x4, Vector3 } from '@zephyr3d/base';
import type {
  BindGroup,
  FrameBuffer,
  GPUProgram,
  RenderStateSet,
  Texture2DArray,
  TextureFormat
} from '@zephyr3d/device';
import type { Scene } from '../scene/scene';
import type { SceneNode } from '../scene/scene_node';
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
  /** Whether the cached shadow maps hold the caster, or it is to be drawn afresh every frame */
  isCached(node: SceneNode) {
    switch (node.shadowMobility) {
      case 'movable':
        return false;
      case 'static':
        return true;
      default:
        return !ShadowCasterTracker.movesOnItsOwn(node) && !this._states.get(node)?.dynamic;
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
   * Whether a region changed since a serial overlaps a cached map, or the regions reaching that
   * far back have been dropped
   *
   * @param serial - Serial the cached map was checked against last
   * @param overlaps - Whether a world box overlaps the cached map
   */
  changedSince(serial: number, overlaps: (box: AABB) => boolean) {
    if (serial < this._droppedSerial) {
      return true;
    }
    for (let i = this._dirty.length - 1; i >= 0 && this._dirty[i].serial > serial; i--) {
      if (overlaps(this._dirty[i].box)) {
        return true;
      }
    }
    return false;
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
  private static casterOf(node: SceneNode) {
    for (let p = node.parent; p; p = p.parent) {
      if (p.isBatchGroup()) {
        return p;
      }
    }
    return node;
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
  private static movesOnItsOwn(node: SceneNode) {
    if (node.isMesh()) {
      return node.movesOnItsOwn() || !!node.material?.coreMaterial.displacesVertices();
    }
    return node.isHair();
  }
}

/** The cached state of one cascade */
interface CachedCascade {
  valid: boolean;
  /** View projection the cached map was drawn with */
  viewProjection: Matrix4x4;
  /** Serial of the changed regions the cached map has been checked against */
  serial: number;
  /** Whether the layer of the frame map holds the cached map, but for {@link CachedCascade.frameDirty} */
  frameValid: boolean;
  /**
   * Scissor rectangle of the frame map layer the casters not cached were drawn over last, null if
   * none were
   */
  frameDirty: Nullable<number[]>;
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
  readonly size: number;
  readonly numCascades: number;
  readonly format: TextureFormat;
  readonly depth: Texture2DArray;
  readonly framebuffer: FrameBuffer;
  /** The shadow map the light renders into for the camera */
  readonly frame: Texture2DArray;
  readonly frameFramebuffer: FrameBuffer;
  readonly cascades: CachedCascade[];
  private readonly _bytes: number;
  lastUsed: number;
  private constructor(size: number, numCascades: number, format: TextureFormat, bytes: number) {
    const device = getDevice();
    this.size = size;
    this.numCascades = numCascades;
    this.format = format;
    this.depth = device.createTexture2DArray(format, size, size, numCascades, { mipmapping: false })!;
    this.depth.name = 'CachedShadowMap';
    this.framebuffer = device.createFrameBuffer([], this.depth);
    this.frame = device.createTexture2DArray(format, size, size, numCascades, { mipmapping: false })!;
    this.frame.name = 'CachedShadowMapFrame';
    this.frameFramebuffer = device.createFrameBuffer([], this.frame);
    this.cascades = [];
    for (let i = 0; i < numCascades; i++) {
      this.cascades.push({
        valid: false,
        viewProjection: new Matrix4x4(),
        serial: 0,
        frameValid: false,
        frameDirty: null
      });
    }
    this._bytes = bytes;
    this.lastUsed = 0;
    CascadedShadowCache._totalBytes += bytes;
  }
  /** A cache of the given layout, or null if it would not fit the budget */
  static create(size: number, numCascades: number, format: TextureFormat) {
    // The cached map and the frame map
    const bytes = 2 * size * size * numCascades * (format === 'd16' ? 2 : 4);
    if (CascadedShadowCache._totalBytes + bytes > CACHE_BUDGET_BYTES) {
      return null;
    }
    return new CascadedShadowCache(size, numCascades, format, bytes);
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
    this.framebuffer.dispose();
    this.depth.dispose();
    this.frameFramebuffer.dispose();
    this.frame.dispose();
    CascadedShadowCache._totalBytes -= this._bytes;
  }
}

/**
 * Extends a scissor bound, [minX, minY, maxX, maxY] in texels, to the texels a world box covers
 * in a cascade's map, with a margin of texels around
 *
 * @param box - World box
 * @param viewProjection - View projection the cascade is drawn with
 * @param size - Size of the map in texels
 * @param flip - Whether the shadow pass flips clip space y, as rendering to a texture on WebGPU does
 * @param bound - Bound to extend
 * @internal
 */
export function extendCascadeScissor(
  box: AABB,
  viewProjection: Matrix4x4,
  size: number,
  flip: boolean,
  bound: number[]
) {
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
  // Scissor rectangles count rows from the bottom; a flipped pass puts clip space +y there
  const y0 = flip ? -maxY : minY;
  const y1 = flip ? -minY : maxY;
  const margin = SCISSOR_MARGIN_TEXELS;
  bound[0] = Math.min(bound[0], Math.max(0, Math.floor(((minX + 1) / 2) * size) - margin));
  bound[1] = Math.min(bound[1], Math.max(0, Math.floor(((y0 + 1) / 2) * size) - margin));
  bound[2] = Math.max(bound[2], Math.min(size, Math.ceil(((maxX + 1) / 2) * size) + margin));
  bound[3] = Math.max(bound[3], Math.min(size, Math.ceil(((y1 + 1) / 2) * size) + margin));
}
/** Texels kept around the casters drawn over a frame map, for rounding and caster bias */
const SCISSOR_MARGIN_TEXELS = 2;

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

let copyProgram: Nullable<GPUProgram> = null;
let copyBindGroup: Nullable<BindGroup> = null;
let copyRenderStates: Nullable<RenderStateSet> = null;

/**
 * Copies one layer of a cached shadow map to the same texels of the depth attachment of the
 * current framebuffer, which must have the cached map's size, within the current scissor
 * rectangle.
 *
 * @internal
 */
export function copyCachedShadowDepth(source: Texture2DArray, layer: number) {
  const device = getDevice();
  if (!copyProgram) {
    // WebGL2 has no depth sampler type that allows a non-comparison read: a depth texture bound
    // to a plain float sampler with compare mode off returns its depth in .r
    const webgpu = device.type === 'webgpu';
    copyProgram = device.buildRenderProgram({
      label: 'CachedShadowCopy',
      vertex(pb) {
        this.$inputs.pos = pb.vec2().attrib('position');
        pb.main(function () {
          this.$builtins.position = pb.vec4(this.$inputs.pos, 0, 1);
        });
      },
      fragment(pb) {
        this.srcDepth = webgpu
          ? pb.tex2DArrayShadow().uniform(0).noSampler()
          : pb.tex2DArray().sampleType('unfilterable-float').uniform(0);
        this.srcLayer = pb.int().uniform(0);
        this.$outputs.color = pb.vec4();
        pb.main(function () {
          this.$l.texel = pb.ivec2(this.$builtins.fragCoord.xy);
          this.$l.depth = pb.textureArrayLoad(this.srcDepth, this.texel, this.srcLayer, 0);
          this.$builtins.fragDepth = webgpu ? this.depth : this.depth.x;
          this.$outputs.color = pb.vec4(0);
        });
      }
    })!;
    copyBindGroup = device.createBindGroup(copyProgram.bindGroupLayouts[0]);
    copyRenderStates = device.createRenderStateSet();
    copyRenderStates.useRasterizerState().setCullMode('none');
    copyRenderStates.useDepthState().enableTest(true).enableWrite(true).setCompareFunc('always');
  }
  copyBindGroup!.setTexture('srcDepth', source);
  copyBindGroup!.setValue('srcLayer', layer);
  device.setProgram(copyProgram);
  device.setBindGroup(0, copyBindGroup!);
  drawFullscreenQuad(copyRenderStates!);
}
