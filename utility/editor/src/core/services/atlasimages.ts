import type { VFS } from '@zephyr3d/base';
import { PathUtils } from '@zephyr3d/base';
import type { ImageAtlasData, ImageAtlasPackSettings } from '@zephyr3d/scene';
import type {
  AtlasImageFile,
  AtlasImagesMessage,
  DecodedAtlasImage,
  PackedAtlasImage
} from '../../workers/atlas_images';
import { currentAssetPath } from './assetfiles';
import type { ImportedFrame } from './atlasimport';
import type { AtlasPixels } from './atlasregions';

export const DEFAULT_PACK_OPTIONS = { padding: 4, trim: true, maxSize: 2048 };

const IMAGE_PATTERN = /\.(?:png|jpe?g|webp)$/i;
const MAX_PICTURES = 4096;

/** Whether an atlas can be made of an image file, and edited here */
export function isAtlasImagePath(path: string) {
  return IMAGE_PATTERN.test(path);
}

function runWorker<T>(message: AtlasImagesMessage, transfer: ArrayBuffer[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(new URL('../../workers/atlas_images.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<{ result?: T; error?: string }>) => {
      worker.terminate();
      if (data.result) {
        resolve(data.result);
      } else {
        reject(new Error(data.error));
      }
    };
    worker.onerror = (event) => {
      worker.terminate();
      reject(new Error(event.message || 'Reading the images failed'));
    };
    worker.postMessage(message, transfer);
  });
}

async function readImage(vfs: VFS, path: string): Promise<AtlasImageFile> {
  if (!isAtlasImagePath(path)) {
    throw new Error(`${path} can not be used; atlases are made of PNG, JPEG and WebP images`);
  }
  const data = (await vfs.readFile(path, { encoding: 'binary' })) as ArrayBuffer;
  // A copy, since it is handed over to the worker
  return { path, mimeType: vfs.guessMIMEType(path), data: data.slice(0) };
}

/** The pixels of an image file, or of the content of one */
export async function readPixels(vfs: VFS, path: string, content?: ArrayBuffer | null): Promise<AtlasPixels> {
  const file = content
    ? { path, mimeType: vfs.guessMIMEType(path), data: content.slice(0) }
    : await readImage(vfs, path);
  const { width, height, data } = await runWorker<DecodedAtlasImage>({ type: 'decode', file }, [file.data]);
  return { width, height, data: new Uint8Array(data) };
}

export type AtlasSource = { name: string; path: string };

/** Whether a file is one of the sources, or in one that is a directory */
export function isInSources(sources: readonly string[], path: string) {
  return sources.map((source) => currentAssetPath(source)).some((source) => isIn(source, path));
}

const isIn = (directory: string, path: string) => path === directory || path.startsWith(`${directory}/`);

/**
 * The images an atlas is packed from. Each is named by its path in the directory that is the source,
 * without the extension.
 *
 * @param exclude - The image of the atlas itself, which may be in the same directory
 */
export async function findSources(
  vfs: VFS,
  sources: readonly string[],
  exclude: string
): Promise<AtlasSource[]> {
  const found: AtlasSource[] = [];
  const add = (path: string, name: string) => {
    if (path !== exclude && !found.some((source) => source.path === path)) {
      found.push({ path, name: name.replace(IMAGE_PATTERN, '') });
    }
  };
  for (const source of sources) {
    const path = currentAssetPath(source, vfs);
    const stat = await vfs.stat(path).catch(() => null);
    if (!stat) {
      throw new Error(`${path} does not exist`);
    }
    if (!stat.isDirectory) {
      add(path, PathUtils.basename(path));
      continue;
    }
    const files = await vfs.glob(`${path}/**/*`, { includeDirs: false, includeFiles: true, recursive: true });
    files
      .map((file) => file.path)
      .filter(isAtlasImagePath)
      .sort()
      .forEach((file) => add(file, file.slice(path.length + 1)));
  }
  if (found.length === 0) {
    throw new Error('There are no PNG, JPEG or WebP images to pack');
  }
  if (found.length > MAX_PICTURES) {
    throw new Error(`There are ${found.length} images, more than the ${MAX_PICTURES} an atlas can have`);
  }
  const byName = new Map<string, string>();
  for (const { name, path } of found) {
    const other = byName.get(name);
    if (other) {
      throw new Error(`${other} and ${path} would both be named '${name}'; rename one of them`);
    }
    byName.set(name, path);
  }
  return found;
}

const getOptions = ({ padding, trim, maxSize }: Omit<ImageAtlasPackSettings, 'sources'>) => ({
  padding: padding ?? DEFAULT_PACK_OPTIONS.padding,
  trim: trim ?? DEFAULT_PACK_OPTIONS.trim,
  maxSize: maxSize ?? DEFAULT_PACK_OPTIONS.maxSize
});

/** Packs the sources of an atlas. Pictures keep the borders and pivots they have in it, by name. */
export async function packSources(
  vfs: VFS,
  data: ImageAtlasData,
  settings: ImageAtlasPackSettings
): Promise<PackedAtlasImage> {
  const sources = await findSources(vfs, settings.sources, currentAssetPath(data.image, vfs));
  const files = await Promise.all(sources.map(({ path }) => readImage(vfs, path)));
  const known = new Map(data.regions.map((region) => [region.name, region]));
  const pictures = sources.map(({ name }, file) => {
    const region = known.get(name);
    return { name, file, border: region?.border, pivot: region?.pivot };
  });
  return runWorker<PackedAtlasImage>(
    { type: 'pack', files, pictures, options: getOptions(settings) },
    files.map((file) => file.data)
  );
}

/** Makes a new image of the pictures of another one, some of which are turned */
export async function packFrames(
  vfs: VFS,
  image: string,
  frames: readonly ImportedFrame[]
): Promise<PackedAtlasImage> {
  const file = await readImage(vfs, image);
  const pictures = frames.map((frame) => ({ ...frame, file: 0 }));
  const options = { ...getOptions({}), trim: false, maxSize: 8192 };
  return runWorker<PackedAtlasImage>({ type: 'pack', files: [file], pictures, options }, [file.data]);
}
