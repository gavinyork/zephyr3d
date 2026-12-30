import { MemoryFS } from '@zephyr3d/base';
import { createNullDevice } from '@zephyr3d/backend-null';
import type { AbstractDevice, Texture2D } from '@zephyr3d/device';
import { setApp } from '../../../../libs/scene/src/app/api';
import type { ImageAtlasData } from '../../../../libs/scene/src/asset/image_atlas';
import { formatImageAtlas, ImageAtlas, parseImageAtlas } from '../../../../libs/scene/src/asset/image_atlas';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import { UIPainter } from '../../../../libs/scene/src/ui/painter';
import type { UIBoxStyle } from '../../../../libs/scene/src/ui/painter';
import { UICanvas } from '../../../../libs/scene/src/ui/panels';
import type { QuadBatch, QuadDesc } from '../../../../libs/scene/src/ui/quad_batch';
import { QuadKind } from '../../../../libs/scene/src/ui/quad_batch';
import { UIToggle } from '../../../../libs/scene/src/ui/controls';
import { UIButton, UIImage, UIProgressBar } from '../../../../libs/scene/src/ui/widgets';
import { ResourceManager } from '../../../../libs/scene/src/utility/serialization/manager';

const DATA: ImageAtlasData = {
  image: '/assets/ui/hud.png',
  size: [100, 50],
  regions: [
    { name: 'panel', rect: [0, 0, 40, 20], border: [8, 4, 8, 4] },
    { name: 'icon', rect: [50, 10, 20, 20] },
    { name: 'gem', rect: [80, 0, 10, 10], trim: [2, 4, 8, 6], pivot: [0.5, 1] }
  ]
};
const atlas = new ImageAtlas(DATA);
const region = (name: string) => atlas.getRegion(name)!;

describe('.zatlas data', () => {
  test('is read as it was written, with a line for each region', () => {
    const text = formatImageAtlas(DATA);
    expect(parseImageAtlas(JSON.parse(text))).toEqual(DATA);
    expect(text.split('\n').filter((line) => line.includes('"rect"'))).toHaveLength(3);
    const empty = { ...DATA, regions: [] };
    expect(parseImageAtlas(JSON.parse(formatImageAtlas(empty)))).toEqual(empty);
  });

  test('is refused when it is something else or damaged', () => {
    const file = (regions: unknown[]) => ({ type: 'ImageAtlas', data: { ...DATA, regions } });
    expect(() => parseImageAtlas({ type: 'UIDocument', data: {} })).toThrow('not an image atlas');
    expect(() => parseImageAtlas(null)).toThrow('not an image atlas');
    expect(() => parseImageAtlas(file([{ name: 'a', rect: [0, 0, 1] }]))).toThrow("'a'");
    const same = { name: 'a', rect: [0, 0, 1, 1] };
    expect(() => parseImageAtlas(file([same, same]))).toThrow("several regions named 'a'");
  });

  test('gives the size with the edges that were cut off', () => {
    const gem = region('gem');
    expect([gem.width, gem.height]).toEqual([20, 20]);
    expect(gem.uvBounds).toEqual([0.8, 0, 0.9, 0.2]);
    [0.78, -0.08, 0.98, 0.32].forEach((value, i) => expect(gem.uv[i]).toBeCloseTo(value));
    expect([gem.hasBorder, region('panel').hasBorder]).toEqual([false, true]);
    expect(atlas.getRegion('nothing')).toBeNull();
  });
});

describe('UIPainter with a region', () => {
  // The texture may be smaller than the image the regions were made for
  const texture = { width: 50, height: 25 } as Texture2D;
  const draw = (style: UIBoxStyle, width = 80, height = 40) => {
    const quads: QuadDesc[] = [];
    const batch = { addQuad: (quad: QuadDesc) => quads.push(quad) } as unknown as QuadBatch;
    new UIPainter(batch).drawBox(0, 0, width, height, { texture, ...style });
    return quads[0];
  };

  test('slices by its borders unless told otherwise', () => {
    const quad = draw({ region: region('panel') });
    expect(quad.kind).toBe(QuadKind.NineSlice);
    expect(quad.uv).toEqual([0, 0, 0.4, 0.4]);
    // In texels, each of which covers two pixels of the image
    expect(quad.shape).toEqual([4, 2, 4, 2]);
    expect(quad.scale).toBe(2);
    expect(draw({ region: region('panel'), mode: 'stretch' }).kind).toBe(QuadKind.Box);
    expect(draw({ region: region('panel'), slice: 6, imageScale: 0.5 })).toMatchObject({
      shape: [3, 3, 3, 3],
      scale: 1
    });
    expect(draw({ region: region('icon') }).kind).toBe(QuadKind.Box);
  });

  test('keeps the proportions with the edges that were cut off', () => {
    const quad = draw({ region: region('gem'), mode: 'contain' });
    expect([quad.x, quad.y, quad.width, quad.height]).toEqual([20, 0, 40, 40]);
    expect(quad.uv).toEqual(Array.from(region('gem').uv));
    expect(quad.uvBounds).toBe(region('gem').uvBounds);
  });

  test('tiles in the shader, and by the sampler where there is only one image', () => {
    const quad = draw({ region: region('icon'), mode: 'tile', imageScale: 1.5 });
    expect(quad.kind).toBe(QuadKind.Tile);
    expect(quad.scale).toBeCloseTo(3);
    expect(quad.repeat).toBeUndefined();
    const whole = draw({ mode: 'tile' }, 100, 50);
    expect(whole).toMatchObject({ kind: QuadKind.Box, repeat: true, uv: [0, 0, 2, 2] });
    const part = draw({ mode: 'tile', uv: [0.5, 1, 1, 0] });
    expect(part).toMatchObject({ kind: QuadKind.Tile, scale: 1, uvBounds: [0.5, 0, 1, 1] });
  });

  test('takes a part of the region', () => {
    const [left, top, right, bottom] = Array.from(draw({ region: region('icon'), uv: [0.5, 0, 1, 1] }).uv!);
    [0.6, 0.2, 0.7, 0.6].forEach((value, i) => expect([left, top, right, bottom][i]).toBeCloseTo(value));
  });

  test('uncovers it around the center', () => {
    expect(draw({ region: region('panel'), sweep: 0.3 })).toMatchObject({
      kind: QuadKind.Sweep,
      shape: [0.3, 0, 0, 0]
    });
    expect(draw({ sweep: 0 })).toBeUndefined();
    expect(draw({ sweep: 1 }).kind).toBe(QuadKind.Box);
  });
});

describe('elements with an image atlas', () => {
  const PATH = '/assets/ui/hud.zatlas';
  let device: AbstractDevice;
  beforeAll(async () => {
    device = await createNullDevice();
  });
  async function setup() {
    const VFS = new MemoryFS();
    const resourceManager = new ResourceManager(VFS);
    const engine = { VFS, resourceManager, msdfTextAtlasManager: { whenReady: async () => {} } };
    setApp({ engine, device } as any);
    const textures: Record<string, Texture2D> = {};
    resourceManager.fetchTexture = (async (path: string) =>
      (textures[path] ??= device.createTexture2D('rgba8unorm', 100, 50)!)) as any;
    const write = (data: ImageAtlasData) =>
      VFS.writeFile(PATH, formatImageAtlas(data), { encoding: 'utf8', create: true });
    await VFS.makeDirectory('/assets/ui', true);
    await write(DATA);
    const root = new UICanvas();
    const document = new UIDocument(root);
    document.setTargetSize(1920, 1080);
    return { document, root, textures, write, resourceManager };
  }

  test('take size, borders and mode from the region', async () => {
    const { document, root } = await setup();
    const slot = { autoSize: true };
    const panel = root.addChild(new UIImage().set({ image: PATH, imageRegion: 'panel' }), slot);
    const gem = root.addChild(new UIImage().set({ image: PATH, imageRegion: 'gem', imageScale: 2 }), slot);
    const all = root.addChild(new UIImage().set({ image: PATH }), slot);
    expect(panel.imageMode).toBe('stretch');
    await document.whenReady();
    expect([panel.actualWidth, panel.actualHeight]).toEqual([40, 20]);
    expect([gem.actualWidth, gem.actualHeight]).toEqual([40, 40]);
    expect([all.actualWidth, all.actualHeight]).toEqual([100, 50]);
    expect([panel.imageMode, Array.from(panel.slice)]).toEqual(['slice', [8, 4, 8, 4]]);
    expect([gem.imageMode, panel.isStyleSet('slice')]).toEqual(['stretch', false]);
    document.dispose();
  });

  test('need the path only once', () => {
    const image = (button: UIButton, state: 'normal' | 'hover' | 'pressed') =>
      (button as any).getStateImage(state);
    const button = new UIButton().set({ image: PATH, imageRegion: 'panel', hoverImageRegion: 'icon' });
    expect(image(button, 'normal')).toEqual({ image: PATH, region: 'panel' });
    expect(image(button, 'hover')).toEqual({ image: PATH, region: 'icon' });
    expect(image(button, 'pressed')).toEqual({ image: PATH, region: 'panel' });
    // Another image has other regions
    button.pressedImage = '/assets/down.png';
    expect(image(button, 'pressed')).toEqual({ image: '/assets/down.png', region: '' });

    const bar = new UIProgressBar().set({ image: PATH, imageRegion: 'panel' });
    expect((bar as any).getPartImage('fillImage')).toEqual({ image: null, region: '' });
    bar.fillImageRegion = 'icon';
    expect((bar as any).getPartImage('fillImage')).toEqual({ image: PATH, region: 'icon' });

    const toggle = new UIToggle().set({ image: PATH, imageRegion: 'panel', onImageRegion: 'gem' });
    expect(image(toggle as any, 'normal').region).toBe('panel');
    toggle.value = true;
    expect(image(toggle as any, 'hover').region).toBe('gem');
  });

  test('tell once about a region that does not exist', async () => {
    const { document, root } = await setup();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    root.addChild(new UIImage().set({ image: PATH, imageRegion: 'nothing' }));
    await document.whenReady();
    document.root.invalidateLayout();
    await document.whenReady();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    document.dispose();
  });

  test('follow changes of the file, showing what was there until then', async () => {
    const { document, root, write, resourceManager } = await setup();
    const image = root.addChild(new UIImage().set({ image: PATH, imageRegion: 'icon' }), { autoSize: true });
    await document.whenReady();
    await write({ ...DATA, regions: [{ name: 'icon', rect: [0, 0, 30, 10] }] });
    resourceManager.assetManager.invalidateAsset(PATH);
    expect(document.reloadAsset('/assets/other.png')).toBe(false);
    expect(document.reloadAsset(PATH)).toBe(true);
    document.root.invalidateLayout();
    document.updateLayout();
    expect(image.desiredSize.width).toBe(20);
    await document.whenReady();
    expect(image.desiredSize).toEqual({ width: 30, height: 10 });
    document.dispose();
  });

  test('are kept in .zui files', async () => {
    const { resourceManager } = await setup();
    const root = new UICanvas();
    root.addChild(
      new UIButton().set({ name: 'ok', image: PATH, imageRegion: 'panel', hoverImageRegion: 'icon' })
    );
    const json = await resourceManager.serializeObject(new UIDocument(root));
    expect(JSON.stringify(json)).toContain('"ImageRegion":"panel"');
    expect(JSON.stringify(json)).not.toContain('PressedImageRegion');
    const copy = (await resourceManager.deserializeObject<UIDocument>(null, json!))!.get('ok', UIButton);
    expect([copy.imageRegion, copy.hoverImageRegion, copy.pressedImageRegion]).toEqual([
      'panel',
      'icon',
      'panel'
    ]);
  });
});
