import type { GenericConstructor, IDisposable, Immutable, Nullable } from '@zephyr3d/base';
import { DRef, Observable, Vector2 } from '@zephyr3d/base';
import type { Texture2D } from '@zephyr3d/device';
import type { RuntimeScriptConfig } from '../app/runtimescript';
import { getRuntimeScriptProperties } from '../app/runtimescript';
import type { Locale } from '../text/locale';
import type { GlyphFont } from '../text/runtime/glyph_font';
import { SystemFont } from '../text/runtime/system_font';
import type { UIBindingInit } from './binding';
import { UIBinding } from './binding';
import { getUIDataScope } from './data_scope';
import type { UIDocument } from './document';
import type { UIElementEventMap, UINavigationDirection, UINavigationEvent, UIPointerEvent } from './events';
import type { UIInstance } from './instance';
import type { UIPainter } from './painter';
import type { UIShader } from './shader';
import type { UIThemeStyles } from './theme';
import { UIOverlaySlot, UIScriptSlot, UISlot } from './slot';
import type {
  UIImagePart,
  UIImageSource,
  UIProps,
  UIRect,
  UIShowEffect,
  UISize,
  UIVisibility
} from './types';
import { parseUIVector2, UITransform } from './types';

const NO_BINDINGS: readonly UIBinding[] = [];
const NO_SOUNDS: readonly string[] = [];
/** Size an element grows from and shrinks to with the zoom effect */
const ZOOM_SCALE = 0.75;
/** Where elements come from by effect */
const SIDES: Partial<Record<UIShowEffect, readonly [number, number]>> = {
  fromLeft: [-1, 0],
  fromRight: [1, 0],
  fromTop: [0, -1],
  fromBottom: [0, 1]
};

/**
 * Something shown in a user interface.
 *
 * Elements form a tree. Containers ({@link UIPanel}) place their children, in two steps: `measure`
 * tells how much space an element wants, then `arrange` tells it how much it got.
 *
 * To make a new kind of element, derive from this class or from any other element and override
 * {@link UIElement.measure}, {@link UIElement.paint}, {@link UIElement.hitTest} or
 * {@link UIElement.onPointer}. The elements that come with the engine are made in the same way.
 *
 * @public
 */
export class UIElement extends Observable<UIElementEventMap> implements IDisposable {
  private _name = '';
  private _parent: Nullable<UIPanel> = null;
  private _document: Nullable<UIDocument> = null;
  private _slot: UISlot;
  private _disposed = false;
  private _visibility: UIVisibility = 'visible';
  private _enabled = true;
  private _interactive = false;
  private _draggable = false;
  private _dropTarget = false;
  private _focusable = false;
  private readonly _focusTargets: Record<UINavigationDirection, string> = {
    up: '',
    down: '',
    left: '',
    right: ''
  };
  private _cursor = '';
  private _opacity = 1;
  private _width = 0;
  private _height = 0;
  private readonly _minSize = new Vector2(0, 0);
  private readonly _maxSize = new Vector2(0, 0);
  private readonly _translation = new Vector2(0, 0);
  private readonly _scale = new Vector2(1, 1);
  private readonly _pivot = new Vector2(0.5, 0.5);
  private _rotation = 0;
  private _hasRenderTransform = false;
  private _shader: Nullable<UIShader> = null;
  /** Values of style properties that were set, by name */
  private readonly _style: Map<string, unknown> = new Map();
  private _styleName = '';
  /** What the theme has for this element, null when it has to be asked again */
  private _themeStyles: Nullable<UIThemeStyles> = null;
  private _styleTextures: Nullable<Map<string, DRef<Texture2D>>> = null;
  /** Whether the sounds the element makes now were loaded, or are on their way */
  private _soundsLoaded = false;
  private _measured = false;
  private _measuredWidth = -1;
  private _measuredHeight = -1;
  private readonly _desiredSize: UISize = { width: 0, height: 0 };
  private _arranged = false;
  private readonly _rect: UIRect = { x: 0, y: 0, width: 0, height: 0 };
  private _angle = 0;
  private readonly _world = new UITransform();
  private _hovered = false;
  private _pressed = false;
  private _leaving = false;
  private _bindings = NO_BINDINGS;
  /**
   * Of the entry of a list, see {@link UIPanel.items}, and -1 for all other elements
   * @internal
   */
  _itemIndex = -1;
  /**
   * How far the element is there, from 0 to 1, while it appears or goes away
   * @internal
   */
  _presence = 1;
  constructor() {
    super();
    this._slot = new UISlot();
    this._slot._setElement(this);
  }
  /** Name to find the element by, see {@link UIDocument.get} */
  get name() {
    return this._name;
  }
  set name(value: string) {
    this._name = value ?? '';
  }
  /**
   * Name of the style the element gets from the theme, see {@link UITheme}. When empty, or for what that
   * style does not set, the element gets the style for all elements of its class.
   */
  get styleName() {
    return this._styleName;
  }
  set styleName(value: string) {
    value ??= '';
    if (value !== this._styleName) {
      this._styleName = value;
      this._themeChanged();
    }
  }
  /**
   * What keeps properties of the element the same as something in the {@link UIDocument.data}. They can be set
   * with objects like `{ property: 'text', source: 'Gold: {gold}' }`.
   */
  get bindings(): readonly UIBinding[] {
    return this._bindings;
  }
  set bindings(value: readonly (UIBinding | UIBindingInit)[]) {
    this._bindings.forEach((binding) => (binding._element = null));
    this._bindings = (value ?? []).map((item) => {
      // One that belongs to another element stays there
      const binding =
        item instanceof UIBinding && !item._element
          ? item
          : new UIBinding(item.property, item.source, item.twoWay);
      binding._element = this;
      return binding;
    });
    this._bindingsChanged();
  }
  /**
   * Keeps a property the same as something in the {@link UIDocument.data}.
   *
   * @example
   * ```ts
   * new UIText().bind('text', 'Gold: {gold}');
   * new UISlider().bind('value', '{volume}', true);
   * ```
   *
   * @param property - Name of the property. What it was bound to before is forgotten.
   * @param source - See {@link UIBinding.source}
   * @param twoWay - See {@link UIBinding.twoWay}
   */
  bind(property: string, source: string, twoWay = false): this {
    const others = this._bindings.filter((binding) => binding.property !== property);
    this.bindings = [...others, { property, source, twoWay }];
    return this;
  }
  /** Leaves a property as it is from now on */
  unbind(property: string): this {
    this.bindings = this._bindings.filter((binding) => binding.property !== property);
    return this;
  }
  /**
   * Position in the list of the item this element shows, or something it is in, see {@link UIPanel.items}.
   * -1 if it is in no list.
   */
  get itemIndex(): number {
    return this.getEntry()?._itemIndex ?? -1;
  }
  /** The item this element shows, or something it is in, see {@link UIPanel.items}. Null if there is none. */
  get item(): any {
    return this.getEntry()?._ownData ?? null;
  }
  private getEntry(): Nullable<UIPanel> {
    let element: Nullable<UIElement> = this as UIElement;
    while (element && element._itemIndex < 0) {
      element = element._parent;
    }
    return element as Nullable<UIPanel>;
  }
  /** The container the element is in */
  get parent() {
    return this._parent;
  }
  /** The document the element is in */
  get document() {
    return this._document;
  }
  get disposed() {
    return this._disposed;
  }
  /**
   * How the container places this element. The class depends on the container and changes when the
   * element moves to a container of another kind.
   */
  get slot(): UISlot {
    return this._slot;
  }
  set slot(slot: UISlot) {
    if (slot !== this._slot) {
      this._slot._setElement(null);
      this._slot = slot;
      slot._setElement(this);
      this.invalidateLayout();
    }
  }
  /** Sets several properties at once */
  set(props: UIProps<this>): this {
    return Object.assign(this, props);
  }
  /**
   * Whether the element takes space, is drawn and gets input. While a document is open, elements appear and
   * go away with their {@link UIElement.showEffect}. Until that is over an element is still drawn and keeps
   * its space, but gets no input any more.
   */
  get visibility() {
    return this._visibility;
  }
  set visibility(value: UIVisibility) {
    if (value !== this._visibility) {
      const collapsed = value === 'collapsed' || this._visibility === 'collapsed';
      const wasVisible = this.visible;
      this._visibility = value;
      if (this.visible !== wasVisible) {
        this._document?._visibilityChanged(this);
      }
      if (collapsed) {
        this.invalidateLayout();
      } else {
        this._document?._transformChanged();
      }
    }
  }
  /** Whether the element is drawn. Hiding it this way makes it take no space. */
  get visible() {
    return this._visibility !== 'collapsed' && this._visibility !== 'hidden';
  }
  set visible(value: boolean) {
    if (value !== this.visible) {
      this.visibility = value ? 'visible' : 'collapsed';
    }
  }
  /** Whether this element and everything it is in are {@link UIElement.visible} */
  get visibleInTree(): boolean {
    const { _parent: parent } = this;
    return this.visible && (!parent || (parent.isChildShown(this) && parent.visibleInTree));
  }
  /** Makes the element visible. Resolves when it is there, see {@link UIElement.showEffect}. */
  show(): Promise<void> {
    this.visible = true;
    return this.whenShown();
  }
  /**
   * Hides the element, so that it takes no space. Resolves when it is gone, see
   * {@link UIElement.showEffect}. To get rid of it afterwards: `await toast.hide(); toast.dispose();`
   */
  hide(): Promise<void> {
    this.visible = false;
    return this.whenShown();
  }
  private whenShown() {
    return new Promise<void>((resolve) => {
      if (this._document) {
        this._document._transitions.whenDone(this, resolve);
      } else {
        resolve();
      }
    });
  }
  /**
   * How the element appears and goes away with everything in it: when its document is opened and closed, when
   * {@link UIElement.visibility} changes, and when it is put into an open document. Taking it out of its
   * container removes it at once.
   */
  get showEffect() {
    return this.getStyle<UIShowEffect>('showEffect', 'none');
  }
  set showEffect(value: UIShowEffect) {
    this.setStyle('showEffect', value);
  }
  /** Seconds the element takes to appear, and to go away */
  get showDuration() {
    return this.getStyle('showDuration', 0.2);
  }
  set showDuration(value: number) {
    this.setStyle('showDuration', Math.max(0, value || 0));
  }
  /** Seconds before the element begins to appear, so that one comes after the other. It goes away at once. */
  get showDelay() {
    return this.getStyle('showDelay', 0);
  }
  set showDelay(value: number) {
    this.setStyle('showDelay', Math.max(0, value || 0));
  }
  /** How far from its place the element comes from when {@link UIElement.showEffect} is one of the sides */
  get showDistance() {
    return this.getStyle('showDistance', 200);
  }
  set showDistance(value: number) {
    this.setStyle('showDistance', Math.max(0, value || 0));
  }
  /** Elements that are not enabled, or in one that is not, get no pointer events and no focus */
  get enabled() {
    return this._enabled;
  }
  set enabled(value: boolean) {
    if (!!value !== this._enabled) {
      this._enabled = !!value;
      this._document?._enabledChanged(this);
      this.invalidatePaint();
    }
  }
  /** Whether this element and everything it is in are enabled */
  get enabledInTree(): boolean {
    return this._enabled && (this._parent?.enabledInTree ?? true);
  }
  /**
   * Whether pointers stop at this element. Those that are not let clicks through to what is behind
   * them, such as the game.
   */
  get interactive() {
    return this._interactive;
  }
  set interactive(value: boolean) {
    this._interactive = !!value;
  }
  /**
   * Whether the element can be dragged with the mouse or a finger and dropped on a
   * {@link UIElement.dropTarget}. Pointers stop at it. It gets `dragstart` when the pointer moves while it is
   * pressed, then `dragmove` and `dragend`, see {@link UIDragEvent}.
   *
   * In a container that is scrolled with a finger, the finger has to rest on the element for a moment, or
   * go another way than the content.
   */
  get draggable() {
    return this._draggable;
  }
  set draggable(value: boolean) {
    this._draggable = !!value;
  }
  /**
   * Whether elements can be dropped on this one. It gets `dragenter`, `dragover`, `dragleave` and `drop`, see
   * {@link UIDragEvent}. Pointers stop at it only while something is dragged.
   */
  get dropTarget() {
    return this._dropTarget;
  }
  set dropTarget(value: boolean) {
    this._dropTarget = !!value;
  }
  /** Whether the element can be reached with the keyboard or a gamepad */
  get focusable() {
    return this._focusable;
  }
  set focusable(value: boolean) {
    this._focusable = !!value;
  }
  /**
   * Name of the element that gets the focus when it leaves this one upwards, the nearest one there when
   * empty. Of a container, the one that gets it when it leaves the container. The first element in it that
   * can have the focus is taken when it can not itself.
   */
  get focusUp() {
    return this._focusTargets.up;
  }
  set focusUp(value: string) {
    this._focusTargets.up = value ?? '';
  }
  /** Name of the element that gets the focus downwards, see {@link UIElement.focusUp} */
  get focusDown() {
    return this._focusTargets.down;
  }
  set focusDown(value: string) {
    this._focusTargets.down = value ?? '';
  }
  /** Name of the element that gets the focus to the left, see {@link UIElement.focusUp} */
  get focusLeft() {
    return this._focusTargets.left;
  }
  set focusLeft(value: string) {
    this._focusTargets.left = value ?? '';
  }
  /** Name of the element that gets the focus to the right, see {@link UIElement.focusUp} */
  get focusRight() {
    return this._focusTargets.right;
  }
  set focusRight(value: string) {
    this._focusTargets.right = value ?? '';
  }
  /** Name of the element that gets the focus in a direction, see {@link UIElement.focusUp} */
  getFocusTarget(direction: UINavigationDirection) {
    return this._focusTargets[direction];
  }
  /** CSS mouse cursor over the element, that of the parent when empty */
  get cursor() {
    return this._cursor;
  }
  set cursor(value: string) {
    this._cursor = value ?? '';
  }
  /** Opacity of the element with everything in it, from 0 to 1 */
  get opacity() {
    return this._opacity;
  }
  set opacity(value: number) {
    if (value !== this._opacity) {
      this._opacity = value;
      this.invalidatePaint();
    }
  }
  /** Width the element asks its container for, 0 to take it from the content */
  get width() {
    return this._width;
  }
  set width(value: number) {
    this._width = Math.max(0, value || 0);
    this.invalidateLayout();
  }
  /** Height the element asks its container for, 0 to take it from the content */
  get height() {
    return this._height;
  }
  set height(value: number) {
    this._height = Math.max(0, value || 0);
    this.invalidateLayout();
  }
  /** Smallest width and height the element asks for */
  get minSize(): Immutable<Vector2> {
    return this._minSize;
  }
  set minSize(value: number | ArrayLike<number>) {
    this._minSize.set(parseUIVector2(value));
    this.invalidateLayout();
  }
  /** Largest width and height the element asks for, 0 for no limit */
  get maxSize(): Immutable<Vector2> {
    return this._maxSize;
  }
  set maxSize(value: number | ArrayLike<number>) {
    this._maxSize.set(parseUIVector2(value));
    this.invalidateLayout();
  }
  /** Moves the element without affecting the layout */
  get translation(): Immutable<Vector2> {
    return this._translation;
  }
  set translation(value: number | ArrayLike<number>) {
    this._translation.set(parseUIVector2(value));
    this.renderTransformChanged();
  }
  /** Turns the element without affecting the layout, in degrees, clockwise */
  get rotation() {
    return this._rotation;
  }
  set rotation(value: number) {
    this._rotation = value;
    this.renderTransformChanged();
  }
  /** Scales the element without affecting the layout */
  get scale(): Immutable<Vector2> {
    return this._scale;
  }
  set scale(value: number | ArrayLike<number>) {
    this._scale.set(parseUIVector2(value));
    this.renderTransformChanged();
  }
  /** Point the element is turned and scaled around, as a fraction of its size */
  get pivot(): Immutable<Vector2> {
    return this._pivot;
  }
  set pivot(value: number | ArrayLike<number>) {
    this._pivot.set(parseUIVector2(value));
    this.renderTransformChanged();
  }
  /** Opacity the element and what is in it are drawn with */
  get paintOpacity() {
    return this._opacity;
  }
  /** Colors what the element draws, not what is in it. Several elements can share one. */
  get shader() {
    return this._shader;
  }
  set shader(shader: Nullable<UIShader>) {
    if (shader !== this._shader) {
      this._shader = shader;
      this.invalidatePaint();
    }
  }
  /** Size the element asked for in the last layout */
  get desiredSize(): Immutable<UISize> {
    return this._desiredSize;
  }
  /** Place in the container, in its units, from the last layout; without rotation and scale */
  get rect(): Immutable<UIRect> {
    return this._rect;
  }
  /** Width from the last layout */
  get actualWidth() {
    return this._rect.width;
  }
  /** Height from the last layout */
  get actualHeight() {
    return this._rect.height;
  }
  /** From the units of this element to those of the document, from the last layout */
  get documentTransform(): Immutable<UITransform> {
    return this._world;
  }
  /** Smallest upright rectangle around the element in the units of the document */
  get documentBounds(): UIRect {
    return this._world.getBounds(0, 0, this._rect.width, this._rect.height);
  }
  /** Converts a position in the document to one in this element */
  documentToLocal(x: number, y: number): { x: number; y: number } {
    const out = { x: NaN, y: NaN };
    this._world.inverseTransformPoint(x, y, out);
    return out;
  }
  /** Whether a mouse is over the element, or over something in it */
  get hovered() {
    return this._hovered;
  }
  /** Whether a pointer, a key or a gamepad button is pressed on the element, or on something in it */
  get pressed() {
    return this._pressed;
  }
  /** Whether the element has the focus */
  get focused() {
    return this._document?.focusedElement === this;
  }
  /** Gives the focus to this element, so that it gets input from the keyboard and gamepads */
  focus() {
    if (this._document) {
      this._document.focusedElement = this;
    }
  }
  /** Takes the element out of its container. It can be put into another one. */
  remove() {
    this._parent?.removeChild(this);
    return this;
  }
  dispose() {
    if (!this._disposed) {
      this.remove();
      this.dispatchEvent('dispose');
      this.onDispose();
      this._disposed = true;
    }
  }

  // To override

  /**
   * Tells how much space the content of the element needs. {@link UIElement.width} and the other size
   * properties are applied to the result.
   *
   * @param availableWidth - Width the container can give, Infinity when there is no limit. Text breaks
   * its lines to fit in it.
   * @param availableHeight - Height the container can give, Infinity when there is no limit
   */
  measure(_availableWidth: number, _availableHeight: number): UISize {
    return { width: 0, height: 0 };
  }
  /** Called with the space the element got. Containers place their children in it. */
  arrange(_width: number, _height: number): void {}
  /** Draws the element, before its children are drawn */
  paint(_painter: UIPainter): void {}
  /**
   * Whether a pointer is on the element. Override it for other shapes than rectangles.
   *
   * @param x - Position in the units of the element, from its top left corner
   * @param y - Position in the units of the element, from its top left corner
   */
  hitTest(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this._rect.width && y < this._rect.height;
  }
  /** Called when a pointer event gets to the element, before the listeners are */
  onPointer(_ev: UIPointerEvent): void {}
  /**
   * Called for a direction given with the keyboard or a gamepad while the focus is on this element or on
   * something in it. Return true if the element took care of it; false lets the parents have it, and in
   * the end moves the focus to the nearest element in that direction.
   */
  navigate(_ev: UINavigationEvent): boolean {
    return false;
  }
  /**
   * Called for keys that go down and up while the focus is on this element or on something in it, before
   * they move the focus or press buttons. Return true if the element used the key; it also prevents what the
   * browser does with it, if that is not wanted.
   */
  onKey(_ev: KeyboardEvent): boolean {
    return false;
  }
  /**
   * Called when Escape or the B button of a gamepad is pressed while the focus is on this element or on
   * something in it. Return true if that ended something here, so that the menu stays open.
   */
  onCancel(): boolean {
    return false;
  }
  /** Called when the focus came here with the Tab key, which goes on typing in text fields */
  onTabFocus(): void {}
  /** Called when the hovered, pressed, focused or enabled state changes */
  onStateChanged(): void {}
  /**
   * Called in every frame after {@link UIElement.requestUpdate}, until it returns false.
   * For animations.
   *
   * @param deltaTime - Seconds since the last frame
   */
  update(_deltaTime: number): boolean {
    return false;
  }
  /**
   * Called after the element became part of a document, but not while it is edited, see
   * {@link UIDocument.designMode}. A good place to start an animation.
   */
  protected onAttached(): void {}
  /** Called before the element stops being part of a document, if {@link UIElement.onAttached} was */
  protected onDetached(): void {}
  protected onDispose() {
    for (const texture of this._styleTextures?.values() ?? []) {
      texture.dispose();
    }
    this._styleTextures = null;
  }

  // For derived classes

  /** To call when something changed that affects the size of the element or the places of its children */
  invalidateLayout() {
    let element: Nullable<UIElement> = this as UIElement;
    while (element) {
      element._measured = false;
      element._arranged = false;
      element = element._parent;
    }
    this._document?._layoutChanged();
  }
  /** To call when the element should look different */
  invalidatePaint() {
    this._document?._paintChanged();
  }
  /** Asks for {@link UIElement.update} to be called in every frame, starting with the next one */
  requestUpdate() {
    this._document?._requestUpdate(this);
  }
  /**
   * Reads a style property: the value set on this element, or else that of the theme, or else the default.
   *
   * Style properties remember whether they were set. Only those that were are saved.
   */
  getStyle<T>(name: string, defaultValue: T): T {
    const { _style: style } = this;
    if (style.has(name)) {
      return style.get(name) as T;
    }
    for (const sample of this.getThemeStyles()?.samples ?? []) {
      if (sample._style.has(name)) {
        return sample._style.get(name) as T;
      }
    }
    return defaultValue;
  }
  /**
   * Reads a style property that belongs to others, such as the region to the image it is in. It counts as
   * not set when one of those is set closer to this element: a button with an image of its own shows neither
   * the region nor the image for the pressed state that the theme has for all buttons.
   *
   * @param owners - The style properties it belongs to
   * @param keepNamed - Whether to use it all the same when it comes from the style with the
   * {@link UIElement.styleName}, for what is chosen independently of the owners, such as a tint
   */
  protected getPartStyle<T>(name: string, owners: readonly string[], defaultValue: T, keepNamed = false): T {
    let distance = this.getStyleDistance(name);
    if (keepNamed && distance <= (this._themeStyles?.named ?? 0)) {
      distance = 0;
    }
    return owners.some((owner) => this.getStyleDistance(owner) < distance)
      ? defaultValue
      : this.getStyle(name, defaultValue);
  }
  /** 0 for a style property set on this element, more for one of the theme, Infinity when it is not set */
  private getStyleDistance(name: string) {
    if (this._style.has(name)) {
      return 0;
    }
    const index = this.getThemeStyles()?.samples.findIndex((sample) => sample._style.has(name)) ?? -1;
    return index < 0 ? Infinity : index + 1;
  }
  private getThemeStyles() {
    return (this._themeStyles ??= this._document?._getThemeStyles(this) ?? null);
  }
  /** Sets a style property */
  setStyle(name: string, value: unknown, affects: 'paint' | 'layout' = 'paint') {
    if (this._style.has(name) && sameStyle(this._style.get(name), value)) {
      return;
    }
    this._style.set(name, value);
    this._soundsLoaded = false;
    this.retainStyleTexture(name, value);
    if (affects === 'layout') {
      this.invalidateLayout();
    } else {
      this.invalidatePaint();
    }
  }
  /** Whether a style property was set on this element */
  isStyleSet(name: string) {
    return this._style.has(name);
  }
  /** Returns a style property to its default */
  resetStyle(name: string) {
    if (this._style.delete(name)) {
      this._soundsLoaded = false;
      this.retainStyleTexture(name, null);
      this.invalidateLayout();
    }
  }
  /** Loads the sounds the element makes, so that they are heard at once. To call when it is drawn. */
  protected loadSounds() {
    if (!this._soundsLoaded) {
      this._soundsLoaded = true;
      for (const name of this._soundNames) {
        this._document?._loadSound(this.getStyle(name, ''));
      }
    }
  }
  /**
   * Gets the texture of an image, or null while it is loading. The layout is updated when it is there.
   * Of an image atlas, this is the texture all of its images are in; see {@link UIElement.getImage}.
   */
  protected getTexture(source: UIImageSource): Nullable<Texture2D> {
    return this.getImage(source)?.texture ?? null;
  }
  /**
   * Gets an image, or null while it is loading. The layout is updated when it is there.
   *
   * @param source - The image, or an image atlas
   * @param region - Name of the region of the atlas to get, all of it when empty
   * @returns What to draw with {@link UIPainter.drawBox}. Also null if the atlas has no such region.
   */
  protected getImage(source: UIImageSource, region = ''): Nullable<UIImagePart> {
    return typeof source === 'string'
      ? source
        ? (this._document?._getImage(source, region, this) ?? null)
        : null
      : source && !source.disposed
        ? { texture: source, region: null }
        : null;
  }
  /**
   * Gets the fonts for some text by preference: a font file, that of the document or the project when
   * none is given, then the fonts of the system.
   */
  protected getFonts(font = '', family = '', weight = 400, italic = false): GlyphFont[] {
    return (
      this._document?._getFonts(font, family, weight, italic, this) ?? [
        SystemFont.get({ family, weight, italic })
      ]
    );
  }

  // For the framework

  /** @internal */
  _setParent(parent: Nullable<UIPanel>) {
    this._parent = parent;
  }
  /** @internal */
  _setDocument(document: Nullable<UIDocument>) {
    if (document !== this._document) {
      if (this._document) {
        if (!this._document.designMode) {
          this.onDetached();
        }
        this._document._elementRemoved(this);
        this._hovered = this._pressed = this._leaving = false;
        this._presence = 1;
      }
      this._document = document;
      this._themeStyles = null;
      this._soundsLoaded = false;
      if (this._usesData) {
        document?._bindingsChanged();
      }
      if (document && !document.designMode) {
        this.onAttached();
      }
    }
  }
  /**
   * Whether there is something to do for the element when the data change
   * @internal
   */
  get _usesData() {
    return this._bindings.length > 0;
  }
  /**
   * Brings texts that are in the language files up to date
   *
   * @param isEdited - Whether to show the names of the values in them, for there are no data
   * @internal
   */
  _updateTexts(_locale: Locale, _isEdited: boolean) {}
  /**
   * Whether it shows nothing before a script gives any data
   * @internal
   */
  get _isWaitingForData() {
    return this._bindings.length > 0 && !getUIDataScope(this).hasData;
  }
  /**
   * Everything is shown in another language
   * @internal
   */
  _localeChanged() {
    this._themeChanged();
  }
  /** @internal */
  _bindingsChanged() {
    this.off('change', this.writeBindings, this);
    this.off('commit', this.refreshBindings, this);
    if (this._bindings.some(({ twoWay }) => twoWay)) {
      this.on('change', this.writeBindings, this);
      this.on('commit', this.refreshBindings, this);
    }
    this._document?._bindingsChanged();
  }
  private writeBindings() {
    this._bindings.forEach((binding) => binding._writeBack(this));
  }
  private refreshBindings() {
    this._bindings.forEach((binding) => binding._refresh());
  }
  /** @internal */
  _themeChanged() {
    this._themeStyles = null;
    this._soundsLoaded = false;
    this.invalidateLayout();
  }
  /**
   * The style properties that are sounds, each with one for the cue of a sound bank, such as `clickSound` and
   * `clickSoundCue`. An element that has any is the one that is heard when something in it is used.
   * @internal
   */
  get _soundNames(): readonly string[] {
    return NO_SOUNDS;
  }
  /**
   * Makes one of its sounds, if there is one
   *
   * @param name - One of {@link UIElement._soundNames}, others are ignored
   * @param isPress - Whether the user pressed something, and did not only move the mouse
   * @internal
   */
  _makeSound(name: string, isPress = true) {
    const path = this._soundNames.includes(name) ? this.getStyle(name, '') : '';
    if (path) {
      this._document?._playSound(path, this.getPartStyle(`${name}Cue`, [name], ''), isPress);
    }
  }
  /**
   * Loads what the element made of a file again
   * @returns Whether it uses the file
   * @internal
   */
  _reloadAsset(_path: string): boolean {
    return false;
  }
  /** @internal */
  _setState(state: 'hovered' | 'pressed', on: boolean) {
    const key = `_${state}` as const;
    if (this[key] !== on) {
      this[key] = on;
      this.onStateChanged();
    }
  }
  /**
   * Textures that were given to the element and not loaded by its document
   * @internal
   */
  _getStyleTextures(): Texture2D[] {
    return [...(this._styleTextures?.values() ?? [])].map((texture) => texture.get()).filter((t) => !!t);
  }
  /** @internal */
  _measure(availableWidth: number, availableHeight: number): UISize {
    if (
      this._measured &&
      availableWidth === this._measuredWidth &&
      availableHeight === this._measuredHeight
    ) {
      return this._desiredSize;
    }
    this._measured = true;
    this._measuredWidth = availableWidth;
    this._measuredHeight = availableHeight;
    // What is measured for another space has to be placed again even if the size stays the same
    this._arranged = false;
    const desired = this._desiredSize;
    if (this._isCollapsed) {
      desired.width = desired.height = 0;
      return desired;
    }
    const maxWidth = this._maxSize.x || Infinity;
    const maxHeight = this._maxSize.y || Infinity;
    const content = this.measure(
      this._width || Math.min(Math.max(availableWidth, this._minSize.x), maxWidth),
      this._height || Math.min(Math.max(availableHeight, this._minSize.y), maxHeight)
    );
    desired.width = Math.max(Math.min(this._width || content.width, maxWidth), this._minSize.x);
    desired.height = Math.max(Math.min(this._height || content.height, maxHeight), this._minSize.y);
    return desired;
  }
  /** @internal */
  _arrange(x: number, y: number, width: number, height: number, angle: number) {
    const rect = this._rect;
    width = Math.max(0, width);
    height = Math.max(0, height);
    const resized = width !== rect.width || height !== rect.height;
    rect.x = x;
    rect.y = y;
    rect.width = width;
    rect.height = height;
    this._angle = angle;
    if (resized || !this._arranged) {
      this._arranged = true;
      if (!this._isCollapsed) {
        this.arrange(width, height);
      }
    }
  }
  /** @internal */
  _updateTransform(parent: Nullable<Immutable<UITransform>>) {
    const { x, y, width, height } = this._rect;
    const world = this._world;
    if (parent) {
      world.copyFrom(parent).translate(x, y);
    } else {
      world.set(1, 0, 0, 1, x, y);
    }
    const { showEffect } = this._presence < 1 ? this : { showEffect: 'none' as const };
    if (showEffect !== 'none' && showEffect !== 'fade') {
      const distance = 1 - easeInOut(this._presence);
      const [x, y] = SIDES[showEffect] ?? [0, 0];
      const scale = showEffect === 'zoom' ? 1 - (1 - ZOOM_SCALE) * distance : 1;
      world
        .translate(width * 0.5, height * 0.5)
        .translate(x * distance * this.showDistance, y * distance * this.showDistance)
        .scale(scale)
        .translate(-width * 0.5, -height * 0.5);
    }
    if (this._angle !== 0) {
      world
        .translate(width * 0.5, height * 0.5)
        .rotate(this._angle)
        .translate(-width * 0.5, -height * 0.5);
    }
    if (this._hasRenderTransform) {
      const pivotX = width * this._pivot.x;
      const pivotY = height * this._pivot.y;
      world
        .translate(pivotX + this._translation.x, pivotY + this._translation.y)
        .rotate(this._rotation)
        .scale(this._scale.x, this._scale.y)
        .translate(-pivotX, -pivotY);
    }
  }
  /** @internal */
  get _isTransformed() {
    return (
      this._hasRenderTransform ||
      this._angle !== 0 ||
      (this._presence < 1 && !['none', 'fade'].includes(this.showEffect))
    );
  }
  /**
   * Whether the element is drawn, also while it goes away
   * @internal
   */
  get _isDrawn() {
    return this._leaving || this.visible;
  }
  /**
   * Whether the element takes no space, which it still does while it goes away
   * @internal
   */
  get _isCollapsed() {
    return this._visibility === 'collapsed' && !this._leaving;
  }
  /**
   * Opacity from the effect the element appears with
   * @internal
   */
  get _showOpacity() {
    return this._presence < 1 && this.showEffect !== 'none' ? easeInOut(this._presence) : 1;
  }
  /** @internal */
  _setPresence(presence: number) {
    if (presence !== this._presence) {
      this._presence = presence;
      this._document?._transformChanged();
    }
  }
  /** @internal */
  _setLeaving(leaving: boolean) {
    this._leaving = leaving;
    this.invalidateLayout();
  }
  private renderTransformChanged() {
    this._hasRenderTransform =
      this._translation.x !== 0 ||
      this._translation.y !== 0 ||
      this._rotation !== 0 ||
      this._scale.x !== 1 ||
      this._scale.y !== 1;
    this._document?._transformChanged();
  }
  private retainStyleTexture(name: string, value: unknown) {
    this._styleTextures?.get(name)?.dispose();
    this._styleTextures?.delete(name);
    if (value && typeof value === 'object' && (value as Texture2D).isTexture2D?.()) {
      (this._styleTextures ??= new Map()).set(name, new DRef(value as Texture2D));
    }
  }
}

/**
 * What happens when the focus would leave a container.
 *
 * - `leave`: it goes to the nearest element outside.
 * - `stop`: it stays where it is.
 * - `wrap`: it comes back in on the opposite side.
 *
 * @public
 */
export type UIFocusEdge = 'leave' | 'stop' | 'wrap';

/**
 * An element that holds others and places them.
 *
 * To place children in a new way, derive from this class and override {@link UIPanel.measure} and
 * {@link UIPanel.arrange}, using {@link UIPanel.measureChild} and {@link UIPanel.arrangeChild}. Children
 * can go anywhere, in any size and at any angle. Properties of each child, such as its angle in a
 * circle, go into a class derived from {@link UISlot}, see {@link UIPanel.slotClass}.
 *
 * @public
 */
export class UIPanel<S extends UISlot = UISlot> extends UIElement {
  private readonly _children: UIElement[] = [];
  private _clipping = false;
  private _focusEdge: UIFocusEdge = 'leave';
  private _items: Nullable<readonly unknown[]> = null;
  private _itemSource: string | (() => UIElement) = '';
  private _previewItems = 3;
  /**
   * The {@link UIInstance.data}
   * @internal
   */
  _ownData: unknown = null;
  /** @internal */
  _entries: readonly UIInstance[] = [];
  /** Class with the properties this container has for each child */
  get slotClass(): new () => S {
    return UISlot as new () => S;
  }
  get children(): readonly UIElement[] {
    return this._children;
  }
  /** Children that take part in the layout: all that are not collapsed */
  get layoutChildren(): UIElement[] {
    return this._children.filter((child) => !child._isCollapsed);
  }
  /** Whether what children draw outside of this element is cut off */
  get clipping() {
    return this._clipping;
  }
  set clipping(value: boolean) {
    this._clipping = !!value;
    this.invalidatePaint();
  }
  /** What happens when keys or a gamepad would move the focus out of this container */
  get focusEdge() {
    return this._focusEdge;
  }
  set focusEdge(value: UIFocusEdge) {
    this._focusEdge = value;
  }
  /**
   * The interface that shows one of the {@link UIPanel.items}, a `.zui` file. Its elements are bound to the item:
   * `{count}` is that of the item. For interfaces made by scripts it can be a function that makes an element, which
   * is called for each entry. That is not saved.
   */
  get itemSource(): string | (() => UIElement) {
    return this._itemSource;
  }
  set itemSource(value: string | (() => UIElement)) {
    value ??= '';
    if (value !== this._itemSource) {
      if (typeof value !== typeof this._itemSource || typeof value === 'function') {
        this._entries.forEach((entry) => entry.dispose());
        this._entries = [];
      }
      this._itemSource = value;
      this.document?._bindingsChanged();
    }
  }
  /**
   * A list to show, with a {@link UIInstance} of the {@link UIPanel.itemSource} for each item. They come after
   * the other children and are kept up to date when the list or something in it changes, so it is enough to
   * set it once, or to bind it. The one for the first item goes on to show the item that is first then.
   *
   * {@link UIElement.item} and {@link UIElement.itemIndex} tell which one an element belongs to.
   */
  get items(): Nullable<readonly any[]> {
    return this._items;
  }
  set items(value: Nullable<readonly any[]>) {
    if (value && !Array.isArray(value)) {
      throw new Error('items takes an array');
    }
    this._items = value ?? null;
  }
  /** The elements made for the {@link UIPanel.items}. They are the last ones of the children. */
  get entries(): readonly UIInstance[] {
    return this._entries;
  }
  /** How many empty entries the editor shows, where there is no list yet */
  get previewItems() {
    return this._previewItems;
  }
  set previewItems(value: number) {
    this._previewItems = Math.max(0, Math.round(value) || 0);
  }
  /** @internal */
  override get _usesData() {
    return super._usesData || !!this._itemSource || this._entries.length > 0;
  }
  /**
   * Puts an element into this container.
   *
   * @param child - The element. It is taken out of the container it is in.
   * @param slot - Properties of {@link UIPanel.slotClass} to set
   * @returns The element
   */
  addChild<T extends UIElement>(child: T, slot?: UIProps<S>): T {
    return this.insertChild(child, this._children.length, slot);
  }
  /**
   * Puts an element into this container, before the one at an index. What is made for the
   * {@link UIPanel.items} stays behind it.
   */
  insertChild<T extends UIElement>(child: T, index: number, slot?: UIProps<S>): T {
    for (let p: Nullable<UIElement> = this; p; p = p.parent) {
      if (p === child) {
        throw new Error('UIPanel: an element can not be put into itself');
      }
    }
    const isNew = child.document !== this.document;
    const old = child.parent === this ? this._children.indexOf(child) : -1;
    if (old >= 0 && old < index) {
      index--;
    }
    child.remove();
    const entries = child._itemIndex < 0 ? this._entries.filter((entry) => entry.parent === this).length : 0;
    this._children.splice(Math.min(Math.max(index, 0), this._children.length - entries), 0, child);
    child._setParent(this);
    if (child.slot.constructor !== this.slotClass) {
      child.slot = this.adoptSlot(child.slot);
    }
    if (slot) {
      Object.assign(child.slot, slot);
    }
    setDocument(child, this.document);
    if (isNew) {
      this.document?._elementAdded(child);
    }
    this.invalidateLayout();
    return child;
  }
  /** Takes an element out of this container, without disposing it */
  removeChild(child: UIElement) {
    const index = this._children.indexOf(child);
    if (index >= 0) {
      setDocument(child, null);
      this._children.splice(index, 1);
      child._setParent(null);
      this.invalidateLayout();
    }
    return child;
  }
  /** Disposes all elements in this container */
  clearChildren() {
    for (const child of [...this._children]) {
      child.dispose();
    }
  }
  /** Finds the first element with a name in this one, but not in {@link UIPanel.isolated} containers in it */
  find(name: string): Nullable<UIElement> {
    for (const child of this._children) {
      const found =
        child.name === name ? child : child instanceof UIPanel && !child.isolated ? child.find(name) : null;
      if (found) {
        return found;
      }
    }
    return null;
  }

  // To override

  /**
   * Whether what is in the container is kept apart from what is outside: names are only found through the
   * container itself, and toggles with the same group on both sides have nothing to do with each other.
   */
  get isolated() {
    return false;
  }
  /** Whether a child is seen, as far as that depends on this container */
  isChildShown(_child: UIElement) {
    return true;
  }
  /** The children in the order they are drawn, the last on top */
  get paintOrder(): readonly UIElement[] {
    return this._children;
  }
  /** The part of the element children are seen in while {@link UIPanel.clipping} is on: all of it */
  get clipRect(): UIRect {
    return { x: 0, y: 0, width: this.actualWidth, height: this.actualHeight };
  }
  /**
   * Whether children that are cut off can be brought into view with {@link UIPanel.reveal}. The focus can
   * then move on to them.
   */
  get scrollable() {
    return false;
  }
  /** Brings something in the container into view, such as the element that got the focus */
  reveal(_element: UIElement): void {}
  /**
   * Moves what is in the container, as the wheel does.
   *
   * @returns Whether anything moved. If not, the containers around this one are asked.
   */
  scrollBy(_deltaX: number, _deltaY: number): boolean {
    return false;
  }
  /**
   * Whether a finger that moves this way moves what is in the container. Elements in it can then be dragged
   * only after the finger rested on them.
   */
  scrollsByFinger(_deltaX: number, _deltaY: number): boolean {
    return false;
  }
  /** Children overlap in the whole container by default */
  measure(availableWidth: number, availableHeight: number): UISize {
    const size = { width: 0, height: 0 };
    for (const child of this.layoutChildren) {
      const { width, height } = this.measureChild(child, availableWidth, availableHeight);
      size.width = Math.max(size.width, width);
      size.height = Math.max(size.height, height);
    }
    return size;
  }
  arrange(width: number, height: number): void {
    for (const child of this.layoutChildren) {
      this.arrangeChild(child, 0, 0, width, height);
    }
  }
  /**
   * Makes a slot for a child that comes with one of another class.
   * @param slot - The slot the child has
   */
  protected adoptSlot(slot: UISlot): S {
    const result = new this.slotClass();
    if (slot instanceof UIScriptSlot) {
      applyScriptProps(result, slot.config);
    } else if (slot instanceof UIOverlaySlot && result instanceof UIOverlaySlot) {
      result.padding = slot.padding;
      result.hAlign = slot.hAlign;
      result.vAlign = slot.vAlign;
    }
    return result;
  }

  // For derived classes

  /**
   * Gets the size a child wants.
   * @param availableWidth - Width it can have at most, Infinity for no limit
   * @param availableHeight - Height it can have at most, Infinity for no limit
   */
  protected measureChild(
    child: UIElement,
    availableWidth: number,
    availableHeight: number
  ): Immutable<UISize> {
    return child._measure(Math.max(0, availableWidth), Math.max(0, availableHeight));
  }
  /**
   * Places a child. Every child that is not collapsed has to be placed in {@link UIPanel.arrange}.
   *
   * @param x - Left side in the units of this container
   * @param y - Top side in the units of this container
   * @param angle - Turns the child around its center, in degrees, clockwise
   */
  protected arrangeChild(child: UIElement, x: number, y: number, width: number, height: number, angle = 0) {
    child._arrange(x, y, width, height, angle);
  }
  protected onDispose() {
    this.clearChildren();
    super.onDispose();
  }
}

/**
 * The innermost {@link UIPanel.isolated} container an element is in, null if there is none
 * @internal
 */
export function getIsolatedContainer(element: UIElement): Nullable<UIPanel> {
  let panel = element.parent;
  while (panel && !panel.isolated) {
    panel = panel.parent;
  }
  return panel;
}

/**
 * Makes sure that an element was found and has the right class
 * @internal
 */
export function checkElement<T extends UIElement>(
  element: Nullable<UIElement>,
  name: string,
  type?: GenericConstructor<T>
): T {
  if (!element) {
    throw new Error(`UI: there is no element '${name}'`);
  }
  if (type && !(element instanceof type)) {
    throw new Error(`UI: '${name}' is a ${element.constructor.name}, not a ${type.name}`);
  }
  return element as T;
}

/** Sets the properties a class declares with {@link scriptProp} */
function applyScriptProps(target: object, config: RuntimeScriptConfig) {
  for (const { name } of getRuntimeScriptProperties(target.constructor as GenericConstructor)) {
    if (config[name] !== undefined) {
      (target as Record<string, unknown>)[name] = config[name];
    }
  }
}

/** Slow at both ends, from 0 to 1 */
function easeInOut(t: number) {
  return t < 0.5 ? 4 * t * t * t : 1 - (2 - 2 * t) ** 3 / 2;
}

function sameStyle(a: unknown, b: unknown) {
  return (
    a === b ||
    (a instanceof Float32Array &&
      b instanceof Float32Array &&
      a.length === b.length &&
      a.every((component, i) => component === b[i]))
  );
}

function setDocument(element: UIElement, document: Nullable<UIDocument>) {
  element._setDocument(document);
  if (element instanceof UIPanel) {
    for (const child of element.children) {
      setDocument(child, document);
    }
  }
}
