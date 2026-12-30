/**
 * User interfaces in the play tools: what the open documents show, and where to click an element
 */
import type { UIDocument, UIElement } from '@zephyr3d/scene';
import {
  UIControl,
  UIInstance,
  UIPanel,
  UIProgressBar,
  UIScrollView,
  UISlider,
  UIText,
  UITextInput,
  UIToggle,
  UITouchControls,
  UIVirtualStick,
  getDevice,
  getEngine
} from '@zephyr3d/scene';
import { getTextKey } from '../core/services/languagetexts';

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

/** Whether an element was made for an item of a list */
function isListEntry(element: UIElement) {
  return !!element.parent?.entries.includes(element as UIInstance);
}

/** What to call an element by: its name, that of the list with the position in it, or its path */
function getRef(element: UIElement): string {
  return (
    element.name ||
    (isListEntry(element) ? `${getRef(element.parent!)}[${element.itemIndex}]` : getPath(element))
  );
}

/** The instance of another interface an element is in */
function getInstance(element: UIElement): UIInstance | null {
  for (let panel = element.parent; panel; panel = panel.parent) {
    if (panel instanceof UIInstance) {
      return panel;
    }
  }
  return null;
}

/**
 * Whether a name or path means an element. One in an instance also has the name of that before its own. What
 * shows an item of a list has the name of the list with the position of the item, such as `slots[2]`.
 */
function isMeant(ref: string, element: UIElement): boolean {
  if (ref === element.name || ref === getPath(element)) {
    return true;
  }
  if (isListEntry(element)) {
    const [, list, index] = /^(.+)\[(\d+)\]$/.exec(ref) ?? [];
    return !!list && Number(index) === element.itemIndex && isMeant(list, element.parent!);
  }
  const at = ref.length - element.name.length - 1;
  const instance = at > 0 && element.name && ref.endsWith(`/${element.name}`) ? getInstance(element) : null;
  return !!instance && isMeant(ref.slice(0, at), instance);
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
    if (e instanceof UIText && e.text && e.visibleInTree) {
      parts.push(e.text);
    }
  });
  return parts.join(' ');
}

/** What the data have for a binding, short enough to list it */
function summarize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return `list of ${value.length}`;
  }
  if (value && typeof value === 'object') {
    return value instanceof Float32Array ? Array.from(value) : 'object';
  }
  return value ?? null;
}

function describeBindings(element: UIElement) {
  return element.bindings.map(({ property, source, twoWay, values, error }) => ({
    property,
    source,
    ...(twoWay ? { two_way: true } : {}),
    values: Object.fromEntries(Object.entries(values).map(([name, value]) => [name, summarize(value)])),
    ...(error ? { error } : {})
  }));
}

function describeElement(document: UIDocument, element: UIElement) {
  const { x, y, width, height } = getCanvasBounds(document, element);
  const cls = getEngine().resourceManager.getClassByObject(element);
  const text = element instanceof UIText || element instanceof UIControl ? getText(element) : '';
  const hasValue =
    element instanceof UIProgressBar || element instanceof UIToggle || element instanceof UITextInput;
  const instance = getInstance(element);
  const textKey = getTextKey(element);
  return {
    name: element.name,
    path: getPath(element),
    ...(instance ? { instance: getRef(instance) } : {}),
    class: cls?.name ?? element.constructor.name,
    rect: [x, y, width, height].map((value) => Math.round(value * 10) / 10),
    shown: element.visibleInTree,
    ...(text ? { text } : {}),
    ...(textKey ? { text_key: textKey } : {}),
    ...(hasValue ? { value: element.value } : {}),
    ...(element instanceof UIVirtualStick ? { value: [element.value.x, element.value.y] } : {}),
    ...(element.interactive || element.draggable || element.dropTarget
      ? { enabled: element.enabledInTree }
      : {}),
    ...(element.bindings.length > 0 ? { bindings: describeBindings(element) } : {}),
    ...(document.focusedElement === element ? { focused: true } : {})
  };
}

/**
 * The open documents for play_query.
 *
 * @param filter - true for the elements that have a name or show something, or names and paths
 */
export function queryUI(filter: unknown): {
  ui?: unknown[];
  ui_language?: string;
  ui_missing?: string[];
  ui_drag?: unknown;
} {
  if (filter !== true && !Array.isArray(filter)) {
    return {};
  }
  const { ui, resourceManager, locale } = getEngine();
  const wanted = Array.isArray(filter) ? filter.map(String) : null;
  const missing = new Set(wanted ?? []);
  let count = 0;
  const documents = ui.documents.map((document) => {
    document.updateLayout();
    const elements: unknown[] = [];
    let truncated = false;
    forEachElement(document.root, (element) => {
      const refs = wanted?.filter((ref) => isMeant(ref, element));
      const isTold = !!element.name || element instanceof UIText || element.bindings.length > 0;
      if (refs ? refs.length === 0 : !isTold) {
        return;
      }
      if (count >= MAX_ELEMENTS) {
        truncated = true;
        return;
      }
      refs?.forEach((ref) => missing.delete(ref));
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
  const { drag } = ui;
  return {
    ui: documents,
    ...(locale.language ? { ui_language: locale.language } : {}),
    ...(missing.size > 0 ? { ui_missing: [...missing] } : {}),
    ...(drag
      ? {
          ui_drag: {
            source: getRef(drag.source),
            target: drag.target && getRef(drag.target),
            over_ui: drag.overUI
          }
        }
      : {})
  };
}

/** Finds an element of the open documents by its name or path. Returns why there is none as a text. */
function findTarget(ref: unknown): { document: UIDocument; element: UIElement } | string {
  if (typeof ref !== 'string' || !ref) {
    return '`element` takes the name of an element of the user interface, or its path from play_query';
  }
  const found: { document: UIDocument; element: UIElement }[] = [];
  for (const document of getEngine().ui.documents) {
    document.updateLayout();
    forEachElement(document.root, (element) => {
      if (isMeant(ref, element)) {
        found.push({ document, element });
      }
    });
  }
  // Of several with the name, the one that can be seen on top
  const target = found.reverse().find(({ element }) => element.visibleInTree) ?? found[0];
  if (!target) {
    return `no open user interface has an element '${ref}'; play_query with ui: true lists them`;
  }
  if (target.element.visibleInTree) {
    return target;
  }
  for (let e: UIElement | null = target.element; e; e = e.parent) {
    if (e instanceof UITouchControls && !e.visible && !getEngine().ui.touchControlsShown) {
      return `'${ref}' is only shown while the game is played by touch: click with finger: 1 somewhere and step a frame first, or set touch_controls to always with project_set_settings`;
    }
  }
  return `'${ref}' is not visible`;
}

/**
 * Sets a text field, a slider or a toggle as the player does, so that scripts are told.
 *
 * @param submit - Press Enter in the text field afterwards
 * @returns Why that is not possible as a text, or null
 */
export function setUIValue(ref: unknown, value: unknown, submit: boolean): string | null {
  const target = findTarget(ref);
  if (typeof target === 'string') {
    return target;
  }
  const { element } = target;
  if (!element.enabledInTree) {
    return `'${ref}' is not enabled`;
  }
  if (element instanceof UITextInput) {
    element.beginEdit();
    element.select(0, Infinity);
    element.insertText(String(value ?? ''));
    if (submit) {
      element.submit();
    } else {
      element.endEdit();
    }
  } else if (element instanceof UIToggle && typeof value === 'boolean') {
    if (element.value !== value) {
      element.toggle();
    }
  } else if (element instanceof UISlider && Number.isFinite(value)) {
    element.value = value as number;
    element.dispatchEvent('change');
    element.dispatchEvent('commit');
  } else {
    return `'${ref}' does not take ${JSON.stringify(value)}: text fields take a text, sliders a number and toggles true or false`;
  }
  return null;
}

/**
 * Finds where a finger has to go to push a virtual stick.
 *
 * @param value - How far, as [x, y] with +y up
 * @returns The points of the canvas it is put down at and moved to, or why that is not possible as a text.
 * Null if the element is no stick.
 */
export function findStickPoints(ref: unknown, value: unknown) {
  const target = findTarget(ref);
  if (typeof target === 'string') {
    return target;
  }
  const { document, element } = target;
  if (!(element instanceof UIVirtualStick)) {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 2 || !value.every(Number.isFinite)) {
    return `'${ref}' is a stick, which takes [x, y] from -1 to 1 with y up; [0, 0] lets go of it`;
  }
  if (!element.enabledInTree) {
    return `'${ref}' is not enabled`;
  }
  const { x, y } = element.center;
  const radius = element.baseSize / 2;
  const ratio = document.scale / getDevice().getScaleX();
  const toCanvas = (x: number, y: number) => {
    const point = { x, y };
    element.documentTransform.transformPoint(x, y, point);
    return { x: point.x * ratio, y: point.y * ratio };
  };
  return {
    stick: element.stick,
    from: toCanvas(x, y),
    to: toCanvas(x + value[0] * radius, y - value[1] * radius)
  };
}

/**
 * Finds the point of the canvas to click an element at. One in a scroll view is scrolled to.
 *
 * @param forDrop - Whether something may be dropped there, so that elements that only take that will do
 * @returns Why that is not possible as a text
 */
export function findUIPoint(ref: unknown, forDrop = false): { x: number; y: number } | string {
  const target = findTarget(ref);
  if (typeof target === 'string') {
    return target;
  }
  const { document, element } = target;
  for (let panel = element.parent; panel; panel = panel.parent) {
    if (panel instanceof UIScrollView) {
      panel.reveal(element);
      // At once, for the click comes before the next frame
      panel.scrollTo(panel.scrollOffset);
      document.updateLayout();
    }
  }
  const { x, y, width, height } = element.documentBounds;
  const center = { x: x + width / 2, y: y + height / 2 };
  const hit = document.hitTest(center.x, center.y, forDrop);
  for (let e: UIElement | null = hit; e !== element; e = e.parent) {
    if (!e) {
      // Text and images let clicks through to the button they are in
      const isInside = !!hit && isAncestor(hit, element);
      if (!isInside) {
        return hit
          ? `'${ref}' is covered by '${getRef(hit)}'`
          : `'${ref}' can not be clicked: it is not interactive or out of its container`;
      }
      break;
    }
  }
  const pixels = { x: center.x * document.scale, y: center.y * document.scale };
  const { documents } = getEngine().ui;
  for (const above of documents.slice(documents.indexOf(document) + 1)) {
    if (above.modal || above.hitTest(pixels.x / above.scale, pixels.y / above.scale, forDrop)) {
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
