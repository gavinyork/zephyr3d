import { ImGui } from '@zephyr3d/imgui';
import { DialogRenderer } from '../../components/modal';
import { customTextInput } from '../../components/textinput';
import { ProjectService } from '../../core/services/project';
import type { SoundPackSettings } from '../../core/services/soundpack';
import { findSoundPackConflicts, getSoundPackPaths, packSoundBank } from '../../core/services/soundpack';
import { DEFAULT_PACK_GAP, DEFAULT_PACK_SAMPLE_RATE, getCueNames } from '../../helpers/audiopack';
import { DlgMessage } from './messagedlg';
import { DlgMessageBoxEx } from './messageexdlg';
import { DlgProgress } from './progressdlg';

const SAMPLE_RATES = [22050, 32000, 44100, 48000];
const ERROR_COLOR = new ImGui.ImVec4(1, 0.5, 0.4, 1);

/** Asks how to pack audio files into a sound bank, and does it */
export class DlgPackSoundBank extends DialogRenderer<string | null> {
  private readonly _paths: string[];
  private readonly _bank: [string];
  private _rate: number;
  private readonly _gap: [number];
  private readonly _compress: [boolean] = [false];
  private _busy = false;

  /**
   * Shows the dialog for some audio files
   * @returns Path of the sound bank made, null if the user cancelled or it failed
   */
  static async pack(paths: readonly string[]): Promise<string | null> {
    return new DlgPackSoundBank([...paths].sort()).showModal();
  }

  private constructor(paths: string[]) {
    super('Pack Into Sound Bank##PackSoundBank', 520, 0, true, true);
    this._paths = paths;
    const vfs = ProjectService.VFS;
    this._bank = [vfs.join(vfs.dirname(paths[0]), `sounds`)];
    this._rate = DEFAULT_PACK_SAMPLE_RATE;
    this._gap = [DEFAULT_PACK_GAP * 1000];
  }
  private get settings(): SoundPackSettings {
    return {
      sampleRate: this._rate,
      gap: Math.max(0, this._gap[0]) / 1000,
      compress: this._compress[0]
    };
  }
  private get pathError() {
    const path = this._bank[0].trim();
    return !path.startsWith('/assets/') || path.endsWith('/') ? 'Choose a path under /assets' : '';
  }

  private async run() {
    const { bank, audio } = getSoundPackPaths(this._bank[0].trim());
    const conflicts = await findSoundPackConflicts(bank);
    if (conflicts.length > 0) {
      const answer = await DlgMessageBoxEx.messageBoxEx(
        'Replace Files##PackSoundBankReplace',
        `These files are there already:\n\n${conflicts.join('\n')}\n\nReplace them?`,
        ['Replace', 'Cancel'],
        420
      );
      if (answer !== 'Replace') {
        return;
      }
    }
    const progress = new DlgProgress('Pack Into Sound Bank##PackSoundBankProgress', 320);
    progress.setMessage(`Making ${audio}`);
    void progress.showModal();
    try {
      await packSoundBank(this._paths, bank, this.settings, (done, total) =>
        progress.setProgress(done, total)
      );
    } finally {
      progress.close();
    }
    this.close(bank);
  }

  doRender(): void {
    const vfs = ProjectService.VFS;
    const names = getCueNames(this._paths);
    ImGui.TextWrapped(
      `The ${this._paths.length} files are put one after another into one audio file, with a sound bank that has a cue for each.`
    );
    // A row for the header and one for each file, up to 8; long names are cut at their column
    const listHeight = (Math.min(this._paths.length, 8) + 1) * ImGui.GetTextLineHeightWithSpacing() + 8;
    const flags =
      ImGui.TableFlags.Resizable |
      ImGui.TableFlags.RowBg |
      ImGui.TableFlags.BordersOuter |
      ImGui.TableFlags.BordersInnerV |
      ImGui.TableFlags.ScrollY;
    if (ImGui.BeginTable('##PackFiles', 2, flags, new ImGui.ImVec2(0, listHeight))) {
      ImGui.TableSetupScrollFreeze(0, 1);
      ImGui.TableSetupColumn('Cue', ImGui.TableColumnFlags.WidthStretch);
      ImGui.TableSetupColumn('File', ImGui.TableColumnFlags.WidthStretch);
      ImGui.TableHeadersRow();
      this._paths.forEach((path, i) => {
        ImGui.TableNextRow();
        ImGui.TableNextColumn();
        ImGui.Text(names[i]);
        if (ImGui.IsItemHovered()) {
          ImGui.SetTooltip(names[i]);
        }
        ImGui.TableNextColumn();
        ImGui.TextDisabled(vfs.basename(path));
        if (ImGui.IsItemHovered()) {
          ImGui.SetTooltip(path);
        }
      });
      ImGui.EndTable();
    }
    const label = (text: string, tooltip: string) => {
      ImGui.AlignTextToFramePadding();
      ImGui.Text(text);
      if (ImGui.IsItemHovered()) {
        ImGui.SetTooltip(tooltip);
      }
      ImGui.SameLine(120);
      ImGui.SetNextItemWidth(ImGui.GetContentRegionAvail().x);
    };
    label('Sound bank', 'Path of the sound bank made; the audio file is beside it, of the same name, as WAV');
    customTextInput('##PackPath', this._bank, '/assets/...', 0, ImGui.GetContentRegionAvail().x);
    const error = this.pathError;
    if (error) {
      ImGui.SetCursorPosX(120);
      ImGui.TextColored(ERROR_COLOR, error);
    } else {
      const { bank, audio } = getSoundPackPaths(this._bank[0].trim());
      ImGui.SetCursorPosX(120);
      ImGui.TextDisabled(`${vfs.basename(bank)} and ${vfs.basename(audio)}`);
    }
    label('Sample rate', 'Samples per second of the audio file made; the files are converted to it');
    const rate = [SAMPLE_RATES.indexOf(this._rate)] as [number];
    if (
      ImGui.Combo(
        '##PackRate',
        rate,
        SAMPLE_RATES.map((r) => `${r} Hz`)
      )
    ) {
      this._rate = SAMPLE_RATES[rate[0]];
    }
    label('Gap', 'Silence between two sounds, so that compressing the file does not blend their edges');
    ImGui.DragFloat('##PackGap', this._gap, 1, 0, 1000, '%.0f ms');
    label('Compress', 'Changed later in the Audio Settings of the audio file');
    ImGui.Checkbox('As Ogg Opus in builds', this._compress);
    ImGui.Separator();
    const disabled = this._busy || !!error;
    if (disabled) {
      ImGui.PushStyleVar(ImGui.StyleVar.Alpha, 0.5);
    }
    if (ImGui.Button('Pack') && !disabled) {
      this._busy = true;
      this.run()
        .catch((err) =>
          DlgMessage.messageBox('Pack Into Sound Bank', err instanceof Error ? err.message : `${err}`)
        )
        .finally(() => (this._busy = false));
    }
    if (disabled) {
      ImGui.PopStyleVar();
    }
    ImGui.SameLine();
    if (ImGui.Button('Cancel') && !this._busy) {
      this.close(null);
    }
  }
}
