import type { GenericConstructor, Interpolator, VFS } from '@zephyr3d/base';
import type { MeshMaterial, SharedModel } from '@zephyr3d/scene';
import { DlgCurveEditor } from './curveeditordlg';
import { DlgMessage } from './messagedlg';
import { DlgPromptName } from './promptnamedlg';
import { DlgRampTextureCreator } from './ramptexturedlg';
import { DlgRename } from './renamedlg';
import { DlgSelectAnimation } from './selectanimationdlg';
import { DlgMessageBoxEx } from './messageexdlg';
import { DlgEditColorTrack } from './editcolortrackdlg';
import { DlgOpen } from './opendlg';
import type { ProjectInfo, ProjectSettings } from '../../core/services/project';
import { DlgSaveFile } from './savefiledlg';
import { DlgOpenFile } from './openfiledlg';
import { DlgProjectSettings } from './projectsettingsdlg';
import type { ImGui } from '@zephyr3d/imgui';
import { DlgPBRMaterialEditor } from './materialeditor';
import { DlgMaterialInstanceEditor } from './materialinstanceeditor';
import { DlgImport } from './importdlg';
import { DlgMaterialFunctionEditor } from './materialfunceditor';
import { DlgImportOptions } from './importoptionsdlg';
import { DlgOpenFolder } from './openfolderdlg';
import {
  DlgCreateProject,
  type CreateProjectResult,
  type CreateProjectTemplateChoice
} from './createprojectdlg';
import { DlgShapeEditor } from './shapeeditordlg';
import { DlgUIEditor } from './uieditor';
import { DlgAtlasEditor } from './atlaseditor';
import { DlgLanguageEditor } from './languageeditor';
import { DlgSoundBankEditor } from './soundbankeditor';
import { SessionDialog, ensureSessionsSaved } from './sessiondialog';
import { ProjectService } from '../../core/services/project';
import { assetEditorTitle, currentAssetPath } from '../../core/services/assetfiles';

export class Dialog {
  public static messageBox(title: string, message: string, width?: number, height?: number) {
    return DlgMessage.messageBox(title, message, width, height ?? 0);
  }
  public static async messageBoxEx(
    title: string,
    message: string,
    buttons?: string[],
    width?: number,
    height?: number,
    mask?: boolean,
    color?: ImGui.ImVec4,
    icon?: string
  ) {
    return DlgMessageBoxEx.messageBoxEx(
      title,
      message,
      buttons,
      width,
      height ?? 0,
      mask ?? true,
      color,
      icon
    );
  }
  public static async promptImportOptions(
    title: string,
    vfs: VFS,
    models: SharedModel[],
    names: string[],
    width?: number,
    height?: number
  ) {
    return DlgImportOptions.promptImportOptions(title, vfs, models, names, width, height);
  }
  public static async promptImport(title: string, vfs: VFS, width?: number, height?: number) {
    return DlgImport.promptImport(`${title}##Dialog`, vfs, width, height);
  }
  public static async editShape(title: string, path: string, width?: number, height?: number) {
    path = currentAssetPath(path);
    title = assetEditorTitle(path, title);
    return DlgShapeEditor.editPrimitive(title, path, width, height);
  }
  public static async editMaterial(
    title: string,
    outputName: string,
    type: GenericConstructor<MeshMaterial>,
    path: string,
    width?: number,
    height?: number
  ) {
    if (path) {
      // A new one is not at the path of an asset that was moved away
      path = type ? path : currentAssetPath(path);
      title = assetEditorTitle(path, title);
      try {
        if (!type && (await ProjectService.VFS.exists(path))) {
          const stat = await ProjectService.VFS.stat(path);
          if (stat.isFile) {
            const content = JSON.parse(
              (await ProjectService.VFS.readFile(path, { encoding: 'utf8' })) as string
            ) as { type?: string };
            if (content.type === 'PBRBluePrintMaterialInstance') {
              return DlgMaterialInstanceEditor.editMaterialInstance(title, path, width, height);
            }
          }
        }
      } catch {
        // Fall back to the graph editor if the file is not a material json yet.
      }
    }
    return DlgPBRMaterialEditor.editPBRMaterial(title, outputName, type, path, width, height);
  }
  public static async editMaterialFunction(title: string, path: string, width?: number, height?: number) {
    path = currentAssetPath(path);
    title = assetEditorTitle(path, title);
    return DlgMaterialFunctionEditor.editMaterialFunction(title, path, width, height);
  }
  public static async editUI(path: string, width?: number, height?: number) {
    return DlgUIEditor.editUI(currentAssetPath(path), width, height);
  }
  public static async editImageAtlas(path: string, width?: number, height?: number) {
    return DlgAtlasEditor.editAtlas(currentAssetPath(path), width, height);
  }
  public static async editSoundBank(path: string, width?: number, height?: number) {
    return DlgSoundBankEditor.editSoundBank(currentAssetPath(path), width, height);
  }
  /** Edits the languages of the project, with one of them shown by its file, or one of the texts by its key */
  public static async editLanguages(path?: string, key?: string) {
    return DlgLanguageEditor.editLanguages(path, key);
  }
  /**
   * Asks whether to save user interfaces, languages and image atlases with changes. Returns false if the
   * user cancels.
   */
  public static async ensureAssetsSaved() {
    return ensureSessionsSaved();
  }
  /** Gives a key to the window that edits an asset and has the focus. Returns whether it was used. */
  public static handleAssetEditorKey(ev: KeyboardEvent) {
    return SessionDialog.handleKey(ev);
  }
  public static duplicateFocusedBlueprintSelection() {
    return (
      DlgPBRMaterialEditor.duplicateFocusedSelection() ||
      DlgMaterialFunctionEditor.duplicateFocusedSelection()
    );
  }
  public static async editProjectSettings(
    title: string,
    vfs: VFS,
    projectInfo: ProjectInfo,
    projectSettings: ProjectSettings,
    width?: number
  ) {
    return DlgProjectSettings.editProjectSettings(title, vfs, projectInfo, projectSettings, width);
  }
  public static async saveFile(
    title: string,
    vfs: VFS,
    rootDir: string,
    filter: string,
    width: number,
    height: number,
    defaultName?: string
  ): Promise<string | null> {
    return DlgSaveFile.saveFile(title, vfs, rootDir, filter, width, height, defaultName);
  }
  public static async openFile(
    title: string,
    vfs: VFS,
    rootDir: string,
    filter: string | null,
    multi: boolean,
    width: number,
    height: number
  ) {
    return DlgOpenFile.openFile(title, vfs, rootDir, filter, multi, width, height);
  }
  public static async openFolder(
    title: string,
    vfs: VFS,
    rootDir: string,
    multi: boolean,
    width: number,
    height: number
  ) {
    return DlgOpenFolder.openFolder(title, vfs, rootDir, multi, width, height);
  }
  public static async openFromList(
    title: string,
    names: string[],
    ids: string[],
    extraActionLabel?: string,
    width?: number,
    height?: number
  ): Promise<string> {
    return DlgOpen.openFromList(title, names, ids, extraActionLabel, width, height);
  }
  public static async promptName(
    title: string,
    hint?: string,
    defaultName?: string,
    width?: number
  ): Promise<string> {
    return DlgPromptName.promptName(title, hint, defaultName, width);
  }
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
    return DlgCreateProject.createProject(
      title,
      defaultName,
      defaultDirectory,
      directoryPlaceholder,
      directoryPickerTitle,
      confirmLabel,
      width,
      templates
    );
  }
  public static async rename(title: string, name: string, width?: number): Promise<string> {
    return DlgRename.rename(title, name, width);
  }
  public static async editCurve(
    title: string,
    interpolator: Interpolator,
    onPreview?: (value: number[]) => void,
    width?: number,
    height?: number,
    onChange?: () => void
  ): Promise<boolean> {
    return DlgCurveEditor.editCurve(title, interpolator, onPreview, width, height, onChange);
  }
  public static editColorTrack(
    title: string,
    useAlpha: boolean,
    rgbInterpolator: Interpolator,
    alphaInterpolator: Interpolator,
    onPreview: (value: number[]) => void,
    width?: number,
    height?: number,
    onChange?: () => void
  ) {
    return DlgEditColorTrack.editColorTrack(
      title,
      useAlpha,
      rgbInterpolator,
      alphaInterpolator,
      onPreview,
      width,
      height,
      onChange
    );
  }
  public static async createRampTexture(
    title: string,
    useAlpha: boolean,
    rgbInterpolator: Interpolator,
    alphaInterpolator: Interpolator,
    width?: number,
    height?: number
  ): Promise<{ data: Uint8ClampedArray; name: string }> {
    return DlgRampTextureCreator.createRampTexture(
      title,
      useAlpha,
      rgbInterpolator,
      alphaInterpolator,
      width,
      height
    );
  }
  public static async selectAnimationAndTrack(
    title: string,
    animationNames: string[],
    width?: number
  ): Promise<{ animationName: string; trackName: string }> {
    return DlgSelectAnimation.selectAnimationAndTrack(title, animationNames, width);
  }
}
