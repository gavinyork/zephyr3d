import { createNullDevice } from '@zephyr3d/backend-null';
import type { AbstractDevice, Texture2D } from '@zephyr3d/device';
import { setApp } from '../../../../libs/scene/src/app/api';
import { QuadBatch, QuadKind } from '../../../../libs/scene/src/ui/quad_batch';
import { UIShader } from '../../../../libs/scene/src/ui/shader';
import { UITransform } from '../../../../libs/scene/src/ui/types';

const identity = new UITransform();

describe('QuadBatch', () => {
  let device: AbstractDevice;
  let a: Texture2D;
  let b: Texture2D;
  beforeAll(async () => {
    device = await createNullDevice();
    setApp({ device } as any);
    a = device.createTexture2D('rgba8unorm', 4, 4)!;
    b = device.createTexture2D('rgba8unorm', 4, 4)!;
  });
  const quad = (
    batch: QuadBatch,
    texture: Texture2D | null = null,
    options: { x?: number; repeat?: boolean } = {}
  ) =>
    batch.addQuad(
      { kind: QuadKind.Box, x: 0, y: 0, width: 10, height: 10, color: [1, 1, 1, 1], texture, ...options },
      identity
    );

  test('one draw call for quads in a row that need no more than one texture', () => {
    const batch = new QuadBatch();
    // Those without a texture go with any, before and after
    quad(batch);
    quad(batch, a);
    quad(batch);
    quad(batch, a);
    expect([batch.drawCallCount, batch.quadCount]).toEqual([1, 4]);
    quad(batch, b);
    quad(batch);
    expect(batch.drawCallCount).toBe(2);
    quad(batch, b, { repeat: true });
    expect(batch.drawCallCount).toBe(3);
    batch.clear();
    expect([batch.drawCallCount, batch.quadCount]).toEqual([0, 0]);
  });

  test('clipping and shaders start a new draw call', () => {
    const batch = new QuadBatch();
    const desc = { kind: QuadKind.Box, x: 0, y: 0, width: 10, height: 10, color: [1, 1, 1, 1] };
    const clip = { x: 0, y: 0, width: 5, height: 5 };
    const shader = new UIShader({ color: (_scope, { color }) => color });
    batch.addQuad(desc, identity);
    batch.addQuad(desc, identity, 1, clip);
    batch.addQuad(desc, identity, 1, { ...clip });
    expect(batch.drawCallCount).toBe(2);
    batch.addQuad(desc, identity, 1, clip, shader);
    batch.addQuad(desc, identity, 1, clip, shader);
    expect(batch.drawCallCount).toBe(3);
  });

  test('leaves out what can not be seen', () => {
    const batch = new QuadBatch();
    const desc = { kind: QuadKind.Box, x: 20, y: 0, width: 10, height: 10, color: [1, 1, 1, 1] };
    batch.addQuad(desc, identity, 1, { x: 0, y: 0, width: 20, height: 20 });
    batch.addQuad(desc, identity, 0);
    batch.addQuad({ ...desc, width: 0 }, identity);
    expect(batch.quadCount).toBe(0);
  });

  test('draws each part of the instances once, also after the buffer has grown', () => {
    const batch = new QuadBatch();
    const count = 700;
    for (let i = 0; i < count; i++) {
      quad(batch, i % 100 < 50 ? a : b);
    }
    batch.addMesh({ positions: [0, 0, 1, 0, 0, 1], texture: a }, identity);
    const instanced = jest.spyOn(device, 'drawInstanced');
    const draw = jest.spyOn(device, 'draw');
    batch.render(100, 100);
    expect(
      instanced.mock.calls.map(([, first, vertices, instances]) => [first, vertices, instances])
    ).toEqual(Array.from({ length: 14 }, () => [0, 4, 50]));
    expect(draw.mock.calls.map(([, first, vertices]) => [first, vertices])).toEqual([[0, 3]]);
    batch.dispose();
    instanced.mockRestore();
    draw.mockRestore();
  });

  test('skips textures that are gone', () => {
    const batch = new QuadBatch();
    const gone = device.createTexture2D('rgba8unorm', 4, 4)!;
    quad(batch, gone);
    expect(batch.hasDisposedTextures()).toBe(false);
    gone.dispose();
    expect(batch.hasDisposedTextures()).toBe(true);
    expect(() => batch.render(10, 10)).not.toThrow();
  });
});
