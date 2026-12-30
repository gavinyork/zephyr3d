/**
 * MurmurHash3 by Austin Appleby, the 32 bit variant for x86, over whole 32 bit words. Those of
 * floating point numbers give the same for 0 and -0, which is saved as 0.
 *
 * @internal
 */
export function murmur3(words: Uint32Array, seed: number) {
  let h = seed | 0;
  for (let i = 0; i < words.length; i++) {
    let k = words[i] === 0x80000000 ? 0 : Math.imul(words[i], 0xcc9e2d51);
    k = (k << 15) | (k >>> 17);
    h ^= Math.imul(k, 0x1b873593);
    h = (h << 13) | (h >>> 19);
    h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  h ^= words.length * 4;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
