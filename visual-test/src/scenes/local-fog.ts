import { Quaternion, Vector3, Vector4 } from '@zephyr3d/base';
import {
  BoxShape,
  LambertMaterial,
  LocalFogVolume,
  Mesh,
  PlaneShape,
  SphereShape,
  UnlitMaterial
} from '@zephyr3d/scene';
import type { Scene } from '@zephyr3d/scene';
import type { SceneContext, VisualScene } from '../types';
import { bareScene, keyLight, placeCamera } from './common';

type FogPath = 'analytic' | 'volumetric' | 'both';

function block(scene: Scene, position: Vector3, size: Vector3, color: Vector4) {
  const material = new LambertMaterial();
  material.albedoColor = color;
  const mesh = new Mesh(scene, new BoxShape({ size: 1 }), material);
  mesh.position.set(position);
  mesh.scale.set(size);
  return mesh;
}

/**
 * Even height fog, thick enough that a few meters of it show. `volumetric` covers the whole stage
 * with the volumetric fog, `both` only its near part, the analytic height fog taking over inside it.
 */
function stageFog({ scene, camera }: SceneContext, path: FogPath, density = 0.09, falloff = 0.05) {
  const sky = scene.env.sky;
  sky.fogType = 'height_fog';
  sky.heightFogColor = new Vector3(0.62, 0.68, 0.78);
  sky.heightFogDensity = density;
  sky.heightFogFalloff = falloff;
  sky.heightFogMaxOpacity = 1;
  sky.heightFogAtmosphereContribution = 0;
  sky.volumetricFog = path !== 'analytic';
  sky.volumetricFogViewDistance = path === 'both' ? 13 : 60;
  scene.env.light.type = 'constant';
  scene.env.light.ambientColor = new Vector4(0.45, 0.5, 0.6, 1);
  camera.near = 0.1;
  camera.far = 200;
}

/** A room open at the front, 8 by 4 by 6 meters inside with walls 0.4 meters thick, and rows of posts. */
function room(scene: Scene) {
  const wall = new Vector4(0.75, 0.62, 0.5, 1);
  block(scene, new Vector3(-4.2, 2, 0), new Vector3(0.4, 4, 6), wall);
  block(scene, new Vector3(4.2, 2, 0), new Vector3(0.4, 4, 6), wall);
  block(scene, new Vector3(0, 4.2, 0), new Vector3(8.8, 0.4, 6), wall);
  // The back wall, with a window
  block(scene, new Vector3(-2.7, 2, -3.2), new Vector3(3.4, 4, 0.4), wall);
  block(scene, new Vector3(2.7, 2, -3.2), new Vector3(3.4, 4, 0.4), wall);
  block(scene, new Vector3(0, 0.6, -3.2), new Vector3(2, 1.2, 0.4), wall);
  block(scene, new Vector3(0, 3.5, -3.2), new Vector3(2, 1, 0.4), wall);
  const ground = new LambertMaterial();
  ground.albedoColor = new Vector4(0.35, 0.42, 0.3, 1);
  new Mesh(scene, new PlaneShape({ size: 160 }), ground);
  for (let i = 0; i < 5; i++) {
    const z = 4 - i * 8;
    block(scene, new Vector3(-7, 1.5, z), new Vector3(0.5, 3, 0.5), new Vector4(0.85, 0.3, 0.25, 1));
    block(scene, new Vector3(7, 1.5, z), new Vector3(0.5, 3, 0.5), new Vector4(0.25, 0.45, 0.85, 1));
  }
  const ball = new LambertMaterial();
  ball.albedoColor = new Vector4(0.9, 0.8, 0.2, 1);
  new Mesh(scene, new SphereShape({ radius: 0.8 }), ball).position.setXYZ(-2, 0.8, -1);
  // A pane inside the room, for the fog the transparent materials work out themselves
  const pane = new UnlitMaterial();
  pane.albedoColor = new Vector4(0.1, 0.6, 0.4, 0.5);
  pane.blendMode = 'blend';
  pane.cullMode = 'none';
  const glass = new Mesh(scene, new BoxShape({ size: 1 }), pane);
  glass.position.setXYZ(2, 1.2, -1);
  glass.scale.setXYZ(2, 2.4, 0.05);
}

/** Clears a box of `size` meters around `center`. */
function clearBox(scene: Scene, center: Vector3, size: Vector3, amount = 1, fade = 0.4) {
  const volume = new LocalFogVolume(scene);
  volume.mode = 'clear';
  volume.position.set(center);
  volume.scale.setXYZ(size.x / 10, size.y / 10, size.z / 10);
  volume.clearAmount = amount;
  volume.clearFade = fade;
  return volume;
}

/** Clears the room up to the middle of its walls. */
function clearRoom(scene: Scene) {
  return clearBox(scene, new Vector3(0, 2, 0), new Vector3(8.4, 4.4, 6.4));
}

function mist(scene: Scene, position: Vector3, radius: number, density = 0.6) {
  const volume = new LocalFogVolume(scene);
  volume.position.set(position);
  volume.scale.setXYZ(radius / 5, radius / 5, radius / 5);
  volume.radialFogExtinction = density;
  volume.heightFogExtinction = density;
  volume.heightFogFalloff = 100;
  return volume;
}

function stage(ctx: SceneContext, path: FogPath) {
  bareScene(ctx.scene);
  keyLight(ctx.scene);
  room(ctx.scene);
  stageFog(ctx, path);
}

const OUTSIDE = new Vector3(5, 3.2, 14);

function clearRoomScene(name: string, path: FogPath, description: string): VisualScene {
  return {
    name,
    description,
    frames: path === 'analytic' ? 1 : 8,
    setup(ctx) {
      stage(ctx, path);
      clearRoom(ctx.scene);
      placeCamera(ctx.camera, OUTSIDE, new Vector3(0, 1.6, 0));
    }
  };
}

/** Fog clearing seen from outside a room, with only the analytic height fog. */
export const localFogClearAnalytic = clearRoomScene(
  'local-fog-clear-analytic',
  'analytic',
  'A local fog volume clearing a room of the analytic height fog, on opaque and transparent surfaces'
);

/** The same with the volumetric fog ending inside the room. */
export const localFogClearVolumetric = clearRoomScene(
  'local-fog-clear-volumetric',
  'both',
  'A room cleared of fog across the end of the volumetric fog, where the analytic height fog takes over'
);

/** From inside the cleared room, the fog outside showing through its window. */
export const localFogClearInside: VisualScene = {
  name: 'local-fog-clear-inside',
  description: 'The view from inside a room cleared of volumetric fog, out of its window into the fog',
  frames: 8,
  setup(ctx) {
    stage(ctx, 'volumetric');
    clearRoom(ctx.scene);
    placeCamera(ctx.camera, new Vector3(1.5, 1.8, 2.6), new Vector3(-0.6, 1.7, -3));
  }
};

/** A thinned sphere, a turned box, and mist that is cleared or kept by its priority. */
export const localFogClearPartial: VisualScene = {
  name: 'local-fog-clear-partial',
  description:
    'Fog thinned in a sphere and in a turned box, with a local fog volume cut by the box and one kept by its priority',
  setup(ctx) {
    const { scene, camera } = ctx;
    bareScene(scene);
    keyLight(scene);
    const ground = new LambertMaterial();
    ground.albedoColor = new Vector4(0.35, 0.42, 0.3, 1);
    new Mesh(scene, new PlaneShape({ size: 160 }), ground);
    for (let i = 0; i < 9; i++) {
      block(
        scene,
        new Vector3(-12 + i * 3, 2, -8),
        new Vector3(0.8, 4, 0.8),
        i & 1 ? new Vector4(0.85, 0.3, 0.25, 1) : new Vector4(0.2, 0.2, 0.25, 1)
      );
    }
    stageFog(ctx, 'analytic');
    const sphere = new LocalFogVolume(scene);
    sphere.mode = 'clear';
    sphere.clearShape = 'sphere';
    sphere.clearAmount = 0.7;
    sphere.clearFade = 1;
    sphere.position.setXYZ(-7, 2, -5);
    const box = clearBox(scene, new Vector3(6, 2, -3), new Vector3(9, 8, 5));
    box.rotation = Quaternion.fromEulerAngle(0, 0.6, 0);
    mist(scene, new Vector3(2.5, 1.5, -3), 4);
    mist(scene, new Vector3(7.5, 1.5, -3), 2, 1.5).fogSortPriority = 1;
    placeCamera(camera, new Vector3(0, 4, 13), new Vector3(0, 1.5, -4));
  }
};

type Variant = (ctx: SceneContext) => void;

function check(name: string, path: FogPath, variants: Record<string, Variant>): VisualScene[] {
  return Object.keys(variants).map((key) => ({
    name: `check-local-fog-${name}-${path}-${key}`,
    description: `Local fog clearing: ${name}, ${path}, ${key}`,
    frames: path === 'analytic' ? 1 : 6,
    setup(ctx) {
      stage(ctx, path);
      placeCamera(ctx.camera, OUTSIDE, new Vector3(0, 1.6, 0));
      variants[key](ctx);
    }
  }));
}

const ALL = new Vector3(1000, 1000, 1000);

/** Hides the sky: it lies behind any box, so there is fog in front of it whatever a box clears. */
function backdrop(scene: Scene) {
  block(scene, new Vector3(0, 0, -60), new Vector3(400, 400, 1), new Vector4(0.5, 0.5, 0.5, 1));
}

/** Closes the room and looks along its roof and walls from inside. */
function closedRoom({ scene, camera }: SceneContext) {
  const wall = new Vector4(0.2, 0.2, 0.2, 1);
  block(scene, new Vector3(0, 2, 3.2), new Vector3(8.8, 4, 0.4), wall);
  block(scene, new Vector3(0, 2.1, -3.2), new Vector3(2.2, 2, 0.3), wall);
  // Over the seams along the roof, which let single pixels of the outside through
  block(scene, new Vector3(0, 4, -3), new Vector3(8.2, 0.2, 0.2), wall);
  block(scene, new Vector3(-4, 4, 0), new Vector3(0.2, 0.2, 6.2), wall);
  placeCamera(camera, new Vector3(3.4, 3.4, 2.6), new Vector3(-3.4, 3, -2.8));
}

/**
 * Pairs of scenes `...-a` and `...-b` that must come out alike, each fog path against itself: what
 * the clearing volumes should amount to, said without them. Not baselines: tests/visual.spec.ts
 * compares each pair.
 */
export const LOCAL_FOG_CHECKS: VisualScene[] = [
  ...(['analytic', 'volumetric', 'both'] as const).flatMap((path) => [
    // Everything cleared is no fog
    ...check('all', path, {
      a: ({ scene }) => {
        backdrop(scene);
        clearBox(scene, Vector3.zero(), ALL);
      },
      b: (ctx) => {
        backdrop(ctx.scene);
        stageFog(ctx, path, 0);
      }
    }),
    // Half of it everywhere is half the density
    ...check('half', path, {
      a: ({ scene }) => clearBox(scene, Vector3.zero(), ALL, 0.5),
      b: (ctx) => stageFog(ctx, path, 0.045)
    }),
    // A box turned by a quarter with its sides swapped is the same box
    ...check('turned', path, {
      a: ({ scene }) => {
        const box = clearBox(scene, new Vector3(0, 2, 0), new Vector3(6.4, 4.4, 8.4));
        box.rotation = Quaternion.fromEulerAngle(0, Math.PI / 2, 0);
      },
      b: ({ scene }) => clearRoom(scene)
    }),
    // None of the thick fog right behind its walls comes into a cleared room
    ...check('walls', path, {
      a: (ctx) => {
        closedRoom(ctx);
        stageFog(ctx, path, 0.5);
        clearBox(ctx.scene, new Vector3(0, 2, 0), new Vector3(8.4, 4.4, 6.4), 1, 0.2);
      },
      b: (ctx) => {
        closedRoom(ctx);
        stageFog(ctx, path, 0);
      }
    }),
    // Two boxes side by side are one
    ...check('split', path, {
      a: ({ scene }) => {
        clearBox(scene, new Vector3(0, 2, 1.6), new Vector3(8.4, 4.4, 3.2), 1, 0);
        clearBox(scene, new Vector3(0, 2, -1.6), new Vector3(8.4, 4.4, 3.2), 1, 0);
      },
      b: ({ scene }) => clearBox(scene, new Vector3(0, 2, 0), new Vector3(8.4, 4.4, 6.4), 1, 0)
    }),
    // A local fog volume inside a cleared one is gone, and so is the height fog
    ...check('mist', path, {
      a: ({ scene }) => {
        backdrop(scene);
        mist(scene, new Vector3(0, 2, 0), 5);
        clearBox(scene, Vector3.zero(), ALL);
      },
      b: (ctx) => {
        backdrop(ctx.scene);
        stageFog(ctx, path, 0);
      }
    }),
    // Unless its priority is higher
    ...check('priority', path, {
      a: ({ scene }) => {
        backdrop(scene);
        mist(scene, new Vector3(0, 2, 0), 5).fogSortPriority = 1;
        clearBox(scene, Vector3.zero(), ALL);
      },
      b: (ctx) => {
        backdrop(ctx.scene);
        stageFog(ctx, path, 0);
        mist(ctx.scene, new Vector3(0, 2, 0), 5);
      }
    })
  ]),
  // A sphere around the eye cuts each ray at the same distance, like the start distance of the fog
  ...check('start', 'analytic', {
    a: ({ scene }) => {
      const sphere = clearBox(scene, OUTSIDE, new Vector3(20, 20, 20), 1, 0);
      sphere.clearShape = 'sphere';
    },
    b: ({ scene }) => {
      scene.env.sky.heightFogStartDistance = 10;
    }
  })
];
