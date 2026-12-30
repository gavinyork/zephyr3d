import { UIDocument } from '../../../../libs/scene/src/ui/document';
import { UIElement } from '../../../../libs/scene/src/ui/element';
import type { UINavigationEvent, UIPointerEvent } from '../../../../libs/scene/src/ui/events';
import { UICanvas, UIOverlay } from '../../../../libs/scene/src/ui/panels';
import { UIButton } from '../../../../libs/scene/src/ui/widgets';

function setup() {
  const root = new UICanvas();
  const document = new UIDocument(root);
  document.designWidth = 400;
  document.designHeight = 300;
  document.setTargetSize(800, 600);
  const log: string[] = [];
  const add = (name: string, x: number, y: number, width = 100, height = 50, parent = root) => {
    const button = parent.addChild(new UIButton(), { offsets: [x, y, width, height] });
    button.name = name;
    for (const type of [
      'pointerdown',
      'pointerup',
      'pointerenter',
      'pointerleave',
      'pointercancel',
      'click'
    ] as const) {
      button.on(type, (ev) => void log.push(`${name}:${ev.type}`));
    }
    button.on('focus', () => void log.push(`${name}:focus`));
    button.on('blur', () => void log.push(`${name}:blur`));
    return button;
  };
  const take = () => log.splice(0);
  // In units of the document, which has two pixels for each
  const send = (
    type: 'pointerdown' | 'pointerup' | 'pointermove' | 'pointercancel',
    x: number,
    y: number,
    pointerId = 0,
    pointerType: 'mouse' | 'touch' = 'mouse'
  ) => document.dispatchPointer({ type, x: x * 2, y: y * 2, pointerId, pointerType });
  return { root, document, add, take, send };
}

describe('pointers', () => {
  test('click needs the press and the release on the same element', () => {
    const { add, take, send } = setup();
    const a = add('a', 0, 0);
    expect(send('pointermove', 10, 10)).toBe(true);
    expect(a.state).toBe('hover');
    expect(send('pointerdown', 10, 10)).toBe(true);
    expect(a.state).toBe('pressed');
    send('pointerup', 20, 20);
    expect(take()).toEqual(['a:pointerenter', 'a:pointerdown', 'a:pointerup', 'a:click']);
    expect(a.state).toBe('hover');
    send('pointerdown', 10, 10);
    // It keeps the pointer outside of it, and looks as if it was not pressed
    expect(send('pointermove', 200, 200)).toBe(true);
    expect(a.state).toBe('normal');
    expect(send('pointerup', 200, 200)).toBe(true);
    expect(take()).toEqual(['a:pointerdown', 'a:pointerleave', 'a:pointerup']);
    expect(send('pointermove', 200, 200)).toBe(false);
    expect(send('pointerdown', 200, 200)).toBe(false);
  });

  test('what is not interactive lets pointers through', () => {
    const { root, add, send, document } = setup();
    add('a', 0, 0);
    const cover = root.addChild(new UIElement(), { offsets: [0, 0, 400, 300] });
    expect(send('pointerdown', 10, 10)).toBe(true);
    send('pointerup', 10, 10);
    cover.interactive = true;
    expect(document.hitTest(10, 10)).toBe(cover);
    cover.visibility = 'selfHitTestInvisible';
    expect(document.hitTest(10, 10)!.name).toBe('a');
    cover.visibility = 'hidden';
    expect(document.hitTest(10, 10)!.name).toBe('a');
  });

  test('events go on to the parents until one stops them', () => {
    const { root, add, take, send } = setup();
    const group = root.addChild(new UIOverlay(), { offsets: [0, 0, 200, 200] });
    const inner = add('inner', 0, 0);
    group.addChild(inner);
    const seen: string[] = [];
    group.on('click', (ev) => void seen.push(`${ev.target.name} at ${ev.getLocalPosition(inner).x}`));
    send('pointerdown', 15, 10);
    send('pointerup', 15, 10);
    expect(seen).toEqual(['inner at 15']);
    inner.on('click', (ev) => ev.stopPropagation());
    send('pointerdown', 15, 10);
    send('pointerup', 15, 10);
    expect(seen.length).toBe(1);
    take();
  });

  test('fingers are independent of each other and leave when lifted', () => {
    const { add, take, send } = setup();
    const a = add('a', 0, 0);
    const b = add('b', 200, 0);
    send('pointerdown', 10, 10, 1, 'touch');
    send('pointerdown', 210, 10, 2, 'touch');
    expect([a.pressed, b.pressed]).toEqual([true, true]);
    take();
    send('pointerup', 210, 10, 2, 'touch');
    expect(take()).toEqual(['b:pointerleave', 'b:pointerup', 'b:click']);
    expect([a.pressed, b.pressed, b.hovered]).toEqual([true, false, false]);
    send('pointercancel', 10, 10, 1, 'touch');
    expect(take()).toEqual(['a:pointerleave', 'a:pointercancel']);
  });

  test('the shape of an element decides what is on it, also when it is turned', () => {
    const { root, document } = setup();
    class Disk extends UIElement {
      hitTest(x: number, y: number) {
        const r = this.actualWidth / 2;
        return Math.hypot(x - r, y - r) < r;
      }
    }
    const disk = root.addChild(new Disk(), { offsets: [100, 100, 100, 100] });
    disk.interactive = true;
    expect(document.hitTest(150, 150)).toBe(disk);
    expect(document.hitTest(103, 103)).toBeNull();
    const bar = root.addChild(new UIElement().set({ interactive: true, rotation: 90 }), {
      offsets: [250, 100, 100, 10]
    });
    expect(document.hitTest(300, 60)).toBe(bar);
    expect(document.hitTest(260, 105)).toBeNull();
  });

  test('clipped children can not be hit outside of the container', () => {
    const { root, document } = setup();
    const group = root.addChild(new UICanvas().set({ clipping: true }), { offsets: [0, 0, 50, 50] });
    const child = group.addChild(new UIButton(), { offsets: [0, 0, 100, 100] });
    expect(document.hitTest(40, 40)).toBe(child);
    expect(document.hitTest(60, 40)).toBeNull();
    group.clipping = false;
    expect(document.hitTest(60, 40)).toBe(child);
  });

  test('disabling or removing a pressed element cancels the press', () => {
    const { root, add, take, send } = setup();
    const a = add('a', 0, 0);
    const b = add('b', 200, 0);
    send('pointerdown', 10, 10);
    take();
    root.enabled = false;
    expect(a.state).toBe('disabled');
    expect(take()).toEqual(['a:pointercancel']);
    expect(send('pointerup', 10, 10)).toBe(false);
    // Clicks on it do not reach what is behind
    expect(send('pointerdown', 10, 10)).toBe(true);
    send('pointerup', 10, 10);
    expect(take()).toEqual([]);
    root.enabled = true;
    send('pointerdown', 210, 10);
    take();
    b.dispose();
    expect(take()).toEqual(['b:pointercancel']);
    expect(send('pointerup', 210, 10)).toBe(false);
  });

  test('a click may close the document', () => {
    const { document, add, send } = setup();
    add('a', 0, 0).on('click', () => document.close());
    send('pointerdown', 10, 10);
    expect(() => send('pointerup', 10, 10)).not.toThrow();
    expect(document.disposed).toBe(true);
  });
});

describe('keyboard and gamepads', () => {
  test('the focus goes to the nearest element in a direction', () => {
    const { document, add } = setup();
    const a = add('a', 0, 0);
    const b = add('b', 0, 60);
    const far = add('far', 0, 200);
    const side = add('side', 150, 70);
    const focused = () => document.focusedElement?.name;
    document.navigate(0, 1);
    expect(focused()).toBe('a');
    expect(a.state).toBe('focused');
    document.navigate(0, 1);
    expect(focused()).toBe('b');
    document.navigate(1, 0);
    expect(focused()).toBe('side');
    // Nothing is above it in its column
    document.navigate(0, -1);
    expect(focused()).toBe('side');
    document.navigate(-1, 0);
    b.enabled = false;
    expect(focused()).toBeUndefined();
    a.focus();
    document.navigate(0, 1);
    expect(focused()).toBe('far');
    far.visible = false;
    document.navigate(0, -1);
    expect(focused()).toBe('a');
    side.focus();
    expect(side.focused).toBe(true);
  });

  test('activating clicks when the key goes up', () => {
    const { document, add, take } = setup();
    const a = add('a', 0, 0);
    let ev: UIPointerEvent | null = null;
    a.on('click', (e) => void (ev = e));
    document.activate(true);
    expect(a.state).toBe('pressed');
    expect(take()).toEqual(['a:focus']);
    document.activate(false);
    expect(take()).toEqual(['a:click']);
    expect(ev!.pointerType).toBe('navigation');
    expect([ev!.x, ev!.y]).toEqual([50, 25]);
    expect(document.activate(false)).toBe(false);
  });

  test('the focus shows only while keys are used, and clicks move it only in modal documents', () => {
    const { document, add, send } = setup();
    const a = add('a', 0, 0);
    const b = add('b', 200, 0);
    document.navigate(1, 0);
    expect(a.state).toBe('focused');
    send('pointermove', 300, 200);
    expect(a.focused).toBe(true);
    expect(a.state).toBe('normal');
    send('pointerdown', 210, 10);
    send('pointerup', 210, 10);
    expect(document.focusedElement).toBe(a);
    document.modal = true;
    send('pointerdown', 210, 10);
    expect(document.focusedElement).toBe(b);
  });

  test('containers can take over directions', () => {
    const { root, document } = setup();
    const events: UINavigationEvent[] = [];
    class Dial extends UICanvas {
      navigate(ev: UINavigationEvent) {
        events.push(ev);
        return true;
      }
    }
    const dial = root.addChild(new Dial());
    const item = dial.addChild(new UIButton());
    document.navigate(0.6, 0.7);
    document.navigate(0.7, 0.6, false);
    expect(document.focusedElement).toBe(item);
    expect(events.map(({ direction, step }) => [direction, step])).toEqual([
      ['down', true],
      ['right', false]
    ]);
  });
});
