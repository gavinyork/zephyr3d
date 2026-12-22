import { Vector3 } from '@zephyr3d/base';
import {
  Scene,
  Application,
  OrbitCameraController,
  PerspectiveCamera,
  Mesh,
  DirectionalLight,
  BoxShape,
  PlaneShape,
  SphereShape,
  TorusShape,
  PBRMetallicRoughnessMaterial,
  getInput,
  getEngine
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';

const myApp = new Application({
  backend: backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

myApp.ready().then(function () {
  const scene = new Scene();

  const dirLight = new DirectionalLight(scene);
  dirLight.rotation.fromEulerAngle(-Math.PI / 4, Math.PI / 4, 0);
  dirLight.castShadow = true;
  dirLight.shadow.mode = 'pcf-opt';

  // Objects resting on the floor and against a wall: ambient occlusion gathers in the creases
  // and contact areas between them
  const material = new PBRMetallicRoughnessMaterial();
  material.metallic = 0.1;
  material.roughness = 0.9;
  function addMesh(shape, x, y, z) {
    const mesh = new Mesh(scene, shape, material);
    mesh.position.setXYZ(x, y, z);
    dirLight.shadow.shadowRegion.addStaticCaster(mesh);
    return mesh;
  }
  new Mesh(scene, new PlaneShape({ size: 60 }), material);
  addMesh(new BoxShape({ sizeX: 30, sizeY: 12, sizeZ: 1 }), 0, 6, -10);
  addMesh(new BoxShape({ size: 8 }), 7, 4, -5.5);
  const stacked = addMesh(new BoxShape({ size: 4 }), 6, 10, -6.5);
  stacked.rotation.fromEulerAngle(0, Math.PI / 6, 0);
  addMesh(new SphereShape({ radius: 3 }), -7, 3, -6.5);
  const torus = addMesh(new TorusShape(), -3, 1.5, 5);
  torus.scale.setXYZ(5, 5, 5);

  // Create camera
  scene.mainCamera = new PerspectiveCamera(scene, Math.PI / 3, 1, 600);
  scene.mainCamera.lookAt(new Vector3(0, 22, 34), new Vector3(0, 3, -3), new Vector3(0, 1, 0));
  scene.mainCamera.controller = new OrbitCameraController();
  scene.mainCamera.TAA = true;
  scene.mainCamera.SSAOOcclusionRadius = 2;
  scene.mainCamera.SSAOIntensity = 1.5;
  scene.mainCamera.SSAOQuality = 'high';

  getInput().use(scene.mainCamera.handleEvent, scene.mainCamera);

  // Toggle SSAO, or show the occlusion term alone, through the UI buttons
  const buttons = {
    off: document.querySelector('#btn-off'),
    on: document.querySelector('#btn-on'),
    ao: document.querySelector('#btn-ao')
  };

  function setMode(mode) {
    scene.mainCamera.SSAO = mode !== 'off';
    scene.mainCamera.SSAODebugView = mode === 'ao';
    for (const [name, button] of Object.entries(buttons)) {
      button.classList.toggle('active', name === mode);
      button.setAttribute('aria-pressed', String(name === mode));
    }
  }

  for (const [name, button] of Object.entries(buttons)) {
    button.addEventListener('click', () => setMode(name));
  }
  setMode('on');

  getEngine().setRenderable(scene, 0);

  myApp.run();
});
