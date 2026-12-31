import type { Scene } from './scene';
import type { GraphNode } from './graph_node';
import type { Mesh } from './mesh';
import type { Camera } from '../camera/camera';
import type { PunctualLight, BaseLight } from './light';
import type { BoundingVolume } from '../utility/bounding_volume';
import type { BatchGroup } from './batchgroup';
import type { Visitor } from './visitor';
import type { IDisposable, Immutable, Nullable } from '@zephyr3d/base';
import { Disposable, DRef, makeObservable, randomUUID } from '@zephyr3d/base';
import {
  Matrix4x4,
  ObservableQuaternion,
  ObservableVector3,
  Quaternion,
  Vector3,
  Vector4
} from '@zephyr3d/base';
import type { ParticleSystem } from './particlesys';
import type { ParticleEmitter } from './particle/particle_emitter';
import type { SkeletonRig, SkinBinding } from '../animation';
import type { GPUClothComponent } from '../animation/cloth/gpu_cloth_component';
import type { NodePhysics } from '../physics/node_physics';
import type { NavAgent } from '../navigation/nav_agent';
import { AnimationSet } from '../animation/animationset';
import type { SharedModel } from '../asset';
import type { Water } from './water';
import type { LocalFogVolume } from './local_fog_volume';
import type { NavMeshVolume } from '../navigation/navmesh_volume';
import type { NavAreaVolume } from '../navigation/nav_area_volume';
import type { NavLink } from '../navigation/nav_link';
import type { HairNode } from './hair';
import type { ClipmapTerrain } from './terrain-cm/terrain-cm';
import type { Metadata } from 'draco3d';
import { getEngine } from '../app/api';
import type { Sprite } from './sprite';
import {
  normalizeScriptAttachmentConfig,
  normalizeScriptAttachments,
  ScriptAttachment
} from './script_attachment';
import type { MSDFTextSprite } from './msdftextsprite';
import type { MSDFText } from './msdftext';

/** Scratch for {@link SceneNode.setWorldPose}. */
const tmpQuat = new Quaternion();
// What a node takes from its ancestors, in one number
/** Bit of {@link SceneNode.movedByPhysics} */
const ANCESTRY_MOVED_BY_PHYSICS = 1;
/** Bit of {@link SceneNode._movesByItself} */
const ANCESTRY_MOVES_BY_ITSELF = 2;
/** First bit of {@link SceneNode._resolvedWalkability}, an index in the list below */
const ANCESTRY_WALKABILITY_SHIFT = 2;
const WALKABILITIES = ['walkable', 'unwalkable', 'obstacle', 'ignored'] as const;

/**
 * Iteration callback used by traversal helpers.
 *
 * Return true to stop traversal early.
 *
 * @public
 */
export type NodeIterateFunc = ((node: SceneNode) => boolean) | ((node: SceneNode) => void);

/**
 * Visibility state of a node.
 *
 * - 'visible': force visible
 * - 'hidden': force hidden
 * - 'inherit': inherits from the closest ancestor that is not 'inherit'
 *
 * @public
 */
export type SceneNodeVisible = 'visible' | 'inherit' | 'hidden';

/**
 * How a shadow caster takes part in the shadow maps of lights that cache them, see
 * `ShadowMapper.shadowCaching`.
 *
 * - 'auto': cached while it stays put. A node that moves, changes its bounds, appears or
 *   disappears is drawn afresh every frame until it has stayed unchanged for a while, then cached
 *   again. Meshes that move or deform by themselves (skinning, morph targets, rigid bodies,
 *   character controllers, materials displacing their vertices) are always drawn afresh.
 * - 'static': always cached. A change redraws the cached casters around where the node was and
 *   where it is now.
 * - 'movable': never cached, drawn afresh every frame.
 *
 * @public
 */
export type ShadowMobility = 'auto' | 'static' | 'movable';

/**
 * How a node counts where characters can walk, see {@link NavMeshVolume}.
 *
 * - 'inherit': as its parent does; at the top of the scene, 'walkable'.
 * - 'walkable': characters stand on it where it is flat enough, and go around it elsewhere.
 * - 'unwalkable': characters go around it and never stand on it.
 * - 'obstacle': as 'unwalkable', and also while it can move by itself, such as a crate with a rigid
 *   body, which does not count otherwise. It is in the way wherever it lies still, on nav meshes that
 *   follow the scene, see {@link NavMeshVolume.dynamic}. Characters never are, others walk around them
 *   anyway.
 * - 'ignored': as if it was not there, for things that move out of the way or can be walked through.
 *
 * @public
 */
export type NodeWalkability = 'inherit' | 'walkable' | 'unwalkable' | 'obstacle' | 'ignored';

/** @internal */
export interface SceneMeshAssetBinding {
  node: unknown;
  mesh: unknown;
  subMesh: unknown;
}

/**
 * Runtime morph target binding used by model-level expression groups.
 * @public
 */
export interface SceneMorphTargetBinding {
  mesh: Mesh;
  targetIndex?: number;
  targetName?: string;
  weight: number;
}

/**
 * Runtime morph target group used by model instances.
 * @public
 */
export interface SceneMorphTargetGroup {
  name: string;
  bindings: SceneMorphTargetBinding[];
  isBinary?: boolean;
  weight?: number;
}

/**
 * Serializable morph target binding descriptor.
 * @public
 */
export interface SerializedMorphTargetBinding {
  meshId: string;
  targetIndex?: number;
  targetName?: string;
  weight: number;
}

/**
 * Serializable morph target group descriptor.
 * @public
 */
export interface SerializedMorphTargetGroup {
  name: string;
  bindings: SerializedMorphTargetBinding[];
  isBinary?: boolean;
  weight?: number;
}

interface MorphTargetBindingView {
  node?: unknown;
  mesh?: unknown;
  targetIndex?: number;
  targetName?: string;
  weight: number;
}

const sceneMeshAssetBindings = new WeakMap<Mesh, SceneMeshAssetBinding>();

/** @internal */
export function setSceneMeshAssetBinding(mesh: Mesh, binding: SceneMeshAssetBinding) {
  sceneMeshAssetBindings.set(mesh, binding);
}

/** @internal */
function getSceneMeshAssetBinding(mesh: Mesh): Nullable<SceneMeshAssetBinding> {
  return sceneMeshAssetBindings.get(mesh) ?? null;
}

/**
 * The base class of all scene graph objects.
 *
 * @remarks
 * Responsibilities:
 * - Defines hierarchical transform (position, rotation, scale) with lazily computed matrices.
 * - Integrates with the scene graph (parent/children, attachment notifications).
 * - Provides traversal utilities (`iterate`, `iterateBottomToTop`, `traverse`).
 * - Manages visibility state and CPU/GPU picking flags.
 * - Computes and caches local/world bounding volumes, notifies scene for spatial updates.
 * - Supports cloning and shared model instancing.
 * - Emits events on visibility, transform, bounding volume, attachment, and disposal.
 *
 * Performance:
 * - `localMatrix`, `worldMatrix`, and `invWorldMatrix` are cached until invalidated.
 * - Transform mutations and `invalidateBoundingVolume` update caches and spatial structures.
 *
 * Events:
 * - `nodeattached`, `noderemoved`, `visiblechanged`, `transformchanged`, `bvchanged`, `dispose`.
 *
 * @public
 */
export class SceneNode
  extends makeObservable(Disposable)<{
    /** Emitted on all ancestors when a node is attached under them. */
    nodeattached: [node: SceneNode];
    /** Emitted on all ancestors when a node is removed from under them. */
    noderemoved: [node: SceneNode];
    /** Emitted when effective visibility changes (considering inheritance). */
    visiblechanged: [node: SceneNode];
    /** Emitted when local/world transform changes. */
    transformchanged: [node: SceneNode];
    /** Emitted when local/world bounding volume changes. */
    bvchanged: [node: SceneNode];
    /** Emitted when the node is disposed. */
    dispose: [];
  }>()
  implements IDisposable
{
  private static _runTimeId = 1;
  /*
  static readonly PICK_INHERITED = -1;
  static readonly PICK_DISABLED = 0;
  static readonly PICK_ENABLED = 1;
  */
  /** Bounding-box draw mode inherited from nearest graph ancestor. */
  static readonly BBOXDRAW_INHERITED = -1;
  /** Disable bounding-box visualization. */
  static readonly BBOXDRAW_DISABLED = 0;
  /** Draw local-space bounding box. */
  static readonly BBOXDRAW_LOCAL = 1;
  /** Draw world-space bounding box. */
  static readonly BBOXDRAW_WORLD = 2;

  /** @internal Runtime unique id. */
  protected readonly _runtimeId: number;
  /** @internal Unique persistent id. */
  protected _id: string;
  /** @internal Prefab id */
  protected _prefabId: string;
  /** @internal Animation set reference. */
  protected _animationSet: DRef<AnimationSet>;
  /** @internal Optional shared model reference for instancing. */
  protected _sharedModel: DRef<SharedModel>;
  /** @internal Model-level morph target groups bound to runtime meshes. */
  protected _morphTargetGroups: SceneMorphTargetGroup[];
  /** @internal Clip test flag used by renderer. */
  protected _clipMode: boolean;
  /** @internal Bounding-box visualization mode. */
  protected _boxDrawMode: number;
  /** @internal Visibility state ('visible'|'hidden'|'inherit'). */
  protected _visible: SceneNodeVisible;
  /**
   * @internal {@link SceneNode.hidden} as last computed, -1 when it has to be computed again: when
   * the show state of the node or an ancestor changed, or the node moved to another parent
   */
  private _hiddenState: number;
  /**
   * @internal What the node takes from its ancestors, as last computed, see the ANCESTRY constants; -1
   * when it has to be computed again: when the node or an ancestor moved to another parent, or its
   * physics, walkability or nav agent changed
   */
  private _ancestryState: number;
  /** @internal {@link SceneNode.batchGroupAbove} as last computed, valid along with _ancestryState */
  private _batchGroupAbove: Nullable<BatchGroup>;
  /** @internal CPU picking flag. */
  protected _pickable: boolean;
  /** @internal GPU picking flag. */
  protected _gpuPickable: boolean;
  /** @internal How the node takes part in cached shadow maps. */
  protected _shadowMobility: ShadowMobility;
  /** Whether characters can walk on it, see {@link SceneNode.walkability}. @internal */
  protected _walkability: NodeWalkability;
  /** @internal Friendly name for debugging/UI. */
  protected _name: string;
  /** @internal Owning scene. */
  protected _scene: Nullable<Scene>;

  /** @internal Local-space bounding volume cache. */
  protected _bv: Nullable<BoundingVolume>;
  /** @internal True if local BV needs recomputing. */
  protected _bvDirty: boolean;
  /** @internal World-space bounding volume cache. */
  protected _bvWorld: Nullable<BoundingVolume>;

  /** @internal Whether this node participates in scene spatial structures (octree). */
  private _placeToOctree: boolean;
  /** @internal If true, this node cannot be cloned/attached as a child (engine policy). */
  private _sealed: boolean;

  /** @internal Parent node. */
  protected _parent: Nullable<SceneNode>;
  /** @internal Children list (DRef for memory/resource mgmt). */
  protected _children: DRef<SceneNode>[];

  /** @internal Local position (observable). */
  protected _position: ObservableVector3;
  /** @internal Local scale (observable). */
  protected _scaling: ObservableVector3;
  /** @internal Local rotation (observable quaternion). */
  protected _rotation: ObservableQuaternion;

  /** @internal Local transform matrix cache. */
  protected _localMatrix: Nullable<Matrix4x4>;
  /** @internal World transform matrix cache. */
  protected _worldMatrix: Nullable<Matrix4x4>;
  /** @internal Determinant of world transform (cached). */
  protected _worldMatrixDet: Nullable<number>;
  /** @internal Inverse world transform matrix cache. */
  protected _invWorldMatrix: Nullable<Matrix4x4>;

  /** @internal Scratch local matrix to avoid allocations. */
  protected _tmpLocalMatrix: Matrix4x4;
  /** @internal Scratch world matrix to avoid allocations. */
  protected _tmpWorldMatrix: Matrix4x4;
  /** @internal Storage of the inverse world matrix, created the first time it is needed. */
  protected _tmpInvWorldMatrix: Nullable<Matrix4x4>;

  /** @internal Monotonically increasing tag for transform changes. */
  protected _transformTag: number;
  /** @internal Increased each time the local transform changes */
  protected _localTransformTag: number;
  /** @internal Stamp of the scene update queue this node is waiting in, see UpdateQueue */
  _updateQueueStamp: number;
  /** @internal Stamp of the scene per-camera update queue this node is waiting in */
  _perCameraQueueStamp: number;
  /** @internal Shared callback used by observables on transform mutation. */
  protected _transformChangeCallback: () => void;

  /** @internal Arbitrary metadata payload for this node. */
  protected _metaData: Nullable<Metadata>;
  /** @internal If greater than zero, suppress transform-change callbacks (during bulk updates). */
  private _disableCallback: number;
  /** @internal User-attached script entries (engine-defined). */
  private _scripts: ScriptAttachment[];
  /** @internal Serialized GPU cloth components owned by this node. */
  private _gpuClothComponents: GPUClothComponent[];
  /** @internal Physics data of this node. */
  private _physics: Nullable<NodePhysics>;
  private _navAgent: Nullable<NavAgent>;
  /**
   * Construct a scene node.
   *
   * @remarks
   * If a `scene` is provided and this is not the root node, the node is reparented
   * under the scene's root immediately.
   *
   * @param scene - Scene that will own this node.
   */
  constructor(scene: Nullable<Scene>) {
    super();
    this._runtimeId = SceneNode._runTimeId++;
    this._id = randomUUID();
    this._prefabId = '';
    this._scene = scene;
    this._name = '';
    this._animationSet = new DRef();
    this._sharedModel = new DRef();
    this._morphTargetGroups = [];
    this._bv = null;
    this._bvWorld = null;
    this._bvDirty = true;
    this._clipMode = true;
    this._boxDrawMode = SceneNode.BBOXDRAW_DISABLED;
    this._visible = 'inherit';
    this._hiddenState = -1;
    this._ancestryState = -1;
    this._batchGroupAbove = null;
    this._pickable = false;
    this._gpuPickable = true;
    this._shadowMobility = 'auto';
    this._walkability = 'inherit';
    this._placeToOctree = true;
    this._sealed = false;
    this._children = [];
    this._transformChangeCallback = () => this._onTransformChanged(true);
    this._position = new ObservableVector3(0, 0, 0).setCallback(this._transformChangeCallback);
    this._scaling = new ObservableVector3(1, 1, 1).setCallback(this._transformChangeCallback);
    this._rotation = new ObservableQuaternion().setCallback(this._transformChangeCallback);
    this._worldMatrix = null;
    this._worldMatrixDet = null;
    this._invWorldMatrix = null;
    this._localMatrix = null;
    this._transformTag = 0;
    this._localTransformTag = 0;
    this._updateQueueStamp = 0;
    this._perCameraQueueStamp = 0;
    this._disableCallback = 0;
    this._tmpLocalMatrix = Matrix4x4.identity();
    this._tmpWorldMatrix = Matrix4x4.identity();
    this._tmpInvWorldMatrix = null;
    this._scripts = [];
    this._gpuClothComponents = [];
    this._physics = null;
    this._navAgent = null;
    this._metaData = null;
    this._parent = null;
    this.reparent(scene?.rootNode ?? null);
  }
  /**
   * Whether the node should be inserted into the scene's spatial structure.
   *
   * @remarks
   * Toggling this hints the scene to (re)place the node in octree/acceleration structures.
   */
  get placeToOctree() {
    return this._placeToOctree;
  }
  set placeToOctree(val) {
    if (!!val !== this._placeToOctree) {
      this._placeToOctree = !!val;
      if (this.isGraphNode()) {
        this.scene?.invalidateNodePlacement(this);
      }
    }
  }
  /**
   * Node's runtime unique identifier
   */
  get runtimeId() {
    return this._runtimeId;
  }
  /**
   * Node's persistent identifier.
   *
   * @remarks
   * Changing this affects serialization and registry lookup; ensure uniqueness.
   */
  get persistentId() {
    return this._id;
  }
  set persistentId(id: string) {
    this._id = id;
  }
  /**
   * If not empty, this node was loaded from a prefab
   *
   * @remarks
   * Internal used for serialization
   */
  get prefabId() {
    return this._prefabId;
  }
  set prefabId(id: string) {
    this._prefabId = id;
  }
  /**
   * Get prefab node this node belongs to, or null if this node does not belongs to any prefab
   * @returns prefab node this node belongs to
   */
  getPrefabNode(): Nullable<SceneNode> {
    return this._prefabId ? this : (this.parent?.getPrefabNode() ?? null);
  }
  /**
   * Arbitrary metadata associated with this node.
   *
   * @remarks
   * Stored and transported with the node; format is application-defined.
   */
  get metaData() {
    return this._metaData;
  }
  set metaData(val: Nullable<Metadata>) {
    this._metaData = val;
  }
  /**
   * Attached script filename or identifier (engine-specific).
   *
   * @remarks
   * Integrates with the engine’s scripting system if available.
   */
  get script() {
    return this._scripts[0]?.script ?? '';
  }
  set script(fileName: string) {
    const script = fileName ?? '';
    if (!script) {
      this._scripts.splice(0, 1);
    } else if (this._scripts[0]) {
      this._scripts[0].script = script;
    } else {
      this._scripts.unshift(new ScriptAttachment(script));
    }
  }
  /**
   * Script component configuration payload used by editor/runtime script components.
   */
  get scriptConfig() {
    return this._scripts[0]?.config ?? null;
  }
  set scriptConfig(value: Nullable<object | unknown[]>) {
    const normalized = normalizeScriptAttachmentConfig(value);
    if (this._scripts[0]) {
      this._scripts[0].config = normalized;
    } else if (normalized != null) {
      this._scripts.unshift(new ScriptAttachment('', normalized));
    }
    if (this._scripts[0] && !this._scripts[0].script && this._scripts[0].config == null) {
      this._scripts.splice(0, 1);
    }
  }
  /**
   * All script attachments on this node.
   */
  get scripts() {
    return this._scripts;
  }
  set scripts(value: ScriptAttachment[]) {
    this._scripts = normalizeScriptAttachments(value);
  }
  /**
   * Script configs for all script attachments.
   */
  get scriptConfigs() {
    return this._scripts.map((item) => item.config);
  }
  set scriptConfigs(value: unknown[]) {
    const next = Array.isArray(value) ? value : [];
    for (let i = 0; i < Math.max(this._scripts.length, next.length); i++) {
      const config = normalizeScriptAttachmentConfig(next[i]);
      if (this._scripts[i]) {
        this._scripts[i].config = config;
      } else if (config != null) {
        this._scripts.push(new ScriptAttachment('', config));
      }
    }
    this._scripts = this._scripts.filter((item) => item.script || item.config != null);
  }
  /** GPU cloth simulations owned by this node. */
  get gpuClothComponents() {
    return this._gpuClothComponents;
  }
  set gpuClothComponents(value: GPUClothComponent[]) {
    const next = [...new Set((value ?? []).filter((component) => !!component && !component.disposed))];
    for (const component of next) {
      if (component.host && component.host !== this) {
        throw new Error('GPU cloth component belongs to another scene node.');
      }
    }
    for (const component of this._gpuClothComponents) {
      if (!next.includes(component)) {
        component.detach(this);
        component.dispose();
      }
    }
    this._gpuClothComponents = next;
    for (const component of next) {
      if (!component.host) {
        component.attach(this);
      }
    }
  }
  /**
   * Physics data of this node - rigid body, colliders, joint, vehicle, wheel -
   * or null.
   *
   * @remarks
   * Simulated by the scene's physics world ({@link Scene.physicsWorld}) while
   * the node is in a scene that has one; otherwise it is only kept, saved and
   * loaded. Replacing it disposes the previous data.
   */
  get physics(): Nullable<NodePhysics> {
    return this._physics;
  }
  set physics(value: Nullable<NodePhysics>) {
    const current = this._physics;
    if (current === (value ?? null)) {
      return;
    }
    if (value?.node && value.node !== this) {
      throw new Error('Physics data already belongs to another scene node.');
    }
    this._physics = value ?? null;
    if (current) {
      current._setNode(null);
      current.dispose();
    }
    value?._setNode(this);
    this.invalidateAncestry();
  }
  /**
   * Walks this node through the scene on its nav meshes, or null.
   *
   * @remarks
   * Replacing it disposes the previous one.
   */
  get navAgent(): Nullable<NavAgent> {
    return this._navAgent;
  }
  set navAgent(value: Nullable<NavAgent>) {
    const current = this._navAgent;
    if (current === (value ?? null)) {
      return;
    }
    if (value?.node && value.node !== this) {
      throw new Error('Nav agent already belongs to another scene node.');
    }
    this._navAgent = value ?? null;
    if (current) {
      current._setNode(null);
      current.dispose();
    }
    value?._setNode(this);
    this.invalidateAncestry();
  }
  /** Adds a GPU cloth component to this node. */
  addGPUClothComponent(component: GPUClothComponent) {
    this.gpuClothComponents = [...this._gpuClothComponents, component];
    return component;
  }
  /** Removes and disposes a GPU cloth component from this node. */
  removeGPUClothComponent(component: GPUClothComponent) {
    if (!this._gpuClothComponents.includes(component)) {
      return false;
    }
    this.gpuClothComponents = this._gpuClothComponents.filter((item) => item !== component);
    return true;
  }
  /**
   * Display name of the node (for UI/debugging).
   */
  get name() {
    return this._name;
  }
  set name(val: string) {
    this._name = val || '';
  }
  /** The owning scene. */
  get scene() {
    return this._scene;
  }
  /**
   * Whether this node is currently attached under the scene's root.
   */
  get attached() {
    if (!this._scene) {
      return false;
    }
    let node: Nullable<SceneNode> = this;
    while (node && node !== this._scene.rootNode) {
      node = node.parent;
    }
    return node === this._scene.rootNode;
  }
  /**
   * If true, the node is logically sealed; some operations (like cloning as child)
   * may be restricted by engine policies.
   */
  get sealed() {
    return this._sealed;
  }
  set sealed(val) {
    this._sealed = val;
  }
  /**
   * Lazily created animation set for this node.
   *
   * @remarks
   * Accessing this schedules the node for update in the scene.
   */
  get animationSet() {
    if (!this._animationSet.get()) {
      this._animationSet.set(new AnimationSet(this));
      this.scene?.queueUpdateNode(this);
    }
    return this._animationSet.get()!;
  }
  /**
   * Shared model reference for instancing/streaming systems.
   */
  get sharedModel() {
    return this._sharedModel.get();
  }
  set sharedModel(model: Nullable<SharedModel>) {
    this._sharedModel.set(model);
  }
  /** Runtime morph target groups bound to this model instance. */
  get morphTargetGroups(): SceneMorphTargetGroup[] {
    return this._morphTargetGroups;
  }
  set morphTargetGroups(groups: SceneMorphTargetGroup[]) {
    this._morphTargetGroups = (groups ?? []).filter((group) => !!group?.name && group.bindings.length > 0);
  }
  /**
   * Clone this node.
   *
   * @remarks
   * If a shared model exists, it may create an instanced node. The clone is
   * attached under the same parent; children are cloned based on `method` and `recursive`.
   *
   * @param method - Clone method ('deep' or 'instance').
   * @param recursive - Whether children are cloned recursively.
   * @returns New node instance
   */
  async clone(): Promise<this> {
    this.iterate((node) => {
      if (node.isClipmapTerrain()) {
        throw new Error('Cloning terrain node is not allowed');
      }
    });
    const parent = this.parent;
    const tmpParent = new SceneNode(this.scene);
    const data = await getEngine().resourceManager.serializeObject(this);
    const other = (await getEngine().resourceManager.deserializeObject<this>(tmpParent, data))!;
    other.persistentId = randomUUID();
    other.parent = parent;
    tmpParent.dispose();
    const postClonePromises: Promise<void>[] = [];
    other.iterate((node) => {
      const P = node.onPostClone();
      if (P instanceof Promise) {
        postClonePromises.push(P);
      }
    });
    if (postClonePromises.length > 0) {
      await Promise.all(postClonePromises);
    }
    return other;
  }
  /**
   * Whether the given node is a direct child of this node.
   * @param child - The node to be checked
   * @returns true if the given node is a direct child of this node, false otherwise
   */
  hasChild(child: SceneNode) {
    return child && child.parent === this;
  }
  /**
   * Remove all children from this node.
   */
  removeChildren() {
    while (this._children.length) {
      this._children[0].get()!.remove();
    }
  }
  /**
   * Whether this node is an ancestor (direct or indirect) of the given node.
   */
  isParentOf(child: Nullable<SceneNode>) {
    while (child && child !== this) {
      child = child.parent!;
    }
    return child === this;
  }
  /**
   * Detach this node from its parent.
   *
   * @returns this
   */
  remove() {
    this.parent = null;
    return this;
  }
  /**
   * Depth-first traversal of this node's subtree (pre-order).
   *
   * @param v - Visitor invoked on each node.
   */
  traverse(v: Visitor<SceneNode>) {
    v.visit(this);
    for (const child of this._children) {
      child.get()!.traverse(v);
    }
  }
  /**
   * Iterate self and descendants in pre-order.
   *
   * Warning: Do not remove children during this iteration. To allow removal, use `iterateBottomToTop`.
   *
   * @param callback - Called for each node; if returns true, iteration stops.
   * @returns If returns true, the iteration will immediately stop.
   */
  iterate(callback: NodeIterateFunc) {
    if (callback(this)) {
      return true;
    }
    for (const child of this._children) {
      if (child.get()!.iterate(callback)) {
        return true;
      }
    }
    return false;
  }
  /**
   * Iterate self and descendants in reverse post-order (bottom-to-top).
   *
   * Child nodes can be safely removed during this iteration.
   *
   * @param callback - Called for each node; if returns true, iteration stops.
   * @returns If returns true, the iteration will immediately stop.
   */
  iterateBottomToTop(callback: NodeIterateFunc) {
    for (let i = this._children.length - 1; i >= 0; i--) {
      const child = this._children[i];
      if (child.get()!.iterateBottomToTop(callback)) {
        return true;
      }
    }
    if (callback(this)) {
      return true;
    }
    return false;
  }
  /** Type guard: true if this node is a graph node. */
  isGraphNode(): this is GraphNode {
    return false;
  }
  /** Type guard: true if this node is a light. */
  isLight(): this is BaseLight {
    return false;
  }
  /** Type guard: true if this node is a local fog volume. */
  isLocalFogVolume(): this is LocalFogVolume {
    return false;
  }
  /** Type guard: true if this node is a nav mesh volume. */
  isNavMeshVolume(): this is NavMeshVolume {
    return false;
  }
  /** Type guard: true if this node is a nav area volume. */
  isNavAreaVolume(): this is NavAreaVolume {
    return false;
  }
  /** Type guard: true if this node is a nav link. */
  isNavLink(): this is NavLink {
    return false;
  }
  /** Type guard: true if this node is a mesh. */
  isMesh(): this is Mesh {
    return false;
  }
  /** Type guard: true if this node is a sprite */
  isSprite(): this is Sprite {
    return false;
  }
  /** Type guard: true if this node is a MSDF text sprite */
  isMSDFTextSprite(): this is MSDFTextSprite {
    return false;
  }
  /** Type guard: true if this node is a MSDF text sprite */
  isMSDFText(): this is MSDFText {
    return false;
  }
  /** Type guard: true if this node is a water node. */
  isWater(): this is Water {
    return false;
  }
  /** Type guard: true if this node is a hair node. */
  isHair(): this is HairNode {
    return false;
  }
  /** Type guard: true if this node is a particle system. */
  isParticleSystem(): this is ParticleSystem {
    return false;
  }
  /** Type guard: true if this node is a particle emitter. */
  isParticleEmitter(): this is ParticleEmitter {
    return false;
  }
  /** Type guard: true if this node is a batch group. */
  isBatchGroup(): this is BatchGroup {
    return false;
  }
  /** Type guard: true if this node is a clipmap terrain. */
  isClipmapTerrain(): this is ClipmapTerrain {
    return false;
  }
  /** true if this is a camera node, false otherwise */
  isCamera(): this is Camera {
    return false;
  }
  /** true if this is a punctual light node, false otherwise */
  isPunctualLight(): this is PunctualLight {
    return false;
  }
  /**
   * Computes the bounding volume of the node
   * @returns The output bounding volume
   */
  computeBoundingVolume(): Nullable<BoundingVolume> {
    return null;
  }
  /**
   * Gets the bounding volume of the node
   * @returns The bounding volume of the node
   */
  getBoundingVolume(): Nullable<BoundingVolume> {
    if (this._bvDirty) {
      this._bv = this.computeBoundingVolume();
      this._bvDirty = false;
    }
    return this._bv;
  }
  /**
   * Sets the bounding volume of the node
   * @param bv - The bounding volume to set
   */
  setBoundingVolume(bv: BoundingVolume) {
    if (bv !== this._bv) {
      this._bv = bv;
      this._bvDirty = !this._bv;
      this.invalidateWorldBoundingVolume(false);
    }
  }
  /**
   * Gets the world space bounding volume of the node
   * @returns The world space bounding volume of the node
   */
  getWorldBoundingVolume(): Nullable<BoundingVolume> {
    if (!this._bvWorld) {
      this._bvWorld = this.computeWorldBoundingVolume(this.getBoundingVolume());
    }
    return this._bvWorld;
  }
  /**
   * Computes the world space bounding volume of the node
   * @returns The output bounding volume
   */
  computeWorldBoundingVolume(localBV: Nullable<BoundingVolume>): Nullable<BoundingVolume> {
    return localBV?.transform(this.worldMatrix) ?? null;
  }
  /**
   * Force the bounding volume to be recalculated
   */
  invalidateBoundingVolume() {
    this._bvDirty = true;
    this.invalidateWorldBoundingVolume(false);
  }
  /** Force the world space bounding volume to be recalculated */
  invalidateWorldBoundingVolume(transformChanged: boolean) {
    this._bvWorld = null;
    if (this._scene) {
      if (transformChanged) {
        this.iterate((node) => {
          if (node.isGraphNode()) {
            this._scene!.invalidateNodePlacement(node);
          }
        });
      } else if (this.isGraphNode()) {
        this._scene.invalidateNodePlacement(this);
      }
      this.dispatchEvent('bvchanged', this);
    }
  }
  /** Clip mode */
  get clipTestEnabled() {
    return this._clipMode;
  }
  set clipTestEnabled(val) {
    this._clipMode = val;
  }
  /** Computed value of show state */
  get hidden(): boolean {
    // Kept, as culling asks it of every node every frame: a node that inherits it asks its parent,
    // so the ancestors of a node that has it kept have it kept too (see invalidateHidden)
    if (this._hiddenState < 0) {
      this._hiddenState = (this._visible === 'inherit' ? !!this._parent?.hidden : this._visible === 'hidden')
        ? 1
        : 0;
    }
    return this._hiddenState === 1;
  }
  /** @internal Whether the node or anything below it is shown */
  _isAnyShown(): boolean {
    return !this.hidden || this._children.some((child) => child.get()!._isAnyShown());
  }
  /**
   * Tells the physics of this node and those above it, as far as they are hidden, that something
   * below them was hidden, shown, added or removed
   */
  private notifyShownBelowChanged() {
    let node: Nullable<SceneNode> = this;
    while (node?.hidden) {
      node._physics?._hostShownChanged();
      node = node._parent;
    }
  }
  /** Has {@link SceneNode.hidden} computed again for the node and its descendants */
  private invalidateHidden() {
    if (this._hiddenState < 0) {
      // Nor do its descendants that inherit it have it kept, and the others do not depend on it
      return;
    }
    this._hiddenState = -1;
    for (const child of this._children) {
      child.get()?.invalidateHidden();
    }
  }
  /**
   * The nearest batch group above the node, which draws the node along with its other meshes; null
   * if there is none.
   * @internal
   */
  get batchGroupAbove(): Nullable<BatchGroup> {
    this.resolveAncestry();
    return this._batchGroupAbove;
  }
  /**
   * Whether a rigid body that is not static, or a character controller, is on the node or a node
   * above it, so that the node moves with the simulation.
   * @internal
   */
  get movedByPhysics(): boolean {
    return (this.resolveAncestry() & ANCESTRY_MOVED_BY_PHYSICS) !== 0;
  }
  /**
   * Whether something of its own moves the node: the nearest rigid body on or above it is not static,
   * or what is on or above it is a character. It is nothing to stand on or to walk around then, as it
   * will not stay.
   */
  get _movesByItself(): boolean {
    return (this.resolveAncestry() & ANCESTRY_MOVES_BY_ITSELF) !== 0;
  }
  /** {@link SceneNode.walkability} with 'inherit' resolved. */
  get _resolvedWalkability(): Exclude<NodeWalkability, 'inherit'> {
    return WALKABILITIES[this.resolveAncestry() >> ANCESTRY_WALKABILITY_SHIFT];
  }
  /** @internal Told that the rigid body or character controller of the node may have changed */
  _physicsMotionChanged() {
    this.invalidateAncestry();
  }
  /**
   * What the node takes from its ancestors, kept like {@link SceneNode.hidden}: shadow casting and
   * distance fields ask it of every node every frame, and it changes only when the node or an
   * ancestor moves to another parent or has its physics changed
   */
  private resolveAncestry(): number {
    if (this._ancestryState < 0) {
      const physics = this._physics;
      const body = physics?.body;
      let state =
        (body && body.motionType !== 'static') || physics?.character ? ANCESTRY_MOVED_BY_PHYSICS : 0;
      let group: Nullable<BatchGroup> = null;
      const parent = this._parent;
      const above = parent?.resolveAncestry() ?? 0;
      if (parent) {
        state |= above & ANCESTRY_MOVED_BY_PHYSICS;
        group = parent.isBatchGroup() ? parent : parent._batchGroupAbove;
      }
      const isCharacter = !!physics?.character || !!this._navAgent;
      if (isCharacter) {
        state |= ANCESTRY_MOVES_BY_ITSELF;
      } else if (body) {
        state |= body.motionType !== 'static' ? ANCESTRY_MOVES_BY_ITSELF : 0;
      } else {
        state |= above & ANCESTRY_MOVES_BY_ITSELF;
      }
      // In its own way, it would not get off the spot
      const walkability = isCharacter ? 'ignored' : this._walkability;
      state |=
        (walkability === 'inherit'
          ? above >> ANCESTRY_WALKABILITY_SHIFT
          : WALKABILITIES.indexOf(walkability)) << ANCESTRY_WALKABILITY_SHIFT;
      this._batchGroupAbove = group;
      this._ancestryState = state;
    }
    return this._ancestryState;
  }
  /** Has what the node and its descendants take from their ancestors computed again */
  private invalidateAncestry() {
    if (this._ancestryState < 0) {
      // Nor do its descendants have it kept, as they compute it from its own
      return;
    }
    this._ancestryState = -1;
    this._batchGroupAbove = null;
    for (const child of this._children) {
      child.get()?.invalidateAncestry();
    }
  }
  /** Show state */
  get showState() {
    return this._visible;
  }
  set showState(val) {
    if (val !== this._visible) {
      const prevHidden = this.hidden;
      this._visible = val;
      this.invalidateHidden();
      if (prevHidden !== this.hidden) {
        if (this.isGraphNode()) {
          this._scene?.invalidateNodePlacement(this);
        }
        let parent: Nullable<SceneNode> = this;
        while (parent) {
          parent.dispatchEvent('visiblechanged', this);
          parent = parent.parent;
        }
        this.notifyHiddenChanged();
        this._parent?.notifyShownBelowChanged();
      }
    }
  }
  /** Whether this node is enabled for CPU picking */
  get pickable() {
    return this._pickable;
  }
  set pickable(val) {
    this._pickable = !!val;
  }
  /** Whether this node is enabled for GPU picking */
  get gpuPickable() {
    return this._gpuPickable;
  }
  set gpuPickable(val) {
    this._gpuPickable = !!val;
  }
  /**
   * How this node takes part in the shadow maps of lights that cache them, see
   * {@link ShadowMobility}. Default 'auto'. Only meaningful for nodes that cast shadows. A mesh in a
   * batch group is drawn with the group, so the group's setting applies to it, and under 'auto' the
   * whole group is drawn every frame if one of its meshes moves by itself.
   */
  get shadowMobility(): ShadowMobility {
    return this._shadowMobility;
  }
  set shadowMobility(val: ShadowMobility) {
    if (val !== this._shadowMobility) {
      this._shadowMobility = val;
      this._scene?.notifyShadowCasterChanged(this);
    }
  }
  /**
   * How this node and those below it count where characters can walk, when a nav mesh is built, see
   * {@link NodeWalkability}. Default 'inherit'.
   */
  get walkability(): NodeWalkability {
    return this._walkability;
  }
  set walkability(val: NodeWalkability) {
    if (val !== this._walkability) {
      this._walkability = val;
      this.invalidateAncestry();
    }
  }
  /**
   * Finds a scene node by its persistent ID.
   *
   * @typeParam T - Expected node type.
   * @param id - Persistent identifier to match against `SceneNode.persistentId`.
   * @returns The first matching node, or `null` if not found.
   */
  findNodeById<T extends SceneNode>(id: string): T {
    let node: Nullable<T> = null;
    this.iterate((child) => {
      if (child.persistentId === id) {
        node = child as T;
        return true;
      }
    });
    return node as unknown as T;
  }
  /**
   * Finds a skeleton object by its persistent ID.
   * @param id - Persistent identifier to match against `Skeleton.persistentId`.
   * @returns The first matchign node, or `null` if not found.
   */
  findSkeletonById(id: string) {
    return this.findSkinBindingById(id);
  }
  /**
   * Finds a skin binding by its persistent ID.
   * @param id - Persistent identifier to match against `SkinBinding.persistentId`.
   * @returns The first matching binding, or `null` if not found.
   */
  findSkinBindingById(id: string) {
    const prefabNode = this.getPrefabNode() ?? this;
    let sk: Nullable<DRef<SkinBinding>> = null;
    prefabNode.iterate((node) => {
      sk = node.animationSet.skeletons.find((s) => s.get()!.persistentId === id) ?? null;
      return !!sk;
    });
    // avoid ts2339 compilation error (maybe a typescript bug?)
    return (sk as Nullable<DRef<SkinBinding>>)?.get() ?? null;
  }
  /**
   * Finds a shared skeleton rig by its persistent ID.
   * @param id - Persistent identifier to match against `SkeletonRig.persistentId`.
   * @returns The first matching rig, or `null` if not found.
   */
  findSkeletonRigById(id: string) {
    const prefabNode = this.getPrefabNode() ?? this;
    let rig: Nullable<DRef<SkeletonRig>> = null;
    prefabNode.iterate((node) => {
      rig = node.animationSet.rigs.find((s) => s.get()!.persistentId === id) ?? null;
      return !!rig;
    });
    return (rig as Nullable<DRef<SkeletonRig>>)?.get() ?? null;
  }
  /**
   * Finds a scene node by name.
   *
   * If multiple nodes share the same name, returns the first match encountered
   * during traversal.
   *
   * @typeParam T - Expected node type.
   * @param name - Node name to match.
   * @returns The first matching node, or `null` if not found.
   *
   * @remarks
   * Names are not guaranteed unique. Prefer IDs for stable references.
   */
  findNodeByName<T extends SceneNode>(name: string): Nullable<T> {
    let node: Nullable<T> = null;
    this.iterate((child) => {
      if (child.name === name) {
        node = child as T;
        return true;
      }
    });
    return node;
  }

  /** Computed value for bounding box draw mode */
  get computedBoundingBoxDrawMode(): number {
    if (this._boxDrawMode === SceneNode.BBOXDRAW_INHERITED) {
      let parent = this.parent;
      while (parent && !parent.isGraphNode()) {
        parent = parent.parent;
      }
      return parent?.computedBoundingBoxDrawMode ?? SceneNode.BBOXDRAW_DISABLED;
    }
    return this._boxDrawMode;
  }
  /** Bounding box draw mode */
  get boundingBoxDrawMode() {
    return this._boxDrawMode;
  }
  set boundingBoxDrawMode(mode) {
    this._boxDrawMode = mode;
  }
  /** @internal */
  private matchesMorphTargetBinding(mesh: Mesh, binding: MorphTargetBindingView): boolean {
    const assetBinding = getSceneMeshAssetBinding(mesh);
    if (binding.node && assetBinding?.node !== binding.node) {
      return false;
    }
    if (binding.mesh && binding.mesh !== mesh && assetBinding?.mesh !== binding.mesh) {
      return false;
    }
    return true;
  }
  /** @internal */
  private applyMorphTargetBindingWeight(mesh: Mesh, binding: MorphTargetBindingView, weight: number): void {
    if (!this.matchesMorphTargetBinding(mesh, binding)) {
      return;
    }
    const targetWeight = weight * binding.weight;
    const targetIndex = binding.targetIndex;
    if (typeof targetIndex === 'number' && targetIndex >= 0 && targetIndex < mesh.getNumMorphTargets()) {
      mesh.setMorphWeightByIndex(targetIndex, targetWeight);
      return;
    }
    if (binding.targetName) {
      mesh.setMorphWeight(binding.targetName, targetWeight);
    }
  }
  /** @internal */
  private getMorphTargetGroupRoot(): SceneNode {
    let node: Nullable<SceneNode> = this;
    while (node) {
      if (node._morphTargetGroups.length > 0 || node.sharedModel) {
        return node;
      }
      node = node.parent;
    }
    return this.getPrefabNode() ?? this;
  }
  /** @internal */
  private applyMorphTargetGroupWeight(group: { bindings: MorphTargetBindingView[] }, weight: number) {
    const root = this.getMorphTargetGroupRoot();
    root.iterate((node) => {
      if (node.isMesh()) {
        for (const binding of group.bindings) {
          this.applyMorphTargetBindingWeight(node, binding, weight);
        }
      }
    });
  }
  /** @internal */
  private getRuntimeMorphTargetGroup(name: string): Nullable<SceneMorphTargetGroup> {
    const root = this.getMorphTargetGroupRoot();
    return root._morphTargetGroups.find((group) => group.name === name) ?? null;
  }
  /** Returns serialized morph target groups for this node. */
  getSerializedMorphTargetGroups(): SerializedMorphTargetGroup[] {
    return this._morphTargetGroups
      .map((group) => ({
        name: group.name,
        isBinary: group.isBinary,
        weight: group.weight ?? 0,
        bindings: group.bindings
          .filter((binding) => !!binding.mesh)
          .map((binding) => ({
            meshId: binding.mesh.persistentId,
            targetIndex: binding.targetIndex,
            targetName: binding.targetName,
            weight: binding.weight
          }))
      }))
      .filter((group) => group.bindings.length > 0);
  }
  /** Restores serialized morph target groups for this node. */
  setSerializedMorphTargetGroups(groups: SerializedMorphTargetGroup[]) {
    const runtimeGroups: SceneMorphTargetGroup[] = [];
    for (const group of groups ?? []) {
      if (!group?.name || !Array.isArray(group.bindings)) {
        continue;
      }
      const bindings: SceneMorphTargetBinding[] = [];
      for (const binding of group.bindings) {
        const mesh = binding?.meshId ? this.findNodeById(binding.meshId) : null;
        if (mesh?.isMesh()) {
          bindings.push({
            mesh,
            targetIndex: binding.targetIndex,
            targetName: binding.targetName,
            weight: typeof binding.weight === 'number' ? binding.weight : 1
          });
        }
      }
      if (bindings.length > 0) {
        runtimeGroups.push({
          name: group.name,
          bindings,
          isBinary: group.isBinary,
          weight: typeof group.weight === 'number' ? group.weight : 0
        });
      }
    }
    this._morphTargetGroups = runtimeGroups;
    for (const group of this._morphTargetGroups) {
      this.applyMorphTargetGroupWeight(group, group.weight ?? 0);
    }
  }
  /**
   * Force transform update and notify descendants.
   * @param invalidateLocal - If true, also invalidate local matrix; otherwise only invalidate world matrix.
   */
  invalidateTransform(invalidateLocal = true) {
    this._onTransformChanged(invalidateLocal);
  }
  /**
   * Set morph target weight by name for all meshes in the subtree.
   * @param name - Morph target name
   * @param weight - Morph target weight
   */
  setMorphTargetWeight(name: string, weight: number) {
    const root = this.getPrefabNode() ?? this;
    root.iterate((node) => {
      if (node.isMesh()) {
        const index = node.getMorphTargetIndexByName(name);
        if (index >= 0) {
          node.setMorphWeightByIndex(index, weight);
        }
      }
    });
  }
  /**
   * Set morph target group weight for the model instance.
   * @param name - Morph target group name
   * @param weight - Group weight
   */
  setMorphTargetGroupWeight(name: string, weight: number) {
    const runtimeGroup = this.getRuntimeMorphTargetGroup(name);
    if (runtimeGroup) {
      const groupWeight = runtimeGroup.isBinary ? (weight > 0.5 ? 1 : 0) : weight;
      runtimeGroup.weight = groupWeight;
      this.applyMorphTargetGroupWeight(runtimeGroup, groupWeight);
      return;
    }
    const root = this.getMorphTargetGroupRoot();
    const group = root.sharedModel?.getMorphTargetGroup(name);
    if (!group) {
      this.setMorphTargetWeight(name, weight);
      return;
    }
    const groupWeight = group.isBinary ? (weight > 0.5 ? 1 : 0) : weight;
    this.applyMorphTargetGroupWeight(group, groupWeight);
  }
  /**
   * Get morph target group weight.
   * @param name - Morph target group name
   * @returns The group weight, or 0 if no group was found
   */
  getMorphTargetGroupWeight(name: string): number {
    const runtimeGroup = this.getRuntimeMorphTargetGroup(name);
    return runtimeGroup?.weight ?? 0;
  }
  /**
   * Collect all morph target names from meshes in the subtree.
   * @returns Array of unique morph target names
   */
  collectMorphTargetNames(): string[] {
    const root = this.getPrefabNode() ?? this;
    const names = new Set<string>();
    root.iterate((node) => {
      if (node.isMesh()) {
        for (let i = 0; i < node.getNumMorphTargets(); i++) {
          names.add(node.getMorphTargetName(i)!);
        }
      }
    });
    return Array.from(names);
  }
  /**
   * Collect all model-level morph target group names.
   * @returns Array of morph target group names
   */
  collectMorphTargetGroupNames(): string[] {
    const root = this.getMorphTargetGroupRoot();
    if (root._morphTargetGroups.length > 0) {
      return root._morphTargetGroups.map((group) => group.name);
    }
    const groups = root.sharedModel?.morphTargetGroups;
    return groups ? groups.map((group) => group.name) : [];
  }
  /** Get called when the node was just created by cloning from other node */
  protected onPostClone(): void | Promise<void> {}
  /** Disposes the node */
  protected onDispose() {
    super.onDispose();
    for (const component of this._gpuClothComponents.splice(0)) {
      component.detach(this);
      component.dispose();
    }
    this.physics = null;
    this.navAgent = null;
    this.remove();
    this.removeChildren();
    this._animationSet.dispose();
    this._sharedModel.dispose();
  }
  /** @internal */
  protected _setParent(p: Nullable<SceneNode>) {
    if (p && p._scene !== this._scene) {
      throw new Error('Parent node and child node must belongs to the same scene');
    }
    let lastParent = this._parent;
    let newParent = p;
    if (newParent !== lastParent) {
      const willDetach = (!p || !p.attached) && this.attached;
      const willAttach = !this.attached && p && p.attached;
      const prevHidden = this.hidden;
      if (newParent) {
        newParent._children.push(new DRef(this));
      }
      if (this._parent) {
        const index = this._parent._children.findIndex((val) => val.get() === this);
        this._parent._children[index].dispose();
        this._parent._children.splice(index, 1);
      }
      this._parent = p;
      this.invalidateHidden();
      this.invalidateAncestry();
      this._onTransformChanged(false);
      if (willDetach) {
        this._detached();
      }
      if (willAttach) {
        this._attached();
      }
      if (!willDetach && !willAttach && this.attached && prevHidden !== this.hidden) {
        // Moved under a parent that is hidden while the old one was not, or the other way.
        this.notifyHiddenChanged();
      }
      lastParent?.notifyShownBelowChanged();
      newParent?.notifyShownBelowChanged();
      while (lastParent) {
        lastParent.dispatchEvent('noderemoved', this);
        lastParent = lastParent.parent;
      }
      while (newParent) {
        newParent.dispatchEvent('nodeattached', this);
        newParent = newParent.parent;
      }
    }
  }
  /** @internal */
  protected _onTransformChanged(invalidateLocal: boolean) {
    if (invalidateLocal) {
      this._localTransformTag++;
    }
    if (this._disableCallback > 0) {
      return;
    }
    if (invalidateLocal) {
      this._localMatrix = null;
    }
    // Drop the cached world matrices before any listener runs, so one reading the
    // world matrix or bounding volume from an event sees the new transform
    const hadWorldMatrix = !!this._worldMatrix;
    if (hadWorldMatrix) {
      this._transformTag++;
      this._worldMatrix = null;
      this._invWorldMatrix = null;
      this._worldMatrixDet = null;
    }
    // A synchronized subtree is invalidated recursively below, so each node can
    // update its own placement once instead of rescanning all descendants here.
    this.invalidateWorldBoundingVolume(!hadWorldMatrix);
    this.dispatchEvent('transformchanged', this);
    if (hadWorldMatrix) {
      for (const child of this._children) {
        child.get()!._onTransformChanged(false);
      }
    }
  }
  /**
   * Get called when this node is attached to scene
   */
  protected _onAttached() {}
  /**
   * Get called when this node is detached from scene
   */
  protected _onDetached() {}
  /** @internal */
  protected _attached() {
    this.iterate((child) => {
      this.scene!.queueUpdateNode(child);
      child._onAttached();
      for (const component of child._gpuClothComponents) {
        component.hostAttached();
      }
      child._physics?._hostAttached();
      child._navAgent?._hostAttached();
    });
  }
  /** @internal */
  protected _detached() {
    this.iterate((child) => {
      for (const component of child._gpuClothComponents) {
        component.hostDetached();
      }
      child._physics?._hostDetached();
      child._navAgent?._hostDetached();
      child._onDetached();
    });
  }
  /** @internal */
  notifyHiddenChanged() {
    this._visibleChanged();
    this._physics?._hostShownChanged();
    for (const child of this._children) {
      if (child.get()!.showState === 'inherit') {
        child.get()!.notifyHiddenChanged();
      }
    }
  }
  /** @internal */
  protected _visibleChanged() {}
  /** Parent of the xform */
  get parent() {
    return this._parent;
  }
  set parent(p) {
    if (p !== this._parent) {
      this._setParent(p);
    }
  }
  /** Children of this xform */
  get children(): SceneNode[] {
    return this._children.map((child) => child.get()!);
  }
  /**
   * Position of this node among its parent's children, or -1 if it has no parent.
   *
   * Setting it moves the node to that position within the same parent, so a node detached
   * and attached again can be put back where it was. It never throws: an index past the
   * end puts the node last, and one that is no position at all (negative, NaN, not a
   * number) leaves the node where it is, as does having no parent. Only the order
   * changes: no attach or remove events are dispatched.
   */
  get siblingIndex(): number {
    return this._parent ? this._parent._children.findIndex((child) => child.get() === this) : -1;
  }
  set siblingIndex(index: number) {
    const siblings = this._parent?._children;
    if (!siblings || typeof index !== 'number' || !(index >= 0)) {
      return;
    }
    const from = siblings.findIndex((child) => child.get() === this);
    if (from < 0) {
      return;
    }
    const to = Math.min(siblings.length - 1, Math.floor(index));
    if (from !== to) {
      const [ref] = siblings.splice(from, 1);
      siblings.splice(to, 0, ref);
    }
  }
  /**
   * Puts the listed children in the listed order, in the places they hold now among the
   * children left out; nodes that are not children of this node are skipped. Only the order
   * changes: no attach or remove events are dispatched.
   * @internal
   */
  _orderChildren(order: readonly SceneNode[]) {
    const listed = new Set(order);
    const refs = new Map<SceneNode, DRef<SceneNode>>();
    const slots: number[] = [];
    this._children.forEach((ref, i) => {
      const child = ref.get()!;
      if (listed.has(child)) {
        refs.set(child, ref);
        slots.push(i);
      }
    });
    let next = 0;
    for (const child of order) {
      const ref = refs.get(child);
      if (ref) {
        this._children[slots[next++]] = ref;
        refs.delete(child);
      }
    }
  }
  /**
   * Position of the xform relative to it's parent
   */
  get position(): Vector3 {
    return this._position;
  }
  set position(val: Vector3) {
    this._position.setXYZ(val[0], val[1], val[2]);
  }
  /**
   * Scaling of the xform
   */
  get scale(): Vector3 {
    return this._scaling;
  }
  set scale(val: Vector3) {
    this._scaling.setXYZ(val[0], val[1], val[2]);
  }
  /**
   * Rotation of the xform
   */
  get rotation(): Quaternion {
    return this._rotation;
  }
  set rotation(val: Quaternion) {
    this._rotation.setXYZW(val[0], val[1], val[2], val[3]);
  }
  /**
   * Transform world coordinate to local space
   * @param v - point or vector in world space
   * @param result - The output result
   * @returns The transformed local space coordinate
   */
  worldToThis(v: Vector3, result?: Vector3): Vector3;
  worldToThis(v: Vector4, result?: Vector4): Vector4;
  worldToThis(v: Vector3 | Vector4, result?: Vector3 | Vector4): Vector3 | Vector4 {
    if (v instanceof Vector3) {
      result = result || new Vector3();
      this.invWorldMatrix.transformPointAffine(v, result as Vector3);
      return result;
    } else {
      result = result || new Vector4();
      this.invWorldMatrix.transformAffine(v, result as Vector4);
      return result;
    }
  }
  /**
   * Transform coordinate in other coordinate space to local space
   * @param other - The other coordinate space
   * @param v - point or vector in other coordinate space
   * @param result - The output result
   * @returns The transformed local space coordinate
   */
  otherToThis(other: SceneNode, v: Vector3, result?: Vector3): Vector3;
  otherToThis(other: SceneNode, v: Vector4, result?: Vector4): Vector4;
  otherToThis(other: SceneNode, v: Vector3 | Vector4, result?: Vector3 | Vector4): Vector3 | Vector4 {
    return this.worldToThis(other.thisToWorld(v as any, result as any), result as any);
  }
  /**
   * Transform local coordinate to world space
   * @param v - point or vector in local space
   * @param result - The output result
   * @returns The transformed world space coordinate
   */
  thisToWorld(v: Vector3, result?: Vector3): Vector3;
  thisToWorld(v: Vector4, result?: Vector4): Vector4;
  thisToWorld(v: Vector3 | Vector4, result?: Vector3 | Vector4): Vector3 | Vector4 {
    if (v instanceof Vector3) {
      result = result || new Vector3();
      this.worldMatrix.transformPointAffine(v, result as Vector3);
      return result;
    } else {
      result = result || new Vector4();
      this.worldMatrix.transformAffine(v, result as Vector4);
      return result;
    }
  }
  /**
   * Transform local space coordinate to other coordinate space
   * @param other - The other coordinate space
   * @param v - point or vector in localspace
   * @param result - The output result
   * @returns The transformed coordinate in other coordinate space
   */
  thisToOther(other: SceneNode, v: Vector3, result?: Vector3): Vector3;
  thisToOther(other: SceneNode, v: Vector4, result?: Vector4): Vector4;
  thisToOther(other: SceneNode, v: Vector3 | Vector4, result?: Vector3 | Vector4): Vector3 | Vector4 {
    return other.worldToThis(this.thisToWorld(v as any, result as any), result as any);
  }
  /**
   * Gets the position of the xform in world space
   * @returns position of the xform in world space
   */
  getWorldPosition(outPos?: Vector3) {
    return (
      outPos?.setXYZ(this.worldMatrix.m03, this.worldMatrix.m13, this.worldMatrix.m23) ??
      new Vector3(this.worldMatrix.m03, this.worldMatrix.m13, this.worldMatrix.m23)
    );
  }
  /**
   * Moves the xform by an offset vector
   * @param delta - The offset vector
   * @returns self
   */
  moveBy(delta: Vector3) {
    this._position.addBy(delta);
    return this;
  }
  /**
   * Scales the xform by a given scale factor
   * @param factor - The scale factor
   * @returns self
   */
  scaleBy(factor: Vector3) {
    this._scaling.mulBy(factor);
    return this;
  }
  /**
   * Sets the local transform matrix of the xform
   * @param matrix - The transform matrix to set
   * @returns self
   */
  setLocalTransform(matrix: Matrix4x4) {
    this._disableCallback++;
    matrix.decompose(this._scaling, this._rotation, this._position);
    this._disableCallback--;
    this._onTransformChanged(true);
    return this;
  }
  /**
   * Sets the node's local transform so that its world position and rotation
   * become the given ones.
   *
   * @remarks
   * Used to write back poses computed in world space, by a physics engine for
   * instance. Either argument may be omitted to keep that part. Local scale is
   * kept. The rotation is exact only when no ancestor has a non-uniform scale,
   * which would make the world rotation a shear. The transform-changed
   * notification fires once.
   *
   * @param position - World position, or null to keep the current one.
   * @param rotation - World rotation, or null to keep the current one.
   * @returns self
   */
  setWorldPose(position: Nullable<Vector3>, rotation?: Nullable<Quaternion>) {
    const parent = this._parent;
    this._disableCallback++;
    if (position) {
      if (parent) {
        parent.invWorldMatrix.transformPointAffine(position, this._position);
      } else {
        this._position.set(position);
      }
    }
    if (rotation) {
      if (parent) {
        parent.worldMatrix.decompose(null, tmpQuat, null);
        Quaternion.multiply(Quaternion.inverse(tmpQuat, tmpQuat), rotation, this._rotation);
      } else {
        this._rotation.set(rotation);
      }
    }
    this._disableCallback--;
    this._onTransformChanged(true);
    return this;
  }
  /** Local transformation matrix of the xform */
  get localMatrix(): Immutable<Matrix4x4> {
    if (!this._localMatrix) {
      this.calculateLocalTransform(this._tmpLocalMatrix);
      this._localMatrix = this._tmpLocalMatrix;
    }
    return this._localMatrix;
  }
  set localMatrix(matrix: Immutable<Matrix4x4>) {
    this.setLocalTransform(matrix);
  }
  /** World transformation matrix of the xform */
  get worldMatrix(): Immutable<Matrix4x4> {
    this.syncTransform();
    return this._worldMatrix!;
  }
  /** The determinant of world matrix */
  get worldMatrixDet(): number {
    this.syncTransform();
    return this._worldMatrixDet!;
  }
  /** Inverse of the world transformation matrix of the xform */
  get invWorldMatrix(): Immutable<Matrix4x4> {
    this.syncTransform();
    return this._invWorldMatrix!;
  }
  /**
   * Calculate local transform matrix
   * @param outMatrix - Matrix object that holds the result of calculation
   */
  calculateLocalTransform(outMatrix: Matrix4x4) {
    outMatrix.compose(this._scaling, this._rotation, this._position);
  }
  /**
   * Calculate world transform matrix
   * @param outMatrix - Matrix object that holds the result of calculation
   */
  calculateWorldTransform(outMatrix: Matrix4x4) {
    if (this._parent) {
      Matrix4x4.multiplyAffine(this._parent.worldMatrix, this.localMatrix, outMatrix);
    } else {
      outMatrix.set(this.localMatrix);
    }
  }
  /**
   * Sets the local tranformation matrix by a look-at matrix
   * @param eye - The eye position used to make the look-at matrix
   * @param target - The target position used to make the look-at matrix
   * @param up - The up vector used to make the look-at matrix
   * @returns self
   */
  lookAt(eye: Vector3, target: Vector3, up: Vector3) {
    this.setLocalTransform(Matrix4x4.lookAt(eye, target, up));
    return this;
  }
  /**
   * Update node state once per-frame
   * @param frameId - Current frame id
   * @param elapsedInSeconds - Elapsed time from game start in seconds
   * @param deltaInSeconds - Elapsed time since previous frame in seconds
   */
  update(frameId: number, elapsedInSeconds: number, deltaInSeconds: number) {
    if (!this.attached) {
      return;
    }
    const animationSet = this._animationSet.get();
    if (animationSet) {
      if (animationSet.numAnimations > 0 || animationSet.skeletons.length > 0) {
        animationSet.update(deltaInSeconds);
        this.scene!.queueUpdateNode(this);
      } else {
        this._animationSet.dispose();
      }
    }
  }
  /**
   * Update node state once per-camera
   * @param _camera - Updates according to which camera
   * @param _elapsedInSeconds - Elapsed time from game start in seconds
   * @param _deltaInSeconds - Elapsed time since previous frame in seconds
   */
  updatePerCamera(_camera: Camera, _elapsedInSeconds: number, _deltaInSeconds: number) {}
  /**
   * Removes this node from it's parent and add this node to another parent node if required
   * @param p - The new parent node that this node should be added to or null
   * @returns self
   */
  reparent(p?: Nullable<SceneNode>) {
    this.parent = p ?? null;
    return this;
  }
  /**
   * Another number once {@link SceneNode.worldMatrix} has changed since it was last read, which tells
   * whether anything has moved the node without comparing the matrices.
   */
  get transformTag() {
    return this._transformTag;
  }
  /**
   * Increased each time the local transform changes, unlike {@link transformTag} which also
   * follows the ancestors
   *
   * @internal
   */
  get localTransformTag() {
    return this._localTransformTag;
  }
  /** @internal */
  private syncTransform() {
    if (!this._worldMatrix) {
      this._worldMatrix = this._tmpWorldMatrix;
      this.calculateWorldTransform(this._worldMatrix);
    }
    if (this._worldMatrixDet === null) {
      this._worldMatrixDet = this._worldMatrix.det();
    }
    if (!this._invWorldMatrix) {
      // Reused like the world matrix: a node that moves every frame would otherwise allocate a
      // new matrix each time the inverse is read
      this._tmpInvWorldMatrix ??= new Matrix4x4();
      this._invWorldMatrix = Matrix4x4.invertAffine(this._worldMatrix, this._tmpInvWorldMatrix);
    }
  }
}
