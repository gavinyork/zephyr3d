import { WebGPUDevice } from '../../../libs/backend-webgpu/src/device';

function makeDevice(format: string, cube = false) {
  const copyTextureToBuffer = jest.fn();
  const staging = {
    object: {},
    gpuUsage: GPUBufferUsage.COPY_DST,
    byteLength: 4096,
    getBufferSubData: jest.fn(),
    dispose: jest.fn()
  };
  const texture = {};
  const attachment = {
    object: texture,
    format,
    isTextureCube: () => cube,
    isTexture2DArray: () => !cube
  };
  const fb = {
    getColorAttachment: (i: number) => (i === 1 ? attachment : null),
    getColorAttachmentCubeFace: () => 4,
    getColorAttachmentLayer: () => 3,
    getColorAttachmentMipLevel: () => 2
  };
  const device = {
    getFramebuffer: () => fb,
    commandQueue: { encodeReadback: (run: Function) => run({ copyTextureToBuffer }) },
    createBuffer: () => staging,
    readPixelsToBuffer: WebGPUDevice.prototype.readPixelsToBuffer,
    readPixels: WebGPUDevice.prototype.readPixels
  };
  return { device, texture, copyTextureToBuffer, staging };
}

const original = globalThis.GPUBufferUsage;
beforeAll(() => {
  Object.assign(globalThis, { GPUBufferUsage: { COPY_DST: 8 } });
});
afterAll(() => {
  Object.assign(globalThis, { GPUBufferUsage: original });
});

test.each([
  ['r8unorm', 3],
  ['r16f', 6],
  ['rgba8unorm', 12]
] as const)('reads attachment 1 into tightly packed %s rows', async (format, stride) => {
  const { device, texture, copyTextureToBuffer, staging } = makeDevice(format);
  await device.readPixels(1, 5, 6, 3, 2, new Uint8Array(2 * stride));
  expect(copyTextureToBuffer).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 2; i++) {
    expect(copyTextureToBuffer).toHaveBeenNthCalledWith(
      i + 1,
      { texture, origin: { x: 5, y: 6 + i, z: 3 }, mipLevel: 2 },
      { buffer: staging.object, offset: stride * i },
      { width: 3, height: 1 }
    );
  }
  expect(staging.dispose).toHaveBeenCalledTimes(1);
});

test('reads a cube face and aligned rows in a single copy, releasing staging on map failure', async () => {
  const { device, copyTextureToBuffer, staging } = makeDevice('rgba8unorm', true);
  staging.getBufferSubData.mockRejectedValue(new Error('map failed'));
  await expect(device.readPixels(1, 0, 0, 64, 2, new Uint8Array(512))).rejects.toThrow('map failed');
  expect(copyTextureToBuffer).toHaveBeenCalledTimes(1);
  expect(copyTextureToBuffer.mock.calls[0][0].origin.z).toBe(4);
  expect(staging.dispose).toHaveBeenCalledTimes(1);
});
