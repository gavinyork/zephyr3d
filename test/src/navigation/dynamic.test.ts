import { createNullDevice } from '@zephyr3d/backend-null';
import type { NavMeshData } from '@zephyr3d/scene';
import {
  BoxShape,
  Collider,
  Mesh,
  NavMeshVolume,
  NodePhysics,
  readZnav,
  RigidBody,
  Scene,
  SceneNode,
  writeZnav
} from '@zephyr3d/scene';
import { buildNavMesh } from '@zephyr3d/navigation';
import { setApp } from '../../../libs/scene/src/app/api';
import {
  bake,
  box,
  canStand,
  ground,
  link,
  loadNavigation,
  run,
  settle,
  stage,
  v3,
  walker,
  watch
} from './helpers';

beforeAll(loadNavigation);

/** A stage whose nav mesh was built and follows the scene */
async function live() {
  const made = stage();
  await bake(made.volume);
  made.volume.dynamic = true;
  await settle(made.scene);
  return made;
}

/** The nav mesh has to be the one that building all of it again gives */
async function expectFresh(volume: NavMeshVolume) {
  const now = volume.scene!.navigation!.getNavMesh(volume)!;
  const fresh = await buildNavMesh(volume, { workers: 0 });
  const plain = (mesh: NavMeshData) =>
    mesh.tiles.map(({ x, z, polygonCount, data }) => ({
      x,
      z,
      polygonCount,
      data: Buffer.from(data).toString('hex')
    }));
  expect(plain(now)).toEqual(plain(fresh));
}

/** How long the way from one side of the stage to the other is, or 0 if there is none */
function across(scene: Scene) {
  const path = scene.navigation!.findPath(v3(-8, 0, 0), v3(8, 0, 0));
  return path?.complete ? +path.length.toFixed(1) : 0;
}

const pass = (scene: Scene, seconds: number) => run(scene, seconds);

describe('a nav mesh that follows the scene', () => {
  test('closes where something is added and opens where it is taken away', async () => {
    const { scene, volume } = await live();
    const baked = volume.navMesh!;
    expect(across(scene)).toBe(16);
    const wall = box(scene, [0, 1, 0], [1, 2, 12]);
    await settle(scene);
    expect(canStand(scene, 0, 0, 0)).toBe(false);
    expect(across(scene)).toBeGreaterThan(20);
    await expectFresh(volume);
    // The one that was built stays as it is, and tiles away from the wall are the same
    expect(volume.navMesh).toBe(baked);
    const now = scene.navigation!.getNavMesh(volume)!;
    expect(now).not.toBe(baked);
    expect(scene.navigation!.getNavMesh(volume)).toBe(now);
    wall.parent = null;
    await settle(scene);
    expect(across(scene)).toBe(16);
    await expectFresh(volume);
  });

  test('is only built again where something has changed', async () => {
    const { scene, volume } = stage();
    volume.voxelSize = 0.05;
    const baked = await bake(volume);
    volume.dynamic = true;
    await settle(scene);
    expect(scene.navigation!.getNavMesh(volume)).toBe(baked);
    box(scene, [-9, 1, -9], [1, 2, 1]);
    await settle(scene);
    const { tiles } = scene.navigation!.getNavMesh(volume)!;
    const same = tiles.filter((tile) => baked.tiles.includes(tile)).length;
    expect([tiles.length, same]).toEqual([baked.tiles.length, baked.tiles.length - 1]);
    // High above or beside the volume it makes no difference
    const now = scene.navigation!.getNavMesh(volume);
    box(scene, [0, 30, 0], [4, 1, 4]);
    box(scene, [40, 0, 0], [4, 1, 4]);
    await settle(scene);
    expect(scene.navigation!.getNavMesh(volume)).toBe(now);
  });

  test('knows what is not as it was when it was built', async () => {
    const { scene, volume } = stage();
    const wall = box(scene, [4, 1, 0], [1, 2, 20]);
    const crate = box(scene, [-4, 0.5, 0], [1, 1, 1]);
    // From its file, as in a game
    volume.navMesh = readZnav(writeZnav(await bake(volume)));
    volume.dynamic = true;
    wall.parent = null;
    crate.position.setXYZ(-4, 0.5, 4);
    box(scene, [0, 1, 0], [1, 2, 4]);
    expect(scene.navigation!.isBuilding).toBe(true);
    await settle(scene);
    expect(
      [
        [4, 0],
        [-4, 0],
        [-4, 4],
        [0, 0]
      ].map(([x, z]) => canStand(scene, x, 0, z))
    ).toEqual([true, true, false, false]);
    await expectFresh(volume);
  });

  test('leaves things out while they move', async () => {
    const { scene, volume } = await live();
    const wall = box(scene, [0, 1, 0], [1, 2, 4]);
    await settle(scene);
    expect(canStand(scene, 0, 0, 0)).toBe(false);
    const { navigation } = scene;
    for (let i = 0; i < 60; i++) {
      wall.position.x += 0.05;
      await pass(scene, 1 / 60);
    }
    // It is at 3 now, and nowhere
    expect([0, 3].map((x) => canStand(scene, x, 0, 0))).toEqual([true, true]);
    const before = navigation!.getNavMesh(volume);
    await pass(scene, 0.3);
    expect(navigation!.getNavMesh(volume)).toBe(before);
    await pass(scene, 0.4);
    expect(canStand(scene, 3, 0, 0)).toBe(false);
    await expectFresh(volume);
    // Trembling a little is no moving
    const still = navigation!.getNavMesh(volume);
    for (let i = 0; i < 60; i++) {
      wall.position.x += i % 2 ? 0.02 : -0.02;
      await pass(scene, 1 / 60);
    }
    expect(navigation!.getNavMesh(volume)).toBe(still);
    // Turned on the spot it is somewhere else too
    wall.rotation.fromEulerAngle(0, Math.PI / 2, 0);
    wall.rotation = wall.rotation.clone();
    await pass(scene, 0.8);
    expect([canStand(scene, 3, 0, 1.5), canStand(scene, 4.5, 0, 0)]).toEqual([true, false]);
  });

  test('has things with a body only in it as obstacles', async () => {
    const { scene } = await live();
    const crate = box(scene, [0, 0.5, 0], [2, 1, 2]);
    crate.physics!.body = new RigidBody();
    crate.physics!.body.motionType = 'dynamic';
    const parts = new SceneNode(scene);
    crate.parent = parts;
    await settle(scene);
    expect(canStand(scene, 0, 0, 0)).toBe(true);
    parts.walkability = 'obstacle';
    await settle(scene);
    expect([canStand(scene, 0, 0, 0), canStand(scene, 0, 1, 0)]).toEqual([false, false]);
    // Not so a character, which could not leave the spot
    const { node } = walker(scene, [5, 0, 5]);
    node.physics = new NodePhysics({ colliders: [new Collider()] });
    node.parent = parts;
    await settle(scene);
    expect(canStand(scene, 5, 0, 5)).toBe(true);
    crate.physics!.body.motionType = 'static';
    parts.walkability = 'inherit';
    await settle(scene);
    // Low enough to stand on now, if somebody got there
    expect([canStand(scene, 0, 0, 0), canStand(scene, 0, 1, 0)]).toEqual([false, true]);
  });

  test('takes in every kind of change', async () => {
    const { scene, volume } = await live();
    const wall = box(scene, [0, 1, 0], [1, 2, 4]);
    const collider = wall.physics!.colliders[0];
    const at = async (change: () => void) => {
      change();
      await settle(scene);
      return [0, 1.5].map((x) => canStand(scene, x, 0, 0));
    };
    expect(await at(() => {})).toEqual([false, true]);
    expect(await at(() => (wall.showState = 'hidden'))).toEqual([true, true]);
    expect(await at(() => (wall.showState = 'visible'))).toEqual([false, true]);
    expect(await at(() => (collider.size = v3(4, 2, 4)))).toEqual([false, false]);
    expect(await at(() => (wall.walkability = 'ignored'))).toEqual([true, true]);
    expect(await at(() => (wall.walkability = 'inherit'))).toEqual([false, false]);
    expect(await at(() => (collider.isTrigger = true))).toEqual([true, true]);
    expect(await at(() => (collider.isTrigger = false))).toEqual([false, false]);
    expect(await at(() => (wall.physics = null))).toEqual([true, true]);
    await expectFresh(volume);
  });

  test('is built from nothing in a level made in code', async () => {
    const { scene, volume } = stage();
    const { navigation } = scene;
    expect([navigation!.isBuilding, across(scene)]).toEqual([false, 0]);
    volume.dynamic = true;
    expect(navigation!.isBuilding).toBe(true);
    await settle(scene);
    expect(across(scene)).toBe(16);
    expect(volume.navMesh).toBeNull();
    await expectFresh(volume);
    // Another size of the characters is another nav mesh
    box(scene, [0, 1, -5.4], [1, 2, 9.2]);
    box(scene, [0, 1, 5.4], [1, 2, 9.2]);
    await settle(scene);
    expect(across(scene)).toBe(16);
    volume.agentRadius = 0.8;
    await settle(scene);
    expect(across(scene)).toBe(0);
    // Turned off, it stays as it is
    volume.dynamic = false;
    box(scene, [-4, 1, 0], [1, 2, 1]);
    await pass(scene, 0.2);
    expect([canStand(scene, -4, 0, 0), navigation!.isBuilding]).toEqual([true, false]);
    volume.dynamic = true;
    await settle(scene);
    expect(canStand(scene, -4, 0, 0)).toBe(false);
  });

  test('is made from what is visible if asked for', async () => {
    const device = await createNullDevice();
    setApp({ device } as any);
    const { scene, volume } = stage();
    volume.source = 'meshes';
    volume.dynamic = true;
    const floor = new Mesh(scene, new BoxShape({ size: 16 }));
    floor.position.setXYZ(0, -8, 0);
    await settle(scene);
    expect([canStand(scene, 0, 0, 0), canStand(scene, 0, 1, 0)]).toEqual([true, false]);
    const crate = new Mesh(scene, new BoxShape({ size: 2 }));
    crate.position.setXYZ(0, 0, 0);
    await settle(scene);
    expect([canStand(scene, 0, 0, 0), canStand(scene, 0, 1, 0)]).toEqual([false, true]);
    await expectFresh(volume);
    // Characters are no ground, whatever they look like
    const { node } = walker(scene, [4, 0, 0]);
    new Mesh(scene, new BoxShape({ size: 1 })).parent = node;
    await settle(scene);
    expect(canStand(scene, 4, 0, 0)).toBe(true);
    await expectFresh(volume);
  });

  test('has other ground where there is a new area', async () => {
    const { scene, volume } = stage();
    ground(scene, [0, 0, -8], [2, 2, 4], { area: 'mud', cost: 2 });
    await bake(volume);
    volume.dynamic = true;
    await settle(scene);
    const swamp = ground(scene, [0, 0, 1], [4, 2, 14], { area: 'swamp', cost: 20 });
    await settle(scene);
    const { navigation } = scene;
    const way = (areaCosts?: Record<string, number>) =>
      Math.max(
        ...navigation!.findPath(v3(-8, 0, 0), v3(8, 0, 0), { areaCosts })!.points.map(({ z }) => Math.abs(z))
      );
    expect(way()).toBeGreaterThan(5.5);
    expect(way({ swamp: 1 })).toBeLessThan(0.5);
    expect(way({ swamp: Infinity })).toBeGreaterThan(5.5);
    expect(navigation!.getNavMesh(volume)!.areas.map(({ name }) => name)).toEqual(['mud', 'swamp']);
    swamp.cost = 1;
    await settle(scene);
    expect(way()).toBeLessThan(0.5);
    swamp.walkable = false;
    await settle(scene);
    expect(canStand(scene, 0, 0, 0)).toBe(false);
  });

  test('keeps links working', async () => {
    const scene = new Scene();
    box(scene, [-5.5, -0.5, 0], [9, 1, 20]);
    const right = box(scene, [5.5, -0.5, 0], [9, 1, 20]);
    const volume = new NavMeshVolume(scene);
    volume.size = v3(24, 12, 24);
    await bake(volume);
    volume.dynamic = true;
    const jump = link(scene, [-1.5, 0, 3], [1.5, 0, 3], { area: 'jump', cost: 2 });
    await settle(scene);
    const { navigation } = scene;
    expect(across(scene)).toBeGreaterThan(16);
    // Tiles are replaced on both sides, one after the other
    box(scene, [-3, 1, 3], [1, 2, 1]);
    box(scene, [3, 1, 3], [1, 2, 1]);
    await settle(scene);
    expect(across(scene)).toBeGreaterThan(16);
    // A kind of ground that was not there before does not mix up those of links
    ground(scene, [-5, 0, -8], [2, 2, 2], { area: 'mud', cost: 5 });
    await settle(scene);
    const complete = (areaCosts: Record<string, number>) =>
      navigation!.findPath(v3(-8, 0, 0), v3(8, 0, 0), { areaCosts })!.complete;
    expect([complete({ mud: Infinity }), complete({ jump: Infinity })]).toEqual([true, false]);
    right.parent = null;
    await settle(scene);
    expect(navigation!.isLinkConnected(jump)).toBe(false);
    box(scene, [5.5, -0.5, 0], [9, 1, 20]);
    await settle(scene);
    expect([navigation!.isLinkConnected(jump), complete({})]).toEqual([true, true]);
  });
});

describe('agents on a nav mesh that follows the scene', () => {
  test('go another way when theirs is closed, and end where there is none', async () => {
    const { scene } = await live();
    const { node, agent } = walker(scene, [-8, 0, 0]);
    let move = watch(agent.moveTo(v3(8, 0, 0)));
    await run(scene, 1);
    const farthest = { z: 0 };
    box(scene, [0, 1, 0], [1, 2, 8]);
    await run(
      scene,
      12,
      () => !!move.result,
      () => {
        farthest.z = Math.max(farthest.z, Math.abs(node.position.z));
        expect(Math.abs(node.position.x) < 0.7 && Math.abs(node.position.z) < 4.2).toBe(false);
      }
    );
    expect(move.result).toBe('reached');
    expect(farthest.z).toBeGreaterThan(4.2);
    move = watch(agent.moveTo(v3(-8, 0, 0)));
    await run(scene, 0.5);
    box(scene, [3, 1, 0], [1, 2, 20]);
    await run(scene, 12, () => !!move.result);
    expect([move.result, node.position.x > 3.5]).toEqual(['unreachable', true]);
  });

  test('go on when a way opens before they are at the end', async () => {
    const { scene, volume } = stage();
    const wall = box(scene, [0, 1, 0], [1, 2, 20]);
    await bake(volume);
    volume.dynamic = true;
    await settle(scene);
    const { node, agent } = walker(scene, [-8, 0, 0]);
    const move = watch(agent.moveTo(v3(8, 0, 0)));
    await run(scene, 1);
    expect(move.result).toBe('');
    wall.parent = null;
    await run(scene, 12, () => !!move.result);
    expect([move.result, Math.round(node.position.x)]).toEqual(['reached', 8]);
  });

  test('that stand where the ground goes stay out of the way and come back', async () => {
    const { scene, floor } = await live();
    const { node, agent } = walker(scene, [4, 0, 0]);
    const other = walker(scene, [-4, 0, 0]);
    let move = watch(agent.moveTo(v3(8, 0, 0)));
    await run(scene, 0.3);
    floor.physics!.colliders[0].size = v3(8, 1, 20);
    await run(scene, 1);
    expect(move.result).toBe('unreachable');
    expect(node.position.y).toBeCloseTo(0);
    move = watch(other.agent.moveTo(v3(3, 0, 5)));
    await run(scene, 6, () => !!move.result);
    expect(move.result).toBe('reached');
    floor.physics!.colliders[0].size = v3(20, 1, 20);
    await run(scene, 0.2);
    move = watch(agent.moveTo(v3(8, 0, 0)));
    await run(scene, 6, () => !!move.result);
    expect(move.result).toBe('reached');
  });

  test('cross links while the ground at both ends is replaced', async () => {
    const scene = new Scene();
    box(scene, [-5.5, -0.5, 0], [9, 1, 20]);
    box(scene, [5.5, -0.5, 0], [9, 1, 20]);
    const volume = new NavMeshVolume(scene);
    volume.size = v3(24, 12, 24);
    await bake(volume);
    volume.dynamic = true;
    link(scene, [-1.5, 0, 0], [1.5, 0, 0], { motion: 'jump' });
    await settle(scene);
    const { agent } = walker(scene, [-6, 0, 0]);
    const ends: boolean[] = [];
    agent.on('linkend', ({ completed }) => void ends.push(completed));
    const move = watch(agent.moveTo(v3(6, 0, 0)));
    let z = -9;
    await run(
      scene,
      8,
      () => !!move.result,
      () => {
        if (z < 9 && !scene.navigation!.isBuilding) {
          // Something new on both sides all the time, away from the way
          if (Math.abs(++z) > 2) {
            box(scene, [-3, 1, z], [0.4, 2, 0.4]);
            box(scene, [3, 1, z], [0.4, 2, 0.4]);
          }
        }
      }
    );
    expect([move.result, ends]).toEqual(['reached', [true]]);
  });
});
