import { Quaternion, Vector3 } from '@zephyr3d/base';
import { HangMove } from '@zephyr3d/character';
import { expectNear, FORWARD, loadPhysics, Player, run, slab, stage, v3, wall, xyz } from './helpers';

beforeAll(loadPhysics);

/** Has a player hang from the wall in front of it */
function hang(scene: ReturnType<typeof stage>, at: number[] = [0, 0.04, 0.1], fps = 60) {
  const player = new Player(scene, at);
  run(scene, 0.2, undefined, fps);
  player.direction = FORWARD.clone();
  player.jump = true;
  expect(run(scene, 1.5, () => player.active === 'hang', fps)).not.toBeNull();
  player.direction = Vector3.zero();
  run(scene, 0.3, undefined, fps);
  expect(player.active).toBe('hang');
  return player;
}

/** Where a player is as seen from a wall */
function placeOn(player: Player, node: ReturnType<typeof wall>) {
  const rotation = new Quaternion();
  node.worldMatrix.decompose(new Vector3(), rotation, new Vector3());
  const from = Vector3.sub(player.node.getWorldPosition(), node.getWorldPosition(), new Vector3());
  return Quaternion.conjugate(rotation, new Quaternion()).transform(from, new Vector3());
}

describe('hanging from a ledge', () => {
  test('with the feet as far below it as they reach', () => {
    for (const [height, feet] of [
      [1.8, 0.04],
      [2.2, 0.04],
      [2.6, 0.4],
      [3, 0.8]
    ]) {
      const scene = stage();
      wall(scene, height);
      const player = hang(scene);
      expectNear(player.at, [0, feet, 0.18]);
      expect(xyz(player.moves.facing as Vector3)).toEqual([0, 0, 1]);
    }
  });

  test('stays there for a moment before it climbs on, and until it has got there', () => {
    const scene = stage();
    wall(scene, 2.8);
    const player = new Player(scene, [0, 2.84, 0.7]);
    run(scene, 0.2);
    player.direction = v3(0, 0, -0.1);
    player.speed = 0;
    player.drop = true;
    player.up = 1;
    expect(run(scene, 0.1, () => player.active === 'hang')).not.toBeNull();
    // Down first, and only then up again
    expect(run(scene, 2, () => player.active !== 'hang')).toBeCloseTo(0.8, 1);
    expect(player.at.y).toBeCloseTo(0.6, 1);
    expect(player.active).toBe('obstacle');
  });

  test('goes along it, and stops where it ends', () => {
    const scene = stage();
    wall(scene, 2.8); // 6 wide
    const move = new HangMove({ speed: 2 });
    const player = new Player(scene, [0, 0.04, 0.1], { moves: [move] });
    run(scene, 0.2);
    player.direction = FORWARD.clone();
    player.jump = true;
    expect(run(scene, 1.5, () => player.active === 'hang')).not.toBeNull();
    run(scene, 0.3);
    player.side = 1; // to the right of who looks at +z
    run(scene, 0.5);
    expect(move.speed).toBeCloseTo(2);
    expect(player.at.x).toBeCloseTo(-1, 1);
    run(scene, 2);
    expect(player.at.x).toBeCloseTo(-3, 0);
    expect([player.active, move.speed]).toEqual(['hang', 0]);
    player.side = -1;
    run(scene, 4);
    expect(player.at.x).toBeCloseTo(3, 0);
  });

  test('goes on along other walls beside it, unless they are higher, turned away or taken', () => {
    const gone = (init: (scene: ReturnType<typeof stage>) => void) => {
      const scene = stage();
      slab(scene, [0, 2.8, 1.5], [2, 2.8, 2]);
      init(scene);
      const player = hang(scene);
      player.side = -1;
      run(scene, 4);
      expect(player.active).toBe('hang');
      return player.at;
    };
    const straight = gone((scene) => slab(scene, [2, 2.88, 1.55], [2, 2.88, 2]));
    expectNear(straight, [3.07, 0.68, 0.23]);
    expect(gone((scene) => slab(scene, [2, 2.75, 1.62], [2, 2.75, 2])).x).toBeCloseTo(3.08, 1);
    expect(gone((scene) => slab(scene, [2.15, 2.8, 1.5], [2, 2.8, 2])).x).toBeCloseTo(3.1, 0);
    // Over a gap to one that is nearer
    expect(gone((scene) => slab(scene, [2.15, 2.8, 1.4], [2, 2.8, 2])).x).toBeGreaterThan(3);
    expect(gone((scene) => slab(scene, [2.3, 2.8, 1.5], [2, 2.8, 2])).x).toBeCloseTo(1.08, 1);
    expect(gone((scene) => slab(scene, [2, 3.3, 1.5], [2, 3.3, 2])).x).toBeCloseTo(1, 0);
    // A wall that comes towards it: it stops before that
    expect(gone((scene) => slab(scene, [1.6, 5, 0], [1, 5, 1])).x).toBeCloseTo(0.8, 1);
    const turned = gone((scene) => slab(scene, [1.95, 2.8, 1.28], [2, 2.8, 2], { turn: 20 }));
    expect(turned.x).toBeGreaterThan(2);
    const taken = gone((scene) => {
      const other = hang(scene, [0.8, 0.04, 0.1]);
      expect(other.active).toBe('hang');
    });
    expect(taken.x).toBeLessThan(0.2);
  });

  test('holds on for good, wherever along the ledge and however thick the wall', () => {
    for (const depth of [0.02, 0.15, 0.3, 2]) {
      for (const height of [2.6, 2.8]) {
        const scene = stage();
        wall(scene, height, depth);
        const player = hang(scene, [2.5, 0.04, 0.1]);
        for (let i = 0; i < 6; i++) {
          player.side = i % 2 === 0 ? 1 : -1;
          expect(run(scene, 6.4, () => player.active !== 'hang')).toBeNull();
          const x = i % 2 === 0 ? -3.07 : 3.07;
          expect([depth, height, i, Math.abs(player.at.x - x) < 0.02]).toEqual([depth, height, i, true]);
        }
      }
    }
  });

  test('lets go when asked to, and does not grab it again on the way down', () => {
    for (const how of ['drop', 'down'] as const) {
      const scene = stage();
      wall(scene, 3);
      const player = hang(scene);
      player.direction = FORWARD.clone();
      player.drop = how === 'drop';
      player.up = how === 'down' ? -1 : 0;
      expect(run(scene, 1, () => player.controller.isGrounded)).not.toBeNull();
      expect(player.started).toEqual(['hang']);
    }
  });

  test.each([30, 60, 144])('goes along with a wall that moves and turns, at %i frames per second', (fps) => {
    const scene = stage();
    const block = slab(scene, [0, 2.8, 1.5], [6, 2.8, 2], { motionType: 'kinematic' });
    const player = hang(scene, [0.8, 0.04, 0.1], fps);
    const start = placeOn(player, block);
    let t = 0;
    let off = 0;
    run(
      scene,
      2,
      () => {
        t += 1 / fps;
        block.position.setXYZ(t, 1.4 + 0.5 * t, 1.5 - 0.3 * t);
        block.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), 0.6 * t);
        off = Math.max(off, Vector3.distance(placeOn(player, block), start));
        return false;
      },
      fps
    );
    expect(player.active).toBe('hang');
    // One frame behind at most, as the wall is moved after the step here
    expect(off).toBeLessThan((3 / fps) * 1.5);
    const look = block.worldMatrix.transformVectorAffine(new Vector3(0, 0, 1), new Vector3());
    expect(Vector3.distance(player.moves.facing as Vector3, look)).toBeLessThan((3 / fps) * 1.5);
    expect(player.at.y).toBeGreaterThan(1.4);
  });

  test('falls when the wall is taken away, or hidden', () => {
    for (const take of [
      (node: ReturnType<typeof wall>) => void node.remove(),
      (node: ReturnType<typeof wall>) => void (node.showState = 'hidden')
    ]) {
      const scene = stage();
      const block = wall(scene, 3);
      const player = hang(scene);
      take(block);
      expect(run(scene, 1, () => player.controller.isGrounded)).not.toBeNull();
      expect(player.active).toBeNull();
    }
  });

  test('is broken off from outside, and takes hold again after a while', () => {
    const scene = stage();
    wall(scene, 2.8);
    const player = hang(scene);
    player.moves.stop(0.2);
    expect(player.active).toBeNull();
    expect(player.controller.grip).toBeNull();
    player.direction = FORWARD.clone();
    // It has fallen for that long
    expect(run(scene, 1, () => player.active === 'hang')).toBeCloseTo(0.2, 1);
    player.moves.stop();
    expect(run(scene, 1, () => player.active === 'hang')).toBeNull();
    player.jump = true;
    expect(run(scene, 1, () => player.active === 'hang')).not.toBeNull();
  });

  test('in a part of the scene that is moved, turned and scaled', () => {
    const scene = stage();
    const block = wall(scene, 2.8);
    const player = new Player(scene, [0, 0.04, 0.1]);
    const group = slab(scene, [30, -5, 30], [1, 1, 1]);
    group.position.setXYZ(3, -1, 2);
    group.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), 1);
    player.node.reparent(group);
    player.node.position = group.worldToThis(v3(0, 0.04, 0.1), new Vector3());
    run(scene, 0.2);
    player.direction = FORWARD.clone();
    player.jump = true;
    expect(run(scene, 1.5, () => player.active === 'hang')).not.toBeNull();
    player.direction = Vector3.zero();
    run(scene, 0.3);
    expectNear(player.node.getWorldPosition(), [0, 0.6, 0.18]);
    player.up = 1;
    expect(run(scene, 2, () => player.controller.isGrounded && !player.active)).not.toBeNull();
    expectNear(player.node.getWorldPosition(), [0, 2.84, 0.65]);
    expect(block.parent).toBe(scene.rootNode);
  });
});

describe('climbing down over an edge', () => {
  test('ends hanging from it, or standing where the ground is near', () => {
    for (const [height, feet] of [
      [3, 0.8],
      [2.1, 0.04]
    ]) {
      const scene = stage();
      wall(scene, height);
      const player = new Player(scene, [0, height + 0.04, 0.7]);
      run(scene, 0.2);
      player.direction = v3(0, 0, -0.1);
      player.speed = 0;
      player.drop = true;
      expect(run(scene, 0.2, () => player.active === 'hang')).not.toBeNull();
      run(scene, 1);
      expect(player.active).toBe('hang');
      expectNear(player.at, [0, feet, 0.18]);
      // Turned round: it looks at the wall
      expect(xyz(player.moves.facing as Vector3)).toEqual([0, 0, 1]);
      player.up = 1;
      expect(run(scene, 2, () => player.controller.isGrounded && !player.active)).not.toBeNull();
      expect(player.at.y).toBeCloseTo(height + 0.04, 1);
    }
  });

  test('is not done where it is not deep, away from the edge, or where something is in the way', () => {
    for (const [height, z, block] of [
      [1, 0.7, false],
      [3, 1.5, false],
      [3, 0.7, true]
    ] as const) {
      const scene = stage();
      wall(scene, height);
      if (block) {
        slab(scene, [0, 2, 0.1], [6, 2, 0.4]);
      }
      const player = new Player(scene, [0, height + 0.04, z]);
      player.speed = 0;
      run(scene, 0.2);
      player.direction = v3(0, 0, -1);
      player.drop = true;
      run(scene, 0.3);
      expect(player.started).toEqual([]);
    }
  });
});
