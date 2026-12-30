import type { DRef, Immutable, Nullable } from '@zephyr3d/base';
import type { Texture2D } from '@zephyr3d/device';
import type { UIDocument } from './document';
import type { UIElement } from './element';
import { UIPanel } from './element';
import type { UIPointerInput } from './events';
import { QuadBatch } from './quad_batch';
import type { UISize } from './types';

/** @public */
export type UIDragEventType =
  | 'dragstart'
  | 'dragmove'
  | 'dragend'
  | 'dragenter'
  | 'dragleave'
  | 'dragover'
  | 'drop';

/**
 * What elements are dragged in: the interface over the game, or a document that is not opened there
 * @internal
 */
export interface UIDragHost {
  _drag: Nullable<UIDrag>;
  /** The documents something can be dropped on, the topmost first */
  _getDropDocuments(): readonly UIDocument[];
  /** The pointer is free again */
  _dragReleased(): void;
}

/** Opacity of the picture of an element that is dragged */
const PICTURE_OPACITY = 0.7;

/**
 * Tells elements what happens to something that is dragged.
 *
 * `dragstart`, `dragmove` and `dragend` go to the {@link UIElement.draggable} element, `dragover` and `drop` to
 * the {@link UIElement.dropTarget} under the pointer, and from there on to the elements it is in, like those of
 * pointers. So a list can listen for all its entries, with {@link UIElement.itemIndex} of the target.
 * `dragenter` and `dragleave` only go to the drop targets themselves.
 *
 * @example
 * ```ts
 * slots.forEach((slot, i) => {
 *   slot.on('dragstart', (ev) => {
 *     if (items[i]) {
 *       ev.data = i;
 *     } else {
 *       ev.cancel();
 *     }
 *   });
 *   slot.on('drop', (ev) => {
 *     [items[ev.data], items[i]] = [items[i], items[ev.data]];
 *     ev.accept();
 *   });
 * });
 * ```
 *
 * @public
 */
export class UIDragEvent {
  readonly type: UIDragEventType;
  /** What is being dragged */
  readonly drag: UIDrag;
  /** The element the event is about */
  readonly target: UIElement;
  /** The element that is getting the event, the target or an element it is in */
  currentTarget: UIElement;
  /** Position in the units of the document of the element */
  readonly x: number;
  readonly y: number;
  /** Position on the canvas in CSS pixels, as {@link Camera.constructRay} takes it */
  readonly canvasX: number;
  readonly canvasY: number;
  private _accepted: boolean;
  private _stopped: boolean;
  /** @internal */
  constructor(type: UIDragEventType, drag: UIDrag, target: UIElement, accepted = false) {
    const { x, y, canvasX, canvasY } = drag._getPosition(target.document);
    this.type = type;
    this.drag = drag;
    this.target = target;
    this.currentTarget = target;
    this.x = x;
    this.y = y;
    this.canvasX = canvasX;
    this.canvasY = canvasY;
    this._accepted = accepted;
    this._stopped = false;
  }
  /** The element that is dragged */
  get source() {
    return this.drag.source;
  }
  /** See {@link UIDrag.data} */
  get data(): any {
    return this.drag.data;
  }
  set data(value: any) {
    this.drag.data = value;
  }
  /** See {@link UIDrag.visual} */
  get visual() {
    return this.drag.visual;
  }
  set visual(element: Nullable<UIElement>) {
    this.drag.visual = element;
  }
  get pointerId() {
    return this.drag.pointerId;
  }
  get pointerType() {
    return this.drag.pointerType;
  }
  /** See {@link UIDrag.overUI} */
  get overUI() {
    return this.drag.overUI;
  }
  /**
   * Whether what was dragged was accepted by an element it was dropped on. In `dragend` this tells whether
   * it found a new place.
   */
  get accepted() {
    return this._accepted;
  }
  /**
   * Accepts what is dropped, to call in `drop`. Otherwise the event goes on to the element this one is in, and
   * in the end nobody took it. To call at once, not after something was waited for.
   */
  accept() {
    this._accepted = true;
  }
  /**
   * Ends the drag, nothing is dropped. In `dragstart` it does not even begin, and the pointer goes on as if
   * the element could not be dragged.
   */
  cancel() {
    this.drag.cancel();
  }
  /** Whether {@link UIDragEvent.stopPropagation} was called */
  get propagationStopped() {
    return this._stopped;
  }
  /** Keeps the event from going on to the elements the current one is in */
  stopPropagation() {
    this._stopped = true;
  }
  /**
   * Position in the units of an element, from its top left corner. Follows its rotation and scale.
   * @param element - The element, the one getting the event by default
   */
  getLocalPosition(element: UIElement = this.currentTarget): { x: number; y: number } {
    return element.documentToLocal(this.x, this.y);
  }
}

/**
 * An element that is being dragged, see {@link UIElement.draggable}. One at a time can be.
 *
 * @public
 */
export class UIDrag {
  /** The element that is dragged. The drag goes on if it is hidden or removed. */
  readonly source: UIElement;
  readonly pointerId: number;
  readonly pointerType: 'mouse' | 'touch' | 'pen';
  /** Tells drop targets what they would get. Whatever the script of the source sets in `dragstart`. */
  data: any = null;
  private readonly _host: UIDragHost;
  private readonly _document: UIDocument;
  private _state: 'starting' | 'active' | 'ended' = 'starting';
  /** Where the pointer was pressed and where it is now, in pixels */
  private readonly _startX: number;
  private readonly _startY: number;
  private _x: number;
  private _y: number;
  private _overUI = true;
  /** The source and what it was in when the drag began, for it may be removed before the end */
  private readonly _path: UIElement[];
  /** Drop targets under the pointer, from the inside out */
  private _targets: UIElement[] = [];
  private _visual: Nullable<UIElement> = null;
  private _picture: Nullable<UIPicture> = null;
  private _overlay: Nullable<{ document: UIDocument; layer: UIDragLayer }> = null;
  /** @internal */
  constructor(
    host: UIDragHost,
    document: UIDocument,
    source: UIElement,
    pointer: Required<Pick<UIPointerInput, 'x' | 'y' | 'pointerId' | 'pointerType'>>
  ) {
    this._host = host;
    this._document = document;
    this.source = source;
    this._path = getPath(source);
    this.pointerId = pointer.pointerId;
    this.pointerType = pointer.pointerType;
    this._startX = this._x = pointer.x;
    this._startY = this._y = pointer.y;
  }
  /** The innermost {@link UIElement.dropTarget} under the pointer, null if there is none */
  get target(): Nullable<UIElement> {
    return this._targets[0] ?? null;
  }
  /**
   * Whether the pointer is over the interface, and not over the game. What is dropped there can be put into
   * the scene in `dragend`.
   */
  get overUI() {
    return this._overUI;
  }
  /**
   * What is shown at the pointer: a picture of the source by default.
   *
   * For an element of a document, such as the icon in a slot, it is a picture of how that element looks when
   * it is set here, so it can be hidden afterwards. An element that is in no document is shown itself, with
   * its center at the pointer; move it away from a finger with {@link UIElement.translation}. It is disposed
   * when the drag is over. Null shows nothing.
   */
  get visual() {
    return this._visual;
  }
  set visual(element: Nullable<UIElement>) {
    if (this._state === 'ended') {
      return;
    }
    if (element && element === this._overlay?.layer.children[0]) {
      return;
    }
    this.disposeVisual();
    this._visual = element;
    if (element?.document) {
      this._picture = new UIPicture(element, element.document);
    } else if (element) {
      const layer = new UIDragLayer();
      layer.addChild(element);
      this._overlay = { layer, document: this._document._makeOverlay(layer) };
      layer.place(this._x, this._y);
    }
  }
  /** Ends the drag, nothing is dropped. The source gets `dragend`. */
  cancel() {
    if (this._state === 'starting') {
      this._state = 'ended';
    } else if (this._state === 'active') {
      this._state = 'ended';
      this.finish(false);
    }
  }
  /**
   * Whether it was cancelled, but the pointer is still pressed and does nothing until it is released
   * @internal
   */
  get _ended() {
    return this._state === 'ended';
  }
  /**
   * Asks the source whether it can be dragged now
   * @internal
   */
  _start(): boolean {
    this._host._drag = this;
    this.sendToSource('dragstart');
    if (this._ended) {
      this.disposeVisual();
      this._host._drag = null;
      return false;
    }
    this._state = 'active';
    return true;
  }
  /** @internal */
  _handlePointer(input: UIPointerInput) {
    const released = input.type === 'pointerup' || input.type === 'pointercancel';
    if (this._state === 'active') {
      if (input.type === 'pointercancel') {
        this.cancel();
      } else {
        this.moveTo(input.x, input.y);
        if (released) {
          this.drop();
        }
      }
    }
    if (released && this._host._drag === this) {
      this._host._drag = null;
      this._host._dragReleased();
    }
  }
  /**
   * Finds out what is under a pointer that does not move after the interface did
   * @internal
   */
  _refresh() {
    if (this._state === 'active') {
      this.updateTargets(this.findTargets());
    }
  }
  /** @internal */
  _update(deltaTime: number) {
    this._overlay?.document.update(deltaTime);
  }
  /**
   * Draws the visual into the current framebuffer
   * @internal
   */
  _render(width: number, height: number, pixelRatio?: number) {
    if (this._overlay) {
      this._overlay.document.render(undefined, pixelRatio);
    } else if (this._picture) {
      this._picture.render(width, height, this._x - this._startX, this._y - this._startY);
    }
  }
  /** @internal */
  _getPosition(document: Nullable<UIDocument>) {
    const { scale, cssPixel } = document ?? this._document;
    const x = this._x / scale;
    const y = this._y / scale;
    return { x, y, canvasX: x / cssPixel, canvasY: y / cssPixel };
  }
  private moveTo(x: number, y: number) {
    if (x === this._x && y === this._y) {
      this._refresh();
      return;
    }
    this._x = x;
    this._y = y;
    this._overlay?.layer.place(x, y);
    const targets = this.findTargets();
    this.sendToSource('dragmove');
    this.updateTargets(targets);
    this.sendToTargets('dragover');
  }
  private findTargets(): UIElement[] {
    for (const document of this._host._getDropDocuments()) {
      const hit = document.hitTest(this._x / document.scale, this._y / document.scale, true);
      if (hit) {
        this._overUI = true;
        const targets: UIElement[] = [];
        for (let element: Nullable<UIElement> = hit; element; element = element.parent) {
          if (element.dropTarget && element.enabledInTree) {
            targets.push(element);
          }
        }
        return targets;
      }
    }
    this._overUI = false;
    return [];
  }
  private updateTargets(targets: UIElement[]) {
    // Handlers may end the drag, which tells the targets it is over by then
    if (this._state !== 'active') {
      return;
    }
    const old = this._targets;
    this._targets = targets.filter((target) => old.includes(target));
    old.filter((target) => !targets.includes(target)).forEach((target) => this.leave(target));
    for (const target of [...targets].reverse()) {
      if (this._state === 'active' && !old.includes(target)) {
        this._targets = [target, ...this._targets];
        target.dispatchEvent('dragenter', new UIDragEvent('dragenter', this, target));
      }
    }
  }
  private leave(target: UIElement) {
    if (!target.disposed) {
      target.dispatchEvent('dragleave', new UIDragEvent('dragleave', this, target));
    }
  }
  private sendToSource(type: 'dragstart' | 'dragmove' | 'dragend', accepted = false) {
    const event = new UIDragEvent(type, this, this.source, accepted);
    for (const element of this._path) {
      // The source also when it was disposed: its script may have to clean up
      if (element === this.source || !element.disposed) {
        event.currentTarget = element;
        element.dispatchEvent(type, event);
      }
      // One of them may have cancelled it
      if (event.propagationStopped || (type !== 'dragend' && this._ended)) {
        break;
      }
    }
  }
  /** @returns Whether one of them accepted it */
  private sendToTargets(type: 'dragover' | 'drop'): boolean {
    const target = this._targets.find((target) => !target.disposed);
    if (this._state !== 'active' || !target) {
      return false;
    }
    if (type === 'drop') {
      this._state = 'ended';
    }
    const event = new UIDragEvent(type, this, target);
    for (const element of getPath(target)) {
      if (!element.disposed) {
        event.currentTarget = element;
        element.dispatchEvent(type, event);
      }
      if (event.propagationStopped || (type === 'drop' && event.accepted)) {
        break;
      }
    }
    return event.accepted;
  }
  private drop() {
    if (this._state === 'active') {
      const accepted = this.sendToTargets('drop');
      this._state = 'ended';
      this.finish(accepted);
    }
  }
  private finish(accepted: boolean) {
    const targets = this._targets;
    this._targets = [];
    targets.forEach((target) => this.leave(target));
    this.sendToSource('dragend', accepted);
    this.disposeVisual();
  }
  private disposeVisual() {
    this._picture?.dispose();
    this._picture = null;
    this._overlay?.document.dispose();
    this._overlay = null;
    this._visual = null;
  }
}

/** How an element looked at some time, which can be drawn elsewhere */
class UIPicture {
  private readonly _batch = new QuadBatch();
  /** Kept, for the document may be closed meanwhile */
  private readonly _textures: DRef<Texture2D>[];
  private _x = 0;
  private _y = 0;
  constructor(element: UIElement, document: UIDocument) {
    this._textures = document._drawPicture(element, this._batch, PICTURE_OPACITY);
  }
  /** @param x - How far it is away from its place, in pixels */
  render(width: number, height: number, x: number, y: number) {
    // Whole pixels keep text and thin lines sharp
    x = Math.round(x);
    y = Math.round(y);
    if (x !== this._x || y !== this._y) {
      this._batch.translate(x - this._x, y - this._y);
      this._x = x;
      this._y = y;
    }
    this._batch.render(width, height);
  }
  dispose() {
    this._batch.dispose();
    this._textures.forEach((texture) => texture.dispose());
  }
}

/** Shows an element with its center at a point of the screen */
class UIDragLayer extends UIPanel {
  /** In pixels */
  private _x = 0;
  private _y = 0;
  place(x: number, y: number) {
    this._x = x;
    this._y = y;
    this.invalidateLayout();
  }
  measure(): UISize {
    for (const child of this.layoutChildren) {
      this.measureChild(child, Infinity, Infinity);
    }
    return { width: 0, height: 0 };
  }
  arrange(): void {
    const scale = this.document?.scale ?? 1;
    // On whole pixels, or text and thin lines would flicker while they move
    const place = (center: number, size: number) => Math.round(center - (size * scale) / 2) / scale;
    for (const child of this.layoutChildren) {
      const { width, height }: Immutable<UISize> = child.desiredSize;
      this.arrangeChild(child, place(this._x, width), place(this._y, height), width, height);
    }
  }
}

/** An element and all it is in, from the inside out */
function getPath(element: UIElement) {
  const path: UIElement[] = [];
  for (let e: Nullable<UIElement> = element; e; e = e.parent) {
    path.push(e);
  }
  return path;
}
