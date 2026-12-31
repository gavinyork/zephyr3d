import { MemoryFS, Vector3 } from '@zephyr3d/base';
import {
  isZnav,
  NavMeshData,
  NavMeshVolume,
  readZnav,
  ResourceManager,
  Scene,
  SceneNode,
  writeZnav
} from '@zephyr3d/scene';
import { setApp } from '../../../libs/scene/src/app/api';
import { bake, loadNavigation, stage } from './helpers';

const VFS = new MemoryFS();
const resourceManager = new ResourceManager(VFS);
setApp({ engine: { VFS, resourceManager } } as any);

beforeAll(loadNavigation);

const settings = new NavMeshVolume(new Scene()).getSettings();

function sample() {
  return new NavMeshData({
    settings,
    boundsMin: [-5, -1, -5],
    boundsMax: [20.5, 3, 5],
    tiles: [
      { x: 0, z: 0, polygonCount: 3, data: new Uint8Array([1, 2, 3, 4, 5]) },
      { x: 2, z: 1, polygonCount: 1, data: new Uint8Array([6, 7]) },
      { x: 3, z: 1, polygonCount: 2, data: new Uint8Array([8, 9, 10, 11]) }
    ],
    sourceHash: '0badcafe'
  });
}

const plain = (mesh: NavMeshData) => ({
  settings: mesh.settings,
  boundsMin: mesh.boundsMin,
  boundsMax: mesh.boundsMax,
  sourceHash: mesh.sourceHash,
  tiles: mesh.tiles.map((tile) => ({ ...tile, data: Array.from(tile.data) }))
});

describe('a .znav file', () => {
  test('gives back the nav mesh that was written', () => {
    const mesh = sample();
    const file = writeZnav(mesh);
    expect([isZnav(file), file.byteLength % 4]).toEqual([true, 0]);
    const read = readZnav(file);
    expect(plain(read)).toEqual(plain(mesh));
    expect([read.polygonCount, read.byteLength]).toEqual([6, 11]);
    expect(read.tileWidth).toBeCloseTo(12.8);
    read.tiles.forEach((tile) => expect(tile.data.byteOffset % 4).toBe(0));
  });

  test('is refused when it is something else, newer or cut short', () => {
    expect(isZnav(new ArrayBuffer(4))).toBe(false);
    expect(() => readZnav(new TextEncoder().encode('{"type": "scene"}').buffer)).toThrow('Not a .znav');
    const file = writeZnav(sample());
    expect(() => readZnav(file.slice(0, 40))).toThrow('Truncated');
    expect(() => readZnav(file.slice(0, file.byteLength - 4))).toThrow('Truncated');
    new DataView(file).setUint32(4, 2, true);
    expect(() => readZnav(file)).toThrow('version 2');
  });
});

describe('a nav mesh volume', () => {
  async function copyOf(volume: NavMeshVolume) {
    const json = JSON.parse(JSON.stringify(await resourceManager.serializeObject(volume)));
    const scene = new Scene();
    return (await resourceManager.deserializeObject<NavMeshVolume>(scene.rootNode, json))!;
  }

  test('keeps its settings when saved', async () => {
    const volume = new NavMeshVolume(new Scene());
    volume.size = new Vector3(30, 6, 20);
    Object.assign(volume, {
      agentRadius: 0.5,
      agentHeight: 2.2,
      maxSlope: 30,
      stepHeight: 0.2,
      voxelSize: 0.25,
      source: 'meshes'
    });
    const copy = await copyOf(volume);
    expect([copy.size.x, copy.size.y, copy.size.z]).toEqual([30, 6, 20]);
    expect([copy.voxelSize, copy.source, copy.navMesh]).toEqual([0.25, 'meshes', null]);
    const { agentRadius, agentHeight, maxSlope, stepHeight } = copy;
    [agentRadius, agentHeight, maxSlope, stepHeight].forEach((value, i) =>
      expect(value).toBeCloseTo([0.5, 2.2, 30, 0.2][i])
    );
    expect(copy.scene!.navMeshVolumes[0] === copy).toBe(true);
    const untouched = await copyOf(new NavMeshVolume(new Scene()));
    expect(untouched.getSettings()).toEqual(settings);
    expect(untouched.source).toBe('colliders');
  });

  test('keeps the file of its nav mesh, and ways are found on it after loading', async () => {
    const { scene, volume } = stage();
    await VFS.writeFile('/nav/level.znav', writeZnav(await bake(volume)), { create: true });
    const mesh = await resourceManager.fetchNavMesh('/nav/level.znav');
    expect(await resourceManager.fetchNavMesh('/nav/level.znav')).toBe(mesh);
    volume.navMesh = mesh;
    const copy = await copyOf(volume);
    expect(copy.navMesh === mesh).toBe(true);
    const [from, to] = [new Vector3(-8, 0, -8), new Vector3(8, 0, 7)];
    const path = copy.scene!.navigation!.findPath(from, to)!;
    expect(path).toEqual(scene.navigation!.findPath(from, to));
    expect(path.complete).toBe(true);
  });

  test('has none when the file is missing or broken, and says so', async () => {
    const { volume } = stage();
    await VFS.writeFile('/nav/gone.znav', writeZnav(sample()), { create: true });
    await VFS.writeFile('/nav/broken.znav', new ArrayBuffer(64), { create: true });
    await expect(resourceManager.fetchNavMesh('/nav/broken.znav')).rejects.toThrow('Not a .znav');
    volume.navMesh = await resourceManager.fetchNavMesh('/nav/gone.znav');
    const json = await resourceManager.serializeObject(volume);
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    for (const file of ['/nav/broken.znav', '/nav/missing.znav']) {
      const text = JSON.stringify(json).replace('/nav/gone.znav', file);
      expect(text).toContain(file);
      const copy = await resourceManager.deserializeObject<NavMeshVolume>(
        new Scene().rootNode,
        JSON.parse(text)
      );
      expect(copy!.navMesh).toBeNull();
      expect(error).toHaveBeenLastCalledWith(expect.stringContaining(file));
    }
    error.mockRestore();
  });
});

test('nodes keep whether they can be walked on', async () => {
  const scene = new Scene();
  const save = async (node: SceneNode) => {
    const json = JSON.stringify(await resourceManager.serializeObject(node));
    return {
      json,
      copy: await resourceManager.deserializeObject<SceneNode>(scene.rootNode, JSON.parse(json))
    };
  };
  const node = new SceneNode(scene);
  expect((await save(node)).json).not.toContain('Walkability');
  node.walkability = 'unwalkable';
  expect((await save(node)).copy!.walkability).toBe('unwalkable');
});

test('a volume is listed in the scene it is in', () => {
  const [scene, other] = [new Scene(), new Scene()];
  const volume = new NavMeshVolume(scene);
  expect([volume.isNavMeshVolume(), new SceneNode(scene).isNavMeshVolume()]).toEqual([true, false]);
  expect(scene.navMeshVolumes).toEqual([volume]);
  const group = new SceneNode(scene);
  volume.parent = group;
  expect(scene.navMeshVolumes).toEqual([volume]);
  group.remove();
  expect(scene.navMeshVolumes).toEqual([]);
  new NavMeshVolume(other);
  expect([scene.navMeshVolumes.length, other.navMeshVolumes.length]).toEqual([0, 1]);
});

test('its box follows its node, along the axes of the world', () => {
  const volume = new NavMeshVolume(new Scene());
  volume.size = new Vector3(4, 2, 6);
  volume.position.setXYZ(1, 2, 3);
  volume.scale.setXYZ(2, 1, 1);
  const { minPoint: min, maxPoint: max } = volume.getWorldBounds();
  expect([min.x, min.y, min.z, max.x, max.y, max.z]).toEqual([-3, 1, 0, 5, 3, 6]);
});
