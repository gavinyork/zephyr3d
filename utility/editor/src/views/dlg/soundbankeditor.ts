import { guessMimeType } from '@zephyr3d/base';
import { ImGui } from '@zephyr3d/imgui';
import { renderEditableCombo } from '../../components/editablecombo';
import { customTextInput } from '../../components/textinput';
import type { WaveformEdge, WaveformRegion } from '../../components/waveform';
import { formatTime, WaveformView } from '../../components/waveform';
import { eventBus } from '../../core/eventbus';
import { currentAssetPath } from '../../core/services/assetfiles';
import { AudioAssets, isAudioPath } from '../../core/services/audioassets';
import { ProjectService } from '../../core/services/project';
import type { CueRow, SoundBankContent, SoundBankEditSession } from '../../core/services/soundbanksession';
import { checkCue, getCueLength, roundTime } from '../../core/services/soundbanksession';
import { SoundBankSessions } from '../../core/services/soundbanksessions';
import { PreviewPlayer } from '../../helpers/previewplayer';
import { formatBytes } from '../../helpers/audioinfo';
import { DlgOpenFile } from './openfiledlg';
import { SessionDialog } from './sessiondialog';

const AUDIO_FILTER =
  'Audio (*.wav;*.mp3;*.ogg;*.opus;*.m4a;*.flac)|*.wav;*.mp3;*.ogg;*.oga;*.opus;*.m4a;*.aac;*.flac;*.weba';
const BUSES = ['SFX', 'Ambient', 'Music', 'Voice', 'UI'];
/** Shortest cue and repeated section that can be dragged, seconds */
const MIN_LENGTH = 0.001;
const ERROR_COLOR = new ImGui.ImVec4(1, 0.5, 0.4, 1);

/** Edits a sound bank: the audio file, and the cues that are parts of it */
export class DlgSoundBankEditor extends SessionDialog<SoundBankEditSession> {
  private readonly _view: WaveformView;
  private readonly _player = new PreviewPlayer();
  private readonly _filter: [string] = [''];
  /** The name being typed, and the cue it is for */
  private _name: { of: string; text: [string] } = { of: '', text: [''] };
  /** Where the whole file plays from */
  private _cursor = 0;
  /** Cue to scroll to in the list */
  private _reveal = '';
  /** The cue as it was when dragging its start began, to keep what is in it in place */
  private _dragBase: { name: string; cue: CueRow } | null = null;

  /** Shows the window for a file. The file is loaded if it is not being edited already. */
  static async editSoundBank(path: string, width = 1100, height = 640) {
    await this.showWindow(
      path,
      [width, height],
      (path) => SoundBankSessions.open(path),
      (title, width, height, session) => new DlgSoundBankEditor(title, width, height, session)
    );
  }

  private constructor(id: string, width: number, height: number, session: SoundBankEditSession) {
    super(id, width, height, session, 'Sound Bank');
    this._view = new WaveformView({
      select: (key, additive) => this.selectCue(key, additive),
      drag: (key, edge, time) => this.dragCue(key, edge, time),
      dragEnd: () => this.endDrag(),
      create: (start, end) => this.addCue(start, end),
      seek: (time) => this.seek(time)
    });
    session.on('selection_changed', this.onSelectionChanged, this);
  }
  override close(): void {
    this._session.off('selection_changed', this.onSelectionChanged, this);
    this._player.stop();
    super.close();
  }
  private onSelectionChanged() {
    const { selection } = this._session;
    this._reveal = selection[selection.length - 1] ?? '';
  }
  private get decoded() {
    return this._session.data.source ? AudioAssets.get(this._session.data.source) : null;
  }
  /** Length of the audio file, null while it is not known */
  private get duration() {
    return this.decoded?.clip.duration ?? null;
  }
  private get selected(): CueRow[] {
    const names = new Set(this._session.selection);
    return this._session.data.cues.filter(({ name }) => names.has(name));
  }

  // Operations

  private edit(desc: string, change: (data: SoundBankContent) => unknown) {
    this.commitPending();
    this.run(this._session.edit(desc, 'user', change));
  }
  private selectCue(name: string | null, additive: boolean) {
    const { selection } = this._session;
    if (!name) {
      this._session.select([]);
    } else if (additive) {
      this._session.select(
        selection.includes(name) ? selection.filter((n) => n !== name) : [...selection, name]
      );
    } else {
      this._session.select([name]);
    }
  }
  private addCue(start: number, end: number) {
    const name = this._session.getFreeName('cue');
    this.commitPending();
    this.run(
      this._session
        .edit('Add Cue', 'user', (data) => {
          data.cues.push({ name, start: roundTime(start), end: roundTime(end) });
        })
        .then(() => this._session.select([name]))
    );
  }
  /** A new cue of a second from where the whole file plays from */
  private addCueAtCursor() {
    const duration = this.duration;
    const start = duration !== null ? Math.min(this._cursor, Math.max(0, duration - MIN_LENGTH)) : 0;
    const end = duration !== null ? Math.min(duration, start + 1) : start + 1;
    this.addCue(start, end);
  }
  private deleteSelected() {
    const names = new Set(this._session.selection);
    if (names.size > 0) {
      this.edit(names.size > 1 ? 'Delete Cues' : 'Delete Cue', (data) => {
        data.cues = data.cues.filter(({ name }) => !names.has(name));
      });
    }
  }
  private setSource(path: string) {
    if (!isAudioPath(path)) {
      throw new Error('Drop an audio file here, such as WAV, MP3 or Ogg');
    }
    this._player.stop();
    this.edit('Change Audio File', (data) => {
      data.source = currentAssetPath(path);
    });
    this._view.fit();
  }
  private async chooseSource() {
    const [file] = await DlgOpenFile.openFile(
      'Choose Audio File',
      ProjectService.VFS,
      '/assets',
      AUDIO_FILTER,
      false,
      700,
      500
    );
    if (file) {
      this.setSource(file.meta.path);
    }
  }
  /** Changes a part of a cue being dragged in the waveform */
  private dragCue(name: string, edge: WaveformEdge, time: number) {
    const cue = this._session.findCue(name);
    const duration = this.duration;
    if (!cue || duration === null) {
      return;
    }
    if (this._dragBase?.name !== name) {
      this._dragBase = { name, cue: JSON.parse(JSON.stringify(cue)) };
    }
    const base = this._dragBase.cue;
    const end = cue.end ?? duration;
    const length = end - cue.start;
    switch (edge) {
      case 'start': {
        const start = roundTime(Math.min(Math.max(time, 0), end - MIN_LENGTH));
        // What is in the cue stays where it is in the file
        const shift = start - base.start;
        cue.start = start;
        if (base.loopStart !== undefined) {
          cue.loopStart = roundTime(Math.max(0, base.loopStart - shift));
        }
        if (base.loopEnd !== undefined) {
          cue.loopEnd = roundTime(base.loopEnd - shift);
        }
        if (base.markers) {
          cue.markers = base.markers.map((m) => ({ name: m.name, time: roundTime(m.time - shift) }));
        }
        break;
      }
      case 'end':
        cue.end = roundTime(Math.min(Math.max(time, cue.start + MIN_LENGTH), duration));
        break;
      case 'move': {
        const start = roundTime(Math.min(Math.max(time, 0), duration - length));
        cue.start = start;
        cue.end = roundTime(start + length);
        break;
      }
      case 'loopStart': {
        const loopEnd = cue.loopEnd ?? length;
        const at = roundTime(Math.min(Math.max(time - cue.start, 0), loopEnd - MIN_LENGTH));
        cue.loopStart = at;
        break;
      }
      case 'loopEnd': {
        const at = roundTime(Math.min(Math.max(time - cue.start, (cue.loopStart ?? 0) + MIN_LENGTH), length));
        cue.loopEnd = at;
        break;
      }
    }
    this._holding = true;
    this.changed(
      edge === 'move'
        ? 'Move Cue'
        : edge === 'loopStart' || edge === 'loopEnd'
          ? 'Change Repeat'
          : 'Change Cue'
    );
  }
  private endDrag() {
    this._dragBase = null;
    this._holding = false;
    this.commitPending();
  }
  private seek(time: number) {
    this._cursor = time;
    const decoded = this.decoded;
    if (this._player.active && !this._player.paused && decoded) {
      this._player.play(decoded.clip, { startTime: time, bus: 'UI' });
    } else {
      this._player.stop();
    }
  }
  /** Plays the selected cue as it is now, saved or not, or the whole file from where it was clicked */
  private togglePlay() {
    const player = this._player;
    if (player.active) {
      if (player.paused) {
        player.resume();
      } else {
        player.pause();
      }
      return;
    }
    const decoded = this.decoded;
    if (!decoded) {
      return;
    }
    const [cue] = this.selected;
    if (cue) {
      this.playCue(cue);
    } else {
      player.play(decoded.clip, {
        startTime: this._cursor < decoded.clip.duration ? this._cursor : 0,
        bus: 'UI'
      });
    }
  }
  private playCue(cue: CueRow) {
    const decoded = this.decoded;
    if (decoded && checkCue(cue, decoded.clip.duration).length === 0) {
      const length = getCueLength(cue, decoded.clip.duration)!;
      this._player.play(decoded.clip, {
        offset: cue.start,
        duration: length,
        loop: cue.loop,
        loopStart: cue.loopStart,
        loopEnd: cue.loopEnd,
        volume: Math.max(0, cue.volume ?? 1),
        bus: 'UI'
      });
    }
  }
  /** Saving is refused while a cue is wrong */
  protected override async save() {
    const duration = this.duration;
    if (duration !== null) {
      const wrong = this._session.data.cues.find((cue) => checkCue(cue, duration).length > 0);
      if (wrong) {
        throw new Error(`Cue '${wrong.name}': ${checkCue(wrong, duration).join('; ')}`);
      }
    }
    await super.save();
  }

  protected override onKeyDown(ev: KeyboardEvent): boolean {
    const session = this._session;
    if (ev.ctrlKey || ev.metaKey) {
      if (ev.key.toLowerCase() === 'a') {
        session.select(session.data.cues.map(({ name }) => name));
        return true;
      }
      return false;
    }
    switch (ev.key) {
      case ' ':
        this.togglePlay();
        return true;
      case 'Delete':
      case 'Backspace':
        this.deleteSelected();
        return true;
      case 'Escape':
        this._player.stop();
        session.select([]);
        return true;
      case 'f':
      case 'F':
        this._view.fit();
        return true;
      default:
        return false;
    }
  }

  // Drawing

  protected override renderToolbar() {
    this.renderHistoryButtons();
    this.gap();
    this.renderZoomButtons(this._view, 'Show the whole file');
    this.gap();
    const player = this._player;
    const playing = player.active && !player.paused;
    const what = this.selected.length > 0 ? 'the selected cue' : 'the file from where it was clicked';
    if (
      this.iconButton(
        playing ? 'pause' : 'play',
        playing ? 'Pause (Space)' : `Play ${what} (Space)`,
        !!this.decoded
      )
    ) {
      this.togglePlay();
    }
    if (this.iconButton('stop', 'Stop (Esc)', player.active)) {
      player.stop();
    }
    this.gap();
    if (this.iconButton('plus', 'Add a cue (or drag one out in the waveform)', !!this.decoded)) {
      this.addCueAtCursor();
    }
    if (this.iconButton('trash', 'Delete the selected cues (Delete)', this._session.selection.length > 0)) {
      this.deleteSelected();
    }
    this.gap();
    if (this.iconButton('code', 'Edit as text')) {
      eventBus.dispatchEvent('action', 'EDIT_CODE', this._session.path, guessMimeType(this._session.path));
    }
    ImGui.NewLine();
  }
  protected override getStatus() {
    const { data, selection } = this._session;
    const duration = this.duration;
    const hovered = this._view.hoveredTime;
    return [
      `${data.cues.length} cues`,
      selection.length > 1 ? `${selection.length} selected` : '',
      duration !== null ? `file ${formatTime(duration)}` : '',
      hovered !== null ? formatTime(hovered) : ''
    ]
      .filter((part) => !!part)
      .join('    ');
  }

  protected override renderView() {
    const { data } = this._session;
    if (!data.source) {
      this.renderEmptyView();
      return;
    }
    ImGui.AlignTextToFramePadding();
    ImGui.TextDisabled('Audio file');
    ImGui.SameLine();
    ImGui.Text(data.source);
    ImGui.SameLine();
    if (ImGui.SmallButton('Change...')) {
      this.run(this.chooseSource());
    }
    const decoded = this.decoded;
    if (!decoded) {
      const error = AudioAssets.getError(data.source);
      ImGui.PushStyleColor(
        ImGui.Col.Text,
        error ? ERROR_COLOR : ImGui.GetStyle().Colors[ImGui.Col.TextDisabled]
      );
      ImGui.TextWrapped(error ? `It can not be played: ${error}` : 'Decoding...');
      ImGui.PopStyleColor();
      this.acceptDrop();
      return;
    }
    const duration = decoded.clip.duration;
    const selected = new Set(this._session.selection);
    this._view.clip = decoded.clip;
    this._view.regions = data.cues.map((cue): WaveformRegion => {
      const end = cue.end ?? duration;
      return {
        key: cue.name,
        label: cue.name,
        start: cue.start,
        end,
        loopStart: cue.loopStart !== undefined ? cue.start + cue.loopStart : undefined,
        loopEnd: cue.loopEnd !== undefined ? cue.start + cue.loopEnd : undefined,
        markers: cue.markers?.map(({ name, time }) => ({ name, time: cue.start + time })),
        selected: selected.has(cue.name),
        invalid: checkCue(cue, duration).length > 0
      };
    });
    this._view.playhead = this._player.position ?? (this._cursor > 0 ? this._cursor : null);
    this._view.follow = this._player.active;
    this._view.render();
    this.acceptDrop();
  }
  private acceptDrop() {
    if (ImGui.BeginDragDropTarget()) {
      const items = ImGui.AcceptDragDropPayload('ASSET')?.Data;
      if (Array.isArray(items) && items.length > 0) {
        try {
          this.setSource((items as { path: string }[])[0].path);
        } catch (err) {
          this.run(Promise.reject(err));
        }
      }
      ImGui.EndDragDropTarget();
    }
  }
  private renderEmptyView() {
    const available = ImGui.GetContentRegionAvail();
    const start = ImGui.GetCursorPos();
    ImGui.InvisibleButton('##SoundBankDrop', available, ImGui.ButtonFlags.MouseButtonMiddle);
    this.acceptDrop();
    ImGui.SetItemAllowOverlap();
    const width = 320;
    const x = start.x + Math.max(0, (available.x - width) / 2);
    let y = start.y + Math.max(0, available.y / 2 - 60);
    const line = (render: () => void) => {
      ImGui.SetCursorPos(new ImGui.ImVec2(x, y));
      render();
      y += ImGui.GetFrameHeightWithSpacing();
    };
    line(() => ImGui.TextDisabled('The sounds of a bank are parts of one audio file'));
    line(
      () =>
        ImGui.Button('Choose an audio file...', new ImGui.ImVec2(width, 0)) && this.run(this.chooseSource())
    );
    line(() => ImGui.TextDisabled('It can also be dropped here from the content browser.'));
  }

  protected override renderLeft() {
    const { data, selection } = this._session;
    const duration = this.duration;
    customTextInput('##CueFilter', this._filter, 'Filter', 0, ImGui.GetContentRegionAvail().x);
    const words = this._filter[0].toLowerCase().split(/\s+/);
    const shown = data.cues.filter(({ name }) => words.every((word) => name.toLowerCase().includes(word)));
    const selected = new Set(selection);
    if (ImGui.BeginChild('##Cues', new ImGui.ImVec2(0, 0), false)) {
      if (data.cues.length === 0) {
        ImGui.TextDisabled(data.source ? 'Drag in the waveform to make a cue' : 'No cues');
      }
      for (const cue of shown) {
        const isSelected = selected.has(cue.name);
        const wrong = checkCue(cue, duration).length > 0;
        if (wrong) {
          ImGui.PushStyleColor(ImGui.Col.Text, ERROR_COLOR);
        }
        if (ImGui.Selectable(`${cue.name}##cue`, isSelected, ImGui.SelectableFlags.AllowDoubleClick)) {
          const io = ImGui.GetIO();
          if (io.KeyShift && selection.length > 0) {
            const anchor = shown.findIndex(({ name }) => name === selection[0]);
            const index = shown.indexOf(cue);
            const range = shown
              .slice(Math.min(anchor, index), Math.max(anchor, index) + 1)
              .map(({ name }) => name);
            this._session.select([selection[0], ...range]);
          } else {
            this.selectCue(cue.name, io.KeyCtrl);
          }
          if (ImGui.IsMouseDoubleClicked(ImGui.MouseButton.Left)) {
            this._view.reveal(cue.start, cue.end ?? duration ?? cue.start + 1);
            this.playCue(cue);
          }
        }
        if (wrong) {
          ImGui.PopStyleColor();
        }
        if (this._reveal === cue.name) {
          ImGui.SetScrollHereY(0.5);
          this._reveal = '';
        }
        const length = getCueLength(cue, duration);
        if (length !== null) {
          const text = `${length.toFixed(2)} s`;
          ImGui.SameLine(ImGui.GetWindowContentRegionMax().x - ImGui.CalcTextSize(text).x);
          ImGui.TextDisabled(text);
        }
        if (ImGui.IsItemHovered()) {
          ImGui.SetTooltip(`${cue.name}\nDouble-click to play it`);
        }
      }
    }
    ImGui.EndChild();
  }

  protected override renderRight() {
    const selected = this.selected;
    if (ImGui.BeginChild('##CueProperties', new ImGui.ImVec2(0, 0), false)) {
      if (selected.length === 1) {
        this.renderCue(selected[0]);
      } else if (selected.length > 1) {
        ImGui.Text(`${selected.length} cues`);
        if (ImGui.Button('Delete')) {
          this.deleteSelected();
        }
      } else {
        this.renderBank();
      }
    }
    ImGui.EndChild();
  }
  /** A label with the rest of the line for what is after it */
  private label(text: string, tooltip = '') {
    ImGui.AlignTextToFramePadding();
    ImGui.Text(text);
    if (tooltip && ImGui.IsItemHovered()) {
      ImGui.SetTooltip(tooltip);
    }
    ImGui.SameLine(100);
    ImGui.SetNextItemWidth(ImGui.GetContentRegionAvail().x);
  }
  private renderBank() {
    const { data } = this._session;
    const decoded = this.decoded;
    ImGui.TextWrapped(data.source || 'No audio file');
    if (decoded) {
      const { clip, info, size } = decoded;
      ImGui.TextDisabled(
        [
          formatTime(clip.duration),
          info?.codec ?? '',
          info?.sampleRate ? `${info.sampleRate} Hz` : '',
          clip.numberOfChannels === 1
            ? 'mono'
            : clip.numberOfChannels === 2
              ? 'stereo'
              : `${clip.numberOfChannels} ch`,
          formatBytes(size)
        ]
          .filter((part) => !!part)
          .join('  ·  ')
      );
    }
    ImGui.Separator();
    ImGui.TextWrapped(
      'Drag in the waveform to make a cue, drag its edges to change it and the green marks to change what repeats. The middle button scrolls, the wheel zooms.'
    );
    ImGui.Dummy(new ImGui.ImVec2(1, 4));
    ImGui.TextWrapped(
      'A sound emitter plays a cue when this bank is its Sound; scripts play one with audio.play(path, { cue }).'
    );
  }
  private renderCue(cue: CueRow) {
    const duration = this.duration;
    this.renderName(cue);
    ImGui.Separator();
    const start = [cue.start] as [number];
    this.label('Start', 'Where it starts in the audio file, seconds');
    if (ImGui.DragFloat('##start', start, 0.001, 0, duration ?? 3600, '%.3f s')) {
      cue.start = roundTime(Math.max(0, start[0]));
      this.changed('Change Cue');
    }
    const toEnd = cue.end === undefined;
    const end = [cue.end ?? duration ?? cue.start] as [number];
    this.label('End', 'Where it ends in the audio file, seconds');
    if (toEnd) {
      ImGui.TextDisabled('End of the file');
    } else if (ImGui.DragFloat('##end', end, 0.001, cue.start, duration ?? 3600, '%.3f s')) {
      cue.end = roundTime(end[0]);
      this.changed('Change Cue');
    }
    const length = getCueLength(cue, duration);
    ImGui.SetCursorPosX(100);
    const upToEnd = [toEnd] as [boolean];
    if (ImGui.Checkbox('Up to the end of the file', upToEnd)) {
      if (upToEnd[0]) {
        delete cue.end;
      } else {
        cue.end = roundTime(duration ?? cue.start + 1);
      }
      this.changed('Change Cue');
    }
    if (length !== null) {
      this.label('Length');
      ImGui.TextDisabled(`${length.toFixed(3)} s`);
    }
    ImGui.Separator();
    const loop = [!!cue.loop] as [boolean];
    if (ImGui.Checkbox('Repeat by default', loop)) {
      if (loop[0]) {
        cue.loop = true;
      } else {
        delete cue.loop;
      }
      this.changed('Change Repeat');
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Whether it repeats when played, unless the emitter or the script says otherwise');
    }
    const loopStart = [cue.loopStart ?? 0] as [number];
    this.label(
      'Repeat from',
      'Start of the repeated section, seconds from the start of the cue; what comes before plays once'
    );
    if (ImGui.DragFloat('##loopStart', loopStart, 0.001, 0, length ?? 3600, '%.3f s')) {
      cue.loopStart = roundTime(Math.max(0, loopStart[0]));
      if (cue.loopStart === 0) {
        delete cue.loopStart;
      }
      this.changed('Change Repeat');
    }
    const loopEnd = [cue.loopEnd ?? length ?? 0] as [number];
    this.label(
      'Repeat to',
      'End of the repeated section, seconds from the start of the cue; what comes after is not played while it repeats'
    );
    if (ImGui.DragFloat('##loopEnd', loopEnd, 0.001, 0, length ?? 3600, '%.3f s')) {
      cue.loopEnd = roundTime(loopEnd[0]);
      if (length !== null && Math.abs(cue.loopEnd - length) < 1e-4) {
        delete cue.loopEnd;
      }
      this.changed('Change Repeat');
    }
    ImGui.Separator();
    const volume = [cue.volume ?? 1] as [number];
    this.label('Volume', 'Multiplies the volume it is played at; 1 plays it as recorded');
    if (ImGui.DragFloat('##volume', volume, 0.01, 0, 4, '%.2f')) {
      cue.volume = Math.round(Math.max(0, volume[0]) * 1000) / 1000;
      if (cue.volume === 1) {
        delete cue.volume;
      }
      this.changed('Change Volume');
    }
    const bus = [cue.bus ?? ''] as [string];
    this.label('Bus', 'Mixing bus it plays through, unless the emitter or the script says otherwise');
    if (renderEditableCombo('##bus', bus, BUSES, ImGui.GetContentRegionAvail().x, false, 'As played')) {
      if (bus[0].trim()) {
        cue.bus = bus[0].trim();
      } else {
        delete cue.bus;
      }
      this.changed('Change Bus', true);
    }
    const concurrency = [cue.concurrency ?? ''] as [string];
    this.label(
      'Concurrency',
      'Group limiting how many sounds of its kind play at once, as defined by the game'
    );
    if (customTextInput('##concurrency', concurrency, 'None', 0, ImGui.GetContentRegionAvail().x)) {
      if (concurrency[0].trim()) {
        cue.concurrency = concurrency[0].trim();
      } else {
        delete cue.concurrency;
      }
      this.changed('Change Concurrency', true);
    }
    const priority = [cue.priority ?? 1] as [number];
    this.label('Priority', 'When too many sounds play at once, the less important ones are cut first');
    if (ImGui.DragFloat('##priority', priority, 0.05, 0, 100, '%.2f')) {
      cue.priority = Math.round(Math.max(0, priority[0]) * 100) / 100;
      if (cue.priority === 1) {
        delete cue.priority;
      }
      this.changed('Change Priority');
    }
    this.renderMarkers(cue, length);
    const problems = checkCue(cue, duration);
    if (problems.length > 0) {
      ImGui.Separator();
      ImGui.PushStyleColor(ImGui.Col.Text, ERROR_COLOR);
      for (const problem of problems) {
        ImGui.TextWrapped(problem);
      }
      ImGui.PopStyleColor();
    }
    ImGui.Separator();
    if (ImGui.Button('Play') && this.decoded) {
      this.playCue(cue);
    }
    ImGui.SameLine();
    if (ImGui.Button('Delete')) {
      this.deleteSelected();
    }
  }
  private renderName(cue: CueRow) {
    this.label(
      'Name',
      'Emitters and scripts play the cue by this name. They have to be changed when it is renamed.'
    );
    if (this._name.of !== cue.name) {
      this._name = { of: cue.name, text: [cue.name] };
    }
    const { text } = this._name;
    if (customTextInput('##CueName', text, 'Name', 0, ImGui.GetContentRegionAvail().x)) {
      const name = text[0].trim();
      if (name && !this._session.findCue(name)) {
        this._session.rename(cue.name, name);
        this._name.of = name;
        this.changed('Rename Cue', true);
      }
    }
    const name = text[0].trim();
    if (name !== cue.name) {
      ImGui.PushStyleColor(ImGui.Col.Text, ERROR_COLOR);
      ImGui.TextWrapped(name ? 'There is another cue of this name' : 'A cue needs a name');
      ImGui.PopStyleColor();
    }
  }
  private renderMarkers(cue: CueRow, length: number | null) {
    ImGui.Separator();
    ImGui.AlignTextToFramePadding();
    ImGui.Text('Markers');
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Points in time reported to scripts as the cue plays, seconds from its start');
    }
    ImGui.SameLine();
    if (ImGui.SmallButton('Add##marker')) {
      const at =
        this._cursor > cue.start && (length === null || this._cursor < cue.start + length)
          ? this._cursor - cue.start
          : 0;
      const names = new Set(cue.markers?.map(({ name }) => name));
      let name = 'marker';
      for (let i = 2; names.has(name); i++) {
        name = `marker_${i}`;
      }
      cue.markers = [...(cue.markers ?? []), { name, time: roundTime(at) }];
      this.changed('Add Marker');
    }
    const markers = cue.markers ?? [];
    for (let i = 0; i < markers.length; i++) {
      const marker = markers[i];
      ImGui.PushID(`marker${i}`);
      const width = ImGui.GetContentRegionAvail().x;
      const nameText = [marker.name] as [string];
      if (customTextInput('##name', nameText, 'Name', 0, width * 0.45)) {
        marker.name = nameText[0];
        this.changed('Rename Marker', true);
      }
      ImGui.SameLine();
      const time = [marker.time] as [number];
      ImGui.SetNextItemWidth(width * 0.45);
      if (ImGui.DragFloat('##time', time, 0.001, 0, length ?? 3600, '%.3f s')) {
        marker.time = roundTime(Math.max(0, time[0]));
        this.changed('Move Marker');
      }
      ImGui.SameLine();
      if (ImGui.SmallButton('x')) {
        markers.splice(i, 1);
        if (markers.length === 0) {
          delete cue.markers;
        }
        this.changed('Delete Marker');
        ImGui.PopID();
        break;
      }
      ImGui.PopID();
    }
  }
}
