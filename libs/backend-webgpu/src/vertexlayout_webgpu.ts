import type {
  PrimitiveType,
  StructuredBuffer,
  VertexLayout,
  VertexSemantic,
  VertexLayoutOptions,
  VertexBufferInfo
} from '@zephyr3d/device';
import {
  getVertexAttribFormat,
  getVertexAttribName,
  PBPrimitiveType,
  PBPrimitiveTypeInfo,
  VERTEX_ATTRIB_DIFFUSE,
  VertexData
} from '@zephyr3d/device';
import { vertexFormatToHash } from './constants_webgpu';
import { WebGPUObject } from './gpuobject_webgpu';
import { WebGPUStructuredBuffer } from './structuredbuffer_webgpu';
import type { WebGPUDevice } from './device';
import type { Nullable } from '@zephyr3d/base';

export class WebGPUVertexLayout extends WebGPUObject<unknown> implements VertexLayout<unknown> {
  private static _hashCounter = 0;
  /** Bound for attributes a mesh does not supply, filled with zeros or with ones */
  private static _defaultBuffers: Record<'zero' | 'one', Nullable<StructuredBuffer>> = {
    zero: null,
    one: null
  };
  private readonly _vertexData: VertexData;
  private readonly _hash: string;
  private _layouts: {
    [hash: string]: { layoutHash: string; buffers: VertexBufferInfo[] };
  };
  constructor(device: WebGPUDevice, options: VertexLayoutOptions) {
    super(device);
    this._vertexData = new VertexData();
    for (const vb of options.vertexBuffers) {
      this._vertexData.setVertexBuffer(vb.buffer, vb.stepMode);
    }
    if (options.indexBuffer) {
      this._vertexData.setIndexBuffer(options.indexBuffer);
    }
    this._hash = String(++WebGPUVertexLayout._hashCounter);
    this._layouts = {};
  }
  destroy() {
    this._object = null;
  }
  restore() {
    this._object = {};
  }
  setDrawOffset(buffer: StructuredBuffer, byteOffset: number) {
    for (const info of this._vertexData.vertexBuffers) {
      if (info?.buffer === buffer) {
        info.drawOffset = byteOffset;
      }
    }
  }
  get hash() {
    return this._hash;
  }
  get vertexBuffers() {
    return this._vertexData.vertexBuffers;
  }
  get indexBuffer() {
    return this._vertexData.indexBuffer;
  }
  getDrawOffset() {
    return this._vertexData.getDrawOffset();
  }
  getVertexBuffer(semantic: VertexSemantic) {
    return this._vertexData.getVertexBuffer(semantic);
  }
  getVertexBufferInfo(semantic: VertexSemantic) {
    return this._vertexData.getVertexBufferInfo(semantic);
  }
  getIndexBuffer() {
    return this._vertexData.getIndexBuffer();
  }
  getLayouts(attributes: string) {
    if (!attributes) {
      return null;
    }
    let layout = this._layouts[attributes];
    if (!layout) {
      layout = this.calcHash(attributes);
      this._layouts[attributes] = layout;
    }
    return layout;
  }
  /**
   * A vec4 per vertex for an attribute the mesh does not supply: white for the vertex color, a
   * mesh without colors being uncolored, zeros otherwise
   */
  private getDefaultBuffer(attrib: number, numVertices: number) {
    const fill = attrib === VERTEX_ATTRIB_DIFFUSE ? 'one' : 'zero';
    let buffer = WebGPUVertexLayout._defaultBuffers[fill];
    // Layouts made earlier keep the smaller buffer they were given
    if (!buffer || buffer.byteLength < numVertices * 16) {
      buffer = this._device.createVertexBuffer(
        getVertexAttribFormat(getVertexAttribName(attrib), 'f32', 4)!,
        new Float32Array(numVertices * 4).fill(fill === 'one' ? 1 : 0)
      )!;
      WebGPUVertexLayout._defaultBuffers[fill] = buffer;
    }
    return buffer;
  }
  private calcHash(attribHash: string) {
    const layouts: string[] = [];
    const layoutVertexBuffers: VertexBufferInfo[] = [];
    const vertexBuffers = this._vertexData.vertexBuffers;
    const attributes = attribHash.split(':').map((val) => Number(val));
    for (let idx = 0; idx < attributes.length; idx++) {
      const attrib = attributes[idx];
      let bufferInfo = vertexBuffers[attrib];
      let buffer: Nullable<StructuredBuffer> = bufferInfo?.buffer ?? null;
      if (!buffer) {
        // Shaders take the vertex color whether or not a mesh has one, and read white without
        if (attrib !== VERTEX_ATTRIB_DIFFUSE) {
          console.warn(`No vertex buffer set for location <${getVertexAttribName(attrib)}>`);
        }
        buffer = this.getDefaultBuffer(attrib, this._vertexData.numVertices)!;
        bufferInfo = {
          buffer,
          offset: 0,
          drawOffset: 0,
          type: new PBPrimitiveTypeInfo(PBPrimitiveType.F32VEC4),
          stride: 4 * 4,
          stepMode: 'vertex'
        };
      }
      const gpuFormat = WebGPUStructuredBuffer.getGPUVertexFormat(bufferInfo!.type);
      if (!gpuFormat) {
        throw new Error('Invalid vertex buffer format');
      }
      const index = layoutVertexBuffers.findIndex((val) => val.buffer === buffer);
      const stride = bufferInfo!.stride;
      let layout = index >= 0 ? layouts[index] : `${stride}-${Number(bufferInfo!.stepMode === 'instance')}`;
      layout += `-${vertexFormatToHash[gpuFormat]}-${bufferInfo!.offset}-${idx}`;
      if (index >= 0) {
        layouts[index] = layout;
      } else {
        layouts.push(layout);
        layoutVertexBuffers.push(bufferInfo!);
      }
    }
    return {
      layoutHash: layouts.join(':'),
      buffers: layoutVertexBuffers
    };
  }
  bind() {
    this._device.setVertexLayout(this);
  }
  draw(primitiveType: PrimitiveType, first: number, count: number) {
    this.bind();
    this._device.draw(primitiveType, first, count);
  }
  drawInstanced(primitiveType: PrimitiveType, first: number, count: number, numInstances: number) {
    this.bind();
    this._device.drawInstanced(primitiveType, first, count, numInstances);
  }
}
