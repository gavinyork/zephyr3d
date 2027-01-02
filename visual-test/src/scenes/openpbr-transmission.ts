import { Vector3, Vector4 } from '@zephyr3d/base';
import type { PerspectiveCamera, PunctualLight, Scene } from '@zephyr3d/scene';
import {
  BoxShape,
  CylinderShape,
  DirectionalLight,
  Mesh,
  OpenPBRMaterial,
  PBRMetallicRoughnessMaterial,
  PlaneShape,
  PointLight,
  RectLight,
  SphereShape,
  SpotLight,
  UnlitMaterial
} from '@zephyr3d/scene';
import type { VisualScene } from '../types';
import { bareScene, placeCamera, proceduralTexture, rippleNormalTexture, texture2D } from './common';
import { openPBR, uniformEnvironment } from './openpbr';
import type { OpenPBRParams } from './openpbr';

const BLACK = new Vector4(0, 0, 0, 1);

function unlit(scene: Scene, color: Vector4, shape: BoxShape | PlaneShape) {
  const material = new UnlitMaterial();
  material.albedoColor = color;
  return new Mesh(scene, shape, material);
}

/** A checkered wall that fills the frame behind the spheres of glassGrid */
function checkeredWall(scene: Scene, z = -2, size = 9) {
  const material = new UnlitMaterial();
  material.albedoTexture = proceduralTexture();
  const wall = new Mesh(scene, new PlaneShape({ size }), material);
  wall.rotation.fromEulerAngle(Math.PI / 2, 0, 0);
  wall.position.setXYZ(0, 0, z);
}

/** Balls of glass in rows from the top, each with the parameters given for it */
function glassGrid(scene: Scene, camera: PerspectiveCamera, rows: OpenPBRParams[][]) {
  const columns = Math.max(...rows.map((row) => row.length));
  const radius = 0.46;
  rows.forEach((row, y) =>
    row.forEach((params, x) => {
      const ball = new Mesh(
        scene,
        new SphereShape({ radius }),
        openPBR({
          albedoColor: BLACK,
          specularRoughness: 0,
          transmissionWeight: 1,
          geometryThickness: radius * 2,
          ...params
        })
      );
      ball.position.setXYZ(x - (columns - 1) / 2, (rows.length - 1) / 2 - y, 0);
    })
  );
  placeCamera(camera, new Vector3(0, 0, Math.max(columns, rows.length) * 1.05 + 0.5));
}

/** What is seen through a ball and how sharp, with no light of any kind */
export const openPBRTransmission: VisualScene = {
  name: 'openpbr-transmission',
  description:
    'Balls of glass before a checkered wall by the index of refraction and the roughness, without any light. Pins how far the scene behind is displaced and how much it is blurred.',
  setup({ scene, camera }) {
    bareScene(scene);
    checkeredWall(scene);
    glassGrid(
      scene,
      camera,
      [1, 1.33, 1.5, 2].map((specularIor) =>
        [0, 0.15, 0.3, 0.6].map((specularRoughness) => ({ specularIor, specularRoughness }))
      )
    );
  }
};

/** Leaning bars of four colours behind the spheres of glassGrid */
function leaningBars(scene: Scene) {
  const colors = [
    new Vector4(0.75, 0.08, 0.06, 1),
    new Vector4(0.8, 0.6, 0.05, 1),
    new Vector4(0.1, 0.5, 0.12, 1),
    new Vector4(0.08, 0.18, 0.7, 1)
  ];
  for (let i = 0; i < 13; i++) {
    const bar = unlit(scene, colors[i % 4], new BoxShape({ sizeX: 0.2, sizeY: 6, sizeZ: 0.2 }));
    bar.position.setXYZ((i - 6) * 0.45, 0, -2);
    bar.rotation.fromEulerAngle(0, 0, 0.1 * ((i % 3) - 1));
  }
}

/** A light beside the camera, whose highlights specularAntiAliasing widens */
function sideLight(scene: Scene) {
  const light = new DirectionalLight(scene);
  light.intensity = 1;
  light.castShadow = false;
  light.lookAt(new Vector3(1, 1.5, 3), Vector3.zero(), Vector3.axisPY());
}

/** Turns specularAntiAliasing on. In every frame, the harness turns it off once the scene is set up. */
function antiAliasHighlights(scene: Scene) {
  scene.rootNode.iterate((node) => {
    const material = node.isMesh() ? node.material : null;
    if (material instanceof OpenPBRMaterial || material instanceof PBRMetallicRoughnessMaterial) {
      material.specularAntiAliasing = true;
    }
    return false;
  });
}

/** What keeps highlights on bent surfaces from flickering is not to blur what is seen through them */
export const openPBRTransmissionSpecularAA: VisualScene = {
  name: 'openpbr-transmission-specular-aa',
  description:
    'Clear balls before leaning bars with specularAntiAliasing, which is on for new materials: a solid one and one with a thin wall, a slightly rough one and a coated one, with a light from the side of the camera. Pins that the bars are as sharp in the clear balls as they are without it, up to the outline, while the highlights are wider.',
  setup({ scene, camera }) {
    bareScene(scene);
    leaningBars(scene);
    sideLight(scene);
    glassGrid(scene, camera, [
      [{}, { geometryThinWalled: true }],
      [{ specularRoughness: 0.1 }, { coatWeight: 1, coatRoughness: 0 }]
    ]);
  },
  onFrame({ scene }) {
    antiAliasHighlights(scene);
  }
};

/** The same for the glass of PBRMetallicRoughnessMaterial */
export const pbrTransmissionSpecularAA: VisualScene = {
  name: 'pbr-transmission-specular-aa',
  description:
    'Balls of PBRMetallicRoughnessMaterial with transmission before leaning bars with specularAntiAliasing, which is on for new materials: a solid one and a hollow one, a rough one and a coated one, with a light from the side of the camera. Pins that the bars are as sharp in the smooth balls as they are without it, up to the outline, while the highlights are wider.',
  setup({ scene, camera }) {
    bareScene(scene);
    leaningBars(scene);
    sideLight(scene);
    const radius = 0.46;
    [
      { thicknessFactor: radius * 2 },
      {},
      { thicknessFactor: radius * 2, roughness: 0.2 },
      { thicknessFactor: radius * 2, clearcoat: true, clearcoatIntensity: 1, clearcoatRoughnessFactor: 0 }
    ].forEach((params, i) => {
      const material = new PBRMetallicRoughnessMaterial();
      material.metallic = 0;
      material.roughness = 0;
      material.transmission = true;
      material.transmissionFactor = 1;
      Object.assign(material, params);
      const ball = new Mesh(scene, new SphereShape({ radius }), material);
      ball.position.setXYZ((i % 2) - 0.5, 0.5 - (i >> 1), 0);
    });
    placeCamera(camera, new Vector3(0, 0, 2.6));
  },
  onFrame({ scene }) {
    antiAliasHighlights(scene);
  }
};

/** Glass that enlarges the scene behind, with the camera moving within the pixel */
export const openPBRTransmissionTAA: VisualScene = {
  name: 'openpbr-transmission-taa',
  description:
    'Glass before leaning bars with temporal anti-aliasing: three balls from clear to frosted, and one of PBRMetallicRoughnessMaterial. Pins that the scene behind is anti-aliased before the glass enlarges it. Without that, the outlines of the bars in the clear balls are in another place in every frame.',
  frames: 24,
  setup({ scene, camera }) {
    bareScene(scene);
    leaningBars(scene);
    glassGrid(scene, camera, [[{}, { specularRoughness: 0.1 }], [{ specularRoughness: 0.3 }]]);
    const material = new PBRMetallicRoughnessMaterial();
    material.metallic = 0;
    material.roughness = 0;
    material.transmission = true;
    material.transmissionFactor = 1;
    material.thicknessFactor = 0.92;
    const ball = new Mesh(scene, new SphereShape({ radius: 0.46 }), material);
    ball.position.setXYZ(0.5, -0.5, 0);
    camera.TAA = true;
  }
};

/** The scene behind glass has the reflections in screen space in it */
export const openPBRTransmissionSSR: VisualScene = {
  name: 'openpbr-transmission-ssr',
  description:
    'A polished metal floor that reflects leaning bars in screen space, seen past and through a clear pane over its right half and through three balls: clear and frosted OpenPBRMaterial and PBRMetallicRoughnessMaterial. Pins that the reflections run on behind the pane, that the floor is not black in the balls and that the glass leaves no hole in the reflections.',
  frames: 3,
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.35);
    leaningBars(scene);
    camera.SSR = true;
    const floor = new Mesh(
      scene,
      new PlaneShape({ sizeX: 7, sizeY: 7 }),
      openPBR({ albedoColor: new Vector4(0.6, 0.6, 0.62, 1), baseMetalness: 1, specularRoughness: 0.08 })
    );
    floor.position.setXYZ(0, -0.8, 1);
    const clear: OpenPBRParams = { albedoColor: BLACK, specularRoughness: 0, transmissionWeight: 1 };
    const pane = new Mesh(
      scene,
      new PlaneShape({ sizeX: 1.5, sizeY: 1.8 }),
      openPBR({ ...clear, geometryThinWalled: true })
    );
    pane.rotation.fromEulerAngle(Math.PI / 2, 0, 0);
    pane.position.setXYZ(0.95, 0.1, 0.6);
    const old = new PBRMetallicRoughnessMaterial();
    old.metallic = 0;
    old.roughness = 0;
    old.transmission = true;
    old.transmissionFactor = 1;
    old.thicknessFactor = 0.7;
    [
      openPBR({ ...clear, geometryThickness: 0.7 }),
      openPBR({ ...clear, geometryThickness: 0.7, specularRoughness: 0.2 }),
      old
    ].forEach((material, i) => {
      const ball = new Mesh(scene, new SphereShape({ radius: 0.35 }), material);
      ball.position.setXYZ(-1.45 + i * 0.75, -0.44, 0.5);
    });
    placeCamera(camera, new Vector3(0, 0.9, 3.9), new Vector3(0, -0.2, 0));
  }
};

/** Frosted glass shows what touches it and hides what is far away */
export const openPBRTransmissionDistance: VisualScene = {
  name: 'openpbr-transmission-distance',
  description:
    'Bars leading away from a frosted sheet, which covers the lower half of each, before a dark wall. Pins that the blur grows with the distance behind the surface, and that a bar in front of the sheet does not show up in it.',
  setup({ scene, camera }) {
    bareScene(scene);
    const wall = unlit(scene, new Vector4(0.1, 0.1, 0.14, 1), new PlaneShape({ size: 40 }));
    wall.rotation.fromEulerAngle(Math.PI / 2, 0, 0);
    wall.position.setXYZ(0, 0, -12);
    const colors = [
      new Vector4(0.9, 0.2, 0.1, 1),
      new Vector4(0.1, 0.8, 0.2, 1),
      new Vector4(0.2, 0.4, 1, 1),
      new Vector4(0.9, 0.8, 0.1, 1)
    ];
    // The same width on screen at any distance
    const eye = 5;
    [0.03, 0.3, 1, 4].forEach((distance, i) => {
      const scale = (eye + distance) / eye;
      const bar = unlit(
        scene,
        colors[i],
        new BoxShape({ sizeX: 0.3 * scale, sizeY: 3.4 * scale, sizeZ: 0.02 })
      );
      bar.position.setXYZ((i - 1.5) * 0.9 * scale, 0, -distance);
    });
    const sheet = new Mesh(
      scene,
      new BoxShape({ sizeX: 4, sizeY: 2, sizeZ: 0.02 }),
      openPBR({ albedoColor: BLACK, transmissionWeight: 1, specularRoughness: 0.45, geometryThickness: 0.02 })
    );
    sheet.position.setXYZ(0, -1, 0);
    const inFront = unlit(
      scene,
      new Vector4(1, 1, 1, 1),
      new BoxShape({ sizeX: 3.4, sizeY: 0.1, sizeZ: 0.05 })
    );
    inFront.position.setXYZ(0, -1.4, 0.8);
    placeCamera(camera, new Vector3(0, 0, eye));
  }
};

/** The colour of glass and liquids */
export const openPBRTransmissionColor: VisualScene = {
  name: 'openpbr-transmission-color',
  description:
    'Coloured balls of glass without any light: absorbing over three depths, the same colour at any thickness, half opaque, twice the size through the scale of the mesh, and with textures. Pins the absorption by the way through the ball.',
  setup({ scene, camera }) {
    bareScene(scene);
    checkeredWall(scene);
    const transmissionColor = new Vector3(0.9, 0.35, 0.15);
    const quarters = (colors: number[][]) =>
      texture2D(16, (x, y) => colors[(x < 8 ? 0 : 1) + (y < 8 ? 0 : 2)]);
    glassGrid(scene, camera, [
      [0.3, 1, 4].map((transmissionDepth) => ({ transmissionColor, transmissionDepth })),
      [
        { transmissionColor },
        { transmissionColor, transmissionWeight: 0.5, albedoColor: new Vector4(0.2, 0.6, 1, 1) },
        { transmissionColor, transmissionDepth: 1, geometryThickness: 0 }
      ],
      [
        {
          transmissionColorTexture: quarters([
            [1, 0.3, 0.3, 1],
            [0.3, 1, 0.3, 1],
            [0.3, 0.3, 1, 1],
            [1, 1, 0.3, 1]
          ])
        },
        {
          transmissionColor,
          transmissionDepth: 1,
          transmissionTexture: quarters([
            [1, 1, 0, 1],
            [0.3, 1, 0, 1],
            [1, 0.3, 0, 1],
            [0, 0, 0, 1]
          ])
        },
        { normalTexture: rippleNormalTexture() }
      ]
    ]);
  }
};

/** Everything that can lie on glass */
export const openPBRTransmissionLayers: VisualScene = {
  name: 'openpbr-transmission-layers',
  description:
    'Glass with a clear, a coloured and a rough coat, with fuzz and with a thin film, and a metal the transmission does nothing to, in a uniform environment. Pins what each layer leaves of the light from behind.',
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.5);
    checkeredWall(scene);
    glassGrid(scene, camera, [
      [{}, { coatWeight: 1, coatIor: 2 }, { coatWeight: 1, coatColor: new Vector3(0.9, 0.5, 0.2) }],
      [
        { coatWeight: 1, coatRoughness: 0.5 },
        { fuzzWeight: 1, fuzzColor: new Vector3(0.9, 0.3, 0.3) },
        { thinFilmWeight: 1, thinFilmThickness: 0.3, thinFilmIor: 2.4 }
      ],
      [
        { specularWeight: 0 },
        { specularColor: new Vector3(0.2, 1, 0.3), specularIor: 2.5 },
        { baseMetalness: 1, albedoColor: new Vector4(0.9, 0.6, 0.3, 1) }
      ]
    ]);
  }
};

/** Glass that neither reflects nor bends the light has to be invisible in the fog too */
export const openPBRTransmissionFog: VisualScene = {
  name: 'openpbr-transmission-fog',
  description:
    'A row of balls with an index of refraction of 1 and one of 1.5 in dense height fog before a wall. Pins that the scene behind does not take the fog in front of the surface twice: the first has to be invisible.',
  setup({ scene, camera }) {
    bareScene(scene);
    const sky = scene.env.sky;
    sky.fogType = 'height_fog';
    sky.heightFogColor = new Vector3(0.62, 0.68, 0.78);
    sky.heightFogDensity = 0.25;
    sky.heightFogFalloff = 0.01;
    sky.heightFogMaxOpacity = 1;
    sky.heightFogAtmosphereContribution = 0;
    checkeredWall(scene);
    glassGrid(scene, camera, [
      [{ specularIor: 1 }, {}],
      [{ specularIor: 1, transmissionColor: new Vector3(0.9, 0.3, 0.2) }, { transmissionWeight: 0 }]
    ]);
  }
};

/** Glass absorbs nothing: between a white wall and a white environment it has to disappear */
export const openPBRTransmissionFurnace: VisualScene = {
  name: 'openpbr-transmission-furnace',
  description:
    'White furnace test of glass by the roughness: plain, with a high index of refraction, with a thin film, half opaque, and with a thin wall, before a wall as bright as the environment. Nothing at all may be seen.',
  tolerance: { threshold: 0.004 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.8);
    const wall = unlit(scene, new Vector4(0.8, 0.8, 0.8, 1), new PlaneShape({ size: 20 }));
    wall.rotation.fromEulerAngle(Math.PI / 2, 0, 0);
    wall.position.setXYZ(0, 0, -2);
    // The harness takes an image of one colour for a failed one
    const mark = unlit(scene, BLACK, new BoxShape({ size: 0.1 }));
    mark.position.setXYZ(0, 0, 0);
    glassGrid(
      scene,
      camera,
      [
        {},
        { specularIor: 2.2 },
        { thinFilmWeight: 1, thinFilmIor: 2.4, thinFilmThickness: 0.15 },
        { transmissionWeight: 0.5, albedoColor: new Vector4(1, 1, 1, 1) },
        { geometryThinWalled: true, specularIor: 2.2 }
      ].map((params) => [0, 0.3, 0.6, 1].map((specularRoughness) => ({ specularRoughness, ...params })))
    );
  }
};

/** Glass that splits the light into its colours */
export const openPBRDispersion: VisualScene = {
  name: 'openpbr-dispersion',
  description:
    'Balls of glass before white bars, without any light: with no dispersion, half of it and all of it at the Abbe number 20, and at 9 with a high index of refraction; by the roughness in the second row. Pins the width and the order of the coloured fringes, that they have no steps, and that roughness blurs them.',
  setup({ scene, camera }) {
    bareScene(scene);
    // How far away it is must not change between the bars, as that sets the blur
    unlit(scene, BLACK, new BoxShape({ sizeX: 12, sizeY: 12, sizeZ: 0.01 })).position.setXYZ(0, 0, -1.01);
    for (let i = -6; i <= 6; i++) {
      const bar = unlit(
        scene,
        new Vector4(0.8, 0.8, 0.8, 1),
        new BoxShape({ sizeX: 0.16, sizeY: 9, sizeZ: 0.01 })
      );
      bar.position.setXYZ(i * 0.36, 0, -1);
      bar.rotation.fromEulerAngle(0, 0, 0.35);
    }
    const strong = { transmissionDispersionScale: 1, transmissionDispersionAbbeNumber: 9, specularIor: 1.8 };
    glassGrid(scene, camera, [
      [0, 0.5, 1].map((transmissionDispersionScale) => ({ transmissionDispersionScale })),
      [0, 0.1, 0.3].map((specularRoughness) => ({ ...strong, specularRoughness }))
    ]);
  }
};

const SCATTER_ROWS: OpenPBRParams[][] = [
  [10, 2, 0.5, 0.1].map((transmissionDepth) => ({
    transmissionDepth,
    transmissionScatter: new Vector3(0.9, 0.9, 0.9)
  })),
  [
    [0.3, 0.3, 0.3],
    [0.9, 0.5, 0.15],
    [0.2, 0.5, 0.9],
    [0.9, 0.9, 0.9]
  ].map(([r, g, b]) => ({
    transmissionDepth: 0.4,
    transmissionColor: new Vector3(0.6, 0.4, 0.25),
    transmissionScatter: new Vector3(r, g, b)
  })),
  [-0.7, 0.4, 0.7, 0.95].map((transmissionScatterAnisotropy) => ({
    transmissionDepth: 0.3,
    transmissionScatter: new Vector3(0.9, 0.9, 0.9),
    transmissionScatterAnisotropy
  }))
];

/** Cloudy glass and liquids */
export const openPBRScatter: VisualScene = {
  name: 'openpbr-scatter',
  description:
    'Cloudy balls before a checkered wall in a uniform environment: white ones by their density, then coloured ones that absorb too, then by the anisotropy. Pins how much the wall fades, and the colour the balls take on from light that comes from everywhere.',
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.5);
    checkeredWall(scene);
    glassGrid(scene, camera, SCATTER_ROWS);
  }
};

/** The light of lamps in cloudy glass */
export const openPBRScatterLights: VisualScene = {
  name: 'openpbr-scatter-lights',
  description:
    'The balls of openpbr-scatter in the dark, with the sun from the left and a little from behind in the two rows on top, and a rect light behind and below the one at the bottom. Pins that the side away from a light is lit through the ball, without a dark ring between the two sides.',
  setup({ scene, camera }) {
    bareScene(scene);
    glassGrid(scene, camera, SCATTER_ROWS);
    const sun = new DirectionalLight(scene);
    sun.lookAt(new Vector3(-6, 2.5, -1.5), Vector3.zero(), Vector3.axisPY());
    sun.intensity = 3.5;
    const panel = new RectLight(scene);
    panel.lookAt(new Vector3(0, -2.2, -1.4), new Vector3(0, -1, 0), Vector3.axisPY());
    panel.width = 3.6;
    panel.height = 0.5;
    panel.range = 2;
    panel.intensity = 4;
  }
};

/** The shadow a cloudy body casts must not fall on itself, as its inside has dimmed the light already */
export const openPBRScatterShadow: VisualScene = {
  name: 'openpbr-scatter-shadow',
  description:
    'Balls of misty to milky glass, a block and a cup on a floor, in the sun from the left and behind, which casts shadows: in front nothing else is in its way, and in the back row a board shades the lower part of each. Pins that the two sides of each body meet without an edge, and that it takes the shadow of other objects.',
  setup({ scene, camera }) {
    bareScene(scene);
    scene.env.light.type = 'constant';
    scene.env.light.ambientColor = new Vector4(0.06, 0.07, 0.09, 1);
    matteFloor(scene, 0);
    const from = Vector3.normalize(new Vector3(-6, 5, -4));
    const bodies = [
      { shape: () => new SphereShape({ radius: 0.32 }), depth: 0.5, turn: 0 },
      { shape: () => new SphereShape({ radius: 0.32 }), depth: 0.1, turn: 0 },
      { shape: () => new SphereShape({ radius: 0.32 }), depth: 0.02, turn: 0 },
      { shape: () => new BoxShape({ size: 0.56 }), depth: 0.1, turn: 0.5 },
      {
        shape: () => new CylinderShape({ topRadius: 0.28, bottomRadius: 0.28, height: 0.6 }),
        depth: 0.1,
        turn: 0
      }
    ];
    [0.9, -1.1].forEach((z) =>
      bodies.forEach(({ shape, depth, turn }, i) => {
        const body = new Mesh(
          scene,
          shape(),
          openPBR({
            albedoColor: BLACK,
            specularRoughness: 0.3,
            transmissionWeight: 1,
            geometryThickness: 0.6,
            transmissionDepth: depth,
            transmissionScatter: new Vector3(0.9, 0.85, 0.75)
          })
        );
        body.position.setXYZ((i - 2) * 0.95, 0.5, z);
        body.rotation.fromEulerAngle(0, turn, 0);
      })
    );
    const board = new Mesh(
      scene,
      new BoxShape({ sizeX: 6, sizeY: 0.6, sizeZ: 0.1 }),
      openPBR({ albedoColor: new Vector4(0.5, 0.5, 0.5, 1) })
    );
    board.position.set(Vector3.add(new Vector3(0, 0.6, -1.1), Vector3.scale(from, 2.6)));
    const sun = new DirectionalLight(scene);
    sun.lookAt(from, Vector3.zero(), Vector3.axisPY());
    sun.castShadow = true;
    sun.shadow.applyQualityPreset('character-small');
    sun.intensity = Math.PI;
    placeCamera(camera, new Vector3(0, 3.4, 5.6), new Vector3(0, 0.3, -0.1));
  }
};

/** What a cloudy body does not let through it sends back */
export const openPBRScatterFurnace: VisualScene = {
  name: 'openpbr-scatter-furnace',
  description:
    'White furnace test of glass with a white cloudy inside, by its density in the columns: isotropic, scattering ahead, scattering back, rough, and half opaque, before a wall as bright as the environment. Nothing at all may be seen.',
  tolerance: { threshold: 0.004 },
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.8);
    const wall = unlit(scene, new Vector4(0.8, 0.8, 0.8, 1), new PlaneShape({ size: 20 }));
    wall.rotation.fromEulerAngle(Math.PI / 2, 0, 0);
    wall.position.setXYZ(0, 0, -2);
    // The harness takes an image of one colour for a failed one
    const mark = unlit(scene, BLACK, new BoxShape({ size: 0.1 }));
    mark.position.setXYZ(0, 0, 0);
    glassGrid(
      scene,
      camera,
      [
        {},
        { transmissionScatterAnisotropy: 0.8 },
        { transmissionScatterAnisotropy: -0.8 },
        { specularRoughness: 0.6 },
        { transmissionWeight: 0.5, albedoColor: new Vector4(1, 1, 1, 1) }
      ].map((params) =>
        [10, 1, 0.2, 0.02].map((transmissionDepth) => ({
          transmissionDepth,
          transmissionScatter: new Vector3(1, 1, 1),
          ...params
        }))
      )
    );
  }
};

/** Window panes and hollow balls */
export const openPBRThinWalled: VisualScene = {
  name: 'openpbr-thin-walled',
  description:
    'Hollow balls of clear, frosted, dense, coloured, painted and coated glass in a uniform environment, and two rows of panes, which face the camera in the first and turn their back to it in the second. Pins that a thin wall displaces nothing, and that both sides of it look the same.',
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.5);
    checkeredWall(scene);
    const transmissionColor = new Vector3(0.9, 0.5, 0.2);
    const walls: OpenPBRParams[] = [
      {},
      { specularRoughness: 0.4 },
      { specularIor: 2.5 },
      { transmissionColor },
      { transmissionWeight: 0.5, albedoColor: new Vector4(0.2, 0.6, 1, 1) },
      { coatWeight: 1, coatColor: new Vector3(0.5, 0.9, 0.5) }
    ].map((params) => ({ geometryThinWalled: true, ...params }));
    glassGrid(scene, camera, [walls, [], []]);
    walls.forEach((params, x) =>
      [0, 1].forEach((side) => {
        const pane = new Mesh(
          scene,
          new PlaneShape({ size: 0.8 }),
          openPBR({ albedoColor: BLACK, specularRoughness: 0, transmissionWeight: 1, ...params })
        );
        pane.rotation.fromEulerAngle(side ? -Math.PI / 2 : Math.PI / 2, 0, 0);
        pane.position.setXYZ(x - 2.5, -0.1 - side, 0);
      })
    );
  }
};

/** Soap bubbles: nothing but a film */
export const openPBRBubble: VisualScene = {
  name: 'openpbr-bubble',
  description:
    'Balls with a thin wall that is only a film of soapy water, by the thickness of the film, before a dark wall in a uniform environment. Pins the colours of the film and that the middle is seen through.',
  setup({ scene, camera }) {
    bareScene(scene);
    uniformEnvironment(scene, 0.9);
    const wall = unlit(scene, new Vector4(0.02, 0.02, 0.03, 1), new PlaneShape({ size: 20 }));
    wall.rotation.fromEulerAngle(Math.PI / 2, 0, 0);
    wall.position.setXYZ(0, 0, -2);
    glassGrid(
      scene,
      camera,
      [0.15, 0.45].map((start) =>
        [0, 0.1, 0.2].map((more) => ({
          geometryThinWalled: true,
          specularIor: 1,
          thinFilmWeight: 1,
          thinFilmIor: 1.33,
          thinFilmThickness: start + more
        }))
      )
    );
  }
};

/** A sheet of glass or a block of it, upright and facing the camera or lying */
function glassPane(scene: Scene, size: number, position: Vector3, lying: boolean, params: OpenPBRParams) {
  const thin = params.geometryThinWalled;
  const pane = new Mesh(
    scene,
    thin ? new PlaneShape({ size }) : new BoxShape({ sizeX: size, sizeY: 0.1, sizeZ: size }),
    openPBR({
      albedoColor: BLACK,
      specularRoughness: 0,
      transmissionWeight: 1,
      geometryThickness: 0.1,
      ...params
    })
  );
  if (!lying) {
    pane.rotation.fromEulerAngle(Math.PI / 2, 0, 0);
  }
  pane.position.set(position);
}

function matteFloor(scene: Scene, y: number, size = 16) {
  const floor = new Mesh(
    scene,
    new PlaneShape({ size }),
    openPBR({ albedoColor: new Vector4(0.7, 0.7, 0.7, 1), specularWeight: 0 })
  );
  floor.position.setXYZ(0, y, 0);
}

/** Lights seen through the glass they are behind or inside of */
export const openPBRTransmissionLights: VisualScene = {
  name: 'openpbr-transmission-lights',
  description:
    'Lampshades of glass by the roughness, with a light that casts shadows inside each, below blocks and sheets with a rect light behind them, and with the sun behind them in the top row. Pins the glow of a light through rough glass, that the glass does not keep its own light in, and that a light gives as much through a block as through a sheet.',
  setup({ scene, camera }) {
    bareScene(scene);
    matteFloor(scene, -1.6);
    const roughness = [0.2, 0.35, 0.6, 1];
    roughness.forEach((specularRoughness, i) => {
      const x = (i - 1.5) * 1.05;
      const tint = new Vector3(1, 0.8, 0.55);
      const shade = new Mesh(
        scene,
        new SphereShape({ radius: 0.42 }),
        openPBR({
          albedoColor: BLACK,
          geometryThinWalled: true,
          transmissionWeight: 1,
          transmissionColor: tint,
          specularRoughness
        })
      );
      shade.position.setXYZ(x, -1.1, 0);
      const lamp = new PointLight(scene);
      lamp.position.setXYZ(x, -1.1, 0);
      lamp.range = 3;
      lamp.intensity = 0.3;
      lamp.castShadow = true;
      [0, 1].forEach((row) =>
        glassPane(scene, 0.95, new Vector3(x, row ? 1.05 : 0, 0), false, {
          geometryThinWalled: i % 2 === row,
          transmissionColor: row ? new Vector3(0.75, 0.9, 1) : new Vector3(1, 1, 1),
          specularRoughness
        })
      );
    });
    const panel = new RectLight(scene);
    panel.lookAt(new Vector3(0, 0, -1.5), Vector3.zero(), Vector3.axisPY());
    panel.width = 2.6;
    panel.height = 0.4;
    panel.range = 3;
    panel.intensity = 0.8;
    panel.castShadow = true;
    const sun = new DirectionalLight(scene);
    sun.lookAt(new Vector3(0, 2.4, -6), Vector3.zero(), Vector3.axisPY());
    sun.intensity = 0.25;
    sun.castShadow = true;
    sun.shadow.applyQualityPreset('character-small');
    placeCamera(camera, new Vector3(0, 0, 4.5), new Vector3(0, -0.1, 0));
  }
};

/** Shadows of glass, which are shades of grey */
export const openPBRTransmissionShadow: VisualScene = {
  name: 'openpbr-transmission-shadow',
  description:
    'Sheets, blocks and balls of glass above a floor in the sun: clear, tinted, dense, coated, half opaque, half metal and opaque. Pins how much light each lets through, and that two sides of a block darken it like the one of a sheet does in two steps.',
  setup({ scene, camera }) {
    bareScene(scene);
    scene.env.light.type = 'constant';
    scene.env.light.ambientColor = new Vector4(0.1, 0.1, 0.1, 1);
    matteFloor(scene, 0);
    const grey = new Vector3(0.5, 0.5, 0.5);
    const kinds: OpenPBRParams[] = [
      {},
      { transmissionColor: grey },
      { specularIor: 2.5 },
      { coatWeight: 1, coatColor: grey },
      { transmissionWeight: 0.5 },
      { baseMetalness: 0.5 },
      { transmissionWeight: 0 }
    ];
    kinds.forEach((params, i) => {
      const x = (i - (kinds.length - 1) / 2) * 0.95;
      glassPane(scene, 0.64, new Vector3(x, 0.8, -2.6), true, { ...params, geometryThinWalled: true });
      glassPane(scene, 0.64, new Vector3(x, 0.8, -0.9), true, params);
      const ball = new Mesh(
        scene,
        new SphereShape({ radius: 0.32 }),
        openPBR({
          albedoColor: BLACK,
          specularRoughness: 0,
          transmissionWeight: 1,
          geometryThickness: 0.64,
          ...params
        })
      );
      ball.position.setXYZ(x, 0.8, 0.8);
    });
    const sun = new DirectionalLight(scene);
    sun.lookAt(new Vector3(0, 6, -6), Vector3.zero(), Vector3.axisPY());
    sun.castShadow = true;
    sun.shadow.applyQualityPreset('character-small');
    sun.intensity = Math.PI;
    placeCamera(camera, new Vector3(0, 7, -0.49), new Vector3(0, 0, -0.5));
  }
};

/** Shadows of glass through the filters of the shadow map */
export const openPBRTransmissionShadowModes: VisualScene = {
  name: 'openpbr-transmission-shadow-modes',
  description:
    'A clear, a tinted and an opaque sheet above a floor, in the light of a point light in the top row and of a spot light in the bottom one, by the kind of shadow map: hard, pcf, pcss, vsm, esm. Pins that the first three let as much light through and do not show the pattern the shadow of glass is drawn in, and that the last two, which have no partial shadows, give glass a solid one.',
  setup({ scene, camera }) {
    bareScene(scene);
    scene.env.light.type = 'constant';
    scene.env.light.ambientColor = new Vector4(0.1, 0.1, 0.1, 1);
    matteFloor(scene, 0);
    (['hard', 'pcf', 'pcss', 'vsm', 'esm'] as const).forEach((mode, i) =>
      [0, 1].forEach((row) => {
        const x = (i - 2) * 2;
        const z = row ? 1.2 : -1.6;
        [
          { transmissionColor: new Vector3(0.85, 0.85, 0.85) },
          { transmissionColor: new Vector3(0.45, 0.45, 0.45) },
          { transmissionWeight: 0 }
        ].forEach((params, k) =>
          glassPane(scene, 0.36, new Vector3(x + (k - 1) * 0.45, 0.4, z - 0.4), true, {
            ...params,
            geometryThinWalled: true
          })
        );
        const light: PunctualLight = row ? new SpotLight(scene) : new PointLight(scene);
        if (light instanceof SpotLight) {
          light.lookAt(new Vector3(x, 2, z - 2), new Vector3(x, 0, z), Vector3.axisPY());
          light.cutoff = Math.cos(Math.PI / 7);
          light.range = 6;
        } else {
          light.position.setXYZ(x, 1.4, z - 1.2);
          (light as PointLight).range = 2.4;
        }
        light.intensity = row ? 14 : 5;
        light.castShadow = true;
        light.shadow.mode = mode;
        // The default leaves stripes of its own shadow on a floor at this angle to a spot light
        light.shadow.normalBias = 3;
      })
    );
    placeCamera(camera, new Vector3(0, 9, 0.01), Vector3.zero());
  }
};

/** The sun through the filter that takes single samples of the shadow map */
export const openPBRTransmissionShadowSunPCSS: VisualScene = {
  name: 'openpbr-transmission-shadow-sun-pcss',
  description:
    'Sheets and balls of clear, tinted and opaque material above a floor in the sun, with pcss shadows in two cascades. Pins that the shadow of glass is even, with no grain and no mesh in it.',
  setup({ scene, camera }) {
    bareScene(scene);
    scene.env.light.type = 'constant';
    scene.env.light.ambientColor = new Vector4(0.1, 0.1, 0.1, 1);
    matteFloor(scene, 0);
    [
      { transmissionColor: new Vector3(0.85, 0.85, 0.85) },
      { transmissionColor: new Vector3(0.45, 0.45, 0.45) },
      { transmissionWeight: 0 }
    ].forEach((params, i) => {
      const x = (i - 1) * 1.5;
      glassPane(scene, 0.9, new Vector3(x, 0.8, -1.4), true, { ...params, geometryThinWalled: true });
      const ball = new Mesh(
        scene,
        new SphereShape({ radius: 0.45 }),
        openPBR({
          albedoColor: BLACK,
          specularRoughness: 0,
          transmissionWeight: 1,
          geometryThickness: 0.9,
          ...params
        })
      );
      ball.position.setXYZ(x, 0.8, 0.9);
    });
    const sun = new DirectionalLight(scene);
    sun.lookAt(new Vector3(2, 6, -6), Vector3.zero(), Vector3.axisPY());
    sun.castShadow = true;
    sun.shadow.mode = 'pcss';
    sun.shadow.shadowMapSize = 1024;
    sun.shadow.numShadowCascades = 2;
    sun.shadow.shadowDistance = 20;
    sun.intensity = Math.PI;
    placeCamera(camera, new Vector3(0, 6, 3.4), new Vector3(0, 0, 0.4));
  }
};
