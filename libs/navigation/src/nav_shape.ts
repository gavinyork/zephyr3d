import type { NavMeshData } from '@zephyr3d/scene';

/**
 * What a nav mesh looks like, see {@link getNavMeshShape}.
 *
 * @public
 */
export interface NavMeshShape {
  /** Vertices in world space, xyz each. */
  positions: Float32Array<ArrayBuffer>;
  /** Three per triangle, counterclockwise seen from above. */
  indices: Uint32Array<ArrayBuffer>;
  /** The edges at which one can not walk on, two points of xyz each. */
  borders: Float32Array<ArrayBuffer>;
  /** The edges between two polygons, two points of xyz each. */
  seams: Float32Array<ArrayBuffer>;
}

// Layout of the tiles, that of dtCreateNavMeshData in DetourNavMeshBuilder.cpp

/** Bytes of a dtMeshHeader, and where in it the counts are, in units of four bytes */
const HEADER_SIZE = 100;
const POLY_COUNT = 6;
const VERT_COUNT = 7;
const MAX_LINK_COUNT = 8;
const DETAIL_MESH_COUNT = 9;
const DETAIL_VERT_COUNT = 10;
const DETAIL_TRI_COUNT = 11;
/** struct dtPoly { u32 firstLink; u16 verts[6]; u16 neis[6]; u16 flags; u8 vertCount; u8 areaAndtype; } */
const POLY_SIZE = 32;
const POLY_VERTS = 4;
const POLY_NEIGHBORS = 16;
const POLY_VERT_COUNT = 30;
/** struct dtLink with polygon references of 32 bits */
const LINK_SIZE = 12;
/** struct dtPolyDetail { u32 vertBase; u32 triBase; u8 vertCount; u8 triCount; } */
const DETAIL_MESH_SIZE = 12;

/** Set in a neighbor that is in another tile, whose side is in the lower bits: 0 for +X, 2 for +Z, 4 and 6 opposite */
const EXTERNAL_LINK = 0x8000;
/** Flag of a detail triangle's edge that is on an edge of the polygon */
const DETAIL_EDGE_BOUNDARY = 1;
/** Square of how far off an edge of a polygon the edges of its detail triangles may be to be on it */
const ON_EDGE = 0.01 * 0.01;

/** Square of the distance of a point from a line, seen from above. */
function distanceToLine2D(p: ArrayLike<number>, a: ArrayLike<number>, b: ArrayLike<number>) {
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const lengthSq = dx * dx + dz * dz;
  const t = lengthSq > 0 ? (dx * (p[0] - a[0]) + dz * (p[2] - a[2])) / lengthSq : 0;
  const x = a[0] + t * dx - p[0];
  const z = a[2] + t * dz - p[2];
  return x * x + z * z;
}

/**
 * The surface and the edges of a nav mesh, to draw it.
 *
 * @remarks
 * Draw it a little above the ground, by the size of a voxel for instance: it follows the ground to
 * within about half a voxel only, on either side.
 *
 * @public
 */
export function getNavMeshShape(navMesh: NavMeshData): NavMeshShape {
  const positions: number[] = [];
  const indices: number[] = [];
  const borders: number[] = [];
  const seams: number[] = [];
  const present = new Set(navMesh.tiles.map((tile) => `${tile.x},${tile.z}`));
  for (const tile of navMesh.tiles) {
    // Starts at a multiple of four, wherever the tile is in its file
    const bytes = tile.data.slice();
    const words = new Uint32Array(bytes.buffer, 0, HEADER_SIZE / 4);
    const vertsAt = HEADER_SIZE;
    const polysAt = vertsAt + words[VERT_COUNT] * 12;
    const detailMeshesAt = polysAt + words[POLY_COUNT] * POLY_SIZE + words[MAX_LINK_COUNT] * LINK_SIZE;
    const detailVertsAt = detailMeshesAt + words[DETAIL_MESH_COUNT] * DETAIL_MESH_SIZE;
    const detailTrisAt = detailVertsAt + words[DETAIL_VERT_COUNT] * 12;
    const verts = new Float32Array(bytes.buffer, vertsAt, words[VERT_COUNT] * 3);
    const detailVerts = new Float32Array(bytes.buffer, detailVertsAt, words[DETAIL_VERT_COUNT] * 3);
    const detailTris = new Uint8Array(bytes.buffer, detailTrisAt, words[DETAIL_TRI_COUNT] * 4);
    const base = positions.length / 3;
    for (const list of [verts, detailVerts]) {
      for (let i = 0; i < list.length; i++) {
        positions.push(list[i]);
      }
    }
    for (let i = 0; i < words[DETAIL_MESH_COUNT]; i++) {
      const poly = polysAt + i * POLY_SIZE;
      const shorts = new Uint16Array(bytes.buffer, poly + POLY_VERTS, 12);
      const vertCount = bytes[poly + POLY_VERT_COUNT];
      const detail = detailMeshesAt + i * DETAIL_MESH_SIZE;
      const [vertBase, triBase] = new Uint32Array(bytes.buffer, detail, 2);
      const triCount = bytes[detail + 9];
      /** Number of a detail triangle's corner among the vertices of the tile */
      const corner = (t: number, k: number) => {
        const v = detailTris[t * 4 + k];
        return v < vertCount ? shorts[v] : words[VERT_COUNT] + vertBase + v - vertCount;
      };
      const point = (v: number) => positions.slice((base + v) * 3, (base + v) * 3 + 3);
      for (let t = triBase; t < triBase + triCount; t++) {
        indices.push(base + corner(t, 0), base + corner(t, 1), base + corner(t, 2));
      }
      for (let j = 0; j < vertCount; j++) {
        const neighbor = shorts[(POLY_NEIGHBORS - POLY_VERTS) / 2 + j];
        let list = seams;
        if (neighbor === 0) {
          list = borders;
        } else if (neighbor & EXTERNAL_LINK) {
          const side = neighbor & 0xf;
          const next = `${tile.x + (side === 0 ? 1 : side === 4 ? -1 : 0)},${tile.z + (side === 2 ? 1 : side === 6 ? -1 : 0)}`;
          if (!present.has(next)) {
            list = borders;
          } else if (side >= 4) {
            // The tile on the other side has it too
            continue;
          }
        } else if (neighbor - 1 < i) {
          // So has the other polygon
          continue;
        }
        // The edges of the detail triangles on that of the polygon, which follow the ground along it
        const a = point(shorts[j]);
        const b = point(shorts[(j + 1) % vertCount]);
        for (let t = triBase; t < triBase + triCount; t++) {
          const flags = detailTris[t * 4 + 3];
          for (let k = 0; k < 3; k++) {
            if (((flags >> (k * 2)) & 3 & DETAIL_EDGE_BOUNDARY) === 0) {
              continue;
            }
            const p = point(corner(t, k));
            const q = point(corner(t, (k + 1) % 3));
            if (distanceToLine2D(p, a, b) < ON_EDGE && distanceToLine2D(q, a, b) < ON_EDGE) {
              list.push(...p, ...q);
            }
          }
        }
      }
    }
  }
  return {
    positions: new Float32Array(positions),
    indices: new Uint32Array(indices),
    borders: new Float32Array(borders),
    seams: new Float32Array(seams)
  };
}
