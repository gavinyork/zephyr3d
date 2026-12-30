import { MemoryFS, Quaternion, Vector3 } from '@zephyr3d/base';
import { Camera, LocalFogVolume, ResourceManager, Scene, SceneNode } from '@zephyr3d/scene';
import { prepareLocalFogVolumes } from '../../../libs/scene/src/render/local_fog_volume/lfv_renderer';
import {
  LFV_ADD,
  LFV_CLEAR_BOX,
  LFV_CLEAR_SPHERE,
  LOCAL_FOG_VOLUME_INSTANCE_VEC4S,
  LOCAL_FOG_VOLUME_MAX_INSTANCES
} from '../../../libs/scene/src/render/local_fog_volume/lfv_shaders';

const STRIDE = LOCAL_FOG_VOLUME_INSTANCE_VEC4S * 4;

/** A scene with height fog seen from the origin down the negative z axis */
function stage() {
  const scene = new Scene();
  scene.env.sky.fogType = 'height_fog';
  scene.env.light.type = 'none';
  const camera = new Camera(scene);
  camera.setPerspective(Math.PI / 2, 1, 0.1, 1000);
  return { scene, camera };
}

function volume(scene: Scene, z: number, props: Partial<LocalFogVolume> = {}) {
  const node = new LocalFogVolume(scene);
  node.position.setXYZ(0, 0, z);
  return Object.assign(node, props);
}

function prepare({ scene, camera }: ReturnType<typeof stage>) {
  return prepareLocalFogVolumes({ scene, camera } as any, null);
}

/** What the shaders are given for the volumes, in their order */
function packed(view: ReturnType<typeof stage>) {
  const data = prepare(view);
  return Array.from({ length: data?.count ?? 0 }, (_, i) => {
    const values = Array.from(data!.instances.subarray(i * STRIDE, (i + 1) * STRIDE), (v) => +v.toFixed(4));
    return { z: values[2], kind: values[23], values };
  });
}

describe('a local fog volume that clears fog', () => {
  test('is a box that follows the scale of each axis, or a sphere of the largest one', () => {
    const { scene } = stage();
    const node = volume(scene, 0, { mode: 'clear' });
    node.scale.setXYZ(0.8, 0.4, 0.6);
    const size = (v: Vector3) => [v.x, v.y, v.z].map((c) => +c.toFixed(4));
    expect(node.isBox).toBe(true);
    expect(size(node.halfExtents)).toEqual([4, 2, 3]);
    expect(node.radius).toBeCloseTo(Math.hypot(4, 2, 3));
    const box = node.getWorldBoundingVolume()!.toAABB();
    expect(size(box.minPoint)).toEqual([-4, -2, -3]);
    expect(size(box.maxPoint)).toEqual([4, 2, 3]);

    node.clearShape = 'sphere';
    expect(node.isBox).toBe(false);
    expect(size(node.halfExtents)).toEqual([4, 4, 4]);
    expect(node.radius).toBeCloseTo(4);
    expect(size(node.getWorldBoundingVolume()!.toAABB().maxPoint)).toEqual([4, 4, 4]);

    // The shape is that of the space cleared: a volume adding fog is always a sphere
    node.clearShape = 'box';
    node.mode = 'add';
    expect(node.isBox).toBe(false);
    expect(size(node.getWorldBoundingVolume()!.toAABB().maxPoint)).toEqual([4, 4, 4]);
  });

  test('keeps its amount and its fade in range', () => {
    const { scene } = stage();
    const node = volume(scene, 0, { mode: 'clear', clearAmount: 3, clearFade: -1 });
    expect([node.clearAmount, node.clearFade]).toEqual([1, 0]);
    node.clearAmount = -1;
    expect(node.clearAmount).toBe(0);
  });

  test('is given to the shaders with its box, its fade and its amount', () => {
    const view = stage();
    const node = volume(view.scene, -10, { mode: 'clear', clearAmount: 0.75, clearFade: 0.5 });
    node.scale.setXYZ(0.8, 0.4, 0.6);
    node.rotation = Quaternion.fromEulerAngle(0, Math.PI / 2, 0);
    const [{ values }] = packed(view);
    expect(values.slice(0, 3)).toEqual([0, 0, -10]);
    expect(values[3]).toBeCloseTo(Math.hypot(4, 2, 3), 3);
    // Unit axes, whatever the scale
    expect(values.slice(4, 7).map((v) => v + 0)).toEqual([0, 0, -1]);
    expect(values.slice(8, 11).map((v) => v + 0)).toEqual([0, 1, 0]);
    expect(values.slice(12, 17)).toEqual([4, 2, 3, 0.5, 0.75]);
    expect(values[23]).toBe(LFV_CLEAR_BOX);
    expect(prepare(view)!.params[2]).toBe(1);
  });

  test('fades over half its shortest side at most and never over nothing', () => {
    const view = stage();
    const node = volume(view.scene, -10, { mode: 'clear', clearFade: 100 });
    node.scale.setXYZ(0.8, 0.4, 0.6);
    expect(packed(view)[0].values[15]).toBe(2);
    node.clearFade = 0;
    expect(packed(view)[0].values[15]).toBeGreaterThan(0);
  });
});

describe('the volumes of a view', () => {
  test('come by priority, those that clear fog after those that add it, then from back to front', () => {
    const view = stage();
    volume(view.scene, -10, { mode: 'clear' });
    volume(view.scene, -20);
    volume(view.scene, -30, { mode: 'clear', clearShape: 'sphere' });
    volume(view.scene, -40);
    volume(view.scene, -50, { fogSortPriority: 1 });
    volume(view.scene, -15, { mode: 'clear', fogSortPriority: -1 });
    expect(packed(view).map(({ z, kind }) => [z, kind])).toEqual([
      [-15, LFV_CLEAR_BOX],
      [-40, LFV_ADD],
      [-20, LFV_ADD],
      [-30, LFV_CLEAR_SPHERE],
      [-10, LFV_CLEAR_BOX],
      [-50, LFV_ADD]
    ]);
    expect(prepare(view)!.params[2]).toBe(3);
  });

  test('leave out those that do nothing, are hidden or out of view', () => {
    const view = stage();
    volume(view.scene, -10, { mode: 'clear', clearAmount: 0 });
    volume(view.scene, -10, { mode: 'clear' }).showState = 'hidden';
    volume(view.scene, 50, { mode: 'clear' });
    volume(view.scene, -10, { radialFogExtinction: 0, heightFogExtinction: 0 });
    expect(prepare(view)).toBeNull();
    // Without any fog of its own a volume still clears that of the others
    volume(view.scene, -20, { mode: 'clear', radialFogExtinction: 0, heightFogExtinction: 0 });
    expect(packed(view).map(({ z }) => z)).toEqual([-20]);
  });

  test('are none if there is nothing to clear', () => {
    const view = stage();
    volume(view.scene, -10, { mode: 'clear' });
    expect(packed(view)).toHaveLength(1);
    view.scene.env.sky.fogType = 'none';
    expect(prepare(view)).toBeNull();
    // The fog of another volume is something to clear
    volume(view.scene, -20);
    expect(packed(view).map(({ kind }) => kind)).toEqual([LFV_ADD, LFV_CLEAR_BOX]);
  });

  test('lose the farthest that add fog when there are too many', () => {
    const view = stage();
    volume(view.scene, -500, { mode: 'clear', fogSortPriority: -5 });
    for (let i = 0; i < LOCAL_FOG_VOLUME_MAX_INSTANCES + 3; i++) {
      volume(view.scene, -10 - i);
    }
    const zs = packed(view).map(({ z }) => z);
    expect(zs).toHaveLength(LOCAL_FOG_VOLUME_MAX_INSTANCES);
    expect(zs[0]).toBe(-500);
    expect(zs[1]).toBe(-10 - (LOCAL_FOG_VOLUME_MAX_INSTANCES - 2));
    expect(zs.at(-1)).toBe(-10);
  });
});

test('a local fog volume keeps what it clears when saved', async () => {
  const manager = new ResourceManager(new MemoryFS());
  const { scene } = stage();
  const parent = new SceneNode(scene);
  const save = async (node: LocalFogVolume) => {
    node.parent = parent;
    const json = JSON.parse(JSON.stringify(await manager.serializeObject(node)));
    return { json, copy: (await manager.deserializeObject<LocalFogVolume>(parent, json))! };
  };
  const { copy } = await save(
    volume(scene, -3, { mode: 'clear', clearShape: 'sphere', clearAmount: 0.75, clearFade: 1.5 })
  );
  expect([copy.mode, copy.clearShape, copy.clearAmount, copy.clearFade]).toEqual([
    'clear',
    'sphere',
    0.75,
    1.5
  ]);
  const fog = await save(volume(scene, -3, { radialFogExtinction: 0.5 }));
  expect([fog.copy.mode, fog.copy.radialFogExtinction]).toEqual(['add', 0.5]);
  expect(JSON.stringify(fog.json)).not.toMatch(/Clear/);
});
