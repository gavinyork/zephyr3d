import type { VFS } from '@zephyr3d/base';
import type { ImageAtlasData, ImageAtlasPackSettings, ImageAtlasRegionData } from '@zephyr3d/scene';
import { IMAGE_ATLAS_EXTENSION, formatImageAtlas } from '@zephyr3d/scene';
import type { AssetFile } from './assetfiles';
import { currentAssetPath, occupiedPathError, writeAsset } from './assetfiles';
import { AssetSessionList } from './assetsessionlist';
import {
  DEFAULT_PACK_OPTIONS,
  isAtlasImagePath,
  isInSources,
  packFrames,
  packSources,
  readPixels
} from './atlasimages';
import { readFrameList } from './atlasimport';
import { checkRegions, limitBorder, limitRect, scaleRegions } from './atlasregions';
import type { AtlasImageAccess } from './atlassession';
import { AtlasEditSession } from './atlassession';
import { ProjectService } from './project';

function getAccess(vfs: VFS): AtlasImageAccess {
  return {
    async read(path) {
      return (await vfs.exists(path))
        ? ((await vfs.readFile(path, { encoding: 'binary' })) as ArrayBuffer).slice(0)
        : null;
    },
    write: (path, content) => writeAsset(currentAssetPath(path, vfs), content, vfs),
    decode: (path, content) => readPixels(vfs, path, content),
    pack: (data, settings) => packSources(vfs, data, settings)
  };
}

class AtlasSessionList extends AssetSessionList<AtlasEditSession> {
  /**
   * Writes a new file
   * @throws If the path is the old path of a moved asset
   */
  async create(path: string, data: Partial<ImageAtlasData> = {}) {
    const atlas: ImageAtlasData = { image: '', size: [0, 0], regions: [], ...data };
    checkRegions(atlas);
    await writeAsset(path, formatImageAtlas(atlas));
  }

  protected override load(file: AssetFile) {
    return AtlasEditSession.load(file, getAccess(file.vfs));
  }
  protected override noteChange(path: string) {
    for (const session of this.all) {
      const { image, pack } = session.data;
      if (pack && path !== currentAssetPath(image) && isInSources(pack.sources, path)) {
        session.noteSourcesChanged();
      }
    }
  }
  protected override async filesChanged(paths: readonly string[]) {
    for (const session of this.all) {
      if (session.data.image && paths.includes(currentAssetPath(session.data.image))) {
        await session.imageChanged().catch((err) => this.report(session, err));
      }
    }
  }
}

/** The image atlases of the project that are being edited, by the editor window or by tools */
export const AtlasSessions = new AtlasSessionList();

/** A path that is free: this one, or with a number after the name */
async function getFreePath(path: string, vfs: VFS) {
  const extension = vfs.extname(path);
  const stem = path.slice(0, -extension.length);
  for (let i = 1; ; i++) {
    const candidate = `${stem}${i > 1 ? `_${i}` : ''}${extension}`;
    if (!occupiedPathError(candidate, vfs) && !(await vfs.exists(candidate))) {
      return candidate;
    }
  }
}

/** Where the image packed for an atlas goes: beside it, by the same name if that is free */
function getPackedImagePath(atlasPath: string, vfs: VFS) {
  return getFreePath(`${atlasPath.slice(0, -IMAGE_ATLAS_EXTENSION.length)}.png`, vfs);
}

/**
 * Puts an image that has several pictures in it into an atlas, to call in {@link AtlasEditSession.edit}.
 * The regions there are stay where they are, as far as they fit.
 */
export async function useImage(session: AtlasEditSession, image: string) {
  const { data } = session;
  image = currentAssetPath(image);
  const { width, height } = await readPixels(ProjectService.VFS, image);
  delete data.pack;
  await session.setImage(image, width, height);
  data.regions.forEach((region) => {
    region.rect = limitRect(data, region.rect);
    limitBorder(region);
  });
}

/** Packs the images of an atlas into one, to call in {@link AtlasEditSession.edit} */
export async function packAtlas(session: AtlasEditSession, settings: ImageAtlasPackSettings) {
  const { data } = session;
  // An image that was not made by packing is not to be replaced
  const image =
    data.image && data.pack
      ? currentAssetPath(data.image)
      : await getPackedImagePath(session.path, ProjectService.VFS);
  await session.pack(image, settings);
}

/** Reads a list of frames, as TexturePacker writes it, with the image it is for */
export async function readFrameListFile(path: string) {
  const vfs = ProjectService.VFS;
  path = currentAssetPath(path);
  const imported = readFrameList(JSON.parse((await vfs.readFile(path, { encoding: 'utf8' })) as string));
  const image = currentAssetPath(vfs.join(vfs.dirname(path), vfs.basename(imported.image)));
  if (!imported.image || !(await vfs.exists(image))) {
    throw new Error(`The image ${image} the file is for does not exist`);
  }
  return { ...imported, image };
}

/**
 * Fills an atlas from a list of frames, to call in {@link AtlasEditSession.edit}. If some of them are
 * turned, a new image is made in which they are not.
 *
 * @returns Whether there is a new image
 */
export async function importFrames(
  session: AtlasEditSession,
  { image, size, frames }: Awaited<ReturnType<typeof readFrameListFile>>
): Promise<boolean> {
  const vfs = ProjectService.VFS;
  const { data } = session;
  delete data.pack;
  if (frames.some(({ rotated }) => rotated)) {
    const { png, width, height, regions } = await packFrames(vfs, image, frames);
    await session.setImage(await getPackedImagePath(session.path, vfs), width, height, png);
    data.regions = regions;
    return true;
  }
  const { width, height } = await readPixels(vfs, image);
  await session.setImage(image, width, height);
  data.regions = frames.map(({ rotated: _, ...frame }): ImageAtlasRegionData => frame);
  if (size && (size[0] !== width || size[1] !== height)) {
    // The image was made smaller afterwards
    data.size = size;
    scaleRegions(data, width, height);
  }
  return false;
}

/**
 * Makes a new atlas. Nothing is written if that fails.
 *
 * @param fill - Puts images and regions into it, in place of {@link AtlasEditSession.edit}
 */
export async function createAtlas<T>(
  path: string,
  fill: (session: AtlasEditSession) => Promise<T>
): Promise<T> {
  const vfs = ProjectService.VFS;
  const empty = formatImageAtlas({ image: '', size: [0, 0], regions: [] });
  const file = {
    path,
    readText: async () => empty,
    write: (text: string) => writeAsset(path, text, vfs),
    dispose() {}
  };
  const session = await AtlasEditSession.load(file, getAccess(vfs));
  try {
    const result = await session.edit('Create', 'user', () => fill(session));
    await session.save();
    return result;
  } finally {
    session.close();
  }
}

/**
 * Fills an atlas, to call in {@link AtlasEditSession.edit}
 *
 * @param paths - An image with several pictures in it, a file of TexturePacker, or images and directories
 * to be packed
 * @param options - How to pack them; also has a single image packed
 */
export async function fillAtlas(
  session: AtlasEditSession,
  paths: readonly string[],
  options?: Omit<ImageAtlasPackSettings, 'sources'>
) {
  const [first, ...others] = paths.map((path) => currentAssetPath(path));
  if (others.length === 0 && !options) {
    if (isListPath(first)) {
      await importFrames(session, await readFrameListFile(first));
      return;
    }
    if (isAtlasImagePath(first) && !(await ProjectService.VFS.stat(first).catch(() => null))?.isDirectory) {
      await useImage(session, first);
      return;
    }
  }
  await packAtlas(session, { ...DEFAULT_PACK_OPTIONS, ...options, sources: [first, ...others] });
}

const isListPath = (path: string) => /\.json$/i.test(path);

/**
 * Makes a new atlas beside the files it is made of, see {@link fillAtlas}
 * @returns Its path
 */
export async function createAtlasFrom(paths: readonly string[]): Promise<string> {
  const vfs = ProjectService.VFS;
  const first = currentAssetPath(paths[0]);
  const name = paths.length === 1 ? vfs.basename(first).replace(/\.\w+$/, '') : 'atlas';
  const path = await getFreePath(vfs.join(vfs.dirname(first), `${name}${IMAGE_ATLAS_EXTENSION}`), vfs);
  await createAtlas(path, (session) => fillAtlas(session, paths));
  return path;
}
