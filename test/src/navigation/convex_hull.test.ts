import { convexHull } from '../../../libs/navigation/src/convex_hull';

/** Numbers that are the same in every run, from 0 to 1 */
function random(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

type Triangle = [number[], number[], number[]];

function triangles(hull: Float32Array) {
  const at = (i: number) => Array.from(hull.subarray(i * 3, i * 3 + 3));
  return Array.from(
    { length: hull.length / 9 },
    (_, i): Triangle => [at(i * 3), at(i * 3 + 1), at(i * 3 + 2)]
  );
}

const sub = (a: number[], b: number[]) => a.map((c, i) => c - b[i]);
const dot = (a: number[], b: number[]) => a.reduce((sum, c, i) => sum + c * b[i], 0);
const cross = (a: number[], b: number[]) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]
];

/** Checks that it is closed, faces outward and has all points inside; gives its volume */
function expectHull(points: Float32Array, hull: Float32Array) {
  const faces = triangles(hull);
  const edges = new Set<string>();
  for (const [a, b, c] of faces) {
    for (const [from, to] of [
      [a, b],
      [b, c],
      [c, a]
    ]) {
      const edge = `${from}|${to}`;
      expect(edges.has(edge)).toBe(false);
      edges.add(edge);
    }
    const normal = cross(sub(b, a), sub(c, a));
    const size = Math.hypot(...normal) || 1;
    let highest = -Infinity;
    for (let i = 0; i < points.length; i += 3) {
      highest = Math.max(highest, dot(normal, sub(Array.from(points.subarray(i, i + 3)), a)) / size);
    }
    expect(highest).toBeLessThan(1e-4);
  }
  edges.forEach((edge) => expect(edges.has(edge.split('|').reverse().join('|'))).toBe(true));
  return faces.reduce((sum, [a, b, c]) => sum + dot(a, cross(b, c)) / 6, 0);
}

test('the hull of random points is closed around all of them', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const next = random(seed);
    const points = new Float32Array(3 * (4 + Math.floor(next() * 60))).map(() => next() * 4 - 2);
    expect(expectHull(points, convexHull(points)!)).toBeGreaterThan(0);
  }
});

test('points in the faces, twice the same, and round shapes do not break it', () => {
  // A grid in a cube of 2, all but the corners in faces, edges or inside
  const grid: number[] = [];
  for (let i = 0; i < 125; i++) {
    grid.push((i % 5) / 2 - 1, (Math.floor(i / 5) % 5) / 2 - 1, Math.floor(i / 25) / 2 - 1);
  }
  const cube = new Float32Array([...grid, ...grid]);
  expect(expectHull(cube, convexHull(cube)!)).toBeCloseTo(8);
  const next = random(7);
  const sphere = new Float32Array(900);
  for (let i = 0; i < sphere.length; i += 3) {
    const [y, angle] = [next() * 2 - 1, next() * Math.PI * 2];
    const r = Math.sqrt(1 - y * y);
    sphere.set([r * Math.cos(angle), y, r * Math.sin(angle)], i);
  }
  const volume = expectHull(sphere, convexHull(sphere)!);
  expect(volume).toBeGreaterThan(3.9);
  expect(volume).toBeLessThan((4 / 3) * Math.PI);
});

test('there is none without a volume', () => {
  expect(convexHull(new Float32Array())).toBeNull();
  expect(convexHull(new Float32Array(30))).toBeNull();
  expect(convexHull(new Float32Array([0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0]))).toBeNull();
  expect(convexHull(new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1]))).toBeNull();
});
