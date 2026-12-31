import { float2half, Vector3 } from '@zephyr3d/base';
import { createNullDevice } from '@zephyr3d/backend-null';
import {
  BoxShape,
  ClipmapTerrain,
  Collider,
  Mesh,
  NavMeshVolume,
  NodePhysics,
  RigidBody,
  Scene,
  SceneNode
} from '@zephyr3d/scene';
import { setApp } from '../../../libs/scene/src/app/api';
import { bake, box, canStand, expectRuns, loadNavigation, stage, standing, turn } from './helpers';

beforeAll(loadNavigation);

describe('what the ground is made of', () => {
  test('every shape is solid from outside, turned and mirrored too', async () => {
    for (const shape of ['box', 'sphere', 'capsule', 'cylinder'] as const) {
      for (const mirrored of [false, true]) {
        const { scene, volume } = stage();
        // From 0.3 below the floor to 2.7 above it, with room for a character inside
        const node = box(scene, [0, 1.2, 0], [3, 3, 3], shape);
        const collider = node.physics!.colliders[0];
        collider.radius = 1.5;
        collider.height = 3;
        node.scale.setXYZ(mirrored ? -1 : 1, 1, 1);
        turn(node, new Vector3(0, 1, 0), 30);
        await bake(volume);
        // One can not stand inside it, but beside it and on top
        const at = (x: number, y: number) => canStand(scene, x, y, 0);
        expect([shape, mirrored, at(0, 0), at(0.7, 0), at(2.3, 0), at(0, 2.7)]).toEqual([
          shape,
          mirrored,
          false,
          false,
          true,
          true
        ]);
      }
    }
  });

  test('colliders sit at their offset and in the scale of their node', async () => {
    const { scene, volume } = stage();
    const node = box(scene, [0, 0, 0], [1, 1, 1]);
    node.scale.setXYZ(2, 1, 1);
    node.physics!.colliders[0].offset = new Vector3(2, 0.5, 0);
    await bake(volume);
    expectRuns(
      standing(scene, (t) => [t, 0, 0], 0, 8),
      [
        [0, 2.7],
        [5.3, 8]
      ]
    );
  });

  test('meshes and hulls of their points', async () => {
    const device = await createNullDevice();
    setApp({ device } as any);
    for (const shape of ['mesh', 'convex'] as const) {
      const { scene, volume } = stage();
      // Too low for a character inside, as meshes are hollow
      const mesh = new Mesh(scene, new BoxShape({ size: 1.6 }));
      mesh.position.setXYZ(0, 0.8, 0);
      const collider = new Collider();
      collider.shape = shape;
      mesh.physics = new NodePhysics({ colliders: [collider] });
      await bake(volume);
      expect([shape, canStand(scene, 0, 0, 0), canStand(scene, 0, 1.6, 0)]).toEqual([shape, false, true]);
      // The other side of the triangles is up if the winding of a mirrored mesh is not turned around
      mesh.scale.setXYZ(1, 1, -1);
      await bake(volume);
      expect([shape, canStand(scene, 0, 0, 0), canStand(scene, 0, 1.6, 0)]).toEqual([shape, false, true]);
    }
  });

  test('visible meshes instead of colliders when asked for', async () => {
    const device = await createNullDevice();
    setApp({ device } as any);
    const { scene, volume } = stage();
    volume.source = 'meshes';
    // The floor of the stage is only a collider
    expect((await bake(volume)).polygonCount).toBe(0);
    const mesh = new Mesh(scene, new BoxShape({ size: 4 }));
    await bake(volume);
    expect(canStand(scene, 0, 2, 0)).toBe(true);
    mesh.showState = 'hidden';
    expect((await bake(volume)).polygonCount).toBe(0);
  });

  test('terrains', async () => {
    const device = await createNullDevice();
    setApp({ device } as any);
    for (const source of ['colliders', 'meshes'] as const) {
      const scene = new Scene();
      const size = 64;
      const terrain = new ClipmapTerrain(scene, size, size);
      terrain.position.setXYZ(-32, 0, -32);
      const heights = new Uint16Array(size * size);
      for (let i = 0; i < heights.length; i++) {
        // Flat at 1 with a cliff to 5 along the middle
        heights[i] = float2half(i % size < size / 2 ? 1 : 5);
      }
      (terrain as any).setHeightData(heights, size, size);
      if (source === 'colliders') {
        const collider = new Collider();
        collider.shape = 'terrain';
        terrain.physics = new NodePhysics({ colliders: [collider] });
      }
      const volume = new NavMeshVolume(scene);
      volume.source = source;
      volume.size = new Vector3(30, 20, 30);
      await bake(volume);
      const nav = scene.navigation!;
      expect(nav.findNearestPoint(new Vector3(-8, 1.2, 3))!.y).toBeCloseTo(1);
      expect(nav.findNearestPoint(new Vector3(8, 5.2, 3))!.y).toBeCloseTo(5);
      expect(nav.findPath(new Vector3(-8, 1, 0), new Vector3(8, 5, 0))!.complete).toBe(false);
    }
  });

  test('nothing that moves or is passed through', async () => {
    const { scene, volume } = stage();
    const place = (x: number) => box(scene, [x, 1, 0], [1, 2, 1]);
    const body = (type: 'static' | 'dynamic' | 'kinematic') => {
      const rigid = new RigidBody();
      rigid.motionType = type;
      return rigid;
    };
    place(-6).physics!.body = body('static');
    place(-3).physics!.body = body('dynamic');
    place(0).physics!.body = body('kinematic');
    place(3).physics!.colliders[0].isTrigger = true;
    // What hangs on something that moves moves with it, unless it is a body of its own
    const cart = place(-3);
    cart.physics!.body = body('dynamic');
    const load = new SceneNode(scene);
    load.parent = cart;
    load.position.setXYZ(0, 0, 4);
    const part = new Collider();
    part.size = new Vector3(1, 2, 1);
    load.physics = new NodePhysics({ colliders: [part] });
    await bake(volume);
    expect([-6, -3, 0, 3].map((x) => canStand(scene, x, 0, 0))).toEqual([false, true, true, true]);
    expect(canStand(scene, -3, 0, 4)).toBe(true);
    load.physics.body = body('static');
    await bake(volume);
    expect(canStand(scene, -3, 0, 4)).toBe(false);
  });

  test('nothing hidden, as in the simulation, but what is shown below it', async () => {
    const { scene, volume } = stage();
    const place = (x: number, parent?: SceneNode) => {
      const node = box(scene, [x, 1, 0], [1, 2, 1]);
      node.parent = parent ?? scene.rootNode;
      return node;
    };
    const bodies = async () => {
      await bake(volume);
      return [-6, -3, 0, 3].map((x) => !canStand(scene, x, 0, 0));
    };
    const alone = place(-6);
    const group = new SceneNode(scene);
    place(-3, group);
    place(0, group).showState = 'visible';
    place(3);
    expect(await bodies()).toEqual([true, true, true, true]);
    alone.showState = 'hidden';
    group.showState = 'hidden';
    expect(await bodies()).toEqual([false, false, true, true]);
    // A hidden body still moves what is shown below it
    const body = new RigidBody();
    body.motionType = 'dynamic';
    group.physics = new NodePhysics({ body });
    expect(await bodies()).toEqual([false, false, false, true]);
  });

  test('nodes say whether they can be walked on, for those below them too', async () => {
    const { scene, volume } = stage();
    const group = new SceneNode(scene);
    const crate = box(scene, [0, 0.5, 0], [4, 1, 4]);
    crate.parent = group;
    const state = async () => {
      await bake(volume);
      return [canStand(scene, 0, 0, 0), canStand(scene, 0, 1, 0)];
    };
    expect(await state()).toEqual([false, true]);
    group.walkability = 'unwalkable';
    expect(await state()).toEqual([false, false]);
    crate.walkability = 'walkable';
    expect(await state()).toEqual([false, true]);
    crate.walkability = 'inherit';
    group.walkability = 'ignored';
    expect(await state()).toEqual([true, false]);
  });

  test('a sheet that can not be walked on takes the ground it lies on', async () => {
    const { scene, volume } = stage();
    const water = box(scene, [0, -0.45, 0], [4, 1, 4]);
    water.walkability = 'unwalkable';
    await bake(volume);
    expectRuns(
      standing(scene, (t) => [t, 0, 0], -11, 11),
      [
        [-9.7, -2.3],
        [2.3, 9.7]
      ]
    );
  });

  test('leaves out with a warning what can not be used', async () => {
    const { scene, volume } = stage();
    const node = box(scene, [0, 1, 0], [1, 1, 1], 'mesh');
    node.name = 'Broken';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await bake(volume)).polygonCount).not.toBe(0);
    expect(warn.mock.calls).toEqual([[expect.stringContaining('Broken is left out of the nav mesh')]]);
    warn.mockRestore();
  });
});
