import type { GlyphFont } from './glyph_font';
import { findLineBreaks, LineBreak, splitGraphemes } from './line_break';

/**
 * How to lay out a paragraph.
 *
 * @public
 */
export type ParagraphOptions = {
  /** Fonts by preference: each character is drawn by the first one that has it */
  fonts: readonly GlyphFont[];
  fontSize: number;
  /** Smallest size the text may shrink to when it does not fit; `fontSize` when omitted */
  minFontSize?: number;
  /** Line distance relative to that of the first font, 1 by default */
  lineHeight?: number;
  /** Extra distance after each character */
  letterSpacing?: number;
  /** Width to fit, unlimited when omitted or 0 */
  maxWidth?: number;
  /** Height to fit, unlimited when omitted or 0 */
  maxHeight?: number;
  /** Largest number of lines, unlimited when omitted or 0 */
  maxLines?: number;
  /** Break lines at `maxWidth`, true by default */
  wrap?: boolean;
  /** What to do with text that does not fit: draw it anyway, or cut it and end with an ellipsis */
  overflow?: 'visible' | 'ellipsis';
  /** Place of each line in `maxWidth`, or in the widest line when the width is unlimited */
  align?: 'left' | 'center' | 'right';
  /** Give {@link ParagraphLine.stops}, for text that is edited */
  stops?: boolean;
  /** The language of the text as in `th`, to find words in scripts that are written without spaces */
  language?: string;
};

/**
 * A place between two characters where a text cursor can be.
 *
 * @public
 */
export type ParagraphStop = {
  /** Position in the text */
  textIndex: number;
  x: number;
};

/**
 * A placed glyph. Coordinates run right and down from the top left corner of the paragraph.
 *
 * @public
 */
export type ParagraphGlyph = {
  font: GlyphFont;
  glyphIndex: number;
  /** Pen position */
  x: number;
  /** Baseline */
  y: number;
  advance: number;
  /** Position in the text of the character drawn; the end of the visible text for an ellipsis */
  textIndex: number;
};

/** @public */
export type ParagraphLine = {
  /** Range of the text on this line, with the spaces and line feed that end it */
  textStart: number;
  textEnd: number;
  glyphStart: number;
  glyphEnd: number;
  x: number;
  top: number;
  baseline: number;
  /** Width without the spaces at the end */
  width: number;
  /**
   * Places of the text cursor on this line from left to right, if asked for. The one after the last
   * character is only there where the text ends or a line feed follows; otherwise it is the first one of
   * the next line.
   */
  stops?: ParagraphStop[];
};

/** @public */
export type ParagraphLayout = {
  glyphs: ParagraphGlyph[];
  lines: ParagraphLine[];
  /** Width of the widest line */
  width: number;
  height: number;
  lineHeight: number;
  /** Font size used, smaller than asked for when the text was shrunk */
  fontSize: number;
  /** Whether some of the text was cut */
  truncated: boolean;
};

/** A character with everything that does not depend on the font size; lengths are in ems */
type Character = {
  textIndex: number;
  length: number;
  font: GlyphFont;
  /** 0 when there is nothing to draw */
  glyphIndex: number;
  advance: number;
  /** Correction of the distance to the previous character if on the same line */
  kerning: number;
  isSpace: boolean;
  isLineFeed: boolean;
  lineBreak: number;
};

type LineRange = { start: number; end: number };

const ELLIPSIS = '…';
const TAB_SPACES = 4;
/** Steps of the search for a font size that fits */
const FONT_SIZE_STEP = 0.5;

/**
 * Lays out text in lines.
 *
 * Lines break where UAX #14 allows it, and inside a word only when the word alone is wider than the
 * line. Spaces at the end of a line hang over it: they count neither for the width nor for the
 * alignment.
 *
 * Only font metrics are needed, so the result does not depend on glyphs being ready to draw.
 *
 * @public
 */
export function layoutParagraph(text: string, options: ParagraphOptions): ParagraphLayout {
  if (options.fonts.length === 0) {
    throw new Error('layoutParagraph(): no fonts');
  }
  const characters = shape(text, options.fonts, options.language);
  const minSize = Math.min(options.minFontSize ?? options.fontSize, options.fontSize);
  let size = options.fontSize;
  if (minSize < size && !fits(characters, options, size)) {
    // Text that fits at some size fits at all smaller ones
    let low = 0;
    let high = Math.floor((size - minSize) / FONT_SIZE_STEP);
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (fits(characters, options, minSize + mid * FONT_SIZE_STEP)) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    size = minSize + low * FONT_SIZE_STEP;
  }
  return place(text, characters, options, size);
}

function shape(text: string, fonts: readonly GlyphFont[], language?: string): Character[] {
  const graphemes = splitGraphemes(text);
  const breaks = findLineBreaks(graphemes, language);
  const characters: Character[] = [];
  let textIndex = 0;
  graphemes.forEach((grapheme, i) => {
    const code = grapheme.charCodeAt(0);
    const isLineFeed = /^[\n\r\v\f\u0085\u2028\u2029]/.test(grapheme);
    const isTab = code === 9;
    const isHidden = isLineFeed || /^[\u00ad\u200b\u2060\ufeff]$/.test(grapheme) || (code < 32 && !isTab);
    let font = fonts[0];
    let glyphIndex = 0;
    let advance = 0;
    if (!isHidden) {
      const drawn = isTab ? ' ' : grapheme;
      for (const candidate of fonts) {
        glyphIndex = candidate.findGlyph(drawn);
        if (glyphIndex) {
          font = candidate;
          break;
        }
      }
      // Without a glyph in any font, glyph 0 shows that one is missing
      advance = font.getAdvance(glyphIndex) / font.metrics.unitsPerEm;
      if (isTab) {
        advance *= TAB_SPACES;
      }
    }
    const previous = characters[i - 1];
    characters.push({
      textIndex,
      length: grapheme.length,
      font,
      glyphIndex: isHidden || isTab ? -1 : glyphIndex,
      advance,
      kerning:
        previous && previous.glyphIndex > 0 && glyphIndex > 0 && previous.font === font
          ? font.getKerning(previous.glyphIndex, glyphIndex) / font.metrics.unitsPerEm
          : 0,
      isSpace: isTab || grapheme === ' ' || grapheme === '\u3000',
      isLineFeed,
      lineBreak: breaks[i]
    });
    textIndex += grapheme.length;
  });
  return characters;
}

function naturalLineHeight(options: ParagraphOptions, size: number) {
  const m = options.fonts[0].metrics;
  return ((m.ascent - m.descent + m.lineGap) / m.unitsPerEm) * size * (options.lineHeight ?? 1);
}

/** Splits the characters into lines */
function breakLines(characters: Character[], options: ParagraphOptions, size: number): LineRange[] {
  const maxWidth = (options.wrap ?? true) && options.maxWidth ? options.maxWidth : Infinity;
  // Room for rounding, or text would wrap in a box of exactly its own width
  const limit = maxWidth + size * 1e-4;
  const spacing = options.letterSpacing ?? 0;
  const lines: LineRange[] = [];
  let start = 0;
  let x = 0;
  /** Last place on the line where it may end */
  let breakAt = -1;
  for (let i = 0; i < characters.length; i++) {
    const ch = characters[i];
    if (i > start) {
      if (ch.lineBreak === LineBreak.Mandatory) {
        lines.push({ start, end: i });
        start = i;
        x = 0;
        breakAt = -1;
      } else if (ch.lineBreak === LineBreak.Allowed) {
        breakAt = i;
      }
    }
    const width = ch.advance * size;
    const kerning = i > start ? ch.kerning * size : 0;
    if (i > start && !ch.isSpace && !ch.isLineFeed && x + kerning + width > limit) {
      const end = breakAt > start ? breakAt : i;
      lines.push({ start, end });
      start = end;
      breakAt = -1;
      // Go over the characters moved to the new line again
      x = 0;
      i = end - 1;
      continue;
    }
    x += kerning + width + spacing;
  }
  lines.push({ start, end: characters.length });
  if (characters.length > 0 && characters[characters.length - 1].isLineFeed) {
    lines.push({ start: characters.length, end: characters.length });
  }
  return lines;
}

/** Width of a range of characters on one line, without the spaces at its end */
function measure(
  characters: Character[],
  range: LineRange,
  size: number,
  spacing: number,
  visit?: (ch: Character, x: number) => void
) {
  let x = 0;
  let width = 0;
  for (let i = range.start; i < range.end; i++) {
    const ch = characters[i];
    if (i > range.start) {
      x += ch.kerning * size;
    }
    visit?.(ch, x);
    x += ch.advance * size;
    if (!ch.isSpace && !ch.isLineFeed) {
      width = x;
    }
    x += spacing;
  }
  return width;
}

function visibleLineCount(options: ParagraphOptions, count: number, lineHeight: number) {
  if (options.maxLines) {
    count = Math.min(count, options.maxLines);
  }
  if (options.maxHeight) {
    count = Math.min(count, Math.max(1, Math.floor(options.maxHeight / lineHeight + 1e-4)));
  }
  return count;
}

function fits(characters: Character[], options: ParagraphOptions, size: number) {
  const lines = breakLines(characters, options, size);
  if (visibleLineCount(options, lines.length, naturalLineHeight(options, size)) < lines.length) {
    return false;
  }
  // Rather smaller text than a word broken in two
  if (lines.some((line) => line.start > 0 && characters[line.start]?.lineBreak === LineBreak.None)) {
    return false;
  }
  const spacing = options.letterSpacing ?? 0;
  const maxWidth = options.maxWidth || Infinity;
  return lines.every((line) => measure(characters, line, size, spacing) <= maxWidth + size * 1e-4);
}

function place(
  text: string,
  characters: Character[],
  options: ParagraphOptions,
  size: number
): ParagraphLayout {
  const spacing = options.letterSpacing ?? 0;
  const lineHeight = naturalLineHeight(options, size);
  const ellipsis = options.overflow === 'ellipsis' ? shape(ELLIPSIS, options.fonts)[0] : null;
  let ranges = breakLines(characters, options, size);
  const visibleLines = ellipsis ? visibleLineCount(options, ranges.length, lineHeight) : ranges.length;
  let truncated = visibleLines < ranges.length;
  ranges = ranges.slice(0, visibleLines);

  const metrics = options.fonts[0].metrics;
  const ascent = (metrics.ascent / metrics.unitsPerEm) * size;
  const descent = (-metrics.descent / metrics.unitsPerEm) * size;
  // Extra line height goes half above and half below the text
  const baselineOffset = (lineHeight - ascent - descent) * 0.5 + ascent;

  const glyphs: ParagraphGlyph[] = [];
  const lines: ParagraphLine[] = [];
  ranges.forEach((range, lineIndex) => {
    const isCut = truncated && lineIndex === ranges.length - 1;
    let width = measure(characters, range, size, spacing);
    let cutAt = -1;
    if (ellipsis && (isCut || (options.maxWidth && width > options.maxWidth + size * 1e-4))) {
      truncated = true;
      const room = (options.maxWidth || Infinity) - ellipsis.advance * size;
      let end = range.start;
      let index = range.start;
      measure(characters, range, size, spacing, (ch, x) => {
        index++;
        if (!ch.isSpace && !ch.isLineFeed && x + ch.advance * size + spacing <= room) {
          end = index;
        }
      });
      range = { start: range.start, end };
      cutAt = end;
      width = measure(characters, range, size, spacing);
    }
    const top = lineIndex * lineHeight;
    const baseline = top + baselineOffset;
    const glyphStart = glyphs.length;
    const stops: ParagraphStop[] = [];
    let end = 0;
    measure(characters, range, size, spacing, (ch, x) => {
      if (options.stops) {
        stops.push({ textIndex: ch.textIndex, x });
        end = x + ch.advance * size + spacing;
      }
      if (ch.glyphIndex >= 0 && !ch.isSpace) {
        glyphs.push({
          font: ch.font,
          glyphIndex: ch.glyphIndex,
          x,
          y: baseline,
          advance: ch.advance * size,
          textIndex: ch.textIndex
        });
      }
    });
    if (ellipsis && cutAt >= 0) {
      const x = width > 0 ? width + spacing : 0;
      glyphs.push({
        font: ellipsis.font,
        glyphIndex: ellipsis.glyphIndex,
        x,
        y: baseline,
        advance: ellipsis.advance * size,
        textIndex: characters[cutAt]?.textIndex ?? text.length
      });
      width = x + ellipsis.advance * size;
    }
    if (options.stops && range.end === characters.length && !characters[range.end - 1]?.isLineFeed) {
      stops.push({ textIndex: text.length, x: end });
    } else if (options.stops && range.start === characters.length) {
      stops.push({ textIndex: text.length, x: 0 });
    }
    lines.push({
      textStart: characters[range.start]?.textIndex ?? text.length,
      textEnd: characters[range.end]?.textIndex ?? text.length,
      glyphStart,
      glyphEnd: glyphs.length,
      x: 0,
      top,
      baseline,
      width,
      ...(options.stops ? { stops } : {})
    });
  });

  const width = lines.reduce((max, line) => Math.max(max, line.width), 0);
  const align = options.align ?? 'left';
  if (align !== 'left') {
    const box = options.maxWidth || width;
    for (const line of lines) {
      line.x = (box - line.width) * (align === 'center' ? 0.5 : 1);
      for (let i = line.glyphStart; i < line.glyphEnd; i++) {
        glyphs[i].x += line.x;
      }
      line.stops?.forEach((stop) => (stop.x += line.x));
    }
  }
  return {
    glyphs,
    lines,
    width,
    height: lines.length * lineHeight,
    lineHeight,
    fontSize: size,
    truncated
  };
}
