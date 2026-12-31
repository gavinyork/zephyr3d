import type { NavMeshData, Scene } from '@zephyr3d/scene';
import { readZnav, writeZnav } from '@zephyr3d/scene';
import { getNavMeshShape, isNavMeshUpToDate } from '@zephyr3d/navigation';
import {
  bake,
  box,
  canStand,
  expectRuns,
  ground,
  loadNavigation,
  run,
  stage,
  standing,
  turn,
  v3,
  walker,
  watch
} from './helpers';

beforeAll(loadNavigation);

const [LEFT, RIGHT] = [v3(-5, 0, 0), v3(5, 0, 0)];

function lengthTo(scene: Scene, areaCosts?: Record<string, number>) {
  const path = scene.navigation!.findPath(LEFT, RIGHT, { areaCosts })!;
  expect(path.complete).toBe(true);
  return path.length;
}

/** How much of the ground is of each kind, seen from above; the ordinary comes first */
function amounts(navMesh: NavMeshData) {
  const { positions: p, indices, areas } = getNavMeshShape(navMesh);
  const sums = [0, ...navMesh.areas.map(() => 0)];
  for (let i = 0; i < areas.length; i++) {
    const [a, b, c] = [0, 1, 2].map((corner) => indices[i * 3 + corner] * 3);
    sums[areas[i]] += ((p[b + 2] - p[a + 2]) * (p[c] - p[a]) - (p[b] - p[a]) * (p[c + 2] - p[a + 2])) / 2;
  }
  return sums;
}

describe('ground that costs more', () => {
  test('is walked around if that is cheaper, but not left out', async () => {
    const { scene, volume } = stage();
    const mud = ground(scene, [0, 0, 0], [4, 2, 10], { area: 'mud', cost: 1.2 });
    const navMesh = await bake(volume);
    expect(navMesh.areas).toEqual([{ name: 'mud', cost: 1.2 }]);
    expect(lengthTo(scene)).toBeCloseTo(10, 1);
    // Around the end of it, which lies a radius further out
    const around = 2 * Math.hypot(2.7, 5.3) + 4.6;
    mud.cost = 10;
    await bake(volume);
    expect(Math.abs(lengthTo(scene) - around)).toBeLessThan(0.4);
    // Whom it costs less, or who may not enter it at all
    expect(lengthTo(scene, { mud: 1 })).toBeCloseTo(10, 1);
    expect(lengthTo(scene, { water: 1 })).toBeGreaterThan(14);
    expect(Math.abs(lengthTo(scene, { mud: Infinity }) - around)).toBeLessThan(0.4);
    const inside = v3(0, 0, 0);
    expect(scene.navigation!.findPath(LEFT, inside)!.complete).toBe(true);
    // Without the size of what may be far from it there is no ground around
    expect(scene.navigation!.findPath(LEFT, inside, { areaCosts: { mud: Infinity } })).toBeNull();
    expect(canStand(scene, 0, 0, 0)).toBe(true);
  });

  test('a road is worth going out of the way for', async () => {
    const { scene, volume } = stage();
    box(scene, [0, 1, 0], [1, 2, 10]);
    const sides = async () => {
      await bake(volume);
      const { points } = scene.navigation!.findPath(v3(-5, 0, -1), v3(5, 0, -1))!;
      return points.slice(1, -1).map((p) => Math.sign(p.z));
    };
    expect(new Set(await sides())).toEqual(new Set([-1]));
    ground(scene, [0, 0, 5], [12, 2, 10], { cost: 0.2 });
    expect((await sides()).at(-1)).toBe(1);
  });

  test('agents keep to the way found, each by what the ground costs it', async () => {
    const { scene, volume } = stage();
    ground(scene, [0, 0, 0], [4, 2, 10], { area: 'mud', cost: 10 });
    await bake(volume);
    const clean = walker(scene, [-5, 0, -1]);
    const swine = walker(scene, [-5, 0, 1], { areaCosts: { mud: 1 } });
    const moves = [watch(clean.agent.moveTo(v3(5, 0, -1))), watch(swine.agent.moveTo(v3(5, 0, 1)))];
    let [cleanIn, swineIn] = [0, 0];
    const isIn = ({ x, z }: { x: number; z: number }) => Math.abs(x) < 2.1 && Math.abs(z) < 5.1;
    await run(
      scene,
      12,
      () => moves.every((move) => move.result),
      () => {
        cleanIn += +isIn(clean.node.position);
        swineIn += +isIn(swine.node.position);
      }
    );
    expect(moves.map((move) => move.result)).toEqual(['reached', 'reached']);
    expect(cleanIn).toBe(0);
    expect(swineIn).toBeGreaterThan(50);
  });

  test('one that is told of other costs looks for another way', async () => {
    const { scene, volume } = stage();
    ground(scene, [2, 0, 0], [4, 2, 10], { area: 'mud' });
    await bake(volume);
    const { node, agent } = walker(scene, [-8, 0, 0], { areaCosts: { mud: 1 } });
    const move = watch(agent.moveTo(v3(8, 0, 0)));
    await run(scene, 0.5);
    expect(agent.path!.length).toBeCloseTo(16, 1);
    agent.areaCosts = { mud: Infinity };
    let widest = 0;
    await run(
      scene,
      12,
      () => !!move.result,
      () => (widest = Math.max(widest, Math.abs(node.position.z)))
    );
    expect([move.result, widest > 5]).toEqual(['reached', true]);
  });
});

describe('where one may not walk', () => {
  test('there is a hole, as wide as the box and one radius', async () => {
    const { scene, volume } = stage();
    const pit = ground(scene, [0, 0, 0], [4, 2, 4], { walkable: false });
    const navMesh = await bake(volume);
    expect(navMesh.areas).toEqual([]);
    const along = () => standing(scene, (t) => [t, 0, 0], -10, 10);
    expectRuns(along(), [
      [-9.7, -2.3],
      [2.3, 9.7]
    ]);
    turn(pit, v3(0, 1, 0), 45);
    await bake(volume);
    const corner = 2.3 * Math.SQRT2;
    expectRuns(
      along(),
      [
        [-9.7, -corner],
        [corner, 9.7]
      ],
      0.2
    );
    pit.showState = 'hidden';
    await bake(volume);
    expectRuns(along(), [[-9.7, 9.7]]);
  });

  test('it counts for whoever would have their head in it, other ground only for feet', async () => {
    const { scene, volume } = stage();
    const above = ground(scene, [0, 2, 0], [4, 2, 4], { walkable: false });
    await bake(volume);
    expect(canStand(scene, 0, 0, 0)).toBe(false);
    above.position.y = 3.2;
    await bake(volume);
    expect(canStand(scene, 0, 0, 0)).toBe(true);
    above.position.y = 2;
    above.walkable = true;
    const sums = amounts(await bake(volume));
    expect([sums.length, sums[1], canStand(scene, 0, 0, 0)]).toEqual([2, 0, true]);
  });
});

describe('boxes of ground', () => {
  test('where they overlap the dearest counts, and none at all most', async () => {
    const { scene, volume } = stage();
    ground(scene, [0, 0, 0], [4, 2, 4], { cost: 5, area: 'thorns' });
    ground(scene, [0, 0, 0], [1, 2, 1], { walkable: false });
    ground(scene, [0, 0, 0], [6, 2, 6], { cost: 2 });
    ground(scene, [0, 0, 0], [2, 2, 2], { cost: 0.5 });
    const navMesh = await bake(volume);
    const sums = amounts(navMesh);
    const of = (cost: number) => sums[navMesh.areas.findIndex((area) => area.cost === cost) + 1];
    expect(Math.abs(of(2) - (6.6 ** 2 - 4.6 ** 2))).toBeLessThan(2.5);
    expect(Math.abs(of(5) - (4.6 ** 2 - 1.6 ** 2))).toBeLessThan(2.5);
    expect(Math.abs(sums[0] - (19.4 ** 2 - 6.6 ** 2))).toBeLessThan(9);
    expect(of(0.5) ?? 0).toBe(0);
  });

  test('narrow ones do not block a corridor', async () => {
    for (const width of [1, 1.6]) {
      const { scene, volume } = stage();
      box(scene, [0, 1, 5 + width / 2], [6, 2, 10]);
      box(scene, [0, 1, -5 - width / 2], [6, 2, 10]);
      ground(scene, [-1, 0, 0], [0.01, 2, 3]);
      // With next to nothing of the ordinary ground between the two
      ground(scene, [1, 0, 0], [0.5, 2, 3], { cost: 2 });
      ground(scene, [1.95, 0, 0], [0.7, 2, 3], { cost: 4 });
      await bake(volume);
      expect([width, lengthTo(scene).toFixed(1)]).toEqual([width, '10.0']);
    }
  });

  test('are part of what makes a nav mesh out of date', async () => {
    const { scene, volume } = stage();
    await bake(volume);
    const upToDate = () => isNavMeshUpToDate(volume);
    const mud = ground(scene, [0, 0, 0], [4, 2, 4], { area: 'mud' });
    expect(await upToDate()).toBe(false);
    await bake(volume);
    expect(await upToDate()).toBe(true);
    for (const change of [{ cost: 7 }, { area: 'ice' }, { walkable: false }, { size: v3(3, 3, 3) }]) {
      Object.assign(mud, change);
      expect([change, await upToDate()]).toEqual([change, false]);
      await bake(volume);
    }
    mud.position.x = 1;
    expect(await upToDate()).toBe(false);
    // Far off, or hidden, it does not matter
    mud.position.x = 40;
    const empty = await bake(volume);
    mud.dispose();
    ground(scene, [0, 0, 0], [4, 2, 4]).showState = 'hidden';
    expect([await upToDate(), empty.areas]).toEqual([true, []]);
  });

  test('are kept in the file of a nav mesh', async () => {
    const { scene, volume } = stage();
    ground(scene, [0, 0, 0], [4, 2, 10], { area: '沼泽', cost: 10 });
    const navMesh = await bake(volume);
    const length = lengthTo(scene);
    const read = readZnav(writeZnav(navMesh));
    expect(read.areas).toEqual([{ name: '沼泽', cost: 10 }]);
    volume.navMesh = read;
    expect(lengthTo(scene)).toBeCloseTo(length, 5);
    expect(lengthTo(scene, { 沼泽: 1 })).toBeCloseTo(10, 1);
  });

  test('too many names are refused', async () => {
    const { scene, volume } = stage();
    for (let i = 0; i < 15; i++) {
      ground(scene, [-7 + i, 0, 0], [0.5, 2, 2], { area: `kind${i}` });
    }
    await expect(bake(volume)).rejects.toThrow('14');
  });
});
