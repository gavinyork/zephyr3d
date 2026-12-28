import { ImGui } from '@zephyr3d/imgui';
import { DialogRenderer } from '../../components/modal';
import { PBRMaterialEditor } from '../../components/blueprint/material/pbr';
import { DlgMessageBoxEx } from './messageexdlg';
import { AssetFile, assetEditorTitle } from '../../core/services/assetfiles';
import { ProjectService } from '../../core/services/project';
import type { GenericConstructor } from '@zephyr3d/base';
import type { MeshMaterial } from '@zephyr3d/scene';

export class DlgPBRMaterialEditor extends DialogRenderer<void> {
  private static _focusedInstance: DlgPBRMaterialEditor | null = null;
  private readonly editor: PBRMaterialEditor;
  private readonly file: AssetFile;
  private type: GenericConstructor<MeshMaterial>;
  private _showPreview: boolean;
  constructor(
    id: string,
    width: number,
    height: number,
    outputName: string,
    type: GenericConstructor<MeshMaterial>,
    path: string
  ) {
    super(id, width, height, false, false, false, false);
    this.file = type ? AssetFile.create(path) : AssetFile.open(path);
    this.file.onMoved = (path) => {
      this.id = assetEditorTitle(path);
    };
    this.type = type;
    this.editor = new PBRMaterialEditor(id, outputName);
    this._showPreview = true;
  }
  public static async editPBRMaterial(
    title: string,
    outptuName: string,
    type: GenericConstructor<MeshMaterial>,
    path: string,
    width?: number,
    height?: number
  ): Promise<void> {
    const existing = DialogRenderer.findModeless(title);
    if (existing >= 0) {
      ImGui.SetWindowFocus(title);
      return DialogRenderer.getModeless(existing).promise;
    } else {
      return new DlgPBRMaterialEditor(title, width, height, outptuName, type, path).show();
    }
  }
  public async show(): Promise<void> {
    if (this.type) {
      await this.editor.init(this.file.path, this.type);
    } else if (await ProjectService.VFS.exists(this.file.path)) {
      const stat = await ProjectService.VFS.stat(this.file.path);
      if (stat.isFile) {
        await this.editor.init(this.file.path);
      }
    }
    super.show();
    this.editor.open();
  }
  close(): void {
    this.file.dispose();
    if (DlgPBRMaterialEditor._focusedInstance === this) {
      DlgPBRMaterialEditor._focusedInstance = null;
    }
    this.editor.close();
    super.close();
  }
  public static duplicateFocusedSelection() {
    return this._focusedInstance?.editor.duplicateActiveSelection() ?? false;
  }
  public doRender(): void {
    const io = ImGui.GetIO();
    const focused = ImGui.IsWindowFocused(ImGui.FocusedFlags.RootAndChildWindows);
    if (focused) {
      DlgPBRMaterialEditor._focusedInstance = this;
    } else if (DlgPBRMaterialEditor._focusedInstance === this) {
      DlgPBRMaterialEditor._focusedInstance = null;
    }
    const cmdDown = io.KeyCtrl || io.KeySuper;
    if (focused && cmdDown && ImGui.IsKeyPressed(ImGui.GetKeyIndex(ImGui.Key.Z)) && this.editor.canUndo()) {
      this.editor.undo();
    } else if (
      focused &&
      cmdDown &&
      ImGui.IsKeyPressed(ImGui.GetKeyIndex(ImGui.Key.Y)) &&
      this.editor.canRedo()
    ) {
      this.editor.redo();
    }
    const showPreview = [this._showPreview] as [boolean];
    if (ImGui.Checkbox('Show Preview', showPreview)) {
      this._showPreview = showPreview[0];
    }
    if (
      ImGui.BeginChild(
        'NodeEditorContainer',
        new ImGui.ImVec2(0, -ImGui.GetFrameHeightWithSpacing()),
        false,
        ImGui.WindowFlags.NoScrollbar | ImGui.WindowFlags.NoScrollWithMouse
      )
    ) {
      this.editor.render(this._showPreview);
    }
    ImGui.EndChild();
    if (ImGui.Button('Save')) {
      this.editor.save(this.file);
    }
    ImGui.SameLine();
    if (ImGui.Button('Close')) {
      if (!this.editor.saved) {
        DlgMessageBoxEx.messageBoxEx('##SaveMaterial', 'Material has changed, do you want to save it?', [
          'Yes',
          'No',
          'Cancel'
        ]).then((value) => {
          if (value === 'Yes') {
            this.editor.save(this.file).then((saved) => {
              if (saved) {
                this.close();
              }
            });
          } else if (value === 'No') {
            // Restore material state
            this.editor.restoreState().then(() => {
              this.close();
            });
          }
        });
      } else {
        this.close();
      }
    }
  }
}
