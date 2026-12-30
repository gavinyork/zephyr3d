import type { Nullable } from '@zephyr3d/base';

/**
 * Values for the arguments of a message, by name. For a name with dots such as `player.gold` a value under
 * exactly that name is used, or else that of `gold` in `player`. A function gets the whole name.
 *
 * @public
 */
export type MessageArguments = Readonly<Record<string, unknown>> | ((name: string) => unknown);

/** What is wrong with the text of a message. @public */
export class MessageFormatError extends Error {
  /**
   * @param message - What is wrong
   * @param position - Index of the character in the text where it is
   */
  constructor(
    message: string,
    readonly position: number
  ) {
    super(message);
    this.name = 'MessageFormatError';
  }
}

type NumberStyle = { options: Intl.NumberFormatOptions; factor: number };

type Part =
  | string
  | { type: 'value'; name: string; style: Nullable<NumberStyle> }
  /** The number of the plural around it */
  | { type: 'count' }
  | {
      type: 'plural';
      name: string;
      ordinal: boolean;
      offset: number;
      exact: Map<number, Part[]>;
      forms: Map<string, Part[]>;
    }
  | { type: 'select'; name: string; forms: Map<string, Part[]> };

const PLURAL_FORMS = ['zero', 'one', 'two', 'few', 'many', 'other'];
const NUMBER_STYLES: Record<string, NumberStyle> = {
  integer: { options: { maximumFractionDigits: 0 }, factor: 1 },
  percent: { options: { style: 'percent' }, factor: 1 }
};

/**
 * A sentence with places for values, such as `{name} has {n, plural, one {# coin} other {# coins}}`.
 *
 * It is written as in the MessageFormat of ICU, which most translation tools know:
 *
 * - `{name}`: the value. Numbers are written the way of the language, with at most three decimals.
 * - `{hp, number, integer}`, `{rate, number, percent}`: a rounded number, or 0.75 as 75%.
 * - `{time, number, ::.00}`: two decimals. `::000` fills up with zeros to three digits, `::,_` leaves out
 *   the separators between thousands, `::+!` always has a sign, `::K` writes 1.2K, and `::%x100` is the
 *   same as `percent` and can be combined with decimals. Several are separated by spaces.
 * - `{n, plural, =0 {none} one {# coin} other {# coins}}`: a text for the number by the rules of the
 *   language, where # is the number. `selectordinal` is for 1st, 2nd and so on.
 * - `{who, select, male {his} female {her} other {their}}`: a text for one of several values.
 * - `'{'` is a brace, and `''` an apostrophe before one. Elsewhere an apostrophe is just that.
 *
 * Other than in ICU, names can have dots to get at what is in an object, and `{!name}` is the opposite of
 * a value. There are no dates.
 *
 * @example
 * ```ts
 * new MessageFormat('{n, plural, one {# coin} other {# coins}}').format({ n: 1200 }); // 1,200 coins
 * ```
 *
 * @public
 */
export class MessageFormat {
  /** The text it was made of */
  readonly source: string;
  private readonly _parts: Part[];
  private readonly _names: string[];
  /**
   * @param source - The text
   * @throws {@link MessageFormatError} if it can not be understood
   */
  constructor(source: string) {
    this.source = source;
    const parser = new Parser(source);
    this._parts = parser.parse();
    this._names = [...parser.names];
  }
  /** Names of the values it needs, each once, those with an exclamation mark without it */
  get names(): readonly string[] {
    return this._names;
  }
  /**
   * The name between the braces if the message is nothing but one value without a style, with the
   * exclamation mark if it has one. Null for all others.
   */
  get single(): Nullable<string> {
    const [part] = this._parts;
    return this._parts.length === 1 && typeof part === 'object' && part.type === 'value' && !part.style
      ? part.name
      : null;
  }
  /**
   * Puts values into the text.
   *
   * @param args - The values. Nothing is shown for those that are missing.
   * @param language - The language it is in, as in `zh-CN`, for numbers and plurals
   */
  format(args: MessageArguments = {}, language = 'en'): string {
    const get = typeof args === 'function' ? args : (name: string) => getArgument(args, name);
    const getValue = (name: string) => (name[0] === '!' ? !get(name.slice(1)) : get(name));
    return write(this._parts, getValue, language, '');
  }
}

/** Reads a value by a name with dots */
function getArgument(args: Readonly<Record<string, unknown>>, name: string): unknown {
  if (name in args) {
    return args[name];
  }
  let value: unknown = args;
  for (const key of name.split('.')) {
    if (value === null || value === undefined) {
      return undefined;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function write(
  parts: readonly Part[],
  get: (name: string) => unknown,
  language: string,
  count: string
): string {
  let result = '';
  for (const part of parts) {
    if (typeof part === 'string') {
      result += part;
    } else if (part.type === 'count') {
      result += count;
    } else {
      const value = get(part.name);
      if (part.type === 'value') {
        const number = Number(value ?? NaN);
        result +=
          part.style && !Number.isNaN(number)
            ? writeNumber(number * part.style.factor, language, part.style.options)
            : writeValue(value, language);
      } else if (part.type === 'select') {
        const form = part.forms.get(String(value)) ?? part.forms.get('other')!;
        result += write(form, get, language, count);
      } else {
        const number = Number(value ?? NaN);
        const rest = number - part.offset;
        const form =
          part.exact.get(number) ??
          part.forms.get(
            Number.isNaN(number) ? 'other' : getPluralRules(language, part.ordinal).select(rest)
          ) ??
          part.forms.get('other')!;
        const shown = Number.isNaN(number) ? writeValue(value, language) : writeNumber(rest, language);
        result += write(form, get, language, shown);
      }
    }
  }
  return result;
}

function writeValue(value: unknown, language: string) {
  return value === null || value === undefined
    ? ''
    : typeof value === 'number' || typeof value === 'bigint'
      ? writeNumber(value, language)
      : String(value);
}

function writeNumber(value: number | bigint, language: string, options?: Intl.NumberFormatOptions) {
  if (Number.isNaN(value)) {
    return '';
  }
  const format = getNumberFormat(language, options);
  const text = format.format(value);
  // Zero gets a sign when something small is rounded to it
  return value <= 0 && value > -1 && text === format.format(-0) ? format.format(0) : text;
}

const numberFormats: Map<string, Intl.NumberFormat> = new Map();
const pluralRules: Map<string, Intl.PluralRules> = new Map();

function getNumberFormat(language: string, options?: Intl.NumberFormatOptions) {
  const key = options ? `${language} ${JSON.stringify(options)}` : language;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(language, options);
    numberFormats.set(key, format);
  }
  return format;
}

function getPluralRules(language: string, ordinal: boolean) {
  const key = `${language} ${ordinal}`;
  let rules = pluralRules.get(key);
  if (!rules) {
    rules = new Intl.PluralRules(language, { type: ordinal ? 'ordinal' : 'cardinal' });
    pluralRules.set(key, rules);
  }
  return rules;
}

class Parser {
  readonly names: Set<string> = new Set();
  private _position = 0;
  constructor(private readonly _source: string) {}
  parse(): Part[] {
    return this.parseMessage(false, false);
  }
  /**
   * @param isNested - Whether it ends with a brace that is closed
   * @param isPlural - Whether # stands for a number
   */
  private parseMessage(isNested: boolean, isPlural: boolean): Part[] {
    const source = this._source;
    const start = this._position - 1;
    const parts: Part[] = [];
    let text = '';
    const flush = () => {
      if (text) {
        parts.push(text);
        text = '';
      }
    };
    while (this._position < source.length) {
      const c = source[this._position++];
      if (c === "'") {
        const next = source[this._position];
        if (next === "'") {
          this._position++;
          text += "'";
        } else if (next === '{' || next === '}' || (isPlural && next === '#')) {
          text += this.parseQuoted();
        } else {
          text += "'";
        }
      } else if (c === '{') {
        flush();
        parts.push(this.parseArgument());
      } else if (c === '}' && isNested) {
        flush();
        return parts;
      } else if (c === '#' && isPlural) {
        flush();
        parts.push({ type: 'count' });
      } else {
        text += c;
      }
    }
    if (isNested) {
      throw new MessageFormatError("a '{' is not closed", start);
    }
    flush();
    return parts;
  }
  /** What is between apostrophes. Goes on to the end when there is no second one. */
  private parseQuoted() {
    const source = this._source;
    let text = '';
    while (this._position < source.length) {
      const c = source[this._position++];
      if (c !== "'") {
        text += c;
      } else if (source[this._position] === "'") {
        this._position++;
        text += "'";
      } else {
        break;
      }
    }
    return text;
  }
  private parseArgument(): Part {
    const start = this._position - 1;
    const negated = this.skip('!');
    const name = this.parseWord();
    if (!name || name.split('.').includes('')) {
      throw new MessageFormatError(
        "there has to be the name of a value after '{'. To show a brace write '{'",
        start
      );
    }
    this.names.add(name);
    if (this.skip('}')) {
      return { type: 'value', name: negated ? `!${name}` : name, style: null };
    }
    this.expect(',', start);
    const at = this._position;
    const type = this.parseWord();
    if (negated) {
      throw new MessageFormatError(`'!${name}' can not have a style`, start);
    }
    if (type === 'number') {
      const style = this.skip(',') ? this.parseNumberStyle(start) : null;
      this.expect('}', start);
      return { type: 'value', name, style: style ?? { options: {}, factor: 1 } };
    }
    if (type === 'select' || type === 'plural' || type === 'selectordinal') {
      this.expect(',', start);
      return this.parseForms(name, type, start);
    }
    throw new MessageFormatError(
      `'${type}' is not known, there are number, plural, selectordinal and select`,
      at
    );
  }
  private parseForms(name: string, type: 'select' | 'plural' | 'selectordinal', start: number): Part {
    const isPlural = type !== 'select';
    const exact: Map<number, Part[]> = new Map();
    const forms: Map<string, Part[]> = new Map();
    let offset = 0;
    if (isPlural && this.skip('offset:')) {
      offset = this.parseNumber();
    }
    while (!this.skip('}')) {
      this.skipSpace();
      const at = this._position;
      const number = isPlural && this.skip('=') ? this.parseNumber() : null;
      const form = number === null ? this.parseWord() : `=${number}`;
      if (!form) {
        throw new MessageFormatError(
          at < this._source.length
            ? `there has to be a name such as other before '${this._source[at]}'`
            : "a '{' is not closed",
          at < this._source.length ? at : start
        );
      }
      if (isPlural && number === null && !PLURAL_FORMS.includes(form)) {
        throw new MessageFormatError(
          `'${form}' is no form of a number, there are =1 and so on, ${PLURAL_FORMS.join(', ')}`,
          at
        );
      }
      this.expect('{', start, `after '${form}'`);
      const parts = this.parseMessage(true, isPlural);
      if (number === null) {
        forms.set(form, parts);
      } else {
        exact.set(number, parts);
      }
    }
    if (!forms.has('other')) {
      throw new MessageFormatError(`'${name}' needs a text for other, which stands for all the rest`, start);
    }
    return isPlural
      ? { type: 'plural', name, ordinal: type === 'selectordinal', offset, exact, forms }
      : { type: 'select', name, forms };
  }
  private parseNumberStyle(start: number): NumberStyle {
    const at = this._position;
    const end = this._source.indexOf('}', at);
    if (end < 0) {
      throw new MessageFormatError("a '{' is not closed", start);
    }
    this._position = end;
    const text = this._source.slice(at, end).trim();
    const style = text.startsWith('::') ? parseNumberSkeleton(text.slice(2)) : NUMBER_STYLES[text];
    if (!style) {
      throw new MessageFormatError(
        `'${text}' is no style of a number, there are integer, percent, and ::.00 and the like`,
        at
      );
    }
    return style;
  }
  private parseNumber() {
    this.skipSpace();
    const at = this._position;
    const text = /^-?\d+(?:\.\d+)?/.exec(this._source.slice(at))?.[0];
    if (!text) {
      throw new MessageFormatError('there has to be a number', at);
    }
    this._position += text.length;
    return Number(text);
  }
  private parseWord() {
    this.skipSpace();
    const text = /^[^\s{},'#=!:|]*/.exec(this._source.slice(this._position))![0];
    this._position += text.length;
    return text;
  }
  private skipSpace() {
    while (/\s/.test(this._source[this._position] ?? '')) {
      this._position++;
    }
  }
  private skip(text: string) {
    this.skipSpace();
    const isThere = this._source.startsWith(text, this._position);
    if (isThere) {
      this._position += text.length;
    }
    return isThere;
  }
  private expect(text: string, start: number, where = '') {
    if (!this.skip(text)) {
      const found = this._source[this._position];
      if (found === undefined) {
        throw new MessageFormatError("a '{' is not closed", start);
      }
      throw new MessageFormatError(
        `there has to be '${text}' ${where || `and not '${found}'`}`.trim(),
        this._position
      );
    }
  }
}

/** The part of the number skeletons of ICU that is of use for what a game shows. Null if it is not in it. */
function parseNumberSkeleton(text: string): Nullable<NumberStyle> {
  const style: NumberStyle = { options: {}, factor: 1 };
  const { options } = style;
  const tokens = text.split(/\s+/).filter((token) => !!token);
  for (const token of tokens) {
    const decimals = /^\.(0*)(#*)$/.exec(token);
    if (decimals) {
      options.minimumFractionDigits = decimals[1].length;
      options.maximumFractionDigits = decimals[1].length + decimals[2].length;
    } else if (/^0+$/.test(token)) {
      options.minimumIntegerDigits = token.length;
    } else if (token === ',_' || token === 'group-off') {
      options.useGrouping = false;
    } else if (token === '+!' || token === 'sign-always') {
      options.signDisplay = 'always';
    } else if (token === 'K' || token === 'compact-short') {
      options.notation = 'compact';
    } else if (token === '%x100') {
      options.style = 'percent';
    } else {
      return null;
    }
  }
  return tokens.length > 0 ? style : null;
}
