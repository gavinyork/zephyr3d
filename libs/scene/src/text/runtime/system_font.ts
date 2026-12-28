import type { GlyphFont, GlyphFontMetrics } from './glyph_font';

/**
 * Selects one of the fonts installed on the system, in CSS terms.
 *
 * @public
 */
export type SystemFontOptions = {
  /** CSS font family list, `system-ui, sans-serif` by default */
  family?: string;
  /** CSS font weight, 400 by default */
  weight?: number;
  italic?: boolean;
};

/**
 * Texels a glyph is drawn to, relative to the pen position on the baseline.
 *
 * @internal
 */
export type RasterBox = {
  width: number;
  height: number;
  /** Texels from the pen position to the left side */
  left: number;
  /** Texels from the baseline up to the top side */
  top: number;
};

type Bounds = readonly [left: number, right: number, top: number, bottom: number];

const DEFAULT_FAMILY = 'system-ui, sans-serif';
/** Size glyphs are measured at, which makes it the units per em */
const MEASURE_SIZE = 100;

/**
 * Blocks whose characters all have the same width, with a character that fills its square well.
 * Measuring takes the browser a fifth of a millisecond per character, which adds up for a page of
 * ideographs, so only this one is measured.
 */
const UNIFORM_BLOCKS: readonly [number, number, string][] = [
  [0x3400, 0x4dbf, '國'],
  [0x4e00, 0x9fff, '國'],
  [0xac00, 0xd7a3, '뷁']
];
/** Top and bottom of the square ideographs are designed in, as OpenType fonts place it by default */
const IDEOGRAPHIC_TOP = MEASURE_SIZE * 0.88;
const IDEOGRAPHIC_BOTTOM = MEASURE_SIZE * -0.12;
/** How far strokes may reach out of that square */
const UNIFORM_MARGIN = MEASURE_SIZE * 0.04;

/**
 * A font installed on the system, drawn by the browser.
 *
 * It needs no download and covers whatever the system can display, falling back to other installed
 * fonts for characters its family lacks. In return, text looks different from one system to another.
 *
 * Glyphs become single-channel distance fields, so color glyphs such as emoji lose their colors.
 *
 * @public
 */
export class SystemFont implements GlyphFont {
  private static readonly _fonts: Map<string, SystemFont> = new Map();
  private static _context: CanvasRenderingContext2D | null = null;
  private static _contextFont = '';
  private readonly _family: string;
  private readonly _weight: number;
  private readonly _italic: boolean;
  private _metrics: GlyphFontMetrics | null;
  private readonly _indices: Map<string, number>;
  private readonly _graphemes: string[];
  private readonly _advances: number[];
  /** Bounds of each glyph at the measuring size, up and right positive */
  private readonly _bounds: Bounds[];
  private readonly _samples: Map<string, { advance: number; bounds: Bounds }>;
  private readonly _kerning: Map<string, number>;
  private constructor(options: Required<SystemFontOptions>) {
    this._family = options.family;
    this._weight = options.weight;
    this._italic = options.italic;
    this._metrics = null;
    this._indices = new Map();
    // Index 0 stands for a missing glyph
    this._graphemes = [''];
    this._advances = [0];
    this._bounds = [[0, 0, 0, 0]];
    this._samples = new Map();
    this._kerning = new Map();
  }
  /** Gets the font for the given options; equal options give the same object */
  static get(options?: SystemFontOptions): SystemFont {
    const family = options?.family?.trim() || DEFAULT_FAMILY;
    const weight = options?.weight ?? 400;
    const italic = !!options?.italic;
    const key = `${italic ? 'italic' : 'normal'} ${weight} ${family}`;
    let font = this._fonts.get(key);
    if (!font) {
      font = new SystemFont({ family, weight, italic });
      this._fonts.set(key, font);
    }
    return font;
  }
  get family() {
    return this._family;
  }
  get weight() {
    return this._weight;
  }
  get italic() {
    return this._italic;
  }
  get metrics(): GlyphFontMetrics {
    if (!this._metrics) {
      const m = this.prepare(MEASURE_SIZE).measureText('Mg');
      this._metrics = {
        unitsPerEm: MEASURE_SIZE,
        ascent: m.fontBoundingBoxAscent ?? MEASURE_SIZE * 0.9,
        descent: -(m.fontBoundingBoxDescent ?? MEASURE_SIZE * 0.25),
        lineGap: 0
      };
    }
    return this._metrics;
  }
  findGlyph(grapheme: string): number {
    let index = this._indices.get(grapheme);
    if (index === undefined) {
      index = this._graphemes.length;
      this._graphemes.push(grapheme);
      this.measure(grapheme);
      this._indices.set(grapheme, index);
    }
    return index;
  }
  getAdvance(glyphIndex: number): number {
    return this._advances[glyphIndex] ?? 0;
  }
  getKerning(leftGlyphIndex: number, rightGlyphIndex: number): number {
    const left = this._graphemes[leftGlyphIndex];
    const right = this._graphemes[rightGlyphIndex];
    // Ideographs are set solid; measuring every pair of them would only cost time
    if (!left || !right || left.charCodeAt(0) >= 0x2e80 || right.charCodeAt(0) >= 0x2e80) {
      return 0;
    }
    const key = `${leftGlyphIndex},${rightGlyphIndex}`;
    let kerning = this._kerning.get(key);
    if (kerning === undefined) {
      const width = this.prepare(MEASURE_SIZE).measureText(left + right).width;
      kerning = width - this._advances[leftGlyphIndex] - this._advances[rightGlyphIndex];
      this._kerning.set(key, kerning);
    }
    return kerning;
  }
  /**
   * Gets the texels needed to draw a glyph.
   *
   * @param glyphIndex - Glyph index from {@link SystemFont.findGlyph}.
   * @param size - Font size in texels.
   * @param padding - Empty texels to leave on every side.
   * @returns The box, or null when the glyph has nothing to draw.
   * @internal
   */
  getRasterBox(glyphIndex: number, size: number, padding: number): RasterBox | null {
    const bounds = this._bounds[glyphIndex];
    if (!bounds || !(bounds[1] > bounds[0]) || !(bounds[2] > bounds[3])) {
      return null;
    }
    const scale = size / MEASURE_SIZE;
    const left = Math.floor(bounds[0] * scale) - padding;
    const right = Math.ceil(bounds[1] * scale) + padding;
    const top = Math.ceil(bounds[2] * scale) + padding;
    const bottom = Math.floor(bounds[3] * scale) - padding;
    return { width: right - left, height: top - bottom, left, top };
  }
  /**
   * Draws a glyph.
   *
   * @param glyphIndex - Glyph index from {@link SystemFont.findGlyph}.
   * @param size - Font size in texels.
   * @param box - Texels to draw, see {@link SystemFont.getRasterBox}.
   * @returns The coverage of each texel.
   * @internal
   */
  rasterize(glyphIndex: number, size: number, box: RasterBox): Uint8Array<ArrayBuffer> {
    const { width, height } = box;
    let ctx = this.prepare(size);
    if (ctx.canvas.width < width || ctx.canvas.height < height) {
      ctx.canvas.width = Math.max(ctx.canvas.width, width);
      ctx.canvas.height = Math.max(ctx.canvas.height, height);
      // Resizing resets the context
      SystemFont._contextFont = '';
      ctx = this.prepare(size);
    }
    ctx.clearRect(0, 0, width, height);
    ctx.fillText(this._graphemes[glyphIndex], -box.left, box.top);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const coverage = new Uint8Array(width * height);
    for (let i = 0; i < coverage.length; i++) {
      coverage[i] = pixels[i * 4 + 3];
    }
    return coverage;
  }
  /** Adds the advance and bounds of a new glyph */
  private measure(grapheme: string) {
    const code = grapheme.length === 1 ? grapheme.charCodeAt(0) : 0;
    const sample = UNIFORM_BLOCKS.find(([first, last]) => code >= first && code <= last)?.[2];
    if (sample && sample !== grapheme) {
      const { advance, bounds } = this.getSample(sample);
      this._advances.push(advance);
      this._bounds.push(bounds);
      return;
    }
    const m = this.prepare(MEASURE_SIZE).measureText(grapheme);
    this._advances.push(m.width);
    this._bounds.push([
      -m.actualBoundingBoxLeft,
      m.actualBoundingBoxRight,
      m.actualBoundingBoxAscent,
      -m.actualBoundingBoxDescent
    ]);
  }
  private getSample(grapheme: string) {
    let sample = this._samples.get(grapheme);
    if (!sample) {
      const m = this.prepare(MEASURE_SIZE).measureText(grapheme);
      sample = {
        advance: m.width,
        bounds: [
          Math.min(-m.actualBoundingBoxLeft, 0) - UNIFORM_MARGIN,
          Math.max(m.actualBoundingBoxRight, m.width) + UNIFORM_MARGIN,
          Math.max(m.actualBoundingBoxAscent, IDEOGRAPHIC_TOP) + UNIFORM_MARGIN,
          Math.min(-m.actualBoundingBoxDescent, IDEOGRAPHIC_BOTTOM) - UNIFORM_MARGIN
        ]
      };
      this._samples.set(grapheme, sample);
    }
    return sample;
  }
  private prepare(size: number) {
    if (!SystemFont._context) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 128;
      SystemFont._context = canvas.getContext('2d', { willReadFrequently: true });
      if (!SystemFont._context) {
        throw new Error('SystemFont: a 2D canvas is not available');
      }
    }
    const ctx = SystemFont._context;
    const font = `${this._italic ? 'italic ' : ''}${this._weight} ${size}px ${this._family}`;
    if (font !== SystemFont._contextFont) {
      SystemFont._contextFont = font;
      ctx.font = font;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = '#fff';
    }
    return ctx;
  }
}
