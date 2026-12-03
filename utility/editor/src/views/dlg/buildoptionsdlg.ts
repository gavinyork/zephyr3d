import { ImGui } from '@zephyr3d/imgui';
import { DialogRenderer } from '../../components/modal';
import type { ProjectBuildOptions } from '../../core/services/project';

/**
 * Options of a build, asked for before Build Project and kept per project. New options belong
 * here, so Build Project and Build and Upload to R2 both get them.
 */
export class DlgBuildOptions extends DialogRenderer<ProjectBuildOptions | null> {
  private readonly _minify: [boolean];
  private readonly _confirmLabel: string;

  /**
   * @param options - The options the project has
   * @param confirmLabel - Label of the button that accepts them: "Build" when a build follows
   * @returns The options chosen, or null when cancelled
   */
  static async edit(options: ProjectBuildOptions, confirmLabel = 'Build') {
    return new DlgBuildOptions(options, confirmLabel).showModal();
  }

  constructor(options: ProjectBuildOptions, confirmLabel: string) {
    super('Build Options##BuildOptions', 440, 0, true, true);
    this._minify = [!!options.minify];
    this._confirmLabel = confirmLabel;
  }

  doRender(): void {
    ImGui.Checkbox('Minify JavaScript', this._minify);
    ImGui.TextDisabled('Much smaller scripts to download. The first minified build of a');
    ImGui.TextDisabled('project takes a while longer; later builds reuse what was minified.');
    ImGui.Separator();
    if (ImGui.Button(this._confirmLabel)) {
      this.close({ minify: this._minify[0] });
    }
    ImGui.SameLine();
    if (ImGui.Button('Cancel')) {
      this.close(null);
    }
  }
}
