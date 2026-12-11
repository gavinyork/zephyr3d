import { Vector3, Vector4 } from '@zephyr3d/base';
import {
  Scene,
  Application,
  OrbitCameraController,
  PerspectiveCamera,
  DirectionalLight,
  Mesh,
  PlaneShape,
  SphereShape,
  PBRMetallicRoughnessMaterial,
  getInput,
  getEngine
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

// Tone mapping works on every backend.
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

// Saturated hues: tone mapping curves differ most on bright, saturated colors
const HUES = [
  new Vector3(1, 0.05, 0.02),
  new Vector3(1, 0.45, 0.02),
  new Vector3(0.9, 0.85, 0.05),
  new Vector3(0.05, 0.9, 0.15),
  new Vector3(0.05, 0.35, 1),
  new Vector3(0.7, 0.05, 1)
];

myApp.ready().then(function () {
  const scene = new Scene();
  scene.env.sky.skyType = 'scatter';

  const sun = new DirectionalLight(scene);
  sun.rotation.fromEulerAngle(-Math.PI / 4, Math.PI / 5, 0);
  sun.castShadow = true;

  const floorMaterial = new PBRMetallicRoughnessMaterial();
  floorMaterial.albedoColor = new Vector4(0.5, 0.5, 0.5, 1);
  // PBR materials are metallic by default, as in glTF
  floorMaterial.metallic = 0;
  floorMaterial.roughness = 0.9;
  new Mesh(scene, new PlaneShape({ size: 40 }), floorMaterial);

  const sphere = new SphereShape({ radius: 0.8, verticalDetail: 32, horizonalDetail: 64 });
  function addSphere(material, x, z) {
    const mesh = new Mesh(scene, sphere, material);
    mesh.position.setXYZ(x, 0.8, z);
    // The sun's shadow map covers the casters registered here; without any it
    // spreads over the whole scene, floor included, and the shadows blur
    sun.shadow.shadowRegion.addStaticCaster(mesh);
  }
  HUES.forEach((hue, i) => {
    const x = (i - (HUES.length - 1) / 2) * 2;
    // Front row: lit by the sun, as bright as a surface gets
    const lit = new PBRMetallicRoughnessMaterial();
    lit.albedoColor = new Vector4(hue.x, hue.y, hue.z, 1);
    lit.metallic = 0;
    lit.roughness = 0.45;
    addSphere(lit, x, 1.5);
    // Back row: glowing well past what the display shows, the way lamps,
    // neon and fire do. Without tone mapping each channel is cut at 1 on its
    // own, so green and blue both come out cyan
    const glow = new PBRMetallicRoughnessMaterial();
    glow.albedoColor = new Vector4(0, 0, 0, 1);
    glow.emissiveColor = hue;
    glow.emissiveStrength = 8;
    addSphere(glow, x, -1.5);
  });

  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 500);
  const center = new Vector3(0, 0.8, 0);
  camera.lookAt(new Vector3(0, 4, 10), center, Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center });
  scene.mainCamera = camera;
  getInput().use(camera.handleEvent, camera);

  // UI
  /** @type {HTMLSelectElement} */
  const operatorSelect = document.querySelector('#operator-select');
  /** @type {HTMLInputElement} */
  const exposureRange = document.querySelector('#exposure-range');
  /** @type {HTMLInputElement} */
  const temperatureRange = document.querySelector('#temperature-range');
  /** @type {HTMLInputElement} */
  const tintRange = document.querySelector('#tint-range');

  function apply() {
    // #region controls
    const operator = operatorSelect.value;
    camera.toneMap = operator !== 'off';
    if (camera.toneMap) {
      // 'aces', 'agx' or 'neutral'
      camera.toneMapOperator = /** @type {import('@zephyr3d/scene').ToneMapOperator} */ (operator);
    }
    // A multiplier on the scene before the curve; the slider is in stops
    camera.toneMapExposure = Math.pow(2, Number(exposureRange.value));
    // The color temperature that shows as white: below 6500 the image cools,
    // above it warms
    camera.whiteBalanceTemperature = Number(temperatureRange.value);
    // Positive adds magenta, negative adds green
    camera.whiteBalanceTint = Number(tintRange.value);
    // #endregion controls
    for (const control of [exposureRange, temperatureRange, tintRange]) {
      control.disabled = !camera.toneMap;
    }
    document.querySelector('#exposure-value').textContent =
      `${Number(exposureRange.value) > 0 ? '+' : ''}${Number(exposureRange.value).toFixed(1)}`;
    document.querySelector('#temperature-value').textContent = `${camera.whiteBalanceTemperature} K`;
    document.querySelector('#tint-value').textContent = camera.whiteBalanceTint.toFixed(2);
  }
  operatorSelect.addEventListener('change', apply);
  for (const control of [exposureRange, temperatureRange, tintRange]) {
    control.addEventListener('input', apply);
  }
  apply();

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
