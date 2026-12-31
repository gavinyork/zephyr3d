import type { AssetFile } from './assetfiles';
import { currentAssetPath, occupiedPathError, writeAsset } from './assetfiles';
import { AssetSessionList } from './assetsessionlist';
import type { SoundBankContent } from './soundbanksession';
import { SoundBankEditSession, writeSoundBank } from './soundbanksession';
import { ProjectService } from './project';
import { SOUND_BANK_EXTENSION } from '@zephyr3d/scene';

class SoundBankSessionList extends AssetSessionList<SoundBankEditSession> {
  /**
   * Writes a new file
   * @throws If the path is the old path of a moved asset
   */
  async create(path: string, data: Partial<SoundBankContent> = {}) {
    await writeAsset(path, writeSoundBank({ source: '', cues: [], ...data }));
  }

  protected override load(file: AssetFile) {
    return SoundBankEditSession.load(file);
  }
}

/** The sound banks of the project that are being edited, by the editor window or by tools */
export const SoundBankSessions = new SoundBankSessionList();

/**
 * Makes a sound bank of an audio file beside it, with no cues yet
 * @returns Its path
 */
export async function createSoundBankFrom(audioPath: string): Promise<string> {
  const vfs = ProjectService.VFS;
  const source = currentAssetPath(audioPath);
  const stem = vfs.join(vfs.dirname(source), vfs.basename(source).replace(/\.\w+$/, ''));
  for (let i = 1; ; i++) {
    const path = `${stem}${i > 1 ? `_${i}` : ''}${SOUND_BANK_EXTENSION}`;
    if (!occupiedPathError(path, vfs) && !(await vfs.exists(path))) {
      await SoundBankSessions.create(path, { source });
      return path;
    }
  }
}
