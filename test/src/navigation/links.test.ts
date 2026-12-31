import type { NavLink, Scene } from '@zephyr3d/scene';
import { NavMeshVolume, SceneNode } from '@zephyr3d/scene';
import { bake, box, gap, ground, link, loadNavigation, run, stage, v3, walker, watch, xyz } from './helpers';

beforeAll(loadNavigation);

const [LEFT, RIGHT] = [v3(-6, 0, 0), v3(6, 0, 0)];

function reaches(scene: Scene, from = LEFT, to = RIGHT, areaCosts?: Record<string, number>) {
  return scene.navigation!.findPath(from, to, { areaCosts })!.complete;
}

function linksOn(scene: Scene, from = LEFT, to = RIGHT, areaCosts?: Record<string, number>): NavLink[] {
  const path = scene.navigation!.findPath(from, to, { areaCosts })!;
  expect(path.complete).toBe(true);
  return path.links.map((crossed) => crossed.link);
}

describe('a link', () => {
  test('joins what is apart, both ways unless told otherwise', async () => {
    const { scene, volume } = gap();
    await bake(volume);
    expect(reaches(scene)).toBe(false);
    const jump = link(scene, [-1.4, 0, 3], [1.4, 0, 3]);
    expect(scene.navigation!.isLinkConnected(jump)).toBe(true);
    const there = scene.navigation!.findPath(LEFT, RIGHT)!;
    expect(there.complete).toBe(true);
    expect(there.links).toEqual([{ link: jump, index: 1 }]);
    expect(there.points.map(xyz)).toEqual([
      [-6, 0, 0],
      [-1.4, 0, 3],
      [1.4, 0, 3],
      [6, 0, 0]
    ]);
    expect(there.length).toBeCloseTo(2 * Math.hypot(4.6, 3) + 2.8, 2);
    const back = scene.navigation!.findPath(RIGHT, LEFT)!;
    expect(back.points.map(xyz)).toEqual(there.points.map(xyz).reverse());
    expect(back.links).toEqual([{ link: jump, index: 1 }]);
    jump.twoWay = false;
    expect([reaches(scene), reaches(scene, RIGHT, LEFT)]).toEqual([true, false]);
  });

  test('works from now on when it is moved, turned off, hidden or removed', async () => {
    const { scene, volume } = gap();
    await bake(volume);
    const platform = new SceneNode(scene);
    const jump = link(scene, [-1.4, 0, 0], [1.4, 0, 0]);
    jump.parent = platform;
    const { navigation } = scene;
    const state = () => [navigation!.isLinkConnected(jump), reaches(scene)];
    expect(state()).toEqual([true, true]);
    platform.position.y = 5;
    expect(state()).toEqual([false, false]);
    platform.position.setXYZ(0, 0, -4);
    expect(state()).toEqual([true, true]);
    expect(xyz(navigation!.findPath(LEFT, RIGHT)!.points[1])).toEqual([-1.4, 0, -4]);
    jump.enabled = false;
    // Its ends are still in place, for when it is turned on again
    expect(state()).toEqual([true, false]);
    jump.enabled = true;
    platform.showState = 'hidden';
    expect(reaches(scene)).toBe(false);
    platform.showState = 'visible';
    expect(state()).toEqual([true, true]);
    jump.remove();
    expect(state()).toEqual([false, false]);
    link(scene, [-1.4, 0, 0], [1.4, 0, 0]);
    expect(reaches(scene)).toBe(true);
    // The nav mesh is as it was, links are not built into it
    volume.navMesh = null;
    await bake(volume);
    expect(reaches(scene)).toBe(true);
  });

  test('is put on the ground around its ends, on the floor they are on', async () => {
    const { scene, volume } = gap(3);
    await bake(volume);
    const ladder = link(scene, [-0.9, 0.3, 0], [0.9, 2.8, 0]);
    const { points } = scene.navigation!.findPath(LEFT, v3(6, 3, 0))!;
    const [start, end] = points.slice(1, 3);
    expect([start.y, end.y].map((y) => +y.toFixed(2))).toEqual([0, 3]);
    expect(Math.abs(start.x + 1.3)).toBeLessThan(0.1);
    expect(Math.abs(end.x - 1.3)).toBeLessThan(0.15);
    ladder.end = v3(1.4, 0, 0);
    expect(scene.navigation!.isLinkConnected(ladder)).toBe(false);
    ladder.end = v3(-0.9, 0, 0.05);
    expect(scene.navigation!.isLinkConnected(ladder)).toBe(false);
  });

  test('reaches from tile to tile, but not over one', async () => {
    const { scene, volume } = stage();
    volume.voxelSize = 0.05;
    box(scene, [0, 1, 0], [0.6, 2, 24]);
    await bake(volume);
    // Tiles are 6.4 wide from -12
    const door = link(scene, [-1, 0, 7], [1, 0, 7]);
    expect(linksOn(scene)).toEqual([door]);
    expect(linksOn(scene, RIGHT, LEFT)).toEqual([door]);
    door.start = v3(-5, 0, 0);
    door.end = v3(6, 0, 7);
    expect(linksOn(scene)).toEqual([door]);
    door.start = v3(-7, 0, 0);
    expect([scene.navigation!.isLinkConnected(door), reaches(scene)]).toEqual([false, false]);
  });

  test('is taken when it is worth it, by whom it lets', async () => {
    const { scene, volume } = stage();
    box(scene, [0, 1, 0], [1, 2, 10]);
    await bake(volume);
    const door = link(scene, [-1, 0, 0], [1, 0, 0], { area: 'door' });
    const window = link(scene, [-1, 0, 2], [1, 0, 2], { area: 'window', cost: 1.5 });
    expect(linksOn(scene)).toEqual([door]);
    door.cost = 4;
    expect(linksOn(scene)).toEqual([window]);
    window.cost = 20;
    door.cost = 20;
    expect(linksOn(scene)).toEqual([]);
    expect(linksOn(scene, LEFT, RIGHT, { door: 0.5 })).toEqual([door]);
    expect(linksOn(scene, LEFT, RIGHT, { door: 2, window: 0.1 })).toEqual([window]);
    door.cost = 1;
    window.cost = 1.1;
    expect(linksOn(scene, LEFT, RIGHT, { door: Infinity })).toEqual([window]);
    expect(linksOn(scene, LEFT, RIGHT, { door: Infinity, window: Infinity })).toEqual([]);
  });

  test('shares names and costs with the ground', async () => {
    const { scene, volume } = gap();
    ground(scene, [-3, 0, 5], [2, 2, 2], { area: 'water', cost: 4 });
    await bake(volume);
    const ferry = link(scene, [-1.4, 0, 0], [1.4, 0, 0], { area: 'water', cost: 7 });
    expect(linksOn(scene)).toEqual([ferry]);
    expect(reaches(scene, LEFT, RIGHT, { water: Infinity })).toBe(false);
    expect(reaches(scene, LEFT, v3(-3, 0, 5), { water: 1 })).toBe(true);
  });

  test('more than one on the way', async () => {
    const { scene, volume } = stage();
    for (const x of [-4, 0, 4]) {
      box(scene, [x, 1, 0], [0.4, 2, 24]);
    }
    await bake(volume);
    const doors = [-4, 0, 4].map((x, i) => link(scene, [x - 0.6, 0, i], [x + 0.6, 0, i]));
    // Right after another, without a step on the ground in between
    const path = scene.navigation!.findPath(LEFT, RIGHT)!;
    expect(path.links).toEqual(doors.map((door, i) => ({ link: door, index: i * 2 + 1 })));
    path.links.forEach(({ link: door, index }) => {
      expect(xyz(path.points[index])).toEqual(xyz(door.start));
      expect(xyz(path.points[index + 1])).toEqual(xyz(door.end));
    });
    expect(linksOn(scene, RIGHT, LEFT)).toEqual([...doors].reverse());
    doors[1].end = v3(3.4, 0, 2);
    expect(linksOn(scene)).toEqual(doors);
    doors[1].enabled = false;
    const short = scene.navigation!.findPath(LEFT, RIGHT)!;
    expect(short.complete).toBe(false);
    expect(Math.abs(short.points.at(-1)!.x)).toBeLessThan(0.7);
  });

  test('straight lines and random points do not lead over it', async () => {
    const { scene, volume } = gap();
    await bake(volume);
    link(scene, [-1.4, 0, 0], [1.4, 0, 0]);
    expect(scene.navigation!.raycast(LEFT, RIGHT)!.hit).toBe(true);
    for (let i = 0; i < 30; i++) {
      expect(scene.navigation!.findRandomPoint(LEFT, 14)!.x).toBeLessThan(0);
    }
    // Nor is it ground itself
    expect(scene.navigation!.findNearestPoint(v3(0, 0, 0), { searchExtent: v3(0.3, 1, 0.3) })).toBeNull();
  });

  test('a hundred kinds of them are more than there is room for', async () => {
    const { scene, volume } = gap();
    await bake(volume);
    const said = jest.spyOn(console, 'error').mockImplementation(() => {});
    for (let i = 0; i < 100; i++) {
      link(scene, [-1.4, 0, i / 10 - 5], [1.4, 0, i / 10 - 5], { cost: 1 + i / 100 });
    }
    expect(reaches(scene)).toBe(true);
    expect(said.mock.calls.flat().join()).toContain('too many kinds');
    said.mockRestore();
  });
});

test('who is on a way goes on while links elsewhere change', async () => {
  const { scene, volume } = gap();
  await bake(volume);
  link(scene, [-1.4, 0, 0], [1.4, 0, 0]);
  const other = link(scene, [-1.4, 0, 6], [1.4, 0, 6]);
  const { agent, node } = walker(scene, [-6, 0, 0]);
  const move = watch(agent.moveTo(RIGHT));
  await run(scene, 0.3);
  const { path } = agent;
  let last = node.position.x;
  let slowest = Infinity;
  for (let i = 0; i < 40; i++) {
    other.enabled = i % 2 === 0;
    other.position.z = (i % 5) * 0.1;
    await run(scene, 0.001);
    slowest = Math.min(slowest, node.position.x - last);
    last = node.position.x;
  }
  expect(agent.path).toBe(path);
  expect(slowest).toBeGreaterThan(0.02);
  await run(scene, 6, () => !!move.result);
  expect(move.result).toBe('reached');
});

test('two nav meshes have their own links', async () => {
  const { scene, volume } = gap();
  volume.size = v3(12, 8, 24);
  volume.position.x = 6;
  const left = new NavMeshVolume(scene);
  left.size = v3(12, 8, 24);
  left.position.x = -6;
  await bake(volume);
  await bake(left);
  const inside = link(scene, [-8, 0, 0], [-4, 0, 0]);
  const between = link(scene, [-1.4, 0, 0], [1.4, 0, 0]);
  expect([inside, between].map((l) => scene.navigation!.isLinkConnected(l))).toEqual([true, false]);
});
