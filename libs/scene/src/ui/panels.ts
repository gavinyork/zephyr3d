import type { Immutable, Vector4 } from '@zephyr3d/base';
import type { UIElement } from './element';
import { UIPanel } from './element';
import { UICanvasSlot, UIGridSlot, UIOverlaySlot, UIStackSlot } from './slot';
import type { UIAlign, UIRect, UISize } from './types';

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
  /** The part of the canvas that anchors are points of: all of it */
  get contentRect(): UIRect {
    return { x: 0, y: 0, width: this.actualWidth, height: this.actualHeight };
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
  private _spacing = 0;
  /** Whether the children are below each other, not side by side */
  abstract get vertical(): boolean;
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
    const vertical = this.vertical;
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
    const vertical = this.vertical;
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
    const vertical = this.vertical;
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
  get vertical() {
    return false;
  }
}

/**
 * Puts children below each other, from top to bottom.
 *
 * @public
 */
export class UIVBox extends UIStack {
  get vertical() {
    return true;
  }
}

/** Where a child of a grid is */
type GridPlace = { child: UIElement; column: number; row: number; columnSpan: number; rowSpan: number };

/**
 * Puts children into the cells of a table.
 *
 * Columns and rows are as large as what is in them needs. Those with a number above 0 in
 * {@link UIGrid.columnFill} and {@link UIGrid.rowFill} share the space left over. Children that do not say
 * where they belong go into the free cells one after the other, row by row, so that an inventory is no more
 * than a number of columns.
 *
 * @public
 */
export class UIGrid extends UIPanel<UIGridSlot> {
  private _columns = 0;
  private _columnFill: readonly number[] = [];
  private _rowFill: readonly number[] = [];
  private _columnSpacing = 0;
  private _rowSpacing = 0;
  get slotClass() {
    return UIGridSlot;
  }
  /** Number of columns; 0 for as many as the slots of the children mention */
  get columns() {
    return this._columns;
  }
  set columns(value: number) {
    this._columns = Math.max(0, Math.floor(value));
    this.invalidateLayout();
  }
  /**
   * For each column its share of the width left over, 0 to be as wide as its content. The last number goes
   * for all further columns, so `[1]` makes all of them equally wide.
   */
  get columnFill(): readonly number[] {
    return this._columnFill;
  }
  set columnFill(value: ArrayLike<number>) {
    this._columnFill = Array.from(value, (share) => Math.max(0, share || 0));
    this.invalidateLayout();
  }
  /** For each row its share of the height left over, see {@link UIGrid.columnFill} */
  get rowFill(): readonly number[] {
    return this._rowFill;
  }
  set rowFill(value: ArrayLike<number>) {
    this._rowFill = Array.from(value, (share) => Math.max(0, share || 0));
    this.invalidateLayout();
  }
  /** Space between columns */
  get columnSpacing() {
    return this._columnSpacing;
  }
  set columnSpacing(value: number) {
    this._columnSpacing = value;
    this.invalidateLayout();
  }
  /** Space between rows */
  get rowSpacing() {
    return this._rowSpacing;
  }
  set rowSpacing(value: number) {
    this._rowSpacing = value;
    this.invalidateLayout();
  }
  measure(availableWidth: number, availableHeight: number): UISize {
    const { columns, rows } = this.calcCells(availableWidth, availableHeight, true);
    return { width: getExtent(columns, this._columnSpacing), height: getExtent(rows, this._rowSpacing) };
  }
  arrange(width: number, height: number): void {
    const { places, columns, rows } = this.calcCells(width, height, false);
    const lefts = getStarts(columns, this._columnSpacing);
    const tops = getStarts(rows, this._rowSpacing);
    for (const { child, column, row, columnSpan, rowSpan } of places) {
      const { padding, hAlign, vAlign } = child.slot as UIGridSlot;
      const cellWidth = getExtent(columns.slice(column, column + columnSpan), this._columnSpacing);
      const cellHeight = getExtent(rows.slice(row, row + rowSpan), this._rowSpacing);
      const desired = child.desiredSize;
      const h = align(hAlign, cellWidth, desired.width, padding.x, padding.z);
      const v = align(vAlign, cellHeight, desired.height, padding.y, padding.w);
      this.arrangeChild(child, lefts[column] + h.offset, tops[row] + v.offset, h.size, v.size);
    }
  }
  /**
   * Finds the sizes of the columns and rows.
   * @param natural - Those that share the space are at least as large as their content
   */
  private calcCells(width: number, height: number, natural: boolean) {
    const { places, columnCount, rowCount } = this.placeChildren();
    const columnFill = getShares(this._columnFill, columnCount);
    const rowFill = getShares(this._rowFill, rowCount);
    const freeWidth = width - Math.max(0, columnCount - 1) * this._columnSpacing;
    const freeHeight = height - Math.max(0, rowCount - 1) * this._rowSpacing;
    const columns = new Array<number>(columnCount).fill(0);
    for (const { child, column, columnSpan } of places) {
      const { padding } = child.slot as UIGridSlot;
      const paddingX = padding.x + padding.z;
      const desired = this.measureChild(child, freeWidth - paddingX, Infinity);
      const inner = desired.width + paddingX - (columnSpan - 1) * this._columnSpacing;
      contribute(columns, column, columnSpan, inner);
    }
    shareOut(columns, columnFill, freeWidth, natural);
    const rows = new Array<number>(rowCount).fill(0);
    for (const { child, column, row, columnSpan, rowSpan } of places) {
      const { padding } = child.slot as UIGridSlot;
      const cellWidth = getExtent(columns.slice(column, column + columnSpan), this._columnSpacing);
      const room = cellWidth - padding.x - padding.z;
      // What does not fit side by side, such as text, gets higher in the width of its cell
      const desired =
        child.desiredSize.width <= room + 0.01 ? child.desiredSize : this.measureChild(child, room, Infinity);
      const inner = desired.height + padding.y + padding.w - (rowSpan - 1) * this._rowSpacing;
      contribute(rows, row, rowSpan, inner);
    }
    shareOut(rows, rowFill, freeHeight, natural);
    return { places, columns, rows };
  }
  /** Gives each child its cells */
  private placeChildren() {
    const children = this.layoutChildren;
    const slots = children.map((child) => child.slot as UIGridSlot);
    const columnCount = slots.reduce(
      (count, { column, columnSpan }) => Math.max(count, Math.max(0, column) + columnSpan),
      Math.max(1, this._columns)
    );
    const taken = new Set<number>();
    const isFree = (column: number, row: number, { columnSpan, rowSpan }: UIGridSlot) => {
      for (let y = row; y < row + rowSpan; y++) {
        for (let x = column; x < column + columnSpan; x++) {
          if (x >= columnCount || taken.has(y * columnCount + x)) {
            return false;
          }
        }
      }
      return true;
    };
    const places: GridPlace[] = [];
    let rowCount = 0;
    const put = (index: number, column: number, row: number) => {
      const { columnSpan, rowSpan } = slots[index];
      for (let y = row; y < row + rowSpan; y++) {
        for (let x = column; x < column + columnSpan; x++) {
          taken.add(y * columnCount + x);
        }
      }
      rowCount = Math.max(rowCount, row + rowSpan);
      places[index] = { child: children[index], column, row, columnSpan, rowSpan };
    };
    slots.forEach(({ column, row }, i) => {
      if (column >= 0 && row >= 0) {
        put(i, column, row);
      }
    });
    // Those without a cell do not go back to gaps, so that they stay in order
    let next = 0;
    slots.forEach((slot, i) => {
      if (slot.column >= 0 && slot.row >= 0) {
        return;
      }
      let cell = slot.row >= 0 ? slot.row * columnCount : slot.column >= 0 ? 0 : next;
      const end = slot.row >= 0 ? cell + columnCount : Infinity;
      while (cell < end) {
        const column = cell % columnCount;
        const row = Math.floor(cell / columnCount);
        if ((slot.column < 0 || slot.column === column) && isFree(column, row, slot)) {
          break;
        }
        cell++;
      }
      if (cell >= end) {
        // The row is full
        cell = slot.row * columnCount;
      } else if (slot.row < 0 && slot.column < 0) {
        next = cell + slot.columnSpan;
      }
      put(i, cell % columnCount, Math.floor(cell / columnCount));
    });
    return { places, columnCount, rowCount };
  }
}

/** Makes columns or rows large enough for a child, each by the same amount when it covers several */
function contribute(sizes: number[], start: number, span: number, size: number) {
  for (let i = start; i < start + span; i++) {
    sizes[i] = Math.max(sizes[i], size / span);
  }
}

function getShares(fill: readonly number[], count: number) {
  return Array.from({ length: count }, (_, i) => fill[Math.min(i, fill.length - 1)] ?? 0);
}

/** Divides what the columns or rows of a fixed size leave over between the others */
function shareOut(sizes: number[], shares: readonly number[], space: number, natural: boolean) {
  const total = shares.reduce((sum, share) => sum + share, 0);
  if (total <= 0 || space === Infinity) {
    return;
  }
  const free = sizes.reduce((rest, size, i) => (shares[i] > 0 ? rest : rest - size), space);
  shares.forEach((share, i) => {
    if (share > 0) {
      const size = (Math.max(0, free) * share) / total;
      sizes[i] = natural ? Math.min(sizes[i], size) : size;
    }
  });
}

/** Size of some columns or rows with the space between them */
function getExtent(sizes: readonly number[], spacing: number) {
  return sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, sizes.length - 1) * spacing;
}

function getStarts(sizes: readonly number[], spacing: number) {
  let position = 0;
  return sizes.map((size) => {
    const start = position;
    position += size + spacing;
    return start;
  });
}
