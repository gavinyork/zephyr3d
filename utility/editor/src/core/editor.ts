import type * as Monaco from 'monaco-editor';
import { DERIVED_CACHE_ROOT } from './services/derivedassets';
import { ImGui, imGuiCalcTextSize, imGuiEndFrame, imGuiInjectEvent, imGuiNewFrame } from '@zephyr3d/imgui';
import { eventBus } from './eventbus';
import { DialogRenderer } from '../components/modal';
import { ModuleManager } from './module';
import { SceneController } from '../controllers/scenecontroller';
import { FontGlyph } from './fontglyph';
import { getDevice, getEngine } from '@zephyr3d/scene';
import type { Texture2D } from '@zephyr3d/device';
import {
  analyzeGPUObjectGrowth,
  formatGrowthAnalysis,
  getGPUObjectStatistics
} from '../helpers/leakdetector';
import type {
  FileMetadata,
  HttpDirectoryReader,
  HttpDirectoryReaderContext,
  Nullable,
  VFS
} from '@zephyr3d/base';
import { DRef, HttpFS, MemoryFS, PathUtils } from '@zephyr3d/base';
import type { ProjectBuildOptions, ProjectInfo, ProjectSettings } from './services/project';
import { ProjectService } from './services/project';
import { ElectronFS } from './services/electronfs';
import { Dialog } from '../views/dlg/dlg';
import { closeAllSessions } from './services/editedassets';
import { getLanguageInfos } from './services/languagesessions';
import { ZipDownloader } from '../helpers/downloader';
import { CodeEditor } from '../components/codeeditor';
import { buildForEndUser, getUsedPackages } from './build/build';
import type { BuildAssetReport } from './build/build';
import { initLogView } from '../components/logview';
import { loadTypes } from './build/loadtypes';
import { ensureDependencies, installDeps } from './build/dep';
import { FilePicker } from '../components/filepicker';
import { fileListFileName, generateIndexTS, libDir } from './build/templates';
import { DlgMessageBoxEx } from '../views/dlg/messageexdlg';
import { DlgMessage } from '../views/dlg/messagedlg';
import { DlgProgress } from '../views/dlg/progressdlg';
import { DlgBuildOptions } from '../views/dlg/buildoptionsdlg';
import type { PipelineRecordingChoice } from '../views/dlg/recordpipelinesdlg';
import { DlgRecordPipelines } from '../views/dlg/recordpipelinesdlg';
import { summarizeScriptReport } from './services/jsminify';
import type { ScriptMinifyReport } from './services/jsminify';
import { EditorPluginManager, type EditorPlugin, type EditorPluginDefinition } from './plugin';
import { createBuiltinPlugins } from '../builtin-plugins';
import { ScriptRegistry } from '@zephyr3d/scene';
import {
  SystemPluginService,
  type SystemPluginDirectoryRecord,
  type InstalledSystemPlugin,
  type SystemPluginFileInput,
  type SystemPluginFileRecord,
  type SystemPluginRecord
} from './services/systemplugin';
import { getDesktopAPI, isDesktopApp } from './services/desktop';
import type { DesktopPluginSecretStatus } from './services/desktop';
import type { SceneView } from '../views/sceneview';
import { clearScriptPropertyAccessorCache } from '../helpers/scriptprops';
import { applyProjectTemplate, findProjectTemplate, projectTemplates } from '../helpers/projecttemplates';
import { AssetFile, writeAsset } from './services/assetfiles';
import type {
  EditorProjectAssetChange,
  EditorPluginSettingsSchema,
  EditorPluginStringSetting
} from './pluginapi';

type TreeData = { files: { name: string; size: number }[]; subDirs: { [name: string]: TreeData } };

class RemoteProjectDirectoryReader implements HttpDirectoryReader {
  readonly name = 'file-list-reader';
  private _treeData: TreeData;
  private _dt: Date;
  constructor(fileList: TreeData) {
    this._treeData = fileList;
    this._dt = new Date();
  }
  async readOnce(dirPath: string, ctx: HttpDirectoryReaderContext): Promise<FileMetadata[]> {
    const entries = dirPath.split('/').filter((val) => !!val);
    let data = this._treeData;
    while (entries.length > 0) {
      const name = entries.shift();
      let subdir = data.subDirs[name];
      if (!subdir) {
        data = null;
        break;
      }
      data = subdir;
    }
    const result: FileMetadata[] = [];
    if (data) {
      if (data.subDirs) {
        for (const k of Object.keys(data.subDirs)) {
          const fullPath = ctx.normalizePath(ctx.joinPath(dirPath, k + '/'));
          result.push({
            name: k,
            path: fullPath,
            size: 0,
            type: 'directory',
            created: this._dt,
            modified: this._dt
          });
        }
      }
      if (data.files) {
        for (const f of data.files) {
          const fullPath = ctx.normalizePath(ctx.joinPath(dirPath, f.name));
          result.push({
            name: f.name,
            path: fullPath,
            size: f.size,
            type: 'file',
            created: this._dt,
            modified: this._dt
          });
        }
      }
    }
    return result;
  }
}

export class Editor {
  private static _current: Editor = null;
  private static readonly _bundledMonacoTypePackages = new Set([
    '@zephyr3d/base',
    '@zephyr3d/device',
    '@zephyr3d/scene',
    '@zephyr3d/physics',
    '@zephyr3d/physics-rapier',
    '@zephyr3d/navigation',
    '@zephyr3d/imgui',
    '@zephyr3d/backend-webgl',
    '@zephyr3d/backend-webgpu',
    '@zephyr3d/editor/editor-plugin'
  ]);
  private readonly _moduleManager: ModuleManager;
  private readonly _assetImages: {
    brushes: { [key: string]: DRef<Texture2D> };
    app: { [key: string]: DRef<Texture2D> };
  };
  private _leakTestA: ReturnType<typeof getGPUObjectStatistics>;
  private _currentProject: ProjectInfo;
  private _isRemoteProject: boolean;
  private _codeEditor: CodeEditor;
  /** The file in the code editor, unless it is one of a system plugin */
  private _codeFile: AssetFile | null;
  private _extraLibs: Record<string, Monaco.IDisposable>;
  private readonly _plugins: EditorPluginManager;
  private readonly _systemPluginRegistrations: Map<string, SystemPluginRecord>;
  private _systemPluginsLoaded: boolean;
  private _builtinPlugins: EditorPlugin[] | null;
  private _projectVFS: VFS;
  private readonly _pendingScriptAssetChanges: Map<string, EditorProjectAssetChange>;
  private _scriptAssetChangeTimer: ReturnType<typeof setTimeout>;
  constructor() {
    Editor._current = this;
    this._moduleManager = new ModuleManager();
    this._assetImages = { brushes: {}, app: {} };
    this._leakTestA = null;
    this._currentProject = null;
    this._isRemoteProject = false;
    this._codeEditor = null;
    this._codeFile = null;
    this._extraLibs = {};
    this._plugins = new EditorPluginManager(this);
    this._systemPluginRegistrations = new Map();
    this._systemPluginsLoaded = false;
    this._builtinPlugins = null;
    this._projectVFS = null;
    this._pendingScriptAssetChanges = new Map();
    this._scriptAssetChangeTimer = null;
  }
  static get current() {
    return this._current;
  }
  get moduleManager() {
    return this._moduleManager;
  }
  get plugins() {
    return this._plugins;
  }
  private notifyProjectOpened(project: ProjectInfo) {
    this.bindProjectVFS(ProjectService.VFS);
    this._plugins.dispatchEvent('projectOpened', project);
  }
  private bindProjectVFS(vfs: VFS) {
    if (vfs === this._projectVFS) {
      return;
    }
    this._projectVFS?.off('changed', this.handleProjectAssetChanged, this);
    if (this._scriptAssetChangeTimer) {
      clearTimeout(this._scriptAssetChangeTimer);
      this._scriptAssetChangeTimer = null;
    }
    this._pendingScriptAssetChanges.clear();
    this._projectVFS = vfs;
    clearScriptPropertyAccessorCache();
    this._projectVFS?.on('changed', this.handleProjectAssetChanged, this);
  }
  private handleProjectAssetChanged(
    type: 'created' | 'deleted' | 'moved' | 'modified',
    path: string,
    itemType: 'file' | 'directory',
    oldPath?: string
  ) {
    const normalizedPath = this._projectVFS.normalizePath(path);
    const normalizedOldPath = oldPath ? this._projectVFS.normalizePath(oldPath) : undefined;
    const change: EditorProjectAssetChange = {
      type,
      path: normalizedPath,
      itemType,
      oldPath: normalizedOldPath
    };
    this._plugins.dispatchEvent('projectAssetChanged', change);
    this.queueScriptAssetChange(change);
  }
  private queueScriptAssetChange(change: EditorProjectAssetChange) {
    const isSameOrChild = (path: string, parent: string) =>
      path === parent || path.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
    const changePaths = (value: EditorProjectAssetChange) =>
      value.oldPath ? [value.path, value.oldPath] : [value.path];
    for (const [key, pending] of [...this._pendingScriptAssetChanges]) {
      if (pending.itemType === 'directory') {
        const pendingPaths = changePaths(pending);
        if (changePaths(change).every((path) => pendingPaths.some((parent) => isSameOrChild(path, parent)))) {
          return;
        }
      }
      if (change.itemType === 'directory') {
        const nextPaths = changePaths(change);
        if (changePaths(pending).every((path) => nextPaths.some((parent) => isSameOrChild(path, parent)))) {
          this._pendingScriptAssetChanges.delete(key);
        }
      }
    }
    const key =
      change.type === 'moved'
        ? `moved\0${change.oldPath ?? ''}\0${change.path}`
        : `${change.itemType}\0${change.path}`;
    this._pendingScriptAssetChanges.set(key, change);
    if (!this._scriptAssetChangeTimer) {
      this._scriptAssetChangeTimer = setTimeout(() => this.flushScriptAssetChanges(), 25);
    }
  }
  private flushScriptAssetChanges() {
    this._scriptAssetChangeTimer = null;
    const changes = [...this._pendingScriptAssetChanges.values()];
    this._pendingScriptAssetChanges.clear();
    const scriptPaths = new Set<string>();
    let invalidateAllScripts = false;
    for (const change of changes) {
      if (change.itemType === 'directory' || (change.type === 'moved' && !change.oldPath)) {
        invalidateAllScripts = true;
        break;
      }
      for (const path of change.oldPath ? [change.path, change.oldPath] : [change.path]) {
        if (/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path)) {
          scriptPaths.add(path);
        }
      }
    }
    if (invalidateAllScripts) {
      getEngine().scriptingSystem.registry.invalidate();
      clearScriptPropertyAccessorCache();
    } else {
      for (const path of scriptPaths) {
        getEngine().scriptingSystem.registry.invalidate(path);
        clearScriptPropertyAccessorCache(path);
      }
    }
  }
  registerPlugin(plugin: EditorPlugin) {
    this._plugins.registerPlugin(plugin);
  }
  get sceneChanged() {
    return !!(this._moduleManager.currentModule?.controller as SceneController)?.sceneChanged;
  }
  async loadScriptDependencies(path: string) {
    const monaco = await this.waitForMonaco();
    if (!monaco) {
      return;
    }
    const dependencies: Record<string, string> = {};
    await this.getScriptRegistryForPath(path).getDependencies(path, null, dependencies);
    for (const k of Object.keys(dependencies)) {
      // Must delete old lib reference first!!!
      const oldDisposable = this._extraLibs[k];
      if (oldDisposable) {
        oldDisposable.dispose();
        delete this._extraLibs[k];
      }
      // And then add lib
      const vfs = this.getVFSForPath(k);
      const f = `file:///${vfs.relative(k, '/')}`;
      const disposable = monaco.languages.typescript.typescriptDefaults.addExtraLib(dependencies[k], f);
      if (disposable) {
        this._extraLibs[k] = disposable;
      }
    }
  }
  deleteScriptDependence(path: string) {
    const disposable = this._extraLibs[path];
    if (disposable) {
      disposable.dispose();
    }
    delete this._extraLibs[path];
  }
  deleteAllDependences() {
    for (const k of Object.keys(this._extraLibs)) {
      this.deleteScriptDependence(k);
    }
  }

  handleEvent(ev: Event, type?: string): boolean {
    if (
      ev.type === 'keyup' &&
      (ev as KeyboardEvent).key === 'F12' &&
      (ev as KeyboardEvent).ctrlKey &&
      !(ev as KeyboardEvent).shiftKey &&
      !(ev as KeyboardEvent).altKey
    ) {
      const statistics = getGPUObjectStatistics();
      if (!this._leakTestA) {
        this._leakTestA = statistics;
      } else {
        const analysis = analyzeGPUObjectGrowth(this._leakTestA, statistics, {
          minGrowth: 1,
          stackDepth: 32,
          includeNewStacks: true
        });
        console.debug(formatGrowthAnalysis(analysis));
        this._leakTestA = null;
      }
      return true;
    }
    if (imGuiInjectEvent(ev, type)) {
      return true;
    }
    if (ev.type === 'dragenter' || ev.type === 'dragover' || ev.type === 'drop' || ev.type === 'dragleave') {
      ev.preventDefault();
      if (ev.type === 'dragenter') {
        eventBus.dispatchEvent('external_dragenter', ev as DragEvent);
      } else if (ev.type === 'dragover') {
        eventBus.dispatchEvent('external_dragover', ev as DragEvent);
      } else if (ev.type === 'dragleave') {
        eventBus.dispatchEvent('external_dragleave', ev as DragEvent);
      } else {
        eventBus.dispatchEvent('external_drop', ev as DragEvent);
      }
    }
    if (this._moduleManager.currentModule?.controller?.handleEvent(ev)) {
      return true;
    }
    return false;
  }
  resize(w: number, h: number) {
    eventBus.dispatchEvent('resize', w, h);
  }
  update(dt: number) {
    eventBus.dispatchEvent('update', dt);
  }
  private updateBusyCursor() {
    const sceneController = this._moduleManager.currentModule?.controller as SceneController;
    const sceneView = sceneController?.view as SceneView;
    const canvas = getDevice()?.canvas;
    if (!canvas) {
      return;
    }
    canvas.style.cursor = sceneView?.busy ? 'wait' : '';
  }
  getBrushes() {
    return this._assetImages.brushes;
  }
  getAppImage(name: string) {
    return this._assetImages.app[name]?.get() ?? null;
  }
  get currentProject() {
    return this._currentProject;
  }
  private formatProjectLabel(project: ProjectInfo) {
    return project.path ? `${project.name} (${project.path})` : project.name;
  }

  private async runProjectOpenTask<T>(
    title: string,
    action: (updateProgress: (current: number, total: number, message: string) => void) => Promise<T>
  ) {
    const progress = new DlgProgress(`${title}##ProjectOpenProgress`, 420);
    progress.showModal();
    progress.setProgress(0, 5);
    progress.setMessage('Preparing project...');
    try {
      const result = await action((current, total, message) => {
        progress.setProgress(current, total);
        progress.setMessage(message);
      });
      progress.setProgress(5, 5);
      progress.setMessage('Project ready');
      return result;
    } finally {
      progress.close();
    }
  }

  private async ensureProjectDependenciesInstalled(
    projectId: string,
    settings: ProjectSettings,
    onProgress?: (message: string) => void
  ) {
    const dependencyEntries = Object.entries(settings.dependencies ?? {});
    if (dependencyEntries.length === 0) {
      return;
    }
    let index = 0;
    for (const [depName, depVersion] of dependencyEntries) {
      index++;
      const packageName = `${depName}@${depVersion}`;
      const installed = await ProjectService.VFS.exists(`/${libDir}/deps/${packageName}`);
      if (installed) {
        continue;
      }
      onProgress?.(`Installing dependency ${packageName} (${index}/${dependencyEntries.length})...`);
      await installDeps(
        projectId,
        ProjectService.VFS,
        '/',
        packageName,
        (message) => {
          onProgress?.(`${message} (${index}/${dependencyEntries.length})`);
        },
        false
      );
    }
  }
  async saveProject() {
    if (this._currentProject && !this._isRemoteProject) {
      await ProjectService.saveProject(this._currentProject);
    }
  }
  async getProjectSettings() {
    return this._currentProject ? await ProjectService.getCurrentProjectSettings() : null;
  }
  async saveProjectSettings(settings: ProjectSettings) {
    if (this._currentProject) {
      await ProjectService.saveCurrentProjectSettings(settings);
      ProjectService.applyRuntimeSettings(settings);
    }
  }
  isProjectReadOnly() {
    return !this._currentProject || !!ProjectService.VFS.readOnly;
  }
  async projectFileExists(path: string) {
    return this._currentProject ? await ProjectService.VFS.exists(path) : false;
  }
  async ensureProjectDirectory(path: string) {
    if (!this._currentProject) {
      throw new Error('No project is currently open');
    }
    if (ProjectService.VFS.readOnly) {
      throw new Error('Current project is read-only');
    }
    await ProjectService.VFS.makeDirectory(path, true);
  }
  async readProjectTextFile(path: string) {
    if (!this._currentProject) {
      return null;
    }
    return (await ProjectService.VFS.readFile(path, { encoding: 'utf8' })) as string;
  }
  async writeProjectTextFile(path: string, content: string) {
    if (!this._currentProject) {
      throw new Error('No project is currently open');
    }
    if (ProjectService.VFS.readOnly) {
      throw new Error('Current project is read-only');
    }
    await writeAsset(path, content);
  }
  async deleteProjectFile(path: string) {
    if (!this._currentProject) {
      throw new Error('No project is currently open');
    }
    if (ProjectService.VFS.readOnly) {
      throw new Error('Current project is read-only');
    }
    if (await ProjectService.VFS.exists(path)) {
      // eslint-disable-next-line no-restricted-syntax -- a plugin asked for it
      await ProjectService.VFS.deleteFile(path);
    }
  }
  async openProjectCodeFile(path: string, language?: string) {
    if (!this._currentProject) {
      throw new Error('No project is currently open');
    }
    const nextLanguage =
      language ??
      (path.endsWith('.ts')
        ? 'typescript'
        : path.endsWith('.js')
          ? 'javascript'
          : path.endsWith('.json')
            ? 'json'
            : path.endsWith('.html')
              ? 'html'
              : 'plaintext');
    await this.openCodeFile(path, nextLanguage);
  }
  async init(fontSize: number) {
    //await Database.init();
    await FontGlyph.loadFontGlyphs('zef-16px', fontSize);
    await this.loadAssets();
    initLogView({ maxLines: 8000 });
    eventBus.on('action', this.onAction, this);
    eventBus.on('scripts_rewritten', this.handleScriptsRewritten, this);
  }
  async loadAssets() {
    const vfs = new HttpFS(window.location.href.slice(0, window.location.href.lastIndexOf('/')));
    const brushConfig = await getEngine().resourceManager.fetchJsonData('conf/brushes.json', {
      overrideVFS: vfs
    });
    for (const name in brushConfig) {
      const tex = await getEngine().resourceManager.fetchTexture<Texture2D>(brushConfig[name], {
        overrideVFS: vfs
      });
      this._assetImages.brushes[name] = new DRef(tex);
    }
    const appConfig = await getEngine().resourceManager.fetchJsonData('conf/app.json', {
      overrideVFS: vfs
    });
    for (const name in appConfig) {
      const tex = await getEngine().resourceManager.fetchTexture<Texture2D>(appConfig[name], {
        overrideVFS: vfs,
        samplerOptions: { mipFilter: 'none' }
      });
      this._assetImages.app[name] = new DRef(tex);
    }
  }
  async loadDepTypes() {
    const monaco = await this.waitForMonaco();
    if (!monaco) {
      return;
    }
    if (await ProjectService.VFS.exists(`/${libDir}/deps.lock.json`)) {
      const content = (await ProjectService.VFS.readFile(`/${libDir}/deps.lock.json`, {
        encoding: 'utf8'
      })) as string;
      const deps = JSON.parse(content) as {
        dependencies: Record<string, { version: string; entry: string }>;
      };
      if (this._currentProject) {
        for (const k of Object.keys(deps.dependencies)) {
          if (Editor._bundledMonacoTypePackages.has(k)) {
            this.removeExternalPackageTypes(k);
            continue;
          }
          const pkg = `${k}@${deps.dependencies[k].version}`;
          console.info(`Loading DTS for package ${pkg}`);
          try {
            const libs = await loadTypes(this._currentProject.uuid, pkg, monaco);
            if (libs.project === this._currentProject?.uuid) {
              for (const k of Object.keys(libs.libs)) {
                this._extraLibs[k] = libs.libs[k];
              }
            } else {
              for (const k of Object.keys(libs.libs)) {
                libs.libs[k]?.dispose();
              }
            }
          } catch (err) {
            console.error(`Failed to load DTS for package ${pkg}: ${err}`);
          }
        }
      }
    }
  }
  private async loadDependencyTypesFromLock(
    ownerId: string,
    vfs: typeof ProjectService.VFS,
    projectRoot: string,
    monaco: typeof Monaco
  ) {
    const lockPath = vfs.join(projectRoot, `/${libDir}/deps.lock.json`);
    if (!(await vfs.exists(lockPath))) {
      return;
    }
    const content = (await vfs.readFile(lockPath, {
      encoding: 'utf8'
    })) as string;
    const deps = JSON.parse(content) as {
      dependencies: Record<string, { version: string; entry: string }>;
    };
    for (const depName of Object.keys(deps.dependencies ?? {})) {
      if (Editor._bundledMonacoTypePackages.has(depName)) {
        this.removeExternalPackageTypes(depName);
        continue;
      }
      const pkg = `${depName}@${deps.dependencies[depName].version}`;
      console.info(`Loading DTS for package ${pkg}`);
      try {
        const libs = await loadTypes(ownerId, pkg, monaco);
        for (const libPath of Object.keys(libs.libs)) {
          const oldDisposable = this._extraLibs[libPath];
          if (oldDisposable) {
            oldDisposable.dispose();
          }
          const disposable = libs.libs[libPath] as Monaco.IDisposable & { ownerId?: string };
          disposable.ownerId = ownerId;
          this._extraLibs[libPath] = disposable;
        }
      } catch (err) {
        console.error(`Failed to load DTS for package ${pkg}: ${err}`);
      }
    }
  }
  private async loadSystemPluginDepTypes(path: string) {
    const monaco = await this.waitForMonaco();
    if (!monaco) {
      return;
    }
    const plugin = await SystemPluginService.findPluginByPath(path);
    if (!plugin) {
      return;
    }
    await this.refreshSystemPluginDependencyTypes(plugin.id, plugin.packageDir, monaco);
  }
  registerModules() {
    const sceneController = new SceneController(this);
    this._moduleManager.register('Scene', sceneController);

    eventBus.on('switch_module', (name, ...args: any[]) => {
      this._moduleManager.activate(name, ...args);
    });
  }
  async editCode(fileName: string, language: string) {
    const monaco = await this.waitForMonaco();
    if (!monaco) {
      await DlgMessage.messageBox('Error', 'Code editor is not ready yet. Please try again in a moment.');
      return;
    }
    if (this._codeEditor) {
      if (!this._codeEditor.close()) {
        return;
      }
      this._codeEditor = null;
    }
    const content = (await this.getVFSForPath(fileName).readFile(fileName, { encoding: 'utf8' })) as string;
    this._codeEditor = new CodeEditor(fileName);
    this._codeFile?.dispose();
    this._codeFile = this.isSystemPluginPath(fileName) ? null : AssetFile.open(fileName);
    this._codeEditor.show(content, language);
  }

  async openCodeFile(fileName: string, language: string) {
    if (language === 'typescript' || language === 'javascript') {
      await this.loadScriptDependencies(fileName);
      if (this.isSystemPluginPath(fileName)) {
        await this.loadSystemPluginDepTypes(fileName);
      }
    }
    await this.editCode(fileName, language);
  }
  render() {
    imGuiNewFrame();
    // A throw while rendering must still end the frame, or every frame after
    // it fails in imGuiNewFrame and the error that started it scrolls away
    try {
      const module = this._moduleManager.currentModule;
      if (module?.view) {
        module.view.render();
      } else {
        this.renderWelcomePage();
      }
      DialogRenderer.render();
    } finally {
      imGuiEndFrame();
    }
    this.updateBusyCursor();
  }
  renderWelcomePage() {
    const io = ImGui.GetIO();
    const displaySize = io.DisplaySize;
    ImGui.SetNextWindowPos(new ImGui.ImVec2(0, 0));
    ImGui.SetNextWindowSize(displaySize);
    const frameHeight = ImGui.GetFrameHeight();
    const itemSpacing = 10;
    const flags =
      ImGui.WindowFlags.NoDecoration |
      ImGui.WindowFlags.NoMove |
      ImGui.WindowFlags.NoResize |
      ImGui.WindowFlags.NoSavedSettings |
      ImGui.WindowFlags.NoBringToFrontOnFocus;
    if (ImGui.Begin('WelcomePage', null, flags)) {
      ImGui.TextColored(new ImGui.ImVec4(0.3, 1, 0.3, 1), 'Welcome to zephyr3d editor');
      ImGui.Separator();
      const panelHeight = 10 * frameHeight + 9 * itemSpacing;
      const iconTex = this._assetImages.app.logo_i.get();
      const imageSize = new ImGui.ImVec2(320, Math.floor((320 / iconTex.width) * iconTex.height));
      let cursorPosY = Math.max(imageSize.y + 10, (displaySize.y - panelHeight) >> 1);
      ImGui.SetCursorPosX(Math.max(0, (displaySize.x - imageSize.x) >> 1));
      ImGui.SetCursorPosY((cursorPosY - imageSize.y) >> 1);
      ImGui.Image(iconTex, imageSize);

      ImGui.PushStyleColor(ImGui.Col.Text, new ImGui.ImVec4(0.3, 0.5, 1, 1));
      ImGui.PushStyleColor(ImGui.Col.HeaderHovered, new ImGui.Vec4(0, 0, 0, 0));
      ImGui.PushStyleColor(ImGui.Col.HeaderActive, new ImGui.Vec4(0, 0, 0, 0));
      ImGui.PushStyleColor(ImGui.Col.Header, new ImGui.Vec4(0, 0, 0, 0));
      const links = ['Create Project...', 'Open Project...', 'Open Remote Project...', 'Import Project...'];
      ImGui.PushID('WelcomeLink');
      for (let i = 0; i < links.length; i++) {
        ImGui.PushID(i);
        const label = links[i];
        const textSize = imGuiCalcTextSize(label);
        ImGui.SetCursorPosY(cursorPosY);
        ImGui.SetCursorPosX(Math.max(0, (displaySize.x - textSize.x) >> 1));
        const selected = [false] as [boolean];
        if (ImGui.Selectable(label, selected, ImGui.SelectableFlags.None, textSize)) {
          if (i === 0) {
            this.newProject();
          }
          if (i === 1) {
            this.openProject();
          }
          if (i === 2) {
            this.openRemoteProject();
          }
          if (i === 3) {
            this.importProject();
          }
        }
        if (ImGui.IsItemHovered()) {
          ImGui.SetMouseCursor(ImGui.MouseCursor.Hand);
        }
        ImGui.PopID();
        cursorPosY += frameHeight + itemSpacing;
      }
      ImGui.PopID();
      ImGui.PopStyleColor(4);
    }
    ImGui.End();
  }
  async loadFileList(url: string): Promise<TreeData> {
    try {
      let fileList: TreeData = null;
      const { origin, pathname } = new URL(url);
      const fileListUrl = pathname.endsWith('/')
        ? `${origin}${pathname}${fileListFileName}`
        : `${origin}${pathname}/${fileListFileName}`;
      const res = await fetch(fileListUrl);
      if (res.ok) {
        fileList = await res.json();
      }
      return fileList;
    } catch {
      return null;
    }
  }
  async closeProject(lastScenePath: string) {
    if (this._currentProject) {
      if (this._codeEditor && !this._codeEditor.close()) {
        return;
      }
      this._codeEditor = null;
      closeAllSessions();
      this.deleteAllDependences();
      this._currentProject.lastEditScene = lastScenePath ?? '';
      await this.saveProject();
      this._moduleManager.activate('');
      this.bindProjectVFS(null);
      await ProjectService.closeCurrentProject();
      this._currentProject = null;
      return null;
    } else {
      return 'No project opened';
    }
  }

  async exportProject() {
    if (!this._currentProject) {
      return 'No project opened';
    }
    const zipDownloader = new ZipDownloader(`${this._currentProject.name}.zip`);
    const { files, emptyDirectories, fileList } = await this.listProjectContent();
    for (const file of files) {
      const content = (await ProjectService.VFS.readFile(file.path, { encoding: 'binary' })) as ArrayBuffer;
      const path = ProjectService.VFS.relative(file.path, '/');
      const stream = new Blob([content]).stream();
      await zipDownloader.zipWriter.add(path, stream);
    }
    for (const dir of emptyDirectories) {
      await zipDownloader.zipWriter.add(`${ProjectService.VFS.relative(dir.path, '/')}/`);
    }
    await zipDownloader.zipWriter.add(
      fileListFileName,
      new Blob([JSON.stringify(fileList, null, 2)]).stream()
    );
    await zipDownloader.finish();
    return null;
  }
  /**
   * The files a project is made of, as Export Project and uploading the project folder take them:
   * all but the build, the derived cache, the built-in assets and the installed packages. With
   * them comes the file list Open Remote Project reads a project by, which goes in the project's
   * root as filelist.json.
   * @returns The files, the folders holding none of them, and the file list
   */
  async listProjectContent() {
    const fileList: TreeData = {
      files: [],
      subDirs: {}
    };
    function addDirectory(path: string): TreeData {
      const entries = path.split('/').filter((val) => !!val);
      let data = fileList;
      while (entries.length > 0) {
        const name = entries.shift();
        let subdir = data.subDirs[name];
        if (!subdir) {
          subdir = { files: [], subDirs: {} };
          data.subDirs[name] = subdir;
        }
        data = subdir;
      }
      return data;
    }
    function addFile(path: string, size: number) {
      const dir = PathUtils.dirname(path);
      const name = PathUtils.basename(path);
      const data = addDirectory(dir);
      data.files.push({
        name,
        size
      });
    }
    const entries = await ProjectService.VFS.glob('/**/*', {
      includeHidden: true,
      includeDirs: true,
      includeFiles: true,
      recursive: true
    });
    // Made by the editor, shipped with it or installed again where opened; and version control
    // history, which is not the project's to hand out
    const excludedRoots = ['/dist', DERIVED_CACHE_ROOT, '/assets/@builtins', `/${libDir}`];
    const excluded = (path: string) =>
      excludedRoots.some((root) => path === root || path.startsWith(`${root}/`)) ||
      /(^|\/)\.(git|svn|hg)(\/|$)/.test(path);
    const files = entries.filter(
      (path) => path.type === 'file' && !excluded(path.path) && path.path !== `/${fileListFileName}`
    );
    let emptyDirectories = entries.filter((path) => path.type === 'directory' && !excluded(path.path));
    for (const file of files) {
      emptyDirectories = emptyDirectories.filter((dir) => !file.path.startsWith(`${dir.path}/`));
      addFile(file.path, file.size);
    }
    for (const dir of emptyDirectories) {
      addDirectory(dir.path);
    }
    return { files, emptyDirectories, fileList };
  }
  async importProject() {
    const files = await FilePicker.chooseDirectory();
    if (files?.length > 0) {
      let directory: string | undefined;
      let projectName: string | undefined;
      if (isDesktopApp()) {
        const projectFile = files.find((file) => file.name === 'project.json');
        const defaultName = projectFile
          ? PathUtils.basename(PathUtils.dirname(projectFile.webkitRelativePath || projectFile.name))
          : '';
        const result = await Dialog.createProject(
          'Import Project',
          defaultName,
          '',
          'Select or enter a parent directory',
          'Select Import Parent Directory',
          'Import',
          560
        );
        if (!result) {
          return;
        }
        directory = result.directory;
        projectName = result.name;
      }
      const uuid = await ProjectService.importProject(files, directory, projectName);
      if (uuid) {
        const project = await ProjectService.openProject(uuid);
        const settings = await ProjectService.getCurrentProjectSettings();
        this._currentProject = project;
        await this.loadSystemPlugins();
        this.notifyProjectOpened(project);
        let scene = settings.startupScene ?? project.lastEditScene ?? '';
        if (!scene) {
          const sceneFiles = await ProjectService.VFS.glob('/**/*.zscn', {
            includeDirs: false,
            recursive: true
          });
          if (sceneFiles.length > 0) {
            scene = sceneFiles[0].path;
          }
        }
        this._moduleManager.activate('Scene', settings.startupScene ?? project.lastEditScene ?? scene);
        for (const dep of Object.keys(settings.dependencies ?? {})) {
          const depName = dep;
          const depVersion = settings.dependencies[dep];
          const packageName = `${depName}@${depVersion}`;
          const installed = await ProjectService.VFS.exists(`/${libDir}/deps/${packageName}`);
          if (!installed) {
            const dlgMessageBoxEx = new DlgMessageBoxEx(
              'Install package',
              `Installing ${packageName}`,
              [],
              400,
              0,
              false
            );
            dlgMessageBoxEx.showModal();
            await installDeps(uuid, ProjectService.VFS, '/', packageName, null, false);
            dlgMessageBoxEx.close('');
          }
        }
      }
    }
  }
  async newProject(
    name?: string,
    directory?: string,
    options?: {
      showErrorDialog?: boolean;
      /** Id of a project template to start from (see projectTemplates); none starts empty */
      template?: string;
    }
  ) {
    let templateId = options?.template ?? '';
    if (!name && isDesktopApp()) {
      const result = await Dialog.createProject(
        'Create Project',
        '',
        '',
        'Select or enter a parent directory',
        'Select Project Parent Directory',
        undefined,
        560,
        projectTemplates
      );
      if (!result) {
        return null;
      }
      name = result.name;
      directory = result.directory;
      templateId = result.template ?? '';
    } else {
      name = name || (await Dialog.promptName('Create Project', 'Project Name', 'New Project', 400));
    }
    if (name) {
      try {
        const template = templateId ? findProjectTemplate(templateId) : null;
        if (templateId && !template) {
          throw new Error(
            `Unknown project template ${templateId}; one of ${projectTemplates.map((t) => t.id).join(', ')}`
          );
        }
        const uuid = await ProjectService.createProject(name, directory);
        if (!uuid) {
          return null;
        }
        const project = await ProjectService.openProject(uuid);
        this._currentProject = project;
        await this.loadSystemPlugins();
        let scenePath = '';
        if (template) {
          ({ scenePath } = await applyProjectTemplate(template, ProjectService.VFS));
          const settings = await ProjectService.getCurrentProjectSettings();
          await this.saveProjectSettings({ ...settings, title: name, startupScene: scenePath });
        }
        this.notifyProjectOpened(project);
        if (scenePath) {
          // Opened before returning, so what comes next sees the template's scene
          await this._moduleManager.activate('Scene', scenePath);
        } else {
          this._moduleManager.activate('Scene', '');
        }
        return this._currentProject.uuid;
      } catch (err) {
        if (options?.showErrorDialog === false) {
          throw err;
        }
        await DlgMessage.messageBox('Error', `${err}`);
      }
    }
    return null;
  }
  async openRemoteProject(url?: string) {
    url = url || (await Dialog.promptName('Open Remote Project', 'Project URL', '', 400));
    if (!url) {
      return;
    }
    try {
      await this.runProjectOpenTask('Open Remote Project', async (updateProgress) => {
        updateProgress(1, 5, 'Reading remote project file list...');
        const fileList = await this.loadFileList(url as string);
        if (!fileList) {
          throw new Error(`Cannot read remote project at <${url}>`);
        }
        updateProgress(2, 5, 'Opening remote project...');
        const project = await ProjectService.openRemoteProject(
          url as string,
          new RemoteProjectDirectoryReader(fileList)
        );
        this._currentProject = project;
        this._isRemoteProject = true;
        updateProgress(3, 5, 'Loading project settings...');
        const settings = await ProjectService.getCurrentProjectSettings();
        ProjectService.applyRuntimeSettings(settings);
        updateProgress(3, 5, 'Loading editor plugins...');
        await this.loadSystemPlugins();
        this.notifyProjectOpened(project);
        updateProgress(4, 5, 'Loading script type hints...');
        await this.loadDepTypes();
        updateProgress(5, 5, 'Opening startup scene...');
        await this._moduleManager.activate(
          'Scene',
          settings.startupScene || this._currentProject.lastEditScene || ''
        );
      });
    } catch (err) {
      await DlgMessage.messageBox('Error', `${err}`);
    }
  }
  async openProject(id?: string): Promise<{ id: Nullable<string>; err: Nullable<string> }> {
    try {
      if (!id) {
        const projects = await ProjectService.listProjects();
        const names = projects.map((project) => this.formatProjectLabel(project));
        const ids = projects.map((project) => project.uuid);
        id = await Dialog.openFromList(
          'Open Project',
          names,
          ids,
          isDesktopApp() ? 'Open Project Directory...' : '',
          400,
          400
        );
      }
      if (id === '__action__:Open Project Directory...') {
        return await this.openProjectDirectory();
      }
      if (id) {
        await this.runProjectOpenTask('Open Project', async (updateProgress) => {
          this._isRemoteProject = false;
          updateProgress(1, 5, 'Opening project files...');
          const project = await ProjectService.openProject(id as string);
          this._currentProject = project;
          updateProgress(2, 5, 'Loading project settings...');
          const settings = await ProjectService.getCurrentProjectSettings();
          ProjectService.applyRuntimeSettings(settings);
          updateProgress(2, 5, 'Loading editor plugins...');
          await this.loadSystemPlugins();
          this.notifyProjectOpened(project);
          updateProgress(3, 5, 'Checking project dependencies...');
          await this.ensureProjectDependenciesInstalled(id as string, settings, (message) => {
            updateProgress(3, 5, message);
          });
          updateProgress(4, 5, 'Loading script type hints...');
          await this.loadDepTypes();
          updateProgress(5, 5, 'Opening startup scene...');
          await this._moduleManager.activate('Scene', settings.startupScene ?? project.lastEditScene ?? '');
        });
      }
      return {
        id,
        err: null
      };
    } catch (err) {
      return {
        id: null,
        err: `${err}`
      };
    }
  }
  async openProjectDirectory(directory?: string): Promise<{ id: Nullable<string>; err: Nullable<string> }> {
    try {
      const id = await ProjectService.registerProjectDirectory(directory);
      if (!id) {
        return {
          id: null,
          err: null
        };
      }
      return await this.openProject(id);
    } catch (err) {
      return {
        id: null,
        err: `${err}`
      };
    }
  }
  async deleteProject(uuid: string) {
    await ProjectService.deleteProject(uuid);
  }
  /** The options of a build the project keeps */
  async getBuildOptions(): Promise<ProjectBuildOptions> {
    return (await ProjectService.getCurrentProjectSettings()).build ?? {};
  }

  /**
   * Asks for the options of a build and keeps them in the project settings.
   * @param confirmLabel - Label of the button that accepts them
   * @param showOpenDistFolder - Whether to offer opening the dist folder when Build Project is done
   * @returns The options, or null when cancelled
   */
  async editBuildOptions(
    confirmLabel = 'Build',
    showOpenDistFolder = false
  ): Promise<ProjectBuildOptions | null> {
    const settings = await ProjectService.getCurrentProjectSettings();
    const options = await DlgBuildOptions.edit(settings.build ?? {}, confirmLabel, showOpenDistFolder);
    if (options && !ProjectService.VFS.readOnly) {
      await ProjectService.saveCurrentProjectSettings({ ...settings, build: options });
    }
    return options;
  }

  /**
   * Whether builds are written to the dist folder on disk: a project of the desktop editor it can
   * write to. Read-only and remote projects are built in memory, and the build is downloaded.
   */
  private isDistOnDisk() {
    return ProjectService.VFS instanceof ElectronFS && !ProjectService.VFS.readOnly;
  }

  /**
   * Asks what Record Pipelines records under, and keeps the profiles and the choice in the
   * project settings.
   * @returns What to record under, or null when cancelled
   */
  async choosePipelineRecording(): Promise<PipelineRecordingChoice | null> {
    const settings = await ProjectService.getCurrentProjectSettings();
    const choice = await DlgRecordPipelines.choose(settings.pipelineRecording ?? {});
    if (choice && !ProjectService.VFS.readOnly) {
      await ProjectService.saveCurrentProjectSettings({ ...settings, pipelineRecording: choice.options });
    }
    return choice;
  }

  async buildProject() {
    const settings = await ProjectService.getCurrentProjectSettings();
    if (!settings.startupScene && !settings.startupScript) {
      await DlgMessage.messageBox(
        'Error',
        'Please set startup scene or startup script in <Project Settings>'
      );
      return;
    }
    if (!(await Dialog.ensureAssetsSaved())) {
      return;
    }
    const options = await this.editBuildOptions('Build', this.isDistOnDisk());
    if (!options) {
      return;
    }
    const progress = new DlgProgress('BuildProject##BuildProgress', 420);
    let shown = false;
    let build: Awaited<ReturnType<Editor['buildProjectToDist']>>;
    try {
      // Shown once the build is under way, after the checks that may turn it down
      build = await this.buildProjectToDist((message, current, total) => {
        if (!shown) {
          shown = true;
          progress.showModal();
        }
        progress.setMessage(message);
        progress.setProgress(current, Math.max(total, 1));
      }, options);
    } finally {
      progress.close();
    }
    if (!build) {
      await DlgMessage.messageBox(
        'Error',
        'Please set startup scene or startup script in <Project Settings>'
      );
      return;
    }
    try {
      if (this.isDistOnDisk()) {
        // Already a folder on disk: nothing to download
        if (options.openDistFolder ?? true) {
          await (ProjectService.VFS as ElectronFS).revealPath('/dist').catch((err) => {
            console.warn(`Opening the dist folder failed: ${err}`);
          });
        }
      } else {
        await this.downloadDist();
      }
    } finally {
      build.release();
    }
    const lines = [
      ...(build.scriptSummary ? [build.scriptSummary] : []),
      ...(build.report ? [build.report.summary, '', 'Per-texture details are in the console.'] : [])
    ];
    if (lines.length > 0) {
      await DlgMessage.messageBox('Build Report', lines.join('\n'));
    }
  }
  /** Downloads the /dist folder as a zip, for builds not written to disk */
  private async downloadDist() {
    const zipDownloader = new ZipDownloader(`${this._currentProject.name}_dist.zip`);
    const distFileList = await ProjectService.VFS.glob('/dist/**/*', {
      includeHidden: true,
      includeDirs: false,
      includeFiles: true,
      recursive: true
    });
    const distFiles = distFileList.filter((path) => path.type === 'file');
    let distDirs = distFileList.filter((path) => path.type === 'directory');
    for (const file of distFiles) {
      const content = (await ProjectService.VFS.readFile(file.path, { encoding: 'binary' })) as ArrayBuffer;
      const path = ProjectService.VFS.relative(file.path, '/');
      await zipDownloader.zipWriter.add(path, new Blob([content]).stream());
      distDirs = distDirs.filter((dir) => !file.path.startsWith(`${dir.path}/`));
    }
    for (const dir of distDirs) {
      await zipDownloader.zipWriter.add(`${dir.path}/`);
    }
    await zipDownloader.finish();
  }
  /**
   * Builds the project into its /dist folder, which on the desktop is the dist folder in the
   * project's directory. Build Project opens that folder, or downloads it as a zip where it is
   * not on disk; publishing uploads it.
   *
   * @param onProgress - Called as the build advances
   * @param options - Options of the build; those kept in the project settings by default
   * @returns The build's asset report, a line on its scripts when they were minified, and
   * release() to call once done with /dist, which drops it for a read-only project (built in
   * memory); null when the project has no startup scene or script to build from.
   */
  async buildProjectToDist(
    onProgress?: (message: string, current: number, total: number) => void,
    options?: ProjectBuildOptions
  ) {
    const settings = await ProjectService.getCurrentProjectSettings();
    if (!settings.startupScene && !settings.startupScript) {
      return null;
    }
    options ??= settings.build ?? {};
    const packages = await getUsedPackages(ProjectService.VFS);
    const languages = await getLanguageInfos();
    const srcIndexTS = generateIndexTS(settings, packages, options.debugOverlayHotkey, languages);
    const srcVFS = new MemoryFS();
    const distVFS = new MemoryFS();
    // eslint-disable-next-line no-restricted-syntax -- not project assets
    srcVFS.writeFile('/index.ts', srcIndexTS, { encoding: 'utf8', create: true });
    ProjectService.VFS.mount('/src', srcVFS);
    const readOnly = ProjectService.VFS.readOnly;
    const release = () => {
      if (readOnly) {
        ProjectService.VFS.unmount('/dist');
        distVFS.close();
      }
    };
    let assetReport: BuildAssetReport[];
    let scriptReport: ScriptMinifyReport | null;
    try {
      if (readOnly) {
        await ProjectService.VFS.mount('/dist', distVFS);
      } else {
        // eslint-disable-next-line no-restricted-syntax -- build output
        await ProjectService.VFS.deleteDirectory('/dist', true);
        await ProjectService.VFS.makeDirectory('/dist', true);
      }
      await ensureDependencies();
      onProgress?.('Building...', 0, 1);
      ({ assetReport, scriptReport } = await buildForEndUser({
        input: '/src/index.ts',
        distDir: '/dist',
        packages,
        minify: !!options.minify,
        onProgress
      }));
    } catch (err) {
      release();
      throw err;
    } finally {
      ProjectService.VFS.unmount('/src');
      srcVFS.close();
    }
    const report = summarizeAssetReport(assetReport);
    if (report) {
      console.info(`${report.summary}\n\n${report.details}`);
    }
    const scriptSummary = scriptReport ? summarizeScriptReport(scriptReport) : '';
    if (scriptReport) {
      console.info(scriptSummary);
      for (const failure of scriptReport.failed) {
        console.warn(`Not minified: ${failure.path}: ${failure.error}`);
      }
    }
    return { assetReport, report, scriptReport, scriptSummary, release };
  }
  private onAction(action: string, fileName: string, arg: string) {
    if (action === 'EDIT_CODE' && fileName) {
      if (arg === 'text/javascript' || arg === 'text/x-typescript') {
        this.loadScriptDependencies(fileName).then(() => {
          if (arg === 'text/javascript') {
            this.editCode(fileName, 'javascript');
          } else if (arg === 'text/x-typescript') {
            this.editCode(fileName, 'typescript');
          }
        });
      } else if (arg === 'text/html') {
        this.editCode(fileName, 'html');
      } else if (arg === 'application/json' || arg.endsWith('+json')) {
        this.editCode(fileName, 'json');
      } else {
        this.editCode(fileName, 'plaintext');
      }
    } else if (action === 'SAVE_CODE') {
      void this.handleSaveCode(fileName, arg);
    } else if (action === 'BUILD_PROJECT') {
      this.buildProject().then(() => {
        console.info('Project build succeeded');
      });
    }
  }

  async getPluginState<T = unknown>(pluginId: string): Promise<T | null> {
    return SystemPluginService.readPluginState<T>(pluginId);
  }

  async savePluginState<T = unknown>(pluginId: string, state: T) {
    await SystemPluginService.writePluginState(pluginId, state);
  }

  /**
   * Where the secret settings of plugins are kept encrypted: the desktop app's main process, as
   * the LLM API keys are. Null elsewhere, where they stay in the plugin's settings file.
   */
  private getPluginSecretStore() {
    const settings = getDesktopAPI()?.settings;
    return settings?.setPluginSecret &&
      settings.clearPluginSecret &&
      settings.getPluginSecrets &&
      settings.getPluginSecretStatus
      ? settings
      : null;
  }

  /** Keys of the settings a plugin declares secret */
  private async getPluginSecretKeys(pluginId: string, schema?: EditorPluginSettingsSchema | null) {
    schema ??= await this.getSystemPluginSettingsSchema(pluginId).catch((): null => null);
    return schema
      ? Object.keys(schema).filter(
          (key) => schema[key].type === 'string' && !!(schema[key] as EditorPluginStringSetting).secret
        )
      : [];
  }

  /**
   * Which secret settings of a plugin are set, and whether the system encrypts them; null where
   * secrets are not kept apart (the web editor), so the plugin's settings file holds them
   */
  async getPluginSecretStatus(pluginId: string): Promise<DesktopPluginSecretStatus | null> {
    return (await this.getPluginSecretStore()?.getPluginSecretStatus(pluginId)) ?? null;
  }

  /**
   * The saved settings of a plugin.
   *
   * @param options - secrets: add the decrypted secret settings, which a plugin reads its own with;
   *   without it they are left out, as the settings dialog only shows whether each is set.
   */
  async getPluginSettings<T = Record<string, unknown>>(
    pluginId: string,
    options?: { secrets?: boolean }
  ): Promise<T | null> {
    const stored = await SystemPluginService.readPluginSettings<Record<string, unknown>>(pluginId);
    const store = this.getPluginSecretStore();
    if (!store) {
      return stored as T;
    }
    const secretKeys = await this.getPluginSecretKeys(pluginId);
    if (secretKeys.length === 0) {
      return stored as T;
    }
    let settings = stored ? { ...stored } : null;
    // Secrets saved before they were kept encrypted move out of the settings file
    const plain = secretKeys.filter((key) => settings && key in settings);
    if (plain.length > 0) {
      for (const key of plain) {
        const value = typeof settings[key] === 'string' ? (settings[key] as string).trim() : '';
        if (value) {
          await store.setPluginSecret(pluginId, key, value);
        }
        delete settings[key];
      }
      await SystemPluginService.writePluginSettings(pluginId, settings);
    }
    if (options?.secrets) {
      const secrets = await store.getPluginSecrets(pluginId);
      for (const key of secretKeys) {
        if (secrets[key]) {
          settings ??= {};
          settings[key] = secrets[key];
        }
      }
    }
    return settings as T;
  }

  /**
   * Saves the settings of a plugin. Its secret settings go to the encrypted store where there is
   * one: a string sets one, null or an empty string clears it, and one left out stays as it is.
   */
  async savePluginSettings<T = Record<string, unknown>>(pluginId: string, settings: T) {
    const store = this.getPluginSecretStore();
    const secretKeys = store ? await this.getPluginSecretKeys(pluginId) : [];
    if (secretKeys.length === 0) {
      await SystemPluginService.writePluginSettings(pluginId, settings);
      return;
    }
    const values = { ...(settings as Record<string, unknown>) };
    for (const key of secretKeys) {
      if (!(key in values)) {
        continue;
      }
      const value = typeof values[key] === 'string' ? (values[key] as string).trim() : '';
      delete values[key];
      if (value) {
        await store.setPluginSecret(pluginId, key, value);
      } else {
        await store.clearPluginSecret(pluginId, key);
      }
    }
    await SystemPluginService.writePluginSettings(pluginId, values);
  }

  async saveSystemPluginSettings<T = Record<string, unknown>>(pluginId: string, settings: T, reload = true) {
    await this.savePluginSettings(pluginId, settings);
    const plugin = await SystemPluginService.getPlugin(pluginId);
    if (reload && plugin?.enabled) {
      return (await this.tryLoadSystemPlugin(pluginId, true))
        ? plugin
        : ((await SystemPluginService.getPlugin(pluginId)) ?? plugin);
    }
    return plugin;
  }

  async getSystemPluginSettingsSchema(pluginId: string) {
    if (this._plugins.hasPlugin(pluginId)) {
      const plugin = this._plugins.getPlugin(pluginId);
      if (plugin) {
        return plugin.settings ?? null;
      }
    }
    const installed = await SystemPluginService.getInstalledPluginSource(pluginId);
    if (!installed) {
      return null;
    }
    const plugin = await this.importSystemPlugin(installed);
    return plugin.settings ?? null;
  }

  async listSystemPlugins() {
    return SystemPluginService.listPlugins();
  }

  async refreshSystemPlugins() {
    return this.refreshSystemPluginsWithProgress();
  }

  async refreshSystemPluginsWithProgress(onProgress?: (stage: string) => void) {
    onProgress?.('Refreshing linked plugins...');
    const refreshedLinkedPlugins = await SystemPluginService.refreshLinkedPlugins(onProgress);
    for (const plugin of refreshedLinkedPlugins) {
      if (plugin.enabled) {
        onProgress?.(`Reloading plugin ${plugin.name || plugin.id}...`);
        await this.tryLoadSystemPlugin(plugin.id, true);
      }
    }
    onProgress?.('Refreshing plugin list...');
    return SystemPluginService.listPlugins();
  }

  async installSystemPluginFromFile(file: File) {
    return this.installSystemPluginFromFileWithProgress(file);
  }

  async installSystemPluginFromFileWithProgress(file: File, onProgress?: (stage: string) => void) {
    const plugin = await SystemPluginService.installPluginFromFile(file, onProgress);
    onProgress?.(`Loading plugin ${plugin.name || plugin.id}...`);
    const loadedId = await this.tryLoadSystemPlugin(plugin.id, true);
    return (await SystemPluginService.getPlugin(loadedId ?? plugin.id)) ?? plugin;
  }

  async installSystemPluginFromDirectory(files: File[]) {
    return this.installSystemPluginFromDirectoryWithProgress(files);
  }

  async installSystemPluginFromDirectoryWithProgress(files: File[], onProgress?: (stage: string) => void) {
    const plugin = await SystemPluginService.installPluginFromDirectory(files, onProgress);
    onProgress?.(`Loading plugin ${plugin.name || plugin.id}...`);
    const loadedId = await this.tryLoadSystemPlugin(plugin.id, true);
    return (await SystemPluginService.getPlugin(loadedId ?? plugin.id)) ?? plugin;
  }

  async linkSystemPlugin(directory: string, entryFileName?: string) {
    return this.linkSystemPluginWithProgress(directory, entryFileName);
  }

  async linkSystemPluginWithProgress(
    directory: string,
    entryFileName?: string,
    onProgress?: (stage: string) => void
  ) {
    const plugin = await SystemPluginService.linkPlugin(
      {
        directory,
        entryFileName,
        enabled: true
      },
      onProgress
    );
    onProgress?.(`Loading plugin ${plugin.name || plugin.id}...`);
    const loadedId = await this.tryLoadSystemPlugin(plugin.id, true);
    return (await SystemPluginService.getPlugin(loadedId ?? plugin.id)) ?? plugin;
  }

  async unlinkSystemPlugin(id: string) {
    await this.removeSystemPlugin(id);
  }

  async installSystemPluginFiles(input: {
    id: string;
    name?: string;
    version?: string;
    description?: string;
    entryFileName?: string;
    files: SystemPluginFileInput[];
    enabled?: boolean;
  }) {
    const plugin = await SystemPluginService.installPluginFiles(input);
    const loadedId = await this.tryLoadSystemPlugin(plugin.id, true);
    return (await SystemPluginService.getPlugin(loadedId ?? plugin.id)) ?? plugin;
  }

  async listSystemPluginFiles(id: string): Promise<SystemPluginFileRecord[]> {
    return SystemPluginService.listPluginFiles(id);
  }

  async listSystemPluginDirectories(id: string): Promise<SystemPluginDirectoryRecord[]> {
    return SystemPluginService.listPluginDirectories(id);
  }

  async exportSystemPlugin(id: string) {
    const plugin = await SystemPluginService.getPlugin(id);
    if (!plugin) {
      throw new Error(`System plugin '${id}' is not installed`);
    }
    const files = await SystemPluginService.listPluginFiles(id);
    if (!files.length) {
      throw new Error(`System plugin '${id}' does not contain any source files`);
    }

    const zipDownloader = new ZipDownloader(`${plugin.id}.zip`);
    let manifestWritten = false;
    for (const file of files) {
      if (file.relativePath === SystemPluginService.packageManifestFileName) {
        manifestWritten = true;
        await zipDownloader.zipWriter.add(
          file.relativePath,
          new Blob([SystemPluginService.createPackageManifestContent(plugin)]).stream()
        );
        continue;
      }
      const content = (await SystemPluginService.VFS.readFile(file.path, {
        encoding: 'binary'
      })) as ArrayBuffer;
      await zipDownloader.zipWriter.add(file.relativePath, new Blob([content]).stream());
    }
    if (!manifestWritten) {
      await zipDownloader.zipWriter.add(
        SystemPluginService.packageManifestFileName,
        new Blob([SystemPluginService.createPackageManifestContent(plugin)]).stream()
      );
    }
    await zipDownloader.finish();
  }

  async installSystemPluginDependency(id: string, spec: string, onProgress?: (msg: string) => void) {
    const result = await SystemPluginService.installPluginDependency(id, spec, onProgress);
    const plugin = await SystemPluginService.getPlugin(id);
    if (plugin?.enabled) {
      await this.tryLoadSystemPlugin(id, true);
    }
    if (plugin) {
      await this.refreshSystemPluginDependencyTypes(plugin.id, plugin.packageDir).catch(() => undefined);
    }
    return result;
  }

  async removeSystemPluginDependency(id: string, packageName: string) {
    const plugin = await SystemPluginService.getPlugin(id);
    if (!plugin) {
      throw new Error(`System plugin '${id}' is not installed`);
    }
    await this.removeSystemPluginDependencyTypes(plugin.id, packageName);
    await SystemPluginService.removePluginDependency(id, packageName);
    if (plugin.enabled) {
      await this.tryLoadSystemPlugin(id, true);
    }
  }

  async createSystemPluginFile(id: string, relativePath: string, source = '') {
    const filePath = await SystemPluginService.createPluginFile(id, relativePath, source);
    const plugin = await SystemPluginService.getPlugin(id);
    if (plugin?.enabled) {
      await this.tryLoadSystemPlugin(id, true);
    }
    return filePath;
  }

  async createSystemPluginDirectory(id: string, relativePath: string) {
    const dirPath = await SystemPluginService.createPluginDirectory(id, relativePath);
    const plugin = await SystemPluginService.getPlugin(id);
    if (plugin?.enabled) {
      await this.tryLoadSystemPlugin(id, true);
    }
    return dirPath;
  }

  async renameSystemPluginFile(id: string, oldRelativePath: string, newRelativePath: string) {
    const filePath = await SystemPluginService.renamePluginFile(id, oldRelativePath, newRelativePath);
    const plugin = await SystemPluginService.getPlugin(id);
    if (plugin?.enabled) {
      await this.tryLoadSystemPlugin(id, true);
    }
    return filePath;
  }

  async deleteSystemPluginFile(id: string, relativePath: string) {
    await SystemPluginService.deletePluginFile(id, relativePath);
    const plugin = await SystemPluginService.getPlugin(id);
    if (plugin?.enabled) {
      await this.tryLoadSystemPlugin(id, true);
    }
  }

  async updateSystemPluginFile(path: string, source: string) {
    const plugin = await SystemPluginService.updatePluginFile(path, source);
    if (plugin.enabled) {
      await this.tryLoadSystemPlugin(plugin.id, true);
    }
    return (await SystemPluginService.getPlugin(plugin.id)) ?? plugin;
  }

  async renameSystemPluginDirectory(id: string, oldRelativePath: string, newRelativePath: string) {
    const dirPath = await SystemPluginService.renamePluginDirectory(id, oldRelativePath, newRelativePath);
    const plugin = await SystemPluginService.getPlugin(id);
    if (plugin?.enabled) {
      await this.tryLoadSystemPlugin(id, true);
    }
    return dirPath;
  }

  async deleteSystemPluginDirectory(id: string, relativePath: string) {
    await SystemPluginService.deletePluginDirectory(id, relativePath);
    const plugin = await SystemPluginService.getPlugin(id);
    if (plugin?.enabled) {
      await this.tryLoadSystemPlugin(id, true);
    }
  }

  async setSystemPluginEnabled(id: string, enabled: boolean) {
    const plugin = await SystemPluginService.setPluginEnabled(id, enabled);
    if (enabled) {
      const loadedId = await this.tryLoadSystemPlugin(id, true);
      return (await SystemPluginService.getPlugin(loadedId ?? id)) ?? plugin;
    } else if (!this.isBuiltinPlugin(id) && this._plugins.hasPlugin(id) && this._plugins.isPluginActive(id)) {
      await this._plugins.deactivatePlugin(id);
    }
    return plugin;
  }

  async removeSystemPlugin(id: string) {
    // The registered plugin of a built-in id is the built-in one, which stays
    const plugin =
      !this.isBuiltinPlugin(id) && this._plugins.hasPlugin(id) ? this._plugins.getPlugin(id) : null;
    if (plugin) {
      const context = this._plugins.createPluginContextForLifecycle(plugin);
      await plugin.uninstall?.(context);
    }
    if (plugin && this._plugins.isPluginActive(id)) {
      await this._plugins.deactivatePlugin(id);
    }
    if (plugin) {
      this._plugins.unregisterPlugin(id);
    }
    await SystemPluginService.removePlugin(id);
    if (!this.isBuiltinPlugin(id)) {
      await this.getPluginSecretStore()
        ?.clearPluginSecret(id)
        .catch((err: unknown) => console.warn(`Failed to clear the secrets of plugin '${id}':`, err));
    }
    this._systemPluginRegistrations.delete(id);
  }

  /** Registers and activates the plugins shipped with the editor, once */
  async loadBuiltinPlugins() {
    if (this._builtinPlugins) {
      return;
    }
    this._builtinPlugins = createBuiltinPlugins(this);
    for (const plugin of this._builtinPlugins) {
      try {
        this.registerPlugin(plugin);
        await this._plugins.activatePlugin(plugin.id);
      } catch (err) {
        console.error(`Failed to load built-in plugin '${plugin.id}'`, err);
      }
    }
  }

  /** The plugins shipped with the editor */
  listBuiltinPlugins(): readonly EditorPlugin[] {
    return this._builtinPlugins ?? [];
  }

  isBuiltinPlugin(id: string) {
    return !!this._builtinPlugins?.some((plugin) => plugin.id === id);
  }

  async loadSystemPlugins() {
    if (this._systemPluginsLoaded) {
      return;
    }
    const plugins = await SystemPluginService.listPlugins();
    for (const plugin of plugins) {
      if (plugin.enabled) {
        await this.tryLoadSystemPlugin(plugin.id, false);
      } else if (this._plugins.hasPlugin(plugin.id) && this._plugins.isPluginActive(plugin.id)) {
        await this._plugins.deactivatePlugin(plugin.id);
      }
    }
    this._systemPluginsLoaded = true;
  }

  private async tryLoadSystemPlugin(id: string, reactivate: boolean): Promise<string | null> {
    try {
      return await this.loadSystemPlugin(id, reactivate);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Failed to load system plugin '${id}'. The plugin has been disabled.`, err);
      await this.disableFailedSystemPlugin(id, message);
      return null;
    }
  }

  private async loadSystemPlugin(id: string, reactivate: boolean): Promise<string | null> {
    // An installed plugin would otherwise unregister the built-in one when it reloads
    if (this.isBuiltinPlugin(id)) {
      throw new Error(`System plugin '${id}' has the id of a built-in plugin`);
    }
    const installed = await SystemPluginService.getInstalledPluginSource(id);
    if (!installed) {
      return null;
    }
    const plugin = await this.importSystemPlugin(installed);
    if (plugin.id !== id) {
      throw new Error(`System plugin '${id}' exports mismatched plugin id '${plugin.id}'`);
    }
    const manifest = installed.manifest;
    if (reactivate && this._plugins.hasPlugin(id)) {
      if (this._plugins.isPluginActive(id)) {
        await this._plugins.deactivatePlugin(id);
      }
      this._plugins.unregisterPlugin(id);
    }
    if (!this._plugins.hasPlugin(plugin.id)) {
      this.registerPlugin(plugin);
      this._systemPluginRegistrations.set(plugin.id, manifest);
      await this._plugins.activatePlugin(plugin.id);
      return plugin.id;
    }
    this._systemPluginRegistrations.set(plugin.id, manifest);
    if (reactivate && this._plugins.isPluginActive(plugin.id)) {
      await this._plugins.deactivatePlugin(plugin.id);
    }
    if (!this._plugins.isPluginActive(plugin.id)) {
      await this._plugins.activatePlugin(plugin.id);
    }
    return plugin.id;
  }

  private async disableFailedSystemPlugin(id: string, reason: string) {
    // Failed for having a built-in plugin's id: only the installed entry is disabled
    const builtin = this.isBuiltinPlugin(id);
    try {
      if (!builtin && this._plugins.hasPlugin(id) && this._plugins.isPluginActive(id)) {
        await this._plugins.deactivatePlugin(id);
      }
    } catch (err) {
      console.warn(`Failed to deactivate system plugin '${id}' after load error:`, err);
    }
    if (!builtin && this._plugins.hasPlugin(id)) {
      try {
        this._plugins.unregisterPlugin(id);
      } catch (err) {
        console.warn(`Failed to unregister system plugin '${id}' after load error:`, err);
      }
    }
    this._systemPluginRegistrations.delete(id);
    try {
      await SystemPluginService.setPluginEnabled(id, false);
      console.warn(`System plugin '${id}' was disabled because it failed to load: ${reason}`);
    } catch (err) {
      console.error(`Failed to disable system plugin '${id}' after load error:`, err);
    }
  }

  private async importSystemPlugin(installed: InstalledSystemPlugin) {
    SystemPluginService.validatePluginSource(installed.source);
    const registry = new ScriptRegistry(SystemPluginService.VFS, installed.manifest.packageDir);
    const moduleUrl = await registry.resolveRuntimeUrl(installed.entryPath);
    if (!moduleUrl) {
      throw new Error(`Cannot load system plugin '${installed.id}'`);
    }
    const mod = await import(/* @vite-ignore */ moduleUrl);
    const definition = (mod.default ?? mod.plugin ?? mod) as EditorPluginDefinition;
    if (typeof definition?.activate !== 'function') {
      throw new Error(`System plugin '${installed.id}' does not export a valid editor plugin`);
    }
    const plugin: EditorPlugin = {
      ...definition,
      id: installed.manifest.id,
      name: installed.manifest.name,
      version: installed.manifest.version,
      description: installed.manifest.description
    };
    return plugin;
  }

  private async waitForMonaco(timeoutMs = 15000): Promise<typeof Monaco | null> {
    const monacoNow = (window as any).monaco as typeof Monaco | undefined;
    if (monacoNow?.languages?.typescript?.typescriptDefaults) {
      return monacoNow;
    }

    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        window.removeEventListener('monaco-ready', onReady);
        clearTimeout(timer);
      };
      const finish = (value: typeof Monaco | null) => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve(value);
        }
      };
      const onReady = () => {
        const monaco = (window as any).monaco as typeof Monaco | undefined;
        if (monaco?.languages?.typescript?.typescriptDefaults) {
          finish(monaco);
        }
      };
      const timer = window.setTimeout(() => finish(null), timeoutMs);
      window.addEventListener('monaco-ready', onReady, { once: true });
      onReady();
    });
  }

  private getVFSForPath(path: string) {
    return this.isSystemPluginPath(path) ? SystemPluginService.VFS : ProjectService.VFS;
  }

  private detectCodeLanguage(path: string) {
    return path.endsWith('.ts')
      ? 'typescript'
      : path.endsWith('.js')
        ? 'javascript'
        : path.endsWith('.json')
          ? 'json'
          : path.endsWith('.html')
            ? 'html'
            : 'plaintext';
  }

  private flattenDiagnosticMessageText(messageText: any): string {
    if (typeof messageText === 'string') {
      return messageText;
    }
    if (!messageText || typeof messageText !== 'object') {
      return String(messageText ?? '');
    }
    const lines = [String(messageText.messageText ?? '')];
    if (Array.isArray(messageText.next)) {
      for (const child of messageText.next) {
        const text = this.flattenDiagnosticMessageText(child);
        if (text) {
          lines.push(text);
        }
      }
    }
    return lines.filter(Boolean).join('\n');
  }

  async syncCodeModelToFile(path: string, content: string, language?: string) {
    const monaco = await this.waitForMonaco();
    if (!monaco) {
      return;
    }
    const nextLanguage = language ?? this.detectCodeLanguage(path);
    if (this._codeEditor?.path === path) {
      this._codeEditor.applyExternalContent(content, nextLanguage);
      return;
    }
    const uri = monaco.Uri.parse(`file://${path}`);
    const model = monaco.editor.getModel(uri);
    if (!model) {
      return;
    }
    if (model.getLanguageId() !== nextLanguage) {
      monaco.editor.setModelLanguage(model, nextLanguage);
    }
    if (model.getValue() !== content) {
      model.setValue(content);
    }
  }

  async runScriptDiagnostics(path: string) {
    const monaco = await this.waitForMonaco();
    if (!monaco) {
      return {
        language: null,
        diagnostics: null,
        summary: null,
        err: 'Monaco TypeScript runtime is not ready yet'
      };
    }
    this.ensureBundledMonacoTypesPreferred();
    const vfs = this.getVFSForPath(path);
    if (!(await vfs.exists(path))) {
      return {
        language: null,
        diagnostics: null,
        summary: null,
        err: `Script file not found: ${path}`
      };
    }
    const language = this.detectCodeLanguage(path);
    if (language !== 'typescript' && language !== 'javascript') {
      return {
        language,
        diagnostics: [],
        summary: {
          errorCount: 0,
          warningCount: 0,
          infoCount: 0,
          hintCount: 0
        },
        err: null
      };
    }
    await this.loadScriptDependencies(path);
    if (this.isSystemPluginPath(path)) {
      await this.loadSystemPluginDepTypes(path);
    }
    const content = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
    await this.syncCodeModelToFile(path, content, language);
    const uri = monaco.Uri.parse(`file://${path}`);
    let model = monaco.editor.getModel(uri);
    let createdModel = false;
    if (!model) {
      model = monaco.editor.createModel(content, language, uri);
      createdModel = true;
    }
    try {
      const getWorkerFactory =
        language === 'javascript'
          ? monaco.languages.typescript.getJavaScriptWorker?.()
          : monaco.languages.typescript.getTypeScriptWorker?.();
      if (!getWorkerFactory) {
        return {
          language,
          diagnostics: null,
          summary: null,
          err: 'TypeScript worker factory is not available'
        };
      }
      const getWorker = await getWorkerFactory;
      const worker = await getWorker(uri);
      const fileName = uri.toString();
      const allDiagnostics = (
        await Promise.all([worker.getSyntacticDiagnostics(fileName), worker.getSemanticDiagnostics(fileName)])
      ).flat();
      const diagnostics = allDiagnostics
        .map((item: any) => {
          const start = typeof item.start === 'number' ? item.start : 0;
          const end = start + (typeof item.length === 'number' ? item.length : 0);
          const startPos = model.getPositionAt(start);
          const endPos = model.getPositionAt(end);
          const category = Number(item.category);
          const severity =
            category === 1 ? 'error' : category === 0 ? 'warning' : category === 2 ? 'suggestion' : 'message';
          return {
            code: Number(item.code ?? 0),
            severity,
            message: this.flattenDiagnosticMessageText(item.messageText),
            startLineNumber: startPos.lineNumber,
            startColumn: startPos.column,
            endLineNumber: endPos.lineNumber,
            endColumn: endPos.column
          };
        })
        .sort((a, b) =>
          a.startLineNumber === b.startLineNumber
            ? a.startColumn - b.startColumn
            : a.startLineNumber - b.startLineNumber
        );
      const summary = {
        errorCount: diagnostics.filter((item) => item.severity === 'error').length,
        warningCount: diagnostics.filter((item) => item.severity === 'warning').length,
        infoCount: diagnostics.filter((item) => item.severity === 'message').length,
        hintCount: diagnostics.filter((item) => item.severity === 'suggestion').length
      };
      return {
        language,
        diagnostics,
        summary,
        err: null
      };
    } catch (err) {
      return {
        language,
        diagnostics: null,
        summary: null,
        err: `${err}`
      };
    } finally {
      if (createdModel) {
        model.dispose();
      }
    }
  }

  /** Shows the scripts whose imports followed moved assets as they are now where they are being edited */
  private async handleScriptsRewritten(paths: string[]) {
    const vfs = ProjectService.VFS;
    const open = this._codeEditor?.path;
    for (const path of paths) {
      const content = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
      await this.syncCodeModelToFile(open && this._codeFile?.path === path ? open : path, content);
    }
  }

  private async handleSaveCode(fileName: string, content: string) {
    try {
      if (this.isSystemPluginPath(fileName)) {
        const plugin = await SystemPluginService.updatePluginFile(fileName, content);
        if (plugin.enabled) {
          await this.tryLoadSystemPlugin(plugin.id, true);
        }
      } else {
        const file = fileName === this._codeEditor?.path ? this._codeFile : null;
        await (file ? file.write(content) : writeAsset(fileName, content));
      }
    } catch (err) {
      await DlgMessage.messageBox('Error', `Save failed: ${err}`);
    }
  }

  private getScriptRegistryForPath(path: string) {
    return this.isSystemPluginPath(path)
      ? new ScriptRegistry(SystemPluginService.VFS, this.getSystemPluginPackageDir(path))
      : getEngine().scriptingSystem.registry;
  }

  private async refreshSystemPluginDependencyTypes(
    pluginId: string,
    pluginPackageDir: string,
    monaco?: typeof Monaco
  ) {
    const monacoInstance = monaco ?? (await this.waitForMonaco());
    if (!monacoInstance) {
      return;
    }
    this.clearDependencyTypesForOwner(pluginId);
    await this.loadDependencyTypesFromLock(
      pluginId,
      SystemPluginService.VFS,
      pluginPackageDir,
      monacoInstance
    );
  }

  private async removeSystemPluginDependencyTypes(pluginId: string, packageName: string) {
    await this.waitForMonaco();
    void pluginId;
    this.removeExternalPackageTypes(packageName);
  }

  private removeExternalPackageTypes(packageName: string) {
    const encodedName = encodeURIComponent(packageName);
    for (const libPath of Object.keys(this._extraLibs)) {
      if (
        libPath.startsWith(`file:///types/esm.sh/${encodedName}/`) ||
        libPath.startsWith(`file:///types/${encodedName}/`) ||
        libPath.startsWith(`file:///types/${packageName}/`)
      ) {
        this.deleteScriptDependence(libPath);
      }
    }
    this.removeCompilerPathMapping(packageName);
  }

  private ensureBundledMonacoTypesPreferred() {
    for (const packageName of Editor._bundledMonacoTypePackages) {
      this.removeExternalPackageTypes(packageName);
    }
  }

  private clearDependencyTypesForOwner(ownerId: string) {
    for (const libPath of Object.keys(this._extraLibs)) {
      const disposable = this._extraLibs[libPath] as Monaco.IDisposable & { ownerId?: string };
      if (disposable?.ownerId === ownerId) {
        this.deleteScriptDependence(libPath);
      }
    }
  }

  private removeCompilerPathMapping(packageName: string) {
    const monaco = (window as any).monaco as typeof Monaco | undefined;
    if (!monaco?.languages?.typescript?.typescriptDefaults) {
      return;
    }
    const defaults = monaco.languages.typescript.typescriptDefaults;
    const prev = defaults.getCompilerOptions?.() ?? {};
    const nextPaths = { ...(prev.paths || {}) };
    delete nextPaths[packageName];
    defaults.setCompilerOptions({
      ...prev,
      paths: nextPaths
    });
  }

  private isSystemPluginPath(path: string) {
    return path?.startsWith('/system/plugins/');
  }

  private getSystemPluginPackageDir(path: string) {
    const normalizedPath = SystemPluginService.VFS.normalizePath(path);
    const packagesDir = SystemPluginService.VFS.normalizePath(SystemPluginService.packagesDir);
    const packagePrefix = `${packagesDir}/`;
    if (!normalizedPath.startsWith(packagePrefix)) {
      return SystemPluginService.packagesDir;
    }
    const relativePath = normalizedPath.slice(packagePrefix.length);
    const pluginId = relativePath.split('/')[0];
    return pluginId
      ? SystemPluginService.VFS.join(SystemPluginService.packagesDir, pluginId)
      : SystemPluginService.packagesDir;
  }
}

function formatBytes(n: number) {
  return n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`;
}

/**
 * Compressed-asset section of the build report.
 *
 * Texture GPU memory is an estimate with a full mip chain: 4 bytes per texel for
 * the RGBA8 a source image becomes, 1 byte per texel for the compressed formats
 * a desktop or mobile GPU transcodes to (BC7, ASTC 4x4, ETC2 RGBA8; opaque ETC1S
 * on ETC2 devices takes half that). Mesh GPU memory is exact for vertex buffers,
 * from the vertex formats before and after quantization.
 */
function summarizeAssetReport(report: BuildAssetReport[]) {
  if (report.length === 0) {
    return null;
  }
  const sum = (list: BuildAssetReport[], f: (t: BuildAssetReport) => number) =>
    list.reduce((n, t) => n + f(t), 0);
  const lines: string[] = [];
  for (const [kind, label] of [
    ['texture', 'Textures'],
    ['primitive', 'Meshes'],
    ['audio', 'Audio']
  ] as const) {
    const items = report.filter((t) => t.kind === kind);
    if (items.length === 0) {
      continue;
    }
    const compressed = items.filter((t) => t.shipped !== t.path);
    const failed = items.filter((t) => t.error);
    lines.push(
      `${label}: ${compressed.length} compressed, ${items.length - compressed.length} shipped as source${
        failed.length ? ` (${failed.length} failed to compress)` : ''
      }`,
      `  Download: ${formatBytes(sum(items, (t) => t.sourceBytes))} -> ${formatBytes(sum(items, (t) => t.shippedBytes))}`
    );
    if (compressed.length > 0 && kind !== 'audio') {
      const before =
        kind === 'texture'
          ? sum(compressed, (t) => (t.width * t.height * 16) / 3)
          : sum(compressed, (t) => t.gpuBytesBefore ?? 0);
      const after =
        kind === 'texture'
          ? sum(compressed, (t) => (t.width * t.height * 4) / 3)
          : sum(compressed, (t) => t.gpuBytesAfter ?? 0);
      const what = kind === 'texture' ? 'textures (estimate)' : 'meshes (vertex buffers)';
      lines.push(`  GPU memory of compressed ${what}: ${formatBytes(before)} -> ${formatBytes(after)}`);
    }
  }
  const details = report
    .map(
      (t) =>
        `${t.path}: ${formatBytes(t.sourceBytes)} -> ${formatBytes(t.shippedBytes)}${
          t.shipped === t.path
            ? ' (source)'
            : t.kind === 'texture'
              ? ` (${t.width}x${t.height}, ${t.shipped})`
              : ` (${t.shipped})`
        }${t.error ? ` FAILED: ${t.error}` : ''}`
    )
    .join('\n');
  return { summary: lines.join('\n'), details };
}
