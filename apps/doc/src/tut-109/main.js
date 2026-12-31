import { AABB, DRef, Quaternion, Vector3, Vector4 } from '@zephyr3d/base';
import {
  Application,
  BoundingBox,
  BoxShape,
  CapsuleShape,
  CharacterController,
  Collider,
  DirectionalLight,
  getEngine,
  getInput,
  Mesh,
  NavAgent,
  NavMeshVolume,
  NodePhysics,
  OrbitCameraController,
  PBRMetallicRoughnessMaterial,
  PerspectiveCamera,
  Primitive,
  RigidBody,
  Scene,
  UnlitMaterial
} from '@zephyr3d/scene';
import { getNavMeshShape, initNavigation } from '@zephyr3d/navigation';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';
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
  await Promise.all([initPhysics(rapierPhysics), initNavigation()]);

  const scene = new Scene();
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 200);
  camera.lookAt(new Vector3(0, 17, 15), new Vector3(0, 0, 1), Vector3.axisPY());
  camera.controller = new OrbitCameraController({ center: new Vector3(0, 0, 1) });
  scene.mainCamera = camera;
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(-7, 12, 5), Vector3.zero(), Vector3.axisPY());
  sun.castShadow = true;
  sun.shadow.shadowRegion.setLimit(new AABB(new Vector3(-14, -1, -10), new Vector3(14, 6, 10)));

  // #region solid
  function solid([sizeX, sizeY, sizeZ], [x, y, z], mat) {
    const mesh = new Mesh(scene, new BoxShape({ sizeX, sizeY, sizeZ }), mat);
    mesh.position.setXYZ(x, y, z);
    // The nav mesh is made from the colliders
    const collider = new Collider();
    collider.size = new Vector3(sizeX, sizeY, sizeZ);
    mesh.physics = new NodePhysics({ colliders: [collider] });
    return mesh;
  }
  // #endregion solid
  const floor = solid([26, 0.5, 18], [0, -0.25, 0], material(0.14, 0.16, 0.12));
  floor.pickable = true;
  sun.shadow.shadowRegion.addStaticCaster(floor);

  // #region dynamic
  const volume = new NavMeshVolume(scene);
  volume.position.setXYZ(0, 1.5, 0);
  volume.size = new Vector3(28, 5, 20);
  // It follows the scene. As it has no nav mesh yet, that is made from the scene, too
  volume.dynamic = true;
  // #endregion dynamic

  getEngine().setRenderable(scene, 0);
  myApp.run();

  // Characters on their way from one side to the other and back
  const HOME = [new Vector3(-9.5, 0, 0), new Vector3(9.5, 0, 0)];
  const body = new CapsuleShape({ radius: 0.3, height: 1.2, anchor: 0 });
  const nose = new BoxShape({ sizeX: 0.3, sizeY: 0.12, sizeZ: 0.16 });
  const dark = material(0.08, 0.09, 0.1);
  const colors = [material(0.85, 0.26, 0.02), material(0.02, 0.16, 0.8)];
  const walkers = Array.from({ length: 10 }, (_, i) => {
    const node = new Mesh(scene, body, colors[i % 2]);
    node.position.setXYZ(HOME[i % 2].x, 0, i - 4.5);
    const controller = new CharacterController();
    controller.height = 1.8;
    controller.radius = 0.3;
    node.physics = new NodePhysics({ character: controller });
    node.navAgent = Object.assign(new NavAgent(), { speed: 2.4 + (i % 5) * 0.4 });
    const eyes = new Mesh(scene, nose, dark);
    eyes.reparent(node);
    eyes.position.setXYZ(0, 1.45, 0.26);
    sun.shadow.shadowRegion.addDynamicCaster(node);
    return node;
  });

  const status = document.querySelector('#status');
  const stuck = new Set();
  function showStatus() {
    status.textContent =
      stuck.size > 0
        ? `${stuck.size} of ${walkers.length} find no way across`
        : 'Click the ground to drop a crate, click a crate to take it away';
  }
  const pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  // #region commute
  async function commute(node, side) {
    for (;;) {
      const place = scene.navigation.findRandomPoint(HOME[side], 3) ?? HOME[side];
      // Whoever finds the way closed on the walk goes another one by itself
      const result = await node.navAgent.moveTo(place);
      if (result === 'interrupted') {
        return;
      }
      if (result === 'reached') {
        stuck.delete(node);
        side = 1 - side;
      } else {
        // As near as it gets. It asks again in a moment, as a way may have opened
        stuck.add(node);
      }
      showStatus();
      await pause(0.5 + Math.random());
    }
  }
  // #endregion commute

  // Kept for the next crates and walls while there are none
  const brick = new DRef(material(0.3, 0.13, 0.08));
  const wood = new DRef(material(0.42, 0.25, 0.1));
  const crateShape = new DRef(new BoxShape({ size: 1.5 }));
  const crates = new Set();
  function dropCrate(point) {
    // #region crate
    const crate = new Mesh(scene, crateShape.get(), wood.get());
    crate.position.setXYZ(point.x, 4, point.z);
    crate.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), Math.random() * Math.PI);
    const collider = new Collider();
    collider.size = new Vector3(1.5, 1.5, 1.5);
    const rigidBody = new RigidBody();
    rigidBody.mass = 400;
    crate.physics = new NodePhysics({ body: rigidBody, colliders: [collider] });
    // Things with a rigid body do not count unless told so, as they may not stay where they are
    crate.walkability = 'obstacle';
    // #endregion crate
    crate.pickable = true;
    sun.shadow.shadowRegion.addDynamicCaster(crate);
    crates.add(crate);
  }

  // Three walls across, each with two gaps somewhere
  const walls = [];
  function buildWalls() {
    walls.splice(0).forEach((wall) => wall.remove());
    for (const x of [-5, 0, 5]) {
      const first = Math.floor(Math.random() * 6);
      const second = (first + 2 + Math.floor(Math.random() * 3)) % 6;
      for (let i = 0; i < 6; i++) {
        if (i !== first && i !== second) {
          const wall = solid([0.5, 1.6, 3], [x, 0.8, i * 3 - 7.5], brick.get());
          sun.shadow.shadowRegion.addDynamicCaster(wall);
          walls.push(wall);
        }
      }
    }
  }
  // #region level
  function findSpot(node, home) {
    for (;;) {
      const spot = scene.navigation.findRandomPoint(home, 3);
      // Inside each other, two characters could not get off the spot
      if (walkers.every((other) => other === node || Vector3.distance(other.position, spot) > 0.8)) {
        return spot;
      }
    }
  }
  async function newLevel() {
    walkers.forEach((node) => node.navAgent.stop());
    crates.forEach((crate) => crate.remove());
    crates.clear();
    buildWalls();
    // Until then, places would be looked for in the old level
    await scene.navigation.whenBuilt();
    stuck.clear();
    showStatus();
    walkers.forEach((node, i) => {
      node.position = findSpot(node, HOME[i % 2]);
      commute(node, 1 - (i % 2));
    });
  }
  // #endregion level

  const fill = new UnlitMaterial();
  fill.albedoColor = new Vector4(0.1, 0.75, 1, 0.22);
  fill.blendMode = 'blend';
  const line = new UnlitMaterial();
  line.albedoColor = new Vector4(0.25, 0.85, 1, 1);
  const overlay = new Mesh(scene, null, fill);
  const outline = new Mesh(scene, null, line);
  for (const mesh of [overlay, outline]) {
    mesh.castShadow = false;
    // Above the ground, from which the nav mesh is up to half a voxel off
    mesh.position.setXYZ(0, 0.06, 0);
  }
  function makePrimitive(positions, indices, type) {
    const primitive = new Primitive();
    primitive.createAndSetVertexBuffer('position_f32x3', positions);
    if (indices) {
      primitive.createAndSetIndexBuffer(indices);
    }
    primitive.primitiveType = type;
    primitive.indexCount = indices?.length ?? positions.length / 3;
    const { x, y, z } = volume.size;
    primitive.setBoundingVolume(
      new BoundingBox(new Vector3(-x / 2, -y / 2, -z / 2), new Vector3(x / 2, y / 2, z / 2))
    );
    return primitive;
  }
  // #region draw
  let drawn = null;
  myApp.on('tick', () => {
    const navMesh = scene.navigation.getNavMesh(volume);
    // The same object as long as nothing has changed
    if (navMesh && navMesh.polygonCount > 0 && navMesh !== drawn) {
      drawn = navMesh;
      const { positions, indices, borders } = getNavMeshShape(navMesh);
      overlay.primitive = makePrimitive(positions, indices, 'triangle-list');
      outline.primitive = makePrimitive(borders, null, 'line-list');
    }
  });
  // #endregion draw

  const nextButton = /** @type {HTMLButtonElement} */ (document.querySelector('#next'));
  nextButton.addEventListener('click', async () => {
    nextButton.disabled = true;
    await newLevel();
    nextButton.disabled = false;
  });
  const showButton = document.querySelector('#show');
  showButton.addEventListener('click', () => {
    const isShown = showButton.classList.toggle('active');
    showButton.setAttribute('aria-pressed', String(isShown));
    overlay.showState = outline.showState = isShown ? 'visible' : 'hidden';
  });

  // Dragging turns the camera
  let pressed = null;
  getInput().use((ev, type) => {
    if (type === 'pointerdown') {
      pressed = ev.button === 0 ? [ev.offsetX, ev.offsetY] : null;
    } else if (type === 'pointerup' && pressed) {
      const moved = Math.hypot(ev.offsetX - pressed[0], ev.offsetY - pressed[1]);
      const hit = moved < 6 ? scene.raycast(camera.constructRay(ev.offsetX, ev.offsetY)) : null;
      if (hit && crates.has(hit.target.node)) {
        crates.delete(hit.target.node);
        hit.target.node.remove();
      } else if (hit) {
        dropCrate(hit.point);
      }
    }
    return false;
  });
  getInput().use(camera.handleEvent, camera);

  await newLevel();
  nextButton.disabled = false;
});
