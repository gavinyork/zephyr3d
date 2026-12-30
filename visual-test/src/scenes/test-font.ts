import type { FontAsset, GlyphContour, GlyphData } from '@zephyr3d/scene';

const polygon = (points: [number, number][]): GlyphContour =>
  points.map(([x, y]) => ({ x, y, onCurve: true }));

/** An ellipse of quadratic curves */
function ellipse(cx: number, cy: number, rx: number, ry: number, clockwise: boolean): GlyphContour {
  const count = 8;
  const k = 1 / Math.cos(Math.PI / count);
  return Array.from({ length: count * 2 }, (_, i) => {
    const angle = ((clockwise ? -1 : 1) * i * Math.PI) / count;
    const r = i % 2 ? k : 1;
    return {
      x: Math.round(cx + rx * r * Math.cos(angle)),
      y: Math.round(cy + ry * r * Math.sin(angle)),
      onCurve: i % 2 === 0
    };
  });
}

const GLYPHS: Record<string, GlyphContour[]> = {
  E: [
    polygon([
      [80, 0],
      [80, 700],
      [520, 700],
      [520, 610],
      [180, 610],
      [180, 400],
      [470, 400],
      [470, 310],
      [180, 310],
      [180, 90],
      [530, 90],
      [530, 0]
    ])
  ],
  O: [ellipse(400, 350, 330, 360, true), ellipse(400, 350, 220, 260, false)],
  L: [
    polygon([
      [80, 0],
      [80, 700],
      [180, 700],
      [180, 90],
      [480, 90],
      [480, 0]
    ])
  ],
  V: [
    polygon([
      [20, 700],
      [130, 700],
      [320, 140],
      [510, 700],
      [620, 700],
      [370, 0],
      [270, 0]
    ])
  ],
  i: [
    polygon([
      [80, 0],
      [80, 500],
      [170, 500],
      [170, 0]
    ]),
    ellipse(125, 630, 62, 62, true)
  ],
  '…': [ellipse(120, 60, 60, 60, true), ellipse(360, 60, 60, 60, true), ellipse(600, 60, 60, 60, true)],
  ' ': []
};
const CHARACTERS = Object.keys(GLYPHS);

/**
 * Makes a font with the letters above. Images of system fonts would differ from machine to machine.
 *
 * One for each file of scenes: each font has an atlas of its own, in the order its glyphs were asked for.
 */
export function createTestFont(): FontAsset {
  const font = {
    metrics: { unitsPerEm: 1000, ascent: 800, descent: -200, lineGap: 100 },
    msdfGlyphSize: 64,
    msdfAtlasPageSize: 512,
    findGlyph: (grapheme: string) => CHARACTERS.indexOf(grapheme) + 1,
    getAdvance: (index: number) => font.getGlyph(index)!.advanceWidth,
    getKerning: () => 0,
    getPairAdjustment: () => null,
    getGlyphIndex: (codePoint: number) => font.findGlyph(String.fromCodePoint(codePoint)),
    getGlyph(index: number): GlyphData | null {
      const contours = GLYPHS[CHARACTERS[index - 1]];
      if (!contours) {
        return null;
      }
      const points = contours.flat();
      const xs = points.length > 0 ? points.map(({ x }) => x) : [0];
      const ys = points.length > 0 ? points.map(({ y }) => y) : [0];
      const xMax = Math.max(...xs);
      return {
        glyphIndex: index,
        advanceWidth: points.length > 0 ? xMax + 60 : 300,
        leftSideBearing: Math.min(...xs),
        xMin: Math.min(...xs),
        yMin: Math.min(...ys),
        xMax,
        yMax: Math.max(...ys),
        contours
      };
    }
  };
  return font as unknown as FontAsset;
}
