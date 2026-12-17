import { Quaternion, Vector3, Vector4 } from '@zephyr3d/base';
import {
  BoxShape,
  DirectionalLight,
  Mesh,
  PointLight,
  RectLight,
  SSSMaterial,
  SphereShape
} from '@zephyr3d/scene';
import type { PerspectiveCamera, Scene } from '@zephyr3d/scene';
import type { VisualScene } from '../types';
import { bareScene, placeCamera } from './common';

/**
 * Scenes for the light-space thickness pass, whose correct answer is arithmetic.
 *
 * Everything else in this harness is pinned by a baseline, which can only say
 * "unchanged" - the wrong instrument for a pass whose errors are all scale
 * errors: a ten-fold unit mistake survived two rounds of review, and a baseline
 * recorded at any point in that history would have been perfectly green.
 *
 * So these scenes are built to be *computed* rather than compared. The geometry
 * is flat slabs of known thickness lit along their normal, which removes every
 * confound the pass has:
 *
 *  - the blocker is the slab's own back face, so nothing else can be measured;
 *  - the surface is flat, so the depth-reconstructed normal is exact and the
 *    Poisson taps all land on the same plane;
 *  - the slab is large compared to a shadow texel, so light-space lateral
 *    resolution never enters into it.
 *
 * What reaches the screen is `camera.SSSDebugOutput = 'thickness'`, which
 * renders `1 - encoded` (bright = thick) and calls out "no light wrote this
 * channel" as pure blue so it cannot be mistaken for zero thickness. The
 * expected values follow from the arithmetic above; the baselines pin them.
 */

/** Slab edge length. Large next to a shadow texel, so nothing is resolution-bound. */
const SLAB_EXTENT = 0.07;
/** Centre-to-centre spacing along X. */
const SLAB_PITCH = 0.095;

/** Slab thicknesses, in metres. */
const LADDER_THICKNESSES = [0.002, 0.005, 0.01, 0.02, 0.035, 0.05];

/** Slab tilts for the slant scene, in radians. */
const SLANT_ANGLES = [0, (20 * Math.PI) / 180, (35 * Math.PI) / 180, (50 * Math.PI) / 180];

/** Slab thickness for the slant scene, in metres. */
const SLANT_THICKNESS = 0.01;

/**
 * Light behind the slabs. Directional for the original scenes; point and rect
 * for the cube-map branch of the pass.
 */
type BackLightKind = 'directional' | 'point' | 'rect';

/**
 * How far behind the slabs' front plane the back light sits, in metres at 1x.
 *
 * For a point or rect light this is also what sets each slab's off-axis angle.
 */
const BACK_LIGHT_DISTANCE = 2;

/** Directional light behind the slabs, shining towards the camera. */
function backLight(scene: Scene, shadowMapSize: number, scale = 1, kind: BackLightKind = 'directional') {
  const light =
    kind === 'point'
      ? new PointLight(scene)
      : kind === 'rect'
        ? new RectLight(scene)
        : new DirectionalLight(scene);
  light.lookAt(new Vector3(0, 0, -BACK_LIGHT_DISTANCE * scale), Vector3.zero(), Vector3.axisPY());
  light.color = new Vector4(1, 1, 1, 1);
  light.castShadow = true;
  light.transmission = true;
  light.shadow.mode = 'pcf';
  light.shadow.numShadowCascades = 1;
  light.shadow.shadowMapSize = shadowMapSize;
  light.shadow.shadowDistance = 2 * scale;
  if (kind !== 'directional') {
    // The cube's far plane is the smaller of the range and the shadow distance,
    // so both have to reach past the slabs from the light's position.
    const local = light as PointLight | RectLight;
    local.range = 3 * scale;
    light.shadow.shadowDistance = 3 * scale;
  }
  return light;
}

/** Skin material for the slabs. */
function slabMaterial(worldUnitScale: number) {
  const material = new SSSMaterial();
  material.albedoColor = new Vector4(0.85, 0.66, 0.58, 1);
  material.subsurfaceProfile.preset = 'skin';
  material.subsurfaceProfile.worldUnitScale = worldUnitScale;
  return material;
}

/** Front faces coplanar at z = 0, extending backwards by their own thickness. */
function slab(scene: Scene, x: number, thickness: number, tilt: number, scale = 1) {
  const mesh = new Mesh(
    scene,
    new BoxShape({
      sizeX: (SLAB_EXTENT * scale) / Math.cos(tilt),
      sizeY: SLAB_EXTENT * scale,
      sizeZ: thickness * scale,
      anchorZ: 1
    }),
    slabMaterial(scale)
  );
  mesh.position.setXYZ(x, 0, 0);
  if (tilt !== 0) {
    mesh.rotation.set(Quaternion.fromAxisAngle(Vector3.axisPY(), tilt));
  }
  return mesh;
}

/** Selects the thickness debug channel, and takes the tonemapper out of the way. */
function thicknessDebug(camera: PerspectiveCamera) {
  camera.SSSDebugOutput = 'thickness';
  camera.toneMap = false;
}

/** The scale and the encoding: six slabs from 0.5 mm to 5 mm, lit along their normal. */
export const transmissionThicknessLadder: VisualScene = {
  name: 'transmission-thickness-ladder',
  description:
    'Six back-lit slabs from 0.5 mm to 5 mm thick, rendered as the light-space thickness debug channel. Pins the world-to-optical-depth scale and the saturation knee.',
  supports: (backend) => backend === 'webgpu',
  setup({ scene, camera }) {
    buildLadder(scene, camera, 1);
  }
};

/** The same ladder, four times the size, with `worldUnitScale` set to match. */
export const transmissionThicknessScale: VisualScene = {
  name: 'transmission-thickness-scale',
  description:
    'The thickness ladder at 4x geometry with worldUnitScale 4. Must read identically to the 1x ladder; pins that the pass measures in profile space rather than world units.',
  supports: (backend) => backend === 'webgpu',
  setup({ scene, camera }) {
    buildLadder(scene, camera, 4);
  }
};

/** The ladder back-lit by a point light, whose shadow map is a cube. */
export const transmissionThicknessLadderPoint: VisualScene = {
  name: 'transmission-thickness-ladder-point',
  description:
    'The thickness ladder back-lit by a point light. Pins the cube-map branch of the thickness pass against the same arithmetic.',
  supports: (backend) => backend === 'webgpu',
  setup({ scene, camera }) {
    buildLadder(scene, camera, 1, 'point');
  }
};

/** The ladder back-lit by a rect light. */
export const transmissionThicknessLadderRect: VisualScene = {
  name: 'transmission-thickness-ladder-rect',
  description:
    'The thickness ladder back-lit by a rect light. Must read as the point-light ladder; pins that rect lights measure thickness through the cube.',
  supports: (backend) => backend === 'webgpu',
  setup({ scene, camera }) {
    buildLadder(scene, camera, 1, 'rect');
  }
};

/** Builds the ladder at a given asset scale, with the profile told about it. */
function buildLadder(
  scene: Scene,
  camera: PerspectiveCamera,
  scale: number,
  kind: BackLightKind = 'directional'
) {
  bareScene(scene);
  // Perpendicular to the light, so no depth slope and no resolution dependence.
  backLight(scene, 1024, scale, kind);
  const pitch = SLAB_PITCH * scale;
  const first = -0.5 * (LADDER_THICKNESSES.length - 1) * pitch;
  LADDER_THICKNESSES.forEach((thickness, i) => {
    slab(scene, first + i * pitch, thickness, 0, scale);
  });
  placeCamera(camera, new Vector3(0, 0, 0.6 * scale));
  thicknessDebug(camera);
}

/** The measured quantity: five 1 mm slabs tilted away from the light. */
export const transmissionThicknessSlant: VisualScene = {
  name: 'transmission-thickness-slant',
  description:
    'Five 1 mm back-lit slabs tilted 0-70 degrees off the light, as the thickness debug channel. Pins that the pass measures the path along the light ray rather than the perpendicular thickness.',
  supports: (backend) => backend === 'webgpu',
  setup({ scene, camera }) {
    bareScene(scene);
    // Tilted blockers are resolution-bound by construction; see backLight.
    backLight(scene, 4096);
    const pitch = 0.16;
    const first = -0.5 * (SLANT_ANGLES.length - 1) * pitch;
    SLANT_ANGLES.forEach((tilt, i) => {
      slab(scene, first + i * pitch, SLANT_THICKNESS, tilt);
    });
    placeCamera(camera, new Vector3(0, 0, 0.8));
    thicknessDebug(camera);
  }
};

/** Sphere radius for the curved scenes, in metres. */
const SPHERE_RADIUS = 0.025;

/** Light-space thickness over a sphere, where the answer is still arithmetic. */
function buildSphere(scene: Scene, camera: PerspectiveCamera, shadowMapSize: number, shadowDistance: number) {
  bareScene(scene);
  const light = new DirectionalLight(scene);
  light.lookAt(new Vector3(-2, 0, 0), Vector3.zero(), Vector3.axisPY());
  light.color = new Vector4(1, 1, 1, 1);
  light.castShadow = true;
  light.transmission = true;
  light.shadow.mode = 'pcf';
  light.shadow.numShadowCascades = 1;
  light.shadow.shadowMapSize = shadowMapSize;
  light.shadow.shadowDistance = shadowDistance;
  const mesh = new Mesh(
    scene,
    new SphereShape({ radius: SPHERE_RADIUS, verticalDetail: 128, horizonalDetail: 128 }),
    slabMaterial(1)
  );
  mesh.position.setXYZ(0, 0, 0);
  placeCamera(camera, new Vector3(0, 0, 0.16));
  thicknessDebug(camera);
}

/** The curved case at a coarse shadow map: the artifact at its most visible. */
export const transmissionThicknessSphere: VisualScene = {
  name: 'transmission-thickness-sphere',
  description:
    'A 25 mm back-lit sphere as the light-space thickness debug channel, lit across the view so the terminator runs down the middle. The chord through a sphere is analytic, so the residual is separable from the signal.',
  supports: (backend) => backend === 'webgpu',
  setup({ scene, camera }) {
    buildSphere(scene, camera, 1024, 2);
  }
};

/** The same sphere with four times the light-space resolution. */
export const transmissionThicknessSphereFine: VisualScene = {
  name: 'transmission-thickness-sphere-fine',
  description:
    'The thickness sphere at 4096 rather than 1024. Pairs with transmission-thickness-sphere to separate a resolution-bound error from an algorithmic one: only the former shrinks with the texel.',
  supports: (backend) => backend === 'webgpu',
  setup({ scene, camera }) {
    buildSphere(scene, camera, 4096, 2);
  }
};

/**
 * What the thickness pass is for, seen through the shaded result rather than a
 * debug channel: a rect light behind a thin and a thick skin plate.
 */
export const transmissionRectBacklit: VisualScene = {
  name: 'transmission-rect-backlit',
  description:
    'A rect light behind a 3 mm and a 30 mm skin plate, shaded normally. Pins rect-light transmission end to end.',
  setup({ scene, camera }) {
    bareScene(scene);
    scene.env.light.type = 'constant';
    scene.env.light.ambientColor = new Vector4(0.03, 0.03, 0.035, 1);
    const light = new RectLight(scene);
    light.lookAt(new Vector3(0, 0, -0.6), Vector3.zero(), Vector3.axisPY());
    light.width = 0.4;
    light.height = 0.3;
    light.range = 3;
    light.intensity = 8;
    light.castShadow = true;
    light.transmission = true;
    light.shadow.mode = 'pcf';
    light.shadow.shadowMapSize = 1024;
    light.shadow.shadowDistance = 3;
    [0.003, 0.03].forEach((thickness, i) => {
      const plate = new Mesh(
        scene,
        new BoxShape({ sizeX: 0.12, sizeY: 0.16, sizeZ: thickness, anchorZ: 1 }),
        slabMaterial(1)
      );
      plate.position.setXYZ((i - 0.5) * 0.16, 0, 0);
    });
    placeCamera(camera, new Vector3(0, 0, 0.45));
    camera.SSS = true;
    camera.screenSpaceShadowMask = true;
  }
};
