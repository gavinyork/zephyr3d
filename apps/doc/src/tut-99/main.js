import { DRef, Vector3, Vector4 } from '@zephyr3d/base';
import {
  Application,
  BoxShape,
  DirectionalLight,
  getEngine,
  Mesh,
  PBRMetallicRoughnessMaterial,
  PerspectiveCamera,
  Scene,
  SphereShape,
  TorusShape,
  UIBox,
  UIButton,
  UIDocument,
  UIGrid,
  UIHBox,
  UIScrollView,
  UISlider,
  UIText,
  UITextInput,
  UIToggle,
  UIVBox
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

const DEFAULTS = {
  title: 'Orange box',
  shape: 'Box',
  turning: true,
  speed: 40,
  red: 90,
  green: 45,
  blue: 15
};

function text(value, fontSize = 24, color = '#e8eef8') {
  return new UIText().set({ text: value, fontSize, color });
}

myApp.ready().then(async function () {
  const scene = new Scene();
  const sun = new DirectionalLight(scene);
  sun.lookAt(new Vector3(2, 4, 3), Vector3.zero(), Vector3.axisPY());
  const material = new PBRMetallicRoughnessMaterial();
  material.metallic = 0;
  // Held here, or a shape would be disposed when the mesh gets another one
  const shapes = {
    Box: new DRef(new BoxShape({ size: 1.4 })),
    Sphere: new DRef(new SphereShape({ radius: 0.9 })),
    Torus: new DRef(new TorusShape({ outerRadius: 0.8, innerRadius: 0.3 }))
  };
  const mesh = new Mesh(scene, shapes.Box.get(), material);
  mesh.position.setXYZ(-1.4, 0, 0);
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 100);
  camera.lookAt(new Vector3(0, 0.6, 4.4), new Vector3(0, 0, 0), Vector3.axisPY());
  scene.mainCamera = camera;

  const page = new UIDocument();
  page.designWidth = 1280;
  page.designHeight = 720;
  // The keyboard belongs to the page, not to a game behind it
  page.modal = true;
  const title = text(DEFAULTS.title, 44);
  page.root.addChild(title, { anchor: [0, 0], position: [48, 40], autoSize: true });

  const panel = new UIBox().set({
    color: '#141b27f0',
    cornerRadius: 20,
    borderWidth: 2,
    borderColor: '#33455f'
  });
  page.root.addChild(panel, {
    anchorMin: [1, 0],
    anchorMax: [1, 1],
    alignment: [1, 0],
    offsets: [-32, 32, 560, 32]
  });
  const column = new UIVBox().set({ spacing: 20 });
  panel.addChild(column, { padding: 32 });
  column.addChild(text('Settings', 36));
  // Longer than the panel on some screens: then it is scrolled
  const list = new UIScrollView();
  column.addChild(list, { fill: 1 });

  // #region form
  // Labels as wide as they need to be, controls share the rest
  const form = new UIGrid().set({ columns: 2, columnFill: [0, 1], columnSpacing: 24, rowSpacing: 18 });
  list.addChild(form);
  function row(label, control) {
    form.addChild(text(label), { vAlign: 'center' });
    return form.addChild(control, { vAlign: 'center' });
  }
  // #endregion form

  // #region textinput
  const name = row(
    'Title',
    new UITextInput().set({ placeholder: 'Name it', maxLength: 24, fontSize: 24, height: 52 })
  );
  // change: with every key; commit: when Enter is pressed or the field is left
  name.on('change', () => (title.text = name.value));
  // #endregion textinput

  // #region radio
  // Toggles with the same group: turning one on turns the others off
  const choices = row('Shape', new UIHBox().set({ spacing: 20 }));
  const shapeToggles = Object.keys(shapes).map((shape) => {
    const toggle = new UIToggle().set({ kind: 'radio', group: 'shape' });
    toggle.addChild(text(shape));
    toggle.on('change', () => (mesh.primitive = shapes[shape].get()));
    choices.addChild(toggle);
    return toggle;
  });
  // #endregion radio

  // #region slider
  const turning = row('Turning', new UIToggle().set({ kind: 'switch' }));
  const speed = row('Speed', new UISlider().set({ min: 0, max: 180, step: 5, height: 32 }));
  // A slider that can not be used is dimmed
  turning.on('change', () => (speed.enabled = turning.value));
  // #endregion slider

  const channels = ['red', 'green', 'blue'].map((channel, i) => {
    const slider = row(channel[0].toUpperCase() + channel.slice(1), new UISlider());
    slider.set({ min: 0, max: 100, step: 1, height: 32, fillColor: ['#e0524d', '#4fbf6b', '#4d8fe0'][i] });
    slider.on('change', applyColor);
    return slider;
  });
  function applyColor() {
    // The colors of materials are linear, what is seen is not
    const [r, g, b] = channels.map((slider) => (slider.value / 100) ** 2.2);
    material.albedoColor = new Vector4(r, g, b, 1);
  }

  // #region reset
  // Values set by a script send no events, so what follows from them is done here too
  function reset() {
    name.value = title.text = DEFAULTS.title;
    shapeToggles.forEach((toggle, i) => (toggle.value = Object.keys(shapes)[i] === DEFAULTS.shape));
    mesh.primitive = shapes[DEFAULTS.shape].get();
    turning.value = speed.enabled = DEFAULTS.turning;
    speed.value = DEFAULTS.speed;
    channels.forEach((slider, i) => (slider.value = [DEFAULTS.red, DEFAULTS.green, DEFAULTS.blue][i]));
    applyColor();
  }
  // #endregion reset
  const button = new UIButton().set({ height: 60, color: '#24476f', cornerRadius: 12 });
  button.addChild(text('Back to the defaults'), { hAlign: 'center', vAlign: 'center' });
  button.on('click', reset);
  column.addChild(button);
  reset();

  let angle = 0;
  myApp.on('tick', (deltaTime) => {
    if (turning.value) {
      angle += (((deltaTime * speed.value) / 1000) * Math.PI) / 180;
      mesh.rotation.fromEulerAngle(0.4, angle, 0);
    }
  });

  await getEngine().ui.open(page);
  getEngine().setRenderable(scene, 0);
  myApp.run();
});
