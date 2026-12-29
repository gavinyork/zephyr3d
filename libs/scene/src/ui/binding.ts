import type { Nullable } from '@zephyr3d/base';
import { getEngine } from '../app/api';
import { MessageFormat } from '../text/message_format';
import type { UIElement, UIPanel } from './element';

/** What a {@link UIBinding} is made of. @public */
export type UIBindingInit = Readonly<{ property: string; source: string; twoWay?: boolean }>;

/** Reads as nothing, because there is no such name in the data */
const MISSING = Symbol('missing');
const NO_PROPERTY = 'there is no such property';
/** What is shown of these before there is any data would be taken for real */
const TEXTS = ['text', 'placeholder', 'value'];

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

/** A name in the source, and the parts between its dots */
type Path = { name: string; keys: string[] };

/**
 * Keeps a property of an element the same as something in the {@link UIDocument.data} of its document.
 *
 * The source names it between braces: `{hp}`, `{player.name}`, or `{!alive}` for the opposite. Alone it is
 * given to the property as it is. With anything around it, it is a text, see {@link MessageFormat}:
 * `Gold: {gold}`. Nothing can be calculated there; give the data a getter for that.
 *
 * The data are ordinary objects. They are read before each frame, and the property is set when something
 * changed. In an entry of a list, see {@link UIPanel.items}, the names are those of the item, and there are
 * `{$item}` for the item itself, `{$index}`, and `{$root.gold}` for the data of the document.
 *
 * @public
 */
export class UIBinding {
  private _property: string;
  private _source: string;
  private _twoWay: boolean;
  /** @internal */
  _element: Nullable<UIElement> = null;
  private _format: Nullable<MessageFormat> = null;
  private _paths: Path[] = [];
  /** Whether the property gets a value as it is, and not a text with values in it */
  private _isSingle = false;
  /** Whether it gets the opposite of that value */
  private _isNegated = false;
  private _error: Nullable<string> = null;
  /** What was read last, one for each of the paths */
  private _last: unknown[] = [];
  /** The property before anything was put into it, and whether it was set on the element */
  private _initial: Nullable<{ value: unknown; isStyleSet: boolean }> = null;
  /** Whether the property shows what is in the data, or that there are none */
  private _shown: Nullable<'data' | 'nothing'> = null;
  /**
   * @param property - See {@link UIBinding.property}
   * @param source - See {@link UIBinding.source}
   * @param twoWay - See {@link UIBinding.twoWay}
   */
  constructor(property = '', source = '', twoWay = false) {
    this._property = property;
    this._source = source;
    this._twoWay = twoWay;
  }
  /** The element, null while it is not one of its {@link UIElement.bindings} */
  get element() {
    return this._element;
  }
  /** Name of the property of the element as in scripts, such as `text`, `value` or `visible` */
  get property() {
    return this._property;
  }
  set property(value: string) {
    this._property = value ?? '';
    this._initial = null;
    this._shown = null;
    this.reset();
  }
  /** Where the value comes from, such as `{hp}` or `Gold: {gold}` */
  get source() {
    return this._source;
  }
  set source(value: string) {
    this._source = value ?? '';
    this.reset();
  }
  /**
   * Whether what the player changes is written to the data: the `value` of a slider, a toggle or a text field.
   * That is done before those who listen to `change` are called.
   */
  get twoWay() {
    return this._twoWay;
  }
  set twoWay(value: boolean) {
    this._twoWay = !!value;
    this.reset();
    this._element?._bindingsChanged();
  }
  /** What is wrong with it, such as a name the data do not have. Empty if nothing is. */
  get error(): string {
    const format = this.parse();
    const element = this._element;
    if (!format || !element) {
      return this._error ?? '';
    }
    if (!(this._property in element)) {
      return NO_PROPERTY;
    }
    try {
      const scope = getUIDataScope(element);
      const missing = this._paths.find(({ keys }) => readPath(scope, keys) === MISSING);
      return scope.hasData && hasNames(scope.data) && missing ? describeMissing(missing, scope) : '';
    } catch (err) {
      return getMessage(err);
    }
  }
  /** What the data have at the moment for the names in the source, undefined for what is not there */
  get values(): Record<string, unknown> {
    const values: Record<string, unknown> = {};
    if (this.parse() && this._element) {
      const scope = getUIDataScope(this._element);
      for (const { name, keys } of this._paths) {
        try {
          const value = scope.hasData ? readPath(scope, keys) : MISSING;
          values[name] = value === MISSING ? undefined : value;
        } catch {
          values[name] = undefined;
        }
      }
    }
    return values;
  }
  private reset() {
    this._format = null;
    this._error = null;
    this._last = [];
  }
  private parse(): Nullable<MessageFormat> {
    if (this._format || this._error !== null) {
      return this._format;
    }
    this._error = '';
    try {
      if (!this._property) {
        throw new Error('there is no property given');
      }
      const format = new MessageFormat(this._source);
      if (format.names.length === 0) {
        throw new Error(`'${this._source}' has no name in braces, such as {gold}`);
      }
      const { single } = format;
      this._isSingle = !!single;
      this._isNegated = !!single && single[0] === '!';
      this._paths = format.names.map((name) => ({ name, keys: name.split('.') }));
      if (this._twoWay && (!single || lastOf(this._paths[0].keys)[0] === '$')) {
        throw new Error(`nothing can be written to '${this._source}', it has to be one name in braces`);
      }
      this._last = this._paths.map(() => MISSING);
      this._format = format;
    } catch (err) {
      this._error = getMessage(err);
    }
    return this._format;
  }
  /**
   * Sets the property if there is something new
   * @internal
   */
  _update(element: UIElement, scope: UIDataScope) {
    const format = this.parse();
    if (!format) {
      this.report(element, this._error!);
      return;
    }
    if (!this._initial) {
      if (!(this._property in element)) {
        this._error = NO_PROPERTY;
        this._format = null;
        return;
      }
      this._initial = {
        value: (element as unknown as Record<string, unknown>)[this._property],
        isStyleSet: element.isStyleSet(this._property)
      };
    }
    if (!scope.hasData) {
      this.showNothing(element);
      return;
    }
    try {
      let isNew = this._shown !== 'data';
      for (let i = 0; i < this._paths.length; i++) {
        const found = readPath(scope, this._paths[i].keys);
        const value = found === MISSING ? undefined : found;
        if (!isSame(value, this._last[i])) {
          this._last[i] = copy(value);
          isNew = true;
          // An empty place in a list has nothing, and that is all right
          if (found === MISSING && hasNames(scope.data)) {
            this.report(element, describeMissing(this._paths[i], scope));
          }
        }
      }
      if (isNew) {
        this._shown = 'data';
        this.write(element, this.getValue(format));
      }
    } catch (err) {
      this.report(element, getMessage(err));
    }
  }
  /** What the property gets for the values that were read last */
  private getValue(format: MessageFormat): unknown {
    if (this._isSingle) {
      return this._isNegated ? !this._last[0] : this._last[0];
    }
    return format.format((name) => this._last[this._paths.findIndex((path) => path.name === name)]);
  }
  /**
   * Writes what the player did to the data
   * @internal
   */
  _writeBack(element: UIElement) {
    if (!this._twoWay || !this.parse()) {
      return;
    }
    const scope = getUIDataScope(element);
    const { name, keys } = this._paths[0];
    const target = keys.length > 1 ? readPath(scope, keys.slice(0, -1)) : scope.data;
    if (!scope.hasData || target === MISSING || target === null || target === undefined) {
      return;
    }
    const key = lastOf(keys);
    try {
      const data = target as Record<string, unknown>;
      let value = (element as unknown as Record<string, unknown>)[this._property];
      value = this._isNegated ? !value : value;
      if (typeof value === 'string' && typeof data[key] === 'number') {
        if (!value.trim() || Number.isNaN(Number(value))) {
          // Not finished yet
          return;
        }
        value = Number(value);
      }
      data[key] = value;
      // If the data made something else of it, that is shown
      this._last[0] = copy(value);
    } catch (err) {
      this.report(element, `can not write '${name}': ${getMessage(err)}`);
    }
  }
  /**
   * Shows what is in the data again, after the player is done
   * @internal
   */
  _refresh() {
    if (this._twoWay) {
      this._last.fill(MISSING);
    }
  }
  private showNothing(element: UIElement) {
    if (this._shown === 'nothing') {
      return;
    }
    this.restore(element);
    if (typeof this._initial!.value === 'string' && TEXTS.includes(this._property)) {
      this.set(element, '');
    }
    this._shown = 'nothing';
  }
  private restore(element: UIElement) {
    if (this._shown === 'data') {
      const { value, isStyleSet } = this._initial!;
      if (!isStyleSet && element.isStyleSet(this._property)) {
        element.resetStyle(this._property);
      } else {
        this.set(element, value);
      }
    }
  }
  /** Makes what the property takes of a value */
  private write(element: UIElement, value: unknown) {
    const { value: initial } = this._initial!;
    const isNothing = value === null || value === undefined;
    switch (typeof initial) {
      case 'string':
        if (typeof value !== 'object' || isNothing) {
          value =
            this._isSingle && !this._twoWay && typeof value === 'number'
              ? this._format!.format(() => value)
              : String(value ?? '');
        }
        break;
      case 'boolean':
        value = !!value;
        break;
      case 'number':
        if (Number.isNaN(Number(value ?? 0))) {
          throw new Error(`'${String(value)}' is not a number`);
        }
        value = Number(value ?? 0);
        break;
      default:
        if (isNothing && initial !== null && initial !== undefined) {
          this.restore(element);
          return;
        }
    }
    this.set(element, value);
  }
  private set(element: UIElement, value: unknown) {
    (element as unknown as Record<string, unknown>)[this._property] = value;
    if (Object.prototype.hasOwnProperty.call(element, this._property)) {
      // A field of a class of the project, which does not tell that it was changed
      element.invalidateLayout();
    }
  }
  private report(element: UIElement, message: string) {
    element.document?._reportBinding(element, this, message);
  }
}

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

function readPath(scope: UIDataScope, keys: readonly string[]): unknown {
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

const lastOf = (keys: readonly string[]) => keys[keys.length - 1];

/** Vectors and colors are changed in place, so that it takes a look at what is in them */
function isVector(value: unknown): value is ArrayLike<number> {
  return typeof value === 'object' && value instanceof Float32Array && value.length <= 16;
}

function isSame(value: unknown, last: unknown) {
  return (
    Object.is(value, last) ||
    (isVector(value) &&
      isVector(last) &&
      value.length === last.length &&
      Array.prototype.every.call(value, (item, i) => item === last[i]))
  );
}

function copy(value: unknown) {
  return isVector(value) ? Float32Array.from(value) : value;
}

const getMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));
const hasNames = (data: unknown) => data !== null && data !== undefined;

/** Tells which names there are too, for the one that was not found may be a slip */
function describeMissing({ name, keys }: Path, scope: UIDataScope) {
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

/** What can be bound to data without being saved */
const DATA_PROPERTIES = ['data', 'items'];
const UNBOUND_PROPERTIES = ['Name', 'Slot', 'Bindings', 'Children', 'PreviewItems'];

/**
 * Names of the properties of an element that a {@link UIBinding} can set.
 *
 * @public
 */
export function getUIBindableProperties(element: UIElement): string[] {
  const manager = getEngine().resourceManager;
  const names = manager
    .getAllPropertiesByClass(manager.getClassByObject(element))
    .filter(({ name, set }) => !!set && !UNBOUND_PROPERTIES.includes(name))
    .map(({ name }) => (name in element ? name : name[0].toLowerCase() + name.slice(1)))
    .filter((name) => name in element);
  // Shorter than the visibility, and what is needed most
  return [...new Set(['visible', ...DATA_PROPERTIES.filter((name) => name in element), ...names])];
}
