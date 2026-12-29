import type { Immutable, Nullable } from '@zephyr3d/base';
import { Vector4 } from '@zephyr3d/base';
import { DRAG_DISTANCE } from './controls';
import type { UIElement } from './element';
import type { UINavigationEvent, UIPointerEvent } from './events';
import type { UIPainter } from './painter';
import { UIStack } from './panels';
import type { UIColorSource, UIMarginSource, UIRect, UISize } from './types';
import { parseUIColor, parseUIMargin } from './types';
import { darken, lighten } from './widgets';

/**
 * When the scroll bar of a {@link UIScrollView} is there.
 *
 * - `auto`: if there is more than fits in the view.
 * - `always`: also if everything fits.
 * - `never`: the content is moved with the wheel, a finger, or the focus.
 *
 * @public
 */
export type UIScrollBarMode = 'auto' | 'always' | 'never';

const BAR_COLOR: Immutable<Vector4> = new Vector4(1, 1, 1, 0.35);
const TRACK_COLOR: Immutable<Vector4> = new Vector4(0, 0, 0, 0.25);
const BAR_RADIUS: Immutable<Vector4> = new Vector4(1000, 1000, 1000, 1000);
/** Share of the distance left that wheel scrolling covers in a second */
const ANIMATION_SPEED = 15;
/** Movement of a finger in this time before it is lifted gives the speed of the content after it, seconds */
const SAMPLE_TIME = 0.1;
/** Share of the speed the content loses in a second */
const FRICTION = 2;
/** Speed it loses in a second in addition, in CSS pixels per second */
const DRAG = 100;
/** The larger, the further the content can be pulled over its end */
const LOOSENESS = 50;
/** How fast it comes back, in CSS pixels per second */
const BOUNCE_SPEED = 1500;
/** Distance over the end from which on it comes back faster */
const BOUNCE_DISTANCE = 100;
const MIN_THUMB_SIZE = 24;

/**
 * Shows a part of what is in it and moves the rest into view: with the mouse wheel, a finger, the scroll
 * bar, the right stick of a gamepad, or when the focus moves on to something out of view.
 *
 * Children are below each other, or side by side when {@link UIScrollView.horizontal}, as in a
 * {@link UIVBox} or a {@link UIHBox}. For long texts without buttons, make it
 * {@link UIElement.focusable}, so that keys and gamepads can scroll it. Dispatches `scroll`.
 *
 * @public
 */
export class UIScrollView extends UIStack {
  private _horizontal = false;
  private _bar: UIScrollBarMode = 'auto';
  private _touchScrolling = true;
  /** Where the content is going, and where it is now */
  private _target = 0;
  private _offset = 0;
  private _maxOffset = 0;
  private _viewSize = 0;
  private _contentSize = 0;
  private _hasBar = false;
  /** How far the content is pulled over its end, before it resists, in CSS pixels */
  private _pull = 0;
  private _velocity = 0;
  private readonly _samples: { delta: number; time: number }[] = [];
  private _finger: Nullable<{ pointerId: number; start: number; last: number; scrolling: boolean }> = null;
  /** Where on the thumb of the scroll bar the pointer that drags it is, null when none does */
  private _grab: Nullable<number> = null;
  private _barHovered = false;
  constructor() {
    super();
    this.clipping = true;
    this.interactive = true;
  }
  get vertical() {
    return !this._horizontal;
  }
  /** Whether the content is wider than the view, not higher */
  get horizontal() {
    return this._horizontal;
  }
  set horizontal(value: boolean) {
    this._horizontal = !!value;
    this.invalidateLayout();
  }
  /** When the scroll bar is there. It has its own space beside the content. */
  get bar() {
    return this._bar;
  }
  set bar(value: UIScrollBarMode) {
    this._bar = value;
    this.invalidateLayout();
  }
  /** Whether the content can be dragged with a finger */
  get touchScrolling() {
    return this._touchScrolling;
  }
  set touchScrolling(value: boolean) {
    this._touchScrolling = !!value;
  }
  get barThickness() {
    return this.getStyle('barThickness', 10);
  }
  set barThickness(value: number) {
    this.setStyle('barThickness', value, 'layout');
  }
  /** Space between the content and the scroll bar */
  get barSpacing() {
    return this.getStyle('barSpacing', 8);
  }
  set barSpacing(value: number) {
    this.setStyle('barSpacing', value, 'layout');
  }
  /** Color of the part of the scroll bar that moves */
  get barColor(): Immutable<Vector4> {
    return this.getStyle('barColor', BAR_COLOR);
  }
  set barColor(value: UIColorSource) {
    this.setStyle('barColor', parseUIColor(value));
  }
  /** Color of the scroll bar behind the part that moves */
  get trackColor(): Immutable<Vector4> {
    return this.getStyle('trackColor', TRACK_COLOR);
  }
  set trackColor(value: UIColorSource) {
    this.setStyle('trackColor', parseUIColor(value));
  }
  get barRadius(): Immutable<Vector4> {
    return this.getStyle('barRadius', BAR_RADIUS);
  }
  set barRadius(value: UIMarginSource) {
    this.setStyle('barRadius', parseUIMargin(value));
  }
  /** How far the content is moved, from 0 to {@link UIScrollView.maxScrollOffset} */
  get scrollOffset() {
    return this._target;
  }
  set scrollOffset(value: number) {
    this.scrollTo(value);
  }
  /** The scroll offset at the end of the content, 0 when all of it fits in the view */
  get maxScrollOffset() {
    this.document?.updateLayout();
    return this._maxOffset;
  }
  /**
   * Moves the content.
   *
   * @param offset - See {@link UIScrollView.scrollOffset}. Infinity goes to the end.
   * @param animate - Move there smoothly
   */
  scrollTo(offset: number, animate = false) {
    this.document?.updateLayout();
    offset = Math.min(Math.max(offset, 0), this._maxOffset);
    this._velocity = 0;
    this._target = offset;
    if (animate && this.document && !this.document.designMode) {
      this.requestUpdate();
    } else {
      this.moveTo(offset);
    }
  }
  get scrollable() {
    return true;
  }
  scrollBy(deltaX: number, deltaY: number): boolean {
    const delta = this._horizontal ? deltaX : deltaY;
    const target = Math.min(Math.max(this._target + delta, 0), this._maxOffset);
    if (delta === 0 || target === this._target) {
      return false;
    }
    this.scrollTo(target);
    return true;
  }
  scrollsByFinger(deltaX: number, deltaY: number): boolean {
    const [along, across] = this._horizontal ? [deltaX, deltaY] : [deltaY, deltaX];
    return this._touchScrolling && this._maxOffset > 0 && Math.abs(along) >= Math.abs(across);
  }
  reveal(element: UIElement): void {
    const { x, y, width, height } = element.documentBounds;
    const from = this.along(this.documentToLocal(x, y));
    const to = this.along(this.documentToLocal(x + width, y + height));
    const start = Math.min(from, to) + this._offset;
    const end = Math.max(from, to) + this._offset;
    if (start < this._target) {
      this.scrollTo(start, true);
    } else if (end > this._target + this._viewSize) {
      this.scrollTo(end - this._viewSize, true);
    }
  }
  get clipRect(): UIRect {
    const bar = this._hasBar ? this.barThickness + this.barSpacing : 0;
    return {
      x: 0,
      y: 0,
      width: Math.max(0, this.actualWidth - (this._horizontal ? 0 : bar)),
      height: Math.max(0, this.actualHeight - (this._horizontal ? bar : 0))
    };
  }
  measure(availableWidth: number, availableHeight: number): UISize {
    const available = this._horizontal ? availableWidth : availableHeight;
    const side = this._horizontal ? availableHeight : availableWidth;
    const space = this._bar === 'never' ? 0 : this.barThickness + this.barSpacing;
    let bar = this._bar === 'always' ? space : 0;
    let content = this.measureContent(side - bar);
    if (this._bar === 'auto' && content.along > available) {
      bar = space;
      content = this.measureContent(side - bar);
    }
    // As small as what is around it requires, for the rest can be scrolled to
    const along = Math.min(content.along, available);
    const across = content.across + bar;
    return this._horizontal ? { width: along, height: across } : { width: across, height: along };
  }
  arrange(width: number, height: number): void {
    const view = this._horizontal ? width : height;
    const side = this._horizontal ? height : width;
    const space = this._bar === 'never' ? 0 : this.barThickness + this.barSpacing;
    let bar = this._bar === 'always' ? space : 0;
    let content = this.measureContent(side - bar).along;
    if (this._bar === 'auto' && content > view + 0.01) {
      bar = space;
      content = this.measureContent(side - bar).along;
    }
    this._hasBar = bar > 0;
    this._viewSize = view;
    this._contentSize = content;
    this._maxOffset = Math.max(0, content - view);
    this._target = Math.min(this._target, this._maxOffset);
    this._offset = Math.min(this._offset, this._maxOffset);
    const length = Math.max(content, view);
    const across = Math.max(0, side - bar);
    super.arrange(this._horizontal ? length : across, this._horizontal ? across : length);
  }
  paint(painter: UIPainter): void {
    if (!this._hasBar) {
      return;
    }
    const track = this.getTrackRect();
    painter.drawBox(track.x, track.y, track.width, track.height, {
      color: this.trackColor,
      radius: this.barRadius
    });
    const { start, size } = this.getThumb();
    if (this._maxOffset > 0) {
      const isFocused = this.focused && !!this.document?.focusVisible;
      const color =
        this._grab !== null
          ? darken(this.barColor)
          : this._barHovered || isFocused
            ? lighten(this.barColor)
            : this.barColor;
      const thumb = this._horizontal
        ? { ...track, x: track.x + start, width: size }
        : { ...track, y: track.y + start, height: size };
      painter.drawBox(thumb.x, thumb.y, thumb.width, thumb.height, { color, radius: this.barRadius });
    }
  }
  onPointer(ev: UIPointerEvent): void {
    const local = ev.getLocalPosition(this);
    switch (ev.type) {
      case 'wheel': {
        // A wheel that only turns one way scrolls both
        const delta = this._horizontal ? ev.deltaX || ev.deltaY : ev.deltaY;
        const target = Math.min(Math.max(this._target + delta, 0), this._maxOffset);
        if (target !== this._target) {
          this.scrollTo(target, true);
          ev.stopPropagation();
        }
        break;
      }
      case 'pointerdown':
        this._velocity = 0;
        if (ev.target === this && this.isOnBar(local)) {
          this.grabBar(this.along(local));
          ev.stopPropagation();
        } else if (ev.pointerType !== 'mouse' && this._touchScrolling && !this._finger) {
          const position = this.along(local);
          this._samples.length = 0;
          this._target = this._offset;
          this._finger = { pointerId: ev.pointerId, start: position, last: position, scrolling: false };
        }
        break;
      case 'pointermove':
        if (this._grab !== null) {
          this.dragBar(this.along(local));
          ev.stopPropagation();
        } else if (this._finger?.pointerId === ev.pointerId) {
          this.dragContent(ev, this.along(local));
        } else {
          this.setBarHovered(ev.target === this && this.isOnBar(local));
        }
        break;
      case 'pointerleave':
        this.setBarHovered(false);
        break;
      case 'pointerup':
      case 'pointercancel':
        if (this._grab !== null) {
          this._grab = null;
          this.invalidatePaint();
        } else if (this._finger?.pointerId === ev.pointerId) {
          this.releaseContent();
        }
        break;
    }
  }
  onStateChanged(): void {
    this.invalidatePaint();
  }
  navigate(ev: UINavigationEvent): boolean {
    const isAlong = this._horizontal === (ev.direction === 'left' || ev.direction === 'right');
    if (!this.focused || !isAlong || !ev.step) {
      return false;
    }
    const sign = ev.direction === 'right' || ev.direction === 'down' ? 1 : -1;
    // At its end the focus goes on
    return this.scrollSmoothly(sign * this._viewSize * 0.2);
  }
  onKey(ev: KeyboardEvent): boolean {
    const amounts: Partial<Record<string, number>> = {
      PageUp: -this._viewSize * 0.9,
      PageDown: this._viewSize * 0.9,
      Home: -Infinity,
      End: Infinity
    };
    const amount = amounts[ev.code];
    if (amount === undefined || this._maxOffset === 0) {
      return false;
    }
    if (ev.type === 'keydown') {
      ev.preventDefault();
      this.scrollSmoothly(amount);
    }
    return true;
  }
  update(deltaTime: number): boolean {
    if (this._finger) {
      return false;
    }
    const pixel = this.document?.cssPixel ?? 1;
    if (this._velocity !== 0) {
      this.slowDown(deltaTime);
      // Not further out once it is over the end
      if (this._pull === 0 || Math.sign(this._pull) !== Math.sign(this._velocity)) {
        this.dragBy(this._velocity * deltaTime * pixel);
      } else {
        this._velocity = 0;
      }
    } else if (this._offset !== this._target) {
      const distance = this._target - this._offset;
      const isNear = Math.abs(distance) < pixel * 0.1;
      this.moveTo(isNear ? this._target : this._offset + distance * Math.min(1, deltaTime * ANIMATION_SPEED));
    }
    if (this._pull !== 0) {
      const speed = BOUNCE_SPEED * Math.max(1, (Math.abs(this._pull) + 1) / BOUNCE_DISTANCE);
      const left = Math.max(0, Math.abs(this._pull) - speed * deltaTime);
      this._pull = Math.sign(this._pull) * left;
      this.invalidateLayout();
    }
    return this._velocity !== 0 || this._pull !== 0 || this._offset !== this._target;
  }
  protected arrangeChild(child: UIElement, x: number, y: number, width: number, height: number, angle = 0) {
    const offset = this._offset + this.getOverscroll();
    super.arrangeChild(
      child,
      this._horizontal ? x - offset : x,
      this._horizontal ? y : y - offset,
      width,
      height,
      angle
    );
  }
  private measureContent(side: number) {
    const { width, height } = this._horizontal
      ? super.measure(Infinity, side)
      : super.measure(side, Infinity);
    return this._horizontal ? { along: width, across: height } : { along: height, across: width };
  }
  private along({ x, y }: { x: number; y: number }) {
    return this._horizontal ? x : y;
  }
  /** Places the content without changing where it is going */
  private moveTo(offset: number) {
    if (offset !== this._offset) {
      this._offset = offset;
      this.invalidateLayout();
      this.dispatchEvent('scroll');
    }
  }
  private scrollSmoothly(delta: number) {
    const target = Math.min(Math.max(this._target + delta, 0), this._maxOffset);
    if (target === this._target) {
      return false;
    }
    this.scrollTo(target, true);
    return true;
  }

  // Dragging with a finger

  private dragContent(ev: UIPointerEvent, position: number) {
    const finger = this._finger!;
    const pixel = this.document?.cssPixel ?? 1;
    if (!finger.scrolling) {
      if (this._maxOffset === 0 || Math.abs(position - finger.start) <= DRAG_DISTANCE * pixel) {
        return;
      }
      // From now on the finger scrolls, and does not press what it was put on
      finger.scrolling = true;
      finger.last = position;
      this.document?.capturePointer(ev.pointerId, this);
    }
    ev.stopPropagation();
    const delta = finger.last - position;
    finger.last = position;
    this.addSample(delta / pixel);
    this.dragBy(delta);
  }
  private releaseContent() {
    const wasScrolling = this._finger!.scrolling;
    this._finger = null;
    if (wasScrolling) {
      // A finger that rested before it was lifted leaves the content where it is
      const last = this._samples[this._samples.length - 1];
      if (!last || getTime() - last.time > SAMPLE_TIME) {
        this._velocity = 0;
      }
    } else {
      this._velocity = 0;
    }
    if (this._velocity !== 0 || this._pull !== 0) {
      this.requestUpdate();
    }
  }
  /** Moves the content, and pulls it over its end */
  private dragBy(delta: number) {
    const isOver =
      (this._target === 0 && delta < 0) ||
      (this._target === this._maxOffset && delta > 0) ||
      (this._pull !== 0 && Math.sign(this._pull) !== Math.sign(delta));
    if (isOver && delta !== 0) {
      const old = this._pull;
      this._pull += delta / (this.document?.cssPixel ?? 1);
      if (old !== 0 && Math.sign(old) !== Math.sign(this._pull)) {
        this._pull = 0;
      }
      this.invalidateLayout();
    } else {
      this._target = Math.min(Math.max(this._target + delta, 0), this._maxOffset);
      this.moveTo(this._target);
    }
  }
  /** How far the content is over its end. It resists the more the further it is pulled. */
  private getOverscroll() {
    const amount = LOOSENESS * Math.log(Math.abs(this._pull) / LOOSENESS + 1);
    return Math.sign(this._pull) * amount * (this.document?.cssPixel ?? 1);
  }
  private addSample(delta: number) {
    const time = getTime();
    this._samples.push({ delta, time });
    while (time - this._samples[0].time > SAMPLE_TIME) {
      this._samples.shift();
    }
    const duration = time - this._samples[0].time;
    const total = this._samples.reduce((sum, sample) => sum + sample.delta, 0);
    this._velocity = duration > 0 ? total / duration : 0;
  }
  private slowDown(deltaTime: number) {
    const speed = Math.abs(this._velocity);
    const left = Math.max(0, speed - (FRICTION * speed + DRAG) * deltaTime);
    this._velocity = Math.sign(this._velocity) * left;
  }

  // The scroll bar

  private getTrackRect(): UIRect {
    const size = this.barThickness;
    return this._horizontal
      ? { x: 0, y: this.actualHeight - size, width: this.actualWidth, height: size }
      : { x: this.actualWidth - size, y: 0, width: size, height: this.actualHeight };
  }
  /** Place of the part that moves, along the track */
  private getThumb() {
    const share = this._contentSize > 0 ? Math.min(1, this._viewSize / this._contentSize) : 1;
    const size = Math.min(this._viewSize, Math.max(MIN_THUMB_SIZE, this._viewSize * share));
    const progress = this._maxOffset > 0 ? this._offset / this._maxOffset : 0;
    return { start: (this._viewSize - size) * progress, size };
  }
  private isOnBar({ x, y }: { x: number; y: number }) {
    const clip = this.clipRect;
    return this._hasBar && this._maxOffset > 0 && (this._horizontal ? y >= clip.height : x >= clip.width);
  }
  private grabBar(position: number) {
    const { start, size } = this.getThumb();
    const isOnThumb = position >= start && position < start + size;
    this._grab = isOnThumb ? position - start : size / 2;
    if (!isOnThumb) {
      this.dragBar(position);
    }
    this.invalidatePaint();
  }
  private dragBar(position: number) {
    const room = this._viewSize - this.getThumb().size;
    this.scrollTo(room > 0 ? ((position - this._grab!) / room) * this._maxOffset : 0);
  }
  private setBarHovered(hovered: boolean) {
    if (hovered !== this._barHovered) {
      this._barHovered = hovered;
      this.invalidatePaint();
    }
  }
}

function getTime() {
  return performance.now() / 1000;
}
