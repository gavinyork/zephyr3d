import type { GlyphContour, GlyphData } from '../../../../libs/scene/src/text/font/types';

/** A glyph around the given contours, with the bounds of its on-curve and control points */
export function makeGlyph(glyphIndex: number, contours: GlyphContour[]): GlyphData {
  const points = contours.flat();
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  return {
    glyphIndex,
    advanceWidth: xMax + 80,
    leftSideBearing: xMin,
    xMin,
    yMin: Math.min(...ys),
    xMax,
    yMax: Math.max(...ys),
    contours
  };
}

function polygon(points: [number, number][]): GlyphContour {
  return points.map(([x, y]) => ({ x, y, onCurve: true }));
}

/** Closed curve through `count` on-curve points, each joined to the next by a quadratic */
function blob(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  count: number,
  clockwise: boolean
): GlyphContour {
  const contour: GlyphContour = [];
  const dir = clockwise ? -1 : 1;
  for (let i = 0; i < count; i++) {
    const a = (dir * i * 2 * Math.PI) / count;
    const m = (dir * (i + 0.5) * 2 * Math.PI) / count;
    const k = 1 / Math.cos(Math.PI / count);
    contour.push({
      x: Math.round(cx + rx * Math.cos(a)),
      y: Math.round(cy + ry * Math.sin(a)),
      onCurve: true
    });
    contour.push({
      x: Math.round(cx + rx * k * Math.cos(m)),
      y: Math.round(cy + ry * k * Math.sin(m)),
      onCurve: false
    });
  }
  return contour;
}

/** Straight strokes, a counter, a dense stroke grid like an ideograph's, and overlapping curves */
export function fixtureGlyphs(): GlyphData[] {
  const strokes: GlyphContour[] = [];
  for (let i = 0; i < 7; i++) {
    const y = 40 + i * 130;
    strokes.push(
      polygon([
        [60 + i * 9, y],
        [60 + i * 9, y + 58],
        [930 - i * 13, y + 66],
        [930 - i * 13, y + 8]
      ])
    );
  }
  for (let i = 0; i < 4; i++) {
    strokes.push(blob(200 + i * 200, 470, 34, 420 - i * 30, 6, true));
  }
  return [
    makeGlyph(1, [
      polygon([
        [80, 0],
        [80, 700],
        [560, 700],
        [560, 610],
        [180, 610],
        [180, 400],
        [500, 400],
        [500, 310],
        [180, 310],
        [180, 90],
        [570, 90],
        [570, 0]
      ])
    ]),
    makeGlyph(2, [blob(400, 350, 330, 360, 8, true), blob(400, 350, 190, 250, 8, false)]),
    makeGlyph(3, strokes),
    makeGlyph(4, [blob(300, 300, 250, 250, 5, true), blob(520, 380, 240, 300, 7, true)])
  ];
}
