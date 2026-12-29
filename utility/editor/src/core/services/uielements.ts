import type { GenericConstructor, Nullable } from '@zephyr3d/base';
import type { PropertyAccessor, PropertyValue, SerializableClass, UIInsets, UISlot } from '@zephyr3d/scene';
import {
  ScriptAttachment,
  UIBinding,
  UICanvasSlot,
  UIDocument,
  UIElement,
  UIInstance,
  UIPanel,
  UISlider,
  UIStack,
  UITextInput,
  UITheme,
  UIToggle,
  getEngine,
  getUIBindableProperties,
  getUISlotProperties,
  parseUIColor,
  parseUIMargin,
  registerScriptElements
} from '@zephyr3d/scene';

/**
 * An element as it is given to and by tools: like in a file, but with properties by any spelling of
 * their names, colors as '#rrggbb', and so on. Only properties that differ from the default are listed.
 */
export type UIElementSpec = {
  /** Name of a built-in class, with or without the leading UI, or the path of a script */
  class?: string;
  name?: string;
  properties?: Record<string, unknown>;
  /** What properties follow the data, by their names in scripts: a source such as 'Gold: {gold}' */
  bindings?: Record<string, UIBindingSpec>;
  /** How the container places it */
  slot?: Record<string, unknown>;
  children?: UIElementSpec[];
};

/** @see UIBinding */
export type UIBindingSpec = string | { source: string; twoWay?: boolean };

export type UIPropertyInfo = {
  name: string;
  type: string;
  description?: string;
  default?: unknown;
  values?: unknown[];
  min?: number;
  max?: number;
  /** Can be returned to its default by setting it to null */
  resettable?: boolean;
};

export type UIClassInfo = {
  name: string;
  /** Holds other elements */
  container: boolean;
  /** Path of the script that defines it */
  script?: string;
  properties: UIPropertyInfo[];
  /** Properties the container has for each element in it */
  slot?: UIPropertyInfo[];
};

/** Built-in classes there can be instances of, in the order the editor lists them */
export const UI_CLASS_NAMES = [
  'UICanvas',
  'UISafeArea',
  'UINodeLayer',
  'UIOverlay',
  'UIHBox',
  'UIVBox',
  'UIGrid',
  'UIScrollView',
  'UIBox',
  'UIButton',
  'UIToggle',
  'UISlider',
  'UITextInput',
  'UIText',
  'UIImage',
  'UIProgressBar',
  'UITouchControls',
  'UIVirtualStick',
  'UIInstance'
];

/** Points of a canvas an element can be attached to by name, as [min x, min y, max x, max y] */
export const UI_ANCHORS: Record<string, readonly [number, number, number, number]> = {
  top_left: [0, 0, 0, 0],
  top: [0.5, 0, 0.5, 0],
  top_right: [1, 0, 1, 0],
  left: [0, 0.5, 0, 0.5],
  center: [0.5, 0.5, 0.5, 0.5],
  right: [1, 0.5, 1, 0.5],
  bottom_left: [0, 1, 0, 1],
  bottom: [0.5, 1, 0.5, 1],
  bottom_right: [1, 1, 1, 1],
  stretch_top: [0, 0, 1, 0],
  stretch_middle: [0, 0.5, 1, 0.5],
  stretch_bottom: [0, 1, 1, 1],
  stretch_left: [0, 0, 0, 1],
  stretch_center: [0.5, 0, 0.5, 1],
  stretch_right: [1, 0, 1, 1],
  fill: [0, 0, 1, 1]
};

/** The edges of a screen that a notch or rounded corners take, in pixels */
export type UIScreenInsets = Readonly<UIInsets>;

export const NO_INSETS: UIScreenInsets = { left: 0, top: 0, right: 0, bottom: 0 };

/** Lays a document out as on a screen of some size, by default the one it is designed for */
export function showOnScreen(
  document: UIDocument,
  width = document.designWidth,
  height = document.designHeight,
  insets = NO_INSETS
) {
  document.setTargetSize(width, height);
  document.setSafeInsets(insets);
  document.updateLayout();
}

const normalize = (name: string) => name.replace(/[_\s-]/g, '').toLowerCase();
/** Tells tools and files the same name of a property: camel case */
export const toPropertyKey = (name: string) => name[0].toLowerCase() + name.slice(1);

function manager() {
  return getEngine().resourceManager;
}

/** The serializable class of an element */
export function getElementClass(element: UIElement): SerializableClass {
  const cls = manager().getClassByConstructor(element.constructor as GenericConstructor);
  if (!cls) {
    throw new Error(`The class of '${element.name || element.constructor.name}' is not known`);
  }
  return cls;
}

/** Whether elements can be put into one. What an instance shows is in another file, and not changed here. */
export function isContainer(element: Nullable<UIElement>): element is UIPanel {
  return element instanceof UIPanel && !element.isolated;
}

/**
 * The elements in a container, none for another element or an instance. What it shows for a list is not among
 * them, it is made from the data.
 */
export function getChildElements(element: UIElement): readonly UIElement[] {
  return isContainer(element) ? element.children.filter((child) => !isListEntry(child)) : [];
}

/** Whether an element was made for an item of a list, see {@link UIPanel.items} */
export function isListEntry(element: UIElement) {
  return element instanceof UIInstance && !!element.parent?.entries.includes(element);
}

/** Name to show for the class of an element: Button, or that of the script */
export function getElementClassLabel(element: UIElement) {
  return getClassLabel(getElementClass(element).name);
}

export function getClassLabel(name: string) {
  return name.startsWith('/')
    ? name.slice(name.lastIndexOf('/') + 1).replace(/\.\w+$/, '')
    : name.replace(/^UI/, '');
}

/**
 * Finds a class by its name.
 *
 * @throws If there is no such class
 */
export async function findElementClass(name: string): Promise<GenericConstructor<UIElement>> {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error(`Give a class: ${UI_CLASS_NAMES.join(', ')}, or the path of a script`);
  }
  name = name.trim();
  if (name.startsWith('/')) {
    const module = name.replace(/\.(?:ts|js)$/i, '');
    const data = { ClassName: module };
    await registerScriptElements(data, getEngine());
    return manager()
      .getClasses()
      .find((cls) => cls.name === data.ClassName)!.ctor as GenericConstructor<UIElement>;
  }
  const wanted = normalize(name).replace(/^ui/, '');
  const known = UI_CLASS_NAMES.find((known) => normalize(known).slice(2) === wanted);
  if (!known) {
    throw new Error(
      `There is no element class '${name}'; use ${UI_CLASS_NAMES.join(', ')}, or the path of a script`
    );
  }
  return manager()
    .getClasses()
    .find((cls) => cls.name === known)!.ctor as GenericConstructor<UIElement>;
}

/**
 * Elements the scripts of the project define: those whose default export derives from an element class.
 * Only scripts whose source looks like it are loaded.
 */
export async function findScriptElements(): Promise<{ path: string; err: string | null }[]> {
  const { VFS } = getEngine();
  const result: { path: string; err: string | null }[] = [];
  if (!(await VFS.exists('/assets'))) {
    return result;
  }
  const files = await VFS.readDirectory('/assets', { recursive: true, pattern: /\.ts$/i });
  for (const file of files) {
    if (file.type !== 'file' || /\.d\.ts$|\/(?:node_modules|@builtins|\.[^/]*)\//.test(file.path)) {
      continue;
    }
    const source = (await VFS.readFile(file.path, { encoding: 'utf8' })) as string;
    const base =
      /export\s+default\s+(?:abstract\s+)?class\s+\w*(?:<[^{]*>)?\s*extends\s+(\w+)/.exec(source)?.[1] ??
      findExportedBase(source);
    if (!base || base === 'RuntimeScript') {
      continue;
    }
    const path = file.path.replace(/\.ts$/i, '');
    try {
      const info = await getEngine().loadRuntimeScriptClass(path);
      const ctor = info?.cls as unknown as GenericConstructor | undefined;
      if (ctor?.prototype instanceof UIElement) {
        result.push({ path, err: null });
      } else if (!info && /^UI[A-Z]/.test(base)) {
        result.push({ path, err: 'The script can not be loaded, see the log' });
      }
    } catch (err) {
      result.push({ path, err: String(err) });
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

/** Base of a class that is exported apart from its declaration */
function findExportedBase(source: string) {
  const name = /export\s+default\s+(\w+)\s*;?/.exec(source)?.[1];
  return name ? new RegExp(`class\\s+${name}\\b[^{]*extends\\s+(\\w+)`).exec(source)?.[1] : undefined;
}

// Properties

function readValue(prop: PropertyAccessor<any>, target: object): unknown {
  const value: Required<PropertyValue> = { num: [0, 0, 0, 0], str: [''], bool: [false], object: [] };
  prop.get.call(target, value);
  switch (prop.type) {
    case 'bool':
      return value.bool[0];
    case 'string':
      return value.str[0];
    case 'object': {
      const data = value.object[0] as Nullable<{ data?: unknown }>;
      return data && Array.isArray(data.data) ? data.data : (value.str[0] ?? '');
    }
    case 'rgba':
      return toColorText(value.num);
    case 'int':
    case 'float':
      return round(value.num[0]);
    default:
      return value.num.slice(0, getSize(prop.type)).map(round);
  }
}

const round = (value: number) => Math.round(value * 1000) / 1000;

function getSize(type: string) {
  return Number(/[234]$/.exec(type)?.[0] ?? (type === 'rgb' ? 3 : type === 'rgba' ? 4 : 1));
}

function toColorText(color: ArrayLike<number>): string | number[] {
  const parts = Array.from(color).slice(0, 4);
  if (parts.some((part) => part < 0 || part > 1)) {
    // Brighter than white
    return parts.map(round);
  }
  const hex = parts.map((part) =>
    Math.round(part * 255)
      .toString(16)
      .padStart(2, '0')
  );
  return `#${hex.slice(0, 3).join('')}${hex[3] === 'ff' ? '' : hex[3]}`;
}

/** Turns what a tool gave into a value of a property, null to return it to its default */
function parseValue(prop: PropertyAccessor<any>, raw: unknown): Nullable<Required<PropertyValue>> {
  const value: Required<PropertyValue> = { num: [0, 0, 0, 0], str: [''], bool: [false], object: [] };
  const key = toPropertyKey(prop.name);
  const fail = (expected: string): never => {
    throw new Error(`${key} takes ${expected}, not ${JSON.stringify(raw)}`);
  };
  if (raw === null || raw === undefined) {
    return null;
  }
  const isNumbers = Array.isArray(raw) && raw.every((item) => typeof item === 'number' && isFinite(item));
  switch (prop.type) {
    case 'bool':
      if (typeof raw !== 'boolean') {
        fail('true or false');
      }
      value.bool[0] = raw as boolean;
      break;
    case 'string': {
      // Lists of numbers, such as the shares of the columns of a grid, are written as text
      const isList = Array.isArray(raw) && raw.every((item) => Number.isFinite(item));
      const text = isList ? (raw as number[]).join(', ') : raw;
      if (typeof text !== 'string') {
        fail('a text');
      }
      const values = prop.options?.enum?.values as string[] | undefined;
      const match = values?.find((known) => normalize(known) === normalize(text as string));
      if (values && match === undefined) {
        fail(`one of ${values.join(', ')}`);
      }
      value.str[0] = match ?? (text as string);
      break;
    }
    case 'object':
      if (prop.options?.objectTypes?.length) {
        if (!Array.isArray(raw)) {
          fail('an array');
        }
        value.object[0] = raw as object;
      } else {
        if (typeof raw !== 'string') {
          fail('the path of an asset');
        }
        value.str[0] = raw as string;
      }
      break;
    case 'int':
    case 'float': {
      if (typeof raw !== 'number' || !isFinite(raw)) {
        fail('a number');
      }
      const number = raw as number;
      const { minValue, maxValue } = prop.options ?? {};
      if ((minValue !== undefined && number < minValue) || (maxValue !== undefined && number > maxValue)) {
        const from = minValue !== undefined ? ` from ${minValue}` : '';
        const to = maxValue !== undefined ? ` up to ${maxValue}` : ' up';
        fail(`a number${from}${to}`);
      }
      value.num[0] = prop.type === 'int' ? Math.round(number) : number;
      break;
    }
    case 'rgb':
    case 'rgba':
      if (typeof raw === 'string') {
        try {
          value.num = Array.from(parseUIColor(raw));
        } catch {
          fail("a color such as '#ffcc00', '#ffcc0080' or 'white'");
        }
      } else if (isNumbers && raw.length >= 3 && raw.length <= 4) {
        value.num = Array.from(parseUIColor(raw));
      } else {
        fail("a color such as '#ffcc00', or [r, g, b, a] from 0 to 1");
      }
      break;
    default: {
      const size = getSize(prop.type);
      if (typeof raw === 'number' && isFinite(raw)) {
        value.num.fill(raw);
      } else if (isNumbers && raw.length === size) {
        raw.forEach((item, i) => (value.num[i] = item));
      } else if (isNumbers && size === 4 && raw.length === 2) {
        value.num = Array.from(parseUIMargin(raw));
      } else {
        fail(`${size} numbers, or one for all of them`);
      }
    }
  }
  return value;
}

function getProperties(target: object): PropertyAccessor<any>[] {
  const cls = manager().getClassByConstructor(target.constructor as GenericConstructor);
  return manager()
    .getAllPropertiesByClass(cls)
    .filter((prop) => !['Slot', 'Children', 'Root', 'Scripts', 'Bindings'].includes(prop.name) && !!prop.set);
}

function assign(
  target: object,
  props: PropertyAccessor<any>[],
  values: Record<string, unknown>,
  what: string
) {
  // Checked before anything is set
  const parsed = Object.entries(values).map(([name, raw]) => {
    const prop = props.find((prop) => normalize(prop.name) === normalize(name));
    if (!prop) {
      const known = props.map((prop) => toPropertyKey(prop.name)).join(', ');
      throw new Error(`${what} has no property '${name}'${known ? `; it has ${known}` : ''}`);
    }
    return { prop, value: parseValue(prop, raw) };
  });
  for (const { prop, value } of parsed) {
    if (value) {
      void prop.set!.call(target, value);
    } else if (prop.unset) {
      prop.unset.call(target);
    } else {
      const { num, str, bool, object } = {
        num: [],
        str: [],
        bool: [],
        object: []
      } as Required<PropertyValue>;
      const initial = prop.getDefaultValue ? prop.getDefaultValue.call(target) : prop.default;
      const lane = Array.isArray(initial) ? initial : [initial];
      const values =
        prop.type === 'bool'
          ? { num, str, object, bool: lane as boolean[] }
          : prop.type === 'string' || prop.type === 'object'
            ? { num, bool, object, str: [(lane[0] as string) ?? ''] }
            : { str, bool, object, num: lane as number[] };
      void prop.set!.call(target, values);
    }
  }
}

/**
 * Sets properties of an element. Null returns one to its default.
 *
 * @throws If a name or a value is wrong. Nothing is changed then.
 */
export function setElementProperties(element: UIElement, values: Record<string, unknown>) {
  if (!isRecord(values)) {
    throw new Error('properties must be an object of names and values');
  }
  assign(element, getProperties(element), values, getClassLabel(getElementClass(element).name));
}

/**
 * Binds properties of an element to data. Null leaves one as it is from then on, others are not changed.
 *
 * @throws If a name or a source is wrong. Nothing is changed then.
 */
export function setElementBindings(element: UIElement, values: Record<string, Nullable<UIBindingSpec>>) {
  if (!isRecord(values)) {
    throw new Error("bindings must be an object such as { text: 'Gold: {gold}' }");
  }
  const known = getUIBindableProperties(element);
  const cls = getElementClassLabel(element);
  const changes = Object.entries(values).map(([name, value]) => {
    const property = known.find((item) => normalize(item) === normalize(name));
    if (!property) {
      throw new Error(`${cls} has no property '${name}' to bind; it has ${known.join(', ')}`);
    }
    if (value === null) {
      return { property, binding: null };
    }
    const { source, ...rest } = (isRecord(value) ? value : { source: value }) as Record<string, unknown>;
    const twoWay = Object.entries(rest).find(([key]) => normalize(key) === 'twoway')?.[1] ?? false;
    const binding = new UIBinding(property, typeof source === 'string' ? source : '', twoWay === true);
    const example = `a source such as 'Gold: {gold}', or { source: '{volume}', twoWay: true }`;
    if (typeof source !== 'string') {
      throw new Error(`The binding of ${property} takes ${example}, not ${JSON.stringify(value)}`);
    }
    if (binding.error) {
      throw new Error(`The binding of ${property} to '${source}' is wrong: ${binding.error}`);
    }
    return { property, binding };
  });
  for (const { property, binding } of changes) {
    if (binding) {
      element.bind(property, binding.source, binding.twoWay);
    } else {
      element.unbind(property);
    }
  }
}

/** Whether the player can change a property of an element, so that it makes sense to write it to the data */
export function canPlayerChange(element: UIElement, property: string) {
  return (
    getElementClass(element).name.startsWith('/') ||
    (property === 'value' &&
      (element instanceof UIToggle || element instanceof UISlider || element instanceof UITextInput))
  );
}

/** What an element is bound to, as {@link setElementBindings} takes it */
export function getElementBindings(element: UIElement): Record<string, UIBindingSpec> {
  return Object.fromEntries(
    element.bindings.map(({ property, source, twoWay }) => [property, twoWay ? { source, twoWay } : source])
  );
}

/**
 * Sets how a container places an element. For a canvas there are shorter ways to say it too: `anchor`, the
 * name of a point or a number or two, `position` and `size`.
 *
 * @throws If a name or a value is wrong
 */
export function setSlotProperties(slot: UISlot, values: Record<string, unknown>) {
  if (!isRecord(values)) {
    throw new Error('slot must be an object of names and values');
  }
  const container = slot.element?.parent;
  const what = container
    ? `The slot of an element in a ${getClassLabel(getElementClass(container).name)}`
    : 'The slot of the root element';
  if (slot instanceof UICanvasSlot) {
    values = expandCanvasSlot(slot, values);
  }
  assign(slot, getUISlotProperties(slot, manager()) as PropertyAccessor<any>[], values, what);
}

function expandCanvasSlot(slot: UICanvasSlot, values: Record<string, unknown>) {
  const { anchor, position, size, ...rest } = values as Record<string, any>;
  const result: Record<string, unknown> = {};
  if (anchor !== undefined) {
    if (typeof anchor === 'string') {
      const name = Object.keys(UI_ANCHORS).find((name) => normalize(name) === normalize(anchor));
      if (!name) {
        throw new Error(`anchor takes ${Object.keys(UI_ANCHORS).join(', ')}, or two numbers from 0 to 1`);
      }
      const [minX, minY, maxX, maxY] = UI_ANCHORS[name];
      result.anchorMin = [minX, minY];
      result.anchorMax = [maxX, maxY];
      // Attached with the same point of the element, so that it is inside of the canvas
      result.alignment = [minX === maxX ? minX : 0, minY === maxY ? minY : 0];
    } else {
      result.anchorMin = result.anchorMax = anchor;
    }
  }
  const pair = (name: string, value: unknown) => {
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      !value.every((v) => typeof v === 'number' && isFinite(v))
    ) {
      throw new Error(`${name} takes two numbers, not ${JSON.stringify(value)}`);
    }
    return value as number[];
  };
  const offsets = Array.from(slot.offsets);
  const { anchorMin: min = slot.anchorMin, anchorMax: max = slot.anchorMax } = { ...result, ...rest };
  const isStretched = [0, 1].map((axis) => getAxis(min, axis) !== getAxis(max, axis));
  if (anchor !== undefined && rest.offsets === undefined) {
    // The offsets mean something else when an element that had a size gets margins, or the other way round
    slot.element?.document?.updateLayout();
    const size = [slot.element?.actualWidth ?? 0, slot.element?.actualHeight ?? 0];
    [slot.anchorMin.x !== slot.anchorMax.x, slot.anchorMin.y !== slot.anchorMax.y].forEach((before, axis) => {
      if (before !== isStretched[axis]) {
        offsets[axis] = 0;
        offsets[axis + 2] = before ? Math.round(size[axis]) : 0;
      }
    });
    result.offsets = offsets;
  }
  if (position !== undefined || size !== undefined) {
    if (isStretched.includes(true)) {
      const names = isStretched[0]
        ? isStretched[1]
          ? 'left, top, right, bottom'
          : 'left, y, right, height'
        : 'x, top, width, bottom';
      throw new Error(
        `position and size are for an element attached to a point. This one is stretched between sides of the canvas; give offsets [${names}] instead`
      );
    }
    if (position !== undefined) {
      offsets.splice(0, 2, ...pair('position', position));
    }
    if (size !== undefined) {
      offsets.splice(2, 2, ...pair('size', size));
    }
    result.offsets = offsets;
  }
  return { ...result, ...rest };
}

/** One of the numbers of a point given in any form a vector can be set with */
function getAxis(point: any, axis: number): unknown {
  return typeof point === 'number' ? point : (point?.[axis] ?? (axis === 0 ? point?.x : point?.y));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Makes an element with everything in it.
 *
 * @param spec - What to make
 * @param created - Gets the elements that were made
 * @throws If anything in it is wrong
 */
export async function createElement(spec: UIElementSpec, created?: UIElement[]): Promise<UIElement> {
  if (!isRecord(spec)) {
    throw new Error('An element must be an object with class, name, properties, bindings, slot and children');
  }
  const { class: cls, name, properties, bindings, slot: _slot, children, ...rest } = spec;
  const unknown = Object.keys(rest);
  if (unknown.length > 0) {
    throw new Error(
      `An element takes class, name, properties, bindings, slot and children, not ${unknown.join(', ')}. Put what describes it into properties, and what the container needs into slot`
    );
  }
  const element = new (await findElementClass(cls as string))();
  created?.push(element);
  try {
    if (name !== undefined) {
      element.name = String(name);
    }
    if (properties !== undefined) {
      setElementProperties(element, properties);
    }
    if (bindings !== undefined) {
      setElementBindings(element, bindings);
    }
    if (children !== undefined) {
      if (!Array.isArray(children)) {
        throw new Error('children must be an array of elements');
      }
      for (const child of children) {
        await addElement(element, child, undefined, created);
      }
    }
  } catch (err) {
    element.dispose();
    throw new Error(prefixError(err, name || (cls as string)));
  }
  return element;
}

function prefixError(err: unknown, where: string) {
  const message = err instanceof Error ? err.message : String(err);
  return message.startsWith('[') ? `[${where} > ${message.slice(1)}` : `[${where}] ${message}`;
}

/** Makes an element in a container, see {@link createElement} */
export async function addElement(
  container: UIElement,
  spec: UIElementSpec,
  index?: number,
  created?: UIElement[]
): Promise<UIElement> {
  if (!isContainer(container)) {
    throw new Error(
      `${getClassLabel(getElementClass(container).name)} can not have children; put it into a container such as a Canvas or an Overlay`
    );
  }
  const element = await createElement(spec, created);
  try {
    container.insertChild(element, index ?? container.children.length);
    if (spec.slot !== undefined) {
      setSlotProperties(element.slot, spec.slot);
    }
  } catch (err) {
    element.dispose();
    throw new Error(prefixError(err, spec.name || (spec.class as string)));
  }
  return element;
}

function describeValues(target: object, props: PropertyAccessor<any>[]) {
  const result: Record<string, unknown> = {};
  for (const prop of props) {
    if (prop.isSet) {
      if (!prop.isSet.call(target)) {
        continue;
      }
    } else {
      const initial = prop.getDefaultValue ? prop.getDefaultValue.call(target) : (prop.default ?? '');
      const value = readRaw(prop, target);
      if (JSON.stringify(value) === JSON.stringify(initial)) {
        continue;
      }
    }
    result[toPropertyKey(prop.name)] = readValue(prop, target);
  }
  return result;
}

/** A value in the form defaults are given */
function readRaw(prop: PropertyAccessor<any>, target: object): unknown {
  const value: Required<PropertyValue> = { num: [0, 0, 0, 0], str: [''], bool: [false], object: [] };
  prop.get.call(target, value);
  switch (prop.type) {
    case 'bool':
      return value.bool[0];
    case 'string':
      return value.str[0];
    case 'object':
      return value.object[0] ? value.object[0] : (value.str[0] ?? '');
    case 'int':
    case 'float':
      return value.num[0];
    default:
      return value.num.slice(0, getSize(prop.type));
  }
}

/** The properties of an element that are not at their defaults */
export function getElementValues(element: UIElement) {
  const { name: _name, ...rest } = describeValues(element, getProperties(element));
  return rest;
}

/** The properties of a slot that are not at their defaults. Offsets are always given for a canvas. */
export function getSlotValues(slot: UISlot) {
  const props = getUISlotProperties(slot, manager()) as PropertyAccessor<any>[];
  const values = describeValues(slot, props);
  if (slot instanceof UICanvasSlot) {
    values.offsets = Array.from(slot.offsets).map(round);
  }
  return values;
}

/** Describes an element without what is in it */
export function getOwnSpec(element: UIElement): UIElementSpec {
  const properties = getElementValues(element);
  const bindings = getElementBindings(element);
  const slot = element.parent ? getSlotValues(element.slot) : {};
  return {
    class: getElementClass(element).name,
    ...(element.name ? { name: element.name } : {}),
    ...(Object.keys(properties).length > 0 ? { properties } : {}),
    ...(Object.keys(bindings).length > 0 ? { bindings } : {}),
    ...(Object.keys(slot).length > 0 ? { slot } : {})
  };
}

/** Describes an element with everything in it, so that {@link createElement} makes the same */
export function getElementSpec(element: UIElement): UIElementSpec {
  const children = getChildElements(element);
  return {
    ...getOwnSpec(element),
    ...(children.length > 0 ? { children: children.map(getElementSpec) } : {})
  };
}

/** Sets properties of the document itself, `scripts` among them */
export function setDocumentProperties(document: UIDocument, values: Record<string, unknown>) {
  if (!isRecord(values)) {
    throw new Error('document must be an object of names and values');
  }
  const { scripts, ...rest } = values;
  let attachments: Nullable<ScriptAttachment[]> = null;
  if (scripts !== undefined) {
    if (document instanceof UITheme) {
      throw new Error('A theme has no scripts');
    }
    if (!Array.isArray(scripts)) {
      throw new Error('scripts takes an array of { script, config }');
    }
    attachments = scripts.map((item) => {
      const { script, config } = (typeof item === 'string' ? { script: item } : item) as {
        script?: unknown;
        config?: Record<string, unknown>;
      };
      if (typeof script !== 'string' || !script.startsWith('/')) {
        throw new Error('scripts takes the paths of scripts, or { script, config }');
      }
      return new ScriptAttachment(script, config ?? null);
    });
  }
  assign(document, getProperties(document), rest, document instanceof UITheme ? 'A theme' : 'The document');
  if (attachments) {
    document.scripts = attachments;
  }
}

export function getDocumentValues(document: UIDocument) {
  return {
    designWidth: document.designWidth,
    designHeight: document.designHeight,
    ...describeValues(document, getProperties(document)),
    ...(document.scripts.length > 0
      ? { scripts: document.scripts.map(({ script, config }) => ({ script, ...(config ? { config } : {}) })) }
      : {})
  };
}

function describeProperty(prop: PropertyAccessor<any>, target: object): UIPropertyInfo {
  const { enum: values, minValue, maxValue, mimeTypes } = prop.options ?? {};
  let initial: unknown;
  if (prop.unset) {
    initial = readValue(prop, target);
  } else {
    initial = prop.getDefaultValue ? prop.getDefaultValue.call(target) : prop.default;
  }
  return {
    name: toPropertyKey(prop.name),
    type: prop.type === 'object' ? (mimeTypes ? 'asset' : 'array') : prop.type,
    ...(prop.description ? { description: prop.description } : {}),
    ...(initial !== undefined && initial !== null && initial !== '' ? { default: initial } : {}),
    ...(values ? { values: values.values } : {}),
    ...(minValue !== undefined ? { min: minValue } : {}),
    ...(maxValue !== undefined ? { max: maxValue } : {}),
    ...(prop.unset ? { resettable: true } : {})
  };
}

/** Describes a class with all its properties */
export async function describeElementClass(name: string): Promise<UIClassInfo> {
  const ctor = await findElementClass(name);
  const element = new ctor();
  const cls = getElementClass(element);
  const info: UIClassInfo = {
    name: cls.name,
    container: isContainer(element),
    ...(cls.name.startsWith('/') ? { script: cls.name } : {}),
    properties: getProperties(element).map((prop) => describeProperty(prop, element))
  };
  if (isContainer(element)) {
    const slot = new element.slotClass();
    const props = getUISlotProperties(slot, manager()) as PropertyAccessor<any>[];
    if (props.length > 0) {
      info.slot = props.map((prop) => describeProperty(prop, slot));
    }
  }
  element.dispose();
  return info;
}

export function describeTheme(): UIPropertyInfo[] {
  const theme = new UITheme();
  const properties = getProperties(theme).map((prop) => describeProperty(prop, theme));
  theme.dispose();
  return properties;
}

export function describeDocument(): UIPropertyInfo[] {
  const document = new UIDocument();
  const properties = getProperties(document).map((prop) => describeProperty(prop, document));
  document.dispose();
  return [
    ...properties,
    {
      name: 'scripts',
      type: 'array',
      description:
        'Scripts attached to the document when it is opened, as { script, config }. The host they get in onAttached is the document.'
    }
  ];
}

// Places in the tree

/** Where an element is: the indices of its parents and itself from the root, `/` for the root */
export function getElementPath(element: UIElement): string {
  const indices: number[] = [];
  for (let e = element; e.parent; e = e.parent) {
    indices.unshift(e.parent.children.indexOf(e));
  }
  return `/${indices.join('/')}`;
}

export function findElementByPath(document: UIDocument, path: string): Nullable<UIElement> {
  let element: Nullable<UIElement> = document.root;
  for (const index of path.split('/').filter((part) => part !== '')) {
    element = element ? (getChildElements(element)[Number(index)] ?? null) : null;
  }
  return element;
}

/** All elements of a document, the ones containing others before those */
export function listElements(document: UIDocument): UIElement[] {
  const result: UIElement[] = [];
  const visit = (element: UIElement) => {
    result.push(element);
    getChildElements(element).forEach(visit);
  };
  visit(document.root);
  return result;
}

/** The elements of a document that show other user interfaces */
export function listInstances(document: UIDocument): UIInstance[] {
  return listElements(document).filter((element) => element instanceof UIInstance);
}

/**
 * Finds the element a tool means by its name or by its path.
 *
 * @throws If there is none, or if several have that name
 */
export function requireElement(document: UIDocument, ref: unknown): UIElement {
  if (typeof ref !== 'string' || !ref) {
    throw new Error("Give an element by its name, or by its path from ui_get_tree such as '/0/2'");
  }
  if (/^\/[\d/]*$/.test(ref)) {
    const element = findElementByPath(document, ref);
    if (!element) {
      throw new Error(`There is no element at ${ref}`);
    }
    return element;
  }
  const found = listElements(document).filter((element) => element.name === ref);
  if (found.length !== 1) {
    throw new Error(
      found.length === 0
        ? `There is no element named '${ref}'`
        : `${found.length} elements are named '${ref}'; give the path of one: ${found.map(getElementPath).join(', ')}`
    );
  }
  return found[0];
}

/** A name like the given one that no element has yet */
export function getFreeName(document: UIDocument, name: string, taken?: Set<string>) {
  const names = taken ?? new Set(listElements(document).map((element) => element.name));
  if (!names.has(name)) {
    return name;
  }
  const base = name.replace(/_?\d+$/, '');
  for (let i = 2; ; i++) {
    if (!names.has(`${base}_${i}`)) {
      return `${base}_${i}`;
    }
  }
}

/** Whether the elements in a container follow one another, so that their order is their place */
export function isStack(element: Nullable<UIElement>): element is UIStack {
  return element instanceof UIStack;
}
