import * as RAPIER from '@dimforge/rapier3d-simd-compat';
import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { MotionType } from '@zephyr3d/scene';
import { CharacterController, Collider, NodePhysics, RigidBody, Scene, SceneNode } from '@zephyr3d/scene';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';

const STEP = 1 / 60;

beforeAll(async () => {
  await (RAPIER as any).init();
  await initPhysics(rapierPhysics, { rapier: RAPIER } as any);
});

/** A box by the centre of its top. Without a kind of body, it is a collider alone. */
function box(scene: Scene, top: number[], size: number[], motionType: MotionType | null = null) {
  const node = new SceneNode(scene);
  node.position.setXYZ(top[0], top[1] - size[1] / 2, top[2]);
  const collider = new Collider();
  collider.size = new Vector3(size[0], size[1], size[2]);
  const physics = new NodePhysics({ colliders: [collider] });
  if (motionType) {
    physics.body = Object.assign(new RigidBody(), { motionType });
  }
  node.physics = physics;
  return node;
}

function character(scene: Scene, at: number[]) {
  const node = new SceneNode(scene);
  node.position.setXYZ(at[0], at[1], at[2]);
  const controller = new CharacterController();
  node.physics = new NodePhysics({ character: controller });
  /** How it wants to go, in units per second, moved by gravity too */
  const walk = new Vector3(0, 0, 0);
  const velocity = new Vector3(0, 0, 0);
  const move = (dt: number) => {
    if (controller.isGrounded && velocity.y <= 0) {
      velocity.setXYZ(0, -1, 0);
    } else {
      velocity.y -= 9.81 * dt;
    }
    return controller.move(
      new Vector3((velocity.x + walk.x) * dt, velocity.y * dt, (velocity.z + walk.z) * dt)
    );
  };
  return { node, controller, walk, velocity, move };
}

const rotationOf = (node: SceneNode) => {
  const rotation = new Quaternion();
  node.worldMatrix.decompose(new Vector3(), rotation, new Vector3());
  return rotation;
};

/** Where a node is as seen from another, unscaled one */
function placeOn(node: SceneNode, ground: SceneNode) {
  const from = Vector3.sub(node.getWorldPosition(), ground.getWorldPosition(), new Vector3());
  return Quaternion.conjugate(rotationOf(ground), new Quaternion()).transform(from, new Vector3());
}

/** Which way a node looks, in degrees */
function heading(node: SceneNode) {
  const front = rotationOf(node).transform(new Vector3(0, 0, 1), new Vector3());
  return (Math.atan2(front.x, front.z) * 180) / Math.PI;
}

const turned = (angle: number) => Quaternion.fromAxisAngle(Vector3.axisPY(), angle);

/** Lets frames pass: what a script does in each comes first, then the physics, then the look at it */
function frames(
  scene: Scene,
  seconds: number,
  script?: (t: number, dt: number) => void,
  look?: (t: number) => void,
  fps = 60
) {
  const count = Math.round(seconds * fps);
  for (let i = 1; i <= count; i++) {
    script?.(i / fps, 1 / fps);
    scene.physicsWorld!.update(1 / fps);
    look?.(i / fps);
  }
}

const everyStep = (scene: Scene, move: (dt: number) => unknown) =>
  scene.physicsWorld!.on('fixedupdate', (dt) => {
    move(dt);
  });

const ways: [string, (node: SceneNode, t: number) => void][] = [
  ['sideways', (node, t) => (node.position.x = 2 * t)],
  ['to and fro', (node, t) => (node.position.x = 3 * Math.sin(t * 1.5))],
  ['up', (node, t) => (node.position.y = -0.1 + 1.5 * t)],
  ['down', (node, t) => (node.position.y = -0.1 - 4 * t)],
  ['turning', (node, t) => (node.rotation = turned(1.5 * t))],
  [
    'aslant and turning',
    (node, t) => {
      node.position.setXYZ(2 * t, -0.1 + t, -t);
      node.rotation = turned(-t);
    }
  ]
];

describe('a character on ground that moves', () => {
  const kinds = [
    ['a kinematic body', 'kinematic'],
    ['a collider alone', null]
  ] as const;
  for (const [kind, motionType] of kinds) {
    test.each(ways)(`is seen in its place on ${kind} in every frame: %s`, (_, go) => {
      for (const fps of [30, 60, 144]) {
        for (const inSteps of [false, true]) {
          const scene = new Scene();
          const ground = box(scene, [0, 0, 0], [4, 0.2, 4], motionType);
          const { node, controller, move } = character(scene, [1.2, 0.04, -0.7]);
          let time = -1;
          everyStep(scene, (dt) => {
            if (inSteps && time >= 0) {
              go(ground, (time += dt));
            }
            move(dt);
          });
          frames(scene, 0.2, undefined, undefined, fps);
          const start = placeOn(node, ground);
          time = 0;
          let off = 0;
          frames(
            scene,
            2,
            (t) => !inSteps && go(ground, t),
            () => (off = Math.max(off, Vector3.distance(placeOn(node, ground), start))),
            fps
          );
          expect([fps, inSteps, controller.isGrounded]).toEqual([fps, inSteps, true]);
          expect([kind, fps, inSteps, off, off < 0.002]).toEqual([kind, fps, inSteps, off, true]);
        }
      }
    });
  }

  test('is taken along also while no script moves it, and by one that does so in every frame', () => {
    for (const script of ['none', 'each frame', 'twice a step', 'now and then']) {
      const scene = new Scene();
      const ground = box(scene, [0, 0, 0], [4, 0.2, 4], 'kinematic');
      const { node, controller, move } = character(scene, [1.2, 0.04, 0]);
      let count = 0;
      let moving = true;
      everyStep(scene, (dt) => {
        if (moving && (script === 'twice a step' || (script === 'now and then' && count++ % 7 === 0))) {
          move(dt / 2);
          move(dt / 2);
        }
      });
      const frame = (dt: number) => script === 'each frame' && move(dt);
      frames(scene, 0.2, (_, dt) => frame(dt));
      if (script === 'none') {
        move(STEP);
        frames(scene, 0.1);
      }
      const start = placeOn(node, ground);
      let off = 0;
      frames(
        scene,
        2,
        (t, dt) => {
          ground.position.x = 2 * t;
          ground.rotation = turned(t);
          frame(dt);
        },
        () => (off = Math.max(off, Vector3.distance(placeOn(node, ground), start))),
        script === 'each frame' ? 100 : 60
      );
      expect([script, off < 0.002, controller.isGrounded]).toEqual([script, true, true]);
      moving = false;
    }
  });

  test('walks on it as on any ground, and off it onto the next', () => {
    const scene = new Scene();
    const ground = box(scene, [0, 0, 0], [6, 0.2, 6], 'kinematic');
    const { node, controller, walk, move } = character(scene, [-2, 0.04, 0]);
    let moved = 0;
    everyStep(scene, (dt) => (moved += move(dt).movement.x));
    frames(scene, 0.2);
    moved = 0;
    walk.x = 1.5;
    const from = placeOn(node, ground);
    frames(scene, 2, (t) => (ground.position.z = 3 * t));
    const to = placeOn(node, ground);
    expect(to.x - from.x).toBeCloseTo(3, 1);
    expect(Math.abs(to.z - from.z)).toBeLessThan(0.002);
    // What it is told it moved is its own way
    expect(moved).toBeCloseTo(3, 1);
    // One goes along the other, and it steps over in between without being seen to jump
    const other = box(scene, [6.1, 0, 6], [6, 0.2, 60], 'kinematic');
    let last = node.getWorldPosition();
    let fastest = 0;
    frames(
      scene,
      1.5,
      (t) => {
        ground.position.z = 6 + 3 * t;
        other.position.z = 6 - 3 * t;
      },
      () => {
        const at = node.getWorldPosition();
        fastest = Math.max(fastest, Vector3.distance(at, last) * 144);
        last = at;
      },
      144
    );
    expect(controller.isGrounded).toBe(true);
    expect(node.position.x).toBeGreaterThan(3);
    // It is seen to go from the one to the other within a step, as fast as they pass each other
    expect(fastest).toBeLessThan(10);
    const held = placeOn(node, other);
    walk.x = 0;
    frames(scene, 1, (t) => (other.position.z = 1.5 - 3 * t));
    expect(Math.abs(placeOn(node, other).z - held.z)).toBeLessThan(0.06);
  });

  test('is stopped by walls and ceilings while the ground goes on under it', () => {
    const scene = new Scene();
    const ground = box(scene, [0, 0, 0], [12, 0.2, 4], 'kinematic');
    box(scene, [3, 3, 0], [1, 3, 10]);
    const { node, controller, move } = character(scene, [0, 0.04, 0]);
    everyStep(scene, move);
    frames(scene, 0.2);
    const seen: number[] = [];
    frames(
      scene,
      2.5,
      (t) => (ground.position.x = 2 * t),
      (t) => t > 1.3 && seen.push(node.position.x),
      144
    );
    // The skin off the wall, without shaking
    expect(Math.max(...seen)).toBeLessThan(2.19);
    expect(Math.min(...seen)).toBeGreaterThan(2.17);
    expect(controller.isGrounded).toBe(true);
    // And taken back again
    frames(scene, 1, (t) => (ground.position.x = 5 - 2 * t));
    expect(node.position.x).toBeCloseTo(0.2, 1);
  });

  test('is not lifted through the ceiling, and comes down again', () => {
    const scene = new Scene();
    box(scene, [0, 5, 0], [10, 2, 10]);
    const ground = box(scene, [0, 0, 0], [3, 0.2, 3], 'kinematic');
    const { node, controller, move } = character(scene, [0, 0.04, 0]);
    everyStep(scene, move);
    frames(scene, 0.2);
    let highest = 0;
    const look = () => (highest = Math.max(highest, node.position.y));
    // To 2 below the ceiling's 3, with 1.8 of a character in between
    frames(scene, 2, (t) => (ground.position.y = -0.1 + t), look);
    expect(highest).toBeLessThan(1.22);
    frames(scene, 2, (t) => (ground.position.y = 1.9 - t), look);
    expect([controller.isGrounded, highest < 1.22]).toEqual([true, true]);
    expect(node.position.y).toBeCloseTo(0.04, 2);
  });

  test('is not held up by what is on it as well', () => {
    for (const railing of ['a part of the body', 'a collider alone', 'a body', 'a crate', 'characters']) {
      const scene = new Scene();
      const ground = box(scene, [0, 0, 0], [6, 0.2, 6], railing === 'a collider alone' ? null : 'kinematic');
      const { node, move } = character(scene, [0, 0.04, 0]);
      everyStep(scene, move);
      const others: SceneNode[] = [];
      let along = () => {};
      if (railing === 'a crate') {
        const crate = box(scene, [0.85, 1.01, 0], [1, 1, 1], 'dynamic');
        others.push(crate);
      } else if (railing === 'characters') {
        for (const x of [0.65, 1.3, -0.65]) {
          const other = character(scene, [x, 0.04, 0]);
          everyStep(scene, other.move);
          others.push(other.node);
        }
      } else if (railing === 'a body') {
        const rail = box(scene, [0.85, 1, 0], [1, 1, 4], 'kinematic');
        others.push(rail);
        along = () => (rail.position.x = 0.85 + ground.position.x);
      } else {
        const rail = box(scene, [0.85, 1, 0], [1, 1, 4]);
        rail.parent = ground;
      }
      frames(scene, 0.5);
      const start = [node, ...others].map((one) => placeOn(one, ground));
      let off = 0;
      frames(
        scene,
        2,
        (t) => {
          ground.position.x = 1.5 - 1.5 * Math.cos(t * 1.5);
          along();
        },
        () =>
          [node, ...others].forEach(
            (one, i) => (off = Math.max(off, Math.abs(placeOn(one, ground).x - start[i].x)))
          )
      );
      expect([railing, off < (railing === 'a crate' ? 0.06 : 0.003)]).toEqual([railing, true]);
    }
  });

  test('knows how fast that is, and lands where it jumped off with that speed', () => {
    for (const fps of [60, 144]) {
      const scene = new Scene();
      const ground = box(scene, [0, 0, 0], [8, 0.2, 8], 'kinematic');
      const { node, controller, velocity, move } = character(scene, [2, 0.04, 0]);
      everyStep(scene, move);
      frames(scene, 0.2, undefined, undefined, fps);
      expect(controller.groundVelocity.magnitude).toBe(0);
      const go = (t: number) => ground.position.setXYZ(2.5 * t, -0.1, 0);
      frames(scene, 1, go, undefined, fps);
      const { x, y, z } = controller.groundVelocity;
      expect(Math.abs(x - 2.5)).toBeLessThan(0.15);
      expect([y, z]).toEqual([0, 0]);
      const start = placeOn(node, ground);
      velocity.setXYZ(x, 5, z);
      let highest = 0;
      frames(
        scene,
        0.5,
        (t) => go(1 + t),
        () => (highest = Math.max(highest, node.position.y)),
        fps
      );
      expect([highest > 1.1, controller.isGrounded, controller.groundVelocity.magnitude]).toEqual([
        true,
        false,
        0
      ]);
      frames(scene, 1, (t) => go(1.5 + t), undefined, fps);
      expect(controller.isGrounded).toBe(true);
      expect(Math.abs(placeOn(node, ground).x - start.x)).toBeLessThan(0.15);
    }
    // At the edge of what turns it goes fastest
    const scene = new Scene();
    const ground = box(scene, [0, 0, 0], [8, 0.2, 8], 'kinematic');
    const { controller, move } = character(scene, [3, 0.04, 0]);
    everyStep(scene, move);
    frames(scene, 1, (t) => (ground.rotation = turned(t)));
    expect(controller.groundVelocity.magnitude).toBeCloseTo(3, 1);
  });

  test('is turned with it, but looks where a script has it look', () => {
    const scene = new Scene();
    const ground = box(scene, [0, 0, 0], [4, 0.2, 4], 'kinematic');
    const { node, move } = character(scene, [0.5, 0.04, 0]);
    everyStep(scene, move);
    node.rotation = turned(0.5);
    frames(scene, 0.2);
    const start = heading(node);
    frames(scene, 1, (t) => (ground.rotation = turned(t)));
    expect(heading(node) - start).toBeCloseTo(180 / Math.PI, 0);
    frames(scene, 1, (t) => {
      ground.rotation = turned(1 + t);
      node.rotation = turned(-1);
    });
    expect(Math.abs(heading(node) + 180 / Math.PI)).toBeLessThan(1.1);
    // It does not lean over with it
    frames(scene, 1, (t) => (ground.rotation = Quaternion.fromAxisAngle(Vector3.axisPX(), 0.2 * t)));
    const up = rotationOf(node).transform(Vector3.axisPY(), new Vector3());
    expect(up.y).toBeCloseTo(1, 4);
  });

  test('goes where its parent goes only once', () => {
    const scene = new Scene();
    const ground = box(scene, [0, 0, 0], [4, 0.2, 4], 'kinematic');
    const { node, move } = character(scene, [1, 0.04, 0]);
    node.reparent(ground);
    everyStep(scene, move);
    frames(scene, 0.2);
    const start = placeOn(node, ground);
    frames(scene, 1, (t) => (ground.position.x = 2 * t));
    expect(Vector3.distance(placeOn(node, ground), start)).toBeLessThan(0.05);
  });

  test('stays where it is put, and falls when its ground is taken away', () => {
    const scene = new Scene();
    box(scene, [20, 0, 0], [10, 1, 10]);
    const ground = box(scene, [0, 0, 0], [4, 0.2, 4], 'kinematic');
    const { node, controller, move } = character(scene, [1, 0.04, 0]);
    everyStep(scene, move);
    frames(scene, 1, (t) => (ground.position.z = 2 * t));
    node.position.setXYZ(20, 0.04, 0);
    frames(scene, 1, (t) => (ground.position.z = 2 + 2 * t));
    expect(Vector3.distance(node.position, new Vector3(20, 0.04, 0))).toBeLessThan(0.002);
    node.position.setXYZ(1, 0.04, 4);
    frames(scene, 0.5, (t) => (ground.position.z = 4 + 2 * t));
    expect(node.position.z).toBeCloseTo(5, 1);
    ground.remove();
    frames(scene, 0.5);
    expect([controller.isGrounded, node.position.y < -0.8]).toEqual([false, true]);
    expect(node.position.z).toBeCloseTo(5, 1);
  });

  test('rides on what the physics moves', () => {
    const scene = new Scene();
    box(scene, [0, 0, 0], [60, 1, 10]).physics!.colliders[0].friction = 0;
    const cart = box(scene, [0, 0.55, 0], [3, 0.5, 3], 'dynamic');
    cart.physics!.body!.mass = 500;
    cart.physics!.colliders[0].friction = 0;
    const { node, controller, move } = character(scene, [0.5, 0.7, 0]);
    everyStep(scene, move);
    frames(scene, 1);
    const start = placeOn(node, cart);
    cart.physics!.body!.setLinearVelocity(new Vector3(3, 0, 0));
    let off = 0;
    frames(
      scene,
      2,
      undefined,
      () => (off = Math.max(off, Vector3.distance(placeOn(node, cart), start))),
      144
    );
    expect(cart.position.x).toBeGreaterThan(4);
    expect(off).toBeLessThan(0.02);
    expect(controller.groundVelocity.x).toBeCloseTo(cart.physics!.body!.getLinearVelocity().x, 1);
  });

  test('is not taken along by a character it stands on', () => {
    const scene = new Scene();
    box(scene, [0, 0, 0], [40, 1, 40]);
    const below = character(scene, [0, 0.04, 0]);
    const above = character(scene, [0, 1.9, 0]);
    everyStep(scene, below.move);
    everyStep(scene, above.move);
    frames(scene, 0.2);
    below.walk.x = 2;
    frames(scene, 1);
    expect(below.node.position.x).toBeGreaterThan(1.5);
    expect(above.node.position.x).toBeLessThan(1);
  });
});

describe('along a wall that a script moves', () => {
  test.each([0, 15, 30, 45, 60, 80])('a character walks %d degrees into it as along any other', (angle) => {
    const [x, z] = [Math.sin((angle * Math.PI) / 180), Math.cos((angle * Math.PI) / 180)];
    const far = ([null, 'kinematic'] as const).map((motionType) => {
      const scene = new Scene();
      box(scene, [0, 0, 0], [40, 1, 40]);
      box(scene, [1, 3, 0], [1, 3, 30], motionType);
      const { node, walk, move } = character(scene, [0.1, 0.04, 0]);
      everyStep(scene, move);
      walk.setXYZ(2 * x, 0, 2 * z);
      frames(scene, 0.5);
      const start = node.position.z;
      frames(scene, 1);
      return node.position.z - start;
    });
    expect(far[0]).toBeCloseTo(2 * z, 1);
    expect(far[1]).toBeCloseTo(far[0], 2);
  });
});

test('a character pushes crates it walks into, also next to something a script moves', () => {
  const far = [false, true].map((besideWall) => {
    const scene = new Scene();
    box(scene, [0, 0, 0], [40, 1, 40]);
    if (besideWall) {
      box(scene, [0, 3, 0.85], [30, 3, 1], 'kinematic');
    }
    const crate = box(scene, [1, 0.8, -0.2], [0.8, 0.8, 0.8], 'dynamic');
    crate.physics!.body!.mass = 20;
    const { controller, walk, move } = character(scene, [0, 0.04, 0]);
    everyStep(scene, move);
    walk.x = 2;
    frames(scene, 1);
    controller.pushBodies = false;
    const pushed = crate.position.x;
    frames(scene, 1);
    return [pushed, crate.position.x];
  });
  for (const [pushed, after] of far) {
    expect(pushed).toBeGreaterThan(1.3);
    expect(after - pushed).toBeLessThan(0.3);
  }
});
