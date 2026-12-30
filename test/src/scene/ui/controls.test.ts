import type { GlyphFont } from '../../../../libs/scene/src/text/runtime/glyph_font';
import { UISlider, UIToggle } from '../../../../libs/scene/src/ui/controls';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import type { UIElement } from '../../../../libs/scene/src/ui/element';
import type { UIPointerInput } from '../../../../libs/scene/src/ui/events';
import { UICanvas, UIVBox } from '../../../../libs/scene/src/ui/panels';
import { UIScrollView } from '../../../../libs/scene/src/ui/scroll_view';
import { UITextInput } from '../../../../libs/scene/src/ui/text_input';
import { UIButton } from '../../../../libs/scene/src/ui/widgets';

/** Every character is half as wide as the font size, lines are as high as it */
const MONO: GlyphFont = {
  metrics: { unitsPerEm: 100, ascent: 80, descent: -20, lineGap: 0 },
  findGlyph: (grapheme) => grapheme.codePointAt(0)!,
  getAdvance: () => 50,
  getKerning: () => 0
};

class MonoInput extends UITextInput {
  constructor() {
    super();
    this.fontSize = 20;
    this.textPadding = 0;
  }
  protected getFonts() {
    return [MONO];
  }
}

/** A document of 400 x 300 at one pixel each */
function setup() {
  const root = new UICanvas();
  const document = new UIDocument(root);
  document.designWidth = 400;
  document.designHeight = 300;
  document.setTargetSize(400, 300);
  const log: string[] = [];
  const add = <T extends UIElement>(element: T, name: string, x = 0, y = 0, width = 100, height = 50) => {
    element.name = name;
    watch(element);
    return root.addChild(element, { offsets: [x, y, width, height] });
  };
  const watch = (element: UIElement) => {
    for (const type of ['change', 'commit', 'submit', 'click', 'pointercancel'] as const) {
      element.on(type, () => void log.push(`${element.name}:${type}`));
    }
    return element;
  };
  const send = (
    type: UIPointerInput['type'],
    x: number,
    y: number,
    pointerType: 'mouse' | 'touch' = 'mouse',
    deltaY = 0
  ) => document.dispatchPointer({ type, x, y, pointerType, deltaY });
  const click = (x: number, y: number, pointerType: 'mouse' | 'touch' = 'mouse') => {
    send('pointerdown', x, y, pointerType);
    send('pointerup', x, y, pointerType);
  };
  const key = (code: string, key = '') => {
    const ev = { type: 'keydown', code, key, preventDefault: jest.fn() };
    return document.dispatchKey(ev as unknown as KeyboardEvent);
  };
  const run = (seconds: number) => {
    for (let t = 0; t < seconds; t += 1 / 60) {
      document.update(1 / 60);
      document.updateLayout();
    }
  };
  return { root, document, add, watch, send, click, key, run, take: () => log.splice(0) };
}

describe('UIToggle', () => {
  test('changes with clicks, and tells only what the user did', () => {
    const { add, click, take, document } = setup();
    const toggle = add(new UIToggle(), 'a');
    toggle.value = true;
    expect(take()).toEqual([]);
    click(10, 10);
    expect(toggle.value).toBe(false);
    expect(take()).toEqual(['a:change', 'a:commit', 'a:click']);
    toggle.focus();
    document.activate(true);
    document.activate(false);
    expect(toggle.value).toBe(true);
  });

  test('of a group one is on', () => {
    const { add, click, take } = setup();
    const toggles = ['a', 'b', 'c'].map((name, i) =>
      add(
        new UIToggle().set({ kind: 'radio', group: i < 2 ? 'quality' : 'other', value: i !== 1 }),
        name,
        i * 100
      )
    );
    const values = () => toggles.map(({ value }) => value);
    expect(values()).toEqual([true, false, true]);
    click(110, 10);
    expect(values()).toEqual([false, true, true]);
    take();
    // It can not be switched off
    click(110, 10);
    expect(values()).toEqual([false, true, true]);
    expect(take()).toEqual(['b:click']);
    toggles[0].value = true;
    expect(values()).toEqual([true, false, true]);
  });

  test('puts its label beside the mark', () => {
    const { add, document } = setup();
    const toggle = add(new UIToggle().set({ kind: 'switch', markSize: [60, 30], markSpacing: 10 }), 'a');
    toggle.slot = Object.assign(toggle.slot, { autoSize: true });
    const label = toggle.addChild(new UIButton().set({ width: 80, height: 40 }));
    document.updateLayout();
    expect([toggle.actualWidth, toggle.actualHeight, label.rect.x, label.rect.width]).toEqual([
      150, 40, 70, 80
    ]);
  });
});

describe('UISlider', () => {
  test('jumps to a mouse and follows it, in steps', () => {
    const { add, send, take } = setup();
    const slider = add(new UISlider().set({ max: 10, step: 2, thumbSize: 20 }), 's', 0, 0, 120);
    send('pointerdown', 52, 10);
    expect(slider.value).toBe(4);
    send('pointermove', 55, 200);
    send('pointermove', 500, 10);
    expect(slider.value).toBe(10);
    send('pointerup', 500, 10);
    expect(take()).toEqual(['s:change', 's:change', 's:commit']);
    slider.value = 300;
    expect([slider.value, slider.fraction]).toEqual([10, 1]);
    slider.max = 1000;
    expect(slider.value).toBe(300);
    expect(take()).toEqual([]);
  });

  test('goes from bottom to top, and in steps without rounding errors', () => {
    const { add, click } = setup();
    const slider = add(new UISlider().set({ direction: 'up', step: 0.1, thumbSize: 20 }), 's', 0, 0, 20, 120);
    click(10, 82);
    expect(slider.value).toBe(0.3);
  });

  test('is moved with keys, and leaves the other directions to the focus', () => {
    const { add, document, key, take } = setup();
    const slider = add(new UISlider().set({ value: 0.5, keyStep: 0.25 }), 's');
    const below = add(new UIButton(), 'below', 0, 100);
    slider.focus();
    document.navigate(1, 0);
    expect(slider.value).toBe(0.75);
    expect(key('Home')).toBe(true);
    expect(slider.value).toBe(0);
    take();
    document.navigate(-1, 0);
    expect([slider.value, take()]).toEqual([0, []]);
    document.navigate(0, 1);
    expect(document.focusedElement?.name).toBe(below.name);
  });
});

/** Ten buttons of 50 in a view of 200 */
function setupScroll() {
  const context = setup();
  const view = context.add(
    new UIScrollView().set({ barThickness: 10, barSpacing: 0 }),
    'view',
    0,
    50,
    100,
    200
  );
  const buttons = Array.from({ length: 10 }, (_, i) =>
    view.addChild(context.watch(new UIButton().set({ name: `b${i}`, height: 50 })))
  );
  context.document.updateLayout();
  return { ...context, view, buttons };
}

describe('UIScrollView', () => {
  test('has a bar beside the content when there is more than fits', () => {
    const { document, view, buttons } = setupScroll();
    expect([view.maxScrollOffset, buttons[0].actualWidth]).toEqual([300, 90]);
    buttons.slice(3).forEach((button) => button.remove());
    document.updateLayout();
    expect([view.maxScrollOffset, buttons[0].actualWidth]).toEqual([0, 100]);
  });

  test('scrolls with the wheel, and lets what it is in scroll at its end', () => {
    const { root, send, view, run, document } = setupScroll();
    const wheel = jest.fn();
    root.on('wheel', wheel);
    send('wheel', 10, 60, 'mouse', 120);
    run(1);
    expect(view.scrollOffset).toBe(120);
    expect(document.hitTest(10, 60)!.name).toBe('b2');
    expect(wheel).not.toHaveBeenCalled();
    send('wheel', 10, 60, 'mouse', 1000);
    send('wheel', 10, 60, 'mouse', 1000);
    expect([view.scrollOffset, wheel.mock.calls.length]).toEqual([300, 1]);
  });

  test('a finger that drags takes the press from the button under it', () => {
    const { send, view, take, run, buttons } = setupScroll();
    send('pointerdown', 10, 200, 'touch');
    send('pointermove', 10, 195, 'touch');
    expect(buttons[3].pressed).toBe(true);
    send('pointermove', 10, 180, 'touch');
    expect(buttons[3].pressed).toBe(false);
    send('pointermove', 10, 150, 'touch');
    expect(view.scrollOffset).toBe(30);
    send('pointerup', 10, 150, 'touch');
    expect(take()).toEqual(['b3:pointercancel']);
    // A finger that stays is a click
    run(3);
    send('pointerdown', 10, 60, 'touch');
    send('pointerup', 10, 62, 'touch');
    // What it is in gets it as well
    expect(take()).toEqual([expect.stringMatching(/^b\d:click$/), 'view:click']);
  });

  test('comes back when it was pulled over its end', () => {
    const { send, view, run, buttons } = setupScroll();
    send('pointerdown', 10, 60, 'touch');
    send('pointermove', 10, 80, 'touch');
    send('pointermove', 10, 140, 'touch');
    run(0.05);
    expect(view.scrollOffset).toBe(0);
    expect(buttons[0].rect.y).toBeGreaterThan(10);
    send('pointerup', 10, 140, 'touch');
    run(3);
    expect([view.scrollOffset, buttons[0].rect.y]).toEqual([0, 0]);
  });

  test('its bar can be dragged', () => {
    const { send, view } = setupScroll();
    // The thumb is 80 of 200
    send('pointerdown', 95, 60);
    send('pointermove', 95, 120);
    expect(view.scrollOffset).toBeCloseTo(150);
    send('pointerup', 95, 120);
  });

  test('a slider in it takes a finger along its bar, and leaves it when it goes the other way', () => {
    const { send, view, take, watch } = setupScroll();
    const slider = view.insertChild(
      watch(new UISlider().set({ name: 's', height: 50, value: 0 })) as UISlider,
      0
    );
    send('pointerdown', 20, 60, 'touch');
    expect(slider.value).toBe(0);
    send('pointermove', 50, 62, 'touch');
    send('pointermove', 60, 100, 'touch');
    send('pointerup', 60, 100, 'touch');
    expect(slider.value).toBeGreaterThan(0.3);
    expect(view.scrollOffset).toBe(0);
    const { value } = slider;
    take();
    send('pointerdown', 20, 90, 'touch');
    send('pointermove', 22, 70, 'touch');
    send('pointermove', 60, 60, 'touch');
    send('pointerup', 60, 60, 'touch');
    expect(slider.value).toBe(value);
    expect(take()).toEqual(['s:pointercancel']);
  });

  test('the focus goes through it before it leaves, and stays in view', () => {
    const { document, add, view, buttons, run } = setupScroll();
    const below = add(new UIButton(), 'below', 0, 250, 100, 50);
    buttons[3].focus();
    document.navigate(0, 1);
    expect(document.focusedElement?.name).toBe(buttons[4].name);
    run(1);
    expect(view.scrollOffset).toBe(50);
    for (let i = 5; i < 10; i++) {
      document.navigate(0, 1);
    }
    expect(document.focusedElement?.name).toBe(buttons[9].name);
    document.navigate(0, 1);
    expect(document.focusedElement?.name).toBe(below.name);
    expect(document.scrollBy(0, -1000)).toBe(true);
    expect(view.scrollOffset).toBe(0);
    expect(document.scrollBy(0, -1)).toBe(false);
  });
});

describe('moving the focus', () => {
  test('goes to the elements that were set, and through all of them with Tab', () => {
    const { document, add } = setup();
    const a = add(new UIButton(), 'a');
    const b = add(new UIButton(), 'b', 0, 60);
    const c = add(new UIButton(), 'c', 200, 200);
    a.focusDown = 'c';
    a.focus();
    document.navigate(0, 1);
    expect(document.focusedElement?.name).toBe(c.name);
    document.focusNext();
    expect(document.focusedElement?.name).toBe(a.name);
    document.focusNext(true);
    expect(document.focusedElement?.name).toBe(c.name);
    b.enabled = false;
    a.focus();
    document.focusNext();
    expect(document.focusedElement?.name).toBe(c.name);
  });

  test('stops at the edge of a container, or starts again on its other side', () => {
    const { document, root, add } = setup();
    const box = root.addChild(new UIVBox(), { offsets: [0, 0, 100, 150] });
    const [first, , last] = ['1', '2', '3'].map((name) =>
      box.addChild(new UIButton().set({ name, height: 50 }))
    );
    const below = add(new UIButton(), 'below', 0, 200);
    last.focus();
    box.focusEdge = 'stop';
    document.navigate(0, 1);
    expect(document.focusedElement?.name).toBe(last.name);
    box.focusEdge = 'wrap';
    document.navigate(0, 1);
    expect(document.focusedElement?.name).toBe(first.name);
    document.navigate(0, -1);
    expect(document.focusedElement?.name).toBe(last.name);
    box.focusEdge = 'leave';
    document.navigate(0, 1);
    expect(document.focusedElement?.name).toBe(below.name);
  });
});

describe('UITextInput', () => {
  test('types in place of what is selected, and tells when it is done', () => {
    const { add, take } = setup();
    const input = add(new MonoInput().set({ value: 'old' }), 'i');
    input.insertText('x');
    expect(input.value).toBe('old');
    input.beginEdit();
    expect([input.editing, input.state, input.selection]).toEqual([true, 'focused', { start: 0, end: 3 }]);
    input.insertText('hello');
    input.moveCursorBy(-1);
    input.insertText('p');
    input.moveCursorBy(1);
    input.deleteBackward();
    expect(input.value).toBe('hellp');
    expect(take()).toEqual(['i:change', 'i:change', 'i:change']);
    input.submit();
    expect(input.editing).toBe(false);
    expect(take()).toEqual(['i:commit', 'i:submit']);
    input.beginEdit();
    input.endEdit();
    expect(take()).toEqual([]);
  });

  test('takes only what its kind and its length allow', () => {
    const { add } = setup();
    const input = add(new MonoInput(), 'i');
    input.beginEdit();
    input.insertText('a\nb');
    expect(input.value).toBe('a b');
    input.set({ kind: 'decimal', maxLength: 5 });
    input.select(0, 3);
    input.insertText('-1x2.345');
    expect(input.value).toBe('-12.3');
    input.set({ kind: 'text', maxLength: 0 });
    input.select(0, 5);
    // One character for the user
    input.insertText('a👩‍👩‍👧');
    input.deleteBackward();
    expect(input.value).toBe('a');
  });

  test('Escape brings the text back, and leaving the field keeps it', () => {
    const { add, document, take, send } = setup();
    document.modal = true;
    const input = add(new MonoInput().set({ value: 'old' }), 'i');
    add(new UIButton(), 'b', 200, 200);
    input.beginEdit();
    input.insertText('new');
    const cancel = jest.fn();
    document.on('cancel', cancel);
    document.cancel();
    expect([input.value, input.editing, input.focused]).toEqual(['old', false, true]);
    expect(cancel).not.toHaveBeenCalled();
    expect(take()).toEqual(['i:change', 'i:change']);
    input.beginEdit();
    input.insertText('new');
    send('pointerdown', 210, 210);
    expect([input.value, input.editing, input.focused]).toEqual(['new', false, false]);
    expect(take()).toEqual(['i:change', 'i:commit']);
  });

  test('gives the keys back to the game when it had not the focus before', () => {
    const { add, document } = setup();
    const input = add(new MonoInput(), 'i');
    input.beginEdit();
    input.submit();
    expect(document.focusedElement).toBeNull();
    input.focus();
    input.beginEdit();
    input.submit();
    expect(document.focusedElement?.name).toBe(input.name);
  });

  test('selects with the mouse', () => {
    const { add, send, run } = setup();
    const input = add(new MonoInput().set({ value: 'one two three' }), 'i', 0, 0, 200, 50);
    send('pointerdown', 42, 25);
    expect([input.editing, input.selection]).toEqual([true, { start: 4, end: 4 }]);
    send('pointermove', 71, 25);
    expect(input.selection).toEqual({ start: 4, end: 7 });
    send('pointermove', -50, 25);
    expect(input.selection).toEqual({ start: 0, end: 4 });
    send('pointerup', -50, 25);
    run(0.1);
    jest.spyOn(performance, 'now').mockReturnValue(1e6);
    for (const selection of [
      { start: 5, end: 5 },
      { start: 4, end: 7 },
      { start: 0, end: 13 }
    ]) {
      send('pointerdown', 52, 25);
      expect(input.selection).toEqual(selection);
      send('pointerup', 52, 25);
    }
    jest.restoreAllMocks();
  });

  test('a finger places the text cursor when it is lifted', () => {
    const { add, send } = setup();
    const input = add(new MonoInput().set({ value: 'one two' }), 'i', 0, 0, 200, 50);
    send('pointerdown', 42, 25, 'touch');
    expect(input.editing).toBe(false);
    send('pointerup', 42, 25, 'touch');
    expect([input.editing, input.selection]).toEqual([true, { start: 4, end: 4 }]);
  });

  test('scrolls to the text cursor', () => {
    const { add, send } = setup();
    // 20 characters of 10 in a field of 100
    const input = add(new MonoInput().set({ value: '01234567890123456789' }), 'i', 0, 0, 100, 50);
    send('pointerdown', 51, 25);
    expect(input.selection.start).toBe(5);
    send('pointerup', 51, 25);
    input.select(20);
    send('pointerdown', 70, 25);
    // The cursor itself needs 2 at the right
    expect(input.selection.start).toBe(17);
  });

  test('grows with its lines', () => {
    const { root, document } = setup();
    const input = root.addChild(new MonoInput().set({ multiline: true, width: 100 }), { autoSize: true });
    document.updateLayout();
    expect(input.actualHeight).toBe(60);
    input.beginEdit();
    input.insertText('one two three four five');
    input.insertText('\nsix');
    document.updateLayout();
    expect([input.value.split('\n').length, input.actualHeight]).toEqual([2, 80]);
  });

  test('Tab goes on typing in the next field', () => {
    const { add, document } = setup();
    const a = add(new MonoInput(), 'a');
    const b = add(new MonoInput().set({ value: 'b' }), 'b', 0, 100);
    a.beginEdit();
    document.focusNext();
    expect([a.editing, b.editing, b.selection]).toEqual([false, true, { start: 0, end: 1 }]);
  });
});

describe('colors of controls', () => {
  const rgb = ({ x, y, z }: { x: number; y: number; z: number }) => [x, y, z];

  it('shows images as they are', () => {
    const button = new UIButton();
    const plain = rgb(button.color);
    expect(plain).not.toEqual([1, 1, 1]);
    button.image = '/assets/kit.zatlas';
    expect(rgb(button.color)).toEqual([1, 1, 1]);
    // The same image is shaded in the other states
    expect(rgb(button.pressedColor)).toEqual([0.75, 0.75, 0.75]);
    button.pressedImageRegion = 'down';
    expect(rgb(button.pressedColor)).toEqual([1, 1, 1]);
    button.image = null;
    expect(rgb(button.color)).toEqual(plain);
  });

  it('keeps a color that is set', () => {
    const toggle = new UIToggle();
    toggle.image = '/assets/kit.zatlas';
    const on = rgb(toggle.onColor);
    expect(on).not.toEqual([1, 1, 1]);
    toggle.onImageRegion = 'on';
    expect(rgb(toggle.onColor)).toEqual([1, 1, 1]);
    toggle.color = toggle.onColor = '#ff0000';
    expect([rgb(toggle.color), rgb(toggle.onColor)]).toEqual([
      [1, 0, 0],
      [1, 0, 0]
    ]);
  });
});
