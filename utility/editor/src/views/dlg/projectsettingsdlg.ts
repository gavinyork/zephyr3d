import type { VFS } from '@zephyr3d/base';
import { ImGui } from '@zephyr3d/imgui';
import {
  DEFAULT_ACTIVE_MORPH_TARGET_LIMIT,
  DEFAULT_MORPH_TARGET_LIMIT,
  DEFAULT_SKIN_INFLUENCE_LIMIT,
  MAX_MORPH_TARGETS,
  MAX_SKIN_INFLUENCES,
  normalizeActiveMorphTargetLimit,
  normalizeMorphTargetLimit,
  normalizeSkinInfluenceLimit
} from '@zephyr3d/scene';
import { ListView, ListViewData } from '../../components/listview';
import { renderMultiSelectedCombo } from '../../components/multicombo';
import { DialogRenderer } from '../../components/modal';
import { cssColorToRGB, DEFAULT_SPLASH_BACKGROUND, libDir, rgbToCSSColor } from '../../core/build/templates';
import { type ProjectInfo, type ProjectSettings, ProjectService } from '../../core/services/project';
import { DlgOpenFile } from './openfiledlg';
import { customTextInput } from '../../components/textinput';

class DepsContentData extends ListViewData<{ name: string; version: string }> {
  elements: { name: string; version: string }[];

  constructor(deps: { [name: string]: string }) {
    super();
    this.elements = Object.keys(deps).map((k) => ({ name: k, version: deps[k] }));
  }

  getItems() {
    return this.elements;
  }

  getItemIcon(): string {
    return '📦';
  }

  getItemName(item: { name: string; version: string }): string {
    return item.name;
  }

  getDetailColumn(item: { name: string; version: string }): string {
    return item.version;
  }

  getDetailColumnsInfo(): string[] {
    return ['Version'];
  }

  sortDetailItems(
    a: { name: string; version: string },
    b: { name: string; version: string },
    sortBy: number,
    sortAscending: boolean
  ): number {
    let comparison = 0;
    switch (sortBy) {
      case 0:
        comparison = a.name.localeCompare(b.name);
        break;
      case 1:
        comparison = a.version.localeCompare(b.version);
        break;
      default:
        break;
    }
    return sortAscending ? comparison : -comparison;
  }

  getDragSourcePayloadType(): string {
    return '';
  }

  getDragSourceHint(): string {
    return '';
  }

  getDragSourcePayload(): unknown {
    return null;
  }

  getDragTargetPayloadType(): string {
    return null;
  }
}

export class DepsListView extends ListView<{}, { name: string; version: string }> {
  constructor(data: DepsContentData) {
    super('##ProjectDepsList', data, false);
  }

  protected onSelectionChanged(): void {}

  protected onItemContextMenu(): void {
    if (ImGui.MenuItem('Remove')) {
      const item = [...this.selectedItems][0];
      const data = this.data as DepsContentData;
      const index = data.elements.indexOf(item);
      if (index >= 0) {
        data.elements.splice(index, 1);
      }
    }
  }
}

export class DlgProjectSettings extends DialogRenderer<ProjectSettings> {
  private static readonly RENDER_SCALE_ITEMS = [0, 1, 1.25, 1.5, 2];
  private static readonly RENDER_SCALE_LABELS = ['System', '1.0', '1.25', '1.5', '2.0'];
  private static readonly TOUCH_CONTROLS = ['auto', 'always', 'never'] as const;
  private static readonly TOUCH_CONTROLS_LABELS = ['Auto', 'Always', 'Never'];
  private static readonly AUDIO_UNLOCK_PROMPTS = ['auto', 'always', 'never'] as const;
  private static readonly AUDIO_UNLOCK_PROMPT_LABELS = ['Auto', 'Always', 'Never'];
  private _vfs: VFS;
  private _info: ProjectInfo;
  private _settings: ProjectSettings;
  private _depList: DepsListView;

  public static async editProjectSettings(
    title: string,
    vfs: VFS,
    projectInfo: ProjectInfo,
    projectSettings: ProjectSettings,
    width?: number
  ): Promise<ProjectSettings> {
    return new DlgProjectSettings(title, vfs, projectInfo, projectSettings, width).showModal();
  }

  constructor(id: string, vfs: VFS, projectInfo: ProjectInfo, projectSettings: ProjectSettings, width = 300) {
    super(id, width, 0, true, true);
    this._vfs = vfs;
    this._info = { ...projectInfo };
    this._settings = { ...projectSettings };
    this._depList = new DepsListView(new DepsContentData(this._settings.dependencies ?? {}));
    this._depList.type = 'detail';
  }

  doRender(): void {
    const title = [this._settings.title ?? this._info.name] as [string];
    if (customTextInput('Title', title)) {
      this._settings.title = title[0];
    }

    const favicon = [this._settings.favicon ?? ''] as [string];
    if (customTextInput('Favicon', favicon)) {
      this._settings.favicon = favicon[0];
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Double click to select icon');
      if (ImGui.IsMouseDoubleClicked(0)) {
        DlgOpenFile.openFile(
          'Select Image File',
          this._vfs,
          '/assets',
          'Image (*.ico;*.jpg;*.png;*.webp)|*.ico;*.jpg;*.png;*.webp',
          false,
          500,
          400
        ).then((value) => {
          if (value.length > 0) {
            this._settings.favicon = value[0].meta.path;
          }
        });
      }
    }

    // The engine's splash screen: its logo and the loading progress, shown as soon as the page is
    const defaultSplash = [this._settings.defaultSplash !== false] as [boolean];
    if (ImGui.Checkbox('Splash Screen', defaultSplash)) {
      this._settings.defaultSplash = defaultSplash[0];
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Show the engine logo and the loading progress until the startup scene is drawn');
    }
    if (defaultSplash[0]) {
      const splashBackground = cssColorToRGB(this._settings.splashBackground ?? DEFAULT_SPLASH_BACKGROUND);
      if (ImGui.ColorEdit3('Splash Background', splashBackground)) {
        this._settings.splashBackground = rgbToCSSColor(splashBackground);
      }
    }

    const { AUDIO_UNLOCK_PROMPTS, AUDIO_UNLOCK_PROMPT_LABELS } = DlgProjectSettings;
    const unlockPrompt = [AUDIO_UNLOCK_PROMPTS.indexOf(this._settings.audioUnlockPrompt ?? 'auto')] as [
      number
    ];
    if (ImGui.Combo('Click To Start', unlockPrompt, AUDIO_UNLOCK_PROMPT_LABELS)) {
      const mode = AUDIO_UNLOCK_PROMPTS[unlockPrompt[0]];
      this._settings.audioUnlockPrompt = mode === 'auto' ? undefined : mode;
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(
        'Browsers keep a page silent until the player clicks or presses a key. When the build shows "Click to start" before it starts.\nAuto: when the startup scene plays sound that would not be heard. Always: whenever the page is still silent. Never: the game handles it.'
      );
    }

    const startupScene = [this._settings.startupScene ?? ''] as [string];
    if (customTextInput('Startup Scene', startupScene)) {
      this._settings.startupScene = startupScene[0];
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Double click to select file');
      if (ImGui.IsMouseDoubleClicked(0)) {
        DlgOpenFile.openFile(
          'Select Scene File',
          this._vfs,
          '/assets',
          'Scene (*.zscn)|*.zscn',
          false,
          500,
          400
        ).then((value) => {
          if (value.length > 0) {
            this._settings.startupScene = value[0].meta.path;
          }
        });
      }
    }

    const startupScript = [this._settings.startupScript ?? ''] as [string];
    if (customTextInput('Startup Script', startupScript)) {
      this._settings.startupScript = startupScript[0];
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Double click to select file');
      if (ImGui.IsMouseDoubleClicked(0)) {
        DlgOpenFile.openFile(
          'Select Script File',
          this._vfs,
          '/assets',
          'Script file (*.ts;*.js)|*.ts;*.js',
          false,
          500,
          400
        ).then((value) => {
          if (value.length > 0) {
            this._settings.startupScript = value[0].meta.path;
          }
        });
      }
    }

    const uiTheme = [this._settings.uiTheme ?? ''] as [string];
    if (customTextInput('UI Theme', uiTheme)) {
      this._settings.uiTheme = uiTheme[0];
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(
        'How user interfaces look that have no theme of their own. Double click to select file'
      );
      if (ImGui.IsMouseDoubleClicked(0)) {
        DlgOpenFile.openFile(
          'Select Theme File',
          this._vfs,
          '/assets',
          'UI Theme (*.ztheme)|*.ztheme',
          false,
          500,
          400
        ).then((value) => {
          if (value.length > 0) {
            this._settings.uiTheme = value[0].meta.path;
          }
        });
      }
    }

    const { TOUCH_CONTROLS, TOUCH_CONTROLS_LABELS } = DlgProjectSettings;
    const touchControls = [TOUCH_CONTROLS.indexOf(this._settings.touchControls ?? 'auto')] as [number];
    if (ImGui.Combo('Touch Controls', touchControls, TOUCH_CONTROLS_LABELS)) {
      const mode = TOUCH_CONTROLS[touchControls[0]];
      this._settings.touchControls = mode === 'auto' ? undefined : mode;
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(
        'When the sticks and buttons in a Touch Controls element are shown.\nAuto: to players who touch the screen. Always: also with a mouse, to try them out.'
      );
    }

    const items = [
      {
        text: 'WebGL2',
        selected: !!this._settings.preferredRHI?.includes('WebGL2')
      },
      {
        text: 'WebGPU',
        selected: !!this._settings.preferredRHI?.includes('WebGPU')
      }
    ];
    if (
      renderMultiSelectedCombo('##RHI', 'Targeted RHIs', items, (selected) => {
        if (selected.length === 0) {
          return 'Please select target RHI...';
        }
        return selected.join(';');
      })
    ) {
      this._settings.preferredRHI = items.filter((val) => val.selected).map((val) => val.text);
    }

    const enableMSAA = [!!this._settings.enableMSAA] as [boolean];
    if (ImGui.Checkbox('Enable MSAA', enableMSAA)) {
      this._settings.enableMSAA = enableMSAA[0];
    }

    let renderScaleIndex = DlgProjectSettings.RENDER_SCALE_ITEMS.findIndex(
      (val) => Math.abs(val - (this._settings.renderScale ?? 1)) < 1e-6
    );
    if (renderScaleIndex < 0) {
      renderScaleIndex = 0;
    }
    const selectedRenderScaleIndex = [renderScaleIndex] as [number];
    if (ImGui.Combo('Render Scale', selectedRenderScaleIndex, DlgProjectSettings.RENDER_SCALE_LABELS)) {
      this._settings.renderScale = DlgProjectSettings.RENDER_SCALE_ITEMS[selectedRenderScaleIndex[0]];
    }

    // Pipelines recorded by "record pipelines" in the toolbar, compiled before the draws need them
    const precompilePipelines = [this._settings.precompilePipelines !== false] as [boolean];
    if (ImGui.Checkbox('Precompile Recorded Pipelines', precompilePipelines)) {
      this._settings.precompilePipelines = precompilePipelines[0];
    }

    const morphTargetLimit = [this._settings.morphTargetLimit ?? DEFAULT_MORPH_TARGET_LIMIT] as [number];
    if (ImGui.InputInt('Morph Target Limit', morphTargetLimit, 32, 128)) {
      this._settings.morphTargetLimit = normalizeMorphTargetLimit(morphTargetLimit[0]);
      this._settings.activeMorphTargetLimit = Math.min(
        this._settings.activeMorphTargetLimit ?? DEFAULT_ACTIVE_MORPH_TARGET_LIMIT,
        this._settings.morphTargetLimit
      );
    }
    ImGui.TextDisabled(
      `Default ${DEFAULT_MORPH_TARGET_LIMIT}, range 1-${MAX_MORPH_TARGETS}. Reimport models after raising this limit.`
    );

    const activeMorphTargetLimit = [
      this._settings.activeMorphTargetLimit ?? DEFAULT_ACTIVE_MORPH_TARGET_LIMIT
    ] as [number];
    if (ImGui.InputInt('Active Morph Upload Limit', activeMorphTargetLimit, 8, 32)) {
      this._settings.activeMorphTargetLimit = Math.min(
        normalizeActiveMorphTargetLimit(activeMorphTargetLimit[0]),
        this._settings.morphTargetLimit ?? DEFAULT_MORPH_TARGET_LIMIT
      );
    }
    ImGui.TextDisabled(
      `Default ${DEFAULT_ACTIVE_MORPH_TARGET_LIMIT}, effective range 1-${this._settings.morphTargetLimit ?? DEFAULT_MORPH_TARGET_LIMIT}. Controls how many active morphs are uploaded per frame; no reimport needed.`
    );
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(
        'This limit only affects per-frame active morph uploads.\n' +
          'It does not change the total morph count preserved by Morph Target Limit.\n' +
          'MetaHuman-style facial rigs usually benefit from 64-128.'
      );
    }

    const skinInfluenceLimit = [this._settings.skinInfluenceLimit ?? DEFAULT_SKIN_INFLUENCE_LIMIT] as [
      number
    ];
    if (ImGui.InputInt('Max Skin Influences', skinInfluenceLimit, 2, 4)) {
      this._settings.skinInfluenceLimit = normalizeSkinInfluenceLimit(skinInfluenceLimit[0]);
    }
    ImGui.TextDisabled(
      `Default ${DEFAULT_SKIN_INFLUENCE_LIMIT}, range 1-${MAX_SKIN_INFLUENCES}. Reimport skinned models after raising this limit to preserve more weights.`
    );
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(
        'Controls how many skinning influences are preserved per vertex during import.\n' +
          'Values above 4 require the runtime extra-influence texture path.\n' +
          'Lowering this setting does not strip influences that were already imported.\n' +
          'MetaHuman head rigs typically need 8-12 to avoid facial binding loss.'
      );
    }

    if (ImGui.BeginChild('ListBox', new ImGui.ImVec2(0, 100), true)) {
      ImGui.TextDisabled('Additional packages');
      this._depList.render();
    }
    ImGui.EndChild();

    ImGui.Button('Save');
    if (ImGui.IsItemHovered() && ImGui.IsMouseReleased(0)) {
      this.removePackages().then(() => {
        this.close(this._settings);
      });
    }
    ImGui.SameLine();
    ImGui.Button('Cancel');
    if (ImGui.IsItemHovered() && ImGui.IsMouseReleased(0)) {
      this.close(null);
    }
  }

  async removePackages() {
    if (this._settings.dependencies) {
      const lockFile = (await ProjectService.VFS.readFile(`/${libDir}/deps.lock.json`, {
        encoding: 'utf8'
      })) as string;
      const lock = JSON.parse(lockFile) as {
        dependencies: {
          [name: string]: {
            version: string;
            entry: string;
            url: string;
          };
        };
      };
      const newPackages = this._depList.data.getItems();
      let removed = false;
      for (const k of Object.keys(this._settings.dependencies)) {
        if (newPackages.findIndex((p) => p.name === k) < 0) {
          const dir = `/${libDir}/deps/${k}@${this._settings.dependencies[k]}`;
          await ProjectService.VFS.deleteDirectory(dir, true);
          delete this._settings.dependencies[k];
          delete lock.dependencies[k];
          removed = true;
        }
      }
      if (removed) {
        if (Object.keys(this._settings.dependencies).length === 0) {
          await ProjectService.VFS.deleteDirectory(`/${libDir}/deps`, true);
          await ProjectService.VFS.deleteFile(`/${libDir}/deps.lock.json`);
        } else {
          await ProjectService.VFS.writeFile(`/${libDir}/deps.lock.json`, JSON.stringify(lock, null, 2), {
            encoding: 'utf8',
            create: true
          });
        }
      }
    }
  }
}
