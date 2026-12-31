import * as RAPIER from '@dimforge/rapier3d-simd-compat';
import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { MotionType } from '@zephyr3d/scene';
import { CharacterController, Collider, NodePhysics, RigidBody, Scene, SceneNode } from '@zephyr3d/scene';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';
import type { CharacterMovesOptions } from '@zephyr3d/character';
import { CharacterMoves, HangMove, LadderMove, ObstacleMove } from '@zephyr3d/character';

export async function loadPhysics() {
  await (RAPIER as any).init();
  await initPhysics(rapierPhysics, { rapier: RAPIER } as any);
}

export function v3(x: number, y: number, z: number) {
  return new Vector3(x, y, z);
}

export const FORWARD = v3(0, 0, 1);

/** A box by the middle of its top and its size */
export function slab(
  scene: Scene,
  top: number[],
  size: number[],
  init: { motionType?: MotionType; layer?: number; turn?: number } = {}
) {
  const node = new SceneNode(scene);
  node.position.setXYZ(top[0], top[1] - size[1] / 2, top[2]);
  node.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), ((init.turn ?? 0) * Math.PI) / 180);
  const collider = new Collider();
  collider.size = v3(size[0], size[1], size[2]);
  collider.layer = init.layer ?? 0;
  node.physics = new NodePhysics({
    colliders: [collider],
    ...(init.motionType && { body: Object.assign(new RigidBody(), { motionType: init.motionType }) })
  });
  return node;
}

/** A scene with a floor whose top is at 0 */
export function stage() {
  const scene = new Scene();
  slab(scene, [0, 0, 0], [40, 1, 40]);
  return scene;
}

/** A wall whose face looks at -z and is at z = 0.5 */
export function wall(scene: Scene, height: number, depth = 2, init: Parameters<typeof slab>[3] = {}) {
  return slab(scene, [0, height, 0.5 + depth / 2], [6, height, depth], init);
}

/** Walks, runs and jumps as the script of a game would, and has the moves of the package */
export class Player {
  readonly node: SceneNode;
  readonly controller: CharacterController;
  readonly moves: CharacterMoves;
  readonly velocity = new Vector3();
  /** Names of the moves that started */
  readonly started: string[] = [];
  direction = new Vector3();
  speed = 4;
  side = 0;
  up = 0;
  jump = false;
  drop = false;
  constructor(scene: Scene, at: number[], options: Partial<CharacterMovesOptions> = {}) {
    this.node = new SceneNode(scene);
    this.node.position.setXYZ(at[0], at[1], at[2]);
    this.controller = new CharacterController();
    this.node.physics = new NodePhysics({ character: this.controller });
    this.moves = new CharacterMoves(this.node, {
      moves: [new ObstacleMove(), new LadderMove(), new HangMove()],
      ...options
    });
    this.moves.on('start', (move) => void this.started.push(move.name));
    scene.physicsWorld!.on('fixedupdate', (dt) => this.fixedUpdate(dt));
  }
  get at() {
    return this.controller.getPosition();
  }
  get active() {
    return this.moves.active?.name ?? null;
  }
  fixedUpdate(dt: number) {
    const { controller, velocity, direction, side, up } = this;
    const { jump, drop } = this;
    this.jump = this.drop = false;
    if (this.moves.update(dt, { direction, side, up, jump, drop }, velocity)) {
      return;
    }
    if (controller.isGrounded) {
      velocity.setXYZ(direction.x * this.speed, jump ? 4.5 : -0.5, direction.z * this.speed);
    }
    velocity.y -= 9.81 * dt;
    controller.move(Vector3.scale(velocity, dt));
  }
}

/** Lets time pass until a condition holds; returns how long that took, or null if it never did */
export function run(scene: Scene, seconds: number, until?: () => boolean, fps = 60) {
  for (let i = 1; i <= Math.round(seconds * fps); i++) {
    scene.physicsWorld!.update(1 / fps);
    if (until?.()) {
      return i / fps;
    }
  }
  return null;
}

export function xyz(v: Vector3 | null | undefined) {
  return v ? [v.x, v.y, v.z].map((c) => +c.toFixed(2) + 0) : null;
}

/** Whether a place is the expected one, to within some centimetres */
export function expectNear(actual: Vector3, expected: number[], tolerance = 0.03) {
  const off = Vector3.distance(actual, v3(expected[0], expected[1], expected[2]));
  if (!(off < tolerance)) {
    expect(xyz(actual)).toEqual(expected);
  }
}
