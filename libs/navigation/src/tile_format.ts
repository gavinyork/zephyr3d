// Layout of the tiles, that of dtCreateNavMeshData in DetourNavMeshBuilder.cpp: the header, then the
// vertices, polygons, links, detail meshes, detail vertices, detail triangles, the tree of boxes and
// the off-mesh connections, each starting at a multiple of four

/** Bytes of a dtMeshHeader, and where in it the counts are, in units of four bytes */
export const HEADER_SIZE = 100;
export const POLY_COUNT = 6;
export const VERT_COUNT = 7;
export const MAX_LINK_COUNT = 8;
export const DETAIL_MESH_COUNT = 9;
export const DETAIL_VERT_COUNT = 10;
export const DETAIL_TRI_COUNT = 11;
export const CONNECTION_COUNT = 13;

export const VERT_SIZE = 12;
/** struct dtPoly { u32 firstLink; u16 verts[6]; u16 neis[6]; u16 flags; u8 vertCount; u8 areaAndtype; } */
export const POLY_SIZE = 32;
export const POLY_VERTS = 4;
export const POLY_NEIGHBORS = 16;
export const POLY_FLAGS = 28;
export const POLY_VERT_COUNT = 30;
export const POLY_AREA_AND_TYPE = 31;
/** The part of areaAndtype that is the area; the type is above */
export const AREA_MASK = 0x3f;
/** Type of a polygon that stands for a connection, as part of areaAndtype */
export const CONNECTION_TYPE = 0x40;
/** struct dtLink with polygon references of 32 bits */
export const LINK_SIZE = 12;
/** struct dtPolyDetail { u32 vertBase; u32 triBase; u8 vertCount; u8 triCount; } */
export const DETAIL_MESH_SIZE = 12;
/** struct dtOffMeshConnection { float pos[6]; float rad; u16 poly; u8 flags; u8 side; u32 userId; } */
export const CONNECTION_SIZE = 36;
export const CONNECTION_RADIUS = 24;
export const CONNECTION_POLY = 28;
export const CONNECTION_FLAGS = 30;
export const CONNECTION_SIDE = 31;
