import * as RAPIER from '@dimforge/rapier3d-simd-compat';
import { Vector3 } from '@zephyr3d/base';
import type { NodePhysicsInit } from '@zephyr3d/scene';
import {
  CharacterController,
  Collider,
  Joint,
  NodePhysics,
  RigidBody,
  Scene,
  SceneNode,
  Vehicle,
  Wheel
} from '@zephyr3d/scene';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';

beforeAll(async () => {
  await (RAPIER as any).init();
  await initPhysics(rapierPhysics, { rapier: RAPIER } as any);
});

function place(parent: SceneNode, x: number, y: number, physics?: NodePhysicsInit) {
  const node = new SceneNode(parent.scene!);
  node.parent = parent;
  node.position.setXYZ(x, y, 0);
  node.physics = physics ? new NodePhysics(physics) : null;
  return node;
}

/** A body of two boxes 10 above the ground, its own and that of a node below it 2 to the side */
function stage() {
  const scene = new Scene();
  const crate = place(scene.rootNode, 0, 10, { body: new RigidBody(), colliders: [new Collider()] });
  const part = place(crate, 2, 0, { colliders: [new Collider()] });
  const world = scene.physicsWorld!;
  const step = (count = 20) => {
    for (let i = 0; i < count; i++) {
      world.update(1 / 60);
    }
  };
  /** Whether something solid is above or below a place */
  const solid = (x: number) => !!world.raycast(new Vector3(x, 100, 0), new Vector3(0, -1, 0), 200);
  return { scene, world, crate, part, step, solid };
}

test('hiding a node takes it and what is below it out of the simulation until it is shown', () => {
  const { crate, step, solid } = stage();
  step();
  const y = crate.position.y;
  expect(y).toBeLessThan(10);
  crate.showState = 'hidden';
  step();
  expect([crate.position.y, solid(0), solid(2)]).toEqual([y, false, false]);
  crate.showState = 'visible';
  step();
  expect(crate.position.y).toBeLessThan(y);
  expect([solid(0), solid(2)]).toEqual([true, true]);
});

test('a hidden body goes on moving what is shown below it, without colliders of its own', () => {
  const { crate, part, step, solid } = stage();
  part.showState = 'visible';
  step();
  const speed = crate.physics!.body!.getLinearVelocity().y;
  expect(speed).toBeLessThan(0);
  crate.showState = 'hidden';
  // It is the same body, with the speed it had
  step(1);
  expect(crate.physics!.body!.getLinearVelocity().y).toBeLessThan(speed);
  const y = part.getWorldPosition().y;
  step();
  expect(part.getWorldPosition().y).toBeLessThan(y - 1);
  expect([solid(0), solid(2)]).toEqual([false, true]);
  crate.showState = 'inherit';
  step(1);
  expect([solid(0), solid(2)]).toEqual([true, true]);
});

test('it follows what is shown, hidden, added and removed below it', () => {
  const { scene, crate, part } = stage();
  const body = crate.physics!.body!;
  const inWorld = () => !!body.world;
  crate.showState = 'hidden';
  expect(inWorld()).toBe(false);
  part.showState = 'visible';
  expect(inWorld()).toBe(true);
  part.showState = 'inherit';
  expect(inWorld()).toBe(false);
  // Through nodes in between
  const deep = new SceneNode(scene);
  deep.showState = 'visible';
  expect(inWorld()).toBe(false);
  deep.parent = part;
  expect(inWorld()).toBe(true);
  part.parent = scene.rootNode;
  expect(inWorld()).toBe(false);
  part.parent = crate;
  expect(inWorld()).toBe(true);
  deep.remove();
  expect(inWorld()).toBe(false);
  // Hidden before it comes into the scene
  crate.remove();
  part.showState = 'visible';
  expect(inWorld()).toBe(false);
  crate.parent = scene.rootNode;
  expect([inWorld(), !!crate.physics!.colliders[0].world]).toEqual([true, false]);
});

test('what else moves a node does the same: characters, joints, vehicles and wheels', () => {
  const scene = new Scene();
  const parts = [new CharacterController(), new Joint(), new Vehicle(), new Wheel()];
  const nodes = parts.map((part) => {
    const kind = part instanceof CharacterController ? 'character' : part.constructor.name.toLowerCase();
    return place(scene.rootNode, 0, 0, { [kind]: part });
  });
  const inWorld = () => parts.map((part) => !!part.world);
  const models = nodes.map((node) => place(node, 0, 0));
  nodes.forEach((node) => (node.showState = 'hidden'));
  expect(inWorld()).toEqual([false, false, false, false]);
  models.forEach((model) => (model.showState = 'visible'));
  expect(inWorld()).toEqual([true, true, true, true]);
  models.forEach((model) => (model.showState = 'hidden'));
  expect(inWorld()).toEqual([false, false, false, false]);
});

test('a hidden character still walks with the model shown below it, and stands on the ground', () => {
  const scene = new Scene();
  const ground = new Collider();
  ground.size = new Vector3(20, 1, 20);
  place(scene.rootNode, 0, -0.5, { colliders: [ground] });
  const character = new CharacterController();
  const hero = place(scene.rootNode, 0, 1, { character });
  const model = place(hero, 0, 0);
  model.showState = 'visible';
  hero.showState = 'hidden';
  const world = scene.physicsWorld!;
  world.update(1 / 60);
  for (let i = 0; i < 60; i++) {
    character.move(new Vector3(0.05, -0.05, 0));
    world.update(1 / 60);
  }
  expect(model.getWorldPosition().x).toBeCloseTo(3, 0);
  expect(character.isGrounded).toBe(true);
});
