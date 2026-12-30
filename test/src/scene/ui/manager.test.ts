import { MemoryFS, Observable } from '@zephyr3d/base';
import { setApp } from '../../../../libs/scene/src/app/api';
import { ScriptAttachment } from '../../../../libs/scene/src/scene/script_attachment';
import { SystemFont } from '../../../../libs/scene/src/text/runtime/system_font';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import { UIManager } from '../../../../libs/scene/src/ui/manager';
import { UICanvas } from '../../../../libs/scene/src/ui/panels';
import { UITextInput } from '../../../../libs/scene/src/ui/text_input';
import { UITouchControls } from '../../../../libs/scene/src/ui/touch_controls';
import { UIButton } from '../../../../libs/scene/src/ui/widgets';
import { ResourceManager } from '../../../../libs/scene/src/utility/serialization/manager';

// Only its constant is needed
(globalThis as any).WheelEvent ??= { DOM_DELTA_LINE: 1 };

/** An application with nothing but a canvas of 400 x 300 CSS pixels at two pixels each */
function setup() {
  const VFS = new MemoryFS();
  const attached: string[] = [];
  const engine = {
    VFS,
    msdfTextAtlasManager: { whenReady: async () => {}, getAtlas: () => ({ ensureGlyph: () => null }) },
    resourceManager: new ResourceManager(VFS),
    _attachDeclaredScripts: async (document: UIDocument) => {
      attached.push(...document.scripts.map(({ script }) => script));
    }
  };
  const ui = new UIManager(engine as any);
  let handler: (ev: unknown, type?: string) => boolean = () => false;
  const input = {
    pointerLocked: false,
    captured: false,
    _uiGamepad: null as any,
    useFirst(fn: typeof handler, ctx: unknown) {
      handler = fn.bind(ctx);
    },
    _setCaptured(on: boolean) {
      input.captured = on;
    },
    exitPointerLock: jest.fn(() => (input.pointerLocked = false)),
    requestPointerLock: jest.fn(async () => {
      input.pointerLocked = true;
    })
  };
  const canvas = {
    style: { cursor: '' },
    listeners: {} as Record<string, (ev: unknown) => void>,
    addEventListener(type: string, fn: (ev: unknown) => void) {
      canvas.listeners[type] = fn;
    }
  };
  setApp({
    engine: Object.assign(engine, { ui }),
    inputManager: input,
    options: { canvas },
    device: {
      getBackBufferWidth: () => 800,
      getBackBufferHeight: () => 600,
      getScaleX: () => 2,
      getScaleY: () => 2
    }
  } as any);
  const pointer = (type: string, x: number, y: number, pointerId = 1, pointerType = 'mouse') =>
    handler({ type, offsetX: x, offsetY: y, pointerId, pointerType, button: 0 });
  const key = (code: string, type = 'keydown', repeat = false) => {
    const ev = { type, code, key: code, repeat, preventDefault: jest.fn() };
    return handler(ev);
  };
  const make = (name = 'button', x = 0, y = 0) => {
    const root = new UICanvas();
    const document = new UIDocument(root);
    document.scaleMode = 'none';
    const button = root.addChild(new UIButton(), { offsets: [x, y, 100, 50] });
    button.name = name;
    const clicks = jest.fn();
    button.on('click', clicks);
    return { document, button, clicks, root };
  };
  return { ui, input, canvas, pointer, key, make, engine, attached, VFS };
}

function connectGamepad(input: { _uiGamepad: any }, ui: UIManager) {
  const now = { down: '', pressed: '', released: '' };
  input._uiGamepad = {
    connected: true,
    get active() {
      return !!now.down;
    },
    isDown: (name: string) => now.down === name,
    pressed: (name: string) => now.pressed === name,
    released: (name: string) => now.released === name,
    stick: () => ({ x: 0, y: 0 })
  };
  return {
    press(name: string) {
      Object.assign(now, { down: name, pressed: name });
      ui._update(0.016);
      Object.assign(now, { down: '', pressed: '', released: name });
      ui._update(0.016);
      now.released = '';
      ui._update(0.016);
    }
  };
}

async function waitFor(condition: () => unknown) {
  for (let i = 0; i < 100 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(condition()).toBeTruthy();
}

describe('UIManager', () => {
  test('the interface gets pointers first and leaves the rest for the game', async () => {
    const { ui, pointer, make, canvas } = setup();
    const { document, clicks } = make();
    expect(pointer('pointerdown', 10, 10)).toBe(false);
    pointer('pointerup', 10, 10);
    await ui.open(document);
    expect(pointer('pointermove', 10, 10)).toBe(true);
    expect(canvas.style.cursor).toBe('pointer');
    expect(pointer('pointerdown', 10, 10)).toBe(true);
    expect(pointer('pointerup', 10, 10)).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);
    // The click the browser makes of it too
    expect(pointer('click', 10, 10)).toBe(true);
    expect(pointer('pointermove', 200, 200)).toBe(false);
    expect(canvas.style.cursor).toBe('');
    // Pressed on the game: it stays with the game over the button too
    expect(pointer('pointerdown', 200, 200)).toBe(false);
    expect(pointer('pointermove', 10, 10)).toBe(false);
    expect(pointer('pointerup', 10, 10)).toBe(false);
    expect(pointer('click', 10, 10)).toBe(false);
    expect(clicks).toHaveBeenCalledTimes(1);
    document.close();
    expect(ui.documents.length).toBe(0);
    expect(pointer('pointerdown', 10, 10)).toBe(false);
  });

  test('a closed document gets no input, but is drawn until its effects are over', async () => {
    const { ui, input, pointer, key, make } = setup();
    const { document, button, clicks } = make();
    const below = make('below');
    button.showEffect = 'fade';
    document.modal = true;
    await ui.open(below.document);
    await ui.open(document);
    button.focus();
    ui._update(0.05);
    const closed = jest.fn();
    document.on('close', closed);
    const gone = jest.fn();
    const closing = document.close().then(gone);
    expect(document.close()).toBe(document.close());
    expect(closed).toHaveBeenCalledTimes(1);
    expect(input.captured).toBe(false);
    expect(ui.documents).toEqual([below.document]);
    expect(document.focusedElement).toBeNull();
    expect(key('Enter')).toBe(false);
    expect(pointer('pointerdown', 10, 10)).toBe(true);
    expect(pointer('pointerup', 10, 10)).toBe(true);
    expect([clicks.mock.calls.length, below.clicks.mock.calls.length]).toEqual([0, 1]);
    await Promise.resolve();
    expect([document.disposed, gone.mock.calls.length]).toEqual([false, 0]);
    // It was only a quarter there
    ui._update(0.05);
    expect(document.disposed).toBe(true);
    await closing;
    expect(closed).toHaveBeenCalledTimes(1);
    expect(below.document.disposed).toBe(false);
  });
  test('a document that is disposed while it goes away is gone', async () => {
    const { ui, make } = setup();
    const { document, button } = make();
    button.showEffect = 'zoom';
    await ui.open(document);
    ui._update(0.05);
    const disposed = jest.fn();
    document.on('dispose', disposed);
    const closing = document.close();
    document.dispose();
    await closing;
    expect(disposed).toHaveBeenCalledTimes(1);
    ui._update(0.05);
    await ui.closeAll();
    expect(ui.documents).toEqual([]);
  });
  test('tells documents what is not safe at the edges of the screen', async () => {
    const { ui, make } = setup();
    ui.safeInsets = { left: 10, top: 0, right: 5, bottom: 20 };
    const { document } = make();
    await ui.open(document);
    document.updateLayout();
    // Two pixels for each CSS pixel, and one unit is one CSS pixel
    expect(document.safeInsets).toEqual({ left: 10, top: 0, right: 5, bottom: 20 });
    ui.safeInsets = null;
    expect(ui.safeInsets).toEqual({ left: 0, top: 0, right: 0, bottom: 0 });
  });
  test('what is pressed under a modal document is released', async () => {
    const { ui, make, pointer } = setup();
    const hud = make('hud');
    const menu = make('menu', 200, 200);
    const log: string[] = [];
    for (const type of ['pointerup', 'pointercancel', 'click'] as const) {
      hud.button.on(type, () => void log.push(type));
    }
    await ui.open(hud.document);
    pointer('pointerdown', 5, 5, 7, 'touch');
    pointer('pointerdown', 5, 5);
    expect(hud.button.pressed).toBe(true);
    await ui.open(menu.document, { modal: true });
    expect(log).toEqual(['pointercancel', 'pointercancel']);
    expect(hud.button.pressed).toBe(false);
    pointer('pointerup', 5, 5, 7, 'touch');
    pointer('pointerup', 5, 5);
    menu.document.close();
    expect(log.splice(0)).toHaveLength(2);
    // The next click is an ordinary one
    pointer('pointerdown', 5, 5);
    pointer('pointerup', 5, 5);
    expect(log).toEqual(['pointerup', 'click']);
    expect(hud.document.isPointerCaptured(7)).toBe(false);
  });

  test('shows touch controls to who plays by touch', async () => {
    const { ui, input } = setup();
    const document = new UIDocument(new UICanvas());
    const controls = (document.root as UICanvas).addChild(new UITouchControls());
    await ui.open(document);
    expect(controls.visible).toBe(false);
    const setDevice = (lastDevice: string) => {
      Object.assign(input, { lastDevice });
      ui._update(0.016);
    };
    setDevice('touch');
    expect(controls.visibleInTree).toBe(true);
    // They appear and go away with their effect, and the one that is hidden stays hidden
    controls.showEffect = 'fade';
    setDevice('gamepad');
    expect(controls.visible).toBe(false);
    expect(controls._isDrawn).toBe(true);
    controls.visible = false;
    setDevice('touch');
    expect(controls.visible).toBe(false);
    controls.visible = true;
    expect(controls.visible).toBe(true);
    ui.touchControls = 'never';
    ui._update(0.016);
    expect(controls.visible).toBe(false);
    ui.touchControls = 'always';
    setDevice('keyboardMouse');
    expect(controls.visible).toBe(true);
  });

  test('a modal document takes all input and gives the locked mouse back', async () => {
    const { ui, input, pointer, key, make } = setup();
    const hud = make('hud');
    const menu = make('menu', 200, 0);
    await ui.open(hud.document);
    input.pointerLocked = true;
    expect(key('ArrowDown')).toBe(false);
    await ui.open(menu.document, { modal: true });
    expect([input.captured, input.pointerLocked]).toEqual([true, false]);
    // On the button below it, and on nothing
    pointer('pointerdown', 10, 10);
    pointer('pointerup', 10, 10);
    expect(pointer('pointerdown', 390, 290)).toBe(true);
    expect(pointer('pointerup', 390, 290)).toBe(true);
    expect(hud.clicks).not.toHaveBeenCalled();
    expect(key('KeyW')).toBe(true);
    key('ArrowDown');
    key('Enter');
    key('Enter', 'keydown', true);
    key('Enter', 'keyup');
    expect(menu.clicks).toHaveBeenCalledTimes(1);
    const cancel = jest.fn();
    menu.document.on('cancel', cancel);
    key('Escape');
    expect(cancel).toHaveBeenCalledTimes(1);
    menu.document.close();
    expect([input.captured, input.pointerLocked]).toEqual([false, true]);
  });

  test('order follows zOrder, then the time of opening', async () => {
    const { ui, make } = setup();
    const [a, b, c] = ['a', 'b', 'c'].map((name) => make(name).document);
    await ui.open(a, { zOrder: 1 });
    await ui.open(b);
    await ui.open(c);
    const order = () => ui.documents.map((document) => 'abc'[[a, b, c].indexOf(document)]).join('');
    expect(order()).toBe('bca');
    b.zOrder = 1;
    expect(order()).toBe('cab');
    ui.closeAll();
    expect(order()).toBe('');
  });

  test('hovering follows elements that move under a still mouse', async () => {
    const { ui, pointer, key, make } = setup();
    const first = make('first');
    await ui.open(first.document);
    pointer('pointermove', 250, 10);
    expect(first.button.hovered).toBe(false);
    first.button.translation = [200, 0];
    ui._update(0.01);
    expect(first.button.hovered).toBe(true);
    // Something opens over it
    const menu = make('menu', 200, 0);
    await ui.open(menu.document, { modal: true });
    ui._update(0.01);
    expect([first.button.hovered, menu.button.hovered]).toEqual([false, true]);
    menu.document.close();
    ui._update(0.01);
    expect(first.button.hovered).toBe(true);
    // While keys are used, the mouse does not interfere
    first.document.modal = true;
    key('ArrowDown');
    first.button.translation = 0;
    ui._update(0.01);
    expect(first.button.state).toBe('hover');
    expect(first.document.focusVisible).toBe(true);
  });

  test('gamepads step at once, then repeat while held', async () => {
    const { ui, input, make } = setup();
    const { document, root, clicks, button } = make();
    const others = [1, 2, 3].map((i) => root.addChild(new UIButton(), { offsets: [0, i * 60, 100, 50] }));
    await ui.open(document, { modal: true });
    const down = new Set<string>();
    const pressed = new Set<string>();
    const released = new Set<string>();
    input._uiGamepad = {
      connected: true,
      isDown: (name: string) => down.has(name),
      pressed: (name: string) => pressed.has(name),
      released: (name: string) => released.has(name),
      stick: () => ({ x: 0, y: 0 })
    };
    down.add('DPadDown');
    ui._update(0.016);
    expect(document.focusedElement).toBe(button);
    down.clear();
    pressed.add('A');
    ui._update(0.016);
    pressed.clear();
    released.add('A');
    ui._update(0.016);
    released.clear();
    expect(clicks).toHaveBeenCalledTimes(1);
    down.add('DPadDown');
    ui._update(0.016);
    expect(document.focusedElement).toBe(others[0]);
    for (let t = 0; t < 0.2; t += 0.1) {
      ui._update(0.1);
    }
    expect(document.focusedElement).toBe(others[0]);
    for (let t = 0; t < 1; t += 0.1) {
      ui._update(0.1);
    }
    expect(document.focusedElement).toBe(others[2]);
  });

  test('a text field is filled with a gamepad and the keyboard on the screen', async () => {
    jest.spyOn(SystemFont, 'get').mockReturnValue({
      metrics: { unitsPerEm: 100, ascent: 80, descent: -20, lineGap: 0 },
      findGlyph: () => 1,
      getAdvance: () => 50,
      getKerning: () => 0
    } as unknown as SystemFont);
    const { ui, input, make } = setup();
    const { document, root } = make();
    const field = root.addChild(new UITextInput(), { offsets: [0, 100, 200, 50] }).set({ name: 'field' });
    document.modal = true;
    document.defaultFocus = 'field';
    const pad = connectGamepad(input, ui);
    await ui.open(document);
    pad.press('DPadDown');
    const submit = jest.fn();
    field.on('submit', submit);
    pad.press('A');
    await waitFor(() => ui.documents[1]?.focusVisible);
    expect([field.editing, ui.usesGamepad]).toEqual([true, true]);
    const keyboard = ui.documents[1];
    expect(keyboard.focusedElement!.name).toBe('key-g');
    pad.press('A');
    pad.press('DPadLeft');
    pad.press('A');
    pad.press('X');
    // Over the left side to the other end of the row
    for (let i = 0; i < 4; i++) {
      pad.press('DPadLeft');
    }
    expect(keyboard.focusedElement!.name).toBe("key-'");
    keyboard.get('shift').focus();
    pad.press('A');
    keyboard.get('key-q').focus();
    pad.press('A');
    pad.press('A');
    pad.press('Y');
    expect(field.value).toBe('gQq ');
    pad.press('Start');
    expect([field.editing, field.focused, submit.mock.calls.length]).toEqual([false, true, 1]);
    expect(ui.documents).toEqual([document]);
    // B closes it and keeps the text
    pad.press('A');
    await waitFor(() => ui.documents[1]?.focusVisible);
    pad.press('X');
    pad.press('B');
    expect([ui.documents.length, field.editing, field.value]).toEqual([1, false, '']);
    jest.restoreAllMocks();
  });

  test('a menu shows where it begins when it is opened with a gamepad', async () => {
    const { ui, input, make } = setup();
    const { document, button } = make();
    document.modal = true;
    Object.assign(input, { lastDevice: 'gamepad' });
    await ui.open(document);
    expect([document.focusedElement, document.focusVisible]).toEqual([button, true]);
  });

  test('saves and opens files, with their scripts', async () => {
    const { ui, make, attached, VFS } = setup();
    const { document } = make('ok');
    document.scripts = [new ScriptAttachment('/assets/menu', {})];
    await ui.save(document, '/menu.zui');
    const opened = await ui.open('/menu.zui');
    expect(opened.get('ok', UIButton).slot).toMatchObject({ autoSize: false });
    expect(attached).toEqual(['/assets/menu']);
    await VFS.writeFile('/other.zui', '{"type":"Scene"}', { encoding: 'utf8' });
    await expect(ui.open('/other.zui')).rejects.toThrow('not a user interface');
  });

  test('documents of a scene are loaded with it, and open while it is shown', async () => {
    const { ui, make, attached } = setup();
    const hud = make('hud').document;
    hud.scripts = [new ScriptAttachment('/assets/hud', {})];
    await ui.save(hud, '/hud.zui');
    await ui.save(make('map').document, '/map.zui');
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const scene = Object.assign(new Observable<{ dispose: [] }>(), {
      uiFiles: ['/hud.zui', '', '/missing.zui', '/map.zui'],
      disposed: false
    });
    const show = async (...renderables: unknown[]) => {
      ui._renderablesChanged(renderables as any);
      await ui._loadSceneDocuments(scene as any);
      await new Promise((resolve) => setTimeout(resolve));
    };
    await ui._loadSceneDocuments(scene as any);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
    // Scripts of the scene are attached now and can look for elements
    const document = ui.find('/hud.zui')!;
    expect(document.get('hud', UIButton)).toBeTruthy();
    expect(ui.documents.length).toBe(0);
    expect(attached).toEqual([]);

    await show(scene, null);
    expect(ui.documents.length).toBe(2);
    expect(ui.documents[0] === document).toBe(true);
    expect(attached).toEqual(['/assets/hud']);
    // In another layer it is still shown
    await show(null, scene);
    expect(ui.documents[0] === document).toBe(true);
    // Shown again as it was left
    await show(null, null);
    expect(ui.documents.length).toBe(0);
    expect(ui.find('/hud.zui') === document).toBe(true);
    await show(scene);
    expect(ui.documents[0] === document).toBe(true);
    // One the game closed stays closed
    ui.find('/map.zui')!.close();
    await show(null);
    await show(scene);
    expect(ui.documents.length).toBe(1);

    scene.disposed = true;
    scene.dispatchEvent('dispose');
    await new Promise((resolve) => setTimeout(resolve));
    expect(document.disposed).toBe(true);
    expect(ui.find('/hud.zui')).toBeNull();
    expect(ui.documents.length).toBe(0);
  });
});
