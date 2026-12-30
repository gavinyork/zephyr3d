import { Vector4 } from '@zephyr3d/base';
import {
  Application,
  getEngine,
  PerspectiveCamera,
  Scene,
  UIBox,
  UICanvas,
  UIDocument,
  UIGrid,
  UIHBox,
  UIScrollView,
  UIText,
  UIToggle,
  UIVBox
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

// Width and height of the area that stands for a screen
const SCREENS = { '16:9': [960, 540], '4:3': [720, 540], '21:9': [1180, 506], '9:16': [310, 550] };

function text(value, fontSize = 20, color = '#e8eef8') {
  return new UIText().set({ text: value, fontSize, color });
}

function panel(name, color = '#24476fd0') {
  return new UIBox().set({ name, color, cornerRadius: 10 });
}

myApp.ready().then(async function () {
  const scene = new Scene();
  scene.env.sky.skyType = 'color';
  scene.env.sky.skyColor = new Vector4(0.01, 0.015, 0.025, 1);
  scene.env.sky.fogType = 'none';
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 100);
  scene.mainCamera = camera;

  const page = new UIDocument();
  page.designWidth = 1280;
  page.designHeight = 720;

  // A box in the middle that takes the place of the screen. Its size changes, that of the elements does not
  const frame = new UIBox().set({ color: '#10161f', borderWidth: 2, borderColor: '#4d6484' });
  page.root.addChild(frame, {
    anchor: [0.5, 0],
    alignment: [0.5, 0],
    position: [0, 110],
    size: SCREENS['16:9']
  });
  const screen = frame.addChild(new UICanvas());

  // #region corners
  // Attached to a corner: position goes right and down from it, alignment is the point of the element that
  // is put there
  const status = panel('status');
  screen.addChild(status, { anchor: [0, 0], position: [16, 16], autoSize: true });
  status.addChild(text('Top left'), { padding: [18, 12, 18, 12] });

  const map = panel('map');
  screen.addChild(map, { anchor: [1, 0], alignment: [1, 0], position: [-16, 16], size: [130, 90] });
  map.addChild(text('Top right'), { hAlign: 'center', vAlign: 'center' });
  // #endregion corners

  // #region stretch
  // Different anchors: the element stretches between them, and offsets are the distances to them. Along the
  // other axis the anchors are the same, so there it has a position and a size: left, y, right, height
  const chat = panel('chat', '#1f5a45d0');
  screen.addChild(chat, {
    anchorMin: [0, 1],
    anchorMax: [1, 1],
    alignment: [0, 1],
    offsets: [16, -16, 16, 44]
  });
  chat.addChild(text('Stretched along the bottom'), { hAlign: 'center', vAlign: 'center' });
  // #endregion stretch

  // #region containers
  // A grid in a scroll view. The space the element gets decides how many of its rows are seen
  const bag = panel('bag', '#2a3140e0');
  screen.addChild(bag, {
    anchorMin: [0.5, 0],
    anchorMax: [0.5, 1],
    alignment: [0.5, 0],
    offsets: [0, 122, 270, 76]
  });
  const column = new UIVBox().set({ spacing: 10 });
  bag.addChild(column, { padding: 14 });
  column.addChild(text('Bag', 24));
  const list = new UIScrollView();
  // Takes what the title leaves free
  column.addChild(list, { fill: 1 });
  const grid = new UIGrid().set({ columns: 4, columnSpacing: 8, rowSpacing: 8, columnFill: [1] });
  list.addChild(grid);
  for (let i = 1; i <= 32; i++) {
    const cell = new UIBox().set({ color: '#3b475c', cornerRadius: 8, height: 52 });
    cell.addChild(text(String(i)), { hAlign: 'center', vAlign: 'center' });
    grid.addChild(cell);
  }
  // #endregion containers

  // The buttons that choose the screen. Those of a group: only one of them is on
  const choices = new UIHBox().set({ spacing: 14 });
  page.root.addChild(choices, { anchor: [0.5, 0], alignment: [0.5, 0], position: [0, 28], autoSize: true });
  let [width, height] = SCREENS['16:9'];
  for (const name of Object.keys(SCREENS)) {
    const choice = new UIToggle().set({
      kind: 'button',
      group: 'screen',
      value: name === '16:9',
      width: 130,
      height: 54
    });
    choice.addChild(text(name, 24), { hAlign: 'center', vAlign: 'center' });
    choice.on('change', () => ([width, height] = SCREENS[name]));
    choices.addChild(choice);
  }
  myApp.on('tick', (deltaTime) => {
    // Slowly, to see where each element goes
    const { size } = frame.slot;
    const step = 1 - Math.exp(-deltaTime * 0.008);
    if (Math.abs(size.x - width) + Math.abs(size.y - height) > 0.5) {
      frame.slot.size = [size.x + (width - size.x) * step, size.y + (height - size.y) * step];
    }
  });

  await getEngine().ui.open(page);
  getEngine().setRenderable(scene, 0);
  myApp.run();
});
