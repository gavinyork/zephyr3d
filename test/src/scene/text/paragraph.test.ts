import type { GlyphFont } from '../../../../libs/scene/src/text/runtime/glyph_font';
import type { ParagraphOptions } from '../../../../libs/scene/src/text/runtime/paragraph';
import { layoutParagraph } from '../../../../libs/scene/src/text/runtime/paragraph';

/** Every character it has is half an em wide, ideographs a whole one; ascent + descent is 1 em */
class FakeFont implements GlyphFont {
  readonly metrics = { unitsPerEm: 1000, ascent: 800, descent: -200, lineGap: 0 };
  constructor(
    private readonly _has: (grapheme: string) => boolean = () => true,
    private readonly _kerning: Record<string, number> = {}
  ) {}
  findGlyph(grapheme: string) {
    return this._has(grapheme) ? grapheme.codePointAt(0)! : 0;
  }
  getAdvance(glyphIndex: number) {
    return glyphIndex >= 0x2e80 ? 1000 : 500;
  }
  getKerning(left: number, right: number) {
    return this._kerning[String.fromCodePoint(left, right)] ?? 0;
  }
}

const font = new FakeFont();

function layout(text: string, options: Partial<ParagraphOptions> = {}) {
  return layoutParagraph(text, { fonts: [font], fontSize: 10, ...options });
}

function linesOf(text: string, options: Partial<ParagraphOptions> = {}) {
  const result = layout(text, options);
  return result.lines.map((line) =>
    result.glyphs
      .slice(line.glyphStart, line.glyphEnd)
      .map((g) => String.fromCodePoint(g.glyphIndex))
      .join('')
  );
}

describe('layoutParagraph', () => {
  test('places glyphs along the baseline', () => {
    const result = layout('ab 中');
    expect(result.glyphs.map((g) => [g.x, g.y, g.advance, g.textIndex])).toEqual([
      [0, 8, 5, 0],
      [5, 8, 5, 1],
      [15, 8, 10, 3]
    ]);
    expect(result).toMatchObject({ width: 25, height: 10, lineHeight: 10, truncated: false });
  });

  test('wraps at words, and lets spaces hang over the edge', () => {
    expect(linesOf('press any key', { maxWidth: 45 })).toEqual(['pressany', 'key']);
    const result = layout('press any key', { maxWidth: 25 });
    expect(result.lines.map((l) => l.width)).toEqual([25, 15, 15]);
    expect(result.lines.map((l) => [l.textStart, l.textEnd])).toEqual([
      [0, 6],
      [6, 10],
      [10, 13]
    ]);
  });

  test('breaks a word that is wider than the line', () => {
    expect(linesOf('a internationalization', { maxWidth: 40 })).toEqual([
      'a',
      'internat',
      'ionaliza',
      'tion'
    ]);
  });

  test('keeps punctuation off the start of a line', () => {
    expect(linesOf('你好世界，再见', { maxWidth: 40 })).toEqual(['你好世', '界，再见']);
  });

  test('puts at least one character on a line', () => {
    expect(linesOf('中文', { maxWidth: 3 })).toEqual(['中', '文']);
  });

  test('does not wrap a text in a box of its own width', () => {
    const options = { fontSize: 13.7, letterSpacing: 0.3 };
    const text = 'Hello wide world';
    const { width } = layout(text, options);
    expect(layout(text, { ...options, maxWidth: width }).lines).toHaveLength(1);
  });

  test('starts a line at each line feed, also an empty last one', () => {
    expect(linesOf('a\n\nb\n')).toEqual(['a', '', 'b', '']);
    expect(layout('').lines).toHaveLength(1);
    expect(layout('').height).toBe(10);
  });

  test('aligns lines in the box, or in the widest line', () => {
    const inBox = layout('ab\nabcd', { maxWidth: 40, align: 'right' });
    expect(inBox.lines.map((l) => l.x)).toEqual([30, 20]);
    expect(inBox.glyphs[0].x).toBe(30);
    expect(layout('ab\nabcd', { align: 'center' }).lines.map((l) => l.x)).toEqual([5, 0]);
  });

  test('applies kerning, letter spacing and line height', () => {
    const kerned = new FakeFont(undefined, { AV: -100 });
    const result = layout('AVA\nA', { fonts: [kerned], letterSpacing: 1, lineHeight: 1.5 });
    expect(result.glyphs.map((g) => g.x)).toEqual([0, 5, 11, 0]);
    expect(result.lines.map((l) => l.baseline)).toEqual([10.5, 25.5]);
    expect(result.height).toBe(30);
  });

  test('tells where a text cursor can be', () => {
    const stops = (text: string, options: Partial<ParagraphOptions> = {}) =>
      layout(text, { stops: true, ...options }).lines.map((line) =>
        line.stops!.map(({ textIndex, x }) => [textIndex, x])
      );
    expect(stops('ab')).toEqual([
      [
        [0, 0],
        [1, 5],
        [2, 10]
      ]
    ]);
    // Where a line breaks, the cursor is at the start of the next one
    expect(stops('a b', { maxWidth: 6 })).toEqual([
      [
        [0, 0],
        [1, 5]
      ],
      [
        [2, 0],
        [3, 5]
      ]
    ]);
    expect(stops('a\n')).toEqual([
      [
        [0, 0],
        [1, 5]
      ],
      [[2, 0]]
    ]);
    expect(stops('ab', { maxWidth: 20, align: 'right' })[0].map(([, x]) => x)).toEqual([10, 15, 20]);
    expect(layout('ab').lines[0].stops).toBeUndefined();
  });

  test('takes each character from the first font that has it', () => {
    const latin = new FakeFont((g) => g < '\u2e80');
    const all = new FakeFont();
    const result = layout('A中B', { fonts: [latin, all] });
    expect(result.glyphs.map((g) => g.font)).toEqual([latin, all, latin]);
    // No font has it: the first one shows its missing glyph
    const missing = layout('中', { fonts: [latin] }).glyphs[0];
    expect([missing.font, missing.glyphIndex]).toEqual([latin, 0]);
  });

  test('ends cut text with an ellipsis', () => {
    expect(linesOf('press any key', { maxWidth: 40, wrap: false, overflow: 'ellipsis' })).toEqual([
      'pressa…'
    ]);
    expect(linesOf('press any key now', { maxWidth: 25, maxLines: 2, overflow: 'ellipsis' })).toEqual([
      'press',
      'any…'
    ]);
    expect(linesOf('press any key now', { maxWidth: 25, maxHeight: 25, overflow: 'ellipsis' })).toHaveLength(
      2
    );
    const fitting = layout('press', { maxWidth: 25, overflow: 'ellipsis' });
    expect([fitting.truncated, fitting.glyphs.length]).toEqual([false, 5]);
    expect(
      layout('press any', { maxWidth: 40, wrap: false, overflow: 'ellipsis' }).width
    ).toBeLessThanOrEqual(40);
  });

  test('shrinks to fit, down to the smallest size', () => {
    const shrunk = layout('press any key', { maxWidth: 30, maxLines: 1, wrap: false, minFontSize: 2 });
    expect(shrunk.fontSize).toBe(4.5);
    expect(shrunk.width).toBeLessThanOrEqual(30);
    // A word is not broken while a smaller size avoids it
    expect(layout('abcdefgh', { maxWidth: 30, minFontSize: 2 })).toMatchObject({ fontSize: 7.5 });
    expect(layout('press any key', { maxWidth: 5, wrap: false, minFontSize: 6 }).fontSize).toBe(6);
    expect(layout('ok', { maxWidth: 30, minFontSize: 2 }).fontSize).toBe(10);
  });
});
