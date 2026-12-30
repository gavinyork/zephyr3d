import { Vector3 } from '@zephyr3d/base';
import type { NavPath } from '@zephyr3d/scene';
import { getNavigationWorldFactory, NavMeshVolume, Scene, setNavigationWorldFactory } from '@zephyr3d/scene';
import { bake, box, loadNavigation, stage, turn, xyz } from './helpers';

beforeAll(loadNavigation);

/** Checks what holds for every way: its ends, its length, and that one can walk along it */
function expectWalkable(scene: Scene, path: NavPath) {
  const nav = scene.navigation!;
  let length = 0;
  for (let i = 1; i < path.points.length; i++) {
    const [from, to] = [path.points[i - 1], path.points[i]];
    length += Vector3.distance(from, to);
    for (let step = 1; step < 20; step++) {
      const at = Vector3.lerp(from, to, step / 20);
      const ground = nav.findNearestPoint(at)!;
      expect(Math.hypot(ground.x - at.x, ground.z - at.z)).toBeLessThan(1e-3);
    }
  }
  expect(path.length).toBeCloseTo(length);
}

describe('a way', () => {
  test('goes straight where nothing is in between, and around what is', async () => {
    const { scene, volume } = stage();
    box(scene, [0, 1, 0], [1, 2, 10]);
    await bake(volume);
    const nav = scene.navigation!;
    const straight = nav.findPath(new Vector3(-5, 0.4, -5), new Vector3(-5, 0, 6))!;
    expect(straight.points.map(xyz)).toEqual([
      [-5, 0, -5],
      [-5, 0, 6]
    ]);
    expect([straight.complete, straight.length]).toEqual([true, expect.closeTo(11)]);

    const around = nav.findPath(new Vector3(-5, 0, 1), new Vector3(5, 0, 1))!;
    expect(around.complete).toBe(true);
    expect(around.points.length).toBeGreaterThan(2);
    expectWalkable(scene, around);
    // Around the nearer end of the wall, at (±0.5, 5), a radius away from it
    around.points.slice(1, -1).forEach((p) => expect([p.z > 5, p.z < 5.6]).toEqual([true, true]));
    const shortest = 2 * Math.hypot(4.5, 4) + 1;
    expect(around.length).toBeGreaterThan(shortest);
    expect(around.length).toBeLessThan(shortest + 0.6);
  });

  test('leads as near as possible to what can not be reached', async () => {
    const { scene, volume } = stage();
    box(scene, [5, 1, 0], [4, 2, 4]);
    await bake(volume);
    const path = scene.navigation!.findPath(new Vector3(-5, 0, 0), new Vector3(5, 2, 0))!;
    expect(path.complete).toBe(false);
    expect(path.points.at(-1)!.x).toBeCloseTo(2.7, 0);
    expect(path.points.at(-1)!.y).toBeCloseTo(0);
    expectWalkable(scene, path);
  });

  test('is none without a nav mesh around the start and the end', async () => {
    const { scene, volume } = stage();
    const nav = scene.navigation!;
    const [here, there, off] = [new Vector3(-5, 0, 0), new Vector3(5, 0, 0), new Vector3(0, 0, 40)];
    expect(nav.findPath(here, there)).toBeNull();
    await bake(volume);
    expect(nav.findPath(here, there)).not.toBeNull();
    expect(nav.findPath(here, off)).toBeNull();
    expect(nav.findPath(off, there)).toBeNull();
    expect(nav.findPath(here, new Vector3(5, NaN, 0))).toBeNull();
  });

  test('stays on the ground over ramps', async () => {
    const { scene, volume } = stage();
    // A ramp up to a platform at 2
    const ramp = box(scene, [0, 1, 0], [Math.hypot(6, 2), 0.2, 3]);
    turn(ramp, new Vector3(0, 0, 1), (Math.atan2(2, 6) * 180) / Math.PI);
    box(scene, [5.5, 1.05, 0], [5.2, 2.1, 3]);
    await bake(volume);
    const nav = scene.navigation!;
    const path = nav.findPath(new Vector3(-8, 0, 0), new Vector3(6, 2.1, 0))!;
    expect(path.complete).toBe(true);
    expect(path.points.at(-1)!.y).toBeCloseTo(2.1, 1);
    // Straight up the ramp too, and not under it
    const ray = nav.raycast(new Vector3(-8, 0, 0), new Vector3(6, 2.1, 0))!;
    expect(ray.hit).toBe(false);
    expect(ray.point.y).toBeCloseTo(2.1, 1);
    expect(ray.distance).toBeCloseTo(14);
    // From beside it one walks past below
    expect(nav.raycast(new Vector3(0, 0, -5), new Vector3(-8, 0, -5))!.point.y).toBeCloseTo(0);
  });

  test('can be very long', async () => {
    const scene = new Scene();
    const count = 150;
    box(scene, [count / 2, -0.5, 0], [count, 1, 6]);
    for (let i = 1; i < count; i++) {
      // Walls with a gap at either end in turn
      box(scene, [i, 1, i % 2 ? 1 : -1], [0.1, 2, 6]);
    }
    const volume = new NavMeshVolume(scene);
    volume.position.x = count / 2;
    volume.size = new Vector3(count, 6, 8);
    await bake(volume);
    const path = scene.navigation!.findPath(new Vector3(0.5, 0, 0), new Vector3(count - 0.5, 0, 0))!;
    expect(path.complete).toBe(true);
    expect(path.points.length).toBeGreaterThan(256);
    expect(path.length).toBeGreaterThan(count * 3);
    expectWalkable(scene, path);
  });
});

describe('a point', () => {
  test('is the nearest one on the nav mesh, no further than asked for', async () => {
    const { scene, volume } = stage();
    await bake(volume);
    const nav = scene.navigation!;
    expect(xyz(nav.findNearestPoint(new Vector3(3, 1.5, 4)))).toEqual([3, 0, 4]);
    const beside = new Vector3(10.2, 0, 1);
    expect(nav.findNearestPoint(beside)!.x).toBeCloseTo(9.7);
    expect(nav.findNearestPoint(beside, { searchExtent: new Vector3(0.4, 1, 0.4) })).toBeNull();
    expect(nav.findNearestPoint(new Vector3(14, 0, 1))).toBeNull();
    const far = { searchExtent: new Vector3(5, 1, 5) };
    expect(nav.findNearestPoint(new Vector3(14, 0, 1), far)!.x).toBeCloseTo(9.7);
  });

  test('is on the ground below rather than on something further to the side', async () => {
    const { scene, volume } = stage();
    // Its nav mesh goes across the corner below the point, so that its box is around it
    const plate = box(scene, [2, 1, 2], [9, 0.2, 2]);
    turn(plate, new Vector3(0, 1, 0), 45);
    await bake(volume);
    const nav = scene.navigation!;
    const at = new Vector3(-0.2, 1.3, -0.4);
    const found = nav.findNearestPoint(at, { searchExtent: new Vector3(0.2, 2, 0.2) })!;
    expect(xyz(found)).toEqual([-0.2, 0, -0.4]);
  });

  test('is anywhere within a radius when random, and can be reached', async () => {
    const { scene, volume } = stage();
    box(scene, [0, 1, 0], [1, 2, 30]);
    await bake(volume);
    const nav = scene.navigation!;
    const center = new Vector3(-2, 0, 0);
    for (const radius of [0.5, 3]) {
      const points = Array.from({ length: 1000 }, () => nav.findRandomPoint(center, radius)!);
      points.forEach((p) => {
        expect(Vector3.distance(p, center)).toBeLessThanOrEqual(radius + 1e-3);
        expect([p.x < -0.79, p.y]).toEqual([true, expect.closeTo(0)]);
      });
      // As many on one side as on the other, and in the outer half of the area as in the inner one
      const share = (where: (p: Vector3) => boolean) => points.filter(where).length / points.length;
      expect(Math.abs(share((p) => p.z > 0) - 0.5)).toBeLessThan(0.08);
      if (radius < 1) {
        expect(Math.abs(share((p) => p.x < center.x) - 0.5)).toBeLessThan(0.08);
        const half = radius * Math.SQRT1_2;
        expect(Math.abs(share((p) => Vector3.distance(p, center) < half) - 0.5)).toBeLessThan(0.08);
      }
    }
    expect(nav.findRandomPoint(new Vector3(0, 0, 30), 3)).toBeNull();
  });
});

test('walking straight ahead ends at the first edge', async () => {
  const { scene, volume } = stage();
  box(scene, [0, 1, 0], [1, 2, 10]);
  await bake(volume);
  const nav = scene.navigation!;
  const free = nav.raycast(new Vector3(-5, 0, 0), new Vector3(-5, 0, 5))!;
  expect([free.hit, xyz(free.point), free.normal]).toEqual([false, [-5, 0, 5], null]);
  expect(free.distance).toBeCloseTo(5);
  const wall = nav.raycast(new Vector3(-5, 0, 1), new Vector3(5, 0, 1))!;
  expect([wall.hit, xyz(wall.normal)]).toEqual([true, [-1, 0, 0]]);
  expect(wall.point.x).toBeCloseTo(-0.8);
  expect(wall.distance).toBeCloseTo(4.2);
  expect(nav.raycast(new Vector3(0, 0, 40), new Vector3())).toBeNull();
});

describe('nav meshes of several volumes', () => {
  /** A wall with a door of 1.2 in the middle, for characters of two sizes */
  async function twoSizes() {
    const { scene, volume: small } = stage();
    box(scene, [0, 1.5, 5.6], [0.4, 3, 10]);
    box(scene, [0, 1.5, -5.6], [0.4, 3, 10]);
    const large = new NavMeshVolume(scene);
    large.size = small.size;
    large.agentRadius = 0.8;
    await bake(small);
    await bake(large);
    return { scene, small, large };
  }
  const [from, to] = [new Vector3(-5, 0, 0), new Vector3(5, 0, 0)];

  test('are chosen by who asks', async () => {
    const { scene, small, large } = await twoSizes();
    const nav = scene.navigation!;
    const passes = (options?: Parameters<typeof nav.findPath>[2]) =>
      nav.findPath(from, to, options)!.complete;
    expect(passes({ agentRadius: 0.3 })).toBe(true);
    expect(passes({ agentRadius: 0.1 })).toBe(true);
    // The smallest it fits
    expect(passes({ agentRadius: 0.5 })).toBe(false);
    expect(passes({ agentRadius: 0.8 })).toBe(false);
    // None does, so the largest there is
    expect(passes({ agentRadius: 2 })).toBe(false);
    expect(passes({ volume: small })).toBe(true);
    expect(passes({ volume: large })).toBe(false);
    // Any that leads there
    expect(passes()).toBe(true);
    // Also with the other one first
    small.remove();
    small.parent = scene.rootNode;
    expect(scene.navMeshVolumes).toEqual([large, small]);
    expect(passes()).toBe(true);
  });

  test('can be replaced and taken away at any time', async () => {
    const { scene, small, large } = await twoSizes();
    const nav = scene.navigation!;
    expect(nav.findPath(from, to)!.complete).toBe(true);
    small.navMesh = null;
    expect(nav.findPath(from, to)!.complete).toBe(false);
    large.remove();
    expect(nav.findPath(from, to)).toBeNull();
    large.parent = scene.rootNode;
    expect(nav.findPath(from, to)!.complete).toBe(false);
    box(scene, [0, 0, 0], [30, 0.2, 30]);
    await bake(large);
    expect(nav.findNearestPoint(from)!.y).toBeCloseTo(0.1, 1);
  });
});

test('one that can not be used is told of once and left out', async () => {
  const { scene, volume } = stage();
  const mesh = await bake(volume);
  mesh.tiles[0].data.fill(0, 0, 4);
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const nav = scene.navigation!;
  expect([nav.findNearestPoint(new Vector3()), nav.findNearestPoint(new Vector3())]).toEqual([null, null]);
  expect(error.mock.calls).toEqual([[expect.stringMatching(/can not be used.*build it again/)]]);
  error.mockRestore();
});

test('a scene has navigation once it is loaded, until it is disposed', async () => {
  const factory = getNavigationWorldFactory();
  setNavigationWorldFactory(null);
  const { scene, volume } = stage();
  expect(scene.navigation).toBeNull();
  setNavigationWorldFactory(factory);
  const nav = scene.navigation!;
  expect([nav.scene, scene.navigation]).toEqual([scene, nav]);
  await bake(volume);
  expect(nav.findNearestPoint(new Vector3())).not.toBeNull();
  scene.dispose();
  expect([nav.disposed, scene.navigation, nav.findNearestPoint(new Vector3())]).toEqual([true, null, null]);
});
