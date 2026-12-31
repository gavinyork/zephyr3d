import { NavMeshData } from '../navigation/navmesh_data';
import type { NavMeshArea, NavMeshSettings } from '../navigation/navmesh_data';

/**
 * Binary `.znav` container: a nav mesh.
 *
 * ```
 * u32 magic        'ZNAV' (0x56414e5a little endian)
 * u32 version      1
 * u32 headerLength byte length of the JSON header, a multiple of 4
 * u8[headerLength] JSON header (UTF-8, padded with spaces)
 * u32[...]         the marks of what it was made from
 * u8[...]          the tiles one after another, each starting at a multiple of 4
 * ```
 *
 * @public
 */
export interface ZnavHeader {
  settings: NavMeshSettings;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  /** Column, row, number of polygons and byte length of each tile, in the order they are stored. */
  tiles: [x: number, z: number, polygonCount: number, byteLength: number][];
  /** See {@link NavMeshData.areas}; left out if there are none. */
  areas?: NavMeshArea[];
  /** See {@link NavMeshData.sourceHash}. */
  sourceHash: string;
  /** How many numbers {@link NavMeshData.sourceMarks} has; left out if there are none. */
  sourceMarks?: number;
}

/** @public */
export const ZNAV_MAGIC = 0x56414e5a;
/** @public */
export const ZNAV_VERSION = 1;

const PREAMBLE_SIZE = 12;

function align4(n: number) {
  return (n + 3) & ~3;
}

/**
 * True if the data is a `.znav`.
 * @public
 */
export function isZnav(data: ArrayBuffer) {
  return data.byteLength >= PREAMBLE_SIZE && new DataView(data).getUint32(0, true) === ZNAV_MAGIC;
}

/**
 * Encodes a nav mesh as a `.znav`.
 * @public
 */
export function writeZnav(navMesh: NavMeshData): ArrayBuffer {
  const header: ZnavHeader = {
    settings: { ...navMesh.settings },
    boundsMin: [...navMesh.boundsMin],
    boundsMax: [...navMesh.boundsMax],
    tiles: navMesh.tiles.map((tile) => [tile.x, tile.z, tile.polygonCount, tile.data.byteLength]),
    ...(navMesh.areas.length > 0 ? { areas: [...navMesh.areas] } : {}),
    sourceHash: navMesh.sourceHash,
    ...(navMesh.sourceMarks.length > 0 ? { sourceMarks: navMesh.sourceMarks.length } : {})
  };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const headerLength = align4(json.byteLength);
  const start = PREAMBLE_SIZE + headerLength + navMesh.sourceMarks.byteLength;
  const size = navMesh.tiles.reduce((n, tile) => n + align4(tile.data.byteLength), start);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, ZNAV_MAGIC, true);
  view.setUint32(4, ZNAV_VERSION, true);
  view.setUint32(8, headerLength, true);
  out.fill(0x20, PREAMBLE_SIZE, PREAMBLE_SIZE + headerLength);
  out.set(json, PREAMBLE_SIZE);
  navMesh.sourceMarks.forEach((mark, i) => view.setUint32(PREAMBLE_SIZE + headerLength + i * 4, mark, true));
  let offset = start;
  for (const tile of navMesh.tiles) {
    out.set(tile.data, offset);
    offset += align4(tile.data.byteLength);
  }
  return out.buffer;
}

/**
 * Decodes a `.znav`. The tiles are views of the data, not copies.
 * @throws If the data is not a `.znav`, is cut short or was written by a newer version.
 * @public
 */
export function readZnav(data: ArrayBuffer): NavMeshData {
  if (!isZnav(data)) {
    throw new Error('Not a .znav file');
  }
  const view = new DataView(data);
  const version = view.getUint32(4, true);
  if (version !== ZNAV_VERSION) {
    throw new Error(`Unsupported .znav version ${version}`);
  }
  const headerLength = view.getUint32(8, true);
  let offset = PREAMBLE_SIZE + headerLength;
  if (offset > data.byteLength) {
    throw new Error('Truncated .znav');
  }
  const header = JSON.parse(
    new TextDecoder().decode(new Uint8Array(data, PREAMBLE_SIZE, headerLength))
  ) as ZnavHeader;
  const markCount = header.sourceMarks ?? 0;
  if (offset + markCount * 4 > data.byteLength) {
    throw new Error('Truncated .znav');
  }
  const sourceMarks = Uint32Array.from({ length: markCount }, (_, i) => view.getUint32(offset + i * 4, true));
  offset += markCount * 4;
  const tiles = header.tiles.map(([x, z, polygonCount, byteLength]) => {
    if (offset + byteLength > data.byteLength) {
      throw new Error('Truncated .znav');
    }
    const tile = { x, z, polygonCount, data: new Uint8Array(data, offset, byteLength) };
    offset += align4(byteLength);
    return tile;
  });
  return new NavMeshData({
    settings: header.settings,
    boundsMin: header.boundsMin,
    boundsMax: header.boundsMax,
    tiles,
    areas: header.areas,
    sourceHash: header.sourceHash,
    sourceMarks
  });
}
