import { Matrix4x4, Vector3, Vector4 } from '@zephyr3d/base';
import {
  Scene,
  Application,
  OrbitCameraController,
  PerspectiveCamera,
  DirectionalLight,
  Mesh,
  PlaneShape,
  SphereShape,
  CylinderShape,
  TorusShape,
  PBRMetallicRoughnessMaterial,
  getInput,
  getEngine
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

// TAA and the reduced render resolution work on every backend.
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

// Floor tiles drawn with the canvas API: a fine pattern that turns to moire
// and crawls in the distance unless something averages it
function createTileTexture() {
  const size = 256;
  const cells = 8;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const cell = size / cells;
  for (let y = 0; y < cells; y++) {
    for (let x = 0; x < cells; x++) {
      ctx.fillStyle = (x + y) % 2 ? '#a49b8c' : '#5e5850';
      ctx.fillRect(x * cell, y * cell, cell, cell);
    }
  }
  // Colors, so the texture is created as sRGB. Mipmaps are generated
  return myApp.device.createTexture2DFromImage(canvas, true);
}

myApp.ready().then(function () {
  const scene = new Scene();
  scene.env.sky.skyType = 'scatter';
  scene.env.sky.fogType = 'none';

  // A low sun ahead of the camera, so the polished rails catch it
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(0.35, 0.45, -1), Vector3.zero(), Vector3.axisPY());
  sun.castShadow = true;
  sun.shadow.numShadowCascades = 4;
  sun.shadow.shadowCaching = true;
  sun.shadow.shadowDistance = 100;
  sun.shadow.pcfKernelSize = 3;

  const floorMaterial = pbr(1, 1, 1, 0, 0.7);
  floorMaterial.albedoTexture = createTileTexture();
  floorMaterial.albedoTextureSampler = myApp.device.createSampler({
    addressU: 'repeat',
    addressV: 'repeat',
    magFilter: 'linear',
    minFilter: 'linear',
    mipFilter: 'linear'
  });
  // 60 repeats over 120 m: a tile every 25 cm
  floorMaterial.albedoTexCoordMatrix = Matrix4x4.scaling(new Vector3(60, 60, 1));
  new Mesh(scene, new PlaneShape({ size: 120 }), floorMaterial);

  function place(shape, material, x, y, z, rotateX = 0) {
    const mesh = new Mesh(scene, shape, material);
    mesh.position.setXYZ(x, y, z);
    mesh.rotation.fromEulerAngle(rotateX, 0, 0);
    // The sun's shadow map covers the casters registered here; without any it
    // spreads over the whole scene, floor included, and the shadows blur.
    // A static caster's bounds are taken now, so it is placed first
    sun.shadow.shadowRegion.addStaticCaster(mesh);
  }
  // Two fences running off into the distance: posts, polished rails and
  // polished knobs. Far away they are thinner than a pixel
  const paint = pbr(0.85, 0.85, 0.82, 0, 0.5);
  const chrome = pbr(0.95, 0.95, 0.95, 1, 0.12);
  const post = new CylinderShape({ topRadius: 0.04, bottomRadius: 0.04, height: 1.2 });
  const knob = new SphereShape({ radius: 0.07 });
  const rail = new CylinderShape({ topRadius: 0.025, bottomRadius: 0.025, height: 60, anchor: 0.5 });
  for (const x of [-3, 3]) {
    for (let z = 8; z >= -50; z -= 2) {
      place(post, paint, x, 0, z);
      place(knob, chrome, x, 1.25, z);
    }
    for (const y of [0.55, 1.05]) {
      // Laid along the fence: the cylinder's axis turned from Y to Z
      place(rail, chrome, x, y, -21, Math.PI / 2);
    }
  }
  // A turning ring, for motion
  const ring = new Mesh(
    scene,
    new TorusShape({ outerRadius: 1.1, innerRadius: 0.3, numSlices: 64, numSegments: 32 }),
    pbr(0.9, 0.35, 0.1, 0, 0.4)
  );
  ring.position.setXYZ(0, 1.5, -4);
  // Its bounds change as it turns: a dynamic caster keeps the shadow region
  // following them
  sun.shadow.shadowRegion.addDynamicCaster(ring);

  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 500);
  const center = new Vector3(0, 1.2, -4);
  camera.lookAt(new Vector3(1.2, 2, 8), center, Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center });
  scene.mainCamera = camera;
  getInput().use(camera.handleEvent, camera);

  // UI
  /** @type {HTMLInputElement} */
  const taaCheck = document.querySelector('#taa-check');
  /** @type {HTMLInputElement} */
  const scaleRange = document.querySelector('#scale-range');
  /** @type {HTMLInputElement} */
  const specularCheck = document.querySelector('#specular-check');
  /** @type {HTMLSelectElement} */
  const debugSelect = document.querySelector('#debug-select');

  let shownResolution = '';
  function showResolution() {
    // The output is the drawing buffer here, as the camera has no viewport
    const width = myApp.device.getDrawingBufferWidth();
    const height = myApp.device.getDrawingBufferHeight();
    const scale = camera.resolutionScale;
    const text = `${Math.round(width * scale)}×${Math.round(height * scale)} → ${width}×${height}`;
    if (text !== shownResolution) {
      shownResolution = text;
      document.querySelector('#scale-value').textContent = scale.toFixed(2);
      document.querySelector('#scale-info').textContent = text;
    }
  }
  function apply() {
    // #region taa
    camera.TAA = taaCheck.checked;
    // #endregion taa
    // #region resolution
    // Render at this fraction of the output's width and height. TAA builds the
    // output resolution back from the jittered frames; without it the image is
    // stretched
    camera.resolutionScale = Number(scaleRange.value);
    // #endregion resolution
    // #region specular
    // Raises the roughness where the surface curves faster than a pixel can
    // show, so highlights on the rails and knobs stop sparkling. On for new
    // materials
    chrome.specularAntiAliasing = specularCheck.checked;
    // #endregion specular
    // #region debug
    // 0 is the image itself; the others show what the TAA resolve works with
    camera.TAADebug = Number(debugSelect.value);
    // #endregion debug
    debugSelect.disabled = !camera.TAA;
    showResolution();
  }
  for (const control of [taaCheck, specularCheck, debugSelect]) {
    control.addEventListener('change', apply);
  }
  scaleRange.addEventListener('input', apply);
  specularCheck.checked = chrome.specularAntiAliasing;
  apply();

  myApp.on('tick', function () {
    // Stood up, then turned about the vertical
    ring.rotation.fromEulerAngle(Math.PI / 2, myApp.device.frameInfo.elapsedOverall * 0.0006, 0);
    // The drawing buffer follows the window
    showResolution();
  });

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
