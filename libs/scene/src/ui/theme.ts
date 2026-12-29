import type { GenericConstructor, Nullable } from '@zephyr3d/base';
import { getEngine } from '../app/api';
import { UIDocument } from './document';
import type { UIElement } from './element';
import { UIPanel } from './element';
import { UIScrollView } from './scroll_view';
import { UIBox } from './widgets';

/** Extension of the files that hold a theme. @public */
export const UI_THEME_EXTENSION = '.ztheme';

/** Whether a file is a theme, by its path. @public */
export function isUIThemePath(path: string) {
  return path.toLowerCase().endsWith(UI_THEME_EXTENSION);
}

/**
 * Where an element gets the style properties that are not set on it: the first of the samples that has one.
 * The first `named` ones have the {@link UIElement.styleName} of the element.
 *
 * @public
 */
export type UIThemeStyles = { readonly samples: readonly UIElement[]; readonly named: number };

/**
 * How the elements of an interface look where they do not say it themselves, kept in a `.ztheme` file. Used
 * with {@link UIDocument.theme} and {@link UIManager.theme}.
 *
 * It holds sample elements in containers that only place them. The style properties that are set on a sample
 * are those of all elements of its class, or, if the sample has a {@link UIElement.styleName}, of those with
 * the same one, which come first. Everything else about the samples, such as their size and what is in a
 * button, is only there to see how the theme looks. Classes made by a project also get what the theme has
 * for the class of the engine they derive from.
 *
 * @public
 */
export class UITheme extends UIDocument {
  /** By the name of their class and the name of the style */
  private _samples: Nullable<Map<string, Map<string, UIElement>>> = null;
  private _refreshing = false;
  /** @param designMode - See {@link UIDocument.designMode}. False to try out how the samples react. */
  constructor(root?: Nullable<UIElement>, designMode = true) {
    super(root, designMode);
  }
  /** The elements whose style properties are those of the theme */
  get samples(): readonly UIElement[] {
    const result: UIElement[] = [];
    const visit = (panel: UIPanel) => {
      for (const child of panel.children) {
        if (hasLook(child)) {
          result.push(child);
        } else {
          visit(child as UIPanel);
        }
      }
    };
    if (this.root instanceof UIPanel) {
      visit(this.root);
    }
    return result;
  }
  /** Names of the styles the theme has for an element, which {@link UIElement.styleName} can be set to */
  getStyleNames(element: UIElement): string[] {
    const names = getClassNames(element).flatMap((name) => [...(this.getSamples().get(name)?.keys() ?? [])]);
    return [...new Set(names)].filter((name) => !!name);
  }
  /** Finds where an element gets the style properties that are not set on it */
  getStyles(element: UIElement): UIThemeStyles {
    const samples = this.getSamples();
    const classes = getClassNames(element);
    const { styleName } = element;
    const find = (style: string) =>
      classes.map((name) => samples.get(name)?.get(style)).filter((sample) => !!sample);
    const named = styleName ? find(styleName) : [];
    return { samples: [...named, ...find('')], named: named.length };
  }
  /**
   * A theme is shown as it is, without that of the project
   * @internal
   */
  override _getThemeStyles(element: UIElement): Nullable<UIThemeStyles> {
    return this.getStyles(element);
  }
  /** @internal */
  override _layoutChanged() {
    super._layoutChanged();
    // While it is edited, any sample may have changed, and others look different for it
    this._samples = null;
    if (!this._refreshing) {
      this._refreshing = true;
      this._themeChanged();
      this._refreshing = false;
    }
  }
  private getSamples() {
    if (!this._samples) {
      this._samples = new Map();
      for (const sample of this.samples) {
        const [name] = getClassNames(sample);
        const styles = this._samples.get(name) ?? new Map<string, UIElement>();
        if (!styles.has(sample.styleName)) {
          styles.set(sample.styleName, sample);
        }
        this._samples.set(name, styles);
      }
    }
    return this._samples;
  }
}

/** Whether an element is more than a place for others */
function hasLook(element: UIElement) {
  return (
    !(element instanceof UIPanel) ||
    element.isolated ||
    element instanceof UIBox ||
    element instanceof UIScrollView
  );
}

/** The class of an element and, for one made by a project, those it derives from up to one of the engine */
function getClassNames(element: UIElement): string[] {
  const { resourceManager } = getEngine();
  const result: string[] = [];
  let ctor = element.constructor as Nullable<GenericConstructor>;
  while (ctor?.prototype) {
    const name = resourceManager.getClassByConstructor(ctor)?.name;
    if (name) {
      result.push(name);
      if (!name.startsWith('/')) {
        break;
      }
    }
    ctor = Object.getPrototypeOf(ctor) as Nullable<GenericConstructor>;
  }
  return result;
}
