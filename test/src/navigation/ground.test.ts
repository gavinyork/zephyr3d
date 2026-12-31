import { Vector3 } from '@zephyr3d/base';
import { NavMeshVolume, Scene } from '@zephyr3d/scene';
import { bake, bakeHeights, box, canStand, expectRuns, loadNavigation, stage, standing } from './helpers';

beforeAll(loadNavigation);

describe('the ground', () => {
  test('lies where the floor is, at any height', async () => {
    for (const y of [0, 0.37, -2.13, 1.021]) {
      const { scene, floor, volume } = stage();
      floor.position.y = y - 0.5;
      await bake(volume);
      const { voxelHeight } = volume.getSettings();
      for (const [x, z] of [
        [0, 0],
        [7.3, -8.1],
        [-9, 9]
      ]) {
        const point = scene.navigation!.findNearestPoint(new Vector3(x, y, z))!;
        expect(Math.abs(point.y - y)).toBeLessThanOrEqual(voxelHeight * 0.5 + 1e-5);
      }
    }
  });

  test('ends a radius from walls and ledges', async () => {
    const { scene, volume } = stage();
    box(scene, [0, 1, 0], [2, 2, 2]);
    await bake(volume);
    // The floor goes from -10 to 10, the box from -1 to 1
    expectRuns(
      standing(scene, (t) => [t, 0, 0], -11, 11),
      [
        [-9.7, -1.3],
        [1.3, 9.7]
      ]
    );
    // On the box as well
    expectRuns(
      standing(scene, (t) => [t, 2, 0], -3, 3),
      [[-0.7, 0.7]]
    );
  });

  test('follows hills to within its voxels, and ends where they are too steep', async () => {
    const settings = new NavMeshVolume(new Scene()).getSettings();
    const tan = (degrees: number) => Math.tan((degrees * Math.PI) / 180);
    const scene = new Scene();
    const volume = new NavMeshVolume(scene);
    const hills = (x: number, z: number) => Math.sin(x * 0.5) * Math.cos(z * 0.4) * 1.5;
    volume.navMesh = await bakeHeights(hills, 10, settings);
    for (let i = 0; i < 100; i++) {
      const [x, z] = [((i * 7.3) % 18) - 9, ((i * 3.1) % 18) - 9];
      const point = scene.navigation!.findNearestPoint(new Vector3(x, hills(x, z), z))!;
      expect(Math.abs(point.y - hills(x, z))).toBeLessThan(settings.voxelSize * 2);
    }
    for (const [slope, polygons] of [
      [44, true],
      [46, false]
    ] as const) {
      const mesh = await bakeHeights((x) => x * tan(slope), 5, settings);
      expect(mesh.polygonCount > 0).toBe(polygons);
    }
    expect((await bakeHeights((x) => x * tan(46), 5, { ...settings, maxSlope: 50 })).polygonCount).not.toBe(
      0
    );
  });

  test('goes up steps but not up ledges', async () => {
    const run = async (step: number) => {
      const { scene, volume } = stage();
      for (let i = 1; i <= 5; i++) {
        box(scene, [i, (i * step) / 2, 0], [1, i * step, 4]);
      }
      box(scene, [7.5, 2.5 * step, 0], [4, 5 * step, 4]);
      await bake(volume);
      const path = scene.navigation!.findPath(new Vector3(-3, 0, 0), new Vector3(8, 5 * step, 0))!;
      return path.complete;
    };
    expect(await run(0.28)).toBe(true);
    expect(await run(0.4)).toBe(false);
  });

  test('needs room above it for the height of the characters', async () => {
    for (const [ceiling, free] of [
      [1.9, true],
      [1.7, false]
    ] as const) {
      const { scene, volume } = stage();
      box(scene, [0, ceiling + 0.5, 0], [4, 1, 4]);
      await bake(volume);
      expect(canStand(scene, 0, 0, 0)).toBe(free);
      expect(canStand(scene, 5, 0, 0)).toBe(true);
    }
  });

  test('passes doors as wide as the characters, and no narrower ones', async () => {
    for (const [width, open] of [
      [0.9, true],
      [0.5, false]
    ] as const) {
      const { scene, volume } = stage();
      const side = 10 - width / 2;
      box(scene, [0, 1.5, width / 2 + side / 2], [0.4, 3, side]);
      box(scene, [0, 1.5, -width / 2 - side / 2], [0.4, 3, side]);
      await bake(volume);
      const path = scene.navigation!.findPath(new Vector3(-5, 0, 3), new Vector3(5, 0, -3))!;
      expect(path.complete).toBe(open);
    }
  });

  test('has floors above each other, each with its own ground', async () => {
    const { scene, volume } = stage();
    box(scene, [0, 2.9, 0], [6, 0.2, 6]);
    await bake(volume);
    const nav = scene.navigation!;
    expect(nav.findNearestPoint(new Vector3(0, 0.5, 0))!.y).toBeCloseTo(0);
    expect(nav.findNearestPoint(new Vector3(0, 3.2, 0))!.y).toBeCloseTo(3);
    expect(nav.findPath(new Vector3(0, 0, 0), new Vector3(0, 3, 0))!.complete).toBe(false);
  });

  test('lies on whatever is large enough to stand on, wherever it is', async () => {
    const { scene, volume } = stage();
    const places: Vector3[] = [];
    // Steps on a wall, at all places between voxels and across the borders of tiles
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 5; j++) {
        const at = new Vector3(i * 3.63 - 7.3, 2, j * 3.57 - 7.1);
        box(scene, [at.x, 1.9, at.z], i % 2 ? [1.3, 0.2, 1] : [0.9, 0.2, 0.9]);
        places.push(at);
      }
    }
    await bake(volume);
    const searchExtent = new Vector3(0.1, 0.2, 0.1);
    const missing = places.filter((at) => !scene.navigation!.findNearestPoint(at, { searchExtent }));
    expect(missing.map((at) => `${at.x.toFixed(2)}, ${at.z.toFixed(2)}`)).toEqual([]);
  });

  test('ends at the edge of the volume without keeping away from it', async () => {
    const { scene, volume } = stage();
    volume.size = new Vector3(8, 8, 6);
    volume.position.x = 1;
    await bake(volume);
    expectRuns(
      standing(scene, (t) => [t, 0, 0], -11, 11),
      [[-3, 5]],
      0.11
    );
    expectRuns(
      standing(scene, (t) => [0, 0, t], -11, 11),
      [[-3, 3]],
      0.11
    );
    // Above and below it as well
    volume.position.y = 5;
    expect((await bake(volume)).polygonCount).toBe(0);
    volume.position.y = 3.95;
    expect((await bake(volume)).polygonCount).not.toBe(0);
    volume.position.y = -3.95;
    expect((await bake(volume)).polygonCount).not.toBe(0);
    volume.position.y = -5;
    expect((await bake(volume)).polygonCount).toBe(0);
  });
});
