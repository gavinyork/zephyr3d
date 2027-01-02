import { Vector3, Vector4 } from '@zephyr3d/base';
import {
  Scene,
  Application,
  OrbitCameraController,
  PerspectiveCamera,
  DirectionalLight,
  Mesh,
  BoxShape,
  CylinderShape,
  SphereShape,
  OpenPBRMaterial,
  panoramaToCubemap,
  getInput,
  getEngine
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

// The material works on every backend.
// ?backend=webgl2 or ?backend=webgpu forces a backend.
async function resolveBackend() {
  const forced = new URLSearchParams(location.search).get('backend');
  if (forced === 'webgl2') {
    return backendWebGL2;
  }
  if (forced === 'webgpu') {
    return backendWebGPU;
  }
  return (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2;
}

const myApp = new Application({
  backend: await resolveBackend(),
  canvas: document.querySelector('#my-canvas')
});

// Each piece is one kind of glass or liquid. The slider with its name changes the
// property that matters the most for it
function createClearGlass(thickness) {
  // #region clear
  const material = new OpenPBRMaterial();
  // No blending: blendMode stays 'none'
  material.transmissionWeight = 1;
  material.specularRoughness = 0;
  // The diameter of the ball. At 0 nothing behind it is bent
  material.geometryThickness = thickness;
  // #endregion clear
  return material;
}

function createFrostedGlass(roughness) {
  // #region frosted
  const material = new OpenPBRMaterial();
  material.transmissionWeight = 1;
  // Blurs what is behind, the more the further away it is
  material.specularRoughness = roughness;
  material.geometryThickness = 0.06;
  // #endregion frosted
  return material;
}

function createCrystal(dispersion) {
  // #region crystal
  const material = new OpenPBRMaterial();
  material.transmissionWeight = 1;
  material.specularRoughness = 0;
  material.specularIor = 1.6;
  material.geometryThickness = 0.8;
  // Bends blue more than red, which gives sharp edges behind it colored fringes
  material.transmissionDispersionScale = dispersion;
  material.transmissionDispersionAbbeNumber = 20;
  // #endregion crystal
  return material;
}

function createTea(depth) {
  // #region tea
  const material = new OpenPBRMaterial();
  material.transmissionWeight = 1;
  material.specularRoughness = 0;
  material.specularIor = 1.33;
  // The color after this much of the liquid. It is paler where there is less of
  // it and deeper where there is more
  material.transmissionColor = new Vector3(0.8, 0.35, 0.06);
  material.transmissionDepth = depth;
  material.geometryThickness = 0.7;
  // #endregion tea
  return material;
}

function createOpal(cloudiness) {
  // #region opal
  const material = new OpenPBRMaterial();
  material.transmissionWeight = 1;
  material.specularRoughness = 0.2;
  material.transmissionColor = new Vector3(0.8, 0.93, 0.84);
  material.transmissionDepth = 0.25;
  // From clear to milky, in this color
  material.transmissionScatter = new Vector3(0.7 * cloudiness, 0.85 * cloudiness, 0.75 * cloudiness);
  material.geometryThickness = 0.8;
  // #endregion opal
  return material;
}

function createBubble(film) {
  // #region bubble
  const material = new OpenPBRMaterial();
  material.transmissionWeight = 1;
  material.specularRoughness = 0;
  // A skin with air on both sides instead of a solid ball
  material.geometryThinWalled = true;
  // Nothing but a film of soapy water, as thick as this in micrometers
  material.specularIor = 1;
  material.thinFilmWeight = 1;
  material.thinFilmIor = 1.33;
  material.thinFilmThickness = film;
  // #endregion bubble
  return material;
}

const SHELF_HEIGHT = 1.2;

myApp.ready().then(async () => {
  const scene = new Scene();

  // Glass shows what is around it, as metal does
  const resourceManager = getEngine().resourceManager;
  /** @type {import('@zephyr3d/device').Texture2D} */
  const panorama = await resourceManager.fetchTexture(
    'https://cdn.zephyr3d.org/doc/assets/images/Wide_Street.hdr'
  );
  const skyMap = myApp.device.createCubeTexture('rgba16f', 512);
  await panoramaToCubemap(panorama, skyMap);
  scene.env.sky.skyType = 'skybox';
  scene.env.sky.skyboxTexture = skyMap;
  scene.env.sky.fogType = 'none';
  scene.env.light.type = 'ibl';

  // #region light
  const light = new DirectionalLight(scene);
  light.intensity = 4;
  light.castShadow = true;
  // Glass casts a pale shadow with 'hard', 'pcf' and 'pcss', and a solid one with
  // 'vsm' and 'esm'
  light.shadow.mode = 'pcf';
  light.shadow.shadowMapSize = 2048;
  // #endregion light

  function addMesh(shape, material, x, y, z) {
    const mesh = new Mesh(scene, shape, material);
    mesh.position.setXYZ(x, y, z);
    light.shadow.shadowRegion.addStaticCaster(mesh);
    return mesh;
  }
  function addSolid(shape, color, x, y, z) {
    const material = new OpenPBRMaterial();
    material.albedoColor = new Vector4(color[0], color[1], color[2], 1);
    material.specularRoughness = 0.6;
    return addMesh(shape, material, x, y, z);
  }

  const ball = new SphereShape({ radius: 0.4, verticalDetail: 48, horizonalDetail: 96 });
  const pieces = [
    { id: 'clear', create: createClearGlass, shape: ball, x: -1.1, shelf: 1 },
    {
      id: 'frosted',
      create: createFrostedGlass,
      shape: new BoxShape({ sizeX: 0.8, sizeY: 0.8, sizeZ: 0.06 }),
      x: 0,
      shelf: 1
    },
    { id: 'crystal', create: createCrystal, shape: ball, x: 1.1, shelf: 1 },
    {
      id: 'tea',
      create: createTea,
      shape: new CylinderShape({
        topRadius: 0.35,
        bottomRadius: 0.35,
        height: 0.8,
        radialDetail: 64,
        anchor: 0.5
      }),
      x: -1.1,
      shelf: 0
    },
    { id: 'opal', create: createOpal, shape: ball, x: 0, shelf: 0 },
    { id: 'bubble', create: createBubble, shape: ball, x: 1.1, shelf: 0 }
  ];

  // Two shelves, each with bars right behind the glass and others far behind it
  const board = new BoxShape({ sizeX: 3.5, sizeY: 0.05, sizeZ: 2.6 });
  const bar = new BoxShape({ sizeX: 0.07, sizeY: 0.9, sizeZ: 0.07 });
  const colors = [
    [0.8, 0.78, 0.72],
    [0.7, 0.07, 0.05],
    [0.05, 0.2, 0.55]
  ];
  for (let shelf = 0; shelf < 2; shelf++) {
    const floor = shelf * SHELF_HEIGHT - 0.4;
    addSolid(board, [0.5, 0.47, 0.42], 0, floor - 0.025, -0.75);
    for (let i = 0; i < 17; i++) {
      addSolid(bar, colors[i % 3], (i - 8) * 0.2, floor + 0.45, i % 2 ? -0.5 : -1.9);
    }
  }
  for (const piece of pieces) {
    piece.mesh = addMesh(piece.shape, null, piece.x, piece.shelf * SHELF_HEIGHT, 0);
  }

  const camera = new PerspectiveCamera(scene, Math.PI / 4, 0.1, 100);
  // Left of the shelves, which leaves room for the panel
  const center = new Vector3(-0.65, 0.55, -0.3);
  camera.lookAt(new Vector3(-0.65, 1.1, 4.1), center, Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center });
  camera.TAA = true;
  scene.mainCamera = camera;
  getInput().use(camera.handleEvent, camera);

  // UI
  /** @type {HTMLInputElement} */
  const lightRange = document.querySelector('#light-range');

  function applyPiece(piece) {
    const value = Number(piece.range.value);
    piece.mesh.material = piece.create(value);
    document.querySelector(`#${piece.id}-value`).textContent = value.toFixed(2);
  }
  function applyLight() {
    const angle = (Number(lightRange.value) * Math.PI) / 180;
    light.lookAt(new Vector3(Math.sin(angle), 0.75, Math.cos(angle)), Vector3.zero(), Vector3.axisPY());
    document.querySelector('#light-value').textContent = `${lightRange.value}°`;
  }
  for (const piece of pieces) {
    piece.range = document.querySelector(`#${piece.id}-range`);
    piece.range.addEventListener('input', () => applyPiece(piece));
    applyPiece(piece);
  }
  lightRange.addEventListener('input', applyLight);
  applyLight();

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
