import type { ImageAtlasMargins } from '@zephyr3d/scene';
import type { AtlasRect } from './atlasregions';

export type ImportedFrame = {
  name: string;
  /** Where it is, with the size of the upright picture */
  rect: AtlasRect;
  /** Turned to the right by 90 degrees in the image */
  rotated: boolean;
  trim?: ImageAtlasMargins;
  border?: ImageAtlasMargins;
  pivot?: [number, number];
};

export type ImportedAtlas = {
  /** Name of the image as it is in the file, beside which it usually is */
  image: string;
  /** Size of the image, null if the file does not tell */
  size: [number, number] | null;
  frames: ImportedFrame[];
};

type SourceRect = { x?: number; y?: number; w?: number; h?: number };
type SourceFrame = {
  filename?: string;
  frame?: SourceRect;
  rotated?: boolean;
  spriteSourceSize?: SourceRect;
  sourceSize?: SourceRect;
  pivot?: { x?: number; y?: number };
  anchor?: { x?: number; y?: number };
  /** Widths of the borders */
  borders?: { left?: number; top?: number; right?: number; bottom?: number };
  /** The part between the borders */
  scale9Borders?: SourceRect;
};

const toRect = ({ x = 0, y = 0, w = 0, h = 0 }: SourceRect): AtlasRect =>
  [x, y, w, h].map(Math.round) as AtlasRect;
const isAny = (margins: ImageAtlasMargins) => margins.some((value) => value > 0);

/** Whether some JSON is a list of frames as TexturePacker and compatible tools write it */
export function isFrameList(content: any): boolean {
  const frames = content?.frames ?? content?.textures?.[0]?.frames;
  const first = frames && typeof frames === 'object' ? (Object.values(frames)[0] as SourceFrame) : null;
  return typeof first?.frame?.w === 'number';
}

/**
 * Reads the JSON files of TexturePacker: "JSON (Hash)", "JSON (Array)", and those of Phaser 3 and PixiJS
 * @throws If it is something else, or for several images
 */
export function readFrameList(content: any): ImportedAtlas {
  if (!isFrameList(content)) {
    throw new Error('This is no list of frames in the JSON format of TexturePacker');
  }
  let source = content;
  if (Array.isArray(content.textures)) {
    if (content.textures.length > 1) {
      const images = content.textures.map(({ image }: { image?: string }) => image).join(', ');
      throw new Error(`The file is for several images (${images}); export one file for each`);
    }
    [source] = content.textures;
  }
  const entries: [string, SourceFrame][] = Array.isArray(source.frames)
    ? source.frames.map((frame: SourceFrame, i: number) => [frame.filename ?? `${i}`, frame])
    : Object.entries(source.frames);
  const names = new Set<string>();
  const frames = entries.map(([filename, frame]): ImportedFrame => {
    let name = filename.replace(/\.(?:png|jpe?g|webp|tga|bmp|gif|psd)$/i, '');
    if (names.has(name)) {
      name = filename;
    }
    names.add(name);
    const rect = toRect(frame.frame ?? {});
    const [, , width, height] = rect;
    const [left, top] = toRect(frame.spriteSourceSize ?? {});
    const full = frame.sourceSize ? toRect(frame.sourceSize) : [0, 0, width, height];
    const trim: ImageAtlasMargins = [
      Math.max(0, left),
      Math.max(0, top),
      Math.max(0, full[2] - left - width),
      Math.max(0, full[3] - top - height)
    ];
    const { borders, scale9Borders } = frame;
    let border: ImageAtlasMargins = [0, 0, 0, 0];
    if (borders) {
      border = [borders.left ?? 0, borders.top ?? 0, borders.right ?? 0, borders.bottom ?? 0];
    } else if (scale9Borders) {
      const [x, y, w, h] = toRect(scale9Borders);
      border = [x, y, full[2] - x - w, full[3] - y - h];
    }
    const pivot = frame.pivot ?? frame.anchor;
    const isCentered = !pivot || (pivot.x === 0.5 && pivot.y === 0.5);
    return {
      name,
      rect,
      rotated: !!frame.rotated,
      ...(isAny(trim) ? { trim } : {}),
      ...(isAny(border) ? { border: border.map((value) => Math.max(0, Math.round(value))) as never } : {}),
      ...(isCentered ? {} : { pivot: [pivot.x ?? 0, pivot.y ?? 0] })
    };
  });
  const size = source.size ?? content.meta?.size;
  return {
    image: source.image ?? content.meta?.image ?? '',
    size: size?.w > 0 && size?.h > 0 ? [size.w, size.h] : null,
    frames
  };
}
