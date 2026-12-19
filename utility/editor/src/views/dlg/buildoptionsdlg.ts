import { ImGui } from '@zephyr3d/imgui';
import { DialogRenderer } from '../../components/modal';
import type { ProjectBuildOptions } from '../../core/services/project';

/**
 * Keys the debug overlay can be toggled with: function keys the browsers do nothing with, since
 * the build does not stop a key's default action (F5 would reload the page, F12 open DevTools)
 */
export const DEBUG_OVERLAY_HOTKEYS = ['F2', 'F4', 'F8', 'F9'];

/**
 * Options of a build, asked for before Build Project and kept per project. New options belong
 * here, so Build Project and Build and Upload to R2 both get them.
 */
export class DlgBuildOptions extends DialogRenderer<ProjectBuildOptions | null> {
  private readonly _options: ProjectBuildOptions;
  private readonly _minify: [boolean];
  private readonly _debugOverlay: [boolean];
  private readonly _debugOverlayKey: [number];
  private readonly _openDistFolder: [boolean];
  private readonly _showOpenDistFolder: boolean;
  private readonly _confirmLabel: string;

  /**
   * @param options - The options the project has
   * @param confirmLabel - Label of the button that accepts them: "Build" when a build follows
   * @param showOpenDistFolder - Whether to offer opening the dist folder afterwards: for Build
   * Project where the build is written to disk
   * @returns The options chosen, or null when cancelled
   */
  static async edit(options: ProjectBuildOptions, confirmLabel = 'Build', showOpenDistFolder = false) {
    return new DlgBuildOptions(options, confirmLabel, showOpenDistFolder).showModal();
  }

  constructor(options: ProjectBuildOptions, confirmLabel: string, showOpenDistFolder: boolean) {
    super('Build Options##BuildOptions', 440, 0, true, true);
    this._options = options;
    this._minify = [!!options.minify];
    this._debugOverlay = [!!options.debugOverlayHotkey];
    this._debugOverlayKey = [Math.max(0, DEBUG_OVERLAY_HOTKEYS.indexOf(options.debugOverlayHotkey ?? ''))];
    this._openDistFolder = [options.openDistFolder ?? true];
    this._showOpenDistFolder = showOpenDistFolder;
    this._confirmLabel = confirmLabel;
  }

  doRender(): void {
    ImGui.Checkbox('Minify JavaScript', this._minify);
    ImGui.TextDisabled('Much smaller scripts to download. The first minified build of a');
    ImGui.TextDisabled('project takes a while longer; later builds reuse what was minified.');
    ImGui.Checkbox('Debug overlay on key', this._debugOverlay);
    if (this._debugOverlay[0]) {
      ImGui.SameLine();
      ImGui.SetNextItemWidth(80);
      ImGui.Combo('##DebugOverlayKey', this._debugOverlayKey, DEBUG_OVERLAY_HOTKEYS);
    }
    ImGui.TextDisabled('The key shows and hides the frame rate, CPU and GPU frame times and');
    ImGui.TextDisabled('the slowest render passes in the build. GPU times need WebGPU.');
    if (this._showOpenDistFolder) {
      ImGui.Checkbox('Open the dist folder when done', this._openDistFolder);
      ImGui.TextDisabled('The build is written to the dist folder of the project.');
    }
    ImGui.Separator();
    if (ImGui.Button(this._confirmLabel)) {
      // Options the dialog does not show this time are kept as they were
      this.close({
        ...this._options,
        minify: this._minify[0],
        debugOverlayHotkey: this._debugOverlay[0] ? DEBUG_OVERLAY_HOTKEYS[this._debugOverlayKey[0]] : '',
        ...(this._showOpenDistFolder ? { openDistFolder: this._openDistFolder[0] } : {})
      });
    }
    ImGui.SameLine();
    if (ImGui.Button('Cancel')) {
      this.close(null);
    }
  }
}
