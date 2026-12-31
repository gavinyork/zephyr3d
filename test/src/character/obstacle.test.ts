import { Vector3 } from '@zephyr3d/base';
import type { ObstacleAction } from '@zephyr3d/character';
import { getDefaultObstacleActions, HangMove, ObstacleMove } from '@zephyr3d/character';
import { expectNear, FORWARD, loadPhysics, Player, run, slab, stage, v3, wall, xyz } from './helpers';

beforeAll(loadPhysics);

/** Stands in front of the wall, jumps at it, and goes on up */
function jumpAt(scene: ReturnType<typeof stage>, player: Player, fps = 60) {
  run(scene, 0.2, undefined, fps);
  player.direction = FORWARD.clone();
  player.jump = true;
  player.up = 1;
  run(scene, 0.1, undefined, fps);
}

const isDone = (player: Player) => () => player.started.length > 0 && !player.active;

describe('getting onto a wall', () => {
  test.each([30, 60, 144])('of any height up to 3.2, at %i frames per second', (fps) => {
    for (const height of [0.5, 0.6, 0.9, 1.3, 1.4, 1.8, 2.3, 2.4, 2.8, 3.2]) {
      const scene = stage();
      wall(scene, height);
      const player = new Player(scene, [0, 0.04, 0.1]);
      jumpAt(scene, player, fps);
      const onTop = () => player.controller.isGrounded && !player.active;
      expect([height, run(scene, 3, onTop, fps) !== null]).toEqual([height, true]);
      expect(Math.abs(player.at.y - height - 0.04)).toBeLessThan(0.02);
      expect(player.at.z).toBeGreaterThan(0.5);
      const hangs = height > 1.35;
      expect([height, player.started]).toEqual([height, hangs ? ['hang', 'obstacle'] : ['obstacle']]);
    }
  });

  test('not without being asked to, nor one that is too high', () => {
    const scene = stage();
    wall(scene, 1);
    const player = new Player(scene, [0, 0.04, -1]);
    player.direction = FORWARD.clone();
    run(scene, 1);
    expect(player.started).toEqual([]);
    expect(player.at.z).toBeLessThan(0.2);

    const other = stage();
    wall(other, 3.6);
    const climber = new Player(other, [0, 0.04, 0.1]);
    jumpAt(other, climber);
    run(other, 2);
    expect(climber.started).toEqual([]);
  });

  test('only where there is room to stand and to get there', () => {
    // Something hangs over the way up, over the top, or fills the top
    for (const [y, z] of [
      [2, 0.2],
      [2, 1.2],
      [1.1, 1.2]
    ]) {
      const scene = stage();
      wall(scene, 1);
      slab(scene, [0, 6, z], [6, 6 - y, 1]);
      const player = new Player(scene, [0, 0.04, 0.1]);
      jumpAt(scene, player);
      run(scene, 1.5);
      expect([y, z, player.started]).toEqual([y, z, []]);
    }
  });

  test('from the side as well, but not one that is hardly ahead', () => {
    for (const [degrees, climbs] of [
      [0, true],
      [35, true],
      [60, false]
    ] as const) {
      const scene = stage();
      wall(scene, 1);
      const player = new Player(scene, [0, 0.04, 0.17]);
      run(scene, 0.2);
      const angle = (degrees * Math.PI) / 180;
      player.direction = v3(Math.sin(angle), 0, Math.cos(angle));
      player.jump = true;
      run(scene, 0.05);
      expect([degrees, player.started.length > 0]).toEqual([degrees, climbs]);
    }
  });

  test('of stairs and slopes is left to walking', () => {
    const scene = stage();
    for (let i = 0; i < 8; i++) {
      slab(scene, [0, 0.2 * (i + 1), 0.5 + 0.3 * i + 5], [4, 0.2 * (i + 1), 10]);
    }
    const player = new Player(scene, [0, 0.04, 0.1]);
    jumpAt(scene, player);
    expect(player.started).toEqual([]);
  });

  test('that moves and turns ends up where it was going to', () => {
    const scene = stage();
    const crate = slab(scene, [0, 1, 1.5], [6, 1, 2], { motionType: 'kinematic' });
    const player = new Player(scene, [0, 0.04, 0.1]);
    run(scene, 0.2);
    player.direction = FORWARD.clone();
    player.jump = true;
    let t = 0;
    const move = () => {
      t += 1 / 60;
      crate.position.x = 1.5 * t;
      return false;
    };
    run(scene, 0.4, move);
    player.direction = Vector3.zero();
    run(scene, 1, move);
    expect(player.started).toEqual(['obstacle']);
    expect(player.controller.isGrounded).toBe(true);
    expect(Math.abs(player.at.x - crate.position.x)).toBeLessThan(0.15);
    expect(player.at.y).toBeCloseTo(1.04, 1);
  });

  test('that is taken away meanwhile leaves the character to its script', () => {
    const scene = stage();
    const crate = wall(scene, 1);
    const player = new Player(scene, [0, 0.04, 0.1]);
    jumpAt(scene, player);
    expect(player.active).toBe('obstacle');
    crate.remove();
    expect(run(scene, 2, () => player.controller.isGrounded && !player.active)).not.toBeNull();
    expect(player.at.y).toBeCloseTo(0.04, 1);
  });
});

describe('getting over a wall', () => {
  /** Runs at it from 2 before it, and jumps right in front of it */
  function runAt(scene: ReturnType<typeof stage>, speed: number, before = 0.35) {
    const player = new Player(scene, [0, 0.04, -2]);
    player.speed = speed;
    player.direction = FORWARD.clone();
    player.up = 1;
    run(scene, 4, () => player.at.z > 0.5 - 0.32 - before);
    player.jump = true;
    return player;
  }

  test('at a run goes over it without losing speed', () => {
    for (const [height, depth, speed] of [
      [0.5, 0.2, 6],
      [0.9, 0.3, 4],
      [0.9, 0.6, 5],
      [1.25, 0.1, 4]
    ]) {
      const scene = stage();
      wall(scene, height, depth);
      const player = runAt(scene, speed);
      expect(run(scene, 1, isDone(player))).toBeLessThan(0.65);
      expect(xyz(player.velocity)).toEqual([0, 0, speed]);
      expect(player.at.z).toBeGreaterThan(0.5 + depth + 0.32);
      expect(run(scene, 1, () => player.controller.isGrounded)).not.toBeNull();
      expect(player.at.y).toBeCloseTo(0.04, 1);
    }
  });

  test('jumping a bit early does as well', () => {
    const scene = stage();
    wall(scene, 1, 0.3);
    const player = runAt(scene, 5, 0.9);
    expect(run(scene, 1.5, isDone(player))).not.toBeNull();
    expect(player.at.z).toBeGreaterThan(1.1);
  });

  test('slowly gets onto it, or over one that is too thin to stand on', () => {
    const scene = stage();
    wall(scene, 0.9, 0.5);
    const player = runAt(scene, 1);
    expect(run(scene, 2, isDone(player))).not.toBeNull();
    expectNear(player.at, [0, 0.94, 0.65]);

    for (const height of [0.9, 1.8, 2.6]) {
      const other = stage();
      wall(other, height, 0.1);
      const climber = runAt(other, 1);
      expect(run(other, 3, () => climber.at.z > 1 && climber.controller.isGrounded)).not.toBeNull();
      expect(climber.at.y).toBeCloseTo(0.04, 1);
    }
  });

  test('is not done over a pit, nor into something right behind it', () => {
    const scene = stage();
    slab(scene, [0, 4, 0], [6, 1, 1.4]); // up here, with nothing behind the wall
    slab(scene, [0, 4.9, 0.6], [6, 0.9, 0.3]);
    const player = new Player(scene, [0, 4.04, -0.4]);
    player.speed = 4;
    player.direction = FORWARD.clone();
    run(scene, 0.05);
    player.jump = true;
    run(scene, 1.5, isDone(player));
    expectNear(player.at, [0, 4.94, 0.6]);

    const other = stage();
    wall(other, 0.9, 0.3);
    slab(other, [0, 3, 1.8], [6, 3, 1.4]);
    const runner = runAt(other, 4);
    run(other, 1.5, isDone(runner));
    expect(runner.at.z).toBeLessThan(0.9);
  });
});

describe('what may be climbed', () => {
  test('is up to the game, and nothing is reached for through what may not', () => {
    const FENCE = 5;
    for (const [fence, crate, climbs] of [
      [null, 0, true],
      [0, 0, true],
      [FENCE, 0, false],
      [null, FENCE, false]
    ] as const) {
      const scene = stage();
      wall(scene, 1.5, 2, { layer: crate });
      if (fence !== null) {
        // High, and right in front of it
        slab(scene, [0, 2.1, 0.48], [6, 2.1, 0.02], { layer: fence });
      }
      const player = new Player(scene, [0, 0.04, 0.1], { climbableLayers: 0xffff & ~(1 << FENCE) });
      jumpAt(scene, player);
      run(scene, 3);
      expect([fence, crate, player.started.length > 0]).toEqual([fence, crate, climbs]);
      expect(player.at.z > 0.5).toBe(climbs);
    }
  });

  test('can be only what is marked', () => {
    const scene = stage();
    const left = slab(scene, [-1.5, 1, 1.5], [2.8, 1, 2]);
    slab(scene, [1.5, 1, 1.5], [2.8, 1, 2]);
    for (const [x, climbs] of [
      [-1.5, true],
      [1.5, false]
    ] as const) {
      const player = new Player(scene, [x, 0.04, 0.1], { climbable: (hit) => hit.collider.node === left });
      jumpAt(scene, player);
      expect(player.started.length > 0).toBe(climbs);
      player.node.remove();
    }
  });

  test('is never something the physics moves, nor another character', () => {
    const scene = stage();
    slab(scene, [0, 1, 1.05], [1, 1, 1], { motionType: 'dynamic' });
    const player = new Player(scene, [0, 0.04, 0.1]);
    jumpAt(scene, player);
    expect(player.started).toEqual([]);

    // Nor what stands on a wall, right at its edge
    const stacked = stage();
    wall(stacked, 1.4);
    const load = slab(stacked, [0, 2.01, 0.8], [0.8, 0.6, 0.6], { motionType: 'dynamic' });
    load.physics!.body!.mass = 5000;
    const beside = new Player(stacked, [0, 0.04, 0.1]);
    jumpAt(stacked, beside);
    run(stacked, 0.5);
    expect(beside.started).toEqual([]);

    const other = stage();
    const one = new Player(other, [0, 0.04, 0.8]);
    const two = new Player(other, [0, 0.04, 0.1]);
    jumpAt(other, two);
    expect([one.started, two.started]).toEqual([[], []]);
  });
});

describe('the list of actions', () => {
  test('can have others added, and times changed', () => {
    const slide: ObstacleAction = {
      name: 'slide over',
      from: ['ground'],
      trigger: ['touch'],
      height: [0.6, 1.1],
      depth: [0.8, 2.5],
      minSpeed: 5,
      to: 'top',
      rise: 0.1,
      across: 0.1
    };
    const obstacles = new ObstacleMove([slide, ...getDefaultObstacleActions()]);
    const names: string[] = [];
    const scene = stage();
    wall(scene, 0.9, 2);
    const player = new Player(scene, [0, 0.04, -2], { moves: [obstacles, new HangMove()] });
    player.moves.on('start', () => void names.push(obstacles.current!.action.name));
    player.direction = FORWARD.clone();
    player.speed = 4;
    run(scene, 1);
    expect(names).toEqual([]);
    player.node.position.setXYZ(0, 0.04, -2);
    player.speed = 6;
    run(scene, 1);
    expect(names).toEqual(['slide over']);
    expect(obstacles.current).toBeNull();
  });
});
