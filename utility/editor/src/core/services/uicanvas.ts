import type { Nullable } from '@zephyr3d/base';
import type { UIDocument, UIElement, UIPanel, UISize, UIRect } from '@zephyr3d/scene';
import type { UIStack } from '@zephyr3d/scene';
import {
  UIBox,
  UICanvas,
  UICanvasSlot,
  UINodeLayer,
  UIProgressBar,
  UITextInput,
  UIVirtualStick
} from '@zephyr3d/scene';
import type { UIElementSpec } from './uielements';
import { isContainer, isListEntry } from './uielements';

// What the canvas of the user interface editor does with elements: finding, moving, resizing and
// anchoring them. Positions are in the units of the container of an element unless said otherwise.

/** The edges of an element that are dragged */
export type UIEdges = { left?: boolean; right?: boolean; top?: boolean; bottom?: boolean };

const MIN_SIZE = 1;

/** Whether an element shows where it is by itself, unlike containers that only place others */
function isSolid(element: UIElement) {
  return !isContainer(element) || element instanceof UIBox;
}

/** Finds an element that is accepted. For what a container shows for a list, that is the container. */
function visit(
  element: UIElement,
  x: number,
  y: number,
  accept: (element: UIElement) => boolean
): Nullable<UIElement> {
  if (!element.visible) {
    return null;
  }
  const local = element.documentToLocal(x, y);
  const inside =
    local.x >= 0 && local.y >= 0 && local.x < element.actualWidth && local.y < element.actualHeight;
  if (isContainer(element)) {
    const clip = element.clipRect;
    const isSeen =
      local.x >= clip.x &&
      local.y >= clip.y &&
      local.x < clip.x + clip.width &&
      local.y < clip.y + clip.height;
    if (element.clipping && !isSeen) {
      return inside && accept(element) ? element : null;
    }
    for (const child of [...element.paintOrder].reverse()) {
      const found = visit(child, x, y, accept);
      if (found) {
        return !isListEntry(found) ? found : element.parent ? element : null;
      }
    }
  }
  return inside && accept(element) ? element : null;
}

/**
 * The element that is seen at a point of the document, or else the innermost container there. The root
 * counts as nothing.
 */
export function pickElement(document: UIDocument, x: number, y: number): Nullable<UIElement> {
  document.updateLayout();
  const { root } = document;
  return (
    visit(root, x, y, (element) => element !== root && isSolid(element)) ??
    visit(root, x, y, (element) => element !== root)
  );
}

/** The innermost container at a point of the document, the root if there is no other */
export function pickContainer(document: UIDocument, x: number, y: number, except?: UIElement): UIPanel {
  document.updateLayout();
  const isExcepted = (element: UIElement) => {
    for (let e: Nullable<UIElement> = element; e; e = e.parent) {
      if (e === except) {
        return true;
      }
    }
    return false;
  };
  return visit(
    document.root,
    x,
    y,
    (element) => element === document.root || (holdsElements(element) && !isExcepted(element))
  ) as UIPanel;
}

/**
 * Whether other elements are put into one. Bars, text fields and sticks could have some, but seldom do. A
 * node layer covers the screen, and what is dropped there seldom is to follow a node.
 */
function holdsElements(element: UIElement) {
  return (
    isContainer(element) &&
    !(
      element instanceof UIProgressBar ||
      element instanceof UITextInput ||
      element instanceof UIVirtualStick ||
      element instanceof UINodeLayer
    )
  );
}

/** The part of a container that anchors are points of */
export function getContentRect(container: UIPanel): UIRect {
  return container instanceof UICanvas
    ? container.contentRect
    : { x: 0, y: 0, width: container.actualWidth, height: container.actualHeight };
}

/** Whether both anchors of a slot are at the same place along an axis, so that the size is given */
export function isPointAnchor(slot: UICanvasSlot, axis: 'x' | 'y') {
  return slot.anchorMin[axis] === slot.anchorMax[axis];
}

/** Moves an element in a canvas from where it was when it had the given offsets */
export function moveOffsets(slot: UICanvasSlot, start: ArrayLike<number>, dx: number, dy: number) {
  const [x, y, z, w] = Array.from(start);
  slot.offsets = [
    x + dx,
    y + dy,
    isPointAnchor(slot, 'x') ? z : z - dx,
    isPointAnchor(slot, 'y') ? w : w - dy
  ];
}

/**
 * Drags edges of an element in a canvas. The opposite edges stay where they are.
 *
 * @param start - Offsets when the dragging started
 * @param size - Size of the element when the dragging started
 */
export function resizeOffsets(
  slot: UICanvasSlot,
  start: ArrayLike<number>,
  size: UISize,
  edges: UIEdges,
  dx: number,
  dy: number
) {
  const offsets = Array.from(start);
  const drag = (axis: 0 | 1, near: boolean, far: boolean, delta: number) => {
    if (!near && !far) {
      return;
    }
    const name = axis === 0 ? 'x' : 'y';
    const length = axis === 0 ? size.width : size.height;
    // How much longer it gets
    const change = Math.max(near ? -delta : delta, MIN_SIZE - length);
    if (isPointAnchor(slot, name)) {
      const alignment = slot.alignment[name];
      offsets[axis + 2] = length + change;
      offsets[axis] += near ? -change * (1 - alignment) : change * alignment;
    } else {
      offsets[near ? axis : axis + 2] -= change;
    }
  };
  drag(0, !!edges.left, !!edges.right, dx);
  drag(1, !!edges.top, !!edges.bottom, dy);
  slot.offsets = offsets;
}

/**
 * Changes the anchors of an element in a canvas, which stays where it is
 * @param canvas - See {@link getContentRect}
 */
export function setAnchors(
  slot: UICanvasSlot,
  canvas: UIRect,
  rect: UIRect,
  min: readonly [number, number],
  max: readonly [number, number]
) {
  const { x: alignX, y: alignY } = slot.alignment;
  const along = (
    start: number,
    length: number,
    space: number,
    alignment: number,
    from: number,
    to: number
  ) =>
    from === to
      ? [start + alignment * length - from * space, length]
      : [start - from * space, to * space - start - length];
  const [x, z] = along(rect.x - canvas.x, rect.width, canvas.width, alignX, min[0], max[0]);
  const [y, w] = along(rect.y - canvas.y, rect.height, canvas.height, alignY, min[1], max[1]);
  slot.anchorMin = min;
  slot.anchorMax = max;
  slot.offsets = [x, y, z, w].map((value) => Math.round(value * 100) / 100);
}

/** Changes the point of an element that is put at its position. It stays where it is. */
export function setAlignment(slot: UICanvasSlot, size: UISize, alignment: readonly [number, number]) {
  const offsets = Array.from(slot.offsets);
  if (isPointAnchor(slot, 'x')) {
    offsets[0] += (alignment[0] - slot.alignment.x) * size.width;
  }
  if (isPointAnchor(slot, 'y')) {
    offsets[1] += (alignment[1] - slot.alignment.y) * size.height;
  }
  slot.alignment = alignment;
  slot.offsets = offsets;
}

/** Positions of edges and centers other elements can be aligned with */
export type UISnapLines = { x: number[]; y: number[] };

/** The lines a child of a container can snap to: those of the container and of the other children */
export function getSnapLines(container: UIPanel, except: readonly UIElement[]): UISnapLines {
  const lines: UISnapLines = { x: [], y: [] };
  const add = ({ x, y, width, height }: Readonly<UIRect>) => {
    lines.x.push(x, x + width / 2, x + width);
    lines.y.push(y, y + height / 2, y + height);
  };
  add(getContentRect(container));
  for (const child of container.children) {
    if (child.visible && !except.includes(child)) {
      add(child.rect);
    }
  }
  return lines;
}

/**
 * Finds how far to move something so that it is aligned with a line nearby.
 *
 * @param positions - Its edges and its center along the axis
 * @returns The distance, and the line to show; null if none is near
 */
export function snap(
  positions: readonly number[],
  lines: readonly number[],
  distance: number
): Nullable<{ offset: number; line: number }> {
  let best: Nullable<{ offset: number; line: number }> = null;
  for (const line of lines) {
    for (const position of positions) {
      const offset = line - position;
      if (Math.abs(offset) <= distance && (!best || Math.abs(offset) < Math.abs(best.offset))) {
        best = { offset, line };
      }
    }
  }
  return best;
}

/** Where an element dragged to a position in a row or column goes, as an index for insertChild() */
export function getStackIndex(stack: UIStack, element: UIElement, x: number, y: number) {
  const horizontal = !stack.vertical;
  const position = horizontal ? x : y;
  let index = 0;
  stack.children.forEach((child, i) => {
    const { rect } = child;
    const center = horizontal ? rect.x + rect.width / 2 : rect.y + rect.height / 2;
    if (child !== element && child.visibility !== 'collapsed' && position > center) {
      index = i + 1;
    }
  });
  return index;
}

/** Puts an element into another container. It stays where it is if the container lets it. */
export function moveToContainer(element: UIElement, container: UIPanel, index = container.children.length) {
  const { x, y, width, height } = element.documentBounds;
  container.insertChild(element, index);
  if (element.slot instanceof UICanvasSlot) {
    const from = container.documentToLocal(x, y);
    const to = container.documentToLocal(x + width, y + height);
    const rect = {
      x: Math.round(from.x),
      y: Math.round(from.y),
      width: Math.round(to.x - from.x),
      height: Math.round(to.y - from.y)
    };
    const { anchorMin, anchorMax } = element.slot;
    // One that comes from another canvas stays attached to the same side
    setAnchors(
      element.slot,
      getContentRect(container),
      rect,
      [anchorMin.x, anchorMin.y],
      [anchorMax.x, anchorMax.y]
    );
  }
}

/** What the editor makes for each class when it is added, so that there is something to see */
export function getInitialSpec(className: string): UIElementSpec & { size: [number, number] } {
  switch (className) {
    case 'UIText':
      return { class: className, name: 'text', properties: { text: 'Text', fontSize: 32 }, size: [200, 48] };
    case 'UIButton':
      return {
        class: className,
        name: 'button',
        children: [
          {
            class: 'UIText',
            properties: { text: 'Button', fontSize: 28, align: 'center', verticalAlign: 'center' }
          }
        ],
        size: [240, 72]
      };
    case 'UIToggle':
      return {
        class: className,
        name: 'toggle',
        properties: { value: true },
        children: [{ class: 'UIText', properties: { text: 'Toggle', fontSize: 28 } }],
        size: [240, 48]
      };
    case 'UISlider':
      return { class: className, name: 'slider', properties: { value: 0.5 }, size: [400, 40] };
    case 'UITextInput':
      return {
        class: className,
        name: 'input',
        properties: { placeholder: 'Type here', fontSize: 28 },
        size: [400, 60]
      };
    case 'UIScrollView':
      return { class: className, name: 'scroll', properties: { spacing: 8 }, size: [400, 400] };
    case 'UIGrid':
      return {
        class: className,
        name: 'grid',
        properties: { columns: 3, columnFill: '1', columnSpacing: 8, rowSpacing: 8 },
        size: [480, 360]
      };
    case 'UIBox':
      return {
        class: className,
        name: 'box',
        properties: { color: '#20242cd0', cornerRadius: 12 },
        size: [400, 300]
      };
    case 'UIImage':
      return { class: className, name: 'image', size: [200, 200] };
    case 'UIProgressBar':
      return { class: className, name: 'progress', properties: { value: 0.6 }, size: [400, 24] };
    case 'UIHBox':
      return { class: className, name: 'row', properties: { spacing: 16 }, size: [500, 100] };
    case 'UISafeArea':
      return { class: className, name: 'safeArea', size: [1920, 1080] };
    case 'UITouchControls':
      return { class: className, name: 'touch', size: [1920, 1080] };
    case 'UIVirtualStick':
      return {
        class: className,
        name: 'stick',
        properties: { restPosition: [0, 1] },
        size: [600, 500]
      };
    case 'UINodeLayer':
      return { class: className, name: 'nodeLayer', size: [1920, 1080] };
    case 'UIVBox':
      return { class: className, name: 'column', properties: { spacing: 16 }, size: [300, 400] };
    default:
      return {
        class: className,
        name: className.startsWith('/')
          ? className.slice(className.lastIndexOf('/') + 1).toLowerCase()
          : className.slice(2).toLowerCase(),
        size: [400, 300]
      };
  }
}
