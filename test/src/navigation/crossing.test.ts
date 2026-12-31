import type { NavLinkCrossing, Scene, SceneNode } from '@zephyr3d/scene';
import {
  bake,
  box,
  DT,
  flat,
  gap,
  heading,
  link,
  loadNavigation,
  run,
  stage,
  v3,
  walker,
  watch
} from './helpers';

beforeAll(loadNavigation);

/** Notes down who tells what about a link */
function listen(scene: Scene, ...from: { on: any }[]) {
  const heard: string[] = [];
  const names = ['agent', 'link'];
  from.forEach((source, i) => {
    source.on('linkstart', (crossing: NavLinkCrossing) => {
      heard.push(`${names[i]} starts`);
      expect([crossing.ended, crossing.completed]).toEqual([false, false]);
    });
    source.on('linkend', (crossing: NavLinkCrossing) => {
      heard.push(`${names[i]} ${crossing.completed ? 'ends' : 'breaks off'}`);
      expect(crossing.ended).toBe(true);
    });
  });
  return heard;
}

const HEARD_ALL = ['agent starts', 'link starts', 'agent ends', 'link ends'];

/** A wall right across, with one way through it */
async function wall() {
  const { scene, volume } = stage();
  box(scene, [0, 1, 0], [0.4, 2, 24]);
  await bake(volume);
  return { scene, door: link(scene, [-0.7, 0, 0], [0.7, 0, 0]) };
}

function follow(node: SceneNode) {
  const at = [node.getWorldPosition()];
  return { at, note: () => at.push(node.getWorldPosition()) };
}

describe('an agent on a link', () => {
  test('goes straight through a door without stopping', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-5, 0, 2]);
    const heard = listen(scene, agent, door);
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    const track = follow(node);
    const crossed: number[] = [];
    await run(
      scene,
      8,
      () => !!move.result,
      () => {
        track.note();
        if (agent.crossing) {
          expect(agent.crossing.link).toBe(door);
          expect(node.position.z).toBeCloseTo(0, 1);
          crossed.push(node.position.x);
        }
      }
    );
    expect([move.result, heard]).toEqual(['reached', HEARD_ALL]);
    expect([crossed[0] < -0.6, crossed.at(-1)! > 0.5]).toEqual([true, true]);
    const steps = track.at.slice(1).map((p, i) => flat(p, track.at[i]) / DT);
    expect(Math.max(...steps)).toBeLessThan(3.6);
    const middle = steps
      .slice(
        40,
        steps.findIndex((_, i) => track.at[i].x > 3)
      )
      .sort((a, b) => a - b);
    // But for the frame in which it gets to the end
    expect(middle[1]).toBeGreaterThan(3.3);
    expect(agent.crossing).toBeNull();
  });

  test.each([
    ['down', 0, -2, 0.5],
    ['up', 0, 1.5, 0.8],
    ['flat, without rising', 0, 0, 0]
  ])('jumps %s as something thrown would', async (_, from, to, jumpHeight) => {
    const { scene, volume } = gap(to);
    await bake(volume);
    const jump = link(scene, [-1.4, from, 0], [1.4, to, 0], { motion: 'jump', jumpHeight });
    const { node, agent } = walker(scene, [-6, 0, 0]);
    const move = watch(agent.moveTo(v3(6, to, 0)));
    const flight: { x: number; y: number }[] = [];
    await run(
      scene,
      8,
      () => !!move.result,
      () => {
        if (agent.crossing) {
          flight.push({ x: node.position.x, y: node.position.y });
        }
      }
    );
    expect(move.result).toBe('reached');
    expect(jump.motion).toBe('jump');
    const top = Math.max(from, to) + jumpHeight;
    if (jumpHeight > 0) {
      expect(Math.abs(Math.max(...flight.map((p) => p.y)) - top)).toBeLessThan(0.02);
      const seconds = Math.sqrt((2 * (top - from)) / 9.81) + Math.sqrt((2 * (top - to)) / 9.81);
      expect(Math.abs(flight.length * DT - seconds)).toBeLessThan(0.04);
      // Even sideways, and bent downwards all the way
      const [a, b, c] = [5, 6, 7].map((i) => flight[i]);
      expect(b.x - a.x).toBeCloseTo(c.x - b.x, 5);
      expect((c.y - 2 * b.y + a.y) / DT ** 2).toBeCloseTo(-9.81, 1);
    } else {
      // Nothing to fly along, so it walks over
      expect(Math.max(...flight.map((p) => Math.abs(p.y)))).toBeLessThan(0.01);
      expect(Math.abs(flight.length * DT - 2.8 / 3.5)).toBeLessThan(0.04);
    }
    expect(node.position.y).toBeCloseTo(to, 1);
  });

  test('climbs up and down a ladder, facing it', async () => {
    const { scene, volume } = gap(3);
    await bake(volume);
    link(scene, [-1.4, 0, 0], [1.4, 3, 0], { motion: 'climb', speed: 1.5 });
    const { node, agent } = walker(scene, [-6, 0, 0]);
    for (const [goal, side] of [
      [v3(6, 3, 0), -1.4],
      [v3(-6, 0, 0), -1.4]
    ] as const) {
      const move = watch(agent.moveTo(goal));
      let climbing = 0;
      await run(
        scene,
        12,
        () => !!move.result,
        () => {
          const { x, y } = node.position;
          if (agent.crossing && y > 0.05 && y < 2.95) {
            climbing++;
            expect(x).toBeCloseTo(side, 1);
            expect(y > 1 && y < 2 ? Math.abs(heading(node) - 90) : 0).toBeLessThan(2);
          }
        }
      );
      expect(move.result).toBe('reached');
      expect(Math.abs(climbing * DT - 2.9 / 1.5)).toBeLessThan(0.1);
    }
  });

  test('waits for the door to open, while others walk around it', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0]);
    const heard = listen(scene, agent, door);
    let open!: () => void;
    door.on('linkstart', (crossing) => crossing.waitFor(new Promise<void>((resolve) => (open = resolve))));
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 2);
    expect(flat(node.position, door.start)).toBeLessThan(0.05);
    expect([move.result, heard, !!agent.crossing]).toEqual(['', HEARD_ALL.slice(0, 2), true]);
    expect(agent.velocity.magnitude).toBe(0);
    expect(heading(node)).toBeCloseTo(90, 0);
    const other = walker(scene, [-0.7, 0, -4]);
    const past = watch(other.agent.moveTo(v3(-0.7, 0, 4)));
    let nearest = Infinity;
    await run(
      scene,
      6,
      () => !!past.result,
      () => (nearest = Math.min(nearest, flat(node.position, other.node.position)))
    );
    expect(past.result).toBe('reached');
    expect(nearest).toBeGreaterThan(0.5);
    expect(flat(node.position, door.start)).toBeLessThan(0.05);
    open();
    await run(scene, 5, () => !!move.result);
    expect([move.result, heard]).toEqual(['reached', HEARD_ALL]);
  });

  test('goes on when what it waited for fails', async () => {
    const { scene, door } = await wall();
    const { agent } = walker(scene, [-3, 0, 0]);
    const said = jest.spyOn(console, 'error').mockImplementation(() => {});
    agent.on('linkstart', (crossing) => {
      crossing.waitFor(Promise.reject(new Error('stuck')));
      crossing.waitFor(Promise.resolve());
    });
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 5, () => !!move.result);
    expect([move.result, door.enabled]).toEqual(['reached', true]);
    expect(said.mock.calls.flat().join()).toContain('stuck');
    said.mockRestore();
  });

  test.each([
    ['at the other end', [0.7, 0, 0]],
    ['somewhere else', [3, 0, 5]]
  ])('is carried by a script and set down %s', async (_, down) => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0]);
    const heard = listen(scene, agent, door);
    let lift: NavLinkCrossing | null = null;
    agent.on('linkstart', (crossing) => {
      crossing.takeOver();
      lift = crossing;
    });
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 3, () => !!lift);
    for (let i = 0; i < 30; i++) {
      node.position.y += 0.1;
      await run(scene, 0.001);
      expect(node.position.y).toBeCloseTo((i + 1) * 0.1, 4);
    }
    node.position.setXYZ(down[0], down[1], down[2]);
    lift!.finish();
    await run(scene, 0.001);
    expect(heard).toEqual(HEARD_ALL);
    const track = follow(node);
    await run(scene, 5, () => !!move.result, track.note);
    expect(move.result).toBe('reached');
    expect(flat(track.at[0], { x: down[0], z: down[2] })).toBeLessThan(0.1);
  });

  test('gets to the other end first when it is stopped or sent elsewhere on it', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0]);
    const heard = listen(scene, agent, door);
    void agent.moveTo(v3(5, 0, 0));
    await run(scene, 3, () => !!agent.crossing && node.position.x > -0.3);
    agent.stop();
    await run(scene, 1);
    expect(heard).toEqual(HEARD_ALL);
    expect(flat(node.position, door.end)).toBeLessThan(0.05);
    expect(agent.velocity.magnitude).toBe(0);
    // Back the other way, and turned around on the way
    void agent.moveTo(v3(-5, 0, 0));
    await run(scene, 3, () => !!agent.crossing && node.position.x < 0.3);
    const move = watch(agent.moveTo(v3(5, 0, 3)));
    let farthest = 0;
    await run(
      scene,
      6,
      () => !!move.result,
      () => (farthest = Math.min(farthest, node.position.x))
    );
    expect(move.result).toBe('reached');
    expect(Math.abs(farthest + 0.7)).toBeLessThan(0.1);
    expect(heard).toEqual([...HEARD_ALL, ...HEARD_ALL, ...HEARD_ALL]);
  });

  test('stops at once while it only gets near', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0]);
    const heard = listen(scene, agent, door);
    void agent.moveTo(v3(5, 0, 0));
    await run(scene, 3, () => flat(node.position, door.start) < 0.5);
    agent.stop();
    const { x } = node.position;
    await run(scene, 0.5);
    expect([node.position.x, heard, agent.crossing]).toEqual([x, [], null]);
  });

  test.each([2, 0.5])('looks for another way when it is turned off %d before it', async (left) => {
    const { scene, door } = await wall();
    const other = link(scene, [-0.7, 0, 6], [0.7, 0, 6]);
    const { node, agent } = walker(scene, [-4, 0, 0]);
    const heard = listen(scene, agent, door);
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 3, () => flat(node.position, door.start) < left);
    door.enabled = false;
    let widest = 0;
    await run(
      scene,
      10,
      () => !!move.result,
      () => (widest = Math.max(widest, node.position.z))
    );
    expect([move.result, heard.filter((h) => h.startsWith('link'))]).toEqual(['reached', []]);
    expect(widest).toBeCloseTo(6, 1);
    // With none left there is no way
    const back = watch(agent.moveTo(v3(-5, 0, 0)));
    await run(scene, 0.5);
    expect(agent.path!.links.length).toBe(1);
    other.remove();
    // It gets as near as it can, unless told not to go then
    await run(scene, 4, () => !!back.result);
    expect([back.result, node.position.x < 0.7]).toEqual(['unreachable', true]);
  });

  test('gets across one that is turned off or removed under it', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0]);
    const heard = listen(scene, agent, door);
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 3, () => !!agent.crossing && node.position.x > -0.3);
    door.remove();
    await run(scene, 5, () => !!move.result);
    expect([move.result, heard]).toEqual(['reached', HEARD_ALL]);
    expect(door.disposed).toBe(false);
  });

  test('breaks off when it is turned off or removed itself', async () => {
    for (const how of ['disabled', 'removed'] as const) {
      const { scene, door } = await wall();
      const { node, agent } = walker(scene, [-3, 0, 0]);
      const heard = listen(scene, agent, door);
      void agent.moveTo(v3(5, 0, 0));
      await run(scene, 3, () => !!agent.crossing && node.position.x > -0.3);
      const crossing = agent.crossing!;
      if (how === 'disabled') {
        agent.enabled = false;
      } else {
        node.remove();
      }
      const { x } = node.position;
      await run(scene, 0.3);
      expect([how, heard.at(-1), crossing.ended, crossing.completed, node.position.x]).toEqual([
        how,
        'link breaks off',
        true,
        false,
        x
      ]);
    }
  });

  test('stands still at speed 0, before it and while it waits', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0]);
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 3, () => flat(node.position, door.start) < 0.5);
    agent.speed = 0;
    await run(scene, 0.1);
    const { x } = node.position;
    await run(scene, 2);
    expect([node.position.x, agent.crossing]).toEqual([x, null]);
    agent.on('linkstart', () => {
      agent.speed = 0;
    });
    agent.speed = 3.5;
    await run(scene, 2);
    expect([!!agent.crossing, flat(node.position, door.start) < 0.01]).toEqual([true, true]);
    agent.speed = 2;
    await run(scene, 6, () => !!move.result);
    expect(move.result).toBe('reached');
  });

  test('goes over one after another, and after someone who does', async () => {
    const { scene, volume } = stage();
    const walls = [-4, 0, 4];
    walls.forEach((x) => box(scene, [x, 1, 0], [0.4, 2, 24]));
    await bake(volume);
    walls.forEach((x, i) => link(scene, [x - 0.6, 0, i * 2], [x + 0.6, 0, i * 2]));
    const hare = walker(scene, [-7, 0, 0]);
    const hound = walker(scene, [-9, 0, 0], { speed: 5 });
    const [flees, hunts] = [watch(hare.agent.moveTo(v3(7, 0, 4))), watch(hound.agent.moveTo(hare.node))];
    await run(scene, 12, () => !!hunts.result);
    expect(hunts.result).toBe('reached');
    expect(flat(hare.node.position, hound.node.position)).toBeLessThan(1);
    await run(scene, 12, () => !!flees.result);
    expect(flees.result).toBe('reached');
  });

  test('several get through one door', async () => {
    const { scene } = await wall();
    const walkers = Array.from({ length: 6 }, (_, i) => walker(scene, [-4 - (i % 2), 0, i - 2.5]));
    const moves = walkers.map(({ agent }, i) => watch(agent.moveTo(v3(5 + (i % 2), 0, i * 1.2 - 3))));
    await run(scene, 15, () => moves.every((move) => move.result));
    expect(moves.map((move) => move.result)).toEqual(walkers.map(() => 'reached'));
  });

  test('that a script moves is told where to, and is across once it is there', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0], { movesNode: false });
    const heard = listen(scene, agent, door);
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(
      scene,
      8,
      () => !!move.result,
      () => {
        node.position.x += agent.velocity.x * DT;
        node.position.z += agent.velocity.z * DT;
      }
    );
    expect([move.result, heard]).toEqual(['reached', HEARD_ALL]);
  });

  test('sent back to its spawn point in the middle of one, it goes on from there', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0]);
    const heard = listen(scene, agent, door);
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 3, () => !!agent.crossing && node.position.x > -0.3);
    node.position.setXYZ(-6, 0, 5);
    await run(scene, 0.1);
    expect([agent.crossing, node.position.x < -5]).toEqual([null, true]);
    await run(scene, 8, () => !!move.result);
    expect([move.result, heard]).toEqual([
      'reached',
      ['agent starts', 'link starts', 'agent breaks off', 'link breaks off', ...HEARD_ALL]
    ]);
  });

  test('that is thrown off its way by hand before one starts again from there', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0]);
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 3, () => flat(node.position, door.start) < 0.5);
    node.position.setXYZ(-6, 0, 5);
    const track = follow(node);
    await run(scene, 8, () => !!move.result, track.note);
    expect(move.result).toBe('reached');
    const steps = track.at.slice(1).map((p, i) => flat(p, track.at[i]) / DT);
    expect(Math.max(...steps)).toBeLessThan(3.7);
  });
});
