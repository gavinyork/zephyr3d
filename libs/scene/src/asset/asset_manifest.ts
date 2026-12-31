import type { VFS } from '@zephyr3d/base';
import type { AssetSourceKind, AssetSourceResolver } from './assetmanager';

/**
 * Maps source paths to the files a build actually ships for them, so scenes keep
 * referencing `/assets/rock.png` or `/assets/rock.zmsh` while the player loads the
 * compressed copy derived from it, and lists the baked mesh fields the build
 * ships. Written by the editor's build next to index.html.
 * @public
 */
export interface AssetManifest {
  version: 1;
  /** Texture source path to shipped path, both absolute VFS paths */
  textures: Record<string, string>;
  /** Primitive (.zmsh) source path to shipped path */
  primitives?: Record<string, string>;
  /** Audio file source path to shipped path */
  audio?: Record<string, string>;
  /**
   * Paths of the baked mesh fields (`.zsdf` under {@link MESH_SDF_DIR}) the build
   * ships. A mesh whose field is not listed has none, so the player does not ask
   * the server for it. Absent in builds made before the list existed, where each
   * field is looked up on the server.
   */
  meshSDFs?: string[];
  /** Old paths of files moved in the editor to where they are now, for references still naming the old ones */
  redirects?: Record<string, string>;
}

/** File name of the manifest at the root of a build. @public */
export const ASSET_MANIFEST_FILE = 'asset-manifest.json';

/** Endings of the files that belong to the asset they are named after: its import settings, a scene's preload list. @public */
export const ASSET_SIDECAR_SUFFIXES: readonly string[] = ['.zmeta', '.zpreload'];

const MIME_BY_EXTENSION: Record<string, string> = { '.ktx2': 'image/ktx2' };

/**
 * Creates an asset source resolver that serves the files listed in a manifest.
 * Paths missing from it load as usual.
 *
 * @param vfs - File system the shipped files are read from
 * @param manifest - The build's manifest
 *
 * @public
 */
export function createManifestSourceResolver(vfs: VFS, manifest: AssetManifest): AssetSourceResolver {
  const tables: Record<AssetSourceKind, Record<string, string>> = {
    texture: manifest?.textures ?? {},
    primitive: manifest?.primitives ?? {},
    audio: manifest?.audio ?? {}
  };
  const locate = async (url: string, kind: AssetSourceKind) => tables[kind]?.[vfs.normalizePath(url)] ?? null;
  const resolve = async (url: string, kind: AssetSourceKind) => {
    const target = await locate(url, kind);
    if (!target) {
      return null;
    }
    const dot = target.lastIndexOf('.');
    const mimeType = MIME_BY_EXTENSION[target.slice(dot).toLowerCase()] ?? vfs.guessMIMEType(target);
    return { data: (await vfs.readFile(target, { encoding: 'binary' })) as ArrayBuffer, mimeType };
  };
  return Object.assign(resolve, { locate });
}

/**
 * Reads a build's manifest; null when there is none, which is the normal case
 * for projects run from source.
 * @public
 */
export async function readAssetManifest(vfs: VFS, path = `/${ASSET_MANIFEST_FILE}`) {
  try {
    if (!(await vfs.exists(path))) {
      return null;
    }
    const text = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
    // Hosts that answer missing files with an HTML page (SPA fallback) are the
    // normal case for projects without a build manifest, not an error
    if (!text.trimStart().startsWith('{')) {
      return null;
    }
    const manifest = JSON.parse(text) as AssetManifest;
    return manifest?.version === 1 && manifest.textures ? manifest : null;
  } catch (err) {
    console.warn(`Ignoring unreadable asset manifest ${path}: ${err}`);
    return null;
  }
}
