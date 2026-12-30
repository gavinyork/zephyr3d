import { Vector3, Vector4 } from '@zephyr3d/base';
import {
  Application,
  BoxShape,
  CylinderShape,
  DirectionalLight,
  getEngine,
  getInput,
  LocalFogVolume,
  Mesh,
  OrbitCameraController,
  PBRMetallicRoughnessMaterial,
  PerspectiveCamera,
  PlaneShape,
  PointLight,
  Scene,
  SphereShape
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

myApp.ready().then(function () {
  const scene = new Scene();
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 400);
  camera.lookAt(new Vector3(2.6, 1.9, 4.2), new Vector3(-0.8, 1.3, -1.4), Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center: new Vector3(-0.8, 1.3, -1.4) });
  getInput().use(camera.handleEvent, camera);
  scene.mainCamera = camera;

  // A low sun behind the house, shining in through its window
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(-5, 8, -14), Vector3.zero(), Vector3.axisPY());
  sun.color = new Vector4(1, 0.86, 0.68, 1);
  sun.intensity = 8;
  sun.castShadow = true;
  sun.shadow.shadowMapSize = 2048;
  sun.shadow.shadowDistance = 50;

  function add(shape, color, x, y, z, castShadow = true) {
    const material = new PBRMetallicRoughnessMaterial();
    material.albedoColor = new Vector4(color[0], color[1], color[2], 1);
    material.metallic = 0;
    material.roughness = 0.9;
    const mesh = new Mesh(scene, shape, material);
    mesh.position.setXYZ(x, y, z);
    mesh.castShadow = !!castShadow;
    // The sun's shadow map covers the casters registered here
    if (mesh.castShadow) {
      sun.shadow.shadowRegion.addStaticCaster(mesh);
    }
    return mesh;
  }
  const box = (color, x, y, z, sizeX, sizeY, sizeZ) =>
    add(new BoxShape({ sizeX, sizeY, sizeZ }), color, x, y, z);

  // The house, 8 by 3.2 by 6 meters inside and open at the front, its walls 0.4 meters thick
  const wall = [0.55, 0.42, 0.3];
  box(wall, -4.2, 1.6, 0, 0.4, 3.2, 6);
  box(wall, 4.2, 1.6, 0, 0.4, 3.2, 6);
  box([0.3, 0.16, 0.12], 0, 3.4, 0, 9.6, 0.4, 7);
  box(wall, -2.9, 1.6, -3.2, 3, 3.2, 0.4);
  box(wall, 2.9, 1.6, -3.2, 3, 3.2, 0.4);
  box(wall, 0, 0.5, -3.2, 2.8, 1, 0.4);
  box(wall, 0, 2.9, -3.2, 2.8, 0.6, 0.4);
  box([0.35, 0.22, 0.13], 0, 0.02, 0, 8, 0.04, 6);
  // A table with a pot on it and a lamp above
  box([0.42, 0.25, 0.14], -1.8, 0.85, -1, 1.8, 0.08, 1);
  for (const [x, z] of [
    [-2.6, -1.4],
    [-1, -1.4],
    [-2.6, -0.6],
    [-1, -0.6]
  ]) {
    box([0.42, 0.25, 0.14], x, 0.42, z, 0.08, 0.84, 0.08);
  }
  add(
    new CylinderShape({ topRadius: 0.24, bottomRadius: 0.2, height: 0.3 }),
    [0.15, 0.16, 0.18],
    -1.8,
    0.9,
    -1
  );
  const lamp = new PointLight(scene);
  lamp.position.setXYZ(1.8, 2.4, -1.2);
  lamp.color = new Vector4(1, 0.62, 0.3, 1);
  lamp.intensity = 6;
  lamp.range = 7;

  // The forest around it
  add(new PlaneShape({ size: 300 }), [0.13, 0.17, 0.08], 0, 0, 0, false);
  for (let i = 0; i < 70; i++) {
    // Spread by the golden angle, from 9 meters on
    const angle = i * 2.39996;
    const distance = 9 + i * 0.6;
    const x = Math.cos(angle) * distance;
    const z = Math.sin(angle) * distance - 6;
    if (z < 6 || Math.abs(x) > z) {
      add(
        new CylinderShape({ topRadius: 0.16, bottomRadius: 0.26, height: 11 }),
        [0.16, 0.11, 0.08],
        x,
        0,
        z
      );
      add(new SphereShape({ radius: 1.9 }), [0.1, 0.17, 0.06], x, 10.5, z);
    }
  }

  // #region fog
  // Fog over the whole forest, thinner higher up, which the light shines through
  const { sky } = scene.env;
  sky.fogType = 'height_fog';
  sky.heightFogDensity = 0.09;
  sky.heightFogFalloff = 0.06;
  sky.volumetricFog = true;
  sky.volumetricFogScatteringDistribution = 0.5;
  // #endregion fog

  // #region clear
  // The box is 10 meters across at scale 1. It ends in the middle of the walls, the floor and the
  // roof, which hide the 0.2 meters where the fog sets in
  const indoors = new LocalFogVolume(scene);
  indoors.mode = 'clear';
  indoors.position.setXYZ(0, 1.6, 0);
  indoors.scale.setXYZ(8.4 / 10, 3.6 / 10, 6.4 / 10);
  indoors.clearFade = 0.2;
  // #endregion clear

  // #region steam
  // A sphere of fog over the pot, its radius 5 meters at scale 1. The volume of the house would
  // clear it too, if its priority were not higher
  const steam = new LocalFogVolume(scene);
  steam.position.setXYZ(-1.8, 1.45, -1);
  steam.scale.setXYZ(0.1, 0.1, 0.1);
  steam.radialFogExtinction = 2;
  steam.heightFogFalloff = 200;
  steam.fogSortPriority = 1;
  // #endregion steam

  const buttons = [...document.querySelectorAll('#ui button')];
  function setClearAmount(amount) {
    // #region amount
    // 1 leaves none of the fog, 0.8 a fifth of it
    indoors.clearAmount = amount;
    // #endregion amount
    for (const button of buttons) {
      const active = Number(button.dataset.amount) === amount;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  }
  for (const button of buttons) {
    button.addEventListener('click', () => setClearAmount(Number(button.dataset.amount)));
  }
  setClearAmount(1);

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
