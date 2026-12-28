import { createNullDevice } from '@zephyr3d/backend-null';
import type { StructuredBuffer } from '@zephyr3d/device';
import { WebGLVertexLayout } from '../../../libs/backend-webgl/src/vertexlayout_webgl';

describe('vertex layout', () => {
  let buffer: StructuredBuffer;
  beforeAll(async () => {
    const device = await createNullDevice();
    buffer = device.createInterleavedVertexBuffer(
      ['tex0_f32x4', 'diffuse_u8normx4', 'tex1_f32x2', 'tex2_u8normx4'],
      new Float32Array(8 * 10)
    )!;
  });

  test('attributes after a packed one are where its data ends', async () => {
    const device = await createNullDevice();
    const layout = device.createVertexLayout({ vertexBuffers: [{ buffer, stepMode: 'instance' }] })!;
    const infos = (['texCoord0', 'diffuse', 'texCoord1', 'texCoord2'] as const).map(
      (name) => layout.getVertexBufferInfo(name)!
    );
    expect(infos.map((info) => info.offset)).toEqual([0, 16, 20, 28]);
    expect(infos.map((info) => info.stride)).toEqual([32, 32, 32, 32]);
  });

  test.each(['vertex', 'instance'] as const)('WebGL starts at the draw offset of %s data', (stepMode) => {
    const pointers: Record<number, number> = {};
    const noop = () => {};
    const device = {
      addGPUObject: noop,
      isContextLost: () => false,
      setVertexLayout: (layout: WebGLVertexLayout) => layout.bind(),
      drawInstanced: noop,
      vaoExt: { createVertexArray: () => ({}), bindVertexArray: noop },
      instancedArraysExt: { vertexAttribDivisor: noop },
      context: {
        bindBuffer: noop,
        enableVertexAttribArray: noop,
        disableVertexAttribArray: noop,
        vertexAttribPointer: (...args: [number, number, number, boolean, number, number]) => {
          pointers[args[0]] = args[5];
        }
      }
    };
    const layout = new WebGLVertexLayout(device as any, { vertexBuffers: [{ buffer, stepMode }] });
    expect(Object.values(pointers).sort((a, b) => a - b)).toEqual([0, 16, 20, 28]);
    layout.setDrawOffset(buffer, 3 * 32);
    layout.drawInstanced('triangle-strip', 0, 4, 2);
    expect(Object.values(pointers).sort((a, b) => a - b)).toEqual([96, 112, 116, 124]);
  });
});
