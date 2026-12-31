import * as RAPIER from '@dimforge/rapier3d-simd-compat';
import { Vector3 } from '@zephyr3d/base';
import type { MotionType } from '@zephyr3d/scene';
import { CharacterController, Collider, NodePhysics, RigidBody, Scene, SceneNode } from '@zephyr3d/scene';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';

beforeAll(async () => {
  await (RAPIER as any).init();
  await initPhysics(rapierPhysics, { rapier: RAPIER } as any);
});

const RADIUS = 0.3;
const TOUCHING = RADIUS * 2;

function character(scene: Scene, x: number, y = 0.04, z = 0) {
  const node = new SceneNode(scene);
  node.position.setXYZ(x, y, z);
  const controller = new CharacterController();
  node.physics = new NodePhysics({ character: controller });
  return { node, controller };
}

/** A box by the centre of it and its size, which moves by a script when it is `kinematic` */
function box(scene: Scene, center: number[], size: number[], motion: MotionType = 'static') {
  const node = new SceneNode(scene);
  node.position.setXYZ(center[0], center[1], center[2]);
  const collider = new Collider();
  collider.size = new Vector3(size[0], size[1], size[2]);
  const body = new RigidBody();
  body.motionType = motion;
  node.physics = new NodePhysics(
    motion === 'static' ? { colliders: [collider] } : { body, colliders: [collider] }
  );
  return node;
}

function floor() {
  const scene = new Scene();
  box(scene, [0, -0.5, 0], [40, 1, 40]);
  return scene;
}

type Character = ReturnType<typeof character>;

/** Has characters walk at some velocity for a while; returns how far the first of them gets */
function walk(scene: Scene, who: Character[], velocity: number[], seconds = 1) {
  const from = who[0].node.getWorldPosition();
  for (let i = 0; i < Math.round(seconds * 60); i++) {
    for (const { controller } of who) {
      controller.move(new Vector3(velocity[0] / 60, -1 / 60, velocity[1] / 60));
    }
    scene.physicsWorld!.update(1 / 60);
  }
  const to = who[0].node.getWorldPosition();
  return [to.x - from.x, to.y - from.y, to.z - from.z];
}

function apart(a: Character, b: Character) {
  const [p, q] = [a.node.getWorldPosition(), b.node.getWorldPosition()];
  return Math.hypot(p.x - q.x, p.z - q.z);
}

describe('characters that overlap', () => {
  test.each([0.61, 0.59, 0.5, 0.3, 0.1])('one %f from another walks off any way', (distance) => {
    for (const [x, z] of [
      [-2, 0],
      [0, 2],
      [-1.4, 1.4]
    ]) {
      const scene = floor();
      const a = character(scene, 0);
      const b = character(scene, distance);
      scene.physicsWorld!.update(1 / 60);
      const [dx, dy, dz] = walk(scene, [a], [x, z]);
      expect(dx * x + dz * z).toBeGreaterThan(0.95 * 4);
      expect(Math.abs(dy)).toBeLessThan(0.01);
      expect(apart(a, b)).toBeGreaterThan(TOUCHING);
    }
  });

  test('they come apart where they stand, also from the very same place', () => {
    for (const count of [2, 5, 8]) {
      const scene = floor();
      const all = Array.from({ length: count }, () => character(scene, 0));
      scene.physicsWorld!.update(1 / 60);
      walk(scene, all, [0, 0], 0.5);
      for (const a of all) {
        expect(a.node.getWorldPosition().y).toBeCloseTo(0.04, 2);
        for (const b of all) {
          expect(a === b || apart(a, b) > TOUCHING - 0.01).toBe(true);
        }
      }
      // And stay there
      const places = all.map(({ node }) => node.getWorldPosition());
      walk(scene, all, [0, 0], 0.5);
      all.forEach(({ node }, i) =>
        expect(Vector3.distance(node.getWorldPosition(), places[i])).toBeLessThan(0.01)
      );
    }
  });

  test('one is not pushed through a wall behind it', () => {
    const scene = floor();
    box(scene, [-0.42, 1.5, 0], [0.1, 3, 6]);
    const a = character(scene, 0);
    const b = character(scene, 0.35);
    scene.physicsWorld!.update(1 / 60);
    walk(scene, [a], [0, 0]);
    const { x } = a.node.getWorldPosition();
    expect(x).toBeGreaterThan(-0.37 + RADIUS);
    // The other one gives way
    walk(scene, [b, a], [0, 0]);
    expect(apart(a, b)).toBeGreaterThan(TOUCHING);
  });
});

describe('bodies moved by scripts', () => {
  test('one that has moved into a character lets it go any way', () => {
    for (const depth of [0.01, 0.1, 0.25]) {
      for (const [x, z] of [
        [-2, 0],
        [0, 2]
      ]) {
        const scene = floor();
        const door = box(scene, [2, 1.5, 0], [1, 3, 6], 'kinematic');
        const a = character(scene, 0);
        walk(scene, [a], [0, 0], 0.1);
        door.position.x = RADIUS + 0.5 - depth;
        scene.physicsWorld!.update(1 / 60);
        const [dx, dy, dz] = walk(scene, [a], [x, z]);
        expect(dx * x + dz * z).toBeGreaterThan(0.95 * 4);
        expect(Math.abs(dy)).toBeLessThan(0.01);
      }
    }
  });

  test('one that closes in on a character pushes it along', () => {
    const scene = floor();
    const door = box(scene, [1, 1.5, 0], [1, 3, 6], 'kinematic');
    const a = character(scene, 0);
    for (let i = 0; i < 120; i++) {
      door.position.x -= 1 / 60;
      walk(scene, [a], [0, 0], 1 / 60);
    }
    // The face of it is at -1.5
    expect(a.node.getWorldPosition().x + RADIUS).toBeLessThan(-1.46);
    expect(a.node.getWorldPosition().x + RADIUS).toBeGreaterThan(-1.6);
  });

  test('one takes a character standing on it up and down', () => {
    const scene = floor();
    const lift = box(scene, [0, 0.1, 0], [3, 0.2, 3], 'kinematic');
    const a = character(scene, 0, 0.24);
    walk(scene, [a], [0, 0], 0.2);
    for (const speed of [2, 6, -1.5]) {
      for (let i = 0; i < 60; i++) {
        lift.position.y += speed / 60;
        walk(scene, [a], [0, 0], 1 / 60);
      }
      walk(scene, [a], [0, 0], 0.1);
      const { x, y } = a.node.getWorldPosition();
      expect(Math.abs(x)).toBeLessThan(0.01);
      expect(y - lift.position.y - 0.1).toBeCloseTo(0.04, 2);
      expect(a.controller.isGrounded).toBe(true);
    }
  });
});
