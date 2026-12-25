import { AABB, Quaternion, Vector3, Vector4 } from '@zephyr3d/base';
import type { DirectionalLight, Scene } from '@zephyr3d/scene';
import {
  BoxShape,
  Collider,
  CylinderShape,
  Mesh,
  NodePhysics,
  PBRMetallicRoughnessMaterial,
  RigidBody,
  SceneNode,
  ScenePhysicsSettings
} from '@zephyr3d/scene';
import { registerLadder } from './climb/ladder';
import { LAYER_CLIMBABLE, LAYER_LADDER, LAYER_PROPS } from './climb/settings';

/** Half the thickness of a ladder's solid collider */
const LADDER_HALF_THICKNESS = 0.03;

function material(r: number, g: number, b: number) {
  const m = new PBRMetallicRoughnessMaterial();
  m.albedoColor = new Vector4(r, g, b, 1);
  m.metallic = 0;
  m.roughness = 0.75;
  return m;
}

/**
 * The test course: a row of ledges of every height, special ledges, a long wall to shimmy along,
 * three ladders and a crate. Returns where the character starts.
 */
export function buildCourse(scene: Scene, sun: DirectionalLight) {
  scene.physicsSettings = new ScenePhysicsSettings();
  scene.physicsSettings.setLayerName(LAYER_PROPS, 'Props');
  scene.physicsSettings.setLayerName(LAYER_CLIMBABLE, 'Climbable');
  scene.physicsSettings.setLayerName(LAYER_LADDER, 'Ladder');
  sun.shadow.shadowRegion.setLimit(new AABB(new Vector3(-40, -1, -40), new Vector3(40, 8, 40)));
  const caster = <T extends SceneNode>(node: T) => {
    sun.shadow.shadowRegion.addDynamicCaster(node);
    return node;
  };
  const ground = material(0.5, 0.52, 0.5);
  const stone = material(0.75, 0.55, 0.35);
  const plain = material(0.45, 0.5, 0.6);
  const wood = material(0.5, 0.33, 0.18);

  const block = (
    size: Vector3,
    center: Vector3,
    mat: PBRMetallicRoughnessMaterial,
    layer: number,
    rotation?: Quaternion
  ) => {
    const mesh = caster(new Mesh(scene, new BoxShape({ size: size.x, sizeY: size.y, sizeZ: size.z }), mat));
    mesh.position.set(center);
    if (rotation) {
      mesh.rotation = rotation;
    }
    const collider = new Collider();
    collider.size = size;
    collider.layer = layer;
    mesh.physics = new NodePhysics({ colliders: [collider] });
    return mesh;
  };
  const ledge = (size: Vector3, center: Vector3, rotation?: Quaternion) =>
    block(size, center, stone, LAYER_CLIMBABLE, rotation);

  block(new Vector3(90, 0.5, 90), new Vector3(0, -0.25, 0), ground, 0).castShadow = false;

  // Ledge heights, front faces at z = -2: climbed onto up to 1.3 m, grabbed up to 2.3 m, jumped at above
  [0.4, 0.8, 1.2, 1.6, 2.0, 2.6].forEach((height, i) => {
    ledge(new Vector3(2.4, height, 2), new Vector3(-12 + i * 4.8, height / 2, -3));
  });

  // Special ledges, front faces at z = -10
  // A thin wall
  ledge(new Vector3(3, 1.2, 0.1), new Vector3(-12, 0.6, -10.05));
  // A ledge under a low ceiling: no room to stand on it
  ledge(new Vector3(2.4, 1.2, 3), new Vector3(-6, 0.6, -11.5));
  block(new Vector3(2.4, 0.2, 3), new Vector3(-6, 3.05, -11.5), plain, 0);
  // A wall leaning back 10 degrees, its front edge on the ground
  ledge(
    new Vector3(2.4, 1.2, 2),
    new Vector3(0, 0.42, -11),
    Quaternion.fromAxisAngle(Vector3.axisPX(), (-10 * Math.PI) / 180)
  );
  // A block turned 30 degrees
  ledge(
    new Vector3(2.4, 1.0, 2),
    new Vector3(6, 0.5, -11),
    Quaternion.fromAxisAngle(Vector3.axisPY(), Math.PI / 6)
  );
  // A round ledge with a mesh collider, to grab and shimmy around
  const round = caster(
    new Mesh(scene, new CylinderShape({ topRadius: 1.5, bottomRadius: 1.5, height: 2, anchor: 0 }), stone)
  );
  round.position.setXYZ(13, 0, -12);
  const roundCollider = new Collider();
  roundCollider.shape = 'mesh';
  roundCollider.layer = LAYER_CLIMBABLE;
  round.physics = new NodePhysics({ colliders: [roundCollider] });

  // A long wall to shimmy along, front face at z = -20: 2.6 m, then 2.7 m (a step it follows),
  // a gap, 2.6 m, then 2.9 m (a step it stops at)
  const segments: [number, number, number][] = [
    [-14, -9, 2.6],
    [-9, -6, 2.7],
    [-5, -1, 2.6],
    [-1, 2, 2.9]
  ];
  for (const [x0, x1, height] of segments) {
    ledge(new Vector3(x1 - x0, height, 1), new Vector3((x0 + x1) / 2, height / 2, -20.5));
  }

  // Ladders: against a 3 m platform, standing free (climbed from either side), and leaning 15
  // degrees against a 2.9 m platform
  const ladder = (foot: Vector3, rotation: Quaternion, length: number, twoSided = false) => {
    const node = new SceneNode(scene);
    node.position.set(foot);
    node.rotation = rotation;
    for (const side of [-1, 1]) {
      const rail = caster(new Mesh(scene, new BoxShape({ size: 0.05, sizeY: length, sizeZ: 0.05 }), wood));
      rail.parent = node;
      rail.position.setXYZ(side * 0.25, length / 2, 0);
    }
    for (let y = 0.3; y < length; y += 0.3) {
      const rung = caster(new Mesh(scene, new BoxShape({ size: 0.5, sizeY: 0.035, sizeZ: 0.035 }), wood));
      rung.parent = node;
      rung.position.setXYZ(0, y, 0);
    }
    const solid = new Collider();
    solid.size = new Vector3(0.6, length, LADDER_HALF_THICKNESS * 2);
    solid.offset = new Vector3(0, length / 2, 0);
    const trigger = new Collider();
    trigger.isTrigger = true;
    trigger.layer = LAYER_LADDER;
    // 0.9 deep in front of it, and behind it too for one climbed from both sides
    const depth = 0.9 + LADDER_HALF_THICKNESS;
    trigger.size = new Vector3(0.9, length + 0.4, twoSided ? 2 * depth : depth);
    trigger.offset = new Vector3(0, length / 2, twoSided ? 0 : depth / 2);
    node.physics = new NodePhysics({ colliders: [solid, trigger] });
    registerLadder({ node, length, halfThickness: LADDER_HALF_THICKNESS, twoSided, trigger });
  };
  const upright = Quaternion.identity();
  ledge(new Vector3(3, 3, 3), new Vector3(20, 1.5, -4));
  ladder(new Vector3(20, 0, -2.5 + LADDER_HALF_THICKNESS + 0.01), upright, 3);
  ladder(new Vector3(26, 0, -3), upright, 3, true);
  const lean = (15 * Math.PI) / 180;
  ledge(new Vector3(3, 2.9, 3), new Vector3(20, 1.45, -12));
  ladder(
    new Vector3(20, 0, -10.5 + 3 * Math.sin(lean) + LADDER_HALF_THICKNESS + 0.01),
    Quaternion.fromAxisAngle(Vector3.axisPX(), -lean),
    3
  );

  // A crate that can be pushed, on its own layer: never taken for a ledge
  const crate = caster(new Mesh(scene, new BoxShape({ size: 0.8 }), plain));
  crate.position.setXYZ(-3, 0.4, 4);
  const crateBody = new RigidBody();
  crateBody.mass = 20;
  const crateCollider = new Collider();
  crateCollider.size = new Vector3(0.8, 0.8, 0.8);
  crateCollider.layer = LAYER_PROPS;
  crate.physics = new NodePhysics({ body: crateBody, colliders: [crateCollider] });

  return new Vector3(0, 0.1, 5);
}
