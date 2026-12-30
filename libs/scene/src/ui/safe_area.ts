import type { UIElement } from './element';
import { UICanvas } from './panels';
import type { UIInsets, UIRect, UISize } from './types';

/**
 * A canvas that keeps clear of the parts of a phone screen where the interface would be covered: the notch,
 * the rounded corners and the bar at the bottom, see {@link UIDocument.safeInsets}. On other screens it is
 * like any {@link UICanvas}.
 *
 * It has to cover the whole screen. Backgrounds that go to the edges belong next to it, not into it.
 *
 * @public
 */
export class UISafeArea extends UICanvas {
  private readonly _pads: Record<keyof UIInsets, boolean> = {
    left: true,
    top: true,
    right: true,
    bottom: true
  };
  /** Whether to keep clear of the left edge */
  get padLeft() {
    return this._pads.left;
  }
  set padLeft(value: boolean) {
    this.setPad('left', value);
  }
  /** Whether to keep clear of the upper edge */
  get padTop() {
    return this._pads.top;
  }
  set padTop(value: boolean) {
    this.setPad('top', value);
  }
  /** Whether to keep clear of the right edge */
  get padRight() {
    return this._pads.right;
  }
  set padRight(value: boolean) {
    this.setPad('right', value);
  }
  /** Whether to keep clear of the lower edge */
  get padBottom() {
    return this._pads.bottom;
  }
  set padBottom(value: boolean) {
    this.setPad('bottom', value);
  }
  /** The space that is kept clear, in units of the document */
  get insets(): UIInsets {
    const { left, top, right, bottom } = this._pads;
    const safe = this.document?.safeInsets;
    return {
      left: left && safe ? safe.left : 0,
      top: top && safe ? safe.top : 0,
      right: right && safe ? safe.right : 0,
      bottom: bottom && safe ? safe.bottom : 0
    };
  }
  get contentRect(): UIRect {
    const { left, top, right, bottom } = this.insets;
    return {
      x: left,
      y: top,
      width: Math.max(0, this.actualWidth - left - right),
      height: Math.max(0, this.actualHeight - top - bottom)
    };
  }
  measure(availableWidth: number, availableHeight: number): UISize {
    const { left, top, right, bottom } = this.insets;
    const { width, height } = super.measure(availableWidth - left - right, availableHeight - top - bottom);
    return { width: width + left + right, height: height + top + bottom };
  }
  arrange(): void {
    const { width, height } = this.contentRect;
    super.arrange(width, height);
  }
  protected arrangeChild(child: UIElement, x: number, y: number, width: number, height: number, angle = 0) {
    const { left, top } = this.insets;
    super.arrangeChild(child, x + left, y + top, width, height, angle);
  }
  private setPad(side: keyof UIInsets, value: boolean) {
    this._pads[side] = !!value;
    this.invalidateLayout();
  }
}
