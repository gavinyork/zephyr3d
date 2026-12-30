import type { Nullable, VFS } from '@zephyr3d/base';
import { ImGui } from '@zephyr3d/imgui';
import type { Texture2D } from '@zephyr3d/device';
import type { PropertyAccessor, PropertyValue, UIPanel, UIStack } from '@zephyr3d/scene';
import {
  UICanvasSlot,
  UIElement,
  UIInstance,
  getEngine,
  isImageAtlasPath,
  isUIThemePath
} from '@zephyr3d/scene';
import { PropertyEditor } from '../../components/grid';
import { renderRegionGrid } from '../../components/regionpicker';
import { renderEditableCombo } from '../../components/editablecombo';
import { CustomInputTextFlags, customTextInput } from '../../components/textinput';
import { UICanvasView } from '../../components/uicanvasview';
import { UISlotView } from '../../components/uislotview';
import { UIBindingView } from '../../components/uibindingview';
import type { UIDropPlace } from '../../components/uitree';
import { UIElementTree, UI_CLASS_PAYLOAD } from '../../components/uitree';
import { eventBus } from '../../core/eventbus';
import { ProjectService } from '../../core/services/project';
import type { UIAlignment } from '../../core/services/uieditactions';
import {
  addImages,
  addInstances,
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
import type { UIElementSpec, UIScreenInsets } from '../../core/services/uielements';
import {
  UI_CLASS_NAMES,
  findElementByPath,
  findScriptElements,
  getChildElements,
  getClassLabel,
  getElementClassLabel,
  getElementPath,
  isContainer,
  toPropertyKey
} from '../../core/services/uielements';
import { getLanguageName } from '../../core/services/languagesession';
import { LanguageSessions } from '../../core/services/languagesessions';
import { moveTextToLanguages } from '../../core/services/languageactions';
import { getOwnMessage, getTextKey, suggestTextKey } from '../../core/services/languagetexts';
import { UISessions } from '../../core/services/uisessions';
import {
  canHaveStyle,
  extractSelected,
  getThemePath,
  hasOwnStyle,
  saveStyleToTheme
} from '../../core/services/uithemes';
import { DlgSaveFile } from './savefiledlg';
import { SessionDialog } from './sessiondialog';

const CLASS_HINTS: Record<string, string> = {
  UICanvas: 'Places each element at any point, attached to its sides, corners or center',
  UISafeArea: 'A canvas that keeps clear of the notch and the rounded corners of phones',
  UINodeLayer:
    'Puts each element where a node of the scene is on the screen, such as health bars over enemies. Select it to add some.',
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
  UIProgressBar: 'A bar that fills up with its value',
  UITouchControls:
    'Holds the sticks and buttons for playing on a phone. The game only shows it to who plays by touch.',
  UIVirtualStick: 'A thumbstick for the touch screen, which works like that of a gamepad',
  UIInstance: 'Shows another interface file. Drop one onto the canvas to add it.'
};

const LABELS: Record<string, string> = {
  UISafeArea: 'Safe Area',
  UINodeLayer: 'Node Layer',
  UIHBox: 'Row (HBox)',
  UIVBox: 'Column (VBox)',
  UIScrollView: 'Scroll View',
  UITextInput: 'Text Input',
  UIProgressBar: 'Progress Bar',
  UITouchControls: 'Touch Controls',
  UIVirtualStick: 'Virtual Stick',
  UIInstance: 'Instance (.zui)'
};
const WRAPPERS = ['UICanvas', 'UIOverlay', 'UIHBox', 'UIVBox', 'UIGrid', 'UIScrollView', 'UIBox', 'UIButton'];

const IMAGE_PATTERN = /\.(?:png|jpe?g|tga|dds|webp|ktx2)$/i;
const SCREENS: { label: string; width: number; height: number; insets?: UIScreenInsets }[] = [
  { label: 'Full HD 16:9', width: 1920, height: 1080 },
  { label: 'HD 16:9', width: 1280, height: 720 },
  { label: 'Ultrawide 21:9', width: 2560, height: 1080 },
  { label: 'Laptop 16:10', width: 1440, height: 900 },
  { label: 'Tablet 4:3', width: 1024, height: 768 },
  {
    label: 'Phone landscape',
    width: 844,
    height: 390,
    insets: { left: 47, top: 0, right: 47, bottom: 21 }
  },
  {
    label: 'Phone portrait',
    width: 390,
    height: 844,
    insets: { left: 0, top: 47, right: 0, bottom: 34 }
  }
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

/** Tells that a property follows the data, so that its value is only what the editor shows */
function getBindingHint(object: unknown, prop: PropertyAccessor<any>) {
  if (!(object instanceof UIElement)) {
    return null;
  }
  const key = prop.name === 'Visibility' ? 'visible' : toPropertyKey(prop.name);
  const binding = object.bindings.find(({ property }) => property === key || property === prop.name);
  return binding
    ? `Bound to '${binding.source}'. This value is what the editor shows, and the game where there are no data yet.`
    : null;
}

/** Edits a user interface, or the samples of a theme */
export class DlgUIEditor extends SessionDialog<UIEditSession> {
  /** What was copied, also for the windows of other files */
  private static _clipboard: UIElementSpec[] = [];
  private readonly _vfs: VFS;
  private readonly _tree: UIElementTree;
  private readonly _view: UICanvasView;
  private readonly _slotView: UISlotView;
  private readonly _bindingView: UIBindingView;
  private readonly _props: PropertyEditor;
  /** What the property panel shows: the element selected last, or the document */
  private _shownPath = '';
  private _scripts: { path: string; err: string | null }[] = [];
  private _scriptTimer: ReturnType<typeof setTimeout> | null = null;
  private _openMenu = false;
  /** An atlas that was dropped, of which a region is to be chosen */
  private _dropped: Nullable<{ path: string; container: string; x: number; y: number }> = null;
  private _customScreen: [number, number];
  /** Name of the style the look of the selected element is about to be saved as */
  private _styleName: Nullable<[string]> = null;
  /** Key the text of the selected element is about to get in the languages */
  private _textKey: Nullable<[string]> = null;

  /** Shows the window for a file. The file is loaded if it is not being edited already. */
  static async editUI(path: string, width = 1200, height = 760) {
    await this.showWindow(
      path,
      [width, height],
      (path) => UISessions.open(path),
      (title, width, height, session) => new DlgUIEditor(title, width, height, session)
    );
  }

  private constructor(id: string, width: number, height: number, session: UIEditSession) {
    super(id, width, height, session, session.isTheme ? 'Theme' : 'User Interface');
    this._vfs = ProjectService.VFS;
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
      onDropRegion: (atlas, name, container, x, y) => this.run(this.dropRegion(atlas, name, container, x, y)),
      onReorder: (element: UIElement, stack: UIStack, index: number) => {
        this.run(moveElements(session, getElementPath(element), stack, index));
      },
      onContextMenu: () => (this._openMenu = true),
      onOpen: (path) => eventBus.dispatchEvent('edit_ui', path)
    });
    this._customScreen = [this._view.screen.width, this._view.screen.height];
    this._slotView = new UISlotView(session, (desc) => this.changed(desc));
    this._bindingView = new UIBindingView((desc, typing) => this.changed(desc, typing));
    this._props = new PropertyEditor(0.42);
    this._props.showLeadingColumn = false;
    this._props.showReset = true;
    this._props.getLinkHint = getBindingHint;
    this._props.on('object_property_changed', this.onPropertyChanged, this);
    session.on('selection_changed', this.showProperties, this);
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
    this._tree.dispose();
    this._view.dispose();
    this._slotView.dispose();
    this._props.clear();
    super.close();
  }

  // Following the session

  protected override onSessionChanged() {
    super.onSessionChanged();
    // Which properties there are may depend on the values of others
    this._props.refresh();
    this._tree.refreshStructure();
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
  private async dropRegion(path: string, name: string, container: UIPanel, x: number, y: number) {
    const atlas = await getEngine().resourceManager.fetchImageAtlas(path);
    const region = atlas?.getRegion(name);
    if (!region) {
      throw new Error(`'${name}' is not in ${path} yet; save the atlas first`);
    }
    const image = { path, region: name, width: region.width, height: region.height };
    await addImages(this._session, [image], container, { x, y });
  }
  private async dropAssets(paths: readonly string[], container: UIPanel, x: number, y: number) {
    const atlas = paths.find(isImageAtlasPath);
    if (atlas && paths.length === 1) {
      this._dropped = { path: atlas, container: getElementPath(container), x, y };
      return;
    }
    const theme = paths.find(isUIThemePath);
    if (theme && paths.length === 1 && !this._session.isTheme) {
      await this._session.edit('Change Theme', 'user', (document) => {
        document.theme = theme;
      });
      return;
    }
    const interfaces = paths.filter((path) => /\.zui$/i.test(path));
    if (interfaces.length > 0) {
      await addInstances(this._session, interfaces, container, { x, y });
      return;
    }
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
      throw new Error('Only images, image atlases, themes and other user interfaces can be dropped here');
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
  private get hasSelection() {
    return this._session.selection.some((element) => !!element.parent);
  }
  protected override onKeyUp(ev: KeyboardEvent): boolean {
    if (this._holding && ev.key in NUDGE) {
      this._holding = false;
      this.commitPending();
      return true;
    }
    return false;
  }
  protected override onKeyDown(ev: KeyboardEvent): boolean {
    const session = this._session;
    if (ev.ctrlKey || ev.metaKey) {
      switch (ev.key.toLowerCase()) {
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
          session.select(getChildElements(container));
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
          this._holding = true;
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

  protected override renderLeft() {
    this.renderClasses();
    ImGui.Separator();
    this._tree.render(false);
  }
  protected override renderView() {
    this._view.render();
  }
  protected override renderPopups() {
    if (this._openMenu) {
      this._openMenu = false;
      ImGui.OpenPopup('##UICanvasMenu');
    }
    if (ImGui.BeginPopup('##UICanvasMenu')) {
      this.renderElementMenu();
      ImGui.EndPopup();
    }
    this.renderRegionPopup();
    this.renderStylePopup();
    this.renderTextKeyPopup();
  }
  private async askTextKey(element: UIElement) {
    const { table } = await LanguageSessions.open();
    this._textKey = [suggestTextKey(element, this._session.path, table)];
  }
  /** Asks for the key the text of the selected element gets in the languages */
  private renderTextKeyPopup() {
    const id = '##UITextKeyPopup';
    const [element] = this._session.selection;
    if (!this._textKey || !element) {
      this._textKey = null;
      return;
    }
    if (!ImGui.IsPopupOpen(id)) {
      ImGui.OpenPopup(id);
    }
    if (ImGui.BeginPopup(id)) {
      const [first] = getEngine().locale.languages;
      if (first) {
        ImGui.Text(`Move this text into the languages, as that for ${first.language}`);
        const flags = CustomInputTextFlags.EnterReturnsTrue;
        const isEntered = customTextInput('##UITextKey', this._textKey, 'Key', flags, 260);
        ImGui.SameLine();
        if (ImGui.Button('Move') || isEntered) {
          this.run(moveTextToLanguages(this._session, this._textKey[0]));
          this._textKey = null;
          ImGui.CloseCurrentPopup();
        }
      } else {
        ImGui.Text('The project has no languages yet.');
        if (ImGui.Button('Add them...')) {
          eventBus.dispatchEvent('edit_languages');
          this._textKey = null;
          ImGui.CloseCurrentPopup();
        }
      }
      ImGui.EndPopup();
    } else {
      this._textKey = null;
    }
  }
  /** Asks for the name of the style the look of the selected element is saved as */
  private renderStylePopup() {
    const id = '##UIStylePopup';
    const { document, selection } = this._session;
    const [element] = selection;
    if (!this._styleName || !element) {
      this._styleName = null;
      return;
    }
    if (!ImGui.IsPopupOpen(id)) {
      ImGui.OpenPopup(id);
    }
    if (ImGui.BeginPopup(id)) {
      const path = getThemePath(document);
      const label = getElementClassLabel(element);
      if (path) {
        ImGui.Text(`Move the look of this ${label} into ${path}`);
        ImGui.TextDisabled(`All of class ${label} look like it when the style has no name.`);
        const names = document.currentTheme?.getStyleNames(element) ?? [];
        renderEditableCombo('##UIStyleName', this._styleName, names, 260, false, 'No name');
        ImGui.SameLine();
        if (ImGui.Button('Save')) {
          this.run(saveStyleToTheme(this._session, this._styleName[0].trim()));
          this._styleName = null;
          ImGui.CloseCurrentPopup();
        }
      } else {
        ImGui.Text('There is no theme.');
        ImGui.TextDisabled(
          'Make one with Create > UI Theme in the assets, then set it as the Theme\nof this document or of the project (Project Settings).'
        );
      }
      ImGui.EndPopup();
    } else {
      this._styleName = null;
    }
  }
  private async extract() {
    const path = await DlgSaveFile.saveFile(
      'Extract to File',
      this._vfs,
      '/assets',
      'User Interface (*.zui)|*.zui',
      500,
      400
    );
    if (path) {
      await extractSelected(this._session, /\.zui$/i.test(path) ? path : `${path}.zui`);
    }
  }
  /** Lets a region of the atlas that was dropped be chosen */
  private renderRegionPopup() {
    const id = '##UIRegionPopup';
    const dropped = this._dropped;
    if (!dropped) {
      return;
    }
    if (!ImGui.IsPopupOpen(id)) {
      ImGui.OpenPopup(id);
    }
    if (ImGui.BeginPopup(id)) {
      const name = renderRegionGrid(dropped.path, '');
      if (name !== null) {
        const { document } = this._session;
        const container = findElementByPath(document, dropped.container);
        const target = isContainer(container) ? container : document.root;
        this.run(this.dropRegion(dropped.path, name, target as UIPanel, dropped.x, dropped.y));
        this._dropped = null;
        ImGui.CloseCurrentPopup();
      }
      ImGui.EndPopup();
    } else {
      this._dropped = null;
    }
  }
  protected override renderToolbar() {
    const session = this._session;
    const view = this._view;
    this.renderHistoryButtons();
    this.gap();
    this.renderScreenMenu();
    this.renderLanguageMenu();
    this.gap();
    this.renderZoomButtons(view, 'Show the whole screen');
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
    const setScreen = (width: number, height: number, insets?: UIScreenInsets) => {
      this._view.screen = { width, height, insets };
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
      const screens: typeof SCREENS = [
        { label: 'Design size', width: designWidth, height: designHeight },
        ...SCREENS
      ];
      for (const { label, width, height, insets } of screens) {
        const isShown = screen.width === width && screen.height === height;
        if (ImGui.MenuItem(`${label}##${label}`, `${width} x ${height}`, isShown)) {
          setScreen(width, height, insets);
        }
        if (insets && ImGui.IsItemHovered()) {
          ImGui.SetTooltip('With a notch. Elements in a Safe Area keep clear of the shaded edges.');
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
  /** The language interfaces are shown in, in all windows */
  private renderLanguageMenu() {
    const { language, languages } = getEngine().locale;
    if (languages.length === 0) {
      return;
    }
    if (ImGui.Button(`${language}##language`)) {
      ImGui.OpenPopup('##UILanguages');
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Language to show interfaces in');
    }
    if (ImGui.BeginPopup('##UILanguages')) {
      for (const { language: other, name } of languages) {
        const label = `${name || getLanguageName(other)}##${other}`;
        if (ImGui.MenuItem(label, other, other === language)) {
          this.run(LanguageSessions.setLanguage(other));
        }
      }
      ImGui.Separator();
      if (ImGui.MenuItem('Edit Texts...')) {
        eventBus.dispatchEvent('edit_languages');
      }
      ImGui.EndPopup();
    }
    ImGui.SameLine();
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
    const single = selection.length === 1;
    if (first instanceof UIInstance && single && first.source) {
      ImGui.Separator();
      if (ImGui.MenuItem(`Open ${first.source.slice(first.source.lastIndexOf('/') + 1)}`)) {
        eventBus.dispatchEvent('edit_ui', first.source);
      }
    } else if (!session.isTheme) {
      ImGui.Separator();
      if (ImGui.MenuItem('Extract to File...', null, false, enabled && single)) {
        this.run(this.extract());
      }
      if (ImGui.MenuItem('Save Style to Theme...', null, false, single && hasOwnStyle(first))) {
        this._styleName = [first.styleName];
      }
    }
  }

  protected override renderRight() {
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
        if (canHaveStyle(element)) {
          this.renderStyle(element);
        }
        this._slotView.render(element);
        if (!this._session.isTheme) {
          this.renderTextKey(element);
          this._bindingView.render(element);
        }
      } else {
        ImGui.TextDisabled(`Showing ${element.name || getElementClassLabel(element)}, changing all of them`);
        ImGui.Separator();
      }
    } else {
      ImGui.Text(this._session.isTheme ? 'Theme' : 'Document');
      if (this._session.isTheme) {
        ImGui.PushStyleColor(ImGui.Col.Text, ImGui.GetStyle().Colors[ImGui.Col.TextDisabled]);
        ImGui.TextWrapped(
          'Each element is a sample: the look that is set on it is that of all elements of its class, or of those with the same Style Name. What is in a box or a button only shows how it looks.'
        );
        ImGui.PopStyleColor();
      } else {
        ImGui.TextDisabled(`Made for ${document.designWidth} x ${document.designHeight}`);
      }
      ImGui.Separator();
    }
    if (ImGui.BeginChild('##UIProperties', new ImGui.ImVec2(0, 0), false)) {
      this._props.render();
    }
    ImGui.EndChild();
  }
  /** Where the text of the element comes from if it is in the languages, or what moves it there */
  private renderTextKey(element: UIElement) {
    const key = getTextKey(element);
    if (key) {
      const { locale } = getEngine();
      if (locale.languages.length > 0 && !locale.current.has(key)) {
        ImGui.PushStyleColor(ImGui.Col.Text, new ImGui.ImVec4(1, 0.75, 0.3, 1));
        ImGui.TextWrapped(`There is no text '${key}' in the languages`);
        ImGui.PopStyleColor();
      } else if (ImGui.Button('Edit this text in all languages...')) {
        eventBus.dispatchEvent('edit_languages', undefined, key);
      }
    } else if (key === '' && getOwnMessage(element)) {
      if (ImGui.Button('Translate this text...')) {
        this.run(this.askTextKey(element));
      }
      if (ImGui.IsItemHovered()) {
        ImGui.SetTooltip('Moves it into the languages of the project, where it can be different in each');
      }
    } else {
      return;
    }
    ImGui.Separator();
  }
  /** The style name, and what puts the look of the element into the theme */
  private renderStyle(element: UIElement) {
    const { document, isTheme } = this._session;
    ImGui.AlignTextToFramePadding();
    ImGui.TextDisabled('Style');
    ImGui.SameLine();
    const canSave = !isTheme && hasOwnStyle(element);
    const width = ImGui.GetContentRegionAvail().x - (canSave ? ImGui.GetFrameHeight() + 8 : 0);
    const name: [string] = [element.styleName];
    const names = document.currentTheme?.getStyleNames(element) ?? [];
    const hint = isTheme ? 'For all of the class' : 'That of the class';
    if (renderEditableCombo('##UIStyle', name, names, width, false, hint)) {
      element.styleName = name[0];
      this._props.refresh();
      this._tree.refreshStructure();
      this.changed('Change StyleName', true);
    }
    if (canSave) {
      ImGui.SameLine();
      if (this.iconButton('export', 'Move the look set on this element into the theme')) {
        this._styleName = [element.styleName];
      }
      ImGui.NewLine();
    }
  }
  protected override getStatus() {
    const { selection } = this._session;
    return selection.length === 1 ? getStatus(selection[0]) : '';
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
