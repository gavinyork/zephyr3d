import type { Immutable, Vector4 } from '@zephyr3d/base';
import type { UIElement } from './element';
import { UIPanel } from './element';
import { UICanvasSlot, UIOverlaySlot, UIStackSlot } from './slot';
import type { UIAlign, UISize } from './types';

/**
 * Places children freely, relative to its corners, edges, or center, see {@link UICanvasSlot}.
 *
 * @public
 */
export class UICanvas extends UIPanel<UICanvasSlot> {
  get slotClass() {
    return UICanvasSlot;
  }
  get paintOrder(): readonly UIElement[] {
    const children = this.children;
    const zOrder = (child: UIElement) => (child.slot as UICanvasSlot).zOrder;
    return children.some((child) => zOrder(child) !== 0)
      ? [...children].sort((a, b) => zOrder(a) - zOrder(b))
      : children;
  }
  measure(availableWidth: number, availableHeight: number): UISize {
    const result = { width: 0, height: 0 };
    for (const child of this.layoutChildren) {
      const slot = child.slot as UICanvasSlot;
      const { width, height } = slot.autoSize
        ? this.measureChild(child, Infinity, Infinity)
        : { width: slot.offsets.z, height: slot.offsets.w };
      if (!slot.autoSize) {
        this.measureChild(
          child,
          stretch(slot, 'x', availableWidth) ?? width,
          stretch(slot, 'y', availableHeight) ?? height
        );
      }
      // Only children at an edge push it away
      const { anchorMin, anchorMax, offsets } = slot;
      const dockedX = anchorMin.x === anchorMax.x && (anchorMin.x === 0 || anchorMin.x === 1);
      const dockedY = anchorMin.y === anchorMax.y && (anchorMin.y === 0 || anchorMin.y === 1);
      result.width = Math.max(result.width, width + (dockedX ? Math.abs(offsets.x) : 0));
      result.height = Math.max(result.height, height + (dockedY ? Math.abs(offsets.y) : 0));
    }
    return result;
  }
  arrange(width: number, height: number): void {
    for (const child of this.layoutChildren) {
      const slot = child.slot as UICanvasSlot;
      const { anchorMin, offsets, alignment, autoSize } = slot;
      const stretchedWidth = stretch(slot, 'x', width);
      const stretchedHeight = stretch(slot, 'y', height);
      const desired = this.measureChild(
        child,
        stretchedWidth ?? (autoSize ? Infinity : offsets.z),
        stretchedHeight ?? (autoSize ? Infinity : offsets.w)
      );
      const childWidth = stretchedWidth ?? (autoSize ? desired.width : offsets.z);
      const childHeight = stretchedHeight ?? (autoSize ? desired.height : offsets.w);
      let x = anchorMin.x * width + offsets.x;
      let y = anchorMin.y * height + offsets.y;
      if (stretchedWidth === null) {
        x -= childWidth * alignment.x;
      }
      if (stretchedHeight === null) {
        y -= childHeight * alignment.y;
      }
      this.arrangeChild(child, x, y, childWidth, childHeight);
    }
  }
}

/** Size along an axis where the anchors differ, null where they are the same */
function stretch(slot: UICanvasSlot, axis: 'x' | 'y', size: number) {
  const min = slot.anchorMin[axis];
  const max = slot.anchorMax[axis];
  if (min === max) {
    return null;
  }
  const { x, y, z, w } = slot.offsets;
  return Math.max(0, (max - min) * size - (axis === 'x' ? x + z : y + w));
}

/**
 * Puts children on top of each other, each aligned in the whole space, see {@link UIOverlaySlot}.
 *
 * @public
 */
export class UIOverlay extends UIPanel<UIOverlaySlot> {
  get slotClass(): new () => UIOverlaySlot {
    return UIOverlaySlot;
  }
  measure(availableWidth: number, availableHeight: number): UISize {
    const result = { width: 0, height: 0 };
    for (const child of this.layoutChildren) {
      const { padding } = child.slot as UIOverlaySlot;
      const paddingX = padding.x + padding.z;
      const paddingY = padding.y + padding.w;
      const desired = this.measureChild(child, availableWidth - paddingX, availableHeight - paddingY);
      result.width = Math.max(result.width, desired.width + paddingX);
      result.height = Math.max(result.height, desired.height + paddingY);
    }
    return result;
  }
  arrange(width: number, height: number): void {
    for (const child of this.layoutChildren) {
      const { padding, hAlign, vAlign } = child.slot as UIOverlaySlot;
      const desired = this.measureChild(child, width - padding.x - padding.z, height - padding.y - padding.w);
      const h = align(hAlign, width, desired.width, padding.x, padding.z);
      const v = align(vAlign, height, desired.height, padding.y, padding.w);
      this.arrangeChild(child, h.offset, v.offset, h.size, v.size);
    }
  }
}

function align(alignment: UIAlign, space: number, desired: number, before: number, after: number) {
  const free = Math.max(0, space - before - after);
  const size = alignment === 'fill' ? free : Math.min(desired, free);
  const share = alignment === 'center' ? 0.5 : alignment === 'end' ? 1 : 0;
  return { offset: before + (free - size) * share, size };
}

/**
 * Puts children one after the other along an axis.
 *
 * Children get the space their content needs. What is left over goes to those with a
 * {@link UIStackSlot.fill} above 0.
 *
 * @public
 */
export abstract class UIStack extends UIPanel<UIStackSlot> {
  private readonly _vertical: boolean;
  private _spacing = 0;
  protected constructor(vertical: boolean) {
    super();
    this._vertical = vertical;
  }
  get slotClass() {
    return UIStackSlot;
  }
  /** Space between children */
  get spacing() {
    return this._spacing;
  }
  set spacing(value: number) {
    this._spacing = value;
    this.invalidateLayout();
  }
  measure(availableWidth: number, availableHeight: number): UISize {
    const vertical = this._vertical;
    const children = this.layoutChildren;
    const sizes = this.distribute(children, availableWidth, availableHeight);
    let along = Math.max(0, children.length - 1) * this._spacing;
    let across = 0;
    children.forEach((child, i) => {
      const slot = child.slot as UIStackSlot;
      const { width, height } = child.desiredSize;
      const [before, after] = getPadding(slot.padding, vertical);
      const [sideBefore, sideAfter] = getPadding(slot.padding, !vertical);
      const desired = vertical ? height : width;
      along += slot.fill > 0 ? desired + before + after : sizes[i];
      across = Math.max(across, (vertical ? width : height) + sideBefore + sideAfter);
    });
    return vertical ? { width: across, height: along } : { width: along, height: across };
  }
  arrange(width: number, height: number): void {
    const vertical = this._vertical;
    const children = this.layoutChildren;
    const sizes = this.distribute(children, width, height);
    let position = 0;
    children.forEach((child, i) => {
      const { padding, hAlign, vAlign } = child.slot as UIStackSlot;
      const { width: desiredWidth, height: desiredHeight } = child.desiredSize;
      const h = align(hAlign, vertical ? width : sizes[i], desiredWidth, padding.x, padding.z);
      const v = align(vAlign, vertical ? sizes[i] : height, desiredHeight, padding.y, padding.w);
      this.arrangeChild(
        child,
        h.offset + (vertical ? 0 : position),
        v.offset + (vertical ? position : 0),
        h.size,
        v.size
      );
      position += sizes[i] + this._spacing;
    });
  }
  /** Measures the children and gives each its size along the axis, with the padding */
  private distribute(children: UIElement[], width: number, height: number): number[] {
    const vertical = this._vertical;
    const across = vertical ? width : height;
    const sizes = new Array<number>(children.length).fill(0);
    let remaining = (vertical ? height : width) - Math.max(0, children.length - 1) * this._spacing;
    let totalFill = 0;
    const measure = (child: UIElement, space: number) => {
      const slot = child.slot as UIStackSlot;
      const [before, after] = getPadding(slot.padding, vertical);
      const [sideBefore, sideAfter] = getPadding(slot.padding, !vertical);
      const childAlong = space - before - after;
      const childAcross = across - sideBefore - sideAfter;
      const desired = vertical
        ? this.measureChild(child, childAcross, childAlong)
        : this.measureChild(child, childAlong, childAcross);
      return (vertical ? desired.height : desired.width) + before + after;
    };
    children.forEach((child, i) => {
      const { fill } = child.slot as UIStackSlot;
      totalFill += fill;
      if (!(fill > 0)) {
        // Content that adapts, such as text, has what the ones before it left over
        sizes[i] = measure(child, Math.max(0, remaining));
        remaining -= sizes[i];
      }
    });
    if (totalFill > 0) {
      children.forEach((child, i) => {
        const { fill } = child.slot as UIStackSlot;
        if (fill > 0) {
          // Without a limit there is nothing to share, each child is as large as it wants
          const share = remaining === Infinity ? Infinity : (Math.max(0, remaining) * fill) / totalFill;
          const desired = measure(child, share);
          sizes[i] = share === Infinity ? desired : share;
        }
      });
    }
    return sizes;
  }
}

function getPadding(padding: Immutable<Vector4>, vertical: boolean) {
  return vertical ? [padding.y, padding.w] : [padding.x, padding.z];
}

/**
 * Puts children side by side, from left to right.
 *
 * @public
 */
export class UIHBox extends UIStack {
  constructor() {
    super(false);
  }
}

/**
 * Puts children below each other, from top to bottom.
 *
 * @public
 */
export class UIVBox extends UIStack {
  constructor() {
    super(true);
  }
}
