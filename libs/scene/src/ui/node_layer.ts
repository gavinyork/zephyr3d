import type { Nullable } from '@zephyr3d/base';
import { Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '../scene/scene_node';
import type { UIDocument } from './document';
import type { UIElement } from './element';
import { UIPanel } from './element';
import { UINodeSlot } from './slot';
import type { UISize } from './types';

/** Space between children that stand side by side while the document is edited */
const SPACING = 24;
/** Milliseconds until a node that is not in the scene is looked for again */
const SEARCH_INTERVAL = 250;

const position = new Vector3();

type Place = { x: number; y: number; distance: number };

/**
 * Puts each of its children where a node of the scene is on the screen, such as health bars over the heads of
 * enemies, see {@link UINodeSlot}. They have the size of their content, whatever the distance is, and those
 * nearer to the camera are in front.
 *
 * While the document is edited or not open, children stand side by side in the middle.
 *
 * @example
 * ```ts
 * const bar = layer.addChild(new UIProgressBar(), { node: enemy, offset: [0, 2, 0] });
 * bar.set({ width: 120, height: 12, value: 0.8 });
 * ```
 *
 * @public
 */
export class UINodeLayer extends UIPanel<UINodeSlot> {
  /** Children whose node is seen */
  private readonly _places: Map<UIElement, Place> = new Map();
  private _paintOrder: readonly UIElement[] = [];
  /** Nodes of the children by the name in their slots */
  private readonly _nodes: Map<string, { node: Nullable<SceneNode>; time: number }> = new Map();
  get slotClass() {
    return UINodeSlot;
  }
  get paintOrder(): readonly UIElement[] {
    return [...this.children.filter((child) => !this.isFollowing(child)), ...this._paintOrder];
  }
  isChildShown(child: UIElement) {
    return !this.isFollowing(child) || this._places.has(child);
  }
  removeChild(child: UIElement) {
    if (this._places.delete(child)) {
      this._paintOrder = this._paintOrder.filter((other) => other !== child);
    }
    return super.removeChild(child);
  }
  measure(): UISize {
    for (const child of this.layoutChildren) {
      this.measureChild(child, Infinity, Infinity);
    }
    return { width: 0, height: 0 };
  }
  arrange(width: number, height: number): void {
    const row: UIElement[] = [];
    for (const child of this.layoutChildren) {
      const size = this.measureChild(child, Infinity, Infinity);
      if (this.isFollowing(child)) {
        const { x, y } = child.rect;
        this.arrangeChild(child, x, y, size.width, size.height);
      } else {
        row.push(child);
      }
    }
    const total = row.reduce((sum, { desiredSize }) => sum + desiredSize.width + SPACING, -SPACING);
    let x = (width - total) / 2;
    for (const child of row) {
      const { width: childWidth, height: childHeight } = child.desiredSize;
      this.arrangeChild(child, x, (height - childHeight) / 2, childWidth, childHeight);
      x += childWidth + SPACING;
    }
  }
  /** @internal */
  override _setDocument(document: Nullable<UIDocument>) {
    super._setDocument(document);
    this._places.clear();
    this._paintOrder = [];
    this._nodes.clear();
    document?._addNodeLayer(this);
  }
  /**
   * Puts the children where their nodes are now
   * @internal
   */
  _follow() {
    const { document } = this;
    if (!document) {
      return;
    }
    let changed = false;
    for (const child of [...this.children]) {
      const { node } = child.slot as UINodeSlot;
      if (typeof node === 'object' && node.disposed) {
        if (child.visible) {
          void child.hide().then(() => child.dispose());
        }
        // Where it was, until it is gone
        continue;
      }
      const old = this._places.get(child);
      const place = this.isFollowing(child) && !child._isCollapsed ? this.findPlace(child, document) : null;
      if (place) {
        this._places.set(child, place);
        const { width, height } = child.desiredSize;
        this.arrangeChild(child, place.x, place.y, width, height);
        changed ||= !old || place.x !== old.x || place.y !== old.y || place.distance !== old.distance;
      } else {
        changed = this._places.delete(child) || changed;
      }
    }
    if (changed) {
      const distance = (child: UIElement) => this._places.get(child)!.distance;
      this._paintOrder = [...this._places.keys()].sort((a, b) => distance(b) - distance(a));
      document._transformChanged();
    }
  }
  private isFollowing(child: UIElement) {
    const { document } = this;
    const { node } = child.slot as UINodeSlot;
    return !!document && !document.designMode && (typeof node === 'object' || !!document._uiManager);
  }
  /** Upper left corner of a child in this element */
  private findPlace(child: UIElement, document: UIDocument): Nullable<Place> {
    const slot = child.slot as UINodeSlot;
    const node = typeof slot.node === 'object' ? slot.node : this.findNode(slot.node, document);
    const camera = node?.scene?.mainCamera;
    if (!node || !camera || node.hidden || !node.attached) {
      return null;
    }
    const { offset, alignment, maxDistance } = slot;
    const point = document.project(node.getWorldPosition(position).addBy(offset), camera);
    if (!point || (maxDistance > 0 && point.distance > maxDistance)) {
      return null;
    }
    const { width, height } = child.desiredSize;
    const { x, y } = this.documentToLocal(point.x, point.y);
    // On whole pixels, or text and thin lines would flicker while they move
    const { tx, ty } = this.documentTransform;
    const { scale } = document;
    return {
      x: Math.round((x - width * alignment.x + tx) * scale) / scale - tx,
      y: Math.round((y - height * alignment.y + ty) * scale) / scale - ty,
      distance: point.distance
    };
  }
  private findNode(name: string, document: UIDocument): Nullable<SceneNode> {
    if (!name) {
      return null;
    }
    const known = this._nodes.get(name);
    if (known?.node && !known.node.disposed && known.node.attached) {
      return known.node;
    }
    const time = performance.now();
    if (known && !known.node && time - known.time < SEARCH_INTERVAL) {
      return null;
    }
    const node = document._uiManager?._findNode(name) ?? null;
    this._nodes.set(name, { node, time });
    return node;
  }
}
