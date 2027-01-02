import { Vector3 } from '@zephyr3d/base';
import type { ShadowMode } from '@zephyr3d/scene';
import { BoxShape, LambertMaterial, Mesh, PointLight, SphereShape } from '@zephyr3d/scene';
import type { SceneContext, VisualScene } from '../types';
import { bareScene, placeCamera, shadowKeyLight, shadowStage } from './common';

const EYE = new Vector3(0.5, 5.2, 9);
const TARGET = new Vector3(0.3, 1, 0);
const FAR = 40;

/**
 * One scene per shadow filter, over an identical stage.
 *
 * Filters are the most cross-backend-fragile part of the renderer - VSM and ESM
 * depend on float texture filtering, PCSS on a fairly long dynamic loop - so
 * each gets its own baseline rather than being folded into one "shadows" scene
 * where one filter's regression could hide behind another's noise.
 *
 * The shared lighting and shadow configuration lives in `shadowKeyLight`; see
 * the comment there for why it is what it is. The short version: the first
 * version of these scenes buried every filter under ground acne and left ESM
 * looking broken, so the only thing the baselines really pinned was the acne
 * pattern.
 *
 * `camera.far` is pinned at 40 rather than left at the harness default of 100.
 * A directional shadow map is fitted to the camera frustum before being clamped
 * to the scene bounds, so an oversized far plane is not free.
 */
function shadowScene(mode: ShadowMode, note: string): VisualScene {
  return {
    name: `shadow-${mode}`,
    description: note,
    setup({ scene, camera }) {
      bareScene(scene);
      shadowStage(scene);
      shadowKeyLight(scene, mode);
      placeCamera(camera, EYE, TARGET);
      camera.far = FAR;
    }
  };
}

export const shadowHard = shadowScene(
  'hard',
  'Unfiltered shadow map. The baseline every filter is a variation on, and the most sensitive to depth-bias regressions - the self-shadowing moire on the solids is what unfiltered shadow mapping genuinely does at grazing angles, not a scene defect.'
);
export const shadowPcf = shadowScene('pcf', 'PCF-filtered directional shadow.');
export const shadowPcss = shadowScene(
  'pcss',
  'PCSS contact-hardening shadow: tight at the contact points, softening with distance. The longest dynamic loop in the shadow path.'
);
export const shadowVsm = shadowScene(
  'vsm',
  'Variance shadow map. Depends on float texture filtering, which differs most between backends; its light leaking is expected, not a regression.'
);
export const shadowEsm = shadowScene(
  'esm',
  'Exponential shadow map. Sensitive to float precision in the exponent, and to shadow-map density - it degrades to a smeared mess long before the other filters do.'
);

/**
 * ESM on ground that casts a shadow as well.
 *
 * The ground of the other scenes is a plane, which is not in the map: what is
 * beside a shadow there has no caster at all, and the soft edge comes from the
 * coverage alone. Solid ground is a caster, and the edge is an average of
 * exponents that are far apart.
 */
function shadowEsmGroundScene(name: string, description: string, point: boolean): VisualScene {
  return {
    name,
    description,
    setup({ scene, camera }) {
      bareScene(scene);
      const box = (size: number[], position: number[]) => {
        const mesh = new Mesh(
          scene,
          new BoxShape({ sizeX: size[0], sizeY: size[1], sizeZ: size[2] }),
          new LambertMaterial()
        );
        mesh.position.setXYZ(position[0], position[1], position[2]);
      };
      box([9, 0.5, 9], [0, -0.25, 0]);
      box([1, 1.6, 1], [-2.4, 0.8, 0.4]);
      box([1, 1.6, 1], [1, 0.8, -2]);
      const ball = new Mesh(scene, new SphereShape({ radius: 0.9 }), new LambertMaterial());
      ball.position.setXYZ(1, 1, 1.6);
      if (point) {
        const light = new PointLight(scene);
        light.position.setXYZ(-4, 6, -4);
        light.range = 20;
        light.intensity = 100;
        light.castShadow = true;
        light.shadow.mode = 'esm';
      } else {
        shadowKeyLight(scene, 'esm');
      }
      placeCamera(camera, EYE, TARGET);
      camera.far = FAR;
    }
  };
}

export const shadowEsmGround = shadowEsmGroundScene(
  'shadow-esm-ground',
  'Exponential shadow map of a directional light on a slab that is in the map itself. The edges of the shadows fade evenly to black, without a step or the texels of the map showing on the inside.',
  false
);
export const shadowEsmGroundPoint = shadowEsmGroundScene(
  'shadow-esm-ground-point',
  'The same with a point light, whose map is a cube: the texels are interpolated across its faces.',
  true
);

/**
 * A point light in the corner of a room, with the same plate before the floor
 * and each of the two walls.
 *
 * Each shadow is in another face of the cube map, along which a blur has to
 * move in other directions. The soft edges are as wide on every side of each.
 */
function shadowCornerScene(mode: 'vsm' | 'esm'): VisualScene {
  return {
    name: `shadow-${mode}-corner`,
    description: `The ${mode.toUpperCase()} shadow of a point light on the floor and two walls. Pins that the cube map is blurred along both sides of each of its faces.`,
    setup({ scene, camera }) {
      bareScene(scene);
      const box = (size: number[], position: number[]) => {
        const mesh = new Mesh(
          scene,
          new BoxShape({ sizeX: size[0], sizeY: size[1], sizeZ: size[2] }),
          new LambertMaterial()
        );
        mesh.position.setXYZ(position[0], position[1], position[2]);
      };
      box([6, 0.2, 6], [0, -3.1, 0]);
      box([0.2, 6, 6], [-3.1, 0, 0]);
      box([6, 6, 0.2], [0, 0, -3.1]);
      box([0.7, 0.05, 0.7], [0, -1.2, 0]);
      box([0.05, 0.7, 0.7], [-1.2, 0, 0]);
      box([0.7, 0.7, 0.05], [0, 0, -1.2]);
      const light = new PointLight(scene);
      light.range = 12;
      light.intensity = 25;
      light.castShadow = true;
      light.shadow.mode = mode;
      // Few texels, so that the blur is wide
      light.shadow.shadowMapSize = 256;
      placeCamera(camera, new Vector3(4, 4, 4), new Vector3(-1, -1, -1));
      camera.far = FAR;
    }
  };
}

export const shadowVsmCorner = shadowCornerScene('vsm');
export const shadowEsmCorner = shadowCornerScene('esm');

/**
 * The depth-bias sentinel. This one is supposed to look bad.
 *
 * The scenes above deliberately avoid shadow acne so that what separates their
 * baselines is the filter. That costs something real, and it is worth being
 * explicit about what: **acne is the signal that depth bias is being tested at
 * all.** Bias changes show up as the acne pattern shifting, so a scene with no
 * acne cannot see them. Measured, not assumed - nudging the default `depthBias`
 * by 17% was caught by six scenes before they were retuned, and by none of them
 * afterwards.
 *
 * So this scene reconstructs the worst case on purpose: engine defaults (no
 * quality preset, so 1024 map / shadowDistance 2000 / depthBias 2.5 texels), a
 * grazing light ~47 deg off vertical, and a ground plane far larger than the
 * subject. Every one of those choices makes the shadow map sparser and the acne
 * heavier, and together they make the frame sensitive to exactly the constants
 * the other scenes override.
 *
 * `normalBias` is pinned to 0 so this stays a *depth* bias sentinel. Normal
 * offset bias exists precisely to remove this acne, so leaving it on would
 * clean up the frame and destroy the sensitivity the scene is here for. The
 * companion `shadow-normal-offset` scene covers that path instead.
 *
 * The heavy diagonal striping in this baseline is therefore the point, not a
 * defect - do not "fix" it. If it ever needs regenerating, check that it still
 * fails on a small default-bias change before accepting the new image.
 */
export const shadowDefaults: VisualScene = {
  name: 'shadow-defaults',
  description:
    'Depth-bias sentinel: engine defaults, grazing light, oversized ground, normal offset disabled. Deliberately acne-heavy, because acne shifting is what makes bias regressions visible. The other shadow scenes trade this sensitivity away for filter legibility.',
  setup({ scene, camera }) {
    bareScene(scene);
    shadowStage(scene, 16);
    const light = shadowKeyLight(scene, 'pcf', 1, false);
    light.shadow.normalBias = 0;
    // ~47 deg off vertical: shallow enough that the depth slope across the
    // ground is large, which is what produces the bias-sensitive striping.
    light.lookAt(new Vector3(4, 6, 5), Vector3.zero(), Vector3.axisPY());
    placeCamera(camera, EYE, TARGET);
    camera.far = 100;
  }
};

/**
 * The normal-offset counterpart to `shadow-defaults`.
 *
 * Identical setup - same grazing light, same oversized ground, same engine
 * defaults - except that `normalBias` is left at its default instead of being
 * zeroed. Side by side the two baselines are the before/after of normal offset
 * bias, and this one is what regresses if the offset is scaled wrongly, applied
 * with the shading normal instead of the geometric one, or dropped from a
 * material's `calculateShadow` call.
 *
 * Unlike its sibling, this baseline is supposed to look clean. Acne appearing
 * here is a real regression.
 */
export const shadowNormalOffset: VisualScene = {
  name: 'shadow-normal-offset',
  description:
    'Normal-offset sentinel: same grazing light and oversized ground as shadow-defaults, but with normal offset bias active. Pins the terminator staying free of self-shadow acne.',
  setup({ scene, camera }) {
    bareScene(scene);
    shadowStage(scene, 16);
    const light = shadowKeyLight(scene, 'pcf', 1, false);
    light.lookAt(new Vector3(4, 6, 5), Vector3.zero(), Vector3.axisPY());
    placeCamera(camera, EYE, TARGET);
    camera.far = 100;
  }
};

/**
 * Cascaded shadows need a stage deep enough for the cascade splits to land in
 * different places; on the compact stage the other scenes use, every cascade
 * would see the same geometry and a split regression would be invisible. So this
 * one keeps a long ground plane and looks down its length.
 */
function csmScene(name: string, description: string, cascadeTransition: number): VisualScene {
  return {
    name,
    description,
    setup(context) {
      setupCsm(context, cascadeTransition);
    }
  };
}

export const shadowCsm = csmScene(
  'shadow-csm',
  '4-cascade CSM down a receding stage, so cascade splits and their seams are pinned.',
  0
);

/** The same stage with each cascade reaching into the next and the two blending there */
export const shadowCsmTransition = csmScene(
  'shadow-csm-transition',
  '4-cascade CSM blending neighbouring cascades over a tenth of each cascade past its split.',
  0.1
);

function setupCsm({ scene, camera }: SceneContext, cascadeTransition: number) {
  bareScene(scene);
  shadowStage(scene, 20);
  const light = shadowKeyLight(scene, 'pcf', 4);
  light.shadow.cascadeTransition = cascadeTransition;
  // The preset's shadowDistance of 120 is meant for an open scene; here it is
  // twice the camera's far plane, so the cascades get fitted to a volume the
  // stage never fills and the far ground picks up moire. Matching it to the
  // stage puts the texels where the geometry actually is.
  light.shadow.shadowDistance = 28;
  // The preset's depth bias is in texels, so every cascade gets the same
  // proportion of its own texel size and no cascade needs more than the
  // single-cascade scenes do.
  // Looking down at the stage rather than along it. A near-horizontal view
  // over a large flat plane is the worst case for perspective aliasing - one
  // shadow texel smears across a huge screen area - and it banded the far
  // ground even with four cascades. Tilting down trades a little of the
  // receding depth for a readable image; the splits still land in different
  // places, which is what this scene is for.
  placeCamera(camera, new Vector3(0, 5.5, 10), new Vector3(0, 0.5, -5));
  camera.far = 40;
}
