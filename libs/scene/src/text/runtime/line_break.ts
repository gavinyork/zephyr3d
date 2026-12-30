import { splitStringByGraphemes } from '@zephyr3d/base';

/**
 * Line break opportunities after UAX #14 (Unicode Line Breaking Algorithm), reduced to the classes
 * that game text needs. Rule numbers (LBn) in the comments refer to it.
 *
 * Small kana and the prolonged sound mark do not start a line (the strict tailoring). Curly quotes
 * are opening or closing by their shape, and stick to letters on both sides so that an apostrophe
 * does not break a word.
 */
const enum LineBreakClass {
  /** Letters and everything not listed */
  AL,
  /** Digits */
  NU,
  /** Ideographs, kana, hangul syllables, emoji: a break is allowed on both sides */
  ID,
  /** Space */
  SP,
  /** Mandatory break */
  BK,
  /** Zero width space */
  ZW,
  /** No-break space, word joiner */
  GL,
  /** ASCII opening punctuation */
  OP,
  /** East Asian opening punctuation */
  OW,
  /** Closing punctuation */
  CL,
  /** ASCII closing parenthesis */
  CP,
  /** Exclamation and question marks */
  EX,
  /** Infix separators: comma, period, colon */
  IS,
  /** Slash */
  SY,
  /** Does not start a line */
  NS,
  /** Straight quotes */
  QU,
  /** Curly opening quotes */
  QI,
  /** Curly closing quotes */
  QF,
  /** Ellipsis */
  IN,
  /** Hyphen-minus */
  HY,
  /** Break after: hyphens, tab, ideographic space */
  BA,
  /** Em dash */
  B2,
  /** Number prefix: currency signs */
  PR,
  /** Number suffix: percent, degree */
  PO,
  /** Scripts without spaces between words: Thai, Lao, Khmer, Myanmar */
  SA
}

/**
 * Whether a line may, or must, end before a character.
 * @public
 */
export const LineBreak = { None: 0, Allowed: 1, Mandatory: 2 } as const;

const CLASS_OF = new Map<string, LineBreakClass>();

function assign(cls: LineBreakClass, characters: string) {
  for (const ch of characters) {
    CLASS_OF.set(ch, cls);
  }
}

assign(LineBreakClass.SP, ' ');
assign(LineBreakClass.BK, '\n\r\v\f\u0085\u2028\u2029');
assign(LineBreakClass.ZW, '\u200b');
assign(LineBreakClass.GL, '\u00a0\u202f\u2007\u2011\u2060\ufeff');
assign(LineBreakClass.OP, '([{\u00a1\u00bf\u201a\u201e');
assign(LineBreakClass.OW, '〈《「『【〔〖〘〚〝（［｛｟｢﹙﹛﹝');
assign(LineBreakClass.CL, '}、。〉》」』】〕〗〙〛〞〟，．）］｝｠｡｣､﹐﹑﹒﹚﹜﹞');
assign(LineBreakClass.CP, ')]');
assign(LineBreakClass.EX, '!?！？﹖﹗');
assign(LineBreakClass.IS, ',.:;');
assign(LineBreakClass.SY, '/');
assign(
  LineBreakClass.NS,
  '：；‼⁇⁈⁉々〻ゝゞヽヾ・･〜゠ーｰぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶｧｨｩｪｫｬｭｮｯ'
);
assign(LineBreakClass.QU, '"\'');
assign(LineBreakClass.QI, '“‘«‹');
assign(LineBreakClass.QF, '”’»›');
assign(LineBreakClass.IN, '…‥⋯․');
assign(LineBreakClass.HY, '-');
assign(LineBreakClass.BA, '\t\u00ad\u2010\u2012\u2013|\u3000');
assign(LineBreakClass.B2, '—');
assign(LineBreakClass.PR, '$£¥€₩₽₹+±№￥￡＄￦');
assign(LineBreakClass.PO, '%‰°′″℃℉¢％￠');

/** Ranges of code points, by class; the first match counts */
const RANGES: readonly [number, number, LineBreakClass][] = [
  [0x30, 0x39, LineBreakClass.NU],
  [0x660, 0x669, LineBreakClass.NU],
  [0xe00, 0xeff, LineBreakClass.SA],
  [0x1000, 0x109f, LineBreakClass.SA],
  [0x1100, 0x11ff, LineBreakClass.ID],
  [0x1780, 0x17ff, LineBreakClass.SA],
  [0x231a, 0x231b, LineBreakClass.ID],
  [0x2600, 0x27bf, LineBreakClass.ID],
  [0x2b00, 0x2bff, LineBreakClass.ID],
  [0x2e80, 0xa4cf, LineBreakClass.ID],
  [0xa960, 0xa97f, LineBreakClass.ID],
  [0xac00, 0xd7ff, LineBreakClass.ID],
  [0xf900, 0xfaff, LineBreakClass.ID],
  [0xfe30, 0xfe6f, LineBreakClass.ID],
  [0xff01, 0xff60, LineBreakClass.ID],
  [0xff66, 0xffdc, LineBreakClass.ID],
  [0x1f000, 0x1faff, LineBreakClass.ID],
  [0x20000, 0x3ffff, LineBreakClass.ID]
];

function classOf(grapheme: string): LineBreakClass {
  const codePoint = grapheme.codePointAt(0) ?? 0;
  const cls = CLASS_OF.get(String.fromCodePoint(codePoint));
  if (cls !== undefined) {
    return cls;
  }
  for (const [first, last, rangeClass] of RANGES) {
    if (codePoint <= last) {
      return codePoint >= first ? rangeClass : LineBreakClass.AL;
    }
  }
  return LineBreakClass.AL;
}

function isWordClass(cls: LineBreakClass) {
  return cls === LineBreakClass.AL || cls === LineBreakClass.NU || cls === LineBreakClass.SA;
}

/** Whether a line may end between two classes, with or without spaces in between */
function canBreakBetween(a: LineBreakClass, b: LineBreakClass, spaces: boolean): boolean {
  switch (b) {
    // LB13, LB16: these never start a line
    case LineBreakClass.CL:
    case LineBreakClass.CP:
    case LineBreakClass.EX:
    case LineBreakClass.SY:
    case LineBreakClass.IS:
      return false;
    case LineBreakClass.NS:
      if (a === LineBreakClass.CL || a === LineBreakClass.CP) {
        return false;
      }
      break;
  }
  // LB14: nor does a line end in opening punctuation
  if (a === LineBreakClass.OP || a === LineBreakClass.OW) {
    return false;
  }
  if (a === LineBreakClass.B2 && b === LineBreakClass.B2) {
    // LB17
    return false;
  }
  if (spaces) {
    // LB18
    return true;
  }
  switch (a) {
    case LineBreakClass.GL:
    case LineBreakClass.QU:
    case LineBreakClass.QI:
      // LB12, LB19
      return false;
    case LineBreakClass.QF:
      return (
        b === LineBreakClass.ID ||
        b === LineBreakClass.OW ||
        b === LineBreakClass.QI ||
        b === LineBreakClass.B2
      );
  }
  switch (b) {
    case LineBreakClass.GL:
      // LB12a
      return a === LineBreakClass.BA || a === LineBreakClass.HY;
    case LineBreakClass.QU:
    case LineBreakClass.QF:
    // LB21, LB22
    case LineBreakClass.BA:
    case LineBreakClass.HY:
    case LineBreakClass.NS:
    case LineBreakClass.IN:
      return false;
    case LineBreakClass.QI:
      return !isWordClass(a);
    case LineBreakClass.NU:
      // LB23, LB25: numbers stay whole, with their signs and separators
      return !(
        isWordClass(a) ||
        a === LineBreakClass.HY ||
        a === LineBreakClass.IS ||
        a === LineBreakClass.SY ||
        a === LineBreakClass.PR ||
        a === LineBreakClass.PO ||
        a === LineBreakClass.CP
      );
    case LineBreakClass.AL:
    case LineBreakClass.SA:
      // LB23, LB24, LB28, LB29, LB30
      return !(
        isWordClass(a) ||
        a === LineBreakClass.PR ||
        a === LineBreakClass.PO ||
        a === LineBreakClass.IS ||
        a === LineBreakClass.CP
      );
    case LineBreakClass.OP:
      return !(isWordClass(a) || a === LineBreakClass.PR || a === LineBreakClass.PO);
    case LineBreakClass.PR:
    case LineBreakClass.PO:
      // LB23a, LB24, LB25
      return !(
        isWordClass(a) ||
        a === LineBreakClass.CL ||
        a === LineBreakClass.CP ||
        (a === LineBreakClass.ID && b === LineBreakClass.PO)
      );
    case LineBreakClass.ID:
      return a !== LineBreakClass.PR;
  }
  // LB31
  return true;
}

/**
 * Finds where lines of a text may end.
 *
 * @param graphemes - The text, split into grapheme clusters.
 * @param language - Its language as in `th`, for scripts written without spaces between words. That of the
 * browser when omitted.
 * @returns For each cluster, whether a line may end before it.
 * @public
 */
export function findLineBreaks(graphemes: readonly string[], language = ''): Uint8Array {
  const result = new Uint8Array(graphemes.length);
  /** Class of the last character that is not a space */
  let last: LineBreakClass | null = null;
  let spaces = false;
  let hasUnspacedScript = false;
  for (let i = 0; i < graphemes.length; i++) {
    const cls = classOf(graphemes[i]);
    hasUnspacedScript ||= cls === LineBreakClass.SA;
    if (i > 0 && classOf(graphemes[i - 1]) === LineBreakClass.BK) {
      // LB4, LB5
      result[i] = LineBreak.Mandatory;
      last = null;
      spaces = false;
    } else if (cls === LineBreakClass.SP || cls === LineBreakClass.ZW || cls === LineBreakClass.BK) {
      // LB6, LB7
      result[i] = LineBreak.None;
    } else if (last === LineBreakClass.ZW) {
      // LB8
      result[i] = LineBreak.Allowed;
    } else if (last !== null && canBreakBetween(last, cls, spaces)) {
      result[i] = LineBreak.Allowed;
    }
    if (cls === LineBreakClass.SP) {
      // Spaces at the start of a line are followed by a break opportunity of their own
      last ??= LineBreakClass.AL;
      spaces = true;
    } else {
      last = cls;
      spaces = false;
    }
  }
  if (hasUnspacedScript) {
    addDictionaryBreaks(graphemes, result, language);
  }
  return result;
}

/** Adds the word boundaries inside runs of scripts written without spaces */
function addDictionaryBreaks(graphemes: readonly string[], result: Uint8Array, language: string) {
  const segmenter = getSegmenter('word', language);
  if (!segmenter) {
    return;
  }
  for (let i = 0; i < graphemes.length; ) {
    if (classOf(graphemes[i]) !== LineBreakClass.SA) {
      i++;
      continue;
    }
    let end = i;
    while (end < graphemes.length && classOf(graphemes[end]) === LineBreakClass.SA) {
      end++;
    }
    const boundaries = new Set<number>();
    for (const { index } of segmenter.segment(graphemes.slice(i, end).join(''))) {
      boundaries.add(index);
    }
    for (let k = i, offset = 0; k < end; offset += graphemes[k++].length) {
      if (k > i && boundaries.has(offset)) {
        result[k] = LineBreak.Allowed;
      }
    }
    i = end;
  }
}

type Segmenter = { segment(text: string): Iterable<{ segment: string; index: number }> };

const segmenters: Partial<Record<string, Segmenter | null>> = {};

/** `Intl.Segmenter`, which the ES2020 typings do not know and Firefox only has since version 125 */
function getSegmenter(granularity: 'word' | 'grapheme', language = ''): Segmenter | null {
  const key = `${granularity} ${language}`;
  let segmenter = segmenters[key];
  if (segmenter === undefined) {
    const { Segmenter: ctor } = Intl as unknown as {
      Segmenter?: new (locale: string | undefined, options: object) => Segmenter;
    };
    segmenter = ctor ? new ctor(language || undefined, { granularity }) : null;
    segmenters[key] = segmenter;
  }
  return segmenter;
}

/**
 * Finds the word at a position in a text, or the spaces or the punctuation mark there.
 * @internal
 */
export function findWord(text: string, index: number): { start: number; end: number } {
  const segmenter = getSegmenter('word');
  const segments = segmenter
    ? Array.from(segmenter.segment(text), (s) => s.segment)
    : (text.match(/[\p{L}\p{M}\p{N}_]+|\s+|[^]/gu) ?? []);
  let start = 0;
  for (const segment of segments) {
    const end = start + segment.length;
    if (index < end || end === text.length) {
      return { start, end };
    }
    start = end;
  }
  return { start: 0, end: 0 };
}

/**
 * Splits a text into grapheme clusters, with CRLF as one.
 * @public
 */
export function splitGraphemes(text: string): string[] {
  const segmenter = getSegmenter('grapheme');
  if (segmenter) {
    return Array.from(segmenter.segment(text), (s) => s.segment);
  }
  const result: string[] = [];
  for (const grapheme of splitStringByGraphemes(text)) {
    if (grapheme === '\n' && result[result.length - 1] === '\r') {
      result[result.length - 1] = '\r\n';
    } else {
      result.push(grapheme);
    }
  }
  return result;
}
