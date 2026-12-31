import { Quaternion, Vector3 } from '@zephyr3d/base';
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
  PerspectiveCamera,
  Scene,
  SceneNode
} from '@zephyr3d/scene';
import { CharacterMoves, HangMove, LadderMove, ObstacleMove } from '@zephyr3d/character';
import { initPhysics } from '@zephyr3d/physics';
import { rapierPhysics } from '@zephyr3d/physics-rapier';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';
import { buildLevel, MARKED, material, SMOOTH } from './level';
import { WallClimbMove } from './wall_climb';

const WALK_SPEED = 3.5;
const RUN_SPEED = 6;
const JUMP_SPEED = 4.5;
const GRAVITY = 9.81;
const START = new Vector3(0, 0.1, 7);

const app = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

const actions = new InputActionMap('climbing', {
  move: {
    type: 'vector2',
    bindings: [
      { keys2d: { up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD' } },
      { keys2d: { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' } },
      { pad: 'LS' }
    ]
  },
  run: { type: 'button', bindings: [{ key: 'ShiftLeft' }, { pad: 'LT' }] },
  jump: { type: 'button', bindings: [{ key: 'Space' }, { pad: 'A' }] },
  drop: { type: 'button', bindings: [{ key: 'KeyC' }, { pad: 'B' }] },
  restart: { type: 'button', bindings: [{ key: 'KeyR' }, { pad: 'Start' }] },
  look: {
    type: 'vector2',
    unbounded: true,
    bindings: [
      { pointer: 'delta', scale: 0.003 },
      { pad: 'RS', scale: 2.5, perSecond: true }
    ]
  },
  zoom: { type: 'axis', unbounded: true, bindings: [{ wheel: 'y', scale: 0.001 }] }
});
getInput().addActionMap(actions);

app.ready().then(async () => {
  await initPhysics(rapierPhysics);
  const scene = new Scene();
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(8, 14, 10), Vector3.zero(), Vector3.axisPY());
  sun.intensity = 1.2;
  sun.castShadow = true;
  sun.shadow.numShadowCascades = 4;
  sun.shadow.shadowDistance = 60;
  scene.env.light.strength = 0.7;
  const animateLevel = buildLevel(scene, sun);

  // The node of the character has its origin at the feet and looks along +Z
  const hero = new SceneNode(scene);
  hero.position.set(START);
  const green = material(0.3, 0.75, 0.35);
  const capsule = new Mesh(scene, new CapsuleShape({ radius: 0.3, height: 1.2, anchor: 0 }), green);
  const nose = new Mesh(scene, new BoxShape({ sizeX: 0.16, sizeY: 0.1, sizeZ: 0.24 }), green);
  nose.position.setXYZ(0, 1.55, 0.3);
  for (const part of [capsule, nose]) {
    part.parent = hero;
    sun.shadow.shadowRegion.addDynamicCaster(part);
  }
  const controller = new CharacterController();
  controller.height = 1.8;
  controller.radius = 0.3;
  hero.physics = new NodePhysics({ character: controller });

  // #region moves
  const options = { marked: false, anyWall: false };
  const obstacles = new ObstacleMove();
  const wallClimb = new WallClimbMove();
  const moves = new CharacterMoves(hero, {
    // Those that can start are tried in this order
    moves: [obstacles, new LadderMove(), new HangMove({ from: ['wall climb'] }), wallClimb],
    climbableLayers: ~(1 << SMOOTH),
    climbable: (hit) => !options.marked || hit.collider.layer === MARKED,
    allow: (move) => move !== wallClimb || options.anyWall
  });
  // #endregion moves

  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 300);
  scene.mainCamera = camera;
  const follow = new FollowCameraController(hero, {
    mode: 'free',
    pivotOffset: new Vector3(0, 1.5, 0),
    armLength: 5.5,
    positionLag: 14,
    minPitch: -0.6,
    // Kept out of walls, but not drawn in by what is climbed on
    lineOfSight: false
  });
  camera.controller = follow;

  /** Where the player asks to go, level, as seen from the camera */
  function getDirection() {
    const { x, y } = actions.vector2('move');
    const [sin, cos] = [Math.sin(follow.yaw), Math.cos(follow.yaw)];
    const direction = new Vector3(x * cos - y * sin, 0, -x * sin - y * cos);
    return direction.magnitudeSq > 1 ? direction.inplaceNormalize() : direction;
  }

  // #region update
  const velocity = new Vector3();
  const heading = new Vector3(0, 0, -1);
  let jump = false;
  let drop = false;
  let jumpLeft = 0;
  scene.physicsWorld.on('fixedupdate', (dt) => {
    const direction = getDirection();
    const { facing } = moves;
    const isStill = direction.magnitudeSq < 0.01;
    const intent = {
      // Standing still, a key is about what it looks at
      direction: isStill && (jump || drop) && !moves.active ? heading : direction,
      // On a wall, towards it is up
      up: Vector3.dot(direction, facing),
      side: direction.z * facing.x - direction.x * facing.z,
      jump,
      drop
    };
    jumpLeft = jump ? 0.15 : jumpLeft - dt;
    jump = drop = false;
    if (moves.update(dt, intent, velocity)) {
      heading.set(facing);
      jumpLeft = 0;
      return;
    }
    walk(dt, direction);
  });

  /** Walking, running and jumping are the game's own */
  function walk(dt, direction) {
    if (controller.isGrounded) {
      const speed = actions.isDown('run') ? RUN_SPEED : WALK_SPEED;
      velocity.setXYZ(direction.x * speed, -1, direction.z * speed);
      wallClimb.stamina = wallClimb.maxStamina;
      if (jumpLeft > 0) {
        jumpLeft = 0;
        velocity.y = JUMP_SPEED;
        velocity.addBy(controller.groundVelocity);
      }
      if (direction.magnitudeSq > 0.01) {
        heading.set(Vector3.normalize(direction));
      }
    } else {
      velocity.x += direction.x * 5 * dt;
      velocity.z += direction.z * 5 * dt;
      const speed = Math.hypot(velocity.x, velocity.z);
      if (speed > RUN_SPEED) {
        velocity.x *= RUN_SPEED / speed;
        velocity.z *= RUN_SPEED / speed;
      }
      velocity.y -= GRAVITY * dt;
    }
    controller.move(Vector3.scale(velocity, dt));
  }
  // #endregion update

  function restart() {
    moves.stop(0);
    hero.position.set(START);
    velocity.setXYZ(0, 0, 0);
    heading.setXYZ(0, 0, -1);
  }

  // #region hint
  /** What a key would do now */
  function getHint() {
    if (moves.active) {
      return '';
    }
    const direction = heading;
    const jumping = moves.preview({ direction, jump: true }, velocity);
    if (jumping && jumping.move !== wallClimb) {
      return `Space: ${jumping.found.action?.name ?? jumping.move.name}`;
    }
    const dropping = moves.preview({ direction, drop: true }, velocity);
    return dropping ? 'C: climb down' : '';
  }
  // #endregion hint

  const show = (id, text) => (document.querySelector(id).textContent = text);
  document.querySelector('#marked').addEventListener('change', (ev) => (options.marked = ev.target.checked));
  document
    .querySelector('#any-wall')
    .addEventListener('change', (ev) => (options.anyWall = ev.target.checked));
  document.querySelector('#restart').addEventListener('click', restart);
  let time = 0;
  let angle = Math.PI;
  app.on('tick', (elapsed) => {
    const dt = elapsed / 1000;
    time += dt;
    animateLevel(time);

    const look = actions.vector2('look');
    follow.addLookInput(look.x, look.y);
    follow.addZoomInput(actions.value('zoom'));
    jump ||= actions.pressed('jump');
    drop ||= actions.pressed('drop');
    if (actions.pressed('restart') || hero.position.y < -10) {
      restart();
    }

    // Turns to where it is heading, the short way round
    const off = Math.atan2(heading.x, heading.z) - angle;
    angle += Math.atan2(Math.sin(off), Math.cos(off)) * (1 - Math.exp(-14 * dt));
    hero.rotation = Quaternion.fromAxisAngle(Vector3.axisPY(), angle);

    const action = obstacles.current?.action.name ?? moves.active?.name;
    show('#status', action ?? (controller.isGrounded ? 'on the ground' : 'in the air'));
    show('#hint', getHint());
    document.querySelector('#stamina').value = wallClimb.stamina / wallClimb.maxStamina;
  });
  app.on('pointerdown', () => {
    if (!getInput().pointerLocked) {
      getInput().requestPointerLock();
    }
  });

  getEngine().setRenderable(scene, 0);
  app.run();
});
