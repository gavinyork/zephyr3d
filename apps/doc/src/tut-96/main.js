import { Vector3, Vector4 } from '@zephyr3d/base';
import {
  Scene,
  Application,
  OrbitCameraController,
  PerspectiveCamera,
  DirectionalLight,
  PointLight,
  Mesh,
  PlaneShape,
  BoxShape,
  SphereShape,
  CylinderShape,
  PBRMetallicRoughnessMaterial,
  Tonemap,
  getInput,
  getEngine
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

// Auto and local exposure work on every backend that renders to half float targets.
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

function pbr(r, g, b, roughness) {
  const material = new PBRMetallicRoughnessMaterial();
  material.albedoColor = new Vector4(r, g, b, 1);
  // PBR materials are metallic by default, as in glTF
  material.metallic = 0;
  material.roughness = roughness;
  return material;
}

// Houses around a square: x, z, width, height, depth
const HOUSES = [
  [-9, -8, 5, 7, 5],
  [-3, -11, 5, 10, 5],
  [3.5, -9, 4, 6, 5],
  [9, -7, 4, 8, 4],
  [-11, 1, 4, 5, 5],
  [11, 2, 4, 4, 6],
  [-6, 9, 5, 4, 4],
  [7, 10, 6, 5, 4]
];
// Street lamps: x, z
const LAMPS = [
  [-4, -3],
  [4, -3],
  [-4, 4],
  [4, 4]
];

myApp.ready().then(function () {
  const scene = new Scene();
  // #region physical
  // Lights in lux and lumen, luminance in cd/m²: the brightness of a view is
  // then an absolute quantity, and perceptual auto exposure can tell a night
  // from a day
  scene.lightingMode = 'physical';
  // #endregion physical
  scene.env.sky.skyType = 'scatter';
  scene.env.sky.cloudMode = 'procedural';
  scene.env.sky.fogType = 'none';

  // The sun, 100,000 lux by default. The atmosphere dims it as it sets
  const sun = new DirectionalLight(scene);
  sun.castShadow = true;
  function setSunElevation(degrees) {
    const e = (degrees * Math.PI) / 180;
    // Setting behind the houses, facing the camera: a backlit view
    sun.lookAt(new Vector3(0, Math.sin(e), -Math.cos(e)), Vector3.zero(), Vector3.axisPY());
  }

  new Mesh(scene, new PlaneShape({ size: 200 }), pbr(0.3, 0.28, 0.25, 0.9));
  function place(shape, material, x, y, z) {
    const mesh = new Mesh(scene, shape, material);
    mesh.position.setXYZ(x, y, z);
    // The sun's shadow map covers the casters registered here; without any it
    // spreads over the whole scene, its 200 m ground included, and the
    // shadows blur
    sun.shadow.shadowRegion.addStaticCaster(mesh);
  }
  const plaster = pbr(0.7, 0.62, 0.5, 0.8);
  for (const [x, z, w, h, d] of HOUSES) {
    place(new BoxShape({ sizeX: w, sizeY: h, sizeZ: d, anchorY: 0 }), plaster, x, 0, z);
  }
  // Street lamps: a 1,500 lumen bulb and a glowing globe each, all that is
  // left to see by at night
  const pole = new CylinderShape({ topRadius: 0.06, bottomRadius: 0.08, height: 3 });
  const poleMaterial = pbr(0.05, 0.05, 0.05, 0.5);
  const globe = new SphereShape({ radius: 0.2 });
  const globeMaterial = pbr(0, 0, 0, 1);
  globeMaterial.emissiveColor = new Vector3(1, 0.75, 0.45);
  globeMaterial.emissiveLuminance = 10000;
  for (const [x, z] of LAMPS) {
    place(pole, poleMaterial, x, 0, z);
    place(globe, globeMaterial, x, 3.2, z);
    const bulb = new PointLight(scene);
    bulb.color = new Vector4(1, 0.75, 0.45, 1);
    bulb.luminousPower = 1500;
    bulb.range = 15;
    bulb.position.setXYZ(x, 3.2, z);
  }

  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 1000);
  const center = new Vector3(0, 3, -3);
  camera.lookAt(new Vector3(0, 2.5, 15), center, Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center });
  scene.mainCamera = camera;
  getInput().use(camera.handleEvent, camera);

  // UI
  /** @type {HTMLInputElement} */
  const sunRange = document.querySelector('#sun-range');
  /** @type {HTMLInputElement} */
  const autoCheck = document.querySelector('#auto-check');
  /** @type {HTMLSelectElement} */
  const modeSelect = document.querySelector('#mode-select');
  /** @type {HTMLInputElement} */
  const curveCheck = document.querySelector('#curve-check');
  /** @type {HTMLInputElement} */
  const highlightRange = document.querySelector('#highlight-range');
  /** @type {HTMLInputElement} */
  const shadowRange = document.querySelector('#shadow-range');

  // Built once and kept, so turning it back on restores it
  const nightCurve = Tonemap.createDefaultAutoExposureCurve();

  function applySun() {
    setSunElevation(Number(sunRange.value));
    document.querySelector('#sun-value').textContent = `${sunRange.value}°`;
  }
  function apply() {
    // #region auto
    // Follow the brightness of the view. The camera's own exposure (Sunny 16
    // by default: f/16, 1/125 s, ISO 100) then only starts the adaptation
    camera.autoExposure = autoCheck.checked;
    // 'perceptual': darker places stay darker, as eyes see them.
    // 'curve': every view to middle grey, then offset by the curve
    camera.autoExposureMode = modeSelect.value;
    // Stops added for the brightness of the view: the default curve darkens
    // dusk and night progressively; null adds nothing
    camera.autoExposureCurve = curveCheck.checked ? nightCurve : null;
    // #endregion auto
    // #region local
    // Local exposure: 1 keeps the contrast between large bright and dark
    // regions, lower values bring bright regions down and lift dark ones
    camera.localExposureHighlightContrast = Number(highlightRange.value);
    camera.localExposureShadowContrast = Number(shadowRange.value);
    // #endregion local
    modeSelect.disabled = curveCheck.disabled = !camera.autoExposure;
    document.querySelector('#highlight-value').textContent = Number(highlightRange.value).toFixed(2);
    document.querySelector('#shadow-value').textContent = Number(shadowRange.value).toFixed(2);
  }
  sunRange.addEventListener('input', applySun);
  for (const button of document.querySelectorAll('[data-sun]')) {
    // A jump of the sun: watch the exposure catch up, faster towards bright
    // than towards dark
    button.addEventListener('click', () => {
      sunRange.value = button.dataset.sun;
      applySun();
    });
  }
  for (const control of [autoCheck, modeSelect, curveCheck]) {
    control.addEventListener('change', apply);
  }
  for (const control of [highlightRange, shadowRange]) {
    control.addEventListener('input', apply);
  }
  highlightRange.value = String(camera.localExposureHighlightContrast);
  shadowRange.value = String(camera.localExposureShadowContrast);
  applySun();
  apply();

  // #region caps
  // Metering and local exposure render to half float targets; a device
  // without them shows the camera's own exposure only
  if (!myApp.device.getDeviceCaps().textureCaps.supportHalfFloatColorBuffer) {
    for (const control of [autoCheck, modeSelect, curveCheck, highlightRange, shadowRange]) {
      control.disabled = true;
    }
    document.querySelector('#caps-note').hidden = false;
  }
  // #endregion caps

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
