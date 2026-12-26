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
  getDevice,
  getEngine,
  getInput,
  InputActionMap,
  Mesh,
  NodePhysics,
  PBRMetallicRoughnessMaterial,
  PerspectiveCamera,
  Scene,
  SceneNode
} from '@zephyr3d/scene';
import { loadCharacter } from './character/character';
import { FootAnimation } from './character/foot';
import { ClimbAnimation, createClimbFit } from './climb/climb_animation';
import { ClipChannel } from './climb/clip_channel';
import { Climber } from './climb/climber';
import type { ClimbMoveMode } from './climb/settings';
import { createClimbSettings } from './climb/settings';
import { buildCourse } from './course';
import { ClimbDebug } from './debug';
import { LAYER_CLIMBABLE, LAYER_LADDER, LAYER_PROPS } from './layers';
import { Walker, walkSettings } from './walker';

/** Where the animation clips are: `?assets=<url>`, such as `?assets=assets/` for copies beside the page */
const ASSET_BASE =
  new URL(location.href).searchParams.get('assets') ?? 'https://cdn.zephyr3d.org/misc/animations/';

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

const settings = createClimbSettings({
  climbableMask: 1 << LAYER_CLIMBABLE,
  ladderMask: 1 << LAYER_LADDER
});
const fit = createClimbFit();

type Tunable = [object, string, string, number];
/** Number inputs of the settings panel: object, key, label, step */
const TUNABLES: Tunable[] = [
  [walkSettings, 'walkSpeed', 'walk speed', 0.1],
  [walkSettings, 'jumpSpeed', 'jump speed', 0.1],
  [settings, 'forwardReach', 'forward reach', 0.05],
  [settings, 'mantleMin', 'climb onto, min', 0.05],
  [settings, 'mantleMax', 'climb onto, max', 0.05],
  [settings, 'hangMax', 'grab standing, max', 0.05],
  [settings, 'catchMin', 'grab in air, below hands', 0.05],
  [settings, 'catchMax', 'grab in air, above hands', 0.05],
  [settings, 'hangDrop', 'hands above feet', 0.05],
  [settings, 'inputAngle', 'input off the wall, max', 1],
  [settings, 'shimmySpeed', 'shimmy speed', 0.1],
  [settings, 'shimmyMaxStep', 'shimmy max step', 0.01],
  [settings, 'shimmyMaxAngle', 'shimmy max angle', 1],
  [settings, 'ladderSpeed', 'ladder speed', 0.1],
  [settings, 'ladderTop', 'ladder: feet stop below top', 0.05],
  [settings, 'climbUpRise', 'capsule climb up: rise', 0.05],
  [settings, 'climbUpForward', 'capsule climb up: forward', 0.05],
  [fit, 'wristAbove', 'wrists above the top', 0.01],
  [fit, 'wristOut', 'wrists out from the wall', 0.01],
  [fit, 'bodyClear', 'hips off the wall, at least', 0.01],
  [fit, 'fade', 'cross fade', 0.05],
  [fit, 'climbFade', 'cross fade, climbing up', 0.05]
];

/** Builds the settings panel; returns a function that shows values changed by code. */
function buildPanel() {
  const list = document.querySelector('#tunables')!;
  const inputs: [HTMLInputElement, Tunable][] = [];
  for (const tunable of TUNABLES) {
    const [target, key, label, step] = tunable;
    const row = document.createElement('label');
    row.textContent = label;
    const input = document.createElement('input');
    input.type = 'number';
    input.step = String(step);
    input.addEventListener('input', () => {
      const value = Number(input.value);
      if (Number.isFinite(value)) {
        (target as Record<string, unknown>)[key] = value;
      }
    });
    row.appendChild(input);
    list.appendChild(row);
    inputs.push([input, tunable]);
  }
  const mode = document.querySelector<HTMLSelectElement>('#mode')!;
  mode.value = settings.moveMode;
  mode.addEventListener('change', () => {
    settings.moveMode = mode.value as ClimbMoveMode;
  });
  const refresh = () => {
    for (const [input, [target, key]] of inputs) {
      input.value = String(Math.round((target as Record<string, number>)[key] * 1000) / 1000);
    }
  };
  refresh();
  return refresh;
}

app.ready().then(async () => {
  await initPhysics(rapierPhysics);
  const refreshPanel = buildPanel();

  const scene = new Scene();
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(-8, 12, 6), Vector3.zero(), Vector3.axisPY());
  sun.castShadow = true;
  sun.shadow.shadowMapSize = 2048;
  sun.shadow.numShadowCascades = 4;
  sun.shadow.shadowCaching = true;
  sun.shadow.depth16 = true;
  sun.shadow.shadowDistance = 100;
  const spawn = buildCourse(scene, sun);
  const world = scene.physicsWorld!;

  // The character node stands on its origin and faces -z. It shows either an upright capsule with
  // a nose, or the animated character.
  const hero = new SceneNode(scene);
  hero.position.set(spawn);
  const bodyMaterial = new PBRMetallicRoughnessMaterial();
  bodyMaterial.albedoColor = new Vector4(0.3, 0.75, 0.35, 1);
  bodyMaterial.metallic = 0;
  const capsule = new Mesh(scene, new CapsuleShape({ radius: 0.3, height: 1.2, anchor: 0 }), bodyMaterial);
  capsule.parent = hero;
  sun.shadow.shadowRegion.addDynamicCaster(capsule);
  const nose = new Mesh(scene, new BoxShape({ size: 0.16, sizeY: 0.1, sizeZ: 0.24 }), bodyMaterial);
  nose.parent = capsule;
  nose.position.setXYZ(0, 1.5, -0.3);
  const controller = new CharacterController();
  controller.height = 1.8;
  controller.radius = 0.3;
  hero.physics = new NodePhysics({ character: controller });
  const climber = new Climber(
    hero,
    controller,
    {
      world,
      self: hero.physics,
      radius: controller.radius,
      height: controller.height,
      skinWidth: controller.skinWidth,
      slopeLimit: controller.slopeLimit
    },
    settings
  );
  const walker = new Walker(climber);
  const debug = new ClimbDebug(scene);

  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.05, 300);
  scene.mainCamera = camera;
  const follow = new FollowCameraController(hero, {
    mode: 'free',
    pivotOffset: new Vector3(0, 1.5, 0),
    armLength: 5,
    positionLag: 12,
    minPitch: -0.6,
    collisionMask: ~(1 << LAYER_PROPS),
    // Only kept out of walls: ledges climbed on, between the character and the camera, leave it be
    lineOfSight: false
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
      walker.teleport(spawn);
    }
    const move = actions.vector2('move');
    const sin = Math.sin(follow.yaw);
    const cos = Math.cos(follow.yaw);
    const wish = new Vector3(move.x * cos - move.y * sin, 0, -move.x * sin - move.y * cos);
    if (wish.magnitudeSq > 1) {
      wish.inplaceNormalize();
    }
    walker.fixedUpdate(dt, { moveX: move.x, moveY: move.y, wish, jump });
    jump = false;
  });

  // Capsule or character
  let animator: ClimbAnimation | null = null;
  const view = document.querySelector<HTMLSelectElement>('#view')!;
  const showView = () => {
    const character = view.value === 'character' && !!animator;
    capsule.showState = character ? 'hidden' : 'inherit';
    if (animator) {
      animator.clips.model.showState = character ? 'inherit' : 'hidden';
      animator.enabled = character;
    }
  };
  view.addEventListener('change', showView);

  const status = document.querySelector('#status')!;
  const facts = document.querySelector('#facts')!;
  let statusTimer = 0;
  app.on('tick', (dt) => {
    const seconds = dt / 1000;
    debug.update(climber, seconds);
    statusTimer += seconds;
    if (statusTimer >= 0.1) {
      statusTimer = 0;
      status.textContent = animator?.enabled
        ? `${debug.text(climber)}\n${animator.debugText()}`
        : debug.text(climber);
    }
  });

  app.on('pointerdown', () => {
    if (!getInput().pointerLocked) {
      getInput().requestPointerLock();
    }
  });

  getEngine().setRenderable(scene, 0);
  app.run();

  try {
    const character = await loadCharacter(scene, hero, sun, ASSET_BASE, (text) => {
      facts.textContent = text;
    });
    const channel = new ClipChannel(character.model.animationSet);
    animator = new ClimbAnimation(climber, character.climb, channel, character.baseRotation, fit);
    const foot = new FootAnimation(walker, channel, character.foot, fit);
    animator.foot = foot;
    const climbAnimation = animator;
    scene.on('afterupdate', () => climbAnimation.update(getDevice().frameInfo.elapsedFrame * 0.001));
    // Fitted to the clips: hands where the hanging clip has them, walking at the walk's own pace
    settings.hangDrop = animator.hangDrop;
    settings.ladderTop = animator.ladderTop;
    walkSettings.walkSpeed = foot.walkSpeed;
    refreshPanel();
    facts.textContent = `${foot.factsText()}\n${animator.factsText()}`;
    document.querySelector('#climb-table')!.textContent = animator.climbText();
    showView();
  } catch (err) {
    facts.textContent = `The character could not be loaded, showing the capsule: ${err instanceof Error ? err.message : err}`;
    console.error(err);
  }
});
