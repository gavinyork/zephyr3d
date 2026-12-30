import type { AbstractDevice } from '@zephyr3d/device';
import type { FontAsset } from '../font';
import { createMSDFJob, placeMSDF } from '../msdf/generator';
import type { GlyphFieldSource } from './glyph_field_atlas';
import { GlyphFieldAtlas } from './glyph_field_atlas';

/**
 * Runtime dynamic MSDF glyph atlas of a font file.
 *
 * @public
 */
export class MSDFGlyphAtlas extends GlyphFieldAtlas {
  private readonly _font: FontAsset;
  constructor(
    device: AbstractDevice,
    font: FontAsset,
    glyphSize = 64,
    atlasSize = 1024,
    range = 6,
    padding = 2
  ) {
    super(device, glyphSize, atlasSize, range, padding);
    this._font = font;
  }
  get font() {
    return this._font;
  }
  /** @internal */
  protected describeGlyph(glyphIndex: number): GlyphFieldSource | null {
    const glyph = this._font.getGlyph(glyphIndex);
    if (!glyph || glyph.contours.length === 0 || glyph.xMax <= glyph.xMin || glyph.yMax <= glyph.yMin) {
      return null;
    }
    const texelsPerUnit = this.glyphSize / this._font.metrics.unitsPerEm;
    const options = {
      width: Math.max(8, Math.ceil((glyph.xMax - glyph.xMin) * texelsPerUnit) + this.padding * 2),
      height: Math.max(8, Math.ceil((glyph.yMax - glyph.yMin) * texelsPerUnit) + this.padding * 2),
      range: this.distanceRange,
      padding: this.padding
    };
    const place = placeMSDF(glyph, options);
    return {
      width: place.width,
      height: place.height,
      createJob: () => createMSDFJob(glyph, options),
      advanceWidth: glyph.advanceWidth,
      leftSideBearing: glyph.leftSideBearing,
      unitsPerTexel: 1 / place.scale,
      left: -place.translateX / place.scale + glyph.leftSideBearing - glyph.xMin,
      top: place.translateY / place.scale
    };
  }
}
