import { Quaternion, Vector3 } from '@zephyr3d/base';
import { FORWARD, loadPhysics, Player, run, slab, stage, v3, xyz } from './helpers';

beforeAll(loadPhysics);

/** Hangs, goes along to the right for some seconds, then up */
function around(player: Player, scene: ReturnType<typeof stage>, seconds: number) {
  run(scene, 0.2);
  player.direction = FORWARD.clone();
  player.jump = true;
  expect(run(scene, 1.5, () => player.active === 'hang')).not.toBeNull();
  player.direction = Vector3.zero();
  player.side = -1;
  run(scene, seconds);
  return player.at;
}

test('goes around a round tower, hanging from its top', () => {
  const scene = stage();
  const tower = slab(scene, [0, 2.6, 2], [3, 2.6, 3]);
  Object.assign(tower.physics!.colliders[0], { shape: 'cylinder', radius: 1.5, height: 2.6 });
  const player = new Player(scene, [0, 0.04, 0.1]);
  // Half of a circle that its middle goes along
  const at = around(player, scene, (Math.PI * 1.82) / 1);
  expect(player.active).toBe('hang');
  expect(Math.hypot(at.x, at.z - 2)).toBeCloseTo(1.82, 1);
  expect(at.z).toBeGreaterThan(3.6);
  player.side = 0;
  player.up = 1;
  expect(run(scene, 2, () => player.controller.isGrounded && !player.active)).not.toBeNull();
  expect(player.at.y).toBeCloseTo(2.64, 1);
});

test('does not let go of a round tower when a key held to go along points away from it further on', () => {
  const scene = stage();
  const tower = slab(scene, [0, 2.6, 2], [3, 2.6, 3]);
  Object.assign(tower.physics!.colliders[0], { shape: 'cylinder', radius: 1.5, height: 2.6 });
  // As seen from a camera that does not turn along
  const key = Vector3.zero();
  let player: Player | null = null;
  scene.physicsWorld!.on('fixedupdate', () => {
    if (player?.active === 'hang') {
      const { facing } = player.moves;
      player.up = Vector3.dot(key, facing);
      player.side = key.z * facing.x - key.x * facing.z;
    }
  });
  player = new Player(scene, [0, 0.04, 0.1]);
  around(player, scene, 0.3);
  key.setXYZ(-1, 0, 0);
  run(scene, 5);
  expect(player.active).toBe('hang');
  // As far as the key is of any use there
  const aside = player.at;
  expect(aside.x).toBeLessThan(-1.6);
  // Further on with another
  key.setXYZ(0, 0, 1);
  run(scene, 1);
  expect(player.active).toBe('hang');
  expect(player.at.z).toBeGreaterThan(aside.z + 0.5);
  // Let go of, and then away from it
  key.setXYZ(0, 0, 0);
  run(scene, 0.2);
  key.setXYZ(-1, 0, 0);
  run(scene, 0.2);
  expect(player.active).toBeNull();
});

test('gets onto blocks that are turned, or lean back', () => {
  for (const [turn, lean] of [
    [30, 0],
    [0, 10],
    [20, 10]
  ]) {
    const scene = stage();
    const block = slab(scene, [0, 1, 1.6], [3, 1.6, 2]);
    const about = (axis: Vector3, degrees: number) =>
      Quaternion.fromAxisAngle(axis, (degrees * Math.PI) / 180);
    block.rotation = Quaternion.multiply(
      about(Vector3.axisPY(), turn),
      about(Vector3.axisPX(), lean),
      new Quaternion()
    );
    const player = new Player(scene, [0, 0.04, -0.6]);
    player.speed = 2;
    run(scene, 0.2);
    player.direction = v3(0, 0, 1);
    run(scene, 0.5);
    player.jump = true;
    expect([turn, lean, run(scene, 1, () => player.started.length > 0) !== null]).toEqual([turn, lean, true]);
    player.direction = Vector3.zero();
    run(scene, 1.5);
    expect([turn, lean, player.started, player.controller.isGrounded, player.at.y > 0.8]).toEqual([
      turn,
      lean,
      ['obstacle'],
      true,
      true
    ]);
    expect(xyz(player.at)).not.toBeNull();
  }
});
