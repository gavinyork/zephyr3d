/** Bits there are to tell the tiles of a nav mesh and the polygons of a tile apart */
const ID_BITS = 22;

/** Bits needed to number as many things. */
function bitsFor(count: number) {
  return Math.ceil(Math.log2(Math.max(1, count)));
}

/**
 * How many bits of a polygon's id tell its tile, and how many the polygon in it.
 *
 * @internal
 */
export function splitIdBits(tileCount: number) {
  const tileBits = bitsFor(tileCount);
  return { tileBits, polygonBits: ID_BITS - tileBits };
}
