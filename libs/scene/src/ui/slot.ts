import type { Immutable } from '@zephyr3d/base';
import { Vector2, Vector3, Vector4 } from '@zephyr3d/base';
import type { RuntimeScriptConfig } from '../app/runtimescript';
import type { SceneNode } from '../scene/scene_node';
import type { UIElement } from './element';
import type { UIAlign, UIMarginSource } from './types';
import { parseUIMargin, parseUIVector2 } from './types';

/**
 * How a container places one of its children.
 *
 * Containers with properties of their own for each child derive a class from this one and return it from
 * {@link UIPanel.slotClass}. Setters call {@link UISlot.invalidate}.
 *
 * @public
 */
export class UISlot {
  private _element: UIElement | null = null;
  /** The child this is about */
  get element() {
    return this._element;
  }
  /** Tells the container to place its children again */
  invalidate() {
    this._element?.invalidateLayout();
  }
  /** @internal */
  _setElement(element: UIElement | null) {
    this._element = element;
  }
}

/**
 * Properties of a slot whose class comes from a script. Exists in files, and until the element is put
 * into the container that knows the class.
 *
 * @internal
 */
export class UIScriptSlot extends UISlot {
  config: RuntimeScriptConfig;
  constructor(config: RuntimeScriptConfig = {}) {
    super();
    this.config = config;
  }
}

/**
 * Place of a child of a {@link UICanvas}.
 *
 * The anchors are points of the canvas, given as fractions of its size. Along an axis where both
 * anchors are the same, the child keeps its size and its distance from that point; where they differ, it
 * stretches with the canvas and the offsets are distances to the anchors.
 *
 * @public
 */
export class UICanvasSlot extends UISlot {
  private readonly _anchorMin = new Vector2(0, 0);
  private readonly _anchorMax = new Vector2(0, 0);
  private readonly _offsets = new Vector4(0, 0, 100, 30);
  private readonly _alignment = new Vector2(0, 0);
  private _autoSize = false;
  private _zOrder = 0;
  /** Left and top anchor, as fractions of the canvas */
  get anchorMin(): Immutable<Vector2> {
    return this._anchorMin;
  }
  set anchorMin(value: number | ArrayLike<number>) {
    this._anchorMin.set(parseUIVector2(value));
    this.invalidate();
  }
  /** Right and bottom anchor, as fractions of the canvas */
  get anchorMax(): Immutable<Vector2> {
    return this._anchorMax;
  }
  set anchorMax(value: number | ArrayLike<number>) {
    this._anchorMax.set(parseUIVector2(value));
    this.invalidate();
  }
  /** Sets both anchors to the same point */
  set anchor(value: number | ArrayLike<number>) {
    this._anchorMin.set(parseUIVector2(value));
    this._anchorMax.set(this._anchorMin);
    this.invalidate();
  }
  /**
   * For each axis, position and size where the anchors are the same, or distances from the two anchors
   * where they differ: (x or left, y or top, width or right, height or bottom).
   */
  get offsets(): Immutable<Vector4> {
    return this._offsets;
  }
  set offsets(value: UIMarginSource) {
    this._offsets.set(parseUIMargin(value));
    this.invalidate();
  }
  /** The first two offsets */
  get position(): Immutable<Vector2> {
    return new Vector2(this._offsets.x, this._offsets.y);
  }
  set position(value: ArrayLike<number>) {
    this._offsets.x = value[0];
    this._offsets.y = value[1];
    this.invalidate();
  }
  /** The last two offsets */
  get size(): Immutable<Vector2> {
    return new Vector2(this._offsets.z, this._offsets.w);
  }
  set size(value: ArrayLike<number>) {
    this._offsets.z = value[0];
    this._offsets.w = value[1];
    this.invalidate();
  }
  /** Point of the child, as a fraction of its size, that is put at the position */
  get alignment(): Immutable<Vector2> {
    return this._alignment;
  }
  set alignment(value: number | ArrayLike<number>) {
    this._alignment.set(parseUIVector2(value));
    this.invalidate();
  }
  /** Take the size from the content of the child instead of the offsets */
  get autoSize() {
    return this._autoSize;
  }
  set autoSize(value: boolean) {
    this._autoSize = !!value;
    this.invalidate();
  }
  /** Children with a higher value are drawn over those with a lower one */
  get zOrder() {
    return this._zOrder;
  }
  set zOrder(value: number) {
    this._zOrder = value;
    this.invalidate();
  }
}

/**
 * Place of a child of a {@link UIOverlay} or a {@link UIBox}.
 *
 * @public
 */
export class UIOverlaySlot extends UISlot {
  private readonly _padding = new Vector4(0, 0, 0, 0);
  private _hAlign: UIAlign = 'fill';
  private _vAlign: UIAlign = 'fill';
  /** Space kept free around the child */
  get padding(): Immutable<Vector4> {
    return this._padding;
  }
  set padding(value: UIMarginSource) {
    this._padding.set(parseUIMargin(value));
    this.invalidate();
  }
  get hAlign() {
    return this._hAlign;
  }
  set hAlign(value: UIAlign) {
    this._hAlign = value;
    this.invalidate();
  }
  get vAlign() {
    return this._vAlign;
  }
  set vAlign(value: UIAlign) {
    this._vAlign = value;
    this.invalidate();
  }
}

/**
 * Place of a child of a {@link UIGrid}.
 *
 * @public
 */
export class UIGridSlot extends UIOverlaySlot {
  private _column = -1;
  private _row = -1;
  private _columnSpan = 1;
  private _rowSpan = 1;
  /** Column the child starts in, counted from 0; -1 for the next free one */
  get column() {
    return this._column;
  }
  set column(value: number) {
    this._column = Math.max(-1, Math.floor(value));
    this.invalidate();
  }
  /** Row the child starts in, counted from 0; -1 for the next free one */
  get row() {
    return this._row;
  }
  set row(value: number) {
    this._row = Math.max(-1, Math.floor(value));
    this.invalidate();
  }
  /** Number of columns the child covers */
  get columnSpan() {
    return this._columnSpan;
  }
  set columnSpan(value: number) {
    this._columnSpan = Math.max(1, Math.floor(value));
    this.invalidate();
  }
  /** Number of rows the child covers */
  get rowSpan() {
    return this._rowSpan;
  }
  set rowSpan(value: number) {
    this._rowSpan = Math.max(1, Math.floor(value));
    this.invalidate();
  }
}

/**
 * Place of a child of a {@link UIHBox} or a {@link UIVBox}.
 *
 * @public
 */
export class UIStackSlot extends UIOverlaySlot {
  private _fill = 0;
  /**
   * Share of the space left over that the child takes, relative to the other children.
   * 0 gives it the space its content needs.
   */
  get fill() {
    return this._fill;
  }
  set fill(value: number) {
    this._fill = Math.max(0, value);
    this.invalidate();
  }
}

/**
 * Place of a child of a {@link UINodeLayer}.
 *
 * @public
 */
export class UINodeSlot extends UISlot {
  private _node: SceneNode | string = '';
  private readonly _offset = new Vector3(0, 0, 0);
  private readonly _alignment = new Vector2(0.5, 1);
  private _maxDistance = 0;
  /**
   * What the child follows: a scene node, or the name or id of one in the scene that is shown. The child is
   * only seen while the node is there and not hidden. When a node that was set here is disposed, so is the
   * child.
   */
  get node(): SceneNode | string {
    return this._node;
  }
  set node(value: SceneNode | string | null) {
    this._node = value ?? '';
    this.invalidate();
  }
  /**
   * Distance from the position of the node to the point the child is put at, in units of the world and along
   * its axes: `[0, 2, 0]` is above the head of a character that stands on its position.
   */
  get offset(): Immutable<Vector3> {
    return this._offset;
  }
  set offset(value: ArrayLike<number>) {
    this._offset.setXYZ(value[0] ?? 0, value[1] ?? 0, value[2] ?? 0);
    this.invalidate();
  }
  /** Point of the child, as a fraction of its size, that is put there; the middle of its lower side by default */
  get alignment(): Immutable<Vector2> {
    return this._alignment;
  }
  set alignment(value: number | ArrayLike<number>) {
    this._alignment.set(parseUIVector2(value));
    this.invalidate();
  }
  /** The child is not seen when the node is farther from the camera than this, 0 for no limit */
  get maxDistance() {
    return this._maxDistance;
  }
  set maxDistance(value: number) {
    this._maxDistance = Math.max(0, value || 0);
    this.invalidate();
  }
}
