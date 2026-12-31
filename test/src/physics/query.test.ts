import * as RAPIER from '@dimforge/rapier3d-simd-compat';
import { Vector3 } from '@zephyr3d/base';
import { Collider, NodePhysics, Scene, SceneNode } from '@zephyr3d/scene';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';

beforeAll(async () => {
  await (RAPIER as any).init();
  await initPhysics(rapierPhysics, { rapier: RAPIER } as any);
});

function boxAt(scene: Scene, z: number) {
  const node = new SceneNode(scene);
  node.position.setXYZ(0, 0, z);
  node.physics = new NodePhysics({ colliders: [new Collider()] });
  return node.physics;
}

test('queries leave out one object, several, or none', () => {
  const scene = new Scene();
  const [a, b, c] = [2, 4, 6].map((z) => boxAt(scene, z));
  const world = scene.physicsWorld!;
  world.update(1 / 60);
  const first = (exclude?: NodePhysics | NodePhysics[] | null) => {
    const hit = world.raycast(Vector3.zero(), new Vector3(0, 0, 1), 20, { exclude });
    return hit && [a, b, c].findIndex((physics) => physics.colliders[0] === hit.collider);
  };
  expect(first()).toBe(0);
  expect(first(null)).toBe(0);
  expect(first([])).toBe(0);
  expect(first(a)).toBe(1);
  expect(first([a])).toBe(1);
  expect(first([b])).toBe(0);
  expect(first([a, b])).toBe(2);
  expect(first([a, b, c])).toBeNull();
});
