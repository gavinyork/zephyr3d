import { AABB, Quaternion, Vector3, Vector4 } from '@zephyr3d/base';
import {
  Application,
  BoxShape,
  CapsuleShape,
  CylinderShape,
  DirectionalLight,
  getEngine,
  getInput,
  Mesh,
  NavAgent,
  NavMeshVolume,
  OrbitCameraController,
  PBRMetallicRoughnessMaterial,
  PerspectiveCamera,
  Scene
} from '@zephyr3d/scene';
import { buildNavMesh, initNavigation } from '@zephyr3d/navigation';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

function material(r, g, b) {
  const m = new PBRMetallicRoughnessMaterial();
  m.albedoColor = new Vector4(r, g, b, 1);
  m.metallic = 0;
  m.roughness = 0.8;
  return m;
}

myApp.ready().then(async function () {
  const scene = new Scene();
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 200);
  camera.lookAt(new Vector3(3, 15, 16), new Vector3(0, 0, 0), Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center: new Vector3(0, 0, 0) });
  scene.mainCamera = camera;
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(-7, 12, 5), Vector3.zero(), Vector3.axisPY());
  sun.castShadow = true;
  sun.shadow.shadowRegion.setLimit(new AABB(new Vector3(-13, -1, -13), new Vector3(13, 5, 13)));

  function block(size, position, mat, rotation) {
    const [sizeX, sizeY, sizeZ] = size;
    const mesh = new Mesh(scene, new BoxShape({ sizeX, sizeY, sizeZ }), mat);
    mesh.position.setXYZ(...position);
    if (rotation) {
      mesh.rotation = rotation;
    }
    mesh.pickable = true;
    sun.shadow.shadowRegion.addStaticCaster(mesh);
    return mesh;
  }

  // A yard with a terrace, which a ramp and a flight of stairs lead to
  const ground = material(0.14, 0.16, 0.12);
  const stone = material(0.3, 0.27, 0.22);
  const brick = material(0.3, 0.13, 0.08);
  block([25, 0.5, 25], [0, -0.25, 0], ground);
  block([9, 2, 7], [-7, 1, -8], stone);
  block(
    [Math.hypot(7, 2), 0.2, 3],
    [0.97, 0.904, -8],
    stone,
    Quaternion.fromAxisAngle(Vector3.axisPZ(), -Math.atan2(2, 7))
  );
  for (let i = 0; i < 8; i++) {
    const height = 0.25 * (i + 1);
    block([3, height, 0.4], [-9, height / 2, -1.5 - 0.4 * i], stone);
  }
  // Walls with gaps, and pillars
  block([14, 1.6, 0.4], [2, 0.8, 2], brick);
  block([0.4, 1.6, 6], [5, 0.8, 5.2], brick);
  block([9, 1.6, 0.4], [-5.5, 0.8, 7], brick);
  const pillar = new CylinderShape({ topRadius: 0.5, bottomRadius: 0.5, height: 2.4 });
  for (const [x, z] of [
    [-3, -1.5],
    [1, -1.5],
    [5, -1.5],
    [9, -1.5],
    [9, 5]
  ]) {
    const mesh = new Mesh(scene, pillar, brick);
    mesh.position.setXYZ(x, 0, z);
    mesh.pickable = true;
    sun.shadow.shadowRegion.addStaticCaster(mesh);
  }
  // Nothing leads up here
  block([3, 1.8, 3], [9.5, 0.9, -9], material(0.45, 0.04, 0.03));

  getEngine().setRenderable(scene, 0);
  myApp.run();

  // #region bake
  // Loads the library, once for all scenes
  await initNavigation();

  // The box in which characters walk, and how large they are
  const volume = new NavMeshVolume(scene);
  volume.position.setXYZ(0, 1.5, 0);
  volume.size = new Vector3(26, 5, 26);
  volume.agentRadius = 0.3;
  volume.agentHeight = 1.8;
  // This scene has no physics: what is seen is what counts
  volume.source = 'meshes';
  volume.navMesh = await buildNavMesh(volume);
  // #endregion bake

  const body = new CapsuleShape({ radius: 0.3, height: 1.2, anchor: 0 });
  const nose = new BoxShape({ sizeX: 0.3, sizeY: 0.12, sizeZ: 0.16 });
  const dark = material(0.08, 0.09, 0.1);

  // #region agent
  function addCharacter(mat, x, z, speed) {
    // Its origin is at its feet, and its front faces +Z
    const node = new Mesh(scene, body, mat);
    node.position.setXYZ(x, 0, z);
    const agent = new NavAgent();
    agent.speed = speed;
    node.navAgent = agent;
    // #endregion agent
    const eyes = new Mesh(scene, nose, dark);
    eyes.reparent(node);
    eyes.position.setXYZ(0, 1.45, 0.26);
    sun.shadow.shadowRegion.addDynamicCaster(node);
    return node;
  }
  const blue = material(0.02, 0.16, 0.8);
  const hero = addCharacter(blue, 0, 9.5, 4.5);
  const orange = material(0.85, 0.26, 0.02);
  const others = Array.from({ length: 10 }, (_, i) => {
    const angle = (i / 10) * Math.PI * 2;
    return addCharacter(orange, 1.5 + Math.cos(angle) * 3.5, -4 + Math.sin(angle) * 1.2, 2 + (i % 4) * 0.4);
  });

  // #region walk
  const status = document.querySelector('#status');
  async function walkTo(place) {
    const result = await hero.navAgent.moveTo(place);
    // After another click it is on its next move already
    if (result !== 'interrupted') {
      status.textContent = {
        reached: 'There',
        unreachable: 'No way leads there',
        blocked: 'Somebody is in the way'
      }[result];
    }
  }
  // #endregion walk

  let mode = 'roam';
  // #region roam
  const pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  async function roam(node) {
    while (mode === 'roam') {
      // A place that can be reached from here
      const place = scene.navigation.findRandomPoint(node.position, 12);
      if (place && (await node.navAgent.moveTo(place)) === 'interrupted') {
        return;
      }
      await pause(0.5 + Math.random());
    }
  }
  others.forEach(roam);
  // #endregion roam

  // #region follow
  myApp.on('tick', () => {
    for (const node of others) {
      // Those that are near enough stay where they are
      if (mode === 'follow' && Vector3.distance(node.position, hero.position) > 4) {
        // Goes after the node as it moves; told again while on the way, it just goes on
        node.navAgent.moveTo(hero, { stopDistance: 1 });
      }
    }
  });
  // #endregion follow

  // The way it has found, as a row of dots
  const dot = new CylinderShape({ topRadius: 0.14, bottomRadius: 0.14, height: 0.04 });
  const dots = Array.from({ length: 24 }, () => new Mesh(scene, dot, blue));
  myApp.on('tick', () => {
    const points = hero.navAgent.path?.points ?? [];
    dots.forEach((mesh, i) => {
      const point = points[i + 1];
      mesh.showState = point ? 'visible' : 'hidden';
      if (point) {
        mesh.position.setXYZ(point.x, point.y + 0.03, point.z);
        const size = i === points.length - 2 ? 2.2 : 1;
        mesh.scale.setXYZ(size, 1, size);
      }
    });
  });

  const buttons = [...document.querySelectorAll('#ui button')];
  buttons.forEach((button) =>
    button.addEventListener('click', () => {
      if (mode !== button.dataset.mode) {
        mode = button.dataset.mode;
        buttons.forEach((other) => other.classList.toggle('active', other === button));
        others.forEach((node) => node.navAgent.stop());
        if (mode === 'roam') {
          others.forEach(roam);
        }
      }
    })
  );

  // A click walks there, dragging turns the camera
  let pressed = null;
  getInput().use((ev, type) => {
    if (type === 'pointerdown') {
      pressed = ev.button === 0 ? [ev.offsetX, ev.offsetY] : null;
    } else if (type === 'pointerup' && pressed) {
      const moved = Math.hypot(ev.offsetX - pressed[0], ev.offsetY - pressed[1]);
      const hit = moved < 6 ? scene.raycast(camera.constructRay(ev.offsetX, ev.offsetY)) : null;
      if (hit) {
        status.textContent = 'On its way';
        walkTo(hit.point);
      }
    }
    return false;
  });
  getInput().use(camera.handleEvent, camera);
  status.textContent = 'Click where the blue one is to go';
});
