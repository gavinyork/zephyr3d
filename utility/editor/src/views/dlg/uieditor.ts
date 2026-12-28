import type { Nullable, VFS } from '@zephyr3d/base';
import { ImGui } from '@zephyr3d/imgui';
import type { Texture2D } from '@zephyr3d/device';
import type { PropertyAccessor, PropertyValue, UIElement, UIStack } from '@zephyr3d/scene';
import { UICanvasSlot, UIPanel, getEngine } from '@zephyr3d/scene';
import { DialogRenderer } from '../../components/modal';
import { DockPannel, ResizeDirection } from '../../components/dockpanel';
import { PropertyEditor } from '../../components/grid';
import { customTextInput } from '../../components/textinput';
import { UICanvasView } from '../../components/uicanvasview';
import { UISlotView } from '../../components/uislotview';
import type { UIDropPlace } from '../../components/uitree';
import { UIElementTree, UI_CLASS_PAYLOAD } from '../../components/uitree';
import { FontGlyph } from '../../core/fontglyph';
import { assetEditorTitle } from '../../core/services/assetfiles';
import { ProjectService } from '../../core/services/project';
import type { UIAlignment } from '../../core/services/uieditactions';
import {
  addImages,
  addNewElement,
  alignSelected,
  copySelected,
  deleteSelected,
  duplicateSelected,
  getTargetContainer,
  getTopmost,
  moveElements,
  nudgeSelected,
  pasteElements,
  reorderSelected,
  wrapSelected
} from '../../core/services/uieditactions';
import type { UIEditSession } from '../../core/services/uieditsession';
import type { UIElementSpec } from '../../core/services/uielements';
import {
  UI_CLASS_NAMES,
  findScriptElements,
  getClassLabel,
  getElementClassLabel,
  getElementPath
} from '../../core/services/uielements';
import { UISessions } from '../../core/services/uisessions';
import { DlgMessage } from './messagedlg';
import { DlgMessageBoxEx } from './messageexdlg';

const CLASS_HINTS: Record<string, string> = {
  UICanvas: 'Places each element at any point, attached to its sides, corners or center',
  UIOverlay: 'Puts elements on top of one another',
  UIHBox: 'Puts elements in a row',
  UIVBox: 'Puts elements in a column',
  UIGrid: 'Puts elements in the cells of a table, row by row',
  UIScrollView: 'A column or row that can be longer than its view, and is scrolled',
  UIBox: 'A rectangle with a color or an image, behind what is in it',
  UIButton: 'A box that can be clicked',
  UIToggle: 'A checkbox, a switch, or one choice of several',
  UISlider: 'A bar with a thumb to choose a value',
  UITextInput: 'A field to type text into',
  UIText: 'Text of one or more lines',
  UIImage: 'An image',
  UIProgressBar: 'A bar that fills up with its value'
};

const LABELS: Record<string, string> = {
  UIHBox: 'Row (HBox)',
  UIVBox: 'Column (VBox)',
  UIScrollView: 'Scroll View',
  UITextInput: 'Text Input',
  UIProgressBar: 'Progress Bar'
};
const WRAPPERS = ['UICanvas', 'UIOverlay', 'UIHBox', 'UIVBox', 'UIGrid', 'UIScrollView', 'UIBox', 'UIButton'];

const IMAGE_PATTERN = /\.(?:png|jpe?g|tga|dds|webp|ktx2)$/i;
/** Text is typed without a sign of when it is done, so that a pause makes the undo step */
const TYPING_PAUSE = 600;

const SCREENS: { label: string; width: number; height: number }[] = [
  { label: 'Full HD 16:9', width: 1920, height: 1080 },
  { label: 'HD 16:9', width: 1280, height: 720 },
  { label: 'Ultrawide 21:9', width: 2560, height: 1080 },
  { label: 'Laptop 16:10', width: 1440, height: 900 },
  { label: 'Tablet 4:3', width: 1024, height: 768 },
  { label: 'Phone landscape', width: 844, height: 390 },
  { label: 'Phone portrait', width: 390, height: 844 }
];

const ALIGNMENTS: { alignment: UIAlignment; label: string }[] = [
  { alignment: 'left', label: 'Left' },
  { alignment: 'centerX', label: 'Center' },
  { alignment: 'right', label: 'Right' },
  { alignment: 'top', label: 'Top' },
  { alignment: 'centerY', label: 'Middle' },
  { alignment: 'bottom', label: 'Bottom' }
];

const NUDGE: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1]
};

/** Edits a user interface file */
export class DlgUIEditor extends DialogRenderer<void> {
  private static _focused: Nullable<DlgUIEditor> = null;
  /** What was copied, also for the windows of other files */
  private static _clipboard: UIElementSpec[] = [];
  private readonly _session: UIEditSession;
  private readonly _vfs: VFS;
  private readonly _leftPanel: DockPannel;
  private readonly _rightPanel: DockPannel;
  private readonly _tree: UIElementTree;
  private readonly _view: UICanvasView;
  private readonly _slotView: UISlotView;
  private readonly _props: PropertyEditor;
  /** What the property panel shows: the element selected last, or the document */
  private _shownPath = '';
  private _scripts: { path: string; err: string | null }[] = [];
  private _scriptTimer: ReturnType<typeof setTimeout> | null = null;
  /** A change made directly in the document that is to become an undo step */
  private _pending: Nullable<{ desc: string; at: number; typing: boolean }> = null;
  private _nudging = false;
  private _openMenu = false;
  private _customScreen: [number, number];
  private _closing = false;

  /** Shows the window for a file. The file is loaded if it is not being edited already. */
  static async editUI(path: string, width = 1200, height = 760) {
    const title = assetEditorTitle(path);
    const existing = DialogRenderer.findModeless(title);
    if (existing >= 0) {
      ImGui.SetWindowFocus(title);
      return;
    }
    const session = await UISessions.open(path);
    if (DialogRenderer.findModeless(title) >= 0) {
      // Opened twice meanwhile
      return;
    }
    const { x, y } = ImGui.GetIO().DisplaySize;
    void new DlgUIEditor(title, Math.min(width, x * 0.95), Math.min(height, y * 0.9), session).show();
  }
  /** Asks whether to save the files with changes. Returns false if the user cancels. */
  static async ensureSaved(): Promise<boolean> {
    for (const session of UISessions.all) {
      await session.commit('Edit').catch(() => false);
    }
    const { dirty } = UISessions;
    if (dirty.length === 0) {
      return true;
    }
    const answer = await DlgMessageBoxEx.messageBoxEx(
      'User Interface##SaveAllUI',
      `Save the changes of these user interfaces?\n\n${dirty.map(({ path }) => path).join('\n')}`,
      ['Yes', 'No', 'Cancel'],
      420
    );
    if (answer === 'Yes') {
      for (const session of dirty) {
        await session.save();
      }
    }
    return answer !== 'Cancel';
  }
  /** Gives a key to the window that has the focus. Returns whether it was used. */
  static handleKey(ev: KeyboardEvent): boolean {
    return this._focused?.onKey(ev) ?? false;
  }

  private constructor(id: string, width: number, height: number, session: UIEditSession) {
    super(id, width, height, false);
    this._session = session;
    this._vfs = ProjectService.VFS;
    this._leftPanel = new DockPannel(0, 0, 220, 0, 8, 140, 500, ResizeDirection.Right);
    this._rightPanel = new DockPannel(0, 0, 320, 0, 8, 220, 600, ResizeDirection.Left);
    this._tree = new UIElementTree(session);
    this._tree.on('drop_element', (path, { container, index }) =>
      this.run(moveElements(session, path, container, index))
    );
    this._tree.on('drop_class', (name, { container, index }: UIDropPlace) =>
      this.run(addNewElement(session, name, container, index))
    );
    this._tree.on('draw_context_menu', (element) => {
      if (!session.selection.includes(element)) {
        session.select([element]);
      }
      this.renderElementMenu();
    });
    this._view = new UICanvasView(session, {
      onDropClass: (name, container, x, y) =>
        this.run(addNewElement(session, name, container, undefined, { x, y })),
      onDropAssets: (paths, container, x, y) => this.run(this.dropAssets(paths, container, x, y)),
      onReorder: (element: UIElement, stack: UIStack, index: number) => {
        this.run(moveElements(session, getElementPath(element), stack, index));
      },
      onContextMenu: () => (this._openMenu = true)
    });
    this._customScreen = [this._view.screen.width, this._view.screen.height];
    this._slotView = new UISlotView(session, (desc) => this.changed(desc));
    this._props = new PropertyEditor(0.42);
    this._props.showLeadingColumn = false;
    this._props.showReset = true;
    this._props.on('object_property_changed', this.onPropertyChanged, this);
    session.on('selection_changed', this.showProperties, this);
    session.on('changed', this.onSessionChanged, this);
    session.on('closed', this.onSessionClosed, this);
    this._vfs.on('changed', this.onFileChanged, this);
    this.showProperties();
    this.refreshScripts();
  }
  override close(): void {
    this._vfs.off('changed', this.onFileChanged, this);
    if (this._scriptTimer) {
      clearTimeout(this._scriptTimer);
    }
    this._session.off('selection_changed', this.showProperties, this);
    this._session.off('changed', this.onSessionChanged, this);
    this._session.off('closed', this.onSessionClosed, this);
    this._tree.dispose();
    this._view.dispose();
    this._slotView.dispose();
    this._props.clear();
    if (DlgUIEditor._focused === this) {
      DlgUIEditor._focused = null;
    }
    super.close();
  }
  get session() {
    return this._session;
  }

  // Following the session

  private onSessionChanged() {
    this.id = assetEditorTitle(this._session.path);
    // Which properties there are may depend on the values of others
    this._props.refresh();
    this._tree.refreshStructure();
  }
  private onSessionClosed() {
    this.close();
  }
  private onFileChanged(_type: string, path: string) {
    if (/\.ts$/i.test(path)) {
      if (this._scriptTimer) {
        clearTimeout(this._scriptTimer);
      }
      this._scriptTimer = setTimeout(() => this.refreshScripts(), 500);
    }
  }
  private refreshScripts() {
    this._scriptTimer = null;
    findScriptElements().then(
      (scripts) => (this._scripts = scripts),
      (err) => console.error(`Listing the elements of the project failed: ${err}`)
    );
  }
  private showProperties() {
    const { selection, document } = this._session;
    const shown = selection[selection.length - 1] ?? document;
    const path = shown === document ? '' : getElementPath(shown as UIElement);
    if (shown === this._props.object) {
      return;
    }
    if (path === this._shownPath && shown.constructor === this._props.object?.constructor) {
      // The same one, made anew
      this._props.replaceObject(shown);
    } else {
      this._props.object = shown;
    }
    this._shownPath = path;
  }

  // Changes

  /** Shows what went wrong in an operation that runs on its own */
  private run(task: Promise<unknown>) {
    task.catch((err) => {
      if (!this._session.closed) {
        void DlgMessage.messageBox('User Interface', err instanceof Error ? err.message : `${err}`);
      }
    });
  }
  private changed(desc: string, typing = false) {
    if (this._pending && this._pending.desc !== desc) {
      this.commitPending();
    }
    this._pending = { desc, at: Date.now(), typing };
  }
  private commitPending() {
    if (this._pending) {
      this.run(this._session.commit(this._pending.desc));
      this._pending = null;
    }
  }
  /** Sets the property of the other selected elements that have it too */
  private onPropertyChanged(object: Nullable<object>, prop: PropertyAccessor<any>) {
    const { selection } = this._session;
    if (object && object === selection[selection.length - 1] && prop.name !== 'Name') {
      const manager = getEngine().resourceManager;
      const value: Required<PropertyValue> = { num: [0, 0, 0, 0], str: [''], bool: [false], object: [] };
      prop.get.call(object, value);
      const isUnset = !!prop.isSet && !prop.isSet.call(object);
      for (const other of selection.slice(0, -1)) {
        const same = manager
          .getAllPropertiesByClass(manager.getClassByObject(other))
          .find(({ name, type }) => name === prop.name && type === prop.type);
        if (same && isUnset) {
          same.unset?.call(other);
        } else {
          void same?.set?.call(other, value);
        }
      }
    }
    this.changed(`Change ${prop.options?.label ?? prop.name}`, prop.type === 'string' && !prop.options?.enum);
  }
  private async dropAssets(paths: readonly string[], container: UIPanel, x: number, y: number) {
    const images: { path: string; width: number; height: number }[] = [];
    for (const path of paths.filter((path) => IMAGE_PATTERN.test(path))) {
      const texture = await getEngine().resourceManager.fetchTexture<Texture2D>(path);
      if (texture) {
        images.push({ path, width: texture.width, height: texture.height });
      }
    }
    if (images.length > 0) {
      await addImages(this._session, images, container, { x, y });
    } else {
      throw new Error('Only images can be dropped here');
    }
  }
  private copy() {
    const specs = copySelected(this._session);
    if (specs.length > 0) {
      DlgUIEditor._clipboard = specs;
    }
    return specs.length > 0;
  }
  private paste() {
    if (DlgUIEditor._clipboard.length > 0) {
      const { selection } = this._session;
      // Next to what was copied, rather than into it
      const last = selection[selection.length - 1];
      const container =
        last?.parent && copyEquals(copySelected(this._session), DlgUIEditor._clipboard)
          ? last.parent
          : getTargetContainer(this._session);
      this.run(pasteElements(this._session, DlgUIEditor._clipboard, container));
    }
  }
  private async save() {
    this.commitPending();
    await this._session.save();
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
          'User Interface##SaveUI',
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

  private get hasSelection() {
    return this._session.selection.some((element) => !!element.parent);
  }
  private onKey(ev: KeyboardEvent): boolean {
    if (ImGui.GetIO().WantTextInput) {
      return false;
    }
    if (ev.type === 'keyup') {
      if (this._nudging && ev.key in NUDGE) {
        this._nudging = false;
        this.commitPending();
        return true;
      }
      return false;
    }
    if (ev.type !== 'keydown') {
      return false;
    }
    const used = this.onKeyDown(ev);
    if (used) {
      ev.preventDefault();
    }
    return used;
  }
  private onKeyDown(ev: KeyboardEvent): boolean {
    const session = this._session;
    if (ev.ctrlKey || ev.metaKey) {
      switch (ev.key.toLowerCase()) {
        case 's':
          this.run(this.save());
          return true;
        case 'z':
          this.commitPending();
          this.run(ev.shiftKey ? session.redo() : session.undo());
          return true;
        case 'y':
          this.commitPending();
          this.run(session.redo());
          return true;
        case 'c':
          this.copy();
          return true;
        case 'x':
          if (this.copy()) {
            this.run(deleteSelected(session));
          }
          return true;
        case 'v':
          this.paste();
          return true;
        case 'd':
          if (this.hasSelection) {
            this.run(duplicateSelected(session));
          }
          return true;
        case 'a': {
          const { root } = session.document;
          const container = session.selection[0]?.parent ?? root;
          session.select(container instanceof UIPanel ? container.children : []);
          return true;
        }
        default:
          return false;
      }
    }
    switch (ev.key) {
      case 'Delete':
      case 'Backspace':
        if (this.hasSelection) {
          this.run(deleteSelected(session));
        }
        return true;
      case 'Escape':
        if (this._view.playing) {
          this._view.stopPlaying();
        } else if (!this._view.cancelDrag()) {
          const [first] = session.selection;
          session.select(first?.parent && first.parent !== session.document.root ? [first.parent] : []);
        }
        return true;
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown': {
        const step = ev.shiftKey ? 10 : 1;
        const [x, y] = NUDGE[ev.key];
        if (nudgeSelected(session, x * step, y * step)) {
          this._nudging = true;
          this.changed('Move');
        }
        return true;
      }
      case 'f':
      case 'F':
        this._view.fit();
        return true;
      default:
        return false;
    }
  }

  // Drawing

  override doRender(): void {
    if (ImGui.IsWindowFocused(ImGui.FocusedFlags.RootAndChildWindows)) {
      DlgUIEditor._focused = this;
    } else if (DlgUIEditor._focused === this) {
      DlgUIEditor._focused = null;
    }
    this.renderToolbar();
    if (this._session.conflict) {
      this.renderConflict();
    }
    const bodyHeight = -ImGui.GetFrameHeightWithSpacing();
    const noScroll = ImGui.WindowFlags.NoScrollbar | ImGui.WindowFlags.NoScrollWithMouse;
    if (ImGui.BeginChild('##UIEditorBody', new ImGui.ImVec2(0, bodyHeight), false, noScroll)) {
      const region = ImGui.GetContentRegionAvail();
      const origin = ImGui.GetCursorPos();
      const left = this._leftPanel;
      const right = this._rightPanel;
      left.left = origin.x;
      left.top = right.top = origin.y;
      left.height = right.height = region.y;
      right.left = origin.x + region.x - right.width;
      if (left.beginChild('##UIEditorLeft')) {
        this.renderClasses();
        ImGui.Separator();
        this._tree.render(false);
      }
      left.endChild();
      if (right.beginChild('##UIEditorRight')) {
        this.renderProperties();
      }
      right.endChild();
      const x = left.left + left.width + 4;
      ImGui.SetCursorPos(new ImGui.ImVec2(x, origin.y));
      const width = right.left - 4 - x;
      if (width > 16) {
        if (ImGui.BeginChild('##UIEditorCanvas', new ImGui.ImVec2(width, region.y), false, noScroll)) {
          this._view.render();
        }
        ImGui.EndChild();
      }
    }
    ImGui.EndChild();
    this.renderStatus();
    if (this._openMenu) {
      this._openMenu = false;
      ImGui.OpenPopup('##UICanvasMenu');
    }
    if (ImGui.BeginPopup('##UICanvasMenu')) {
      this.renderElementMenu();
      ImGui.EndPopup();
    }
    this.commitWhenDone();
  }
  private commitWhenDone() {
    const pending = this._pending;
    if (pending && !this._nudging && !ImGui.IsAnyItemActive()) {
      if (!pending.typing || Date.now() - pending.at > TYPING_PAUSE) {
        this.commitPending();
      }
    }
  }

  private iconButton(glyph: string, tooltip: string, enabled = true, selected = false) {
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
  private gap() {
    ImGui.Dummy(new ImGui.ImVec2(6, 0));
    ImGui.SameLine();
  }
  private renderToolbar() {
    const session = this._session;
    const view = this._view;
    if (this.iconButton('floppy', 'Save (Ctrl+S)', session.dirty || !!this._pending)) {
      this.run(this.save());
    }
    const done = session.history.filter(({ done }) => done);
    const last = done[done.length - 1];
    const next = session.history[done.length];
    if (this.iconButton('ccw', last ? `Undo ${last.desc} (Ctrl+Z)` : 'Undo (Ctrl+Z)', session.canUndo)) {
      this.commitPending();
      this.run(session.undo());
    }
    if (this.iconButton('cw', next ? `Redo ${next.desc} (Ctrl+Y)` : 'Redo (Ctrl+Y)', session.canRedo)) {
      this.run(session.redo());
    }
    this.gap();
    this.renderScreenMenu();
    this.gap();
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
    if (this.iconButton('resize-full', 'Show the whole screen (F)')) {
      view.fit();
    }
    this.gap();
    if (this.iconButton('magnet', 'Snap to other elements, hold Alt not to', true, view.snapping)) {
      view.snapping = !view.snapping;
    }
    if (this.iconButton('object-group', 'Outline all elements', true, view.outlines)) {
      view.outlines = !view.outlines;
    }
    if (
      this.iconButton(
        view.playing ? 'stop' : 'play',
        view.playing
          ? 'Back to editing (Esc)'
          : 'Try out how it reacts to the mouse. Scripts do not run here.',
        true,
        view.playing
      )
    ) {
      if (view.playing) {
        view.stopPlaying();
      } else {
        this.commitPending();
        this.run(view.startPlaying());
      }
    }
    if (this.canAlign()) {
      this.gap();
      for (const { alignment, label } of ALIGNMENTS) {
        if (ImGui.Button(`${label}##align`)) {
          this.run(alignSelected(this._session, alignment));
        }
        if (ImGui.IsItemHovered()) {
          ImGui.SetTooltip(
            session.selection.length > 1
              ? 'Line up the selected elements with one another'
              : 'Line up the element with the canvas'
          );
        }
        ImGui.SameLine();
      }
    }
    ImGui.NewLine();
  }
  private canAlign() {
    const { selection } = this._session;
    const parent = selection[0]?.parent;
    return (
      !!parent &&
      !this._view.playing &&
      selection.every((element) => element.parent === parent && element.slot instanceof UICanvasSlot)
    );
  }
  private renderScreenMenu() {
    const { screen } = this._view;
    const { designWidth, designHeight } = this._session.document;
    const setScreen = (width: number, height: number) => {
      this._view.screen = { width, height };
      this._view.fit();
    };
    if (ImGui.Button(`${screen.width} x ${screen.height}##screen`)) {
      this._customScreen = [screen.width, screen.height];
      ImGui.OpenPopup('##UIScreens');
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Size of the screen to show the interface on');
    }
    if (ImGui.BeginPopup('##UIScreens')) {
      const screens = [{ label: 'Design size', width: designWidth, height: designHeight }, ...SCREENS];
      for (const { label, width, height } of screens) {
        const isShown = screen.width === width && screen.height === height;
        if (ImGui.MenuItem(`${label}##${label}`, `${width} x ${height}`, isShown)) {
          setScreen(width, height);
        }
      }
      ImGui.Separator();
      ImGui.SetNextItemWidth(140);
      ImGui.InputInt2('##custom', this._customScreen);
      ImGui.SameLine();
      if (ImGui.Button('Use')) {
        const [width, height] = this._customScreen.map((value) => Math.min(Math.max(value, 64), 8192));
        setScreen(width, height);
        ImGui.CloseCurrentPopup();
      }
      ImGui.EndPopup();
    }
    ImGui.SameLine();
  }
  private renderConflict() {
    ImGui.PushStyleColor(ImGui.Col.Text, new ImGui.ImVec4(1, 0.75, 0.3, 1));
    ImGui.AlignTextToFramePadding();
    ImGui.Text('The file was changed outside of this window.');
    ImGui.PopStyleColor();
    ImGui.SameLine();
    if (ImGui.Button('Load the file')) {
      this.run(this._session.reload());
    }
    ImGui.SameLine();
    if (ImGui.Button('Overwrite it')) {
      this.run(this.save());
    }
  }

  private renderClasses() {
    const rows = UI_CLASS_NAMES.length + (this._scripts.length > 0 ? this._scripts.length + 1 : 0);
    const height = Math.min(
      rows * ImGui.GetTextLineHeightWithSpacing() + 4,
      ImGui.GetContentRegionAvail().y * 0.45
    );
    ImGui.TextDisabled('Drag or double click to add');
    if (ImGui.BeginChild('##UIClasses', new ImGui.ImVec2(0, height), false)) {
      for (const name of UI_CLASS_NAMES) {
        this.renderClass(name, LABELS[name] ?? getClassLabel(name), CLASS_HINTS[name] ?? '');
      }
      if (this._scripts.length > 0) {
        ImGui.TextDisabled('Project');
        for (const { path, err } of this._scripts) {
          if (err) {
            ImGui.TextDisabled(`${getClassLabel(path)} (!)`);
            if (ImGui.IsItemHovered()) {
              ImGui.SetTooltip(`${path}\n${err}`);
            }
          } else {
            this.renderClass(path, getClassLabel(path), path);
          }
        }
      }
    }
    ImGui.EndChild();
  }
  private renderClass(name: string, label: string, hint: string) {
    ImGui.Selectable(`${label}##${name}`, false, ImGui.SelectableFlags.AllowDoubleClick);
    if (ImGui.IsItemHovered()) {
      if (hint) {
        ImGui.SetTooltip(hint);
      }
      if (ImGui.IsMouseDoubleClicked(ImGui.MouseButton.Left)) {
        this.run(addNewElement(this._session, name, getTargetContainer(this._session)));
      }
    }
    if (ImGui.BeginDragDropSource()) {
      ImGui.SetDragDropPayload(UI_CLASS_PAYLOAD, { name });
      ImGui.Text(label);
      ImGui.EndDragDropSource();
    }
  }

  private renderElementMenu() {
    const session = this._session;
    const { selection } = session;
    if (ImGui.BeginMenu('Add')) {
      const container = getTargetContainer(session);
      ImGui.TextDisabled(`To ${container.name || getElementClassLabel(container)}`);
      for (const name of UI_CLASS_NAMES) {
        if (ImGui.MenuItem(LABELS[name] ?? getClassLabel(name))) {
          this.run(addNewElement(session, name, container));
        }
      }
      const scripts = this._scripts.filter(({ err }) => !err);
      if (scripts.length > 0) {
        ImGui.Separator();
        for (const { path } of scripts) {
          if (ImGui.MenuItem(`${getClassLabel(path)}##${path}`)) {
            this.run(addNewElement(session, path, container));
          }
        }
      }
      ImGui.EndMenu();
    }
    ImGui.Separator();
    const enabled = this.hasSelection;
    if (ImGui.MenuItem('Cut', 'Ctrl+X', false, enabled) && this.copy()) {
      this.run(deleteSelected(session));
    }
    if (ImGui.MenuItem('Copy', 'Ctrl+C', false, enabled)) {
      this.copy();
    }
    if (ImGui.MenuItem('Paste', 'Ctrl+V', false, DlgUIEditor._clipboard.length > 0)) {
      this.paste();
    }
    if (ImGui.MenuItem('Duplicate', 'Ctrl+D', false, enabled)) {
      this.run(duplicateSelected(session));
    }
    if (ImGui.MenuItem('Delete', 'Del', false, enabled)) {
      this.run(deleteSelected(session));
    }
    ImGui.Separator();
    if (ImGui.MenuItem('Move Forward', null, false, enabled)) {
      this.run(reorderSelected(session, 1));
    }
    if (ImGui.MenuItem('Move Backward', null, false, enabled)) {
      this.run(reorderSelected(session, -1));
    }
    const [first] = selection;
    const canWrap =
      enabled && getTopmost(session.document, selection).every((element) => element.parent === first?.parent);
    if (ImGui.BeginMenu('Wrap In', canWrap)) {
      for (const name of WRAPPERS) {
        if (ImGui.MenuItem(LABELS[name] ?? getClassLabel(name))) {
          this.run(wrapSelected(session, name));
        }
      }
      ImGui.EndMenu();
    }
  }

  private renderProperties() {
    const { selection, document } = this._session;
    const element = selection[selection.length - 1];
    if (element) {
      ImGui.AlignTextToFramePadding();
      ImGui.Text(selection.length > 1 ? `${selection.length} elements` : getElementClassLabel(element));
      if (selection.length === 1) {
        ImGui.SameLine();
        const name: [string] = [element.name];
        if (customTextInput('##UIElementName', name, 'Name', 0, ImGui.GetContentRegionAvail().x)) {
          element.name = name[0];
          this._tree.refreshStructure();
          this.changed('Rename', true);
        }
        this._slotView.render(element);
      } else {
        ImGui.TextDisabled(`Showing ${element.name || getElementClassLabel(element)}, changing all of them`);
        ImGui.Separator();
      }
    } else {
      ImGui.Text('Document');
      ImGui.TextDisabled(`Made for ${document.designWidth} x ${document.designHeight}`);
      ImGui.Separator();
    }
    if (ImGui.BeginChild('##UIProperties', new ImGui.ImVec2(0, 0), false)) {
      this._props.render();
    }
    ImGui.EndChild();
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
    const { selection, dirty } = this._session;
    const parts = [
      dirty || this._pending ? 'Not saved' : 'Saved',
      selection.length === 1 ? getStatus(selection[0]) : ''
    ];
    ImGui.TextDisabled(parts.filter((part) => !!part).join('    '));
  }
}

/** Where an element is and how large, in units of the document */
function getStatus(element: UIElement) {
  const { x, y, width, height } = element.documentBounds;
  return `${Math.round(x)}, ${Math.round(y)}    ${Math.round(width)} x ${Math.round(height)}`;
}

function copyEquals(a: readonly UIElementSpec[], b: readonly UIElementSpec[]) {
  return JSON.stringify(a) === JSON.stringify(b);
}
