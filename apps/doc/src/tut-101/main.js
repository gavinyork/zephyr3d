import { Vector4 } from '@zephyr3d/base';
import {
  Application,
  getEngine,
  PerspectiveCamera,
  Scene,
  UIButton,
  UIDocument,
  UIElement,
  UIPanel,
  UIText
} from '@zephyr3d/scene';
import { backendWebGL2 } from '@zephyr3d/backend-webgl';
import { backendWebGPU } from '@zephyr3d/backend-webgpu';

const myApp = new Application({
  backend: (await backendWebGPU.supported()) ? backendWebGPU : backendWebGL2,
  canvas: document.querySelector('#my-canvas')
});

// #region dial
// A round slider: from half past seven clockwise to half past four
const START = -135;
const RANGE = 270;

class Dial extends UIElement {
  constructor() {
    super();
    this._value = 0.5;
    // Gets pointer events, and the focus for the keyboard and gamepads
    this.interactive = true;
    this.focusable = true;
  }
  get value() {
    return this._value;
  }
  set value(value) {
    this._value = Math.min(1, Math.max(0, value));
    // Looks different now; invalidateLayout() is for what changes its size
    this.invalidatePaint();
  }
  // The size it asks for when its place does not say one
  measure() {
    return { width: 240, height: 240 };
  }
  // The parts that are not filled do not get the pointer
  hitTest(x, y) {
    const r = this.actualWidth / 2;
    return Math.hypot(x - r, y - r) <= r;
  }
  paint(painter) {
    const r = this.actualWidth / 2;
    // Degrees, clockwise from the top
    const ring = { outerRadius: r, innerRadius: r * 0.76, startAngle: START };
    painter.drawArc(r, r, { ...ring, endAngle: START + RANGE, color: [0.15, 0.2, 0.28, 1] });
    painter.drawArc(r, r, { ...ring, endAngle: START + RANGE * this._value, color: [0.25, 0.65, 0.95, 1] });
    if (this.focused && this.document.focusVisible) {
      painter.drawArc(r, r, { outerRadius: r * 0.7, innerRadius: r * 0.68, color: [1, 0.76, 0.3, 1] });
    }
  }
  // It got the focus, or lost it, or the pointer came or went
  onStateChanged() {
    this.invalidatePaint();
  }
  // The element a pointer is pressed on gets its events until it is released
  onPointer(ev) {
    if (ev.type === 'pointerdown' || (ev.type === 'pointermove' && this.pressed)) {
      const { x, y } = ev.getLocalPosition(this);
      const r = this.actualWidth / 2;
      const angle = (Math.atan2(x - r, r - y) * 180) / Math.PI;
      this.change((angle - START) / RANGE);
    }
  }
  // Arrow keys, direction pad and stick. What is not used moves the focus
  navigate({ direction, step }) {
    if (direction === 'left' || direction === 'right') {
      if (step) {
        this.change(this._value + (direction === 'right' ? 0.05 : -0.05));
      }
      return true;
    }
    return false;
  }
  change(value) {
    this.value = value;
    this.dispatchEvent('change');
  }
}
// #endregion dial

// #region ring
// A container that puts its children around the dial, the first where it starts and the last where it ends
class Ring extends UIPanel {
  constructor() {
    super();
    this.radius = 230;
  }
  measure(availableWidth, availableHeight) {
    // Also asks the children how large they want to be
    let largest = 0;
    for (const child of this.layoutChildren) {
      const { width, height } = this.measureChild(child, availableWidth, availableHeight);
      largest = Math.max(largest, width, height);
    }
    const size = this.radius * 2 + largest;
    return { width: size, height: size };
  }
  arrange(width, height) {
    this.layoutChildren.forEach((child, i, { length }) => {
      const angle = ((START + (RANGE * i) / (length - 1)) * Math.PI) / 180;
      const { width: w, height: h } = child.desiredSize;
      const x = width / 2 + Math.sin(angle) * this.radius;
      const y = height / 2 - Math.cos(angle) * this.radius;
      this.arrangeChild(child, x - w / 2, y - h / 2, w, h);
    });
  }
}
// #endregion ring

myApp.ready().then(async function () {
  const scene = new Scene();
  scene.env.sky.skyType = 'color';
  scene.env.sky.skyColor = new Vector4(0.01, 0.015, 0.025, 1);
  scene.env.sky.fogType = 'none';
  const camera = new PerspectiveCamera(scene, Math.PI / 3, 0.1, 100);
  scene.mainCamera = camera;

  // #region use
  const page = new UIDocument();
  page.designWidth = 1280;
  page.designHeight = 720;
  // The keyboard belongs to the page, not to a game behind it
  page.modal = true;
  page.defaultFocus = 'dial';
  const middle = { anchor: 0.5, alignment: 0.5, autoSize: true };
  const dial = page.root.addChild(new Dial(), middle);
  dial.name = 'dial';
  const label = page.root.addChild(new UIText().set({ text: '50%', fontSize: 48 }), middle);
  dial.on('change', () => (label.text = `${Math.round(dial.value * 100)}%`));

  const ring = page.root.addChild(new Ring(), middle);
  for (let i = 0; i < 8; i++) {
    const value = i / 7;
    const button = new UIButton().set({ width: 96, height: 96, cornerRadius: 48, color: '#24476f' });
    button.addChild(new UIText().set({ text: `${Math.round(value * 100)}`, fontSize: 28 }), {
      hAlign: 'center',
      vAlign: 'center'
    });
    button.on('click', () => dial.change(value));
    ring.addChild(button);
  }
  await getEngine().ui.open(page);
  // #endregion use

  getEngine().setRenderable(scene, 0);
  myApp.run();
});
