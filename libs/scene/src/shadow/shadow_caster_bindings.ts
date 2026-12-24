import type { Nullable } from '@zephyr3d/base';
import type { SceneNode } from '../scene/scene_node';
import type { ShadowRegion } from './shadow_region';

/**
 * Static and dynamic casters of a shadow region named by node persistent id, so they can be saved
 * with the light and set before the nodes are loaded.
 *
 * @remarks
 * A named node stands for the meshes, clipmap terrains and hair nodes of its subtree, itself
 * included. They are looked up and added to the region by {@link ShadowCasterBindings.update},
 * which the shadow mapper calls before it reads the region, and again after a named node or one
 * under it enters or leaves the scene. A static caster is read once, and read again when it moves
 * or its bounds change.
 *
 * @internal
 */
export class ShadowCasterBindings {
  private _staticIds: string[];
  private _dynamicIds: string[];
  /** Whether either list names a node */
  private _active: boolean;
  private _dirty: boolean;
  private _root: Nullable<SceneNode>;
  /** Every id of both lists */
  private readonly _ids: Set<string>;
  /** Nodes the ids were found on */
  private readonly _named: Set<SceneNode>;
  /** Nodes added to the region */
  private readonly _casters: Set<SceneNode>;
  /** Nodes added as static casters, whose bvchanged is listened to */
  private readonly _statics: Set<SceneNode>;
  /** Static casters to read the bounds of again */
  private readonly _movedStatics: Set<SceneNode>;
  constructor() {
    this._staticIds = [];
    this._dynamicIds = [];
    this._active = false;
    this._dirty = false;
    this._root = null;
    this._ids = new Set();
    this._named = new Set();
    this._casters = new Set();
    this._statics = new Set();
    this._movedStatics = new Set();
  }
  get staticIds(): readonly string[] {
    return this._staticIds;
  }
  set staticIds(ids: readonly string[]) {
    this._staticIds = ShadowCasterBindings.normalize(ids);
    this.invalidate();
  }
  get dynamicIds(): readonly string[] {
    return this._dynamicIds;
  }
  set dynamicIds(ids: readonly string[]) {
    this._dynamicIds = ShadowCasterBindings.normalize(ids);
    this.invalidate();
  }
  /** @internal */
  private invalidate() {
    this._active = this._staticIds.some((id) => !!id) || this._dynamicIds.some((id) => !!id);
    this._dirty = true;
  }
  /**
   * Brings the casters in the region up to date with the lists and the scene.
   *
   * @param region - The region the casters are added to.
   * @param root - Root node of the scene the light is in, or null when it is in none.
   */
  update(region: ShadowRegion, root: Nullable<SceneNode>) {
    const watched = this._active ? root : null;
    if (watched !== this._root) {
      this.watch(watched);
      this._dirty = true;
    }
    if (this._dirty) {
      this._dirty = false;
      this.unbind(region);
      if (watched) {
        this.bind(region, watched);
      }
    } else if (this._movedStatics.size > 0) {
      const moved = [...this._movedStatics];
      this._movedStatics.clear();
      region.removeCasters(moved);
      for (const node of moved) {
        region.addStaticCaster(node);
      }
    }
  }
  /** Removes the casters added to the region and stops listening to the scene */
  dispose(region: ShadowRegion) {
    this.watch(null);
    this.unbind(region);
  }
  /** @internal */
  private bind(region: ShadowRegion, root: SceneNode) {
    // Dynamic wins for a node named in both lists, or under named nodes of both kinds
    const wanted = new Map<string, boolean>();
    for (const id of this._staticIds) {
      if (id) {
        wanted.set(id, false);
        this._ids.add(id);
      }
    }
    for (const id of this._dynamicIds) {
      if (id) {
        wanted.set(id, true);
        this._ids.add(id);
      }
    }
    const named: { node: SceneNode; dynamic: boolean }[] = [];
    root.iterate((node) => {
      const dynamic = wanted.get(node.persistentId);
      if (dynamic !== undefined) {
        // The first node with the id, as findNodeById finds
        wanted.delete(node.persistentId);
        named.push({ node, dynamic });
      }
    });
    named.sort((a, b) => Number(b.dynamic) - Number(a.dynamic));
    for (const { node, dynamic } of named) {
      this._named.add(node);
      node.iterate((child) => {
        if (this._casters.has(child) || !(child.isMesh() || child.isClipmapTerrain() || child.isHair())) {
          return;
        }
        this._casters.add(child);
        if (dynamic) {
          region.addDynamicCaster(child);
        } else {
          // Listened to even when its bounds are not known yet, to add it once they are
          region.addStaticCaster(child);
          child.on('bvchanged', this.onStaticChanged);
          this._statics.add(child);
        }
      });
    }
  }
  /** @internal */
  private unbind(region: ShadowRegion) {
    if (this._casters.size > 0) {
      region.removeCasters(this._casters);
    }
    for (const node of this._statics) {
      node.off('bvchanged', this.onStaticChanged);
    }
    this._ids.clear();
    this._named.clear();
    this._casters.clear();
    this._statics.clear();
    this._movedStatics.clear();
  }
  /** @internal */
  private watch(root: Nullable<SceneNode>) {
    if (this._root) {
      this._root.off('nodeattached', this.onNodeAttached);
      this._root.off('noderemoved', this.onNodeRemoved);
    }
    this._root = root;
    if (root) {
      root.on('nodeattached', this.onNodeAttached);
      root.on('noderemoved', this.onNodeRemoved);
    }
  }
  /** @internal */
  private readonly onStaticChanged = (node: SceneNode) => {
    if (!this._dirty) {
      this._movedStatics.add(node);
    }
  };
  /** A named node, or a node under one, entered the scene @internal */
  private readonly onNodeAttached = (node: SceneNode) => {
    if (this._dirty) {
      return;
    }
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (this._named.has(parent)) {
        this._dirty = true;
        return;
      }
    }
    node.iterate((child) => {
      if (this._ids.has(child.persistentId)) {
        this._dirty = true;
        return true;
      }
    });
  };
  /** A named node or a caster left the scene, or moved to another place in it @internal */
  private readonly onNodeRemoved = (node: SceneNode) => {
    if (this._dirty) {
      return;
    }
    node.iterate((child) => {
      if (this._named.has(child) || this._casters.has(child)) {
        this._dirty = true;
        return true;
      }
    });
  };
  /** Empty ids are kept, for entries whose node is yet to be picked @internal */
  private static normalize(ids: readonly string[]) {
    return (ids ?? []).map((id) => (typeof id === 'string' ? id : ''));
  }
}
