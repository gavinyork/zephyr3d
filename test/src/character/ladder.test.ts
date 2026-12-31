import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { Scene, SceneNode } from '@zephyr3d/scene';
import type { LadderOptions } from '@zephyr3d/character';
import { getLadders, Ladder, LadderMove } from '@zephyr3d/character';
import { expectNear, FORWARD, loadPhysics, Player, run, slab, stage, v3, wall, xyz } from './helpers';

beforeAll(loadPhysics);

const BACK = v3(0, 0, -1);

/** A ladder that is climbed from -z, by its foot, the middle of a box as wide and thick */
function ladder(
  scene: Scene,
  foot: number[],
  length: number,
  options: Partial<LadderOptions> & { lean?: number; moves?: boolean } = {}
) {
  const node = slab(scene, foot, [0.6, length, 0.06], options.moves ? { motionType: 'kinematic' } : {});
  node.position.setXYZ(foot[0], foot[1], foot[2]);
  node.physics!.colliders[0].offset = v3(0, length / 2, 0);
  const turn = Quaternion.fromAxisAngle(Vector3.axisPY(), Math.PI);
  const lean = Quaternion.fromAxisAngle(Vector3.axisPX(), ((options.lean ?? 0) * Math.PI) / 180);
  node.rotation = Quaternion.multiply(lean, turn, new Quaternion());
  return { node, ladder: new Ladder(node, { length, ...options }) };
}

/** Has a player walk up to a ladder at z = 0.4 and climb some way */
function climb(scene: Scene, seconds: number, at: number[] = [0, 0.04, -0.5]) {
  const player = new Player(scene, at);
  player.speed = 2;
  run(scene, 0.2);
  player.direction = FORWARD.clone();
  expect(run(scene, 1.5, () => player.active === 'ladder')).not.toBeNull();
  player.up = 1;
  run(scene, seconds);
  return player;
}

describe('climbing a ladder', () => {
  test('gets on when walking into it, up, and off at the top', () => {
    // Leaning or not, right at the wall or off it, and going on above it
    for (const [lean, off, more] of [
      [0, 0.05, 0],
      [0, 0.25, 0],
      [0, 0.05, 0.8],
      [12, 0.05, 0],
      [12, 0.05, 0.5]
    ]) {
      const scene = stage();
      const height = 4;
      const angle = (lean * Math.PI) / 180;
      wall(scene, height, 2);
      const foot = [0, 0, 0.5 - off - height * Math.tan(angle)];
      ladder(scene, foot, height / Math.cos(angle) + more, { lean });
      const player = climb(scene, 1, [0, 0.04, foot[2] - 1]);
      expect(player.active).toBe('ladder');
      expect(player.at.y).toBeGreaterThan(1);
      expect(xyz(player.moves.facing as Vector3)).toEqual([0, 0, 1]);
      expect(run(scene, 5, () => !player.active && player.controller.isGrounded)).not.toBeNull();
      expect([lean, off, more, player.started]).toEqual([lean, off, more, ['ladder', 'obstacle']]);
      expect(Math.abs(player.at.y - height - 0.04)).toBeLessThan(0.02);
    }
  });

  test('down again onto the ground', () => {
    const scene = stage();
    ladder(scene, [0, 0, 0.4], 4);
    const player = climb(scene, 1.5);
    expect(player.at.y).toBeGreaterThan(1.8);
    player.direction = Vector3.zero();
    player.up = -1;
    expect(run(scene, 3, () => !player.active)).not.toBeNull();
    expectNear(player.at, [0, 0.04, 0.05]);
    expect(player.controller.isGrounded).toBe(true);
  });

  test('stops at the top where there is nothing to get off onto', () => {
    const scene = stage();
    ladder(scene, [0, 0, 0.4], 4);
    const player = climb(scene, 5);
    expect(player.active).toBe('ladder');
    expect(player.at.y).toBeCloseTo(3.1, 1);
  });

  test('from the top, when asked to go down there', () => {
    // Going on above it or not, or leaning
    for (const [more, lean, from] of [
      [0, 0, 3.1],
      [0.8, 0, 3.9],
      [0, 12, 3.1]
    ]) {
      const scene = stage();
      wall(scene, 4, 3);
      const angle = (lean * Math.PI) / 180;
      ladder(scene, [0, 0, 0.45 - 4 * Math.tan(angle)], 4 / Math.cos(angle) + more, { lean });
      const player = new Player(scene, [0.1, 4.04, 1]);
      run(scene, 0.2);
      player.drop = true;
      run(scene, 0.9);
      expect([more, lean, player.active]).toEqual([more, lean, 'ladder']);
      expect(Math.abs(player.at.y - from)).toBeLessThan(0.15);
      expect(player.at.z).toBeLessThan(0.15);
      player.up = -1;
      expect(run(scene, 4, () => !player.active)).not.toBeNull();
      expect(player.at.y).toBeCloseTo(0.04, 1);
    }
  });

  test('jumps off backwards, or lets go', () => {
    for (const how of ['jump', 'drop'] as const) {
      const scene = stage();
      ladder(scene, [0, 0, 0.4], 4);
      const player = climb(scene, 1.5);
      const z = player.at.z;
      player[how] = true;
      expect(run(scene, 0.1, () => !player.active)).not.toBeNull();
      expect(run(scene, 2, () => player.controller.isGrounded)).not.toBeNull();
      expect(player.started).toEqual(['ladder']);
      const away = z - player.at.z;
      expect(how === 'jump' ? away > 1.5 : away < 0.1).toBe(true);
    }
  });

  test('from the side it is for, or from both', () => {
    for (const twoSided of [false, true]) {
      const scene = stage();
      ladder(scene, [0, 0, 0], 4, { twoSided });
      const player = new Player(scene, [0, 0.04, 1]);
      player.speed = 2;
      run(scene, 0.2);
      player.direction = BACK.clone();
      expect(run(scene, 1, () => player.active === 'ladder') !== null).toBe(twoSided);
      player.up = 1;
      run(scene, 1);
      expect(player.at.y > 1).toBe(twoSided);
      expect(player.at.z).toBeGreaterThan(0.3);
    }
  });

  test('waits for who is on it', () => {
    const scene = stage();
    ladder(scene, [0, 0, 0.4], 5);
    const first = climb(scene, 1.5);
    first.up = 0;
    const second = climb(scene, 4);
    expect([first.active, second.active]).toEqual(['ladder', 'ladder']);
    expect(first.at.y - second.at.y).toBeGreaterThan(1.8);
    expect(second.at.y).toBeGreaterThan(0.2);
    // Nobody gets on where there is no room
    const third = new Player(scene, [0, 0.04, -0.5]);
    third.speed = 2;
    run(scene, 0.2);
    third.direction = FORWARD.clone();
    run(scene, 1);
    expect(third.active).toBeNull();
    first.up = 1;
    run(scene, 2);
    expect(second.at.y).toBeGreaterThan(2);
  });

  test('on something that moves goes along with it', () => {
    const scene = stage();
    const block = slab(scene, [0, 3.5, 1.5], [2, 3, 2], { motionType: 'kinematic' });
    const { node } = ladder(scene, [0, 0, 0], 3);
    node.parent = block;
    node.position.setXYZ(0, -1.5, -1.05);
    const player = climb(scene, 1, [0, 0.04, -0.3]);
    player.up = 0;
    let t = 0;
    run(scene, 2, () => {
      t += 1 / 60;
      block.position.setXYZ(t, 2 + 0.5 * t, 1.5);
      return false;
    });
    expect(player.active).toBe('ladder');
    expect(Math.abs(player.at.x - 2)).toBeLessThan(0.06);
    player.up = 1;
    expect(run(scene, 4, () => player.controller.isGrounded && !player.active)).not.toBeNull();
    expect(player.at.y).toBeCloseTo(4.54, 1);
  });

  test('goes along when it moves, and falls when it is gone', () => {
    const scene = stage();
    const it = ladder(scene, [0, 0.1, 0.4], 4, { moves: true });
    const player = climb(scene, 1);
    player.up = 0;
    let t = 0;
    run(scene, 2, () => {
      t += 1 / 60;
      it.node.position.x = 1.5 * t;
      return false;
    });
    expect(player.active).toBe('ladder');
    expect(Math.abs(player.at.x - 3)).toBeLessThan(0.06);
    player.up = 1;
    run(scene, 0.5);
    expect(player.at.y).toBeGreaterThan(2);
    it.ladder.dispose();
    expect(it.ladder.isThere).toBe(false);
    player.direction = Vector3.zero();
    expect(run(scene, 2, () => player.controller.isGrounded)).not.toBeNull();
    expect(player.active).toBeNull();
  });
});

test('ladders are those of the scene, for as long as their nodes are in it', () => {
  const scene = stage();
  const other = stage();
  const one = ladder(scene, [0, 0, 0], 3);
  const two = ladder(other, [0, 0, 0], 3);
  expect(getLadders(scene.rootNode as SceneNode)).toEqual([one.ladder]);
  expect(getLadders(other.rootNode as SceneNode)).toEqual([two.ladder]);
  one.node.remove();
  expect(getLadders(scene.rootNode as SceneNode)).toEqual([]);
  two.ladder.dispose();
  expect(getLadders(other.rootNode as SceneNode)).toEqual([]);
  expect(two.ladder.node).toBeNull();
  // Gone with its node
  const three = ladder(other, [0, 0, 0], 3);
  three.node.remove();
  three.node.dispose();
  expect(three.ladder.node).toBeNull();
});

test('how fast it climbs, and how far up it gets, can be set', () => {
  const scene = stage();
  ladder(scene, [0, 0, 0.4], 4);
  const move = new LadderMove({ speed: 3, top: 0.5 });
  const player = new Player(scene, [0, 0.04, 0], { moves: [move] });
  run(scene, 0.2);
  player.direction = FORWARD.clone();
  player.up = 1;
  run(scene, 0.8);
  expect(move.speed).toBeCloseTo(3);
  expect(move.ladder).not.toBeNull();
  run(scene, 1);
  expect(player.at.y).toBeCloseTo(3.5, 1);
  expect(move.speed).toBe(0);
});
