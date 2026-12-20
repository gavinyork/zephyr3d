import type { Immutable, Matrix4x4, Nullable } from '@zephyr3d/base';
import { Vector4 } from '@zephyr3d/base';
import type {
  AbstractDevice,
  BindGroup,
  FrameBuffer,
  GPUProgram,
  RenderStateSet,
  Texture2D,
  TextureFormat
} from '@zephyr3d/device';
import type { Primitive } from './primitive';
import { readPrimitiveTriangles } from './primitive_readback';

/** Texels along the longer side of the footprint mask. */
const MASK_RESOLUTION = 512;
/** Fewest texels along the shorter side of the footprint mask. */
const MASK_MIN_RESOLUTION = 16;
/**
 * Texels of empty border kept around the outline in the mask, so the filtered
 * edge of the outline never meets the clamped edge of the texture.
 */
const MASK_BORDER_TEXELS = 2;
/** Triangles per cell the containment grid aims for. */
const TRIANGLES_PER_CELL = 4;
/** Most cells along a side of the containment grid. */
const MAX_GRID_CELLS = 256;
/**
 * Tolerance of the inside test relative to the squared extent of the outline,
 * so a point on an edge two triangles share is inside one of them.
 */
const EDGE_EPSILON = 1e-9;

/** The mask program, shared by every footprint. @internal */
let maskProgram: Nullable<GPUProgram> = null;
/** @internal */
let maskStates: Nullable<RenderStateSet> = null;

/** @internal */
function getMaskProgram(device: AbstractDevice) {
  if (!maskProgram) {
    maskProgram = device.buildRenderProgram({
      vertex(pb) {
        this.$inputs.position = pb.vec3().attrib('position');
        this.fpWorld = pb.mat4().uniform(0);
        /** World XZ rectangle the mask covers: (minX, minZ, maxX, maxZ) */
        this.fpRect = pb.vec4().uniform(0);
        /** -1 where rendering into a texture flips clip space y (WebGPU), else 1 */
        this.fpFlip = pb.float().uniform(0);
        pb.main(function () {
          // Flattened onto the mesh's local y = 0, as the water draws it
          this.$l.worldXZ = pb.mul(
            this.fpWorld,
            pb.vec4(this.$inputs.position.x, 0, this.$inputs.position.z, 1)
          ).xz;
          this.$l.ndc = pb.sub(
            pb.mul(pb.div(pb.sub(this.worldXZ, this.fpRect.xy), pb.sub(this.fpRect.zw, this.fpRect.xy)), 2),
            pb.vec2(1)
          );
          this.$builtins.position = pb.vec4(this.ndc.x, pb.mul(this.ndc.y, this.fpFlip), 0, 1);
        });
      },
      fragment(pb) {
        this.$outputs.outColor = pb.vec4();
        pb.main(function () {
          this.$outputs.outColor = pb.vec4(1);
        });
      }
    })!;
    maskProgram.name = '@Water_FootprintMask';
  }
  if (!maskStates) {
    maskStates = device.createRenderStateSet();
    maskStates.useRasterizerState().setCullMode('none');
    maskStates.useDepthState().enableTest(false).enableWrite(false);
  }
  return maskProgram;
}

/** @internal */
function getMaskFormat(device: AbstractDevice): TextureFormat {
  const info = device.getDeviceCaps().textureCaps.getTextureFormatInfo('r8unorm');
  return info.renderable && info.filterable ? 'r8unorm' : 'rgba8unorm';
}

/**
 * Triangle of the mesh a point of its local XZ plane falls in, with the point's
 * barycentric weights on the triangle's three corners.
 * @internal
 */
export interface WaterFootprintHit {
  triangle: number;
  w0: number;
  w1: number;
  w2: number;
}

/**
 * The outline of a water surface mesh: its triangles flattened onto the mesh's
 * local XZ plane, for telling on the CPU whether a point is over the water,
 * and a mask of the outline in world XZ, for the caustics to tell it on the
 * GPU. The local heights of the corners are kept too, for a mesh whose own
 * heights are the still-water surface (see {@link Water.restSurface}).
 *
 * The triangles are read back from the GPU, so the CPU side is ready a few
 * frames after the footprint is made; until then {@link containsLocal} and
 * {@link containsWorldXZ} answer null. The mask needs no readback. A mesh built
 * on the CPU can hand its triangles over instead, and is ready at once.
 *
 * @internal
 */
export class WaterFootprint {
  private readonly _primitive: Primitive;
  /** Local (x, z) of the three corners of each triangle, six floats per triangle. */
  private _triangles: Nullable<Float32Array>;
  /** Local y of the three corners of each triangle, three floats per triangle. */
  private _heights: Nullable<Float32Array>;
  /** Local XZ bounds of the triangles: (minX, minZ, maxX, maxZ). */
  private readonly _bounds: Vector4;
  /** Cells of the containment grid along x and z. */
  private _cellsX: number;
  private _cellsZ: number;
  /** Start of each cell's run in {@link _cellTriangles}, one more entry than cells. */
  private _cellStart: Nullable<Uint32Array>;
  /** Triangle indices grouped by cell. */
  private _cellTriangles: Nullable<Uint32Array>;
  private _localArea: number;
  private _epsilon: number;
  private _disposed: boolean;
  /** Scratch for {@link heightLocal}. */
  private readonly _hit: WaterFootprintHit = { triangle: 0, w0: 0, w1: 0, w2: 0 };
  /** Scratch for {@link raycastLocal}. */
  private readonly _corners = new Float32Array(9);
  private _mask: Nullable<Texture2D>;
  private _maskFramebuffer: Nullable<FrameBuffer>;
  private _maskBindGroup: Nullable<BindGroup>;
  /** World XZ rectangle the mask covers: (minX, minZ, maxX, maxZ). */
  private readonly _maskRect: Vector4;
  /** World matrix the mask was drawn with, the entries the flattened mesh depends on. */
  private readonly _maskTransform: Float64Array;
  /**
   * @param primitive - The surface mesh, a triangle list.
   * @param triangles - The mesh's local positions (three floats per vertex) and
   *   triangle indices, when the caller has them on the CPU; read back from the
   *   GPU otherwise.
   */
  constructor(
    primitive: Primitive,
    triangles?: { positions: ArrayLike<number>; indices: ArrayLike<number> }
  ) {
    this._primitive = primitive;
    this._triangles = null;
    this._heights = null;
    this._bounds = new Vector4();
    this._cellsX = 0;
    this._cellsZ = 0;
    this._cellStart = null;
    this._cellTriangles = null;
    this._localArea = 0;
    this._epsilon = 0;
    this._disposed = false;
    this._mask = null;
    this._maskFramebuffer = null;
    this._maskBindGroup = null;
    this._maskRect = new Vector4();
    this._maskTransform = new Float64Array(6).fill(NaN);
    if (triangles) {
      this._build(triangles.positions, triangles.indices);
    } else {
      this._readOutline();
    }
  }
  /** Whether the triangles have been read back, so containment and area are known. */
  get ready() {
    return !!this._triangles;
  }
  /** Area of the outline in the mesh's local XZ units; 0 until {@link ready}. */
  get localArea() {
    return this._localArea;
  }
  /** Triangles of the mesh. */
  get triangleCount() {
    return Math.floor(this._primitive.indexCount / 3);
  }
  /**
   * Area of the outline in world XZ under a world matrix, or 0 until
   * {@link ready}: the local area scaled by how the matrix stretches the
   * flattened mesh.
   */
  worldArea(worldMatrix: Immutable<Matrix4x4>) {
    return this._localArea * Math.abs(worldMatrix.m00 * worldMatrix.m22 - worldMatrix.m02 * worldMatrix.m20);
  }
  /**
   * Whether a point of the mesh's local XZ plane is inside the outline, or
   * null until {@link ready}.
   */
  containsLocal(x: number, z: number): Nullable<boolean> {
    if (!this._triangles) {
      return null;
    }
    return this.locateLocal(x, z, null);
  }
  /**
   * Finds the triangle a point of the mesh's local XZ plane falls in.
   * @param out - Receives the triangle and the point's barycentric weights on
   *   its corners; may be null to only test.
   * @returns Whether the point is inside the outline; false until {@link ready}.
   */
  locateLocal(x: number, z: number, out: Nullable<WaterFootprintHit>): boolean {
    const triangles = this._triangles;
    if (!triangles) {
      return false;
    }
    const b = this._bounds;
    if (x < b.x || x > b.z || z < b.y || z > b.w) {
      return false;
    }
    const cx = Math.min(this._cellsX - 1, Math.floor(((x - b.x) / (b.z - b.x || 1)) * this._cellsX));
    const cz = Math.min(this._cellsZ - 1, Math.floor(((z - b.y) / (b.w - b.y || 1)) * this._cellsZ));
    const cell = cz * this._cellsX + cx;
    const start = this._cellStart!;
    const list = this._cellTriangles!;
    const eps = this._epsilon;
    for (let i = start[cell]; i < start[cell + 1]; i++) {
      const t = list[i] * 6;
      const x0 = triangles[t];
      const z0 = triangles[t + 1];
      const x1 = triangles[t + 2];
      const z1 = triangles[t + 3];
      const x2 = triangles[t + 4];
      const z2 = triangles[t + 5];
      const e0 = (x1 - x0) * (z - z0) - (z1 - z0) * (x - x0);
      const e1 = (x2 - x1) * (z - z1) - (z2 - z1) * (x - x1);
      const e2 = (x0 - x2) * (z - z2) - (z0 - z2) * (x - x2);
      // Either winding
      if ((e0 >= -eps && e1 >= -eps && e2 >= -eps) || (e0 <= eps && e1 <= eps && e2 <= eps)) {
        if (out) {
          // e0, e1, e2 are twice the areas facing corners 2, 0 and 1
          const sum = e0 + e1 + e2;
          out.triangle = list[i];
          if (Math.abs(sum) > 0) {
            out.w0 = e1 / sum;
            out.w1 = e2 / sum;
            out.w2 = e0 / sum;
          } else {
            out.w0 = out.w1 = out.w2 = 1 / 3;
          }
        }
        return true;
      }
    }
    return false;
  }
  /**
   * Local height of the mesh over a point of its local XZ plane, interpolated
   * across the triangle the point falls in; null outside the outline or until
   * {@link ready}.
   */
  heightLocal(x: number, z: number): Nullable<number> {
    const hit = this._hit;
    if (!this._heights || !this.locateLocal(x, z, hit)) {
      return null;
    }
    const h = this._heights;
    const o = hit.triangle * 3;
    return h[o] * hit.w0 + h[o + 1] * hit.w1 + h[o + 2] * hit.w2;
  }
  /**
   * Local positions of a triangle's three corners.
   * @param out - Nine floats: x, y, z of each corner.
   */
  getTriangle(triangle: number, out: Float32Array | number[]) {
    const t = this._triangles!;
    const h = this._heights!;
    for (let k = 0; k < 3; k++) {
      out[k * 3] = t[triangle * 6 + k * 2];
      out[k * 3 + 1] = h[triangle * 3 + k];
      out[k * 3 + 2] = t[triangle * 6 + k * 2 + 1];
    }
  }
  /**
   * Distance along a ray in the mesh's local space to the nearest triangle it
   * crosses, either side; null where it misses, or until {@link ready}.
   * Visits the containment grid's cells along the ray's XZ track.
   */
  raycastLocal(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): Nullable<number> {
    const triangles = this._triangles;
    const heights = this._heights;
    if (!triangles || !heights) {
      return null;
    }
    const b = this._bounds;
    // The stretch of the ray over the XZ bounds
    let t0 = 0;
    let t1 = Infinity;
    const slab = (o: number, d: number, lo: number, hi: number) => {
      if (Math.abs(d) < 1e-12) {
        return o >= lo && o <= hi;
      }
      let a = (lo - o) / d;
      let c = (hi - o) / d;
      if (a > c) {
        [a, c] = [c, a];
      }
      t0 = Math.max(t0, a);
      t1 = Math.min(t1, c);
      return t0 <= t1;
    };
    if (!slab(ox, dx, b.x, b.z) || !slab(oz, dz, b.y, b.w)) {
      return null;
    }
    const sizeX = b.z - b.x || 1;
    const sizeZ = b.w - b.y || 1;
    const cellX = sizeX / this._cellsX;
    const cellZ = sizeZ / this._cellsZ;
    const start = this._cellStart!;
    const list = this._cellTriangles!;
    const corner = this._corners;
    // Walks the cells the track crosses, in order along the ray (Amanatides and Woo)
    const px = ox + dx * t0;
    const pz = oz + dz * t0;
    let cx = Math.max(0, Math.min(this._cellsX - 1, Math.floor((px - b.x) / cellX)));
    let cz = Math.max(0, Math.min(this._cellsZ - 1, Math.floor((pz - b.y) / cellZ)));
    const stepX = dx > 0 ? 1 : -1;
    const stepZ = dz > 0 ? 1 : -1;
    const deltaX = Math.abs(dx) > 1e-12 ? cellX / Math.abs(dx) : Infinity;
    const deltaZ = Math.abs(dz) > 1e-12 ? cellZ / Math.abs(dz) : Infinity;
    let nextX = Math.abs(dx) > 1e-12 ? (b.x + (cx + (dx > 0 ? 1 : 0)) * cellX - ox) / dx : Infinity;
    let nextZ = Math.abs(dz) > 1e-12 ? (b.y + (cz + (dz > 0 ? 1 : 0)) * cellZ - oz) / dz : Infinity;
    let best: Nullable<number> = null;
    for (;;) {
      const cell = cz * this._cellsX + cx;
      for (let i = start[cell]; i < start[cell + 1]; i++) {
        this.getTriangle(list[i], corner);
        const d = intersectTriangle(ox, oy, oz, dx, dy, dz, corner);
        if (d !== null && d >= 0 && (best === null || d < best)) {
          best = d;
        }
      }
      const leave = Math.min(nextX, nextZ);
      // A hit before the track leaves this cell is nearer than any in a later one
      if ((best !== null && best <= leave) || leave > t1) {
        break;
      }
      if (nextX < nextZ) {
        cx += stepX;
        nextX += deltaX;
      } else {
        cz += stepZ;
        nextZ += deltaZ;
      }
      if (cx < 0 || cx >= this._cellsX || cz < 0 || cz >= this._cellsZ) {
        break;
      }
    }
    return best;
  }
  /**
   * Whether a world XZ position is over the outline under a world matrix, or
   * null until {@link ready}. The position is taken back onto the mesh's local
   * y = 0 plane along world Y, which is how the water draws it.
   */
  containsWorldXZ(x: number, z: number, worldMatrix: Immutable<Matrix4x4>): Nullable<boolean> {
    if (!this._triangles) {
      return null;
    }
    const a = worldMatrix.m00;
    const b = worldMatrix.m02;
    const c = worldMatrix.m20;
    const d = worldMatrix.m22;
    const det = a * d - b * c;
    if (Math.abs(det) < 1e-12) {
      return false;
    }
    const dx = x - worldMatrix.m03;
    const dz = z - worldMatrix.m23;
    return this.containsLocal((d * dx - b * dz) / det, (a * dz - c * dx) / det);
  }
  /**
   * Whether the outline may reach into a world XZ rectangle under a world
   * matrix, or null until {@link ready}. Errs towards true: the rectangle is
   * taken back onto the mesh's local y = 0 plane along world Y, as
   * {@link containsWorldXZ} does, and bounded there, and a triangle whose
   * bounds meet those counts.
   */
  overlapsWorldRect(
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    worldMatrix: Immutable<Matrix4x4>
  ): Nullable<boolean> {
    const triangles = this._triangles;
    if (!triangles) {
      return null;
    }
    const a = worldMatrix.m00;
    const b = worldMatrix.m02;
    const c = worldMatrix.m20;
    const d = worldMatrix.m22;
    const det = a * d - b * c;
    if (Math.abs(det) < 1e-12) {
      return false;
    }
    let lMinX = Infinity;
    let lMinZ = Infinity;
    let lMaxX = -Infinity;
    let lMaxZ = -Infinity;
    for (let i = 0; i < 4; i++) {
      const dx = (i & 1 ? maxX : minX) - worldMatrix.m03;
      const dz = (i & 2 ? maxZ : minZ) - worldMatrix.m23;
      const lx = (d * dx - b * dz) / det;
      const lz = (a * dz - c * dx) / det;
      lMinX = Math.min(lMinX, lx);
      lMaxX = Math.max(lMaxX, lx);
      lMinZ = Math.min(lMinZ, lz);
      lMaxZ = Math.max(lMaxZ, lz);
    }
    const bounds = this._bounds;
    if (lMaxX < bounds.x || lMinX > bounds.z || lMaxZ < bounds.y || lMinZ > bounds.w) {
      return false;
    }
    const sizeX = bounds.z - bounds.x || 1;
    const sizeZ = bounds.w - bounds.y || 1;
    const cellX = (v: number) =>
      Math.max(0, Math.min(this._cellsX - 1, Math.floor(((v - bounds.x) / sizeX) * this._cellsX)));
    const cellZ = (v: number) =>
      Math.max(0, Math.min(this._cellsZ - 1, Math.floor(((v - bounds.y) / sizeZ) * this._cellsZ)));
    const x0 = cellX(lMinX);
    const x1 = cellX(lMaxX);
    const z0 = cellZ(lMinZ);
    const z1 = cellZ(lMaxZ);
    const start = this._cellStart!;
    const list = this._cellTriangles!;
    for (let cz = z0; cz <= z1; cz++) {
      for (let cx = x0; cx <= x1; cx++) {
        const cell = cz * this._cellsX + cx;
        for (let i = start[cell]; i < start[cell + 1]; i++) {
          const t = list[i] * 6;
          if (
            Math.max(triangles[t], triangles[t + 2], triangles[t + 4]) >= lMinX &&
            Math.min(triangles[t], triangles[t + 2], triangles[t + 4]) <= lMaxX &&
            Math.max(triangles[t + 1], triangles[t + 3], triangles[t + 5]) >= lMinZ &&
            Math.min(triangles[t + 1], triangles[t + 3], triangles[t + 5]) <= lMaxZ
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }
  /**
   * The outline drawn into a texture over a world XZ rectangle around it: 1
   * inside, 0 outside, for a linear sampler to be compared with 0.5. Redrawn
   * when the world matrix has changed since the last call.
   *
   * Call it outside any render pass of the caller's: it draws on its own
   * framebuffer and restores the device states afterwards.
   *
   * @param device - Rendering device.
   * @param worldMatrix - World matrix of the water.
   * @param region - World XZ bounds of the outline, (minX, minZ, maxX, maxZ).
   * @returns The mask and the world XZ rectangle it covers.
   */
  updateMask(
    device: AbstractDevice,
    worldMatrix: Immutable<Matrix4x4>,
    region: Immutable<Vector4>
  ): Nullable<{ texture: Texture2D; rect: Immutable<Vector4> }> {
    const sizeX = region.z - region.x;
    const sizeZ = region.w - region.y;
    if (this._disposed || !(sizeX > 0) || !(sizeZ > 0)) {
      return null;
    }
    const transform = [
      worldMatrix.m00,
      worldMatrix.m02,
      worldMatrix.m03,
      worldMatrix.m20,
      worldMatrix.m22,
      worldMatrix.m23
    ];
    if (this._mask && transform.every((v, i) => v === this._maskTransform[i])) {
      return { texture: this._mask, rect: this._maskRect };
    }
    this._maskTransform.set(transform);
    const longer = Math.max(sizeX, sizeZ);
    const width = Math.max(MASK_MIN_RESOLUTION, Math.round((MASK_RESOLUTION * sizeX) / longer));
    const height = Math.max(MASK_MIN_RESOLUTION, Math.round((MASK_RESOLUTION * sizeZ) / longer));
    // Widened so the border texels lie outside the outline
    const borderX = (sizeX * MASK_BORDER_TEXELS) / (width - 2 * MASK_BORDER_TEXELS);
    const borderZ = (sizeZ * MASK_BORDER_TEXELS) / (height - 2 * MASK_BORDER_TEXELS);
    this._maskRect.setXYZW(region.x - borderX, region.y - borderZ, region.z + borderX, region.w + borderZ);
    if (!this._mask || this._mask.width !== width || this._mask.height !== height) {
      this._disposeMask();
      this._mask = device.createTexture2D(getMaskFormat(device), width, height, { mipmapping: false });
      if (!this._mask) {
        return null;
      }
      this._mask.name = '@Water_FootprintMask';
      this._maskFramebuffer = device.createFrameBuffer([this._mask], null);
    }
    const program = getMaskProgram(device);
    if (!this._maskBindGroup) {
      this._maskBindGroup = device.createBindGroup(program.bindGroupLayouts[0])!;
    }
    this._maskBindGroup.setValue('fpWorld', worldMatrix);
    this._maskBindGroup.setValue('fpRect', this._maskRect);
    // The engine's convention for drawing into a texture (RenderPass.isAutoFlip)
    this._maskBindGroup.setValue('fpFlip', device.type === 'webgpu' ? -1 : 1);
    device.pushDeviceStates();
    try {
      device.setFramebuffer(this._maskFramebuffer);
      device.setViewport(null);
      device.setScissor(null);
      device.clearFrameBuffer(Vector4.zero(), null, null);
      device.setProgram(program);
      device.setBindGroup(0, this._maskBindGroup);
      device.setRenderStates(maskStates);
      this._primitive.draw();
    } finally {
      device.popDeviceStates();
    }
    return { texture: this._mask, rect: this._maskRect };
  }
  dispose() {
    this._disposed = true;
    this._disposeMask();
    this._maskBindGroup?.dispose();
    this._maskBindGroup = null;
    this._triangles = null;
    this._heights = null;
    this._cellStart = null;
    this._cellTriangles = null;
  }
  get disposed() {
    return this._disposed;
  }
  /** @internal */
  private _disposeMask() {
    this._maskFramebuffer?.dispose();
    this._maskFramebuffer = null;
    this._mask?.dispose();
    this._mask = null;
  }
  /** Reads the triangles back and builds the containment grid over them. @internal */
  private async _readOutline() {
    let positions: Float32Array;
    let indices: Uint32Array;
    try {
      ({ positions, indices } = await readPrimitiveTriangles(this._primitive));
    } catch (err) {
      console.warn(`Water surface mesh outline unavailable: ${err}`);
      return;
    }
    if (this._disposed) {
      return;
    }
    this._build(positions, indices);
  }
  /** Builds the containment grid over the mesh's triangles. @internal */
  private _build(positions: ArrayLike<number>, indices: ArrayLike<number>) {
    const count = Math.floor(indices.length / 3);
    if (count === 0) {
      return;
    }
    const triangles = new Float32Array(count * 6);
    const heights = new Float32Array(count * 3);
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    let area = 0;
    for (let t = 0; t < count; t++) {
      for (let k = 0; k < 3; k++) {
        const v = indices[t * 3 + k] * 3;
        const x = positions[v];
        const z = positions[v + 2];
        triangles[t * 6 + k * 2] = x;
        triangles[t * 6 + k * 2 + 1] = z;
        heights[t * 3 + k] = positions[v + 1];
        minX = Math.min(minX, x);
        minZ = Math.min(minZ, z);
        maxX = Math.max(maxX, x);
        maxZ = Math.max(maxZ, z);
      }
      const o = t * 6;
      area +=
        Math.abs(
          (triangles[o + 2] - triangles[o]) * (triangles[o + 5] - triangles[o + 1]) -
            (triangles[o + 3] - triangles[o + 1]) * (triangles[o + 4] - triangles[o])
        ) * 0.5;
    }
    const sizeX = Math.max(maxX - minX, 1e-6);
    const sizeZ = Math.max(maxZ - minZ, 1e-6);
    // Cells roughly square, about TRIANGLES_PER_CELL triangles each
    const cells = count / TRIANGLES_PER_CELL;
    const cellsX = Math.max(1, Math.min(MAX_GRID_CELLS, Math.ceil(Math.sqrt((cells * sizeX) / sizeZ))));
    const cellsZ = Math.max(1, Math.min(MAX_GRID_CELLS, Math.ceil(Math.sqrt((cells * sizeZ) / sizeX))));
    const cellRange = (t: number) => {
      const o = t * 6;
      const tMinX = Math.min(triangles[o], triangles[o + 2], triangles[o + 4]);
      const tMaxX = Math.max(triangles[o], triangles[o + 2], triangles[o + 4]);
      const tMinZ = Math.min(triangles[o + 1], triangles[o + 3], triangles[o + 5]);
      const tMaxZ = Math.max(triangles[o + 1], triangles[o + 3], triangles[o + 5]);
      return [
        Math.min(cellsX - 1, Math.floor(((tMinX - minX) / sizeX) * cellsX)),
        Math.min(cellsX - 1, Math.floor(((tMaxX - minX) / sizeX) * cellsX)),
        Math.min(cellsZ - 1, Math.floor(((tMinZ - minZ) / sizeZ) * cellsZ)),
        Math.min(cellsZ - 1, Math.floor(((tMaxZ - minZ) / sizeZ) * cellsZ))
      ];
    };
    const cellStart = new Uint32Array(cellsX * cellsZ + 1);
    for (let t = 0; t < count; t++) {
      const [x0, x1, z0, z1] = cellRange(t);
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          cellStart[z * cellsX + x + 1]++;
        }
      }
    }
    for (let i = 1; i < cellStart.length; i++) {
      cellStart[i] += cellStart[i - 1];
    }
    const fill = cellStart.slice(0, cellsX * cellsZ);
    const cellTriangles = new Uint32Array(cellStart[cellStart.length - 1]);
    for (let t = 0; t < count; t++) {
      const [x0, x1, z0, z1] = cellRange(t);
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          cellTriangles[fill[z * cellsX + x]++] = t;
        }
      }
    }
    this._bounds.setXYZW(minX, minZ, maxX, maxZ);
    this._cellsX = cellsX;
    this._cellsZ = cellsZ;
    this._cellStart = cellStart;
    this._cellTriangles = cellTriangles;
    this._localArea = area;
    this._epsilon = EDGE_EPSILON * (sizeX * sizeX + sizeZ * sizeZ);
    this._heights = heights;
    this._triangles = triangles;
  }
}

/**
 * Distance along a ray to a triangle it crosses, from either side (Moller and
 * Trumbore), or null where it misses.
 * @param c - The corners: x, y, z of each.
 * @internal
 */
function intersectTriangle(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  c: ArrayLike<number>
): Nullable<number> {
  const e1x = c[3] - c[0];
  const e1y = c[4] - c[1];
  const e1z = c[5] - c[2];
  const e2x = c[6] - c[0];
  const e2y = c[7] - c[1];
  const e2z = c[8] - c[2];
  const px = dy * e2z - dz * e2y;
  const py = dz * e2x - dx * e2z;
  const pz = dx * e2y - dy * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < 1e-12) {
    return null;
  }
  const inv = 1 / det;
  const tx = ox - c[0];
  const ty = oy - c[1];
  const tz = oz - c[2];
  const u = (tx * px + ty * py + tz * pz) * inv;
  if (u < 0 || u > 1) {
    return null;
  }
  const qx = ty * e1z - tz * e1y;
  const qy = tz * e1x - tx * e1z;
  const qz = tx * e1y - ty * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * inv;
  if (v < 0 || u + v > 1) {
    return null;
  }
  return (e2x * qx + e2y * qy + e2z * qz) * inv;
}
