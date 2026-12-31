import type { Nullable } from '@zephyr3d/base';
import { ASSERT } from '@zephyr3d/base';
import { getApp, getDevice } from '../app/api';
import type { Engine } from '../app/engine';
import type { InputEventMap, InputManager } from '../app/inputmgr';
import type { Scene } from '../scene';
import type { SceneNode } from '../scene/scene_node';
import type { UIDocument } from './document';
import type { UIDrag } from './drag';
import type { UIInstance } from './instance';
import { getUIInstances } from './instance';
import type { UIPointerInput } from './events';
import { createUIKeyboard } from './keyboard';
import { registerScriptElements } from './script_element';
import { readSafeInsets, watchSafeInsets } from './safe_insets';
import type { UITextInput } from './text_input';
import type { UIInsets } from './types';

/** @public */
export type UIOpenOptions = {
  /** Sets {@link UIDocument.zOrder} */
  zOrder?: number;
  /** Sets {@link UIDocument.modal} */
  modal?: boolean;
};

/**
 * Makes the keyboard that is shown while a text field is edited with a gamepad. It types with
 * {@link UITextInput.insertText} and the other methods of the field, and is closed when the field is not
 * edited any more. The text is kept when it is closed by something else.
 *
 * @returns The keyboard, or null to type with that of the computer
 *
 * @public
 */
export type UIKeyboardFactory = (input: UITextInput) => Nullable<UIDocument> | Promise<Nullable<UIDocument>>;

/**
 * When {@link UITouchControls} are shown.
 *
 * - `auto`: while the player touches the screen, and from the beginning on devices that are used that way.
 *   Not any more once a key, a mouse button or a gamepad is used, until the screen is touched again.
 * - `always`: on every device, where the mouse works them too.
 * - `never`: on no device.
 *
 * @public
 */
export type UITouchControlsMode = 'auto' | 'always' | 'never';

/** How far a stick has to be pushed to move the focus */
const STICK_THRESHOLD = 0.5;
const ARROWS: Partial<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1]
};
const ACTIVATE_KEYS = ['Enter', 'NumpadEnter', 'Space'];
/** How fast the right stick moves the content of a scroll view, in units of the document per second */
const SCROLL_SPEED = 1500;
/** How far one step of the wheel goes when it is not given in pixels, by its unit: lines or pages */
const WHEEL_UNITS: Partial<Record<number, number>> = { 1: 16, 2: 400 };

/**
 * The user interface over the game: opens documents, draws them on top of everything else, and gives
 * them input before the game gets it. Available as {@link Engine.ui}.
 *
 * @example
 * ```ts
 * const hud = await getEngine().ui.open('/assets/ui/hud.zui');
 * hud.get('score', UIText).text = '100';
 * hud.get('pause', UIButton).on('click', () => pause());
 * hud.close();
 * ```
 *
 * @public
 */
export class UIManager {
  private readonly _engine: Engine;
  /** In the order they were opened */
  private readonly _opened: UIDocument[] = [];
  /** Documents that belong to scenes, whether they are shown or not */
  private readonly _sceneDocuments: Map<Scene, Promise<UIDocument[]>> = new Map();
  /** Documents of scenes that are not shown */
  private readonly _waiting: Set<UIDocument> = new Set();
  /** The scenes that are shown */
  private _scenes: ReadonlySet<Scene> = new Set();
  /** In the order they are drawn, the last is on top */
  private _documents: readonly UIDocument[] = [];
  /** The same with those that are closed, but still seen until their elements are gone */
  private _drawn: readonly UIDocument[] = [];
  private _safeInsets: Nullable<Readonly<UIInsets>> = null;
  /** What the browser tells, null when it has to be asked again */
  private _deviceInsets: Nullable<UIInsets> = null;
  private _font = '';
  private _fontFamily = '';
  private _theme = '';
  private _input: Nullable<InputManager> = null;
  /** Pointers that were pressed on something behind the interface, which keeps them until released */
  private readonly _foreignPointers: Set<number> = new Set();
  /** Pointers whose last release went to a document, and so does the click that comes with it */
  private readonly _usedReleases: Set<number> = new Set();
  /** Where the mouse was last, null when it is not over the canvas */
  private _mouse: Nullable<UIPointerInput> = null;
  /** Whether something else may be under the mouse than when it moved last */
  private _hoverDirty = false;
  /** @internal */
  _drag: Nullable<UIDrag> = null;
  /** The modal ones among the open documents */
  private _modals: readonly UIDocument[] = [];
  private _relockPointer = false;
  private _cursor = '';
  private _direction = '';
  private _repeatTime = 0;
  private _repeats = 0;
  private _usesGamepad = false;
  private _touchControlsShown: Nullable<boolean> = null;
  /** When sticks and buttons for the touch screen are shown, see {@link UITouchControls} */
  touchControls: UITouchControlsMode = 'auto';
  /**
   * Makes the keyboard for text fields that are edited with a gamepad, {@link createUIKeyboard} by default.
   * Null to have none.
   */
  keyboard: Nullable<UIKeyboardFactory> = createUIKeyboard;
  /** @internal */
  constructor(engine: Engine) {
    this._engine = engine;
  }
  /** The open documents, from the bottom to the top */
  get documents(): readonly UIDocument[] {
    return this._documents;
  }
  /** What is being dragged, null when nothing is. See {@link UIElement.draggable}. */
  get drag(): Nullable<UIDrag> {
    return this._drag?._ended ? null : this._drag;
  }
  /** Whether the interface was used last with a gamepad, and not with a mouse, a finger or keys */
  get usesGamepad() {
    return this._usesGamepad;
  }
  /** Whether {@link UITouchControls} are shown now */
  get touchControlsShown(): boolean {
    return (this._touchControlsShown ??= this.wantsTouchControls());
  }
  /**
   * Font file for text where neither the element nor the document has one. When empty, or for characters
   * it does not have, the fonts of the system are used.
   */
  get font() {
    return this._font;
  }
  set font(value: string) {
    this._font = value ?? '';
    this._drawn.forEach((document) => (document.font = document.font));
  }
  /** CSS family of the system font, where neither the element nor the document has one */
  get fontFamily() {
    return this._fontFamily;
  }
  set fontFamily(value: string) {
    this._fontFamily = value ?? '';
    this._drawn.forEach((document) => (document.fontFamily = document.fontFamily));
  }
  /**
   * How the elements of documents without a theme of their own look: a `.ztheme` file, see {@link UITheme}.
   * Set it to give the whole interface another look, also while it is shown.
   */
  get theme() {
    return this._theme;
  }
  set theme(value: string) {
    this._theme = value ?? '';
  }
  /**
   * Space at the edges of the canvas in CSS pixels that the notch, the rounded corners and the bar of a phone
   * take. Elements in a {@link UISafeArea} keep clear of it. The browser tells how much it is, if the page
   * has `viewport-fit=cover` in its viewport tag as those made by the editor do. Set it where an app that
   * shows the page knows better, or to try it out; null goes back to what the browser says.
   */
  get safeInsets(): Readonly<UIInsets> {
    return this._safeInsets ?? (this._deviceInsets ??= readSafeInsets(getApp()?.options.canvas));
  }
  set safeInsets(value: Nullable<Readonly<UIInsets>>) {
    this._safeInsets = value && { ...value };
  }
  /**
   * Loads a document without showing it. Its images and fonts are loaded when the promise resolves.
   *
   * @param path - A `.zui` file
   * @throws If the file can not be read or is not a user interface
   */
  async load(path: string): Promise<UIDocument> {
    const { resourceManager, VFS } = this._engine;
    path = VFS.normalizePath(path);
    const content = JSON.parse((await VFS.readFile(path, { encoding: 'utf8' })) as string);
    if (content?.type !== 'UIDocument' || !content.data) {
      throw new Error(`UIManager: '${path}' is not a user interface`);
    }
    await registerScriptElements(content.data, this._engine);
    const document = await resourceManager.deserializeObject<UIDocument>({ path }, content.data);
    if (!document) {
      throw new Error(`UIManager: can not load '${path}'`);
    }
    await this.prepare(document);
    return document;
  }
  /**
   * Shows a document over the game, on top of the ones with the same {@link UIDocument.zOrder}.
   *
   * @param source - A `.zui` file, or a document made by code
   * @returns The document, to be closed with {@link UIDocument.close}. Elements in it with a
   * {@link UIElement.showEffect} are still on their way.
   * @throws If the file can not be read or is not a user interface
   */
  async open(source: string | UIDocument, options?: UIOpenOptions): Promise<UIDocument> {
    const document = typeof source === 'string' ? await this.load(source) : source;
    if (options?.zOrder !== undefined) {
      document.zOrder = options.zOrder;
    }
    if (options?.modal !== undefined) {
      document.modal = options.modal;
    }
    if (!this._opened.includes(document)) {
      this.listen();
      if (this._documents.length === 0) {
        this._usesGamepad = this._input!.lastDevice === 'gamepad';
      }
      const showFocus = this._usesGamepad || this._documents.some(({ focusVisible }) => focusVisible);
      this._opened.push(document);
      document._setManager(this);
      this._documentChanged();
      if (typeof source !== 'string') {
        await this.prepare(document);
      }
      // Those of the document may use what is in an instance
      await Promise.all(getUIInstances(document.root).map((instance) => this._attachScripts(instance)));
      await this._engine._attachDeclaredScripts(document);
      if (document.modal && showFocus && !document.disposed) {
        // Without a mouse the player has to see where the interface begins
        document.focusDefault();
      }
    }
    return document;
  }
  /**
   * Gets the document of a file, if it is open or belongs to a scene that was loaded, see
   * {@link Scene.uiFiles}.
   *
   * @param path - A `.zui` file
   * @returns The one opened last if there are several, null if there is none
   */
  find(path: string): Nullable<UIDocument> {
    const { resourceManager, VFS } = this._engine;
    path = VFS.normalizePath(path);
    return (
      [...this._opened.filter((document) => !document._isClosing), ...this._waiting]
        .reverse()
        .find((document) => resourceManager.getAssetId(document) === path) ?? null
    );
  }
  /** Closes all documents. Resolves when nothing of them is seen any more, see {@link UIDocument.close}. */
  async closeAll(): Promise<void> {
    await Promise.all([...this._drawn].reverse().map((document) => document.close()));
  }
  /**
   * Writes a document to a `.zui` file.
   */
  async save(document: UIDocument, path: string) {
    const { resourceManager, VFS } = this._engine;
    const data = await resourceManager.serializeObject(document);
    await VFS.writeFile(path, JSON.stringify({ type: 'UIDocument', data }, null, 2), {
      encoding: 'utf8',
      create: true
    });
  }
  /** @internal */
  async _attachScripts(instance: UIInstance): Promise<void> {
    await this._engine._attachDeclaredScripts(instance);
  }
  /** @internal */
  _loadSceneDocuments(scene: Scene): Promise<UIDocument[]> {
    let loading = this._sceneDocuments.get(scene);
    if (!loading) {
      if (scene.uiFiles.length === 0) {
        return Promise.resolve([]);
      }
      loading = Promise.all(
        scene.uiFiles
          .filter((path) => !!path)
          .map((path) =>
            this.load(path).catch((err) => {
              console.error(`Load user interface '${path}' of the scene failed: ${err}`);
              return null;
            })
          )
      ).then((loaded) => {
        const documents = loaded.filter((document) => !!document);
        if (scene.disposed) {
          documents.forEach((document) => document.close());
          return [];
        }
        documents.forEach((document) => this._waiting.add(document));
        return documents;
      });
      this._sceneDocuments.set(scene, loading);
      scene.once('dispose', () => {
        this._sceneDocuments.delete(scene);
        loading!.then((documents) =>
          documents.forEach((document) => {
            this._waiting.delete(document);
            document.close();
          })
        );
      });
    }
    return loading;
  }
  /** @internal */
  _renderablesChanged(renderables: Nullable<object>[]) {
    const scenes = new Set(
      renderables.filter((renderable): renderable is Scene => !!(renderable as Nullable<Scene>)?.uiFiles)
    );
    const old = this._scenes;
    this._scenes = scenes;
    for (const scene of old) {
      if (!scenes.has(scene)) {
        void this.showSceneDocuments(scene, false);
      }
    }
    for (const scene of scenes) {
      if (!old.has(scene)) {
        void this.showSceneDocuments(scene, true);
      }
    }
  }
  /** @internal */
  _update(deltaTime: number) {
    if (this._drawn.length > 0) {
      const { touchControlsShown } = this;
      this._touchControlsShown = this.wantsTouchControls();
      if (this._touchControlsShown !== touchControlsShown) {
        this._drawn.forEach((document) => document._touchControlsChanged());
      }
      this.pollGamepad(deltaTime);
      for (const document of this._drawn) {
        document.update(deltaTime);
      }
      this.refreshHover();
    }
    this._drag?._update(deltaTime);
  }
  private wantsTouchControls() {
    if (this.touchControls !== 'auto') {
      return this.touchControls === 'always';
    }
    const device = getApp()?.inputManager?.lastDevice;
    return device
      ? device === 'touch'
      : // Whether what the player mainly points with is a finger
        typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  }
  /** @internal */
  _render() {
    for (const document of this._drawn) {
      this.updateSafeInsets(document);
      document.render(null);
    }
    if (this.drag) {
      const device = getDevice();
      device.pushDeviceStates();
      try {
        device.setFramebuffer(null);
        this.drag._render(device.getBackBufferWidth(), device.getBackBufferHeight());
      } finally {
        device.popDeviceStates();
      }
    }
  }
  /** @internal */
  _getDropDocuments(): readonly UIDocument[] {
    return this.getInputDocuments().reverse();
  }
  /** @internal */
  _dragReleased() {
    // The mouse is over something again
    this._hoverDirty = true;
  }
  /**
   * Finds a node by its name or id in the scenes that are shown
   * @internal
   */
  _findNode(name: string): Nullable<SceneNode> {
    for (const scene of this._scenes) {
      const node = scene.findNodeByName(name) ?? scene.findNodeById(name);
      if (node) {
        return node;
      }
    }
    return null;
  }
  /** @internal */
  _documentChanged() {
    // Stable, so that among equals the one opened last is on top
    this._drawn = [...this._opened].sort((a, b) => a.zOrder - b.zOrder);
    this._documents = this._drawn.filter((document) => !document._isClosing);
    this._hoverDirty = true;
    const inputDocuments = this.getInputDocuments();
    for (const document of this._documents) {
      if (!inputDocuments.includes(document)) {
        // It does not get to know any more when they are released
        document._releasePointers();
      }
    }
    const modals = this._documents.filter((document) => document.modal);
    if (modals.some((document) => !this._modals.includes(document))) {
      this._drag?.cancel();
    }
    this._modals = modals;
    const modal = modals.length > 0;
    const input = this._input;
    if (!input) {
      return;
    }
    input._setCaptured(modal);
    if (modal && input.pointerLocked) {
      this._relockPointer = true;
      input.exitPointerLock();
    } else if (!modal && this._relockPointer) {
      this._relockPointer = false;
      // The browser may refuse when the document was not closed by something the user did
      input.requestPointerLock().catch(() => {});
    }
  }
  /** @internal */
  _elementsMoved() {
    this._hoverDirty = true;
  }
  /** @internal */
  _removeDocument(document: UIDocument) {
    const index = this._opened.indexOf(document);
    if (index >= 0) {
      this._opened.splice(index, 1);
      document._setManager(null);
      this._documentChanged();
      this.updateCursor();
    }
  }
  private async showSceneDocuments(scene: Scene, show: boolean) {
    for (const document of await this._loadSceneDocuments(scene)) {
      // It may have changed while they were loading, or in a script of one of them
      if (document.disposed || show !== this._scenes.has(scene)) {
        continue;
      }
      if (show) {
        this._waiting.delete(document);
        await this.open(document);
      } else {
        this._removeDocument(document);
        this._waiting.add(document);
      }
    }
  }
  private updateSafeInsets(document: UIDocument) {
    const { left, top, right, bottom } = this.safeInsets;
    const ratio = getDevice().getScaleX();
    document.setSafeInsets({
      left: left * ratio,
      top: top * ratio,
      right: right * ratio,
      bottom: bottom * ratio
    });
  }
  private async prepare(document: UIDocument) {
    const device = getDevice();
    this.updateSafeInsets(document);
    document.setTargetSize(device.getBackBufferWidth(), device.getBackBufferHeight(), device.getScaleX());
    await document.whenReady();
  }
  private listen() {
    if (!this._input) {
      const app = getApp();
      ASSERT(!!app, 'UIManager: there is no application');
      this._input = app.inputManager;
      // Before the game, whenever its handlers were added
      this._input.useFirst(this.handleInput, this);
      watchSafeInsets(() => (this._deviceInsets = null));
      app.options.canvas.addEventListener('pointerleave', (ev) => {
        this._documents.forEach((document) => document.leavePointer(ev.pointerId));
        this._mouse = null;
        this.updateCursor();
      });
    }
  }
  /** Documents that can get input: those from the topmost modal one up, the last on top */
  private getInputDocuments() {
    let first = this._documents.length - 1;
    while (first > 0 && !this._documents[first].modal) {
      first--;
    }
    return this._documents.slice(Math.max(0, first));
  }
  private get hasModal() {
    return this._documents.some((document) => document.modal);
  }
  /** The document that gets keys and gamepad input, if any */
  private getNavigationDocument() {
    const documents = this.getInputDocuments();
    for (let i = documents.length - 1; i >= 0; i--) {
      if (documents[i].modal || documents[i].focusedElement) {
        return documents[i];
      }
    }
    return null;
  }
  private handleInput(ev: InputEventMap[keyof InputEventMap], type?: string): boolean {
    if (this._documents.length === 0 && !this._drag) {
      return false;
    }
    if (ev.type === 'pointerdown' || ev.type === 'keydown') {
      this._usesGamepad = false;
    }
    switch (type ?? ev.type) {
      case 'pointerdown':
      case 'pointermove':
      case 'pointerup':
      case 'pointercancel':
      case 'wheel':
        return this.handlePointer(ev as PointerEvent | WheelEvent) || this.hasModal;
      case 'click':
      case 'dblclick':
        return this._usedReleases.has((ev as PointerEvent).pointerId) || this.hasModal;
      case 'contextmenu': {
        const { x, y } = getPixelPosition(ev as PointerEvent);
        return (
          this.hasModal ||
          this.getInputDocuments().some((document) =>
            document.hitTest(x / document.scale, y / document.scale)
          )
        );
      }
      case 'keydown':
      case 'keyup':
        return this.handleKey(ev as KeyboardEvent) || this.hasModal;
      default:
        return this.hasModal;
    }
  }
  private handlePointer(ev: PointerEvent | WheelEvent): boolean {
    const type = ev.type as UIPointerInput['type'];
    const isWheel = type === 'wheel';
    const wheel = ev as WheelEvent;
    // The wheel belongs to the mouse, whose pointer id is not known here and does not matter
    const pointerId = isWheel ? -1 : (ev as PointerEvent).pointerId;
    const released = type === 'pointerup' || type === 'pointercancel';
    if (type === 'pointerup') {
      this._usedReleases.delete(pointerId);
    }
    if (this._foreignPointers.has(pointerId)) {
      if (released) {
        this._foreignPointers.delete(pointerId);
      }
      return false;
    }
    if (this._input!.pointerLocked) {
      // There is no pointer on the screen
      this._mouse = null;
      this._drag?.cancel();
      this._documents.forEach((document) => document.leavePointer(pointerId));
      return false;
    }
    const device = getDevice();
    const unit = WHEEL_UNITS[wheel.deltaMode] ?? 1;
    const input: UIPointerInput = {
      type,
      ...getPixelPosition(ev),
      pointerId,
      pointerType: isWheel ? 'mouse' : ((ev as PointerEvent).pointerType as UIPointerInput['pointerType']),
      button: Math.max(0, ev.button),
      deltaX: isWheel ? wheel.deltaX * unit * device.getScaleX() : 0,
      deltaY: isWheel ? wheel.deltaY * unit * device.getScaleY() : 0
    };
    if (!isWheel && input.pointerType === 'mouse') {
      this._mouse = { ...input, type: 'pointermove' };
    }
    if (type === 'pointermove' && input.pointerType === 'mouse' && (ev as PointerEvent).buttons === 0) {
      // Its button was released where the page did not see it
      this.dropPointer(pointerId);
    }
    const used = this.routePointer(input);
    if (type === 'pointerdown' && !used && !this.hasModal) {
      this._foreignPointers.add(pointerId);
    }
    if (type === 'pointerup' && used) {
      this._usedReleases.add(pointerId);
    }
    this.updateCursor(pointerId);
    return used;
  }
  /** Gives a pointer to the topmost document that uses it, and takes it from the others */
  private routePointer(input: UIPointerInput, isRefresh = false) {
    const pointerId = input.pointerId ?? 0;
    if (this._drag?.pointerId === pointerId && input.type !== 'wheel') {
      if (input.type !== 'pointerdown') {
        this._drag._handlePointer(input);
        return true;
      }
      this.dropPointer(pointerId);
    }
    const documents = this.getInputDocuments();
    let used = false;
    const owner = documents.find((document) => document.isPointerCaptured(pointerId));
    if (owner) {
      used = owner._handlePointer(input, isRefresh);
    } else {
      for (const document of [...this._documents].reverse()) {
        if (used || !documents.includes(document)) {
          document.leavePointer(pointerId);
        } else {
          used = document._handlePointer(input, isRefresh);
        }
      }
    }
    return used;
  }
  /** Ends the drag of a pointer that is not pressed any more */
  private dropPointer(pointerId: number) {
    if (this._drag?.pointerId === pointerId) {
      this._drag.cancel();
      this._drag = null;
    }
  }
  /** Finds out what is under a mouse that does not move after the interface did */
  private refreshHover() {
    this._documents.forEach((document) => document.updateLayout());
    const mouse = this._mouse;
    if (this._hoverDirty) {
      this._drag?._refresh();
    }
    if (
      this._hoverDirty &&
      mouse &&
      !this._foreignPointers.has(mouse.pointerId ?? 0) &&
      // Not while keys or a gamepad are used, or the mouse lying around would take over
      !this._documents.some((document) => document.focusVisible)
    ) {
      this.routePointer(mouse, true);
      this.updateCursor(mouse.pointerId);
    }
    this._hoverDirty = false;
  }
  private handleKey(ev: KeyboardEvent): boolean {
    if (this.drag && ev.code === 'Escape' && ev.type === 'keydown') {
      this.drag.cancel();
      ev.preventDefault();
      return true;
    }
    const document = this.getNavigationDocument();
    if (!document) {
      return false;
    }
    if (document.dispatchKey(ev)) {
      // Whether the browser does something with it as well is up to the element
      return true;
    }
    let used = false;
    const arrow = ARROWS[ev.code];
    if (arrow) {
      used = ev.type === 'keydown' && document.navigate(arrow[0], arrow[1]);
    } else if (ev.code === 'Tab') {
      used = ev.type === 'keydown' && document.focusNext(ev.shiftKey);
    } else if (ACTIVATE_KEYS.includes(ev.code)) {
      // Keys that repeat while held down press only once
      used = ev.repeat || document.activate(ev.type === 'keydown');
    } else if (ev.code === 'Escape' && ev.type === 'keydown' && !ev.repeat) {
      document.cancel();
      used = true;
    }
    if (used) {
      ev.preventDefault();
    }
    return used;
  }
  private pollGamepad(deltaTime: number) {
    if (this._input?._uiGamepad?.active) {
      this._usesGamepad = true;
    }
    const document = this.getNavigationDocument();
    const pad = document && this._input?._uiGamepad;
    if (!document || !pad?.connected) {
      this._direction = '';
      return;
    }
    let x = (pad.isDown('DPadRight') ? 1 : 0) - (pad.isDown('DPadLeft') ? 1 : 0);
    let y = (pad.isDown('DPadDown') ? 1 : 0) - (pad.isDown('DPadUp') ? 1 : 0);
    if (x === 0 && y === 0) {
      const stick = pad.stick('LS');
      x = stick.x;
      y = -stick.y;
    }
    const pressure = Math.max(Math.abs(x), Math.abs(y));
    if (pressure > 0) {
      const direction =
        pressure < STICK_THRESHOLD ? '' : Math.abs(x) > Math.abs(y) ? (x > 0 ? 'r' : 'l') : y > 0 ? 'd' : 'u';
      this._repeatTime -= deltaTime;
      const step = !!direction && (direction !== this._direction || this._repeatTime <= 0);
      if (step) {
        this._repeats = direction === this._direction ? this._repeats + 1 : 0;
        this._repeatTime = (this._repeats === 0 ? 0.5 : 0.25) * (pressure > 0.9 ? 0.5 : 1);
      }
      this._direction = direction;
      document.navigate(x, y, step);
    } else {
      this._direction = '';
    }
    const scroll = pad.stick('RS');
    if (scroll.x !== 0 || scroll.y !== 0) {
      const distance = SCROLL_SPEED * deltaTime;
      document.scrollBy(scroll.x * distance, -scroll.y * distance);
    }
    if (pad.pressed('A')) {
      document.activate(true);
    } else if (pad.released('A')) {
      document.activate(false);
    }
    if (pad.pressed('B')) {
      document.cancel();
    }
  }
  private updateCursor(pointerId?: number) {
    const canvas = getApp()?.options.canvas;
    if (!canvas) {
      return;
    }
    let cursor = '';
    if (this.drag) {
      cursor = 'grabbing';
    } else if (pointerId !== undefined) {
      for (const document of this._documents) {
        cursor = document.getCursor(pointerId) || cursor;
      }
    }
    if (cursor !== this._cursor) {
      // Leaves the cursor of the page alone except where the interface has one
      canvas.style.cursor = cursor;
      this._cursor = cursor;
    }
  }
}

function getPixelPosition(ev: MouseEvent) {
  const device = getDevice();
  return { x: ev.offsetX * device.getScaleX(), y: ev.offsetY * device.getScaleY() };
}
