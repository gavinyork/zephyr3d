import { MemoryFS, Vector3 } from '@zephyr3d/base';
import { NavAgent, NavAreaVolume, NavLink, ResourceManager, Scene, SceneNode } from '@zephyr3d/scene';
import { setApp } from '../../../libs/scene/src/app/api';

const VFS = new MemoryFS();
const resourceManager = new ResourceManager(VFS);
setApp({ engine: { VFS, resourceManager } } as any);

async function copyOf<T extends SceneNode>(node: T) {
  const json = JSON.parse(JSON.stringify(await resourceManager.serializeObject(node)));
  return { json, node: (await resourceManager.deserializeObject<T>(new Scene().rootNode, json))! };
}

function shown(object: object) {
  return resourceManager
    .getPropertiesByClass(resourceManager.getClassByConstructor(object.constructor as any)!)!
    .filter((prop) => !prop.isHidden?.call(object, -1))
    .map((prop) => prop.name);
}

test('a volume of other ground is saved', async () => {
  const node = Object.assign(new NavAreaVolume(new Scene()), {
    size: new Vector3(1, 2, 3),
    walkable: false,
    cost: 7,
    area: 'water'
  });
  const { node: copy } = await copyOf(node);
  expect(copy).toBeInstanceOf(NavAreaVolume);
  expect([copy.size, copy.walkable, copy.cost, copy.area]).toEqual([node.size, false, 7, 'water']);
  expect(copy.scene!.navAreaVolumes).toEqual([copy]);
  // What it costs matters only where one can walk
  expect(shown(copy)).not.toContain('Cost');
  copy.walkable = true;
  expect(shown(copy)).toContain('Cost');
});

test('a link is saved', async () => {
  const settings = {
    enabled: false,
    twoWay: false,
    motion: 'jump',
    speed: 2,
    jumpHeight: 1.5,
    cost: 3,
    area: 'ladder',
    capacity: 2
  } as const;
  const node = Object.assign(new NavLink(new Scene()), settings);
  node.start = new Vector3(1, 2, 3);
  node.end = new Vector3(4, 5, 6);
  const { node: copy } = await copyOf(node);
  expect(copy).toBeInstanceOf(NavLink);
  expect(copy).toMatchObject(settings);
  expect([copy.start, copy.end]).toEqual([node.start, node.end]);
  expect(copy.scene!.navLinks).toEqual([copy]);
  expect([shown(copy).includes('JumpHeight'), shown(copy).includes('Speed')]).toEqual([true, false]);
});

test('what ground costs an agent is saved, with what it keeps off', async () => {
  const node = new SceneNode(new Scene());
  node.navAgent = Object.assign(new NavAgent(), { areaCosts: { water: 0.5, lava: Infinity } });
  const { node: copy } = await copyOf(node);
  expect(copy.navAgent!.areaCosts).toEqual({ water: 0.5, lava: Infinity });
  // It is replaced as a whole, so that a way can be looked for again when it changes
  expect(Object.isFrozen(copy.navAgent!.areaCosts)).toBe(true);
});
