/**
 * asset_search and asset_info: find project assets by name, type and what they reference, and
 * describe one asset (size, dimensions, triangle counts, bounds, what it uses and what uses it)
 */
import { getAtlasInfo } from './mcpatlas';
import { getAudioAssetInfo } from './mcpaudio';
import { getLanguageFileInfo } from './mcplanguage';
import { getUIInfo } from './mcpui';
import { AssetReferenceService, REFERENCING_EXTENSIONS } from '../core/services/assetreferences';
import type { FileMetadata, VFS, AABB } from '@zephyr3d/base';
import { DRef, PathUtils } from '@zephyr3d/base';
import type { Material, Primitive, SceneNode } from '@zephyr3d/scene';
import { getAssetMetaPath, getEngine, isAssetMetaPath, Scene } from '@zephyr3d/scene';
import type { Texture2D, Texture2DArray, TextureCube } from '@zephyr3d/device';
import { ProjectService } from '../core/services/project';
import { DERIVED_CACHE_ROOT } from '../core/services/derivedassets';
import { currentAssetPath } from '../core/services/assetfiles';
import { calcHierarchyBoundingBoxWorld } from './misc';

const ASSET_TYPES: Record<string, string[]> = {
  texture: [
    '.png',
    '.jpg',
    '.jpeg',
    '.webp',
    '.gif',
    '.tga',
    '.dds',
    '.hdr',
    '.exr',
    '.tiff',
    '.ktx',
    '.ktx2'
  ],
  model: ['.glb', '.gltf', '.fbx', '.obj', '.vrm'],
  animation: ['.vrma'],
  prefab: ['.zprefab', '.prefab'],
  mesh: ['.zmsh'],
  material: ['.zmtl'],
  blueprint: ['.zbpt', '.zmf'],
  scene: ['.zscn'],
  ui: ['.zui'],
  atlas: ['.zatlas'],
  theme: ['.ztheme'],
  language: ['.zlang'],
  script: ['.ts', '.js', '.mjs'],
  hair: ['.hair', '.zhair', '.abc', '.zabc'],
  navmesh: ['.znav'],
  font: ['.ttf', '.otf'],
  audio: ['.wav', '.mp3', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac', '.weba', '.zsnd'],
  video: ['.mp4'],
  data: ['.json', '.txt']
};
export const ASSET_TYPE_NAMES = [...Object.keys(ASSET_TYPES), 'other'];

const BUILTIN_ROOT = '/assets/@builtins';
const CHECKPOINT_ROOT = '/assets/.assistant-checkpoints';
const MAX_SEARCH_RESULTS = 500;
const MAX_LISTED_REFERENCES = 200;

export function assetTypeOf(path: string) {
  const ext = PathUtils.extname(path).toLowerCase();
  for (const [type, extensions] of Object.entries(ASSET_TYPES)) {
    if (extensions.includes(ext)) {
      return type;
    }
  }
  return 'other';
}

function under(path: string, root: string) {
  return path === root || path.startsWith(`${root}/`);
}

/** The project's asset files under a directory, sidecars, caches and hidden files left out */
async function listAssets(vfs: VFS, dir: string): Promise<FileMetadata[]> {
  const entries = await vfs.readDirectory(dir, { recursive: true });
  return entries.filter(
    (entry) =>
      entry.type === 'file' &&
      !isAssetMetaPath(entry.path) &&
      !entry.path.toLowerCase().endsWith('.zpreload') &&
      !entry.path.split('/').some((part) => part.startsWith('.')) &&
      !under(entry.path, DERIVED_CACHE_ROOT) &&
      !under(entry.path, CHECKPOINT_ROOT) &&
      (under(dir, BUILTIN_ROOT) || !under(entry.path, BUILTIN_ROOT))
  );
}

/**
 * The absolute paths a JSON asset names: string values that are paths, also inside string values
 * holding JSON of their own
 */
function collectReferences(node: unknown, out: Set<string>) {
  if (typeof node === 'string') {
    if (
      node.startsWith('/') &&
      !node.startsWith('//') &&
      /\.[A-Za-z0-9]+$/.test(node) &&
      node.length < 1024
    ) {
      out.add(node);
    } else {
      const trimmed = node.trimStart();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          collectReferences(JSON.parse(node), out);
        } catch {
          // Not JSON
        }
      }
    }
  } else if (Array.isArray(node)) {
    for (const item of node) {
      collectReferences(item, out);
    }
  } else if (node && typeof node === 'object') {
    for (const value of Object.values(node)) {
      collectReferences(value, out);
    }
  }
}

/** The paths an asset references, or null when its type names no others */
async function readReferences(vfs: VFS, path: string): Promise<Set<string> | null> {
  if (!REFERENCING_EXTENSIONS.has(PathUtils.extname(path).toLowerCase())) {
    return null;
  }
  const text = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
  const refs = new Set<string>();
  try {
    collectReferences(JSON.parse(text), refs);
  } catch {
    // Not JSON: names nothing we can tell
  }
  refs.delete(path);
  return refs;
}

/** The assets whose content names an asset, by its current or an old path */
async function findReferencers(target: string) {
  const referencers = await AssetReferenceService.findReferencers([target]);
  return [...new Set(referencers.map((referencer) => referencer.path))];
}

async function requireProject() {
  return (await ProjectService.getCurrentProjectInfo())
    ? null
    : 'No project is currently opened; create or open a project first';
}

export async function searchAssets(params: any) {
  const noProject = await requireProject();
  if (noProject) {
    return { assets: [], err: noProject };
  }
  const vfs = ProjectService.VFS;
  const dir = vfs.normalizePath(
    typeof params?.path === 'string' && params.path.trim() ? params.path.trim() : '/assets'
  );
  const stat = await vfs.stat(dir).catch(() => null);
  if (!stat?.isDirectory) {
    return { assets: [], err: `Not a directory: ${dir}` };
  }
  const types: string[] =
    params?.type === undefined
      ? []
      : Array.isArray(params.type)
        ? params.type.map(String)
        : [String(params.type)];
  const unknownType = types.find((type) => !ASSET_TYPE_NAMES.includes(type));
  if (unknownType) {
    return { assets: [], err: `Unknown asset type "${unknownType}"; types: ${ASSET_TYPE_NAMES.join(', ')}` };
  }
  const words = (typeof params?.query === 'string' ? params.query : '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const limit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Number(params?.limit) || 50));
  const files = await listAssets(vfs, dir);
  let matches = files.filter((file) => types.length === 0 || types.includes(assetTypeOf(file.path)));
  // Every word appears in the path; ranked by how much of the name they make up
  const scored = matches
    .map((file) => {
      const lowerPath = file.path.toLowerCase();
      const name = PathUtils.basename(lowerPath);
      const stem = name.slice(0, name.length - PathUtils.extname(name).length);
      let score = 0;
      for (const word of words) {
        if (!lowerPath.includes(word)) {
          return null;
        }
        score += stem === word ? 4 : stem.startsWith(word) ? 3 : name.includes(word) ? 2 : 1;
      }
      return { file, score };
    })
    .filter((item): item is { file: FileMetadata; score: number } => !!item);
  scored.sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path));
  matches = scored.map((item) => item.file);
  if (typeof params?.referencing === 'string' && params.referencing.trim()) {
    const target = currentAssetPath(params.referencing.trim());
    const referencers = new Set(await findReferencers(target));
    matches = matches.filter((file) => referencers.has(file.path));
  }
  return {
    total: matches.length,
    assets: matches.slice(0, limit).map((file) => ({
      path: file.path,
      type: assetTypeOf(file.path),
      bytes: file.size,
      modified: file.modified ? new Date(file.modified).toISOString() : null
    })),
    err: null
  };
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

function boundsInfo(box: AABB) {
  const min = box.minPoint;
  const max = box.maxPoint;
  return {
    min: [round3(min.x), round3(min.y), round3(min.z)],
    max: [round3(max.x), round3(max.y), round3(max.z)],
    size: [round3(max.x - min.x), round3(max.y - min.y), round3(max.z - min.z)]
  };
}

function primitiveInfo(primitive: Primitive) {
  const triangles = (count: number) =>
    primitive.primitiveType === 'triangle-list' ? Math.floor(count / 3) : null;
  const box = primitive.getBoundingVolume()?.toAABB();
  return {
    vertex_count: primitive.getNumVertices(),
    triangle_count: triangles(primitive.indexCount),
    primitive_type: primitive.primitiveType,
    lods: primitive.lods.map((lod) => ({
      triangle_count: triangles(lod.indexCount),
      screen_size: round3(lod.screenSize)
    })),
    ...(box ? { bounds: boundsInfo(box) } : {})
  };
}

async function textureInfo(vfs: VFS, path: string) {
  const texture = await getEngine().resourceManager.fetchTexture<Texture2D | TextureCube | Texture2DArray>(
    path
  );
  const ref = new DRef(texture);
  try {
    const info: Record<string, unknown> = {
      width: texture.width,
      height: texture.height,
      ...(texture.isTextureCube() ? { cube: true } : texture.depth > 1 ? { layers: texture.depth } : {}),
      format: texture.format,
      mip_levels: texture.mipLevelCount
    };
    const metaPath = getAssetMetaPath(path);
    if (await vfs.exists(metaPath)) {
      try {
        info.import_settings = JSON.parse((await vfs.readFile(metaPath, { encoding: 'utf8' })) as string);
      } catch {
        // A broken sidecar falls back to defaults
      }
    }
    return info;
  } finally {
    ref.dispose();
  }
}

async function meshInfo(path: string) {
  const primitive = await getEngine().resourceManager.fetchPrimitive(path);
  if (!primitive) {
    throw new Error('The mesh could not be loaded');
  }
  const ref = new DRef(primitive);
  try {
    return primitiveInfo(primitive);
  } finally {
    ref.dispose();
  }
}

async function materialInfo(path: string) {
  const material = await getEngine().resourceManager.fetchMaterial<Material>(path);
  if (!material) {
    throw new Error('The material could not be loaded');
  }
  const ref = new DRef(material);
  try {
    const cls = getEngine().resourceManager.getClassByObject(material);
    return { class: cls?.name ?? material.constructor.name };
  } finally {
    ref.dispose();
  }
}

async function prefabInfo(path: string) {
  const scene = new Scene();
  try {
    const root = await getEngine().resourceManager.instantiatePrefab(scene.rootNode, path);
    if (!root) {
      throw new Error('The prefab could not be instantiated');
    }
    const classes: Record<string, number> = {};
    let nodes = 0;
    let meshes = 0;
    let triangles = 0;
    const materials = new Set<Material>();
    root.iterate((node: SceneNode) => {
      nodes++;
      const cls = getEngine().resourceManager.getClassByObject(node)?.name ?? node.constructor.name;
      classes[cls] = (classes[cls] ?? 0) + 1;
      if (node.isMesh()) {
        meshes++;
        const primitive = node.primitive;
        if (primitive?.primitiveType === 'triangle-list') {
          triangles += Math.floor(primitive.indexCount / 3);
        }
        if (node.material) {
          materials.add(node.material);
        }
      }
      return false;
    });
    const box = calcHierarchyBoundingBoxWorld(root);
    const animations = root.animationSet.getAnimationNames();
    return {
      node_count: nodes,
      node_classes: classes,
      mesh_count: meshes,
      triangle_count: triangles,
      material_count: materials.size,
      bounds: boundsInfo(box),
      ...(animations.length > 0 ? { animations } : {})
    };
  } finally {
    scene.dispose();
  }
}

export async function getAssetInfo(params: any) {
  const noProject = await requireProject();
  if (noProject) {
    return { info: null, err: noProject };
  }
  const vfs = ProjectService.VFS;
  const path = typeof params?.path === 'string' ? currentAssetPath(params.path.trim()) : '';
  if (!path) {
    return { info: null, err: '`path` must be the VFS path of an asset, e.g. /assets/textures/rock.png' };
  }
  const stat = await vfs.stat(path).catch(() => null);
  if (!stat?.isFile) {
    return {
      info: null,
      err: stat ? `${path} is a directory; use asset_read_directory` : `Asset not found: ${path}`
    };
  }
  const type = assetTypeOf(path);
  const info: Record<string, unknown> = {
    path,
    type,
    bytes: stat.size,
    modified: stat.modified ? new Date(stat.modified).toISOString() : null
  };
  let loadErr: string | null = null;
  try {
    if (type === 'texture') {
      Object.assign(info, await textureInfo(vfs, path));
    } else if (type === 'mesh') {
      Object.assign(info, await meshInfo(path));
    } else if (type === 'material') {
      Object.assign(info, await materialInfo(path));
    } else if (type === 'prefab') {
      Object.assign(info, await prefabInfo(path));
    } else if (type === 'ui' || type === 'theme') {
      Object.assign(info, await getUIInfo(path));
    } else if (type === 'atlas') {
      Object.assign(info, await getAtlasInfo(path));
    } else if (type === 'audio') {
      Object.assign(info, await getAudioAssetInfo(path));
    } else if (type === 'language') {
      Object.assign(info, await getLanguageFileInfo(path));
    } else if (type === 'script' || type === 'data') {
      const text = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
      info.lines = text.split('\n').length;
    } else if (type === 'model') {
      info.note = 'A source model: import it with asset_import_model to get a prefab to place.';
    }
  } catch (err) {
    loadErr = `${err instanceof Error ? err.message : err}`;
  }
  const refs = await readReferences(vfs, path).catch(() => null);
  if (refs) {
    const dependencies: { path: string; type: string; exists: boolean }[] = [];
    for (const ref of [...refs].sort()) {
      if (dependencies.length >= MAX_LISTED_REFERENCES) {
        break;
      }
      dependencies.push({ path: ref, type: assetTypeOf(ref), exists: await vfs.exists(ref) });
    }
    info.dependencies = dependencies;
    if (refs.size > MAX_LISTED_REFERENCES) {
      info.dependencies_total = refs.size;
    }
    const missing = dependencies.filter((dep) => !dep.exists).length;
    if (missing > 0) {
      info.missing_dependencies = missing;
    }
  }
  if (params?.referencers === true) {
    info.referencers = await findReferencers(path);
  }
  return { info, err: loadErr ? `Read the file but could not load it: ${loadErr}` : null };
}
