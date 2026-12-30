/** Worker for the images of atlases: reads them, and packs several into one */
import UPNG from 'upng-js';
import type { ImageAtlasRegionData } from '@zephyr3d/scene';
import type { PackOptions, PackPicture } from '../core/services/atlaspacker';
import { packPictures } from '../core/services/atlaspacker';
import type { AtlasPixels } from '../core/services/atlasregions';

export type AtlasImageFile = { path: string; mimeType: string; data: ArrayBuffer };

export type AtlasImagesMessage =
  | { type: 'decode'; file: AtlasImageFile }
  | {
      type: 'pack';
      files: AtlasImageFile[];
      /** Pictures of the files, by their index */
      pictures: (Omit<PackPicture, 'pixels'> & { file: number })[];
      options: PackOptions;
    };

export type DecodedAtlasImage = { width: number; height: number; data: ArrayBuffer };
export type PackedAtlasImage = {
  width: number;
  height: number;
  png: ArrayBuffer;
  regions: ImageAtlasRegionData[];
};

async function decode({ path, mimeType, data }: AtlasImageFile): Promise<AtlasPixels> {
  try {
    if (mimeType === 'image/png') {
      // Keeps the colors of transparent pixels
      const image = UPNG.decode(data);
      return { width: image.width, height: image.height, data: new Uint8Array(UPNG.toRGBA8(image)[0]) };
    }
    const bitmap = await createImageBitmap(new Blob([data], { type: mimeType }), {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none'
    });
    const { width, height } = bitmap;
    const context = new OffscreenCanvas(width, height).getContext('2d')!;
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    return { width, height, data: context.getImageData(0, 0, width, height).data };
  } catch (err) {
    throw new Error(`The image ${path} can not be read: ${err instanceof Error ? err.message : err}`);
  }
}

async function run(message: AtlasImagesMessage): Promise<DecodedAtlasImage | PackedAtlasImage> {
  if (message.type === 'decode') {
    const { width, height, data } = await decode(message.file);
    return { width, height, data: data.buffer as ArrayBuffer };
  }
  const images: AtlasPixels[] = [];
  for (const file of message.files) {
    images.push(await decode(file));
  }
  const pictures = message.pictures.map(({ file, ...picture }) => ({ ...picture, pixels: images[file] }));
  const { pixels, regions } = packPictures(pictures, message.options);
  const { width, height, data } = pixels;
  return { width, height, png: UPNG.encode([data.buffer as ArrayBuffer], width, height, 0), regions };
}

self.onmessage = async (event: MessageEvent<AtlasImagesMessage>) => {
  try {
    const result = await run(event.data);
    const transfer = 'png' in result ? result.png : result.data;
    (self as unknown as Worker).postMessage({ result }, [transfer]);
  } catch (err) {
    postMessage({ error: err instanceof Error ? err.message : String(err) });
  }
};
