import { getEngine, UIDocument } from '@zephyr3d/scene';
import type { AssetFile } from './assetfiles';
import { writeAsset } from './assetfiles';
import { AssetSessionList } from './assetsessionlist';
import { UIEditSession, formatUIFile } from './uieditsession';

const isScript = (path: string) => /\.[jt]s$/i.test(path);

class UISessionList extends AssetSessionList<UIEditSession> {
  /**
   * Writes a new file with a document, an empty one unless it is given
   * @throws If the path is the old path of a moved asset
   */
  async create(path: string, document = new UIDocument()) {
    try {
      await writeAsset(path, formatUIFile(await getEngine().resourceManager.serializeObject(document)));
    } finally {
      document.dispose();
    }
  }

  protected override load(file: AssetFile) {
    return UIEditSession.load(file);
  }
  protected override noteChange(path: string) {
    if (isScript(path)) {
      // The editor does this too, but a while later
      getEngine().scriptingSystem.registry.invalidate(path);
    }
  }
  protected override async filesChanged(paths: readonly string[]) {
    if (paths.some(isScript)) {
      // All of them with the old classes first
      await Promise.all(this.all.map((session) => session.commit('Edit').catch(() => false)));
      for (const session of this.all) {
        await session.scriptsChanged().catch((err) => this.report(session, err));
      }
    }
    for (const { document } of this.all) {
      paths.forEach((path) => document.reloadAsset(path));
    }
  }
}

/** The user interfaces and themes of the project that are being edited, by the editor window or by tools */
export const UISessions = new UISessionList();
