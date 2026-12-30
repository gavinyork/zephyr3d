/**
 * Vertical metrics of a font, in the font's own units.
 *
 * @public
 */
export type GlyphFontMetrics = {
  unitsPerEm: number;
  /** Height above the baseline */
  ascent: number;
  /** Depth below the baseline, negative */
  descent: number;
  lineGap: number;
};

/**
 * What text layout needs to know of a font. Implemented by font files ({@link FontAsset}) and by
 * the fonts installed on the system ({@link SystemFont}).
 *
 * @public
 */
export interface GlyphFont {
  readonly metrics: GlyphFontMetrics;
  /**
   * Finds the glyph that draws a user-perceived character.
   *
   * @param grapheme - One grapheme cluster, possibly several code points.
   * @returns The glyph's index, or 0 when the font cannot draw it.
   */
  findGlyph(grapheme: string): number;
  /** Distance from a glyph to the next one, in font units */
  getAdvance(glyphIndex: number): number;
  /** Correction of the distance between two adjacent glyphs, in font units */
  getKerning(leftGlyphIndex: number, rightGlyphIndex: number): number;
}
