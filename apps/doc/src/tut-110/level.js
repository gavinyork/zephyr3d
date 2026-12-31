import { AABB, Quaternion, Vector3, Vector4 } from '@zephyr3d/base';
import {
  BoxShape,
  Collider,
  CylinderShape,
  Mesh,
  NodePhysics,
  PBRMetallicRoughnessMaterial,
  RigidBody,
  SceneNode
} from '@zephyr3d/scene';
import { Ladder } from '@zephyr3d/character';

/** Collision layers: ledges that are marked for the player, and what is never climbed */
export const MARKED = 1;
export const SMOOTH = 2;

export function material(r, g, b) {
  const m = new PBRMetallicRoughnessMaterial();
  m.albedoColor = new Vector4(r, g, b, 1);
  m.metallic = 0;
  m.roughness = 0.7;
  return m;
}

const radians = (degrees) => (degrees * Math.PI) / 180;

/** Builds the grey box. Returns a function that moves what moves, by the time in seconds. */
export function buildLevel(scene, sun) {
  const grey = material(0.32, 0.34, 0.37);
  const dark = material(0.16, 0.18, 0.21);
  const orange = material(0.95, 0.35, 0.05);
  const red = material(0.5, 0.05, 0.04);
  const blue = material(0.08, 0.25, 0.55);
  const wood = material(0.35, 0.18, 0.07);
  sun.shadow.shadowRegion.setLimit(new AABB(new Vector3(-30, -1, -35), new Vector3(34, 10, 20)));

  function shown(mesh) {
    sun.shadow.shadowRegion.addDynamicCaster(mesh);
    return mesh;
  }
  /** A box by the middle of its top and its size */
  function block(top, size, mat = grey, { turn = 0, lean = 0, layer = 0, motionType = null } = {}) {
    const [sizeX, sizeY, sizeZ] = size;
    const mesh = shown(new Mesh(scene, new BoxShape({ sizeX, sizeY, sizeZ }), mat));
    mesh.position.setXYZ(top[0], top[1] - sizeY / 2, top[2]);
    mesh.rotation = Quaternion.multiply(
      Quaternion.fromAxisAngle(Vector3.axisPY(), radians(turn)),
      Quaternion.fromAxisAngle(Vector3.axisPX(), radians(lean)),
      new Quaternion()
    );
    const collider = new Collider();
    collider.size = new Vector3(sizeX, sizeY, sizeZ);
    collider.layer = layer;
    const body = motionType && Object.assign(new RigidBody(), { motionType });
    mesh.physics = new NodePhysics({ colliders: [collider], ...(body && { body }) });
    return mesh;
  }
  /** A wall with a marked ledge along the front of its top */
  function wall(top, size, options) {
    const node = block(top, size, options?.motionType ? blue : grey, { ...options, layer: MARKED });
    const edge = new Mesh(scene, new BoxShape({ sizeX: size[0], sizeY: 0.12, sizeZ: 0.12 }), orange);
    edge.parent = node;
    edge.position.setXYZ(0, size[1] / 2 - 0.059, size[2] / 2 - 0.055);
    return node;
  }
  // #region ladder
  /** A ladder by its foot. It is climbed from +Z; a parent takes it along. */
  function ladder(foot, length, { lean = 0, twoSided = false, parent = null } = {}) {
    const node = new SceneNode(scene);
    node.parent = parent ?? scene.rootNode;
    node.position.setXYZ(foot[0], foot[1], foot[2]);
    node.rotation = Quaternion.fromAxisAngle(Vector3.axisPX(), radians(-lean));
    const collider = new Collider();
    collider.size = new Vector3(0.6, length, 0.06);
    collider.offset = new Vector3(0, length / 2, 0);
    collider.layer = MARKED;
    node.physics = new NodePhysics({ colliders: [collider] });
    new Ladder(node, { length, twoSided });

    const part = (x, y, sizeX, sizeY) => {
      const mesh = shown(new Mesh(scene, new BoxShape({ sizeX, sizeY, sizeZ: 0.05 }), wood));
      mesh.parent = node;
      mesh.position.setXYZ(x, y, 0);
    };
    part(-0.27, length / 2, 0.05, length);
    part(0.27, length / 2, 0.05, length);
    for (let y = 0.25; y < length - 0.05; y += 0.3) {
      part(0, y, 0.5, 0.04);
    }
  }
  // #endregion ladder

  block([0, 0, -8], [80, 1, 70], dark);

  // Ahead: walls of many heights
  [0.5, 0.9, 1.3, 1.8, 2.3, 2.8, 3.2].forEach((height, i) => {
    wall([-9.6 + 3.2 * i, height, -1.25], [2.4, height, 2.5]);
  });

  // Behind them: ledges to go along. They go up a bit, back a bit, over a gap, around a tower, and around
  // a bend; the last part is too high to go on
  wall([-10.95, 2.8, -12.78], [2, 2.8, 2], { turn: 20 });
  wall([-7.5, 2.8, -13], [5, 2.8, 2]);
  wall([-3.5, 2.9, -13], [3, 2.9, 2]);
  wall([-0.5, 2.8, -13.1], [3, 2.8, 2]);
  wall([2.65, 2.8, -13], [3, 2.8, 2]);
  wall([5.15, 3.4, -13], [2, 3.4, 2]);
  const tower = shown(
    new Mesh(scene, new CylinderShape({ topRadius: 1.5, bottomRadius: 1.5, height: 2.7 }), orange)
  );
  tower.position.setXYZ(10, 0, -13);
  const round = new Collider();
  round.shape = 'cylinder';
  round.radius = 1.5;
  round.height = 2.7;
  round.offset = new Vector3(0, 1.35, 0);
  round.layer = MARKED;
  tower.physics = new NodePhysics({ colliders: [round] });

  // To the left: a lane with walls to vault over, and one to climb over; a fence nothing is reached through
  wall([-17, 0.9, 2], [3, 0.9, 0.3]);
  wall([-17, 1.1, -3], [3, 1.1, 0.6]);
  wall([-17, 1.2, -8], [3, 1.2, 0.1]);
  wall([-21, 1.5, -1], [2.4, 1.5, 2]);
  block([-21, 2, 0.1], [2.6, 2, 0.05], red, { layer: SMOOTH });

  // At the far left: a high wall, with a band that is too smooth to climb
  block([-19, 8, -21], [9, 8, 2], grey);
  block([-17, 4.6, -19.98], [5, 1.2, 0.05], red, { layer: SMOOTH });

  // To the right: ladders. Against a wall, going on up above it, leaning, and free, climbed from both sides
  wall([14, 4, -1.25], [3, 4, 2.5]);
  ladder([14, 0, 0.05], 4);
  wall([18, 3, -1.25], [3, 3, 2.5]);
  ladder([18, 0, 0.05], 3.8);
  wall([22, 3.2, -1.25], [3, 3.2, 2.5]);
  const lean = 12;
  ladder([22, 0, 0.05 + 3.2 * Math.tan(radians(lean))], 3.2 / Math.cos(radians(lean)), { lean });
  ladder([14, 0, 6], 4, { twoSided: true });

  // Crates that can be pushed, and are never climbed
  for (let i = 0; i < 3; i++) {
    const crate = block([3 + i * 1.1, 0.8 + 0.01, 5], [0.8, 0.8, 0.8], wood, { motionType: 'dynamic' });
    crate.physics.body.mass = 15;
  }

  // Behind the start to the left: tight spots. A roof that is too low, one that is just high enough and one
  // that comes down, a gap hardly wider than the character, and a ditch too steep to stand in
  block([-5, 2, 11], [3, 0.3, 3], blue);
  block([-9, 2.2, 11], [3, 0.3, 3], blue);
  block([-13, 2, 11], [3, 0.2, 3], blue, { lean: 20 });
  for (const x of [-6.45, -3.55, -10.45, -7.55]) {
    block([x, x < -7 ? 1.9 : 1.7, 12.45], [0.1, x < -7 ? 1.9 : 1.7, 0.1], dark);
  }
  block([-6.31, 1.2, 16], [2, 1.2, 2]);
  block([-3.69, 1.2, 16], [2, 1.2, 2]);
  block([-9.4, 1.2, 16], [2, 1.2, 2.4]);
  for (const side of [-1, 1]) {
    const [sin, cos] = [Math.sin(radians(60)), Math.cos(radians(60))];
    const top = 0.1 + 0.7 * sin - 0.2 * cos + 0.2;
    block([-12, top, 16 + side * (0.7 * cos + 0.2 * sin)], [3.2, 0.4, 1.4], grey, { lean: -side * 60 });
  }

  // #region moving
  // Further back to the right: what moves. Characters that hold on to it go along
  const slider = wall([17, 2.8, -13], [3, 2.8, 1.5], { motionType: 'kinematic' });
  const turner = wall([25, 2.6, -13], [2.4, 2.6, 2.4], { motionType: 'kinematic' });
  const lift = wall([29.5, 3, -6], [2.4, 3, 2], { motionType: 'kinematic' });
  ladder([0, -1.5, 1.05], 3, { parent: lift });
  return (time) => {
    slider.position.x = 17 + 2.5 * Math.sin(time * 0.6);
    turner.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), time * 0.4);
    lift.position.y = 2.6 - 1.1 * Math.cos(time * 0.5);
  };
  // #endregion moving
}
