import type { ImageAtlasData, ImageAtlasMargins, ImageAtlasRegionData } from '@zephyr3d/scene';

/** Left, top, width, height in pixels */
export type AtlasRect = [x: number, y: number, width: number, height: number];

/** An image from its top left pixel on, 4 bytes for each */
export type AtlasPixels = { width: number; height: number; data: Uint8Array | Uint8ClampedArray };

export type GridSliceOptions = {
  /** Width and height of a cell; as large as fits the count when omitted */
  cell?: readonly [number, number];
  /** From the left and top side of the image to the first cell */
  margin?: readonly [number, number];
  /** Between two cells */
  spacing?: readonly [number, number];
  /** Columns and rows, 0 for as many as fit */
  count?: readonly [number, number];
};

const MAX_REGIONS = 16384;
/** More separate parts than that are noise, or no transparent image at all */
const MAX_ISLANDS = 50000;

/** The cells of a table in an image, row by row */
export function sliceGrid(width: number, height: number, options: GridSliceOptions): AtlasRect[] {
  const [left, top] = options.margin ?? [0, 0];
  const [gapX, gapY] = options.spacing ?? [0, 0];
  const [columns, rows] = options.count ?? [0, 0];
  const [cellWidth, cellHeight] = options.cell ?? [
    Math.floor((width - left - gapX * (columns - 1)) / columns),
    Math.floor((height - top - gapY * (rows - 1)) / rows)
  ];
  if (![cellWidth, cellHeight].every((value) => Number.isInteger(value) && value >= 1)) {
    throw new Error('A cell must be at least one pixel wide and high');
  }
  if (![left, top, gapX, gapY, columns, rows].every((value) => Number.isInteger(value) && value >= 0)) {
    throw new Error('Margin, spacing and count must be whole numbers from 0');
  }
  const rects: AtlasRect[] = [];
  for (let y = top, row = 0; y + cellHeight <= height && (!rows || row < rows); row++) {
    for (let x = left, column = 0; x + cellWidth <= width && (!columns || column < columns); column++) {
      if (rects.length === MAX_REGIONS) {
        throw new Error(`This makes more than ${MAX_REGIONS} regions`);
      }
      rects.push([x, y, cellWidth, cellHeight]);
      x += cellWidth + gapX;
    }
    y += cellHeight + gapY;
  }
  return rects;
}

/** The smallest rectangle with all pixels of another one that are not transparent, or null */
export function shrinkRect(pixels: AtlasPixels, rect: Readonly<AtlasRect>, alpha = 0): AtlasRect | null {
  const { width, data } = pixels;
  let [left, top, right, bottom] = [Infinity, Infinity, -1, -1];
  for (let y = rect[1]; y < rect[1] + rect[3]; y++) {
    for (let x = rect[0]; x < rect[0] + rect[2]; x++) {
      if (data[(y * width + x) * 4 + 3] > alpha) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = y;
      }
    }
  }
  return right < 0 ? null : [left, top, right - left + 1, bottom - top + 1];
}

/**
 * Finds the pictures of an image by the transparent space between them: each part that hangs together is
 * one, and so are parts whose rectangles overlap. Sorted by rows, as far as there are any.
 *
 * @param alpha - Pixels count as transparent up to this alpha, 0 to 255
 * @param minSize - Pictures that are smaller in both directions are left out
 */
export function sliceIslands(pixels: AtlasPixels, alpha = 0, minSize = 1): AtlasRect[] {
  const { width, height, data } = pixels;
  const visited = new Uint8Array(width * height);
  const boxes: Box[] = [];
  const stack: number[] = [];
  const visit = (index: number) => {
    if (!visited[index]) {
      visited[index] = 1;
      if (data[index * 4 + 3] > alpha) {
        stack.push(index);
      }
    }
  };
  for (let start = 0; start < visited.length; start++) {
    visit(start);
    if (stack.length === 0) {
      continue;
    }
    const box: Box = { left: Infinity, top: Infinity, right: -1, bottom: -1 };
    while (stack.length > 0) {
      const index = stack.pop()!;
      const x = index % width;
      const y = (index - x) / width;
      box.left = Math.min(box.left, x);
      box.right = Math.max(box.right, x + 1);
      box.top = Math.min(box.top, y);
      box.bottom = Math.max(box.bottom, y + 1);
      if (x > 0) {
        visit(index - 1);
      }
      if (x + 1 < width) {
        visit(index + 1);
      }
      if (y > 0) {
        visit(index - width);
      }
      if (y + 1 < height) {
        visit(index + width);
      }
    }
    boxes.push(box);
    if (boxes.length > MAX_ISLANDS) {
      throw new Error('The image has too many separate parts to be told apart by the space between them');
    }
  }
  const rects = mergeOverlapping(boxes)
    .map(({ left, top, right, bottom }): AtlasRect => [left, top, right - left, bottom - top])
    .filter((rect) => rect[2] >= minSize || rect[3] >= minSize);
  if (rects.length > MAX_REGIONS) {
    throw new Error(`This makes more than ${MAX_REGIONS} regions`);
  }
  return sortByRows(rects);
}

type Box = { left: number; top: number; right: number; bottom: number };

function mergeOverlapping(boxes: Box[]): Box[] {
  for (;;) {
    boxes.sort((a, b) => a.top - b.top);
    const done: Box[] = [];
    // Those that reach down to the one looked at
    let active: Box[] = [];
    let merged = false;
    for (const box of boxes) {
      active = active.filter((other) => other.bottom > box.top);
      const other = active.find(({ left, right }) => left < box.right && box.left < right);
      if (other) {
        other.left = Math.min(other.left, box.left);
        other.right = Math.max(other.right, box.right);
        other.bottom = Math.max(other.bottom, box.bottom);
        merged = true;
      } else {
        done.push(box);
        active.push(box);
      }
    }
    boxes = done;
    if (!merged) {
      return boxes;
    }
  }
}

/** Those as high as the topmost one are the first row, from left to right, and so on */
function sortByRows(rects: AtlasRect[]): AtlasRect[] {
  let rest = [...rects].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const sorted: AtlasRect[] = [];
  while (rest.length > 0) {
    const [, top, , height] = rest[0];
    const isInRow = (rect: AtlasRect) => rect[1] < top + height && rect[1] + rect[3] > top;
    sorted.push(...rest.filter(isInRow).sort((a, b) => a[0] - b[0]));
    rest = rest.filter((rect) => !isInRow(rect));
  }
  return sorted;
}

export function findRegion(data: ImageAtlasData, name: string): ImageAtlasRegionData | null {
  return data.regions.find((region) => region.name === name) ?? null;
}

/** The smallest region at a point of the image */
export function pickRegion(data: ImageAtlasData, x: number, y: number): ImageAtlasRegionData | null {
  let picked: ImageAtlasRegionData | null = null;
  for (const region of data.regions) {
    const [left, top, width, height] = region.rect;
    if (x >= left && y >= top && x < left + width && y < top + height) {
      if (!picked || width * height < picked.rect[2] * picked.rect[3]) {
        picked = region;
      }
    }
  }
  return picked;
}

/** A name no region has: the one given, or with a number after it */
export function uniqueRegionName(data: ImageAtlasData, name: string) {
  const names = new Set(data.regions.map((region) => region.name));
  let result = name;
  for (let i = 2; names.has(result); i++) {
    result = `${name}_${i}`;
  }
  return result;
}

/**
 * Adds a region for each rectangle, or replaces all there are
 *
 * @param prefix - The names are this with a number after it, from 0 on
 * @param replace - Regions that are about where one was before keep its name, borders and pivot
 */
export function addSlices(
  data: ImageAtlasData,
  rects: readonly AtlasRect[],
  prefix: string,
  replace: boolean
) {
  const old = replace ? [...data.regions] : [];
  if (replace) {
    data.regions = [];
  }
  const kept = rects.map((rect) => {
    const index = old.findIndex((region) => getOverlapShare(region.rect, rect) > 0.5);
    return index < 0 ? null : old.splice(index, 1)[0];
  });
  const names = new Set([...data.regions, ...kept].map((region) => region?.name));
  let number = 0;
  rects.forEach((rect, i) => {
    const before = kept[i];
    let name = before?.name;
    while (!name || (!before && names.has(name))) {
      name = `${prefix}${number++}`;
    }
    names.add(name);
    const region: ImageAtlasRegionData = { ...before, name, rect: [...rect] };
    delete region.trim;
    data.regions.push(region);
    limitBorder(region);
  });
}

/** How much two rectangles have in common, as a fraction of what they cover together */
function getOverlapShare(a: Readonly<AtlasRect>, b: Readonly<AtlasRect>) {
  const width = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
  const common = Math.max(0, width) * Math.max(0, height);
  return common / (a[2] * a[3] + b[2] * b[3] - common);
}

/** Size of the picture with the edges that were cut off */
export function getRegionSize({ rect, trim }: ImageAtlasRegionData): [number, number] {
  return [rect[2] + (trim ? trim[0] + trim[2] : 0), rect[3] + (trim ? trim[1] + trim[3] : 0)];
}

/** Takes borders back to where they do not overlap, and removes them when there are none */
export function limitBorder(region: ImageAtlasRegionData) {
  if (region.border) {
    const [width, height] = getRegionSize(region);
    const [left, top, right, bottom] = region.border.map((value) => Math.max(0, Math.round(value)));
    const border: ImageAtlasMargins = [Math.min(left, width), Math.min(top, height), 0, 0];
    border[2] = Math.min(right, width - border[0]);
    border[3] = Math.min(bottom, height - border[1]);
    if (border.some((value) => value > 0)) {
      region.border = border;
    } else {
      delete region.border;
    }
  }
}

/** A rectangle of whole pixels in the image, at least one pixel large */
export function limitRect(data: ImageAtlasData, rect: readonly number[]): AtlasRect {
  const [width, height] = data.size;
  const x = Math.min(Math.max(Math.round(rect[0]), 0), width - 1);
  const y = Math.min(Math.max(Math.round(rect[1]), 0), height - 1);
  return [
    x,
    y,
    Math.min(Math.max(Math.round(rect[2]), 1), width - x),
    Math.min(Math.max(Math.round(rect[3]), 1), height - y)
  ];
}

/** Makes the regions fit an image of another size, for one that was drawn again larger or smaller */
export function scaleRegions(data: ImageAtlasData, width: number, height: number) {
  const scaleX = width / data.size[0];
  const scaleY = height / data.size[1];
  data.size = [width, height];
  const scale = (value: number, i: number) => Math.round(value * (i % 2 ? scaleY : scaleX));
  for (const region of data.regions) {
    const [x, y, w, h] = region.rect;
    const [left, top, right, bottom] = [x, y, x + w, y + h].map(scale);
    region.rect = limitRect(data, [left, top, right - left, bottom - top]);
    if (region.trim) {
      region.trim = region.trim.map(scale) as ImageAtlasMargins;
    }
    if (region.border) {
      region.border = region.border.map(scale) as ImageAtlasMargins;
      limitBorder(region);
    }
  }
}

/**
 * Makes sure that an atlas can be used
 * @throws If a name is there twice, or a region is not in the image
 */
export function checkRegions(data: ImageAtlasData) {
  const names = new Set<string>();
  const [width, height] = data.size;
  for (const { name, rect, border, trim, pivot } of data.regions) {
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error('A region needs a name');
    }
    if (names.has(name)) {
      throw new Error(`There are two regions named '${name}'`);
    }
    names.add(name);
    const [x, y, w, h] = rect;
    if (![...rect, ...(border ?? []), ...(trim ?? [])].every((value) => Number.isInteger(value))) {
      throw new Error(`Region '${name}': rectangle, borders and trim must be whole pixels`);
    }
    if (x < 0 || y < 0 || w < 1 || h < 1 || x + w > width || y + h > height) {
      throw new Error(`Region '${name}': [${rect.join(', ')}] is not in the image of ${width} x ${height}`);
    }
    if (border) {
      const size = getRegionSize({ name, rect, trim });
      if (
        border.some((value) => value < 0) ||
        border[0] + border[2] > size[0] ||
        border[1] + border[3] > size[1]
      ) {
        throw new Error(
          `Region '${name}': the borders [${border.join(', ')}] do not fit into ${size[0]} x ${size[1]}`
        );
      }
    }
    if (pivot && !pivot.every((value) => Number.isFinite(value))) {
      throw new Error(`Region '${name}': pivot takes two numbers`);
    }
  }
}
