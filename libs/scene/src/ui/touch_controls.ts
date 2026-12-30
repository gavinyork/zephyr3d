import type { Immutable, Nullable } from '@zephyr3d/base';
import { Vector2, Vector4 } from '@zephyr3d/base';
import { getApp } from '../app/api';
import type { GamepadStickName } from '../app/gamepad';
import type { UIPointerEvent } from './events';
import type { UIPainter } from './painter';
import { UISafeArea } from './safe_area';
import type { UIColorSource, UIImageSource, UIMarginSource, UISize } from './types';
import { parseUIColor, parseUIMargin, parseUIVector2 } from './types';
import { UIBox } from './widgets';

/** Seconds until a stick nobody holds fades */
const FADE_DELAY = 0.5;
/** Seconds after that until it goes back to where it rests */
const REST_DELAY = 2;
/** Share of the way to its opacity a stick gets in a second */
const FADE_RATE = 3;
/** The same for the way to where it rests */
const REST_RATE = 10;
const BASE_COLOR: Immutable<Vector4> = new Vector4(0, 0, 0, 0.25);
const BASE_BORDER_COLOR: Immutable<Vector4> = new Vector4(1, 1, 1, 0.5);
const THUMB_COLOR: Immutable<Vector4> = new Vector4(1, 1, 1, 0.8);
/** More than any size, for a circle */
const ROUND: Immutable<Vector4> = new Vector4(1e4, 1e4, 1e4, 1e4);
const WHITE: Immutable<Vector4> = new Vector4(1, 1, 1, 1);

/**
 * A thumbstick on the touch screen.
 *
 * It moves a stick of the {@link InputManager.virtualGamepad}, so actions with a binding such as
 * `{ pad: 'LS' }` work with it as they do with a gamepad. The element is the area where the finger can be
 * put. In it are the base, which has the look of a {@link UIBox}, and the thumb on it. Dispatches `change`
 * when {@link UIVirtualStick.value} changes.
 *
 * @public
 */
export class UIVirtualStick extends UIBox {
  private _stick: GamepadStickName = 'LS';
  private _floating = true;
  private readonly _restPosition = new Vector2(0.5, 0.5);
  /** The pointer that holds it */
  private _pointerId: Nullable<number> = null;
  private readonly _value = { x: 0, y: 0 };
  /** Middle of the base while it is not where it rests */
  private _center: Nullable<{ x: number; y: number }> = null;
  /** 1 while it is used, 0 when it has faded */
  private _activity = 0;
  /** Seconds since it was let go */
  private _idleTime = 0;
  constructor() {
    super();
    this.interactive = true;
  }
  /** The stick of the gamepad it is */
  get stick() {
    return this._stick;
  }
  set stick(value: GamepadStickName) {
    if (value !== this._stick) {
      this.release();
      this._stick = value;
    }
  }
  /** Whether the base comes to the finger when it is put down. If not, it stays where it rests. */
  get floating() {
    return this._floating;
  }
  set floating(value: boolean) {
    this._floating = !!value;
  }
  /** Where in the area the base is while it is not used: 0, 0 is the upper left corner, 1, 1 the lower right */
  get restPosition(): Immutable<Vector2> {
    return this._restPosition;
  }
  set restPosition(value: number | ArrayLike<number>) {
    this._restPosition.set(parseUIVector2(value));
    this.invalidatePaint();
  }
  /** Diameter of the base. The thumb goes as far as its edge. */
  get baseSize() {
    return this.getStyle('baseSize', 220);
  }
  set baseSize(value: number) {
    this.setStyle('baseSize', Math.max(0, value || 0), 'layout');
  }
  /** Opacity while the stick is not used */
  get idleOpacity() {
    return this.getStyle('idleOpacity', 0.5);
  }
  set idleOpacity(value: number) {
    this.setStyle('idleOpacity', value);
  }
  get color(): Immutable<Vector4> {
    return this.getFillColor(this.image ? WHITE : BASE_COLOR);
  }
  set color(value: UIColorSource) {
    super.color = value;
  }
  get cornerRadius(): Immutable<Vector4> {
    return this.getStyle('cornerRadius', ROUND);
  }
  set cornerRadius(value: UIMarginSource) {
    super.cornerRadius = value;
  }
  get borderWidth() {
    return this.getPartStyle('borderWidth', ['image'], this.image ? 0 : 4);
  }
  set borderWidth(value: number) {
    super.borderWidth = value;
  }
  get borderColor(): Immutable<Vector4> {
    return this.getStyle('borderColor', BASE_BORDER_COLOR);
  }
  set borderColor(value: UIColorSource) {
    super.borderColor = value;
  }
  /** Diameter of the thumb */
  get thumbSize() {
    return this.getStyle('thumbSize', 100);
  }
  set thumbSize(value: number) {
    this.setStyle('thumbSize', Math.max(0, value || 0));
  }
  get thumbColor(): Immutable<Vector4> {
    return this.getPartColor('thumbColor', 'thumbImage', THUMB_COLOR);
  }
  set thumbColor(value: UIColorSource) {
    this.setStyle('thumbColor', parseUIColor(value));
  }
  get thumbImage(): UIImageSource {
    return this.getStyle<UIImageSource>('thumbImage', null);
  }
  set thumbImage(value: UIImageSource) {
    this.setStyle('thumbImage', value ?? null);
  }
  /** Region of {@link UIVirtualStick.thumbImage}, or of {@link UIBox.image} when only this is set */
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
  /** How far the stick is pushed: +x is right and +y is up, the length is at most 1 */
  get value(): Readonly<{ x: number; y: number }> {
    return this._value;
  }
  /** Whether a finger is on it */
  get held() {
    return this._pointerId !== null;
  }
  /** Middle of the base, in the units of the element */
  get center(): { x: number; y: number } {
    return this.keepInside(this._center ?? this.restCenter);
  }
  get paintOpacity() {
    const idle = this.idleOpacity;
    return super.paintOpacity * (idle + (1 - idle) * this._activity);
  }
  measure(): UISize {
    const size = this.baseSize;
    return { width: size, height: size };
  }
  paint(painter: UIPainter): void {
    const { x, y } = this.center;
    const { baseSize, thumbSize } = this;
    const { image, region } = this.getPartImage('thumbImage');
    const thumbX = x + (this._value.x * baseSize) / 2;
    const thumbY = y - (this._value.y * baseSize) / 2;
    painter.drawBox(x - baseSize / 2, y - baseSize / 2, baseSize, baseSize, this.getBoxStyle());
    painter.drawBox(thumbX - thumbSize / 2, thumbY - thumbSize / 2, thumbSize, thumbSize, {
      color: this.thumbColor,
      ...this.getImageStyle(image, region),
      radius: this.thumbRadius
    });
  }
  onPointer(ev: UIPointerEvent): void {
    switch (ev.type) {
      case 'pointerdown':
        // The first finger keeps it
        if (this._pointerId === null) {
          this._pointerId = ev.pointerId;
          this._activity = 1;
          const position = ev.getLocalPosition(this);
          this._center = this.keepInside(this._floating ? position : this.restCenter);
          this.follow(position);
        }
        break;
      case 'pointermove':
        if (this._pointerId === ev.pointerId) {
          this.follow(ev.getLocalPosition(this));
          // Not for what the stick is in, which might scroll
          ev.stopPropagation();
        }
        break;
      case 'pointerup':
      case 'pointercancel':
        if (this._pointerId === ev.pointerId) {
          this.release();
        }
        break;
    }
  }
  update(deltaTime: number): boolean {
    if (this.held) {
      return false;
    }
    this._idleTime += deltaTime;
    if (this._idleTime > FADE_DELAY) {
      this._activity = approach(this._activity, 0, FADE_RATE * deltaTime);
      this.invalidatePaint();
    }
    if (this._center && this._idleTime > FADE_DELAY + REST_DELAY) {
      const rest = this.keepInside(this.restCenter);
      const pixel = this.document?.cssPixel ?? 1;
      const x = approach(this._center.x, rest.x, REST_RATE * deltaTime, pixel / 2);
      const y = approach(this._center.y, rest.y, REST_RATE * deltaTime, pixel / 2);
      this._center = x === rest.x && y === rest.y ? null : { x, y };
      this.invalidatePaint();
    }
    return this._activity > 0 || !!this._center;
  }
  private get restCenter() {
    return {
      x: this._restPosition.x * this.actualWidth,
      y: this._restPosition.y * this.actualHeight
    };
  }
  /** Moves a center of the base so that the base is in the element, if it is not too small for it */
  private keepInside({ x, y }: { x: number; y: number }) {
    const radius = this.baseSize / 2;
    const { actualWidth: width, actualHeight: height } = this;
    return {
      x: width < radius * 2 ? width / 2 : Math.min(Math.max(x, radius), width - radius),
      y: height < radius * 2 ? height / 2 : Math.min(Math.max(y, radius), height - radius)
    };
  }
  /** Pushes the thumb to the finger, or as far to it as it goes */
  private follow(position: { x: number; y: number }) {
    const { x, y } = this.center;
    const radius = this.baseSize / 2;
    const dx = position.x - x;
    const dy = position.y - y;
    const scale = radius > 0 ? 1 / Math.max(radius, Math.hypot(dx, dy)) : 0;
    this.push(dx * scale, -dy * scale);
  }
  private release() {
    if (this.held) {
      this._pointerId = null;
      this._idleTime = 0;
      this.push(0, 0);
      this.requestUpdate();
    }
  }
  private push(x: number, y: number) {
    // Not -0
    x += 0;
    y += 0;
    this.invalidatePaint();
    if (x !== this._value.x || y !== this._value.y) {
      this._value.x = x;
      this._value.y = y;
      getApp()?.inputManager?.virtualGamepad?.setStick(this._stick, x, y);
      this.dispatchEvent('change');
    }
  }
}

/** Goes a share of the way to a value, and all of it when it is near */
function approach(value: number, target: number, share: number, near = 0.01) {
  const next = value + (target - value) * Math.min(1, share);
  return Math.abs(target - next) < near ? target : next;
}

/**
 * Holds the sticks and buttons for playing on a touch screen, and keeps clear of the notch of a phone.
 *
 * It is only shown where they are of use, see {@link UIManager.touchControls}. A document that is not opened
 * with {@link UIManager.open} always shows it.
 *
 * @public
 */
export class UITouchControls extends UISafeArea {
  get visible() {
    return this.isVisibilityOn && (this.document?._uiManager?.touchControlsShown ?? true);
  }
  set visible(value: boolean) {
    if (value !== this.isVisibilityOn) {
      this.visibility = value ? 'visible' : 'collapsed';
    }
  }
  /**
   * To call when {@link UIManager.touchControlsShown} changed
   * @internal
   */
  _shownChanged() {
    if (this.isVisibilityOn) {
      this.document?._visibilityChanged(this);
      this.document?._transformChanged();
    }
  }
  private get isVisibilityOn() {
    return this.visibility !== 'collapsed' && this.visibility !== 'hidden';
  }
}
