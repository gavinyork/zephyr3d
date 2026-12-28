import type { GenericConstructor } from '@zephyr3d/base';
import type { Engine } from '../app/engine';
import type { RuntimeScriptPropertyInfo } from '../app/runtimescript';
import { getRuntimeScriptProperties } from '../app/runtimescript';
import { JSONArray } from '../utility/serialization/json';
import type { ResourceManager } from '../utility/serialization/manager';
import type { PropertyAccessor, SerializableClass } from '../utility/serialization/types';
import { UIElement } from './element';

/**
 * Loads the element classes from scripts that the data of a document uses.
 *
 * Elements made by a project are the default export of a script and are saved with the path of that
 * script as their class name. Their own properties are the fields declared with {@link scriptProp}.
 *
 * @param data - Data of a document, or of a part of one
 * @throws If a script does not export an element class
 *
 * @public
 */
export async function registerScriptElements(data: unknown, engine: Engine): Promise<void> {
  const modules = new Set<string>();
  collectModules(data, modules);
  await Promise.all(
    [...modules].map(async (module) => {
      const info = await engine.loadRuntimeScriptClass(module);
      const ctor = info?.cls as unknown as GenericConstructor | undefined;
      if (!(ctor?.prototype instanceof UIElement)) {
        throw new Error(`'${module}' does not export a class derived from UIElement as default`);
      }
      registerScriptElement(engine.resourceManager, module, ctor as GenericConstructor<UIElement>);
    })
  );
}

/** Makes an element class from a script known under the path of the script */
function registerScriptElement(
  manager: ResourceManager,
  module: string,
  ctor: GenericConstructor<UIElement>
) {
  const known = manager.getClasses().find((cls) => cls.name === module);
  if (known?.ctor === ctor) {
    return;
  }
  if (known) {
    manager.unregisterClass(known.ctor);
  }
  let parent = Object.getPrototypeOf(ctor) as GenericConstructor;
  while (!manager.getClassByConstructor(parent)) {
    parent = Object.getPrototypeOf(parent);
  }
  const cls: SerializableClass = {
    ctor,
    parent,
    name: module,
    getProps: () =>
      getRuntimeScriptProperties(ctor)
        .filter(({ type }) => type !== 'node')
        .map(createAccessor)
  };
  manager.registerClass(cls);
}

function collectModules(node: unknown, out: Set<string>) {
  if (Array.isArray(node)) {
    node.forEach((item) => collectModules(item, out));
  } else if (node && typeof node === 'object') {
    const { ClassName } = node as { ClassName?: unknown };
    if (typeof ClassName === 'string' && ClassName.startsWith('/')) {
      out.add(ClassName);
    }
    Object.values(node).forEach((value) => collectModules(value, out));
  }
}

function createAccessor(prop: RuntimeScriptPropertyInfo): PropertyAccessor {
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
        this[name] = value.str[0];
      }
      // Fields do not tell what depends on them
      this.invalidateLayout();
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
