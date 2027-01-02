import { Vector3, Vector4 } from '@zephyr3d/base';
import type { PerspectiveCamera, Scene } from '@zephyr3d/scene';
import { Mesh, OpenPBRMaterial, PlaneShape, RectLight, SphereShape } from '@zephyr3d/scene';
import type { VisualScene } from '../types';
import { bareScene, keyLight, placeCamera, rippleNormalTexture, texture2D } from './common';

export type OpenPBRParams = Partial<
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
    | 'normalTexture'
    | 'emissiveColor'
    | 'coatWeight'
    | 'coatColor'
    | 'coatRoughness'
    | 'coatIor'
    | 'coatDarkening'
    | 'coatNormalTexture'
    | 'fuzzWeight'
    | 'fuzzColor'
    | 'fuzzRoughness'
    | 'specularRoughnessAnisotropy'
    | 'anisotropyDirection'
    | 'anisotropyTexture'
    | 'thinFilmWeight'
    | 'thinFilmThickness'
    | 'thinFilmIor'
    | 'transmissionWeight'
    | 'transmissionColor'
    | 'transmissionDepth'
    | 'transmissionScatter'
    | 'transmissionScatterAnisotropy'
    | 'transmissionDispersionScale'
    | 'transmissionDispersionAbbeNumber'
    | 'transmissionTexture'
    | 'transmissionColorTexture'
    | 'geometryThickness'
    | 'geometryThinWalled'
  >
>;

/** Linear reflectance of gold at normal incidence */
const GOLD = new Vector4(1, 0.71, 0.29, 1);
const WHITE = new Vector4(1, 1, 1, 1);
const WOOD = new Vector4(0.6, 0.35, 0.18, 1);
const BLACK = new Vector4(0, 0, 0, 1);
/** Steel, which reflects less towards its edges than most metals */
const STEEL: OpenPBRParams = {
  albedoColor: new Vector4(0.53, 0.51, 0.47, 1),
  specularColor: new Vector3(0.8, 0.8, 0.82),
  baseMetalness: 1
};

export function openPBR(params: OpenPBRParams) {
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

/** Strips side by side on the floor, leading up to a rect light */
function rectLightStrips(scene: Scene, camera: PerspectiveCamera, strips: OpenPBRParams[], intensity = 0.9) {
  const light = new RectLight(scene);
  light.lookAt(new Vector3(0, 0.9, -1.3), new Vector3(0, 0, 0.5), Vector3.axisPY());
  light.width = 6;
  light.height = 1.5;
  light.range = 20;
  light.intensity = intensity;
  strips.forEach((params, i) => {
    const strip = new Mesh(scene, new PlaneShape({ sizeX: 0.6, sizeY: 3 }), openPBR(params));
    strip.position.setXYZ((i - (strips.length - 1) / 2) * 0.65, 0, 0.4);
  });
  placeCamera(camera, new Vector3(0, 2.3, 3.8), new Vector3(0, -0.1, 0.5));
}

/** An environment of the same brightness all around: the image is the albedo of the surfaces */
export function uniformEnvironment(scene: Scene, brightness: number) {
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
    const strips: OpenPBRParams[] = [
      { albedoColor: WHITE, baseMetalness: 1, specularRoughness: 0.15 },
      { albedoColor: GOLD, baseMetalness: 1, specularRoughness: 0.6 },
      { albedoColor: new Vector4(0.1, 0.3, 0.8, 1), specularRoughness: 0.1 },
      { albedoColor: new Vector4(0.1, 0.3, 0.8, 1), specularRoughness: 0.5 },
      { albedoColor: new Vector4(0.8, 0.45, 0.3, 1), specularWeight: 0 },
      { albedoColor: new Vector4(0.8, 0.45, 0.3, 1), specularWeight: 0, baseDiffuseRoughness: 1 }
    ];
    rectLightStrips(scene, camera, strips);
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

/** A clear coat in a uniform environment, which shows how it changes the colour below it */
export const openPBRCoat: VisualScene = {
  name: 'openpbr-coat',
  description:
    'Clear coat on matt wood by its index of refraction and its darkening, and on gold by its weight, in a uniform environment. Pins the reflection of the coat and the darkening by internal reflection.',
  tolerance: { threshold: 0.006 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.9);
    const wood = { albedoColor: WOOD, specularWeight: 0, coatWeight: 1 };
    sphereGrid(scene, camera, [
      [1.2, 1.6, 2.4].map((coatIor) => ({ ...wood, coatIor })),
      [0, 0.5, 1].map((coatDarkening) => ({ ...wood, coatIor: 2, coatDarkening })),
      [0, 0.5, 1].map((coatWeight) => ({
        albedoColor: GOLD,
        baseMetalness: 1,
        specularRoughness: 0.5,
        coatWeight
      }))
    ]);
  }
};

/** A coloured coat, which is deeper where the light takes a longer way through it */
export const openPBRCoatColor: VisualScene = {
  name: 'openpbr-coat-color',
  description:
    'Amber and blue coats on white metal, matt white and a glowing black surface, each half and fully covered, in a uniform environment. Pins the absorption along the path through the coat.',
  tolerance: { threshold: 0.006 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.9);
    const bases: OpenPBRParams[] = [
      { albedoColor: WHITE, baseMetalness: 1, specularRoughness: 0.2 },
      { albedoColor: WHITE, specularWeight: 0 },
      {
        albedoColor: new Vector4(0, 0, 0, 1),
        specularWeight: 0,
        emissiveColor: new Vector3(0.9, 0.9, 0.9)
      }
    ];
    const coats: OpenPBRParams[] = [
      { coatColor: new Vector3(0.9, 0.4, 0.1), coatWeight: 0.5 },
      { coatColor: new Vector3(0.9, 0.4, 0.1), coatWeight: 1 },
      { coatColor: new Vector3(0.1, 0.3, 0.8), coatWeight: 1 }
    ];
    sphereGrid(
      scene,
      camera,
      bases.map((base) => coats.map((coat) => ({ ...base, ...coat })))
    );
  }
};

/** A rough coat, which blurs the highlight of what lies below it along with its own */
export const openPBRCoatRoughness: VisualScene = {
  name: 'openpbr-coat-roughness',
  description:
    'Coat roughness sweep over polished red metal, and a coloured coat over the same, under one directional light. Pins the highlight of the coat and the roughening of the one below.',
  setup({ scene, camera }) {
    bareScene(scene);
    keyLight(scene, false, 1.5);
    const base = { albedoColor: new Vector4(0.8, 0.1, 0.05, 1), baseMetalness: 1, specularRoughness: 0.5 };
    const roughness = [0.4, 0.55, 0.7, 1];
    sphereGrid(scene, camera, [
      roughness.map((coatRoughness) => ({ ...base, coatWeight: 1, coatRoughness })),
      roughness.map((coatRoughness) => ({
        ...base,
        albedoColor: WHITE,
        coatWeight: 1,
        coatColor: new Vector3(0.1, 0.4, 0.8),
        coatRoughness
      }))
    ]);
  }
};

/** The coat and the surface below it each have a normal of their own */
export const openPBRCoatNormal: VisualScene = {
  name: 'openpbr-coat-normal',
  description:
    'Ripples below a smooth coat, in the coat over a smooth surface, and in both, on metal and plastic under one directional light. Pins that each layer is lit by its own normal.',
  setup({ scene, camera }) {
    bareScene(scene);
    keyLight(scene, false, 2);
    const ripples = rippleNormalTexture();
    const bases: OpenPBRParams[] = [
      { albedoColor: new Vector4(0.1, 0.25, 0.8, 1), baseMetalness: 1, specularRoughness: 0.5 },
      { albedoColor: new Vector4(0.7, 0.1, 0.1, 1), specularRoughness: 0.5 }
    ];
    sphereGrid(
      scene,
      camera,
      bases.map((base) =>
        [
          { normalTexture: ripples },
          { coatNormalTexture: ripples },
          { normalTexture: ripples, coatNormalTexture: ripples }
        ].map((textures) => ({ ...base, coatWeight: 1, coatRoughness: 0.45, ...textures }))
      )
    );
  }
};

/** Coated strips under the rect light, integrated once more for the coat */
export const openPBRCoatRectLight: VisualScene = {
  name: 'openpbr-coat-rect-light',
  description:
    'The same strips as openpbr-rect-light with a clear, a rough and a coloured coat under a rect light. Pins the area light integral of the coat.',
  setup({ scene, camera }) {
    bareScene(scene);
    const gold = { albedoColor: GOLD, baseMetalness: 1, specularRoughness: 0.6 };
    const blue = { albedoColor: new Vector4(0.1, 0.3, 0.8, 1), specularRoughness: 0.5 };
    const coatColor = new Vector3(0.9, 0.3, 0.1);
    rectLightStrips(scene, camera, [
      { ...gold, coatWeight: 1, coatIor: 2 },
      { ...gold, coatWeight: 1, coatIor: 2, coatRoughness: 0.4 },
      { ...gold, coatWeight: 1, coatColor },
      { ...blue, coatWeight: 1, coatIor: 2 },
      { ...blue, coatWeight: 1, coatIor: 2, coatRoughness: 0.4 },
      { albedoColor: WHITE, specularWeight: 0, coatWeight: 1, coatColor }
    ]);
  }
};

/** What the coat reflects has to be taken from what it covers, and nothing else */
export const openPBRCoatFurnace: VisualScene = {
  name: 'openpbr-coat-furnace',
  description:
    'White furnace test of clear coats: by roughness and weight over metal, plastic and clay, and by index of refraction. Every sphere has to be a flat disc of the same brightness.',
  tolerance: { threshold: 0.004 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.8);
    const coats: OpenPBRParams[] = [
      { coatWeight: 1 },
      { coatWeight: 0.5, coatRoughness: 0.3 },
      { coatWeight: 1, coatRoughness: 1 },
      { coatWeight: 1, coatRoughness: 0.5, coatIor: 2.4 }
    ];
    sphereGrid(
      scene,
      camera,
      [{ baseMetalness: 1 }, {}, { specularIor: 2.4 }, { baseDiffuseRoughness: 1 }].map((params) =>
        coats.map((coat) => ({ albedoColor: WHITE, ...params, ...coat }))
      )
    );
  }
};

/** Screen space reflections show what is next to a surface in its coat */
export const openPBRCoatSSR: VisualScene = {
  name: 'openpbr-coat-ssr',
  description:
    'Coloured balls on a floor of rough dark plastic, half of it under a smooth coat, with screen space reflections. Pins that the reflection belongs to the coat where there is one.',
  frames: 3,
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.35);
    keyLight(scene, false, 1.5);
    camera.SSR = true;
    const floor = { albedoColor: new Vector4(0.04, 0.04, 0.05, 1), specularRoughness: 1 };
    [0, 1].forEach((coatWeight) => {
      const half = new Mesh(
        scene,
        new PlaneShape({ sizeX: 2.4, sizeY: 5 }),
        openPBR({ ...floor, coatWeight, coatIor: 2.2 })
      );
      half.position.setXYZ(coatWeight * 2.4 - 1.2, -0.5, 0);
    });
    const colors = [
      new Vector4(0.9, 0.2, 0.1, 1),
      new Vector4(0.1, 0.7, 0.2, 1),
      new Vector4(0.1, 0.3, 0.9, 1),
      new Vector4(0.9, 0.7, 0.1, 1)
    ];
    colors.forEach((albedoColor, i) => {
      const ball = new Mesh(
        scene,
        new SphereShape({ radius: 0.45 }),
        openPBR({ albedoColor, specularWeight: 0 })
      );
      ball.position.setXYZ((i - 1.5) * 1.15, 0, -0.6);
    });
    placeCamera(camera, new Vector3(0, 1.1, 3.8), new Vector3(0, -0.35, 0));
  }
};

/** A light from beside the camera. From behind, fuzz turns so bright at its outline that it clips. */
function frontLight(scene: Scene, intensity: number) {
  keyLight(scene, false, intensity).lookAt(new Vector3(1.5, 2, 5), Vector3.zero(), Vector3.axisPY());
}

/** Fibres and dust under one light: a rim while they are smooth, an even layer when they are rough */
export const openPBRFuzz: VisualScene = {
  name: 'openpbr-fuzz',
  description:
    'Roughness sweep of white fuzz on black and of pink fuzz on dark red cloth under one directional light. Pins the lobe of the fuzz and its strength towards the outline.',
  setup({ scene, camera }) {
    bareScene(scene);
    frontLight(scene, 2);
    const roughness = [0.5, 0.65, 0.8, 1];
    const cloths: OpenPBRParams[] = [
      { albedoColor: new Vector4(0, 0, 0, 1), specularWeight: 0 },
      {
        albedoColor: new Vector4(0.2, 0.01, 0.02, 1),
        specularWeight: 0,
        fuzzColor: new Vector3(1, 0.35, 0.45)
      }
    ];
    sphereGrid(
      scene,
      camera,
      cloths.map((cloth) => roughness.map((fuzzRoughness) => ({ ...cloth, fuzzWeight: 1, fuzzRoughness })))
    );
  }
};

/** Fuzz in a uniform environment over other layers, which it dims without colouring them */
export const openPBRFuzzLayers: VisualScene = {
  name: 'openpbr-fuzz-layers',
  description:
    'White fuzz at half and full weight and blue dust, over gold, coated wood and a glowing surface, in a uniform environment. Pins that the fuzz dims every layer and the emission below it by the same share, whatever its own colour is.',
  tolerance: { threshold: 0.006 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.9);
    const below: OpenPBRParams[] = [
      { albedoColor: GOLD, baseMetalness: 1, specularRoughness: 0.4 },
      { albedoColor: WOOD, coatWeight: 1, coatColor: new Vector3(0.9, 0.5, 0.2) },
      {
        albedoColor: new Vector4(0, 0, 0, 1),
        specularWeight: 0,
        emissiveColor: new Vector3(0.9, 0.6, 0.2)
      }
    ];
    const fuzz: OpenPBRParams[] = [
      { fuzzWeight: 0.5 },
      { fuzzWeight: 1 },
      { fuzzWeight: 1, fuzzRoughness: 1, fuzzColor: new Vector3(0.1, 0.3, 0.8) }
    ];
    sphereGrid(
      scene,
      camera,
      below.map((base) => fuzz.map((params) => ({ ...base, ...params })))
    );
  }
};

/** Dust lies on whatever is on top: on the bumps, or on the varnish that fills them */
export const openPBRFuzzNormal: VisualScene = {
  name: 'openpbr-fuzz-normal',
  description:
    'Dust and velvet over ripples, over ripples below a smooth coat and over a rippled coat, under one directional light. Pins that the fuzz follows the coat where there is one and the base elsewhere.',
  setup({ scene, camera }) {
    bareScene(scene);
    frontLight(scene, 3.5);
    const ripples = rippleNormalTexture();
    const surfaces: OpenPBRParams[] = [
      { normalTexture: ripples },
      { normalTexture: ripples, coatWeight: 1, coatRoughness: 0.6 },
      { coatNormalTexture: ripples, coatWeight: 1, coatRoughness: 0.6 }
    ];
    sphereGrid(
      scene,
      camera,
      [1, 0.65].map((fuzzRoughness) =>
        surfaces.map((surface) => ({
          albedoColor: new Vector4(0.02, 0.02, 0.05, 1),
          specularRoughness: 0.7,
          fuzzWeight: 1,
          fuzzColor: new Vector3(0.9, 0.7, 0.4),
          fuzzRoughness,
          ...surface
        }))
      )
    );
  }
};

/** Strips with fuzz under the rect light, integrated once more for it */
export const openPBRFuzzRectLight: VisualScene = {
  name: 'openpbr-fuzz-rect-light',
  description:
    'White fuzz at three roughnesses on black, and coloured fuzz on gold, on a coat and on cloth, under a rect light. Pins the area light integral of the fuzz.',
  setup({ scene, camera }) {
    bareScene(scene);
    const black = { albedoColor: new Vector4(0, 0, 0, 1), specularWeight: 0, fuzzWeight: 1 };
    const fuzzColor = new Vector3(0.2, 0.5, 1);
    rectLightStrips(
      scene,
      camera,
      [
        { ...black, fuzzRoughness: 0.25 },
        { ...black, fuzzRoughness: 0.5 },
        { ...black, fuzzRoughness: 1 },
        { albedoColor: GOLD, baseMetalness: 1, specularRoughness: 0.5, fuzzWeight: 1, fuzzColor },
        { albedoColor: WOOD, coatWeight: 1, coatIor: 2, fuzzWeight: 0.6, fuzzRoughness: 1, fuzzColor },
        { albedoColor: new Vector4(0.3, 0.02, 0.05, 1), specularWeight: 0, fuzzWeight: 1, fuzzColor }
      ],
      1.4
    );
  }
};

/** What the fuzz does not send back has to reach the layers below it, and nothing else */
export const openPBRFuzzFurnace: VisualScene = {
  name: 'openpbr-fuzz-furnace',
  description:
    'White furnace test of white fuzz by its roughness over metal, plastic, clay and a coat. Every sphere has to be a flat disc of the same brightness.',
  tolerance: { threshold: 0.004 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.8);
    sphereGrid(
      scene,
      camera,
      [{ baseMetalness: 1 }, {}, { baseDiffuseRoughness: 1 }, { coatWeight: 1, coatRoughness: 0.3 }].map(
        (params) =>
          [0, 0.3, 0.6, 1].map((fuzzRoughness) => ({
            albedoColor: WHITE,
            fuzzWeight: 1,
            fuzzRoughness,
            ...params
          }))
      )
    );
  }
};

/** Brushed surfaces under one light: the highlight is drawn out across the strokes */
export const openPBRAnisotropy: VisualScene = {
  name: 'openpbr-anisotropy',
  description:
    'Brushed metal with more and more anisotropy, in three directions, and brushed plastic, under one directional light. Pins the shape, the direction and the strength of the highlight.',
  setup({ scene, camera }) {
    bareScene(scene);
    keyLight(scene, false, 0.22);
    const strengths = [0.4, 0.7, 0.9];
    const metal = { albedoColor: GOLD, baseMetalness: 1, specularRoughness: 0.6 };
    sphereGrid(scene, camera, [
      strengths.map((specularRoughnessAnisotropy) => ({ ...metal, specularRoughnessAnisotropy })),
      [0, 45, 90].map((anisotropyDirection) => ({
        ...metal,
        specularRoughnessAnisotropy: 0.9,
        anisotropyDirection
      })),
      strengths.map((specularRoughnessAnisotropy) => ({
        albedoColor: new Vector4(0.3, 0.03, 0.03, 1),
        specularRoughness: 0.45,
        specularIor: 2.5,
        specularRoughnessAnisotropy
      }))
    ]);
  }
};

/** The reflection of the surroundings of brushed metal, which is drawn out the same way */
export const openPBRAnisotropyEnv: VisualScene = {
  name: 'openpbr-anisotropy-env',
  description:
    'Gold by its anisotropy, along and across, at two roughnesses, lit by the procedural sky. Pins the reflection of the environment on brushed metal.',
  setup({ scene, camera }) {
    bareScene(scene);
    scene.env.sky.skyType = 'scatter';
    scene.env.light.type = 'ibl';
    scene.env.light.strength = 1.6;
    sphereGrid(
      scene,
      camera,
      [
        [0.15, 0],
        [0.15, 90],
        [0.4, 90]
      ].map(([specularRoughness, anisotropyDirection]) =>
        [0, 0.6, 1].map((specularRoughnessAnisotropy) => ({
          albedoColor: GOLD,
          baseMetalness: 1,
          specularRoughness,
          specularRoughnessAnisotropy,
          anisotropyDirection
        }))
      )
    );
    placeCamera(camera, new Vector3(0, 0, -3.65));
  }
};

/** Turned metal plates, brushed in circles, which a texture tells */
export const openPBRAnisotropyTexture: VisualScene = {
  name: 'openpbr-anisotropy-texture',
  description:
    'Plates with the direction of their anisotropy in a texture, brushed in circles, along the radius, and in circles over ripples, under one directional light. The middle ring is not brushed. Pins both channels of the direction and the one of the strength.',
  setup({ scene, camera }) {
    bareScene(scene);
    keyLight(scene, false, 0.22);
    const size = 128;
    const radial = texture2D(size, (x, y) => {
      const u = (x + 0.5) / size - 0.5;
      const v = (y + 0.5) / size - 0.5;
      const radius = Math.hypot(u, v);
      const plain = radius > 0.2 && radius < 0.3;
      return [(u / radius) * 0.5 + 0.5, (v / radius) * 0.5 + 0.5, plain ? 0 : 1, 1];
    });
    const plates: OpenPBRParams[] = [
      {},
      { anisotropyDirection: 90 },
      { normalTexture: rippleNormalTexture(128, 4, 0.15) }
    ];
    plates.forEach((params, i) => {
      const plate = new Mesh(
        scene,
        new PlaneShape({ size: 1.25 }),
        openPBR({
          albedoColor: new Vector4(0.9, 0.88, 0.85, 1),
          baseMetalness: 1,
          specularRoughness: 0.6,
          specularRoughnessAnisotropy: 0.9,
          anisotropyTexture: radial,
          ...params
        })
      );
      plate.position.setXYZ((i - 1) * 1.35, 0, 0);
    });
    placeCamera(camera, new Vector3(0, 4, 1.5));
  }
};

/** Films from a few nanometres to half a wavelength and more, each with its own sequence of colours */
export const openPBRThinFilm: VisualScene = {
  name: 'openpbr-thin-film',
  description:
    'Oxide on steel, a film on black plastic and a soap bubble by the thickness of the film, in a uniform environment. Pins the colours of interference and how they shift towards the outline.',
  tolerance: { threshold: 0.006 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.9);
    const films: OpenPBRParams[] = [
      { ...STEEL, thinFilmIor: 2.4 },
      { albedoColor: BLACK, thinFilmIor: 2 },
      { albedoColor: BLACK, specularIor: 1, thinFilmIor: 1.33 }
    ];
    sphereGrid(
      scene,
      camera,
      films.map((film) =>
        [0.045, 0.15, 0.3, 0.6].map((thinFilmThickness) => ({
          ...film,
          specularRoughness: 0.1,
          thinFilmWeight: 1,
          thinFilmThickness
        }))
      )
    );
  }
};

/** The film under a light, whose colour depends on the angle of each microfacet to it */
export const openPBRThinFilmLight: VisualScene = {
  name: 'openpbr-thin-film-light',
  description:
    'Oxide on steel and a film on black plastic by the roughness, under one directional light. Pins the colours across the highlight of a light.',
  setup({ scene, camera }) {
    bareScene(scene);
    keyLight(scene, false, 1.1);
    const films: OpenPBRParams[] = [
      { ...STEEL, thinFilmIor: 2.4, thinFilmThickness: 0.3 },
      { ...STEEL, thinFilmIor: 2.4, thinFilmThickness: 0.14, specularRoughnessAnisotropy: 0.6 },
      { albedoColor: BLACK, thinFilmIor: 2.2, thinFilmThickness: 0.3 }
    ];
    sphereGrid(
      scene,
      camera,
      films.map((film) =>
        [0.6, 0.7, 0.8].map((specularRoughness) => ({ ...film, thinFilmWeight: 1, specularRoughness }))
      )
    );
  }
};

/** Films with something above or below them */
export const openPBRThinFilmLayers: VisualScene = {
  name: 'openpbr-thin-film-layers',
  description:
    'A film on grey plastic and on steel: at full and at half weight, and below clear and coloured varnish, in a uniform environment. Pins that plastic is left with the colours the film does not reflect, and the weaker colours of a film in varnish.',
  tolerance: { threshold: 0.006 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.8);
    const bases: OpenPBRParams[] = [
      { albedoColor: new Vector4(0.25, 0.25, 0.25, 1), thinFilmThickness: 0.3 },
      { ...STEEL, thinFilmThickness: 0.15 }
    ];
    const layers: OpenPBRParams[] = [
      { thinFilmWeight: 1 },
      { thinFilmWeight: 0.5 },
      { thinFilmWeight: 1, coatWeight: 1 },
      { thinFilmWeight: 1, coatWeight: 1, coatColor: new Vector3(0.9, 0.6, 0.3) }
    ];
    sphereGrid(
      scene,
      camera,
      bases.map((base) =>
        layers.map((layer) => ({ ...base, ...layer, thinFilmIor: 2.4, specularRoughness: 0.2 }))
      )
    );
  }
};

/** A film absorbs nothing: over white surfaces it has to disappear, and so does anisotropy */
export const openPBRThinFilmFurnace: VisualScene = {
  name: 'openpbr-thin-film-furnace',
  description:
    'White furnace test of films over metal, plastic and clay and of brushed metal by the roughness. Every sphere has to be a flat disc of the same brightness.',
  tolerance: { threshold: 0.004 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.8);
    const film = { thinFilmWeight: 1, thinFilmIor: 2.4, thinFilmThickness: 0.15 };
    sphereGrid(
      scene,
      camera,
      [
        { ...film, baseMetalness: 1 },
        film,
        { ...film, baseDiffuseRoughness: 1 },
        { baseMetalness: 1, specularRoughnessAnisotropy: 0.9 }
      ].map((params) =>
        [0, 0.3, 0.6, 1].map((specularRoughness) => ({
          albedoColor: WHITE,
          specularRoughness,
          ...params
        }))
      )
    );
  }
};
