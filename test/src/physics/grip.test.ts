import * as RAPIER from '@dimforge/rapier3d-simd-compat';
import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { MotionType } from '@zephyr3d/scene';
import { CharacterController, Collider, NodePhysics, RigidBody, Scene, SceneNode } from '@zephyr3d/scene';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';

beforeAll(async () => {
  await (RAPIER as any).init();
  await initPhysics(rapierPhysics, { rapier: RAPIER } as any);
});

function box(scene: Scene, center: number[], size: number[], motionType: MotionType | null = null) {
  const node = new SceneNode(scene);
  node.position.setXYZ(center[0], center[1], center[2]);
  const collider = new Collider();
  collider.size = new Vector3(size[0], size[1], size[2]);
  node.physics = new NodePhysics({
    colliders: [collider],
    ...(motionType && { body: Object.assign(new RigidBody(), { motionType }) })
  });
  return node;
}

function character(scene: Scene, at: number[]) {
  const node = new SceneNode(scene);
  node.position.setXYZ(at[0], at[1], at[2]);
  const controller = new CharacterController();
  node.physics = new NodePhysics({ character: controller });
  return { node, controller };
}

function frames(scene: Scene, seconds: number, fps: number, script?: (t: number) => void, look?: () => void) {
  for (let i = 1; i <= Math.round(seconds * fps); i++) {
    script?.(i / fps);
    scene.physicsWorld!.update(1 / fps);
    look?.();
  }
}

/** Where a node is as seen from another, unscaled one */
function placeOn(node: SceneNode, wall: SceneNode) {
  const rotation = new Quaternion();
  wall.worldMatrix.decompose(new Vector3(), rotation, new Vector3());
  const from = Vector3.sub(node.getWorldPosition(), wall.getWorldPosition(), new Vector3());
  return Quaternion.conjugate(rotation, new Quaternion()).transform(from, new Vector3());
}

describe('a character that holds on to a wall', () => {
  test('goes along with it, and lets go with the speed it has', () => {
    for (const kind of ['kinematic', null] as const) {
      for (const fps of [30, 60, 144]) {
        const scene = new Scene();
        const wall = box(scene, [0, 5, 0.5], [6, 10, 1], kind);
        const { node, controller } = character(scene, [1, 4, -0.32]);
        controller.grip = wall.physics!.colliders[0];
        let held = true;
        scene.physicsWorld!.on('fixedupdate', (dt) => {
          if (held) {
            controller.moveThrough(Vector3.zero());
          } else {
            controller.move(new Vector3(0, -dt, 0));
          }
        });
        frames(scene, 0.2, fps);
        const start = placeOn(node, wall);
        let off = 0;
        const go = (t: number) => {
          wall.position.setXYZ(t, 5 + 0.5 * t, 0.5);
          wall.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), 0.5 * t);
        };
        frames(scene, 1.5, fps, go, () => {
          off = Math.max(off, Vector3.distance(placeOn(node, wall), start));
        });
        expect([kind, fps, off, off < 0.002]).toEqual([kind, fps, off, true]);
        expect(controller.groundVelocity.y).toBeCloseTo(0.5, 1);
        expect(controller.isGrounded).toBe(false);
        // Letting go, it stays behind
        controller.grip = null;
        held = false;
        const at = node.position.x;
        frames(scene, 0.5, fps, (t) => (wall.position.z = 0.5 + 3 * t));
        expect(Math.abs(node.position.x - at)).toBeLessThan(0.03);
      }
    }
  });

  test('stays where it is when that is taken away', () => {
    const scene = new Scene();
    const wall = box(scene, [0, 5, 0.5], [6, 10, 1], 'kinematic');
    const { node, controller } = character(scene, [1, 4, -0.32]);
    controller.grip = wall.physics!.colliders[0];
    scene.physicsWorld!.on('fixedupdate', () => controller.moveThrough(Vector3.zero()));
    frames(scene, 0.5, 60, (t) => (wall.position.x = t));
    wall.remove();
    const at = node.getWorldPosition();
    frames(scene, 0.5, 60);
    expect(Vector3.distance(node.getWorldPosition(), at)).toBeLessThan(0.02);
    expect(controller.groundVelocity.magnitude).toBe(0);
  });
});

test('moves through things all the way, and is seen to move evenly', () => {
  const scene = new Scene();
  box(scene, [0, 0.5, 2], [6, 1, 0.5]);
  const { node, controller } = character(scene, [0, 0, 0]);
  scene.physicsWorld!.on('fixedupdate', (dt) => controller.moveThrough(new Vector3(0, 0, 3 * dt)));
  frames(scene, 0.1, 144);
  let last = node.position.z;
  const steps: number[] = [];
  frames(scene, 1, 144, undefined, () => {
    steps.push(node.position.z - last);
    last = node.position.z;
  });
  expect(last).toBeGreaterThan(3);
  expect(Math.max(...steps) - Math.min(...steps)).toBeLessThan(1e-4);
});

test('tells where it is in the simulation, ahead of where it is drawn', () => {
  const scene = new Scene();
  const { node, controller } = character(scene, [0, 0, 0]);
  // Before the first step, and without a world
  expect(controller.getPosition()).toEqual(new Vector3(0, 0, 0));
  const at: number[] = [];
  let moved = 0;
  scene.physicsWorld!.on('fixedupdate', (dt) => {
    at.push(controller.getPosition().x - moved);
    controller.moveThrough(new Vector3(6 * dt, 0, 0));
    moved += 6 * dt;
    at.push(controller.getPosition().x - moved);
  });
  frames(scene, 0.5, 144);
  expect(Math.max(...at.map(Math.abs))).toBeLessThan(1e-4);
  expect(moved - node.position.x).toBeGreaterThan(0.01);
  // Put somewhere else, it is there
  node.position.setXYZ(5, 1, 2);
  expect(controller.getPosition()).toEqual(new Vector3(5, 1, 2));
  const out = new Vector3();
  expect(controller.getPosition(out)).toBe(out);
});
