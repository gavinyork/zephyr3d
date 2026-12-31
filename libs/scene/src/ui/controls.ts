import type { Immutable } from '@zephyr3d/base';
import { Vector2, Vector4 } from '@zephyr3d/base';
import type { UIElement } from './element';
import { UIPanel, getIsolatedContainer } from './element';
import type { UINavigationEvent, UIPointerEvent } from './events';
import type { UIPainter } from './painter';
import { UISlot } from './slot';
import type { UIColorSource, UIImageRef, UIImageSource, UIMarginSource, UIRect, UISize } from './types';
import { parseUIColor, parseUIMargin, parseUIVector2 } from './types';
import type { UIControlState } from './widgets';
import { UIControl, UIProgressBar, createLabelSlot, darken, lighten } from './widgets';

const WHITE: Immutable<Vector4> = new Vector4(1, 1, 1, 1);
const ON_COLOR: Immutable<Vector4> = new Vector4(0.16, 0.5, 0.86, 1);
/** Corners that are as round as the box allows */
const ROUND: Immutable<Vector4> = new Vector4(1000, 1000, 1000, 1000);
const CHECKBOX_RADIUS: Immutable<Vector4> = new Vector4(6, 6, 6, 6);
const BUTTON_RADIUS: Immutable<Vector4> = new Vector4(8, 8, 8, 8);
const CHECKBOX_SIZE: Immutable<Vector2> = new Vector2(32, 32);
const SWITCH_SIZE: Immutable<Vector2> = new Vector2(60, 32);
const THUMB_SIZE: Immutable<Vector2> = new Vector2(28, 28);
const TOGGLE_SOUNDS = ['hoverSound', 'pressedSound', 'onSound', 'offSound'];
const SLIDER_SOUNDS = ['hoverSound', 'changeSound'];
/**
 * How far a finger has to go before it drags something, in CSS pixels
 * @internal
 */
export const DRAG_DISTANCE = 10;

/**
 * What a toggle looks like.
 *
 * - `checkbox`: a box with a check mark.
 * - `radio`: a circle with a dot, for one choice of several, see {@link UIToggle.group}.
 * - `switch`: a knob that slides to the other side.
 * - `button`: a button that stays down, for tabs.
 *
 * @public
 */
export type UIToggleKind = 'checkbox' | 'radio' | 'switch' | 'button';

/**
 * Something that is on or off.
 *
 * What is in it, usually a text, is put to the right of the mark and can be clicked as well. The colors of
 * {@link UIControl} are those of the mark while the toggle is off. Dispatches `change` when the user
 * switches it.
 *
 * @public
 */
export class UIToggle extends UIControl {
  private _value = false;
  private _kind: UIToggleKind = 'checkbox';
  private _group = '';
  /** How far the mark is on its way from off to on */
  private _amount = 0;
  constructor() {
    super();
    this.cursor = 'pointer';
  }
  get value() {
    return this._value;
  }
  set value(value: boolean) {
    value = !!value;
    if (value !== this._value) {
      this._value = value;
      if (value) {
        this.getOthers().forEach((other) => (other.value = false));
      }
      this.startTransition();
      if (this.document && !this.document.designMode) {
        this.requestUpdate();
      } else {
        this._amount = value ? 1 : 0;
      }
    }
  }
  get kind() {
    return this._kind;
  }
  set kind(value: UIToggleKind) {
    if (value !== this._kind) {
      this._kind = value;
      this.invalidateLayout();
    }
  }
  /**
   * Of the toggles of a document with the same group, only one is on. The user can not switch it off, but
   * switch on another one, which is the one that dispatches `change`. None when empty. Each
   * {@link UIInstance} has groups of its own.
   */
  get group() {
    return this._group;
  }
  set group(value: string) {
    this._group = value ?? '';
  }
  get cornerRadius(): Immutable<Vector4> {
    const { _kind: kind } = this;
    return this.getStyle(
      'cornerRadius',
      kind === 'checkbox' ? CHECKBOX_RADIUS : kind === 'button' ? BUTTON_RADIUS : ROUND
    );
  }
  set cornerRadius(value: UIMarginSource) {
    super.cornerRadius = value;
  }
  /** Fill color while the toggle is on; white by default when there is an image for that */
  get onColor(): Immutable<Vector4> {
    return this.getPartColor('onColor', 'onImage', ON_COLOR, true);
  }
  set onColor(value: UIColorSource) {
    this.setStyle('onColor', parseUIColor(value));
  }
  /** Image while the toggle is on, the one of the state it is in by default */
  get onImage(): UIImageSource {
    return this.getPartStyle<UIImageSource>('onImage', ['image', 'imageRegion'], null);
  }
  set onImage(value: UIImageSource) {
    this.setStyle('onImage', value ?? null);
  }
  /** Region of {@link UIToggle.onImage}, or of {@link UIBox.image} when only this is set */
  get onImageRegion() {
    return this.getPartImage('onImage', true).region;
  }
  set onImageRegion(value: string) {
    this.setStyle('onImageRegion', value ?? '');
  }
  /** Color of the check mark, the dot or the knob */
  get markColor(): Immutable<Vector4> {
    return this.getPartColor('markColor', 'markImage', WHITE);
  }
  set markColor(value: UIColorSource) {
    this.setStyle('markColor', parseUIColor(value));
  }
  /** Image shown instead of the check mark, the dot or the knob */
  get markImage(): UIImageSource {
    return this.getStyle<UIImageSource>('markImage', null);
  }
  set markImage(value: UIImageSource) {
    this.setStyle('markImage', value ?? null);
  }
  /** Region of {@link UIToggle.markImage}, or of {@link UIBox.image} when only this is set */
  get markImageRegion() {
    return this.getPartImage('markImage').region;
  }
  set markImageRegion(value: string) {
    this.setStyle('markImageRegion', value ?? '');
  }
  /** Size of the box, the circle or the switch; a `button` is as large as the element */
  get markSize(): Immutable<Vector2> {
    return this.getStyle('markSize', this._kind === 'switch' ? SWITCH_SIZE : CHECKBOX_SIZE);
  }
  set markSize(value: number | ArrayLike<number>) {
    this.setStyle('markSize', parseUIVector2(value), 'layout');
  }
  /** Space between the mark and what is to the right of it */
  get markSpacing() {
    return this.getStyle('markSpacing', 12);
  }
  set markSpacing(value: number) {
    this.setStyle('markSpacing', value, 'layout');
  }
  /** Sound to play when the user switches the toggle on */
  get onSound() {
    return this.getStyle('onSound', '');
  }
  set onSound(value: string) {
    this.setStyle('onSound', value ?? '');
  }
  get onSoundCue() {
    return this.getPartStyle('onSoundCue', ['onSound'], '');
  }
  set onSoundCue(value: string) {
    this.setStyle('onSoundCue', value ?? '');
  }
  /** Sound to play when the user switches the toggle off, not when another one of its group is chosen */
  get offSound() {
    return this.getStyle('offSound', '');
  }
  set offSound(value: string) {
    this.setStyle('offSound', value ?? '');
  }
  get offSoundCue() {
    return this.getPartStyle('offSoundCue', ['offSound'], '');
  }
  set offSoundCue(value: string) {
    this.setStyle('offSoundCue', value ?? '');
  }
  /** @internal */
  get _soundNames(): readonly string[] {
    return TOGGLE_SOUNDS;
  }
  /** Switches the toggle as a click does */
  toggle() {
    if (this._value && this._group) {
      return;
    }
    this.value = !this._value;
    this._makeSound(this._value ? 'onSound' : 'offSound');
    this.dispatchEvent('change');
    this.dispatchEvent('commit');
  }
  onPointer(ev: UIPointerEvent): void {
    if (ev.type === 'click' && ev.target === this) {
      this.toggle();
    }
  }
  measure(availableWidth: number, availableHeight: number): UISize {
    const inset = this.getInset();
    const { width, height } = super.measure(availableWidth - inset, availableHeight);
    if (this._kind === 'button') {
      return { width, height };
    }
    const { x, y } = this.markSize;
    return { width: this.layoutChildren.length > 0 ? inset + width : x, height: Math.max(height, y) };
  }
  arrange(width: number, height: number): void {
    super.arrange(width - this.getInset(), height);
  }
  paint(painter: UIPainter): void {
    const { x, y, width, height } = this.getMarkRect();
    painter.drawBox(x, y, width, height, this.getBoxStyle());
    if (this._kind !== 'button') {
      painter.save().translate(x, y);
      this.paintMark(painter, width, height, this._amount);
      painter.restore();
    }
  }
  update(deltaTime: number): boolean {
    const blending = super.update(deltaTime);
    const target = this._value ? 1 : 0;
    const step = deltaTime / Math.max(this.transitionTime, 1e-3);
    const old = this._amount;
    this._amount = target > old ? Math.min(target, old + step) : Math.max(target, old - step);
    if (this._amount !== old) {
      this.invalidatePaint();
    }
    return blending || this._amount !== target;
  }
  protected getStateColor(state: UIControlState): Immutable<Vector4> {
    if (!this._value) {
      return super.getStateColor(state);
    }
    const color = this.onColor;
    return state === 'pressed'
      ? darken(color)
      : state === 'hover' || state === 'focused'
        ? lighten(color)
        : color;
  }
  protected getStateImage(state: UIControlState): UIImageRef {
    const on = this._value ? this.getPartImage('onImage', true) : null;
    return on?.image ? on : super.getStateImage(state);
  }
  protected adoptSlot(old: UISlot) {
    if (old.constructor !== UISlot) {
      return super.adoptSlot(old);
    }
    if (this._kind === 'button') {
      return createLabelSlot();
    }
    const slot = super.adoptSlot(old);
    slot.hAlign = 'start';
    slot.vAlign = 'center';
    return slot;
  }
  protected arrangeChild(child: UIElement, x: number, y: number, width: number, height: number, angle = 0) {
    super.arrangeChild(child, x + this.getInset(), y, width, height, angle);
  }
  /**
   * Draws what tells that the toggle is on.
   *
   * @param width - Size of the box, whose top left corner is the origin
   * @param height - Size of the box
   * @param amount - From 0 for off to 1 for on
   */
  protected paintMark(painter: UIPainter, width: number, height: number, amount: number) {
    const color = this.markColor;
    const { image, region } = this.getPartImage('markImage');
    if (this._kind === 'switch') {
      const gap = Math.max(this.borderWidth, height * 0.12);
      const size = height - gap * 2;
      painter.drawBox(gap + (width - size - gap * 2) * amount, gap, size, size, {
        color,
        ...this.getImageStyle(image, region),
        radius: image ? 0 : size / 2
      });
      return;
    }
    if (amount <= 0) {
      return;
    }
    painter.opacity *= amount;
    if (image) {
      painter.drawBox(0, 0, width, height, { color, ...this.getImageStyle(image, region), mode: 'contain' });
    } else if (this._kind === 'radio') {
      const size = Math.min(width, height) * 0.45;
      painter.drawBox((width - size) / 2, (height - size) / 2, size, size, { color, radius: size / 2 });
    } else {
      const thickness = Math.min(width, height) * 0.12;
      drawLine(painter, width * 0.24, height * 0.53, width * 0.42, height * 0.71, thickness, color);
      drawLine(painter, width * 0.42, height * 0.71, width * 0.77, height * 0.31, thickness, color);
    }
  }
  /** Where the box, the circle or the switch is */
  private getMarkRect(): UIRect {
    if (this._kind === 'button') {
      return { x: 0, y: 0, width: this.actualWidth, height: this.actualHeight };
    }
    const { x: width, y: height } = this.markSize;
    return { x: 0, y: (this.actualHeight - height) / 2, width, height };
  }
  private getInset() {
    return this._kind === 'button' ? 0 : this.markSize.x + this.markSpacing;
  }
  /** The other toggles of the group */
  private getOthers() {
    const result: UIToggle[] = [];
    const visit = (element: UIElement) => {
      if (element instanceof UIToggle && element !== this && element._group === this._group) {
        result.push(element);
      }
      if (element instanceof UIPanel && !element.isolated) {
        element.children.forEach(visit);
      }
    };
    const container = getIsolatedContainer(this);
    if (this._group && container) {
      container.children.forEach(visit);
    } else if (this._group && this.document) {
      visit(this.document.root);
    }
    return result;
  }
}

/** Draws a line with round ends */
function drawLine(
  painter: UIPainter,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  thickness: number,
  color: ArrayLike<number>
) {
  const length = Math.hypot(x2 - x1, y2 - y1);
  const half = thickness / 2;
  painter
    .save()
    .translate(x1, y1)
    .rotate((Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI)
    .drawBox(-half, -half, length + thickness, thickness, { color, radius: half })
    .restore();
}

/**
 * A bar with a thumb to choose a value with.
 *
 * The properties of {@link UIProgressBar} are for the bar. Dispatches `change` while the thumb moves, and
 * `commit` when the user lets go of it.
 *
 * @public
 */
export class UISlider extends UIProgressBar {
  private _step = 0;
  private _keyStep = 0;
  /** What a pointer that is down does: nothing yet, for a finger may as well want to scroll */
  private _drag: 'none' | 'pressed' | 'dragging' = 'none';
  private _pressPosition = 0;
  private _valueBefore = 0;
  constructor() {
    super();
    this.interactive = true;
    this.focusable = true;
    this.cursor = 'pointer';
  }
  /** Distance between the values that can be chosen, counted from the smallest one; 0 for any value */
  get step() {
    return this._step;
  }
  set step(value: number) {
    this._step = Math.max(0, value || 0);
  }
  /**
   * How far one press of an arrow key or push of the stick goes; 0 for {@link UISlider.step}, or a 20th of
   * the range without one
   */
  get keyStep() {
    return this._keyStep;
  }
  set keyStep(value: number) {
    this._keyStep = Math.max(0, value || 0);
  }
  get cornerRadius(): Immutable<Vector4> {
    return this.getStyle('cornerRadius', ROUND);
  }
  set cornerRadius(value: UIMarginSource) {
    super.cornerRadius = value;
  }
  /** Width of the bar across its direction, 0 to be as wide as the slider */
  get barThickness() {
    return this.getStyle('barThickness', 8);
  }
  set barThickness(value: number) {
    this.setStyle('barThickness', value, 'layout');
  }
  get thumbSize(): Immutable<Vector2> {
    return this.getStyle('thumbSize', THUMB_SIZE);
  }
  set thumbSize(value: number | ArrayLike<number>) {
    this.setStyle('thumbSize', parseUIVector2(value), 'layout');
  }
  get thumbColor(): Immutable<Vector4> {
    return this.getPartColor('thumbColor', 'thumbImage', WHITE);
  }
  set thumbColor(value: UIColorSource) {
    this.setStyle('thumbColor', parseUIColor(value));
  }
  /** Color of the thumb under a mouse or while chosen with keys; a little lighter by default */
  get thumbHoverColor(): Immutable<Vector4> {
    return this.getVariantColor('thumbHoverColor', 'thumbColor', ['thumbImage']) ?? lighten(this.thumbColor);
  }
  set thumbHoverColor(value: UIColorSource) {
    this.setStyle('thumbHoverColor', parseUIColor(value));
  }
  /** Color of the thumb while it is dragged; darker by default */
  get thumbPressedColor(): Immutable<Vector4> {
    return this.getVariantColor('thumbPressedColor', 'thumbColor', ['thumbImage']) ?? darken(this.thumbColor);
  }
  set thumbPressedColor(value: UIColorSource) {
    this.setStyle('thumbPressedColor', parseUIColor(value));
  }
  get thumbImage(): UIImageSource {
    return this.getStyle<UIImageSource>('thumbImage', null);
  }
  set thumbImage(value: UIImageSource) {
    this.setStyle('thumbImage', value ?? null);
  }
  /** Region of {@link UISlider.thumbImage}, or of {@link UIBox.image} when only this is set */
  get thumbImageRegion() {
    return this.getPartImage('thumbImage').region;
  }
  set thumbImageRegion(value: string) {
    this.setStyle('thumbImageRegion', value ?? '');
  }
  /** Radius of the corners of the thumb, which is round by default */
  get thumbRadius(): Immutable<Vector4> {
    return this.getStyle('thumbRadius', ROUND);
  }
  set thumbRadius(value: UIMarginSource) {
    this.setStyle('thumbRadius', parseUIMargin(value));
  }
  /** Color of the line around the thumb while the slider is chosen with the keyboard or a gamepad */
  get focusedBorderColor(): Immutable<Vector4> {
    return this.getStyle('focusedBorderColor', ON_COLOR);
  }
  set focusedBorderColor(value: UIColorSource) {
    this.setStyle('focusedBorderColor', parseUIColor(value));
  }
  /** Width of the line around the thumb while the slider is chosen with the keyboard or a gamepad */
  get focusedBorderWidth() {
    return this.getStyle('focusedBorderWidth', 5);
  }
  set focusedBorderWidth(value: number) {
    this.setStyle('focusedBorderWidth', value);
  }
  /** Sound to play when the mouse is moved over the slider, and when it is chosen with keys or a gamepad */
  get hoverSound() {
    return this.getStyle('hoverSound', '');
  }
  set hoverSound(value: string) {
    this.setStyle('hoverSound', value ?? '');
  }
  get hoverSoundCue() {
    return this.getPartStyle('hoverSoundCue', ['hoverSound'], '');
  }
  set hoverSoundCue(value: string) {
    this.setStyle('hoverSoundCue', value ?? '');
  }
  /**
   * Sound to play when the user has chosen another value: once when the thumb is let go of, and with each
   * press of a key. On a slider for the volume it tells how loud that is.
   */
  get changeSound() {
    return this.getStyle('changeSound', '');
  }
  set changeSound(value: string) {
    this.setStyle('changeSound', value ?? '');
  }
  get changeSoundCue() {
    return this.getPartStyle('changeSoundCue', ['changeSound'], '');
  }
  set changeSoundCue(value: string) {
    this.setStyle('changeSoundCue', value ?? '');
  }
  /** @internal */
  get _soundNames(): readonly string[] {
    return SLIDER_SOUNDS;
  }
  /** Opacity of the slider while it is not enabled */
  get disabledOpacity() {
    return this.getStyle('disabledOpacity', 0.45);
  }
  set disabledOpacity(value: number) {
    this.setStyle('disabledOpacity', value);
  }
  get paintOpacity() {
    return super.paintOpacity * (this.enabledInTree ? 1 : this.disabledOpacity);
  }
  onStateChanged(): void {
    this.invalidatePaint();
  }
  measure(): UISize {
    const { x, y } = this.thumbSize;
    return this.isVertical
      ? { width: Math.max(x, this.barThickness), height: 200 }
      : { width: 200, height: Math.max(y, this.barThickness) };
  }
  paint(painter: UIPainter): void {
    super.paint(painter);
    this.loadSounds();
    const { x: width, y: height } = this.thumbSize;
    const bar = this.getBarRect();
    const forward = this.direction === 'right' || this.direction === 'down';
    const share = forward ? this.fraction : 1 - this.fraction;
    const centerX = this.isVertical ? this.actualWidth / 2 : bar.x + bar.width * share;
    const centerY = this.isVertical ? bar.y + bar.height * share : this.actualHeight / 2;
    const isFocused = this.focused && !!this.document?.focusVisible;
    const { image, region } = this.getPartImage('thumbImage');
    painter.drawBox(centerX - width / 2, centerY - height / 2, width, height, {
      color:
        this._drag === 'dragging'
          ? this.thumbPressedColor
          : this.hovered || isFocused
            ? this.thumbHoverColor
            : this.thumbColor,
      ...this.getImageStyle(image, region),
      radius: this.thumbRadius,
      borderColor: this.focusedBorderColor,
      borderWidth: isFocused ? this.focusedBorderWidth : 0
    });
  }
  onPointer(ev: UIPointerEvent): void {
    const { x, y } = ev.getLocalPosition(this);
    const position = this.isVertical ? y : x;
    switch (ev.type) {
      case 'pointerdown':
        this._valueBefore = this.value;
        this._pressPosition = position;
        this._drag = ev.pointerType === 'mouse' ? 'dragging' : 'pressed';
        if (this._drag === 'dragging') {
          this.choosePosition(position);
        }
        this.invalidatePaint();
        break;
      case 'pointermove':
        if (
          this._drag === 'pressed' &&
          Math.abs(position - this._pressPosition) > DRAG_DISTANCE * (this.document?.cssPixel ?? 1)
        ) {
          this._drag = 'dragging';
        }
        if (this._drag === 'dragging') {
          this.choosePosition(position);
          // Not for what the slider is in, which might scroll
          ev.stopPropagation();
        }
        break;
      case 'pointerup':
      case 'pointercancel':
        if (this._drag === 'pressed' && ev.type === 'pointerup') {
          this.choosePosition(position);
        }
        if (this._drag !== 'none') {
          this._drag = 'none';
          this.invalidatePaint();
          if (this.value !== this._valueBefore) {
            this.commit();
          }
        }
        break;
    }
  }
  navigate(ev: UINavigationEvent): boolean {
    const isAlong = this.isVertical === (ev.direction === 'up' || ev.direction === 'down');
    if (isAlong && ev.step) {
      this.chooseByKey(this.value + (ev.direction === this.direction ? 1 : -1) * this.getKeyStep());
    }
    return isAlong;
  }
  onKey(ev: KeyboardEvent): boolean {
    if (ev.code !== 'Home' && ev.code !== 'End') {
      return false;
    }
    if (ev.type === 'keydown') {
      ev.preventDefault();
      this.chooseByKey(ev.code === 'Home' ? this.min : this.max);
    }
    return true;
  }
  /** The bar ends below the middle of the thumb at both ends */
  protected getBarRect(): UIRect {
    const vertical = this.isVertical;
    const width = this.actualWidth;
    const height = this.actualHeight;
    const { x: thumbWidth, y: thumbHeight } = this.thumbSize;
    const across = vertical ? width : height;
    const thickness = Math.min(this.barThickness || across, across);
    const side = (across - thickness) / 2;
    return vertical
      ? { x: side, y: thumbHeight / 2, width: thickness, height: Math.max(0, height - thumbHeight) }
      : { x: thumbWidth / 2, y: side, width: Math.max(0, width - thumbWidth), height: thickness };
  }
  private get isVertical() {
    return this.direction === 'up' || this.direction === 'down';
  }
  private getKeyStep() {
    return this._keyStep || this._step || (this.max - this.min) / 20;
  }
  /** Moves the thumb to a position along the slider */
  private choosePosition(position: number) {
    const { x, y, width, height } = this.getBarRect();
    const [start, length] = this.isVertical ? [y, height] : [x, width];
    const share = length > 0 ? Math.min(Math.max((position - start) / length, 0), 1) : 0;
    const forward = this.direction === 'right' || this.direction === 'down';
    this.choose(this.min + (this.max - this.min) * (forward ? share : 1 - share));
  }
  private chooseByKey(value: number) {
    if (this.choose(value)) {
      this.commit();
    }
  }
  /** The user is done with a change */
  private commit() {
    this.dispatchEvent('commit');
    // After the event, for a new volume to be heard
    this._makeSound('changeSound');
  }
  /** Sets the nearest value the user can choose */
  private choose(value: number) {
    const { min, max, _step: step } = this;
    if (step > 0) {
      // Without the noise of the sum, so that 0.1 + 0.2 is 0.3
      value = Number((min + Math.round((value - min) / step) * step).toPrecision(12));
    }
    value = Math.max(Math.min(value, max), min);
    if (value === this.value) {
      return false;
    }
    this.value = value;
    this.dispatchEvent('change');
    return true;
  }
}
