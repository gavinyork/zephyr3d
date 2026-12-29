import { createNullDevice } from '@zephyr3d/backend-null';
import { setApp } from '../../../../libs/scene/src/app/api';
import { UISlider } from '../../../../libs/scene/src/ui/controls';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import type { UIDragEvent } from '../../../../libs/scene/src/ui/drag';
import type { UIElement } from '../../../../libs/scene/src/ui/element';
import { UIManager } from '../../../../libs/scene/src/ui/manager';
import { UICanvas } from '../../../../libs/scene/src/ui/panels';
import { UIScrollView } from '../../../../libs/scene/src/ui/scroll_view';
import { UIBox, UIButton } from '../../../../libs/scene/src/ui/widgets';

(globalThis as any).WheelEvent ??= { DOM_DELTA_LINE: 1 };

const DRAG_EVENTS = [
  'dragstart',
  'dragmove',
  'dragend',
  'dragenter',
  'dragleave',
  'dragover',
  'drop'
] as const;

let device: any;
beforeAll(async () => {
  device = await createNullDevice();
});

/** An application with a canvas of 400 x 300 CSS pixels at two pixels each */
function setup() {
  const engine = {
    msdfTextAtlasManager: { whenReady: async () => {}, getAtlas: () => ({ ensureGlyph: () => null }) },
    resourceManager: { getAssetId: () => null },
    _attachDeclaredScripts: async () => {}
  };
  const ui = new UIManager(engine as any);
  let handler: (ev: unknown, type?: string) => boolean = () => false;
  const input = {
    pointerLocked: false,
    _uiGamepad: null as any,
    useFirst: (fn: typeof handler, ctx: unknown) => (handler = fn.bind(ctx)),
    _setCaptured() {},
    exitPointerLock() {},
    requestPointerLock: async () => {}
  };
  const canvas = { style: { cursor: '' }, addEventListener() {} };
  Object.assign(device, {
    getBackBufferWidth: () => 800,
    getBackBufferHeight: () => 600,
    getScaleX: () => 2,
    getScaleY: () => 2
  });
  setApp({
    engine: Object.assign(engine, { ui }),
    inputManager: input,
    options: { canvas },
    device
  } as any);
  const pointer = (type: string, x: number, y: number, pointerId = 1, pointerType = 'mouse', more = {}) =>
    handler({ type: `pointer${type}`, offsetX: x, offsetY: y, pointerId, pointerType, button: 0, ...more });
  const finger = (type: string, x: number, y: number, pointerId = 5) =>
    pointer(type, x, y, pointerId, 'touch');
  const key = (code: string) => {
    const ev = { type: 'keydown', code, key: code, repeat: false, preventDefault: jest.fn() };
    return handler(ev);
  };
  return { ui, input, canvas, pointer, finger, key };
}

/** Three slots of 50 x 50 at x = 0, 100 and 200 that can be dragged onto each other */
function makeSlots() {
  const root = new UICanvas();
  const document = new UIDocument(root);
  document.scaleMode = 'none';
  const slots = ['a', 'b', 'c'].map((name, i) => {
    const slot = root.addChild(new UIBox(), { offsets: [i * 100, 0, 50, 50] });
    return slot.set({ name, draggable: true, dropTarget: true }) as UIBox;
  });
  return { root, document, slots };
}

function record(elements: UIElement[], log: string[] = []) {
  for (const element of elements) {
    for (const type of DRAG_EVENTS) {
      element.on(type, () => void log.push(`${element.name} ${type}`));
    }
    for (const type of ['pointerdown', 'pointercancel', 'pointerup', 'click'] as const) {
      element.on(type, () => void log.push(`${element.name} ${type}`));
    }
  }
  return log;
}

const take = (log: string[]) => log.splice(0);

describe('dragging', () => {
  test('an element is dragged with the mouse and dropped on another', async () => {
    const { ui, pointer, canvas } = setup();
    const { document, slots } = makeSlots();
    const log = record(slots);
    const ends: boolean[] = [];
    slots[0].on('dragstart', (ev) => void (ev.data = 'sword'));
    slots[0].on('dragend', (ev) => void ends.push(ev.accepted));
    slots[1].on('drop', (ev) => {
      log.push(`got ${ev.data} from ${ev.source.name} at ${ev.getLocalPosition().x}`);
      ev.accept();
    });
    await ui.open(document);
    pointer('move', 10, 10);
    pointer('down', 10, 10);
    pointer('move', 14, 10);
    expect(take(log)).toEqual(['a pointerdown']);
    expect(ui.drag).toBeNull();
    expect(slots[0].pressed).toBe(true);
    expect(pointer('move', 16, 10)).toBe(true);
    expect(take(log)).toEqual(['a dragstart', 'a pointercancel', 'a dragmove', 'a dragenter', 'a dragover']);
    expect(ui.drag?.source).toBe(slots[0]);
    expect([slots[0].pressed, slots[0].hovered]).toEqual([false, false]);
    expect(canvas.style.cursor).toBe('grabbing');
    pointer('move', 120, 10);
    expect(take(log)).toEqual(['a dragmove', 'a dragleave', 'b dragenter', 'b dragover']);
    expect([ui.drag?.target, ui.drag?.overUI]).toEqual([slots[1], true]);
    // Between them there is only the game, which gets nothing
    expect(pointer('move', 80, 10)).toBe(true);
    expect(take(log)).toEqual(['a dragmove', 'b dragleave']);
    expect([ui.drag?.target, ui.drag?.overUI]).toEqual([null, false]);
    pointer('move', 130, 10);
    take(log);
    expect(pointer('up', 130, 10)).toBe(true);
    expect(take(log)).toEqual(['b drop', 'got sword from a at 30', 'b dragleave', 'a dragend']);
    expect(ends).toEqual([true]);
    expect(ui.drag).toBeNull();
    // Everything works as before
    ui._update(0.016);
    expect(slots[1].hovered).toBe(true);
    pointer('down', 130, 10);
    pointer('up', 130, 10);
    expect(take(log)).toEqual(['b pointerdown', 'b pointerup', 'b click']);
  });

  test('the source can refuse, and the press goes on', async () => {
    const { ui, pointer } = setup();
    const { document, slots } = makeSlots();
    const log = record(slots);
    slots[0].on('dragstart', (ev) => ev.cancel());
    await ui.open(document);
    pointer('down', 10, 10);
    pointer('move', 30, 10);
    pointer('move', 40, 10);
    expect(ui.drag).toBeNull();
    pointer('up', 40, 10);
    expect(log).toEqual(['a pointerdown', 'a dragstart', 'a pointerup', 'a click']);
  });

  test('drop goes on to outer targets until one accepts', async () => {
    const { ui, pointer } = setup();
    const { document, slots, root } = makeSlots();
    const bag = root.addChild(new UICanvas(), { offsets: [0, 100, 200, 100] });
    bag.set({ name: 'bag', dropTarget: true });
    const cell = bag.addChild(new UIBox(), { offsets: [0, 0, 50, 50] });
    cell.set({ name: 'cell', dropTarget: true });
    const log = record([bag, cell]);
    const drop = (x: number, y: number) => {
      pointer('down', 10, 10);
      pointer('move', x, y);
      pointer('up', x, y);
      return take(log);
    };
    let accepted = 0;
    slots[0].on('dragend', (ev) => void (accepted += Number(ev.accepted)));
    await ui.open(document);
    const enter = ['bag dragenter', 'cell dragenter', 'cell dragover', 'bag dragover'];
    const leave = ['cell dragleave', 'bag dragleave'];
    expect(drop(10, 110)).toEqual([...enter, 'cell drop', 'bag drop', ...leave]);
    expect(accepted).toBe(0);
    let refuse = true;
    cell.on('drop', (ev) => (refuse ? ev.stopPropagation() : ev.accept()));
    expect(drop(10, 110)).toEqual([...enter, 'cell drop', ...leave]);
    expect(accepted).toBe(0);
    refuse = false;
    expect(drop(10, 110)).toEqual([...enter, 'cell drop', ...leave]);
    expect(accepted).toBe(1);
    cell.enabled = false;
    bag.on('drop', (ev) => ev.accept());
    drop(10, 110);
    expect(accepted).toBe(2);
  });

  test('Escape, a menu and losing the pointer end it, and the rest of the press does nothing', async () => {
    const { ui, pointer, finger, key, input } = setup();
    const { document, slots } = makeSlots();
    const ends: boolean[] = [];
    slots[0].on('dragend', (ev) => void ends.push(ev.accepted));
    slots[1].on('drop', (ev) => ev.accept());
    await ui.open(document);
    const log = record(slots);
    const start = () => {
      pointer('down', 10, 10);
      pointer('move', 110, 10);
      expect(ui.drag).not.toBeNull();
      take(log);
    };
    start();
    expect(key('Escape')).toBe(true);
    expect(take(log)).toEqual(['b dragleave', 'a dragend']);
    expect(ui.drag).toBeNull();
    expect(pointer('move', 120, 10)).toBe(true);
    expect(pointer('up', 120, 10)).toBe(true);
    expect(take(log)).toEqual([]);
    // Without a drag Escape is for something else
    expect(key('Escape')).toBe(false);

    start();
    const menu = await ui.open(new UIDocument(new UICanvas()), { modal: true });
    expect(ui.drag).toBeNull();
    pointer('up', 110, 10);
    menu.close();

    finger('down', 10, 10);
    finger('move', 110, 10);
    expect(ui.drag?.pointerType).toBe('touch');
    finger('cancel', 110, 10);
    expect(ui.drag).toBeNull();

    start();
    ui.drag!.cancel();
    pointer('up', 110, 10);
    // The button was released outside of the page
    start();
    pointer('move', 110, 10, 1, 'mouse', { buttons: 0 });
    expect(ui.drag).toBeNull();
    start();
    input.pointerLocked = true;
    pointer('move', 110, 10);
    expect(ui.drag).toBeNull();
    input.pointerLocked = false;
    pointer('up', 110, 10);
    expect(ends).toEqual([false, false, false, false, false, false]);
  });

  test('from one document to another, the topmost first', async () => {
    const { ui, pointer } = setup();
    const { document, slots } = makeSlots();
    const bag = new UIDocument(new UICanvas());
    bag.scaleMode = 'none';
    const cover = (bag.root as UICanvas).addChild(new UIBox(), { offsets: [100, 0, 50, 50] });
    const target = (bag.root as UICanvas).addChild(new UIBox(), { offsets: [0, 100, 50, 50] });
    target.set({ name: 'target', dropTarget: true });
    const log = record([...slots, target]);
    const positions: UIDragEvent[] = [];
    target.on('drop', (ev) => {
      positions.push(ev);
      ev.accept();
    });
    await ui.open(document);
    await ui.open(bag);
    // A drop target does not take the pointer while nothing is dragged
    expect(pointer('down', 10, 110)).toBe(false);
    pointer('up', 10, 110);
    pointer('down', 10, 10);
    pointer('move', 110, 10);
    // The box lets pointers through, until it does not
    expect(ui.drag?.target).toBe(slots[1]);
    cover.interactive = true;
    pointer('move', 111, 10);
    expect([ui.drag?.target, ui.drag?.overUI]).toEqual([null, true]);
    pointer('move', 10, 110);
    take(log);
    // Closing the document it came from does not end it
    document.close();
    pointer('up', 10, 110);
    expect(log).toEqual(['target drop', 'target dragleave', 'a dragend']);
    expect([positions[0].x, positions[0].canvasX, positions[0].canvasY]).toEqual([10, 10, 110]);
  });

  test('the end tells where to put something into the scene', async () => {
    const { ui, pointer } = setup();
    const { document, slots } = makeSlots();
    document.scaleMode = 'scaleToFit';
    const ends: UIDragEvent[] = [];
    slots[0].on('dragend', (ev) => void ends.push(ev));
    await ui.open(document);
    const { scale } = document;
    pointer('down', 5, 5);
    pointer('move', 200, 150);
    pointer('up', 200, 150);
    const [{ x, y, canvasX, canvasY, overUI }] = ends;
    expect([canvasX, canvasY, overUI]).toEqual([200, 150, false]);
    expect(x).toBeCloseTo(400 / scale);
    expect(y).toBeCloseTo(300 / scale);
  });

  test('one at a time, other fingers press as usual', async () => {
    const { ui, finger } = setup();
    const { document, slots } = makeSlots();
    const log = record(slots);
    await ui.open(document);
    finger('down', 10, 10, 5);
    finger('move', 18, 10, 5);
    expect(ui.drag).toBeNull();
    finger('move', 25, 10, 5);
    expect(ui.drag?.source).toBe(slots[0]);
    finger('down', 210, 10, 6);
    take(log);
    finger('move', 230, 10, 6);
    finger('up', 230, 10, 6);
    expect(log).toEqual(['c pointerup', 'c click']);
    expect(ui.drag?.source).toBe(slots[0]);
    finger('up', 25, 10, 5);
    expect(ui.drag).toBeNull();
  });

  test('a finger scrolls a list along, and drags across or after it rested', async () => {
    const { ui, pointer, finger } = setup();
    const document = new UIDocument(new UICanvas());
    document.scaleMode = 'none';
    const list = (document.root as UICanvas).addChild(new UIScrollView(), { offsets: [0, 0, 100, 100] });
    const rows = [0, 1, 2, 3, 4].map((i) => {
      const row = list.addChild(new UIBox());
      return row.set({ name: `row${i}`, height: 40, draggable: true }) as UIBox;
    });
    const log = record(rows.slice(0, 1));
    await ui.open(document);
    ui._update(0.016);

    finger('down', 10, 30);
    finger('move', 10, 15);
    finger('move', 10, 10);
    expect(ui.drag).toBeNull();
    expect(list.scrollOffset).toBeGreaterThan(0);
    ui._update(1);
    expect(ui.drag).toBeNull();
    finger('up', 10, 10);
    list.scrollTo(0);
    take(log);

    finger('down', 10, 30);
    finger('move', 25, 32);
    expect(ui.drag?.source).toBe(rows[0]);
    finger('move', 25, 10);
    expect(list.scrollOffset).toBe(0);
    finger('up', 25, 10);
    take(log);

    rows[0].dropTarget = true;
    finger('down', 10, 30);
    ui._update(0.3);
    finger('move', 12, 27);
    expect(ui.drag).toBeNull();
    ui._update(0.3);
    expect(ui.drag?.source).toBe(rows[0]);
    expect(take(log)).toEqual(['row0 pointerdown', 'row0 dragstart', 'row0 pointercancel', 'row0 dragenter']);
    finger('move', 12, 50);
    expect(list.scrollOffset).toBe(0);
    finger('up', 12, 50);
    expect(take(log)).toEqual(['row0 dragmove', 'row0 dragleave', 'row0 dragend']);

    // The mouse has the wheel to scroll
    pointer('down', 10, 30);
    pointer('move', 10, 22);
    expect(ui.drag?.source).toBe(rows[0]);
    pointer('up', 10, 22);

    // Where nothing can be scrolled a finger drags in any direction
    rows.slice(2).forEach((row) => row.dispose());
    ui._update(0.016);
    finger('down', 10, 30);
    finger('move', 10, 15);
    expect(ui.drag?.source).toBe(rows[0]);
  });

  test('what is in it can be used: buttons are clicked, sliders are moved', async () => {
    const { ui, pointer, finger } = setup();
    const root = new UICanvas();
    const document = new UIDocument(root);
    document.scaleMode = 'none';
    const row = root.addChild(new UICanvas(), { offsets: [0, 0, 300, 100] });
    row.set({ name: 'row', draggable: true });
    const button = row.addChild(new UIButton(), { offsets: [0, 0, 100, 50] });
    const slider = row.addChild(new UISlider(), { offsets: [100, 0, 200, 50] });
    const clicks = jest.fn();
    button.on('click', clicks);
    await ui.open(document);
    pointer('down', 10, 10);
    pointer('up', 12, 10);
    expect(clicks).toHaveBeenCalledTimes(1);
    pointer('down', 10, 10);
    pointer('move', 30, 10);
    expect(ui.drag?.source).toBe(row);
    expect(button.pressed).toBe(false);
    pointer('up', 12, 10);
    expect(clicks).toHaveBeenCalledTimes(1);
    pointer('down', 150, 25);
    pointer('move', 250, 25);
    expect(ui.drag).toBeNull();
    expect(slider.value).toBeGreaterThan(0.5);
    pointer('up', 250, 25);
    // A finger across the slider drags the row
    finger('down', 150, 25);
    finger('move', 150, 45);
    expect(ui.drag?.source).toBe(row);
    finger('up', 150, 45);
    // Other buttons of the mouse do not drag
    pointer('down', 10, 80, 1, 'mouse', { button: 2 });
    pointer('move', 60, 80);
    expect(ui.drag).toBeNull();
  });

  test('targets that move under a pointer that rests', async () => {
    const { ui, pointer } = setup();
    const { document, slots } = makeSlots();
    await ui.open(document);
    pointer('down', 10, 10);
    pointer('move', 110, 10);
    expect(ui.drag?.target).toBe(slots[1]);
    slots[1].translation = [0, 100];
    ui._update(0.016);
    expect(ui.drag?.target).toBeNull();
    slots[1].translation = [0, 0];
    ui._update(0.016);
    expect(ui.drag?.target).toBe(slots[1]);
    slots[1].dispose();
    ui._update(0.016);
    expect(ui.drag?.target).toBeNull();
    // The source may go away as well
    slots[0].dispose();
    expect(ui.drag?.source).toBe(slots[0]);
    pointer('up', 210, 10);
    expect(ui.drag).toBeNull();
  });

  test('a container can listen for what is in it', async () => {
    const { ui, pointer } = setup();
    const { document, slots, root } = makeSlots();
    const log: string[] = [];
    const items = ['sword', '', 'bow'];
    const indexOf = (ev: UIDragEvent) => slots.indexOf(ev.target as UIBox);
    root.on('dragstart', (ev) => {
      ev.data = indexOf(ev);
      if (!items[ev.data]) {
        ev.cancel();
      }
    });
    root.on('dragover', (ev) => void log.push(`over ${ev.target.name} in ${ev.currentTarget === root}`));
    root.on('drop', (ev) => {
      const to = indexOf(ev);
      [items[ev.data], items[to]] = [items[to], items[ev.data]];
      ev.accept();
    });
    root.on('dragend', (ev) => void log.push(`${ev.target.name} ${ev.accepted}`));
    root.on('dragenter', () => void log.push('enter'));
    await ui.open(document);
    const drag = (from: number, to: number) => {
      pointer('down', from * 100 + 10, 10);
      pointer('move', to * 100 + 10, 10);
      pointer('up', to * 100 + 10, 10);
      return take(log);
    };
    expect(drag(0, 1)).toEqual(['over b in true', 'a true']);
    expect(items).toEqual(['', 'sword', 'bow']);
    // Refused by the container
    expect(drag(0, 1)).toEqual([]);
    slots[2].on('drop', (ev) => ev.stopPropagation());
    expect(drag(1, 2)).toEqual(['over c in true', 'b false']);
    expect(items).toEqual(['', 'sword', 'bow']);
    // One that is refused by the element itself is not asked for again
    slots[1].on('dragstart', (ev) => ev.cancel());
    root.on('dragstart', () => void log.push('asked'));
    expect(drag(1, 2)).toEqual([]);
    // The end is told even if the element is gone by then
    pointer('down', 210, 10);
    pointer('move', 110, 10);
    slots[2].dispose();
    take(log);
    pointer('up', 110, 10);
    expect(take(log)).toEqual(['c true']);
  });

  test('what is shown at the pointer', async () => {
    const { ui, pointer } = setup();
    const { document, slots, root } = makeSlots();
    slots[0].color = 'red';
    const icon = root.addChild(new UIBox(), { offsets: [100, 0, 20, 20] });
    const own = new UIBox().set({ width: 20, height: 10, color: 'blue' }) as UIBox;
    slots[1].on('dragstart', (ev) => {
      ev.visual = icon;
      icon.visible = false;
    });
    slots[2].on('dragstart', (ev) => void (ev.visual = own));
    await ui.open(document);
    ui._render();
    const drag = (x: number) => {
      pointer('down', x, 10);
      pointer('move', x + 20, 30);
      ui._render();
      return ui.drag!;
    };
    expect(drag(10).visual).toBe(slots[0]);
    pointer('up', 0, 0);
    expect(drag(130).visual).toBe(icon);
    pointer('up', 0, 0);
    expect(icon.disposed).toBe(false);
    expect(drag(210).visual).toBe(own);
    expect(own.documentBounds).toEqual({ x: 220, y: 25, width: 20, height: 10 });
    expect(own.document).not.toBe(document);
    ui.drag!.visual = null;
    expect(own.disposed).toBe(true);
    ui._render();
    pointer('up', 0, 0);
  });

  test('in a document that is not open', () => {
    setup();
    const { document, slots } = makeSlots();
    document.setTargetSize(800, 600);
    const log = record(slots);
    slots[2].on('drop', (ev) => ev.accept());
    document.dispatchPointer({ type: 'pointerdown', x: 10, y: 10 });
    document.dispatchPointer({ type: 'pointermove', x: 210, y: 10 });
    expect(document.drag?.source).toBe(slots[0]);
    document.render(null, 1);
    document.update(0.016);
    document.dispatchPointer({ type: 'pointerup', x: 210, y: 10 });
    expect(document.drag).toBeNull();
    expect(take(log).slice(-3)).toEqual(['c drop', 'c dragleave', 'a dragend']);
    document.dispatchPointer({ type: 'pointerdown', x: 10, y: 10 });
    document.dispatchPointer({ type: 'pointermove', x: 210, y: 10 });
    document.cancel();
    expect(document.drag).toBeNull();
    document.dispatchPointer({ type: 'pointerup', x: 210, y: 10 });
    expect(take(log).slice(-2)).toEqual(['c dragleave', 'a dragend']);
    document.dispose();
  });
});
