import { TextureAtlasManager } from '@zephyr3d/device';
import type { AbstractDevice, BaseTexture } from '@zephyr3d/device';
import type { GlyphFieldJob } from '../msdf/kernel';
import { GlyphFieldQueue } from '../msdf/glyph_field_queue';

/** Copies of the border texels around each glyph, so filtering never reaches a neighbor */
const ATLAS_GUTTER = 1;

/**
 * Place of a glyph in the atlas, and of its quad relative to the pen position in font units.
 *
 * @public
 */
export type MSDFGlyphInfo = {
  glyphIndex: number;
  advanceWidth: number;
  leftSideBearing: number;
  atlasIndex: number;
  width: number;
  height: number;
  uMin: number;
  vMin: number;
  uMax: number;
  vMax: number;
  planeLeft: number;
  planeBottom: number;
  planeRight: number;
  planeTop: number;
};

/** What a font has to say about a glyph for the atlas to take it in @internal */
export type GlyphFieldSource = {
  /** Size of the texels {@link GlyphFieldSource.createJob} asks for */
  width: number;
  height: number;
  createJob: () => GlyphFieldJob;
  advanceWidth: number;
  leftSideBearing: number;
  /** Font units per texel */
  unitsPerTexel: number;
  /** Pen position to the left side of the texels, in font units */
  left: number;
  /** Baseline up to the top side of the texels, in font units */
  top: number;
};

/**
 * Atlas of glyph distance fields that grows as glyphs are asked for.
 *
 * A glyph gets its place at once, so text can be laid out and drawn right away. Its texels are
 * computed in the background and appear when they are done; until then the glyph is invisible.
 *
 * @public
 */
export abstract class GlyphFieldAtlas extends TextureAtlasManager {
  private readonly _range: number;
  private readonly _glyphSize: number;
  private readonly _padding: number;
  /** Null for glyphs with nothing to draw */
  private readonly _glyphs: Map<number, MSDFGlyphInfo | null>;
  private readonly _pending: Set<Promise<void>>;
  /** Changes when the atlas is cleared, which orphans the glyphs being computed */
  private _generation: number;
  constructor(
    device: AbstractDevice,
    glyphSize: number,
    atlasSize: number,
    distanceRange: number,
    padding: number
  ) {
    super(device, atlasSize, atlasSize, 0, true);
    this._range = distanceRange;
    this._glyphSize = glyphSize;
    this._padding = padding;
    this._glyphs = new Map();
    this._pending = new Set();
    this._generation = 0;
    this.atlasTextureRestoreHandler = (tex) => this.restore(tex);
  }
  /** Font size glyphs are generated at, in texels */
  get glyphSize() {
    return this._glyphSize;
  }
  /** Distance the field covers on each side of the outline, in texels */
  get distanceRange() {
    return this._range;
  }
  /** Empty texels around each glyph */
  get padding() {
    return this._padding;
  }
  /** Number of glyphs whose texels are still being computed */
  get pendingCount() {
    return this._pending.size;
  }
  /**
   * Gets a glyph, adding it to the atlas if needed.
   *
   * @param glyphIndex - Index of the glyph in the font.
   * @returns The glyph's place, or null when it has nothing to draw.
   */
  ensureGlyph(glyphIndex: number): MSDFGlyphInfo | null {
    let info = this._glyphs.get(glyphIndex);
    if (info === undefined) {
      info = this.addGlyph(glyphIndex);
      this._glyphs.set(glyphIndex, info);
    }
    return info;
  }
  /** Resolves once the texels of all glyphs asked for so far are in the atlas */
  async whenReady(): Promise<void> {
    while (this._pending.size > 0) {
      await Promise.all(this._pending);
    }
  }
  clear() {
    this._generation++;
    this._glyphs.clear();
    super.clear();
  }
  /** Describes a glyph, or returns null when it has nothing to draw @internal */
  protected abstract describeGlyph(glyphIndex: number): GlyphFieldSource | null;
  private addGlyph(glyphIndex: number): MSDFGlyphInfo | null {
    let source: GlyphFieldSource | null = null;
    try {
      source = this.describeGlyph(glyphIndex);
    } catch (err) {
      console.warn(`Glyph ${glyphIndex} can not be drawn: ${err}`);
    }
    if (!source) {
      return null;
    }
    const { width, height, unitsPerTexel, left, top } = source;
    const slot = this.reserve(String(glyphIndex), width + ATLAS_GUTTER * 2, height + ATLAS_GUTTER * 2);
    if (!slot) {
      console.warn(`Glyph ${glyphIndex} does not fit in the atlas`);
      return null;
    }
    this.computeTexels(glyphIndex, source);
    // The quad runs through the centers of the border texels
    return {
      glyphIndex,
      advanceWidth: source.advanceWidth,
      leftSideBearing: source.leftSideBearing,
      atlasIndex: slot.atlasIndex,
      width,
      height,
      uMin: slot.uMin + (ATLAS_GUTTER + 0.5) / this.binWidth,
      vMin: slot.vMin + (ATLAS_GUTTER + 0.5) / this.binHeight,
      uMax: slot.uMin + (ATLAS_GUTTER + width - 0.5) / this.binWidth,
      vMax: slot.vMin + (ATLAS_GUTTER + height - 0.5) / this.binHeight,
      planeLeft: left + 0.5 * unitsPerTexel,
      planeBottom: top - (height - 0.5) * unitsPerTexel,
      planeRight: left + (width - 0.5) * unitsPerTexel,
      planeTop: top - 0.5 * unitsPerTexel
    };
  }
  private computeTexels(glyphIndex: number, { width, height, createJob }: GlyphFieldSource) {
    const generation = this._generation;
    const pending = GlyphFieldQueue.instance
      .run(createJob)
      .then((texels) => {
        if (generation === this._generation) {
          this.updateRegion(String(glyphIndex), addGutter(texels, width, height));
        }
      })
      .catch((err) => {
        console.error(`Generate glyph ${glyphIndex} failed: ${err}`);
      })
      .finally(() => {
        this._pending.delete(pending);
      });
    this._pending.add(pending);
  }
  /** Fills a texture again that lost its content with the device; glyphs keep their places */
  private restore(tex: BaseTexture) {
    for (const [glyphIndex, info] of this._glyphs) {
      if (info && this.getAtlasTexture(info.atlasIndex) === tex) {
        const source = this.describeGlyph(glyphIndex);
        if (source) {
          this.computeTexels(glyphIndex, source);
        }
      }
    }
  }
}

function addGutter(texels: Uint8Array<ArrayBuffer>, width: number, height: number) {
  const src = new Uint32Array(texels.buffer, texels.byteOffset, width * height);
  const dstWidth = width + ATLAS_GUTTER * 2;
  const dstHeight = height + ATLAS_GUTTER * 2;
  const dst = new Uint32Array(dstWidth * dstHeight);
  for (let y = 0; y < dstHeight; y++) {
    const row = Math.min(Math.max(y - ATLAS_GUTTER, 0), height - 1) * width;
    for (let x = 0; x < dstWidth; x++) {
      dst[y * dstWidth + x] = src[row + Math.min(Math.max(x - ATLAS_GUTTER, 0), width - 1)];
    }
  }
  return new Uint8Array(dst.buffer);
}
