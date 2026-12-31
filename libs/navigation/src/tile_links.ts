import type { Vector3 } from '@zephyr3d/base';
import {
  CONNECTION_COUNT,
  CONNECTION_FLAGS,
  CONNECTION_POLY,
  CONNECTION_RADIUS,
  CONNECTION_SIDE,
  CONNECTION_SIZE,
  CONNECTION_TYPE,
  HEADER_SIZE,
  LINK_SIZE,
  MAX_LINK_COUNT,
  POLY_AREA_AND_TYPE,
  POLY_COUNT,
  POLY_FLAGS,
  POLY_SIZE,
  POLY_VERTS,
  POLY_VERT_COUNT,
  VERT_COUNT,
  VERT_SIZE
} from './tile_format';

/** Flag of a connection that leads both ways, DT_OFFMESH_CON_BIDIR */
const TWO_WAY = 1;
/** Side of a connection that ends in the tile it starts in */
const SAME_TILE = 0xff;
/** Most links Detour makes at one end of a connection */
const LINKS_PER_END = 2;

/** A connection from a tile to another place, both on the ground. */
export interface TileConnection {
  start: Vector3;
  end: Vector3;
  /** Tiles from the one it starts in to the one it ends in, -1 to 1 along each axis */
  offset: readonly [number, number];
  twoWay: boolean;
  /** Number of its area, and flags of its polygon */
  area: number;
  flags: number;
}

/** Number of the side of a tile on which another one is, as Detour counts them: from +X towards +Z. */
function sideOf([x, z]: readonly [number, number]) {
  return x === 0 && z === 0 ? SAME_TILE : Math.round(Math.atan2(z, x) / (Math.PI / 4)) & 7;
}

/**
 * Adds connections to a tile that has none, as dtCreateNavMeshData does with those it is given. Its
 * other polygons keep their numbers.
 *
 * @param landings - How many connections of other tiles end in this one.
 * @param radius - How far off the ground their ends may be.
 */
export function addConnections(
  tile: Uint8Array,
  connections: readonly TileConnection[],
  landings: number,
  radius: number
): Uint8Array {
  // Starts at a multiple of four, wherever the tile is in its file
  const source = tile.slice();
  const header = new Uint32Array(source.buffer, 0, HEADER_SIZE / 4);
  const vertCount = header[VERT_COUNT];
  const polyCount = header[POLY_COUNT];
  const count = connections.length;
  const extraLinks = (count * 2 + landings) * LINKS_PER_END;
  const vertsEnd = HEADER_SIZE + vertCount * VERT_SIZE;
  const polysEnd = vertsEnd + polyCount * POLY_SIZE;
  const linksEnd = polysEnd + header[MAX_LINK_COUNT] * LINK_SIZE;
  const added = count * (2 * VERT_SIZE + POLY_SIZE + CONNECTION_SIZE) + extraLinks * LINK_SIZE;
  const out = new Uint8Array(source.length + added);
  const view = new DataView(out.buffer);
  let at = 0;
  const copy = (from: number, to: number) => {
    out.set(source.subarray(from, to), at);
    at += to - from;
  };
  const point = ({ x, y, z }: Vector3) => {
    for (const value of [x, y, z]) {
      view.setFloat32(at, value, true);
      at += 4;
    }
  };
  copy(0, vertsEnd);
  for (const { start, end } of connections) {
    point(start);
    point(end);
  }
  copy(vertsEnd, polysEnd);
  connections.forEach(({ area, flags }, i) => {
    view.setUint16(at + POLY_VERTS, vertCount + i * 2, true);
    view.setUint16(at + POLY_VERTS + 2, vertCount + i * 2 + 1, true);
    view.setUint16(at + POLY_FLAGS, flags, true);
    view.setUint8(at + POLY_VERT_COUNT, 2);
    view.setUint8(at + POLY_AREA_AND_TYPE, area | CONNECTION_TYPE);
    at += POLY_SIZE;
  });
  copy(polysEnd, linksEnd);
  // Detour fills these when it takes the tile in
  at += extraLinks * LINK_SIZE;
  copy(linksEnd, source.length);
  connections.forEach(({ start, end, offset, twoWay }, i) => {
    const connection = at;
    point(start);
    point(end);
    view.setFloat32(connection + CONNECTION_RADIUS, radius, true);
    view.setUint16(connection + CONNECTION_POLY, polyCount + i, true);
    view.setUint8(connection + CONNECTION_FLAGS, twoWay ? TWO_WAY : 0);
    view.setUint8(connection + CONNECTION_SIDE, sideOf(offset));
    at = connection + CONNECTION_SIZE;
  });
  const counts = new Uint32Array(out.buffer, 0, HEADER_SIZE / 4);
  counts[VERT_COUNT] = vertCount + count * 2;
  counts[POLY_COUNT] = polyCount + count;
  counts[MAX_LINK_COUNT] += extraLinks;
  counts[CONNECTION_COUNT] = count;
  return out;
}
