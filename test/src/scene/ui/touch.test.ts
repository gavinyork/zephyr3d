import type { Application } from '../../../../libs/scene/src/app';
import { setApp } from '../../../../libs/scene/src/app/api';
import { InputActionMap } from '../../../../libs/scene/src/app/inputactions';
import { InputManager } from '../../../../libs/scene/src/app/inputmgr';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import { UICanvas } from '../../../../libs/scene/src/ui/panels';
import { UITouchControls, UIVirtualStick } from '../../../../libs/scene/src/ui/touch_controls';
import { UIButton } from '../../../../libs/scene/src/ui/widgets';

type Listener = (ev: any) => void;

/** The input of an application whose canvas gets made up events */
function setupInput() {
  const listeners = new Map<string, Listener>();
  const canvas = {
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    removeEventListener: () => {},
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
    clientHeight: 300
  };
  const target = { addEventListener: () => {}, removeEventListener: () => {}, visibilityState: 'visible' };
  Object.assign(globalThis, { window: target, document: target });
  const app = { options: { canvas }, focus: () => {}, dispatchEvent: () => {} };
  const input = new InputManager(app as unknown as Application);
  input.start();
  const send = (type: string, x: number, y: number, pointerId = 1, pointerType = 'touch') => {
    const buttons = type === 'pointerup' || type === 'pointercancel' ? 0 : 1;
    const ev = { type, offsetX: x, offsetY: y, pointerId, pointerType, button: 0, buttons };
    listeners.get(type)!.call(canvas, ev);
  };
  const key = (type: string, code: string) => listeners.get(type)!.call(canvas, { type, code, key: code });
  const frame = () => input._beginFrame(1 / 60);
  setApp({ ...app, inputManager: input } as any);
  return { input, send, key, frame };
}

function setup() {
  const { input, ...rest } = setupInput();
  const root = new UICanvas();
  const document = new UIDocument(root);
  document.designWidth = 1000;
  document.designHeight = 500;
  document.setTargetSize(1000, 500);
  const stick = root.addChild(new UIVirtualStick(), { offsets: [0, 100, 400, 400] });
  stick.restPosition = [0, 1];
  document.updateLayout();
  const touch = (type: any, x: number, y: number, pointerId = 1, pointerType: any = 'touch') =>
    document.dispatchPointer({ type, x, y, pointerId, pointerType });
  const run = (seconds: number) => {
    for (let t = 0; t < seconds; t += 1 / 60) {
      document.update(1 / 60);
    }
  };
  return { ...rest, input, root, document, stick, touch, run };
}

afterEach(() => {
  delete (globalThis as any).window;
  delete (globalThis as any).document;
});

describe('UIVirtualStick', () => {
  test('is the stick of a gamepad for the actions of the game', () => {
    const { input, touch, frame, stick } = setup();
    const actions = new InputActionMap('game', { move: { type: 'vector2', bindings: [{ pad: 'LS' }] } });
    input.addActionMap(actions);
    frame();
    expect(input.gamepad).toBeNull();
    touch('pointerdown', 200, 300);
    touch('pointermove', 255, 300);
    expect(stick.value).toEqual({ x: 0.5, y: 0 });
    frame();
    const { stickDeadZone } = input.virtualGamepad;
    expect(actions.vector2('move').x).toBeCloseTo((0.5 - stickDeadZone) / (1 - stickDeadZone));
    expect(actions.vector2('move').y).toBeCloseTo(0);
    expect(input.gamepad).toBe(input.virtualGamepad);
    expect(input.lastDevice).toBe('touch');
    // It is not for choosing buttons in menus
    expect(input._uiGamepad).toBeNull();
    // Up is up, and no further than the edge of the base
    touch('pointermove', 200, -500);
    expect(stick.value.x).toBeCloseTo(0);
    expect(stick.value.y).toBeCloseTo(1);
    touch('pointerup', 200, -500);
    frame();
    expect(actions.vector2('move')).toEqual({ x: 0, y: 0 });
  });

  test('comes to the finger inside of its area, and goes back', () => {
    const { touch, stick, run } = setup();
    // The lower left corner, as far as the base has room
    expect(stick.center).toEqual({ x: 110, y: 290 });
    touch('pointerdown', 200, 300);
    expect(stick.center).toEqual({ x: 200, y: 200 });
    expect(stick.value).toEqual({ x: 0, y: 0 });
    expect(stick.paintOpacity).toBe(1);
    touch('pointerup', 200, 300);
    run(0.4);
    expect(stick.paintOpacity).toBe(1);
    run(1.5);
    expect(stick.paintOpacity).toBeLessThan(0.6);
    expect(stick.center).toEqual({ x: 200, y: 200 });
    run(3);
    expect(stick.center).toEqual({ x: 110, y: 290 });
    expect(stick.paintOpacity).toBe(0.5);
    // Near the edge the finger is beside its middle at once
    touch('pointerdown', 380, 300);
    expect(stick.center).toEqual({ x: 290, y: 200 });
    expect(stick.value.x).toBeCloseTo(90 / 110);
  });

  test('stays in its place when it does not float', () => {
    const { touch, stick } = setup();
    stick.floating = false;
    touch('pointerdown', 165, 390);
    expect(stick.center).toEqual({ x: 110, y: 290 });
    expect(stick.value).toEqual({ x: 0.5, y: 0 });
  });

  test('belongs to the first finger, and tells when it moves', () => {
    const { touch, stick } = setup();
    const changes: { x: number; y: number }[] = [];
    stick.on('change', () => void changes.push({ ...stick.value }));
    touch('pointerdown', 200, 300, 1);
    touch('pointerdown', 300, 300, 2);
    touch('pointermove', 310, 300, 2);
    expect(changes).toEqual([]);
    touch('pointermove', 255, 300, 1);
    touch('pointerup', 310, 300, 2);
    expect(stick.held).toBe(true);
    touch('pointerup', 255, 300, 1);
    expect(changes).toEqual([
      { x: 0.5, y: 0 },
      { x: 0, y: 0 }
    ]);
  });

  test('lets go when it is hidden or taken out', () => {
    const { touch, stick, input, frame } = setup();
    touch('pointerdown', 200, 300);
    touch('pointermove', 300, 300);
    stick.visible = false;
    expect(stick.value).toEqual({ x: 0, y: 0 });
    stick.visible = true;
    touch('pointerdown', 200, 300, 3);
    touch('pointermove', 300, 300, 3);
    stick.remove();
    frame();
    expect(input.virtualGamepad.stick('LS')).toEqual({ x: 0, y: 0 });
  });
});

describe('UIButton.padButton', () => {
  test('is held until the finger is lifted, also beside the button', () => {
    const { root, document, touch, input, frame } = setup();
    const jump = root.addChild(new UIButton(), { offsets: [800, 300, 100, 100] });
    jump.padButton = 'A';
    const clicks = jest.fn();
    jump.on('click', clicks);
    document.updateLayout();
    const pad = input.virtualGamepad;
    touch('pointerdown', 850, 350);
    frame();
    expect(pad.pressed('A')).toBe(true);
    touch('pointermove', 700, 350);
    frame();
    expect(pad.isDown('A')).toBe(true);
    expect(jump.state).toBe('pressed');
    touch('pointerup', 700, 350);
    frame();
    expect(pad.released('A')).toBe(true);
    expect(jump.state).toBe('normal');
    // As any button
    touch('pointerdown', 850, 350);
    touch('pointerup', 850, 350);
    expect(clicks).toHaveBeenCalledTimes(1);
    // A tap between two frames is not lost
    frame();
    expect(pad.pressed('A')).toBe(true);
    frame();
    expect(pad.isDown('A')).toBe(false);
  });
});

describe('fingers', () => {
  test('move the view from where they are put down, several together', () => {
    const { input, send, frame } = setupInput();
    send('pointerdown', 100, 100, 1);
    send('pointermove', 110, 95, 1);
    frame();
    expect(input.pointerDelta).toEqual({ x: 10, y: -5 });
    expect(input.lastDevice).toBe('touch');
    frame();
    expect(input.pointerDelta).toEqual({ x: 0, y: 0 });
    // Apart: the middle stays, the distance grows
    send('pointerdown', 210, 95, 2);
    send('pointermove', 100, 95, 1);
    send('pointermove', 220, 95, 2);
    frame();
    expect(input.pointerDelta).toEqual({ x: 0, y: 0 });
    expect(input.pinchDelta).toBeCloseTo(20);
    send('pointerup', 220, 95, 2);
    send('pointermove', 105, 95, 1);
    frame();
    expect(input.pointerDelta).toEqual({ x: 5, y: 0 });
    expect(input.pinchDelta).toBe(0);
  });

  test('those the interface uses do not', () => {
    const { input, send, frame } = setupInput();
    input.use((ev) => (ev as PointerEvent).offsetX < 100);
    send('pointerdown', 50, 100, 1);
    send('pointerdown', 200, 100, 2);
    send('pointermove', 90, 100, 1);
    send('pointermove', 210, 100, 2);
    frame();
    expect(input.pointerDelta).toEqual({ x: 10, y: 0 });
    expect(input.pinchDelta).toBe(0);
  });

  test('the device is that of the last press, whoever used it', () => {
    const { input, send, key, frame } = setupInput();
    input.use(() => true);
    send('pointerdown', 50, 100);
    frame();
    expect(input.lastDevice).toBe('touch');
    key('keydown', 'KeyW');
    frame();
    expect(input.lastDevice).toBe('keyboardMouse');
    send('pointerdown', 50, 100, 1, 'mouse');
    frame();
    expect(input.lastDevice).toBe('keyboardMouse');
  });
});

describe('UITouchControls', () => {
  test('are always shown in a document of its own', () => {
    const controls = new UITouchControls();
    expect(new UIDocument(controls).root.visible).toBe(true);
    controls.visible = false;
    expect(controls.visibility).toBe('collapsed');
    controls.visible = true;
    expect(controls.visible).toBe(true);
  });
});
