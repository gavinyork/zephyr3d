import { Vector3, Vector4 } from '@zephyr3d/base';
import {
  Application,
  BoxShape,
  DirectionalLight,
  getEngine,
  Mesh,
  PBRMetallicRoughnessMaterial,
  PerspectiveCamera,
  Scene,
  UIBox,
  UIButton,
  UIDocument,
  UIText,
  UIVBox
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

// #region button
// A button is a container: its label is a text in it
function createButton(name, label, onClick) {
  const button = new UIButton();
  button.set({ name, height: 72, color: '#24476f', cornerRadius: 12 });
  button.addChild(new UIText().set({ text: label, fontSize: 30 }), { hAlign: 'center', vAlign: 'center' });
  button.on('click', onClick);
  return button;
}
// #endregion button

myApp.ready().then(async function () {
  const scene = new Scene();
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(2, 4, 3), Vector3.zero(), Vector3.axisPY());
  const material = new PBRMetallicRoughnessMaterial();
  material.albedoColor = new Vector4(0.6, 0.12, 0.02, 1);
  material.metallic = 0;
  const box = new Mesh(scene, new BoxShape({ size: 1.4 }), material);
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 100);
  camera.lookAt(new Vector3(0, 1.2, 4), Vector3.zero(), Vector3.axisPY());
  scene.mainCamera = camera;

  // The game: the box turns until it is paused, and counts the clicks it gets
  let paused = false;
  let clicks = 0;
  let angle = 0;
  myApp.on('tick', (deltaTime) => {
    if (!paused) {
      angle += deltaTime * 0.001;
      box.rotation.fromEulerAngle(angle * 0.4, angle, 0);
    }
  });

  // #region hud
  const { ui } = getEngine();
  const hud = new UIDocument();
  hud.designWidth = 1280;
  hud.designHeight = 720;
  // The root is a canvas: each child is attached to a corner, a side or the middle of it
  const score = new UIText().set({ text: 'Clicks on the game: 0', fontSize: 32 });
  hud.root.addChild(score, { anchor: [0, 0], position: [32, 28], autoSize: true });
  hud.root.addChild(createButton('pause', 'Pause', openMenu), {
    anchor: [1, 0],
    alignment: [1, 0],
    position: [-32, 24],
    size: [180, 64]
  });
  await ui.open(hud);

  // Clicks on the button do not get here, and none does while the menu is open
  myApp.on('pointerdown', () => {
    score.text = `Clicks on the game: ${++clicks}`;
  });
  // #endregion hud

  // #region menu
  async function openMenu() {
    const menu = new UIDocument();
    menu.designWidth = 1280;
    menu.designHeight = 720;
    // Keeps all input to itself while it is open
    menu.modal = true;
    // Where the arrow keys and gamepads begin
    menu.defaultFocus = 'resume';

    const shade = new UIBox().set({ color: '#050a14c0', showEffect: 'fade' });
    menu.root.addChild(shade, { anchorMax: 1, offsets: 0 });
    const panel = new UIBox().set({
      color: '#141b27',
      cornerRadius: 24,
      borderWidth: 2,
      borderColor: '#33455f',
      showEffect: 'zoom'
    });
    menu.root.addChild(panel, { anchor: 0.5, alignment: 0.5, size: [440, 380] });

    const column = new UIVBox().set({ spacing: 18 });
    panel.addChild(column, { padding: [48, 36, 48, 36], vAlign: 'center' });
    column.addChild(new UIText().set({ text: 'Paused', fontSize: 48, align: 'center' }));
    column.addChild(createButton('resume', 'Resume', () => menu.close()));
    column.addChild(
      createButton('reset', 'Reset the counter', () => {
        clicks = 0;
        score.text = 'Clicks on the game: 0';
        menu.close();
      })
    );

    // Escape, or B on a gamepad
    menu.on('cancel', () => menu.close());
    menu.on('close', () => (paused = false));
    paused = true;
    await ui.open(menu);
  }
  // #endregion menu

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
