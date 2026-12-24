import { getEngine } from '@zephyr3d/scene';
import type { PropertyAccessor, PropertyValue } from '@zephyr3d/scene';
import { Command } from '../core/command';

/**
 * How to reach the object an edit targets from the object the updates were given for: the
 * property to read and the element of its value to take, step by step. Empty for that object
 * itself; null for an object the same updates create, which the edit holds on to instead.
 */
type Locator = { name: string; index: number }[] | null;

type Edit = { target: object; locator: Locator; prop: PropertyAccessor; value: Required<PropertyValue> };

/** Property updates validated against their target, ready to apply; see {@link planPropertyUpdates} */
export type PlannedPropertyUpdates = { edits: Edit[]; names: string[] };

// A second update in the batch can address an object created by an earlier one.
function plannedValue(edits: Edit[], target: object, prop: PropertyAccessor) {
  for (let i = edits.length - 1; i >= 0; i--) {
    if (edits[i].target === target && edits[i].prop.name === prop.name) {
      return { value: edits[i].value, planned: true };
    }
  }
  const current = createPropertyValueBuffer();
  prop.get.call(target, current);
  return { value: current, planned: false };
}

/** The locator of an object a property holds, given the locator of the object holding it */
function childLocator(at: Locator, prop: PropertyAccessor, index: number, planned: boolean): Locator {
  return at && !planned ? [...at, { name: prop.name, index }] : null;
}

function planProperty(
  edits: Edit[],
  target: object,
  at: Locator,
  prop: PropertyAccessor,
  raw: unknown,
  path: string
): string | null {
  const array = getEmbeddedArrayClasses(prop);
  if (array && isEmbeddedArrayElementUpdate(raw)) {
    return updateEmbeddedArrayElements(edits, prop, target, at, raw, path);
  }
  if (!prop.set || (array && prop.readonly)) {
    return 'Property "' + path + '" is read-only';
  }
  if (array) {
    return setEmbeddedArrayProperty(edits, prop, target, at, raw, path);
  }
  if (prop.type === 'object_array') {
    return 'Property "' + path + '" is an unsupported object array';
  }
  if (getEmbeddedObjectClasses(prop)) {
    return setEmbeddedObjectProperty(edits, prop, target, at, raw, path);
  }
  const parsed = parseEditablePropertyValue(prop, raw);
  if (parsed.err) {
    return path + ': ' + parsed.err;
  }
  edits.push({ prop, target, locator: at, value: parsed.value });
  return null;
}

/** Validate every update, field and element against the target before anything is set */
export function planPropertyUpdates(
  target: object,
  owner: 'node' | 'scene' | 'material',
  updates: { property_name: string; value: unknown }[]
): { planned: PlannedPropertyUpdates | null; err: string | null } {
  const edits: Edit[] = [];
  const names: string[] = [];
  const props = getObjectEditableProperties(target);
  for (const update of updates) {
    const name = typeof update?.property_name === 'string' ? update.property_name.trim() : '';
    const prop = props.find((p) => p.name === name);
    if (!prop) {
      return {
        planned: null,
        err: 'Unknown ' + owner + ' property "' + name + '". Check ' + owner + '_get_property_list.'
      };
    }
    const err = planProperty(edits, target, [], prop, update.value, name);
    if (err) {
      return { planned: null, err };
    }
    names.push(name);
  }
  return { planned: { edits, names }, err: null };
}

/** Validate every field and element before running any setter. Restore in reverse order on failure. */
export async function applyPropertyUpdates(
  target: object,
  owner: 'node' | 'scene' | 'material',
  updates: { property_name: string; value: unknown }[],
  save?: () => Promise<void>
): Promise<string | null> {
  const { planned, err } = planPropertyUpdates(target, owner, updates);
  if (!planned) {
    return err;
  }
  try {
    await setEdits(planned.edits, () => target, null, save);
    return null;
  } catch (e) {
    return String(e);
  }
}

/**
 * Property updates as an undoable command. The object they were planned for is looked up with
 * resolve each time the command runs, and the objects inside it by their locators, so undo and
 * redo still apply after that object was deleted and brought back by undo, as a new object.
 */
export class PropertyUpdatesCommand extends Command<void> {
  private readonly _resolve: () => object;
  private readonly _edits: Edit[];
  private _previous: Required<PropertyValue>[] | null;
  constructor(resolve: () => object, planned: PlannedPropertyUpdates, desc: string) {
    super(desc);
    this._resolve = resolve;
    this._edits = planned.edits;
    this._previous = null;
  }
  async execute() {
    const previous: Required<PropertyValue>[] = [];
    await setEdits(this._edits, this._resolve, this._previous ? null : previous);
    this._previous ??= previous;
  }
  async undo() {
    const root = this._resolve();
    for (let i = this._edits.length - 1; i >= 0; i--) {
      const edit = this._edits[i];
      await edit.prop.set!.call(locateEditTarget(root, edit), clonePropertyValue(this._previous![i]));
    }
  }
}

/** Where an edit applies now, starting from the object the updates were planned for */
function locateEditTarget(root: object, edit: Edit): object {
  if (!edit.locator) {
    return edit.target;
  }
  let obj = root;
  for (const step of edit.locator) {
    const prop = getObjectEditableProperties(obj).find((p) => p.name === step.name);
    if (!prop) {
      throw new Error(`Property "${step.name}" no longer exists`);
    }
    const value = createPropertyValueBuffer();
    prop.get.call(obj, value);
    const next = value.object[step.index] as object | null | undefined;
    if (!next) {
      throw new Error(`Property "${step.name}" no longer holds the object that was edited`);
    }
    obj = next;
  }
  return obj;
}

function clonePropertyValue(value: Required<PropertyValue>): Required<PropertyValue> {
  return {
    num: value.num.slice(),
    str: value.str.slice(),
    bool: value.bool.slice(),
    object: value.object.slice()
  };
}

/**
 * Sets the planned values in order, reading the value each edit replaces into previous when given,
 * then runs after. On failure the edits already made are set back, newest first, and the error is
 * rethrown.
 */
async function setEdits(
  edits: Edit[],
  resolve: () => object,
  previous: Required<PropertyValue>[] | null,
  after?: () => Promise<void>
) {
  const root = resolve();
  const undo: { target: object; prop: PropertyAccessor; value: Required<PropertyValue> }[] = [];
  try {
    for (const edit of edits) {
      const target = locateEditTarget(root, edit);
      const current = createPropertyValueBuffer();
      edit.prop.get.call(target, current);
      // A getter can expose its own arrays, which the setter may then mutate.
      const snapshot = clonePropertyValue(current);
      undo.push({ prop: edit.prop, target, value: snapshot });
      previous?.push(clonePropertyValue(snapshot));
      await edit.prop.set!.call(target, clonePropertyValue(edit.value));
    }
    await after?.();
  } catch (err) {
    const failed: string[] = [];
    for (const edit of undo.reverse()) {
      try {
        await edit.prop.set!.call(edit.target, edit.value);
      } catch {
        failed.push(edit.prop.name);
      }
    }
    if (failed.length) {
      throw new Error(String(err) + '. Could not restore: ' + failed.join(', '));
    }
    throw err;
  }
}

/**
 * Classes an object property embeds (a wave generator, an interaction field...), or null when the
 * property is not an embedded object: asset references are object properties too, set by path.
 */
export function getEmbeddedObjectClasses(prop: any) {
  return prop?.type === 'object' ? resolveObjectTypes(prop) : null;
}

/**
 * Classes the elements of an object_array property embed (the waves of a Gerstner generator...),
 * or null when they are not registered classes the bridge can build.
 */
export function getEmbeddedArrayClasses(prop: any) {
  return prop?.type === 'object_array' ? resolveObjectTypes(prop) : null;
}

/** Registered classes of a property's objectTypes, or null for none */
function resolveObjectTypes(prop: any) {
  const ctors = prop?.options?.objectTypes;
  if (!Array.isArray(ctors) || ctors.length === 0) {
    return null;
  }
  const classes = ctors
    .map((ctor: any) => (ctor ? getEngine().resourceManager.getClassByConstructor(ctor) : null))
    .filter((cls: any) => !!cls);
  return classes.length > 0 ? classes : null;
}

export function createPropertyValueBuffer(): Required<PropertyValue> {
  return {
    num: [0, 0, 0, 0],
    str: ['', '', '', ''],
    bool: [false, false, false, false],
    object: []
  };
}

export function getObjectEditableProperties(target: object | null | undefined) {
  if (!target) {
    return [];
  }
  const cls = getEngine().resourceManager.getClassByObject(target);
  return cls ? getEngine().resourceManager.getAllPropertiesByClass(cls) : [];
}

function parseEditablePropertyValue(prop: any, rawValue: unknown) {
  const value = createPropertyValueBuffer();
  if (typeof rawValue === 'boolean') {
    if (prop.type !== 'bool') {
      return {
        value: null,
        err: `Property "${prop.name}" expects ${prop.type}; boolean value is not accepted`
      };
    }
    value.bool[0] = rawValue;
    return { value, err: null };
  }
  if (typeof rawValue === 'string') {
    if (prop.type !== 'string' && prop.type !== 'object') {
      return {
        value: null,
        err: `Property "${prop.name}" expects ${prop.type}; string value is not accepted`
      };
    }
    value.str[0] = rawValue;
    return { value, err: null };
  }
  if (typeof rawValue === 'number') {
    if (prop.type !== 'float' && prop.type !== 'int') {
      return {
        value: null,
        err: `Property "${prop.name}" expects ${prop.type}; number value is not accepted`
      };
    }
    value.num[0] = rawValue;
    return { value, err: null };
  }
  if (Array.isArray(rawValue)) {
    let count = 0;
    if (prop.type === 'vec2' || prop.type === 'int2') {
      count = 2;
    } else if (prop.type === 'vec3' || prop.type === 'int3' || prop.type === 'rgb') {
      count = 3;
    } else if (prop.type === 'vec4' || prop.type === 'int4' || prop.type === 'rgba') {
      count = 4;
    } else {
      return {
        value: null,
        err: `Property "${prop.name}" has unsupported type ${prop.type}; cannot set from an array`
      };
    }
    if (rawValue.length !== count || rawValue.some((item) => typeof item !== 'number')) {
      return {
        value: null,
        err: `Property "${prop.name}" expects ${prop.type}; provide an array of exactly ${count} numbers`
      };
    }
    for (let i = 0; i < count; i++) {
      value.num[i] = rawValue[i];
    }
    return { value, err: null };
  }
  return {
    value: null,
    err: `Invalid value for property "${prop.name}"; expected value compatible with type ${prop.type}`
  };
}

/**
 * Stages changes to an embedded object property from null (remove it) or { class?, properties? }: class creates
 * a new object of that type, the same way the property grid does, and properties sets fields on it
 * (or on the current object), recursing into nested embedded objects. Returns an error or null.
 */
function setEmbeddedObjectProperty(
  edits: Edit[],
  prop: any,
  target: object,
  at: Locator,
  rawValue: unknown,
  path: string
): string | null {
  const classes = getEmbeddedObjectClasses(prop)!;
  const names = classes.map((cls: any) => cls.name).join(', ');
  if (rawValue === null) {
    if (prop.isNullable && !prop.isNullable.call(target, 0)) {
      return `Property "${path}" cannot be null`;
    }
    edits.push({ prop, target, locator: at, value: { ...createPropertyValueBuffer(), object: [null] } });
    return null;
  }
  if (typeof rawValue !== 'object' || Array.isArray(rawValue)) {
    return `Property "${path}" embeds an object (${names}): pass null, or { class?, properties? }`;
  }
  const { class: className, properties } = rawValue as { class?: unknown; properties?: unknown };
  if (className !== undefined && typeof className !== 'string') {
    return `Property "${path}": class must be one of ${names}`;
  }
  const current = plannedValue(edits, target, prop);
  let obj = (current.value.object[0] as object | null | undefined) ?? null;
  let objAt = childLocator(at, prop, 0, current.planned);
  const currentClass = obj ? getEngine().resourceManager.getClassByObject(obj) : null;
  if (!obj && className === undefined && classes.length > 1) {
    return `Property "${path}" is empty: give class, one of ${names}`;
  }
  const wanted = className ?? currentClass?.name ?? classes[0].name;
  if (!obj || currentClass?.name !== wanted) {
    const cls = classes.find((item: any) => item.name === wanted);
    if (!cls) {
      return `Property "${path}": unknown class "${wanted}", expected one of ${names}`;
    }
    obj = prop.create ? prop.create.call(target, cls.ctor, 0) : new cls.ctor();
    objAt = null;
    edits.push({ prop, target, locator: at, value: { ...createPropertyValueBuffer(), object: [obj] } });
  }
  if (properties === undefined) {
    return null;
  }
  const err = setEmbeddedObjectFields(edits, obj!, objAt, properties, path, String(wanted));
  if (err) {
    return err;
  }
  // An object created in this batch is assigned after its fields are set, as loading a scene
  // does: a setter can keep a copy of it (a shadow region does), which later edits would miss
  const assign = edits.findIndex(
    (edit) => edit.target === target && edit.prop === prop && edit.value.object[0] === obj
  );
  if (assign >= 0) {
    edits.push(edits.splice(assign, 1)[0]);
  }
  return null;
}

/**
 * Stages changes to fields of an embedded object from { name: value }, recursing into nested embedded objects
 * and object arrays. Returns an error or null.
 */
function setEmbeddedObjectFields(
  edits: Edit[],
  obj: object,
  at: Locator,
  properties: unknown,
  path: string,
  className: string
): string | null {
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    return `Property "${path}": properties must be an object of { name: value }`;
  }
  const nestedProps = getObjectEditableProperties(obj);
  for (const [name, value] of Object.entries(properties as Record<string, unknown>)) {
    const nested = nestedProps.find((item) => item.name === name);
    if (!nested) {
      return `Property "${path}" (${className}) has no property "${name}"; it has ${nestedProps
        .map((item) => item.name)
        .join(', ')}`;
    }
    const err = planProperty(edits, obj, at, nested, value, path + '.' + name);
    if (err) {
      return err;
    }
  }
  return null;
}

/**
 * Stages replacement of an object array property (the waves of a Gerstner generator...) from an array of
 * { class?, properties? }: each entry creates an object of its class, the first of the element
 * types when omitted, with the given fields, and the property is set to all of them at once, the
 * way loading a scene does. Returns an error or null.
 */
function setEmbeddedArrayProperty(
  edits: Edit[],
  prop: any,
  target: object,
  at: Locator,
  rawValue: unknown,
  path: string
): string | null {
  const classes = getEmbeddedArrayClasses(prop)!;
  const names = classes.map((cls: any) => cls.name).join(', ');
  if (!Array.isArray(rawValue)) {
    return `Property "${path}" is an array of objects (${names}): pass an array of { class?, properties? }, which replaces the whole array`;
  }
  const objects: object[] = [];
  for (let i = 0; i < rawValue.length; i++) {
    const item = rawValue[i];
    const itemPath = `${path}[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return `Property "${itemPath}": pass { class?, properties? }`;
    }
    const { class: className, properties } = item as { class?: unknown; properties?: unknown };
    if (className !== undefined && typeof className !== 'string') {
      return `Property "${itemPath}": class must be one of ${names}`;
    }
    const cls = className === undefined ? classes[0] : classes.find((c: any) => c.name === className);
    if (!cls) {
      return `Property "${itemPath}": unknown class "${className}", expected one of ${names}`;
    }
    const obj = prop.create ? prop.create.call(target, cls.ctor, i) : new cls.ctor();
    if (properties !== undefined) {
      const err = setEmbeddedObjectFields(edits, obj, null, properties, itemPath, cls.name);
      if (err) {
        return err;
      }
    }
    objects.push(obj);
  }
  edits.push({ prop, target, locator: at, value: { ...createPropertyValueBuffer(), object: objects } });
  return null;
}

/**
 * Whether an object array property value asks to update the elements in place, { index?,
 * properties }, rather than to replace the array with an array of { class?, properties? }
 */
function isEmbeddedArrayElementUpdate(rawValue: unknown) {
  return !!rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue);
}

/**
 * Stages changes to fields of the elements an object array property holds, in place, from { index?, properties
 * }: index picks an element or a list of them, all of them when omitted. The elements stay the
 * same objects, as when editing them one by one in the property grid, so this also works where the
 * array itself is read-only (the joint dynamics of a character, whose modifiers belong to its
 * skeleton). Returns an error or null.
 */
function updateEmbeddedArrayElements(
  edits: Edit[],
  prop: any,
  target: object,
  at: Locator,
  rawValue: unknown,
  path: string
): string | null {
  const { index, properties } = rawValue as { index?: unknown; properties?: unknown };
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    return `Property "${path}": give properties, the fields to set on the elements`;
  }
  const current = plannedValue(edits, target, prop);
  const elements = (current.value.object ?? []) as (object | null)[];
  let indices: number[];
  if (index === undefined) {
    indices = elements.map((_, i) => i);
  } else if (typeof index === 'number') {
    indices = [index];
  } else if (Array.isArray(index) && index.every((i) => typeof i === 'number')) {
    indices = index as number[];
  } else {
    return `Property "${path}": index must be an element index or an array of them`;
  }
  for (const i of indices) {
    if (!Number.isInteger(i) || i < 0 || i >= elements.length) {
      return `Property "${path}": no element ${i}, the array has ${elements.length}`;
    }
  }
  for (const i of indices) {
    const obj = elements[i];
    if (!obj) {
      return `Property "${path}[${i}]" is empty`;
    }
    const cls = getEngine().resourceManager.getClassByObject(obj);
    const err = setEmbeddedObjectFields(
      edits,
      obj,
      childLocator(at, prop, i, current.planned),
      properties,
      `${path}[${i}]`,
      cls?.name ?? 'object'
    );
    if (err) {
      return err;
    }
  }
  return null;
}
