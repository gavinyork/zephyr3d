import { AABB, Matrix4x4, Vector3, Vector4 } from '@zephyr3d/base';
import { computeSceneColorRegion } from '../../../libs/scene/src/render/scene_color_region';

/** A camera at the origin that looks down -z, 90 degrees from the bottom to the top */
function camera(aspect = 1) {
  return { viewProjectionMatrix: Matrix4x4.perspective(Math.PI / 2, aspect, 0.1, 100) } as any;
}

/** A surface on a box of size 1 around the center, scaled */
function drawable(center: Vector3, reach: number, scale = 1, bounds = true) {
  const half = scale * 0.5;
  const box = new AABB(
    new Vector3(center.x - half, center.y - half, center.z - half),
    new Vector3(center.x + half, center.y + half, center.z + half)
  );
  return {
    getNode: () => ({
      worldMatrix: Matrix4x4.translation(center).scaleRight(new Vector3(scale, scale, scale)),
      getWorldBoundingVolume: () => (bounds ? { toAABB: () => box } : null)
    }),
    getMaterial: () => ({ getSceneColorReach: () => reach })
  } as any;
}

function region(drawables: any[], aspect = 1) {
  return [...computeSceneColorRegion(drawables, camera(aspect), aspect, new Vector4())];
}

function expectRegion(actual: number[], expected: number[]) {
  actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 4));
}

describe('computeSceneColorRegion', () => {
  const ahead = new Vector3(0, 0, -10.5);

  test('encloses the surface with a margin for the blur', () => {
    // The nearer face is at a distance of 10, where the screen is 20 high
    expectRegion(region([drawable(ahead, 0)]), [0.375, 0.375, 0.625, 0.625]);
    expectRegion(region([drawable(ahead, 0)], 2), [0.4375, 0.375, 0.5625, 0.625]);
  });

  test('grows by how far the light goes through the glass, scaled as the surface is', () => {
    const r = 0.5 * (1.5 / 9) + 0.1;
    expectRegion(region([drawable(ahead, 1)]), [0.5 - r, 0.5 - r, 0.5 + r, 0.5 + r]);
    const scaled = 0.5 * (3 / 7.5) + 0.1;
    expectRegion(region([drawable(ahead, 1, 2)]), [0.5 - scaled, 0.5 - scaled, 0.5 + scaled, 0.5 + scaled]);
  });

  test('covers all surfaces and stays on the screen', () => {
    const [u0, v0, u1, v1] = region([drawable(ahead, 0), drawable(new Vector3(9, 4, -10.5), 0)]);
    expectRegion([u0, v0, v1], [0.375, 0.375, 0.5 + 0.5 * 0.45 + 0.1]);
    expect(u1).toBe(1);
  });

  test('is all of the screen where that cannot be told', () => {
    const all = [0, 0, 1, 1];
    expect(region([drawable(ahead, 0), drawable(new Vector3(0, 0, 0), 0)])).toEqual(all);
    expect(region([drawable(ahead, Infinity)])).toEqual(all);
    expect(region([drawable(ahead, 0, 1, false)])).toEqual(all);
  });
});
