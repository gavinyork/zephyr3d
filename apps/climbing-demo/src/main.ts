import { Vector3, Vector4 } from '@zephyr3d/base';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';
import type { InputActionDef } from '@zephyr3d/scene';
import {
  Application,
  BoxShape,
  CapsuleShape,
  CharacterController,
  DirectionalLight,
  FollowCameraController,
  getEngine,
  getInput,
  InputActionMap,
  Mesh,
  NodePhysics,
  PBRMetallicRoughnessMaterial,
  PerspectiveCamera,
  Scene
} from '@zephyr3d/scene';
import { Climber } from './climb/climber';
import type { ClimbMoveMode } from './climb/settings';
import { LAYER_PROPS, settings } from './climb/settings';
import { buildCourse } from './course';
import { ClimbDebug } from './debug';

const app = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector<HTMLCanvasElement>('#canvas')!
});

const look: InputActionDef = {
  type: 'vector2',
  unbounded: true,
  bindings: [
    { pointer: 'delta', scale: 0.003 },
    { pad: 'RS', scale: 2.5, perSecond: true }
  ]
};
const zoom: InputActionDef = {
  type: 'axis',
  unbounded: true,
  bindings: [{ wheel: 'y', scale: 0.001 }]
};
const actions = new InputActionMap('climb', {
  move: {
    type: 'vector2',
    bindings: [{ keys2d: { up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD' } }, { pad: 'LS' }]
  },
  jump: { type: 'button', bindings: [{ key: 'Space' }, { pad: 'A' }] },
  respawn: { type: 'button', bindings: [{ key: 'KeyR' }, { pad: 'Start' }] },
  look,
  zoom
});
getInput().addActionMap(actions);

/** Number inputs of the settings panel: key, label, step */
const TUNABLES: [keyof typeof settings, string, number][] = [
  ['jumpSpeed', 'jump speed', 0.1],
  ['forwardReach', 'forward reach', 0.05],
  ['mantleMin', 'climb onto, min', 0.05],
  ['mantleMax', 'climb onto, max', 0.05],
  ['hangMax', 'grab standing, max', 0.05],
  ['catchMin', 'grab in air, below hands', 0.05],
  ['catchMax', 'grab in air, above hands', 0.05],
  ['hangDrop', 'hands above feet', 0.05],
  ['shimmySpeed', 'shimmy speed', 0.1],
  ['shimmyMaxStep', 'shimmy max step', 0.01],
  ['shimmyMaxAngle', 'shimmy max angle', 1],
  ['ladderSpeed', 'ladder speed', 0.1],
  ['climbUpRise', 'climb up: rise', 0.05],
  ['climbUpForward', 'climb up: forward', 0.05]
];

function buildPanel() {
  const list = document.querySelector('#tunables')!;
  for (const [key, label, step] of TUNABLES) {
    const row = document.createElement('label');
    row.textContent = label;
    const input = document.createElement('input');
    input.type = 'number';
    input.step = String(step);
    input.value = String(settings[key]);
    input.addEventListener('input', () => {
      const value = Number(input.value);
      if (Number.isFinite(value)) {
        (settings as Record<string, unknown>)[key] = value;
      }
    });
    row.appendChild(input);
    list.appendChild(row);
  }
  const mode = document.querySelector<HTMLSelectElement>('#mode')!;
  mode.value = settings.moveMode;
  mode.addEventListener('change', () => {
    settings.moveMode = mode.value as ClimbMoveMode;
  });
}

app.ready().then(async () => {
  await initPhysics(rapierPhysics);
  buildPanel();

  const scene = new Scene();
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(-8, 12, 6), Vector3.zero(), Vector3.axisPY());
  sun.castShadow = true;
  const spawn = buildCourse(scene, sun);
  const world = scene.physicsWorld!;

  // The character: an upright capsule standing on its node's origin, with a nose showing where it faces
  const bodyMaterial = new PBRMetallicRoughnessMaterial();
  bodyMaterial.albedoColor = new Vector4(0.3, 0.75, 0.35, 1);
  bodyMaterial.metallic = 0;
  const hero = new Mesh(scene, new CapsuleShape({ radius: 0.3, height: 1.2, anchor: 0 }), bodyMaterial);
  hero.position.set(spawn);
  sun.shadow.shadowRegion.addDynamicCaster(hero);
  const nose = new Mesh(scene, new BoxShape({ size: 0.16, sizeY: 0.1, sizeZ: 0.24 }), bodyMaterial);
  nose.parent = hero;
  nose.position.setXYZ(0, 1.5, -0.3);
  const controller = new CharacterController();
  controller.height = 1.8;
  controller.radius = 0.3;
  hero.physics = new NodePhysics({ character: controller });
  const climber = new Climber(hero, controller, {
    world,
    self: hero.physics,
    radius: controller.radius,
    height: controller.height,
    skinWidth: controller.skinWidth,
    slopeLimit: controller.slopeLimit
  });
  const debug = new ClimbDebug(scene);

  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.05, 300);
  scene.mainCamera = camera;
  const follow = new FollowCameraController(hero, {
    mode: 'free',
    pivotOffset: new Vector3(0, 1.5, 0),
    armLength: 5,
    positionLag: 12,
    minPitch: -0.6,
    collisionMask: ~(1 << LAYER_PROPS)
  });
  camera.controller = follow;

  // Edges of buttons are gathered each frame and taken by the next fixed step
  let jump = false;
  let respawn = false;
  app.on('tick', () => {
    const l = actions.vector2('look');
    follow.addLookInput(l.x, l.y);
    follow.addZoomInput(actions.value('zoom'));
    jump ||= actions.pressed('jump');
    respawn ||= actions.pressed('respawn');
  });
  world.on('fixedupdate', (dt) => {
    if (respawn || climber.feet().y < -10) {
      respawn = false;
      climber.teleport(spawn);
    }
    const move = actions.vector2('move');
    const sin = Math.sin(follow.yaw);
    const cos = Math.cos(follow.yaw);
    const wish = new Vector3(move.x * cos - move.y * sin, 0, -move.x * sin - move.y * cos);
    if (wish.magnitudeSq > 1) {
      wish.inplaceNormalize();
    }
    climber.fixedUpdate(dt, { moveX: move.x, moveY: move.y, wish, jump });
    jump = false;
  });

  const status = document.querySelector('#status')!;
  let statusTimer = 0;
  app.on('tick', (dt) => {
    const seconds = dt / 1000;
    debug.update(climber, seconds);
    statusTimer += seconds;
    if (statusTimer >= 0.1) {
      statusTimer = 0;
      status.textContent = debug.text(climber);
    }
  });

  app.on('pointerdown', () => {
    if (!getInput().pointerLocked) {
      getInput().requestPointerLock();
    }
  });

  getEngine().setRenderable(scene, 0);
  app.run();
});
