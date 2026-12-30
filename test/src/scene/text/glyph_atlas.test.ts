import { createContext, runInContext } from 'node:vm';
import { createNullDevice } from '@zephyr3d/backend-null';
import type { FontAsset } from '../../../../libs/scene/src/text/font';
import { createMSDFJob, runGlyphFieldJob } from '../../../../libs/scene/src/text/msdf/generator';
import { getWorkerSource, GlyphFieldQueue } from '../../../../libs/scene/src/text/msdf/glyph_field_queue';
import type { SDFJob } from '../../../../libs/scene/src/text/msdf/kernel';
import { MSDFGlyphAtlas } from '../../../../libs/scene/src/text/runtime/msdf_glyph_atlas';
import { fixtureGlyphs, makeGlyph } from './glyph_fixtures';

const glyphs = fixtureGlyphs();
const msdfJob = createMSDFJob(glyphs[1], { width: 40, height: 44, range: 6, padding: 4 });

/** A disk with antialiased edges */
function diskJob(size: number, radius: number, range: number): SDFJob {
  const coverage = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = radius - Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
      coverage[y * size + x] = Math.round(Math.min(Math.max(d + 0.5, 0), 1) * 255);
    }
  }
  return { type: 'sdf', width: size, height: size, range, coverage };
}

describe('glyph field kernel', () => {
  test('measures the distance to the edge of a rasterized glyph', () => {
    const size = 48;
    const texels = runGlyphFieldJob(diskJob(size, 14, 8));
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const d = 14 - Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
        const i = (y * size + x) * 4;
        // Coverage only approximates how far the edge is from a texel's center, to half a texel
        const expected = Math.min(Math.max(0.5 + d / 16, 0), 1) * 255;
        expect(Math.abs(texels[i] - expected)).toBeLessThan((255 / 16) * 0.5);
        expect([texels[i + 1], texels[i + 2], texels[i + 3]]).toEqual([texels[i], texels[i], texels[i]]);
      }
    }
  });

  test('runs in a worker, where nothing of this package exists', () => {
    const replies: { id: number; texels?: Uint8Array; error?: string }[] = [];
    const self = {
      onmessage: null as unknown as (ev: { data: unknown }) => void,
      postMessage: (msg: (typeof replies)[number]) => replies.push(msg)
    };
    const typedArrays = { Uint8Array, Uint16Array, Float32Array, Float64Array };
    runInContext(getWorkerSource(), createContext({ self, ...typedArrays }));
    const sdfJob = diskJob(20, 6, 4);
    self.onmessage({ data: { id: 1, job: msdfJob } });
    self.onmessage({ data: { id: 2, job: sdfJob } });
    self.onmessage({ data: { id: 3, job: { type: 'msdf' } } });
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(replies[0].texels).toEqual(runGlyphFieldJob(msdfJob));
    expect(replies[1].texels).toEqual(runGlyphFieldJob(sdfJob));
    expect(replies[2].error).toBeTruthy();
  });
});

describe('GlyphFieldQueue', () => {
  const globals = globalThis as Record<string, unknown>;
  const original = { Worker: globals.Worker, createObjectURL: URL.createObjectURL };
  afterEach(() => {
    globals.Worker = original.Worker;
    URL.createObjectURL = original.createObjectURL;
    jest.restoreAllMocks();
  });

  function useWorker(worker: unknown) {
    globals.Worker = worker;
    URL.createObjectURL = () => 'blob:test';
    jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  }

  test('works on the main thread without workers', async () => {
    globals.Worker = undefined;
    const queue = new GlyphFieldQueue();
    const results = await Promise.all([
      queue.run(() => msdfJob),
      queue.run(() => diskJob(20, 6, 4)),
      queue.run(() => msdfJob)
    ]);
    expect(results[0]).toEqual(runGlyphFieldJob(msdfJob));
  });

  test('works on the main thread when creating a worker throws', async () => {
    useWorker(
      class {
        constructor() {
          throw new Error('SecurityError');
        }
      }
    );
    expect(await new GlyphFieldQueue().run(() => msdfJob)).toEqual(runGlyphFieldJob(msdfJob));
  });

  test('reports a glyph that can not be prepared, and goes on', async () => {
    globals.Worker = undefined;
    const queue = new GlyphFieldQueue();
    const failing = queue.run(() => {
      throw new Error('bad outline');
    });
    const working = queue.run(() => msdfJob);
    await expect(failing).rejects.toThrow('bad outline');
    expect(await working).toHaveLength(msdfJob.width * msdfJob.height * 4);
  });

  test('takes over the jobs of workers that fail to load', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const terminate = jest.fn();
    useWorker(
      class {
        onerror: ((ev: { message: string }) => void) | null = null;
        terminate = terminate;
        constructor() {
          setTimeout(() => this.onerror?.({ message: 'blocked' }), 0);
        }
        postMessage() {}
      }
    );
    const queue = new GlyphFieldQueue();
    const results = await Promise.all([1, 2, 3].map(() => queue.run(() => msdfJob)));
    expect(results).toHaveLength(3);
    expect(results[2]).toEqual(runGlyphFieldJob(msdfJob));
    expect(terminate).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('MSDFGlyphAtlas', () => {
  const blank = { ...makeGlyph(9, [[{ x: 0, y: 0, onCurve: true }]]), contours: [] };
  const font = {
    metrics: { unitsPerEm: 1000, ascent: 800, descent: -200, lineGap: 0, glyphCount: 10 },
    getGlyph: (index: number) => [...glyphs, blank].find((g) => g.glyphIndex === index) ?? null
  } as unknown as FontAsset;
  let device: any;
  beforeAll(async () => {
    device = await createNullDevice();
  });

  test('places a glyph at once and fills in its texels later', async () => {
    const atlas = new MSDFGlyphAtlas(device, font, 64, 256, 8, 6);
    const info = atlas.ensureGlyph(1)!;
    const texture = atlas.getAtlasTexture(0)!;
    const update = jest.spyOn(texture, 'update');
    expect(atlas.pendingCount).toBe(1);
    expect(atlas.ensureGlyph(1)).toBe(info);
    expect(atlas.pendingCount).toBe(1);
    await atlas.whenReady();
    expect(atlas.pendingCount).toBe(0);
    // One texel of gutter on each side
    const [texels, x, y, width, height] = update.mock.calls[0];
    expect([x, y, width, height]).toEqual([
      Math.round(info.uMin * 256 - 1.5),
      Math.round(info.vMin * 256 - 1.5),
      info.width + 2,
      info.height + 2
    ]);
    const job = createMSDFJob(glyphs[0], { width: info.width, height: info.height, range: 8, padding: 6 });
    const expected = runGlyphFieldJob(job);
    const row = (info.width + 2) * 4;
    expect((texels as Uint8Array).subarray(row + 4, row + 4 + info.width * 4)).toEqual(
      expected.subarray(0, info.width * 4)
    );
    expect(update).toHaveBeenCalledTimes(1);
  });

  test('covers the outline with the quad', () => {
    const atlas = new MSDFGlyphAtlas(device, font, 64, 256, 8, 6);
    for (const glyph of glyphs) {
      const info = atlas.ensureGlyph(glyph.glyphIndex)!;
      const texelsPerUnitX = ((info.uMax - info.uMin) * 256) / (info.planeRight - info.planeLeft);
      const texelsPerUnitY = ((info.vMax - info.vMin) * 256) / (info.planeTop - info.planeBottom);
      expect(texelsPerUnitX).toBeCloseTo(texelsPerUnitY, 5);
      expect(info.planeLeft).toBeLessThan(glyph.xMin);
      expect(info.planeRight).toBeGreaterThan(glyph.xMax);
      expect(info.planeBottom).toBeLessThan(glyph.yMin);
      expect(info.planeTop).toBeGreaterThan(glyph.yMax);
    }
  });

  test('has no place for glyphs without an outline', () => {
    const atlas = new MSDFGlyphAtlas(device, font, 64, 256, 8, 6);
    expect(atlas.ensureGlyph(9)).toBeNull();
    expect(atlas.ensureGlyph(77)).toBeNull();
    expect([atlas.pendingCount, atlas.isEmpty()]).toEqual([0, true]);
  });

  test('drops glyphs that finish after the atlas was cleared', async () => {
    const atlas = new MSDFGlyphAtlas(device, font, 64, 256, 8, 6);
    atlas.ensureGlyph(1);
    atlas.clear();
    const info = atlas.ensureGlyph(2)!;
    const update = jest.spyOn(atlas.getAtlasTexture(0)!, 'update');
    await atlas.whenReady();
    expect(update.mock.calls.map((c) => c[3])).toEqual([info.width + 2]);
  });

  test('fills a restored texture again in the same places', async () => {
    const atlas = new MSDFGlyphAtlas(device, font, 64, 256, 8, 6);
    const infos = [atlas.ensureGlyph(1), atlas.ensureGlyph(2)];
    await atlas.whenReady();
    const texture = atlas.getAtlasTexture(0)!;
    const update = jest.spyOn(texture, 'update');
    texture.restoreHandler!(texture);
    await atlas.whenReady();
    // The blank texture, then both glyphs
    expect(update).toHaveBeenCalledTimes(3);
    expect([atlas.ensureGlyph(1), atlas.ensureGlyph(2)]).toEqual(infos);
    expect(atlas.getAtlasTexture(0)).toBe(texture);
  });
});
