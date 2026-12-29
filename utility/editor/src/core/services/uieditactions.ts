import type { UIDocument, UIElement } from '@zephyr3d/scene';
import type { UIPanel } from '@zephyr3d/scene';
import {
  UICanvasSlot,
  UIControl,
  UIInstance,
  UINodeLayer,
  UIProgressBar,
  UISafeArea,
  UIVirtualStick,
  UIText
} from '@zephyr3d/scene';
import type { UIEditSession } from './uieditsession';
import type { UIElementSpec } from './uielements';
import {
  addElement,
  findElementByPath,
  getClassLabel,
  getElementPath,
  getElementSpec,
  getFreeName,
  getSlotValues,
  isContainer,
  listElements,
  setSlotProperties
} from './uielements';
import { getContentRect, getInitialSpec, moveOffsets, moveToContainer } from './uicanvas';

// What the user can do with the selected elements in the user interface editor. Each is one undo step.

/** A point of the document */
type Point = { x: number; y: number };

export type UIAlignment = 'left' | 'centerX' | 'right' | 'top' | 'centerY' | 'bottom';

/** Those of some elements that are not in another one of them, in the order of the document */
export function getTopmost(document: UIDocument, elements: readonly UIElement[]): UIElement[] {
  const chosen = new Set(elements);
  return listElements(document).filter((element) => {
    if (!chosen.has(element)) {
      return false;
    }
    for (let parent = element.parent; parent; parent = parent.parent) {
      if (chosen.has(parent)) {
        return false;
      }
    }
    return true;
  });
}

/** Runs a change of the selected elements. Those are given anew, for they may be made anew before it. */
function editSelection<T>(
  session: UIEditSession,
  desc: string,
  change: (elements: UIElement[], document: UIDocument) => Promise<T> | T
) {
  const paths = session.selection.map(getElementPath);
  return session.edit(desc, 'user', (document) => {
    const elements = paths
      .map((path) => findElementByPath(document, path))
      .filter((element): element is UIElement => !!element?.parent);
    return change(getTopmost(document, elements), document);
  });
}

/** The container something new goes into when it is not said: the selected one, or that of the selected element */
export function getTargetContainer(session: UIEditSession): UIPanel {
  let element: UIElement | null = session.selection[session.selection.length - 1] ?? null;
  // What is added after a button or a slider is rarely meant to be in it
  const isControl = () =>
    element instanceof UIControl || element instanceof UIProgressBar || element instanceof UIVirtualStick;
  while (element && (!isContainer(element) || (isControl() && element.parent))) {
    element = element.parent;
  }
  return (element ?? session.document.root) as UIPanel;
}

/** Gives elements names no other has */
function rename(document: UIDocument, spec: UIElementSpec, names?: Set<string>): UIElementSpec {
  names ??= new Set(listElements(document).map((element) => element.name));
  const name = spec.name ? getFreeName(document, spec.name, names) : undefined;
  if (name) {
    names.add(name);
  }
  return {
    ...spec,
    ...(name ? { name } : {}),
    ...(spec.children ? { children: spec.children.map((child) => rename(document, child, names)) } : {})
  };
}

/** Makes sure that an element that was just put into a container can be seen */
export function giveSize(element: UIElement, width: number, height: number) {
  element.document?.updateLayout();
  if (element.actualWidth < 1) {
    element.width = Math.round(width);
  }
  if (element.actualHeight < 1) {
    element.height = Math.round(height);
  }
}

/** Puts a new element of a class with its center at a point of the document, or in the middle of a canvas */
async function addNew(
  document: UIDocument,
  container: UIPanel,
  spec: UIElementSpec,
  size: readonly number[],
  index?: number,
  point?: Point
) {
  const element = await addElement(container, rename(document, spec), index);
  if (element instanceof UIInstance) {
    // Its size is known then
    await element.load();
  }
  const [width, height] = size;
  if (element instanceof UISafeArea || element instanceof UINodeLayer) {
    if (element.slot instanceof UICanvasSlot) {
      setSlotProperties(element.slot, { anchor: 'fill', offsets: [0, 0, 0, 0] });
    }
  } else if (element.slot instanceof UICanvasSlot) {
    if (point) {
      const local = container.documentToLocal(point.x, point.y);
      const rect = getContentRect(container);
      const x = local.x - rect.x;
      const y = local.y - rect.y;
      element.slot.offsets = [Math.round(x - width / 2), Math.round(y - height / 2), width, height];
    } else {
      setSlotProperties(element.slot, { anchor: 'center', position: [0, 0], size: [width, height] });
    }
  } else if (!(element instanceof UIText)) {
    giveSize(element, width, height);
  }
  return element;
}

export function addNewElement(
  session: UIEditSession,
  className: string,
  container: UIPanel,
  index?: number,
  point?: Point
): Promise<void> {
  const path = getElementPath(container);
  return session.edit(`Add ${getClassLabel(className)}`, 'user', async (document) => {
    const target = requireContainer(document, path);
    const { size, ...spec } = getInitialSpec(className);
    document.updateLayout();
    session.select([await addNew(document, target, spec, size, index, point)]);
  });
}

/** Adds an image element for each image file */
export function addImages(
  session: UIEditSession,
  images: readonly { path: string; region?: string; width: number; height: number }[],
  container: UIPanel,
  point?: Point
): Promise<void> {
  const path = getElementPath(container);
  return session.edit(images.length === 1 ? 'Add Image' : 'Add Images', 'user', async (document) => {
    const target = requireContainer(document, path);
    document.updateLayout();
    const added: UIElement[] = [];
    for (const [i, image] of images.entries()) {
      const { region } = image;
      const file = region ?? image.path.replace(/\.\w+$/, '');
      const name = file.slice(file.lastIndexOf('/') + 1);
      const properties = { image: image.path, ...(region ? { imageRegion: region } : {}) };
      const spec = { class: 'UIImage', name, properties };
      const at = point && { x: point.x + i * 20, y: point.y + i * 20 };
      added.push(await addNew(document, target, spec, [image.width, image.height], undefined, at));
    }
    session.select(added);
  });
}

/** Adds an instance of each of some interfaces, as large as the screen they are made for */
export function addInstances(
  session: UIEditSession,
  paths: readonly string[],
  container: UIPanel,
  point?: Point
): Promise<void> {
  const path = getElementPath(container);
  return session.edit(paths.length === 1 ? 'Add Instance' : 'Add Instances', 'user', async (document) => {
    const target = requireContainer(document, path);
    document.updateLayout();
    const added: UIElement[] = [];
    for (const [i, source] of paths.entries()) {
      const name = source.slice(source.lastIndexOf('/') + 1).replace(/\.\w+$/, '');
      const at = point && { x: point.x + i * 20, y: point.y + i * 20 };
      const spec = { class: 'UIInstance', name, properties: { source } };
      const element = (await addNew(document, target, spec, [100, 100], undefined, at)) as UIInstance;
      if (element.error) {
        throw new Error(element.error);
      }
      const { width, height } = element.designSize;
      if (element.slot instanceof UICanvasSlot) {
        if (width >= target.actualWidth && height >= target.actualHeight) {
          setSlotProperties(element.slot, { anchor: 'fill', offsets: [0, 0, 0, 0] });
        } else {
          const { x, y } = element.slot.offsets;
          const offset = point ? [Math.round(50 - width / 2), Math.round(50 - height / 2)] : [0, 0];
          element.slot.offsets = [x + offset[0], y + offset[1], width, height];
        }
      }
      added.push(element);
    }
    session.select(added);
  });
}

function requireContainer(document: UIDocument, path: string) {
  const container = findElementByPath(document, path);
  if (!isContainer(container)) {
    throw new Error(`The container at ${path} is gone`);
  }
  return container;
}

export function deleteSelected(session: UIEditSession): Promise<void> {
  return editSelection(session, 'Delete', (elements) => {
    const next = elements[0]?.parent;
    elements.forEach((element) => element.dispose());
    session.select(next?.parent ? [next] : []);
  });
}

/** Describes the selected elements, to be given to {@link pasteElements} */
export function copySelected(session: UIEditSession): UIElementSpec[] {
  const { root } = session.document;
  return getTopmost(
    session.document,
    session.selection.filter((element) => element !== root)
  ).map(getElementSpec);
}

/** Puts copies of elements into a container */
export function pasteElements(
  session: UIEditSession,
  specs: readonly UIElementSpec[],
  container: UIPanel
): Promise<void> {
  const path = getElementPath(container);
  return session.edit('Paste', 'user', async (document) => {
    const target = requireContainer(document, path);
    const added: UIElement[] = [];
    for (const spec of specs) {
      added.push(await addCopy(document, target, spec));
    }
    session.select(added);
  });
}

async function addCopy(document: UIDocument, container: UIPanel, spec: UIElementSpec, index?: number) {
  const { slot, ...rest } = rename(document, spec);
  const element = await addElement(container, rest, index);
  if (slot) {
    try {
      setSlotProperties(element.slot, slot);
    } catch {
      // Comes from a container of another kind
      giveSize(element, 100, 100);
    }
  }
  if (element.slot instanceof UICanvasSlot) {
    // Not right on top of the other one
    const { anchorMin, offsets } = element.slot;
    const isCovered = container.children.some(
      (child) =>
        child !== element &&
        child.slot instanceof UICanvasSlot &&
        child.slot.anchorMin.equalsTo(anchorMin) &&
        child.slot.offsets.x === offsets.x &&
        child.slot.offsets.y === offsets.y
    );
    if (isCovered) {
      moveOffsets(element.slot, offsets, 20, 20);
    }
  }
  return element;
}

export function duplicateSelected(session: UIEditSession): Promise<void> {
  return editSelection(session, 'Duplicate', async (elements, document) => {
    const added: UIElement[] = [];
    for (const element of elements) {
      const container = element.parent!;
      added.push(
        await addCopy(document, container, getElementSpec(element), container.children.indexOf(element) + 1)
      );
    }
    session.select(added);
  });
}

/** Puts the selected elements into a new container at the place of the first one */
export function wrapSelected(session: UIEditSession, className: string): Promise<void> {
  return editSelection(session, `Wrap in ${getClassLabel(className)}`, async (elements, document) => {
    const [first] = elements;
    const parent = first?.parent;
    if (!parent) {
      throw new Error('Select an element other than the root');
    }
    if (elements.some((element) => element.parent !== parent)) {
      throw new Error('Select elements of the same container');
    }
    document.updateLayout();
    const bounds = getBounds(elements);
    const { size: _size, ...spec } = getInitialSpec(className);
    const wrapper = await addElement(parent, rename(document, spec), parent.children.indexOf(first));
    if (wrapper.slot instanceof UICanvasSlot) {
      if (elements.length === 1) {
        setSlotProperties(wrapper.slot, getSlotValues(first.slot));
      } else {
        wrapper.slot.offsets = [bounds.x, bounds.y, bounds.width, bounds.height].map(Math.round);
      }
    } else {
      setSlotProperties(wrapper.slot, getSlotValues(first.slot));
    }
    document.updateLayout();
    for (const element of elements) {
      const { actualWidth, actualHeight } = element;
      moveToContainer(element, wrapper as UIPanel);
      giveSize(element, actualWidth, actualHeight);
    }
    session.select([wrapper]);
  });
}

/** Moves elements into a container before the child at an index. Selected ones move together. */
export function moveElements(
  session: UIEditSession,
  path: string,
  container: UIPanel,
  index: number
): Promise<void> {
  const dragged = findElementByPath(session.document, path);
  const isSelected = !!dragged && session.selection.includes(dragged);
  const paths = (isSelected ? session.selection : dragged ? [dragged] : []).map(getElementPath);
  const containerPath = getElementPath(container);
  return session.edit('Move', 'user', (document) => {
    const target = requireContainer(document, containerPath);
    const elements = getTopmost(
      document,
      paths.map((path) => findElementByPath(document, path)).filter((e): e is UIElement => !!e?.parent)
    );
    document.updateLayout();
    // Indices change while elements are moved, what follows them does not
    const before = target.children.slice(index).find((child) => !elements.includes(child)) ?? null;
    for (const element of elements) {
      const { actualWidth, actualHeight } = element;
      const at = before ? target.children.indexOf(before) : target.children.length;
      if (element.parent === target) {
        target.insertChild(element, at);
      } else {
        moveToContainer(element, target, at);
        giveSize(element, actualWidth, actualHeight);
      }
    }
    session.select(elements);
  });
}

/** Moves the selected elements towards the front or the back, or along in a row or column */
export function reorderSelected(session: UIEditSession, direction: 1 | -1): Promise<void> {
  return editSelection(session, direction > 0 ? 'Move forward' : 'Move backward', (elements) => {
    for (const element of direction > 0 ? elements.reverse() : elements) {
      const container = element.parent!;
      const index = container.children.indexOf(element);
      const neighbor = container.children[index + direction];
      if (neighbor && !elements.includes(neighbor)) {
        container.insertChild(element, direction > 0 ? index + 2 : index - 1);
      }
    }
  });
}

/** Moves the selected elements that are in a canvas. Becomes an undo step with {@link UIEditSession.commit}. */
export function nudgeSelected(session: UIEditSession, dx: number, dy: number) {
  let moved = false;
  for (const { slot } of getTopmost(session.document, session.selection)) {
    if (slot instanceof UICanvasSlot && slot.element?.parent) {
      moveOffsets(slot, slot.offsets, dx, dy);
      moved = true;
    }
  }
  return moved;
}

function getBounds(elements: readonly UIElement[]) {
  const rects = elements.map(({ rect }) => rect);
  const x = Math.min(...rects.map((rect) => rect.x));
  const y = Math.min(...rects.map((rect) => rect.y));
  return {
    x,
    y,
    width: Math.max(...rects.map((rect) => rect.x + rect.width)) - x,
    height: Math.max(...rects.map((rect) => rect.y + rect.height)) - y
  };
}

/** Lines up the selected elements of a canvas with one another, or a single one with the canvas */
export function alignSelected(session: UIEditSession, alignment: UIAlignment): Promise<void> {
  return editSelection(session, 'Align', (elements, document) => {
    const container = elements[0]?.parent;
    if (!container || elements.some((e) => e.parent !== container || !(e.slot instanceof UICanvasSlot))) {
      throw new Error('Select elements of the same canvas');
    }
    document.updateLayout();
    const area = elements.length > 1 ? getBounds(elements) : getContentRect(container);
    for (const { slot, rect } of elements) {
      const x = { left: 0, centerX: 0.5, right: 1 }[alignment as string];
      const y = { top: 0, centerY: 0.5, bottom: 1 }[alignment as string];
      moveOffsets(
        slot as UICanvasSlot,
        (slot as UICanvasSlot).offsets,
        x === undefined ? 0 : Math.round(area.x + (area.width - rect.width) * x - rect.x),
        y === undefined ? 0 : Math.round(area.y + (area.height - rect.height) * y - rect.y)
      );
    }
  });
}
