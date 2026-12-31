import { ImGui } from '@zephyr3d/imgui';
import { DialogRenderer } from '../../components/modal';
import { formatTime, WaveformView } from '../../components/waveform';
import { FontGlyph } from '../../core/fontglyph';
import { AudioAssets } from '../../core/services/audioassets';
import type { DerivedAssetStatus } from '../../core/services/derivedassets';
import { DerivedAssetService } from '../../core/services/derivedassets';
import { ProjectService } from '../../core/services/project';
import { formatBytes } from '../../helpers/audioinfo';
import { PreviewPlayer } from '../../helpers/previewplayer';
import { DlgAudioSettings } from './audiosettingsdlg';

const TITLE = 'Audio Preview##AudioPreview';

/** Shows the waveform of an audio file and plays it. There is one, showing the file last opened. */
export class DlgAudioPreview extends DialogRenderer<void> {
  private static _instance: DlgAudioPreview | null = null;
  private _path = '';
  private readonly _player = new PreviewPlayer();
  private readonly _view: WaveformView;
  /** Where it plays from when started */
  private _cursor = 0;
  /** The file playing, or played last */
  private _playing = '';
  private _loop = false;
  /** Whether the copy builds ship is played instead of the file, to compare them */
  private _compressed = false;
  private _status: DerivedAssetStatus | null = null;
  private _statusTime = 0;

  /** Shows a file, in the window that is there if there is one */
  static preview(path: string) {
    let dialog = this._instance;
    if (!dialog) {
      const { x, y } = ImGui.GetIO().DisplaySize;
      dialog = new DlgAudioPreview(Math.min(820, x * 0.9), Math.min(340, y * 0.8));
      this._instance = dialog;
      void dialog.show();
    } else {
      ImGui.SetWindowFocus(TITLE);
    }
    dialog.open(path);
  }

  private constructor(width: number, height: number) {
    super(TITLE, width, height, false);
    this._view = new WaveformView({ seek: (time) => this.seek(time) });
  }
  override close() {
    this._player.stop();
    DlgAudioPreview._instance = null;
    super.close();
  }
  private open(path: string) {
    if (path !== this._path) {
      this._player.stop();
      this._path = path;
      this._cursor = 0;
      this._status = null;
      this._statusTime = 0;
      this._view.fit();
    }
  }
  /** The compressed copy, null if there is none or it is not made yet */
  private get compressedFile() {
    return this._status?.file ?? null;
  }
  /** The file that is shown and played: the compressed copy once it is asked for and decoded */
  private get shown() {
    const file = this._compressed && this.compressedFile;
    return file && AudioAssets.get(file) ? file : this._path;
  }
  /** Looks for the compressed copy about once a second: it is made in the background */
  private updateStatus() {
    const now = performance.now();
    if (now - this._statusTime > 1000) {
      this._statusTime = now;
      const path = this._path;
      const set = (status: DerivedAssetStatus | null) => {
        if (path === this._path) {
          this._status = status;
        }
      };
      DerivedAssetService.getStatus(path).then(set, () => set(null));
    }
    const shown = this.shown;
    if (shown !== this._playing && this._player.active) {
      // The other one goes on where this one was
      const position = this._player.position ?? 0;
      if (this._player.paused) {
        this._player.stop();
        this._cursor = position;
      } else {
        this.play(position);
      }
    }
  }
  private play(from: number) {
    this._playing = this.shown;
    const decoded = AudioAssets.get(this._playing);
    if (decoded) {
      const duration = decoded.clip.duration;
      this._player.play(decoded.clip, {
        loop: this._loop,
        startTime: from < duration - 0.001 ? from : 0,
        bus: 'UI'
      });
    }
  }
  private seek(time: number) {
    this._cursor = time;
    if (this._player.active && !this._player.paused) {
      this.play(time);
    } else {
      this._player.stop();
    }
  }

  doRender() {
    this.updateStatus();
    const decoded = AudioAssets.get(this.shown);
    const error = AudioAssets.getError(this._path);
    ImGui.AlignTextToFramePadding();
    ImGui.Text(this._path);
    if (decoded) {
      const { clip, info, size } = decoded;
      const parts = [
        info?.codec ?? '',
        info?.sampleRate ? `${info.sampleRate} Hz` : '',
        info?.bitDepth ? `${info.bitDepth} bit` : '',
        `${clip.numberOfChannels === 1 ? 'mono' : clip.numberOfChannels === 2 ? 'stereo' : `${clip.numberOfChannels} channels`}`,
        formatBytes(size)
      ];
      ImGui.SameLine();
      ImGui.TextDisabled(parts.filter((part) => !!part).join('  ·  '));
    }
    this.renderControls(decoded?.clip.duration ?? 0, !!decoded);
    const footer = ImGui.GetFrameHeightWithSpacing();
    if (decoded) {
      this._view.clip = decoded.clip;
      this._view.playhead = this._player.position ?? (this._cursor > 0 ? this._cursor : null);
      this._view.follow = this._player.active;
      this._view.render(Math.max(60, ImGui.GetContentRegionAvail().y - footer));
    } else {
      const available = ImGui.GetContentRegionAvail();
      ImGui.Dummy(new ImGui.ImVec2(available.x, Math.max(60, available.y - footer)));
      const min = ImGui.GetItemRectMin();
      ImGui.GetWindowDrawList().AddText(
        new ImGui.ImVec2(min.x + 8, min.y + 8),
        ImGui.GetColorU32(
          error ? new ImGui.ImVec4(1, 0.5, 0.4, 1) : ImGui.GetStyle().Colors[ImGui.Col.TextDisabled]
        ),
        error ? `It can not be played: ${error}` : 'Decoding...'
      );
    }
    if (ImGui.Button('Close')) {
      this.close();
      return;
    }
    const hovered = this._view.hoveredTime;
    if (decoded && hovered !== null) {
      ImGui.SameLine();
      ImGui.AlignTextToFramePadding();
      ImGui.TextDisabled(`${formatTime(hovered)}    Wheel to zoom, middle button or Shift+wheel to scroll`);
    }
  }
  private renderControls(duration: number, ready: boolean) {
    const player = this._player;
    const playing = player.active && !player.paused;
    const size = new ImGui.ImVec2(ImGui.GetFrameHeight() + 8, 0);
    if (!ready) {
      ImGui.PushStyleVar(ImGui.StyleVar.Alpha, 0.5);
    }
    if (ImGui.Button(`${FontGlyph.glyphs[playing ? 'pause' : 'play']}##PlayPause`, size) && ready) {
      if (playing) {
        player.pause();
      } else if (player.active) {
        player.resume();
      } else {
        this.play(this._cursor);
      }
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(playing ? 'Pause' : 'Play');
    }
    ImGui.SameLine();
    if (ImGui.Button(`${FontGlyph.glyphs['stop']}##Stop`, size) && ready) {
      player.stop();
      this._cursor = 0;
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Stop and go back to the start');
    }
    ImGui.SameLine();
    const loop = [this._loop] as [boolean];
    if (ImGui.Checkbox('Loop', loop) && ready) {
      this._loop = loop[0];
      player.loop = loop[0];
    }
    if (!ready) {
      ImGui.PopStyleVar();
    }
    ImGui.SameLine();
    ImGui.AlignTextToFramePadding();
    const position = player.position ?? this._cursor;
    ImGui.Text(`${formatTime(position)} / ${formatTime(duration)}`);
    this.renderCompression();
  }
  /** Switch between the file and its compressed copy, and the settings the copy is made with */
  private renderCompression() {
    const status = this._status;
    if (status?.state === 'ready') {
      ImGui.SameLine(0, 24);
      const compressed = [this._compressed] as [boolean];
      if (ImGui.Checkbox(`Compressed (${formatBytes(status.derivedSize ?? 0)})`, compressed)) {
        this._compressed = compressed[0];
      }
      if (ImGui.IsItemHovered()) {
        ImGui.SetTooltip('Play the copy builds ship; switch while it plays to compare them');
      }
    } else if (status?.state === 'pending') {
      ImGui.SameLine(0, 24);
      ImGui.AlignTextToFramePadding();
      ImGui.TextDisabled('Being compressed...');
    }
    if (status && status.state !== 'unavailable' && !ProjectService.VFS.readOnly) {
      ImGui.SameLine(0, 24);
      if (ImGui.Button('Audio Settings...')) {
        void DlgAudioSettings.editAudioSettings([this._path]);
      }
    }
  }
}
