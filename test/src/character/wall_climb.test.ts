import { Quaternion, Vector3 } from '@zephyr3d/base';
import { HangMove, ObstacleMove } from '@zephyr3d/character';
import { FORWARD, loadPhysics, Player, run, slab, stage, wall } from './helpers';
import { WallClimbMove } from './wall_climb';

beforeAll(loadPhysics);

function climber(scene: ReturnType<typeof stage>, climb: WallClimbMove, at = [0, 0.04, 0.1]) {
  const player = new Player(scene, at, {
    moves: [new ObstacleMove(), new HangMove({ from: ['wall climb'] }), climb]
  });
  run(scene, 0.2);
  player.direction = FORWARD.clone();
  player.jump = true;
  return player;
}

describe('climbing any wall, written outside of the package', () => {
  test('goes up a high wall, and from there hangs and gets onto its top', () => {
    const scene = stage();
    wall(scene, 7);
    const player = climber(scene, new WallClimbMove());
    player.up = 1;
    expect(run(scene, 10, () => player.controller.isGrounded && player.at.y > 6)).not.toBeNull();
    expect(player.started[0]).toBe('wall climb');
    expect(player.started.at(-1)).toBe('obstacle');
    expect(player.at.y).toBeCloseTo(7.04, 1);
  });

  test('falls when it is out of stamina, and has it again on the ground', () => {
    const scene = stage();
    wall(scene, 7);
    const climb = new WallClimbMove(2);
    const player = climber(scene, climb);
    player.up = 1;
    let top = 0;
    run(scene, 5, () => {
      top = Math.max(top, player.at.y);
      return player.controller.isGrounded && top > 1;
    });
    expect(top).toBeLessThan(3.5);
    expect(player.at.y).toBeCloseTo(0.04, 1);
    run(scene, 0.1);
    expect(climb.stamina).toBe(2);
  });

  test('goes sideways, down again, and jumps off', () => {
    const scene = stage();
    wall(scene, 7);
    const player = climber(scene, new WallClimbMove());
    player.up = 1;
    run(scene, 2);
    player.up = 0;
    player.side = 1;
    run(scene, 1);
    expect(player.at.x).toBeCloseTo(-1.2, 0);
    player.side = 0;
    player.direction = Vector3.zero();
    const y = player.at.y;
    player.up = -1;
    run(scene, 0.5);
    expect(player.at.y).toBeLessThan(y - 0.4);
    player.jump = true;
    run(scene, 0.5);
    expect([player.active, player.at.z < -0.5]).toEqual([null, true]);
  });

  test('goes along with a tower that turns and rises', () => {
    const scene = stage();
    const tower = slab(scene, [0, 7, 1.5], [2, 7, 2], { motionType: 'kinematic' });
    const player = climber(scene, new WallClimbMove());
    player.up = 1;
    run(scene, 2);
    player.up = 0;
    const height = player.at.y - tower.position.y;
    let t = 0;
    run(scene, 3, () => {
      t += 1 / 60;
      tower.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), t);
      tower.position.y = 3.5 + 0.3 * t;
      return !player.active;
    });
    expect(player.active).toBe('wall climb');
    expect(player.at.y - tower.position.y).toBeCloseTo(height, 1);
    // Round to the other side of it, nearly
    expect(player.at.z).toBeGreaterThan(2.5);
  });
});
