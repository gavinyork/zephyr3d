import { Vector3, Vector4 } from '@zephyr3d/base';
import type { PerspectiveCamera, Scene } from '@zephyr3d/scene';
import { BoxShape, Mesh, PlaneShape, SphereShape, UnlitMaterial } from '@zephyr3d/scene';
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
