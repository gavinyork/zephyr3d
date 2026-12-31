import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { AABB, Quaternion, Vector3 } from '@zephyr3d/base';
import type { ColliderShape, NavMeshSettings } from '@zephyr3d/scene';
import {
  Collider,
  NavAgent,
  NavAreaVolume,
  NavLink,
  NavMeshVolume,
  NodePhysics,
  Scene,
  SceneNode
} from '@zephyr3d/scene';
import { buildNavMesh, buildNavMeshFromTriangles, initNavigation } from '@zephyr3d/navigation';

/** Loads the navigation library from the package it comes in */
export function loadNavigation() {
  const core = require.resolve('@recast-navigation/core', {
    paths: [resolve(__dirname, '../../../libs/navigation')]
  });
  const wasm = require.resolve('@recast-navigation/wasm/wasm', { paths: [dirname(core)] });
  const file = join(dirname(wasm), 'recast-navigation.wasm.wasm');
  return initNavigation({ wasmModule: new WebAssembly.Module(readFileSync(file)), updateWorkers: 0 });
}

/** A node with a box to stand on and to bump into, by its centre and full size */
export function box(scene: Scene, center: number[], size: number[], shape: ColliderShape = 'box') {
  const node = new SceneNode(scene);
  node.position.setXYZ(center[0], center[1], center[2]);
  const collider = new Collider();
  collider.shape = shape;
  collider.size = new Vector3(size[0], size[1], size[2]);
  node.physics = new NodePhysics({ colliders: [collider] });
  return node;
}

/** A scene with a floor of 20 by 20 whose top is at 0, and a volume around it */
export function stage() {
  const scene = new Scene();
  const floor = box(scene, [0, -0.5, 0], [20, 1, 20]);
  const volume = new NavMeshVolume(scene);
  volume.size = new Vector3(24, 8, 24);
  return { scene, floor, volume };
}

/** Builds the nav mesh of a volume and gives it to it */
export async function bake(volume: NavMeshVolume) {
  volume.navMesh = await buildNavMesh(volume, { workers: 0 });
  return volume.navMesh;
}

/** Builds a nav mesh from a height as a function of x and z, over a square around the origin */
export function bakeHeights(
  height: (x: number, z: number) => number,
  half: number,
  settings: NavMeshSettings
) {
  const cells = 40;
  const positions: number[] = [];
  const indices: number[] = [];
  for (let j = 0; j <= cells; j++) {
    for (let i = 0; i <= cells; i++) {
      const x = -half + (2 * half * i) / cells;
      const z = -half + (2 * half * j) / cells;
      positions.push(x, height(x, z), z);
    }
  }
  for (let j = 0; j < cells; j++) {
    for (let i = 0; i < cells; i++) {
      const a = j * (cells + 1) + i;
      const c = a + cells + 1;
      indices.push(a, c, a + 1, a + 1, c, c + 1);
    }
  }
  const bounds = new AABB(new Vector3(-half, -20, -half), new Vector3(half, 20, half));
  return buildNavMeshFromTriangles(new Float32Array(positions), new Uint32Array(indices), bounds, settings, {
    workers: 0
  });
}

export function turn(node: SceneNode, axis: Vector3, degrees: number) {
  node.rotation = Quaternion.fromAxisAngle(axis, (degrees * Math.PI) / 180);
}

export function xyz(v: Vector3 | null) {
  return v && [v.x, v.y, v.z].map((c) => +c.toFixed(3) + 0);
}

const TIGHT = new Vector3(0.04, 0.4, 0.04);

/** Whether characters can stand at a place, 0.4 up or down */
export function canStand(scene: Scene, x: number, y: number, z: number) {
  return !!scene.navigation!.findNearestPoint(new Vector3(x, y, z), { searchExtent: TIGHT });
}

/** Along a line through the scene, from where to where characters can stand, to 5 cm */
export function standing(
  scene: Scene,
  at: (t: number) => [number, number, number],
  from: number,
  to: number
) {
  const runs: number[][] = [];
  let inside = false;
  for (let i = 0; i <= Math.round((to - from) / 0.05); i++) {
    const t = +(from + i * 0.05).toFixed(2);
    if (canStand(scene, ...at(t))) {
      if (!inside) {
        runs.push([t, t]);
      }
      runs.at(-1)![1] = t;
      inside = true;
    } else {
      inside = false;
    }
  }
  return runs;
}

export function expectRuns(actual: number[][], expected: number[][], tolerance = 0.15) {
  expect(actual.map((run) => run.length)).toEqual(expected.map(() => 2));
  actual.flat().forEach((value, i) => expect(Math.abs(value - expected.flat()[i])).toBeLessThan(tolerance));
}

export const DT = 1 / 60;

export function walker(scene: Scene, at: number[], init: Partial<NavAgent> = {}) {
  const node = new SceneNode(scene);
  node.position.setXYZ(at[0], at[1], at[2]);
  node.navAgent = Object.assign(new NavAgent(), init);
  return { node, agent: node.navAgent! };
}

/** Lets time pass until a condition holds; returns how long that took */
export async function run(scene: Scene, seconds: number, until?: () => boolean, each?: () => void) {
  for (let t = 0; t < seconds; t += DT) {
    scene.navigation!.update(DT);
    await Promise.resolve();
    each?.();
    if (until?.()) {
      return t;
    }
  }
  return seconds;
}

/** Lets frames go by until the nav meshes that follow the scene are up to date */
export async function settle(scene: Scene) {
  let done = false;
  void scene.navigation!.whenBuilt().then(() => (done = true));
  // Not for long enough for anything to come to rest
  for (let i = 0; i < 400 && !done; i++) {
    scene.navigation!.update(1e-4);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect([done, scene.navigation!.isBuilding]).toEqual([true, false]);
}

/** Follows how a move ends */
export function watch(move: Promise<string>) {
  const seen = { result: '' };
  void move.then((result) => (seen.result = result));
  return seen;
}

export function flat(a: { x: number; z: number }, b: { x: number; z: number }) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

export function heading(node: SceneNode) {
  const front = node.worldMatrix.transformVectorAffine(new Vector3(0, 0, 1), new Vector3());
  return (Math.atan2(front.x, front.z) * 180) / Math.PI;
}

/** A box of other ground, by its centre and size */
export function ground(scene: Scene, center: number[], size: number[], init: Partial<NavAreaVolume> = {}) {
  const area = Object.assign(new NavAreaVolume(scene), init);
  area.position.setXYZ(center[0], center[1], center[2]);
  area.size = new Vector3(size[0], size[1], size[2]);
  return area;
}

/** A link between two places in the world */
export function link(scene: Scene, start: number[], end: number[], init: Partial<NavLink> = {}) {
  const node = Object.assign(new NavLink(scene), init);
  node.start = new Vector3(start[0], start[1], start[2]);
  node.end = new Vector3(end[0], end[1], end[2]);
  return node;
}

/** Two floors 9 wide with a gap of 2 between them around x = 0, the right one at some height */
export function gap(height = 0) {
  const scene = new Scene();
  box(scene, [-5.5, -0.5, 0], [9, 1, 20]);
  box(scene, [5.5, height - 0.5, 0], [9, 1, 20]);
  const volume = new NavMeshVolume(scene);
  volume.size = new Vector3(24, 12, 24);
  return { scene, volume };
}

export function v3(x: number, y: number, z: number) {
  return new Vector3(x, y, z);
}
