import * as RAPIER from '@dimforge/rapier3d-simd-compat';
import { Vector3 } from '@zephyr3d/base';
import type { Scene } from '@zephyr3d/scene';
import { CharacterController, Collider, NavAgent, NodePhysics, RigidBody, SceneNode } from '@zephyr3d/scene';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';
import { bake, box, flat, gap, link, loadNavigation, stage, turn, v3, watch } from './helpers';

beforeAll(async () => {
  await loadNavigation();
  await (RAPIER as any).init();
  await initPhysics(rapierPhysics, { rapier: RAPIER } as any);
});

function character(scene: Scene, at: number[], init: Partial<NavAgent> = {}) {
  const node = new SceneNode(scene);
  node.position.setXYZ(at[0], at[1], at[2]);
  const controller = new CharacterController();
  node.physics = new NodePhysics({ character: controller });
  node.navAgent = Object.assign(new NavAgent(), init);
  return { node, controller, agent: node.navAgent! };
}

/** Lets time pass as frames of a scene do, first the navigation and then the physics */
async function run(scene: Scene, seconds: number, until?: () => boolean, each?: () => void, fps = 60) {
  for (let t = 0; t < seconds; t += 1 / fps) {
    scene.navigation!.update(1 / fps);
    scene.physicsWorld!.update(1 / fps);
    await Promise.resolve();
    each?.();
    if (until?.()) {
      return t;
    }
  }
  return seconds;
}

test.each([30, 60, 144])(
  'a character falls to the ground and walks at its speed, at %i frames',
  async (fps) => {
    const { scene, volume } = stage();
    await bake(volume);
    const { node, agent, controller } = character(scene, [-6, 1.2, 0]);
    await run(scene, 1, undefined, undefined, fps);
    expect(node.position.y).toBeCloseTo(0.04, 2);
    expect(controller.isGrounded).toBe(true);
    expect(flat(node.position, { x: -6, z: 0 })).toBeLessThan(1e-4);
    const move = watch(agent.moveTo(new Vector3(6, 0, 0)));
    let last = -6;
    let slowest = Infinity;
    const time = await run(
      scene,
      8,
      () => !!move.result,
      () => {
        const x = node.position.x;
        if (x > -4 && x < 4) {
          slowest = Math.min(slowest, (x - last) * fps);
        }
        last = x;
      },
      fps
    );
    expect(move.result).toBe('reached');
    expect(time).toBeGreaterThan(12 / 3.5);
    expect(time).toBeLessThan(12 / 3.5 + 0.9);
    // The node moves evenly, also where frames and steps of the physics do not match
    expect(slowest).toBeGreaterThan(3.3);
    expect(flat(node.position, { x: 6, z: 0 })).toBeLessThan(0.15);
  }
);

test('it climbs ramps and stairs without slowing down', async () => {
  const { scene, volume } = stage();
  // A ramp of 30 degrees up to a platform at 2, and stairs of 0.2 down from it
  const run30 = 2 / Math.tan(Math.PI / 6);
  const ramp = box(scene, [-2 - run30 / 2, 1 - 0.1 / Math.cos(Math.PI / 6), 0], [4, 0.2, 3]);
  turn(ramp, new Vector3(0, 0, 1), 30);
  box(scene, [0, 1, 0], [4, 2, 3]);
  for (let i = 1; i < 10; i++) {
    box(scene, [2 + i * 0.4 - 0.2, 1 - i * 0.1, 0], [0.4, 2 - i * 0.2, 3]);
  }
  await bake(volume);
  const { node, agent } = character(scene, [-8, 0, 0], { speed: 3 });
  await run(scene, 0.2);
  const move = watch(agent.moveTo(new Vector3(8, 0, 0)));
  let highest = 0;
  const time = await run(
    scene,
    12,
    () => !!move.result,
    () => (highest = Math.max(highest, node.position.y))
  );
  expect([move.result, Math.abs(node.position.z) < 0.3]).toEqual(['reached', true]);
  expect(highest).toBeCloseTo(2.04, 1);
  expect(time).toBeLessThan(16 / 3 + 1);
  // And back up the stairs
  const back = watch(agent.moveTo(new Vector3(-8, 0, 0)));
  const other = await run(scene, 12, () => !!back.result);
  expect(back.result).toBe('reached');
  expect(other).toBeLessThan(16 / 3 + 1.5);
});

test('it slides past what the nav mesh knows nothing of, or is blocked by it', async () => {
  const { scene, volume } = stage();
  await bake(volume);
  const post = box(scene, [0, 1, 0.2], [1, 2, 1], 'cylinder');
  const { node, agent } = character(scene, [-4, 0, 0]);
  let move = watch(agent.moveTo(new Vector3(4, 0, 0)));
  await run(scene, 10, () => !!move.result);
  expect(move.result).toBe('reached');
  post.remove();
  box(scene, [0, 1, 0], [1, 2, 8]);
  move = watch(agent.moveTo(new Vector3(-4, 0, 0)));
  const time = await run(scene, 12, () => !!move.result);
  expect(move.result).toBe('blocked');
  expect(node.position.x).toBeCloseTo(0.8, 1);
  expect(time).toBeGreaterThan(4.5);
  expect(time).toBeLessThan(8);
});

test('time that the physics does not go on does not count', async () => {
  const { scene, volume } = stage();
  await bake(volume);
  const { node, agent } = character(scene, [-4, 0, 0]);
  const move = watch(agent.moveTo(new Vector3(4, 0, 0)));
  await run(scene, 0.5);
  const x = node.position.x;
  for (let i = 0; i < 600; i++) {
    scene.navigation!.update(1 / 60);
    await Promise.resolve();
  }
  expect([move.result, node.position.x]).toEqual(['', x]);
  await run(scene, 5, () => !!move.result);
  expect(move.result).toBe('reached');
});

test('characters pass each other without getting stuck, and follow a teleport', async () => {
  const { scene, volume } = stage();
  await bake(volume);
  const all = Array.from({ length: 12 }, (_, i) => {
    const angle = (i / 12) * Math.PI * 2;
    return character(scene, [6 * Math.cos(angle), 0, 6 * Math.sin(angle)]);
  });
  const moves = all.map(({ node, agent }) =>
    watch(agent.moveTo(new Vector3(-node.position.x, 0, -node.position.z)))
  );
  let least = Infinity;
  const time = await run(
    scene,
    20,
    () => moves.every(({ result }) => result),
    () =>
      all.forEach((a, i) =>
        all.slice(0, i).forEach((b) => (least = Math.min(least, flat(a.node.position, b.node.position))))
      )
  );
  expect(moves.filter(({ result }) => result === 'reached').length).toBe(12);
  expect(least).toBeGreaterThan(0.55);
  expect(time).toBeLessThan(10);

  const { node, agent } = all[0];
  const goal = new Vector3(8, 0, 8);
  const move = watch(agent.moveTo(goal));
  await run(scene, 0.5);
  node.position.setXYZ(8, 0, 4);
  await run(scene, 2.5, () => !!move.result);
  expect(move.result).toBe('reached');
});

test('a script takes the character over and gives it back', async () => {
  const { scene, volume } = stage();
  await bake(volume);
  const { node, agent, controller } = character(scene, [-6, 0, 0]);
  await run(scene, 0.2);
  const move = watch(agent.moveTo(new Vector3(6, 0, 0)));
  await run(scene, 1);
  agent.enabled = false;
  let speed = 5;
  let highest = 0;
  await run(
    scene,
    3,
    () => controller.isGrounded && speed < 0,
    () => {
      speed -= 9.81 / 60;
      controller.move(new Vector3(0, speed / 60, 0));
      highest = Math.max(highest, node.position.y);
    }
  );
  expect(highest).toBeGreaterThan(1);
  expect(move.result).toBe('');
  agent.enabled = true;
  await run(scene, 5, () => !!move.result);
  expect(move.result).toBe('reached');
});

test('it goes after a character that jumps, and steers a script that moves it', async () => {
  const { scene, volume } = stage();
  await bake(volume);
  const { node, agent } = character(scene, [-6, 0, 0]);
  const player = new SceneNode(scene);
  player.position.setXYZ(5, 0, 0);
  const move = watch(agent.moveTo(player));
  let t = 0;
  await run(
    scene,
    10,
    () => !!move.result,
    () => {
      t += 1 / 60;
      player.position.setXYZ(5, 4 * Math.abs(Math.sin(t * 3)), 0);
    }
  );
  expect(move.result).toBe('reached');
  expect(flat(node.position, player.position)).toBeLessThan(0.15);

  // Without the physics of a character, a script moves the node along the velocity
  const other = new SceneNode(scene);
  other.position.setXYZ(-6, 0, 5);
  other.physics = new NodePhysics({ body: Object.assign(new RigidBody(), { motionType: 'kinematic' }) });
  other.navAgent = Object.assign(new NavAgent(), { movesNode: false });
  const steered = watch(other.navAgent.moveTo(new Vector3(6, 0, 5)));
  await run(
    scene,
    8,
    () => !!steered.result,
    () => {
      const { x, z } = other.navAgent!.velocity;
      other.position.setXYZ(other.position.x + x / 60, 0, other.position.z + z / 60);
    }
  );
  expect(steered.result).toBe('reached');
});

describe('a character on a link', () => {
  const cases = [
    ['walk', 0, 60],
    ['jump', -2, 60],
    ['jump', 1.5, 30],
    ['climb', 3, 144]
  ] as const;
  test.each(cases)('gets over to where it is on the ground again: %s to %d', async (motion, to, fps) => {
    const { scene, volume } = gap(to);
    await bake(volume);
    link(scene, [-1.4, 0, 0], [1.4, to, 0], { motion, speed: motion === 'climb' ? 2 : 0 });
    const { node, agent, controller } = character(scene, [-6, 0.1, 0]);
    await run(scene, 0.3, undefined, undefined, fps);
    for (const goal of [v3(6, to, 0), v3(-6, 0, 0)]) {
      const move = watch(agent.moveTo(goal));
      let last = node.getWorldPosition();
      let fastest = 0;
      let landed = -1;
      let lowest = Infinity;
      await run(
        scene,
        12,
        () => !!move.result,
        () => {
          const at = node.getWorldPosition();
          fastest = Math.max(fastest, flat(at, last) * fps);
          last = at;
          lowest = Math.min(lowest, at.y);
          if (agent.crossing) {
            landed = 0;
          } else if (landed >= 0 && landed++ < 5) {
            // Neither falls nor hangs in the air after it
            const floor = goal.y;
            expect(Math.abs(at.y - floor)).toBeLessThan(0.08);
          }
        },
        fps
      );
      expect([move.result, landed > 5, controller.isGrounded]).toEqual(['reached', true, true]);
      expect(flat(node.position, goal)).toBeLessThan(0.15);
      expect(lowest).toBeGreaterThan(Math.min(0, to) - 0.05);
      if (motion !== 'jump') {
        expect(fastest).toBeLessThan(4);
      }
    }
  });

  test('stays on the ground while it waits, and falls when it is let go in the air', async () => {
    const { scene, volume } = gap();
    await bake(volume);
    link(scene, [-1.4, 0, 0], [1.4, 0, 0]);
    const { node, agent, controller } = character(scene, [-4, 0.1, 0]);
    let open!: () => void;
    agent.on('linkstart', (crossing) => {
      crossing.waitFor(new Promise<void>((resolve) => (open = resolve)));
    });
    const move = watch(agent.moveTo(v3(4, 0, 0)));
    await run(scene, 2);
    expect([!!agent.crossing, controller.isGrounded, move.result]).toEqual([true, true, '']);
    expect(node.position.y).toBeCloseTo(0.04, 2);
    expect(flat(node.position, { x: -1.4, z: 0 })).toBeLessThan(0.08);
    open();
    await run(scene, 5, () => !!move.result);
    expect(move.result).toBe('reached');
    // Carried off by a script and let go above the ground
    agent.on('linkstart', (crossing) => {
      crossing.takeOver();
      open();
      node.position = v3(-4, 1.5, 0);
      crossing.finish();
    });
    const back = watch(agent.moveTo(v3(-6, 0, 0)));
    await run(scene, 5, () => !!back.result);
    expect([back.result, controller.isGrounded]).toEqual(['reached', true]);
    expect(node.position.y).toBeCloseTo(0.04, 2);
  });

  test('has the ladder for itself, while others stand clear of who gets on and off', async () => {
    const { scene, volume } = gap(3);
    await bake(volume);
    const ladder = link(scene, [-1.4, 0, 0], [1.4, 3, 0], { motion: 'climb', speed: 2 });
    ladder.capacity = 1;
    const all = [
      [-3, 0.1, 0.4],
      [-3.7, 0.1, -0.4],
      [-4.4, 0.1, 0],
      [3, 3.1, 0]
    ].map((at) => character(scene, at));
    const moves = all.map(({ agent, node }, i) =>
      watch(agent.moveTo(v3(node.position.x < 0 ? 5 : -6, node.position.x < 0 ? 3 : 0, i * 1.5 - 2)))
    );
    let most = 0;
    let least = Infinity;
    await run(
      scene,
      40,
      () => moves.every(({ result }) => result),
      () => {
        const on = all.filter(({ agent }) => agent.crossing);
        most = Math.max(most, on.length);
        for (const one of on) {
          for (const other of all) {
            if (other !== one && Math.abs(other.node.position.y - one.node.position.y) < 1) {
              least = Math.min(least, flat(other.node.position, one.node.position));
            }
          }
        }
      }
    );
    expect([moves.map(({ result }) => result), most]).toEqual([all.map(() => 'reached'), 1]);
    expect(least).toBeGreaterThan(0.6);
  });

  test('that falls off it looks for its way from where it lands', async () => {
    const { scene, volume } = gap(3);
    await bake(volume);
    link(scene, [-1.4, 0, 0], [1.4, 3, 0], { motion: 'climb' });
    const { node, agent, controller } = character(scene, [-4, 0.1, 0]);
    let tries = 0;
    agent.on('linkstart', (crossing) => {
      if (++tries === 1) {
        crossing.takeOver();
        node.position = v3(-1.6, 1.8, 0);
        crossing.fail(1);
      }
    });
    const lost = watch(agent.moveTo(v3(5, 3, 0), { partial: false }));
    await run(scene, 3, () => !!lost.result);
    expect(lost.result).toBe('unreachable');
    await run(scene, 1.5);
    expect([controller.isGrounded, node.position.y < 0.1]).toEqual([true, true]);
    const move = watch(agent.moveTo(v3(5, 3, 0)));
    await run(scene, 10, () => !!move.result);
    expect([move.result, tries]).toEqual(['reached', 2]);
  });

  test('takes a lift: a script has it wait, get on, ride and get off', async () => {
    const { scene, volume } = gap(3);
    await bake(volume);
    const lift = link(scene, [-1.4, 0, 0], [1.4, 3, 0]);
    lift.capacity = 1;
    const platform = new SceneNode(scene);
    platform.position.setXYZ(0, 1.4, 0);
    const collider = new Collider();
    collider.size = new Vector3(1.9, 0.2, 2);
    const body = Object.assign(new RigidBody(), { motionType: 'kinematic' });
    platform.physics = new NodePhysics({ body, colliders: [collider] });
    // It goes to a floor at 1.5 units per second
    let floor = 0;
    const top = () => platform.position.y + 0.1;
    const isThere = () => Math.abs(top() - floor) < 1e-3;
    const riders: (() => boolean)[] = [];
    scene.physicsWorld!.on('fixedupdate', (dt) => {
      const left = floor - top();
      platform.position.y += Math.sign(left) * Math.min(Math.abs(left), 1.5 * dt);
      for (const rider of riders.slice()) {
        if (rider()) {
          riders.splice(riders.indexOf(rider), 1);
        }
      }
    });
    lift.on('linkstart', (crossing) => {
      crossing.takeOver();
      const { controller, node } = all.find(({ agent }) => agent === crossing.agent)!;
      /** Walks to some place, and tells when it is there */
      const walkTo = (x: number, z: number) => {
        const { x: atX, z: atZ } = node.getWorldPosition();
        const left = Math.hypot(x - atX, z - atZ);
        const step = left > 0.05 ? Math.min(2 / 60, left) / left : 0;
        controller.move(new Vector3((x - atX) * step, -1 / 60, (z - atZ) * step));
        return left <= 0.05;
      };
      const phases = [
        () => ((floor = crossing.start.y), walkTo(crossing.start.x, 0) && isThere()),
        () => walkTo(0, 0),
        // Nothing moves it on the way
        () => ((floor = crossing.end.y), isThere()),
        () => walkTo(crossing.end.x, 0)
      ];
      riders.push(() => {
        if (phases[0]()) {
          phases.shift();
        }
        if (phases.length === 0) {
          crossing.finish();
        }
        return phases.length === 0;
      });
    });
    const all = [
      character(scene, [-4, 0.1, 0]),
      character(scene, [-5, 0.1, 0.5]),
      character(scene, [4, 3.1, 0])
    ];
    const moves = all.map(({ agent, node }, i) =>
      watch(agent.moveTo(node.position.x < 0 ? v3(6, 3, i * 1.5) : v3(-6, 0, 0)))
    );
    await run(scene, 40, () => moves.every(({ result }) => result));
    expect(moves.map(({ result }) => result)).toEqual(all.map(() => 'reached'));
    expect(all.map(({ node }) => Math.round(node.position.y))).toEqual([3, 3, 0]);
  });
});
