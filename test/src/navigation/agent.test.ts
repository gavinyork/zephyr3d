import { Vector3 } from '@zephyr3d/base';
import type { Scene } from '@zephyr3d/scene';
import { NavAgent, NavMeshVolume, SceneNode } from '@zephyr3d/scene';
import { bake, box, loadNavigation, stage, xyz } from './helpers';

beforeAll(loadNavigation);

const DT = 1 / 60;

function walker(scene: Scene, at: number[], init: Partial<NavAgent> = {}) {
  const node = new SceneNode(scene);
  node.position.setXYZ(at[0], at[1], at[2]);
  node.navAgent = Object.assign(new NavAgent(), init);
  return { node, agent: node.navAgent! };
}

/** Lets time pass until a condition holds; returns how long that took */
async function run(scene: Scene, seconds: number, until?: () => boolean, each?: () => void) {
  for (let t = 0; t < seconds; t += DT) {
    scene.navigation!.update(DT);
    await Promise.resolve();
    each?.();
    if (until?.()) {
      return t;
    }
  }
  return seconds;
}

/** Follows how a move ends */
function watch(move: Promise<string>) {
  const seen = { result: '' };
  void move.then((result) => (seen.result = result));
  return seen;
}

/** Lets those be told whose move was broken off, which is a task of its own */
function told() {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

function flat(a: { x: number; z: number }, b: { x: number; z: number }) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function heading(node: SceneNode) {
  const front = node.worldMatrix.transformVectorAffine(new Vector3(0, 0, 1), new Vector3());
  return (Math.atan2(front.x, front.z) * 180) / Math.PI;
}

describe('an agent', () => {
  test('walks around what is in the way, turned to where it goes, and stops at the goal', async () => {
    const { scene, volume } = stage();
    box(scene, [0, 1, 0], [1, 2, 10]);
    await bake(volume);
    const { node, agent } = walker(scene, [-5, 0, 1]);
    const ended: string[] = [];
    agent.on('moveend', (result) => {
      ended.push(result);
    });
    const goal = new Vector3(5, 0, 1);
    const way = scene.navigation!.findPath(node.getWorldPosition(), goal)!;
    const move = watch(agent.moveTo(goal));
    expect(agent.isMoving).toBe(true);
    let fastest = 0;
    let walked = 0;
    let last = node.getWorldPosition();
    const time = await run(
      scene,
      10,
      () => !!move.result,
      () => {
        const at = node.getWorldPosition();
        walked += flat(at, last);
        fastest = Math.max(fastest, flat(at, last) / DT);
        last = at;
        if (agent.isMoving) {
          expect(scene.navigation!.findNearestPoint(at)!.x).toBeCloseTo(at.x, 2);
          expect(agent.path!.points.map(xyz)).toEqual(way.points.map(xyz));
        }
      }
    );
    expect([move.result, ended, agent.isMoving]).toEqual(['reached', ['reached'], false]);
    expect(flat(last, goal)).toBeLessThanOrEqual(0.1);
    expect(xyz(agent.velocity as Vector3)).toEqual([0, 0, 0]);
    expect(fastest).toBeGreaterThan(3.4);
    expect(fastest).toBeLessThan(3.6);
    expect(walked).toBeGreaterThan(way.length - 0.2);
    expect(walked).toBeLessThan(way.length * 1.05);
    expect(time).toBeLessThan(way.length / 3.5 + 1.2);
    // From the end of the wall to the goal
    expect(Math.abs(heading(node) - (Math.atan2(4.5, -4) * 180) / Math.PI)).toBeLessThan(10);
  });

  test('turns no faster than told, by the side of the model that is its front', async () => {
    const { scene, volume } = stage();
    await bake(volume);
    const { node, agent } = walker(scene, [0, 0, 0], { turnSpeed: 90, forward: '-z' });
    void agent.moveTo(new Vector3(0, 0, 8));
    await run(scene, 1);
    expect(Math.abs(Math.abs(heading(node)) - 90)).toBeLessThan(4);
    await run(scene, 1.2);
    expect(Math.abs(heading(node))).toBeGreaterThan(175);
    const still = walker(scene, [3, 0, 0], { turnSpeed: 0 });
    void still.agent.moveTo(new Vector3(8, 0, 0));
    await run(scene, 1);
    expect(heading(still.node)).toBeCloseTo(0);
  });

  test('finds through a maze without taking wrong turns', async () => {
    const { scene, volume } = stage();
    // Walls that leave gaps at alternating ends, and posts that cut the ground into many polygons
    for (let i = 0; i < 9; i++) {
      box(scene, [i % 2 ? 1 : -1, 1, -8 + i * 2], [18, 2, 0.3]);
      for (let j = 0; j < 6; j++) {
        box(scene, [-7 + j * 2.7 + (i % 3) * 0.3, 1, -7 + i * 2], [0.1, 2, 0.1]);
      }
    }
    await bake(volume);
    const { node, agent } = walker(scene, [-9, 0, -9.3]);
    const goal = new Vector3(9, 0, 9.3);
    const way = scene.navigation!.findPath(node.getWorldPosition(), goal)!;
    expect(way.complete).toBe(true);
    expect(way.length).toBeGreaterThan(150);
    const move = watch(agent.moveTo(goal));
    let walked = 0;
    let last = node.getWorldPosition();
    await run(
      scene,
      80,
      () => !!move.result,
      () => {
        const at = node.getWorldPosition();
        walked += flat(at, last);
        last = at;
      }
    );
    expect(move.result).toBe('reached');
    expect(walked).toBeLessThan(way.length * 1.05);
  });

  test('goes as near as possible to what can not be reached, or not at all', async () => {
    const { scene, volume } = stage();
    box(scene, [5, 1, 0], [4, 2, 4]);
    await bake(volume);
    const { node, agent } = walker(scene, [-5, 0, 0]);
    const goal = new Vector3(5, 2, 0);
    let move = watch(agent.moveTo(goal, { partial: false }));
    await run(scene, 0.5);
    expect([move.result, xyz(node.getWorldPosition())]).toEqual(['unreachable', [-5, 0, 0]]);
    move = watch(agent.moveTo(goal));
    await run(scene, 8, () => !!move.result);
    expect(move.result).toBe('unreachable');
    expect(node.position.x).toBeCloseTo(2.7, 0);
    // No nav mesh there at all
    move = watch(agent.moveTo(new Vector3(0, 0, 60)));
    await run(scene, 0.1);
    expect(move.result).toBe('unreachable');
  });

  test('goes after a node that moves, and stops as far from it as told', async () => {
    const { scene, volume } = stage();
    box(scene, [0, 1, 0], [1, 2, 10]);
    await bake(volume);
    const hunter = walker(scene, [-6, 0, 0], { stopDistance: 0.5, speed: 5 });
    const prey = walker(scene, [6, 0, 0], { speed: 2 });
    const move = watch(hunter.agent.moveTo(prey.node));
    void prey.agent.moveTo(new Vector3(6, 0, -9));
    await run(scene, 15, () => !!move.result);
    expect(move.result).toBe('reached');
    // Between the outsides of two of 0.3
    expect(flat(hunter.node.position, prey.node.position)).toBeLessThanOrEqual(1.1);
    expect(flat(hunter.node.position, prey.node.position)).toBeGreaterThan(0.9);

    const lost = watch(hunter.agent.moveTo(prey.node, { stopDistance: 0 }));
    prey.node.position.setXYZ(6, 0, 9);
    await run(scene, 0.2);
    expect(hunter.agent.isMoving).toBe(true);
    prey.node.remove();
    await run(scene, 0.1);
    expect(lost.result).toBe('interrupted');
  });

  test('is not there yet while a wall is in between', async () => {
    const { scene, volume } = stage();
    box(scene, [0, 1, 0], [1, 2, 10]);
    await bake(volume);
    const { node, agent } = walker(scene, [-2, 0, 0]);
    const goal = new Vector3(1.5, 0, 0);
    const move = watch(agent.moveTo(goal, { stopDistance: 4 }));
    await run(scene, 0.5);
    expect(move.result).toBe('');
    await run(scene, 10, () => !!move.result);
    expect(move.result).toBe('reached');
    const way = scene.navigation!.findPath(node.getWorldPosition(), goal)!;
    expect(way.length).toBeLessThanOrEqual(4.2);
    expect(way.length).toBeGreaterThan(3.6);
  });

  test('is sent elsewhere, stopped, paused and taken away', async () => {
    const { scene, volume } = stage();
    await bake(volume);
    const { node, agent } = walker(scene, [-8, 0, 0]);
    const east = agent.moveTo(new Vector3(8, 0, 0));
    expect(agent.moveTo(new Vector3(8, 0, 0))).toBe(east);
    const first = watch(east);
    await run(scene, 1);
    const speed = agent.velocity.x;
    expect(speed).toBeGreaterThan(3);
    const second = watch(agent.moveTo(new Vector3(8, 0, 8)));
    await run(scene, DT);
    await told();
    expect(first.result).toBe('interrupted');
    // Goes on without stopping
    expect(agent.velocity.x).toBeGreaterThan(speed - 0.3);
    await run(scene, 0.5);
    for (const pause of [
      (paused: boolean) => (agent.enabled = !paused),
      (paused: boolean) => (node.showState = paused ? 'hidden' : 'inherit')
    ]) {
      pause(true);
      const x = node.position.x;
      await run(scene, 0.3);
      expect(node.position.x).toBe(x);
      pause(false);
      await run(scene, 0.3);
      expect(node.position.x).toBeGreaterThan(x + 0.2);
      expect(second.result).toBe('');
    }
    agent.stop();
    await run(scene, DT);
    await told();
    expect([second.result, agent.isMoving, agent.path]).toEqual(['interrupted', false, null]);
    const x = node.position.x;
    await run(scene, 0.3);
    expect(node.position.x).toBe(x);

    const third = watch(agent.moveTo(new Vector3(-8, 0, 0)));
    node.remove();
    await run(scene, DT);
    await told();
    expect([third.result, scene.navAgents.length]).toEqual(['interrupted', 0]);
    const nowhere = watch(new NavAgent().moveTo(new Vector3(0, 0, 0)));
    await told();
    expect(nowhere.result).toBe('interrupted');
  });

  test('may be sent on in a loop whatever comes of it', async () => {
    const { scene, volume } = stage();
    await bake(volume);
    const { node, agent } = walker(scene, [-8, 0, 0]);
    const counts = [0, 0, 0];
    let going = true;
    const patrol = async (x: number, index: number) => {
      while (going && counts[index] < 100000) {
        await agent.moveTo(new Vector3(x, 0, 0));
        counts[index]++;
      }
    };
    // Two that contend for the same agent, and one that listens
    const loops = [patrol(-6, 0), patrol(6, 1)];
    agent.on('moveend', () => {
      if (going && counts[2]++ < 100000) {
        void agent.moveTo(new Vector3(0, 0, counts[2]));
      }
    });
    await run(scene, 0.1);
    await told();
    // Gone in the middle of it
    node.remove();
    await told();
    expect(agent.isMoving).toBe(false);
    going = false;
    await Promise.all(loops);
    counts.forEach((count) => {
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(10000);
    });
  });

  test('goes on over a nav mesh that is built again, and from where it is put', async () => {
    const { scene, volume } = stage();
    await bake(volume);
    const { node, agent } = walker(scene, [-8, 0, 0]);
    const goal = new Vector3(8, 0, 0);
    const move = watch(agent.moveTo(goal));
    await run(scene, 1);
    box(scene, [0, 1, 0], [1, 2, 10]);
    await bake(volume);
    await run(scene, 0.5);
    expect(agent.path!.points.length).toBeGreaterThan(2);
    // To the other side of the wall
    node.position.setXYZ(5, 0, -8);
    await run(scene, 4, () => !!move.result);
    expect(move.result).toBe('reached');
  });

  test('does nothing without a nav mesh', async () => {
    const { scene } = stage();
    const { node, agent } = walker(scene, [-8, 3, 0]);
    const move = watch(agent.moveTo(new Vector3(8, 0, 0)));
    await run(scene, 0.1);
    expect([move.result, node.position.y]).toEqual(['unreachable', 3]);
  });
});

describe('agents among others', () => {
  /** Smallest distance between any two */
  const closest = (nodes: SceneNode[]) => {
    let least = Infinity;
    nodes.forEach((a, i) =>
      nodes.slice(i + 1).forEach((b) => (least = Math.min(least, flat(a.position, b.position))))
    );
    return least;
  };

  test('pass each other', async () => {
    const { scene, volume } = stage();
    await bake(volume);
    const a = walker(scene, [-6, 0, 0]);
    const b = walker(scene, [6, 0, 0]);
    const moves = [watch(a.agent.moveTo(new Vector3(6, 0, 0))), watch(b.agent.moveTo(new Vector3(-6, 0, 0)))];
    let least = Infinity;
    const time = await run(
      scene,
      10,
      () => moves.every(({ result }) => result),
      () => (least = Math.min(least, closest([a.node, b.node])))
    );
    expect(moves.map(({ result }) => result)).toEqual(['reached', 'reached']);
    expect(least).toBeGreaterThan(0.55);
    expect(time).toBeLessThan(6);
  });

  test('walk around who stands or is moved by a script, also with a nav mesh for another size', async () => {
    const { scene, volume } = stage();
    await bake(volume);
    const large = await largeVolume(scene);
    expect(large.navMesh!.settings.agentRadius).toBe(0.8);
    const giant = walker(scene, [0, 0, 0], { radius: 0.8, height: 3 });
    const player = walker(scene, [3, 0, -4], { movesNode: false });
    const { node, agent } = walker(scene, [-7, 0, 0]);
    const move = watch(agent.moveTo(new Vector3(7, 0, 0)));
    let least = [Infinity, Infinity];
    await run(
      scene,
      10,
      () => !!move.result,
      () => {
        player.node.position.z += 2 * DT;
        least = [
          Math.min(least[0], flat(node.position, giant.node.position)),
          Math.min(least[1], flat(node.position, player.node.position))
        ];
      }
    );
    expect(move.result).toBe('reached');
    expect(least[0]).toBeGreaterThan(1);
    expect(least[1]).toBeGreaterThan(0.5);
    // Nobody pushed who does not walk
    expect(xyz(giant.node.position)).toEqual([0, 0, 0]);
    expect(player.node.position.x).toBe(3);
  });

  test.each([
    [20, 0.5],
    // More than there is room for at first; so many in one place do not all keep apart
    [40, 0]
  ])('all of %i get to the other side of a crowd', async (count, apart) => {
    const { scene, volume } = stage();
    await bake(volume);
    const all = Array.from({ length: count }, (_, i) => {
      const angle = (i / count) * Math.PI * 2;
      return walker(scene, [8 * Math.cos(angle), 0, 8 * Math.sin(angle)]);
    });
    const moves = all.map(({ node, agent }) =>
      watch(agent.moveTo(new Vector3(-node.position.x, 0, -node.position.z)))
    );
    let least = Infinity;
    const time = await run(
      scene,
      40,
      () => moves.every(({ result }) => result),
      () => (least = Math.min(least, closest(all.map(({ node }) => node))))
    );
    expect(moves.filter(({ result }) => result === 'reached').length).toBe(count);
    expect(least).toBeGreaterThan(apart);
    expect(time).toBeLessThan(15);
  });

  test('give up around a goal that is taken', async () => {
    const { scene, volume } = stage();
    await bake(volume);
    const all = Array.from({ length: 12 }, (_, i) => walker(scene, [-8 + (i % 4), 0, -2 + Math.floor(i / 4)]));
    const moves = all.map(({ agent }) => watch(agent.moveTo(new Vector3(5, 0, 0))));
    await run(scene, 30, () => moves.every(({ result }) => result));
    const results = moves.map(({ result }) => result);
    expect(results.filter((result) => result === 'reached').length).toBeGreaterThanOrEqual(1);
    expect(results.every((result) => result === 'reached' || result === 'blocked')).toBe(true);
    all.forEach(({ node }) => expect(flat(node.position, { x: 5, z: 0 })).toBeLessThan(3));
  });
});

async function largeVolume(scene: Scene) {
  const volume = new NavMeshVolume(scene);
  volume.size = new Vector3(24, 8, 24);
  volume.agentRadius = 0.8;
  volume.agentHeight = 3;
  await bake(volume);
  return volume;
}
