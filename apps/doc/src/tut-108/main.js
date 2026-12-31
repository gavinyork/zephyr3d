import { AABB, Vector3, Vector4 } from '@zephyr3d/base';
import {
  Application,
  BoxShape,
  CapsuleShape,
  DirectionalLight,
  getDevice,
  getEngine,
  getInput,
  Mesh,
  NavAgent,
  NavAreaVolume,
  NavLink,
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
  camera.lookAt(new Vector3(5, 15, 14), new Vector3(-1, 0, -0.5), Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center: new Vector3(-1, 0, -0.5) });
  scene.mainCamera = camera;
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(7, 12, 5), Vector3.zero(), Vector3.axisPY());
  sun.castShadow = true;
  sun.shadow.shadowRegion.setLimit(new AABB(new Vector3(-13, -1, -11), new Vector3(13, 5, 11)));

  function block(size, position, mat) {
    const [sizeX, sizeY, sizeZ] = size;
    const mesh = new Mesh(scene, new BoxShape({ sizeX, sizeY, sizeZ }), mat);
    mesh.position.setXYZ(...position);
    mesh.pickable = true;
    sun.shadow.shadowRegion.addStaticCaster(mesh);
    return mesh;
  }

  // Two banks with a stream between them, and a bridge over it
  const grass = material(0.14, 0.16, 0.12);
  const stone = material(0.3, 0.27, 0.22);
  const brick = material(0.3, 0.13, 0.08);
  const wood = material(0.35, 0.2, 0.09);
  block([14, 1, 20], [-5, -0.5, 0], grass);
  block([7, 1, 20], [8.5, -0.5, 0], grass);
  block([3, 0.6, 20], [3.5, -0.55, 0], stone);
  block([3.8, 0.15, 2], [3.5, 0.075, -7.5], wood);
  const stream = block([3, 0.02, 20], [3.5, -0.08, 0], material(0.03, 0.2, 0.42));
  // One walks through the water, not on it
  stream.walkability = 'ignored';

  // A wall with a doorway, and a terrace across it: stairs lead up to that on the far side
  block([0.4, 2, 11], [-5, 1, -4.5], brick);
  block([0.4, 2, 7], [-5, 1, 6.5], brick);
  block([6, 2, 5], [-5, 1, -7.5], stone);
  for (let i = 0; i < 8; i++) {
    const height = 0.25 * (i + 1);
    block([2.4, height, 0.4], [-6.8, height / 2, -1.9 - 0.4 * i], stone);
  }

  // The ladder stands in nobody's way
  for (const z of [-9.3, -8.7]) {
    block([0.08, 2.6, 0.08], [-1.94, 1.3, z], wood).walkability = 'ignored';
  }
  for (let i = 0; i < 8; i++) {
    block([0.06, 0.06, 0.6], [-1.94, 0.25 + i * 0.25, -9], wood).walkability = 'ignored';
  }
  // The place to jump down from
  block([0.5, 0.02, 0.9], [-2.3, 2.01, -6], material(0.75, 0.6, 0.05)).walkability = 'ignored';

  // Shut, the door closes the way through the wall
  const red = material(0.5, 0.03, 0.02);
  const doorPanel = block([0.2, 1.9, 2], [-5, 0.95, 2], wood);
  sun.shadow.shadowRegion.removeCaster(doorPanel);
  sun.shadow.shadowRegion.addDynamicCaster(doorPanel);

  getEngine().setRenderable(scene, 0);
  myApp.run();

  // #region water
  // Getting wet counts four times the way
  const water = new NavAreaVolume(scene);
  water.position.setXYZ(3.5, -0.3, 0);
  water.size = new Vector3(3, 0.5, 20);
  water.area = 'water';
  water.cost = 4;
  // #endregion water

  await initNavigation();
  const volume = new NavMeshVolume(scene);
  volume.position.setXYZ(0, 1.5, 0);
  volume.size = new Vector3(26, 5, 22);
  volume.source = 'meshes';
  volume.navMesh = await buildNavMesh(volume);

  // #region links
  // Up and down the ladder
  const ladder = new NavLink(scene);
  ladder.start = new Vector3(-1.6, 0, -9);
  ladder.end = new Vector3(-2.4, 2, -9);
  ladder.motion = 'climb';
  ladder.speed = 1.2;
  // One at a time
  ladder.capacity = 1;

  // Off the terrace, which is too high to jump back up
  const drop = new NavLink(scene);
  drop.start = new Vector3(-2.4, 2, -6);
  drop.end = new Vector3(-0.6, 0, -6);
  drop.motion = 'jump';
  drop.jumpHeight = 0.4;
  drop.twoWay = false;

  // Through the wall, where the door is
  const doorway = new NavLink(scene);
  doorway.start = new Vector3(-5.6, 0, 2);
  doorway.end = new Vector3(-4.4, 0, 2);
  // #endregion links

  // #region door
  let users = 0;
  let openness = 0;
  let waiting = [];
  doorway.on('linkstart', (crossing) => {
    users++;
    // Whoever is here stands in front of the door until the promise is fulfilled
    crossing.waitFor(new Promise((resolve) => waiting.push(resolve)));
  });
  doorway.on('linkend', () => {
    users--;
  });
  myApp.on('tick', () => {
    const step = getDevice().frameInfo.elapsedFrame * 0.002;
    openness = Math.min(1, Math.max(0, openness + (users > 0 ? step : -step)));
    doorPanel.position.z = 2 - openness * 1.8;
    if (openness === 1) {
      waiting.forEach((resolve) => resolve());
      waiting = [];
    }
  });
  // #endregion door

  const body = new CapsuleShape({ radius: 0.3, height: 1.2, anchor: 0 });
  const nose = new BoxShape({ sizeX: 0.3, sizeY: 0.12, sizeZ: 0.16 });
  const dark = material(0.08, 0.09, 0.1);
  function addCharacter(mat, x, z, speed) {
    const node = new Mesh(scene, body, mat);
    node.position.setXYZ(x, 0, z);
    node.navAgent = Object.assign(new NavAgent(), { speed });
    const eyes = new Mesh(scene, nose, dark);
    eyes.reparent(node);
    eyes.position.setXYZ(0, 1.45, 0.26);
    sun.shadow.shadowRegion.addDynamicCaster(node);
    return node;
  }
  const hero = addCharacter(material(0.02, 0.16, 0.8), -1, 6, 4);
  const orange = material(0.85, 0.26, 0.02);
  const green = material(0.03, 0.4, 0.08);
  const timid = [addCharacter(orange, -9, 7, 2.2), addCharacter(orange, 8, 2, 2.6)];
  const swimmers = [addCharacter(green, 9, -3, 2.4), addCharacter(green, -8, 3, 2.8)];

  // #region costs
  for (const node of swimmers) {
    // At home in the water
    node.navAgent.areaCosts = { water: 1 };
  }
  for (const node of timid) {
    // Never sets a foot in it
    node.navAgent.areaCosts = { water: Infinity };
  }
  // #endregion costs

  // On both banks, behind the wall and up on the terrace
  const places = [
    [9, 7],
    [10, -8],
    [7, 0],
    [0, 8],
    [-2, -2],
    [-9, 8],
    [-10, -3],
    [-9.5, -9],
    [-5, -9, 2]
  ].map(([x, z, y = 0]) => new Vector3(x, y, z));
  async function roam(node) {
    for (;;) {
      const place = places[Math.floor(Math.random() * places.length)];
      if ((await node.navAgent.moveTo(place, { stopDistance: 0.5 })) === 'interrupted') {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500 + Math.random() * 1000));
    }
  }
  [...timid, ...swimmers].forEach(roam);

  const status = document.querySelector('#status');
  const agent = hero.navAgent;
  // #region crossing
  agent.on('linkstart', ({ link }) => {
    status.textContent = { walk: 'Waiting for the door', climb: 'On the ladder', jump: 'Jumping' }[
      link.motion
    ];
  });
  agent.on('linkend', () => {
    status.textContent = 'On its way';
  });
  // #endregion crossing
  async function walkTo(place) {
    const result = await agent.moveTo(place);
    if (result !== 'interrupted') {
      status.textContent = {
        reached: 'There',
        unreachable: 'No way leads there',
        blocked: 'Somebody is in the way'
      }[result];
    }
  }

  const lock = document.querySelector('#lock');
  lock.addEventListener('click', () => {
    // #region lock
    // Whoever is on the way to the door looks for another way at once
    doorway.enabled = !doorway.enabled;
    // #endregion lock
    lock.classList.toggle('active', !doorway.enabled);
    lock.setAttribute('aria-pressed', String(!doorway.enabled));
    doorPanel.material = doorway.enabled ? wood : red;
  });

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
