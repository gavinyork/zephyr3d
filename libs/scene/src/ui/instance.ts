import type { GenericConstructor, Nullable } from '@zephyr3d/base';
import { getEngine } from '../app/api';
import type { ScriptAttachment } from '../scene/script_attachment';
import type { UIDocument } from './document';
import type { UIElement } from './element';
import { UIPanel, checkElement } from './element';
import type { UISize } from './types';

/**
 * Shows another interface as a part of this one, so that something used many times, such as the slot of an
 * inventory, is made only once.
 *
 * The names in it are its own: {@link UIDocument.get} does not find what is in an instance, but
 * {@link UIInstance.get} does. The scripts of the other interface are attached to each instance, which is the
 * host they get. It looks as the {@link UIDocument.theme} of the document it is in says, its own theme and
 * font are not used.
 *
 * @example
 * ```ts
 * for (const item of items) {
 *   const slot = await UIInstance.create('/assets/ui/item_slot.zui');
 *   slot.get('count', UIText).text = `${item.count}`;
 *   hud.get('inventory', UIGrid).addChild(slot);
 * }
 * ```
 *
 * @public
 */
export class UIInstance extends UIPanel {
  private _source = '';
  private _fitContent = false;
  private _content: Nullable<UIElement> = null;
  private readonly _designSize: UISize = { width: 0, height: 0 };
  private _scripts: ScriptAttachment[] = [];
  private _loading: Nullable<Promise<void>> = null;
  /** The source that was loaded last, or that could not be */
  private _loaded = '';
  /** The file that was loaded for it, which depends on the language */
  private _loadedPath = '';
  private _error = '';
  /**
   * Makes an instance with everything in it.
   *
   * @param source - A `.zui` file
   * @throws If the file can not be read or is not a user interface
   */
  static async create(source: string): Promise<UIInstance> {
    const instance = new UIInstance();
    instance.source = source;
    await instance.load();
    if (instance.error) {
      instance.dispose();
      throw new Error(instance.error);
    }
    return instance;
  }
  /** The interface to show, a `.zui` file. It is loaded once the element is part of a document. */
  get source() {
    return this._source;
  }
  set source(value: string) {
    value ??= '';
    if (value !== this._source) {
      this._source = value;
      if (this.document || this._loading || this._content) {
        void this.load();
      }
    }
  }
  /**
   * Whether the element is as large as what is in it needs. Otherwise it asks for the size of the screen the
   * interface was made for, see {@link UIDocument.designWidth}.
   */
  get fitContent() {
    return this._fitContent;
  }
  set fitContent(value: boolean) {
    this._fitContent = !!value;
    this.invalidateLayout();
  }
  /**
   * What the elements in it are bound to, see {@link UIElement.bindings}. When null, that of the interface it
   * is in, up to the {@link UIDocument.data}. It can itself be bound, such as to `{player.weapon}`.
   */
  get data(): any {
    return this._ownData ?? null;
  }
  set data(value: any) {
    this._ownData = value ?? null;
  }
  /** The root element of what is shown, null until it is loaded */
  get content() {
    return this._content;
  }
  /** Size of the screen the interface was made for, 0 until it is loaded */
  get designSize(): Readonly<UISize> {
    return this._designSize;
  }
  /** Scripts of the interface, which are attached to this element while its document is open */
  get scripts(): readonly ScriptAttachment[] {
    return this._scripts;
  }
  /** Why the interface can not be shown, empty if it can */
  get error() {
    return this._error;
  }
  get isolated() {
    return true;
  }
  /** Finds the first element with a name in the interface that is shown */
  find(name: string): Nullable<UIElement> {
    return this._content?.name === name ? this._content : super.find(name);
  }
  /**
   * Gets an element of the interface that is shown by name.
   *
   * @param name - Name of the element
   * @param type - The class it should have
   * @throws If there is no such element, or if it is of another class
   */
  get<T extends UIElement = UIElement>(name: string, type?: GenericConstructor<T>): T {
    return checkElement(this.find(name), name, type);
  }
  /** Loads the interface if it is not there yet. What went wrong is in {@link UIInstance.error}. */
  load(): Promise<void> {
    const isLoaded = this._loaded === this._source && this._loadedPath === this.getPath(this._source);
    return isLoaded ? (this._loading ?? Promise.resolve()) : this.startLoading();
  }
  measure(availableWidth: number, availableHeight: number): UISize {
    if (!this._content) {
      return { width: 0, height: 0 };
    }
    if (this._fitContent) {
      const { width, height } = this.measureChild(this._content, availableWidth, availableHeight);
      return { width, height };
    }
    return { ...this._designSize };
  }
  arrange(width: number, height: number): void {
    if (this._content) {
      this.measureChild(this._content, width, height);
      this.arrangeChild(this._content, 0, 0, width, height);
    }
  }
  /**
   * Shows an element that was made by a script instead of a file
   * @internal
   */
  _showElement(element: UIElement) {
    this._fitContent = true;
    this.setContent(element, null);
  }
  /** @internal */
  override _setDocument(document: Nullable<UIDocument>) {
    super._setDocument(document);
    if (document) {
      void this.load();
      if (this._loading) {
        document._waitFor(this._loading);
      } else {
        this.attachScripts();
      }
    }
  }
  /** @internal */
  override _localeChanged() {
    super._localeChanged();
    void this.load();
  }
  /** @internal */
  override _reloadAsset(path: string) {
    const used = !!this._source && resolve(this.getPath(this._source)) === path;
    if (used) {
      void this.startLoading();
    }
    return used;
  }
  /** The file to show in the language of the document */
  private getPath(source: string) {
    const locale = this.document?.currentLocale ?? getEngine().locale?.current;
    return locale?.asset(source) ?? source;
  }
  private startLoading() {
    const source = (this._loaded = this._source);
    const path = (this._loadedPath = this.getPath(source));
    const loading: Promise<void> = this.loadContent(path, () => this._loading === loading)
      .catch((err) => {
        if (this._loading === loading) {
          this._error = `Can not show '${source}': ${err instanceof Error ? err.message : err}`;
          console.error(`UI: ${this._error}`);
          this.setContent(null, null);
        }
      })
      .finally(() => {
        if (this._loading === loading) {
          this._loading = null;
        }
      });
    this._loading = loading;
    this.document?._waitFor(loading);
    return loading;
  }
  private async loadContent(path: string, isWanted: () => boolean) {
    // Not before what is waited for is known
    await Promise.resolve();
    this.checkSource(path);
    const { resourceManager } = getEngine();
    const loaded = path ? await resourceManager.fetchUIContent(path) : null;
    if (this.disposed || !isWanted()) {
      loaded?.root.dispose();
      return;
    }
    this._error = '';
    this.setContent(loaded?.root ?? null, loaded?.document ?? null);
    if (this._content) {
      await Promise.all(getUIInstances(this._content).map((instance) => instance.load()));
    }
    if (isWanted()) {
      this.attachScripts();
    }
  }
  private setContent(content: Nullable<UIElement>, settings: Nullable<UIDocument>) {
    if (this._content) {
      // They hold on to elements that are gone
      getEngine().scriptingSystem?.synchronizeDeclarativeScripts(this, new Set());
      this._content.dispose();
    }
    this._content = content;
    this._scripts = settings?.scripts ?? [];
    this._designSize.width = settings?.designWidth ?? 0;
    this._designSize.height = settings?.designHeight ?? 0;
    if (content) {
      this.insertChild(content, 0);
    }
  }
  /** @throws If the interface is shown in itself, which would go on for ever */
  private checkSource(source: string) {
    const { document } = this;
    const path = resolve(source);
    const file = document && getEngine().resourceManager.getAssetId(document);
    let isLoop = !!file && resolve(file) === path;
    for (let element = this.parent; element && !isLoop; element = element.parent) {
      isLoop = element instanceof UIInstance && resolve(element._source) === path;
    }
    if (source && isLoop) {
      throw new Error('it would be shown in itself');
    }
  }
  private attachScripts() {
    const { document } = this;
    if (this._content && this._scripts.length > 0 && document?._uiManager && !document.designMode) {
      document._waitFor(document._uiManager._attachScripts(this));
    }
  }
}

function resolve(path: string) {
  const { VFS } = getEngine();
  return VFS.resolvePath(VFS.normalizePath(path));
}

/**
 * The instances in an element, those in others before these
 * @internal
 */
export function getUIInstances(element: UIElement): UIInstance[] {
  const inner = element instanceof UIPanel ? element.children.flatMap(getUIInstances) : [];
  return element instanceof UIInstance ? [...inner, element] : inner;
}
