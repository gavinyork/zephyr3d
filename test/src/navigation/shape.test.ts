import { AABB, Vector3 } from '@zephyr3d/base';
import type { NavMeshData } from '@zephyr3d/scene';
import { Collider, NodePhysics, RigidBody, SceneNode } from '@zephyr3d/scene';
import {
  buildNavMesh,
  buildNavMeshFromTriangles,
  getNavMeshShape,
  isNavMeshUpToDate
} from '@zephyr3d/navigation';
import { bake, bakeHeights, box, loadNavigation, stage, turn } from './helpers';

beforeAll(loadNavigation);

/** Area of the triangles seen from above, positive when they face up */
function area(navMesh: NavMeshData) {
  const { positions: p, indices } = getNavMeshShape(navMesh);
  let sum = 0;
  let down = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = [indices[i] * 3, indices[i + 1] * 3, indices[i + 2] * 3];
    const y = (p[b + 2] - p[a + 2]) * (p[c] - p[a]) - (p[b] - p[a]) * (p[c + 2] - p[a + 2]);
    sum += y / 2;
    down += y < 0 ? 1 : 0;
  }
  return { sum, down };
}

function lengthOf(edges: Float32Array) {
  let sum = 0;
  for (let i = 0; i < edges.length; i += 6) {
    sum += Math.hypot(edges[i + 3] - edges[i], edges[i + 4] - edges[i + 1], edges[i + 5] - edges[i + 2]);
  }
  return sum;
}

describe('the shape of a nav mesh', () => {
  test('covers the ground one can walk on, with its edge around it', async () => {
    const { volume } = stage();
    const navMesh = await bake(volume);
    expect(navMesh.tiles.length).toBeGreaterThan(1);
    const { positions, borders, seams } = getNavMeshShape(navMesh);
    // The floor of 20 by 20 without 0.3 at each side
    const { sum, down } = area(navMesh);
    expect(down).toBe(0);
    expect(Math.abs(sum - 19.4 * 19.4)).toBeLessThan(8);
    expect(Math.abs(lengthOf(borders) - 4 * 19.4)).toBeLessThan(1);
    expect(seams.length).toBeGreaterThan(0);
    for (let i = 1; i < positions.length; i += 3) {
      expect(Math.abs(positions[i])).toBeLessThan(1e-3);
    }
  });

  test('has an edge around what stands on the ground', async () => {
    const { scene, volume } = stage();
    const outside = lengthOf(getNavMeshShape(await bake(volume)).borders);
    box(scene, [3, 1, 3], [2, 2, 2]);
    const { borders } = getNavMeshShape(await bake(volume));
    // Its sides 0.3 away, round at the corners, and its top, which one can stand on as well
    const expected = 8 + 2 * Math.PI * 0.3 + 4 * (2 - 0.6);
    expect(Math.abs(lengthOf(borders) - outside - expected)).toBeLessThan(0.5);
  });

  test('follows the ground up and down', async () => {
    const { volume } = stage();
    const height = (x: number, z: number) => Math.sin(x * 0.5) + Math.cos(z * 0.4);
    const navMesh = await bakeHeights(height, 10, volume.getSettings());
    const { positions, borders } = getNavMeshShape(navMesh);
    for (const list of [positions, borders]) {
      for (let i = 0; i < list.length; i += 3) {
        expect(Math.abs(list[i + 1] - height(list[i], list[i + 2]))).toBeLessThan(0.25);
      }
    }
  });

  test('ends at the box of the nav mesh', async () => {
    const { volume } = stage();
    volume.size = new Vector3(8, 8, 8);
    const { borders } = getNavMeshShape(await bake(volume));
    expect(Math.abs(lengthOf(borders) - 32)).toBeLessThan(0.5);
  });

  test('is empty where there is no ground', async () => {
    const { volume } = stage();
    volume.position.setXYZ(100, 0, 0);
    const shape = getNavMeshShape(await bake(volume));
    expect([shape.positions, shape.indices, shape.borders, shape.seams].map((l) => l.length)).toEqual([
      0, 0, 0, 0
    ]);
  });
});

describe('a nav mesh is out of date', () => {
  test('once anything it was made from has changed, until that is undone', async () => {
    const { scene, floor, volume } = stage();
    expect(await isNavMeshUpToDate(volume)).toBe(false);
    const wall = box(scene, [2, 1, 0], [1, 2, 4]);
    await bake(volume);
    expect(await isNavMeshUpToDate(volume)).toBe(true);

    const cases: [string, () => void, () => void][] = [
      ['moved', () => wall.position.setXYZ(2.01, 1, 0), () => wall.position.setXYZ(2, 1, 0)],
      ['moved to the other side', () => wall.position.setXYZ(-2, 1, 0), () => wall.position.setXYZ(2, 1, 0)],
      ['turned', () => turn(wall, Vector3.axisPY(), 5), () => turn(wall, Vector3.axisPY(), 0)],
      ['hidden', () => (wall.showState = 'hidden'), () => (wall.showState = 'inherit')],
      ['taken out', () => (wall.walkability = 'ignored'), () => (wall.walkability = 'inherit')],
      ['not walkable', () => (floor.walkability = 'unwalkable'), () => (floor.walkability = 'inherit')],
      ['another size', () => (volume.agentRadius = 0.4), () => (volume.agentRadius = 0.3)],
      ['a larger box', () => volume.position.setXYZ(0, 1, 0), () => volume.position.setXYZ(0, 0, 0)],
      [
        'a trigger',
        () => (wall.physics!.colliders[0].isTrigger = true),
        () => (wall.physics!.colliders[0].isTrigger = false)
      ],
      ['set in motion', () => (wall.physics!.body = new RigidBody()), () => (wall.physics!.body = null)]
    ];
    const results: [string, boolean, boolean][] = [];
    for (const [name, change, undo] of cases) {
      change();
      const changed = await isNavMeshUpToDate(volume);
      undo();
      results.push([name, changed, await isNavMeshUpToDate(volume)]);
    }
    expect(results).toEqual(cases.map(([name]) => [name, false, true]));
  });

  test('but not by what has nothing to do with it', async () => {
    const { scene, floor, volume } = stage();
    const wall = box(scene, [2, 1, 0], [1, 2, 4]);
    const other = box(scene, [-4, 1, 0], [1, 2, 4]);
    await bake(volume);
    // The order of the nodes, an empty node, a body that moves, a trigger, a new name
    wall.parent = null;
    wall.parent = scene.rootNode;
    other.name = 'Renamed';
    new SceneNode(scene).position.setXYZ(1, 0, 1);
    const crate = box(scene, [5, 1, 5], [1, 1, 1]);
    crate.physics!.body = new RigidBody();
    const trigger = box(scene, [-5, 1, 5], [1, 1, 1]);
    trigger.physics!.colliders[0].isTrigger = true;
    // As a scene gives it back: 0 for -0
    floor.position.setXYZ(-0, -0.5, -0);
    expect(await isNavMeshUpToDate(volume)).toBe(true);
  });

  test('when it was not made from the scene', async () => {
    const { volume } = stage();
    volume.navMesh = await buildNavMeshFromTriangles(
      new Float32Array([-5, 0, -5, -5, 0, 5, 5, 0, -5]),
      new Uint32Array([0, 1, 2]),
      new AABB(new Vector3(-5, -1, -5), new Vector3(5, 1, 5)),
      volume.getSettings(),
      { workers: 0 }
    );
    expect(volume.navMesh.polygonCount).toBeGreaterThan(0);
    expect(await isNavMeshUpToDate(volume)).toBe(false);
  });
});

test('building tells what is left out to who wants to know', async () => {
  const { scene, volume } = stage();
  const node = new SceneNode(scene);
  node.name = 'Statue';
  const collider = new Collider();
  collider.shape = 'mesh';
  node.physics = new NodePhysics({ colliders: [collider] });
  const warnings: string[] = [];
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  await buildNavMesh(volume, { workers: 0, onWarning: (message) => warnings.push(message) });
  expect(warn).not.toHaveBeenCalled();
  warn.mockRestore();
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatch(/^Statue is left out of the nav mesh: /);
});
