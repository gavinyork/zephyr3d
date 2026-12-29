import type { Nullable } from '@zephyr3d/base';

/** Four distances from the sides of a rectangle: left, top, right, bottom. @public */
export type ImageAtlasMargins = [left: number, top: number, right: number, bottom: number];

/**
 * A part of the image of an atlas, as it is written in a `.zatlas` file. Lengths are pixels of the image.
 *
 * @public
 */
export type ImageAtlasRegionData = {
  /** Unique in the atlas */
  name: string;
  /** Where it is in the image: left, top, width, height */
  rect: [x: number, y: number, width: number, height: number];
  /**
   * How far the sides that keep their width reach in when the picture is stretched. Includes what was cut
   * off, see {@link ImageAtlasRegionData.trim}. Without borders all of the picture stretches.
   */
  border?: ImageAtlasMargins;
  /** Point the picture is placed by, as a fraction of its size; the center when omitted */
  pivot?: [x: number, y: number];
  /** Widths of the empty edges the picture had and that were cut off to save space */
  trim?: ImageAtlasMargins;
};

/**
 * How the image of an atlas was put together from single images, to do it again after they changed.
 *
 * @public
 */
export type ImageAtlasPackSettings = {
  /** Image files, or directories that are searched for them */
  sources: string[];
  /** Free pixels between the pictures, filled with the colors at their edges */
  padding?: number;
  /** Whether transparent edges are cut off */
  trim?: boolean;
  /** Largest width and height of the image */
  maxSize?: number;
};

/** What a `.zatlas` file holds. @public */
export type ImageAtlasData = {
  /** Path of the image */
  image: string;
  /** Width and height of the image the rectangles were made for */
  size: [width: number, height: number];
  regions: ImageAtlasRegionData[];
  pack?: ImageAtlasPackSettings;
};

/** Extension of image atlas files. @public */
export const IMAGE_ATLAS_EXTENSION = '.zatlas';

/** Whether a path is that of an image atlas. @public */
export function isImageAtlasPath(path: string) {
  return path.toLowerCase().endsWith(IMAGE_ATLAS_EXTENSION);
}

function isNumbers(value: unknown, count: number): value is number[] {
  return Array.isArray(value) && value.length === count && value.every((item) => Number.isFinite(item));
}

/**
 * Checks what was read from a `.zatlas` file.
 *
 * @returns The content of the file
 * @throws If it is not an image atlas
 *
 * @public
 */
export function parseImageAtlas(content: unknown): ImageAtlasData {
  const { type, data } = (content ?? {}) as { type?: unknown; data?: Partial<ImageAtlasData> };
  if (type !== 'ImageAtlas' || !data || typeof data !== 'object') {
    throw new Error('This is not an image atlas');
  }
  if (typeof data.image !== 'string' || !isNumbers(data.size, 2) || !Array.isArray(data.regions)) {
    throw new Error('The image atlas has no image, size or regions');
  }
  const names = new Set<string>();
  for (const { name, rect, border, pivot, trim } of data.regions) {
    if (typeof name !== 'string' || !name || names.has(name)) {
      throw new Error(
        `The image atlas has ${name ? `several regions named '${name}'` : 'a region without name'}`
      );
    }
    names.add(name);
    if (
      !isNumbers(rect, 4) ||
      (border !== undefined && !isNumbers(border, 4)) ||
      (pivot !== undefined && !isNumbers(pivot, 2)) ||
      (trim !== undefined && !isNumbers(trim, 4))
    ) {
      throw new Error(`The region '${name}' of the image atlas is damaged`);
    }
  }
  return data as ImageAtlasData;
}

/** The content of a `.zatlas` file. @public */
export function formatImageAtlas(data: ImageAtlasData) {
  // One line for each region, so that changes can be read in version control
  const { regions, ...rest } = data;
  const head = JSON.stringify({ type: 'ImageAtlas', data: { ...rest, regions: [] } }, null, 2);
  const lines = regions.map((region) => `      ${JSON.stringify(region)}`).join(',\n');
  return regions.length > 0
    ? `${head.slice(0, head.lastIndexOf('[]'))}[\n${lines}\n    ]${head.slice(head.lastIndexOf('[]') + 2)}`
    : head;
}

const NO_MARGINS: Readonly<ImageAtlasMargins> = [0, 0, 0, 0];
const CENTER: readonly [number, number] = [0.5, 0.5];

/**
 * A picture in an image atlas.
 *
 * @public
 */
export class ImageAtlasRegion {
  readonly name: string;
  /** Width of the picture in pixels, with the empty edges that were cut off */
  readonly width: number;
  /** Height of the picture in pixels, with the empty edges that were cut off */
  readonly height: number;
  /** Borders in pixels that keep their width when the picture is stretched: left, top, right, bottom */
  readonly border: Readonly<ImageAtlasMargins>;
  /** Point the picture is placed by, as a fraction of its size */
  readonly pivot: readonly [x: number, y: number];
  /**
   * Texture coordinates of the picture: left, top, right, bottom. Where edges were cut off, this is larger
   * than {@link ImageAtlasRegion.uvBounds}.
   */
  readonly uv: Readonly<ImageAtlasMargins>;
  /** Texture coordinates of what there is of the picture in the image; it is transparent outside of them */
  readonly uvBounds: Readonly<ImageAtlasMargins>;
  constructor(data: ImageAtlasRegionData, imageWidth: number, imageHeight: number) {
    const [x, y, width, height] = data.rect;
    const trim = data.trim ?? NO_MARGINS;
    this.name = data.name;
    this.width = width + trim[0] + trim[2];
    this.height = height + trim[1] + trim[3];
    this.border = data.border ?? NO_MARGINS;
    this.pivot = data.pivot ?? CENTER;
    this.uvBounds = [x / imageWidth, y / imageHeight, (x + width) / imageWidth, (y + height) / imageHeight];
    this.uv = [
      (x - trim[0]) / imageWidth,
      (y - trim[1]) / imageHeight,
      (x + width + trim[2]) / imageWidth,
      (y + height + trim[3]) / imageHeight
    ];
  }
  /** Whether some of the borders keep their width when the picture is stretched */
  get hasBorder() {
    return this.border.some((width) => width > 0);
  }
}

/**
 * An image with several pictures in it, each of which has a name. Drawing many small pictures from one
 * image needs fewer draw calls than drawing them from many.
 *
 * Loaded with {@link AssetManager.fetchImageAtlas}. The image itself is a texture of its own, see
 * {@link ImageAtlas.image}.
 *
 * @public
 */
export class ImageAtlas {
  /** Path of the image */
  readonly image: string;
  /** Width in pixels of the image the rectangles were made for; its texture may be smaller */
  readonly width: number;
  /** Height in pixels of the image the rectangles were made for */
  readonly height: number;
  private readonly _regions: Map<string, ImageAtlasRegion>;
  constructor(data: ImageAtlasData) {
    this.image = data.image;
    this.width = Math.max(1, data.size[0]);
    this.height = Math.max(1, data.size[1]);
    this._regions = new Map(
      data.regions.map((region) => [region.name, new ImageAtlasRegion(region, this.width, this.height)])
    );
  }
  /** All pictures in their order in the file */
  get regions(): ImageAtlasRegion[] {
    return [...this._regions.values()];
  }
  getRegion(name: string): Nullable<ImageAtlasRegion> {
    return this._regions.get(name) ?? null;
  }
}
