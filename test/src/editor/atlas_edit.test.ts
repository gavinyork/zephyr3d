import { MemoryFS } from '@zephyr3d/base';
import { setApp } from '../../../libs/scene/src/app/api';
import type { ImageAtlasData } from '@zephyr3d/scene';
import { formatImageAtlas, parseImageAtlas, ResourceManager } from '@zephyr3d/scene';
import type { AtlasPixels, AtlasRect } from '../../../utility/editor/src/core/services/atlasregions';
import {
  addSlices,
  checkRegions,
  limitBorder,
  pickRegion,
  scaleRegions,
  shrinkRect,
  sliceGrid,
  sliceIslands
} from '../../../utility/editor/src/core/services/atlasregions';
import type { PackPicture } from '../../../utility/editor/src/core/services/atlaspacker';
import { packPictures, packRects } from '../../../utility/editor/src/core/services/atlaspacker';
import { isFrameList, readFrameList } from '../../../utility/editor/src/core/services/atlasimport';
import type { AtlasImageAccess } from '../../../utility/editor/src/core/services/atlassession';
import { AtlasEditSession } from '../../../utility/editor/src/core/services/atlassession';
import type { SessionFile } from '../../../utility/editor/src/core/services/assetsession';
import { PRNG } from '../../../libs/base/src/prng';

const VFS = new MemoryFS();
setApp({ engine: { VFS, resourceManager: new ResourceManager(VFS) } } as any);

/** An image from lines of text: a space is transparent, other characters are colors */
function draw(...lines: string[]): AtlasPixels {
  const width = lines[0].length;
  const data = new Uint8Array(width * lines.length * 4);
  lines.forEach((line, y) =>
    [...line].forEach((char, x) => {
      if (char !== ' ') {
        data.set([char.charCodeAt(0), 7, 9, 255], (y * width + x) * 4);
      }
    })
  );
  return { width, height: lines.length, data };
}
/** The other way round, for a part of an image */
function read({ width, data }: AtlasPixels, [left, top, w, h]: readonly number[]) {
  return Array.from({ length: h }, (_, y) =>
    Array.from({ length: w }, (_, x) => {
      const i = ((top + y) * width + left + x) * 4;
      return data[i + 3] ? String.fromCharCode(data[i]) : ' ';
    }).join('')
  );
}

const atlasOf = (...regions: ImageAtlasData['regions']): ImageAtlasData => ({
  image: '/assets/a.png',
  size: [100, 50],
  regions
});

describe('cutting an image into regions', () => {
  test('cells of a table', () => {
    expect(sliceGrid(100, 50, { cell: [40, 20] })).toEqual([
      [0, 0, 40, 20],
      [40, 0, 40, 20],
      [0, 20, 40, 20],
      [40, 20, 40, 20]
    ]);
    const options = { cell: [10, 10], margin: [2, 1], spacing: [3, 4], count: [0, 1] } as const;
    expect(sliceGrid(41, 50, options).map(([x, y]) => [x, y])).toEqual([
      [2, 1],
      [15, 1],
      [28, 1]
    ]);
    expect(() => sliceGrid(41, 50, { cell: [0, 10] })).toThrow('at least one pixel');
    expect(() => sliceGrid(5000, 5000, { cell: [1, 1] })).toThrow('more than');
  });

  test('parts with transparent space between them, by rows', () => {
    const image = draw(
      '  aa     b  ',
      '  aa   bbb  ',
      ' a       b  ',
      '            ',
      'cccc    dd  ',
      'c  c     d  ',
      'c xc        ',
      'cccc       e'
    );
    expect(sliceIslands(image)).toEqual([
      [2, 0, 2, 2],
      [7, 0, 3, 3],
      // Touching the first one only at a corner
      [1, 2, 1, 1],
      // With another part inside of it
      [0, 4, 4, 4],
      [8, 4, 2, 2],
      [11, 7, 1, 1]
    ]);
    expect(sliceIslands(image, 0, 2)).toHaveLength(4);
    expect(sliceIslands(image, 255)).toEqual([]);
    expect(shrinkRect(image, [6, 3, 6, 4])).toEqual([8, 4, 2, 2]);
    expect(shrinkRect(image, [0, 3, 12, 1])).toBeNull();
  });

  test('regions keep their names when it is done again', () => {
    const data = atlasOf(
      { name: 'ok', rect: [0, 0, 20, 20], border: [4, 4, 4, 4] },
      { name: 'r_1', rect: [50, 0, 10, 10] }
    );
    const rects: AtlasRect[] = [
      [1, 1, 18, 18],
      [30, 0, 10, 10],
      [50, 0, 10, 10],
      [70, 0, 10, 10]
    ];
    addSlices(data, rects, 'r_', true);
    expect(data.regions.map(({ name }) => name)).toEqual(['ok', 'r_0', 'r_1', 'r_2']);
    expect(data.regions[0]).toEqual({ name: 'ok', rect: [1, 1, 18, 18], border: [4, 4, 4, 4] });
    addSlices(data, [[0, 30, 5, 5]], 'r_', false);
    expect(data.regions[4].name).toBe('r_3');
    checkRegions(data);
  });

  test('borders, picking and other sizes', () => {
    const data = atlasOf(
      { name: 'big', rect: [0, 0, 60, 40], border: [50, 5, 50, 0], trim: [2, 0, 0, 0] },
      { name: 'small', rect: [10, 10, 10, 10] }
    );
    limitBorder(data.regions[0]);
    expect(data.regions[0].border).toEqual([50, 5, 12, 0]);
    expect([pickRegion(data, 12, 12)?.name, pickRegion(data, 30, 12)?.name]).toEqual(['small', 'big']);
    expect(pickRegion(data, 60, 12)).toBeNull();
    scaleRegions(data, 50, 25);
    expect(data).toMatchObject({
      size: [50, 25],
      regions: [{ rect: [0, 0, 30, 20], border: [25, 3, 6, 0], trim: [1, 0, 0, 0] }, { rect: [5, 5, 5, 5] }]
    });
    const refuse = (region: object, text: string) =>
      expect(() => checkRegions(atlasOf({ name: 'x', rect: [0, 0, 10, 10], ...region }))).toThrow(text);
    refuse({ rect: [95, 0, 10, 10] }, 'not in the image');
    refuse({ rect: [0.5, 0, 10, 10] }, 'whole pixels');
    refuse({ border: [6, 0, 6, 0] }, 'do not fit');
    refuse({ name: ' ' }, 'needs a name');
  });
});

describe('packing images', () => {
  const overlaps = (a: AtlasRect, b: AtlasRect, gap: number) =>
    a[0] < b[0] + b[2] + gap &&
    b[0] < a[0] + a[2] + gap &&
    a[1] < b[1] + b[3] + gap &&
    b[1] < a[1] + a[3] + gap;

  test('finds places that do not overlap, in little space', () => {
    const random = new PRNG(7);
    const sizes = Array.from({ length: 300 }, () => ({
      width: 4 + Math.floor(random.get() * 60),
      height: 4 + Math.floor(random.get() * 60)
    }));
    const { width, height, positions } = packRects(sizes, 2, 2048)!;
    const rects = positions.map(([x, y], i): AtlasRect => [x, y, sizes[i].width, sizes[i].height]);
    for (const [i, rect] of rects.entries()) {
      expect(rect[0] + rect[2] <= width && rect[1] + rect[3] <= height).toBe(true);
      expect(rects.slice(i + 1).some((other) => overlaps(rect, other, 2))).toBe(false);
    }
    const used = sizes.reduce((sum, size) => sum + size.width * size.height, 0);
    expect(used / (width * height)).toBeGreaterThan(0.75);
    expect([width % 4, height % 4]).toEqual([0, 0]);
    expect(packRects([{ width: 65, height: 4 }], 0, 64)).toBeNull();
    // Exactly as large as is allowed
    expect(packRects([{ width: 64, height: 64 }], 4, 64)).toMatchObject({ width: 64, height: 64 });
  });

  const options = { padding: 4, trim: true, maxSize: 64 };

  test('cuts off empty edges and repeats the ones of pictures', () => {
    const pictures: PackPicture[] = [
      { name: 'a', pixels: draw('     ', '  ab ', '  cd '), border: [1, 1, 1, 1] },
      { name: 'empty', pixels: draw('  ', '  ') },
      { name: 'full', pixels: draw('xy', 'zw'), pivot: [0, 1] }
    ];
    const { pixels, regions } = packPictures(pictures, options);
    const [a, empty, full] = regions;
    expect(a).toMatchObject({ name: 'a', trim: [2, 1, 1, 0], border: [1, 1, 1, 1] });
    expect(read(pixels, a.rect)).toEqual(['ab', 'cd']);
    expect([empty.rect[2], empty.rect[3], empty.trim]).toEqual([2, 2, undefined]);
    expect(full).toMatchObject({ pivot: [0, 1] });
    const inner = regions.find(({ rect, name }) => rect[0] > 1 && name !== 'empty')!;
    const [x, y, w, h] = inner.rect;
    const [first] = read(pixels, inner.rect);
    expect(read(pixels, [x - 2, y, w + 4, h])[0]).toBe(first[0].repeat(2) + first + first[1].repeat(2));
    expect(() => packPictures(pictures, { ...options, maxSize: 4 })).toThrow('do not fit');
  });

  test('gives transparent pixels the color of those beside them', () => {
    const { pixels, regions } = packPictures([{ name: 'a', pixels: draw('a      ', '       ') }], {
      ...options,
      trim: false
    });
    const [x, y] = regions[0].rect;
    const at = (column: number) =>
      Array.from(pixels.data.subarray((y * pixels.width + x + column) * 4).slice(0, 4));
    expect([at(0), at(1), at(4), at(5)]).toEqual([
      [97, 7, 9, 255],
      [97, 7, 9, 0],
      [97, 7, 9, 0],
      [0, 0, 0, 0]
    ]);
  });

  test('turns pictures upright', () => {
    // 'abc' over 'def', turned to the right
    const sheet = draw('.....', '.da..', '.eb..', '.fc..');
    const { pixels, regions } = packPictures(
      [{ name: 'a', pixels: sheet, rect: [1, 1, 3, 2], rotated: true, trim: [1, 0, 0, 0] }],
      { ...options, trim: false }
    );
    expect(read(pixels, regions[0].rect)).toEqual(['abc', 'def']);
    expect(regions[0].trim).toEqual([1, 0, 0, 0]);
    expect(() => packPictures([{ name: 'a', pixels: sheet, rect: [3, 1, 3, 2] }], options)).toThrow(
      'not in its image'
    );
  });
});

describe('lists of frames of TexturePacker', () => {
  const frame = {
    frame: { x: 2, y: 4, w: 30, h: 20 },
    rotated: false,
    trimmed: true,
    spriteSourceSize: { x: 1, y: 2, w: 30, h: 20 },
    sourceSize: { w: 40, h: 30 },
    pivot: { x: 0.5, y: 0.5 }
  };
  const meta = { image: 'hud.png', size: { w: 256, h: 128 }, scale: '1' };

  test('in all their forms', () => {
    const expected = { name: 'btn/ok', rect: [2, 4, 30, 20], rotated: false, trim: [1, 2, 9, 8] };
    const hash = readFrameList({ frames: { 'btn/ok.png': frame }, meta });
    expect(hash).toEqual({ image: 'hud.png', size: [256, 128], frames: [expected] });
    expect(readFrameList({ frames: [{ filename: 'btn/ok.png', ...frame }], meta })).toEqual(hash);
    const texture = { image: 'hud.png', size: meta.size, frames: [{ filename: 'btn/ok.png', ...frame }] };
    expect(readFrameList({ textures: [texture], meta: {} })).toEqual(hash);
    expect(() => readFrameList({ textures: [texture, texture] })).toThrow('several images');
  });

  test('with borders and pivots, and names that are only told apart by the extension', () => {
    const { frames } = readFrameList({
      frames: {
        'a.png': { ...frame, borders: { left: 5, top: 6, right: 7, bottom: 8 }, pivot: { x: 0, y: 1 } },
        'a.jpg': { ...frame, scale9Borders: { x: 5, y: 6, w: 20, h: 10 } }
      }
    });
    expect(frames).toMatchObject([
      { name: 'a', border: [5, 6, 7, 8], pivot: [0, 1] },
      { name: 'a.jpg', border: [5, 6, 15, 14] }
    ]);
  });

  test('are told from other files', () => {
    expect(isFrameList({ frames: { a: frame } })).toBe(true);
    for (const other of [null, {}, { frames: {} }, { frames: [1] }, { textures: [] }]) {
      expect(isFrameList(other)).toBe(false);
    }
    expect(() => readFrameList({})).toThrow('TexturePacker');
  });
});

describe('an edit session of an atlas', () => {
  const bytes = (...values: number[]) => new Uint8Array(values).buffer as ArrayBuffer;
  async function openSession() {
    const file = {
      path: '/assets/a.zatlas',
      text: formatImageAtlas({
        ...atlasOf({ name: 'a', rect: [0, 0, 10, 10] }),
        pack: { sources: ['/assets/icons'] }
      }),
      async readText() {
        return file.text;
      },
      async write(text: string) {
        file.text = text;
      },
      dispose() {}
    } satisfies SessionFile & { text: string };
    const images: Record<string, ArrayBuffer | undefined> = { '/assets/a.png': bytes(0) };
    let count = 0;
    const access: AtlasImageAccess = {
      read: async (path) => images[path] ?? null,
      write: async (path, content) => void (images[path] = content),
      decode: async (path, content) => {
        const [value] = new Uint8Array(content ?? images[path]!);
        return { width: value, height: 1, data: new Uint8Array(4 * value) };
      },
      pack: async () => {
        count++;
        return {
          width: 64,
          height: 64,
          png: bytes(count),
          regions: [{ name: `packed_${count}`, rect: [0, 0, count, 1] }]
        };
      }
    };
    const session = await AtlasEditSession.load(file, access);
    const names = () => session.data.regions.map(({ name }) => name);
    const saved = () => parseImageAtlas(JSON.parse(file.text)).regions.map(({ name }) => name);
    const image = () => new Uint8Array(images['/assets/a.png']!)[0];
    const pack = () =>
      session.edit('Pack', 'user', () => session.pack('/assets/a.png', { sources: ['/assets/icons'] }));
    return { session, names, saved, image, images, pack, file };
  }

  test('changes regions, and nothing if there is a mistake', async () => {
    const { session, names, saved } = await openSession();
    session.select(['a', 'b']);
    await session.edit('Add', 'user', (data) => void data.regions.push({ name: 'b', rect: [20, 0, 10, 10] }));
    session.select(['a', 'b']);
    const twice = session.edit('Add', 'user', (data) =>
      data.regions.push({ name: 'c', rect: [0, 0, 1, 1] }, { name: 'a', rect: [0, 0, 1, 1] })
    );
    await expect(twice).rejects.toThrow("two regions named 'a'");
    expect([names(), session.selection, session.dirty]).toEqual([['a', 'b'], ['a', 'b'], true]);
    await session.save();
    expect([saved(), session.dirty]).toEqual([['a', 'b'], false]);
    await session.undo();
    expect([names(), session.selection]).toEqual([['a'], ['a']]);
    // What was done by dragging something
    session.data.regions[0].rect[0] = 5;
    expect(await session.commit('Move')).toBe(true);
    expect([session.canRedo, session.history.map(({ desc }) => desc)]).toEqual([false, ['Move']]);
  });

  test('writes a packed image when it is saved, and the old one after undoing that', async () => {
    const { session, names, saved, image, pack } = await openSession();
    const width = async () => (await session.getPixels()).width;
    await pack();
    expect([names(), image(), await width()]).toEqual([['packed_1'], 0, 1]);
    await session.save();
    expect([saved(), image()]).toEqual([['packed_1'], 1]);
    // Being told of what it wrote itself changes nothing
    await session.imageChanged();
    await pack();
    await session.undo();
    await session.undo();
    expect([names(), image(), await width()]).toEqual([['a'], 1, 0]);
    await session.save();
    expect([saved(), image(), session.dirty]).toEqual([['a'], 0, false]);
    await session.redo();
    await session.redo();
    await session.save();
    expect([saved(), image(), await width()]).toEqual([['packed_2'], 2, 2]);
  });

  test('goes back to its own image from another one', async () => {
    const { session, names, images, image, pack } = await openSession();
    images['/assets/sheet.png'] = bytes(30);
    const width = async () => (await session.getPixels()).width;
    await pack();
    await session.edit('Use Image', 'user', () => session.setImage('/assets/sheet.png', 30, 1));
    expect([session.data.image, await width()]).toEqual(['/assets/sheet.png', 30]);
    images['/assets/sheet.png'] = bytes(31);
    await session.imageChanged();
    expect(await width()).toBe(31);
    await session.save();
    expect([image(), new Uint8Array(images['/assets/sheet.png'])[0]]).toEqual([0, 31]);
    await session.undo();
    expect([names(), session.data.image, await width()]).toEqual([['packed_1'], '/assets/a.png', 1]);
    await session.save();
    expect(image()).toBe(1);
  });

  test('takes over an image that was changed by something else', async () => {
    const { session, images, pack } = await openSession();
    await pack();
    await session.save();
    images['/assets/a.png'] = bytes(9);
    const key = session.imageKey;
    await session.imageChanged();
    expect(session.imageKey).not.toBe(key);
    expect((await session.getPixels()).width).toBe(9);
    session.noteSourcesChanged();
    expect(session.sourcesChanged).toBe(true);
    await pack();
    expect(session.sourcesChanged).toBe(false);
  });
});
