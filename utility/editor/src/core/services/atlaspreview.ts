import type { VFS } from '@zephyr3d/base';
import { DRef } from '@zephyr3d/base';
import type { Texture2D } from '@zephyr3d/device';
import type { ImageAtlas } from '@zephyr3d/scene';
import { getEngine } from '@zephyr3d/scene';
import { withoutPreloadRecording } from './assetpreload';
import { currentAssetPath } from './assetfiles';
import { ProjectService } from './project';

export type AtlasPreview = { atlas: ImageAtlas; texture: Texture2D };

type Entry = {
  atlas: ImageAtlas | null;
  image: string;
  texture: DRef<Texture2D>;
  error: string;
  /** Files were changed meanwhile, and are loaded again when it is asked for */
  stale: boolean;
  loading: boolean;
};

/** Image atlases as they are saved, to choose regions from. Loaded when they are first asked for. */
export class AtlasPreviews {
  private static readonly _entries: Map<string, Entry> = new Map();
  private static _vfs: VFS | null = null;

  /** null while it is loaded, or if it can not be, see {@link AtlasPreviews.getError} */
  static get(path: string): AtlasPreview | null {
    this.listen();
    path = currentAssetPath(path);
    let entry = this._entries.get(path);
    if (!entry) {
      entry = { atlas: null, image: '', texture: new DRef(), error: '', stale: true, loading: false };
      this._entries.set(path, entry);
    }
    if (entry.stale && !entry.loading) {
      void this.load(path, entry);
    }
    const texture = entry.texture.get();
    return entry.atlas && texture ? { atlas: entry.atlas, texture } : null;
  }
  /** Why an atlas can not be shown, empty if it can */
  static getError(path: string) {
    return this._entries.get(currentAssetPath(path))?.error ?? '';
  }

  private static async load(path: string, entry: Entry) {
    entry.stale = false;
    entry.loading = true;
    try {
      const { resourceManager } = getEngine();
      const atlas = await withoutPreloadRecording(() => resourceManager.fetchImageAtlas(path));
      if (!atlas) {
        throw new Error('It is no image atlas');
      }
      entry.image = currentAssetPath(atlas.image);
      const texture = await withoutPreloadRecording(() =>
        // ImGui draws colors as they are in the file
        resourceManager.fetchTexture<Texture2D>(atlas.image, { linearColorSpace: true })
      );
      if (this._entries.get(path) === entry) {
        entry.atlas = atlas;
        entry.texture.set(texture);
        entry.error = '';
      }
    } catch (err) {
      entry.atlas = null;
      entry.texture.dispose();
      entry.error = err instanceof Error ? err.message : `${err}`;
    } finally {
      entry.loading = false;
    }
  }
  private static listen() {
    if (this._vfs !== ProjectService.VFS) {
      this._vfs?.off('changed', this.handleChanged, this);
      this._vfs = ProjectService.VFS;
      this._vfs.on('changed', this.handleChanged, this);
      this._entries.forEach((entry) => entry.texture.dispose());
      this._entries.clear();
    }
  }
  private static handleChanged(_type: string, path: string) {
    path = this._vfs!.normalizePath(path);
    for (const [key, entry] of this._entries) {
      if (key === path || entry.image === path) {
        entry.stale = true;
      }
    }
  }
}
