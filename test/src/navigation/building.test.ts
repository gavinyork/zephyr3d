import { AABB, Vector3 } from '@zephyr3d/base';
import type { NavMeshData } from '@zephyr3d/scene';
import { NavMeshVolume, Scene } from '@zephyr3d/scene';
import { buildNavMesh, buildNavMeshFromTriangles } from '@zephyr3d/navigation';
import { bake, loadNavigation, stage, xyz } from './helpers';

beforeAll(loadNavigation);

describe('building', () => {
  const settings = new NavMeshVolume(new Scene()).getSettings();
  const wide = () => {
    const { scene, floor, volume } = stage();
    floor.scale.setXYZ(3, 1, 3);
    volume.size = new Vector3(56, 8, 56);
    return { scene, volume };
  };

  test('joins its tiles: ways go on from one to the next', async () => {
    const { scene, volume } = wide();
    const mesh = await bake(volume);
    expect(mesh.tiles.length).toBe(25);
    const nav = scene.navigation!;
    const path = nav.findPath(new Vector3(-27, 0, -26), new Vector3(26, 0, 27))!;
    expect(path.complete).toBe(true);
    expect(path.points.map(xyz)).toEqual([
      [-27, 0, -26],
      [26, 0, 27]
    ]);
    expect(nav.raycast(new Vector3(-27, 0, -26), new Vector3(26, 0, 27))!.hit).toBe(false);
  });

  test('tells how far it is, and stops when asked to', async () => {
    const { volume } = wide();
    const progress: number[] = [];
    await buildNavMesh(volume, { workers: 0, onProgress: (done, total) => progress.push(done, total) });
    expect(progress.slice(0, 4)).toEqual([1, 25, 2, 25]);
    expect(progress.slice(-2)).toEqual([25, 25]);
    const controller = new AbortController();
    const onProgress = jest.fn(() => controller.abort(new Error('Enough')));
    await expect(buildNavMesh(volume, { workers: 0, signal: controller.signal, onProgress })).rejects.toThrow(
      'Enough'
    );
    expect(onProgress).toHaveBeenCalledTimes(1);
  });

  test('gives the same tiles each time', async () => {
    const { volume } = wide();
    const bytes = (mesh: NavMeshData) => mesh.tiles.map((tile) => Buffer.from(tile.data).toString('base64'));
    expect(bytes(await bake(volume))).toEqual(bytes(await bake(volume)));
  });

  test('keeps no memory of what it built', async () => {
    const { scene, volume } = stage();
    volume.size = new Vector3(12, 8, 12);
    const { Raw } = await import('../../../libs/navigation/src/recast_bundle');
    await bake(volume);
    const size = () => Raw.Module.HEAPU8.byteLength;
    const before = size();
    for (let i = 0; i < 100; i++) {
      await bake(volume);
      scene.navigation!.findNearestPoint(new Vector3());
    }
    expect(size()).toBe(before);
  });

  test('takes triangles without a scene', async () => {
    const positions = new Float32Array([-5, 0, -5, -5, 0, 5, 5, 0, -5, 5, 0, 5]);
    const indices = new Uint32Array([0, 1, 2, 2, 1, 3]);
    const bounds = new AABB(new Vector3(-6, -1, -6), new Vector3(6, 3, 6));
    const build = (order: Uint32Array) =>
      buildNavMeshFromTriangles(positions, order, bounds, settings, { workers: 0 });
    expect((await build(indices)).polygonCount).not.toBe(0);
    // Seen from below
    expect((await build(indices.slice().reverse())).polygonCount).toBe(0);
  });

  test('refuses what can not work', async () => {
    const loose = new NavMeshVolume(new Scene());
    loose.remove();
    await expect(buildNavMesh(loose, { workers: 0 })).rejects.toThrow('in no scene');
    const { volume } = stage();
    volume.size = new Vector3(0, 5, 5);
    await expect(buildNavMesh(volume, { workers: 0 })).rejects.toThrow('empty');
  });
});
