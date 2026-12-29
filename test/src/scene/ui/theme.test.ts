import { MemoryFS } from '@zephyr3d/base';
import { setApp } from '../../../../libs/scene/src/app/api';
import { SystemFont } from '../../../../libs/scene/src/text/runtime/system_font';
import { UISlider, UIToggle } from '../../../../libs/scene/src/ui/controls';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import type { UIElement } from '../../../../libs/scene/src/ui/element';
import { UICanvas, UIHBox } from '../../../../libs/scene/src/ui/panels';
import { registerScriptElements } from '../../../../libs/scene/src/ui/script_element';
import { UITheme } from '../../../../libs/scene/src/ui/theme';
import { UIBox, UIButton, UIImage, UIText } from '../../../../libs/scene/src/ui/widgets';
import { ResourceManager } from '../../../../libs/scene/src/utility/serialization/manager';

class IconButton extends UIButton {}

const VFS = new MemoryFS();
const resourceManager = new ResourceManager(VFS);
const engine = {
  VFS,
  resourceManager,
  ui: { theme: '', font: '', fontFamily: '' },
  msdfTextAtlasManager: { whenReady: async () => {}, getAtlas: () => ({ ensureGlyph: () => null }) },
  loadRuntimeScriptClass: async () => ({ cls: IconButton })
};
setApp({ engine } as any);

const RED = [255, 0, 0, 255];
const bytes = (color: ArrayLike<number>) => Array.from(color, (c) => Math.round(c * 255));

async function writeTheme(path: string, samples: UIElement[], font = '') {
  const root = new UIHBox();
  samples.forEach((sample) => root.addChild(sample));
  const theme = new UITheme(root);
  theme.font = font;
  const data = await resourceManager.serializeObject(theme);
  await VFS.writeFile(path, JSON.stringify({ type: 'UITheme', data }), { encoding: 'utf8', create: true });
  resourceManager.VFS; // The cache is asked by path
  (resourceManager as any)._assetManager.invalidateAsset(path);
}

/** A document of some elements with a theme of some samples */
async function setup(samples: UIElement[], elements: UIElement[], theme = '/assets/a.ztheme') {
  if (samples.length > 0) {
    await writeTheme(theme, samples);
  }
  const root = new UICanvas();
  elements.forEach((element) => root.addChild(element));
  const document = new UIDocument(root);
  document.theme = theme;
  document.setTargetSize(1920, 1080);
  await document.whenReady();
  return document;
}

beforeEach(() => {
  engine.ui.theme = '';
});

beforeAll(() => {
  jest.spyOn(SystemFont, 'get').mockReturnValue({
    metrics: { unitsPerEm: 100, ascent: 80, descent: -20, lineGap: 0 },
    findGlyph: () => 1,
    getAdvance: () => 50,
    getKerning: () => 0
  } as unknown as SystemFont);
});

describe('UITheme', () => {
  test('gives elements the style of their class, or that with their style name', async () => {
    const plain = new UIButton();
    const danger = new UIButton().set({ styleName: 'danger' });
    const own = new UIButton().set({ styleName: 'danger', color: '#00f' });
    const unknown = new UIButton().set({ styleName: 'nothing' });
    const document = await setup(
      [
        new UIButton().set({ color: '#0f0', cornerRadius: 3, borderWidth: 2 }),
        new UIButton().set({ styleName: 'danger', color: '#f00', borderWidth: 5 })
      ],
      [plain, danger, own, unknown]
    );
    const read = (button: UIButton) => [bytes(button.color), button.cornerRadius.x, button.borderWidth];
    expect(read(plain)).toEqual([[0, 255, 0, 255], 3, 2]);
    expect(read(danger)).toEqual([RED, 3, 5]);
    expect(read(own)).toEqual([[0, 0, 255, 255], 3, 5]);
    expect(read(unknown)).toEqual(read(plain));
    // They are not set on the elements, and so not saved with them
    expect(plain.isStyleSet('color')).toBe(false);
    const json = await resourceManager.serializeObject(document);
    expect(json.Object.Theme).toBe('/assets/a.ztheme');
    const [first, second] = json.Object.Root.Object.Children;
    expect(first.Object.Color).toBeUndefined();
    expect(second.Object.StyleName).toBe('danger');
    plain.styleName = 'danger';
    expect(read(plain)).toEqual([RED, 3, 5]);
    expect(document.currentTheme!.getStyleNames(plain)).toEqual(['danger']);
    expect(document.currentTheme!.getStyleNames(new UIText())).toEqual([]);
  });

  test('the look of panels is not that of buttons, but classes of a project get that of their base', async () => {
    await registerScriptElements({ ClassName: '/assets/icon_button' }, engine as any);
    const button = new UIButton();
    const slider = new UISlider();
    const icon = new IconButton();
    const samples = [
      new UIBox().set({ color: '#f00', borderWidth: 9 }),
      new UIButton().set({ color: '#0f0' })
    ];
    await setup(samples, [button, slider, icon]);
    expect([button.borderWidth, slider.borderWidth]).toEqual([0, 0]);
    expect(bytes(icon.color)).toEqual([0, 255, 0, 255]);

    const other = new IconButton().set({ styleName: 'danger' });
    await setup(
      [
        new IconButton().set({ borderWidth: 1, color: '#fff' }),
        new UIButton().set({ borderWidth: 2, cornerRadius: 2 }),
        new UIButton().set({ styleName: 'danger', color: '#f00' })
      ],
      [icon, other],
      '/assets/b.ztheme'
    );
    expect([icon.borderWidth, icon.cornerRadius.x]).toEqual([1, 2]);
    // The style chosen for it comes before the one of its class
    expect(bytes(other.color)).toEqual(RED);
  });

  test('what the theme has for an image is not used for another one', async () => {
    const plain = new UIButton();
    const image = new UIButton().set({ image: '/assets/own.png' });
    const region = new UIButton().set({ imageRegion: 'red' });
    const color = new UIButton().set({ color: '#f00' });
    const tinted = new UIButton().set({ styleName: 'icon', image: '/assets/own.png' });
    const toggle = new UIToggle().set({ value: true, image: '/assets/own.png' });
    const picture = new UIImage().set({ image: '/assets/own.png' });
    await setup(
      [
        new UIButton().set({
          image: '/assets/kit.zatlas',
          imageRegion: 'button',
          color: '#888',
          slice: 8,
          hoverColor: '#0f0',
          hoverImageRegion: 'button_hover',
          pressedImage: '/assets/pressed.png'
        }),
        new UIButton().set({ styleName: 'icon', color: '#f00', hoverColor: '#00f' }),
        new UIToggle().set({ onImage: '/assets/on.png', markImage: '/assets/mark.png' }),
        new UIImage().set({ color: '#f00', imageMode: 'contain', imageRegion: 'x' })
      ],
      [plain, image, region, color, tinted, toggle, picture]
    );
    const read = (button: UIButton) => [
      button.image,
      button.imageRegion,
      button.hoverImageRegion,
      button.pressedImage,
      button.slice.x
    ];
    const kit = '/assets/kit.zatlas';
    expect(read(plain)).toEqual([kit, 'button', 'button_hover', '/assets/pressed.png', 8]);
    expect(bytes(plain.hoverColor)).toEqual([0, 255, 0, 255]);
    expect(read(image)).toEqual(['/assets/own.png', '', '', '/assets/own.png', 0]);
    expect(bytes(image.color)).toEqual([255, 255, 255, 255]);
    expect(read(region)).toEqual([kit, 'red', 'red', kit, 0]);
    // The hover color goes with the normal one, which is another here
    expect(read(color)).toEqual(read(plain));
    expect(color.hoverColor.y).toBeLessThan(0.2);
    // Chosen for this button, and so for its image
    expect([bytes(tinted.color), bytes(tinted.hoverColor)]).toEqual([RED, [0, 0, 255, 255]]);
    expect([toggle.onImage, toggle.markImage]).toEqual([null, '/assets/mark.png']);
    expect([bytes(picture.color), picture.imageMode, picture.imageRegion]).toEqual([RED, 'contain', '']);
  });

  test('an element or a style can say that it has no image', async () => {
    const kit = '/assets/kit.zatlas';
    const flat = new UIButton().set({ styleName: 'flat' });
    const none = new UIButton().set({ image: '' });
    const still = new UIButton().set({ hoverImage: '', pressedImageRegion: '' });
    const toggle = new UIToggle().set({ value: true, markImage: '' });
    const samples = [
      new UIButton().set({
        image: kit,
        imageRegion: 'button',
        color: '#f00',
        hoverColor: '#00f',
        hoverImage: '/assets/hover.zatlas',
        hoverImageRegion: 'over',
        pressedImageRegion: 'down'
      }),
      new UIButton().set({ styleName: 'flat', image: '', cornerRadius: 5 }),
      new UIToggle().set({ markImage: kit, markImageRegion: 'mark', markColor: '#f00' })
    ];
    // Also after the elements were saved
    const root = new UICanvas();
    [flat, none, still, toggle].forEach((element) => root.addChild(element));
    const data = await resourceManager.serializeObject(root);
    const saved = await resourceManager.deserializeObject<UICanvas>(null, data);
    const elements = [...saved!.children] as [UIButton, UIButton, UIButton, UIToggle];
    await setup(samples, elements);
    for (const button of elements.slice(0, 2) as UIButton[]) {
      expect([button.image, button.hoverImage, button.imageRegion, button.pressedImageRegion]).toEqual([
        '',
        '',
        '',
        ''
      ]);
      // It has no image they could tint
      expect([bytes(button.color), bytes(button.hoverColor)]).toEqual([RED, [0, 0, 255, 255]]);
    }
    expect([elements[0].cornerRadius.x, elements[1].cornerRadius.x]).toEqual([5, 8]);
    // For a state it means the normal one
    const button = elements[2];
    expect([button.hoverImage, button.hoverImageRegion]).toEqual([kit, 'button']);
    expect([button.pressedImage, button.pressedImageRegion]).toEqual([kit, 'button']);
    expect([elements[3].markImage, elements[3].markImageRegion]).toEqual(['', '']);
    expect(bytes(elements[3].markColor)).toEqual(RED);
  });

  test('taking an image away in the editor also takes away that of the theme', async () => {
    const [own, themed] = [new UIButton().set({ image: '/assets/own.png' }), new UIButton()];
    const plain = new UIBox().set({ image: '/assets/own.png' });
    await setup([new UIButton().set({ image: '/assets/theme.png' })], [own, themed, plain]);
    const image = resourceManager
      .getAllPropertiesByClass(resourceManager.getClassByConstructor(UIBox))
      .find(({ name }) => name === 'Image');
    [own, themed, plain].forEach((element) => image!.set!.call(element, null as any));
    expect([own.image, themed.image, plain.image]).toEqual(['', '', null]);
    // Nothing is saved where there is nothing to say
    expect([own, themed, plain].map((element) => image!.isSet!.call(element))).toEqual([true, true, false]);
    image!.unset!.call(themed);
    expect(themed.image).toBe('/assets/theme.png');
  });

  test('comes from the document, or else from the project, and can be changed', async () => {
    await writeTheme('/assets/a.ztheme', [new UIText().set({ fontSize: 40 })], '/assets/a.ttf');
    await writeTheme('/assets/b.ztheme', [new UIText().set({ fontSize: 60 })]);
    engine.ui.theme = '/assets/b.ztheme';
    const text = new UIText().set({ text: 'a' });
    const document = await setup([], [text], '');
    expect(text.fontSize).toBe(60);
    document.theme = '/assets/a.ztheme';
    await document.whenReady();
    expect(text.fontSize).toBe(40);
    document.theme = '';
    expect(text.fontSize).toBe(60);
    // Another file at the same path
    await writeTheme('/assets/b.ztheme', [new UIText().set({ fontSize: 80 })]);
    expect(document.reloadAsset('/assets/b.ztheme')).toBe(true);
    expect(text.fontSize).toBe(60);
    await document.whenReady();
    expect(text.fontSize).toBe(80);
    expect(document.reloadAsset('/assets/c.ztheme')).toBe(false);
  });

  test('shows its own samples as the elements they stand for', async () => {
    const plain = new UIButton().set({ color: '#f00', borderWidth: 2 });
    const named = new UIButton().set({ styleName: 'big', cornerRadius: 30 });
    const label = named.addChild(new UIText().set({ text: 'a', fontSize: 99 }));
    const group = new UIHBox();
    group.addChild(named);
    const root = new UICanvas();
    root.addChild(plain);
    root.addChild(group);
    const text = root.addChild(new UIText());
    const theme = new UITheme(root);
    // What is in a button only shows how it looks with something in it
    expect(theme.samples).toEqual([plain, named, text]);
    expect(text.fontSize).toBe(24);
    expect([bytes(named.color), named.borderWidth, named.cornerRadius.x]).toEqual([RED, 2, 30]);
    text.fontSize = 50;
    label.resetStyle('fontSize');
    expect(label.fontSize).toBe(50);
    plain.borderWidth = 4;
    expect(named.borderWidth).toBe(4);
    plain.dispose();
    expect(named.borderWidth).toBe(0);
    engine.ui.theme = '/assets/a.ztheme';
    expect(named.borderWidth).toBe(0);
  });

  test('is told when a file is no theme', async () => {
    await VFS.writeFile('/assets/wrong.ztheme', '{"type":"UIDocument","data":{}}', {
      encoding: 'utf8',
      create: true
    });
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const button = new UIButton();
    await setup([], [button], '/assets/wrong.ztheme');
    expect(button.borderWidth).toBe(0);
    expect(error.mock.calls.flat().join()).toContain('this is not a theme');
    error.mockRestore();
  });
});
