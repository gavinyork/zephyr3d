import { setApp } from '../../../../libs/scene/src/app/api';
import { Locale } from '../../../../libs/scene/src/text/locale';
import type { LanguageData } from '../../../../libs/scene/src/text/locale';
import { UISlider, UIToggle } from '../../../../libs/scene/src/ui/controls';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import type { UIElement } from '../../../../libs/scene/src/ui/element';
import type { UIPointerInput } from '../../../../libs/scene/src/ui/events';
import { UIManager } from '../../../../libs/scene/src/ui/manager';
import { UICanvas, UIHBox } from '../../../../libs/scene/src/ui/panels';
import { UITheme } from '../../../../libs/scene/src/ui/theme';
import { UIBox, UIButton } from '../../../../libs/scene/src/ui/widgets';
import { ResourceManager } from '../../../../libs/scene/src/utility/serialization/manager';
import {
  FakeContext,
  install,
  interact,
  settle,
  setup as setupAudio,
  uninstall
} from '../../audio/fake_webaudio';

const BANK = {
  type: 'SoundBank',
  data: {
    source: '/assets/ui.wav',
    cues: { hover: { start: 0, end: 1 }, click: { start: 1, end: 2 }, confirm: { start: 2, end: 4 } }
  }
};
const FILES = ['hover', 'press', 'click', 'on', 'off', 'change', 'ok', 'hao', 'ui'];

beforeEach(install);
afterEach(uninstall);

/** A document of 400 x 300 in an application that is heard, unless it is locked */
async function setup({ locked = false, designMode = false } = {}) {
  FakeContext.autoplay = !locked;
  const { system, vfs } = setupAudio();
  await settle();
  for (const name of FILES) {
    await vfs.writeFile(`/assets/${name}.wav`, new Uint8Array(10).fill(0x52).buffer, { create: true });
  }
  await vfs.writeFile('/assets/ui.zsnd', JSON.stringify(BANK), { encoding: 'utf8', create: true });
  const resourceManager = new ResourceManager(vfs);
  const ui = { theme: '', font: '', fontFamily: '' };
  const engine = {
    VFS: vfs,
    audio: system,
    ui,
    resourceManager,
    msdfTextAtlasManager: { whenReady: async () => {}, getAtlas: () => ({ ensureGlyph: () => null }) }
  };
  setApp({ engine } as any);
  const played: string[] = [];
  const play = system.play.bind(system);
  jest.spyOn(system, 'play').mockImplementation((source, options) => {
    const name = String(source).replace(/^\/assets\/|\.wav$/g, '');
    played.push(options?.cue ? `${name}#${options.cue}` : name);
    expect([options?.bus, options?.loop]).toEqual(['UI', false]);
    return play(source, options);
  });
  const preload = jest.spyOn(system, 'preload');
  const root = new UICanvas();
  const document = new UIDocument(root, designMode);
  document.designWidth = 400;
  document.designHeight = 300;
  document.setTargetSize(400, 300);
  const add = <T extends UIElement>(element: T, x = 0, y = 0, width = 100, height = 50) =>
    root.addChild(element, { offsets: [x, y, width, height] });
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
  const take = () => played.splice(0);
  const loaded = () => preload.mock.calls.flatMap(([paths]) => paths);
  return { system, vfs, engine, resourceManager, root, document, add, send, click, take, loaded };
}

const sound = (name: string) => `/assets/${name}.wav`;

function makeButton() {
  return Object.assign(new UIButton(), {
    hoverSound: sound('hover'),
    pressedSound: sound('press'),
    clickSound: sound('click')
  });
}

describe('sounds of controls', () => {
  test('a button is heard when the mouse comes to it, when it is pressed and when it is clicked', async () => {
    const { add, send, take } = await setup();
    const button = add(makeButton());
    const heard: string[][] = [];
    button.on('click', () => void heard.push(take()));
    send('pointermove', 10, 10);
    expect(take()).toEqual(['hover']);
    send('pointermove', 20, 10);
    expect(take()).toEqual([]);
    send('pointerdown', 20, 10);
    expect(take()).toEqual(['press']);
    send('pointerup', 20, 10);
    // Before what the game does with the click, which may close the document
    expect(heard).toEqual([['click']]);
    send('pointermove', 200, 200);
    send('pointermove', 20, 10);
    expect(take()).toEqual(['hover']);
  });

  test('a press that leaves the button and comes back is not heard again', async () => {
    const { add, send, take } = await setup();
    add(makeButton());
    send('pointermove', 10, 10);
    send('pointerdown', 10, 10);
    take();
    send('pointermove', 200, 200);
    send('pointermove', 10, 10);
    send('pointermove', 200, 200);
    send('pointerup', 200, 200);
    expect(take()).toEqual([]);
  });

  test('fingers do not hover', async () => {
    const { add, click, take } = await setup();
    add(makeButton());
    click(10, 10, 'touch');
    expect(take()).toEqual(['press', 'click']);
  });

  test('disabled controls and documents that are edited make no sound', async () => {
    const { add, send, click, take } = await setup();
    const button = add(makeButton());
    button.enabled = false;
    send('pointermove', 10, 10);
    click(10, 10);
    expect(take()).toEqual([]);
    const edited = await setup({ designMode: true });
    edited.add(makeButton());
    edited.document.updateLayout();
    await edited.document.whenReady();
    edited.send('pointermove', 10, 10);
    edited.click(10, 10);
    expect(edited.take()).toEqual([]);
    expect(edited.loaded()).toEqual([]);
  });

  test('only the innermost of controls in each other is heard', async () => {
    const { add, send, click, take } = await setup();
    const card = add(makeButton(), 0, 0, 200, 200);
    const inner = card.addChild(new UICanvas());
    Object.assign(inner.slot, { hAlign: 'fill', vAlign: 'fill' });
    const close = inner.addChild(new UIButton(), { offsets: [100, 0, 50, 50] });
    close.clickSound = sound('off');
    const picture = inner.addChild(new UIBox(), { offsets: [0, 100, 50, 50] });
    picture.interactive = true;
    send('pointermove', 120, 20);
    // The one in it has no sound for this
    expect(take()).toEqual([]);
    click(120, 20);
    expect(take()).toEqual(['off']);
    send('pointermove', 10, 10);
    expect(take()).toEqual([]);
    click(20, 120);
    expect(take()).toEqual(['press', 'click']);
    close.enabled = false;
    click(120, 20);
    expect(take()).toEqual([]);
  });

  test('a toggle tells whether it is on now, and only what the user does is heard', async () => {
    const { add, click, take } = await setup();
    const make = (y: number) =>
      add(
        Object.assign(new UIToggle(), { group: 'a', onSound: sound('on'), offSound: sound('off') }),
        0,
        y,
        30,
        30
      );
    const a = make(0);
    const b = make(50);
    click(10, 10);
    expect(take()).toEqual(['on']);
    // The other one goes off by itself
    click(10, 60);
    expect([a.value, b.value, take()]).toEqual([false, true, ['on']]);
    click(10, 60);
    expect(take()).toEqual([]);
    b.group = '';
    click(10, 60);
    expect(take()).toEqual(['off']);
    b.value = true;
    expect(take()).toEqual([]);
    b.toggle();
    expect(take()).toEqual(['off']);
  });

  test('a slider is heard once when it is let go of, and with each step of the keys', async () => {
    const { add, document, send, click, take } = await setup();
    const slider = add(
      Object.assign(new UISlider(), { changeSound: sound('change'), hoverSound: sound('hover') })
    );
    let heardBefore = -1;
    slider.on('commit', () => void (heardBefore = take().length));
    send('pointermove', 50, 25);
    expect(take()).toEqual(['hover']);
    send('pointerdown', 20, 25);
    send('pointermove', 60, 25);
    send('pointermove', 70, 25);
    expect(take()).toEqual([]);
    send('pointerup', 70, 25);
    // After the game has got the value, which may be the volume
    expect([heardBefore, take()]).toEqual([0, ['change']]);
    click(70, 25);
    expect(take()).toEqual([]);
    document.focusedElement = slider;
    document.navigate(1, 0);
    document.navigate(1, 0);
    expect(take()).toEqual(['change']);
    slider.value = 0;
    expect(take()).toEqual([]);
  });

  test('what is chosen and pressed with keys or a gamepad is heard like with the mouse', async () => {
    const { add, document, take } = await setup();
    add(makeButton());
    const second = add(makeButton(), 0, 100);
    document.navigate(0, 1);
    expect(take()).toEqual(['hover']);
    document.navigate(0, 1);
    expect([document.focusedElement, take()]).toEqual([second, ['hover']]);
    // There is nothing further down
    document.navigate(0, 1);
    expect(take()).toEqual([]);
    document.activate(true);
    expect(take()).toEqual(['press']);
    document.activate(false);
    expect(take()).toEqual(['click']);
    document.focusNext();
    expect(take()).toEqual(['hover']);
    // By a script
    document.focusedElement = second;
    document.focusDefault();
    expect(take()).toEqual([]);
  });

  test('what comes to a mouse that lies still is not heard', async () => {
    const { root, add, document, send, take } = await setup();
    const button = add(makeButton(), 0, 100);
    send('pointermove', 10, 10);
    button.slot = Object.assign(button.slot, { offsets: [0, 0, 100, 50] });
    send('pointermove', 10, 10);
    expect([button.hovered, take()]).toEqual([true, []]);
    root.removeChild(button);
    document.dispose();
  });

  test('a menu that opens under the mouse is not heard, its buttons are', async () => {
    const { engine, take } = await setup();
    let handler: (ev: unknown) => boolean = () => false;
    const canvas = { style: { cursor: '' }, addEventListener() {} };
    const manager = new UIManager(engine as any);
    setApp({
      engine: Object.assign(engine, { ui: manager, _attachDeclaredScripts: async () => {} }),
      inputManager: {
        useFirst: (fn: typeof handler, ctx: unknown) => (handler = fn.bind(ctx)),
        _setCaptured() {}
      },
      options: { canvas },
      device: {
        getBackBufferWidth: () => 400,
        getBackBufferHeight: () => 300,
        getScaleX: () => 1,
        getScaleY: () => 1
      }
    } as any);
    const move = (x: number, y: number) =>
      handler({ type: 'pointermove', offsetX: x, offsetY: y, pointerId: 1, pointerType: 'mouse', button: 0 });
    const make = () => {
      const root = new UICanvas();
      const document = new UIDocument(root);
      document.scaleMode = 'none';
      return { document, button: root.addChild(makeButton(), { offsets: [0, 0, 100, 50] }) };
    };
    await manager.open(make().document);
    move(200, 200);
    move(10, 10);
    expect(take()).toEqual(['hover']);
    const menu = make();
    await manager.open(menu.document, { modal: true });
    manager._update(0.016);
    expect([menu.button.hovered, take()]).toEqual([true, []]);
    move(200, 200);
    move(10, 10);
    expect(take()).toEqual(['hover']);
  });
});

describe('where sounds come from', () => {
  test('a theme has them for all buttons, a cue belongs to its sound bank', async () => {
    const { root, document, vfs, resourceManager, send, click, take } = await setup();
    const samples = new UIHBox();
    samples.addChild(
      Object.assign(new UIButton(), {
        hoverSound: '/assets/ui.zsnd',
        hoverSoundCue: 'hover',
        clickSound: '/assets/ui.zsnd',
        clickSoundCue: 'click'
      })
    );
    samples.addChild(Object.assign(new UIButton(), { styleName: 'primary', clickSoundCue: 'confirm' }));
    const data = await resourceManager.serializeObject(new UITheme(samples));
    await vfs.writeFile('/assets/a.ztheme', JSON.stringify({ type: 'UITheme', data }), {
      encoding: 'utf8',
      create: true
    });
    const add = (y: number, props: Partial<UIButton>) =>
      root.addChild(Object.assign(new UIButton(), props), { offsets: [0, y, 100, 50] });
    const buttons = [
      add(0, {}),
      add(50, { styleName: 'primary' }),
      add(100, { clickSound: sound('ok') }),
      add(150, { clickSound: '' })
    ];
    document.theme = '/assets/a.ztheme';
    await document.whenReady();
    send('pointermove', 10, 10);
    expect(take()).toEqual(['ui.zsnd#hover']);
    const heard = buttons.map((_, i) => {
      click(10, 50 * i + 10);
      return take();
    });
    expect(heard).toEqual([['ui.zsnd#click'], ['ui.zsnd#confirm'], ['ok'], []]);
    expect(buttons[2].clickSoundCue).toBe('');
  });

  test('they are saved, a silent one as well', async () => {
    const { root, document, resourceManager } = await setup();
    root.addChild(
      Object.assign(new UIButton(), { hoverSound: '', clickSound: '/assets/ui.zsnd', clickSoundCue: 'click' })
    );
    root.addChild(Object.assign(new UISlider(), { changeSound: sound('change') }));
    const data = await resourceManager.serializeObject(document);
    const copy = (await resourceManager.deserializeObject<UIDocument>(null, data))!;
    const [button, slider] = (copy.root as UICanvas).children as [UIButton, UISlider];
    expect([button.isStyleSet('hoverSound'), button.hoverSound]).toEqual([true, '']);
    expect([button.clickSound, button.clickSoundCue]).toEqual(['/assets/ui.zsnd', 'click']);
    expect(button.isStyleSet('pressedSound')).toBe(false);
    expect(slider.changeSound).toBe(sound('change'));
  });

  test('the cues of a sound bank are offered for its property', async () => {
    const { resourceManager } = await setup();
    const props = resourceManager.getAllPropertiesByClass(resourceManager.getClassByConstructor(UIButton)!);
    const prop = props.find(({ name }) => name === 'ClickSoundCue')!;
    const button = Object.assign(new UIButton(), { clickSound: '/assets/ok.wav' });
    expect([prop.isHidden!.call(button, 0, button), prop.options!.suggestions!(button)]).toEqual([true, []]);
    button.clickSound = '/assets/ui.zsnd';
    expect(prop.isHidden!.call(button, 0, button)).toBe(false);
    prop.options!.suggestions!(button);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prop.options!.suggestions!(button)).toEqual(['click', 'confirm', 'hover']);
  });

  test('a language has other files for them', async () => {
    const { add, document, click, take, loaded } = await setup();
    add(Object.assign(new UIButton(), { clickSound: sound('ok') }));
    const make = (language: string, assets: Record<string, string>) =>
      new Locale([{ language, name: '', font: '', fontFamily: '', texts: {}, assets } as LanguageData]);
    document.locale = make('en', {});
    await document.whenReady();
    click(10, 10);
    document.locale = make('zh-CN', { [sound('ok')]: sound('hao') });
    await document.whenReady();
    click(10, 10);
    expect(take()).toEqual(['ok', 'hao']);
    expect(loaded()).toEqual([sound('ok'), sound('hao')]);
  });

  test('they are loaded when the control is shown, once, and again when it gets others', async () => {
    const { add, document, loaded } = await setup();
    const first = add(makeButton());
    add(makeButton(), 0, 50);
    await document.whenReady();
    expect(loaded().sort()).toEqual([sound('click'), sound('hover'), sound('press')]);
    first.clickSound = sound('ok');
    await document.whenReady();
    expect(loaded().slice(3)).toEqual([sound('ok')]);
    expect(document.reloadAsset(sound('ok'))).toBe(true);
    expect(loaded().slice(4)).toEqual([sound('ok')]);
  });

  test('one that can not be loaded is not tried again with each click', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { add, document, click, take } = await setup();
    add(Object.assign(new UIButton(), { clickSound: '/assets/none.wav' }));
    await document.whenReady();
    await new Promise((resolve) => setTimeout(resolve, 20));
    click(10, 10);
    expect(take()).toEqual([]);
    error.mockRestore();
    warn.mockRestore();
  });
});

describe('before the page may be heard', () => {
  test('the press that starts the output is heard, moving the mouse is not and blocks nothing', async () => {
    const { system, add, document, send, click, take } = await setup({ locked: true });
    const blocked = jest.fn();
    system.on('blocked', blocked);
    add(makeButton());
    await document.whenReady();
    send('pointermove', 10, 10);
    await settle();
    expect(take()).toEqual([]);
    FakeContext.activation = true;
    click(10, 10);
    FakeContext.activation = false;
    await settle();
    expect(take().sort()).toEqual(['click', 'press']);
    system._update();
    await settle();
    expect(blocked).not.toHaveBeenCalled();
  });

  test('a press that can not start it is not heard later', async () => {
    const { system, add, document, take } = await setup({ locked: true });
    add(makeButton());
    document.activate(true);
    document.activate(false);
    await settle();
    expect(take()).toEqual([]);
    const now = jest.spyOn(performance, 'now').mockReturnValue(performance.now() + 1000);
    await interact();
    expect(system.state).toBe('running');
    expect(take()).toEqual([]);
    now.mockRestore();
  });
});
