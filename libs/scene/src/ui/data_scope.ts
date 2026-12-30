import type { Nullable } from '@zephyr3d/base';
import type { UIElement, UIPanel } from './element';

/**
 * Reads as nothing, because there is no such name in the data
 * @internal
 */
export const MISSING = Symbol('missing');
/**
 * Where the bindings of an element get their values from
 * @internal
 */
export type UIDataScope = {
  data: unknown;
  /** False until there is any data. An entry of a list always has some, even if it is null. */
  hasData: boolean;
  /** Of the entry of a list the element is in, -1 for none */
  index: number;
  root: unknown;
};

/**
 * A name in the source, and the parts between its dots
 * @internal
 */
export type UIDataPath = { name: string; keys: string[] };

/**
 * Finds out which data an element shows: those of the innermost interface around it that has any
 * @internal
 */
export function getUIDataScope(element: UIElement): UIDataScope {
  const root: unknown = element.document?.data ?? null;
  const scope: UIDataScope = { data: root, hasData: root !== null, index: -1, root };
  let isFound = false;
  for (let panel: Nullable<UIPanel> = element.parent; panel; panel = panel.parent) {
    const isEntry = panel._itemIndex >= 0;
    if (!isFound && (isEntry || (panel._ownData !== null && panel._ownData !== undefined))) {
      isFound = true;
      scope.data = panel._ownData;
      scope.hasData = true;
    }
    if (isEntry) {
      scope.index = panel._itemIndex;
      break;
    }
  }
  return scope;
}

/** @internal */
export function parsePath(name: string): UIDataPath {
  return { name, keys: name.split('.') };
}

/**
 * Reads what a name stands for
 * @returns {@link MISSING} if there is no such name
 * @internal
 */
export function readPath(scope: UIDataScope, keys: readonly string[]): unknown {
  let value = scope.data;
  let i = 0;
  if (keys[0] === '$root') {
    value = scope.root;
    i = 1;
  } else if (keys[0] === '$item') {
    i = 1;
  } else if (keys[0] === '$index') {
    return scope.index < 0 ? MISSING : scope.index;
  }
  for (; i < keys.length; i++) {
    if (value === null || value === undefined) {
      return undefined;
    }
    const next = (value as Record<string, unknown>)[keys[i]];
    if (next === undefined && !(keys[i] in Object(value))) {
      return MISSING;
    }
    value = next;
  }
  return value;
}

/** Vectors and colors are changed in place, so that it takes a look at what is in them */
function isVector(value: unknown): value is ArrayLike<number> {
  return typeof value === 'object' && value instanceof Float32Array && value.length <= 16;
}

/** @internal */
export function isSameData(value: unknown, last: unknown): boolean {
  return (
    Object.is(value, last) ||
    (isVector(value) &&
      isVector(last) &&
      value.length === last.length &&
      Array.prototype.every.call(value, (item, i) => item === last[i]))
  );
}

/** @internal */
export function copyData(value: unknown): unknown {
  return isVector(value) ? Float32Array.from(value) : value;
}

/**
 * Tells which names there are too, for the one that was not found may be a slip
 * @internal
 */
export function describeMissing({ name, keys }: UIDataPath, scope: UIDataScope): string {
  if (keys[0] === '$index') {
    return `there is no '$index' outside of a list`;
  }
  // What was found last on the way
  let data = scope.data;
  for (let i = 1; i < keys.length; i++) {
    const value = readPath(scope, keys.slice(0, i));
    if (value === MISSING) {
      break;
    }
    data = value;
  }
  const names = data && typeof data === 'object' && !Array.isArray(data) ? Object.keys(data) : [];
  const shown = names.filter((name) => name[0] !== '_').slice(0, 12);
  return `the data have no '${name}'${shown.length > 0 ? `, there are ${shown.join(', ')}` : ''}`;
}
