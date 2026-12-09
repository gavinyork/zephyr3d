import { Vector3, Vector4 } from '@zephyr3d/base';
import {
  Scene,
  Application,
  OrbitCameraController,
  PerspectiveCamera,
  DirectionalLight,
  Mesh,
  PlaneShape,
  BoxShape,
  SphereShape,
  CylinderShape,
  TorusShape,
  PBRMetallicRoughnessMaterial,
  getInput,
  getEngine
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

// Screen-space reflections work on every backend.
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

function pbr(r, g, b, metallic, roughness) {
  const material = new PBRMetallicRoughnessMaterial();
  material.albedoColor = new Vector4(r, g, b, 1);
  material.metallic = metallic;
  material.roughness = roughness;
  return material;
}

myApp.ready().then(function () {
  const scene = new Scene();
  // #region environment
  // SSR stands in for the environment's reflection, so the environment light
  // must give one: the scattering sky bakes it into an IBL. Outside the screen,
  // and past the roughness cutoff, surfaces reflect this sky
  scene.env.sky.skyType = 'scatter';
  scene.env.sky.cloudMode = 'procedural';
  scene.env.sky.fogType = 'none';
  scene.env.light.type = 'ibl';
  // #endregion environment

  const sun = new DirectionalLight(scene);
  sun.rotation.fromEulerAngle(-Math.PI / 5, Math.PI / 3, 0);
  sun.castShadow = true;

  // A dark, smooth floor: what it reflects is easy to see. Its roughness is
  // driven by the panel
  const floorMaterial = pbr(0.06, 0.06, 0.07, 0, 0.08);
  new Mesh(scene, new PlaneShape({ size: 60 }), floorMaterial);

  // Objects standing on the floor, for it to reflect
  function place(shape, material, x, y, z) {
    const mesh = new Mesh(scene, shape, material);
    mesh.position.setXYZ(x, y, z);
    // The sun's shadow map covers the casters registered here; without any it
    // spreads over the whole scene, floor included, and the shadows blur
    sun.shadow.shadowRegion.addStaticCaster(mesh);
    return mesh;
  }
  const box = new BoxShape({ size: 1.6, anchorY: 0 });
  const tallBox = new BoxShape({ sizeX: 1.2, sizeY: 4, sizeZ: 1.2, anchorY: 0 });
  const sphere = new SphereShape({ radius: 1, verticalDetail: 32, horizonalDetail: 64 });
  const column = new CylinderShape({ topRadius: 0.35, bottomRadius: 0.35, height: 5, radialDetail: 32 });
  place(box, pbr(0.8, 0.12, 0.1, 0, 0.5), -4, 0, -1);
  place(tallBox, pbr(0.9, 0.75, 0.2, 0, 0.6), -1.5, 0, -4);
  place(sphere, pbr(1, 0.78, 0.35, 1, 0.2), 1.5, 1, -1.5);
  place(sphere, pbr(0.9, 0.9, 0.9, 0, 0.4), 4.5, 1, -3.5);
  place(box, pbr(0.15, 0.45, 0.9, 0, 0.5), 3.5, 0, 1);
  // Glowing columns read clearly in a reflection, even on a dim floor
  for (const [x, z, color] of [
    [-6.5, -5, new Vector3(0.2, 0.8, 1)],
    [6.5, -6, new Vector3(1, 0.3, 0.7)]
  ]) {
    const material = pbr(0.05, 0.05, 0.05, 0, 0.5);
    material.emissiveColor = color;
    material.emissiveStrength = 4;
    place(column, material, x, 0, z);
  }
  // A turning ring: reflections follow moving objects frame by frame
  const ring = new Mesh(
    scene,
    new TorusShape({ outerRadius: 1.1, innerRadius: 0.3, numSlices: 64, numSegments: 32 }),
    pbr(0.95, 0.95, 0.95, 1, 0.1)
  );
  ring.position.setXYZ(-1, 1.5, 2);
  // Its bounds change as it turns: a dynamic caster keeps the shadow region
  // following them
  sun.shadow.shadowRegion.addDynamicCaster(ring);

  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 500);
  const center = new Vector3(0, 1, -1.5);
  // A low view: a floor shows the most of its reflection at a grazing angle
  camera.lookAt(new Vector3(0, 2.2, 11), center, Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center });
  // #region camera
  camera.SSR = true;
  // SSR's temporal accumulation removes the noise of its rays from frame to
  // frame; TAA removes what is left
  camera.TAA = true;
  // #endregion camera
  scene.mainCamera = camera;
  getInput().use(camera.handleEvent, camera);

  // UI
  /** @type {HTMLInputElement} */
  const ssrCheck = document.querySelector('#ssr-check');
  /** @type {HTMLInputElement} */
  const roughnessRange = document.querySelector('#roughness-range');
  /** @type {HTMLInputElement} */
  const maxRoughnessRange = document.querySelector('#max-roughness-range');
  /** @type {HTMLInputElement} */
  const receiveCheck = document.querySelector('#receive-check');
  /** @type {HTMLInputElement} */
  const halfResCheck = document.querySelector('#halfres-check');
  /** @type {HTMLInputElement} */
  const temporalCheck = document.querySelector('#temporal-check');

  roughnessRange.value = String(floorMaterial.roughness);
  maxRoughnessRange.value = String(camera.ssrMaxRoughness);
  halfResCheck.checked = camera.ssrHalfResolution;
  temporalCheck.checked = camera.ssrTemporal;

  function apply() {
    // #region controls
    camera.SSR = ssrCheck.checked;
    floorMaterial.roughness = Number(roughnessRange.value);
    // Surfaces rougher than this keep the environment's reflection; SSR hands
    // over to it over the 0.1 of roughness below
    camera.ssrMaxRoughness = Number(maxRoughnessRange.value);
    // Off, the floor keeps the environment's reflection whatever the camera says
    floorMaterial.receiveSSR = receiveCheck.checked;
    // One ray per 2x2 pixels, the tracing pixel changing every frame
    camera.ssrHalfResolution = halfResCheck.checked;
    camera.ssrTemporal = temporalCheck.checked;
    // #endregion controls
    document.querySelector('#roughness-value').textContent = floorMaterial.roughness.toFixed(2);
    document.querySelector('#max-roughness-value').textContent = camera.ssrMaxRoughness.toFixed(2);
  }
  for (const control of [ssrCheck, receiveCheck, halfResCheck, temporalCheck]) {
    control.addEventListener('change', apply);
  }
  for (const control of [roughnessRange, maxRoughnessRange]) {
    control.addEventListener('input', apply);
  }
  apply();

  // #region caps
  // Firefox's WebGPU replays render bundles without the stencil reference that
  // marks the surfaces receiving SSR, so the reflections would not show there
  if (!myApp.device.getDeviceCaps().miscCaps.supportRenderBundleStencilReference) {
    ssrCheck.checked = false;
    ssrCheck.disabled = true;
    apply();
    document.querySelector('#caps-note').hidden = false;
  }
  // #endregion caps

  myApp.on('tick', function () {
    // Stood up, then turned about the vertical
    ring.rotation.fromEulerAngle(Math.PI / 2, myApp.device.frameInfo.elapsedOverall * 0.0006, 0);
  });

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
