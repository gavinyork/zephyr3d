import type { AudioImportSettings } from '@zephyr3d/scene';
import { readAudioImportSettings, writeAudioImportSettings } from '@zephyr3d/scene';
import { currentAssetPath } from './assetfiles';
import { DerivedAssetService } from './derivedassets';
import { ProjectService } from './project';

/** The import settings of an audio file of the project */
export function getAudioSettings(path: string) {
  return readAudioImportSettings(ProjectService.VFS, currentAssetPath(path));
}

/**
 * Changes import settings of an audio file, those not given staying as they are, and has the copy a build
 * ships made in the background. Nothing is written if nothing changes.
 */
export async function changeAudioSettings(path: string, changes: Partial<AudioImportSettings>) {
  path = currentAssetPath(path);
  const vfs = ProjectService.VFS;
  const before = await readAudioImportSettings(vfs, path);
  const settings = { ...before, ...changes };
  if (
    settings.compression !== before.compression ||
    settings.quality !== before.quality ||
    settings.channels !== before.channels
  ) {
    await writeAudioImportSettings(vfs, path, settings);
    DerivedAssetService.request(path);
  }
  return settings;
}
