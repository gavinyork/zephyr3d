import { ImGui } from '@zephyr3d/imgui';
import { DialogRenderer } from '../../components/modal';
import { DlgMessageBoxEx } from './messageexdlg';
import { AssetFile, assetEditorTitle } from '../../core/services/assetfiles';
import { ProjectService } from '../../core/services/project';
import { MaterialFunctionEditor } from '../../components/blueprint/material/func';

export class DlgMaterialFunctionEditor extends DialogRenderer<void> {
  private static _focusedInstance: DlgMaterialFunctionEditor | null = null;
  private readonly editor: MaterialFunctionEditor;
  private readonly file: AssetFile;
  constructor(id: string, width: number, height: number, path: string) {
    super(id, width, height, false, false, false, false);
    this.file = AssetFile.open(path);
    this.file.onMoved = (path) => {
      this.id = assetEditorTitle(path);
    };
    this.editor = new MaterialFunctionEditor(id);
  }
  public static async editMaterialFunction(
    title: string,
    path: string,
    width?: number,
    height?: number
  ): Promise<void> {
    const existing = DialogRenderer.findModeless(title);
    if (existing >= 0) {
      ImGui.SetWindowFocus(title);
      return DialogRenderer.getModeless(existing).promise;
    } else {
      return new DlgMaterialFunctionEditor(title, width, height, path).show();
    }
  }
  public async show(): Promise<void> {
    const exists = await ProjectService.VFS.exists(this.file.path);
    if (exists) {
      const stat = await ProjectService.VFS.stat(this.file.path);
      if (stat.isFile) {
        this.editor.load(this.file.path);
      }
    }
    super.show();
    this.editor.open();
  }
  close(): void {
    this.file.dispose();
    if (DlgMaterialFunctionEditor._focusedInstance === this) {
      DlgMaterialFunctionEditor._focusedInstance = null;
    }
    this.editor.close();
    super.close();
  }
  public static duplicateFocusedSelection() {
    return this._focusedInstance?.editor.duplicateActiveSelection() ?? false;
  }
  public doRender(): void {
    const focused = ImGui.IsWindowFocused(ImGui.FocusedFlags.RootAndChildWindows);
    if (focused) {
      DlgMaterialFunctionEditor._focusedInstance = this;
    } else if (DlgMaterialFunctionEditor._focusedInstance === this) {
      DlgMaterialFunctionEditor._focusedInstance = null;
    }
    if (
      ImGui.BeginChild(
        'NodeEditorContainer',
        new ImGui.ImVec2(0, -ImGui.GetFrameHeightWithSpacing()),
        false,
        ImGui.WindowFlags.NoScrollbar | ImGui.WindowFlags.NoScrollWithMouse
      )
    ) {
      this.editor.render();
    }
    ImGui.EndChild();
    if (ImGui.Button('Save')) {
      this.editor.save(this.file);
    }
    ImGui.SameLine();
    if (ImGui.Button('Close')) {
      if (!this.editor.saved) {
        DlgMessageBoxEx.messageBoxEx(
          '##SaveMaterialFunction',
          'Material function has changed, do you want to save it?',
          ['Yes', 'No', 'Cancel']
        ).then((value) => {
          if (value === 'Yes') {
            this.editor.save(this.file).then((saved) => {
              if (saved) {
                this.close();
              }
            });
          } else if (value === 'No') {
            this.close();
          }
        });
      } else {
        this.close();
      }
    }
  }
}
