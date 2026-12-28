import {
  findLineBreaks,
  LineBreak,
  splitGraphemes
} from '../../../../libs/scene/src/text/runtime/line_break';

/** Marks the break opportunities of a text: `|` allowed, `¶` mandatory */
function mark(text: string) {
  const graphemes = splitGraphemes(text);
  const breaks = findLineBreaks(graphemes);
  return graphemes
    .map(
      (g, i) => (breaks[i] === LineBreak.Mandatory ? '¶' : breaks[i] ? '|' : '') + g.replace(/[\r\n]+/, '␤')
    )
    .join('');
}

describe('findLineBreaks', () => {
  test.each([
    // Words, spaces and hyphens
    ['press any key', 'press |any |key'],
    ['well-known a - b', 'well-|known |a |- |b'],
    ["don't “quote me” it’s", "don't |“quote |me” |it’s"],
    ['f(x) (y) [z]!', 'f(x) |(y) |[z]!'],
    ['a/b e.g. wait… no', 'a/|b |e.g. |wait… |no'],
    // Numbers keep signs, separators and units
    ['$1,000.50 -5 100% 12:30', '$1,000.50 |-5 |100% |12:30'],
    ['2026-12-28', '2026-12-28'],
    // Ideographs break anywhere, except around punctuation
    ['开始游戏', '开|始|游|戏'],
    ['你好，世界！', '你|好，|世|界！'],
    ['《书名》（注）。', '《书|名》|（注）。'],
    ['他说：“好。”然后', '他|说：|“好。”|然|后'],
    ['等级10的Boss战', '等|级|10|的|Boss|战'],
    ['价格￥100，50％折', '价|格|￥100，|50％|折'],
    ['好……吧——行', '好……|吧|——|行'],
    // Small kana and the prolonged sound mark do not start a line
    ['キャラクター', 'キャ|ラ|ク|ター'],
    ['게임 시작', '게|임 |시|작'],
    // Mandatory breaks
    ['a\nb\r\nc\n\nd', 'a␤¶b␤¶c␤¶␤¶d'],
    // No-break space and zero width space
    ['10\u00a0km 超\u200b长', '10\u00a0km |超\u200b|长'],
    // Emoji sequences are one character
    ['👨‍👩‍👧👍🏽ok', '👨‍👩‍👧|👍🏽|ok'],
    ['', '']
  ])('%j', (text, expected) => {
    expect(mark(text)).toBe(expected);
  });

  test('breaks Thai between words', () => {
    expect(mark('สวัสดีครับ')).toBe('สวัสดี|ครับ');
  });
});
