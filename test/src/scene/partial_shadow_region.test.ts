import { AABB, Matrix4x4, Vector3, Vector4 } from '@zephyr3d/base';
import {
  computePartialShadowCone,
  computePartialShadowRegion
} from '../../../libs/scene/src/shadow/partial_shadow_region';

/** A caster of size 1 around the center */
function caster(x: number, y: number, z: number, bounds = true) {
  const box = new AABB(new Vector3(x - 0.5, y - 0.5, z - 0.5), new Vector3(x + 0.5, y + 0.5, z + 0.5));
  return { getWorldBoundingVolume: () => (bounds ? { toAABB: () => box } : null) } as any;
}

function expectNumbers(actual: ArrayLike<number>, expected: number[]) {
  expected.forEach((value, i) => expect(actual[i]).toBeCloseTo(value, 4));
}

describe('computePartialShadowRegion', () => {
  // A light that looks down -z on an area of 20 by 20, in the rows that a shadow map keeps
  const matrices = new Float32Array(32);
  matrices.set(Matrix4x4.transpose(Matrix4x4.ortho(-10, 10, -10, 10, 1, 50)), 16);
  const region = (casters: any[], matrix: Float32Array = matrices, offset = 16) => {
    const out = new Float32Array(8);
    computePartialShadowRegion(casters, matrix, offset, 1000, 5, out, 4);
    expectNumbers(out, [0, 0, 0, 0]);
    return out.subarray(4);
  };

  test('encloses all casters by as much as a lookup reaches', () => {
    expectNumbers(region([caster(0, 0, -10)]), [0.47, 0.47, 0.53, 0.53]);
    expectNumbers(region([caster(0, 0, -10), caster(4, -2, -30)]), [0.47, 0.37, 0.73, 0.53]);
  });

  test('holds nothing without casters, and everything where their place cannot be told', () => {
    const none = region([]);
    expect(none[0]).toBeGreaterThan(none[2]);
    expect(none[1]).toBeGreaterThan(none[3]);
    const perspective = Matrix4x4.transpose(Matrix4x4.perspective(1, 1, 0.1, 50));
    for (const all of [region([caster(0, 0, -10, false)]), region([caster(0, 0, 0)], perspective, 0)]) {
      expect(Math.max(all[0], all[1])).toBeLessThan(-1);
      expect(Math.min(all[2], all[3])).toBeGreaterThan(2);
    }
  });
});

describe('computePartialShadowCone', () => {
  const light = new Vector4(1, 2, 3, 20);
  const cone = (casters: any[]) => {
    const out = new Float32Array(16);
    computePartialShadowCone(casters, light, 1000, 5, out);
    return out;
  };
  const size = Math.asin(Math.sqrt(0.75) / 10);

  test('goes around all casters', () => {
    expectNumbers(cone([caster(11, 2, 3)]), [1, 0, 0, size + 0.01]);
    const s = Math.SQRT1_2;
    expectNumbers(cone([caster(11, 2, 3), caster(1, 12, 3)]), [s, s, 0, Math.PI / 4 + size + 0.01]);
  });

  test('holds nothing without casters, and everything where one is around the light', () => {
    expect(cone([])[3]).toBeLessThan(-Math.PI);
    expect(cone([caster(11, 2, 3), caster(1, 2, 3)])[3]).toBeGreaterThan(Math.PI);
    expect(cone([caster(11, 2, 3), caster(-9, 2, 3)])[3]).toBeGreaterThan(Math.PI);
  });
});
