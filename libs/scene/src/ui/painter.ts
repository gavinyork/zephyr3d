import type { Immutable, Nullable } from '@zephyr3d/base';
import type { Texture2D } from '@zephyr3d/device';
import { getEngine } from '../app/api';
import type { ImageAtlasRegion } from '../asset/image_atlas';
import type { FontAsset } from '../text/font';
import type { GlyphFont } from '../text/runtime/glyph_font';
import type { ParagraphLayout, ParagraphOptions } from '../text/runtime/paragraph';
import { layoutParagraph } from '../text/runtime/paragraph';
import { SystemFont } from '../text/runtime/system_font';
import type { QuadBatch, QuadBatchMeshDesc, QuadDesc } from './quad_batch';
import { QuadKind } from './quad_batch';
import type { UIShader } from './shader';
import type { UIMarginSource, UIRect } from './types';
import { UITransform } from './types';

/**
 * How an image fills a rectangle.
 *
 * - `stretch`: takes the shape of the rectangle.
 * - `slice`: the borders given by the slice margins keep their width, only the middle stretches. The
 *   default for a region of an atlas that has borders.
 * - `tile`: repeats at its own size.
 * - `contain`: keeps its proportions, as large as fits in the rectangle.
 * - `cover`: keeps its proportions and covers the rectangle; what sticks out is cut.
 *
 * @public
 */
export type UIImageMode = 'stretch' | 'slice' | 'tile' | 'contain' | 'cover';

/** @public */
export type UIBoxStyle = {
  /** Fill color, multiplied with the image if there is one; white by default */
  color?: ArrayLike<number>;
  texture?: Nullable<Texture2D>;
  /** The image is this one of several in the texture */
  region?: Nullable<ImageAtlasRegion>;
  /** Part of the image to use: left, top, right, bottom, as fractions of its size */
  uv?: ArrayLike<number>;
  mode?: UIImageMode;
  /**
   * Widths of the borders that do not stretch, for the `slice` mode, in pixels of the image. Those of the
   * region by default.
   */
  slice?: UIMarginSource;
  /** Size of a texel in the `slice` and `tile` modes, 1 by default */
  imageScale?: number;
  /** Radius of the corners, or of the top left, top right, bottom right and bottom left one */
  radius?: number | ArrayLike<number>;
  /** The border is inside of the rectangle */
  borderWidth?: number;
  borderColor?: ArrayLike<number>;
  /**
   * How much is uncovered, clockwise from the top around the center, from 0 to 1. Less than 1 leaves the
   * corners as they are and stretches the image.
   */
  sweep?: number;
};

/** @public */
export type UIArcStyle = {
  outerRadius: number;
  /** 0 by default, which makes a sector instead of a ring */
  innerRadius?: number;
  /** In degrees, clockwise from the top; 0 by default */
  startAngle?: number;
  /** In degrees, clockwise from the top; 360 by default */
  endAngle?: number;
  color?: ArrayLike<number>;
  texture?: Nullable<Texture2D>;
  /** The image is this one of several in the texture */
  region?: Nullable<ImageAtlasRegion>;
  borderWidth?: number;
  borderColor?: ArrayLike<number>;
};

/** @public */
export type UITextStyle = {
  color?: ArrayLike<number>;
  /** Width of the outline around the glyphs, at most about an eighth of the font size */
  outlineWidth?: number;
  outlineColor?: ArrayLike<number>;
  shadowOffset?: ArrayLike<number>;
  /** Drawn when its alpha is not 0 */
  shadowColor?: ArrayLike<number>;
};

type PainterState = {
  transform: UITransform;
  opacity: number;
  clip: Nullable<UIRect>;
  pixelSnapping: boolean;
  shader: Nullable<UIShader>;
};

const WHITE: readonly number[] = [1, 1, 1, 1];
const BLACK: readonly number[] = [0, 0, 0, 1];
const FULL_UV: readonly number[] = [0, 0, 1, 1];

/**
 * Draws an element.
 *
 * Coordinates are units of the element from its top left corner. What is drawn first is covered by what
 * is drawn later, children are drawn after their parent.
 *
 * Passed to {@link UIElement.paint}. Drawing is recorded and replayed until something changes, so an
 * element that wants to look different calls {@link UIElement.invalidatePaint}.
 *
 * @public
 */
export class UIPainter {
  private readonly _batch: QuadBatch;
  private _state: PainterState;
  private readonly _stack: PainterState[];
  /** Fonts of the element being drawn, by preference */
  private _fonts: readonly GlyphFont[];
  constructor(batch: QuadBatch) {
    this._batch = batch;
    this._stack = [];
    this._fonts = [];
    this._state = {
      transform: new UITransform(),
      opacity: 1,
      clip: null,
      pixelSnapping: true,
      shader: null
    };
  }
  /** From the coordinates of the element to pixels */
  get transform(): Immutable<UITransform> {
    return this._state.transform;
  }
  /** Multiplies the alpha of everything drawn */
  get opacity() {
    return this._state.opacity;
  }
  set opacity(value: number) {
    this._state.opacity = value;
  }
  /**
   * Whether edges of upright rectangles and baselines of text move to the nearest whole pixel, which
   * keeps them sharp. Off for elements with a render transform, so that they move smoothly.
   */
  get pixelSnapping() {
    return this._state.pixelSnapping;
  }
  set pixelSnapping(value: boolean) {
    this._state.pixelSnapping = value;
  }
  /** Colors what is drawn, null for the default */
  get shader() {
    return this._state.shader;
  }
  set shader(shader: Nullable<UIShader>) {
    this._state.shader = shader;
  }
  /** @internal */
  get _depth() {
    return this._stack.length;
  }
  /** @internal */
  _setTransform(transform: Immutable<UITransform>) {
    this._state.transform.copyFrom(transform);
  }
  /** @internal */
  _setFonts(fonts: readonly GlyphFont[]) {
    this._fonts = fonts;
  }
  /** Keeps the transform, opacity, clipping, pixel snapping and shader for {@link UIPainter.restore} */
  save() {
    this._stack.push({ ...this._state, transform: this._state.transform.clone() });
    return this;
  }
  /** Returns to what the last {@link UIPainter.save} kept */
  restore() {
    const state = this._stack.pop();
    if (!state) {
      throw new Error('UIPainter: restore() without save()');
    }
    this._state = state;
    return this;
  }
  /** Moves what is drawn from now on */
  translate(x: number, y: number) {
    this._state.transform.translate(x, y);
    return this;
  }
  /** Turns what is drawn from now on clockwise around the origin */
  rotate(degrees: number) {
    this._state.transform.rotate(degrees);
    return this;
  }
  /** Scales what is drawn from now on */
  scale(x: number, y = x) {
    this._state.transform.scale(x, y);
    return this;
  }
  /**
   * Draws only inside of a rectangle from now on, and inside of the ones set before.
   * When the element is turned, the upright rectangle around it counts.
   */
  clip(x: number, y: number, width: number, height: number) {
    const bounds = this._state.transform.getBounds(x, y, width, height);
    const current = this._state.clip;
    let left = Math.round(bounds.x);
    let top = Math.round(bounds.y);
    let right = Math.round(bounds.x + bounds.width);
    let bottom = Math.round(bounds.y + bounds.height);
    if (current) {
      left = Math.max(left, current.x);
      top = Math.max(top, current.y);
      right = Math.min(right, current.x + current.width);
      bottom = Math.min(bottom, current.y + current.height);
    }
    this._state.clip = {
      x: left,
      y: top,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top)
    };
    return this;
  }
  /** Draws a rectangle filled with a color or an image */
  drawBox(x: number, y: number, width: number, height: number, style: UIBoxStyle = {}) {
    const { texture = null, region = null, imageScale = 1, sweep = 1 } = style;
    const mode = sweep < 1 ? 'stretch' : (style.mode ?? (region?.hasBorder ? 'slice' : 'stretch'));
    const part = style.uv ?? FULL_UV;
    const image = region ?? texture ?? { width: 1, height: 1 };
    const imageWidth = image.width * Math.abs(part[2] - part[0]);
    const imageHeight = image.height * Math.abs(part[3] - part[1]);
    let uv = region ? getPart(region.uv, part) : part;
    if (sweep <= 0) {
      return this;
    }
    if (texture && (mode === 'contain' || mode === 'cover')) {
      const scaleX = width / imageWidth;
      const scaleY = height / imageHeight;
      if (mode === 'contain') {
        const scale = Math.min(scaleX, scaleY);
        x += (width - imageWidth * scale) * 0.5;
        y += (height - imageHeight * scale) * 0.5;
        width = imageWidth * scale;
        height = imageHeight * scale;
      } else {
        const scale = Math.max(scaleX, scaleY);
        const cutX = ((1 - scaleX / scale) * (uv[2] - uv[0])) / 2;
        const cutY = ((1 - scaleY / scale) * (uv[3] - uv[1])) / 2;
        uv = [uv[0] + cutX, uv[1] + cutY, uv[2] - cutX, uv[3] - cutY];
      }
    }
    let borderWidth = style.borderWidth ?? 0;
    const transform = this._state.transform;
    if (this._state.pixelSnapping && transform.isAxisAligned) {
      const left = Math.round(transform.a * x + transform.tx);
      const top = Math.round(transform.d * y + transform.ty);
      const right = Math.round(transform.a * (x + width) + transform.tx);
      const bottom = Math.round(transform.d * (y + height) + transform.ty);
      x = (left - transform.tx) / transform.a;
      y = (top - transform.ty) / transform.d;
      width = (right - left) / transform.a;
      height = (bottom - top) / transform.d;
      if (borderWidth > 0) {
        borderWidth = Math.max(1, Math.round(borderWidth * transform.a)) / transform.a;
      }
    }
    const quad: QuadDesc = {
      kind: QuadKind.Box,
      x,
      y,
      width,
      height,
      color: style.color ?? WHITE,
      borderColor: style.borderColor,
      borderWidth,
      texture,
      uv,
      uvBounds: region?.uvBounds
    };
    if (sweep < 1) {
      quad.kind = QuadKind.Sweep;
      quad.shape = [sweep, 0, 0, 0];
    } else if (texture && mode === 'slice') {
      const slice = style.slice ?? region?.border ?? 0;
      // The texture may be smaller than the image the region was made for
      const texelsX = (texture.width * Math.abs(uv[2] - uv[0])) / imageWidth;
      const texelsY = (texture.height * Math.abs(uv[3] - uv[1])) / imageHeight;
      quad.kind = QuadKind.NineSlice;
      quad.shape = (typeof slice === 'number' ? [slice, slice, slice, slice] : Array.from(slice)).map(
        (border, side) => border * (side % 2 === 0 ? texelsX : texelsY)
      );
      quad.scale = imageScale / texelsX;
    } else {
      quad.shape = getCornerRadii(style.radius, width, height);
      if (texture && mode === 'tile') {
        if (!region && isFullUV(part)) {
          quad.uv = [0, 0, width / (imageWidth * imageScale), height / (imageHeight * imageScale)];
          quad.repeat = true;
        } else {
          quad.kind = QuadKind.Tile;
          quad.scale = (imageScale * imageWidth) / (texture.width * Math.abs(uv[2] - uv[0]));
          quad.uvBounds ??= sortUV(uv);
        }
      }
    }
    this.addQuad(quad);
    return this;
  }
  /** Draws a sector, a ring, or a part of a ring around a point */
  drawArc(centerX: number, centerY: number, style: UIArcStyle) {
    const { outerRadius, innerRadius = 0, startAngle = 0, endAngle = 360 } = style;
    if (endAngle > startAngle && outerRadius > innerRadius) {
      this.addQuad({
        kind: QuadKind.Arc,
        x: centerX - outerRadius,
        y: centerY - outerRadius,
        width: outerRadius * 2,
        height: outerRadius * 2,
        color: style.color ?? WHITE,
        borderColor: style.borderColor,
        borderWidth: style.borderWidth,
        texture: style.texture,
        uv: style.region?.uv,
        uvBounds: style.region?.uvBounds,
        shape: [innerRadius, outerRadius, (startAngle * Math.PI) / 180, (endAngle * Math.PI) / 180]
      });
    }
    return this;
  }
  /** Draws triangles. Their edges are not antialiased. */
  drawMesh(mesh: QuadBatchMeshDesc) {
    const { transform, opacity, clip, shader } = this._state;
    this._batch.addMesh(mesh, transform, opacity, clip, shader);
    return this;
  }
  /** Draws text laid out by {@link layoutParagraph} */
  drawParagraph(layout: ParagraphLayout, x: number, y: number, style: UITextStyle = {}) {
    const { shadowColor, shadowOffset, outlineColor, outlineWidth = 0 } = style;
    const color = style.color ?? WHITE;
    if (shadowColor && shadowColor[3] > 0) {
      const offsetX = shadowOffset?.[0] ?? 0;
      const offsetY = shadowOffset?.[1] ?? 0;
      this.drawGlyphs(layout, x + offsetX, y + offsetY, shadowColor, outlineWidth);
    }
    if (outlineWidth > 0) {
      // All outlines before all glyphs, or the outline of a letter would cover the one before it
      this.drawGlyphs(layout, x, y, outlineColor ?? BLACK, outlineWidth);
    }
    this.drawGlyphs(layout, x, y, color, 0);
    return this;
  }
  /**
   * Lays out and draws text, in the fonts of the element unless others are given.
   * Elements whose text seldom changes do better to keep the result of {@link layoutParagraph} and draw
   * it with {@link UIPainter.drawParagraph}.
   */
  drawText(
    text: string,
    x: number,
    y: number,
    options: Omit<ParagraphOptions, 'fonts'> & { fonts?: readonly GlyphFont[] } & UITextStyle
  ) {
    const fonts = options.fonts ?? (this._fonts.length > 0 ? this._fonts : [SystemFont.get()]);
    return this.drawParagraph(layoutParagraph(text, { ...options, fonts }), x, y, options);
  }
  private drawGlyphs(
    layout: ParagraphLayout,
    x: number,
    y: number,
    color: ArrayLike<number>,
    outlineWidth: number
  ) {
    const atlases = getEngine().msdfTextAtlasManager;
    const transform = this._state.transform;
    const snap = this._state.pixelSnapping && transform.isAxisAligned;
    if (snap) {
      x = (Math.round(transform.a * x + transform.tx) - transform.tx) / transform.a;
    }
    for (const glyph of layout.glyphs) {
      const atlas = atlases.getAtlas(glyph.font as FontAsset | SystemFont);
      const info = atlas.ensureGlyph(glyph.glyphIndex);
      if (!info) {
        continue;
      }
      const scale = layout.fontSize / glyph.font.metrics.unitsPerEm;
      let baseline = y + glyph.y;
      if (snap) {
        baseline = (Math.round(transform.d * baseline + transform.ty) - transform.ty) / transform.d;
      }
      this.addQuad({
        kind: QuadKind.Glyph,
        x: x + glyph.x + info.planeLeft * scale,
        y: baseline - info.planeTop * scale,
        width: (info.planeRight - info.planeLeft) * scale,
        height: (info.planeTop - info.planeBottom) * scale,
        color,
        borderColor: color,
        borderWidth: outlineWidth,
        texture: atlas.getAtlasTexture(info.atlasIndex),
        uv: [info.uMin, info.vMin, info.uMax, info.vMax],
        // The range is that on one side of the outline
        scale: atlas.distanceRange * 2
      });
    }
  }
  private addQuad(quad: QuadDesc) {
    const { transform, opacity, clip, shader } = this._state;
    this._batch.addQuad(quad, transform, opacity, clip, shader);
  }
}

/** Texture coordinates of a part of an image, given as fractions of the image */
function getPart(uv: ArrayLike<number>, part: ArrayLike<number>) {
  const width = uv[2] - uv[0];
  const height = uv[3] - uv[1];
  return [
    uv[0] + width * part[0],
    uv[1] + height * part[1],
    uv[0] + width * part[2],
    uv[1] + height * part[3]
  ];
}

function isFullUV(uv: ArrayLike<number>) {
  return FULL_UV.every((value, i) => uv[i] === value);
}

/** The same rectangle with the smaller coordinates first */
function sortUV(uv: ArrayLike<number>) {
  return [Math.min(uv[0], uv[2]), Math.min(uv[1], uv[3]), Math.max(uv[0], uv[2]), Math.max(uv[1], uv[3])];
}

/** Radii of the four corners, made smaller when they do not fit */
function getCornerRadii(
  radius: number | ArrayLike<number> | undefined,
  width: number,
  height: number
): ArrayLike<number> | undefined {
  if (!radius) {
    return undefined;
  }
  const radii =
    typeof radius === 'number'
      ? [radius, radius, radius, radius]
      : [radius[0], radius[1], radius[2], radius[3]];
  // As browsers do: all shrink together until those on each side fit
  const scale = Math.min(
    1,
    width / Math.max(radii[0] + radii[1], radii[3] + radii[2], 1e-6),
    height / Math.max(radii[0] + radii[3], radii[1] + radii[2], 1e-6)
  );
  return radii.map((r) => Math.max(r, 0) * scale);
}
