import { Vector3, Vector4 } from '@zephyr3d/base';
import {
  Application,
  BoxShape,
  CapsuleShape,
  DirectionalLight,
  FollowCameraController,
  getEngine,
  getInput,
  InputActionMap,
  Mesh,
  PBRMetallicRoughnessMaterial,
  PerspectiveCamera,
  PlaneShape,
  Scene,
  UIButton,
  UIDocument,
  UIText,
  UITouchControls,
  UIVirtualStick
} from '@zephyr3d/scene';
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
  m.roughness = 0.7;
  return m;
}

myApp.ready().then(async function () {
  const scene = new Scene();
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(3, 6, 4), Vector3.zero(), Vector3.axisPY());
  new Mesh(scene, new PlaneShape({ size: 120 }), material(0.06, 0.1, 0.07));
  const stone = material(0.35, 0.33, 0.3);
  for (let i = 0; i < 40; i++) {
    const height = 0.6 + ((i * 7) % 5) * 0.5;
    const pillar = new Mesh(scene, new BoxShape({ sizeX: 1, sizeY: height, sizeZ: 1 }), stone);
    const angle = i * 2.4;
    const radius = 5 + i * 1.1;
    pillar.position.setXYZ(Math.sin(angle) * radius, height / 2, Math.cos(angle) * radius);
  }
  const player = new Mesh(scene, new CapsuleShape({ radius: 0.35, height: 0.9 }), material(0.1, 0.3, 0.6));
  player.position.y = 0.8;
  // To see which way it faces
  const nose = new Mesh(scene, new BoxShape({ size: 0.25 }), material(0.7, 0.5, 0.1));
  nose.parent = player;
  nose.position.setXYZ(0, 0.4, 0.4);

  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 200);
  scene.mainCamera = camera;
  const follow = new FollowCameraController(player, {
    mode: 'free',
    pivotOffset: new Vector3(0, 0.8, 0),
    armLength: 6
  });
  follow.pitch = 0.35;
  camera.controller = follow;

  // #region actions
  // The game knows nothing of the stick on the screen: it is the left stick of a gamepad
  const actions = new InputActionMap('player', {
    move: {
      type: 'vector2',
      bindings: [{ keys2d: { up: 'KeyW', down: 'KeyS', left: 'KeyA', right: 'KeyD' } }, { pad: 'LS' }]
    },
    jump: { type: 'button', bindings: [{ key: 'Space' }, { pad: 'A' }] },
    // The mouse with its button held, or a finger that is not on a control
    drag: { type: 'button', bindings: [{ mouse: 0 }] },
    look: { type: 'vector2', unbounded: true, bindings: [{ pointer: 'delta', scale: 0.005 }] },
    zoom: {
      type: 'axis',
      unbounded: true,
      bindings: [
        { wheel: 'y', scale: 0.001 },
        { pointer: 'pinch', scale: -0.005 }
      ]
    }
  });
  getInput().addActionMap(actions);
  // #endregion actions

  // #region hud
  const hud = new UIDocument();
  hud.designWidth = 1280;
  hud.designHeight = 720;
  const touch = hud.root.addChild(new UITouchControls(), { anchorMax: 1, offsets: 0 });
  // The area the thumb can be put down in, much larger than the stick
  const stick = new UIVirtualStick().set({ stick: 'LS' });
  touch.addChild(stick, { anchorMin: [0, 0.4], anchorMax: [0.4, 1], offsets: 0 });
  const jump = new UIButton().set({ padButton: 'A', cornerRadius: 100, color: '#24476fc0' });
  jump.addChild(new UIText().set({ text: 'Jump', fontSize: 28 }), { hAlign: 'center', vAlign: 'center' });
  touch.addChild(jump, { anchor: [1, 1], alignment: [1, 1], position: [-48, -48], size: [140, 140] });
  // #endregion hud

  // #region mode
  // Also for the mouse, to try it on a computer. Games leave it at 'auto'.
  getEngine().ui.touchControls = 'always';
  // #endregion mode

  const help = new UIText().set({ fontSize: 26 });
  hud.root.addChild(help, { anchor: [0.5, 0], alignment: [0.5, 0], position: [0, 28], autoSize: true });
  await getEngine().ui.open(hud);

  let speedY = 0;
  let facing = Math.PI;
  myApp.on('tick', (deltaTime) => {
    const dt = Math.min(deltaTime * 0.001, 0.1);
    // #region device
    help.text =
      getInput().lastDevice === 'touch'
        ? 'Walk with the stick, swipe beside it to look around'
        : 'Drag the stick or press W A S D, Space jumps, drag beside the stick to look around';
    // #endregion device
    if (actions.isDown('drag')) {
      const look = actions.vector2('look');
      follow.addLookInput(look.x, look.y);
    }
    follow.addZoomInput(actions.value('zoom'));

    // Relative to where the camera looks. The further the stick is pushed, the faster.
    const { x, y } = actions.vector2('move');
    const sin = Math.sin(follow.yaw);
    const cos = Math.cos(follow.yaw);
    const dx = x * cos - y * sin;
    const dz = -x * sin - y * cos;
    player.position.x += dx * 5 * dt;
    player.position.z += dz * 5 * dt;
    if (Math.hypot(dx, dz) > 0.01) {
      const turn = Math.atan2(dx, dz) - facing;
      facing += Math.atan2(Math.sin(turn), Math.cos(turn)) * Math.min(1, dt * 12);
      player.rotation.fromEulerAngle(0, facing, 0);
    }
    if (player.position.y <= 0.8 && actions.pressed('jump')) {
      speedY = 6;
    }
    speedY -= 16 * dt;
    player.position.y = Math.max(0.8, player.position.y + speedY * dt);
  });

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
