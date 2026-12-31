import { MemoryFS, Vector3 } from '@zephyr3d/base';
import {
  CharacterController,
  NavAgent,
  NodePhysics,
  ResourceManager,
  Scene,
  SceneNode
} from '@zephyr3d/scene';
import { setApp } from '../../../libs/scene/src/app/api';

const VFS = new MemoryFS();
const resourceManager = new ResourceManager(VFS);
setApp({ engine: { VFS, resourceManager } } as any);

async function copyOf(node: SceneNode) {
  const json = JSON.parse(JSON.stringify(await resourceManager.serializeObject(node)));
  return { json, node: (await resourceManager.deserializeObject<SceneNode>(new Scene().rootNode, json))! };
}

const settings = {
  enabled: false,
  speed: 2,
  acceleration: 20,
  turnSpeed: 0,
  forward: '-x',
  stopDistance: 1.5,
  avoidance: 'low',
  radius: 0.5,
  height: 2.5,
  movesNode: false
} as const;

test('an agent is saved with its node', async () => {
  const node = new SceneNode(new Scene());
  node.navAgent = Object.assign(new NavAgent(), settings);
  const { node: copy } = await copyOf(node);
  expect(copy.navAgent).toBeInstanceOf(NavAgent);
  expect(copy.navAgent).not.toBe(node.navAgent);
  expect(copy.navAgent).toMatchObject(settings);
  expect([copy.navAgent!.node, copy.scene!.navAgents]).toEqual([copy, [copy.navAgent]]);
  const plain = new SceneNode(new Scene());
  expect((await copyOf(plain)).node.navAgent).toBeNull();
});

test('its own size is kept while that of a character counts', async () => {
  const node = new SceneNode(new Scene());
  node.physics = new NodePhysics({ character: new CharacterController() });
  node.navAgent = Object.assign(new NavAgent(), { radius: 0.7 });
  const shown = resourceManager
    .getPropertiesByClass(resourceManager.getClassByConstructor(NavAgent)!)!
    .filter((prop) => !prop.isHidden?.call(node.navAgent!, -1))
    .map((prop) => prop.name);
  expect(shown).toContain('Speed');
  expect(shown).not.toContain('Radius');
  expect((await copyOf(node)).node.navAgent!.radius).toBeCloseTo(0.7);
});

test('an agent is on one node, and gone with it', () => {
  const scene = new Scene();
  const [a, b] = [new SceneNode(scene), new SceneNode(scene)];
  const agent = new NavAgent();
  a.navAgent = agent;
  expect(() => (b.navAgent = agent)).toThrow('another');
  const next = new NavAgent();
  a.navAgent = next;
  expect([agent.disposed, agent.node, scene.navAgents]).toEqual([true, null, [next]]);
  a.dispose();
  expect([next.disposed, a.navAgent, scene.navAgents.length]).toEqual([true, null, 0]);
  // Not in a scene, it goes nowhere
  const loose = new NavAgent();
  void loose.moveTo(new Vector3(1, 0, 0));
  expect(loose.isMoving).toBe(false);
});
