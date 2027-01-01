import { Vector3, Vector4 } from '@zephyr3d/base';
import type { PerspectiveCamera, Scene } from '@zephyr3d/scene';
import { Mesh, OpenPBRMaterial, PlaneShape, RectLight, SphereShape } from '@zephyr3d/scene';
import type { VisualScene } from '../types';
import { bareScene, keyLight, placeCamera } from './common';

type OpenPBRParams = Partial<
  Pick<
    OpenPBRMaterial,
    | 'albedoColor'
    | 'baseWeight'
    | 'baseMetalness'
    | 'baseDiffuseRoughness'
    | 'specularWeight'
    | 'specularColor'
    | 'specularRoughness'
    | 'specularIor'
  >
>;

/** Linear reflectance of gold at normal incidence */
const GOLD = new Vector4(1, 0.71, 0.29, 1);
const WHITE = new Vector4(1, 1, 1, 1);

function openPBR(params: OpenPBRParams) {
  return Object.assign(new OpenPBRMaterial(), params);
}

/** Spheres in rows from the top, filling the frame, each with the parameters given for it */
function sphereGrid(scene: Scene, camera: PerspectiveCamera, rows: OpenPBRParams[][]) {
  const columns = Math.max(...rows.map((row) => row.length));
  rows.forEach((row, y) =>
    row.forEach((params, x) => {
      const sphere = new Mesh(scene, new SphereShape({ radius: 0.46 }), openPBR(params));
      sphere.position.setXYZ(x - (columns - 1) / 2, (rows.length - 1) / 2 - y, 0);
    })
  );
  placeCamera(camera, new Vector3(0, 0, Math.max(columns, rows.length) * 1.05 + 0.5));
}

/** An environment of the same brightness all around: the image is the albedo of the surfaces */
function uniformEnvironment(scene: Scene, brightness: number) {
  scene.env.light.type = 'constant';
  scene.env.light.ambientColor = new Vector4(brightness, brightness, brightness, 1);
}

/** Roughness of metal under one light, where rough metal is to stay about as bright as polished */
export const openPBRMetal: VisualScene = {
  name: 'openpbr-metal',
  description:
    'Roughness sweep of white metal and gold under one directional light. Pins the highlight of direct lights and the light scattered more than once between the microfacets.',
  setup({ scene, camera }) {
    bareScene(scene);
    keyLight(scene, false, 1.8);
    const roughness = [0.5, 0.65, 0.8, 1];
    sphereGrid(
      scene,
      camera,
      [WHITE, GOLD].map((albedoColor) =>
        roughness.map((specularRoughness) => ({ albedoColor, baseMetalness: 1, specularRoughness }))
      )
    );
  }
};

/** The edge colour of metals. In a uniform environment the rim shows the Fresnel term alone. */
export const openPBRMetalEdge: VisualScene = {
  name: 'openpbr-metal-edge',
  description:
    'Gold with a white, a green and a black edge at two roughnesses, in a uniform environment. Pins the F82 tint of the metal Fresnel term.',
  tolerance: { threshold: 0.006 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.8);
    const edges = [new Vector3(1, 1, 1), new Vector3(0.2, 0.9, 0.3), new Vector3(0, 0, 0)];
    sphereGrid(
      scene,
      camera,
      [0.1, 0.5].map((specularRoughness) =>
        edges.map((specularColor) => ({
          albedoColor: GOLD,
          baseMetalness: 1,
          specularColor,
          specularRoughness
        }))
      )
    );
  }
};

/** What a dielectric reflects, on a black body in a uniform environment that leaves nothing else */
export const openPBRDielectric: VisualScene = {
  name: 'openpbr-dielectric',
  description:
    'Black dielectrics in a uniform environment: index of refraction, specular weight down to zero, and specular tint. Pins how much a dielectric reflects at each angle.',
  tolerance: { threshold: 0.006 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.9);
    const albedoColor = new Vector4(0, 0, 0, 1);
    sphereGrid(scene, camera, [
      [1.2, 1.5, 2.4].map((specularIor) => ({ albedoColor, specularIor })),
      [0, 0.1, 0.5].map((specularWeight) => ({ albedoColor, specularIor: 2, specularWeight })),
      [0.1, 0.5, 1].map((specularRoughness) => ({
        albedoColor,
        specularIor: 2,
        specularColor: new Vector3(1, 0.5, 0.2),
        specularRoughness
      }))
    ]);
  }
};

/** Diffuse roughness, which flattens a sphere towards a disc, without any highlight on top */
export const openPBRDiffuse: VisualScene = {
  name: 'openpbr-diffuse',
  description:
    'Diffuse roughness sweep of matt white and matt red under one directional light. Pins the rough diffuse lobe and the color it gains by scattering more than once.',
  setup({ scene, camera }) {
    bareScene(scene);
    keyLight(scene);
    const colors = [new Vector4(0.9, 0.9, 0.9, 1), new Vector4(0.8, 0.2, 0.1, 1)];
    sphereGrid(
      scene,
      camera,
      colors.map((albedoColor) =>
        [0, 0.3, 0.6, 1].map((baseDiffuseRoughness) => ({
          albedoColor,
          baseDiffuseRoughness,
          specularWeight: 0
        }))
      )
    );
  }
};

/** The same surfaces in an environment with something to reflect */
export const openPBREnv: VisualScene = {
  name: 'openpbr-env',
  description:
    'Roughness sweep of gold, red plastic and rough clay lit by the procedural sky. Pins the reflected and the diffuse light of the environment.',
  setup({ scene, camera }) {
    bareScene(scene);
    scene.env.sky.skyType = 'scatter';
    scene.env.light.type = 'ibl';
    scene.env.light.strength = 3;
    const roughness = [0, 0.25, 0.5, 1];
    sphereGrid(scene, camera, [
      roughness.map((specularRoughness) => ({ albedoColor: GOLD, baseMetalness: 1, specularRoughness })),
      roughness.map((specularRoughness) => ({
        albedoColor: new Vector4(0.8, 0.1, 0.1, 1),
        specularRoughness
      })),
      roughness.map((baseDiffuseRoughness) => ({
        albedoColor: new Vector4(0.8, 0.45, 0.3, 1),
        specularRoughness: 0.8,
        baseDiffuseRoughness
      }))
    ]);
    // From the side of the sun: seen from the other one the spheres are dark
    placeCamera(camera, new Vector3(0, 0, -4.7));
  }
};

/** Surfaces under a rect light, whose lobes are integrated over the light */
export const openPBRRectLight: VisualScene = {
  name: 'openpbr-rect-light',
  description:
    'Metal, plastic and clay strips under a rect light, each at two roughnesses. Pins the area light integrals of the OpenPBR lobes.',
  setup({ scene, camera }) {
    bareScene(scene);
    const light = new RectLight(scene);
    light.lookAt(new Vector3(0, 0.9, -1.3), new Vector3(0, 0, 0.5), Vector3.axisPY());
    light.width = 6;
    light.height = 1.5;
    light.range = 20;
    light.intensity = 0.9;
    const strips: OpenPBRParams[] = [
      { albedoColor: WHITE, baseMetalness: 1, specularRoughness: 0.15 },
      { albedoColor: GOLD, baseMetalness: 1, specularRoughness: 0.6 },
      { albedoColor: new Vector4(0.1, 0.3, 0.8, 1), specularRoughness: 0.1 },
      { albedoColor: new Vector4(0.1, 0.3, 0.8, 1), specularRoughness: 0.5 },
      { albedoColor: new Vector4(0.8, 0.45, 0.3, 1), specularWeight: 0 },
      { albedoColor: new Vector4(0.8, 0.45, 0.3, 1), specularWeight: 0, baseDiffuseRoughness: 1 }
    ];
    strips.forEach((params, i) => {
      const strip = new Mesh(scene, new PlaneShape({ sizeX: 0.6, sizeY: 3 }), openPBR(params));
      strip.position.setXYZ((i - (strips.length - 1) / 2) * 0.65, 0, 0.4);
    });
    placeCamera(camera, new Vector3(0, 2.3, 3.8), new Vector3(0, -0.1, 0.5));
  }
};

/**
 * White surfaces in a white environment. They reflect all the light that arrives, whatever share of
 * it each lobe takes, so every sphere has to be a flat disc of the brightness of the environment.
 */
export const openPBRFurnace: VisualScene = {
  name: 'openpbr-furnace',
  description:
    'White furnace test: metal, plastic, high index plastic and clay at four roughnesses have to be indistinguishable flat discs. Pins that the lobes neither lose nor make light.',
  tolerance: { threshold: 0.004 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.8);
    const roughness = [0, 0.3, 0.6, 1];
    sphereGrid(
      scene,
      camera,
      [{ baseMetalness: 1 }, {}, { specularIor: 2.4 }, { baseDiffuseRoughness: 1 }].map((params) =>
        roughness.map((specularRoughness) => ({ albedoColor: WHITE, specularRoughness, ...params }))
      )
    );
  }
};
