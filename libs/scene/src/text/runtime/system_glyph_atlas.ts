import type { AbstractDevice } from '@zephyr3d/device';
import type { GlyphFieldSource } from './glyph_field_atlas';
import { GlyphFieldAtlas } from './glyph_field_atlas';
import type { SystemFont } from './system_font';

/**
 * Runtime glyph atlas of a font installed on the system. Its fields have a single channel, repeated
 * in all four, so they are drawn by the same shader as those of {@link MSDFGlyphAtlas}.
 *
 * @public
 */
export class SystemGlyphAtlas extends GlyphFieldAtlas {
  private readonly _font: SystemFont;
  constructor(
    device: AbstractDevice,
    font: SystemFont,
    glyphSize = 64,
    atlasSize = 1024,
    range = 8,
    padding = 9
  ) {
    super(device, glyphSize, atlasSize, range, padding);
    this._font = font;
  }
  get font() {
    return this._font;
  }
  /** @internal */
  protected describeGlyph(glyphIndex: number): GlyphFieldSource | null {
    const box = this._font.getRasterBox(glyphIndex, this.glyphSize, this.padding);
    if (!box) {
      return null;
    }
    const unitsPerTexel = this._font.metrics.unitsPerEm / this.glyphSize;
    return {
      width: box.width,
      height: box.height,
      createJob: () => ({
        type: 'sdf',
        width: box.width,
        height: box.height,
        range: this.distanceRange,
        coverage: this._font.rasterize(glyphIndex, this.glyphSize, box)
      }),
      advanceWidth: this._font.getAdvance(glyphIndex),
      leftSideBearing: box.left * unitsPerTexel,
      unitsPerTexel,
      left: box.left * unitsPerTexel,
      top: box.top * unitsPerTexel
    };
  }
}
