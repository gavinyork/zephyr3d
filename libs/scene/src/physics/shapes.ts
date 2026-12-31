import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { ClipmapTerrain } from '../scene/terrain-cm';
import type { Collider } from './collider';
import type { ColliderGeometry, ColliderMeshGeometry, ColliderTerrainGeometry } from './geometry';

/** A collision shape in body-relative units, already scaled. @public */
export type ColliderShapeDesc =
  | { type: 'box'; halfExtents: Vector3 }
  | { type: 'sphere'; radius: number }
  | { type: 'capsule'; halfHeight: number; radius: number }
  | { type: 'cylinder'; halfHeight: number; radius: number }
  /** Triangles, vertices already scaled, xyz per vertex. */
  | { type: 'trimesh'; vertices: Float32Array; indices: Uint32Array }
  /** The convex hull of points, already scaled. */
  | { type: 'convex'; points: Float32Array }
  /**
   * A height grid centred on the collider, `rows` samples along Z and `cols`
   * along X; `heights[x * rows + z]`. `scale.x` and `scale.z` are the full
   * extents, `scale.y` multiplies the heights.
   */
  | { type: 'heightfield'; rows: number; cols: number; heights: Float32Array; scale: Vector3 };

/** The error of a `convex` collider with too few points, for the user. @public */
export const COLLIDER_CONVEX_HULL_ERROR =
  'Could not build a convex hull: it needs at least four points that are not all in one plane';

/** A collider's shape as the simulation builds it, and where it sits in the world. @public */
export interface ColliderShapeBuild {
  shape: ColliderShapeDesc;
  position: Vector3;
  rotation: Quaternion;
}

const tmpScale = new Vector3();

/**
 * A collider's world pose - its node's, moved by its offset in node space -
 * and the node's world scale, which its shape is built at. Not where a terrain
 * collider sits: its height field places itself.
 *
 * @public
 */
export function getColliderWorldPose(
  component: Collider,
  position: Vector3,
  rotation: Quaternion,
  scale: Vector3
) {
  const m = component.node!.worldMatrix;
  m.decompose(scale, rotation, position);
  m.transformPointAffine(component.offset, position);
}

/**
 * Builds the shape of a collider from its settings, its node's world transform
 * and, for mesh, convex and terrain colliders, its geometry
 * ({@link fetchColliderGeometry}). The simulation, the outline drawn by tools and
 * nav meshes all use this, so they agree.
 *
 * @returns The shape and its world pose, or an error message for the user.
 *
 * @public
 */
export function buildColliderShape(
  component: Collider,
  geometry: ColliderGeometry | null
): ColliderShapeBuild | { error: string } {
  const host = component.node!;
  const position = new Vector3();
  const rotation = new Quaternion();
  getColliderWorldPose(component, position, rotation, tmpScale);
  if (geometry?.kind === 'terrain') {
    return buildTerrainShape(host as ClipmapTerrain, geometry, component.terrainResolution);
  }
  if (geometry) {
    // Signed: a mirrored mesh stays mirrored.
    const shape = meshShape(component, geometry, tmpScale);
    if (shape.type === 'trimesh' && shape.indices.length < 3) {
      return { error: 'A mesh collider needs triangles' };
    }
    if (shape.type === 'convex' && !spansVolume(shape.points)) {
      return { error: COLLIDER_CONVEX_HULL_ERROR };
    }
    return { shape, position, rotation };
  }
  const scale = new Vector3(Math.abs(tmpScale.x), Math.abs(tmpScale.y), Math.abs(tmpScale.z));
  return { shape: basicShape(component, scale), position, rotation };
}

function basicShape(component: Collider, scale: Vector3): ColliderShapeDesc {
  const radial = Math.max(scale.x, scale.z);
  switch (component.shape) {
    case 'sphere':
      return { type: 'sphere', radius: component.radius * Math.max(scale.x, scale.y, scale.z) };
    case 'capsule': {
      const radius = component.radius * radial;
      return {
        type: 'capsule',
        radius,
        halfHeight: Math.max(0, (component.height * scale.y) / 2 - radius)
      };
    }
    case 'cylinder':
      return {
        type: 'cylinder',
        radius: component.radius * radial,
        halfHeight: (component.height * scale.y) / 2
      };
    default:
      return {
        type: 'box',
        halfExtents: new Vector3(
          (component.size.x * scale.x) / 2,
          (component.size.y * scale.y) / 2,
          (component.size.z * scale.z) / 2
        )
      };
  }
}

/** Triangles or hull points, scaled along each axis, around the collider's origin. */
function meshShape(component: Collider, geometry: ColliderMeshGeometry, scale: Vector3): ColliderShapeDesc {
  const src = geometry.positions;
  const points = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 3) {
    points[i] = src[i] * scale.x;
    points[i + 1] = src[i + 1] * scale.y;
    points[i + 2] = src[i + 2] * scale.z;
  }
  return component.shape === 'convex'
    ? { type: 'convex', points }
    : { type: 'trimesh', vertices: points, indices: geometry.indices };
}

/**
 * A height field matching how a terrain is drawn: it spans from the node's
 * position along +X and +Z, height samples sit at texel centres, and heights
 * are scaled by the node's Y scale on top of its world height. Rotation is
 * ignored, as by the terrain itself.
 *
 * @param resolution - Spacing of the samples in height map texels, as {@link Collider.terrainResolution}.
 * @returns The shape and the world pose of its centre, or an error message for the user.
 *
 * @public
 */
export function buildTerrainShape(
  terrain: ClipmapTerrain,
  geometry: ColliderTerrainGeometry,
  resolution = 1
): ColliderShapeBuild | { error: string } {
  const { width, height } = geometry;
  const cols = Math.floor((width - 1) / resolution) + 1;
  const rows = Math.floor((height - 1) / resolution) + 1;
  if (cols < 2 || rows < 2) {
    return { error: 'The terrain height map is too small for a collider' };
  }
  const heights = new Float32Array(rows * cols);
  for (let x = 0; x < cols; x++) {
    for (let z = 0; z < rows; z++) {
      heights[x * rows + z] = geometry.heights[z * resolution * width + x * resolution];
    }
  }
  // The same placement as ClipmapTerrain.updateRegion.
  const scale = terrain.scale;
  const cellX = (Math.abs(scale.x) * terrain.sizeX) / width;
  const cellZ = (Math.abs(scale.z) * terrain.sizeZ) / height;
  const px = terrain.position.x + (terrain.parent?.worldMatrix.m03 ?? 0);
  const pz = terrain.position.z + (terrain.parent?.worldMatrix.m23 ?? 0);
  const spanX = (cols - 1) * resolution * cellX;
  const spanZ = (rows - 1) * resolution * cellZ;
  return {
    shape: { type: 'heightfield', rows, cols, heights, scale: new Vector3(spanX, scale.y, spanZ) },
    position: new Vector3(
      px + cellX * 0.5 + spanX / 2,
      terrain.worldMatrix.m13,
      pz + cellZ * 0.5 + spanZ / 2
    ),
    rotation: Quaternion.identity()
  };
}

/**
 * Whether points span a volume, so their convex hull is a solid: at least four
 * of them, not all on one line or in one plane. Rapier builds a flat hull from
 * points in a plane rather than refusing them.
 */
function spansVolume(points: Float32Array) {
  const n = points.length / 3;
  if (n < 4) {
    return false;
  }
  let extent = 0;
  for (let i = 0; i < points.length; i++) {
    extent = Math.max(extent, Math.abs(points[i]));
  }
  const eps = Math.max(extent, 1e-12) * 1e-6;
  const p = (i: number, c: number) => points[i * 3 + c];
  // The farthest point from the first, then from that line, then from that plane.
  let b = 0;
  let best = 0;
  for (let i = 1; i < n; i++) {
    const d = Math.hypot(p(i, 0) - p(0, 0), p(i, 1) - p(0, 1), p(i, 2) - p(0, 2));
    if (d > best) {
      best = d;
      b = i;
    }
  }
  if (best <= eps) {
    return false;
  }
  const ux = p(b, 0) - p(0, 0);
  const uy = p(b, 1) - p(0, 1);
  const uz = p(b, 2) - p(0, 2);
  let nx = 0;
  let ny = 0;
  let nz = 0;
  best = 0;
  for (let i = 1; i < n; i++) {
    const vx = p(i, 0) - p(0, 0);
    const vy = p(i, 1) - p(0, 1);
    const vz = p(i, 2) - p(0, 2);
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    const d = Math.hypot(cx, cy, cz);
    if (d > best) {
      best = d;
      nx = cx;
      ny = cy;
      nz = cz;
    }
  }
  if (best <= eps * Math.hypot(ux, uy, uz)) {
    return false;
  }
  const len = Math.hypot(nx, ny, nz);
  for (let i = 1; i < n; i++) {
    const d = Math.abs((p(i, 0) - p(0, 0)) * nx + (p(i, 1) - p(0, 1)) * ny + (p(i, 2) - p(0, 2)) * nz) / len;
    if (d > eps) {
      return true;
    }
  }
  return false;
}
