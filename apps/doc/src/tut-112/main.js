import { Vector3, Vector4 } from '@zephyr3d/base';
import {
  Scene,
  Application,
  OrbitCameraController,
  PerspectiveCamera,
  DirectionalLight,
  Mesh,
  SphereShape,
  OpenPBRMaterial,
  PBRMetallicRoughnessMaterial,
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

// Each ball is one surface. The slider with its name changes the property that
// matters the most for it
function createGold(roughness) {
  // #region metal
  const material = new OpenPBRMaterial();
  // What a metal reflects straight on
  material.albedoColor = new Vector4(1, 0.71, 0.29, 1);
  material.baseMetalness = 1;
  // Rough metal stays about as bright as polished metal
  material.specularRoughness = roughness;
  // #endregion metal
  return material;
}

function createBrushedSteel(direction) {
  // #region brushed
  const material = new OpenPBRMaterial();
  material.albedoColor = new Vector4(0.53, 0.51, 0.47, 1);
  // Steel brightens less towards its edges than most metals
  material.specularColor = new Vector3(0.8, 0.8, 0.82);
  material.baseMetalness = 1;
  material.specularRoughness = 0.4;
  // Draw the highlights out along one direction, across the brush strokes
  material.specularRoughnessAnisotropy = 0.85;
  material.anisotropyDirection = direction;
  // #endregion brushed
  return material;
}

function createClay(diffuseRoughness) {
  // #region clay
  const material = new OpenPBRMaterial();
  material.albedoColor = new Vector4(0.62, 0.32, 0.2, 1);
  // 0 falls off into the shadow like paper does, 1 looks flat and dusty
  material.baseDiffuseRoughness = diffuseRoughness;
  material.specularRoughness = 0.9;
  // #endregion clay
  return material;
}

function createCarPaint(coat) {
  // #region coat
  const material = new OpenPBRMaterial();
  // The paint below: coarse metal flakes
  material.albedoColor = new Vector4(0.55, 0.03, 0.03, 1);
  material.baseMetalness = 0.7;
  material.specularRoughness = 0.5;
  // The lacquer on top, with a sharp reflection of its own. It makes the paint
  // below darker and richer
  material.coatWeight = coat;
  material.coatRoughness = 0.03;
  // #endregion coat
  return material;
}

function createVelvet(fuzzRoughness) {
  // #region fuzz
  const material = new OpenPBRMaterial();
  material.albedoColor = new Vector4(0.1, 0.01, 0.04, 1);
  material.specularRoughness = 0.8;
  // Fibers that catch the light along the outline. The cloth below keeps its
  // own dark color
  material.fuzzWeight = 1;
  material.fuzzColor = new Vector3(0.85, 0.35, 0.5);
  material.fuzzRoughness = fuzzRoughness;
  // #endregion fuzz
  return material;
}

function createTemperedSteel(thickness) {
  // #region film
  const material = new OpenPBRMaterial();
  material.albedoColor = new Vector4(0.53, 0.51, 0.47, 1);
  material.baseMetalness = 1;
  material.specularRoughness = 0.25;
  // The layer of oxide that heat leaves on steel. Its thickness, in
  // micrometers, picks the color
  material.thinFilmWeight = 1;
  material.thinFilmIor = 2.4;
  material.thinFilmThickness = thickness;
  // #endregion film
  return material;
}

// The closest the glTF material gets to the same surface
function createClassic(surface, value) {
  const open = surface.create(value);
  const material = new PBRMetallicRoughnessMaterial();
  material.albedoColor = open.albedoColor;
  material.metallic = open.baseMetalness;
  material.roughness = open.specularRoughness;
  material.anisotropy = open.specularRoughnessAnisotropy;
  material.anisotropyDirection = open.anisotropyDirection;
  if (open.coatWeight > 0) {
    material.clearcoat = true;
    material.clearcoatIntensity = open.coatWeight;
    material.clearcoatRoughnessFactor = open.coatRoughness;
  }
  if (open.fuzzWeight > 0) {
    material.sheen = true;
    material.sheenColorFactor = new Vector3(open.fuzzColor.x, open.fuzzColor.y, open.fuzzColor.z);
    material.sheenRoughnessFactor = open.fuzzRoughness;
  }
  if (open.thinFilmWeight > 0) {
    material.iridescence = true;
    material.iridescenceFactor = open.thinFilmWeight;
    material.iridescenceIor = open.thinFilmIor;
    // In nanometers
    material.iridescenceThicknessMin = open.thinFilmThickness * 1000;
    material.iridescenceThicknessMax = open.thinFilmThickness * 1000;
  }
  return material;
}

const SURFACES = [
  { id: 'gold', create: createGold, x: -1, y: 1 },
  { id: 'steel', create: createBrushedSteel, x: 0, y: 1 },
  { id: 'clay', create: createClay, x: 1, y: 1 },
  { id: 'paint', create: createCarPaint, x: -1, y: 0 },
  { id: 'velvet', create: createVelvet, x: 0, y: 0 },
  { id: 'film', create: createTemperedSteel, x: 1, y: 0 }
];

myApp.ready().then(async () => {
  const scene = new Scene();

  // #region environment
  // Metals and varnish show what is around them, so the surroundings decide
  // how they look: an HDR panorama gives them bright and dark parts to reflect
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
  // #endregion environment

  // A light from where the sun is in the panorama. It can be moved, to see how
  // each surface responds
  const light = new DirectionalLight(scene);
  light.intensity = 4;

  const sphere = new SphereShape({ radius: 0.46, verticalDetail: 48, horizonalDetail: 96 });
  for (const surface of SURFACES) {
    surface.mesh = new Mesh(scene, sphere);
    surface.mesh.position.setXYZ(surface.x, surface.y, 0);
  }

  const camera = new PerspectiveCamera(scene, Math.PI / 4, 0.1, 100);
  // Left of the balls, which leaves room for the panel
  const center = new Vector3(-0.95, 0.5, 0);
  camera.lookAt(new Vector3(-0.95, 0.5, 4.6), center, Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center });
  camera.TAA = true;
  scene.mainCamera = camera;
  getInput().use(camera.handleEvent, camera);

  // UI
  /** @type {HTMLInputElement} */
  const classicCheck = document.querySelector('#classic-check');
  /** @type {HTMLInputElement} */
  const lightRange = document.querySelector('#light-range');

  function applySurface(surface) {
    const value = Number(surface.range.value);
    surface.mesh.material = classicCheck.checked ? createClassic(surface, value) : surface.create(value);
    document.querySelector(`#${surface.id}-value`).textContent = value.toFixed(surface.digits);
  }
  function applyLight() {
    const angle = (Number(lightRange.value) * Math.PI) / 180;
    light.lookAt(new Vector3(Math.sin(angle), 1.32, Math.cos(angle)), Vector3.zero(), Vector3.axisPY());
    document.querySelector('#light-value').textContent = `${lightRange.value}°`;
  }
  for (const surface of SURFACES) {
    surface.range = document.querySelector(`#${surface.id}-range`);
    surface.digits = (surface.range.step.split('.')[1] ?? '').length;
    surface.range.addEventListener('input', () => applySurface(surface));
    applySurface(surface);
  }
  classicCheck.addEventListener('change', () => SURFACES.forEach(applySurface));
  lightRange.addEventListener('input', applyLight);
  applyLight();

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
