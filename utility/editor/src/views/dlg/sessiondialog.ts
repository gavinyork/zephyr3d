import type { Nullable } from '@zephyr3d/base';
import { ImGui } from '@zephyr3d/imgui';
import { DockPannel, ResizeDirection } from '../../components/dockpanel';
import { DialogRenderer } from '../../components/modal';
import { FontGlyph } from '../../core/fontglyph';
import { assetEditorTitle } from '../../core/services/assetfiles';
import type { AssetSession } from '../../core/services/assetsession';
import { getDirtySessions, saveSessions } from '../../core/services/editedassets';
import { DlgMessage } from './messagedlg';
import { DlgMessageBoxEx } from './messageexdlg';

/** Text is typed without a sign of when it is done, so that a pause makes the undo step */
const TYPING_PAUSE = 600;

/** Asks whether to save the files with changes. Returns false if the user cancels. */
export async function ensureSessionsSaved(): Promise<boolean> {
  const dirty = await getDirtySessions();
  if (dirty.length === 0) {
    return true;
  }
  const answer = await DlgMessageBoxEx.messageBoxEx(
    'Save Changes##SaveAllSessions',
    `Save the changes of these files?\n\n${dirty.map(({ path }) => path).join('\n')}`,
    ['Yes', 'No', 'Cancel'],
    420
  );
  if (answer === 'Yes') {
    await saveSessions(dirty);
  }
  return answer !== 'Cancel';
}

/**
 * A window that edits a file through its session: saving, undoing and closing. It has a toolbar, a panel
 * on each side and a view between them.
 */
export abstract class SessionDialog<T extends AssetSession> extends DialogRenderer<void> {
  private static _focused: Nullable<SessionDialog<AssetSession>> = null;
  protected readonly _session: T;
  /** What kind of file it is, for messages */
  private readonly _title: string;
  /** A change made directly that is to become an undo step */
  private _pending: Nullable<{ desc: string; at: number; typing: boolean }> = null;
  /** Something is held down that goes on changing it */
  protected _holding = false;
  private _closing = false;
  private readonly _leftPanel = new DockPannel(0, 0, 220, 0, 8, 140, 500, ResizeDirection.Right);
  private readonly _rightPanel = new DockPannel(0, 0, 320, 0, 8, 220, 600, ResizeDirection.Left);

  /** Gives a key to the window that has the focus. Returns whether it was used. */
  static handleKey(ev: KeyboardEvent): boolean {
    return this._focused?.onKey(ev) ?? false;
  }
  /** Shows the window for a file. The file is loaded if it is not being edited already. */
  protected static async showWindow<S extends AssetSession>(
    path: string,
    size: readonly [number, number],
    open: (path: string) => Promise<S>,
    create: (title: string, width: number, height: number, session: S) => SessionDialog<S>
  ) {
    const title = assetEditorTitle(path);
    if (DialogRenderer.findModeless(title) >= 0) {
      ImGui.SetWindowFocus(title);
      return;
    }
    const session = await open(path);
    if (DialogRenderer.findModeless(title) >= 0) {
      // Opened twice meanwhile
      return;
    }
    const { x, y } = ImGui.GetIO().DisplaySize;
    void create(title, Math.min(size[0], x * 0.95), Math.min(size[1], y * 0.9), session).show();
  }

  protected constructor(id: string, width: number, height: number, session: T, title: string) {
    super(id, width, height, false);
    this._session = session;
    this._title = title;
    session.on('changed', this.onSessionChanged, this);
    session.on('closed', this.onSessionClosed, this);
  }
  override close(): void {
    this._session.off('changed', this.onSessionChanged, this);
    this._session.off('closed', this.onSessionClosed, this);
    if (SessionDialog._focused === (this as unknown)) {
      SessionDialog._focused = null;
    }
    super.close();
  }
  get session() {
    return this._session;
  }
  protected onSessionChanged() {
    this.id = assetEditorTitle(this._session.path);
  }
  private onSessionClosed() {
    this.close();
  }

  /** Shows what went wrong in an operation that runs on its own */
  protected run(task: Promise<unknown>) {
    task.catch((err) => {
      if (!this._session.closed) {
        void DlgMessage.messageBox(this._title, err instanceof Error ? err.message : `${err}`);
      }
    });
  }
  /**
   * To call when something was changed directly. It becomes an undo step when the mouse is released.
   * @param typing - The change is made by typing
   */
  protected changed(desc: string, typing = false) {
    if (this._pending && this._pending.desc !== desc) {
      this.commitPending();
    }
    this._pending = { desc, at: Date.now(), typing };
  }
  protected commitPending() {
    if (this._pending) {
      this.run(this._session.commit(this._pending.desc));
      this._pending = null;
    }
  }
  protected async save() {
    this.commitPending();
    await this._session.save();
  }
  protected undo() {
    this.commitPending();
    this.run(this._session.undo());
  }
  protected redo() {
    this.commitPending();
    this.run(this._session.redo());
  }
  private async requestClose() {
    if (this._closing) {
      return;
    }
    this._closing = true;
    try {
      this.commitPending();
      // Everything done so far is known after that
      await this._session.commit('Edit');
      if (this._session.dirty) {
        const answer = await DlgMessageBoxEx.messageBoxEx(
          `${this._title}##SaveSession`,
          `Save the changes of '${this._session.path}'?`,
          ['Yes', 'No', 'Cancel'],
          420
        );
        if (answer === 'Yes') {
          await this._session.save();
        } else if (answer === 'No') {
          await this._session.reload();
        } else {
          return;
        }
      }
      if (!this._session.closed) {
        // The session stays, for assistants to undo what they did
        this.close();
      }
    } finally {
      this._closing = false;
    }
  }

  private onKey(ev: KeyboardEvent): boolean {
    if (ImGui.GetIO().WantTextInput) {
      return false;
    }
    if (ev.type === 'keyup') {
      return this.onKeyUp(ev);
    }
    if (ev.type !== 'keydown') {
      return false;
    }
    const used = this.onHistoryKey(ev) || this.onKeyDown(ev);
    if (used) {
      ev.preventDefault();
    }
    return used;
  }
  private onHistoryKey(ev: KeyboardEvent): boolean {
    if (!ev.ctrlKey && !ev.metaKey) {
      return false;
    }
    switch (ev.key.toLowerCase()) {
      case 's':
        this.run(this.save());
        return true;
      case 'z':
        if (ev.shiftKey) {
          this.redo();
        } else {
          this.undo();
        }
        return true;
      case 'y':
        this.redo();
        return true;
      default:
        return false;
    }
  }
  /** Returns whether the key was used */
  protected abstract onKeyDown(ev: KeyboardEvent): boolean;
  protected onKeyUp(_ev: KeyboardEvent): boolean {
    return false;
  }

  override doRender(): void {
    if (ImGui.IsWindowFocused(ImGui.FocusedFlags.RootAndChildWindows)) {
      SessionDialog._focused = this as unknown as SessionDialog<AssetSession>;
    } else if (SessionDialog._focused === (this as unknown)) {
      SessionDialog._focused = null;
    }
    this.renderToolbar();
    if (this._session.conflict) {
      this.renderConflict();
    }
    const noScroll = ImGui.WindowFlags.NoScrollbar | ImGui.WindowFlags.NoScrollWithMouse;
    const size = new ImGui.ImVec2(0, -ImGui.GetFrameHeightWithSpacing());
    if (ImGui.BeginChild('##SessionBody', size, false, noScroll)) {
      this.renderBody();
    }
    ImGui.EndChild();
    this.renderStatus();
    this.renderPopups();
    const pending = this._pending;
    if (pending && !this._holding && !ImGui.IsAnyItemActive()) {
      if (!pending.typing || Date.now() - pending.at > TYPING_PAUSE) {
        this.commitPending();
      }
    }
  }
  protected abstract renderToolbar(): void;
  protected abstract renderLeft(): void;
  protected abstract renderView(): void;
  protected abstract renderRight(): void;
  protected renderPopups(): void {}
  private renderBody() {
    const noScroll = ImGui.WindowFlags.NoScrollbar | ImGui.WindowFlags.NoScrollWithMouse;
    const region = ImGui.GetContentRegionAvail();
    const origin = ImGui.GetCursorPos();
    const left = this._leftPanel;
    const right = this._rightPanel;
    left.left = origin.x;
    left.top = right.top = origin.y;
    left.height = right.height = region.y;
    right.left = origin.x + region.x - right.width;
    if (left.beginChild('##SessionLeft')) {
      this.renderLeft();
    }
    left.endChild();
    if (right.beginChild('##SessionRight')) {
      this.renderRight();
    }
    right.endChild();
    const x = left.left + left.width + 4;
    ImGui.SetCursorPos(new ImGui.ImVec2(x, origin.y));
    const width = right.left - 4 - x;
    if (width > 16) {
      if (ImGui.BeginChild('##SessionView', new ImGui.ImVec2(width, region.y), false, noScroll)) {
        this.renderView();
      }
      ImGui.EndChild();
    }
  }
  /** What to say about the selection in the bottom line */
  protected abstract getStatus(): string;

  protected iconButton(glyph: string, tooltip: string, enabled = true, selected = false) {
    const size = ImGui.GetFrameHeight();
    const colors = ImGui.GetStyle().Colors;
    if (selected) {
      ImGui.PushStyleColor(ImGui.Col.Button, colors[ImGui.Col.ButtonActive]);
    }
    if (!enabled) {
      ImGui.PushStyleColor(ImGui.Col.Text, colors[ImGui.Col.TextDisabled]);
    }
    const clicked = ImGui.Button(`${FontGlyph.glyphs[glyph]}##${tooltip}`, new ImGui.ImVec2(size + 4, 0));
    if (!enabled) {
      ImGui.PopStyleColor();
    }
    if (selected) {
      ImGui.PopStyleColor();
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(tooltip);
    }
    ImGui.SameLine();
    return clicked && enabled;
  }
  protected gap() {
    ImGui.Dummy(new ImGui.ImVec2(6, 0));
    ImGui.SameLine();
  }
  protected renderHistoryButtons() {
    const session = this._session;
    if (this.iconButton('floppy', 'Save (Ctrl+S)', session.dirty || !!this._pending)) {
      this.run(this.save());
    }
    const done = session.history.filter(({ done }) => done);
    const last = done[done.length - 1];
    const next = session.history[done.length];
    if (this.iconButton('ccw', last ? `Undo ${last.desc} (Ctrl+Z)` : 'Undo (Ctrl+Z)', session.canUndo)) {
      this.undo();
    }
    if (this.iconButton('cw', next ? `Redo ${next.desc} (Ctrl+Y)` : 'Redo (Ctrl+Y)', session.canRedo)) {
      this.redo();
    }
  }
  /** @param full - What the button to show everything is for */
  protected renderZoomButtons(view: { zoom: number; fit(): void }, full: string) {
    if (this.iconButton('minus', 'Zoom out (mouse wheel)')) {
      view.zoom /= 1.25;
    }
    const percent = `${Math.round(view.zoom * 100)}%`;
    if (ImGui.Button(`${percent}##zoom`, new ImGui.ImVec2(ImGui.CalcTextSize('0000%').x + 8, 0))) {
      view.zoom = 1;
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Show at its full size');
    }
    ImGui.SameLine();
    if (this.iconButton('plus', 'Zoom in (mouse wheel)')) {
      view.zoom *= 1.25;
    }
    if (this.iconButton('resize-full', `${full} (F)`)) {
      view.fit();
    }
  }
  /** A line of text in the color of warnings, with buttons to follow in the same line */
  protected warning(text: string) {
    ImGui.PushStyleColor(ImGui.Col.Text, new ImGui.ImVec4(1, 0.75, 0.3, 1));
    ImGui.AlignTextToFramePadding();
    ImGui.Text(text);
    ImGui.PopStyleColor();
    ImGui.SameLine();
  }
  private renderConflict() {
    this.warning('The file was changed outside of this window.');
    if (ImGui.Button('Load the file')) {
      this.run(this._session.reload());
    }
    ImGui.SameLine();
    if (ImGui.Button('Overwrite it')) {
      this.run(this.save());
    }
  }
  private renderStatus() {
    if (ImGui.Button('Save')) {
      this.run(this.save());
    }
    ImGui.SameLine();
    if (ImGui.Button('Close')) {
      this.run(this.requestClose());
    }
    ImGui.SameLine();
    ImGui.AlignTextToFramePadding();
    const saved = this._session.dirty || this._pending ? 'Not saved' : 'Saved';
    ImGui.TextDisabled([saved, this.getStatus()].filter((part) => !!part).join('    '));
  }
}
