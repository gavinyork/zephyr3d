import type { GenericConstructor, IDisposable, Immutable, Nullable, Vector3 } from '@zephyr3d/base';
import { DRef, Observable, Vector4 } from '@zephyr3d/base';
import type { FrameBuffer, Texture2D } from '@zephyr3d/device';
import { getApp, getDevice, getEngine } from '../app/api';
import type { ImageAtlas } from '../asset/image_atlas';
import { isImageAtlasPath } from '../asset/image_atlas';
import type { Camera } from '../camera/camera';
import { normalizeScriptAttachments, type ScriptAttachment } from '../scene/script_attachment';
import type { FontAsset } from '../text/font';
import { Locale } from '../text/locale';
import type { GlyphFont } from '../text/runtime/glyph_font';
import { SystemFont } from '../text/runtime/system_font';
import { getUIDataScope } from './data_scope';
import { DRAG_DISTANCE } from './controls';
import { UIDrag } from './drag';
import type { UIElement } from './element';
import { UIPanel, checkElement, getIsolatedContainer } from './element';
import type { UINavigationDirection, UINavigationEvent, UIPointerEventType, UIPointerInput } from './events';
import { UIPointerEvent } from './events';
import { UIInstance } from './instance';
import type { UIManager } from './manager';
import type { UINodeLayer } from './node_layer';
import { UIPainter } from './painter';
import { UICanvas } from './panels';
import { QuadBatch } from './quad_batch';
import { UISafeArea } from './safe_area';
import { playUISound } from './sound';
import type { UITheme, UIThemeStyles } from './theme';
import { UITouchControls } from './touch_controls';
import { UITransitions } from './transitions';
import type { UIImagePart, UIInsets, UIRect, UIScaleMode, UISize } from './types';
import { UITransform } from './types';

/** @public */
export type UIDocumentEventMap = {
  /** Escape or the B button of a gamepad was pressed. Menus usually close. */
  cancel: [];
  /** The document was closed, just before it is disposed */
  close: [];
  dispose: [];
};

/** How often lists in lists are filled before a frame, each time what was made in the last one */
const MAX_DATA_PASSES = 8;
/** Seconds an open document may have bindings and no data before that is told */
const DATA_TIMEOUT = 2;
/** For a document that is not open and has no engine around it */
const NO_LOCALE = new Locale();

type PointerState = {
  /** Whether it is only there while it is pressed, as fingers are */
  isTouch: boolean;
  /** The element the pointer is over and what it is in, from the inside out */
  hovered: UIElement[];
  /** The element the pointer was pressed on, or the one that took it over */
  captured: Nullable<UIElement>;
  /** Whether releasing it on that element is a click */
  clicks: boolean;
  /** Where the pointer was last, in pixels */
  x: number;
  y: number;
  /** The element that is dragged once the pointer moves far enough, null when there is none */
  drag: Nullable<{
    source: UIElement;
    /** Where the pointer was pressed, in pixels */
    x: number;
    y: number;
    /** Seconds since then */
    time: number;
  }>;
};

type Resource<T> = {
  value: Nullable<T>;
  /** To lay out again when the resource is there */
  waiting: Nullable<Set<UIElement>>;
  load: () => Promise<Nullable<T>>;
  /** The load that was started last */
  loading: Nullable<Promise<void>>;
};

/** How far a mouse goes before it drags an element, in CSS pixels */
const MOUSE_DRAG_DISTANCE = 5;
/** Seconds a finger rests on an element in something that scrolls until it drags it */
const LONG_PRESS_TIME = 0.5;

/**
 * A tree of elements that is shown together, such as a menu or a HUD.
 *
 * Usually loaded from a file and shown over the game with {@link UIManager.open}. It can as well be drawn
 * into a texture with {@link UIDocument.render} and get its input from {@link UIDocument.dispatchPointer}.
 *
 * @public
 */
export class UIDocument extends Observable<UIDocumentEventMap> implements IDisposable {
  private _root: UIElement;
  private _disposed = false;
  private _manager: Nullable<UIManager> = null;
  private _designWidth = 1920;
  private _designHeight = 1080;
  private _scaleMode: UIScaleMode = 'scaleToFit';
  private _scaleFactor = 1;
  private _modal = false;
  private _zOrder = 0;
  private _font = '';
  private _fontFamily = '';
  private _theme = '';
  /** The one of {@link UIManager.theme} the elements were asked to look like last */
  private _managerTheme = '';
  private _defaultFocus = '';
  private _scripts: ScriptAttachment[] = [];
  private _targetWidth = 0;
  private _targetHeight = 0;
  private _pixelRatio = 1;
  private _scale = 1;
  private _layoutDirty = true;
  private _transformDirty = true;
  private _paintDirty = true;
  private readonly _batch = new QuadBatch();
  private readonly _painter = new UIPainter(this._batch);
  private readonly _pixelTransform = new UITransform();
  private readonly _pointers: Map<number, PointerState> = new Map();
  /**
   * What is dragged while the document is not open. {@link UIManager} has it otherwise.
   * @internal
   */
  _drag: Nullable<UIDrag> = null;
  private _focused: Nullable<UIElement> = null;
  private _focusVisible = false;
  private _activated: Nullable<UIElement> = null;
  private readonly _updating: Set<UIElement> = new Set();
  private readonly _textures: Map<string, Resource<DRef<Texture2D>>> = new Map();
  private readonly _atlases: Map<string, Resource<ImageAtlas>> = new Map();
  /** Regions that were asked for and do not exist, to tell about each only once */
  private readonly _missingRegions: Set<string> = new Set();
  private readonly _fonts: Map<string, Resource<FontAsset>> = new Map();
  private readonly _themes: Map<string, Resource<UITheme>> = new Map();
  /** The sounds that were loaded or are on their way, and whether they can be played */
  private readonly _sounds: Map<string, boolean> = new Map();
  private readonly _loading: Set<Promise<void>> = new Set();
  /** @internal */
  readonly _transitions = new UITransitions();
  /** Whether it is open or updated, so that elements come and go with their effects */
  private _running = false;
  private _closing: Nullable<Promise<void>> = null;
  /** In pixels */
  private readonly _safePixels: UIInsets = { left: 0, top: 0, right: 0, bottom: 0 };
  private _safeInsets: Readonly<UIInsets> = { left: 0, top: 0, right: 0, bottom: 0 };
  private readonly _nodeLayers: Set<UINodeLayer> = new Set();
  private _locale: Nullable<Locale> = null;
  /** The one the elements were told about last */
  private _shownLocale: Nullable<Locale> = null;
  private _data: any = null;
  /** The elements that show something of the data, the ones containing others before those */
  private _dataElements: UIElement[] = [];
  private _dataElementsDirty = false;
  private _updatingData = false;
  /** Seconds the document has bindings and no data */
  private _dataTime = 0;
  /** What was told about bindings and texts, so that it is told only once */
  private readonly _reports: Set<string> = new Set();
  /**
   * Whether the document is being edited: elements are shown as they are set up. {@link UIElement.update}
   * and what is called when an element becomes part of a document are left out, for these start animations.
   */
  readonly designMode: boolean;
  /**
   * @param root - The element everything is in, an empty {@link UICanvas} when omitted
   * @param designMode - See {@link UIDocument.designMode}
   */
  constructor(root?: Nullable<UIElement>, designMode = false) {
    super();
    this.designMode = designMode;
    this._root = root ?? new UICanvas();
    attach(this._root, this);
  }
  get disposed() {
    return this._disposed;
  }
  /** The element everything is in. It covers the whole screen. The old one is disposed when set. */
  get root(): UIElement {
    return this._root;
  }
  set root(root: UIElement) {
    if (root !== this._root) {
      const old = this._root;
      attach(old, null);
      old.dispose();
      root.remove();
      this._root = root;
      attach(root, this);
      this._elementAdded(root);
      root.invalidateLayout();
    }
  }
  /** Size of the screen the document was made for */
  get designWidth() {
    return this._designWidth;
  }
  set designWidth(value: number) {
    this._designWidth = Math.max(1, value);
    this._layoutDirty = true;
  }
  /** Size of the screen the document was made for */
  get designHeight() {
    return this._designHeight;
  }
  set designHeight(value: number) {
    this._designHeight = Math.max(1, value);
    this._layoutDirty = true;
  }
  /** How the document is scaled for screens of another size than the one it was made for */
  get scaleMode() {
    return this._scaleMode;
  }
  set scaleMode(value: UIScaleMode) {
    this._scaleMode = value;
    this._layoutDirty = true;
  }
  /** Scale on top of that of the scale mode, for a setting that makes the interface larger or smaller */
  get scaleFactor() {
    return this._scaleFactor;
  }
  set scaleFactor(value: number) {
    this._scaleFactor = value > 0 ? value : 1;
    this._layoutDirty = true;
  }
  /**
   * Whether the document keeps all input to itself while it is open: neither the game nor the documents
   * below it get any, and the mouse is released if the game had locked it.
   */
  get modal() {
    return this._modal;
  }
  set modal(value: boolean) {
    if (!!value !== this._modal) {
      this._modal = !!value;
      this._manager?._documentChanged();
    }
  }
  /** Documents with a higher value are shown over those with a lower one */
  get zOrder() {
    return this._zOrder;
  }
  set zOrder(value: number) {
    if (value !== this._zOrder) {
      this._zOrder = value;
      this._manager?._documentChanged();
    }
  }
  /**
   * How elements look where they do not say it themselves: a `.ztheme` file, see {@link UITheme}. That of
   * {@link UIManager.theme} when empty.
   */
  get theme() {
    return this._theme;
  }
  set theme(value: string) {
    this._theme = value ?? '';
    this._themeChanged();
  }
  /** The theme in use, null while it is loading or when there is none */
  get currentTheme(): Nullable<UITheme> {
    return this.getTheme(this._root) ?? null;
  }
  /**
   * Font file for text that has none itself. When empty, that of the theme, or else of
   * {@link UIManager.font}.
   */
  get font() {
    return this._font;
  }
  set font(value: string) {
    this._font = value ?? '';
    this.invalidateText();
  }
  /** CSS family of the system font for text that has none itself */
  get fontFamily() {
    return this._fontFamily;
  }
  set fontFamily(value: string) {
    this._fontFamily = value ?? '';
    this.invalidateText();
  }
  /** Name of the element that gets the focus first when the keyboard or a gamepad is used */
  get defaultFocus() {
    return this._defaultFocus;
  }
  set defaultFocus(value: string) {
    this._defaultFocus = value ?? '';
  }
  /** Scripts that are attached to the document when it is opened */
  get scripts(): ScriptAttachment[] {
    return this._scripts;
  }
  set scripts(value: ScriptAttachment[]) {
    this._scripts = normalizeScriptAttachments(value);
  }
  /**
   * What the {@link UIElement.bindings} show: any object, such as the player. Elements follow what changes in it
   * by themselves, so it is enough to set it once.
   *
   * @example
   * ```ts
   * const hud = await getEngine().ui.open('/assets/ui/hud.zui');
   * hud.data = player;
   * player.gold += 10; // Is seen in the next frame
   * ```
   */
  get data(): any {
    return this._data;
  }
  set data(value: any) {
    this._data = value ?? null;
  }
  /**
   * The language it is shown in, when that is not the one of {@link Engine.locale}. To see what it looks like
   * in another language, which {@link LocaleManager.load} gets.
   */
  get locale(): Nullable<Locale> {
    return this._locale;
  }
  set locale(value: Nullable<Locale>) {
    this._locale = value ?? null;
  }
  /** The language it is shown in */
  get currentLocale(): Locale {
    return this._locale ?? getApp()?.engine?.locale?.current ?? NO_LOCALE;
  }
  /** Pixels for each unit of the document */
  get scale() {
    return this._scale;
  }
  /** Size of a CSS pixel in units of the document, for distances that are felt, such as those of drags */
  get cssPixel() {
    return this._pixelRatio / this._scale;
  }
  /** Size of the screen in units of the document */
  get size(): UISize {
    return { width: this._targetWidth / this._scale, height: this._targetHeight / this._scale };
  }
  /**
   * Space at the edges of the screen in units of the document that notches, rounded corners or the bar of a
   * phone take, see {@link UISafeArea}
   */
  get safeInsets(): Readonly<UIInsets> {
    return this._safeInsets;
  }
  /**
   * Sets the space at the edges that is not safe, in pixels. For documents opened with
   * {@link UIManager.open} it is {@link UIManager.safeInsets}.
   */
  setSafeInsets({ left, top, right, bottom }: Readonly<UIInsets>) {
    const old = this._safePixels;
    if (left !== old.left || top !== old.top || right !== old.right || bottom !== old.bottom) {
      Object.assign(old, { left, top, right, bottom });
      this._layoutDirty = true;
    }
  }
  /** Draw calls and quads of the last frame */
  get statistics() {
    return { drawCalls: this._batch.drawCallCount, quads: this._batch.quadCount };
  }
  /** Finds the first element with a name, null if there is none. Not in a {@link UIInstance}, see there. */
  find(name: string): Nullable<UIElement> {
    return this._root.name === name
      ? this._root
      : this._root instanceof UIPanel && !this._root.isolated
        ? this._root.find(name)
        : null;
  }
  /**
   * Gets an element by name.
   *
   * @param name - Name of the element
   * @param type - The class it should have
   * @throws If there is no such element, or if it is of another class
   */
  get<T extends UIElement = UIElement>(name: string, type?: GenericConstructor<T>): T {
    return checkElement(this.find(name), name, type);
  }
  /**
   * Closes the document if it is open, and disposes it. From now on it gets no input any more. Elements in
   * it with a {@link UIElement.showEffect} go away with that first.
   *
   * @returns Resolves when nothing of it is seen any more
   */
  close(): Promise<void> {
    if (this._closing) {
      return this._closing;
    }
    if (!this._disposed) {
      const manager = this._manager;
      if (manager && this._transitions.hide(this._root)) {
        let gone!: () => void;
        this._closing = new Promise((resolve) => (gone = resolve));
        manager._documentChanged();
        this.releaseInput(this._root, true);
        this.dispatchEvent('close');
        this._transitions.whenDone(this._root, () => {
          this.dispose();
          gone();
        });
        return this._closing;
      }
      manager?._removeDocument(this);
      this.dispatchEvent('close');
      this.dispose();
    }
    return Promise.resolve();
  }
  dispose() {
    if (!this._disposed) {
      this._manager?._removeDocument(this);
      this._drag?.cancel();
      this._drag = null;
      this.dispatchEvent('dispose');
      this._disposed = true;
      this._transitions.clear();
      this._root.dispose();
      attach(this._root, null);
      this._batch.dispose();
      for (const { value } of this._textures.values()) {
        value?.dispose();
      }
      this._textures.clear();
      this._atlases.clear();
      this._fonts.clear();
      this._themes.clear();
      this._sounds.clear();
    }
  }
  /**
   * Loads images, image atlases, fonts, themes, sounds and interfaces shown by a {@link UIInstance} again. To
   * call after their files were changed, and after {@link AssetManager.invalidateAsset}.
   *
   * @param path - Path of the file
   * @returns Whether the document uses it
   */
  reloadAsset(path: string): boolean {
    let used = false;
    const { VFS } = getEngine();
    const wanted = VFS.resolvePath(path);
    forEach(this._root, (element) => {
      used = element._reloadAsset(wanted) || used;
    });
    for (const resources of [this._textures, this._atlases, this._fonts, this._themes] as Map<
      string,
      Resource<unknown>
    >[]) {
      for (const [key, resource] of resources) {
        if (VFS.resolvePath(key) === wanted) {
          used = true;
          this._missingRegions.clear();
          // What was there is shown until then
          resource.waiting = new Set();
          forEach(this._root, (element) => resource.waiting!.add(element));
          this.startLoading(resources, key, resource);
        }
      }
    }
    for (const key of [...this._sounds.keys()]) {
      if (VFS.resolvePath(key) === wanted) {
        used = true;
        this._sounds.delete(key);
        this.preloadSound(key);
      }
    }
    return used;
  }
  /** Resolves when everything used so far is loaded, such as images and fonts, and all text can be drawn */
  async whenReady(): Promise<void> {
    while (!this._disposed) {
      // Elements ask for what they need when they are laid out and drawn
      this.updateLayout();
      this.record();
      if (this._loading.size === 0) {
        break;
      }
      await Promise.all(this._loading);
    }
    // Glyphs are drawn into their atlases in the background and would appear one after the other
    await getApp()?.engine?.msdfTextAtlasManager?.whenReady();
  }

  // Layout and drawing

  /**
   * Sets the size of what the document is drawn to. {@link UIDocument.render} does this by itself.
   *
   * @param width - In pixels
   * @param height - In pixels
   * @param pixelRatio - Pixels for each CSS pixel, for the `none` scale mode
   */
  setTargetSize(width: number, height: number, pixelRatio = 1) {
    if (width !== this._targetWidth || height !== this._targetHeight || pixelRatio !== this._pixelRatio) {
      this._targetWidth = width;
      this._targetHeight = height;
      this._pixelRatio = pixelRatio;
      this._layoutDirty = true;
    }
  }
  /** Brings the places of all elements up to date, if anything changed since the last time */
  updateLayout() {
    this.updateData();
    const theme = this.uiManager?.theme ?? '';
    if (theme !== this._managerTheme) {
      this._managerTheme = theme;
      this._themeChanged();
    }
    if (this._layoutDirty) {
      this._scale = this.calcScale();
      this.updateSafeInsets();
      this._layoutDirty = false;
      const width = this._targetWidth / this._scale;
      const height = this._targetHeight / this._scale;
      this._root._measure(width, height);
      this._root._arrange(0, 0, width, height, 0);
      this._transformDirty = true;
    }
    if (this._transformDirty) {
      this._transformDirty = false;
      this._paintDirty = true;
      updateTransforms(this._root, null);
      this._manager?._elementsMoved();
    }
  }
  /**
   * Advances animations. Documents opened with {@link UIManager.open} are updated by it.
   * @param deltaTime - Seconds since the last frame
   */
  update(deltaTime: number) {
    if (this.designMode || this._disposed) {
      return;
    }
    // Before anything appears
    this.updateData();
    this.checkData(deltaTime);
    this.start();
    this._transitions.update(deltaTime);
    if (this._updating.size > 0) {
      // Those that ask for it meanwhile start in the next frame
      for (const element of [...this._updating]) {
        if (element.document === this && !element.update(deltaTime)) {
          this._updating.delete(element);
        }
      }
    }
    for (const [pointerId, state] of this._pointers) {
      if (state.drag && state.isTouch && canScroll(state.captured)) {
        state.drag.time += deltaTime;
        if (state.drag.time >= LONG_PRESS_TIME) {
          this.startDrag(pointerId, state, 'touch')?._refresh();
        }
      }
    }
    this._drag?._refresh();
    this._drag?._update(deltaTime);
  }
  /**
   * Draws the document. Documents opened with {@link UIManager.open} are drawn by it.
   *
   * @param target - Framebuffer to draw into, null for the screen, the current one when omitted.
   * The document covers all of it, over what is there.
   * @param pixelRatio - Pixels for each CSS pixel, for the `none` scale mode. That of the screen when
   * omitted, 1 for a framebuffer.
   */
  render(target?: Nullable<FrameBuffer>, pixelRatio?: number) {
    const device = getDevice();
    device.pushDeviceStates();
    try {
      if (target !== undefined) {
        device.setFramebuffer(target);
      }
      const framebuffer = device.getFramebuffer();
      const width = framebuffer ? framebuffer.getWidth() : device.getBackBufferWidth();
      const height = framebuffer ? framebuffer.getHeight() : device.getBackBufferHeight();
      this.setTargetSize(width, height, pixelRatio ?? (framebuffer ? 1 : device.getScaleX()));
      this.updateLayout();
      if (this._nodeLayers.size > 0) {
        // Here, for the camera does not move any more in this frame
        this._nodeLayers.forEach((layer) => layer._follow());
        this.updateLayout();
      }
      this.record();
      this._batch.render(width, height);
      this._drag?._render(width, height, pixelRatio);
    } finally {
      device.popDeviceStates();
    }
  }
  /**
   * Finds where a point of a scene is on the screen.
   *
   * @param point - The point in the world
   * @param camera - The camera that shows it, usually {@link Scene.mainCamera}
   * @returns The position in units of the document, which can be off the screen, and the distance from the
   * camera in units of the world. Null for a point behind the camera.
   */
  project(point: Immutable<Vector3>, camera: Camera): Nullable<{ x: number; y: number; distance: number }> {
    const { x, y, z } = point;
    const world = new Vector4(x, y, z, 1);
    if (camera.viewMatrix.transform(world).z >= 0) {
      return null;
    }
    const clip = camera.viewProjectionMatrix.transform(world);
    let left = 0;
    let top = 0;
    let { width, height } = this.size;
    const viewport = this._manager ? camera.viewport : null;
    if (viewport) {
      // In CSS pixels, counted from the bottom
      const ratio = this.cssPixel;
      left = viewport[0] * ratio;
      top = height - (viewport[1] + viewport[3]) * ratio;
      width = viewport[2] * ratio;
      height = viewport[3] * ratio;
    }
    const eye = camera.getWorldPosition();
    return {
      x: left + (clip.x / clip.w + 1) * 0.5 * width,
      y: top + (1 - clip.y / clip.w) * 0.5 * height,
      distance: Math.hypot(x - eye.x, y - eye.y, z - eye.z)
    };
  }
  /** Lets elements come and go with their effects from now on, beginning with those that are there */
  private start() {
    if (!this._running && !this.designMode) {
      this._running = true;
      this._transitions.show(this._root);
    }
  }
  private updateSafeInsets() {
    const { left, top, right, bottom } = this._safePixels;
    const scale = this._scale;
    const insets = { left: left / scale, top: top / scale, right: right / scale, bottom: bottom / scale };
    const old = this._safeInsets;
    if ((Object.keys(insets) as (keyof UIInsets)[]).some((side) => insets[side] !== old[side])) {
      this._safeInsets = insets;
      forEach(this._root, (element) => {
        if (element instanceof UISafeArea) {
          element.invalidateLayout();
        }
      });
    }
  }
  private calcScale() {
    const width = this._targetWidth;
    const height = this._targetHeight;
    const scaleX = width / this._designWidth;
    const scaleY = height / this._designHeight;
    let scale: number;
    switch (this._scaleMode) {
      case 'horizontal':
        scale = scaleX;
        break;
      case 'vertical':
        scale = scaleY;
        break;
      case 'shortestSide':
        scale = Math.min(width, height) / Math.min(this._designWidth, this._designHeight);
        break;
      case 'longestSide':
        scale = Math.max(width, height) / Math.max(this._designWidth, this._designHeight);
        break;
      case 'none':
        scale = this._pixelRatio;
        break;
      default:
        scale = Math.min(scaleX, scaleY);
        break;
    }
    scale *= this._scaleFactor;
    return scale > 0 ? scale : 1;
  }
  private record() {
    if (this._paintDirty || this._batch.hasDisposedTextures()) {
      this._paintDirty = false;
      this._batch.clear();
      this.paintElement(this._root, 1, true);
    }
  }
  /**
   * Draws an element with everything in it into a batch, where it is on the screen
   *
   * @returns Textures it needs, to be released when the batch is not drawn any more
   * @internal
   */
  _drawPicture(element: UIElement, batch: QuadBatch, opacity: number): DRef<Texture2D>[] {
    this.updateLayout();
    const pixelSnapping = !findInPath(element.parent, (e) => e._isTransformed);
    this.paintElement(element, opacity, pixelSnapping, new UIPainter(batch));
    // Only those that are counted: others, such as the glyphs, stay anyway
    const counted = new Set([...this._textures.values()].map(({ value }) => value?.get()));
    forEach(element, (e) => e._getStyleTextures().forEach((texture) => counted.add(texture)));
    return [...batch.textures].filter((texture) => counted.has(texture)).map((texture) => new DRef(texture));
  }
  /**
   * Makes a document that shows something over this one, at the same scale and in the same look
   * @internal
   */
  _makeOverlay(root: UIElement): UIDocument {
    const overlay = new UIDocument(root);
    overlay.designWidth = this._designWidth;
    overlay.designHeight = this._designHeight;
    overlay.scaleMode = this._scaleMode;
    overlay.scaleFactor = this._scaleFactor;
    overlay.theme = this._theme;
    overlay.font = this._font;
    overlay.fontFamily = this._fontFamily;
    overlay.setTargetSize(this._targetWidth, this._targetHeight, this._pixelRatio);
    return overlay;
  }
  private paintElement(
    element: UIElement,
    opacity: number,
    pixelSnapping: boolean,
    painter: UIPainter = this._painter
  ) {
    opacity *= element.paintOpacity * element._showOpacity;
    if (!element._isDrawn || !(opacity > 0)) {
      return;
    }
    pixelSnapping = pixelSnapping && !element._isTransformed;
    const { a, b, c, d, tx, ty } = element.documentTransform;
    const s = this._scale;
    const transform = this._pixelTransform.set(a * s, b * s, c * s, d * s, tx * s, ty * s);
    const depth = painter._depth;
    painter.save();
    painter._setTransform(transform);
    painter._setFonts(this._getFonts('', '', 400, false, element));
    painter.opacity = opacity;
    painter.pixelSnapping = pixelSnapping;
    painter.shader = element.shader;
    if (element instanceof UIPanel) {
      painter.save();
      this.paintSelf(element, painter);
      while (painter._depth > depth + 1) {
        painter.restore();
      }
      if (element.clipping) {
        const { x, y, width, height } = element.clipRect;
        painter.clip(x, y, width, height);
      }
      for (const child of element.paintOrder) {
        this.paintElement(child, opacity, pixelSnapping, painter);
      }
    } else {
      this.paintSelf(element, painter);
    }
    while (painter._depth > depth) {
      painter.restore();
    }
  }
  private paintSelf(element: UIElement, painter: UIPainter) {
    try {
      element.paint(painter);
    } catch (err) {
      // The rest of the interface can still be drawn
      console.error(`UI element '${element.name || element.constructor.name}' failed to paint:`, err);
    }
  }

  // Pointers

  /** What is being dragged, also when it comes from another open document. Null when nothing is. */
  get drag(): Nullable<UIDrag> {
    const { _drag: drag } = this._manager ?? this;
    return drag?._ended ? null : drag;
  }
  /**
   * Finds the topmost element at a position that receives pointers
   *
   * @param x - In the units of the document
   * @param y - In the units of the document
   * @param forDrop - Whether pointers stop at a {@link UIElement.dropTarget} as well, as they do while
   * something is dragged
   */
  hitTest(x: number, y: number, forDrop = !!this.drag): Nullable<UIElement> {
    this.updateLayout();
    return hitTest(this._root, x, y, forDrop);
  }
  /**
   * Handles what a pointer did. Documents opened with {@link UIManager.open} get their input from it.
   *
   * @param input - What the pointer did, in pixels of what the document is drawn to
   * @returns Whether the document used it. If not, it can go to what is behind the document.
   */
  dispatchPointer(input: UIPointerInput): boolean {
    return this._handlePointer(input);
  }
  /**
   * The same as {@link UIDocument.dispatchPointer}
   *
   * @param isRefresh - Whether the pointer did nothing, but there may be something else under it now
   * @internal
   */
  _handlePointer(input: UIPointerInput, isRefresh = false): boolean {
    const pointerId = input.pointerId ?? 0;
    if (input.type !== 'wheel' && this._drag?.pointerId === pointerId) {
      if (input.type !== 'pointerdown') {
        this._drag._handlePointer(input);
        return true;
      }
      // It was released where nobody saw it
      this._drag.cancel();
      this._drag = null;
    }
    this.updateLayout();
    const x = input.x / this._scale;
    const y = input.y / this._scale;
    const pointerType = input.pointerType ?? 'mouse';
    const deltaX = (input.deltaX ?? 0) / this._scale;
    const deltaY = (input.deltaY ?? 0) / this._scale;
    const init = { ...input, x, y, pointerId, pointerType, deltaX, deltaY };
    const hit = hitTest(this._root, x, y, false);
    if (input.type === 'wheel') {
      if (hit) {
        this.dispatch(new UIPointerEvent('wheel', hit, init));
      }
      return !!hit;
    }
    let state = this._pointers.get(pointerId);
    if (!state) {
      state = {
        isTouch: pointerType !== 'mouse',
        hovered: [],
        captured: null,
        clicks: false,
        x: NaN,
        y: NaN,
        drag: null
      };
      this._pointers.set(pointerId, state);
    }
    const captured = state.captured;
    // What comes to a mouse that lies still, as an entry of a list that is scrolled, makes no sound
    const isMoved = !isRefresh && (input.x !== state.x || input.y !== state.y);
    state.x = input.x;
    state.y = input.y;
    // A pressed pointer is only over the element it was pressed on, or over nothing
    const over = captured ? (hit && contains(captured, hit) ? captured : null) : hit;
    switch (input.type) {
      case 'pointermove': {
        const { hovered } = state;
        this.setHovered(state, over, init);
        if (isMoved && !state.isTouch && !captured) {
          this.makeSound(over, 'hoverSound', false, hovered);
        }
        if (pointerType === 'mouse') {
          this.setFocusVisible(false);
        }
        const target = captured ?? hit;
        if (target) {
          const event = new UIPointerEvent('pointermove', target, init);
          this.dispatch(event);
          this.followDrag(event, state, input);
        }
        return !!target;
      }
      case 'pointerdown': {
        if (captured || !hit) {
          return !!captured;
        }
        state.captured = hit;
        state.clicks = true;
        this.setHovered(state, hit, init);
        this.updatePressed(hit);
        this.setFocusVisible(false);
        if (this._modal) {
          this.focusedElement = findInPath(hit, isFocusable);
        }
        this.makeSound(hit, 'pressedSound');
        const event = new UIPointerEvent('pointerdown', hit, init);
        this.dispatch(event);
        const source = event.button === 0 && state.captured === hit ? findDragSource(event) : null;
        state.drag = source && { source, x: input.x, y: input.y, time: 0 };
        return true;
      }
      default: {
        const cancelled = input.type === 'pointercancel';
        state.drag = null;
        if (pointerType === 'mouse' && !cancelled) {
          state.captured = null;
          this.setHovered(state, hit, init);
        } else {
          // A finger is nowhere once it is lifted
          state.captured = null;
          this.setHovered(state, null, init);
          this._pointers.delete(pointerId);
        }
        if (!captured) {
          return false;
        }
        this.updatePressed(captured);
        this.dispatch(new UIPointerEvent(input.type, captured, init));
        if (over && state.clicks && !cancelled && !captured.disposed && captured.document === this) {
          this.dispatch(new UIPointerEvent('click', captured, init));
        }
        return true;
      }
    }
  }
  /** Tells the document that a pointer is over something else now */
  leavePointer(pointerId = 0) {
    const state = this._pointers.get(pointerId);
    if (state && !state.captured && state.hovered.length > 0) {
      this.setHovered(state, null, { x: NaN, y: NaN, pointerId, pointerType: 'mouse' });
    }
  }
  /** Whether a pointer is pressed on an element of the document */
  isPointerCaptured(pointerId = 0) {
    return !!this._pointers.get(pointerId)?.captured;
  }
  /**
   * Gives a pressed pointer to another element, which gets its events from now on. The one that had it gets
   * `pointercancel`, and releasing the pointer is no click. For containers whose content is dragged.
   *
   * @returns Whether the pointer is pressed on an element of the document
   */
  capturePointer(pointerId: number, element: UIElement): boolean {
    const state = this._pointers.get(pointerId);
    const old = state?.captured;
    if (!state || !old || element.document !== this) {
      return false;
    }
    state.clicks = false;
    state.drag = null;
    if (old !== element) {
      state.captured = element;
      this.updatePressed(old);
      this.updatePressed(element);
      const init = { x: NaN, y: NaN, pointerId, pointerType: 'mouse' } as const;
      const event = new UIPointerEvent('pointercancel', old, init);
      this.dispatch(event, element);
    }
    return true;
  }
  /** Mouse cursor for the element a pointer is over, empty for the default one */
  getCursor(pointerId = 0) {
    return this._pointers.get(pointerId)?.hovered.find((element) => element.cursor)?.cursor ?? '';
  }
  /** Lets a pressed pointer drag an element once it went far enough */
  private followDrag(event: UIPointerEvent, state: PointerState, input: UIPointerInput) {
    const { drag, isTouch } = state;
    if (!drag) {
      return;
    }
    const { currentTarget, pointerId, pointerType } = event;
    if (event.propagationStopped && currentTarget !== drag.source && contains(drag.source, currentTarget)) {
      // Something in it is moved by the pointer, such as a slider
      state.drag = null;
      return;
    }
    const x = (input.x - drag.x) / this._pixelRatio;
    const y = (input.y - drag.y) / this._pixelRatio;
    if (Math.hypot(x, y) <= (isTouch ? DRAG_DISTANCE : MOUSE_DRAG_DISTANCE)) {
      return;
    }
    if (!isTouch || !findInPath(event.target, (e) => e instanceof UIPanel && e.scrollsByFinger(x, y))) {
      const started = this.startDrag(pointerId, state, pointerType as 'mouse');
      started?._handlePointer(input);
    }
  }
  /** @returns Null if the source refused */
  private startDrag(
    pointerId: number,
    state: PointerState,
    pointerType: 'mouse' | 'touch' | 'pen'
  ): Nullable<UIDrag> {
    const { source, x, y } = state.drag!;
    state.drag = null;
    const host = this._manager ?? this;
    if (this.drag) {
      return null;
    }
    const drag = new UIDrag(host, this, source, { x, y, pointerId, pointerType });
    // The picture shows the element as it is without the pointer
    const { hovered, captured } = state;
    const update = () => {
      this.updatePressed(captured);
      hovered.forEach((element) => this.updateHovered(element));
    };
    Object.assign(state, { hovered: [], captured: null });
    update();
    drag.visual = source;
    Object.assign(state, { hovered, captured });
    update();
    if (!drag._start()) {
      return null;
    }
    this.releasePointer(pointerId, state, pointerType);
    this.setHovered(state, null, { x: NaN, y: NaN, pointerId, pointerType });
    if (state.isTouch) {
      this._pointers.delete(pointerId);
    }
    return drag;
  }
  /** @param end - Does not get the event, nor do its parents */
  private dispatch(event: UIPointerEvent, end: Nullable<UIElement> = null) {
    const isClick = event.type === ('click' satisfies UIPointerEventType);
    if (isClick) {
      if (!event.target.enabledInTree) {
        return;
      }
      this.makeSound(event.target, 'clickSound');
    }
    for (
      let element: Nullable<UIElement> = event.target;
      element && element !== end;
      element = element.parent
    ) {
      // What a disabled element is in can still be scrolled
      if (!element.enabledInTree) {
        continue;
      }
      event.currentTarget = element;
      element.onPointer(event);
      element.dispatchEvent(event.type, event);
      if (event.propagationStopped || element.disposed) {
        return;
      }
    }
  }
  /**
   * Makes a sound of the control the user does something with: the innermost one, so that a button in another
   * one is heard alone.
   *
   * @param target - The control or something in it
   * @param except - Controls that are not to be heard
   */
  private makeSound(
    target: Nullable<UIElement>,
    name: string,
    isPress = true,
    except: readonly UIElement[] = []
  ) {
    if (target?.enabledInTree) {
      const control = findInPath(target, (element) => element._soundNames.length > 0);
      if (control && !except.includes(control)) {
        control._makeSound(name, isPress);
      }
    }
  }
  private setHovered(
    state: PointerState,
    target: Nullable<UIElement>,
    init: ConstructorParameters<typeof UIPointerEvent>[2]
  ) {
    const old = state.hovered;
    if (target === (old[0] ?? null)) {
      return;
    }
    const next = getPath(target);
    state.hovered = next;
    for (const element of old) {
      if (!next.includes(element)) {
        this.notifyHovered(element, 'pointerleave', init);
      }
    }
    for (const element of [...next].reverse()) {
      if (!old.includes(element)) {
        this.notifyHovered(element, 'pointerenter', init);
      }
    }
  }
  private notifyHovered(
    element: UIElement,
    type: 'pointerenter' | 'pointerleave',
    init: ConstructorParameters<typeof UIPointerEvent>[2]
  ) {
    this.updateHovered(element);
    if (element.enabledInTree) {
      const event = new UIPointerEvent(type, element, init);
      element.onPointer(event);
      element.dispatchEvent(type, event);
    }
  }
  private updateHovered(element: UIElement) {
    element._setState(
      'hovered',
      [...this._pointers.values()].some(({ hovered }) => hovered.includes(element))
    );
  }
  private updatePressed(target: Nullable<UIElement>) {
    for (const element of getPath(target)) {
      element._setState(
        'pressed',
        (!!this._activated && contains(element, this._activated)) ||
          [...this._pointers.values()].some(({ captured }) => captured && contains(element, captured))
      );
    }
  }

  // Focus

  /** The element that gets input from the keyboard and gamepads */
  get focusedElement(): Nullable<UIElement> {
    return this._focused;
  }
  set focusedElement(element: Nullable<UIElement>) {
    if (element && (element.document !== this || !isFocusable(element))) {
      return;
    }
    const old = this._focused;
    if (element !== old) {
      this._focused = element;
      this.releaseActivated();
      if (old) {
        old.onStateChanged();
        old.dispatchEvent('blur');
      }
      if (element && this._focused === element) {
        element.onStateChanged();
        element.dispatchEvent('focus');
      }
    }
  }
  /** Whether the focused element should stand out: only while the keyboard or a gamepad is used */
  get focusVisible() {
    return this._focusVisible;
  }
  /**
   * Handles a direction given with the keyboard or a gamepad: the focused element and its parents get it
   * first, then the focus moves to the nearest element in that direction.
   *
   * @param x - The direction, the length is how far a stick is pushed
   * @param y - Points down
   * @param step - See {@link UINavigationEvent}
   */
  navigate(x: number, y: number, step = true): boolean {
    if (x === 0 && y === 0) {
      return false;
    }
    const old = this._focused;
    const used = this.moveFocus(x, y, step);
    this.makeFocusSound(old);
    return used;
  }
  private moveFocus(x: number, y: number, step: boolean): boolean {
    this.updateLayout();
    const direction: UINavigationDirection =
      Math.abs(x) > Math.abs(y) ? (x > 0 ? 'right' : 'left') : y > 0 ? 'down' : 'up';
    const start = this._focused;
    if (step) {
      if (!start) {
        this.focusedElement = this.findDefaultFocus();
      }
      this.setFocusVisible(true);
    }
    const focused = this._focused;
    const event: UINavigationEvent = { direction, x, y, step, focused };
    for (let element: Nullable<UIElement> = focused; element; element = element.parent) {
      if (element.navigate(event)) {
        return true;
      }
    }
    if (step && start && focused === start) {
      const next = this.findNextFocus(start, direction);
      if (next) {
        this.focusedElement = next;
      }
    }
    if (step) {
      this.revealFocus();
    }
    return step && !!focused;
  }
  /**
   * Moves the focus to the next element in the order of the tree, as the Tab key does, and from the last one
   * to the first.
   */
  focusNext(backwards = false): boolean {
    this.updateLayout();
    const candidates: UIElement[] = [];
    collectFocusable(this._root, null, candidates, true);
    const index = this._focused ? candidates.indexOf(this._focused) : -1;
    const count = candidates.length;
    const next = this._focused
      ? candidates[(index + (backwards ? count - 1 : 1)) % count]
      : this.findDefaultFocus();
    const old = this._focused;
    this.setFocusVisible(true);
    this.focusedElement = next ?? null;
    this.revealFocus();
    this.makeFocusSound(old);
    next?.onTabFocus();
    return !!next;
  }
  /** What the user chooses with keys or a gamepad is heard as if the mouse came to it */
  private makeFocusSound(old: Nullable<UIElement>) {
    if (this._focused !== old) {
      this.makeSound(this._focused, 'hoverSound');
    }
  }
  /** Gives the focus to the element that gets it first, and shows it */
  focusDefault() {
    this.updateLayout();
    this.setFocusVisible(true);
    this.focusedElement ??= this.findDefaultFocus();
    this.revealFocus();
  }
  /**
   * Gives a key to the focused element and those it is in, see {@link UIElement.onKey}. To the root when
   * nothing has the focus.
   *
   * @returns Whether one of them used it
   */
  dispatchKey(ev: KeyboardEvent): boolean {
    for (let element: Nullable<UIElement> = this._focused ?? this._root; element; element = element.parent) {
      if (element.onKey(ev)) {
        return true;
      }
    }
    return false;
  }
  /**
   * Moves the content of the container the focus is in, or of the first one that can, as the right stick of
   * a gamepad does. Distances are in units of the document.
   *
   * @returns Whether anything moved
   */
  scrollBy(deltaX: number, deltaY: number): boolean {
    this.updateLayout();
    for (let element: Nullable<UIElement> = this._focused; element; element = element.parent) {
      if (element instanceof UIPanel && element.scrollBy(deltaX, deltaY)) {
        return true;
      }
    }
    return scrollFirst(this._root, deltaX, deltaY);
  }
  /**
   * Presses or releases the focused element with a key or a gamepad button. It is clicked when released.
   */
  activate(pressed: boolean): boolean {
    this.updateLayout();
    if (pressed) {
      if (!this._focused) {
        this.focusedElement = this.findDefaultFocus();
      }
      this.setFocusVisible(true);
      this.revealFocus();
      if (this._focused && this._activated !== this._focused) {
        this._activated = this._focused;
        this.updatePressed(this._activated);
        this.makeSound(this._activated, 'pressedSound');
      }
      return !!this._focused;
    }
    const target = this._activated;
    this.releaseActivated();
    if (target?.document === this) {
      const { x, y, width, height } = target.documentBounds;
      this.dispatch(
        new UIPointerEvent('click', target, {
          x: x + width / 2,
          y: y + height / 2,
          pointerId: -1,
          pointerType: 'navigation'
        })
      );
    }
    return !!target;
  }
  /** Tells that Escape or the B button was pressed */
  cancel() {
    const { drag } = this;
    if (drag) {
      drag.cancel();
      return;
    }
    for (let element: Nullable<UIElement> = this._focused ?? this._root; element; element = element.parent) {
      if (element.onCancel()) {
        return;
      }
    }
    this.dispatchEvent('cancel');
  }
  /**
   * The element the focus moves to in a direction: the one that is set, see {@link UIElement.focusUp}, or
   * else the nearest one there, as far as {@link UIPanel.focusEdge} of the containers allows.
   */
  findNextFocus(from: UIElement, direction: UINavigationDirection): Nullable<UIElement> {
    this.updateLayout();
    const target = this.findFocusTarget(from, direction);
    if (target) {
      return target;
    }
    let next: Nullable<UIElement> = null;
    // What is scrolled out of view next to the element comes before what is outside
    for (let panel = from.parent; panel && !next; panel = panel.parent) {
      if (panel.scrollable) {
        next = findNearest(from, direction, collectInside(panel));
      }
    }
    if (!next) {
      const candidates: UIElement[] = [];
      collectFocusable(this._root, null, candidates);
      next = findNearest(from, direction, candidates, false, getSeenBounds(from));
    }
    for (let panel = from.parent; panel && !(next && contains(panel, next)); panel = panel.parent) {
      const target = this.findFocusTarget(panel, direction);
      if (target) {
        return target;
      }
      if (panel.focusEdge === 'wrap') {
        return findNearest(from, direction, collectInside(panel), true);
      }
      if (panel.focusEdge === 'stop') {
        return null;
      }
    }
    return next;
  }
  /** The element that was set for a direction, or the first one in it that can have the focus */
  private findFocusTarget(from: UIElement, direction: UINavigationDirection): Nullable<UIElement> {
    const name = from.getFocusTarget(direction);
    return name ? this.findFocusable(name, getIsolatedContainer(from)) : null;
  }
  /** The element with a name, or the first one in it that can have the focus */
  private findFocusable(name: string, scope: Nullable<UIPanel>): Nullable<UIElement> {
    const element = (scope ?? this).find(name);
    if (!element || isFocusable(element)) {
      return element;
    }
    return element instanceof UIPanel ? (collectInside(element).find(isFocusable) ?? null) : null;
  }
  /** Scrolls the focused element into view */
  private revealFocus() {
    const element = this._focused;
    for (let panel = element?.parent; element && panel; panel = panel.parent) {
      if (panel.scrollable) {
        this.updateLayout();
        panel.reveal(element);
      }
    }
  }
  private findDefaultFocus(): Nullable<UIElement> {
    const element = this._defaultFocus ? this.findFocusable(this._defaultFocus, null) : null;
    if (element) {
      return element;
    }
    const candidates: UIElement[] = [];
    collectFocusable(this._root, null, candidates);
    return candidates[0] ?? null;
  }
  private setFocusVisible(visible: boolean) {
    if (visible !== this._focusVisible) {
      this._focusVisible = visible;
      this._focused?.onStateChanged();
    }
  }
  private releaseActivated() {
    const target = this._activated;
    if (target) {
      this._activated = null;
      this.updatePressed(target);
    }
  }

  // For the framework

  /** @internal */
  get _uiManager() {
    return this._manager;
  }
  /** @internal */
  _getDropDocuments(): readonly UIDocument[] {
    return [this];
  }
  /** @internal */
  _dragReleased() {}
  /** @internal */
  _setManager(manager: Nullable<UIManager>) {
    this._drag?.cancel();
    this._drag = null;
    this._manager = manager;
    if (manager) {
      this.start();
    } else if (!this._closing) {
      this._running = false;
      this._transitions.clear();
    }
  }
  /**
   * Whether it is closed, but still seen until its elements are gone
   * @internal
   */
  get _isClosing() {
    return !!this._closing;
  }
  /**
   * An element became part of the document, or visible
   * @internal
   */
  _elementAdded(element: UIElement) {
    if (this._running && !findInPath(element, (e) => !e.visible)) {
      this._transitions.show(element);
    }
  }
  /** @internal */
  _visibilityChanged(element: UIElement) {
    if (element.visible) {
      this._elementAdded(element);
      return;
    }
    if (this._running && !findInPath(element.parent, (e) => !e._isDrawn)) {
      this._transitions.hide(element);
    }
    this.releaseInput(element, true);
  }
  /** @internal */
  _touchControlsChanged() {
    forEach(this._root, (element) => {
      if (element instanceof UITouchControls) {
        element._shownChanged();
      }
    });
  }
  /** @internal */
  _addNodeLayer(layer: UINodeLayer) {
    this._nodeLayers.add(layer);
  }
  /** @internal */
  _layoutChanged() {
    this._layoutDirty = true;
  }
  /** @internal */
  _transformChanged() {
    this._transformDirty = true;
  }
  /** @internal */
  _paintChanged() {
    this._paintDirty = true;
  }
  /** @internal */
  _themeChanged() {
    forEach(this._root, (element) => element._themeChanged());
  }
  /**
   * Lets {@link UIDocument.whenReady} wait for something
   * @internal
   */
  _waitFor(loading: Promise<void>) {
    this._loading.add(loading);
    void loading.finally(() => this._loading.delete(loading));
  }
  /** @internal */
  _requestUpdate(element: UIElement) {
    this._updating.add(element);
  }
  /** @internal */
  _elementRemoved(element: UIElement) {
    this._updating.delete(element);
    this._nodeLayers.delete(element as UINodeLayer);
    this._transitions.remove(element);
    this.releaseInput(element);
  }
  /** @internal */
  _enabledChanged(element: UIElement) {
    if (!element.enabled) {
      this.releaseInput(element, true);
    }
    forEach(element, (e) => e.onStateChanged());
  }
  /**
   * What the theme has for an element, null while it is loading
   * @internal
   */
  _getThemeStyles(element: UIElement): Nullable<UIThemeStyles> {
    const theme = this.getTheme(element);
    return theme === undefined ? NO_THEME_STYLES : theme && theme.getStyles(element);
  }
  /** @returns undefined if there is none, null while it is loading */
  private getTheme(element: UIElement): Nullable<UITheme> | undefined {
    const path = this.currentLocale.asset(this._theme || (this.uiManager?.theme ?? ''));
    return path
      ? this.getResource(this._themes, path, element, () => getEngine().resourceManager.fetchUITheme(path))
      : undefined;
  }
  /** @internal */
  _bindingsChanged() {
    this._dataElementsDirty = true;
  }
  /**
   * Tells what is wrong with something an element has, once
   * @internal
   */
  _report(element: UIElement, what: string, message: string) {
    const file = getInterface(element, this);
    const label = element.name ? `'${element.name}'` : `a ${getClassLabel(element)}`;
    const text = `UI: ${file ? `${file}: ` : ''}${label} has ${what}: ${message}`;
    if (!this._reports.has(text)) {
      this._reports.add(text);
      console.warn(text);
    }
  }
  /** Brings what is bound to the data, texts in the language files and the entries of lists up to date */
  private updateData() {
    if (this._updatingData || this._disposed) {
      return;
    }
    const locale = this.currentLocale;
    if (locale !== this._shownLocale) {
      this._shownLocale = locale;
      forEach(this._root, (element) => element._localeChanged());
    }
    if (!this._dataElementsDirty && this._dataElements.length === 0) {
      return;
    }
    const language = locale.language || 'en';
    const isEdited = this.designMode && this._data === null;
    this._updatingData = true;
    try {
      for (let pass = 0; pass < MAX_DATA_PASSES; pass++) {
        if (this._dataElementsDirty) {
          this._dataElementsDirty = false;
          this._dataElements = [];
          forEach(this._root, (element) => {
            if (element._usesData) {
              this._dataElements.push(element);
            }
          });
        }
        for (const element of this._dataElements) {
          if (element.document === this) {
            const { bindings } = element;
            if (!isEdited && bindings.length > 0) {
              const scope = getUIDataScope(element);
              for (const binding of bindings) {
                binding._update(element, scope, language);
              }
            }
            element._updateTexts(locale, isEdited);
            if (element instanceof UIPanel) {
              updateEntries(element, isEdited);
            }
          }
        }
        if (!this._dataElementsDirty) {
          break;
        }
      }
    } finally {
      this._updatingData = false;
    }
  }
  private checkData(deltaTime: number) {
    if (this._data === null && this._dataTime >= 0 && this._manager) {
      const element = this._dataElements.find((e) => e._isWaitingForData);
      this._dataTime = element ? this._dataTime + deltaTime : 0;
      if (this._dataTime > DATA_TIMEOUT) {
        this._dataTime = -1;
        const [binding] = element!.bindings;
        this._report(
          element!,
          binding ? `${binding.property || '?'} bound to '${binding.source}'` : 'a text with values in it',
          'there are no data yet, a script has to set the data of the document'
        );
      }
    }
  }
  private get uiManager() {
    return this._manager ?? getApp()?.engine?.ui ?? null;
  }
  /** @internal */
  _getAtlas(path: string, element: UIElement): Nullable<ImageAtlas> {
    path = this.currentLocale.asset(path);
    return isImageAtlasPath(path)
      ? this.getResource(this._atlases, path, element, () =>
          getEngine().resourceManager.fetchImageAtlas(path)
        )
      : null;
  }
  /** @internal */
  _getImage(path: string, regionName: string, element: UIElement): Nullable<UIImagePart> {
    path = this.currentLocale.asset(path);
    if (!isImageAtlasPath(path)) {
      const texture = this.getTexture(path, element);
      return texture && { texture, region: null };
    }
    const atlas = this._getAtlas(path, element);
    if (!atlas?.image) {
      return null;
    }
    const region = regionName ? atlas.getRegion(regionName) : null;
    if (regionName && !region) {
      const key = `${regionName} ${path}`;
      if (!this._missingRegions.has(key)) {
        this._missingRegions.add(key);
        console.warn(`UI: the image atlas '${path}' has no region '${regionName}'`);
      }
      return null;
    }
    const texture = this.getTexture(atlas.image, element);
    return texture && { texture, region };
  }
  private getTexture(path: string, element: UIElement): Nullable<Texture2D> {
    return (
      this.getResource(this._textures, path, element, async () => {
        const texture = await getEngine().resourceManager.fetchTexture<Texture2D>(path);
        if (!texture?.isTexture2D()) {
          throw new Error('not a 2D image');
        }
        return new DRef<Texture2D>(texture);
      })?.get() ?? null
    );
  }
  /**
   * Loads a sound an element is going to make
   * @internal
   */
  _loadSound(path: string) {
    path = this.currentLocale.asset(path);
    if (path && !this.designMode && !this._sounds.has(path)) {
      this.preloadSound(path);
    }
  }
  private preloadSound(path: string) {
    const audio = getApp()?.engine?.audio;
    if (audio) {
      this._sounds.set(path, true);
      void audio.preload([path]).then(([clip]) => {
        if (!clip && this._sounds.has(path)) {
          // The reason was told, and would be again each time it is played
          this._sounds.set(path, false);
        }
      });
    }
  }
  /**
   * Plays a sound of an element
   * @internal
   */
  _playSound(path: string, cue: string, isPress: boolean) {
    path = this.currentLocale.asset(path);
    const audio = getApp()?.engine?.audio;
    if (audio && !this.designMode && this._sounds.get(path) !== false) {
      playUISound(audio, path, cue, isPress);
    }
  }
  /** @internal */
  _getFonts(font: string, family: string, weight: number, italic: boolean, element: UIElement): GlyphFont[] {
    const manager = this.uiManager;
    const theme = this.getTheme(element);
    const locale = this.currentLocale;
    const own = locale.asset(font || this._font || theme?.font || (manager?.font ?? ''));
    const assets = [...new Set([own, locale.font])]
      .filter((path) => !!path)
      .map((path) =>
        this.getResource(this._fonts, path, element, () => getEngine().resourceManager.fetchFontAsset(path))
      )
      .filter((asset) => !!asset);
    const families = [
      family || this._fontFamily || theme?.fontFamily || manager?.fontFamily,
      locale.fontFamily
    ];
    const system = SystemFont.get({
      family: families.filter((name) => !!name).join(', '),
      weight,
      italic
    });
    return [...assets, system];
  }
  private getResource<T>(
    resources: Map<string, Resource<T>>,
    path: string,
    element: UIElement,
    load: () => Promise<Nullable<T>>
  ): Nullable<T> {
    const known = resources.get(path);
    if (known) {
      known.waiting?.add(element);
      return known.value;
    }
    const resource: Resource<T> = { value: null, waiting: new Set([element]), load, loading: null };
    resources.set(path, resource);
    this.startLoading(resources, path, resource);
    return null;
  }
  private startLoading<T>(resources: Map<string, Resource<T>>, path: string, resource: Resource<T>) {
    const loading = resource
      .load()
      .then((value) => {
        let unused: unknown = value;
        if (resource.loading === loading && resources.get(path) === resource) {
          unused = resource.value;
          resource.value = value;
        }
        if (unused instanceof DRef) {
          unused.dispose();
        }
      })
      .catch((err) => {
        console.error(`UI: can not load '${path}': ${err}`);
      })
      .finally(() => {
        this._loading.delete(loading);
        if (resource.loading === loading) {
          const { waiting } = resource;
          resource.waiting = null;
          for (const element of waiting ?? []) {
            if (element.document === this) {
              if ((resources as Map<string, unknown>) === this._themes) {
                element._themeChanged();
              } else {
                element.invalidateLayout();
              }
            }
          }
        }
      });
    resource.loading = loading;
    this._loading.add(loading);
  }
  /**
   * Lets go of all pointers, for others get their events from now on
   * @internal
   */
  _releasePointers() {
    this.releasePointers(this._root, true);
    for (const [pointerId, state] of this._pointers) {
      if (state.isTouch) {
        this.setHovered(state, null, { x: NaN, y: NaN, pointerId, pointerType: 'touch' });
        this._pointers.delete(pointerId);
      }
    }
  }
  /** Lets go of pointers and the focus on an element and what is in it */
  private releaseInput(root: UIElement, keepHover = false) {
    this.releasePointers(root, keepHover);
    if (this._focused && contains(root, this._focused)) {
      this.focusedElement = null;
    }
  }
  private releasePointers(root: UIElement, keepHover: boolean) {
    for (const [pointerId, state] of this._pointers) {
      if (state.captured && contains(root, state.captured)) {
        this.releasePointer(pointerId, state);
      }
      if (!keepHover) {
        state.hovered = state.hovered.filter((element) => !contains(root, element));
      }
    }
    if (this._activated && contains(root, this._activated)) {
      this.releaseActivated();
    }
  }
  /** Takes a pressed pointer from the element that has it */
  private releasePointer(
    pointerId: number,
    state: PointerState,
    pointerType: UIPointerEvent['pointerType'] = 'mouse'
  ) {
    const { captured } = state;
    state.captured = null;
    state.drag = null;
    if (captured) {
      this.updatePressed(captured);
      const event = new UIPointerEvent('pointercancel', captured, { x: NaN, y: NaN, pointerId, pointerType });
      // Also when it is not enabled any more, as well as what it is in, which may be dragged with it
      for (const element of getPath(captured)) {
        if (!event.propagationStopped) {
          event.currentTarget = element;
          element.onPointer(event);
          element.dispatchEvent('pointercancel', event);
        }
      }
    }
  }
  private invalidateText() {
    // Any element may show text
    forEach(this._root, (element) => element.invalidateLayout());
  }
}

const NO_THEME_STYLES: UIThemeStyles = { samples: [], named: 0 };

function attach(root: UIElement, document: Nullable<UIDocument>) {
  forEach(root, (element) => element._setDocument(document));
}

/** The file an element is in, as far as it is known */
function getInterface(element: UIElement, document: UIDocument) {
  for (let panel = element.parent; panel; panel = panel.parent) {
    if (panel instanceof UIInstance) {
      return panel.source;
    }
  }
  return getEngine().resourceManager.getAssetId(document) ?? '';
}

function getClassLabel(element: UIElement) {
  const name = getEngine().resourceManager.getClassByObject(element)?.name ?? element.constructor.name;
  return name.slice(name.lastIndexOf('/') + 1).replace(/^UI/, '');
}

/**
 * Makes an entry for each item of a list, and takes away those that are too many
 * @param isEdited - Whether to show what the list will look like, for there are no items
 */
function updateEntries(panel: UIPanel, isEdited: boolean) {
  const { itemSource, items } = panel;
  const count = !itemSource ? 0 : isEdited ? panel.previewItems : (items?.length ?? 0);
  if (count === 0 && panel._entries.length === 0) {
    return;
  }
  // Those that a script disposed or put elsewhere are made again
  const entries = panel._entries.filter((entry) => !entry.disposed && entry.parent === panel);
  panel._entries = entries;
  while (entries.length > count) {
    entries.pop()!.dispose();
  }
  for (let i = 0; i < count; i++) {
    const entry = i < entries.length ? entries[i] : new UIInstance();
    entry._itemIndex = i;
    if (typeof itemSource === 'string') {
      entry.source = itemSource;
    } else if (!entry.content) {
      entry._showElement(itemSource());
    }
    entry.data = isEdited ? null : items![i];
    if (i === entries.length) {
      entries.push(entry);
      panel.addChild(entry);
    }
  }
}

function forEach(element: UIElement, callback: (element: UIElement) => void) {
  callback(element);
  if (element instanceof UIPanel) {
    for (const child of element.children) {
      forEach(child, callback);
    }
  }
}

function updateTransforms(element: UIElement, parent: Nullable<Immutable<UITransform>>) {
  element._updateTransform(parent);
  if (element instanceof UIPanel) {
    for (const child of element.children) {
      updateTransforms(child, element.documentTransform);
    }
  }
}

function hitTest(element: UIElement, x: number, y: number, forDrop: boolean): Nullable<UIElement> {
  if (!element.visible || element.visibility === 'hitTestInvisible') {
    return null;
  }
  const local = element.documentToLocal(x, y);
  if (Number.isNaN(local.x)) {
    return null;
  }
  if (element instanceof UIPanel) {
    const clip = element.clipping ? element.clipRect : null;
    const isInside =
      !clip ||
      (local.x >= clip.x &&
        local.y >= clip.y &&
        local.x < clip.x + clip.width &&
        local.y < clip.y + clip.height);
    const children = isInside ? element.paintOrder : [];
    for (let i = children.length - 1; i >= 0; i--) {
      const hit = hitTest(children[i], x, y, forDrop);
      if (hit) {
        return hit;
      }
    }
  }
  const stops = element.interactive || element.draggable || (forDrop && element.dropTarget);
  return stops && element.visibility === 'visible' && element.hitTest(local.x, local.y) ? element : null;
}

/** The element a press drags: the first one among those that got it */
function findDragSource(press: UIPointerEvent): Nullable<UIElement> {
  const last = press.propagationStopped ? press.currentTarget : null;
  for (let element: Nullable<UIElement> = press.target; element; element = element.parent) {
    if (element.draggable && element.enabledInTree) {
      return element;
    }
    if (element === last) {
      break;
    }
  }
  return null;
}

/** Whether a finger on an element can move the content of something it is in */
function canScroll(element: Nullable<UIElement>) {
  return !!findInPath(
    element,
    (e) => e instanceof UIPanel && (e.scrollsByFinger(1, 0) || e.scrollsByFinger(0, 1))
  );
}

function contains(parent: UIElement, element: UIElement) {
  return !!findInPath(element, (e) => e === parent);
}

function findInPath(element: Nullable<UIElement>, match: (element: UIElement) => boolean) {
  while (element && !match(element)) {
    element = element.parent;
  }
  return element;
}

function getPath(element: Nullable<UIElement>) {
  const path: UIElement[] = [];
  for (; element; element = element.parent) {
    path.push(element);
  }
  return path;
}

function isFocusable(element: UIElement) {
  return element.focusable && element.enabledInTree && element.visibleInTree;
}

/**
 * Collects the elements that can have the focus and are not completely cut off.
 * @param scrolled - Also those that can be scrolled into view
 */
function collectFocusable(element: UIElement, clip: Nullable<UIRect>, out: UIElement[], scrolled = false) {
  if (!element.visible || !element.enabled) {
    return;
  }
  if (element.focusable && (!clip || !!intersect(element.documentBounds, clip))) {
    out.push(element);
  }
  if (element instanceof UIPanel) {
    if (element.clipping && !(scrolled && element.scrollable)) {
      const { x, y, width, height } = element.clipRect;
      const bounds = element.documentTransform.getBounds(x, y, width, height);
      clip = clip ? intersect(bounds, clip) : bounds;
      if (!clip) {
        return;
      }
    }
    for (const child of element.children) {
      if (element.isChildShown(child)) {
        collectFocusable(child, clip, out, scrolled);
      }
    }
  }
}

/** Elements in a container that can have the focus, or could after scrolling */
function collectInside(panel: UIPanel) {
  const result: UIElement[] = [];
  for (const child of panel.children) {
    collectFocusable(child, null, result, true);
  }
  return result;
}

/**
 * Finds the nearest element in a direction, among those that are at least partly beside the one the focus
 * comes from.
 * @param wrap - Find the one farthest in the opposite direction instead
 * @param bounds - Where the focus comes from
 */
function findNearest(
  from: UIElement,
  direction: UINavigationDirection,
  candidates: readonly UIElement[],
  wrap = false,
  bounds = from.documentBounds
) {
  const horizontal = direction === 'left' || direction === 'right';
  const sign = direction === 'right' || direction === 'down' ? 1 : -1;
  const source = getSides(bounds, horizontal);
  // The side facing the direction, counted along it
  const start = wrap ? -Infinity : sign > 0 ? source.end : -source.start;
  let best: Nullable<UIElement> = null;
  let bestPosition = Infinity;
  let bestOffset = Infinity;
  for (const candidate of candidates) {
    const sides = getSides(candidate.documentBounds, horizontal);
    const position = sign > 0 ? sides.start : -sides.end;
    const overlaps = sides.sideStart < source.sideEnd - 0.5 && sides.sideEnd > source.sideStart + 0.5;
    if (candidate === from || !overlaps || position < start - 0.1) {
      continue;
    }
    const offset = Math.hypot(sides.center - source.center, sides.sideCenter - source.sideCenter);
    if (position < bestPosition - 0.1 || (position < bestPosition + 0.1 && offset < bestOffset)) {
      best = candidate;
      bestPosition = position;
      bestOffset = offset;
    }
  }
  return best;
}

/**
 * Bounds of an element inside of what the containers around it show. While it is still being scrolled into
 * view, it counts as being at their edge.
 */
function getSeenBounds(element: UIElement): UIRect {
  const { x: elementX, y: elementY, width, height } = element.documentBounds;
  let left = elementX;
  let top = elementY;
  let right = left + width;
  let bottom = top + height;
  for (let panel = element.parent; panel; panel = panel.parent) {
    if (panel.clipping) {
      const { x, y, width: clipWidth, height: clipHeight } = panel.clipRect;
      const clip = panel.documentTransform.getBounds(x, y, clipWidth, clipHeight);
      left = Math.min(Math.max(left, clip.x), clip.x + clip.width);
      right = Math.min(Math.max(right, clip.x), clip.x + clip.width);
      top = Math.min(Math.max(top, clip.y), clip.y + clip.height);
      bottom = Math.min(Math.max(bottom, clip.y), clip.y + clip.height);
    }
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Moves the content of the first container that can be scrolled and is seen */
function scrollFirst(element: UIElement, deltaX: number, deltaY: number): boolean {
  if (!element.visible || !(element instanceof UIPanel)) {
    return false;
  }
  return (
    element.scrollBy(deltaX, deltaY) || element.children.some((child) => scrollFirst(child, deltaX, deltaY))
  );
}

function intersect(a: UIRect, b: UIRect): Nullable<UIRect> {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/** Extent along an axis and to the side of it */
function getSides({ x, y, width, height }: UIRect, horizontal: boolean) {
  const [start, size, sideStart, sideSize] = horizontal ? [x, width, y, height] : [y, height, x, width];
  return {
    start,
    end: start + size,
    center: start + size / 2,
    sideStart,
    sideEnd: sideStart + sideSize,
    sideCenter: sideStart + sideSize / 2
  };
}
