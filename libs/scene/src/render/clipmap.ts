/**
 * copy from http://git.mikejsavage.co.uk/medfall/file/clipmap.cc.html#l197
 */

import type { Nullable } from '@zephyr3d/base';
import { AABB, BoxSide, ClipState, Disposable, Matrix4x4, Vector2, Vector3, Vector4 } from '@zephyr3d/base';
import type { Camera } from '../camera';
import { Primitive } from './primitive';
import {
  getVertexAttributeFormat,
  getVertexAttributeIndex,
  VERTEX_ATTRIB_POSITION,
  VERTEX_ATTRIB_TEXCOORD0,
  type VertexAttribFormat,
  type BufferCreationOptions
} from '@zephyr3d/device';

const tmpAABB = new AABB();
const tmpV3 = new Vector3();
const tmpRect = new Vector4();
// Scratch vectors for gather() and calcLevelAABB(), which run per camera every frame
const tmpSnappedPos = new Vector2();
const tmpTileSize = new Vector2();
const tmpBase = new Vector2();
const tmpOffset = new Vector2();
const tmpNextSnappedPos = new Vector2();
const tmpTileCentre = new Vector2();
const tmpNextBase = new Vector2();
const rotationValues = [0, Math.PI * 1.5, Math.PI * 0.5, Math.PI] as const;
/**
 * Frustum plane mask covering everything but the far plane, for a clipmap that
 * reaches past it. @internal
 */
/**
 * Instance data is rewritten for every camera every frame: dynamic buffers keep their upload
 * staging buffers for reuse instead of creating and destroying one per upload
 */
const INSTANCE_BUFFER_OPTIONS: BufferCreationOptions = { dynamic: true };
const ALL_PLANES_EXCEPT_FAR = 0b111111 & ~(1 << BoxSide.BACK);

/** @internal */
export type PrimitiveInstanceInfo = {
  primitive: Primitive;
  numInstances: number;
  instanceDatas: Float32Array<ArrayBuffer>;
  mipLevels: Float32Array<ArrayBuffer>;
  maxMiplevel: number;
};
/** @internal */
export interface ClipmapGatherContext {
  camera: Camera;
  gridScale: number;
  /**
   * World position of grid point (0, 0), defaults to the world origin. Lets a caller line the
   * vertices up with its data, e.g. terrain texel centres.
   */
  gridOriginX?: number;
  gridOriginZ?: number;
  minMaxWorldPos: Vector4;
  userData: unknown;
  frustumCulling: boolean;
  /**
   * How far from the camera the clipmap should reach, in world units. Defaults
   * to the camera far plane when omitted.
   *
   * Only the level count is derived from this, not the clip: a caller that
   * pushes the outermost ring past the far plane in its own vertex shader needs
   * the levels to exist before it can do so, and the far plane would otherwise
   * cap them well short of the horizon.
   */
  viewDistance?: number;
  /**
   * Whether to emit the skirt ring around the outermost level. Off by default,
   * so the terrain clipmap is unaffected.
   */
  skirt?: boolean;
  calcAABB(
    userData: unknown,
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
    outAABB: AABB,
    level: number
  ): void;
  /**
   * Whether something opaque hides the whole of a box from the camera, such as a terrain the
   * water lies under. Asked of every instance inside the frustum, with the box calcAABB gave it;
   * the hidden ones are dropped as well. Only consulted with frustumCulling on.
   */
  occluded?(userData: unknown, aabb: AABB, level: number): boolean;
}

/** @internal */
export interface ClipmapDrawContext extends ClipmapGatherContext {
  drawPrimitive(
    prim: Primitive,
    rotation: number,
    offset: Vector2,
    scale: number,
    gridScale: number,
    level: number
  ): void;
}

/** @internal */
export class Clipmap extends Disposable {
  private readonly _instanceDataPool: Float32Array<ArrayBuffer>[];
  private _instanceDataPoolSize: number;
  private readonly _mipLevelDataPool: Float32Array<ArrayBuffer>[];
  private _mipLevelDataPoolSize: number;
  private readonly _nonInstanceDataPool: Float32Array<ArrayBuffer>[];
  private _nonInstanceDataPoolSize: number;
  private readonly _nonInstanceMipLevelDataPool: Float32Array<ArrayBuffer>[];
  private _nonInstanceMipLevelDataPoolSize: number;
  private readonly _extraInstanceBuffers: VertexAttribFormat[];
  private _tileResolution: number;
  private readonly _maxMipLevels: number;

  private _tileMesh!: Primitive;
  private _tileMeshLines!: Primitive;
  private _tileMeshBBox!: AABB;

  private _fillerMesh!: Primitive;
  private _fillerMeshLines!: Primitive;
  private _fillerMeshAABB!: AABB;

  private _trimMesh!: Primitive;
  private _trimMeshLines!: Primitive;
  private _trimMeshAABB!: AABB;

  private _crossMesh!: Primitive;
  private _crossMeshLines!: Primitive;
  private _crossMeshAABB!: AABB;

  private _seamMesh!: Primitive;
  private _seamMeshLines!: Primitive;
  private _seamMeshAABB!: AABB;

  private _skirtMesh!: Primitive;
  private _skirtMeshLines!: Primitive;

  private _wireframe: boolean;
  private readonly _levelAABBs: AABB[];
  /** Grid origin of the gather/cull call in progress, see ClipmapGatherContext.gridOriginX */
  private _originX: number;
  private _originZ: number;
  private readonly _cullScratch: Map<
    Primitive,
    { instanceDatas: Float32Array<ArrayBuffer>; mipLevels: Float32Array<ArrayBuffer> }
  >;
  /** The instances partitionInstances() moves, and their levels */
  private _partitionScratch: Float32Array<ArrayBuffer>;
  private _partitionLevelScratch: Float32Array<ArrayBuffer>;

  constructor(resolution: number, extraInstanceBuffers: VertexAttribFormat[], maxMipLevels = 64) {
    super();
    if (
      extraInstanceBuffers &&
      extraInstanceBuffers.findIndex(
        (val) =>
          getVertexAttributeIndex(val) === VERTEX_ATTRIB_POSITION ||
          getVertexAttributeIndex(val) === VERTEX_ATTRIB_TEXCOORD0 ||
          getVertexAttributeFormat(val) !== 'f32'
      ) >= 0
    ) {
      throw new Error(
        'Extra instance buffers must be f32 format and cannot have vertex attribute of POSITOIN and TEXCOORD0'
      );
    }
    this._extraInstanceBuffers = extraInstanceBuffers?.slice() ?? [];
    this._tileResolution = resolution;
    this._maxMipLevels = Math.min(64, Math.max(1, maxMipLevels >>> 0));
    this._instanceDataPool = [];
    this._instanceDataPoolSize = 0;
    this._mipLevelDataPool = [];
    this._mipLevelDataPoolSize = 0;
    this._nonInstanceDataPool = [];
    this._nonInstanceDataPoolSize = 0;
    this._nonInstanceMipLevelDataPool = [];
    this._nonInstanceMipLevelDataPoolSize = 0;
    this._wireframe = false;
    this._levelAABBs = [];
    this._originX = 0;
    this._originZ = 0;
    this._cullScratch = new Map();
    this._partitionScratch = new Float32Array(0);
    this._partitionLevelScratch = new Float32Array(0);
    this.generateCrossMesh();
    this.generateFillerMesh();
    this.generateSeamMesh();
    this.generateTileMesh();
    this.generateTrimMesh();
    this.generateSkirtMesh();
  }
  get wireframe() {
    return this._wireframe;
  }
  set wireframe(val: boolean) {
    this._wireframe = !!val;
  }
  get tileResolution() {
    return this._tileResolution;
  }
  set tileResolution(val: number) {
    if (val !== this._tileResolution) {
      this._tileResolution = val;
      this._cullScratch.clear();
      this.generateCrossMesh();
      this.generateFillerMesh();
      this.generateSeamMesh();
      this.generateTileMesh();
      this.generateTrimMesh();
      this.generateSkirtMesh();
    }
  }
  private allocInstanceBuffer() {
    if (this._instanceDataPoolSize === 0) {
      const buffer = new Float32Array(this._maxMipLevels * 16 * 4);
      this._instanceDataPool.push(buffer);
      return buffer;
    } else {
      return this._instanceDataPool[--this._instanceDataPoolSize];
    }
  }
  private allocNonInstanceBuffer(x: number, y: number, z: number, w: number) {
    let buffer: Float32Array<ArrayBuffer>;
    if (this._nonInstanceDataPoolSize === 0) {
      buffer = new Float32Array(4);
      this._nonInstanceDataPool.push(buffer);
    } else {
      buffer = this._nonInstanceDataPool[--this._nonInstanceDataPoolSize];
    }
    buffer[0] = x;
    buffer[1] = y;
    buffer[2] = z;
    buffer[3] = w;
    return buffer;
  }
  private allocMipLevelBuffer() {
    if (this._mipLevelDataPoolSize === 0) {
      const buffer = new Float32Array(this._maxMipLevels * 16);
      this._mipLevelDataPool.push(buffer);
      return buffer;
    } else {
      return this._mipLevelDataPool[--this._mipLevelDataPoolSize];
    }
  }
  private allocNonInstanceMipLevelBuffer(val: number) {
    let buffer: Float32Array<ArrayBuffer>;
    if (this._nonInstanceMipLevelDataPoolSize === 0) {
      buffer = new Float32Array(1);
      this._nonInstanceMipLevelDataPool.push(buffer);
    } else {
      buffer = this._nonInstanceMipLevelDataPool[--this._nonInstanceMipLevelDataPoolSize];
    }
    buffer[0] = val;
    return buffer;
  }
  private patch2d(tileResolution: number, x: number, y: number) {
    return y * (tileResolution + 1) + x;
  }
  private calcAABB(vertices: Float32Array) {
    let maxX = -Number.MAX_VALUE;
    let maxY = -Number.MAX_VALUE;
    let minX = Number.MAX_VALUE;
    let minY = Number.MAX_VALUE;
    for (let i = 0; i < vertices.length / 3; i++) {
      const x = vertices[i * 3 + 0];
      const y = vertices[i * 3 + 1];
      if (x > maxX) {
        maxX = x;
      }
      if (x < minX) {
        minX = x;
      }
      if (y > maxY) {
        maxY = y;
      }
      if (y < minY) {
        minY = y;
      }
    }
    return new AABB(new Vector3(minX, minY, 0), new Vector3(maxX, maxY, 0));
  }
  generateTileMesh() {
    this._tileMesh?.dispose();
    this._tileMesh = new Primitive();
    const patchVertResolution = this._tileResolution + 1;
    const vertices = new Float32Array(patchVertResolution * patchVertResolution * 3);
    let n = 0;
    for (let y = 0; y < patchVertResolution; y++) {
      for (let x = 0; x < patchVertResolution; x++) {
        vertices[n++] = x;
        vertices[n++] = y;
        vertices[n++] = 0;
      }
    }
    n = 0;
    const indices = new Uint16Array(this._tileResolution * this._tileResolution * 6);
    for (let y = 0; y < this._tileResolution; y++) {
      for (let x = 0; x < this._tileResolution; x++) {
        indices[n++] = this.patch2d(this._tileResolution, x, y);
        indices[n++] = this.patch2d(this._tileResolution, x, y + 1);
        indices[n++] = this.patch2d(this._tileResolution, x + 1, y + 1);
        indices[n++] = this.patch2d(this._tileResolution, x, y);
        indices[n++] = this.patch2d(this._tileResolution, x + 1, y + 1);
        indices[n++] = this.patch2d(this._tileResolution, x + 1, y);
      }
    }
    this._tileMesh.createAndSetVertexBuffer('position_f32x3', vertices);
    this._tileMesh.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocInstanceBuffer(),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._instanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._tileMesh.createAndSetVertexBuffer(
        fmt,
        this.allocInstanceBuffer(),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._instanceDataPoolSize++;
    }
    this._tileMesh.createAndSetIndexBuffer(indices);
    this._tileMesh.indexStart = 0;
    this._tileMesh.indexCount = indices.length;
    this._tileMesh.primitiveType = 'triangle-list';
    this._tileMeshBBox = this.calcAABB(vertices);

    const indicesLines = new Uint16Array(indices.length * 2);
    for (let i = 0; i < indices.length / 3; i++) {
      indicesLines[i * 6 + 0] = indices[i * 3 + 0];
      indicesLines[i * 6 + 1] = indices[i * 3 + 1];
      indicesLines[i * 6 + 2] = indices[i * 3 + 1];
      indicesLines[i * 6 + 3] = indices[i * 3 + 2];
      indicesLines[i * 6 + 4] = indices[i * 3 + 2];
      indicesLines[i * 6 + 5] = indices[i * 3 + 0];
    }
    this._tileMeshLines?.dispose();
    this._tileMeshLines = new Primitive();
    this._tileMeshLines.setVertexBuffer(this._tileMesh.getVertexBuffer('position')!);
    this._tileMeshLines.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocInstanceBuffer(),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._instanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._tileMeshLines.createAndSetVertexBuffer(
        fmt,
        this.allocInstanceBuffer(),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._instanceDataPoolSize++;
    }
    this._tileMeshLines.createAndSetIndexBuffer(indicesLines);
    this._tileMeshLines.indexStart = 0;
    this._tileMeshLines.indexCount = indicesLines.length;
    this._tileMeshLines.primitiveType = 'line-list';
  }
  generateFillerMesh() {
    this._fillerMesh?.dispose();
    this._fillerMesh = new Primitive();
    const patchVertResolution = this._tileResolution + 1;
    const vertices = new Float32Array(patchVertResolution * 8 * 3);
    let n = 0;
    const offset = this._tileResolution;
    for (let i = 0; i < patchVertResolution; i++) {
      vertices[n++] = offset + i + 1;
      vertices[n++] = 0;
      vertices[n++] = 0;
      vertices[n++] = offset + i + 1;
      vertices[n++] = 1;
      vertices[n++] = 0;
    }
    for (let i = 0; i < patchVertResolution; i++) {
      vertices[n++] = 1;
      vertices[n++] = offset + i + 1;
      vertices[n++] = 0;
      vertices[n++] = 0;
      vertices[n++] = offset + i + 1;
      vertices[n++] = 0;
    }
    for (let i = 0; i < patchVertResolution; i++) {
      vertices[n++] = -offset - i;
      vertices[n++] = 1;
      vertices[n++] = 0;
      vertices[n++] = -offset - i;
      vertices[n++] = 0;
      vertices[n++] = 0;
    }
    for (let i = 0; i < patchVertResolution; i++) {
      vertices[n++] = 0;
      vertices[n++] = -offset - i;
      vertices[n++] = 0;
      vertices[n++] = 1;
      vertices[n++] = -offset - i;
      vertices[n++] = 0;
    }
    n = 0;
    const indices = new Uint16Array(this._tileResolution * 24);
    for (let i = 0; i < this._tileResolution * 4; i++) {
      const arm = (i / this._tileResolution) >> 0;
      const bl = (arm + i) * 2 + 0;
      const br = (arm + i) * 2 + 1;
      const tl = (arm + i) * 2 + 2;
      const tr = (arm + i) * 2 + 3;
      if (arm % 2 === 0) {
        indices[n++] = br;
        indices[n++] = tr;
        indices[n++] = bl;
        indices[n++] = bl;
        indices[n++] = tr;
        indices[n++] = tl;
      } else {
        indices[n++] = br;
        indices[n++] = tl;
        indices[n++] = bl;
        indices[n++] = br;
        indices[n++] = tr;
        indices[n++] = tl;
      }
    }
    this._fillerMesh.createAndSetVertexBuffer('position_f32x3', vertices);
    this._fillerMesh.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocInstanceBuffer(),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._instanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._fillerMesh.createAndSetVertexBuffer(
        fmt,
        this.allocInstanceBuffer(),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._instanceDataPoolSize++;
    }
    this._fillerMesh.createAndSetIndexBuffer(indices);
    this._fillerMesh.indexStart = 0;
    this._fillerMesh.indexCount = indices.length;
    this._fillerMesh.primitiveType = 'triangle-list';
    this._fillerMeshAABB = this.calcAABB(vertices);

    const indicesLines = new Uint16Array(indices.length * 2);
    for (let i = 0; i < indices.length / 3; i++) {
      indicesLines[i * 6 + 0] = indices[i * 3 + 0];
      indicesLines[i * 6 + 1] = indices[i * 3 + 1];
      indicesLines[i * 6 + 2] = indices[i * 3 + 1];
      indicesLines[i * 6 + 3] = indices[i * 3 + 2];
      indicesLines[i * 6 + 4] = indices[i * 3 + 2];
      indicesLines[i * 6 + 5] = indices[i * 3 + 0];
    }
    this._fillerMeshLines?.dispose();
    this._fillerMeshLines = new Primitive();
    this._fillerMeshLines.setVertexBuffer(this._fillerMesh.getVertexBuffer('position')!);
    this._fillerMeshLines.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocInstanceBuffer(),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._instanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._fillerMeshLines.createAndSetVertexBuffer(
        fmt,
        this.allocInstanceBuffer(),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._instanceDataPoolSize++;
    }
    this._fillerMeshLines.createAndSetIndexBuffer(indicesLines);
    this._fillerMeshLines.indexStart = 0;
    this._fillerMeshLines.indexCount = indicesLines.length;
    this._fillerMeshLines.primitiveType = 'line-list';
  }
  generateTrimMesh() {
    this._trimMesh?.dispose();
    this._trimMesh = new Primitive();
    const clipmapVertResolution = this._tileResolution * 4 + 2;
    const vertices = new Float32Array((clipmapVertResolution * 2 + 1) * 2 * 3);
    let n = 0;
    const d = 0.5 * (clipmapVertResolution + 1);
    for (let i = 0; i < clipmapVertResolution + 1; i++) {
      vertices[n++] = 0 - d;
      vertices[n++] = clipmapVertResolution - i - d;
      vertices[n++] = 0;
      vertices[n++] = 1 - d;
      vertices[n++] = clipmapVertResolution - i - d;
      vertices[n++] = 0;
    }
    const startOfHorizonal = n / 3;
    for (let i = 0; i < clipmapVertResolution; i++) {
      vertices[n++] = i + 1 - d;
      vertices[n++] = 0 - d;
      vertices[n++] = 0;
      vertices[n++] = i + 1 - d;
      vertices[n++] = 1 - d;
      vertices[n++] = 0;
    }
    n = 0;
    const indices = new Uint16Array((clipmapVertResolution * 2 - 1) * 6);
    for (let i = 0; i < clipmapVertResolution; i++) {
      indices[n++] = (i + 0) * 2 + 1;
      indices[n++] = (i + 1) * 2 + 0;
      indices[n++] = (i + 0) * 2 + 0;
      indices[n++] = (i + 1) * 2 + 1;
      indices[n++] = (i + 1) * 2 + 0;
      indices[n++] = (i + 0) * 2 + 1;
    }
    for (let i = 0; i < clipmapVertResolution - 1; i++) {
      indices[n++] = startOfHorizonal + (i + 0) * 2 + 1;
      indices[n++] = startOfHorizonal + (i + 1) * 2 + 0;
      indices[n++] = startOfHorizonal + (i + 0) * 2 + 0;
      indices[n++] = startOfHorizonal + (i + 1) * 2 + 1;
      indices[n++] = startOfHorizonal + (i + 1) * 2 + 0;
      indices[n++] = startOfHorizonal + (i + 0) * 2 + 1;
    }
    this._trimMesh.createAndSetVertexBuffer('position_f32x3', vertices);
    this._trimMesh.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocInstanceBuffer(),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._instanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._trimMesh.createAndSetVertexBuffer(
        fmt,
        this.allocInstanceBuffer(),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._instanceDataPoolSize++;
    }
    this._trimMesh.createAndSetIndexBuffer(indices);
    this._trimMesh.indexStart = 0;
    this._trimMesh.indexCount = indices.length;
    this._trimMesh.primitiveType = 'triangle-list';
    this._trimMeshAABB = this.calcAABB(vertices);

    const indicesLines = new Uint16Array(indices.length * 2);
    for (let i = 0; i < indices.length / 3; i++) {
      indicesLines[i * 6 + 0] = indices[i * 3 + 0];
      indicesLines[i * 6 + 1] = indices[i * 3 + 1];
      indicesLines[i * 6 + 2] = indices[i * 3 + 1];
      indicesLines[i * 6 + 3] = indices[i * 3 + 2];
      indicesLines[i * 6 + 4] = indices[i * 3 + 2];
      indicesLines[i * 6 + 5] = indices[i * 3 + 0];
    }
    this._trimMeshLines?.dispose();
    this._trimMeshLines = new Primitive();
    this._trimMeshLines.setVertexBuffer(this._trimMesh.getVertexBuffer('position')!);
    this._trimMeshLines.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocInstanceBuffer(),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._instanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._trimMeshLines.createAndSetVertexBuffer(
        fmt,
        this.allocInstanceBuffer(),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._instanceDataPoolSize++;
    }
    this._trimMeshLines.createAndSetIndexBuffer(indicesLines);
    this._trimMeshLines.indexStart = 0;
    this._trimMeshLines.indexCount = indicesLines.length;
    this._trimMeshLines.primitiveType = 'line-list';
  }
  generateCrossMesh() {
    const patchVertResolution = this._tileResolution + 1;
    const vertices = new Float32Array(patchVertResolution * 8 * 3);
    let n = 0;
    for (let i = 0; i < patchVertResolution * 2; i++) {
      vertices[n++] = i - this._tileResolution;
      vertices[n++] = 0;
      vertices[n++] = 0;
      vertices[n++] = i - this._tileResolution;
      vertices[n++] = 1;
      vertices[n++] = 0;
    }
    const startOfVertical = n / 3;
    for (let i = 0; i < patchVertResolution * 2; i++) {
      vertices[n++] = 0;
      vertices[n++] = i - this._tileResolution;
      vertices[n++] = 0;
      vertices[n++] = 1;
      vertices[n++] = i - this._tileResolution;
      vertices[n++] = 0;
    }
    n = 0;
    const indices = new Uint16Array(this._tileResolution * 24 + 6);
    for (let i = 0; i < this._tileResolution * 2 + 1; i++) {
      const bl = i * 2 + 0;
      const br = i * 2 + 1;
      const tl = i * 2 + 2;
      const tr = i * 2 + 3;
      indices[n++] = br;
      indices[n++] = tr;
      indices[n++] = bl;
      indices[n++] = bl;
      indices[n++] = tr;
      indices[n++] = tl;
    }
    for (let i = 0; i < this._tileResolution * 2 + 1; i++) {
      if (i === this._tileResolution) {
        continue;
      }
      const bl = i * 2 + 0;
      const br = i * 2 + 1;
      const tl = i * 2 + 2;
      const tr = i * 2 + 3;
      indices[n++] = startOfVertical + br;
      indices[n++] = startOfVertical + bl;
      indices[n++] = startOfVertical + tr;
      indices[n++] = startOfVertical + bl;
      indices[n++] = startOfVertical + tl;
      indices[n++] = startOfVertical + tr;
    }
    this._crossMesh?.dispose();
    this._crossMesh = new Primitive();
    this._crossMesh.createAndSetVertexBuffer('position_f32x3', vertices);
    this._crossMesh.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocNonInstanceBuffer(0, 0, 0, 0),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._nonInstanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._crossMesh.createAndSetVertexBuffer(
        fmt,
        this.allocNonInstanceBuffer(0, 0, 0, 0),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._nonInstanceDataPoolSize++;
    }
    this._crossMesh.createAndSetIndexBuffer(indices);
    this._crossMesh.indexStart = 0;
    this._crossMesh.indexCount = indices.length;
    this._crossMesh.primitiveType = 'triangle-list';
    this._crossMeshAABB = this.calcAABB(vertices);

    const indicesLines = new Uint16Array(indices.length * 2);
    for (let i = 0; i < indices.length / 3; i++) {
      indicesLines[i * 6 + 0] = indices[i * 3 + 0];
      indicesLines[i * 6 + 1] = indices[i * 3 + 1];
      indicesLines[i * 6 + 2] = indices[i * 3 + 1];
      indicesLines[i * 6 + 3] = indices[i * 3 + 2];
      indicesLines[i * 6 + 4] = indices[i * 3 + 2];
      indicesLines[i * 6 + 5] = indices[i * 3 + 0];
    }
    this._crossMeshLines?.dispose();
    this._crossMeshLines = new Primitive();
    this._crossMeshLines.setVertexBuffer(this._crossMesh.getVertexBuffer('position')!);
    this._crossMeshLines.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocNonInstanceBuffer(0, 0, 0, 0),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._nonInstanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._crossMeshLines.createAndSetVertexBuffer(
        fmt,
        this.allocNonInstanceBuffer(0, 0, 0, 0),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._nonInstanceDataPoolSize++;
    }
    this._crossMeshLines.createAndSetIndexBuffer(indicesLines);
    this._crossMeshLines.indexStart = 0;
    this._crossMeshLines.indexCount = indicesLines.length;
    this._crossMeshLines.primitiveType = 'line-list';
  }
  generateSeamMesh() {
    this._seamMesh?.dispose();
    this._seamMesh = new Primitive();
    const clipmapVertResolution = this._tileResolution * 4 + 2;
    const vertices = new Float32Array(clipmapVertResolution * 4 * 3);
    for (let i = 0; i < clipmapVertResolution; i++) {
      vertices[(clipmapVertResolution * 0 + i) * 3 + 0] = i;
      vertices[(clipmapVertResolution * 0 + i) * 3 + 1] = 0;
      vertices[(clipmapVertResolution * 0 + i) * 3 + 2] = 0;
      vertices[(clipmapVertResolution * 1 + i) * 3 + 0] = clipmapVertResolution;
      vertices[(clipmapVertResolution * 1 + i) * 3 + 1] = i;
      vertices[(clipmapVertResolution * 1 + i) * 3 + 2] = 0;
      vertices[(clipmapVertResolution * 2 + i) * 3 + 0] = clipmapVertResolution - i;
      vertices[(clipmapVertResolution * 2 + i) * 3 + 1] = clipmapVertResolution;
      vertices[(clipmapVertResolution * 2 + i) * 3 + 2] = 0;
      vertices[(clipmapVertResolution * 3 + i) * 3 + 0] = 0;
      vertices[(clipmapVertResolution * 3 + i) * 3 + 1] = clipmapVertResolution - i;
      vertices[(clipmapVertResolution * 3 + i) * 3 + 2] = 0;
    }
    // Seam triangles are collinear in XZ by design: each odd vertex is the midpoint between two
    // coarse-level vertices. Flag those midpoints with position.z = -side (1..4) so a shader
    // clamping the grid to a finite region can snap them onto their previous neighbour when
    // the whole seam edge lies outside it; otherwise the flap they form stands up as a vertical
    // curtain along the region border. Negative, so it never reads as the skirt flag.
    for (let side = 0; side < 4; side++) {
      for (let i = 1; i < clipmapVertResolution; i += 2) {
        vertices[(clipmapVertResolution * side + i) * 3 + 2] = -(side + 1);
      }
    }
    const indices = new Uint16Array(clipmapVertResolution * 6);
    let n = 0;
    for (let i = 0; i < clipmapVertResolution * 4; i += 2) {
      indices[n++] = i + 1;
      indices[n++] = i + 2;
      indices[n++] = i;
    }
    indices[indices.length - 1] = 0;
    this._seamMesh.createAndSetVertexBuffer('position_f32x3', vertices);
    this._seamMesh.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocInstanceBuffer(),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._instanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._seamMesh.createAndSetVertexBuffer(
        fmt,
        this.allocInstanceBuffer(),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._instanceDataPoolSize++;
    }
    this._seamMesh.createAndSetIndexBuffer(indices);
    this._seamMesh.indexStart = 0;
    this._seamMesh.indexCount = indices.length;
    this._seamMesh.primitiveType = 'triangle-list';
    this._seamMeshAABB = this.calcAABB(vertices);

    const indicesLines = new Uint16Array(indices.length * 2);
    for (let i = 0; i < indices.length / 3; i++) {
      indicesLines[i * 6 + 0] = indices[i * 3 + 0];
      indicesLines[i * 6 + 1] = indices[i * 3 + 1];
      indicesLines[i * 6 + 2] = indices[i * 3 + 1];
      indicesLines[i * 6 + 3] = indices[i * 3 + 2];
      indicesLines[i * 6 + 4] = indices[i * 3 + 2];
      indicesLines[i * 6 + 5] = indices[i * 3 + 0];
    }
    this._seamMeshLines?.dispose();
    this._seamMeshLines = new Primitive();
    this._seamMeshLines.setVertexBuffer(this._seamMesh.getVertexBuffer('position')!);
    this._seamMeshLines.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocInstanceBuffer(),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._instanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._seamMeshLines.createAndSetVertexBuffer(
        fmt,
        this.allocInstanceBuffer(),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._instanceDataPoolSize++;
    }
    this._seamMeshLines.createAndSetIndexBuffer(indicesLines);
    this._seamMeshLines.indexStart = 0;
    this._seamMeshLines.indexCount = indicesLines.length;
    this._seamMeshLines.primitiveType = 'line-list';
  }
  /**
   * Ring of quads welded to the outer boundary of the outermost level, whose
   * outer edge the vertex shader is expected to push towards the horizon.
   *
   * The inner edge has to land on exactly the vertices the outermost tiles end
   * on, or a displaced surface tears along the join: both sides evaluate the
   * same wave function, so identical world positions are what keeps them
   * identical. That boundary runs from `-2 * tileResolution` to
   * `2 * tileResolution + 1` in the level's local units - the asymmetry is the
   * `fillX`/`fillY` shift `gather` applies to the far tiles - which is
   * `clipmapVertResolution` vertices a side, the same density the seam mesh
   * uses.
   *
   * Outer vertices are flagged with `position.z = 1`. Every other clipmap mesh
   * leaves z at 0 and the shader's clipmap matrix only reads xy, so the
   * component is free to carry the flag without a second vertex stream.
   */
  generateSkirtMesh() {
    const clipmapVertResolution = this._tileResolution * 4 + 2;
    const lo = -2 * this._tileResolution;
    const hi = 2 * this._tileResolution + 1;
    // Unique positions around the perimeter: each side contributes all but its
    // last vertex, which is the next side's first, so the loop closes without
    // doubling the corners.
    const perSide = clipmapVertResolution - 1;
    const ringCount = perSide * 4;
    const vertices = new Float32Array(ringCount * 2 * 3);
    // Placeholder extent for the outer ring. The vertex shader relocates these
    // vertices, so this only has to be outside the inner ring and finite.
    const outerFactor = 8;
    const centre = (lo + hi) * 0.5;
    let n = 0;
    const putRing = (index: number, x: number, y: number, outer: boolean) => {
      const px = outer ? centre + (x - centre) * outerFactor : x;
      const py = outer ? centre + (y - centre) * outerFactor : y;
      const base = (index + (outer ? ringCount : 0)) * 3;
      vertices[base + 0] = px;
      vertices[base + 1] = py;
      vertices[base + 2] = outer ? 1 : 0;
    };
    for (let i = 0; i < perSide; i++) {
      putRing(n, lo + i, lo, false);
      putRing(n, lo + i, lo, true);
      n++;
    }
    for (let i = 0; i < perSide; i++) {
      putRing(n, hi, lo + i, false);
      putRing(n, hi, lo + i, true);
      n++;
    }
    for (let i = 0; i < perSide; i++) {
      putRing(n, hi - i, hi, false);
      putRing(n, hi - i, hi, true);
      n++;
    }
    for (let i = 0; i < perSide; i++) {
      putRing(n, lo, hi - i, false);
      putRing(n, lo, hi - i, true);
      n++;
    }
    const indices = new Uint16Array(ringCount * 6);
    n = 0;
    for (let k = 0; k < ringCount; k++) {
      const j = (k + 1) % ringCount;
      indices[n++] = k;
      indices[n++] = j;
      indices[n++] = ringCount + j;
      indices[n++] = k;
      indices[n++] = ringCount + j;
      indices[n++] = ringCount + k;
    }
    this._skirtMesh?.dispose();
    this._skirtMesh = new Primitive();
    this._skirtMesh.createAndSetVertexBuffer('position_f32x3', vertices);
    this._skirtMesh.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocNonInstanceBuffer(0, 0, 0, 0),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._nonInstanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._skirtMesh.createAndSetVertexBuffer(
        fmt,
        this.allocNonInstanceBuffer(0, 0, 0, 0),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._nonInstanceDataPoolSize++;
    }
    this._skirtMesh.createAndSetIndexBuffer(indices);
    this._skirtMesh.indexStart = 0;
    this._skirtMesh.indexCount = indices.length;
    this._skirtMesh.primitiveType = 'triangle-list';

    const indicesLines = new Uint16Array(indices.length * 2);
    for (let i = 0; i < indices.length / 3; i++) {
      indicesLines[i * 6 + 0] = indices[i * 3 + 0];
      indicesLines[i * 6 + 1] = indices[i * 3 + 1];
      indicesLines[i * 6 + 2] = indices[i * 3 + 1];
      indicesLines[i * 6 + 3] = indices[i * 3 + 2];
      indicesLines[i * 6 + 4] = indices[i * 3 + 2];
      indicesLines[i * 6 + 5] = indices[i * 3 + 0];
    }
    this._skirtMeshLines?.dispose();
    this._skirtMeshLines = new Primitive();
    this._skirtMeshLines.setVertexBuffer(this._skirtMesh.getVertexBuffer('position')!);
    this._skirtMeshLines.createAndSetVertexBuffer(
      'tex0_f32x4',
      this.allocNonInstanceBuffer(0, 0, 0, 0),
      'instance',
      INSTANCE_BUFFER_OPTIONS
    );
    this._nonInstanceDataPoolSize++;
    for (const fmt of this._extraInstanceBuffers) {
      this._skirtMeshLines.createAndSetVertexBuffer(
        fmt,
        this.allocNonInstanceBuffer(0, 0, 0, 0),
        'instance',
        INSTANCE_BUFFER_OPTIONS
      );
      this._nonInstanceDataPoolSize++;
    }
    this._skirtMeshLines.createAndSetIndexBuffer(indicesLines);
    this._skirtMeshLines.indexStart = 0;
    this._skirtMeshLines.indexCount = indicesLines.length;
    this._skirtMeshLines.primitiveType = 'line-list';
  }
  private intervalsOverlap(a0: number, a1: number, b0: number, b1: number) {
    return a0 <= b1 && b0 <= a1;
  }
  private updateAABB(
    aabb: AABB,
    rotation: Nullable<number>,
    offset: Vector2,
    scale: number,
    gridScale: number,
    outAABB: AABB
  ) {
    if (!rotation) {
      tmpAABB.minPoint.set(aabb.minPoint);
      tmpAABB.maxPoint.set(aabb.maxPoint);
    } else {
      AABB.transform(aabb, Matrix4x4.rotationZ(rotation), tmpAABB);
    }
    const minX = (tmpAABB.minPoint.x * scale + offset.x) * gridScale + this._originX;
    const maxX = (tmpAABB.maxPoint.x * scale + offset.x) * gridScale + this._originX;
    const minZ = (tmpAABB.minPoint.y * scale + offset.y) * gridScale + this._originZ;
    const maxZ = (tmpAABB.maxPoint.y * scale + offset.y) * gridScale + this._originZ;
    if (minX < outAABB.minPoint.x) {
      outAABB.minPoint.x = minX;
    }
    if (maxX > outAABB.maxPoint.x) {
      outAABB.maxPoint.x = maxX;
    }
    if (minZ < outAABB.minPoint.z) {
      outAABB.minPoint.z = minZ;
    }
    if (maxZ > outAABB.maxPoint.z) {
      outAABB.maxPoint.z = maxZ;
    }
  }
  /**
   * World rectangle (min x, min z, max x, max z) an instance of a mesh with local bounds `aabb`
   * covers at rest, in a scratch vector valid until the next call
   */
  private instanceRect(
    aabb: AABB,
    rotation: Nullable<number>,
    offset: Vector2,
    scale: number,
    gridScale: number
  ) {
    if (!rotation) {
      tmpAABB.minPoint.set(aabb.minPoint);
      tmpAABB.maxPoint.set(aabb.maxPoint);
    } else {
      AABB.transform(aabb, Matrix4x4.rotationZ(rotation), tmpAABB);
    }
    return tmpRect.setXYZW(
      (tmpAABB.minPoint.x * scale + offset.x) * gridScale + this._originX,
      (tmpAABB.minPoint.y * scale + offset.y) * gridScale + this._originZ,
      (tmpAABB.maxPoint.x * scale + offset.x) * gridScale + this._originX,
      (tmpAABB.maxPoint.y * scale + offset.y) * gridScale + this._originZ
    );
  }
  private visible(
    ctx: ClipmapGatherContext,
    aabb: AABB,
    camera: Camera,
    rotation: Nullable<number>,
    offset: Vector2,
    scale: number,
    gridScale: number,
    level: number
  ) {
    const rect = this.instanceRect(aabb, rotation, offset, scale, gridScale);
    ctx.calcAABB(ctx.userData, rect.x, rect.z, rect.y, rect.w, tmpAABB, level);
    let inFrustum: boolean;
    if (camera.clipMask) {
      // Shadow cull cameras test only some planes: a directional cascade keeps casters at any
      // depth along the light.
      const mask = ctx.skirt ? camera.clipMask & ALL_PLANES_EXCEPT_FAR : camera.clipMask;
      inFrustum = tmpAABB.getClipStateWithFrustumMask(camera.frustum, mask) !== ClipState.NOT_CLIPPED;
    } else if (ctx.skirt) {
      // Every plane except the far one. A skirted clipmap deliberately reaches
      // past the far plane and pins the depth of whatever lands beyond it, so
      // culling against that plane here would throw away exactly the tiles the
      // skirt is there to lead up to - leaving a gap between the last surviving
      // tile and the ring, with the sky showing through it.
      inFrustum =
        tmpAABB.getClipStateWithFrustumMask(camera.frustum, ALL_PLANES_EXCEPT_FAR) !== ClipState.NOT_CLIPPED;
    } else {
      inFrustum = tmpAABB.getClipStateWithFrustum(camera.frustum) !== ClipState.NOT_CLIPPED;
    }
    return inFrustum && !ctx.occluded?.(ctx.userData, tmpAABB, level);
  }
  calcLevelAABB(
    camera: Camera,
    minMaxWorldPos: Vector4,
    gridScale: number,
    gridOriginX = 0,
    gridOriginZ = 0
  ) {
    this._originX = gridOriginX;
    this._originZ = gridOriginZ;
    const mipLevels = this.calcMipLevels(camera, minMaxWorldPos, gridScale);
    camera.getWorldPosition(tmpV3);

    const snappedPos = tmpSnappedPos;
    const tileSize = tmpTileSize;
    const base = tmpBase;
    const offset = tmpOffset;

    const posX = (tmpV3.x - gridOriginX) / gridScale;
    const posY = (tmpV3.z - gridOriginZ) / gridScale;

    // Reused across calls: callers consume the result before the next one
    const outAABB = this._levelAABBs;
    while (outAABB.length < mipLevels) {
      outAABB.push(new AABB());
    }
    outAABB.length = mipLevels;
    for (const aabb of outAABB) {
      aabb.beginExtend();
    }

    snappedPos.setXY(Math.floor(posX), Math.floor(posY));

    // cross
    this.updateAABB(this._crossMeshAABB, null, snappedPos, 1, gridScale, outAABB[0]);

    for (let l = 0; l < mipLevels; l++) {
      const aabb = outAABB[l];
      const scale = 1 << l;
      snappedPos.setXY(Math.floor(posX / scale) * scale, Math.floor(posY / scale) * scale);
      // draw tiles
      tileSize.setXY(this._tileResolution << l, this._tileResolution << l);
      base.setXY(
        snappedPos.x - (this._tileResolution << (l + 1)),
        snappedPos.y - (this._tileResolution << (l + 1))
      );
      for (let x = 0; x < 4; x++) {
        for (let y = 0; y < 4; y++) {
          if (l !== 0 && (x === 1 || x === 2) && (y === 1 || y === 2)) {
            continue;
          }
          const fillX = x >= 2 ? scale : 0;
          const fillY = y >= 2 ? scale : 0;
          offset.setXY(base.x + x * tileSize.x + fillX, base.y + y * tileSize.y + fillY);
          this.updateAABB(this._tileMeshBBox, null, offset, scale, gridScale, aabb);
        }
      }
      // draw filler
      this.updateAABB(this._fillerMeshAABB, null, snappedPos, scale, gridScale, aabb);

      const nextScale = scale * 2;
      const nextSnappedPos = tmpNextSnappedPos.setXY(
        Math.floor(posX / nextScale) * nextScale,
        Math.floor(posY / nextScale) * nextScale
      );
      // draw trim
      const tileCentre = tmpTileCentre.setXY(snappedPos.x + scale * 0.5, snappedPos.y + scale * 0.5);
      let r = 0;
      r |= posX - nextSnappedPos.x >= scale ? 0 : 2;
      r |= posY - nextSnappedPos.y >= scale ? 0 : 1;
      this.updateAABB(this._trimMeshAABB, rotationValues[r], tileCentre, scale, gridScale, aabb);
      // draw seam
      const nextBase = tmpNextBase.setXY(
        nextSnappedPos.x - (this._tileResolution << (l + 1)),
        nextSnappedPos.y - (this._tileResolution << (l + 1))
      );
      this.updateAABB(this._seamMeshAABB, null, nextBase, scale, gridScale, aabb);
    }
    return outAABB;
  }
  private calcMipLevels(camera: Camera, minMaxWorldPos: Vector4, gridScale: number, viewDistance?: number) {
    camera.getWorldPosition(tmpV3);
    const distX = Math.max(Math.abs(tmpV3.x - minMaxWorldPos.x), Math.abs(tmpV3.x - minMaxWorldPos.z));
    const distY = Math.max(Math.abs(tmpV3.z - minMaxWorldPos.y), Math.abs(tmpV3.z - minMaxWorldPos.w));
    // The reach is the caller's when it supplies one; the far plane is only the
    // default. An infinite water surface draws its horizon ring beyond the far
    // plane and clamps the depth in the vertex shader, so capping the levels
    // here would starve it of the very tiles it needs.
    const maxReach = viewDistance && viewDistance > 0 ? viewDistance : camera.getFarPlane();
    const maxDist = Math.min(Math.max(distX, distY), maxReach);
    return Math.min(
      Math.max(Math.ceil(Math.log2(maxDist / (this._tileResolution * gridScale))), 0) + 1,
      this._maxMipLevels
    );
  }
  private addInstance(
    info: PrimitiveInstanceInfo,
    rotation: number,
    offsetX: number,
    offsetY: number,
    scale: number,
    mipLevel: number
  ) {
    info.mipLevels[info.numInstances] = mipLevel;
    info.instanceDatas[info.numInstances * 4 + 0] = rotation;
    info.instanceDatas[info.numInstances * 4 + 1] = scale;
    info.instanceDatas[info.numInstances * 4 + 2] = offsetX;
    info.instanceDatas[info.numInstances * 4 + 3] = offsetY;
    info.maxMiplevel = mipLevel;
    info.numInstances++;
  }

  gather(context: ClipmapGatherContext) {
    this._instanceDataPoolSize = this._instanceDataPool.length;
    this._mipLevelDataPoolSize = this._mipLevelDataPool.length;
    this._nonInstanceDataPoolSize = this._nonInstanceDataPool.length;
    this._nonInstanceMipLevelDataPoolSize = this._nonInstanceMipLevelDataPool.length;
    const renderData: PrimitiveInstanceInfo[] = [];
    const mipLevels = this.calcMipLevels(
      context.camera,
      context.minMaxWorldPos,
      context.gridScale,
      context.viewDistance
    );
    context.camera.getWorldPosition(tmpV3);

    const snappedPos = tmpSnappedPos;
    const tileSize = tmpTileSize;
    const base = tmpBase;
    const offset = tmpOffset;

    this._originX = context.gridOriginX ?? 0;
    this._originZ = context.gridOriginZ ?? 0;
    const posX = (tmpV3.x - this._originX) / context.gridScale;
    const posY = (tmpV3.z - this._originZ) / context.gridScale;

    // draw cross
    snappedPos.setXY(Math.floor(posX), Math.floor(posY));
    if (
      !context.frustumCulling ||
      this.visible(context, this._crossMeshAABB, context.camera, null, snappedPos, 1, context.gridScale, 0)
    ) {
      const crossPrimitives: PrimitiveInstanceInfo = {
        primitive: this._wireframe ? this._crossMeshLines : this._crossMesh,
        numInstances: 1,
        instanceDatas: this.allocNonInstanceBuffer(rotationValues[0], 1, snappedPos.x, snappedPos.y),
        mipLevels: this.allocNonInstanceMipLevelBuffer(0),
        maxMiplevel: 0
      };
      renderData.push(crossPrimitives);
    }

    const tilePrimitives: PrimitiveInstanceInfo = {
      primitive: this._wireframe ? this._tileMeshLines : this._tileMesh,
      numInstances: 0,
      instanceDatas: this.allocInstanceBuffer(),
      mipLevels: this.allocMipLevelBuffer(),
      maxMiplevel: 0
    };
    const fillerPrimitives: PrimitiveInstanceInfo = {
      primitive: this._wireframe ? this._fillerMeshLines : this._fillerMesh,
      numInstances: 0,
      instanceDatas: this.allocInstanceBuffer(),
      mipLevels: this.allocMipLevelBuffer(),
      maxMiplevel: 0
    };
    const trimPrimitives: PrimitiveInstanceInfo = {
      primitive: this._wireframe ? this._trimMeshLines : this._trimMesh,
      numInstances: 0,
      instanceDatas: this.allocInstanceBuffer(),
      mipLevels: this.allocMipLevelBuffer(),
      maxMiplevel: 0
    };
    const seamPrimitives: PrimitiveInstanceInfo = {
      primitive: this._wireframe ? this._seamMeshLines : this._seamMesh,
      numInstances: 0,
      instanceDatas: this.allocInstanceBuffer(),
      mipLevels: this.allocMipLevelBuffer(),
      maxMiplevel: 0
    };

    for (let l = 0; l < mipLevels; l++) {
      const scale = 1 << l;
      snappedPos.setXY(Math.floor(posX / scale) * scale, Math.floor(posY / scale) * scale);
      // draw tiles
      tileSize.setXY(this._tileResolution << l, this._tileResolution << l);
      base.setXY(
        snappedPos.x - (this._tileResolution << (l + 1)),
        snappedPos.y - (this._tileResolution << (l + 1))
      );
      for (let x = 0; x < 4; x++) {
        for (let y = 0; y < 4; y++) {
          if (l !== 0 && (x === 1 || x === 2) && (y === 1 || y === 2)) {
            continue;
          }
          const fillX = x >= 2 ? scale : 0;
          const fillY = y >= 2 ? scale : 0;
          offset.setXY(base.x + x * tileSize.x + fillX, base.y + y * tileSize.y + fillY);
          if (
            // An unbounded surface has no rectangle to keep tiles inside of.
            // Passing a very large one instead does not work: the clipmap's
            // outermost level reaches 2 * tileResolution << (levels - 1), which
            // at a raised camera is tens of kilometres and outgrows any sentinel
            // rectangle - dropping the outer tiles and opening a band of sky
            // between the last one drawn and the horizon skirt.
            context.skirt ||
            (this.intervalsOverlap(
              offset.x * context.gridScale + this._originX,
              (offset.x + tileSize.x) * context.gridScale + this._originX,
              context.minMaxWorldPos.x,
              context.minMaxWorldPos.z
            ) &&
              this.intervalsOverlap(
                offset.y * context.gridScale + this._originZ,
                (offset.y + tileSize.y) * context.gridScale + this._originZ,
                context.minMaxWorldPos.y,
                context.minMaxWorldPos.w
              ))
          ) {
            if (
              !context.frustumCulling ||
              this.visible(
                context,
                this._tileMeshBBox,
                context.camera,
                null,
                offset,
                scale,
                context.gridScale,
                l
              )
            ) {
              this.addInstance(tilePrimitives, rotationValues[0], offset.x, offset.y, scale, l);
            }
          }
        }
      }
      // draw filler
      if (
        !context.frustumCulling ||
        this.visible(
          context,
          this._fillerMeshAABB,
          context.camera,
          null,
          snappedPos,
          scale,
          context.gridScale,
          l
        )
      ) {
        this.addInstance(fillerPrimitives, rotationValues[0], snappedPos.x, snappedPos.y, scale, l);
      }

      if (l !== mipLevels - 1) {
        const nextScale = scale * 2;
        const nextSnappedPos = tmpNextSnappedPos.setXY(
          Math.floor(posX / nextScale) * nextScale,
          Math.floor(posY / nextScale) * nextScale
        );
        // draw trim
        const tileCentre = tmpTileCentre.setXY(snappedPos.x + scale * 0.5, snappedPos.y + scale * 0.5);
        let r = 0;
        r |= posX - nextSnappedPos.x >= scale ? 0 : 2;
        r |= posY - nextSnappedPos.y >= scale ? 0 : 1;
        if (
          !context.frustumCulling ||
          this.visible(
            context,
            this._trimMeshAABB,
            context.camera,
            rotationValues[r],
            tileCentre,
            scale,
            context.gridScale,
            l
          )
        ) {
          this.addInstance(trimPrimitives, rotationValues[r], tileCentre.x, tileCentre.y, scale, l);
        }
        // draw seam
        const nextBase = tmpNextBase.setXY(
          nextSnappedPos.x - (this._tileResolution << (l + 1)),
          nextSnappedPos.y - (this._tileResolution << (l + 1))
        );
        if (
          !context.frustumCulling ||
          this.visible(
            context,
            this._seamMeshAABB,
            context.camera,
            null,
            nextBase,
            scale,
            context.gridScale,
            l
          )
        ) {
          this.addInstance(seamPrimitives, rotationValues[0], nextBase.x, nextBase.y, scale, l);
        }
      }
    }
    if (tilePrimitives.numInstances > 0) {
      renderData.push(tilePrimitives);
    }
    if (fillerPrimitives.numInstances > 0) {
      renderData.push(fillerPrimitives);
    }
    if (trimPrimitives.numInstances > 0) {
      renderData.push(trimPrimitives);
    }
    if (seamPrimitives.numInstances > 0) {
      renderData.push(seamPrimitives);
    }
    if (context.skirt) {
      // Welded to the outer boundary of the outermost level, so it carries that
      // level's scale and snapped origin. Never frustum-culled: the ring spans
      // the whole horizon, and its outer edge is relocated by the vertex shader,
      // so the AABB tested here would not describe where it actually lands.
      const outerLevel = mipLevels - 1;
      const outerScale = 1 << outerLevel;
      snappedPos.setXY(
        Math.floor(posX / outerScale) * outerScale,
        Math.floor(posY / outerScale) * outerScale
      );
      renderData.push({
        primitive: this._wireframe ? this._skirtMeshLines : this._skirtMesh,
        numInstances: 1,
        instanceDatas: this.allocNonInstanceBuffer(rotationValues[0], outerScale, snappedPos.x, snappedPos.y),
        mipLevels: this.allocNonInstanceMipLevelBuffer(outerLevel),
        maxMiplevel: outerLevel
      });
    }
    for (const info of renderData) {
      info.primitive
        .getVertexBuffer('texCoord0')!
        .bufferSubData(0, info.instanceDatas, 0, info.numInstances * 4);
    }
    return renderData;
  }
  /**
   * Keeps the instances of a set returned by {@link Clipmap.gather} that `context.camera` can
   * see, and uploads them in place of the gathered ones.
   *
   * For passes that render the same clipmap from several cameras - a shadow map culls each
   * cascade or cube face with its own - gather once without frustum culling, then call this
   * before each draw. The source set is left untouched, so it can be culled again for the next
   * camera; the returned set is only valid until the next call.
   *
   * Non-instanced meshes (the cross and the skirt) are always kept.
   *
   * @param renderData - A set returned by gather() for this clipmap in the current frame
   * @param context - Gather context whose camera is the one to cull with
   * @returns The culled set
   */
  cullInstances(renderData: PrimitiveInstanceInfo[], context: ClipmapGatherContext) {
    this._originX = context.gridOriginX ?? 0;
    this._originZ = context.gridOriginZ ?? 0;
    const result: PrimitiveInstanceInfo[] = [];
    for (const info of renderData) {
      const meshAABB = this.getInstancedMeshAABB(info.primitive);
      if (!meshAABB) {
        result.push(info);
        continue;
      }
      let scratch = this._cullScratch.get(info.primitive);
      if (!scratch) {
        scratch = {
          instanceDatas: new Float32Array(info.instanceDatas.length),
          mipLevels: new Float32Array(info.mipLevels.length)
        };
        this._cullScratch.set(info.primitive, scratch);
      }
      let numInstances = 0;
      let maxMiplevel = 0;
      for (let i = 0; i < info.numInstances; i++) {
        const rotation = info.instanceDatas[i * 4 + 0];
        const scale = info.instanceDatas[i * 4 + 1];
        const level = info.mipLevels[i];
        tmpOffset.setXY(info.instanceDatas[i * 4 + 2], info.instanceDatas[i * 4 + 3]);
        if (
          this.visible(
            context,
            meshAABB,
            context.camera,
            rotation,
            tmpOffset,
            scale,
            context.gridScale,
            level
          )
        ) {
          scratch.instanceDatas.set(info.instanceDatas.subarray(i * 4, i * 4 + 4), numInstances * 4);
          scratch.mipLevels[numInstances] = level;
          maxMiplevel = Math.max(maxMiplevel, level);
          numInstances++;
        }
      }
      if (numInstances > 0) {
        info.primitive
          .getVertexBuffer('texCoord0')!
          .bufferSubData(0, scratch.instanceDatas, 0, numInstances * 4);
        result.push({
          primitive: info.primitive,
          numInstances,
          instanceDatas: scratch.instanceDatas,
          mipLevels: scratch.mipLevels,
          maxMiplevel
        });
      }
    }
    return result;
  }
  /**
   * Puts the instances of a set returned by {@link Clipmap.gather} that `accept` takes after the
   * others, per primitive, and uploads them in that order: an entry's instances [0, n) are the
   * others and [n, numInstances) the accepted ones, n returned for it. Draw the latter with
   * Primitive.setFirstInstance(n), for a draw of their own. `accept` is given the world
   * rectangle an instance covers at rest; the skirt, whose outer edge the vertex shader moves,
   * is never accepted. Instance buffers of the caller's own (see the constructor) are to be
   * filled from the set after this.
   *
   * @param renderData - A set returned by gather() for this clipmap in the current frame
   * @param context - The gather context it was returned for
   * @param accept - Whether an instance covering the world rectangle (minX, minZ) - (maxX, maxZ)
   *   goes after the others
   * @returns For each entry of renderData, how many instances come first
   */
  partitionInstances(
    renderData: PrimitiveInstanceInfo[],
    context: ClipmapGatherContext,
    accept: (minX: number, minZ: number, maxX: number, maxZ: number) => boolean
  ) {
    this._originX = context.gridOriginX ?? 0;
    this._originZ = context.gridOriginZ ?? 0;
    const result: number[] = [];
    for (const info of renderData) {
      const primitive = info.primitive;
      const meshAABB =
        this.getInstancedMeshAABB(primitive) ??
        (primitive === this._crossMesh || primitive === this._crossMeshLines ? this._crossMeshAABB : null);
      if (!meshAABB) {
        result.push(info.numInstances);
        continue;
      }
      if (this._partitionLevelScratch.length < info.numInstances) {
        this._partitionScratch = new Float32Array(info.numInstances * 4);
        this._partitionLevelScratch = new Float32Array(info.numInstances);
      }
      const datas = info.instanceDatas;
      const levels = info.mipLevels;
      // In order: the others move up over the accepted, which follow them
      let first = 0;
      let numAccepted = 0;
      for (let i = 0; i < info.numInstances; i++) {
        tmpOffset.setXY(datas[i * 4 + 2], datas[i * 4 + 3]);
        const rect = this.instanceRect(
          meshAABB,
          datas[i * 4],
          tmpOffset,
          datas[i * 4 + 1],
          context.gridScale
        );
        if (accept(rect.x, rect.y, rect.z, rect.w)) {
          this._partitionScratch.set(datas.subarray(i * 4, i * 4 + 4), numAccepted * 4);
          this._partitionLevelScratch[numAccepted] = levels[i];
          numAccepted++;
        } else {
          if (first !== i) {
            datas.copyWithin(first * 4, i * 4, i * 4 + 4);
            levels[first] = levels[i];
          }
          first++;
        }
      }
      if (first > 0 && numAccepted > 0) {
        datas.set(this._partitionScratch.subarray(0, numAccepted * 4), first * 4);
        levels.set(this._partitionLevelScratch.subarray(0, numAccepted), first);
        primitive.getVertexBuffer('texCoord0')!.bufferSubData(0, datas, 0, info.numInstances * 4);
      }
      result.push(first);
    }
    return result;
  }
  /** Local bounds of the instanced mesh behind a primitive, null for the non-instanced ones */
  private getInstancedMeshAABB(primitive: Primitive): Nullable<AABB> {
    if (primitive === this._tileMesh || primitive === this._tileMeshLines) {
      return this._tileMeshBBox;
    } else if (primitive === this._fillerMesh || primitive === this._fillerMeshLines) {
      return this._fillerMeshAABB;
    } else if (primitive === this._trimMesh || primitive === this._trimMeshLines) {
      return this._trimMeshAABB;
    } else if (primitive === this._seamMesh || primitive === this._seamMeshLines) {
      return this._seamMeshAABB;
    }
    return null;
  }
  /** Disposes the clipmap and release all meshes */
  protected onDispose() {
    super.onDispose();
    this._crossMesh.dispose();
    this._crossMeshLines.dispose();
    this._fillerMesh.dispose();
    this._fillerMeshLines.dispose();
    this._seamMesh.dispose();
    this._seamMeshLines.dispose();
    this._trimMesh.dispose();
    this._trimMeshLines.dispose();
    this._tileMesh.dispose();
    this._tileMeshLines.dispose();
    this._skirtMesh.dispose();
    this._skirtMeshLines.dispose();
  }
}
