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

describe('a link with room for a few', () => {
  /** Some walkers on their way through a door from both sides, with who is on it at most and in what order */
  async function crowd(capacity: number, places: number[][], seconds = 40) {
    const { scene, door } = await wall();
    door.capacity = capacity;
    const walkers = places.map((at) => walker(scene, at));
    const order: number[] = [];
    door.on('linkstart', (crossing) => {
      order.push(walkers.findIndex(({ agent }) => agent === crossing.agent));
    });
    const moves = walkers.map(({ agent, node }, i) =>
      watch(agent.moveTo(v3(-Math.sign(node.position.x) * 6, 0, i * 1.3 - 3)))
    );
    let most = 0;
    let nearest = Infinity;
    await run(
      scene,
      seconds,
      () => moves.every((move) => move.result),
      () => {
        const on = walkers.filter(({ agent }) => agent.crossing);
        most = Math.max(most, on.length);
        for (const { node } of on) {
          for (const other of walkers) {
            if (other.node !== node) {
              nearest = Math.min(nearest, flat(other.node.position, node.position));
            }
          }
        }
      }
    );
    return { results: moves.map((move) => move.result), most, order, nearest };
  }

  test.each([1, 2])('takes %i at a time, in the order they came', async (capacity) => {
    const places = [0, 1, 2, 3, 4].map((i) => [-3 - i, 0, (i % 2) - 0.5]);
    const { results, most, order, nearest } = await crowd(capacity, places);
    expect(results).toEqual(places.map(() => 'reached'));
    expect([most, order]).toEqual([capacity, [0, 1, 2, 3, 4]]);
    if (capacity === 1) {
      // Nobody stands where someone gets on or off it
      expect(nearest).toBeGreaterThan(0.55);
    }
  });

  test('takes turns with those from the other side', async () => {
    const places = [
      [-3, 0, 0],
      [3.4, 0, 0],
      [-4, 0, 0.5],
      [4.4, 0, 0.5]
    ];
    const { results, most, nearest } = await crowd(1, places);
    expect([results, most]).toEqual([places.map(() => 'reached'), 1]);
    expect(nearest).toBeGreaterThan(0.55);
  });

  test('has others wait for as long as it takes, unless they go elsewhere or it has more room', async () => {
    const { scene, door } = await wall();
    door.capacity = 1;
    const [first, second, third] = [-3, -4, -5].map((x) => walker(scene, [x, 0, 0]));
    let open!: () => void;
    first.agent.on('linkstart', (crossing) =>
      crossing.waitFor(new Promise<void>((resolve) => (open = resolve)))
    );
    const moves = [first, second, third].map(({ agent }, i) => watch(agent.moveTo(v3(5, 0, i * 1.5))));
    await run(scene, 12);
    expect([moves.map((move) => move.result), !!first.agent.crossing]).toEqual([['', '', ''], true]);
    expect([second.agent.crossing, second.agent.velocity.magnitude < 0.01]).toEqual([null, true]);
    const [near, far] = [second, third].map(({ node }) => flat(node.position, door.start));
    expect([near > 0.6, near < 1.1, far > near, far < 2.5]).toEqual([true, true, true, true]);
    // The next one in line has the place of the one that has gone
    const away = watch(second.agent.moveTo(v3(-6, 0, 5)));
    await run(scene, 6, () => !!away.result);
    expect(away.result).toBe('reached');
    expect(third.agent.crossing).toBeNull();
    door.capacity = 2;
    await run(scene, 6, () => !!moves[2].result);
    expect([moves[0].result, moves[2].result]).toEqual(['', 'reached']);
    open();
    await run(scene, 6, () => !!moves[0].result);
    expect(moves[0].result).toBe('reached');
  });

  test('has a place again when who is on it is gone', async () => {
    const { scene, door } = await wall();
    door.capacity = 1;
    const [first, second] = [-3, -4].map((x) => walker(scene, [x, 0, 0]));
    first.agent.on('linkstart', (crossing) => crossing.takeOver());
    void first.agent.moveTo(v3(5, 0, 0));
    const move = watch(second.agent.moveTo(v3(5, 0, 2)));
    await run(scene, 4);
    expect([!!first.agent.crossing, second.agent.crossing]).toEqual([true, null]);
    first.node.remove();
    await run(scene, 6, () => !!move.result);
    expect(move.result).toBe('reached');
  });

  test('counts those that a script moves, who do not wait', async () => {
    const { scene, door } = await wall();
    door.capacity = 1;
    const player = walker(scene, [-4, 0, 0], { movesNode: false });
    const other = walker(scene, [-3, 0, 0]);
    let open!: () => void;
    other.agent.on('linkstart', (crossing) =>
      crossing.waitFor(new Promise<void>((resolve) => (open = resolve)))
    );
    const move = watch(other.agent.moveTo(v3(5, 0, 2)));
    await run(scene, 2);
    void player.agent.moveTo(v3(5, 0, 0));
    await run(
      scene,
      4,
      () => !!player.agent.crossing,
      () => (player.node.position.x += player.agent.velocity.x * DT)
    );
    expect([!!player.agent.crossing, !!other.agent.crossing]).toEqual([true, true]);
    open();
    await run(scene, 6, () => !!move.result);
    expect(move.result).toBe('reached');
  });
});

describe('an agent that does not get across', () => {
  test('takes another way, and that one again later', async () => {
    const { scene, door } = await wall();
    const other = link(scene, [-0.7, 0, 6], [0.7, 0, 6]);
    const { agent } = walker(scene, [-4, 0, 0]);
    const heard = listen(scene, agent, door);
    let locked = true;
    door.on('linkstart', (crossing) => {
      if (locked) {
        crossing.fail(20);
      }
    });
    const used: unknown[] = [];
    agent.on('linkend', ({ link, completed }) => {
      used.push([link === door ? 'door' : 'other', completed]);
    });
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 12, () => !!move.result);
    expect([move.result, used]).toEqual([
      'reached',
      [
        ['door', false],
        ['other', true]
      ]
    ]);
    expect(heard.slice(0, 4)).toEqual(['agent starts', 'link starts', 'agent breaks off', 'link breaks off']);
    // Others know nothing of it
    const fresh = walker(scene, [-3, 0, 0]);
    void fresh.agent.moveTo(v3(5, 0, 0));
    await run(scene, 0.2);
    expect(fresh.agent.path!.links[0].link).toBe(door);
    // Unlocked, it is the shorter way back, but only after the time
    locked = false;
    void agent.moveTo(v3(-5, 0, 0));
    await run(scene, 0.1);
    expect(agent.path!.links[0].link).toBe(other);
    agent.stop();
    await run(scene, 20);
    const back = watch(agent.moveTo(v3(-5, 0, 0)));
    await run(scene, 8, () => !!back.result);
    expect([back.result, used.at(-1)]).toEqual(['reached', ['door', true]]);
  });

  test('ends its move if there is no other', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0]);
    let tries = 0;
    door.on('linkstart', (crossing) => {
      tries++;
      crossing.fail();
    });
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 8, () => !!move.result);
    expect([move.result, tries, node.position.x < -0.5]).toEqual(['unreachable', 1, true]);
  });

  test('tries again after a while if it goes after someone', async () => {
    const { scene, door } = await wall();
    const { agent, node } = walker(scene, [-3, 0, 0]);
    const prey = walker(scene, [5, 0, 0]);
    let tries = 0;
    door.on('linkstart', (crossing) => {
      if (++tries < 3) {
        crossing.fail(1.5);
      }
    });
    const move = watch(agent.moveTo(prey.node, { partial: false }));
    await run(scene, 2);
    expect([tries, move.result, agent.velocity.magnitude < 0.01]).toEqual([1, '', true]);
    expect(flat(node.position, door.start)).toBeLessThan(0.3);
    await run(scene, 12, () => !!move.result);
    expect([tries, move.result]).toEqual([3, 'reached']);
  });

  test('goes on from where a script has left it', async () => {
    const { scene, door } = await wall();
    link(scene, [-0.7, 0, 6], [0.7, 0, 6]);
    const { node, agent } = walker(scene, [-3, 0, 0]);
    door.on('linkstart', (crossing) => {
      crossing.takeOver();
      node.position.setXYZ(-5, 0, 4);
      crossing.fail();
    });
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    const track = follow(node);
    await run(scene, 12, () => !!move.result, track.note);
    expect(move.result).toBe('reached');
    const steps = track.at.slice(1).map((p, i) => flat(p, track.at[i]) / DT);
    expect(steps.filter((speed) => speed > 4).length).toBe(1);
  });

  test('gets to the end if it is on its way there by itself', async () => {
    const { scene, door } = await wall();
    const { node, agent } = walker(scene, [-3, 0, 0]);
    const move = watch(agent.moveTo(v3(5, 0, 0)));
    await run(scene, 3, () => !!agent.crossing && node.position.x > -0.3);
    agent.crossing!.fail();
    await run(scene, 5, () => !!move.result);
    expect([move.result, door.enabled]).toEqual(['reached', true]);
  });
});
