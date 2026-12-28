/**
 * User interfaces in the play tools: what the open documents show, and where to click an element
 */
import type { UIDocument, UIElement } from '@zephyr3d/scene';
import { UIButton, UIPanel, UIProgressBar, UIText, getDevice, getEngine } from '@zephyr3d/scene';

const MAX_ELEMENTS = 200;

function forEachElement(element: UIElement, visit: (element: UIElement) => void) {
  visit(element);
  if (element instanceof UIPanel) {
    element.children.forEach((child) => forEachElement(child, visit));
  }
}

function getPath(element: UIElement): string {
  const { parent } = element;
  return parent ? `${parent.parent ? getPath(parent) : ''}/${parent.children.indexOf(element)}` : '/';
}

function isShown(element: UIElement): boolean {
  return element.visible && (!element.parent || isShown(element.parent));
}

/** Where an element is on the canvas, in the CSS pixels pointer events take */
function getCanvasBounds(document: UIDocument, element: UIElement) {
  const ratio = document.scale / getDevice().getScaleX();
  const { x, y, width, height } = element.documentBounds;
  return { x: x * ratio, y: y * ratio, width: width * ratio, height: height * ratio };
}

/** Text of an element, or of what is in it */
function getText(element: UIElement) {
  const parts: string[] = [];
  forEachElement(element, (e) => {
    if (e instanceof UIText && e.text && isShown(e)) {
      parts.push(e.text);
    }
  });
  return parts.join(' ');
}

function describeElement(document: UIDocument, element: UIElement) {
  const { x, y, width, height } = getCanvasBounds(document, element);
  const cls = getEngine().resourceManager.getClassByObject(element);
  const text = element instanceof UIText || element instanceof UIButton ? getText(element) : '';
  return {
    name: element.name,
    path: getPath(element),
    class: cls?.name ?? element.constructor.name,
    rect: [x, y, width, height].map((value) => Math.round(value * 10) / 10),
    shown: isShown(element),
    ...(text ? { text } : {}),
    ...(element instanceof UIProgressBar ? { value: element.value } : {}),
    ...(element.interactive ? { enabled: element.enabledInTree } : {}),
    ...(document.focusedElement === element ? { focused: true } : {})
  };
}

/**
 * The open documents for play_query.
 *
 * @param filter - true for the elements that have a name or show something, or names and paths
 */
export function queryUI(filter: unknown): { ui?: unknown[]; ui_missing?: string[] } {
  if (filter !== true && !Array.isArray(filter)) {
    return {};
  }
  const { ui, resourceManager } = getEngine();
  const wanted = Array.isArray(filter) ? filter.map(String) : null;
  const missing = new Set(wanted ?? []);
  let count = 0;
  const documents = ui.documents.map((document) => {
    document.updateLayout();
    const elements: unknown[] = [];
    let truncated = false;
    forEachElement(document.root, (element) => {
      const ref = wanted?.find((ref) => ref === element.name || ref === getPath(element));
      if (wanted ? ref === undefined : !element.name && !(element instanceof UIText)) {
        return;
      }
      if (count >= MAX_ELEMENTS) {
        truncated = true;
        return;
      }
      if (ref !== undefined) {
        missing.delete(ref);
      }
      count++;
      elements.push(describeElement(document, element));
    });
    return {
      path: resourceManager.getAssetId(document) ?? '',
      modal: document.modal,
      elements,
      ...(truncated ? { truncated } : {})
    };
  });
  return { ui: documents, ...(missing.size > 0 ? { ui_missing: [...missing] } : {}) };
}

/**
 * Finds the point of the canvas to click an element at.
 *
 * @returns Why that is not possible as a text
 */
export function findUIPoint(ref: unknown): { x: number; y: number } | string {
  if (typeof ref !== 'string' || !ref) {
    return '`element` takes the name of an element of the user interface, or its path from play_query';
  }
  const found: { document: UIDocument; element: UIElement }[] = [];
  for (const document of getEngine().ui.documents) {
    document.updateLayout();
    forEachElement(document.root, (element) => {
      if (element.name === ref || getPath(element) === ref) {
        found.push({ document, element });
      }
    });
  }
  // Of several with the name, the one that can be seen on top
  const target = found.reverse().find(({ element }) => isShown(element)) ?? found[0];
  if (!target) {
    return `no open user interface has an element '${ref}'; play_query with ui: true lists them`;
  }
  const { document, element } = target;
  if (!isShown(element)) {
    return `'${ref}' is not visible`;
  }
  const { x, y, width, height } = element.documentBounds;
  const center = { x: x + width / 2, y: y + height / 2 };
  const hit = document.hitTest(center.x, center.y);
  for (let e: UIElement | null = hit; e !== element; e = e.parent) {
    if (!e) {
      // Text and images let clicks through to the button they are in
      const isInside = !!hit && isAncestor(hit, element);
      if (!isInside) {
        return hit
          ? `'${ref}' is covered by '${hit.name || getPath(hit)}'`
          : `'${ref}' can not be clicked: it is not interactive or out of its container`;
      }
      break;
    }
  }
  const pixels = { x: center.x * document.scale, y: center.y * document.scale };
  const { documents } = getEngine().ui;
  for (const above of documents.slice(documents.indexOf(document) + 1)) {
    if (above.modal || above.hitTest(pixels.x / above.scale, pixels.y / above.scale)) {
      const path = getEngine().resourceManager.getAssetId(above) || 'another user interface';
      return `'${ref}' is behind ${path}`;
    }
  }
  const ratio = getDevice().getScaleX();
  return { x: pixels.x / ratio, y: pixels.y / ratio };
}

function isAncestor(element: UIElement, of: UIElement) {
  for (let e: UIElement | null = of; e; e = e.parent) {
    if (e === element) {
      return true;
    }
  }
  return false;
}
