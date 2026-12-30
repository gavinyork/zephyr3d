import { getDevice } from '../../app/api';
import type { FontAsset } from '../font';
import type { GlyphFieldAtlas } from './glyph_field_atlas';
import { MSDFGlyphAtlas } from './msdf_glyph_atlas';
import { SystemFont } from './system_font';
import { SystemGlyphAtlas } from './system_glyph_atlas';

/** Outlines can be as wide as this: an eighth of the font size for glyphs of 64 texels */
const DEFAULT_DISTANCE_RANGE = 8;
/** The range and a texel for filtering */
const DEFAULT_PADDING = 9;

/**
 * Manages the glyph atlases of font assets and system fonts.
 * @public
 */
export class MSDFTextAtlasManager {
  private readonly _atlases: Map<FontAsset | SystemFont, GlyphFieldAtlas>;
  constructor() {
    this._atlases = new Map();
  }
  getAtlas(font: FontAsset): MSDFGlyphAtlas;
  getAtlas(font: FontAsset | SystemFont): GlyphFieldAtlas;
  getAtlas(font: FontAsset | SystemFont): GlyphFieldAtlas {
    let atlas = this._atlases.get(font);
    if (!atlas) {
      atlas =
        font instanceof SystemFont
          ? new SystemGlyphAtlas(getDevice(), font)
          : new MSDFGlyphAtlas(
              getDevice(),
              font,
              font.msdfGlyphSize,
              font.msdfAtlasPageSize,
              DEFAULT_DISTANCE_RANGE,
              DEFAULT_PADDING
            );
      this._atlases.set(font, atlas);
    }
    return atlas;
  }
  configureAtlas(
    font: FontAsset,
    glyphSize: number,
    atlasSize: number,
    distanceRange = DEFAULT_DISTANCE_RANGE,
    padding = DEFAULT_PADDING
  ) {
    this.releaseAtlas(font);
    const atlas = new MSDFGlyphAtlas(getDevice(), font, glyphSize, atlasSize, distanceRange, padding);
    this._atlases.set(font, atlas);
    return atlas;
  }
  releaseAtlas(font: FontAsset | SystemFont) {
    const atlas = this._atlases.get(font);
    if (atlas) {
      atlas.clear();
      this._atlases.delete(font);
      return true;
    }
    return false;
  }
  /** Resolves once the texels of all glyphs asked for so far are in their atlases */
  async whenReady(): Promise<void> {
    await Promise.all([...this._atlases.values()].map((atlas) => atlas.whenReady()));
  }
  clear() {
    for (const atlas of this._atlases.values()) {
      atlas.clear();
    }
    this._atlases.clear();
  }
}
