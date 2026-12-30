import type { MeshMaterial, PropertyAccessor, PropertyValue, Scene, SceneNode } from '@zephyr3d/scene';
import {
  getEngine,
  NODE_POSITION_KEY,
  NODE_ROTATION_KEY,
  NODE_SCALE_KEY,
  setAuthoredFromEdit,
  setAuthoredPropertyValue
} from '@zephyr3d/scene';
import { ParticleSystem } from '@zephyr3d/scene';
import { Mesh } from '@zephyr3d/scene';
import { HairNode } from '@zephyr3d/scene';
import { Command } from '../core/command';
import type { Nullable, RequireOptionals } from '@zephyr3d/base';
import { ASSERT, DRef, Matrix4x4, Quaternion, Vector3 } from '@zephyr3d/base';
import type { TRS } from '../types';
import {
  ensureNodeDefaultName,
  getDefaultNodeNameFromAssetPath,
  getDefaultNodeNameFromCtor,
  getDefaultShapeNodeName
} from '../helpers/defaultnodename';

export type CommandExecuteResult<T> = T extends AddAssetCommand ? SceneNode : void;

/** Built-in material used when a primitive is dropped into the scene. */
export const BUILTIN_LAMBERT_MATERIAL_PATH = '/assets/@builtins/materials/lambert.zmtl';

function findNodesByPath(parentNode: SceneNode, path: string): SceneNode[] {
  const parts = path.split('/').filter((p) => !!p);
  const result: SceneNode[] = [parentNode];
  while (parts.length > 0) {
    const part = parts.shift();
    for (let i = result.length - 1; i >= 0; i--) {
      const insert = result[i].children.filter((node) => node.persistentId === part);
      result.splice(i, 1, ...insert);
    }
  }
  return result;
}

export function findNodeByPath(parentNode: SceneNode, path: string): SceneNode {
  const result = findNodesByPath(parentNode, path);
  ASSERT(result.length === 1);
  return result[0];
}

export function getNodePath(node: SceneNode) {
  ASSERT(node.attached, 'Node must be attached when calculating node path');
  const parts: string[] = [];
  const root = node.scene!.rootNode;
  while (node && node !== root) {
    parts.unshift(node.persistentId);
    node = node.parent!;
  }
  return parts.join('/');
}

function waitForNextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * A function that finds a node again by the path of persistent ids it has now. Commands look
 * their nodes up each time they run rather than holding on to them: undoing a deletion brings a
 * node back as a new object, which a held reference would miss.
 */
export function nodeResolver<T extends SceneNode>(node: T): () => T {
  const scene = node.scene!;
  const path = getNodePath(node);
  return () => findNodeByPath(scene.rootNode, path) as T;
}

/**
 * Adds a node that create builds and attaches. Undo stores the node and removes it; redo puts the
 * stored node back, so create runs only once and whatever it set up comes back with the node.
 */
export class NodeCreateCommand<T extends SceneNode = SceneNode> extends Command<T> {
  private readonly _scene: Scene;
  private readonly _create: () => Promise<Nullable<T>>;
  private _nodeId: string;
  private _parentId: string;
  private _siblingIndex: number;
  private _archive: any;
  constructor(scene: Scene, desc: string, create: () => Promise<Nullable<T>>) {
    super(desc);
    this._scene = scene;
    this._create = create;
    this._nodeId = '';
    this._parentId = '';
    this._siblingIndex = -1;
    this._archive = null;
  }
  async execute(): Promise<T> {
    if (!this._archive) {
      const node = await this._create();
      if (!node) {
        throw new Error(`${this._desc} failed`);
      }
      this._nodeId = getNodePath(node);
      this._parentId = getNodePath(node.parent!);
      this._siblingIndex = node.siblingIndex;
      return node;
    }
    const parent = findNodeByPath(this._scene.rootNode, this._parentId);
    const node = await getEngine().resourceManager.deserializeObject<T>(parent, this._archive);
    if (!node) {
      throw new Error(`${this._desc} failed: the node could not be restored`);
    }
    node.persistentId = this._nodeId.split('/').at(-1)!;
    node.parent = parent;
    node.siblingIndex = this._siblingIndex;
    this._archive = null;
    return node;
  }
  async undo() {
    const node = findNodeByPath(this._scene.rootNode, this._nodeId);
    const parent = node.parent;
    const ref = new DRef(node);
    node.remove();
    try {
      await waitForNextFrame();
      this._archive = await getEngine().resourceManager.serializeObject(node, null, null);
    } catch (err) {
      node.parent = parent;
      node.siblingIndex = this._siblingIndex;
      throw err;
    } finally {
      ref.dispose();
    }
  }
}

/**
 * Makes a change undoable by snapshots: capture reads the state the change touches, before and
 * after it, and restore writes one of them back. The target is looked up with resolve each time.
 * release frees a snapshot (the references it retains) once the command is gone.
 */
export class SnapshotCommand<H, S> extends Command<void> {
  private readonly _resolve: () => H;
  private readonly _capture: (host: H) => S;
  private readonly _restore: (host: H, state: S) => void | Promise<void>;
  private readonly _change: (host: H) => void | Promise<void>;
  private readonly _release: ((state: S) => void) | null;
  private _before: S | undefined;
  private _after: S | undefined;
  private _changed: boolean;
  constructor(options: {
    desc: string;
    resolve: () => H;
    capture: (host: H) => S;
    restore: (host: H, state: S) => void | Promise<void>;
    change: (host: H) => void | Promise<void>;
    release?: (state: S) => void;
  }) {
    super(options.desc);
    this._resolve = options.resolve;
    this._capture = options.capture;
    this._restore = options.restore;
    this._change = options.change;
    this._release = options.release ?? null;
    this._before = undefined;
    this._after = undefined;
    this._changed = false;
  }
  async execute() {
    const host = this._resolve();
    if (this._changed) {
      await this._restore(host, this._after!);
      return;
    }
    const before = this._capture(host);
    try {
      await this._change(host);
    } catch (err) {
      await this._restore(host, before);
      this._release?.(before);
      throw err;
    }
    this._before = before;
    this._after = this._capture(host);
    this._changed = true;
  }
  async undo() {
    await this._restore(this._resolve(), this._before!);
  }
  dispose() {
    if (this._changed && this._release) {
      this._release(this._before!);
      this._release(this._after!);
    }
  }
}

export class CustomCommand<T> extends Command<T> {
  private readonly _execute: () => T | Promise<T>;
  private readonly _undo: () => void | Promise<void>;
  constructor(execute: () => T | Promise<T>, undo: () => void | Promise<void>) {
    super();
    this._execute = execute;
    this._undo = undo;
  }
  async execute(): Promise<T> {
    return await this._execute();
  }
  async undo() {
    return await this._undo();
  }
}

export class AddPrefabCommand extends Command<Nullable<SceneNode>> {
  private readonly _scene: Scene;
  private readonly _prefab: string;
  private _nodeId: string;
  private readonly _position: Vector3;
  private _previewNodeRef: Nullable<DRef<SceneNode>>;
  constructor(scene: Scene, prefab: string, position: Vector3, previewNode?: Nullable<SceneNode>) {
    super('Add Prefab');
    this._scene = scene;
    this._nodeId = '';
    this._prefab = prefab;
    this._position = new Vector3(position);
    this._previewNodeRef = previewNode ? new DRef(previewNode) : null;
  }
  async execute() {
    let prefab: Nullable<SceneNode> = this._previewNodeRef?.get() ?? null;
    if (!prefab) {
      try {
        prefab = await getEngine().resourceManager.instantiatePrefab(this._scene.rootNode, this._prefab);
      } catch (err) {
        console.error(`Load prefab failed: ${this._prefab}: ${err}`);
      }
    }
    if (prefab) {
      prefab.parent = this._scene.rootNode;
      prefab.position.set(this._position);
      ensureNodeDefaultName(prefab, getDefaultNodeNameFromAssetPath(this._prefab));
      prefab.iterate((node) => {
        node.gpuPickable = true;
        return false;
      });
      if (this._nodeId) {
        // Restore persistent id if redo
        prefab.persistentId = this._nodeId.split('/').at(-1)!;
      } else {
        this._nodeId = getNodePath(prefab);
      }
      this._previewNodeRef?.dispose();
      this._previewNodeRef = null;
      return prefab;
    } else {
      this._nodeId = '';
      this._previewNodeRef?.dispose();
      this._previewNodeRef = null;
      return null;
    }
  }
  async undo() {
    if (this._nodeId) {
      const node = findNodeByPath(this._scene.rootNode, this._nodeId);
      node.remove();
    }
  }
}

export class AddAssetCommand extends Command<Nullable<SceneNode>> {
  private readonly _scene: Scene;
  private readonly _asset: string;
  private _nodeId: string;
  private readonly _position: Vector3;
  private _previewNodeRef: Nullable<DRef<SceneNode>>;
  constructor(scene: Scene, asset: string, position: Vector3, previewNode?: Nullable<SceneNode>) {
    super('Add asset');
    this._scene = scene;
    this._nodeId = '';
    this._asset = asset;
    this._position = new Vector3(position);
    this._previewNodeRef = previewNode ? new DRef(previewNode) : null;
  }
  async execute() {
    let asset: Nullable<SceneNode> = this._previewNodeRef?.get() ?? null;
    if (!asset) {
      try {
        //const model = await importModel(this._asset);
        //asset = await model.createSceneNode(ProjectService.resourceManager, this._scene, false);
        asset = await getEngine().resourceManager.fetchModel(this._asset, this._scene);
      } catch (err) {
        console.error(`Load asset failed: ${this._asset}: ${err}`);
      }
    }
    if (asset) {
      asset.parent = this._scene.rootNode;
      asset.position.set(this._position);
      ensureNodeDefaultName(asset, getDefaultNodeNameFromAssetPath(this._asset));
      asset.iterate((node) => {
        node.gpuPickable = true;
        return false;
      });
      if (this._nodeId) {
        asset.persistentId = this._nodeId.split('/').at(-1)!;
      } else {
        this._nodeId = getNodePath(asset);
      }
      this._previewNodeRef?.dispose();
      this._previewNodeRef = null;
      return asset;
    } else {
      this._nodeId = '';
      this._previewNodeRef?.dispose();
      this._previewNodeRef = null;
      return null;
    }
  }
  async undo() {
    if (this._nodeId) {
      const node = findNodeByPath(this._scene.rootNode, this._nodeId);
      node.remove();
    }
  }
}

/**
 * Adds a hair node backed by a `.zhair` strand asset.
 *
 * The optional preview node is the one the viewport has been positioning during
 * the drag, and reusing it avoids decoding a groom - which can be millions of
 * control points - a second time when the drop is committed.
 */
export class AddHairCommand extends Command<Nullable<SceneNode>> {
  private readonly _scene: Scene;
  private readonly _asset: string;
  private readonly _position: Vector3;
  private _nodeId: string;
  private _previewNodeRef: Nullable<DRef<SceneNode>>;
  constructor(scene: Scene, asset: string, position: Vector3, previewNode?: Nullable<SceneNode>) {
    super('Add hair');
    this._scene = scene;
    this._asset = asset;
    this._position = new Vector3(position);
    this._nodeId = '';
    this._previewNodeRef = previewNode ? new DRef(previewNode) : null;
  }
  async execute() {
    let node: Nullable<SceneNode> = this._previewNodeRef?.get() ?? null;
    if (!node) {
      try {
        node = await createHairNodeFromAsset(this._scene, this._asset);
      } catch (err) {
        console.error(`Load hair asset failed: ${this._asset}: ${err}`);
      }
    }
    if (node) {
      node.parent = this._scene.rootNode;
      node.position.set(this._position);
      ensureNodeDefaultName(node, getDefaultNodeNameFromAssetPath(this._asset));
      node.iterate((n) => {
        n.gpuPickable = true;
        return false;
      });
      if (this._nodeId) {
        node.persistentId = this._nodeId.split('/').at(-1)!;
      } else {
        this._nodeId = getNodePath(node);
      }
      this._previewNodeRef?.dispose();
      this._previewNodeRef = null;
      return node;
    }
    this._nodeId = '';
    this._previewNodeRef?.dispose();
    this._previewNodeRef = null;
    return null;
  }
  async undo() {
    if (this._nodeId) {
      const node = findNodeByPath(this._scene.rootNode, this._nodeId);
      node.remove();
    }
  }
}

/**
 * Creates a hair node and loads a `.zhair` asset into it.
 *
 * @remarks
 * Note that this sets the asset directly rather than going through
 * `deserializeObjectProps`: that call applies every property of the class,
 * defaulting the ones absent from the patch, which would wipe the persistent id
 * the constructor had just assigned. A node without one resolves to an empty
 * path, and an empty path resolves to the scene root - so a later gizmo drag
 * would transform the whole scene.
 */
export async function createHairNodeFromAsset(scene: Scene, asset: string) {
  const node = new HairNode(scene);
  await node.setHairAsset(asset);
  return node;
}

/**
 * Adds a mesh node backed by a serialized .zmsh primitive.
 *
 * The optional preview node is used by the scene viewport while an asset is
 * being positioned. Keeping it on the command avoids loading the primitive and
 * material a second time when the drop is committed.
 */
export class AddMeshCommand extends Command<Nullable<Mesh>> {
  private readonly _scene: Scene;
  private readonly _primitivePath: string;
  private readonly _materialPath: string;
  private readonly _position: Vector3;
  private _nodeId: string;
  private _previewNodeRef: Nullable<DRef<Mesh>>;

  constructor(
    scene: Scene,
    primitivePath: string,
    position: Vector3,
    previewNode?: Nullable<Mesh>,
    materialPath = BUILTIN_LAMBERT_MATERIAL_PATH
  ) {
    super('Add mesh');
    this._scene = scene;
    this._primitivePath = primitivePath;
    this._materialPath = materialPath;
    this._position = position.clone();
    this._nodeId = '';
    this._previewNodeRef = previewNode ? new DRef(previewNode) : null;
  }

  async execute() {
    let mesh = this._previewNodeRef?.get() ?? null;
    if (!mesh) {
      try {
        const primitive = await getEngine().resourceManager.fetchPrimitive(this._primitivePath);
        const material = await getEngine().resourceManager.fetchMaterial<MeshMaterial>(this._materialPath);
        if (primitive && material) {
          mesh = new Mesh(this._scene, primitive, material);
        }
      } catch (err) {
        console.error(`Load mesh failed: ${this._primitivePath}: ${err}`);
      }
    }
    if (!mesh) {
      this._nodeId = '';
      this._previewNodeRef?.dispose();
      this._previewNodeRef = null;
      return null;
    }

    mesh.parent = this._scene.rootNode;
    mesh.position.set(this._position);
    ensureNodeDefaultName(mesh, getDefaultNodeNameFromAssetPath(this._primitivePath));
    mesh.gpuPickable = true;
    if (this._nodeId) {
      mesh.persistentId = this._nodeId.split('/').at(-1)!;
    } else {
      this._nodeId = getNodePath(mesh);
    }
    this._previewNodeRef?.dispose();
    this._previewNodeRef = null;
    return mesh;
  }

  async undo() {
    if (this._nodeId) {
      const node = findNodeByPath(this._scene.rootNode, this._nodeId);
      node.remove();
    }
  }
}

export class AddChildCommand<T extends SceneNode = SceneNode> extends Command<Nullable<T>> {
  private readonly _parentId: string;
  private readonly _position: Nullable<Vector3>;
  private readonly _scene: Scene;
  private _nodeId: string;
  private readonly _ctor: { new (scene: Scene): T };
  private readonly _name: string;
  private readonly _init: Nullable<(node: T) => void>;
  /** `init` sets the new node up, each time the command is run */
  constructor(
    parentNode: SceneNode,
    ctor: { new (scene: Scene): T },
    position?: Vector3,
    name?: string,
    init?: Nullable<(node: T) => void>
  ) {
    super('Add child node');
    this._scene = parentNode.scene!;
    this._parentId = getNodePath(parentNode);
    this._nodeId = '';
    this._ctor = ctor;
    this._position = position ?? null;
    this._name = name?.trim() ?? '';
    this._init = init ?? null;
  }
  async execute() {
    const parent = findNodeByPath(this._scene.rootNode, this._parentId);
    if (!parent) {
      console.error('Add batch group failed: parent node not found');
      this._nodeId = '';
      return null;
    }
    const node = new this._ctor(parent.scene!);
    this._init?.(node);
    node.parent = parent;
    if (this._position) {
      node.position.set(this._position);
    }
    if (this._name) {
      node.name = this._name;
    } else {
      ensureNodeDefaultName(node, getDefaultNodeNameFromCtor(this._ctor));
    }
    if (this._nodeId) {
      node.persistentId = this._nodeId.split('/').at(-1)!;
    } else {
      this._nodeId = getNodePath(node);
    }
    return node;
  }
  async undo() {
    if (this._nodeId) {
      const node = findNodeByPath(this._scene.rootNode, this._nodeId);
      node.remove();
    }
  }
}
export class AddParticleSystemCommand extends Command<ParticleSystem> {
  private readonly _scene: Scene;
  private _nodeId: string;
  private readonly _position: Vector3;
  constructor(scene: Scene, pos: Vector3) {
    super('Add particle system');
    this._scene = scene;
    this._nodeId = '';
    this._position = pos.clone();
  }
  async execute() {
    const node = new ParticleSystem(this._scene);
    node.position.set(this._position);
    if (this._nodeId) {
      node.persistentId = this._nodeId.split('/').at(-1)!;
    } else {
      this._nodeId = getNodePath(node);
    }
    return node;
  }
  async undo() {
    if (this._nodeId) {
      const node = findNodeByPath(this._scene.rootNode, this._nodeId);
      node.remove();
    }
  }
}
export class AddShapeCommand extends Command<Mesh> {
  private readonly _scene: Scene;
  private readonly _parentId: string;
  private _nodeId: string;
  private readonly _shapeCls: string;
  private readonly _name: string;
  private readonly _position: Vector3;
  private readonly _scale: Nullable<Vector3>;
  private readonly _rotation: Nullable<Quaternion>;
  constructor(
    scene: Scene,
    shapeCls: string,
    pos: Vector3,
    parentNode?: SceneNode,
    name?: string,
    scale?: Vector3,
    rotation?: Quaternion
  ) {
    super();
    this._nodeId = '';
    this._scene = scene;
    this._parentId = parentNode && parentNode !== scene.rootNode ? getNodePath(parentNode) : '';
    this._position = pos.clone();
    this._scale = scale?.clone() ?? null;
    this._rotation = rotation?.clone() ?? null;
    this._name = name ?? '';
    this._desc = 'Add shape';
    this._shapeCls = shapeCls;
  }
  async execute() {
    const parent = findNodeByPath(this._scene.rootNode, this._parentId);
    if (!parent) {
      console.error('Add shape failed: parent node not found');
      this._nodeId = '';
      return null;
    }
    const shape = (await getEngine().resourceManager.fetchPrimitive(this._shapeCls))!;
    const material = (await getEngine().resourceManager.fetchMaterial<MeshMaterial>(
      '/assets/@builtins/materials/pbr_metallic_roughness.zmtl'
    ))!;
    const mesh = new Mesh(this._scene, shape, material);
    mesh.parent = parent;
    if (this._name) {
      mesh.name = this._name;
    } else {
      ensureNodeDefaultName(mesh, getDefaultShapeNodeName(this._shapeCls));
    }
    mesh.position.set(this._position);
    if (this._scale) {
      mesh.scale.set(this._scale);
    }
    if (this._rotation) {
      mesh.rotation.set(this._rotation);
    }
    if (this._nodeId) {
      mesh.persistentId = this._nodeId.split('/').at(-1)!;
    } else {
      this._nodeId = getNodePath(mesh);
    }
    return mesh;
  }
  async undo() {
    if (this._nodeId) {
      const node = findNodeByPath(this._scene.rootNode, this._nodeId);
      node.remove();
    }
  }
}

export class NodeDeleteCommand extends Command {
  private _archive: any;
  private _scene: Scene;
  private readonly _nodeId: string;
  private readonly _parentId: string;
  private readonly _siblingIndex: number;
  constructor(node: SceneNode) {
    super('Delete node');
    this._scene = node.scene!;
    this._nodeId = getNodePath(node);
    this._parentId = getNodePath(node.parent!);
    this._siblingIndex = node.siblingIndex;
    this._archive = null;
  }
  async execute(): Promise<void> {
    const node = findNodeByPath(this._scene.rootNode, this._nodeId);
    if (this._archive) {
      node.remove();
      return;
    }
    const parent = node.parent;
    const ref = new DRef(node);
    node.remove();
    try {
      await waitForNextFrame();
      this._archive = await getEngine().resourceManager.serializeObject(node, null, null);
    } catch (err) {
      node.parent = parent;
      node.siblingIndex = this._siblingIndex;
      throw err;
    } finally {
      ref.dispose();
    }
  }
  async undo() {
    if (this._archive) {
      const parent = findNodeByPath(this._scene.rootNode, this._parentId);
      const node = await getEngine().resourceManager.deserializeObject<SceneNode>(parent, this._archive);
      if (node) {
        node.persistentId = this._nodeId.split('/').at(-1)!;
        node.parent = parent;
        // Attaching appends; put it back among its siblings where it was
        node.siblingIndex = this._siblingIndex;
      }
    }
  }
}

export class BatchNodeDeleteCommand extends Command {
  private readonly _scene: Scene;
  private readonly _entries: {
    nodeId: string;
    parentId: string;
    siblingIndex: number;
    archive: any;
  }[];

  constructor(nodes: SceneNode[]) {
    super('Delete nodes');
    this._scene = nodes[0]?.scene!;
    this._entries = nodes.map((node) => ({
      nodeId: getNodePath(node),
      parentId: getNodePath(node.parent!),
      siblingIndex: node.siblingIndex,
      archive: null
    }));
  }

  async execute(): Promise<void> {
    const nodes = this._entries.map((entry) => findNodeByPath(this._scene.rootNode, entry.nodeId));
    if (this._entries.every((entry) => entry.archive)) {
      for (const node of nodes) {
        node.remove();
      }
      return;
    }
    const refs = nodes.map((node) => new DRef(node));
    const parents = nodes.map((node) => node.parent);
    for (const node of nodes) {
      node.remove();
    }
    try {
      await waitForNextFrame();
      const archives = await Promise.all(
        nodes.map((node) => getEngine().resourceManager.serializeObject(node, null, null))
      );
      for (let i = 0; i < this._entries.length; i++) {
        this._entries[i].archive = archives[i];
      }
    } catch (err) {
      for (let i = 0; i < nodes.length; i++) {
        if (!nodes[i].parent && parents[i]) {
          nodes[i].parent = parents[i];
        }
      }
      for (const i of this.restoreOrder()) {
        nodes[i].siblingIndex = this._entries[i].siblingIndex;
      }
      throw err;
    } finally {
      refs.forEach((ref) => ref.dispose());
    }
  }

  async undo() {
    for (const i of this.restoreOrder()) {
      const entry = this._entries[i];
      if (!entry.archive) {
        continue;
      }
      const parent = findNodeByPath(this._scene.rootNode, entry.parentId);
      const node = await getEngine().resourceManager.deserializeObject<SceneNode>(parent, entry.archive);
      if (node) {
        node.persistentId = entry.nodeId.split('/').at(-1)!;
        node.parent = parent;
        node.siblingIndex = entry.siblingIndex;
      }
    }
  }

  /**
   * Entry indices by ascending original sibling position, so when every node goes back
   * in this order the siblings that preceded each one are already in place again
   */
  private restoreOrder(): number[] {
    return this._entries
      .map((_, i) => i)
      .sort((a, b) => this._entries[a].siblingIndex - this._entries[b].siblingIndex);
  }
}
export class NodeReparentCommand extends Command {
  private readonly _nodeId: string;
  private readonly _newParentId: string;
  private readonly _scene: Scene;
  private _oldParentId: string;
  private _oldSiblingIndex: number;
  private _oldLocalMatrix: Nullable<Matrix4x4>;
  private readonly _keepWorld: boolean;
  /**
   * @param keepWorld - Keep the node where it is in the world (the default), or keep its local
   *   transform, so it moves with its new parent
   */
  constructor(node: SceneNode, newParent: SceneNode, keepWorld = true) {
    super('Reparent object');
    this._scene = node.scene!;
    this._nodeId = getNodePath(node);
    this._newParentId = getNodePath(newParent);
    this._oldParentId = '';
    this._oldSiblingIndex = -1;
    this._oldLocalMatrix = null;
    this._keepWorld = keepWorld;
  }
  async execute(): Promise<void> {
    const node = findNodeByPath(this._scene.rootNode, this._nodeId);
    const newParent = findNodeByPath(this._scene.rootNode, this._newParentId);
    if (node && newParent) {
      this._oldParentId = getNodePath(node.parent!);
      this._oldSiblingIndex = node.siblingIndex;
      this._oldLocalMatrix = new Matrix4x4(node.localMatrix);
      if (this._keepWorld) {
        const newLocalMatrix = Matrix4x4.invertAffine(newParent.worldMatrix).multiplyRight(node.worldMatrix);
        newLocalMatrix.decompose(node.scale, node.rotation, node.position);
      }
      node.parent = newParent;
    }
  }
  async undo() {
    const node = findNodeByPath(this._scene.rootNode, this._nodeId);
    const oldParent = findNodeByPath(this._scene.rootNode, this._oldParentId);
    this._oldLocalMatrix!.decompose(node.scale, node.rotation, node.position);
    node.parent = oldParent;
    node.siblingIndex = this._oldSiblingIndex;
  }
}

export class NodeCloneCommand extends Command<SceneNode> {
  private readonly _nodeId: string;
  private readonly _scene: Scene;
  private _newNodeId: string;
  constructor(node: SceneNode) {
    super('Clone node');
    this._scene = node.scene!;
    this._nodeId = getNodePath(node);
    this._newNodeId = '';
  }
  async execute(): Promise<SceneNode> {
    const node = findNodeByPath(this._scene.rootNode, this._nodeId);
    const newNode = await node.clone();
    if (newNode) {
      if (this._newNodeId) {
        newNode.persistentId = this._newNodeId.split('/').at(-1)!;
      } else {
        this._newNodeId = getNodePath(newNode);
      }
    }
    return newNode;
  }
  async undo() {
    if (this._newNodeId) {
      const newNode = findNodeByPath(this._scene.rootNode, this._newNodeId);
      newNode.remove();
    }
  }
}
export class NodeTransformCommand extends Command {
  private readonly _scene: Scene;
  private readonly _nodeId: string;
  private readonly _oldTransform: TRS;
  private readonly _newTransform: TRS;
  constructor(node: SceneNode, oldTransform: TRS, newTransform: TRS, desc: string) {
    super(desc);
    this._scene = node.scene!;
    this._nodeId = getNodePath(node);
    this._oldTransform = {
      position: new Vector3(oldTransform.position),
      rotation: new Quaternion(oldTransform.rotation),
      scale: new Vector3(oldTransform.scale)
    };
    this._newTransform = {
      position: new Vector3(newTransform.position),
      rotation: new Quaternion(newTransform.rotation),
      scale: new Vector3(newTransform.scale)
    };
    this._desc = desc;
  }
  get desc(): string {
    return this._desc;
  }
  async execute() {
    const node = findNodeByPath(this._scene.rootNode, this._nodeId);
    setNodeTransform(node, this._newTransform);
  }
  async undo() {
    const node = findNodeByPath(this._scene.rootNode, this._nodeId);
    if (node) {
      setNodeTransform(node, this._oldTransform);
    }
  }
}

/** Sets the transform of a node as edited, so it is also what the node is authored as while driven */
function setNodeTransform(node: SceneNode, trs: TRS) {
  node.position = trs.position;
  node.rotation = trs.rotation;
  node.scale = trs.scale;
  setAuthoredPropertyValue(node, NODE_POSITION_KEY, node.position);
  setAuthoredPropertyValue(node, NODE_ROTATION_KEY, node.rotation);
  setAuthoredPropertyValue(node, NODE_SCALE_KEY, node.scale);
}

function clonePropertyValue(value: RequireOptionals<PropertyValue>): RequireOptionals<PropertyValue> {
  return {
    num: [...(value.num ?? [])],
    str: [...(value.str ?? [])],
    bool: [...(value.bool ?? [])],
    object: [...(value.object ?? [])]
  };
}

export class PropertyEditCommand extends Command {
  private readonly _target: object;
  private readonly _property: PropertyAccessor;
  private readonly _oldValue: RequireOptionals<PropertyValue>;
  private readonly _newValue: RequireOptionals<PropertyValue>;
  constructor(
    target: object,
    property: PropertyAccessor,
    oldValue: RequireOptionals<PropertyValue>,
    newValue: RequireOptionals<PropertyValue>,
    desc?: string
  ) {
    super(desc ?? `Edit property ${property.name}`);
    this._target = target;
    this._property = property;
    this._oldValue = clonePropertyValue(oldValue);
    this._newValue = clonePropertyValue(newValue);
  }
  async execute() {
    const value = clonePropertyValue(this._newValue);
    this._property.set?.call(this._target, value);
    setAuthoredFromEdit(this._target, this._property, value);
  }
  async undo() {
    const value = clonePropertyValue(this._oldValue);
    this._property.set?.call(this._target, value);
    setAuthoredFromEdit(this._target, this._property, value);
  }
}
