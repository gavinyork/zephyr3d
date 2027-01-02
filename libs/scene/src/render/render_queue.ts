import type { Nullable, Vector4 } from '@zephyr3d/base';
import { Disposable, objectKeys, Vector3 } from '@zephyr3d/base';
import type { Camera } from '../camera/camera';
import type { BatchDrawable, Drawable } from './drawable';
import type { DirectionalLight, PunctualLight } from '../scene/light';
import type { Water } from '../scene/water';
import type { RenderPass } from '.';
import { QUEUE_TRANSPARENT, RENDER_PASS_TYPE_SHADOWMAP } from '../values';
import type { BindGroup, BindGroupLayout } from '@zephyr3d/device';
import { ProgramBuilder } from '@zephyr3d/device';
import type { Material } from '../material';
import { ShaderHelper } from '../material';
import { RenderBundleWrapper } from './renderbundle_wrapper';
import { getDevice } from '../app/api';
import { InstanceCuller } from './instance_culling';
import type { InstanceCullingDraw } from './instance_culling';
import { allocateCullSlot, INSTANCE_DATA_BYTES, releaseCullSlot } from './instance_culling_pool';
import type { CullSlot } from './instance_culling_pool';

/** @public */
export type CachedBindGroup = {
  bindGroup: BindGroup;
  buffer: Float32Array;
  offset: number;
  dirty: boolean;
  /** @internal Block of the culling pool the instance data lives in, see InstanceCuller */
  cullSlot?: Nullable<CullSlot>;
};

const maxBufferSizeInFloats = 65536 / 4;

/**
 * Instance bind group allocator
 * @public
 */
export class InstanceBindGroupAllocator extends Disposable {
  private static _instanceBindGroupLayout: Nullable<BindGroupLayout> = null;
  _bindGroupList: CachedBindGroup[] = [];
  private _allocFrameStamp: number;
  private readonly _pooled: boolean;
  /**
   * @param pooled - Whether the instance data lives in the shared blocks GPU instance culling
   *   reads, see InstanceCuller. Internal.
   */
  constructor(pooled = false) {
    super();
    this._allocFrameStamp = -1;
    this._bindGroupList = [];
    this._pooled = pooled;
  }
  allocateInstanceBindGroup(framestamp: number, sizeInFloats: number) {
    // Reset if render frame changed
    if (this._allocFrameStamp !== framestamp) {
      this._allocFrameStamp = framestamp;
      for (const k of this._bindGroupList) {
        k.offset = 0;
      }
    }
    for (const k of this._bindGroupList) {
      if (k.offset + sizeInFloats <= maxBufferSizeInFloats) {
        k.dirty = true;
        return k;
      }
    }
    if (!InstanceBindGroupAllocator._instanceBindGroupLayout) {
      const buildInfo = new ProgramBuilder(getDevice()).buildRender({
        vertex(pb) {
          this[ShaderHelper.getInstanceDataUniformName()] = pb.vec4[65536 >> 4]().uniformBuffer(3);
          pb.main(function () {});
        },
        fragment(pb) {
          pb.main(function () {});
        }
      });
      InstanceBindGroupAllocator._instanceBindGroupLayout = buildInfo[2][3];
    }
    const bindGroup: CachedBindGroup = {
      bindGroup: getDevice().createBindGroup(InstanceBindGroupAllocator._instanceBindGroupLayout),
      buffer: new Float32Array(maxBufferSizeInFloats),
      offset: 0,
      dirty: true,
      cullSlot: null
    };
    if (this._pooled) {
      // Next to the blocks taken before, so the batches of the queue are culled together
      const last = this._bindGroupList[this._bindGroupList.length - 1];
      const cullSlot = allocateCullSlot(last?.cullSlot?.page);
      bindGroup.bindGroup.setBuffer(
        ShaderHelper.getInstanceDataUniformName(),
        cullSlot.page.src,
        0,
        cullSlot.slot * INSTANCE_DATA_BYTES,
        INSTANCE_DATA_BYTES
      );
      bindGroup.cullSlot = cullSlot;
    }
    this._bindGroupList.push(bindGroup);
    return bindGroup;
  }
  /** Reset all allocations so the owned bind groups can be reused. */
  reset() {
    this._allocFrameStamp = -1;
    for (const allocation of this._bindGroupList) {
      allocation.offset = 0;
      allocation.dirty = true;
    }
  }
  /** Release all bind groups owned by this allocator. */
  protected onDispose() {
    super.onDispose();
    for (const allocation of this._bindGroupList) {
      allocation.bindGroup.dispose();
      if (allocation.cullSlot) {
        releaseCullSlot(allocation.cullSlot);
        allocation.cullSlot = null;
      }
    }
    this._bindGroupList.length = 0;
  }
}

const defaultInstanceBindGroupAlloator = new InstanceBindGroupAllocator();
const tmpDrawablePos = new Vector3();
const tmpCullers: InstanceCuller[] = [];

/**
 * Instance data
 * @public
 */
export interface InstanceData {
  bindGroup: CachedBindGroup;
  stride: number;
  offset: number;
  numInstances: number;
  /** Indirect draw of the instances left after GPU culling, see {@link InstanceCuller} */
  culled?: Nullable<InstanceCullingDraw>;
}

/**
 * Render queue item
 * @public
 */
export interface RenderQueueItem {
  drawable: Drawable;
  /**
   * Always 0: lists are kept in material order, and transparent items are sorted with the camera
   * position they are drawn from (see {@link RenderQueue.sortTransparentItems})
   * @deprecated Not filled in, and to be removed
   */
  sortDistance: number;
  instanceColor?: Vector4;
  instanceData: Nullable<InstanceData>;
  /** Level of detail of the drawable's primitive, chosen when it was culled */
  lod?: number;
}

/**
 * Render item list information
 * @public
 */
export interface RenderItemListInfo {
  itemList: RenderQueueItem[];
  renderBundle?: RenderBundleWrapper;
  skinItemList: RenderQueueItem[];
  skinRenderBundle?: RenderBundleWrapper;
  morphItemList: RenderQueueItem[];
  morphRenderBundle?: RenderBundleWrapper;
  skinAndMorphItemList: RenderQueueItem[];
  skinAndMorphRenderBundle?: RenderBundleWrapper;
  instanceItemList: RenderQueueItem[];
  instanceRenderBundle?: RenderBundleWrapper;
  /** Batches of skinned meshes, each instance reading its own palette from the skin palette atlas */
  skinInstanceItemList: RenderQueueItem[];
  skinInstanceRenderBundle?: RenderBundleWrapper;
  instanceList: Record<string, BatchDrawable[]>;
  /** Level of detail of each instance list, by the same key */
  instanceLods: Record<string, number>;
  materialList: Set<Material>;
  /**
   * Materials the items of each item list above draw with, by the list. Each kind of item draws
   * with shader flags of its own, so a material is applied for the kinds it has items in.
   * See {@link getItemListMaterials}.
   */
  itemMaterials: Map<RenderQueueItem[], Set<Material>>;
  renderQueue: RenderQueue;
}

/**
 * Gets the materials the items of an item list of a render item list info draw with.
 *
 * @remarks
 * A render queue records them as it inserts the items. A list put together by other means has
 * them gathered from its items the first time they are asked for, so it must not change after.
 *
 * @param info - The render item list info that holds the list
 * @param items - One of the item lists of the info
 * @returns The core materials of the items
 * @internal
 */
export function getItemListMaterials(info: RenderItemListInfo, items: RenderQueueItem[]): Set<Material> {
  let materials = info.itemMaterials.get(items);
  if (!materials) {
    materials = new Set();
    for (const item of items) {
      const material = item.drawable.getMaterial()?.coreMaterial;
      if (material) {
        materials.add(material);
      }
    }
    info.itemMaterials.set(items, materials);
  }
  return materials;
}

function addItemListMaterial(info: RenderItemListInfo, items: RenderQueueItem[], material: Material) {
  let materials = info.itemMaterials.get(items);
  if (!materials) {
    materials = new Set();
    info.itemMaterials.set(items, materials);
  }
  materials.add(material);
}

/**
 * Render item list bundle
 * @public
 */
export interface RenderItemListBundle {
  lit: RenderItemListInfo[];
  unlit: RenderItemListInfo[];
}

/**
 * Item list of render queue
 * @public
 */
export interface RenderItemList {
  opaque: RenderItemListBundle;
  transmission: RenderItemListBundle;
  transparent: RenderItemListBundle;
  transmission_trans: RenderItemListBundle;
}

/**
 * Render queue reference
 * @public
 */
export interface RenderQueueRef {
  ref: RenderQueue;
  /** False after the queue is cleared and starts a new contents generation. */
  valid: boolean;
}

/**
 * Drawable instance information
 * @public
 */
export interface DrawableInstanceInfo {
  bindGroup: CachedBindGroup;
  offset: number;
}

/**
 * A queue that contains the items to be rendered
 * @public
 */
export class RenderQueue extends Disposable {
  /** @internal */
  private _itemList: Nullable<RenderItemList>;
  /** @internal */
  private readonly _renderPass: RenderPass;
  /** @internal */
  private _shadowedLightList: PunctualLight[];
  /** @internal */
  private _unshadowedLightList: PunctualLight[];
  /** @internal */
  private _sunLight: Nullable<DirectionalLight>;
  /** @internal */
  private _primaryDirectionalLight: Nullable<DirectionalLight>;
  /** @internal */
  private _primaryTransmissionLight: Nullable<PunctualLight>;
  /**
   * Visible water surfaces, in visit order.
   *
   * Collected separately from the item lists so passes that run before the light
   * pass - the caustics pass, which has to know where the water plane is before
   * anything shades under it - can find them without walking every draw item.
   * @internal
   */
  private _waterList: Water[];
  /** @internal */
  private readonly _bindGroupAllocator: InstanceBindGroupAllocator;
  /** @internal The allocator the queue made itself, disposed with it */
  private readonly _ownBindGroupAllocator: Nullable<InstanceBindGroupAllocator>;
  /** @internal */
  private _ref: RenderQueueRef;
  /** @internal */
  private readonly _instanceInfo: Map<Drawable, DrawableInstanceInfo>;
  /** @internal */
  private _needSceneColor: boolean;
  private _needSceneDepth: boolean;
  private _needSceneColorMips: boolean;
  /** @internal What shows the scene color bent or blurred, see Material.distortsSceneColor */
  private readonly _sceneColorDistorters: Drawable[];
  private _needHiZNearest: boolean;
  private _needHiZ: boolean;
  private _needSceneColorWithDepth: boolean;
  /** @internal */
  private _drawTransparent: boolean;
  /** @internal */
  private readonly _objectColorMaps: Map<number, Drawable>[];
  /** @internal Whether registerObjectColors() ran since the queue was last reset */
  private _objectColorsRegistered: boolean;
  /** @internal */
  private _cullCamera: Nullable<Camera>;
  /** @internal */
  private _lodCamera: Nullable<Camera>;
  /** @internal Culls the instances of the batches on the GPU, see InstanceCuller */
  private _instanceCuller: Nullable<InstanceCuller>;
  /** @internal See {@link RenderQueue.culledWhole} */
  private _culledWhole: boolean;
  /** @internal Queues pushed into this one, which may cull their instances for its view */
  private readonly _childQueues: RenderQueue[];
  /** @internal Distance from the view of each opaque item list pushed from another queue */
  private readonly _childDistances: Map<RenderItemListInfo, number>;
  /**
   * Creates an instance of a render queue
   * @param renderPass - The render pass to which the render queue belongs
   * @param bindGroupAllocator - Allocator of instance data, default the shared one
   * @param instanceCulling - Whether the instances of the batches are frustum culled on the GPU
   *   for each view the queue is pushed to, where supported. For queues built once and replayed.
   *   The queue then keeps its instance data in blocks of its own, see InstanceCuller, and does not
   *   use bindGroupAllocator
   */
  constructor(
    renderPass: RenderPass,
    bindGroupAllocator?: InstanceBindGroupAllocator,
    instanceCulling?: boolean
  ) {
    super();
    const culling = !!instanceCulling && InstanceCuller.isSupported();
    // Blocks culled into the same blocks of the pool for every view of the queue, which another
    // queue culling them too would overwrite with what its views see
    this._ownBindGroupAllocator = culling ? new InstanceBindGroupAllocator(true) : null;
    this._bindGroupAllocator =
      this._ownBindGroupAllocator ?? bindGroupAllocator ?? defaultInstanceBindGroupAlloator;
    this._itemList = null;
    this._renderPass = renderPass;
    this._shadowedLightList = [];
    this._unshadowedLightList = [];
    this._sunLight = null;
    this._primaryDirectionalLight = null;
    this._primaryTransmissionLight = null;
    this._waterList = [];
    this._ref = { ref: this, valid: true };
    this._instanceInfo = new Map();
    this._needSceneColor = false;
    this._needSceneDepth = false;
    this._needSceneColorMips = false;
    this._sceneColorDistorters = [];
    this._needHiZNearest = false;
    this._needHiZ = false;
    this._needSceneColorWithDepth = false;
    this._drawTransparent = false;
    this._objectColorMaps = [new Map()];
    this._objectColorsRegistered = false;
    this._cullCamera = null;
    this._lodCamera = null;
    this._instanceCuller = culling ? new InstanceCuller() : null;
    this._culledWhole = false;
    this._childQueues = [];
    this._childDistances = new Map();
  }
  /**
   * Cull the instances of the queues pushed into this one for its view, before drawing it.
   *
   * @internal
   */
  cullInstances() {
    if (this._childQueues.length > 0) {
      const cullers = tmpCullers;
      for (const child of this._childQueues) {
        if (child._instanceCuller) {
          cullers.push(child._instanceCuller);
        }
      }
      InstanceCuller.cull(this, cullers);
      cullers.length = 0;
    }
  }
  /**
   * Have the bounds of a batched drawable updated for GPU instance culling.
   *
   * @internal
   */
  markInstanceBoundsDirty(drawable: Drawable) {
    this._instanceCuller?.markBoundsDirty(drawable);
  }
  /**
   * The camera this queue was culled with, set by {@link RenderQueue.end}.
   *
   * Differs from the draw context camera in shadow passes, which cull from the light. Drawables
   * that cull their own sub-parts (clipmap terrain tiles) need it to keep only what the pass
   * can see.
   * @internal
   */
  get cullCamera() {
    return this._cullCamera;
  }
  /**
   * The camera whose view selects the levels of detail, set by {@link RenderQueue.end}: the main
   * camera in shadow passes, where it differs from the cull camera.
   * @internal
   */
  get lodCamera() {
    return this._lodCamera;
  }
  /**
   * Whether the instances of the batches are culled on the GPU, which then also selects the
   * levels of detail where the device allows
   * @internal
   */
  get culledOnGpu() {
    return !!this._instanceCuller;
  }
  /**
   * Whether everything the queue draws is in batches whose instances are culled on the GPU, as
   * {@link RenderQueue.end} found: a view none of their instances pass culling in, by their draw
   * distances say, draws nothing of it
   * @internal
   */
  get culledWhole() {
    return this._culledWhole;
  }
  /** The sun light */
  get sunLight() {
    return this._sunLight;
  }
  set sunLight(light) {
    this._sunLight = light;
  }
  /** Primary directional light used by effects that need a main light direction. */
  get primaryDirectionalLight() {
    return this._primaryDirectionalLight;
  }
  set primaryDirectionalLight(light) {
    this._primaryDirectionalLight = light;
  }
  /** Primary punctual light used by thin-transmission effects when there is no main directional light. */
  get primaryTransmissionLight() {
    return this._primaryTransmissionLight;
  }
  set primaryTransmissionLight(light) {
    this._primaryTransmissionLight = light;
  }
  /** @internal */
  private getTransmissionLightScore(light: PunctualLight) {
    if (light.isDirectionLight()) {
      return -1;
    }
    const color = light.diffuseAndIntensity;
    const luma = color.x * 0.2126 + color.y * 0.7152 + color.z * 0.0722;
    const range = Math.max(1, light.positionAndRange.w);
    const typeWeight = light.isSpotLight()
      ? 1.2
      : light.isPointLight()
        ? 1.08
        : light.isRectLight()
          ? 1.02
          : 1;
    return Math.max(color.w, 0) * Math.max(luma, 0) * Math.sqrt(range) * typeWeight;
  }
  /** @internal */
  needSceneColor() {
    return this._needSceneColor;
  }
  /**
   * Whether a drawable blurs the scene color beyond the levels it always has, see
   * {@link Material.needSceneColorMips}
   * @internal
   */
  needSceneColorMips() {
    return this._needSceneColorMips;
  }
  /** Whether a drawable shows the scene color bent or blurred, see {@link Material.distortsSceneColor} @internal */
  distortsSceneColor() {
    return this._sceneColorDistorters.length > 0;
  }
  /** The drawables that do so, see {@link RenderQueue.distortsSceneColor} @internal */
  get sceneColorDistorters(): readonly Drawable[] {
    return this._sceneColorDistorters;
  }
  /** @internal */
  needSceneDepth() {
    return this._needSceneDepth;
  }
  /**
   * Whether any drawable needs the Hi-Z pyramid's nearest-depth channel.
   *
   * Materials request it the way they request the scene colour and depth, which
   * is what lets a surface that queries the scene's proximity - water foam
   * against a shoreline or a piling - turn the second channel on without the
   * application having to know it exists.
   * @internal
   */
  needHiZNearest() {
    return this._needHiZNearest;
  }
  /**
   * Whether a drawable of the frame would march screen-space rays through the Hi-Z pyramid,
   * see {@link Drawable.needHiZ}.
   * @internal
   */
  needHiZ() {
    return this._needHiZ;
  }
  /** @internal */
  needSceneColorWithDepth() {
    return this._needSceneColorWithDepth;
  }
  /** Whether this render queue has transparent objects to be drawn */
  get drawTransparent() {
    return this._drawTransparent;
  }
  /** The render pass to which the render queue belongs */
  get renderPass() {
    return this._renderPass;
  }
  /**
   * Gets the items of the render queue
   */
  get itemList() {
    return this._itemList;
  }
  /**
   * Gets the shadowed lights
   */
  get shadowedLights() {
    return this._shadowedLightList;
  }
  /** Visible water surfaces collected while culling. */
  get waters(): readonly Water[] {
    return this._waterList;
  }
  /**
   * Record a visible water surface.
   * @param water - The water node that passed culling.
   */
  pushWater(water: Water) {
    this._waterList.push(water);
  }
  /**
   * Gets the unshadowed lights
   */
  get unshadowedLights() {
    return this._unshadowedLightList;
  }
  /**
   * Gets the indirect reference of this
   */
  get ref() {
    return this._ref;
  }
  /**
   * Gets the instance information for given drawable object
   * @param drawable - The drawable object
   * @returns The instane information for given drawable object, null if no exists
   */
  getInstanceInfo(drawable: Drawable) {
    return this._instanceInfo.get(drawable);
  }
  /**
   * Gets the maximum batch size of a given device
   * @returns The maximum batch size of the device
   *
   * @internal
   */
  getMaxBatchSize() {
    return getDevice().getDeviceCaps().shaderCaps.maxUniformBufferSize / 64;
  }
  /**
   * Push a punctual light
   * @param light - The light to be pushed
   */
  pushLight(light: PunctualLight) {
    // A light giving off nothing is neither shaded nor shadowed; it still counts as the sun, whose
    // direction the sky and the clouds follow
    if (light.emitsLight) {
      if (light.castShadow) {
        this._shadowedLightList.push(light);
      } else {
        this._unshadowedLightList.push(light);
      }
    }
    if (light.isDirectionLight()) {
      if (!this._primaryDirectionalLight || light.intensity > this._primaryDirectionalLight.intensity) {
        this._primaryDirectionalLight = light;
      }
      if (light.sunLight) {
        this.sunLight = light;
      }
    } else if (
      !this._primaryTransmissionLight ||
      this.getTransmissionLightScore(light) > this.getTransmissionLightScore(this._primaryTransmissionLight)
    ) {
      this._primaryTransmissionLight = light;
    }
  }
  /**
   * Push items from another render queue
   * @param queue - The render queue to be pushed
   * @param sortDistance - Distance from the view to the center of the bounds of what the queue
   *   draws. The opaque items of pushed queues are drawn nearest first, after this queue's own, so
   *   that near objects fill the depth buffer before those they hide.
   */
  pushRenderQueue(queue: RenderQueue, sortDistance = 0) {
    if (queue._instanceCuller) {
      this._childQueues.push(queue);
    }
    this._waterList.push(...queue._waterList);
    const newItemLists = queue._itemList;
    if (!newItemLists) {
      return;
    }
    if (!this._itemList) {
      this._itemList = this.newRenderItemList();
    }
    this._itemList.opaque.lit.push(...newItemLists.opaque.lit);
    this._itemList.opaque.unlit.push(...newItemLists.opaque.unlit);
    this._itemList.transmission.lit.push(...newItemLists.transmission.lit);
    this._itemList.transmission.unlit.push(...newItemLists.transmission.unlit);
    for (const list of [
      newItemLists.opaque.lit,
      newItemLists.opaque.unlit,
      newItemLists.transmission.lit,
      newItemLists.transmission.unlit
    ]) {
      for (const info of list) {
        this._childDistances.set(info, sortDistance);
      }
    }
    this._itemList.transparent.lit.push(...newItemLists.transparent.lit);
    this._itemList.transparent.unlit.push(...newItemLists.transparent.unlit);
    this._itemList.transmission_trans.lit.push(...newItemLists.transmission_trans.lit);
    this._itemList.transmission_trans.unlit.push(...newItemLists.transmission_trans.unlit);
    this._needSceneColor ||= queue._needSceneColor;
    this._needSceneDepth ||= queue._needSceneDepth;
    this._needSceneColorMips ||= queue._needSceneColorMips;
    this._sceneColorDistorters.push(...queue._sceneColorDistorters);
    this._needHiZNearest ||= queue._needHiZNearest;
    this._needHiZ ||= queue._needHiZ;
    this._needSceneColorWithDepth ||= queue._needSceneColorWithDepth;
    this._drawTransparent ||= queue._drawTransparent;
    this._sunLight ||= queue._sunLight;
    if (
      queue._primaryDirectionalLight &&
      (!this._primaryDirectionalLight ||
        queue._primaryDirectionalLight.intensity > this._primaryDirectionalLight.intensity)
    ) {
      this._primaryDirectionalLight = queue._primaryDirectionalLight;
    }
    if (
      queue._primaryTransmissionLight &&
      (!this._primaryTransmissionLight ||
        this.getTransmissionLightScore(queue._primaryTransmissionLight) >
          this.getTransmissionLightScore(this._primaryTransmissionLight))
    ) {
      this._primaryTransmissionLight = queue._primaryTransmissionLight;
    }
    this._objectColorMaps.push(...queue._objectColorMaps);
  }
  /**
   * Push an item to the render queue
   * @param camera - The camera for drawing the item
   * @param drawable - The object to be drawn
   * @param lod - Level of detail to draw the drawable's primitive at, default 0
   */
  push(camera: Camera, drawable: Drawable, lod = 0) {
    if (drawable) {
      drawable.pushRenderQueueRef(this._ref);
      if (!this._itemList) {
        this._itemList = this.newRenderItemList();
      }
      const material = drawable.getMaterial();
      const trans =
        this._renderPass.type === RENDER_PASS_TYPE_SHADOWMAP &&
        material?.useTransparentShadowCasterForPass?.(this._renderPass.type)
          ? false
          : drawable.getQueueType() === QUEUE_TRANSPARENT;
      const unlit = drawable.isUnlit();
      const needDepth = !!drawable.needSceneDepth();
      const transmission = !!drawable.needSceneColor() || needDepth;
      this._needSceneColor ||= transmission;
      this._needSceneDepth ||= drawable.needSceneDepth();
      this._needSceneColorMips ||= transmission && !!material?.needSceneColorMips();
      if (transmission && material?.distortsSceneColor()) {
        this._sceneColorDistorters.push(drawable);
      }
      this._needHiZNearest ||= !!drawable.needHiZNearest?.();
      this._needHiZ ||= !!drawable.needHiZ?.();
      this._needSceneColorWithDepth ||= transmission && needDepth;
      this._drawTransparent ||= trans;
      const batchable = drawable.isBatchable();
      if (camera.needsObjectColors()) {
        // Only a batch reads the object color from the material, which holds the instance data
        // of a drawable. Other draws read the drawable's own, and setting it on a material that
        // drawables share would change the material for each of them.
        if (batchable) {
          drawable.getMaterial()!.objectColor = drawable.getObjectColor();
        }
        this._objectColorMaps[0].set(drawable.getDrawableId(), drawable);
      }
      // Meshes colored by level of detail draw with another material than the one whose instance
      // data a batch would hold
      if (batchable && !camera.lodColoration) {
        const info = trans
          ? transmission
            ? unlit
              ? this._itemList.transmission_trans.unlit[0]
              : this._itemList.transmission_trans.lit[0]
            : unlit
              ? this._itemList.transparent.unlit[0]
              : this._itemList.transparent.lit[0]
          : transmission
            ? unlit
              ? this._itemList.transmission.unlit[0]
              : this._itemList.transmission.lit[0]
            : unlit
              ? this._itemList.opaque.unlit[0]
              : this._itemList.opaque.lit[0];
        const instanceList = info.instanceList;
        // Levels of detail of one primitive draw different index ranges, each its own batch,
        // unless GPU culling selects the level of every instance of the batch
        if (this._instanceCuller && InstanceCuller.selectsLod(drawable)) {
          lod = 0;
        }
        const id = drawable.getInstanceId(this._renderPass);
        const hash = lod > 0 ? `${id}:lod${lod}` : id;
        let drawableList = instanceList[hash];
        if (!drawableList) {
          drawableList = [];
          instanceList[hash] = drawableList;
          info.instanceLods[hash] = lod;
        }
        drawableList.push(drawable);
      } else {
        const list = trans
          ? transmission
            ? unlit
              ? this._itemList.transmission_trans.unlit[0]
              : this._itemList.transmission_trans.lit[0]
            : unlit
              ? this._itemList.transparent.unlit[0]
              : this._itemList.transparent.lit[0]
          : transmission
            ? unlit
              ? this._itemList.transmission.unlit[0]
              : this._itemList.transmission.lit[0]
            : unlit
              ? this._itemList.opaque.unlit[0]
              : this._itemList.opaque.lit[0];
        const skinAnimation = !!drawable.getBoneMatrices();
        const morphAnimation = !!drawable.getMorphData();
        let queue: RenderQueueItem[];
        if (skinAnimation && morphAnimation) {
          queue = list.skinAndMorphItemList;
        } else if (skinAnimation) {
          queue = list.skinItemList;
        } else if (morphAnimation) {
          queue = list.morphItemList;
        } else {
          queue = list.itemList;
        }
        this.binaryInsert(queue, {
          drawable,
          sortDistance: 0,
          instanceData: null,
          lod
        });
        if (material) {
          list.materialList.add(material.coreMaterial);
          addItemListMaterial(list, queue, material.coreMaterial);
        }
        drawable.applyTransformUniforms(this);
      }
    }
  }
  /**
   * Give every drawable of the queue its object color and register it for GPU picking.
   *
   * @remarks
   * {@link push} does this for queues culled in a frame that picks. A queue built once and kept
   * across frames (BatchGroup) was usually built in a frame that did not, so it is done in the
   * first frame that picks after the queue was built. Once done, it stays done until the queue is
   * reset: the lookup map is the queue's own, and a drawable's color object never changes, so
   * setting it again changes nothing (the editor picks under the mouse every frame).
   *
   * @internal
   */
  registerObjectColors() {
    if (this._objectColorsRegistered) {
      return;
    }
    this._objectColorsRegistered = true;
    const map = this._objectColorMaps[0];
    // See push(): only batched drawables take the object color from their material
    for (const drawable of this._instanceInfo.keys()) {
      const material = drawable.getMaterial();
      if (material) {
        material.objectColor = drawable.getObjectColor();
      }
      map.set(drawable.getDrawableId(), drawable);
    }
    const itemList = this._itemList;
    if (itemList) {
      for (const bundle of [
        itemList.opaque,
        itemList.transmission,
        itemList.transparent,
        itemList.transmission_trans
      ]) {
        for (const info of [...bundle.lit, ...bundle.unlit]) {
          if (info.renderQueue === this) {
            for (const list of [
              info.itemList,
              info.skinItemList,
              info.morphItemList,
              info.skinAndMorphItemList
            ]) {
              for (const item of list) {
                map.set(item.drawable.getDrawableId(), item.drawable);
              }
            }
          }
        }
      }
    }
  }
  /** @internal */
  getDrawableByColor(c: Uint8Array<ArrayBuffer>, map?: Map<number, Drawable>[]) {
    const id = (c[0] << 24) + (c[1] << 16) + (c[2] << 8) + c[3];
    map = map ?? this._objectColorMaps;
    for (const m of map) {
      const drawable = m.get(id);
      if (drawable) {
        return drawable;
      }
    }
    return null;
  }
  /**
   * Capture an object-color lookup that remains valid after this queue is reset or disposed.
   * @internal
   */
  createObjectColorLookupSnapshot(): (c: Uint8Array<ArrayBuffer>) => Nullable<Drawable> {
    const snapshot = this._objectColorMaps.slice();
    return (c: Uint8Array<ArrayBuffer>) => this.getDrawableByColor(c, snapshot);
  }
  /**
   * Removes all items in the render queue
   */
  reset() {
    if (this._itemList) {
      // Release all render bundles
      for (const k of objectKeys(this._itemList)) {
        const itemListBundle: RenderItemListBundle = this._itemList[k];
        for (const l of objectKeys(itemListBundle)) {
          const listInfo: RenderItemListInfo[] = itemListBundle[l];
          for (const info of listInfo) {
            if (info.renderQueue === this) {
              if (info.renderBundle) {
                info.renderBundle.dispose();
              }
              if (info.skinRenderBundle) {
                info.skinRenderBundle.dispose();
              }
              if (info.morphRenderBundle) {
                info.morphRenderBundle.dispose();
              }
              if (info.skinAndMorphRenderBundle) {
                info.skinAndMorphRenderBundle.dispose();
              }
              if (info.instanceRenderBundle) {
                info.instanceRenderBundle.dispose();
              }
              if (info.skinInstanceRenderBundle) {
                info.skinInstanceRenderBundle.dispose();
              }
            }
          }
        }
      }
      this._itemList = null;
    }
    this._ref.valid = false;
    this._ref = { ref: this, valid: true };
    this._instanceInfo.clear();
    this._culledWhole = false;
    this._childQueues.length = 0;
    this._childDistances.clear();
    this._objectColorMaps.length = 0;
    this._objectColorMaps.push(new Map());
    this._objectColorsRegistered = false;
    this._shadowedLightList = [];
    this._unshadowedLightList = [];
    this._sunLight = null;
    this._primaryDirectionalLight = null;
    this._primaryTransmissionLight = null;
    this._waterList = [];
    this._needSceneColor = false;
    this._needSceneDepth = false;
    this._needSceneColorMips = false;
    this._sceneColorDistorters.length = 0;
    this._needHiZNearest = false;
    this._needHiZ = false;
    this._needSceneColorWithDepth = false;
    this._drawTransparent = false;
  }
  /**
   * Finish the queue after pushing its items.
   * @param camera - The camera the queue was culled with
   * @param createRenderBundles - Whether the batches are recorded into render bundles
   * @param lodCamera - The camera whose view selected the levels of detail, the culling camera by default
   * @internal
   */
  end(camera: Camera, createRenderBundles?: boolean, lodCamera?: Camera) {
    this._cullCamera = camera;
    this._lodCamera = lodCamera ?? camera;
    this._culledWhole = false;
    const frameCounter = getDevice().frameInfo.frameCounter;
    const itemList = this._itemList!;
    if (!this.itemList) {
      return this;
    }
    if (this._childDistances.size > 0) {
      this.sortPushedLists(itemList.opaque.lit);
      this.sortPushedLists(itemList.opaque.unlit);
      this.sortPushedLists(itemList.transmission.lit);
      this.sortPushedLists(itemList.transmission.unlit);
    }
    const lists = [
      itemList.opaque.lit,
      itemList.opaque.unlit,
      itemList.transmission.lit,
      itemList.transmission.unlit,
      itemList.transparent.lit,
      itemList.transparent.unlit,
      itemList.transmission_trans.lit,
      itemList.transmission_trans.unlit
    ];
    for (let i = 0; i < lists.length; i++) {
      const list = lists[i];
      for (const info of list) {
        if (info.renderQueue !== this) {
          continue;
        }
        const instanceList = info.instanceList;
        for (const x in instanceList) {
          const drawables = instanceList[x];
          let bindGroup: Nullable<CachedBindGroup> = null;
          let item: Nullable<RenderQueueItem> = null;
          let items: Nullable<RenderQueueItem[]> = null;
          let lastMaterial: Nullable<Material> = null;
          for (let i = 0; i < drawables.length; i++) {
            const drawable = drawables[i];
            const instanceUniforms = drawable.getInstanceUniforms();
            const instanceUniformsSize = instanceUniforms?.length ?? 0;
            const stride = ShaderHelper.MATERIAL_INSTANCE_DATA_OFFSET * 4 + instanceUniformsSize;
            if (!bindGroup || bindGroup.offset + stride > maxBufferSizeInFloats) {
              bindGroup = this._bindGroupAllocator.allocateInstanceBindGroup(frameCounter, stride);
              item = {
                drawable,
                sortDistance: 0,
                instanceData: {
                  bindGroup,
                  offset: bindGroup.offset,
                  numInstances: 0,
                  stride
                },
                lod: info.instanceLods[x] ?? 0
              };
              items = drawable.getBoneMatrices() ? info.skinInstanceItemList : info.instanceItemList;
              this.binaryInsert(items, item);
              lastMaterial = null;
              drawable.applyInstanceOffsetAndStride(this, stride, bindGroup.offset);
            }
            const instanceInfo = { bindGroup, offset: bindGroup.offset };
            this._instanceInfo.set(drawable, instanceInfo);
            drawable.applyTransformUniforms(this);
            drawable.applyMaterialUniforms(instanceInfo);
            bindGroup.offset += stride;
            item!.instanceData!.numInstances++;
            // The instances of a batch mostly share one material
            const mat = drawable.getMaterial()?.coreMaterial ?? null;
            if (mat && mat !== lastMaterial) {
              lastMaterial = mat;
              info.materialList.add(mat);
              addItemListMaterial(info, items!, mat);
            }
          }
        }
        info.instanceList = {};
        info.instanceLods = {};
        if (createRenderBundles) {
          if (info.itemList.length > 0) {
            info.renderBundle = new RenderBundleWrapper();
          }
          if (info.skinItemList.length > 0) {
            info.skinRenderBundle = new RenderBundleWrapper();
          }
          if (info.morphItemList.length > 0) {
            info.morphRenderBundle = new RenderBundleWrapper();
          }
          if (info.skinAndMorphItemList.length > 0) {
            info.skinAndMorphRenderBundle = new RenderBundleWrapper();
          }
          if (info.instanceItemList.length > 0) {
            info.instanceRenderBundle = new RenderBundleWrapper();
          }
          if (info.skinInstanceItemList.length > 0) {
            info.skinInstanceRenderBundle = new RenderBundleWrapper();
          }
        }
      }
    }
    if (this._instanceCuller) {
      const items: RenderQueueItem[] = [];
      // Batches of the opaque lists, the first four, whose instances are drawn near to far; those
      // of the transparent ones are drawn far to near
      const frontToBack = new Set<RenderQueueItem>();
      // Drawables not batched are drawn whole, whatever the view
      let whole = true;
      for (let i = 0; i < lists.length; i++) {
        for (const info of lists[i]) {
          if (info.renderQueue === this) {
            whole &&=
              info.itemList.length === 0 &&
              info.skinItemList.length === 0 &&
              info.morphItemList.length === 0 &&
              info.skinAndMorphItemList.length === 0;
            for (const item of [...info.instanceItemList, ...info.skinInstanceItemList]) {
              items.push(item);
              if (i < 4) {
                frontToBack.add(item);
              }
            }
          }
        }
      }
      this._instanceCuller.rebuild(items, this._instanceInfo, frontToBack);
      // So are batches whose instance data the culling pool does not hold
      this._culledWhole = whole && items.length > 0 && items.every((item) => !!item.instanceData?.culled);
    }
    return this;
  }
  /**
   * Orders item lists front to back: this queue's own first, then those pushed from other queues,
   * nearest first. Every list keeps its render bundles, whatever its place.
   */
  private sortPushedLists(lists: RenderItemListInfo[]) {
    if (lists.length > 2) {
      const distances = this._childDistances;
      // Stable, so lists as near as each other keep the order they were pushed in
      lists.sort(
        (a, b) =>
          (a.renderQueue === this ? -1 : (distances.get(a) ?? 0)) -
          (b.renderQueue === this ? -1 : (distances.get(b) ?? 0))
      );
    }
  }
  binaryInsert(itemList: RenderQueueItem[], item: RenderQueueItem) {
    let left = 0;
    let right = itemList.length - 1;
    const newInstanceId = item.drawable.getMaterial()!.instanceId;
    while (left <= right) {
      const mid = Math.floor((left + right) / 2);
      const instanceId = itemList[mid].drawable.getMaterial()!.instanceId;
      if (instanceId === newInstanceId) {
        itemList.splice(mid + 1, 0, item);
        return;
      } else if (instanceId < newInstanceId) {
        left = mid + 1;
      } else {
        right = mid - 1;
      }
    }
    itemList.splice(left, 0, item);
  }
  /**
   * Sorts the items in the render queue for rendering
   */
  sortTransparentItems(cameraPos: Vector3) {
    if (this._itemList) {
      this._itemList.transparent.lit[0].itemList.sort(
        (a, b) =>
          this.drawableDistanceToCamera(b.drawable, cameraPos) -
          this.drawableDistanceToCamera(a.drawable, cameraPos)
      );
      this._itemList.transparent.lit[0].skinItemList.sort(
        (a, b) =>
          this.drawableDistanceToCamera(b.drawable, cameraPos) -
          this.drawableDistanceToCamera(a.drawable, cameraPos)
      );
      this._itemList.transparent.lit[0].morphItemList.sort(
        (a, b) =>
          this.drawableDistanceToCamera(b.drawable, cameraPos) -
          this.drawableDistanceToCamera(a.drawable, cameraPos)
      );
      this._itemList.transparent.lit[0].skinAndMorphItemList.sort(
        (a, b) =>
          this.drawableDistanceToCamera(b.drawable, cameraPos) -
          this.drawableDistanceToCamera(a.drawable, cameraPos)
      );
      this._itemList.transparent.unlit[0].itemList.sort(
        (a, b) =>
          this.drawableDistanceToCamera(b.drawable, cameraPos) -
          this.drawableDistanceToCamera(a.drawable, cameraPos)
      );
      this._itemList.transparent.unlit[0].skinItemList.sort(
        (a, b) =>
          this.drawableDistanceToCamera(b.drawable, cameraPos) -
          this.drawableDistanceToCamera(a.drawable, cameraPos)
      );
      this._itemList.transparent.unlit[0].morphItemList.sort(
        (a, b) =>
          this.drawableDistanceToCamera(b.drawable, cameraPos) -
          this.drawableDistanceToCamera(a.drawable, cameraPos)
      );
      this._itemList.transparent.unlit[0].skinAndMorphItemList.sort(
        (a, b) =>
          this.drawableDistanceToCamera(b.drawable, cameraPos) -
          this.drawableDistanceToCamera(a.drawable, cameraPos)
      );
    }
  }
  /** Disposes the render queue */
  protected onDispose() {
    super.onDispose();
    this.reset();
    this._ref.valid = false;
    this._cullCamera = null;
    this._lodCamera = null;
    this._instanceCuller?.dispose();
    this._instanceCuller = null;
    this._ownBindGroupAllocator?.dispose();
  }

  private drawableDistanceToCamera(drawable: Drawable, cameraPos: Vector3) {
    const drawablePos = drawable.getNode().getWorldPosition(tmpDrawablePos);
    return Vector3.distanceSq(drawablePos, cameraPos);
  }
  private newRenderItemListInfo() {
    return {
      itemList: [],
      skinItemList: [],
      morphItemList: [],
      skinAndMorphItemList: [],
      instanceItemList: [],
      skinInstanceItemList: [],
      materialList: new Set(),
      itemMaterials: new Map(),
      instanceList: {},
      instanceLods: {},
      renderQueue: this
    } as RenderItemListInfo;
  }
  private newRenderItemListBundle() {
    return {
      lit: [this.newRenderItemListInfo()],
      unlit: [this.newRenderItemListInfo()]
    };
  }
  private newRenderItemList() {
    return {
      opaque: this.newRenderItemListBundle(),
      transmission: this.newRenderItemListBundle(),
      transparent: this.newRenderItemListBundle(),
      transmission_trans: this.newRenderItemListBundle()
    };
  }
}
