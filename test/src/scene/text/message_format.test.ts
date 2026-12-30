import { MessageFormat, MessageFormatError } from '../../../../libs/scene/src/text/message_format';

const format = (source: string, args?: Record<string, unknown>, language?: string) =>
  new MessageFormat(source).format(args, language);

describe('MessageFormat', () => {
  test('puts values into a text', () => {
    expect(format('Gold: {gold}', { gold: 1234567.89126 })).toBe('Gold: 1,234,567.891');
    expect(format('Gold: {gold}', { gold: 1234.5 }, 'de')).toBe('Gold: 1.234,5');
    expect(format('{ name }{none}{no}!', { name: 'Alex {gold}', none: null })).toBe('Alex {gold}!');
    expect(format('{a.b.0.c} {x.y}', { a: { b: [{ c: 5 }] }, 'x.y': 'dots' })).toBe('5 dots');
    expect(format('{a.b.c}', { a: {} })).toBe('');
    expect(format('{!on} {!off}', { on: 1 })).toBe('false true');
    expect(format('')).toBe('');
    expect(new MessageFormat('{名字}：{n}').format((name) => name.length)).toBe('2：1');
  });
  test('writes numbers in several ways', () => {
    expect(format('{x, number, integer}', { x: 33.6 })).toBe('34');
    expect(format('{x, number, integer}', { x: -0.2 })).toBe('0');
    expect(format('{x, number}', { x: 1500 })).toBe('1,500');
    expect(format('{x, number, percent}', { x: 0.753 })).toBe('75%');
    expect(format('{x, number, ::.00}', { x: 2 })).toBe('2.00');
    expect(format('{x, number, ::.0#}', { x: 2.126 })).toBe('2.13');
    expect(format('{m}:{s, number, ::00}', { m: 1, s: 5 })).toBe('1:05');
    expect(format('{x, number, ::,_}', { x: 2026 })).toBe('2026');
    expect(format('{x, number, ::+! .0}', { x: 3 })).toBe('+3.0');
    expect(format('{x, number, ::K}', { x: 1234 })).toBe('1.2K');
    expect(format('{x, number, ::%x100 .0}', { x: 0.7534 })).toBe('75.3%');
    expect(format('{x, number, integer}', {})).toBe('');
  });
  test('chooses by number and by value', () => {
    const coins = '{n, plural, offset:0 =0 {no coins} one {# coin} other {# coins}}';
    expect([0, 1, 1200].map((n) => format(coins, { n }))).toEqual(['no coins', '1 coin', '1,200 coins']);
    const files = '{n, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}';
    expect([1, 3, 5].map((n) => format(files, { n }, 'ru'))).toEqual(['1 файл', '3 файла', '5 файлов']);
    const rank = '{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}';
    expect([1, 2, 3, 11, 21].map((n) => format(rank, { n }))).toEqual(['1st', '2nd', '3rd', '11th', '21st']);
    const others = '{n, plural, offset:1 =1 {{who}} other {{who} and # more}}';
    expect([1, 4].map((n) => format(others, { n, who: 'Kim' }))).toEqual(['Kim', 'Kim and 3 more']);
    const who = '{who, select, male {his {n, plural, one {sword} other {# swords}}} other {their gear}}';
    expect(format(who, { who: 'male', n: 2 })).toBe('his 2 swords');
    expect(format(who, {})).toBe('their gear');
    expect(format('{on, select, true {On} other {Off}}', { on: true })).toBe('On');
  });
  test('takes apostrophes as they are, except before braces', () => {
    expect(format("It's {n} o'clock", { n: 5 })).toBe("It's 5 o'clock");
    expect(format("'{n}' ''{n}''", { n: 5 })).toBe("{n} '5'");
    expect(format("{n, plural, other {'#' is #, it''s '{'}}", { n: 5 })).toBe("# is 5, it's {");
    expect(format('a } b # c')).toBe('a } b # c');
  });
  test('tells what it needs', () => {
    const message = new MessageFormat('{a} {!b.c} {n, plural, one {{d}} other {{a}}}');
    expect(message.names).toEqual(['a', 'b.c', 'n', 'd']);
    expect(message.single).toBeNull();
    expect(new MessageFormat('{a.b}').single).toBe('a.b');
    expect(new MessageFormat('{!a}').single).toBe('!a');
    for (const source of ['{a} ', '{a, number}', 'a', '']) {
      expect(new MessageFormat(source).single).toBeNull();
    }
  });
  test.each([
    ['{', /name of a value/, 0],
    ['a {}', /name of a value/, 2],
    ['{a..b}', /name of a value/, 0],
    ['x {a', /not closed/, 2],
    ['{a b}', /'}'|','/, 3],
    ['{a, date}', /'date' is not known/, 3],
    ['{a, number, big}', /'big' is no style/, 11],
    ['{a, number, ::x}', /no style/, 11],
    ['{a, plural, one {b}}', /needs a text for other/, 0],
    ['{a, plural, single {b} other {c}}', /no form of a number/, 12],
    ['{a, plural, other b}', /'{' after 'other'/, 18],
    ['{a, select, other {b}', /not closed/, 0],
    ['{a, plural, other {b', /not closed/, 18],
    ['{!a, number}', /can not have a style/, 0]
  ])('says what is wrong with %s', (source, message, position) => {
    let error: unknown;
    try {
      new MessageFormat(source);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(MessageFormatError);
    expect((error as Error).message).toMatch(message);
    expect((error as MessageFormatError).position).toBe(position);
  });
});
