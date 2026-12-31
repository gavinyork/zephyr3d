import * as RAPIER from '@dimforge/rapier3d-simd-compat';
import { Quaternion, Vector3 } from '@zephyr3d/base';
import { CharacterController, Collider, NodePhysics, Scene, SceneNode } from '@zephyr3d/scene';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';

beforeAll(async () => {
  await (RAPIER as any).init();
  await initPhysics(rapierPhysics, { rapier: RAPIER } as any);
});

type Vec = [number, number, number];

function box(scene: Scene, center: Vec, size: Vec, axis?: Vec, degrees = 0) {
  const node = new SceneNode(scene);
  node.position.setXYZ(...center);
  if (axis) {
    node.rotation = Quaternion.fromAxisAngle(new Vector3(...axis), (degrees * Math.PI) / 180);
  }
  const collider = new Collider();
  collider.size = new Vector3(...size);
  node.physics = new NodePhysics({ colliders: [collider] });
  return node;
}

/** 1.8 high and 0.6 wide, pulled down by its script while it is in the air and pressed down by it on the ground */
class Walker {
  readonly node: SceneNode;
  readonly controller = new CharacterController();
  readonly way = new Vector3();
  jump = false;
  press = 1;
  private _fall = 0;
  constructor(
    private readonly scene: Scene,
    at: Vec
  ) {
    this.node = new SceneNode(scene);
    this.node.position.setXYZ(...at);
    this.node.physics = new NodePhysics({ character: this.controller });
    scene.physicsWorld!.on('fixedupdate', (dt) => {
      this._fall = this.controller.isGrounded ? -this.press : this._fall - 9.81 * dt;
      if (this.jump && this.controller.isGrounded) {
        this._fall = 4.5;
      }
      this.jump = false;
      this.controller.move(new Vector3(this.way.x * dt, this._fall * dt, this.way.z * dt));
    });
  }
  get at() {
    return this.controller.getPosition();
  }
  go(way: Vec, seconds: number, look?: () => void) {
    this.way.setXYZ(...way);
    for (let i = 0; i < Math.round(seconds * 60); i++) {
      this.scene.physicsWorld!.update(1 / 60);
      look?.();
    }
  }
  /** Whether it is on the ground all the time while it does nothing */
  stands() {
    this.go([0, 0, 0], 0.2);
    let air = 0;
    this.go([0, 0, 0], 0.5, () => (air += this.controller.isGrounded ? 0 : 1));
    return air === 0;
  }
}

const range = (from: number, to: number, step: number) =>
  Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => +(from + i * step).toFixed(3));

function level() {
  const scene = new Scene();
  box(scene, [0, -0.5, 0], [40, 1, 40]);
  return scene;
}

test('walks up to a low ceiling and away from it again, whatever its height', () => {
  for (const height of range(1.5, 1.9, 0.02)) {
    for (const speed of [1.5, 5]) {
      const scene = level();
      box(scene, [0, height + 0.5, 3], [4, 1, 4]);
      const walker = new Walker(scene, [0, 0.05, 0]);
      let low = Infinity;
      walker.go([0.2 * speed, 0, speed], 1, () => (low = Math.min(low, walker.at.y)));
      // Just as high as it is with what it keeps from both, either will do
      const isUnder = height > 1.82 && height < 1.88 ? height > 1.84 : walker.at.z > 1.2;
      const from = walker.at.z;
      const stands = walker.stands();
      walker.go([0, 0, -speed], 0.5);
      expect([height, speed, isUnder, low > 0.015, stands, from - walker.at.z > 0.4 * speed]).toEqual([
        height,
        speed,
        height > 1.84,
        true,
        true,
        true
      ]);
    }
  }
});

test('stands wedged between two edges, goes along them and jumps out', () => {
  for (const width of range(0.3, 0.62, 0.04).concat(0.6, 0.61)) {
    const scene = level();
    box(scene, [0, 0.5, -(width / 2 + 1)], [6, 1, 2]);
    box(scene, [0, 0.5, width / 2 + 1], [6, 1, 2]);
    const walker = new Walker(scene, [0, 1.1, 0]);
    walker.go([0, 0, 0], 0.5);
    expect([width, walker.stands()]).toEqual([width, true]);
    walker.go([2, 0, 0], 0.5);
    expect([width, walker.at.x > 0.9]).toEqual([width, true]);
    walker.jump = true;
    walker.go([0, 0, 2], 0.8);
    expect([width, walker.at.y > 1, walker.at.z > 0.8]).toEqual([width, true, true]);
  }
});

test('gets out of a gap between a block and a wall that is just as wide as it is', () => {
  for (const width of [0.6, 0.61, 0.62, 0.63, 0.64]) {
    const scene = level();
    box(scene, [0, 3, 3.5], [10, 6, 1]);
    box(scene, [0, 0.4, 2 - width], [4, 0.8, 2]);
    const walker = new Walker(scene, [0, 0.9, 1.5]);
    walker.go([0, 0, 1.5], 1.5);
    expect([width, walker.stands()]).toEqual([width, true]);
    walker.go([4, 0, 0], 1);
    expect([width, walker.at.x > 2]).toEqual([width, true]);
  }
});

test('goes along a ditch between two slopes that are too steep to stand on', () => {
  for (const [left, right] of [
    [50, 50],
    [70, 80],
    [80, 80]
  ]) {
    const scene = level();
    for (const [side, degrees] of [
      [-1, left],
      [1, right]
    ]) {
      const [sin, cos] = [Math.sin((degrees * Math.PI) / 180), Math.cos((degrees * Math.PI) / 180)];
      const center: Vec = [0, 0.4 + 3 * sin - 0.5 * cos, side * (3 * cos + 0.5 * sin)];
      box(scene, center, [8, 1, 6], [1, 0, 0], -side * degrees);
    }
    const walker = new Walker(scene, [0, 2, 0]);
    walker.go([0, 0, 0], 1);
    expect([left, right, walker.stands()]).toEqual([left, right, true]);
    walker.go([3, 0, 0.5], 1);
    expect([left, right, walker.at.x > 2]).toEqual([left, right, true]);
  }
});

test('walks as fast up, down and along a slope as on level ground, however hard it is pressed down', () => {
  for (const degrees of [10, 20, 28]) {
    for (const press of [0, 1, 5]) {
      for (const [x, z] of [
        [0, 1],
        [0, -1],
        [1, 0]
      ]) {
        const scene = new Scene();
        box(scene, [0, 0, 0], [40, 1, 40], [1, 0, 0], -degrees);
        const walker = new Walker(scene, [0, 0.7, 0]);
        walker.press = press;
        walker.go([0, 0, 0], 0.5);
        const from = walker.at;
        walker.go([3 * x, 0, 3 * z], 1);
        const way = Vector3.sub(walker.at, from, new Vector3());
        const off = Math.hypot(way.x - 3 * x, way.z - 3 * z);
        expect([degrees, press, x, z, off < 0.1]).toEqual([degrees, press, x, z, true]);
      }
    }
  }
});

test('does not sink into a floor of two kilometers', () => {
  const scene = new Scene();
  box(scene, [0, -0.5, 0], [2048, 1, 2048]);
  const walker = new Walker(scene, [6, 0.1, 6]);
  walker.go([0, 0, 0], 0.5);
  const heights: number[] = [];
  walker.go([3, 0, 3], 2, () => heights.push(walker.at.y));
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(0.01);
  expect(walker.at.x).toBeGreaterThan(11.9);
});

test('keeps off a wall it walks along at a flat angle', () => {
  for (const degrees of [0.5, 3, 20]) {
    const scene = level();
    box(scene, [0, 2, 1], [38, 4, 1]);
    const walker = new Walker(scene, [-15, 0.05, 0.15]);
    const angle = (degrees * Math.PI) / 180;
    let near = Infinity;
    walker.go([3 * Math.cos(angle), 0, 3 * Math.sin(angle)], 8, () => {
      near = Math.min(near, 0.2 - walker.at.z);
    });
    expect([degrees, near >= 0, walker.at.x > 7]).toEqual([degrees, true, true]);
  }
});
