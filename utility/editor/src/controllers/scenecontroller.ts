import { getEngine, Scene } from '@zephyr3d/scene';
import { eventBus } from '../core/eventbus';
import { SceneModel } from '../models/scenemodel';
import { BaseController } from './basecontroller';
import { SceneView } from '../views/sceneview';
import { Dialog } from '../views/dlg/dlg';
import type { Editor } from '../core/editor';
import { ProjectService } from '../core/services/project';
import { recordAssetRequests, writeScenePreload } from '../core/services/assetpreload';
import { DlgProjectSettings } from '../views/dlg/projectsettingsdlg';
import { DlgMessage } from '../views/dlg/messagedlg';
import { DlgSystemPlugins } from '../views/dlg/systempluginsdlg';
import type { Nullable } from '@zephyr3d/base';
import { DlgEditorSettings } from '../views/dlg/editorsettingsdlg';
import { AssetReferenceService } from '../core/services/assetreferences';
import { EditorSettingsService } from '../core/services/editorsettings';
import { DlgAbout } from '../views/dlg/aboutdlg';
import { currentAssetPath, occupiedPathError } from '../core/services/assetfiles';
import { DlgCreateExampleScene, type ExampleSceneRequest } from '../views/dlg/examplescenedlg';

export class SceneController extends BaseController<SceneModel, SceneView> {
  protected _editor: Editor;
  protected _view: SceneView;
  protected _model: SceneModel;
  protected _scenePath: string;
  protected _sceneChanged: boolean;
  private _activating: boolean;
  constructor(editor: Editor) {
    super();
    this._editor = editor;
    this._model = new SceneModel();
    this._view = new SceneView(this);
    this._sceneChanged = false;
    this._activating = false;
  }
  get editor() {
    return this._editor;
  }
  get sceneChanged() {
    return this._sceneChanged;
  }
  get scenePath() {
    return this._scenePath;
  }
  set scenePath(path: string) {
    this._scenePath = path;
  }
  /** Stays on the open scene when its file, or the directory it is in, is moved */
  private handleAssetsMoved() {
    if (this._scenePath) {
      this._scenePath = currentAssetPath(this._scenePath);
    }
    const project = this._editor.currentProject;
    const lastScene = project?.lastEditScene;
    if (lastScene && currentAssetPath(lastScene) !== lastScene) {
      project.lastEditScene = currentAssetPath(lastScene);
      void this._editor.saveProject();
    }
  }
  /**
   * Writes the current paths of moved assets into the files of the project, see
   * AssetReferenceService.sync(), and loads the open scene again when that changed something
   */
  async syncAssetReferences(options?: { dryRun?: boolean; force?: boolean }) {
    if (this._sceneChanged && this._scenePath && !options?.dryRun) {
      throw new Error('The open scene has unsaved changes; save it first');
    }
    const result = await AssetReferenceService.sync(options);
    if (!options?.dryRun && this._scenePath && result.released.length > 0) {
      await this.openScene(this._scenePath);
    }
    return result;
  }
  get openedSceneName() {
    if (!this._scenePath) {
      return 'Untitled';
    }
    const normalized = this._scenePath.replace(/\\/g, '/');
    const index = normalized.lastIndexOf('/');
    const fileName = index >= 0 ? normalized.slice(index + 1) : normalized;
    return fileName.replace(/\.zscn$/i, '');
  }
  discardSceneChanges() {
    this._sceneChanged = false;
  }
  getModel(): SceneModel {
    return this._model;
  }
  getView(): SceneView {
    return this._view;
  }
  handleEvent(ev: Event, type?: string): boolean {
    return this.view.handleEvent(ev, type);
  }
  protected async onActivate(scenePath: string): Promise<void> {
    this._scenePath = '';
    this._sceneChanged = !scenePath;
    // The view activates after this and binds itself to the scene then
    this._activating = true;
    try {
      if (scenePath) {
        try {
          await this.openScene(scenePath);
        } catch (err) {
          console.error(`Open scene '${scenePath}' failed: ${err}`);
          this.createScene();
        }
      } else {
        this.createScene();
      }
    } finally {
      this._activating = false;
    }
    eventBus.on('update', this.update, this);
    eventBus.on('action', this.sceneAction, this);
    eventBus.on('scene_changed', this.invalidateScene, this);
    eventBus.on('assets_moved', this.handleAssetsMoved, this);
  }
  protected onDeactivate(): void {
    this._scenePath = '';
    this._sceneChanged = false;
    eventBus.off('update', this.update, this);
    eventBus.off('action', this.sceneAction, this);
    eventBus.off('scene_changed', this.invalidateScene, this);
    eventBus.off('assets_moved', this.handleAssetsMoved, this);
  }
  private invalidateScene() {
    this._sceneChanged = true;
    if (this._model.scene) {
      this._editor.plugins.dispatchEvent('sceneDirty', this._model.scene);
    }
  }
  private async sceneAction(
    action: string,
    arg?: { id?: string; force?: boolean; name?: string; path?: string; cb?: (result?: unknown) => void }
  ) {
    switch (action) {
      case 'OPEN_PROJECT': {
        await this.sceneAction('CLOSE_PROJECT', arg);
        let result: { id: Nullable<string>; err: Nullable<string> };
        if (!this._editor.currentProject) {
          result = await this._editor.openProject(arg?.id);
        } else {
          result = {
            id: null,
            err: 'User refused to open project'
          };
        }
        if (arg?.cb) {
          arg.cb(result);
        }
        break;
      }
      case 'OPEN_PROJECT_DIRECTORY': {
        await this.sceneAction('CLOSE_PROJECT', arg);
        let result: { id: Nullable<string>; err: Nullable<string> };
        if (!this._editor.currentProject) {
          result = await this._editor.openProjectDirectory(arg?.path);
        } else {
          result = {
            id: null,
            err: 'User refused to open project directory'
          };
        }
        if (arg?.cb) {
          arg.cb(result);
        }
        break;
      }
      case 'NEW_PROJECT': {
        await this.sceneAction('CLOSE_PROJECT', arg);
        let id: string = null;
        if (!this._editor.currentProject) {
          id = await this._editor.newProject(arg?.name);
        }
        if (arg?.cb) {
          arg?.cb?.(id ? { id, err: null } : { id: null, err: 'User refused to create project' });
        }
        break;
      }
      case 'CLOSE_PROJECT': {
        let err: string = null;
        if (arg?.force || ((await this.ensureSceneSaved()) && (await Dialog.ensureAssetsSaved()))) {
          err = await this._editor.closeProject(this._scenePath);
        }
        if (arg?.cb) {
          arg.cb(err);
        }
        break;
      }
      case 'SYNC_ASSET_REFERENCES': {
        await this.syncAssetReferencesWithDialog();
        break;
      }
      case 'CHECK_ASSET_LINKS': {
        await this.checkAssetLinksWithDialog();
        break;
      }
      case 'PROJECT_SETTINGS': {
        const settings = await this._editor.getProjectSettings();
        const newSettings = await DlgProjectSettings.editProjectSettings(
          'Edit Project Settings',
          ProjectService.VFS,
          this._editor.currentProject,
          settings,
          500
        );
        if (newSettings) {
          await this._editor.saveProjectSettings(newSettings);
        }
        arg?.cb?.();
        break;
      }
      case 'EDITOR_SETTINGS': {
        try {
          const settings = await EditorSettingsService.getGlobalSettings();
          const dlg = new DlgEditorSettings('Editor Settings', settings, 520);
          const newSettings = await dlg.showModal();
          if (newSettings) {
            await EditorSettingsService.saveGlobalSettings(newSettings);
            if (newSettings.llm) {
              if (dlg.shouldClearApiKey) {
                await EditorSettingsService.clearLlmApiKey(newSettings.llm.provider);
              } else if (dlg.pendingApiKey.trim()) {
                await EditorSettingsService.setLlmApiKey(newSettings.llm.provider, dlg.pendingApiKey);
              }
            }
          }
        } catch (err) {
          await DlgMessage.messageBox('Error', `Failed to save editor settings: ${err}`);
        }
        arg?.cb?.();
        break;
      }
      case 'TOGGLE_DEVTOOLS': {
        try {
          await EditorSettingsService.toggleDevTools();
        } catch (err) {
          await DlgMessage.messageBox('Error', `Failed to toggle DevTools: ${err}`);
        }
        arg?.cb?.();
        break;
      }
      case 'HELP_ABOUT': {
        await DlgAbout.about('About Zephyr3D Editor');
        arg?.cb?.();
        break;
      }
      case 'SYSTEM_PLUGINS':
        await DlgSystemPlugins.show(this._editor);
        arg?.cb?.();
        break;
      case 'EXPORT_PROJECT': {
        let err: string = null;
        if (arg?.force || ((await this.ensureSceneSaved()) && (await Dialog.ensureAssetsSaved()))) {
          err = await this._editor.exportProject();
        }
        if (arg?.cb) {
          arg.cb(err);
        }
        break;
      }
      case 'DELETE_PROJECT': {
        let err: string = null;
        if (this._editor.currentProject) {
          const uuid = this._editor.currentProject.uuid;
          if (
            !arg?.force &&
            (await Dialog.messageBoxEx(
              'zephyr3d editor',
              'Are you sure you want to delete current project?',
              ['Yes', 'Cancel']
            )) === 'Yes'
          ) {
            this._sceneChanged = false;
            await this.sceneAction('CLOSE_PROJECT', { force: true });
            await this._editor.deleteProject(uuid);
          } else {
            err = 'User refused to delete current project';
          }
        } else {
          err = 'No project opened';
        }
        if (arg?.cb) {
          arg.cb(err);
        }
        break;
      }
      case 'NEW_DOC': {
        let path: string = null;
        let err: string = null;
        if (arg?.force || (await this.ensureSceneSaved())) {
          path = this.createScene(arg?.path);
        } else {
          err = 'User refused to create scene';
        }
        if (arg?.cb) {
          arg.cb({ path, err });
        }
        break;
      }
      case 'NEW_EXAMPLE_DOC': {
        let path: string = null;
        let err: string = null;
        if (ProjectService.VFS.readOnly) {
          err = 'Cannot create an example scene in read-only mode';
          await DlgMessage.messageBox('Error', err);
        } else if (arg?.force || (await this.ensureSceneSaved())) {
          const request = await DlgCreateExampleScene.createExampleScene(ProjectService.VFS);
          if (request) {
            path = await this.createExampleScene(request);
            if (!path) {
              err = 'Failed to create example scene';
            }
          } else {
            err = 'User cancelled creating example scene';
          }
        } else {
          err = 'User refused to create scene';
        }
        arg?.cb?.({ path, err });
        break;
      }
      case 'SAVE_DOC':
        if (!this._scenePath) {
          await this.sceneAction('SAVE_DOC_AS', arg);
        } else {
          await this.saveScene();
        }
        arg?.cb?.({
          path: this._scenePath,
          err: this._scenePath ? null : 'User refused to save scene'
        });
        break;
      case 'SAVE_DOC_AS': {
        const name =
          arg?.path ||
          (await Dialog.saveFile(
            'Save Scene',
            ProjectService.VFS,
            '/assets',
            'Scene (*.zscn)|*.zscn|All files (*)|*',
            500,
            400
          ));
        if (name) {
          const path = name.endsWith('.zscn') ? name : `${name}.zscn`;
          const occupied = occupiedPathError(path);
          if (occupied) {
            await DlgMessage.messageBox('Error', occupied);
            break;
          }
          this._scenePath = path;
          await this.sceneAction('SAVE_DOC');
        }
        break;
      }
      case 'OPEN_DOC': {
        let err = null;
        if (arg?.force || (await this.ensureSceneSaved())) {
          if (arg?.path) {
            await this.openScene(arg.path);
          } else {
            const name = await Dialog.openFile(
              'Open Scene',
              ProjectService.VFS,
              '/assets',
              'Scene (*.zscn)|*.zscn|All files (*)|*',
              false,
              500,
              400
            );
            if (name.length > 0) {
              await this.openScene(name[0].meta.path);
            } else {
              err = 'User refused to open scene';
            }
          }
        }
        if (arg?.cb) {
          arg.cb(err);
        }
        break;
      }
      default:
        break;
    }
  }
  private update(dt: number) {
    this.model.scene.mainCamera.updateController();
    this._view.update(dt);
  }
  private async syncAssetReferencesWithDialog() {
    try {
      if (!(await this.ensureSceneSaved())) {
        return;
      }
      const result = await this.syncAssetReferences();
      const list = (title: string, lines: string[]) =>
        lines.length > 0
          ? `\n\n${title}\n${lines.slice(0, 10).join('\n')}${lines.length > 10 ? `\n...and ${lines.length - 10} more` : ''}`
          : '';
      await DlgMessage.messageBox(
        'Sync asset references',
        `${result.rewritten.length} file(s) updated, ${result.released.length} old path(s) released.` +
          list(
            'Old paths still used, by scripts naming them or by files that cannot be read:',
            result.kept.map(({ from, used_by }) => `${from} (${used_by.join(', ')})`)
          ) +
          list(
            'Files that cannot be read:',
            result.failed.map(({ path, err }) => `${path}: ${err}`)
          ),
        520
      );
    } catch (err) {
      await DlgMessage.messageBox('Error', `Sync asset references failed: ${err}`);
    }
  }
  private async checkAssetLinksWithDialog() {
    const report = await AssetReferenceService.checkLinks();
    const lines = [
      ...report.broken.map(
        ({ path, referencers, candidates }) =>
          `Missing: ${path}\n  used by ${referencers.join(', ')}` +
          (candidates.length > 0 ? `\n  same name: ${candidates.join(', ')}` : '')
      ),
      ...report.dead_redirects.map(({ from, to }) => `Moved asset is gone: ${from} -> ${to}`),
      ...report.hidden_files.map(
        ({ path, redirects_to }) => `File hidden by the redirect of its path to ${redirects_to}: ${path}`
      ),
      ...report.unreadable.map(({ path, err }) => `Cannot be read: ${path}: ${err}`)
    ];
    lines.forEach((line) => console.warn(line));
    await DlgMessage.messageBox(
      'Check asset links',
      lines.length === 0
        ? 'No broken links.'
        : `${lines.slice(0, 15).join('\n')}${lines.length > 15 ? `\n...and ${lines.length - 15} more, listed in the log` : ''}`,
      640
    );
  }
  async saveScene() {
    if (ProjectService.VFS.readOnly) {
      const msg = 'Cannot save scene in read-only mode';
      console.error(msg);
      await DlgMessage.messageBox('Error', msg);
    } else {
      this._view.beginBusyTask('Saving scene...');
      try {
        this._editor.plugins.dispatchEvent('sceneSaving', this.model.scene, this._scenePath);
        await getEngine().resourceManager.saveScene(this.model.scene, this._scenePath);
        this._editor.currentProject.lastEditScene = this._scenePath;
        await this._editor.saveProject();
        this._sceneChanged = false;
        this._editor.plugins.dispatchEvent('sceneSaved', this.model.scene, this._scenePath);
      } finally {
        this._view.endBusyTask();
      }
    }
  }
  async loadScene(path: string): Promise<Scene> {
    return getEngine().resourceManager.loadScene(path);
  }
  async openScene(path: string) {
    // Saved where the scene is now, not at the old path of a moved one
    path = currentAssetPath(path);
    this._editor.plugins.dispatchEvent('sceneOpening', path);
    // What loading the saved scene fetches, so builds and previews can load it first
    const { result: scene, requests } = await recordAssetRequests(() => this.loadScene(path));
    void writeScenePreload(ProjectService.VFS, path, 'static', requests);
    this._editor.currentProject.lastEditScene = path;
    await this._editor.saveProject();
    this._scenePath = path;
    this._sceneChanged = false;
    this.reset(scene);
    this._editor.plugins.dispatchEvent('sceneOpened', this.model.scene, path);
  }
  createScene(path?: string) {
    // Before the open scene is given up
    const occupied = path ? occupiedPathError(path) : null;
    if (occupied) {
      throw new Error(occupied);
    }
    this._scenePath = path ?? '';
    this._sceneChanged = true;
    this.reset(null);
    this._editor.plugins.dispatchEvent('sceneCreated', this.model.scene, this._scenePath);
    return this._scenePath;
  }
  /**
   * Builds an example scene, shows it and saves it to the requested path.
   * @returns The scene path, or null if building failed
   */
  async createExampleScene(request: ExampleSceneRequest): Promise<string | null> {
    const scene = new Scene();
    // The same defaults as a new empty scene; a type may override them
    scene.env.sky.fogType = 'height_fog';
    this._view.beginBusyTask(`Creating ${request.type.label}...`);
    try {
      await request.type.build(
        {
          scene,
          vfs: ProjectService.VFS,
          assetDir: request.assetDir,
          progress: (text) => this._view.updateBusyTask(text)
        },
        request.params
      );
    } catch (err) {
      scene.dispose();
      console.error(err);
      await DlgMessage.messageBox('Error', `Failed to create ${request.type.label}: ${err}`);
      return null;
    } finally {
      this._view.endBusyTask();
    }
    this._scenePath = request.scenePath;
    this._sceneChanged = true;
    this.reset(scene);
    this._editor.plugins.dispatchEvent('sceneCreated', this.model.scene, this._scenePath);
    await this.saveScene();
    return this._scenePath;
  }
  async ensureSceneSaved(): Promise<boolean> {
    if (this._sceneChanged) {
      const value = await Dialog.messageBoxEx('zephyr3d editor', 'Save current scene?', [
        'Yes',
        'No',
        'Cancel'
      ]);
      if (value === 'Cancel') {
        return false;
      }
      if (value === 'Yes') {
        await this.sceneAction('SAVE_DOC');
        if (this._sceneChanged) {
          return false;
        }
      }
    }
    return true;
  }
  /**
   * Replaces the open scene. The view rebinds to the new one (hierarchy, inspector, gizmos, undo
   * history) every time: left on the disposed scene it would show an empty hierarchy and edit
   * dead objects. Only while the module activates does it bind itself, once it activates after us.
   */
  reset(scene?: Scene) {
    this.model.reset(scene);
    if (!this._activating) {
      this._view.reset();
    }
  }
}
