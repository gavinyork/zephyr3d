import type { Nullable } from '@zephyr3d/base';
import type { Locale, LocaleMessage } from '../text/locale';
import type { MessageArguments } from '../text/message_format';
import type { UIDataPath, UIDataScope } from './data_scope';
import {
  MISSING,
  copyData,
  describeMissing,
  getUIDataScope,
  isSameData,
  parsePath,
  readPath
} from './data_scope';
import type { UIElement } from './element';

const NOTHING: readonly unknown[] = [];

/**
 * Finds out what an element shows for a text in the language files, which may have values in it
 * @internal
 */
export class UIKeyedText {
  /** Its key in the language files */
  readonly key: string;
  private _locale: Nullable<Locale> = null;
  private _message: Nullable<LocaleMessage> = null;
  private _paths: UIDataPath[] = [];
  /** The values that are shown, null when nothing is shown yet */
  private _shown: Nullable<readonly unknown[]> = null;
  private _isWaiting = false;
  constructor(key: string) {
    this.key = key;
  }
  /** Whether it can not be shown before a script gives any data */
  get isWaiting() {
    return this._isWaiting;
  }
  /**
   * Looks for something new.
   *
   * @param args - Values a script gives, which are used before those of the data
   * @param isEdited - Whether to show the names of the values, for there are no data
   * @returns The text, or null if it is still the same
   */
  update(
    element: UIElement,
    args: Nullable<MessageArguments>,
    locale: Locale,
    isEdited: boolean
  ): Nullable<string> {
    if (locale !== this._locale) {
      this._locale = locale;
      this._message = locale.getMessage(this.key);
      this._paths = (this._message?.names ?? []).map(parsePath);
      this._shown = null;
    }
    const message = this._message;
    const paths = this._paths;
    const old = this._shown;
    if (old && paths.length === 0) {
      return null;
    }
    const missing: string[] = [];
    let values: Nullable<unknown[]> = null;
    try {
      values = isEdited ? paths.map(({ name }) => `{${name}}`) : getValues(element, paths, args, missing);
    } catch (err) {
      missing.push(err instanceof Error ? err.message : String(err));
      values = paths.map(() => undefined);
    }
    this._isWaiting = !values;
    const shown = values ?? NOTHING;
    if (old && old.length === shown.length && shown.every((value, i) => isSameData(value, old[i]))) {
      return null;
    }
    this._shown = shown.map(copyData);
    missing.forEach((text) => element.document?._report(element, `the text '${this.key}'`, text));
    if (!message) {
      return this.key;
    }
    return values ? message.format((name) => values![paths.findIndex((path) => path.name === name)]) : '';
  }
}

/** @returns Null if there are no data yet */
function getValues(
  element: UIElement,
  paths: readonly UIDataPath[],
  args: Nullable<MessageArguments>,
  missing: string[]
): Nullable<unknown[]> {
  const own: UIDataScope = { data: args, hasData: true, index: -1, root: null };
  let scope: Nullable<UIDataScope> = null;
  const values: unknown[] = [];
  for (const path of paths) {
    let value: unknown = MISSING;
    if (typeof args === 'function') {
      value = args(path.name);
    } else if (args) {
      value = path.name in args ? args[path.name] : readPath(own, path.keys);
    }
    if (value === MISSING) {
      scope ??= getUIDataScope(element);
      if (!scope.hasData && !args) {
        return null;
      }
      value = scope.hasData ? readPath(scope, path.keys) : MISSING;
      if (value === MISSING) {
        const { data } = scope.hasData ? scope : own;
        // An empty place in a list has nothing, and that is all right
        if (data !== null && data !== undefined) {
          missing.push(describeMissing(path, scope.hasData ? scope : own));
        }
        value = undefined;
      }
    }
    values.push(value);
  }
  return values;
}
