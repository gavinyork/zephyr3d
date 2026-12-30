import type { Immutable, Nullable } from '@zephyr3d/base';
import { parseColor, Vector2, Vector4 } from '@zephyr3d/base';
import type { Texture2D } from '@zephyr3d/device';
import type { ImageAtlasRegion } from '../asset/image_atlas';

/**
 * Whether an element is laid out, drawn, and reached by pointers.
 *
 * - `visible`: laid out and drawn. Receives pointers if it is interactive.
 * - `collapsed`: takes no space, as if it was not there.
 * - `hidden`: keeps its space but is neither drawn nor reached by pointers.
 * - `hitTestInvisible`: drawn, but pointers go through it and everything in it.
 * - `selfHitTestInvisible`: drawn, but pointers go through it, not through what is in it.
 *
 * @public
 */
export type UIVisibility = 'visible' | 'collapsed' | 'hidden' | 'hitTestInvisible' | 'selfHitTestInvisible';

/**
 * How an element appears and goes away, all but `none` while it fades in or out.
 *
 * - `none`: at once.
 * - `fade`: in its place.
 * - `fromLeft`, `fromRight`, `fromTop`, `fromBottom`: it comes from that side, and leaves to it.
 * - `zoom`: it grows to its size, and shrinks.
 *
 * @public
 */
export type UIShowEffect = 'none' | 'fade' | 'fromLeft' | 'fromRight' | 'fromTop' | 'fromBottom' | 'zoom';

/**
 * Place of an element along one axis of the space its container gives it.
 *
 * @public
 */
export type UIAlign = 'start' | 'center' | 'end' | 'fill';

/**
 * How the size of a document follows the size of the screen.
 *
 * - `scaleToFit`: by the axis where the screen is smallest relative to the design size, so the design
 *   area always fits. The rest of the screen is available to elements anchored to its edges.
 * - `shortestSide`, `longestSide`: by the shortest or the longest side of the screen.
 * - `horizontal`, `vertical`: by the width or the height alone.
 * - `none`: one unit is one CSS pixel.
 *
 * @public
 */
export type UIScaleMode = 'scaleToFit' | 'shortestSide' | 'longestSide' | 'horizontal' | 'vertical' | 'none';

/** @public */
export type UISize = { width: number; height: number };

/** @public */
export type UIRect = { x: number; y: number; width: number; height: number };

/**
 * Widths of the strips at the four edges of something.
 *
 * @public
 */
export type UIInsets = { left: number; top: number; right: number; bottom: number };

/**
 * A color: red, green, blue, alpha from 0 to 1 as in design tools (sRGB, alpha not multiplied in), or
 * a CSS color such as `#ffcc00`, `#ffcc0080` or `white`.
 *
 * @public
 */
export type UIColorSource = string | ArrayLike<number>;

/**
 * Four distances from the edges in the order left, top, right, bottom. One number stands for all
 * four, two for the horizontal and the vertical ones.
 *
 * @public
 */
export type UIMarginSource = number | ArrayLike<number>;

/**
 * An image: the path of an image file or of an image atlas (`.zatlas`), or a texture.
 *
 * @public
 */
export type UIImageSource = Nullable<string | Texture2D>;

/**
 * An image with the name of the region to show of it. The name is for image atlases; all of the atlas is
 * shown when it is empty.
 *
 * @public
 */
export type UIImageRef = { image: UIImageSource; region: string };

/**
 * An image that is loaded, in the form {@link UIPainter.drawBox} takes it.
 *
 * @public
 */
export type UIImagePart = {
  texture: Texture2D;
  /** The one of several images in the texture to show, null for all of it */
  region: Nullable<ImageAtlasRegion>;
};

/**
 * Properties of an object to set at once. Colors, vectors and margins are given in any of the forms the
 * property takes: an array, a single number, or for colors a CSS color.
 *
 * @public
 */
export type UIProps<T> = {
  [K in keyof T as T[K] extends (...args: any[]) => unknown ? never : K]?: T[K] extends ArrayLike<number>
    ? T[K] | ArrayLike<number> | number | string
    : T[K];
};

/**
 * Reads a color.
 *
 * @public
 */
export function parseUIColor(value: UIColorSource): Vector4 {
  if (typeof value !== 'string') {
    return new Vector4(value[0] ?? 0, value[1] ?? 0, value[2] ?? 0, value[3] ?? 1);
  }
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value.trim())?.[1];
  if (hex) {
    const digits = hex.length <= 4 ? [...hex].map((c) => c + c) : hex.match(/../g)!;
    const [r, g, b, a = 1] = digits.map((c) => parseInt(c, 16) / 255);
    return new Vector4(r, g, b, a);
  }
  const { r, g, b, a } = parseColor(value);
  return new Vector4(Math.pow(r, 1 / 2.2), Math.pow(g, 1 / 2.2), Math.pow(b, 1 / 2.2), a);
}

/**
 * Reads the distances from the four edges.
 *
 * @public
 */
export function parseUIMargin(value: UIMarginSource): Vector4 {
  if (typeof value === 'number') {
    return new Vector4(value, value, value, value);
  }
  const x = value[0] ?? 0;
  const y = value[1] ?? x;
  return new Vector4(x, y, value[2] ?? x, value[3] ?? y);
}

/** @internal */
export function parseUIVector2(value: number | ArrayLike<number>) {
  return typeof value === 'number' ? new Vector2(value, value) : new Vector2(value[0], value[1]);
}

/**
 * A 2D affine transform, mapping (x, y) to (a * x + c * y + tx, b * x + d * y + ty).
 *
 * @public
 */
export class UITransform {
  a = 1;
  b = 0;
  c = 0;
  d = 1;
  tx = 0;
  ty = 0;
  set(a: number, b: number, c: number, d: number, tx: number, ty: number) {
    this.a = a;
    this.b = b;
    this.c = c;
    this.d = d;
    this.tx = tx;
    this.ty = ty;
    return this;
  }
  copyFrom(other: Immutable<UITransform>) {
    return this.set(other.a, other.b, other.c, other.d, other.tx, other.ty);
  }
  clone() {
    return new UITransform().copyFrom(this);
  }
  /** Moves what this transform is applied to, before anything else is applied */
  translate(x: number, y: number) {
    this.tx += this.a * x + this.c * y;
    this.ty += this.b * x + this.d * y;
    return this;
  }
  /** Turns clockwise what this transform is applied to, before anything else is applied */
  rotate(degrees: number) {
    const angle = (degrees * Math.PI) / 180;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    return this.set(
      this.a * cos + this.c * sin,
      this.b * cos + this.d * sin,
      this.c * cos - this.a * sin,
      this.d * cos - this.b * sin,
      this.tx,
      this.ty
    );
  }
  /** Scales what this transform is applied to, before anything else is applied */
  scale(x: number, y = x) {
    this.a *= x;
    this.b *= x;
    this.c *= y;
    this.d *= y;
    return this;
  }
  /** Whether rectangles stay parallel to the axes and upright */
  get isAxisAligned() {
    return this.b === 0 && this.c === 0 && this.a > 0 && this.d > 0;
  }
  transformPoint(x: number, y: number, out: { x: number; y: number } = { x: 0, y: 0 }) {
    out.x = this.a * x + this.c * y + this.tx;
    out.y = this.b * x + this.d * y + this.ty;
    return out;
  }
  /**
   * Maps a transformed point back.
   * @returns `false` when the transform flattens everything, so that there is no way back
   */
  inverseTransformPoint(x: number, y: number, out: { x: number; y: number }) {
    const det = this.a * this.d - this.b * this.c;
    if (Math.abs(det) < 1e-12) {
      return false;
    }
    const dx = x - this.tx;
    const dy = y - this.ty;
    out.x = (this.d * dx - this.c * dy) / det;
    out.y = (this.a * dy - this.b * dx) / det;
    return true;
  }
  /** Smallest upright rectangle around a transformed rectangle */
  getBounds(x: number, y: number, width: number, height: number): UIRect {
    const cx = this.a * x + this.c * y + this.tx;
    const cy = this.b * x + this.d * y + this.ty;
    const ux = this.a * width;
    const uy = this.b * width;
    const vx = this.c * height;
    const vy = this.d * height;
    return {
      x: cx + Math.min(ux, 0) + Math.min(vx, 0),
      y: cy + Math.min(uy, 0) + Math.min(vy, 0),
      width: Math.abs(ux) + Math.abs(vx),
      height: Math.abs(uy) + Math.abs(vy)
    };
  }
}
