import { ImGui } from '@zephyr3d/imgui';
import { DialogRenderer } from '../../components/modal';
import { DlgMessageBoxEx } from './messageexdlg';
import { AssetFile, assetEditorTitle } from '../../core/services/assetfiles';
import { ProjectService } from '../../core/services/project';
import { PrimitiveEditor } from '../../components/primitiveeditor';

export class DlgShapeEditor extends DialogRenderer<void> {
  private readonly editor: PrimitiveEditor;
  private readonly file: AssetFile;
  constructor(id: string, width: number, height: number, path: string) {
    super(id, width, height, false, false, false, false);
    this.file = AssetFile.open(path);
    this.file.onMoved = (path) => {
      this.id = assetEditorTitle(path);
    };
    this.editor = new PrimitiveEditor(id);
  }
  public static async editPrimitive(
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
      return new DlgShapeEditor(title, width, height, path).show();
    }
  }
  public async show(): Promise<void> {
    const exists = await ProjectService.VFS.exists(this.file.path);
    if (exists) {
      const stat = await ProjectService.VFS.stat(this.file.path);
      if (stat.isFile) {
        await this.editor.init(this.file.path);
      }
    } else {
      await this.editor.init(this.file.path);
    }
    super.show();
    this.editor.open();
  }
  close(): void {
    this.file.dispose();
    this.editor.close();
    super.close();
  }
  public doRender(): void {
    if (
      ImGui.BeginChild(
        'ShapeEditorContainer',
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
        DlgMessageBoxEx.messageBoxEx('##SaveShape', 'Primitive has changed, do you want to save it?', [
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
            // Restore shape state
            this.editor.restoreState();
            this.close();
          }
        });
      } else {
        this.close();
      }
    }
  }
}
