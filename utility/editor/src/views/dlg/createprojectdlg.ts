import { ImGui, imGuiCalcTextSize } from '@zephyr3d/imgui';
import { DialogRenderer } from '../../components/modal';
import { getDesktopAPI } from '../../core/services/desktop';
import { customTextInput } from '../../components/textinput';

export type CreateProjectResult = {
  name: string;
  directory: string;
  /** Id of the template chosen to start from; '' to start empty */
  template?: string;
};

/** A template a new project can start from */
export type CreateProjectTemplateChoice = {
  id: string;
  label: string;
  description: string;
};

export class DlgCreateProject extends DialogRenderer<CreateProjectResult | null> {
  private readonly _name: [string];
  private readonly _directory: [string];
  private _firstOpen: boolean;
  private _pickingDirectory: boolean;
  private readonly _template: [number];

  public static async createProject(
    title: string,
    defaultName?: string,
    defaultDirectory?: string,
    directoryPlaceholder?: string,
    directoryPickerTitle?: string,
    confirmLabel?: string,
    width?: number,
    templates?: readonly CreateProjectTemplateChoice[]
  ): Promise<CreateProjectResult | null> {
    let resolvedDirectory = defaultDirectory ?? '';
    if (!resolvedDirectory) {
      const desktop = getDesktopAPI();
      if (desktop?.fs?.getDefaultProjectDirectory) {
        try {
          resolvedDirectory = await desktop.fs.getDefaultProjectDirectory();
        } catch {
          resolvedDirectory = '';
        }
      }
    }
    return new DlgCreateProject(
      title,
      defaultName,
      resolvedDirectory,
      directoryPlaceholder,
      directoryPickerTitle,
      confirmLabel,
      width,
      templates
    ).showModal();
  }

  constructor(
    id: string,
    defaultName = '',
    defaultDirectory = '',
    private readonly _directoryPlaceholder = 'Select or enter a project directory',
    private readonly _directoryPickerTitle = 'Select Project Directory',
    private readonly _confirmLabel = 'Create',
    width = 560,
    private readonly _templates: readonly CreateProjectTemplateChoice[] = []
  ) {
    super(id, width, 0, true, true);
    this._name = [defaultName];
    this._directory = [defaultDirectory];
    this._firstOpen = true;
    this._pickingDirectory = false;
    this._template = [0];
  }

  doRender(): void {
    if (this._firstOpen) {
      ImGui.SetKeyboardFocusHere();
      this._firstOpen = false;
    }

    ImGui.PushItemWidth(ImGui.GetContentRegionAvail().x);
    customTextInput('##ProjectName', this._name, 'Enter project name');
    ImGui.PopItemWidth();

    const btnWidth = imGuiCalcTextSize('...').x + ImGui.GetStyle().FramePadding.x * 2;
    ImGui.PushItemWidth(ImGui.GetContentRegionAvail().x - btnWidth - ImGui.GetStyle().ItemSpacing.x);
    customTextInput('##ProjectDirectory', this._directory, this._directoryPlaceholder);
    ImGui.PopItemWidth();
    ImGui.SameLine();
    if (ImGui.Button('...', new ImGui.ImVec2(btnWidth, 0))) {
      this.pickDirectory();
    }

    if (this._templates.length > 0) {
      // The first choice starts empty
      const labels = ['Empty', ...this._templates.map((t) => t.label)];
      ImGui.PushItemWidth(ImGui.GetContentRegionAvail().x);
      ImGui.Combo('##ProjectTemplate', this._template, labels);
      ImGui.PopItemWidth();
      const chosen = this._templates[this._template[0] - 1];
      ImGui.PushTextWrapPos(0);
      ImGui.TextDisabled(chosen ? chosen.description : 'An empty project with an empty scene.');
      ImGui.PopTextWrapPos();
    }

    const canCreate = !!this._name[0].trim() && !!this._directory[0].trim();
    if (ImGui.Button(this._confirmLabel) && canCreate) {
      this.close({
        name: this._name[0].trim(),
        directory: this._directory[0].trim(),
        template: this._templates[this._template[0] - 1]?.id ?? ''
      });
    }
    ImGui.SameLine();
    if (ImGui.Button('Cancel')) {
      this.close(null);
    }
  }

  private pickDirectory() {
    const desktop = getDesktopAPI();
    if (!desktop?.fs?.pickDirectory || this._pickingDirectory) {
      return;
    }
    this._pickingDirectory = true;
    desktop.fs
      .pickDirectory({
        title: this._directoryPickerTitle,
        defaultPath: this._directory[0] || undefined,
        buttonLabel: 'Select Folder'
      })
      .then((directory) => {
        if (directory) {
          this._directory[0] = directory;
        }
      })
      .finally(() => {
        this._pickingDirectory = false;
      });
  }
}
