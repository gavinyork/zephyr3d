/**
 * The atlas_* tools of the editor MCP bridge: image atlases kept in .zatlas files. They work on the same
 * edit sessions as the editor window, as the ui_* tools do.
 */
import type { ImageAtlasData, ImageAtlasPackSettings, ImageAtlasRegionData } from '@zephyr3d/scene';
import { currentAssetPath } from '../core/services/assetfiles';
import { DEFAULT_PACK_OPTIONS } from '../core/services/atlasimages';
import type { AtlasPixels, AtlasRect } from '../core/services/atlasregions';
import {
  addSlices,
  findRegion,
  getRegionSize,
  limitRect,
  shrinkRect,
  sliceGrid,
  sliceIslands
} from '../core/services/atlasregions';
import type { AtlasEditSession } from '../core/services/atlassession';
import { AtlasSessions, createAtlas, fillAtlas, packAtlas, useImage } from '../core/services/atlassessions';
import { ProjectService } from '../core/services/project';
import {
  checkNewPath,
  getDescription,
  maySave,
  message,
  requireAssetPath,
  saveIfAllowed
} from './mcpsessions';

const MAX_EDITS = 1000;
const MAX_LISTED = 200;
const MAX_IMAGE_SIZE = 2560;
const DEFAULT_IMAGE_SIZE = 1280;
/** Small images are enlarged up to about this size, to tell their pixels apart */
const ENLARGED_SIZE = 640;

type Edit = {
  op?: string;
  region?: unknown;
  name?: unknown;
  rect?: unknown;
  border?: unknown;
  pivot?: unknown;
  regions?: unknown;
  cell?: unknown;
  count?: unknown;
  margin?: unknown;
  spacing?: unknown;
  skip_empty?: unknown;
  alpha?: unknown;
  min_size?: unknown;
  prefix?: unknown;
  replace?: unknown;
  image?: unknown;
  sources?: unknown;
  padding?: unknown;
  trim?: unknown;
  max_size?: unknown;
};

const requirePath = (params: any, isNew = false) =>
  requireAssetPath(params, ['.zatlas'], '/assets/ui/icons.zatlas', isNew);

export async function openAtlas(params: any) {
  const path = requirePath(params);
  await AtlasSessions.settle();
  if (!(await ProjectService.VFS.exists(path))) {
    throw new Error(`${path} does not exist; make it with atlas_create`);
  }
  return AtlasSessions.open(path);
}

function describe(region: ImageAtlasRegionData) {
  const { name, rect, border, pivot, trim } = region;
  return {
    name,
    rect,
    size: getRegionSize(region),
    ...(border ? { border } : {}),
    ...(pivot ? { pivot } : {}),
    ...(trim ? { trim } : {})
  };
}

const listRegions = (regions: readonly ImageAtlasRegionData[]) => ({
  regions: regions.slice(0, MAX_LISTED).map(describe),
  ...(regions.length > MAX_LISTED ? { regions_listed: MAX_LISTED } : {})
});

function describePack(pack: ImageAtlasPackSettings) {
  const { sources, padding, trim, maxSize } = { ...DEFAULT_PACK_OPTIONS, ...pack };
  return { sources, padding, trim, max_size: maxSize };
}

/** Whole numbers from a list of a certain length, undefined if it was not given */
function getNumbers(value: unknown, name: string, count: number): number[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length !== count || !value.every((item) => Number.isInteger(item))) {
    throw new Error(`${name} takes ${count} whole numbers`);
  }
  return value;
}

const getPair = (value: unknown, name: string) => getNumbers(value, name, 2) as [number, number] | undefined;

function getNumber(value: unknown, name: string, initial: number, min: number, max: number) {
  const number = value === undefined || value === null ? initial : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return number;
}

function getPaths(value: unknown, name: string): string[] {
  const vfs = ProjectService.VFS;
  const paths = (Array.isArray(value) ? value : [value]).map((path) =>
    typeof path === 'string' && path.trim() ? vfs.normalizePath(path.trim()) : ''
  );
  if (paths.length === 0 || paths.some((path) => !path.startsWith('/assets/'))) {
    throw new Error(`${name} takes paths of files or directories under /assets`);
  }
  return paths;
}

/** How to pack, as far as an edit or a call tells */
function getPackOptions({ padding, trim, max_size }: Edit): Omit<ImageAtlasPackSettings, 'sources'> {
  return {
    ...(padding === undefined ? {} : { padding: getNumber(padding, 'padding', 0, 0, 64) }),
    ...(trim === undefined ? {} : { trim: trim === true }),
    ...(max_size === undefined ? {} : { maxSize: getNumber(max_size, 'max_size', 0, 16, 8192) })
  };
}

function slice(data: ImageAtlasData, rects: readonly AtlasRect[], edit: Edit) {
  if (rects.length === 0) {
    throw new Error('This finds no regions in the image');
  }
  const prefix = typeof edit.prefix === 'string' && edit.prefix.trim() ? edit.prefix.trim() : 'region_';
  const before = data.regions.length;
  const replace = edit.replace !== false;
  addSlices(data, rects, prefix, replace);
  return replace ? data.regions : data.regions.slice(before);
}

/** Changes a region, or adds it if there is none by that name */
function setRegion(data: ImageAtlasData, edit: Edit) {
  const name = typeof edit.region === 'string' ? edit.region.trim() : '';
  if (!name) {
    throw new Error('set takes region: its name');
  }
  const rect = getNumbers(edit.rect, 'rect', 4) as AtlasRect | undefined;
  let region = findRegion(data, name);
  if (!region) {
    if (!rect) {
      throw new Error(
        `There is no region '${name}'; give a rect to add it, or see atlas_get for the names there are`
      );
    }
    region = { name, rect };
    data.regions.push(region);
  } else if (rect) {
    // What was cut off belongs to the picture that was packed there
    region.rect = rect;
    delete region.trim;
  }
  if (edit.border === null) {
    delete region.border;
  } else {
    region.border = (getNumbers(edit.border, 'border', 4) as typeof region.border) ?? region.border;
  }
  if (edit.pivot === null) {
    delete region.pivot;
  } else if (edit.pivot !== undefined) {
    if (
      !Array.isArray(edit.pivot) ||
      edit.pivot.length !== 2 ||
      !edit.pivot.every((item) => Number.isFinite(item))
    ) {
      throw new Error('pivot takes two numbers, fractions of the size');
    }
    region.pivot = edit.pivot as [number, number];
  }
  return region;
}

/** Applies one edit. Returns the regions it is about. */
async function applyEdit(session: AtlasEditSession, edit: Edit): Promise<readonly ImageAtlasRegionData[]> {
  const { data } = session;
  switch (edit.op) {
    case 'set': {
      const region = setRegion(data, edit);
      if (edit.name !== undefined) {
        const name = String(edit.name).trim();
        if (name !== region.name && findRegion(data, name)) {
          throw new Error(`There is a region '${name}' already`);
        }
        session.rename(region.name, name);
      }
      return [region];
    }
    case 'remove': {
      const names = Array.isArray(edit.regions) ? edit.regions : [edit.region];
      const missing = names.find((name) => typeof name !== 'string' || !findRegion(data, name));
      if (names.length === 0 || missing !== undefined) {
        throw new Error(`There is no region '${missing}'`);
      }
      data.regions = data.regions.filter(({ name }) => !names.includes(name));
      return [];
    }
    case 'grid': {
      const cell = getPair(edit.cell, 'cell');
      const count = getPair(edit.count, 'count');
      if (!cell && !count?.every((value) => value > 0)) {
        throw new Error('grid takes cell: [width, height], or count: [columns, rows]');
      }
      const pixels = await session.getPixels();
      const rects = sliceGrid(pixels.width, pixels.height, {
        cell,
        count,
        margin: getPair(edit.margin, 'margin'),
        spacing: getPair(edit.spacing, 'spacing')
      });
      const kept = edit.skip_empty === false ? rects : rects.filter((rect) => !!shrinkRect(pixels, rect));
      return slice(data, kept, edit);
    }
    case 'auto': {
      const pixels = await session.getPixels();
      const alpha = getNumber(edit.alpha, 'alpha', 0, 0, 254);
      return slice(data, sliceIslands(pixels, alpha, getNumber(edit.min_size, 'min_size', 2, 1, 8192)), edit);
    }
    case 'image': {
      await useImage(session, getPaths(edit.image, 'image')[0]);
      return [];
    }
    case 'pack': {
      const sources = edit.sources === undefined ? data.pack?.sources : getPaths(edit.sources, 'sources');
      if (!sources) {
        throw new Error('pack takes sources: images and directories; this atlas was not packed before');
      }
      await packAtlas(session, {
        ...DEFAULT_PACK_OPTIONS,
        ...data.pack,
        ...getPackOptions(edit),
        sources
      });
      return data.regions;
    }
    default:
      throw new Error(`Unknown op '${edit.op}'; use set, remove, grid, auto, image or pack`);
  }
}

/** Returns the regions the edits are about, as they are afterwards */
async function applyEdits(session: AtlasEditSession, edits: readonly Edit[]) {
  const names = new Set<string>();
  for (const [i, item] of edits.entries()) {
    try {
      (await applyEdit(session, item ?? {})).forEach(({ name }) => names.add(name));
    } catch (err) {
      throw new Error(`edits[${i}] (${item?.op}): ${message(err)}. Nothing was changed.`);
    }
  }
  return names;
}

function getEdits(params: any, min: number): Edit[] {
  const edits = params.edits ?? [];
  if (!Array.isArray(edits) || edits.length < min || edits.length > MAX_EDITS) {
    throw new Error(`\`edits\` takes ${min} to ${MAX_EDITS} edits`);
  }
  return edits;
}

function getSummary({ data, sourcesChanged }: AtlasEditSession) {
  return {
    image: data.image,
    image_size: data.size,
    region_count: data.regions.length,
    ...(data.pack ? { pack: describePack(data.pack), sources_changed: sourcesChanged } : {})
  };
}

async function create(params: any) {
  const path = requirePath(params, true);
  const existed = await checkNewPath(path, params.overwrite === true, 'atlas_edit');
  const from = getPaths(params.from, 'from');
  const edits = getEdits(params, 0);
  const options = getPackOptions(params);
  const fill = async (session: AtlasEditSession) => {
    // Regions of the former one are not wanted, and neither is its image: it may be used elsewhere
    session.data.regions = [];
    if (!session.data.pack) {
      session.data.image = '';
    }
    await fillAtlas(session, from, Object.keys(options).length > 0 ? options : undefined);
    await applyEdits(session, edits);
  };
  if (existed) {
    // Replacing it can be undone like any other edit
    const session = await AtlasSessions.open(path);
    await session.edit('Replace', 'agent', () => fill(session));
    await session.save();
  } else {
    await createAtlas(path, fill);
  }
  const session = await AtlasSessions.open(path);
  const { regions } = session.data;
  return {
    path,
    replaced: existed,
    ...getSummary(session),
    ...listRegions(regions),
    next:
      regions.length === 0
        ? 'It has no regions yet: cut the image up with atlas_edit, ops grid, auto or set. atlas_get with picture: true shows it.'
        : `Use a region as an image of a user interface: { image: '${path}', imageRegion: '${regions[0].name}' }. atlas_get with picture: true shows them.`
  };
}

async function edit(params: any) {
  const edits = getEdits(params, 1);
  const session = await openAtlas(params);
  const allowed = await maySave(session);
  const names = await session.edit(getDescription(params, edits.length), 'agent', () =>
    applyEdits(session, edits)
  );
  return {
    path: session.path,
    applied: edits.length,
    ...getSummary(session),
    ...listRegions(session.data.regions.filter(({ name }) => names.has(name))),
    ...(await saveIfAllowed(session, allowed))
  };
}

function toCanvas({ width, height, data }: AtlasPixels) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0);
  return canvas;
}

/** The part of the image some regions are in, with their outlines, names and borders */
async function drawPicture(
  session: AtlasEditSession,
  regions: readonly ImageAtlasRegionData[],
  isPart: boolean,
  limit: number
) {
  const pixels = await session.getPixels();
  let area: AtlasRect = [0, 0, pixels.width, pixels.height];
  if (isPart && regions.length > 0) {
    const x = Math.min(...regions.map(({ rect }) => rect[0])) - 4;
    const y = Math.min(...regions.map(({ rect }) => rect[1])) - 4;
    const right = Math.max(...regions.map(({ rect }) => rect[0] + rect[2])) + 4;
    const bottom = Math.max(...regions.map(({ rect }) => rect[1] + rect[3])) + 4;
    const [left, top] = [Math.max(x, 0), Math.max(y, 0)];
    area = limitRect(session.data, [left, top, right - left, bottom - top]);
  }
  const [left, top, areaWidth, areaHeight] = area;
  const longest = Math.max(areaWidth, areaHeight);
  const scale =
    longest > limit ? limit / longest : Math.max(1, Math.floor(Math.min(limit, ENLARGED_SIZE) / longest));
  const canvas = document.createElement('canvas');
  const width = (canvas.width = Math.max(1, Math.round(areaWidth * scale)));
  const height = (canvas.height = Math.max(1, Math.round(areaHeight * scale)));
  const context = canvas.getContext('2d')!;
  // Transparent parts are checkered
  for (let y = 0; y < height; y += 8) {
    for (let x = 0; x < width; x += 8) {
      context.fillStyle = (x + y) % 16 ? '#383838' : '#282828';
      context.fillRect(x, y, 8, 8);
    }
  }
  context.imageSmoothingEnabled = scale < 1;
  context.drawImage(toCanvas(pixels), left, top, areaWidth, areaHeight, 0, 0, width, height);
  context.font = '11px sans-serif';
  context.textBaseline = 'top';
  for (const region of regions) {
    const [x, y, w, h] = [region.rect[0] - left, region.rect[1] - top, region.rect[2], region.rect[3]].map(
      (value) => value * scale
    );
    if (region.border) {
      const trim = region.trim ?? [0, 0, 0, 0];
      const [l, t, r, b] = region.border.map((value, i) => (value - trim[i]) * scale);
      context.strokeStyle = '#60e060';
      context.beginPath();
      for (const lineX of [l > 0 ? x + l : null, r > 0 ? x + w - r : null]) {
        if (lineX !== null) {
          context.moveTo(lineX, y);
          context.lineTo(lineX, y + h);
        }
      }
      for (const lineY of [t > 0 ? y + t : null, b > 0 ? y + h - b : null]) {
        if (lineY !== null) {
          context.moveTo(x, lineY);
          context.lineTo(x + w, lineY);
        }
      }
      context.stroke();
    }
    context.strokeStyle = '#40c0ff';
    context.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    // A name that is wider than the region would run into the next one
    if (context.measureText(region.name).width + 4 <= w && h >= 14) {
      context.lineWidth = 3;
      context.strokeStyle = '#000000c0';
      context.strokeText(region.name, x + 3, y + 3);
      context.lineWidth = 1;
      context.fillStyle = '#ffffff';
      context.fillText(region.name, x + 3, y + 3);
    }
  }
  return {
    picture_size: [width, height],
    picture_area: area,
    data_url: canvas.toDataURL('image/png')
  };
}

async function get(params: any) {
  const session = await openAtlas(params);
  await session.commit('Edit');
  let { regions } = session.data;
  const names: unknown[] | null = Array.isArray(params.regions) ? params.regions : null;
  if (names) {
    const missing = names.find((name) => typeof name !== 'string' || !findRegion(session.data, name));
    if (missing !== undefined) {
      throw new Error(`There is no region '${missing}'`);
    }
    regions = regions.filter(({ name }) => names.includes(name));
  }
  const limit = Math.min(Math.max(Number(params.max_size) || DEFAULT_IMAGE_SIZE, 64), MAX_IMAGE_SIZE);
  return {
    path: session.path,
    ...getSummary(session),
    ...listRegions(regions),
    unsaved_changes: session.dirty,
    selected: [...session.selection],
    ...(params.picture === true ? await drawPicture(session, regions, !!names, limit) : {})
  };
}

export const ATLAS_TOOLS: Record<string, (params: any) => Promise<Record<string, unknown>>> = {
  atlas_create: create,
  atlas_get: get,
  atlas_edit: edit
};

/** What asset_info tells about an image atlas */
export async function getAtlasInfo(path: string) {
  await AtlasSessions.settle();
  const session = await AtlasSessions.open(currentAssetPath(path));
  return {
    image: session.data.image,
    image_size: session.data.size,
    region_count: session.data.regions.length,
    region_names: session.data.regions.slice(0, 100).map(({ name }) => name),
    note: 'Look at it with atlas_get, change it with atlas_edit'
  };
}
