import type { Nullable } from '@zephyr3d/base';
import type { UIDragEvent } from './drag';
import type { UIElement } from './element';

/** @public */
export type UIPointerEventType =
  | 'pointerdown'
  | 'pointerup'
  | 'pointermove'
  | 'pointerenter'
  | 'pointerleave'
  | 'pointercancel'
  | 'click'
  | 'wheel';

/**
 * What a pointer does over a document, given to {@link UIDocument.dispatchPointer}.
 *
 * @public
 */
export type UIPointerInput = {
  type: 'pointerdown' | 'pointerup' | 'pointermove' | 'pointercancel' | 'wheel';
  /** In pixels of what the document is drawn to, from its top left corner */
  x: number;
  y: number;
  /** Tells pointers apart that are active at the same time; 0 by default */
  pointerId?: number;
  /** `mouse` by default. Only a mouse hovers without being pressed. */
  pointerType?: 'mouse' | 'touch' | 'pen';
  /** The button that went down or up, 0 for the main one */
  button?: number;
  /** How far the wheel turned, in pixels of what the document is drawn to */
  deltaX?: number;
  deltaY?: number;
};

/**
 * Tells elements what a pointer does.
 *
 * Goes to the topmost element under the pointer first, then to its parents one after the other. Once a
 * pointer is pressed on an element, that element keeps getting its events until it is released, wherever
 * the pointer goes.
 *
 * @public
 */
export class UIPointerEvent {
  readonly type: UIPointerEventType;
  /** The element the event is about */
  readonly target: UIElement;
  /** The element that is getting the event, the target or one of its parents */
  currentTarget: UIElement;
  /** Position in the units of the document */
  readonly x: number;
  readonly y: number;
  readonly pointerId: number;
  /** `navigation` for a click made with the keyboard or a gamepad */
  readonly pointerType: 'mouse' | 'touch' | 'pen' | 'navigation';
  readonly button: number;
  /** How far the wheel turned, in the units of the document */
  readonly deltaX: number;
  readonly deltaY: number;
  private _stopped: boolean;
  /** @internal */
  constructor(
    type: UIPointerEventType,
    target: UIElement,
    init: {
      x: number;
      y: number;
      pointerId: number;
      pointerType: UIPointerEvent['pointerType'];
      button?: number;
      deltaX?: number;
      deltaY?: number;
    }
  ) {
    this.type = type;
    this.target = target;
    this.currentTarget = target;
    this.x = init.x;
    this.y = init.y;
    this.pointerId = init.pointerId;
    this.pointerType = init.pointerType;
    this.button = init.button ?? 0;
    this.deltaX = init.deltaX ?? 0;
    this.deltaY = init.deltaY ?? 0;
    this._stopped = false;
  }
  /** Whether {@link UIPointerEvent.stopPropagation} was called */
  get propagationStopped() {
    return this._stopped;
  }
  /** Keeps the event from going on to the parents of the current element */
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

/** @public */
export type UINavigationDirection = 'up' | 'down' | 'left' | 'right';

/**
 * A direction given with the arrow keys, the direction pad or the stick of a gamepad.
 *
 * @public
 */
export type UINavigationEvent = {
  /** The nearest of the four directions */
  direction: UINavigationDirection;
  /** The exact direction. The length is how far the stick is pushed, 1 for keys. y points down. */
  x: number;
  y: number;
  /**
   * Whether the focus should move on: true when the direction is first given, and again at intervals
   * while it is held. While a stick is held, events also come in every frame in between with false, for
   * elements that follow the stick, such as a radial menu.
   */
  step: boolean;
  /** The element with the focus */
  focused: Nullable<UIElement>;
};

/**
 * Events of elements. Those about pointers go on to the parents of the element, except
 * `pointerenter` and `pointerleave`.
 *
 * @public
 */
export type UIElementEventMap = {
  pointerdown: [ev: UIPointerEvent];
  pointerup: [ev: UIPointerEvent];
  pointermove: [ev: UIPointerEvent];
  pointerenter: [ev: UIPointerEvent];
  pointerleave: [ev: UIPointerEvent];
  /** The pointer was taken away, by the system or another element. No `pointerup` will come. */
  pointercancel: [ev: UIPointerEvent];
  /** Pressed and released on the element, or activated with the keyboard or a gamepad */
  click: [ev: UIPointerEvent];
  wheel: [ev: UIPointerEvent];
  /**
   * The user changed the value of a slider, a toggle or a text field. Comes again and again while a
   * slider is dragged. Setting the value in a script does not cause it.
   */
  change: [];
  /** The user is done changing the value: let go of the slider, pressed Enter, or left the text field */
  commit: [];
  /** Enter was pressed in a text field, or the key for it on a keyboard on the screen. After `commit`. */
  submit: [];
  /**
   * The element is about to be dragged, see {@link UIElement.draggable}. The place to set
   * {@link UIDragEvent.data} and {@link UIDragEvent.visual}, or to refuse with {@link UIDragEvent.cancel}.
   */
  dragstart: [ev: UIDragEvent];
  /** The element is dragged and the pointer moved, wherever it is */
  dragmove: [ev: UIDragEvent];
  /**
   * The element is not dragged any more. {@link UIDragEvent.accepted} tells whether it was dropped on
   * something that took it.
   */
  dragend: [ev: UIDragEvent];
  /** Something is dragged onto the element, see {@link UIElement.dropTarget} */
  dragenter: [ev: UIDragEvent];
  /** It is not over the element any more: it went on, was dropped, or the drag was cancelled */
  dragleave: [ev: UIDragEvent];
  /** It moved over the element. Goes on to the drop targets the element is in. */
  dragover: [ev: UIDragEvent];
  /**
   * It was dropped on the element. Goes on to the drop targets the element is in, until one of them calls
   * {@link UIDragEvent.accept}. `dragleave` comes after it.
   */
  drop: [ev: UIDragEvent];
  /** What is in a {@link UIScrollView} moved */
  scroll: [];
  /** Got the focus, does not go on to parents */
  focus: [];
  /** Lost the focus, does not go on to parents */
  blur: [];
  dispose: [];
};
