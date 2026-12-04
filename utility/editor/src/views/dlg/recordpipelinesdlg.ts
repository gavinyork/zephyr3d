import { ImGui } from '@zephyr3d/imgui';
import type { Nullable } from '@zephyr3d/base';
import type { DeviceProfile } from '@zephyr3d/device';
import { DialogRenderer } from '../../components/modal';
import type { PipelineRecordingOptions } from '../../core/services/project';
import { DEVICE_PROFILE_CAPTURE_SCRIPT, parseDeviceProfile } from '../../core/services/pipelinecache';

/** What Record Pipelines records under */
export type PipelineRecordingChoice = {
  /** The options to keep in the project */
  options: PipelineRecordingOptions;
  /** The profile the preview stands in for, null for this browser as it is */
  profile: Nullable<DeviceProfile>;
};

type AdapterProfile = { features: string[]; limits: Record<string, number> };

/**
 * Asked before Record Pipelines: the browser the preview records the pipelines of. This one as
 * it is, or another one, stood in for by restricting this one to the features and limits of its
 * device profile.
 */
export class DlgRecordPipelines extends DialogRenderer<PipelineRecordingChoice | null> {
  private readonly _profiles: DeviceProfile[];
  /** Index in the device list: 0 for this browser, then the profiles */
  private readonly _selected: [number];
  private _status: string;
  private _adapter: Nullable<AdapterProfile>;

  /**
   * @param options - The options the project has
   * @returns What to record under, or null when cancelled
   */
  static async choose(options: PipelineRecordingOptions) {
    return new DlgRecordPipelines(options).showModal();
  }

  constructor(options: PipelineRecordingOptions) {
    super('Record Pipelines##RecordPipelines', 560, 0, true, true);
    this._profiles = (options.profiles ?? [])
      .map((profile) => parseDeviceProfile(profile))
      .filter((profile): profile is DeviceProfile => !!profile);
    const index = this._profiles.findIndex((profile) => profile.name === options.profile);
    this._selected = [index + 1];
    this._status = '';
    this._adapter = null;
    void this.readAdapter();
  }

  doRender(): void {
    const labels = ['This browser', ...this._profiles.map((profile) => profile.name)];
    ImGui.SetNextItemWidth(260);
    ImGui.Combo('Device', this._selected, labels);
    ImGui.SameLine();
    if (ImGui.Button('Import from Clipboard')) {
      void this.importProfile();
    }
    const profile = this.selectedProfile();
    if (profile) {
      ImGui.SameLine();
      if (ImGui.Button('Remove')) {
        this._profiles.splice(this._selected[0] - 1, 1);
        this._selected[0] = 0;
        this._status = `Removed ${profile.name}`;
      }
    }
    // Wrapped at the edge of the dialog
    ImGui.PushTextWrapPos(0);
    if (profile) {
      for (const line of this.describe(profile)) {
        ImGui.TextWrapped(line);
      }
    } else {
      ImGui.TextDisabled('Records the pipelines this browser uses.');
    }
    ImGui.Separator();
    ImGui.TextDisabled(
      'To record those of another browser (WebGPU only): open a page of it with WebGPU, such as a ' +
        'published build, run the capture script in its console (F12), then Import from Clipboard. ' +
        'The preview then has only the features and limits that browser has, and takes its paths.'
    );
    ImGui.PopTextWrapPos();
    if (ImGui.Button('Copy Capture Script')) {
      void navigator.clipboard.writeText(DEVICE_PROFILE_CAPTURE_SCRIPT).then(
        () => (this._status = 'Capture script copied'),
        (err) => (this._status = `Copying failed: ${err}`)
      );
    }
    if (this._status) {
      ImGui.SameLine();
      ImGui.TextDisabled(this._status);
    }
    ImGui.Separator();
    if (ImGui.Button('Record')) {
      const chosen = this.selectedProfile();
      this.close({
        options: { profiles: this._profiles, profile: chosen?.name },
        profile: chosen
      });
    }
    ImGui.SameLine();
    if (ImGui.Button('Cancel')) {
      this.close(null);
    }
  }

  private selectedProfile() {
    return this._selected[0] > 0 ? (this._profiles[this._selected[0] - 1] ?? null) : null;
  }

  /** How the profile differs from this browser */
  private describe(profile: DeviceProfile) {
    const adapter = this._adapter;
    const features = profile.features ?? [];
    if (!adapter) {
      return [`${features.length} features.`];
    }
    const lines: string[] = [];
    const missing = adapter.features.filter((feature) => !features.includes(feature));
    lines.push(
      missing.length > 0 ? `Lacks features: ${missing.join(', ')}` : 'Has every feature this browser has.'
    );
    const lower = Object.entries(profile.limits ?? {})
      .filter(([name, value]) => {
        const here = adapter.limits[name];
        return here !== undefined && (name.startsWith('min') ? value > here : value < here);
      })
      .map(([name, value]) => `${name} ${value} (here ${adapter.limits[name]})`);
    if (lower.length > 0) {
      lines.push(`Lower limits: ${lower.join(', ')}`);
    }
    const extra = features.filter((feature) => !adapter.features.includes(feature));
    if (extra.length > 0) {
      lines.push(
        `Has features this browser lacks, which its pipelines cannot be recorded with: ${extra.join(', ')}`
      );
    }
    return lines;
  }

  private async importProfile() {
    try {
      const profile = parseDeviceProfile(await navigator.clipboard.readText());
      if (!profile) {
        this._status = 'The clipboard holds no device profile';
        return;
      }
      // A profile of the same name is replaced
      const index = this._profiles.findIndex((other) => other.name === profile.name);
      if (index >= 0) {
        this._profiles[index] = profile;
      } else {
        this._profiles.push(profile);
      }
      this._selected[0] = (index >= 0 ? index : this._profiles.length - 1) + 1;
      this._status = `Imported ${profile.name}`;
    } catch (err) {
      this._status = `Reading the clipboard failed: ${err}`;
    }
  }

  /** The features and limits of this browser, to compare the profiles to */
  private async readAdapter() {
    try {
      const adapter = await navigator.gpu?.requestAdapter();
      if (adapter) {
        const limits: Record<string, number> = {};
        const supported = adapter.limits as unknown as Record<string, unknown>;
        for (const name in supported) {
          if (typeof supported[name] === 'number') {
            limits[name] = supported[name];
          }
        }
        this._adapter = { features: [...adapter.features], limits };
      }
    } catch {
      // Compared by feature count only
    }
  }
}
