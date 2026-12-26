/**
 * Culling consistency tests: frustum plane extraction, frustum corners and
 * AABB clip-space classification must produce identical world-space results
 * under both depth conventions. All expectations below are expressed in
 * world space and are convention independent — running this file under both
 * Z_CONVENTION matrices is the machine proof of equivalence.
 */

import { AABB, ClipState, Frustum, Matrix4x4, PRNG, REVERSE_Z, Vector3, Vector4 } from '@zephyr3d/base';

const NEAR = 1;
const FAR = 100;

// Camera at origin looking down -Z; view matrix is identity.
function makeViewProj(): Matrix4x4 {
  return Matrix4x4.perspective(Math.PI / 2, 1, NEAR, FAR);
}

describe('frustum culling under the active depth convention', () => {
  test('containsPoint classifies strategic points identically', () => {
    const frustum = new Frustum(makeViewProj());
    // [point, expected inside]
    const cases: [Vector3, boolean][] = [
      [new Vector3(0, 0, -10), true], // well inside
      [new Vector3(0, 0, -NEAR - 1e-3), true], // just behind near plane
      [new Vector3(0, 0, -FAR + 1e-2), true], // just in front of far plane
      [new Vector3(0, 0, -NEAR / 2), false], // beyond near (too close)
      [new Vector3(0, 0, -FAR * 2), false], // beyond far
      [new Vector3(0, 0, 10), false], // behind camera
      [new Vector3(50, 0, -10), false], // right of frustum (fov 90 -> |x| <= |z|)
      [new Vector3(-50, 0, -10), false], // left
      [new Vector3(0, 50, -10), false], // above
      [new Vector3(0, -50, -10), false] // below
    ];
    for (const [pt, inside] of cases) {
      expect(frustum.containsPoint(pt)).toBe(inside);
    }
  });

  test('frustum corners land on the world-space near/far planes', () => {
    const frustum = new Frustum(makeViewProj());
    // fov 90, aspect 1: near plane half extent = NEAR, far plane half extent = FAR
    const nearCorner = frustum.getCorner(Frustum.CORNER_LEFT_TOP_NEAR);
    const farCorner = frustum.getCorner(Frustum.CORNER_LEFT_TOP_FAR);
    expect(Math.abs(nearCorner.z)).toBeCloseTo(NEAR, 4);
    expect(Math.abs(nearCorner.x)).toBeCloseTo(NEAR, 4);
    expect(Math.abs(nearCorner.y)).toBeCloseTo(NEAR, 4);
    expect(Math.abs(farCorner.z)).toBeCloseTo(FAR, 2);
    expect(Math.abs(farCorner.x)).toBeCloseTo(FAR, 2);
    expect(Math.abs(farCorner.y)).toBeCloseTo(FAR, 2);
    // near/far bit semantics of the corner index must hold
    expect(Math.abs(nearCorner.z)).toBeLessThan(Math.abs(farCorner.z));
  });

  test('AABB clip-space classification matches world-space expectations', () => {
    const viewProj = makeViewProj();
    const cases: [AABB, ClipState][] = [
      // fully inside
      [new AABB(new Vector3(-1, -1, -20), new Vector3(1, 1, -10)), ClipState.A_INSIDE_B],
      // straddles the near plane
      [new AABB(new Vector3(-0.1, -0.1, -2), new Vector3(0.1, 0.1, -0.5)), ClipState.CLIPPED],
      // straddles the far plane
      [new AABB(new Vector3(-1, -1, -150), new Vector3(1, 1, -50)), ClipState.CLIPPED],
      // fully in front of the near plane (between camera and near)
      [new AABB(new Vector3(-0.1, -0.1, -0.9), new Vector3(0.1, 0.1, -0.5)), ClipState.NOT_CLIPPED],
      // fully beyond the far plane
      [new AABB(new Vector3(-1, -1, -300), new Vector3(1, 1, -200)), ClipState.NOT_CLIPPED],
      // fully behind the camera
      [new AABB(new Vector3(-1, -1, 10), new Vector3(1, 1, 20)), ClipState.NOT_CLIPPED],
      // far off to the right
      [new AABB(new Vector3(100, -1, -20), new Vector3(110, 1, -10)), ClipState.NOT_CLIPPED]
    ];
    for (const [box, expected] of cases) {
      expect(box.getClipState(viewProj)).toBe(expected);
      expect(box.getClipStateMask(viewProj, 0xffff)).toBe(expected);
    }
  });

  test('frustum-based AABB classification agrees with clip-space classification', () => {
    const viewProj = makeViewProj();
    const frustum = new Frustum(viewProj);
    const boxes = [
      new AABB(new Vector3(-1, -1, -20), new Vector3(1, 1, -10)),
      new AABB(new Vector3(-0.1, -0.1, -2), new Vector3(0.1, 0.1, -0.5)),
      new AABB(new Vector3(-1, -1, -300), new Vector3(1, 1, -200)),
      new AABB(new Vector3(30, 30, -40), new Vector3(60, 60, -20))
    ];
    for (const box of boxes) {
      // Both test every plane on its own, so they agree exactly.
      expect(box.getClipStateWithFrustum(frustum)).toBe(box.getClipState(viewProj));
    }
  });
});

// Clip-space outside tests for the six planes, as homogeneous inequalities.
// Standard-Z clips depth to -w..w with the near plane at -w, reverse-Z to 0..w
// with the near plane at w.
const CLIP_PLANES: [number, (v: Vector4) => boolean][] = [
  [AABB.ClipLeft, (v) => v.x < -v.w],
  [AABB.ClipRight, (v) => v.x > v.w],
  [AABB.ClipBottom, (v) => v.y < -v.w],
  [AABB.ClipTop, (v) => v.y > v.w],
  [AABB.ClipFront, (v) => (REVERSE_Z ? v.z > v.w : v.z < -v.w)],
  [AABB.ClipBack, (v) => (REVERSE_Z ? v.z < 0 : v.z > v.w)]
];
const ALL_PLANES = 0x3f;

// Reference classification: transforms the eight corners explicitly and
// classifies the box against each plane selected by the mask.
function classifyCorners(box: AABB, m: Matrix4x4, mask: number): ClipState {
  const corners: Vector4[] = [];
  for (const x of [box.minPoint.x, box.maxPoint.x]) {
    for (const y of [box.minPoint.y, box.maxPoint.y]) {
      for (const z of [box.minPoint.z, box.maxPoint.z]) {
        corners.push(m.transformPoint(new Vector3(x, y, z), new Vector4()));
      }
    }
  }
  let crossed = false;
  for (const [bit, outside] of CLIP_PLANES) {
    if (!(mask & bit)) {
      continue;
    }
    const n = corners.filter(outside).length;
    if (n === corners.length) {
      return ClipState.NOT_CLIPPED;
    }
    if (n > 0) {
      crossed = true;
    }
  }
  return crossed ? ClipState.CLIPPED : ClipState.A_INSIDE_B;
}

type Rand = (a: number, b: number) => number;

function makeRand(seed: number): Rand {
  const rng = new PRNG(seed);
  return (a, b) => a + (b - a) * rng.get();
}

function randomBox(r: Rand, range: number, maxExtent: number) {
  const center = new Vector3(r(-range, range), r(-range, range), r(-range, range));
  const extents = new Vector3(r(0.05, maxExtent), r(0.05, maxExtent), r(0.05, maxExtent));
  return new AABB(Vector3.sub(center, extents), Vector3.add(center, extents));
}

function randomRotation(r: Rand) {
  const axis = new Vector3(r(-1, 1), r(-1, 1), r(-1, 1)).inplaceNormalize();
  return Matrix4x4.rotation(axis, r(0, Math.PI * 2));
}

// Rotated and translated orthographic projection; boxes from randomBox(r, 2, 1.5)
// cross every plane, depth included.
function randomOrtho(r: Rand) {
  const proj = Matrix4x4.scaling(new Vector3(r(0.2, 1), r(0.2, 1), r(0.05, 0.5)));
  proj.m03 = r(-1, 1);
  proj.m13 = r(-1, 1);
  proj.m23 = r(-0.5, 1);
  return Matrix4x4.multiply(proj, randomRotation(r));
}

// Perspective camera with a random pose; boxes from randomBox(r, 30, 10) are
// often partly or wholly behind the eye.
function randomPerspective(r: Rand) {
  const proj = Matrix4x4.perspective(r(0.5, 1.5), r(0.5, 2), r(0.1, 1), r(20, 200));
  const view = Matrix4x4.multiply(
    randomRotation(r),
    Matrix4x4.translation(new Vector3(r(-5, 5), r(-5, 5), r(-5, 5)))
  );
  return Matrix4x4.multiply(proj, view);
}

describe('clip-space AABB classification', () => {
  test('box crossing the left plane only through corner (min, min, max) is clipped', () => {
    const box = new AABB(new Vector3(0, 0, 0), new Vector3(1, 1, 1));
    // Corner (0,0,0) lands at x = -1.25 (outside left), corner (0,0,1) at x = -0.75 (inside).
    const m = new Matrix4x4([-0.5, 0.5, 0.1, 0, -0.5, -0.5, 0.1, 0, 0.5, 0, 0.2, 0, -1.25, 0, 0.25, 1]);
    expect(box.getClipState(m)).toBe(ClipState.CLIPPED);
    expect(box.getClipStateMask(m, AABB.ClipLeft)).toBe(ClipState.CLIPPED);
    expect(box.getClipStateWithFrustum(new Frustum(m))).toBe(ClipState.CLIPPED);
  });

  test.each([
    ['rotated orthographic', randomOrtho, 2, 1.5],
    ['perspective', randomPerspective, 30, 10]
  ] as const)(
    'matrix and frustum queries match an eight-corner classification (%s)',
    (_name, randomMatrix, range, maxExtent) => {
      const r = makeRand(35);
      for (let i = 0; i < 2000; i++) {
        const m = randomMatrix(r);
        const frustum = new Frustum(m);
        const box = randomBox(r, range, maxExtent);
        const expected = classifyCorners(box, m, ALL_PLANES);
        expect(box.getClipState(m)).toBe(expected);
        expect(box.getClipStateMask(m, ALL_PLANES)).toBe(expected);
        expect(box.getClipStateWithFrustum(frustum)).toBe(expected);
        const mask = CLIP_PLANES[i % CLIP_PLANES.length][0];
        const expectedMasked = classifyCorners(box, m, mask);
        expect(box.getClipStateMask(m, mask)).toBe(expectedMasked);
        expect(box.getClipStateWithFrustumMask(frustum, mask)).toBe(expectedMasked);
      }
    }
  );

  test('ClipFront selects the near plane and ClipBack the far plane', () => {
    const viewProj = makeViewProj();
    const frustum = new Frustum(viewProj);
    // between the eye and the near plane
    const nearBox = new AABB(new Vector3(-0.1, -0.1, -0.9), new Vector3(0.1, 0.1, -0.5));
    // beyond the far plane
    const farBox = new AABB(new Vector3(-1, -1, -300), new Vector3(1, 1, -200));
    for (const [box, cullBit, keepBit] of [
      [nearBox, AABB.ClipFront, AABB.ClipBack],
      [farBox, AABB.ClipBack, AABB.ClipFront]
    ] as const) {
      expect(box.getClipStateMask(viewProj, cullBit)).toBe(ClipState.NOT_CLIPPED);
      expect(box.getClipStateWithFrustumMask(frustum, cullBit)).toBe(ClipState.NOT_CLIPPED);
      expect(box.getClipStateMask(viewProj, keepBit)).toBe(ClipState.A_INSIDE_B);
      expect(box.getClipStateWithFrustumMask(frustum, keepBit)).toBe(ClipState.A_INSIDE_B);
    }
  });

  test('a copied frustum classifies boxes like the original', () => {
    const viewProj = makeViewProj();
    const frustum = new Frustum(viewProj);
    const copy = new Frustum(frustum);
    // Crosses the right plane (x = -z) with its center outside.
    const crossing = new AABB(new Vector3(9, -1, -11), new Vector3(12, 1, -9));
    expect(crossing.getClipStateWithFrustum(copy)).toBe(ClipState.CLIPPED);
    const r = makeRand(36);
    for (let i = 0; i < 500; i++) {
      const box = randomBox(r, 30, 10);
      expect(box.getClipStateWithFrustum(copy)).toBe(box.getClipStateWithFrustum(frustum));
    }
  });
});
