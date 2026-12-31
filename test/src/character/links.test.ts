import type { Vector3 } from '@zephyr3d/base';
import type { NavLinkCrossing } from '@zephyr3d/scene';
import { NavAgent, NavMeshVolume, Scene } from '@zephyr3d/scene';
import { Vector3 as V } from '@zephyr3d/base';
import { Ladder, levelDirection } from '@zephyr3d/character';
import { bake, box, link, loadNavigation, watch } from '../navigation/helpers';
import { loadPhysics, Player, slab, v3, xyz } from './helpers';

beforeAll(async () => {
  await loadNavigation();
  await loadPhysics();
});

const FAILS_AFTER = 1.5;

/** Where the climbing starts and where it ends, on each stretch up the windmill */
const LINKS = [
  [
    [1, 0.05, -5.6],
    [1, 4.41, -4.5]
  ],
  [
    [0.85, 4.41, -4.25],
    [0.85, 5.61, -3.4]
  ],
  [
    [0.5, 5.61, -3.33],
    [-0.5, 7.41, -3.18]
  ],
  [
    [-0.5, 7.41, -3.18],
    [0.5, 8.61, -3.08]
  ],
  [
    [0.5, 8.61, -3.08],
    [-0.5, 10.41, -2.92]
  ],
  [
    [-0.5, 10.41, -2.92],
    [0.5, 11.61, -2.82]
  ],
  [
    [0.5, 11.61, -2.82],
    [-0.5, 13.41, -2.8]
  ]
];

/** An enemy that walks by its nav agent, and has the moves take it over links where one climbs */
class Npc extends Player {
  readonly agent: NavAgent;
  private _crossing: NavLinkCrossing | null = null;
  private _begun = false;
  private _waited = 0;
  constructor(scene: Scene, at: number[]) {
    super(scene, at);
    this.agent = this.node.navAgent = new NavAgent();
    this.agent.on('linkstart', (crossing) => {
      if (crossing.link.motion === 'climb') {
        crossing.takeOver();
        this._crossing = crossing;
        this._begun = false;
        this._waited = 0;
      }
    });
  }
  override fixedUpdate(dt: number) {
    const crossing = this._crossing;
    if (!crossing) {
      return;
    }
    // On towards the other end, as a player would: jumping at what is in the way, and up
    const direction = levelDirection(V.sub(crossing.end as Vector3, this.at, new V()));
    const jump = this.controller.isGrounded;
    if (this.moves.update(dt, { direction, up: 1, jump }, this.velocity)) {
      this._begun = true;
      return;
    }
    if (this._begun && this.controller.isGrounded) {
      crossing.finish();
      this._crossing = null;
      return;
    }
    this._waited += dt;
    if (this._waited > FAILS_AFTER) {
      crossing.fail();
      this._crossing = null;
      return;
    }
    const v = V.scale(direction, 1.5 * dt);
    v.y = -2 * dt;
    this.controller.move(v);
  }
}

async function walk(scene: Scene, npc: Npc, to: number[], seconds: number) {
  const seen = watch(npc.agent.moveTo(v3(to[0], to[1], to[2])));
  for (let t = 0; t < seconds && !seen.result; t += 1 / 60) {
    scene.navigation!.update(1 / 60);
    scene.physicsWorld!.update(1 / 60);
    await Promise.resolve();
  }
  return seen.result;
}

describe('characters that find their way', () => {
  test('climb onto platforms of any height a player gets onto', async () => {
    for (const height of [0.6, 1, 1.3, 1.6, 2, 2.3]) {
      const scene = new Scene();
      box(scene, [0, -0.5, 0], [12, 1, 12]);
      slab(scene, [0, height, 3], [4, height, 4]);
      const volume = new NavMeshVolume(scene);
      volume.size = v3(14, 10, 14);
      await bake(volume);
      link(scene, [0, 0, 0.55], [0, height, 1.6], { motion: 'climb' });
      const npc = new Npc(scene, [0.5, 0.04, -3]);
      const result = await walk(scene, npc, [0, height, 3], 12);
      expect([height, result, Math.abs(npc.at.y - height) < 0.1]).toEqual([height, 'reached', true]);
    }
  });

  test('climb up a windmill: a ladder, then from step to step', async () => {
    const scene = new Scene();
    box(scene, [0, -0.45, -8], [24, 1, 16]);
    // The shaft, narrower further up, a gallery, and steps out of the shaft
    for (const [low, high, z] of [
      [0, 5.4, -2.85],
      [5.4, 7.2, -2.83],
      [7.2, 8.4, -2.68],
      [8.4, 10.2, -2.58],
      [10.2, 11.4, -2.42],
      [11.4, 13.2, -2.32],
      [13.2, 15.3, -2.17],
      [15.3, 18, -1.99]
    ]) {
      slab(scene, [0, high, z + 2], [6, high - low, 4]);
    }
    slab(scene, [0, 4.41, -3.75], [6, 0.2, 2.5]);
    for (const [x, y, z, width, depth] of [
      [0.85, 5.61, -2.83, 1.3, 1],
      [-0.85, 7.41, -2.68, 1.3, 1],
      [0.85, 8.61, -2.58, 1.3, 1],
      [-0.85, 10.41, -2.42, 1.3, 1],
      [0.85, 11.61, -2.32, 1.3, 1],
      [-0.85, 13.41, -2.17, 1.3, 2.3]
    ]) {
      slab(scene, [x, y, z - depth / 2], [width, 0.15, depth]);
    }
    const ladder = slab(scene, [1, 0.05, -5.03], [0.6, 4.36, 0.06], { turn: 180 });
    ladder.position.y = 0.05;
    ladder.physics!.colliders[0].offset = v3(0, 2.18, 0);
    new Ladder(ladder, { length: 4.36 });
    const volume = new NavMeshVolume(scene);
    volume.agentRadius = 0.28;
    volume.agentHeight = 1.65;
    volume.position.setXYZ(0, 9, -8);
    volume.size = v3(26, 20, 18);
    await bake(volume);
    LINKS.forEach(([start, end]) => link(scene, start, end, { motion: 'climb' }));
    const npc = new Npc(scene, [4, 0.1, -12]);
    npc.controller.radius = 0.28;
    npc.controller.height = 1.65;
    const result = await walk(scene, npc, [-0.7, 13.41, -2.9], 30);
    expect([result, xyz(npc.at)]).toEqual(['reached', expect.anything()]);
    expect(npc.at.y).toBeCloseTo(13.4, 1);
    expect(npc.started[0]).toBe('ladder');
  });
});
