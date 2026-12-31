import type { Immutable, Nullable } from '@zephyr3d/base';
import { Vector2, Vector4 } from '@zephyr3d/base';
import type { ParagraphLayout } from '../text/runtime/paragraph';
import { getApp } from '../app/api';
import type { GamepadButtonName } from '../app/gamepad';
import type { Locale } from '../text/locale';
import type { MessageArguments } from '../text/message_format';
import { layoutParagraph } from '../text/runtime/paragraph';
import { UIElement } from './element';
import type { UIPointerEvent } from './events';
import { UIKeyedText } from './keyed_text';
import type { UIBoxStyle, UIImageMode, UIPainter } from './painter';
import { UIOverlay } from './panels';
import { UIOverlaySlot, UISlot } from './slot';
import type {
  UIColorSource,
  UIImagePart,
  UIImageRef,
  UIImageSource,
  UIMarginSource,
  UIRect,
  UISize
} from './types';
import { parseUIColor, parseUIMargin } from './types';

const WHITE: Immutable<Vector4> = new Vector4(1, 1, 1, 1);
const BLACK: Immutable<Vector4> = new Vector4(0, 0, 0, 1);
const TRANSPARENT: Immutable<Vector4> = new Vector4(0, 0, 0, 0);
const ZERO: Immutable<Vector4> = new Vector4(0, 0, 0, 0);
/** The style properties that say which image an element shows */
const IMAGE = ['image', 'imageRegion'];
const CONTROL_SOUNDS = ['hoverSound', 'pressedSound'];
const BUTTON_SOUNDS = [...CONTROL_SOUNDS, 'clickSound'];

/**
 * A rectangle with a color, an image, rounded corners and a border, with other elements in it.
 *
 * @public
 */
export class UIBox extends UIOverlay {
  /** Fill color, multiplied with the image if there is one */
  get color(): Immutable<Vector4> {
    return this.getFillColor(WHITE);
  }
  set color(value: UIColorSource) {
    this.setStyle('color', parseUIColor(value));
  }
  /**
   * An image, or an image atlas of which {@link UIBox.imageRegion} is shown. Empty for no image, also where
   * the theme has one.
   */
  get image(): UIImageSource {
    return this.getStyle<UIImageSource>('image', null);
  }
  set image(value: UIImageSource) {
    this.setStyle('image', value ?? null);
  }
  /** Name of the region to show when the image is an image atlas, all of the atlas when empty */
  get imageRegion() {
    return this.getPartStyle('imageRegion', ['image'], '');
  }
  set imageRegion(value: string) {
    this.setStyle('imageRegion', value ?? '');
  }
  /** How the image fills the rectangle; `slice` by default for a region with borders, else `stretch` */
  get imageMode() {
    return this.getFillStyle().mode ?? getDefaultMode(this.getOwnImage());
  }
  set imageMode(value: UIImageMode) {
    this.setStyle('imageMode', value);
  }
  /**
   * For the `slice` mode, widths of the borders of the image that do not stretch, in pixels of the
   * image: left, top, right, bottom. Those of the region by default.
   */
  get slice(): Immutable<Vector4> {
    return this.getPartStyle('slice', IMAGE, getDefaultSlice(this.getOwnImage()));
  }
  set slice(value: UIMarginSource) {
    this.setStyle('slice', parseUIMargin(value));
  }
  /** Size of a pixel of the image in the `slice` and `tile` modes */
  get imageScale() {
    return this.getPartStyle('imageScale', ['image'], 1, true);
  }
  set imageScale(value: number) {
    this.setStyle('imageScale', value);
  }
  /** Radius of the top left, top right, bottom right and bottom left corner */
  get cornerRadius(): Immutable<Vector4> {
    return this.getStyle('cornerRadius', ZERO);
  }
  set cornerRadius(value: UIMarginSource) {
    this.setStyle('cornerRadius', parseUIMargin(value));
  }
  /** Width of the border. It is drawn inside of the rectangle and takes no space. */
  get borderWidth() {
    return this.getStyle('borderWidth', 0);
  }
  set borderWidth(value: number) {
    this.setStyle('borderWidth', value);
  }
  get borderColor(): Immutable<Vector4> {
    return this.getStyle('borderColor', BLACK);
  }
  set borderColor(value: UIColorSource) {
    this.setStyle('borderColor', parseUIColor(value));
  }
  paint(painter: UIPainter): void {
    painter.drawBox(0, 0, this.actualWidth, this.actualHeight, this.getBoxStyle());
  }
  /** How the rectangle looks now */
  protected getBoxStyle(): UIBoxStyle {
    return {
      color: this.color,
      ...this.getImageStyle(this.image, this.imageRegion),
      ...this.getFillStyle(),
      radius: this.cornerRadius,
      borderWidth: this.borderWidth,
      borderColor: this.borderColor
    };
  }
  /** How images fill what they are drawn in. What is not set depends on the image. */
  protected getFillStyle(): Pick<UIBoxStyle, 'mode' | 'slice' | 'imageScale'> {
    return {
      mode: this.getPartStyle<UIImageMode | undefined>('imageMode', IMAGE, undefined, true),
      slice: this.getPartStyle<Immutable<Vector4> | undefined>('slice', IMAGE, undefined),
      imageScale: this.imageScale
    };
  }
  /** The fill color. One the theme has for all elements of the class does not tint an image chosen here. */
  protected getFillColor(defaultValue: Immutable<Vector4>): Immutable<Vector4> {
    return this.getPartStyle('color', this.getImageOwners(['image']), defaultValue, true);
  }
  /**
   * The style properties of some images, for what tints them, see getPartStyle. Without those that are set
   * to no image, where the color is not a tint but that of the rectangle.
   */
  private getImageOwners(images: readonly string[]) {
    return images
      .filter((image) => {
        const value = this.getStyle<UIImageSource | undefined>(image, undefined);
        return value === undefined || !!value;
      })
      .flatMap((image) => [image, `${image}Region`]);
  }
  protected getImageStyle(
    image: UIImageSource,
    region = ''
  ): Pick<UIBoxStyle, 'texture' | 'region' | 'color'> {
    // Nothing rather than a plain rectangle until the image is there
    return this.getImage(image, region) ?? { texture: null, ...(image ? { color: TRANSPARENT } : {}) };
  }
  /**
   * Gets the image of a part of the element, such as the mark of a toggle, from the style properties with a
   * name and with the name followed by `Region`. When only the region is set, it is one of
   * {@link UIBox.image}, so that the path of an atlas needs to be given only once.
   *
   * @param isState - Whether it is shown instead of the image of the element, for a state it is in. That of
   * the theme is not used then when the element has another image.
   */
  protected getPartImage(name: string, isState = false): UIImageRef {
    const owners = isState ? IMAGE : [];
    const image = this.getPartStyle<UIImageSource | undefined>(name, owners, undefined);
    // One that is set to no image has no region of the theme either
    const from = image === undefined ? 'image' : name;
    const region = this.getPartStyle(`${name}Region`, [from, ...owners], '');
    return { image: image || (region ? this.image : null), region };
  }
  /** The color of a part of the element: white by default when there is an image for it, see getPartImage */
  protected getPartColor(
    name: string,
    image: string,
    defaultValue: Immutable<Vector4>,
    isState = false
  ): Immutable<Vector4> {
    const owners = this.getImageOwners(isState ? [image, 'image'] : [image]);
    const color = this.getPartImage(image, isState).image ? WHITE : defaultValue;
    return this.getPartStyle(name, owners, color, true);
  }
  /**
   * A color that follows from another one when it is not set, such as that of a state from the normal one
   *
   * @param base - Name of the other one. When it is set closer to this element, this one follows it.
   * @param images - Names of the images it tints
   */
  protected getVariantColor(
    name: string,
    base: string,
    images: readonly string[]
  ): Nullable<Immutable<Vector4>> {
    const owners = this.getImageOwners(images);
    return (
      this.getPartStyle<Nullable<Immutable<Vector4>>>(name, [base], null) &&
      this.getPartStyle<Nullable<Immutable<Vector4>>>(name, owners, null, true)
    );
  }
  private getOwnImage() {
    return this.getImage(this.image, this.imageRegion);
  }
}

function getDefaultMode(image: Nullable<UIImagePart>): UIImageMode {
  return image?.region?.hasBorder ? 'slice' : 'stretch';
}

function getDefaultSlice(image: Nullable<UIImagePart>): Immutable<Vector4> {
  return image?.region?.hasBorder ? new Vector4(...image.region.border) : ZERO;
}

/** @public */
export type UIControlState = 'normal' | 'hover' | 'pressed' | 'focused' | 'disabled';

const STATES: readonly UIControlState[] = ['normal', 'hover', 'pressed', 'focused', 'disabled'];
const CONTROL_COLOR: Immutable<Vector4> = new Vector4(0.2, 0.26, 0.36, 1);
const CONTROL_RADIUS: Immutable<Vector4> = new Vector4(8, 8, 8, 8);

/**
 * A box the user works with. It looks different under the mouse, while pressed, while chosen with keys or a
 * gamepad, and while it is not enabled. The looks that are not set follow from the normal one.
 *
 * Base of buttons, toggles and text fields, and of controls made by a project.
 *
 * @public
 */
export class UIControl extends UIBox {
  /** What is shown while a transition goes on */
  private readonly _shownColor = new Vector4(0, 0, 0, 0);
  private readonly _shownBorder = new Vector4(0, 0, 0, 0);
  private readonly _fromColor = new Vector4(0, 0, 0, 0);
  private readonly _fromBorder = new Vector4(0, 0, 0, 0);
  private _progress = 1;
  private _shownState: Nullable<UIControlState> = null;
  constructor() {
    super();
    this.interactive = true;
    this.focusable = true;
  }
  /** Fill color; white by default when there is an image, which is shown as it is then */
  get color(): Immutable<Vector4> {
    return this.getFillColor(this.image ? WHITE : CONTROL_COLOR);
  }
  set color(value: UIColorSource) {
    super.color = value;
  }
  get cornerRadius(): Immutable<Vector4> {
    return this.getStyle('cornerRadius', CONTROL_RADIUS);
  }
  set cornerRadius(value: UIMarginSource) {
    super.cornerRadius = value;
  }
  /**
   * Color while a mouse is over the control. A little lighter than the normal one by default, or like the
   * normal one when there is an image for this state.
   */
  get hoverColor(): Immutable<Vector4> {
    return this.getStateVariant('hover') ?? (this.hasOwnImage('hover') ? this.color : lighten(this.color));
  }
  set hoverColor(value: UIColorSource) {
    this.setStyle('hoverColor', parseUIColor(value));
  }
  /**
   * Color while the control is pressed. Darker than the normal one by default, or like the normal one when
   * there is an image for this state.
   */
  get pressedColor(): Immutable<Vector4> {
    return this.getStateVariant('pressed') ?? (this.hasOwnImage('pressed') ? this.color : darken(this.color));
  }
  set pressedColor(value: UIColorSource) {
    this.setStyle('pressedColor', parseUIColor(value));
  }
  /**
   * Color while the control is chosen with the keyboard or a gamepad. The hover color by default, or the
   * normal one when there is an image for this state.
   */
  get focusedColor(): Immutable<Vector4> {
    return this.getStateVariant('focused') ?? (this.hasOwnImage('focused') ? this.color : this.hoverColor);
  }
  set focusedColor(value: UIColorSource) {
    this.setStyle('focusedColor', parseUIColor(value));
  }
  /** Color while the control is not enabled; the normal one by default */
  get disabledColor(): Immutable<Vector4> {
    return this.getStateVariant('disabled') ?? this.color;
  }
  set disabledColor(value: UIColorSource) {
    this.setStyle('disabledColor', parseUIColor(value));
  }
  /** Image while a mouse is over the control; the normal one by default or when empty, as for the other states */
  get hoverImage(): UIImageSource {
    return this.getPartStyle<UIImageSource>('hoverImage', IMAGE, null) || this.image;
  }
  set hoverImage(value: UIImageSource) {
    this.setStyle('hoverImage', value ?? null);
  }
  /**
   * Region of {@link UIControl.hoverImage}. When only this is set, it is one of {@link UIBox.image}, as for
   * the other states.
   */
  get hoverImageRegion() {
    return this.getStateRegion('hover');
  }
  set hoverImageRegion(value: string) {
    this.setStyle('hoverImageRegion', value ?? '');
  }
  get pressedImage(): UIImageSource {
    return this.getPartStyle<UIImageSource>('pressedImage', IMAGE, null) || this.image;
  }
  set pressedImage(value: UIImageSource) {
    this.setStyle('pressedImage', value ?? null);
  }
  get pressedImageRegion() {
    return this.getStateRegion('pressed');
  }
  set pressedImageRegion(value: string) {
    this.setStyle('pressedImageRegion', value ?? '');
  }
  get focusedImage(): UIImageSource {
    return this.getPartStyle<UIImageSource>('focusedImage', IMAGE, null) || this.image;
  }
  set focusedImage(value: UIImageSource) {
    this.setStyle('focusedImage', value ?? null);
  }
  get focusedImageRegion() {
    return this.getStateRegion('focused');
  }
  set focusedImageRegion(value: string) {
    this.setStyle('focusedImageRegion', value ?? '');
  }
  get disabledImage(): UIImageSource {
    return this.getPartStyle<UIImageSource>('disabledImage', IMAGE, null) || this.image;
  }
  set disabledImage(value: UIImageSource) {
    this.setStyle('disabledImage', value ?? null);
  }
  get disabledImageRegion() {
    return this.getStateRegion('disabled');
  }
  set disabledImageRegion(value: string) {
    this.setStyle('disabledImageRegion', value ?? '');
  }
  /** Border color while the control is chosen with the keyboard or a gamepad */
  get focusedBorderColor(): Immutable<Vector4> {
    return this.getStyle('focusedBorderColor', WHITE);
  }
  set focusedBorderColor(value: UIColorSource) {
    this.setStyle('focusedBorderColor', parseUIColor(value));
  }
  /** Border width while the control is chosen with the keyboard or a gamepad */
  get focusedBorderWidth() {
    return this.getStyle('focusedBorderWidth', 3);
  }
  set focusedBorderWidth(value: number) {
    this.setStyle('focusedBorderWidth', value);
  }
  /**
   * Sound file or sound bank to play when the mouse is moved over the control, and when it is chosen with the
   * keyboard or a gamepad. Empty for none, also where the theme has one, as for the other sounds.
   *
   * The sounds of the interface play on the `UI` bus. A language can have others, as it can have other images.
   */
  get hoverSound() {
    return this.getStyle('hoverSound', '');
  }
  set hoverSound(value: string) {
    this.setStyle('hoverSound', value ?? '');
  }
  /** The part of {@link UIControl.hoverSound} to play when that is a sound bank (`.zsnd`) */
  get hoverSoundCue() {
    return this.getPartStyle('hoverSoundCue', ['hoverSound'], '');
  }
  set hoverSoundCue(value: string) {
    this.setStyle('hoverSoundCue', value ?? '');
  }
  /** Sound to play when the control is pressed, before it is known whether that becomes a click */
  get pressedSound() {
    return this.getStyle('pressedSound', '');
  }
  set pressedSound(value: string) {
    this.setStyle('pressedSound', value ?? '');
  }
  get pressedSoundCue() {
    return this.getPartStyle('pressedSoundCue', ['pressedSound'], '');
  }
  set pressedSoundCue(value: string) {
    this.setStyle('pressedSoundCue', value ?? '');
  }
  /** @internal */
  get _soundNames(): readonly string[] {
    return CONTROL_SOUNDS;
  }
  /** Opacity of the control with its content while it is not enabled */
  get disabledOpacity() {
    return this.getStyle('disabledOpacity', 0.45);
  }
  set disabledOpacity(value: number) {
    this.setStyle('disabledOpacity', value);
  }
  /** Seconds the colors take to change with the state */
  get transitionTime() {
    return this.getStyle('transitionTime', 0.1);
  }
  set transitionTime(value: number) {
    this.setStyle('transitionTime', value);
  }
  get state(): UIControlState {
    return !this.enabledInTree
      ? 'disabled'
      : this.pressed && (this.hovered || this.showsFocus)
        ? 'pressed'
        : this.hovered
          ? 'hover'
          : this.showsFocus
            ? 'focused'
            : 'normal';
  }
  get paintOpacity() {
    return super.paintOpacity * (this.enabledInTree ? 1 : this.disabledOpacity);
  }
  onStateChanged(): void {
    if (this._shownState !== this.state) {
      this.startTransition();
    }
    this.invalidatePaint();
  }
  update(deltaTime: number): boolean {
    if (this._progress < 1) {
      this._progress = Math.min(1, this._progress + deltaTime / Math.max(this.transitionTime, 1e-3));
      this.invalidatePaint();
    }
    return this._progress < 1;
  }
  /** Whether the focus should be visible: it is not when it came from a click */
  protected get showsFocus() {
    return this.focused && !!this.document?.focusVisible;
  }
  /** The fill color in a state, for controls that have more than the usual ones */
  protected getStateColor(state: UIControlState): Immutable<Vector4> {
    return state === 'normal' ? this.color : this[`${state}Color`];
  }
  /** The image in a state */
  protected getStateImage(state: UIControlState): UIImageRef {
    return state === 'normal'
      ? { image: this.image, region: this.imageRegion }
      : { image: this[`${state}Image`], region: this[`${state}ImageRegion`] };
  }
  /** The color that is set for a state, null if it follows from the normal one */
  protected getStateVariant(state: Exclude<UIControlState, 'normal'>) {
    return this.getVariantColor(`${state}Color`, 'color', ['image', `${state}Image`]);
  }
  private hasOwnImage(state: Exclude<UIControlState, 'normal'>) {
    return !!this.getPartImage(`${state}Image`, true).image;
  }
  private getStateRegion(state: Exclude<UIControlState, 'normal'>) {
    const name = `${state}Image`;
    const region = this.getPartStyle(`${name}Region`, [name, ...IMAGE], '');
    // Another image has other regions
    return region || (this.getPartStyle<UIImageSource>(name, IMAGE, null) ? '' : this.imageRegion);
  }
  /** Blends from the colors shown now to those of the current state. To call when these change. */
  protected startTransition() {
    if (this._shownState !== null && this.transitionTime > 0) {
      this._fromColor.set(this._shownColor);
      this._fromBorder.set(this._shownBorder);
      this._progress = 0;
      this.requestUpdate();
    }
    this.invalidatePaint();
  }
  protected getBoxStyle(): UIBoxStyle {
    const state = this.state;
    // The images of the other states are loaded before they are needed
    for (const other of STATES) {
      const { image, region } = this.getStateImage(other);
      this.getImage(image, region);
    }
    this.loadSounds();
    const isFocused = state === 'focused';
    const color = this.getStateColor(state) as Vector4;
    const border = (isFocused ? this.focusedBorderColor : this.borderColor) as Vector4;
    const { image, region } = this.getStateImage(state);
    this._shownState = state;
    Vector4.lerp(this._fromColor, color, this._progress, this._shownColor);
    Vector4.lerp(this._fromBorder, border, this._progress, this._shownBorder);
    return {
      ...super.getBoxStyle(),
      color: this._shownColor,
      ...this.getImageStyle(image, region),
      borderColor: this._shownBorder,
      borderWidth: isFocused ? Math.max(this.borderWidth, this.focusedBorderWidth) : this.borderWidth
    };
  }
}

/**
 * A button. Dispatches `click` when pressed and released.
 *
 * Holds the text or image to show on it as a child.
 *
 * @public
 */
export class UIButton extends UIControl {
  private _padButton: GamepadButtonName | '' = '';
  /** The pointers that hold the button of the gamepad */
  private readonly _holding: Set<number> = new Set();
  constructor() {
    super();
    this.cursor = 'pointer';
  }
  /**
   * Button of the {@link InputManager.virtualGamepad} that is held while a finger or the mouse is on this one,
   * also when it slides off. Actions with a binding such as `{ pad: 'A' }` work with it as they do with a
   * gamepad. Empty for none.
   */
  get padButton() {
    return this._padButton;
  }
  set padButton(value: GamepadButtonName | '') {
    value ??= '';
    if (value !== this._padButton) {
      this.releasePadButton();
      this._padButton = value;
    }
  }
  /** Sound to play when the button is clicked */
  get clickSound() {
    return this.getStyle('clickSound', '');
  }
  set clickSound(value: string) {
    this.setStyle('clickSound', value ?? '');
  }
  get clickSoundCue() {
    return this.getPartStyle('clickSoundCue', ['clickSound'], '');
  }
  set clickSoundCue(value: string) {
    this.setStyle('clickSoundCue', value ?? '');
  }
  /** @internal */
  get _soundNames(): readonly string[] {
    return BUTTON_SOUNDS;
  }
  get state(): UIControlState {
    return this._holding.size > 0 && this.enabledInTree ? 'pressed' : super.state;
  }
  onPointer(ev: UIPointerEvent): void {
    super.onPointer(ev);
    if (ev.type === 'pointerdown' && this._padButton) {
      this._holding.add(ev.pointerId);
      this.holdPadButton(1);
    } else if (ev.type === 'pointerup' || ev.type === 'pointercancel') {
      if (this._holding.has(ev.pointerId)) {
        this._holding.delete(ev.pointerId);
        if (this._holding.size === 0) {
          this.holdPadButton(0);
        }
      }
    }
  }
  protected adoptSlot(old: UISlot) {
    return old.constructor === UISlot ? createLabelSlot() : super.adoptSlot(old);
  }
  private releasePadButton() {
    if (this._holding.size > 0) {
      this._holding.clear();
      this.holdPadButton(0);
    }
  }
  private holdPadButton(value: number) {
    if (this._padButton) {
      getApp()?.inputManager?.virtualGamepad?.setButton(this._padButton, value);
    }
    this.onStateChanged();
  }
}

/**
 * Puts a label in the middle with some space around
 * @internal
 */
export function createLabelSlot() {
  const slot = new UIOverlaySlot();
  slot.hAlign = 'center';
  slot.vAlign = 'center';
  slot.padding = [20, 10];
  return slot;
}

/** @internal */
export function lighten(color: Immutable<Vector4>) {
  return mixRGB(color, 1, 0.12);
}

/** @internal */
export function darken(color: Immutable<Vector4>) {
  return mixRGB(color, 0, 0.25);
}

/** Mixes white (1) or black (0) into a color */
function mixRGB(color: Immutable<Vector4>, target: number, amount: number) {
  const mix = (c: number) => c + (target - c) * amount;
  return new Vector4(mix(color.x), mix(color.y), mix(color.z), color.w);
}

/**
 * Which part of an image is shown when it is not filled completely.
 *
 * - `right`, `left`, `down`, `up`: grows in this direction.
 * - `radial`: grows clockwise from the top.
 *
 * @public
 */
export type UIFillDirection = 'right' | 'left' | 'down' | 'up' | 'radial';

/**
 * An image.
 *
 * @public
 */
export class UIImage extends UIElement {
  private _fillAmount = 1;
  private _fillDirection: UIFillDirection = 'right';
  private readonly _uvRect = new Vector4(0, 0, 1, 1);
  /** An image, or an image atlas of which {@link UIImage.imageRegion} is shown */
  get image(): UIImageSource {
    return this.getStyle<UIImageSource>('image', null);
  }
  set image(value: UIImageSource) {
    this.setStyle('image', value ?? null, 'layout');
  }
  /** Name of the region to show when the image is an image atlas, all of the atlas when empty */
  get imageRegion() {
    return this.getPartStyle('imageRegion', ['image'], '');
  }
  set imageRegion(value: string) {
    this.setStyle('imageRegion', value ?? '', 'layout');
  }
  /** Multiplied with the image. A plain rectangle in this color is shown when there is no image. */
  get color(): Immutable<Vector4> {
    return this.getStyle('color', WHITE);
  }
  set color(value: UIColorSource) {
    this.setStyle('color', parseUIColor(value));
  }
  /** How the image fills the element; `slice` by default for a region with borders, else `stretch` */
  get imageMode() {
    return this.getStyle<UIImageMode>('imageMode', getDefaultMode(this.getOwnImage()));
  }
  set imageMode(value: UIImageMode) {
    this.setStyle('imageMode', value);
  }
  /**
   * For the `slice` mode, widths of the borders of the image that do not stretch, in pixels of the
   * image: left, top, right, bottom. Those of the region by default.
   */
  get slice(): Immutable<Vector4> {
    return this.getStyle('slice', getDefaultSlice(this.getOwnImage()));
  }
  set slice(value: UIMarginSource) {
    this.setStyle('slice', parseUIMargin(value));
  }
  /** Size of a pixel of the image, for the size of the element and the `slice` and `tile` modes */
  get imageScale() {
    return this.getStyle('imageScale', 1);
  }
  set imageScale(value: number) {
    this.setStyle('imageScale', value, 'layout');
  }
  /** Radius of the top left, top right, bottom right and bottom left corner */
  get cornerRadius(): Immutable<Vector4> {
    return this.getStyle('cornerRadius', ZERO);
  }
  set cornerRadius(value: UIMarginSource) {
    this.setStyle('cornerRadius', parseUIMargin(value));
  }
  /**
   * Part of the image to show: left, top, right, bottom, as fractions of its size. Exchange top and
   * bottom for textures that were rendered to, which are stored upside down.
   */
  get uvRect(): Immutable<Vector4> {
    return this._uvRect;
  }
  set uvRect(value: ArrayLike<number>) {
    this._uvRect.setXYZW(value[0], value[1], value[2], value[3]);
    this.invalidateLayout();
  }
  /** How much of the image is shown, from 0 to 1, for bars and cooldowns */
  get fillAmount() {
    return this._fillAmount;
  }
  set fillAmount(value: number) {
    value = Math.min(Math.max(value, 0), 1);
    if (value !== this._fillAmount) {
      this._fillAmount = value;
      this.invalidatePaint();
    }
  }
  get fillDirection() {
    return this._fillDirection;
  }
  set fillDirection(value: UIFillDirection) {
    this._fillDirection = value;
    this.invalidatePaint();
  }
  measure(): UISize {
    const image = this.getOwnImage();
    const { x, y, z, w } = this._uvRect;
    const { width, height } = image?.region ?? image?.texture ?? { width: 0, height: 0 };
    return {
      width: width * Math.abs(z - x) * this.imageScale,
      height: height * Math.abs(w - y) * this.imageScale
    };
  }
  paint(painter: UIPainter): void {
    const image = this.getOwnImage();
    const width = this.actualWidth;
    const height = this.actualHeight;
    const amount = this._fillAmount;
    if ((this.image && !image) || amount <= 0) {
      return;
    }
    const isSwept = amount < 1 && this._fillDirection === 'radial';
    const isClipped = amount < 1 && !isSwept;
    if (isClipped) {
      painter.save();
      clipFill(painter, this._fillDirection, amount, 0, 0, width, height);
    }
    painter.drawBox(0, 0, width, height, {
      color: this.color,
      ...image,
      uv: this._uvRect,
      mode: this.getStyle<UIImageMode | undefined>('imageMode', undefined),
      slice: this.getStyle<Immutable<Vector4> | undefined>('slice', undefined),
      imageScale: this.imageScale,
      radius: this.cornerRadius,
      sweep: isSwept ? amount : 1
    });
    if (isClipped) {
      painter.restore();
    }
  }
  private getOwnImage() {
    return this.getImage(this.image, this.imageRegion);
  }
}

function clipFill(
  painter: UIPainter,
  direction: UIFillDirection,
  amount: number,
  x: number,
  y: number,
  width: number,
  height: number
) {
  const horizontal = direction === 'left' || direction === 'right';
  const w = horizontal ? width * amount : width;
  const h = horizontal ? height : height * amount;
  painter.clip(direction === 'left' ? x + width - w : x, direction === 'up' ? y + height - h : y, w, h);
}

/** @public */
export type UITextOverflow = 'visible' | 'ellipsis' | 'shrink';

/**
 * Some text.
 *
 * @public
 */
export class UIText extends UIElement {
  private _text = '';
  private _keyed: Nullable<UIKeyedText> = null;
  private _textArgs: Nullable<MessageArguments> = null;
  private _layout: Nullable<ParagraphLayout> = null;
  /** The text to show. With a {@link UIText.textKey} it is the one found by that, until it is set. */
  get text() {
    return this._text;
  }
  set text(value: string) {
    this.textKey = '';
    this.setText(String(value ?? ''));
  }
  /**
   * Key of the text in the language files, for a text that is not the same in all languages. It follows the
   * language of the game, see {@link LocaleManager}. Where the text has values in it, such as
   * `Gold: {gold}`, they come from {@link UIText.textArgs} or else from the {@link UIDocument.data}, and
   * the text follows these as well.
   */
  get textKey() {
    return this._keyed?.key ?? '';
  }
  set textKey(value: string) {
    value ??= '';
    if (value !== this.textKey) {
      this._keyed = value ? new UIKeyedText(value) : null;
      if (!value) {
        this.setText('');
      }
      this.document?._bindingsChanged();
    }
  }
  /** Values for the braces in the text of {@link UIText.textKey} that are not in the data, by their names */
  get textArgs(): Nullable<MessageArguments> {
    return this._textArgs;
  }
  set textArgs(value: Nullable<MessageArguments>) {
    this._textArgs = value ?? null;
  }
  /** Font file. When empty, that of the document or the project, or the system font. */
  get font() {
    return this.getStyle('font', '');
  }
  set font(value: string) {
    this.setStyle('font', value ?? '', 'layout');
  }
  /** CSS font family among the fonts of the system, for characters the font file does not have */
  get fontFamily() {
    return this.getStyle('fontFamily', '');
  }
  set fontFamily(value: string) {
    this.setStyle('fontFamily', value ?? '', 'layout');
  }
  /** Weight of the system font, 400 is regular and 700 is bold */
  get fontWeight() {
    return this.getStyle('fontWeight', 400);
  }
  set fontWeight(value: number) {
    this.setStyle('fontWeight', value, 'layout');
  }
  /** Whether the system font is slanted */
  get italic() {
    return this.getStyle('italic', false);
  }
  set italic(value: boolean) {
    this.setStyle('italic', !!value, 'layout');
  }
  get fontSize() {
    return this.getStyle('fontSize', 24);
  }
  set fontSize(value: number) {
    this.setStyle('fontSize', value, 'layout');
  }
  get color(): Immutable<Vector4> {
    return this.getStyle('color', WHITE);
  }
  set color(value: UIColorSource) {
    this.setStyle('color', parseUIColor(value));
  }
  /** Place of the lines in the element */
  get align() {
    return this.getStyle<'left' | 'center' | 'right'>('align', 'left');
  }
  set align(value: 'left' | 'center' | 'right') {
    this.setStyle('align', value, 'layout');
  }
  get verticalAlign() {
    return this.getStyle<'top' | 'center' | 'bottom'>('verticalAlign', 'top');
  }
  set verticalAlign(value: 'top' | 'center' | 'bottom') {
    this.setStyle('verticalAlign', value);
  }
  /** Whether lines break when the text is wider than the space there is */
  get wrap() {
    return this.getStyle('wrap', false);
  }
  set wrap(value: boolean) {
    this.setStyle('wrap', !!value, 'layout');
  }
  /**
   * What to do with text that does not fit: draw it anyway, end it with an ellipsis, or make it smaller,
   * down to {@link UIText.minFontSize}.
   */
  get overflow() {
    return this.getStyle<UITextOverflow>('overflow', 'visible');
  }
  set overflow(value: UITextOverflow) {
    this.setStyle('overflow', value, 'layout');
  }
  /** Smallest font size for the `shrink` overflow */
  get minFontSize() {
    return this.getStyle('minFontSize', 10);
  }
  set minFontSize(value: number) {
    this.setStyle('minFontSize', value, 'layout');
  }
  /** Largest number of lines, 0 for no limit */
  get maxLines() {
    return this.getStyle('maxLines', 0);
  }
  set maxLines(value: number) {
    this.setStyle('maxLines', value, 'layout');
  }
  /** Distance between lines, relative to that of the font */
  get lineHeight() {
    return this.getStyle('lineHeight', 1);
  }
  set lineHeight(value: number) {
    this.setStyle('lineHeight', value, 'layout');
  }
  /** Extra space after each character */
  get letterSpacing() {
    return this.getStyle('letterSpacing', 0);
  }
  set letterSpacing(value: number) {
    this.setStyle('letterSpacing', value, 'layout');
  }
  /** Width of the outline around the characters, at most about an eighth of the font size */
  get outlineWidth() {
    return this.getStyle('outlineWidth', 0);
  }
  set outlineWidth(value: number) {
    this.setStyle('outlineWidth', value);
  }
  get outlineColor(): Immutable<Vector4> {
    return this.getStyle('outlineColor', BLACK);
  }
  set outlineColor(value: UIColorSource) {
    this.setStyle('outlineColor', parseUIColor(value));
  }
  /** Color of the shadow; its alpha is 0 by default, which means no shadow */
  get shadowColor(): Immutable<Vector4> {
    return this.getStyle('shadowColor', TRANSPARENT);
  }
  set shadowColor(value: UIColorSource) {
    this.setStyle('shadowColor', parseUIColor(value));
  }
  /** How far the shadow is to the right of the text and below it */
  get shadowOffset(): Immutable<Vector2> {
    return this.getStyle('shadowOffset', SHADOW_OFFSET);
  }
  set shadowOffset(value: ArrayLike<number>) {
    this.setStyle('shadowOffset', new Vector2(value[0], value[1]));
  }
  /** The text as it was laid out last */
  get paragraph(): Nullable<ParagraphLayout> {
    return this._layout;
  }
  measure(availableWidth: number): UISize {
    const { width, height } = this.layoutText(availableWidth, 0);
    return { width, height };
  }
  arrange(width: number, height: number): void {
    this._layout = this.layoutText(width, height);
  }
  paint(painter: UIPainter): void {
    if (!this._layout) {
      return;
    }
    const free = this.actualHeight - this._layout.height;
    const share = this.verticalAlign === 'center' ? 0.5 : this.verticalAlign === 'bottom' ? 1 : 0;
    painter.drawParagraph(this._layout, 0, free * share, {
      color: this.color,
      outlineWidth: this.outlineWidth,
      outlineColor: this.outlineColor,
      shadowColor: this.shadowColor,
      shadowOffset: this.shadowOffset
    });
  }
  /** @internal */
  override get _usesData() {
    return super._usesData || !!this._keyed;
  }
  /** @internal */
  override get _isWaitingForData() {
    return super._isWaitingForData || !!this._keyed?.isWaiting;
  }
  /** @internal */
  override _updateTexts(locale: Locale, isEdited: boolean) {
    const text = this._keyed?.update(this, this._textArgs, locale, isEdited);
    if (typeof text === 'string') {
      this.setText(text);
    }
  }
  private setText(text: string) {
    if (text !== this._text) {
      this._text = text;
      this.invalidateLayout();
    }
  }
  private layoutText(width: number, height: number) {
    const overflow = this.overflow;
    return layoutParagraph(this._text, {
      language: this.document?.currentLocale.language,
      fonts: this.getFonts(this.font, this.fontFamily, this.fontWeight, this.italic),
      fontSize: this.fontSize,
      minFontSize: overflow === 'shrink' ? this.minFontSize : undefined,
      lineHeight: this.lineHeight,
      letterSpacing: this.letterSpacing,
      // A little more than there is: the width often is the one that was measured, up to rounding
      maxWidth: width === Infinity ? 0 : width + 0.01,
      maxHeight: overflow === 'visible' || height === 0 ? 0 : height + 0.01,
      maxLines: this.maxLines,
      wrap: this.wrap,
      overflow: overflow === 'ellipsis' ? 'ellipsis' : 'visible',
      align: this.align
    });
  }
}

const SHADOW_OFFSET: Immutable<Vector2> = new Vector2(2, 2);

const TRACK_COLOR: Immutable<Vector4> = new Vector4(0, 0, 0, 0.5);
const FILL_COLOR: Immutable<Vector4> = new Vector4(0.25, 0.65, 0.95, 1);

/**
 * A bar that shows a value. The properties of {@link UIBox} are for the bar when it is empty, what is in
 * it is drawn on top.
 *
 * @public
 */
export class UIProgressBar extends UIBox {
  private _value = 0;
  private _min = 0;
  private _max = 1;
  private _direction: Exclude<UIFillDirection, 'radial'> = 'right';
  /** How full the bar is, from {@link UIProgressBar.min} to {@link UIProgressBar.max} */
  get value() {
    // Not when it is set, for the range may change later
    return Math.max(Math.min(this._value, this._max), this._min);
  }
  set value(value: number) {
    value = value || 0;
    if (value !== this._value) {
      this._value = value;
      this.invalidatePaint();
    }
  }
  /** The value of an empty bar, 0 by default */
  get min() {
    return this._min;
  }
  set min(value: number) {
    this._min = value || 0;
    this.invalidatePaint();
  }
  /** The value of a full bar, 1 by default */
  get max() {
    return this._max;
  }
  set max(value: number) {
    this._max = value || 0;
    this.invalidatePaint();
  }
  /** How full the bar is, from 0 to 1 */
  get fraction() {
    return this._max > this._min ? (this.value - this._min) / (this._max - this._min) : 0;
  }
  /** The direction the bar grows in */
  get direction() {
    return this._direction;
  }
  set direction(value: Exclude<UIFillDirection, 'radial'>) {
    this._direction = value;
    this.invalidatePaint();
  }
  get color(): Immutable<Vector4> {
    return this.getFillColor(this.image ? WHITE : TRACK_COLOR);
  }
  set color(value: UIColorSource) {
    super.color = value;
  }
  /** Color of the full part, multiplied with its image if there is one */
  get fillColor(): Immutable<Vector4> {
    return this.getPartColor('fillColor', 'fillImage', FILL_COLOR);
  }
  set fillColor(value: UIColorSource) {
    this.setStyle('fillColor', parseUIColor(value));
  }
  /** Image of the full part. It is as large as the bar, the part that is not full is cut off. */
  get fillImage(): UIImageSource {
    return this.getStyle<UIImageSource>('fillImage', null);
  }
  set fillImage(value: UIImageSource) {
    this.setStyle('fillImage', value ?? null);
  }
  /** Region of {@link UIProgressBar.fillImage}, or of {@link UIBox.image} when only this is set */
  get fillImageRegion() {
    return this.getPartImage('fillImage').region;
  }
  set fillImageRegion(value: string) {
    this.setStyle('fillImageRegion', value ?? '');
  }
  /** Space between the sides of the bar and the full part */
  get fillPadding(): Immutable<Vector4> {
    return this.getStyle('fillPadding', ZERO);
  }
  set fillPadding(value: UIMarginSource) {
    this.setStyle('fillPadding', parseUIMargin(value));
  }
  measure(availableWidth: number, availableHeight: number): UISize {
    const { width, height } = super.measure(availableWidth, availableHeight);
    const vertical = this._direction === 'up' || this._direction === 'down';
    return { width: Math.max(width, vertical ? 16 : 160), height: Math.max(height, vertical ? 160 : 16) };
  }
  /** Where the bar is in the element */
  protected getBarRect(): UIRect {
    return { x: 0, y: 0, width: this.actualWidth, height: this.actualHeight };
  }
  paint(painter: UIPainter): void {
    const bar = this.getBarRect();
    painter.drawBox(bar.x, bar.y, bar.width, bar.height, this.getBoxStyle());
    const { x, y, z, w } = this.fillPadding;
    const left = bar.x + x;
    const top = bar.y + y;
    const width = bar.width - x - z;
    const height = bar.height - y - w;
    const fraction = this.fraction;
    if (fraction <= 0 || width <= 0 || height <= 0) {
      return;
    }
    const radius = this.cornerRadius;
    const { image, region } = this.getPartImage('fillImage');
    painter.save();
    clipFill(painter, this._direction, fraction, left, top, width, height);
    painter.drawBox(left, top, width, height, {
      color: this.fillColor,
      ...this.getImageStyle(image, region),
      ...this.getFillStyle(),
      // Parallel to the corners of the bar
      radius: [
        Math.max(0, radius.x - Math.max(x, y)),
        Math.max(0, radius.y - Math.max(z, y)),
        Math.max(0, radius.z - Math.max(z, w)),
        Math.max(0, radius.w - Math.max(x, w))
      ]
    });
    painter.restore();
  }
}
