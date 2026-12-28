import type { GenericConstructor } from '@zephyr3d/base';
import type { Engine } from '../app/engine';
import type { RuntimeScriptPropertyInfo } from '../app/runtimescript';
import { getRuntimeScriptProperties } from '../app/runtimescript';
import { JSONArray } from '../utility/serialization/json';
import type { ResourceManager } from '../utility/serialization/manager';
import type { PropertyAccessor, SerializableClass } from '../utility/serialization/types';
import { UIElement } from './element';
import type { UISlot } from './slot';

/**
 * Loads the element classes from scripts that the data of a document uses.
 *
 * Elements made by a project are the default export of a script and are saved with the path of that
 * script as their class name. Their own properties are the fields declared with {@link scriptProp}.
 *
 * @param data - Data of a document, or of a part of one. Class names that are the old path of a script
 * that was moved are changed to its current one.
 * @throws If a script does not export an element class
 *
 * @public
 */
export async function registerScriptElements(data: unknown, engine: Engine): Promise<void> {
  const modules: Map<string, { ClassName: string }[]> = new Map();
  collectModules(data, modules);
  await Promise.all(
    [...modules].map(async ([module, nodes]) => {
      const info = await engine.loadRuntimeScriptClass(module);
      const ctor = info?.cls as unknown as GenericConstructor | undefined;
      if (!(ctor?.prototype instanceof UIElement)) {
        throw new Error(`'${module}' does not export a class derived from UIElement as default`);
      }
      const name = getCurrentModule(module, engine);
      registerScriptElement(engine.resourceManager, name, ctor as GenericConstructor<UIElement>);
      nodes.forEach((node) => (node.ClassName = name));
    })
  );
}

/**
 * Describes the properties a container has for a child: those of the classes that come with the engine,
 * and the fields declared with {@link scriptProp} for those made by a project.
 *
 * @param slot - The slot of an element, see {@link UIElement.slot}
 *
 * @public
 */
export function getUISlotProperties(slot: UISlot, manager: ResourceManager): PropertyAccessor[] {
  const cls = manager.getClassByConstructor(slot.constructor as GenericConstructor);
  return cls
    ? manager.getAllPropertiesByClass(cls)
    : getScriptAccessors(slot.constructor as GenericConstructor, (target) => (target as UISlot).invalidate());
}

/** Where a script that may have been moved is now. Its path may leave out the extension. */
function getCurrentModule(module: string, engine: Engine) {
  for (const extension of ['.ts', '.js', '.mjs']) {
    const path = engine.VFS.resolvePath(module + extension);
    if (path !== module + extension) {
      return path.slice(0, -extension.length);
    }
  }
  return module;
}

/** Makes an element class from a script known under the path of the script */
function registerScriptElement(
  manager: ResourceManager,
  module: string,
  ctor: GenericConstructor<UIElement>
) {
  if (manager.getClassByConstructor(ctor)?.name === module) {
    return;
  }
  // The script was moved, and the class still has the name of before
  manager.unregisterClass(ctor);
  const replaced = manager.getClasses().find((cls) => cls.name === module);
  if (replaced) {
    manager.unregisterClass(replaced.ctor);
  }
  let parent = Object.getPrototypeOf(ctor) as GenericConstructor;
  while (!manager.getClassByConstructor(parent)) {
    parent = Object.getPrototypeOf(parent);
  }
  const cls: SerializableClass = {
    ctor,
    parent,
    name: module,
    getProps: () => getScriptAccessors(ctor, (target) => (target as UIElement).invalidateLayout())
  };
  manager.registerClass(cls);
}

/** @param changed - Called after a property was set, for fields do not tell what depends on them */
function getScriptAccessors(ctor: GenericConstructor, changed: (target: object) => void) {
  return getRuntimeScriptProperties(ctor)
    .filter(({ type }) => type !== 'node')
    .map((prop) => createAccessor(prop, changed));
}

function collectModules(node: unknown, out: Map<string, { ClassName: string }[]>) {
  if (Array.isArray(node)) {
    node.forEach((item) => collectModules(item, out));
  } else if (node && typeof node === 'object') {
    const { ClassName } = node as { ClassName?: unknown };
    if (typeof ClassName === 'string' && ClassName.startsWith('/')) {
      out.set(ClassName, [...(out.get(ClassName) ?? []), node as { ClassName: string }]);
    }
    Object.values(node).forEach((value) => collectModules(value, out));
  }
}

function createAccessor(
  prop: RuntimeScriptPropertyInfo,
  changed: (target: object) => void
): PropertyAccessor {
  const { name } = prop;
  const { type, lane } = getStorage(prop.type);
  const accessor: PropertyAccessor<any, 'DUMMY'> = {
    name,
    type,
    description: prop.description,
    default: type === 'object' ? null : prop.default,
    options: {
      label: prop.label,
      group: prop.group,
      minValue: prop.minValue,
      maxValue: prop.maxValue,
      speed: prop.speed,
      enum: prop.enum,
      mimeTypes: prop.mimeTypes,
      objectTypes: prop.type === 'object_array' ? [JSONArray] : undefined
    },
    isHidden: () => !!prop.hidden,
    isNullable: () => type === 'object',
    get(value) {
      const current = this[name] ?? prop.default;
      if (prop.type === 'object_array') {
        value.object[0] = Array.isArray(current) && current.length > 0 ? new JSONArray(null, current) : null;
      } else if (lane === 'num') {
        value.num =
          typeof current === 'number' ? [current] : Array.from((current as number[]) ?? [0, 0, 0, 0]);
      } else if (lane === 'bool') {
        value.bool[0] = !!current;
      } else {
        value.str[0] = String(current ?? '');
      }
    },
    set(value) {
      if (prop.type === 'object_array') {
        const data = value.object[0];
        this[name] = data instanceof JSONArray ? data.data : Array.isArray(data) ? data : [];
      } else if (lane === 'num') {
        const size = Number(/\d$/.exec(type)?.[0] ?? (type === 'rgb' ? 3 : type === 'rgba' ? 4 : 1));
        this[name] = size === 1 ? value.num[0] : value.num.slice(0, size);
      } else if (lane === 'bool') {
        this[name] = value.bool[0];
      } else {
        // None when an asset was taken away
        this[name] = value?.str[0] ?? '';
      }
      changed(this);
    }
  };
  return accessor as PropertyAccessor<any>;
}

function getStorage(type: RuntimeScriptPropertyInfo['type']): { type: string; lane: 'num' | 'bool' | 'str' } {
  switch (type) {
    case 'asset':
    case 'object_array':
      return { type: 'object', lane: 'str' };
    case 'string':
      return { type, lane: 'str' };
    case 'bool':
      return { type, lane: 'bool' };
    default:
      return { type, lane: 'num' };
  }
}
