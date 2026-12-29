import type { ImageAtlasMargins, ImageAtlasRegionData } from '@zephyr3d/scene';
import type { AtlasPixels, AtlasRect } from './atlasregions';
import { shrinkRect } from './atlasregions';

export type PackedLayout = { width: number; height: number; positions: [x: number, y: number][] };

type Size = { width: number; height: number };

const MIN_SIZE = 32;

/**
 * Finds places for rectangles in an area as small as possible, side lengths being multiples of 4.
 *
 * The rectangles are placed one by one, the longest first, where the shorter of the two gaps beside them
 * is the smallest: MAXRECTS-BSSF-DESCLS of J. Jylänki, "A Thousand Ways to Pack the Bin", 2010.
 *
 * @returns null if they do not fit into the largest area
 */
export function packRects(sizes: readonly Size[], padding: number, maxSize: number): PackedLayout | null {
  const order = sizes
    .map((_, i) => i)
    .sort((a, b) => {
      const [p, q] = [sizes[a], sizes[b]];
      return (
        Math.max(q.width, q.height) - Math.max(p.width, p.height) ||
        Math.min(q.width, q.height) - Math.min(p.width, p.height) ||
        a - b
      );
    });
  const area = sizes.reduce((sum, { width, height }) => sum + (width + padding) * (height + padding), 0);
  const sides: number[] = [];
  for (let side = MIN_SIZE; side < maxSize; side *= 2) {
    sides.push(side, side * 1.5);
  }
  const lengths = [...new Set([...sides.filter((side) => side < maxSize), maxSize])];
  const areas = lengths
    .flatMap((width) => lengths.map((height) => ({ width, height })))
    .filter(({ width, height }) => Math.max(width, height) <= 2 * Math.min(width, height))
    .filter(({ width, height }) => (width + padding) * (height + padding) >= area)
    .sort((a, b) => a.width * a.height - b.width * b.height || a.height - b.height);
  for (const { width, height } of areas) {
    const positions = placeRects(sizes, order, padding, width, height);
    if (positions) {
      const used = (side: 0 | 1) =>
        Math.max(1, ...positions.map((position, i) => position[side] + sizes[i][side ? 'height' : 'width']));
      return {
        width: Math.min(maxSize, Math.ceil(used(0) / 4) * 4),
        height: Math.min(maxSize, Math.ceil(used(1) / 4) * 4),
        positions
      };
    }
  }
  return null;
}

function placeRects(
  sizes: readonly Size[],
  order: readonly number[],
  padding: number,
  width: number,
  height: number
): [number, number][] | null {
  // Each takes the padding to its right and below along, so that the area is larger by as much
  let free: AtlasRect[] = [[0, 0, width + padding, height + padding]];
  const positions: [number, number][] = sizes.map(() => [0, 0]);
  for (const index of order) {
    const w = sizes[index].width + padding;
    const h = sizes[index].height + padding;
    let best: AtlasRect | null = null;
    let bestShort = Infinity;
    let bestLong = Infinity;
    for (const rect of free) {
      const gapX = rect[2] - w;
      const gapY = rect[3] - h;
      if (gapX >= 0 && gapY >= 0) {
        const short = Math.min(gapX, gapY);
        const long = Math.max(gapX, gapY);
        if (short < bestShort || (short === bestShort && long < bestLong)) {
          best = rect;
          bestShort = short;
          bestLong = long;
        }
      }
    }
    if (!best) {
      return null;
    }
    const [x, y] = best;
    positions[index] = [x, y];
    free = splitFree(free, [x, y, w, h]);
  }
  return positions;
}

/** The largest rectangles that are free after one of them was used, which may overlap */
function splitFree(free: AtlasRect[], [x, y, w, h]: AtlasRect): AtlasRect[] {
  const kept: AtlasRect[] = [];
  const made: AtlasRect[] = [];
  for (const rect of free) {
    const [fx, fy, fw, fh] = rect;
    if (x >= fx + fw || x + w <= fx || y >= fy + fh || y + h <= fy) {
      kept.push(rect);
      continue;
    }
    if (x > fx) {
      made.push([fx, fy, x - fx, fh]);
    }
    if (x + w < fx + fw) {
      made.push([x + w, fy, fx + fw - x - w, fh]);
    }
    if (y > fy) {
      made.push([fx, fy, fw, y - fy]);
    }
    if (y + h < fy + fh) {
      made.push([fx, y + h, fw, fy + fh - y - h]);
    }
  }
  const contains = (a: AtlasRect, b: AtlasRect) =>
    a[0] <= b[0] && a[1] <= b[1] && a[0] + a[2] >= b[0] + b[2] && a[1] + a[3] >= b[1] + b[3];
  const distinct = made.filter(
    (rect, i) =>
      !kept.some((other) => contains(other, rect)) &&
      !made.some((other, j) => j !== i && contains(other, rect) && (j < i || !contains(rect, other)))
  );
  return [...kept, ...distinct];
}

/** A picture to put into an atlas */
export type PackPicture = {
  name: string;
  pixels: AtlasPixels;
  /** The part of the image to take, all of it by default */
  rect?: AtlasRect;
  /** The part is turned to the right by 90 degrees; its size is that of the upright picture */
  rotated?: boolean;
  /** Edges that are cut off already */
  trim?: ImageAtlasMargins;
  border?: ImageAtlasMargins;
  pivot?: [number, number];
};

export type PackOptions = {
  padding: number;
  /** Cut off transparent edges */
  trim: boolean;
  maxSize: number;
};

export type PackResult = { pixels: AtlasPixels; regions: ImageAtlasRegionData[] };

/**
 * Puts pictures into one image
 * @throws If they do not fit
 */
export function packPictures(pictures: readonly PackPicture[], options: PackOptions): PackResult {
  const { padding, maxSize } = options;
  const upright = pictures.map(takeOut);
  const parts = upright.map((pixels, i): { rect: AtlasRect; trim: ImageAtlasMargins } => {
    const { width, height } = pixels;
    const trim = pictures[i].trim ?? [0, 0, 0, 0];
    const rect = (options.trim ? shrinkRect(pixels, [0, 0, width, height]) : null) ?? [0, 0, width, height];
    const [x, y, w, h] = rect;
    return {
      rect,
      trim: [trim[0] + x, trim[1] + y, trim[2] + width - x - w, trim[3] + height - y - h]
    };
  });
  const layout = packRects(
    parts.map(({ rect }) => ({ width: rect[2], height: rect[3] })),
    padding,
    maxSize
  );
  if (!layout) {
    throw new Error(
      `The ${pictures.length} pictures do not fit into ${maxSize} x ${maxSize} pixels. Allow a larger image, or make several atlases.`
    );
  }
  const { width, height, positions } = layout;
  const data = new Uint8Array(width * height * 4);
  const regions = pictures.map(({ name, border, pivot }, i): ImageAtlasRegionData => {
    const { rect, trim } = parts[i];
    const [x, y] = positions[i];
    spreadColors(upright[i]);
    copyWithEdges(upright[i], rect, { width, height, data }, x, y, padding >> 1);
    return {
      name,
      rect: [x, y, rect[2], rect[3]],
      ...(border ? { border } : {}),
      ...(pivot ? { pivot } : {}),
      ...(trim.some((value) => value > 0) ? { trim } : {})
    };
  });
  return { pixels: { width, height, data }, regions };
}

/** A copy of the part of its image that a picture is, upright */
function takeOut({ pixels, rect, rotated }: PackPicture): AtlasPixels {
  const [left, top, width, height] = rect ?? [0, 0, pixels.width, pixels.height];
  const [usedWidth, usedHeight] = rotated ? [height, width] : [width, height];
  if (left < 0 || top < 0 || left + usedWidth > pixels.width || top + usedHeight > pixels.height) {
    throw new Error('A picture is not in its image');
  }
  const from = new Uint32Array(pixels.data.buffer, pixels.data.byteOffset, pixels.width * pixels.height);
  const to = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [sx, sy] = rotated ? [left + height - 1 - y, top + x] : [left + x, top + y];
      to[y * width + x] = from[sy * pixels.width + sx];
    }
  }
  return { width, height, data: new Uint8Array(to.buffer) };
}

/** How far colors are spread into transparent pixels */
const SPREAD = 4;

/**
 * Gives transparent pixels the color of the visible ones next to them. Where the image is drawn enlarged
 * or turned, the colors of neighboring pixels are mixed, and a transparent black one makes a dark edge.
 */
function spreadColors({ width, height, data }: AtlasPixels) {
  const known = new Uint8Array(width * height);
  let edge: number[] = [];
  for (let i = 0; i < known.length; i++) {
    known[i] = data[i * 4 + 3] > 0 ? 1 : 0;
  }
  const neighbors = (index: number) => {
    const x = index % width;
    const result: number[] = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const neighbor = index + dy * width + dx;
        if (x + dx >= 0 && x + dx < width && neighbor >= 0 && neighbor < known.length && (dx || dy)) {
          result.push(neighbor);
        }
      }
    }
    return result;
  };
  for (let i = 0; i < known.length; i++) {
    if (!known[i] && neighbors(i).some((neighbor) => known[neighbor])) {
      edge.push(i);
    }
  }
  for (let step = 0; step < SPREAD && edge.length > 0; step++) {
    const next = new Set<number>();
    for (const index of edge) {
      const around = neighbors(index);
      const colored = around.filter((neighbor) => known[neighbor]);
      for (let channel = 0; channel < 3; channel++) {
        const sum = colored.reduce((total, neighbor) => total + data[neighbor * 4 + channel], 0);
        data[index * 4 + channel] = Math.round(sum / colored.length);
      }
      around.filter((neighbor) => !known[neighbor]).forEach((neighbor) => next.add(neighbor));
    }
    edge.forEach((index) => (known[index] = 1));
    edge = [...next].filter((index) => !known[index]);
  }
}

/** Copies a part of an image, and repeats the pixels at its edges around it */
function copyWithEdges(
  from: AtlasPixels,
  [left, top, width, height]: AtlasRect,
  to: AtlasPixels,
  x: number,
  y: number,
  extra: number
) {
  for (let row = -extra; row < height + extra; row++) {
    const toY = y + row;
    if (toY < 0 || toY >= to.height) {
      continue;
    }
    const fromY = top + Math.min(Math.max(row, 0), height - 1);
    for (let column = -extra; column < width + extra; column++) {
      const toX = x + column;
      if (toX >= 0 && toX < to.width) {
        const source = (fromY * from.width + left + Math.min(Math.max(column, 0), width - 1)) * 4;
        const target = (toY * to.width + toX) * 4;
        for (let channel = 0; channel < 4; channel++) {
          to.data[target + channel] = from.data[source + channel];
        }
      }
    }
  }
}
