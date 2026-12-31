import type { Matrix4x4, Nullable } from '@zephyr3d/base';
import { Vector3, Vector4, Ray, DRef, makeObservable, Disposable } from '@zephyr3d/base';
import { SceneNode } from './scene_node';
import { Octree } from './octree';
import { RaycastVisitor } from './raycast_visitor';
import { Environment } from './environment';
import type { GraphNode } from './graph_node';
import type { Camera } from '../camera/camera';
import type { Drawable } from '../render';
import { SceneRenderer } from '../render';
import type { Compositor } from '../posteffect';
import type { Metadata } from 'draco3d';
import { getDevice, tryGetApp } from '../app/api';
import { SkinPaletteAtlas } from '../animation/skin_palette_atlas';
import { UpdateQueue } from './update_queue';
import { AnimationBankTrack } from '../animation/animation_bank';
import type { IRenderable } from '../app';
import {
  normalizeScriptAttachmentConfig,
  normalizeScriptAttachments,
  ScriptAttachment
} from './script_attachment';
import type { LightingMode } from '../utility/physical';
import type { ScenePhysicsSettings } from './physics_settings';
import type { NodePhysics } from '../physics/node_physics';
import type { PhysicsWorld } from '../physics/world';
import { getPhysicsWorldFactory } from '../physics/world';
import type { VirtualTextureClient } from '../render/virtualtexture/virtual_texture_client';
import type { ClipmapTerrain } from './terrain-cm/terrain-cm';
import type { Mesh } from './mesh';
import type { PunctualLight } from './light';
import type { LocalFogVolume } from './local_fog_volume';
import type { NavAgent } from '../navigation/nav_agent';
import type { NavMeshVolume } from '../navigation/navmesh_volume';
import type { NavAreaVolume } from '../navigation/nav_area_volume';
import type { NavLink } from '../navigation/nav_link';
import type { NavigationWorld } from '../navigation/world';
import { getNavigationWorldFactory } from '../navigation/world';
import { SceneSDF } from '../render/sdf/scene_sdf';
import { SceneGI } from '../render/gi/scene_gi';
import { RenderGraphExecutor } from '../render/rendergraph/executor';

/**
 * Represents a renderable world that manages scene graph, spatial indexing, and environment.
 *
 * Core responsibilities:
 * - Owns the root {@link SceneNode} and maintains a spatial {@link Octree} for culling/raycasting.
 * - Manages environment/lighting via {@link Environment}.
 * - Provides per-frame update queues (global and per-camera) for scene nodes.
 * - Offers utilities like ray construction and raycasting.
 * - Emits observable events: `update`, `startrender`, `endrender`.
 *
 * Performance notes:
 * - Octree placement is lazily synchronized on demand before reads (e.g., `octree`, `boundingBox`)
 *   and during per-frame updates.
 * - Update queues use weak references to avoid retaining disposed nodes.
 *
 * @public
 */
export class Scene
  extends makeObservable(Disposable)<{
    /** Dispatched once per frame before render-related work. */
    update: [Scene];
    /**
     * Dispatched once per frame after queued nodes have updated - animation, IK,
     * joint dynamics and skinning included - and before nodes are placed in the
     * octree. Node transforms set here are rendered this frame; a physics world
     * steps here so that kinematic bodies follow this frame's animated pose.
     */
    afterupdate: [Scene];
    /**
     * Dispatched once per frame after `afterupdate` - so after a physics world
     * has stepped and written back - and after scripts' `onLateUpdate` and a
     * `'late'` camera controller have run. The main camera's pose is final here:
     * the place for anything that tracks the camera, such as an audio listener.
     */
    lateupdate: [Scene];
    /** Dispatched immediately before rendering begins for a camera. */
    startrender: [Scene, Camera, Compositor];
    /** Dispatched immediately after rendering finishes for a camera. */
    endrender: [Scene, Camera, Compositor];
  }>()
  implements IRenderable
{
  /** @internal */
  private static _nextId = 0;
  /** @internal Scene name. */
  protected _name: string;
  /** @internal Root node reference. */
  protected _rootNode: DRef<SceneNode>;
  /** @internal Spatial index for placement/culling. */
  protected _octree: Octree;
  /**
   * @internal Pending nodes whose placement in the octree must be updated.
   * Populated by {@link Scene.invalidateNodePlacement} and drained by {@link Scene.updateNodePlacement}.
   */
  protected _nodePlaceList: Set<GraphNode>;
  /**
   * @internal Told of every change that can alter a shadow caster, for lights caching their
   * shadow maps; set by the first such light (see ShadowCasterTracker).
   */
  _shadowCasterTracker: Nullable<{ onNodeChanged(node: SceneNode): void }> = null;
  /** @internal While above zero, changes are not passed on to the shadow caster tracker */
  private _shadowCasterTrackingSuspended = 0;
  /** @internal Environment data (sky/light/IBL). */
  protected _env: Environment;
  /** @internal */
  protected _sdf: Nullable<SceneSDF>;
  /** @internal */
  protected _gi: Nullable<SceneGI>;
  /** @internal Frame counter that last updated this scene. */
  protected _updateFrame: number;
  /** @internal Unique scene ID. */
  protected _id: number;
  /**
   * @internal One-shot per-frame update queue (runs before render). Thousands of nodes may
   * re-queue themselves every frame, so duplicates are told by a stamp on the node
   */
  protected _nodeUpdateQueue: UpdateQueue<SceneNode>;
  /** @internal */
  protected _drawableUpdateQueue: UpdateQueue<Drawable>;
  /** @internal One-shot per-frame-per-camera update queue. */
  protected _perCameraUpdateQueue: UpdateQueue<SceneNode>;
  /** @internal Main camera reference. */
  protected _mainCamera: DRef<Camera>;
  /** @internal Arbitrary metadata loaded with the scene (optional). */
  protected _metaData: Nullable<Metadata>;
  /** @internal Physics settings saved with the scene (optional). */
  protected _physicsSettings: Nullable<ScenePhysicsSettings>;
  protected _physicsWorld: Nullable<PhysicsWorld>;
  /** @internal Lighting unit model used by this scene. */
  protected _lightingMode: LightingMode;
  /** @internal Number of physical meters represented by one scene unit. */
  protected _metersPerUnit: number;
  /** @internal User-attached script entries (engine-defined). */
  private _scripts: ScriptAttachment[];
  /** @internal Paths of user interface files shown with this scene. */
  private _uiFiles: string[];
  /** @internal Virtual texture users updated by every camera rendering this scene. */
  private _virtualTextureClients: VirtualTextureClient[];
  /** @internal Terrains attached under the root, in the order they were attached; see terrains. */
  private _terrains: ClipmapTerrain[];
  /** @internal Punctual lights attached under the root, in the order they were attached; see lights. */
  private _lights: PunctualLight[];
  /** @internal Local fog volumes attached under the root, in the order they were attached. */
  private _localFogVolumes: LocalFogVolume[];
  /** @internal Nav mesh volumes attached under the root, in the order they were attached. */
  private _navMeshVolumes: NavMeshVolume[];
  /** @internal Nav area volumes attached under the root, in the order they were attached. */
  private _navAreaVolumes: NavAreaVolume[];
  /** @internal Nav links attached under the root, in the order they were attached. */
  private _navLinks: NavLink[];
  /** @internal Nav agents of nodes attached under the root, in the order they were attached. */
  private _navAgents: NavAgent[];
  /** @internal */
  private _navigation: Nullable<NavigationWorld>;
  /** @internal Assets nodes are loading for themselves; see whenAssetsLoaded. */
  private _assetLoads: Set<Promise<unknown>>;
  /**
   * Creates an instance of Scene.
   *
   * Initializes:
   * - Unique ID
   * - Empty environment
   * - Octree with default depth/leaf capacities
   * - Root scene node named "Root"
   *
   * @param name - Optional scene name for diagnostics/UI.
   */
  constructor(name?: string) {
    super();
    this._id = ++Scene._nextId;
    this._name = name ?? '';
    this._octree = new Octree(this, 8, 8);
    this._nodePlaceList = new Set();
    this._nodeUpdateQueue = new UpdateQueue(
      (node) => node._updateQueueStamp,
      (node, stamp) => (node._updateQueueStamp = stamp)
    );
    // Drawables made without mixinDrawable get the field on first use
    this._drawableUpdateQueue = new UpdateQueue(
      (drawable) => (drawable as { _drawableQueueStamp?: number })._drawableQueueStamp,
      (drawable, stamp) => ((drawable as { _drawableQueueStamp?: number })._drawableQueueStamp = stamp)
    );
    this._perCameraUpdateQueue = new UpdateQueue(
      (node) => node._perCameraQueueStamp,
      (node, stamp) => (node._perCameraQueueStamp = stamp)
    );
    this._env = new Environment();
    this._sdf = null;
    this._gi = null;
    this._updateFrame = -1;
    this._rootNode = new DRef();
    this._rootNode.set(new SceneNode(this));
    this._rootNode.get()!.name = 'Root';
    this._metaData = null;
    this._physicsSettings = null;
    this._physicsWorld = null;
    this._lightingMode = 'legacy';
    this._metersPerUnit = 1;
    this._scripts = [];
    this._uiFiles = [];
    this._virtualTextureClients = [];
    this._terrains = [];
    this._lights = [];
    this._localFogVolumes = [];
    this._nodePhysics = new Set();
    this._meshes = new Set();
    this._navMeshVolumes = [];
    this._navAreaVolumes = [];
    this._navLinks = [];
    this._navAgents = [];
    this._navigation = null;
    this._assetLoads = new Set();
    this._mainCamera = new DRef();
  }
  /**
   * Resolves once the assets the nodes of the scene are loading for themselves are loaded,
   * including those they start loading meanwhile.
   *
   * @remarks
   * Some nodes load what they draw only once they know it, after the scene file is read: the
   * prefabs, models and impostors of foliage layers, say. Loading a scene from a file waits for
   * this, so the scene is complete when it is shown; a scene built in code can wait for it
   * before it is shown. Loads that fail count as done.
   */
  async whenAssetsLoaded(): Promise<void> {
    while (this._assetLoads.size > 0) {
      await Promise.allSettled([...this._assetLoads]);
    }
  }
  /**
   * Registers an asset load of a node, for {@link Scene.whenAssetsLoaded} to wait for.
   *
   * @internal
   */
  trackAssetLoad(load: Promise<unknown>) {
    this._assetLoads.add(load);
    const done = () => {
      this._assetLoads.delete(load);
    };
    load.then(done, done);
  }
  /** Virtual texture users updated by every camera rendering this scene. */
  get virtualTextureClients(): readonly VirtualTextureClient[] {
    return this._virtualTextureClients;
  }
  /**
   * Registers a virtual texture user. Every camera rendering the scene then updates and fills
   * its pages between the depth prepass and the light pass. WebGPU only.
   */
  addVirtualTextureClient(client: VirtualTextureClient) {
    if (!this._virtualTextureClients.includes(client)) {
      this._virtualTextureClients.push(client);
    }
  }
  /** Unregisters a virtual texture user. The client keeps ownership of its texture. */
  removeVirtualTextureClient(client: VirtualTextureClient) {
    const index = this._virtualTextureClients.indexOf(client);
    if (index >= 0) {
      this._virtualTextureClients.splice(index, 1);
    }
  }
  /**
   * The terrains attached under the root, in the order they were attached.
   *
   * @remarks
   * A terrain enters the list when it is attached and leaves it when it is detached, so the list
   * only ever holds terrains of this scene that are alive, and holds them by plain reference.
   * Code keeping one beyond the current frame holds it as its needs are: by a DRef to keep it
   * alive, or a DWeakRef not to.
   *
   * Systems that read every terrain, such as water tiles hidden under any of them, go through
   * this list; systems that work from a single terrain take {@link Scene.getTerrain}.
   */
  get terrains(): readonly ClipmapTerrain[] {
    return this._terrains;
  }
  /**
   * The terrain a position is on, for systems that work from a single terrain, such as the
   * shore waves or the global distance field around the camera.
   *
   * @remarks
   * The first attached terrain whose region holds the position in XZ; with no position, or none
   * holding it, the first attached terrain; null when the scene has none. Regions may overlap,
   * the earlier attached terrain then wins.
   * @param x - World X of the position
   * @param z - World Z of the position
   */
  getTerrain(x?: number, z?: number): Nullable<ClipmapTerrain> {
    if (x !== undefined && z !== undefined) {
      for (const terrain of this._terrains) {
        const region = terrain.worldRegion;
        if (x >= region.x && x <= region.z && z >= region.y && z <= region.w) {
          return terrain;
        }
      }
    }
    return this._terrains[0] ?? null;
  }
  /** @internal Called by a terrain as it is attached under the root. */
  _addTerrain(terrain: ClipmapTerrain) {
    if (!this._terrains.includes(terrain)) {
      this._terrains.push(terrain);
    }
  }
  /** @internal Called by a terrain as it is detached. */
  _removeTerrain(terrain: ClipmapTerrain) {
    const index = this._terrains.indexOf(terrain);
    if (index >= 0) {
      this._terrains.splice(index, 1);
    }
  }
  /**
   * The punctual lights attached under the root, in the order they were attached.
   *
   * @remarks
   * A light enters the list when it is attached and leaves it when it is detached, so the list
   * only ever holds lights of this scene that are alive, and holds them by plain reference.
   * Code keeping one beyond the current frame holds it as its needs are: by a DRef to keep it
   * alive, or a DWeakRef not to.
   *
   * The list holds hidden lights and lights giving off nothing as well; readers filter them as
   * they read, as these change without the light being attached or detached.
   *
   * Systems that light the scene beyond what the camera sees, such as the voxel lighting of the
   * global illumination, read the lights here instead of walking the whole scene graph.
   */
  get lights(): readonly PunctualLight[] {
    return this._lights;
  }
  /** @internal Called by a punctual light as it is attached under the root. */
  _addLight(light: PunctualLight) {
    if (!this._lights.includes(light)) {
      this._lights.push(light);
    }
  }
  /** @internal Called by a punctual light as it is detached. */
  _removeLight(light: PunctualLight) {
    const index = this._lights.indexOf(light);
    if (index >= 0) {
      this._lights.splice(index, 1);
    }
  }
  /**
   * Local fog volumes attached under the root, in the order they were attached, hidden ones
   * included.
   */
  get localFogVolumes(): readonly LocalFogVolume[] {
    return this._localFogVolumes;
  }
  /** @internal Called by a local fog volume as it is attached under the root. */
  _addLocalFogVolume(volume: LocalFogVolume) {
    if (!this._localFogVolumes.includes(volume)) {
      this._localFogVolumes.push(volume);
    }
  }
  /** @internal Called by a local fog volume as it is detached. */
  _removeLocalFogVolume(volume: LocalFogVolume) {
    const index = this._localFogVolumes.indexOf(volume);
    if (index >= 0) {
      this._localFogVolumes.splice(index, 1);
    }
  }
  /** Physics data of the nodes attached under the root, for whoever needs all colliders of the scene. */
  readonly _nodePhysics: Set<NodePhysics>;
  /** Meshes attached under the root. */
  readonly _meshes: Set<Mesh>;
  /** Nav mesh volumes attached under the root, in the order they were attached. */
  get navMeshVolumes(): readonly NavMeshVolume[] {
    return this._navMeshVolumes;
  }
  /** @internal Called by a nav mesh volume as it is attached under the root. */
  _addNavMeshVolume(volume: NavMeshVolume) {
    if (!this._navMeshVolumes.includes(volume)) {
      this._navMeshVolumes.push(volume);
    }
  }
  /** @internal Called by a nav mesh volume as it is detached. */
  _removeNavMeshVolume(volume: NavMeshVolume) {
    const index = this._navMeshVolumes.indexOf(volume);
    if (index >= 0) {
      this._navMeshVolumes.splice(index, 1);
    }
  }
  /** Nav area volumes attached under the root, in the order they were attached. */
  get navAreaVolumes(): readonly NavAreaVolume[] {
    return this._navAreaVolumes;
  }
  /** @internal Called by a nav area volume as it is attached under the root. */
  _addNavAreaVolume(volume: NavAreaVolume) {
    if (!this._navAreaVolumes.includes(volume)) {
      this._navAreaVolumes.push(volume);
    }
  }
  /** @internal Called by a nav area volume as it is detached. */
  _removeNavAreaVolume(volume: NavAreaVolume) {
    const index = this._navAreaVolumes.indexOf(volume);
    if (index >= 0) {
      this._navAreaVolumes.splice(index, 1);
    }
  }
  /** Nav links attached under the root, in the order they were attached. */
  get navLinks(): readonly NavLink[] {
    return this._navLinks;
  }
  /** @internal Called by a nav link as it is attached under the root. */
  _addNavLink(link: NavLink) {
    if (!this._navLinks.includes(link)) {
      this._navLinks.push(link);
    }
  }
  /** @internal Called by a nav link as it is detached. */
  _removeNavLink(link: NavLink) {
    const index = this._navLinks.indexOf(link);
    if (index >= 0) {
      this._navLinks.splice(index, 1);
    }
  }
  /** Nav agents of the nodes attached under the root, in the order they were attached. */
  get navAgents(): readonly NavAgent[] {
    return this._navAgents;
  }
  /** @internal Called by a nav agent as its node is attached under the root. */
  _addNavAgent(agent: NavAgent) {
    if (!this._navAgents.includes(agent)) {
      this._navAgents.push(agent);
      // The agents are moved by it, also those nothing is asked of
      void this.navigation;
    }
  }
  /** @internal Called by a nav agent as its node is detached. */
  _removeNavAgent(agent: NavAgent) {
    const index = this._navAgents.indexOf(agent);
    if (index >= 0) {
      this._navAgents.splice(index, 1);
    }
  }
  /**
   * Gets the unique identifier of the scene.
   */
  get id() {
    return this._id;
  }
  /**
   * Name of the scene
   */
  get name() {
    return this._name;
  }
  set name(val: string) {
    this._name = val ?? '';
  }
  /**
   * Main camera used to render the scene by default.
   */
  get mainCamera() {
    return this._mainCamera.get();
  }
  set mainCamera(camera) {
    this._mainCamera.set(camera);
  }
  /**
   * Gets the root scene node of the scene
   */
  get rootNode() {
    return this._rootNode.get()!;
  }
  /**
   * Gets the octree used for spatial organization and queries.
   *
   * Ensures pending node placements are synchronized before returning.
   */
  get octree() {
    // Make sure the octree state is up to date
    this.updateNodePlacement(this._octree, this._nodePlaceList);
    return this._octree;
  }
  /**
   * Gets the world-axis-aligned bounding box of the scene.
   *
   * Ensures pending node placements are synchronized before computing.
   */
  get boundingBox() {
    this.updateNodePlacement(this._octree, this._nodePlaceList);
    // this._syncBVChangedList();
    return this._octree.getRootNode().getBoxLoosed();
  }
  /**
   * The environment (sky, lights, IBL) of the scene.
   */
  get env() {
    return this._env;
  }
  /** Signed distance field data of the scene, off until enabled. */
  get sdf() {
    if (!this._sdf) {
      this._sdf = new SceneSDF(this);
    }
    return this._sdf;
  }
  /** Global illumination of the scene, off until enabled. */
  get gi() {
    if (!this._gi) {
      this._gi = new SceneGI(this);
    }
    return this._gi;
  }
  /** Lighting unit model. Legacy remains the default for backward compatibility. */
  get lightingMode() {
    return this._lightingMode;
  }
  set lightingMode(val: LightingMode) {
    const mode: LightingMode = val === 'physical' ? 'physical' : 'legacy';
    if (mode !== this._lightingMode) {
      this._lightingMode = mode;
      this.invalidateLightUniforms();
    }
  }
  /** Number of physical meters represented by one scene-space unit. */
  get metersPerUnit() {
    return this._metersPerUnit;
  }
  set metersPerUnit(val: number) {
    const scale = Number.isFinite(val) ? Math.max(val, 0.000001) : 1;
    if (scale !== this._metersPerUnit) {
      this._metersPerUnit = scale;
      this.invalidateLightUniforms();
    }
  }
  /** @internal */
  private invalidateLightUniforms() {
    this._rootNode.get()?.iterate((node) => {
      if (node.isLight()) {
        node.invalidateUniforms();
      }
    });
  }
  /**
   * Arbitrary metadata associated with the scene (e.g., imported asset info).
   */
  get metaData() {
    return this._metaData;
  }
  set metaData(val) {
    this._metaData = val;
  }
  /**
   * Physics settings of the scene, or null to use the physics package's
   * defaults. Only scenes simulated with a physics package need them.
   */
  get physicsSettings() {
    return this._physicsSettings;
  }
  set physicsSettings(val: Nullable<ScenePhysicsSettings>) {
    this._physicsSettings = val ?? null;
  }
  /**
   * The physics simulation of this scene, or null when no physics
   * implementation is loaded.
   *
   * @remarks
   * Created the first time it is needed - when a node with physics data
   * ({@link SceneNode.physics}) enters the scene, or when this is read - by the
   * implementation loaded with `initPhysics`. See {@link Scene.setPhysicsWorld}
   * to give the scene one directly.
   */
  get physicsWorld(): Nullable<PhysicsWorld> {
    if (!this._physicsWorld && !this.disposed) {
      const factory = getPhysicsWorldFactory();
      if (factory) {
        this._physicsWorld = factory(this);
      }
    }
    return this._physicsWorld;
  }
  /**
   * Gives the scene a physics world, replacing and disposing the current one;
   * null removes it until it is next needed.
   *
   * @remarks
   * The physics data of the scene's nodes moves to the new world.
   */
  setPhysicsWorld(world: Nullable<PhysicsWorld>) {
    const current = this._physicsWorld;
    if (current === (world ?? null)) {
      return;
    }
    if (world && world.scene !== this) {
      throw new Error('The physics world belongs to another scene.');
    }
    this.rootNode.iterate((node) => {
      node.physics?._hostDetached();
    });
    this._physicsWorld = world ?? null;
    current?.dispose();
    if (world) {
      this.rootNode.iterate((node) => {
        node.physics?._hostAttached();
      });
    }
  }
  /**
   * Finds ways through this scene on the nav meshes of its {@link NavMeshVolume} nodes and walks its
   * {@link NavAgent}s along them, or null when the navigation package is not loaded.
   *
   * @remarks
   * Created the first time it is read, by the implementation loaded with `initNavigation` of
   * `@zephyr3d/navigation`.
   */
  get navigation(): Nullable<NavigationWorld> {
    if (!this._navigation && !this.disposed) {
      this._navigation = getNavigationWorldFactory()?.(this) ?? null;
    }
    return this._navigation;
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
   * All script attachments on this scene.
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
  /**
   * User interface files (`.zui`) that belong to this scene, such as its HUD, from the bottom to the top.
   *
   * @remarks
   * {@link Engine.loadSceneFromFile} loads them with the scene, before its scripts are attached. They are
   * shown while the scene is set with {@link Engine.setRenderable}, and disposed with the scene. Scripts
   * get them with {@link UIManager.find}. Files added after the scene was loaded are not opened.
   */
  get uiFiles(): readonly string[] {
    return this._uiFiles;
  }
  set uiFiles(value: readonly string[]) {
    this._uiFiles = [...value];
  }
  /**
   * Finds a scene node by its persistent ID.
   *
   * @typeParam T - Expected node type.
   * @param id - Persistent identifier to match against `SceneNode.persistentId`.
   * @returns The first matching node, or `null` if not found.
   */
  findNodeById<T extends SceneNode>(id: string) {
    return this._rootNode.get()!.findNodeById<T>(id);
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
  findNodeByName<T extends SceneNode>(name: string) {
    return this._rootNode.get()!.findNodeByName<T>(name);
  }
  /**
   * Casts a ray into the scene and returns the closest intersection, if any.
   *
   * @param ray - The ray in world space.
   * @param length - Maximum ray length. Defaults to `Infinity`.
   * @returns Intersection info `{ target, dist, point }`, or `null` if no hit.
   *
   */
  raycast(ray: Ray, length = Infinity) {
    const raycastVisitor = new RaycastVisitor(ray, length);
    this.octree.getRootNode().traverse(raycastVisitor);
    return raycastVisitor.intersected
      ? {
          target: raycastVisitor.intersected,
          dist: raycastVisitor.intersectedDist,
          point: raycastVisitor.intersectedPoint
        }
      : null;
  }
  /**
   * Constructs a world-space ray from a camera and a screen position.
   *
   * @param camera - Camera whose projection/view defines the ray.
   * @param viewportWidth - Current viewport width in pixels.
   * @param viewportHeight - Current viewport height in pixels.
   * @param screenX - Screen-space x (pixels).
   * @param screenY - Screen-space y (pixels).
   * @param invModelMatrix - Optional inverse model matrix to transform the ray into local space.
   * @returns The constructed Ray.
   *
   * @remarks
   * Computes NDC from screen coordinates, unprojects using `invViewProjectionMatrix`,
   * then forms a ray from the camera world position to the unprojected point.
   * If `invModelMatrix` is provided, both origin and direction are transformed.
   */
  constructRay(
    camera: Camera,
    viewportWidth: number,
    viewportHeight: number,
    screenX: number,
    screenY: number,
    invModelMatrix?: Matrix4x4
  ) {
    const vClip = new Vector4((2 * screenX) / viewportWidth - 1, 1 - (2 * screenY) / viewportHeight, 1, 1);
    const vWorld = camera.invViewProjectionMatrix.transform(vClip);
    vWorld.scaleBy(1 / vWorld.w);
    let vEye = camera.getWorldPosition();
    let vDir = Vector3.sub(vWorld.xyz(), vEye).inplaceNormalize();
    if (invModelMatrix) {
      vEye = invModelMatrix.transformPointAffine(vEye);
      vDir = invModelMatrix.transformVectorAffine(vDir);
    }
    return new Ray(vEye, vDir);
  }
  /**
   * Queues a node for a one-shot update before the next render.
   *
   * The node's `update(frame, elapsedSeconds, deltaSeconds)` will be called
   * during Scene.frameUpdate and then the node is removed from the queue.
   *
   * @param node - Node to schedule.
   *
   * @remarks
   * - To update continuously each frame, call `queueUpdateNode(this)` from within the node's `update` method.
   * - Duplicate scheduling within the same frame is prevented.
   */
  queueUpdateNode(node: SceneNode) {
    // Only nodes of this scene, so a node waits in one update queue at most, as its stamp assumes
    if (node && node.scene === this) {
      this._nodeUpdateQueue.add(node);
    }
  }
  /**
   * Queues a drawable for a one-shot state update before the next render.
   *
   * The drawable's `updateState()` will be called during Scene.frameUpdate and then the drawable is removed from the queue.
   * @param drawable - Drawable to schedule.
   *
   * @remarks
   * - To update continuously each frame, call `queueUpdateDrawable(this)` from within the drawable's `updateState` method.
   * - Duplicate scheduling within the same frame is prevented.
   */
  queueUpdateDrawable(drawable: Drawable) {
    if (drawable && drawable.getNode()?.scene === this) {
      this._drawableUpdateQueue.add(drawable);
    }
  }
  /**
   * Queues a node for a one-shot per-camera update before render.
   *
   * The node's `updatePerCamera(camera, elapsedSeconds, deltaSeconds)` will be
   * called once for each camera during {@link Scene.frameUpdatePerCamera}, then removed.
   *
   * @param node - Node to schedule.
   *
   * @remarks
   * - To run per-camera work continuously, re-queue from `updatePerCamera`.
   * - Duplicate scheduling within the same frame is prevented.
   */
  queuePerCameraUpdateNode(node: SceneNode) {
    if (node && node.scene === this) {
      this._perCameraUpdateQueue.add(node);
    }
  }
  /**
   * Renders this scene using the `mainCamera`, if present.
   *
   * Equivalent to `mainCamera.render(this)` when `mainCamera` is set.
   */
  render() {
    if (this.mainCamera) {
      this.mainCamera.render(this);
    }
  }
  /**
   * Marks a graph node as needing placement update in the octree.
   *
   * Called by nodes when their transform/visibility/attachment changes in a way
   * that affects spatial placement.
   *
   * @internal
   */
  invalidateNodePlacement(node: GraphNode) {
    this._nodePlaceList.add(node);
    this.notifyShadowCasterChanged(node);
  }
  /**
   * Tells lights caching their shadow maps that a node may cast a different shadow now: it
   * moved, changed its bounds, appeared or disappeared, or its shadow settings changed.
   *
   * @internal
   */
  notifyShadowCasterChanged(node: SceneNode) {
    if (this._shadowCasterTracker && this._shadowCasterTrackingSuspended === 0) {
      this._shadowCasterTracker.onNodeChanged(node);
    }
  }
  /**
   * Runs a function whose changes to nodes are not to reach cached shadow maps, like switching
   * between representations of the same objects by distance: cached maps keep whichever was shown
   * when they were drawn, as they keep the level of detail a mesh had then.
   *
   * @internal
   */
  withoutShadowCasterTracking(fn: () => void) {
    this._shadowCasterTrackingSuspended++;
    try {
      fn();
    } finally {
      this._shadowCasterTrackingSuspended--;
    }
  }
  /**
   * Synchronizes environment light maps (IBL, SH/FB) with the sky as needed.
   *
   * Uses device capabilities to decide between Spherical Harmonics floating-point blending (SHFB)
   * and classic SH textures, and lazily fills missing environment fields from the sky.
   *
   * @internal
   */
  private updateEnvLight() {
    if (this.env.light.type === 'ibl') {
      this.env.light.radianceMap = this.env.sky.radianceMap;
      this.env.light.sheenRadianceMap = this.env.sky.sheenRadianceMap;
      this.env.light.irradianceWindow = this.env.sky.shWindowWeights;
      this.env.light.irradianceSHFB = this.env.sky.irradianceSHFB;
      this.env.light.irradianceSH = null;
    }
  }
  /**
   * Returns the renderer class used to render the scene.
   *
   * Override in subclasses to supply a custom renderer.
   *
   * @internal
   */
  getRenderer() {
    return SceneRenderer;
  }
  /**
   * Performs per-frame scene updates, once per device frame.
   *
   * Steps:
   * - Ensure this runs only once per frame (via `frameInfo.frameCounter`).
   * - Update environment light synchronization.
   * - Dispatch `update` event.
   * - Update the main camera's controller if its `updatePhase` is `'early'`.
   * - Drain the one-shot node update queue and call `node.update(...)`, then refresh the
   *   matrices of the drawables moved so far.
   * - Dispatch `afterupdate` event; a physics world steps here.
   * - Call scripts' `onLateUpdate`, then update the main camera's controller if its
   *   `updatePhase` is `'late'`, then dispatch `lateupdate` event.
   * - Refresh the matrices of the drawables moved since, by physics, late scripts or late
   *   camera controllers, so they draw where they are this frame.
   * - Apply pending octree placement updates.
   *
   */
  frameUpdate() {
    const frameInfo = getDevice().frameInfo;
    if (frameInfo.frameCounter !== this._updateFrame) {
      this._updateFrame = frameInfo.frameCounter;
      this._env.wind.update(frameInfo.elapsedFrame * 0.001);
      this.updateEnvLight();
      const deltaInSeconds = frameInfo.elapsedFrame * 0.001;
      this.dispatchEvent('update', this);
      this.mainCamera?.updateController(deltaInSeconds, 'early');
      if (this._nodeUpdateQueue.size > 0 || this._drawableUpdateQueue.size > 0) {
        RenderGraphExecutor.profileScope('SceneUpdate', () => {
          if (this._nodeUpdateQueue.size > 0) {
            const elapsedInSeconds = frameInfo.elapsedOverall * 0.001;
            // Nodes queued while draining are updated next frame
            for (const node of this._nodeUpdateQueue.take()) {
              if (!node.disposed && node.attached) {
                node.update(frameInfo.frameCounter, elapsedInSeconds, deltaInSeconds);
              }
            }
          }
          if (this._drawableUpdateQueue.size > 0) {
            for (const drawable of this._drawableUpdateQueue.take()) {
              drawable.updateState();
            }
          }
        });
      }
      this.dispatchEvent('afterupdate', this);
      tryGetApp()?.engine?.lateUpdate(
        deltaInSeconds,
        (host) => host === this || (host instanceof SceneNode && host.scene === this)
      );
      this.mainCamera?.updateController(deltaInSeconds, 'late');
      this.dispatchEvent('lateupdate', this);
      // Physics writes its poses back in afterupdate, after the drawables were refreshed above;
      // without a second refresh everything it moves would draw a frame behind, and a camera
      // following it ('late' controllers) or riding on it (a cockpit view) a frame ahead of it.
      // A drawable refreshed twice in a frame keeps the previous frame's matrix for its motion.
      if (this._drawableUpdateQueue.size > 0) {
        for (const drawable of this._drawableUpdateQueue.take()) {
          drawable.updateState();
        }
      }
      // Where everything ended up this frame is where it presses the grass
      this._env.grassInteraction.update(this, deltaInSeconds);
      this.updateNodePlacement(this._octree, this._nodePlaceList);
      const camera = this.mainCamera;
      if (camera && (this._gi?.enabled || this._sdf?.enabled)) {
        const cameraPos = camera.getWorldPosition();
        // The voxel scene feeds the field's compositing, so it goes first
        if (this._gi?.enabled) {
          RenderGraphExecutor.profileScope('GIVoxelize', () => this._gi!.update(cameraPos, deltaInSeconds));
        }
        if (this._sdf?.enabled) {
          RenderGraphExecutor.profileScope('SceneSDF', () => this._sdf!.update(cameraPos, deltaInSeconds));
        }
        // Lighting reads what the field just composited
        if (this._gi?.enabled) {
          RenderGraphExecutor.profileScope('GILighting', () => this._gi!.updateLighting(camera));
        }
      }
    }
    // Palettes written by animation updates are uploaded once all nodes and bank tracks are updated
    RenderGraphExecutor.profileScope('Animation', () => {
      AnimationBankTrack.updateAll(getDevice().frameInfo.elapsedFrame * 0.001);
      SkinPaletteAtlas.flushPending();
    });
  }
  /**
   * Performs per-camera scene updates for the current frame.
   *
   * Steps:
   * - Drain the per-camera update queue and call `node.updatePerCamera(camera, ...)`.
   * - Apply pending octree placement updates.
   *
   * @param camera - The camera being updated for.
   */
  frameUpdatePerCamera(camera: Camera) {
    if (this._perCameraUpdateQueue.size > 0) {
      RenderGraphExecutor.profileScope('SceneUpdatePerCamera', () => {
        const frameInfo = getDevice().frameInfo;
        const elapsedInSeconds = frameInfo.elapsedOverall * 0.001;
        const deltaInSeconds = frameInfo.elapsedFrame * 0.001;
        for (const node of this._perCameraUpdateQueue.take()) {
          if (!node.disposed) {
            node.updatePerCamera(camera, elapsedInSeconds, deltaInSeconds);
          }
        }
      });
    }
    this.updateNodePlacement(this._octree, this._nodePlaceList);
    SkinPaletteAtlas.flushPending();
  }
  /**
   * Applies placement changes for nodes in `list` to the given `octree`.
   *
   * Rules:
   * - If node is not disposed, attached, not hidden, and `placeToOctree` is true,
   *   it is placed; otherwise removed.
   * - Drains `list` until empty.
   *
   * @param octree - Target spatial index.
   * @param list - Set of nodes awaiting placement evaluation.
   */
  updateNodePlacement(octree: Octree, list: Set<GraphNode>) {
    function placeNode(node: GraphNode) {
      if (!node.disposed && node.attached && !node.hidden && node.placeToOctree) {
        octree.placeNode(node);
      } else {
        octree.removeNode(node);
      }
      list.delete(node);
    }
    if (list.size > 0) {
      while (list.size > 0) {
        const node = list.keys().next().value!;
        if (octree) {
          placeNode(node);
        } else {
          list.delete(node);
        }
      }
    }
  }
  /**
   * Disposes the scene and its owned resources.
   *
   * Disposes:
   * - Environment
   * - Root node (and, by extension, its hierarchy)
   * - Main camera reference wrapper
   *
   */
  protected onDispose() {
    this._nodeUpdateQueue.clear();
    this._drawableUpdateQueue.clear();
    this._perCameraUpdateQueue.clear();
    this._assetLoads.clear();
    this._env.dispose();
    this._gi?.dispose();
    this._gi = null;
    this._sdf?.dispose();
    this._sdf = null;
    this._rootNode.dispose();
    this._mainCamera.dispose();
    this._physicsWorld?.dispose();
    this._physicsWorld = null;
    this._navigation?.dispose();
    this._navigation = null;
  }
}
