import { createHash } from 'node:crypto';
import { generateMSDF } from '../../../../libs/scene/src/text/msdf/generator';
import { fixtureGlyphs } from './glyph_fixtures';

function digest(size: number, range: number, padding: number) {
  return fixtureGlyphs().map((glyph) => {
    const scale = size / 1000;
    const bitmap = generateMSDF(glyph, {
      width: Math.max(8, Math.ceil((glyph.xMax - glyph.xMin) * scale) + padding * 2),
      height: Math.max(8, Math.ceil((glyph.yMax - glyph.yMin) * scale) + padding * 2),
      range,
      padding
    });
    return `${bitmap.width}x${bitmap.height} ${createHash('sha1').update(bitmap.pixels).digest('hex')}`;
  });
}

describe('generateMSDF', () => {
  // Recorded from a generator that measured every edge at every texel: culling must not show
  test('matches the exhaustive search', () => {
    expect(digest(64, 8, 6)).toEqual([
      '44x57 8f3f14bc406c6f2bc09a11f4eebda83d74584355',
      '55x59 ba8d9061dc2f2620679056bb0b79391fe60d5ad5',
      '68x75 b2b7e6cad0e83718fee82d8f02cbefcbfa72802e',
      '62x57 69874f8dabe62e9a0d46993b4dd468325aee8d8a'
    ]);
    expect(digest(32, 6, 2)).toEqual([
      '20x27 5a06706f7f95f283a93a8c62a998308cdbca6357',
      '26x28 04b2893f37262e9484822efb866378f73930c6f7',
      '32x36 b6c67ab62a33d06ccf0a259ca77065541157b1a0',
      '29x27 8664d0a63191a06628ac32cdf6647252c7630365'
    ]);
  });
});
