import type { AudioCompression, AudioImportSettings, AudioQuality } from '@zephyr3d/scene';
import { getOpusBitrate } from '@zephyr3d/scene';
import { ImGui } from '@zephyr3d/imgui';
import { DialogRenderer } from '../../components/modal';
import { changeAudioSettings, getAudioSettings } from '../../core/services/audiosettings';
import type { DerivedAssetStatus } from '../../core/services/derivedassets';
import { DerivedAssetService } from '../../core/services/derivedassets';
import { ProjectService } from '../../core/services/project';
import { formatBytes, probeAudioFormat } from '../../helpers/audioinfo';
import { DlgMessage } from './messagedlg';

const COMPRESSIONS: { value: AudioCompression; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'opus', label: 'Ogg Opus' }
];
const kbps = (quality: AudioQuality, channels: 1 | 2) => getOpusBitrate(quality, channels) / 1000;
const QUALITIES: { value: AudioQuality; label: string }[] = (
  [
    ['low', 'Low'],
    ['normal', 'Normal'],
    ['high', 'High']
  ] as const
).map(([value, label]) => ({
  value,
  label: `${label} (${kbps(value, 2)} kbps stereo, ${kbps(value, 1)} mono)`
}));
const CHANNELS: { value: AudioImportSettings['channels']; label: string }[] = [
  { value: 'auto', label: 'As in the file' },
  { value: 'mono', label: 'Mono' }
];

/**
 * Edits the `.zmeta` import settings of one or more audio files. Like the texture settings dialog, a batch
 * edit writes back only the fields changed.
 */
export class DlgAudioSettings extends DialogRenderer<boolean> {
  private readonly _paths: string[];
  private _edited: AudioImportSettings | null = null;
  private readonly _changes: Partial<AudioImportSettings> = {};
  private _saving = false;
  private _status: DerivedAssetStatus | null = null;
  private _statusTime = 0;
  /** Format of the file, if there is one only */
  private _codec = '';

  static async editAudioSettings(paths: string[]) {
    return new DlgAudioSettings(paths).showModal();
  }

  private constructor(paths: string[]) {
    super('Audio Settings##AudioSettingsDlg', 440, 0);
    this._paths = paths;
    getAudioSettings(paths[0]).then(
      (settings) => (this._edited = settings),
      (err) => {
        DlgMessage.messageBox('Error', `Failed to read audio settings: ${err}`);
        this.close(false);
      }
    );
    if (paths.length === 1) {
      ProjectService.VFS.readFile(paths[0], { encoding: 'binary' }).then(
        (data) => (this._codec = probeAudioFormat(data as ArrayBuffer)?.codec ?? ''),
        () => {}
      );
    }
  }
  private combo<K extends keyof AudioImportSettings>(
    label: string,
    key: K,
    items: { value: AudioImportSettings[K]; label: string }[]
  ) {
    const index = [
      Math.max(
        0,
        items.findIndex((item) => item.value === this._edited![key])
      )
    ] as [number];
    if (
      ImGui.Combo(
        label,
        index,
        items.map((item) => item.label)
      )
    ) {
      this._edited![key] = items[index[0]].value;
      this._changes[key] = items[index[0]].value;
    }
  }

  doRender(): void {
    if (!this._edited) {
      ImGui.Text('Loading...');
      return;
    }
    if (this._paths.length === 1) {
      ImGui.TextUnformatted(this._paths[0]);
    } else {
      ImGui.TextUnformatted(`${this._paths.length} audio files, showing ${this._paths[0]}`);
      ImGui.TextDisabled('Only the fields you change are applied to every file.');
    }
    ImGui.Separator();
    this.combo('Compression', 'compression', COMPRESSIONS);
    if (this._edited.compression !== 'none') {
      this.combo('Quality', 'quality', QUALITIES);
      this.combo('Channels', 'channels', CHANNELS);
      ImGui.TextDisabled('Builds ship a compressed copy; the file itself is not changed.');
      ImGui.TextDisabled('The copy is exactly as long, so cues and loops stay where they are.');
      if (this._edited.channels === 'mono') {
        ImGui.TextDisabled('3D sounds are heard in mono anyway: this saves space for them.');
      }
      if (this._codec === 'Opus') {
        ImGui.TextDisabled('This file is Opus already: it ships as it is.');
      } else if (this._codec === 'MP3' || this._codec === 'Vorbis') {
        ImGui.TextDisabled(`This file is ${this._codec}: compressing it once more loses some quality.`);
        ImGui.TextDisabled('Use the uncompressed original (WAV or FLAC) if you have it.');
      }
    }
    this.renderStatus();
    ImGui.Separator();
    if (this._saving) {
      ImGui.TextDisabled('Saving...');
      return;
    }
    if (ImGui.Button('OK')) {
      void this.save();
    }
    ImGui.SameLine();
    if (ImGui.Button('Cancel')) {
      this.close(false);
    }
  }
  /** Compressed copy of the first file, with the settings saved; refreshed about once a second */
  private renderStatus() {
    const now = performance.now();
    if (now - this._statusTime > 1000) {
      this._statusTime = now;
      DerivedAssetService.getStatus(this._paths[0]).then(
        (status) => (this._status = status),
        () => (this._status = null)
      );
    }
    const status = this._status;
    if (!status || (status.state === 'uncompressed' && this._edited!.compression === 'none')) {
      return;
    }
    ImGui.Separator();
    switch (status.state) {
      case 'ready': {
        const { sourceSize = 0, derivedSize = 0 } = status;
        const percent =
          sourceSize > 0 ? ` (${Math.max(1, Math.round((derivedSize / sourceSize) * 100))}%)` : '';
        ImGui.TextDisabled(
          `As saved: ${formatBytes(sourceSize)} -> ${formatBytes(derivedSize)}${percent}. Compare them in Audio Preview.`
        );
        break;
      }
      case 'pending':
        ImGui.TextDisabled('As saved: being compressed');
        break;
      case 'failed':
        ImGui.TextColored(new ImGui.ImVec4(0.9, 0.35, 0.3, 1), `Compressing failed: ${status.error ?? ''}`);
        break;
      case 'uncompressed':
        ImGui.TextDisabled(
          status.sourceOnly
            ? `As saved: ships as it is, ${formatBytes(status.sourceSize ?? 0)}; a compressed copy would be no better`
            : `As saved: not compressed, ${formatBytes(status.sourceSize ?? 0)}`
        );
        break;
    }
  }
  private async save() {
    if (Object.keys(this._changes).length === 0) {
      this.close(false);
      return;
    }
    this._saving = true;
    try {
      for (const path of this._paths) {
        await changeAudioSettings(path, this._changes);
      }
      this.close(true);
    } catch (err) {
      this._saving = false;
      DlgMessage.messageBox('Error', `Failed to save audio settings: ${err}`);
    }
  }
}
