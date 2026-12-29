import type { Nullable } from '@zephyr3d/base';
import { DRef } from '@zephyr3d/base';
import type { FrameBuffer, Texture2D } from '@zephyr3d/device';
import { ImGui } from '@zephyr3d/imgui';
import type { UIDocument, UIElement, UIPanel } from '@zephyr3d/scene';
import { UICanvasSlot, UIControl, UIInstance, UIStack, getDevice } from '@zephyr3d/scene';
import type { UIEditSession } from '../core/services/uieditsession';
import { createDocument } from '../core/services/uieditsession';
import type { UIScreenInsets } from '../core/services/uielements';
import { NO_INSETS, listElements, listInstances } from '../core/services/uielements';
import type { UIEdges, UISnapLines } from '../core/services/uicanvas';
import {
  getContentRect,
  getSnapLines,
  getStackIndex,
  moveOffsets,
  pickContainer,
  pickElement,
  resizeOffsets,
  setAnchors,
  snap
} from '../core/services/uicanvas';
import { drawUIDocument } from '../core/services/uirender';
import { ATLAS_REGION_PAYLOAD } from './regionpicker';
import { UI_CLASS_PAYLOAD } from './uitree';
import type { Point } from './viewport2d';
import { Viewport2D } from './viewport2d';

/** An element in a canvas while it is dragged */
type Moved = { element: UIElement; slot: UICanvasSlot; offsets: number[]; rect: Rect };
type Rect = { x: number; y: number; width: number; height: number };

type Drag =
  /** Pressed on an element that may be moved. `pick` is selected if it is not. */
  | { kind: 'press'; from: Point; pick: Nullable<UIElement> }
  | { kind: 'move'; from: Point; container: UIPanel; moved: Moved[]; lines: UISnapLines }
  | { kind: 'resize'; from: Point; container: UIPanel; moved: Moved; edges: UIEdges; lines: UISnapLines }
  | { kind: 'anchor'; moved: Moved; container: UIPanel; x: 'min' | 'max' | 'both'; y: 'min' | 'max' | 'both' }
  | { kind: 'order'; element: UIElement; stack: UIStack; index: number }
  | { kind: 'play' };

/** How far to move the mouse before something is dragged, in pixels of the window */
const DRAG_THRESHOLD = 4;
const SNAP_DISTANCE = 6;
const HANDLE_SIZE = 4;
const MAX_ZOOM = 8;
/** Beyond this the image is enlarged, or it would take too much memory */
const MAX_TEXTURE_SIZE = 4096;

const color = (r: number, g: number, b: number, a = 1) => ImGui.GetColorU32(new ImGui.ImVec4(r, g, b, a));
const vec = ({ x, y }: Point) => new ImGui.ImVec2(x, y);

/** Edges for each of the eight handles, by their place on the element */
const HANDLES: { x: number; y: number; edges: UIEdges; cursor: ImGui.MouseCursor }[] = [
  { x: 0, y: 0, edges: { left: true, top: true }, cursor: ImGui.MouseCursor.ResizeNWSE },
  { x: 1, y: 0, edges: { right: true, top: true }, cursor: ImGui.MouseCursor.ResizeNESW },
  { x: 0, y: 1, edges: { left: true, bottom: true }, cursor: ImGui.MouseCursor.ResizeNESW },
  { x: 1, y: 1, edges: { right: true, bottom: true }, cursor: ImGui.MouseCursor.ResizeNWSE },
  { x: 0.5, y: 0, edges: { top: true }, cursor: ImGui.MouseCursor.ResizeNS },
  { x: 0.5, y: 1, edges: { bottom: true }, cursor: ImGui.MouseCursor.ResizeNS },
  { x: 0, y: 0.5, edges: { left: true }, cursor: ImGui.MouseCursor.ResizeEW },
  { x: 1, y: 0.5, edges: { right: true }, cursor: ImGui.MouseCursor.ResizeEW }
];

export type UICanvasViewOptions = {
  /** Something was dropped at a point of the document, over a container */
  onDropClass: (name: string, container: UIPanel, x: number, y: number) => void;
  onDropAssets: (paths: string[], container: UIPanel, x: number, y: number) => void;
  onDropRegion: (atlas: string, name: string, container: UIPanel, x: number, y: number) => void;
  onReorder: (element: UIElement, stack: UIStack, index: number) => void;
  onContextMenu: () => void;
  /** An instance was double clicked, to change what it shows */
  onOpen: (path: string) => void;
};

/** Shows the document of a session on a screen of some size, and lets the mouse change it */
export class UICanvasView {
  /** Size of the screen that is simulated */
  screen: { width: number; height: number; insets?: UIScreenInsets };
  snapping = true;
  outlines = false;
  private readonly _session: UIEditSession;
  private readonly _options: UICanvasViewOptions;
  private readonly _framebuffer: DRef<FrameBuffer> = new DRef();
  private readonly _viewport = new Viewport2D(MAX_ZOOM);
  private _drag: Nullable<Drag> = null;
  /** Lines to show while something is aligned with something else, in units of the document */
  private _guides: { from: Point; to: Point }[] = [];
  private _playing: Nullable<UIDocument> = null;
  /** Pixels of the window for each unit of the document */
  private _unit = 1;
  constructor(session: UIEditSession, options: UICanvasViewOptions) {
    this._session = session;
    this._options = options;
    const { designWidth, designHeight } = session.document;
    this.screen = { width: designWidth, height: designHeight };
    session.on('replaced', this.forgetDrag, this);
  }
  dispose() {
    this._session.off('replaced', this.forgetDrag, this);
    this.stopPlaying();
    this.releaseFramebuffer();
  }
  get zoom() {
    return this._viewport.zoom;
  }
  /** Enlarges the view around its center */
  set zoom(value: number) {
    this._viewport.zoom = value;
  }
  /** Shows the whole screen */
  fit() {
    this._viewport.fit();
  }
  /** Whether something is being dragged, so that the document is not in its final state */
  get dragging() {
    return !!this._drag && this._drag.kind !== 'press';
  }
  /** Whether the elements react to the mouse as they do in the game */
  get playing() {
    return !!this._playing;
  }
  async startPlaying() {
    // A copy, for the state of the elements is not to be saved
    const data = JSON.parse(this._session.getData());
    this.stopPlaying();
    this._playing = await createDocument(data, this._session.path, false);
  }
  stopPlaying() {
    this._playing?.dispose();
    this._playing = null;
  }
  /** Puts back what is being dragged */
  cancelDrag() {
    const drag = this._drag;
    this._drag = null;
    this._guides = [];
    const moved = drag?.kind === 'move' ? drag.moved : drag && 'moved' in drag ? [drag.moved as Moved] : [];
    for (const { element, slot, offsets } of moved) {
      if (element.document === this._session.document) {
        slot.offsets = offsets;
      }
    }
    return !!drag;
  }

  /** The elements are others now */
  private forgetDrag() {
    this._drag = null;
    this._guides = [];
  }

  /** Draws the view into the rest of the current ImGui window */
  render() {
    const size = ImGui.GetContentRegionAvail();
    if (size.x < 16 || size.y < 16) {
      return;
    }
    const position = ImGui.GetCursorScreenPos();
    this._viewport.layout(position, size, this.screen.width, this.screen.height);
    const { zoom, origin } = this._viewport;
    this._playing?.update(ImGui.GetIO().DeltaTime);
    const document = this._playing ?? this._session.document;
    const width = this.screen.width * zoom;
    const height = this.screen.height * zoom;
    const texture = this.renderDocument(document, width, height);
    this._unit = (document.scale * width) / texture.width;

    ImGui.InvisibleButton(
      '##UICanvas',
      size,
      ImGui.ButtonFlags.MouseButtonLeft | ImGui.ButtonFlags.MouseButtonMiddle
    );
    const hovered = ImGui.IsItemHovered();
    this.handleDrop();

    const drawList = ImGui.GetWindowDrawList();
    const end = { x: position.x + size.x, y: position.y + size.y };
    drawList.PushClipRect(position, vec(end), true);
    drawList.AddRectFilled(position, vec(end), color(0.11, 0.11, 0.12));
    const corner = { x: origin.x + width, y: origin.y + height };
    drawList.AddImage(texture, vec(origin), vec(corner), new ImGui.ImVec2(0, 1), new ImGui.ImVec2(1, 0));
    drawList.AddRect(
      new ImGui.ImVec2(origin.x - 1, origin.y - 1),
      new ImGui.ImVec2(corner.x + 1, corner.y + 1),
      color(0.45, 0.45, 0.5)
    );
    this.drawInsets(drawList);
    const mouse = ImGui.GetMousePos();
    if (hovered || this._drag || this._viewport.panning) {
      this.handleMouse(document, mouse, hovered);
    }
    if (!this._playing) {
      this.drawOverlay(drawList, hovered && !this._drag ? mouse : null);
    }
    drawList.PopClipRect();
  }

  /** Shades the edges of the screen that a notch or rounded corners take */
  private drawInsets(drawList: ImGui.DrawList) {
    const { insets } = this.screen;
    if (!insets) {
      return;
    }
    const { zoom, origin } = this._viewport;
    const { width, height } = this.screen;
    const { left, top, right, bottom } = insets;
    const at = (x: number, y: number) => new ImGui.ImVec2(origin.x + x * zoom, origin.y + y * zoom);
    const strip = (x0: number, y0: number, x1: number, y1: number) => {
      if (x1 > x0 && y1 > y0) {
        drawList.AddRectFilled(at(x0, y0), at(x1, y1), color(1, 0.35, 0.3, 0.16));
      }
    };
    strip(0, 0, width, top);
    strip(0, height - bottom, width, height);
    strip(0, top, left, height - bottom);
    strip(width - right, top, width, height - bottom);
    drawList.AddRect(at(left, top), at(width - right, height - bottom), color(1, 0.45, 0.4, 0.5));
  }
  private toWindow(x: number, y: number): Point {
    return { x: this._viewport.origin.x + x * this._unit, y: this._viewport.origin.y + y * this._unit };
  }
  private toDocument({ x, y }: Point): Point {
    return { x: (x - this._viewport.origin.x) / this._unit, y: (y - this._viewport.origin.y) / this._unit };
  }

  private renderDocument(document: UIDocument, width: number, height: number): Texture2D {
    const device = getDevice();
    const ratio = Math.min(device.getScaleX(), MAX_TEXTURE_SIZE / Math.max(width, height, 1));
    const textureWidth = Math.max(1, Math.round(width * ratio));
    const textureHeight = Math.max(1, Math.round(height * ratio));
    let framebuffer = this._framebuffer.get();
    if (framebuffer?.getWidth() !== textureWidth || framebuffer?.getHeight() !== textureHeight) {
      this.releaseFramebuffer();
      const texture = device.createTexture2D('rgba8unorm', textureWidth, textureHeight, {
        mipmapping: false
      })!;
      framebuffer = device.createFrameBuffer([texture], null);
      this._framebuffer.set(framebuffer);
    }
    const pixel = textureWidth / this.screen.width;
    const { left, top, right, bottom } = this.screen.insets ?? NO_INSETS;
    document.setSafeInsets({
      left: left * pixel,
      top: top * pixel,
      right: right * pixel,
      bottom: bottom * pixel
    });
    drawUIDocument(document, framebuffer, pixel);
    return framebuffer.getColorAttachment(0) as Texture2D;
  }
  private releaseFramebuffer() {
    const framebuffer = this._framebuffer.get();
    if (framebuffer) {
      framebuffer.getColorAttachment(0).dispose();
      this._framebuffer.dispose();
    }
  }

  private handleDrop() {
    if (!ImGui.BeginDragDropTarget()) {
      return;
    }
    const point = this.toDocument(ImGui.GetMousePos());
    const { document } = this._session;
    const cls = ImGui.AcceptDragDropPayload(UI_CLASS_PAYLOAD);
    if (cls) {
      const container = pickContainer(document, point.x, point.y);
      this._options.onDropClass((cls.Data as { name: string }).name, container, point.x, point.y);
    }
    const region = ImGui.AcceptDragDropPayload(ATLAS_REGION_PAYLOAD);
    if (region) {
      const { path, name } = region.Data as { path: string; name: string };
      this._options.onDropRegion(path, name, pickContainer(document, point.x, point.y), point.x, point.y);
    }
    const assets = ImGui.AcceptDragDropPayload('ASSET');
    if (Array.isArray(assets?.Data)) {
      const paths = (assets.Data as { isDir: boolean; path: string }[])
        .filter((item) => !item.isDir)
        .map((item) => item.path);
      const container = pickContainer(document, point.x, point.y);
      this._options.onDropAssets(paths, container, point.x, point.y);
    }
    ImGui.EndDragDropTarget();
  }

  private handleMouse(document: UIDocument, mouse: Point, hovered: boolean) {
    const isWheelUsed =
      hovered && ImGui.GetIO().MouseWheel !== 0 && !!this._playing && this.forwardWheel(document, mouse);
    if (this._viewport.handleMouse(mouse, hovered, !isWheelUsed, !this._drag)) {
      return;
    }
    const drag = this._drag;
    if (this._playing) {
      this.forwardMouse(document, mouse, hovered);
      return;
    }
    if (hovered && ImGui.IsMouseClicked(ImGui.MouseButton.Right)) {
      const picked = this.pick(mouse);
      if (picked && !this._session.selection.includes(picked)) {
        this._session.select([picked]);
      }
      this._options.onContextMenu();
    }
    if (!drag && hovered && ImGui.IsMouseClicked(ImGui.MouseButton.Left)) {
      const picked = ImGui.IsMouseDoubleClicked(ImGui.MouseButton.Left) ? this.pick(mouse) : null;
      if (picked instanceof UIInstance && picked.source) {
        this._options.onOpen(picked.source);
      } else {
        this.press(mouse);
      }
    } else if (drag && ImGui.GetIO().MouseDown[0]) {
      this.moveDrag(drag, mouse);
    } else if (drag) {
      this.release(drag);
    }
  }
  /** Position in the picture of the document, in its pixels */
  private toPicture(mouse: Point) {
    const framebuffer = this._framebuffer.get()!;
    const ratio = framebuffer.getWidth() / (this.screen.width * this._viewport.zoom);
    return { x: (mouse.x - this._viewport.origin.x) * ratio, y: (mouse.y - this._viewport.origin.y) * ratio };
  }
  /** Scrolls what is under the mouse while the document is tried out. Returns false when nothing is there. */
  private forwardWheel(document: UIDocument, mouse: Point) {
    const deltaY = -ImGui.GetIO().MouseWheel * 100 * document.cssPixel * document.scale;
    return document.dispatchPointer({ type: 'wheel', ...this.toPicture(mouse), deltaY });
  }
  private forwardMouse(document: UIDocument, mouse: Point, hovered: boolean) {
    const init = this.toPicture(mouse);
    if (!hovered && !this._drag) {
      document.leavePointer();
      return;
    }
    document.dispatchPointer({ type: 'pointermove', ...init });
    if (hovered && ImGui.IsMouseClicked(ImGui.MouseButton.Left)) {
      document.dispatchPointer({ type: 'pointerdown', ...init, button: 0 });
      this._drag = { kind: 'play' };
    } else if (this._drag && !ImGui.GetIO().MouseDown[0]) {
      document.dispatchPointer({ type: 'pointerup', ...init, button: 0 });
      this._drag = null;
    }
  }

  /** The element a click means. A button comes before what is in it, until it is selected. */
  private pick(mouse: Point): Nullable<UIElement> {
    const { x, y } = this.toDocument(mouse);
    const picked = pickElement(this._session.document, x, y);
    for (let element = picked?.parent ?? null; element; element = element.parent) {
      if (
        element instanceof UIControl &&
        !this._session.selection.some((selected) => isIn(selected, element!))
      ) {
        return element;
      }
    }
    return picked;
  }
  private press(mouse: Point) {
    const session = this._session;
    const from = { ...mouse };
    const single = session.selection.length === 1 ? session.selection[0] : null;
    if (single?.slot instanceof UICanvasSlot && single.parent) {
      const moved = startMoving(single);
      const container = single.parent;
      const lines = getSnapLines(container, [single]);
      const anchor = this.findAnchor(single, mouse);
      if (anchor) {
        this._drag = { kind: 'anchor', moved, container, ...anchor };
        return;
      }
      const handle = this.findHandle(single, mouse);
      if (handle) {
        this._drag = { kind: 'resize', from, container, moved, edges: handle.edges, lines };
        return;
      }
    }
    const picked = this.pick(mouse);
    if (ImGui.GetIO().KeyCtrl || ImGui.GetIO().KeyShift) {
      if (picked) {
        const { selection } = session;
        session.select(
          selection.includes(picked)
            ? selection.filter((element) => element !== picked)
            : [...selection, picked]
        );
      }
      return;
    }
    // What is selected already can be dragged by anything in it
    const isSelected = !!picked && session.selection.some((element) => isIn(picked, element));
    if (!isSelected) {
      session.select(picked ? [picked] : []);
    }
    this._drag = { kind: 'press', from, pick: isSelected ? picked : null };
  }
  private startDrag(from: Point) {
    const { selection } = this._session;
    const [first] = selection;
    const container = first?.parent;
    if (!first || !container) {
      this._drag = null;
      return;
    }
    if (container instanceof UIStack && selection.length === 1) {
      this._drag = {
        kind: 'order',
        element: first,
        stack: container,
        index: container.children.indexOf(first)
      };
      return;
    }
    const moved = selection
      // Those in others move along with them
      .filter((element) => !selection.some((other) => other !== element && isIn(element, other)))
      .filter((element) => element.slot instanceof UICanvasSlot)
      .map(startMoving);
    if (moved.length === 0) {
      this._drag = null;
      return;
    }
    const elements = moved.map(({ element }) => element);
    this._drag = {
      kind: 'move',
      from,
      container: moved[0].element.parent!,
      moved,
      lines: getSnapLines(moved[0].element.parent!, elements)
    };
  }
  private moveDrag(drag: Drag, mouse: Point) {
    this._guides = [];
    if (drag.kind === 'press') {
      if (Math.hypot(mouse.x - drag.from.x, mouse.y - drag.from.y) > DRAG_THRESHOLD) {
        this.startDrag(drag.from);
      }
      return;
    }
    if (drag.kind === 'order') {
      const point = this.toDocument(mouse);
      const local = drag.stack.documentToLocal(point.x, point.y);
      drag.index = getStackIndex(drag.stack, drag.element, local.x, local.y);
      return;
    }
    if (drag.kind !== 'move' && drag.kind !== 'resize' && drag.kind !== 'anchor') {
      return;
    }
    const toLocal = (point: Point) => {
      const { x, y } = this.toDocument(point);
      return drag.container.documentToLocal(x, y);
    };
    const now = toLocal(mouse);
    // Pixels of the window in units of the container
    const pixel = Math.abs(toLocal({ x: mouse.x + 1, y: mouse.y }).x - now.x) || 1;
    const distance = this.snapping && !ImGui.GetIO().KeyAlt ? SNAP_DISTANCE * pixel : 0;
    if (drag.kind === 'anchor') {
      this.dragAnchor(drag, now, distance);
      return;
    }
    const from = toLocal(drag.from);
    let dx = Math.round(now.x - from.x);
    let dy = Math.round(now.y - from.y);
    const find = (positions: number[], lines: number[]) =>
      distance > 0 ? snap(positions, lines, distance) : null;
    let snapX: ReturnType<typeof find>;
    let snapY: ReturnType<typeof find>;
    if (drag.kind === 'move') {
      const io = ImGui.GetIO();
      if (io.KeyShift) {
        // Along one axis
        if (Math.abs(dx) > Math.abs(dy)) {
          dy = 0;
        } else {
          dx = 0;
        }
      }
      const { x, y, width, height } = getBounds(drag.moved);
      snapX = find([x + dx, x + dx + width / 2, x + dx + width], drag.lines.x);
      snapY = find([y + dy, y + dy + height / 2, y + dy + height], drag.lines.y);
      dx += snapX?.offset ?? 0;
      dy += snapY?.offset ?? 0;
      for (const { slot, offsets } of drag.moved) {
        moveOffsets(slot, offsets, dx, dy);
      }
    } else {
      const { edges, moved } = drag;
      const { x, y, width, height } = moved.rect;
      snapX = edges.left
        ? find([x + dx], drag.lines.x)
        : edges.right
          ? find([x + width + dx], drag.lines.x)
          : null;
      snapY = edges.top
        ? find([y + dy], drag.lines.y)
        : edges.bottom
          ? find([y + height + dy], drag.lines.y)
          : null;
      dx += snapX?.offset ?? 0;
      dy += snapY?.offset ?? 0;
      moved.slot.autoSize = false;
      resizeOffsets(moved.slot, moved.offsets, moved.rect, edges, dx, dy);
    }
    if (snapX) {
      this.addGuide(drag.container, snapX.line, null);
    }
    if (snapY) {
      this.addGuide(drag.container, null, snapY.line);
    }
  }
  private dragAnchor(drag: Drag & { kind: 'anchor' }, now: Point, distance: number) {
    const { container, moved } = drag;
    const canvas = getContentRect(container);
    const { slot } = moved;
    const min: [number, number] = [slot.anchorMin.x, slot.anchorMin.y];
    const max: [number, number] = [slot.anchorMax.x, slot.anchorMax.y];
    const place = (axis: 0 | 1, value: number, length: number) => {
      const snapped = snap([value], [0, length / 2, length], distance)?.line ?? value;
      const fraction = Math.round((Math.min(Math.max(snapped, 0), length) / (length || 1)) * 1000) / 1000;
      const which = axis === 0 ? drag.x : drag.y;
      if (which === 'min') {
        min[axis] = Math.min(fraction, max[axis]);
      } else if (which === 'max') {
        max[axis] = Math.max(fraction, min[axis]);
      } else {
        min[axis] = max[axis] = fraction;
      }
    };
    place(0, now.x - canvas.x, canvas.width);
    place(1, now.y - canvas.y, canvas.height);
    setAnchors(slot, canvas, moved.rect, min, max);
  }
  private release(drag: Drag) {
    this._drag = null;
    this._guides = [];
    if (drag.kind === 'press') {
      if (drag.pick) {
        this._session.select([drag.pick]);
      }
    } else if (drag.kind === 'order') {
      this._options.onReorder(drag.element, drag.stack, drag.index);
    } else if (drag.kind === 'move') {
      void this._session.commit('Move');
    } else if (drag.kind === 'resize') {
      void this._session.commit('Resize');
    } else if (drag.kind === 'anchor') {
      void this._session.commit('Move anchors');
    }
  }

  // What is drawn over the document

  private getCorners(element: UIElement): Point[] {
    const { actualWidth: w, actualHeight: h, documentTransform } = element;
    return [
      [0, 0],
      [w, 0],
      [w, h],
      [0, h]
    ].map(([x, y]) => {
      const point = documentTransform.transformPoint(x, y);
      return this.toWindow(point.x, point.y);
    });
  }
  private findHandle(element: UIElement, mouse: Point) {
    const { actualWidth, actualHeight, documentTransform } = element;
    return HANDLES.find(({ x, y }) => {
      const point = documentTransform.transformPoint(x * actualWidth, y * actualHeight);
      const at = this.toWindow(point.x, point.y);
      return Math.max(Math.abs(at.x - mouse.x), Math.abs(at.y - mouse.y)) <= HANDLE_SIZE + 2;
    });
  }
  /** The four corners of the anchors, which are at the same point where the size is given */
  private getAnchorPoints(element: UIElement) {
    const slot = element.slot as UICanvasSlot;
    const container = element.parent!;
    const { x: x0, y: y0 } = slot.anchorMin;
    const { x: x1, y: y1 } = slot.anchorMax;
    const corners: { x: 'min' | 'max'; y: 'min' | 'max' }[] = [
      { x: 'min', y: 'min' },
      { x: 'max', y: 'min' },
      { x: 'max', y: 'max' },
      { x: 'min', y: 'max' }
    ];
    const canvas = getContentRect(container);
    return corners.map((corner) => {
      const point = container.documentTransform.transformPoint(
        canvas.x + (corner.x === 'min' ? x0 : x1) * canvas.width,
        canvas.y + (corner.y === 'min' ? y0 : y1) * canvas.height
      );
      return { ...corner, at: this.toWindow(point.x, point.y) };
    });
  }
  private findAnchor(element: UIElement, mouse: Point) {
    const slot = element.slot as UICanvasSlot;
    // Drawn as petals pointing away from the anchor
    const found = this.getAnchorPoints(element).find(({ x, y, at }) => {
      const dx = (mouse.x - at.x) * (x === 'min' ? -1 : 1);
      const dy = (mouse.y - at.y) * (y === 'min' ? -1 : 1);
      return dx >= 1 && dy >= 1 && dx <= 12 && dy <= 12;
    });
    if (!found) {
      return null;
    }
    // Where both are at the same point they are moved together, unless Alt is down
    const together = !ImGui.GetIO().KeyAlt;
    return {
      x: together && slot.anchorMin.x === slot.anchorMax.x ? ('both' as const) : found.x,
      y: together && slot.anchorMin.y === slot.anchorMax.y ? ('both' as const) : found.y
    };
  }
  private addGuide(container: UIPanel, x: Nullable<number>, y: Nullable<number>) {
    const { documentTransform, actualWidth, actualHeight } = container;
    this._guides.push({
      from: documentTransform.transformPoint(x ?? 0, y ?? 0),
      to: documentTransform.transformPoint(x ?? actualWidth, y ?? actualHeight)
    });
  }
  private drawOverlay(drawList: ImGui.DrawList, mouse: Nullable<Point>) {
    const { document, selection } = this._session;
    document.updateLayout();
    const outline = (element: UIElement, tint: number, thickness: number) => {
      const [a, b, c, d] = this.getCorners(element).map(vec);
      drawList.AddQuad(a, b, c, d, tint, thickness);
    };
    if (this.outlines) {
      for (const element of listElements(document)) {
        if (element.parent && isShown(element)) {
          outline(element, color(1, 1, 1, 0.25), 1);
        }
      }
    }
    for (const instance of listInstances(document)) {
      if (!instance.content && isShown(instance)) {
        outline(instance, color(1, 0.75, 0.3, 0.8), 1);
        const [from, , to] = this.getCorners(instance);
        const text = instance.error || (instance.source ? 'Loading...' : 'Set the Source of this instance');
        drawList.PushClipRect(vec(from), vec(to), true);
        drawList.AddText(new ImGui.ImVec2(from.x + 6, from.y + 4), color(1, 0.75, 0.3), text);
        drawList.PopClipRect();
      }
    }
    if (mouse) {
      const hovered = this.pick(mouse);
      if (hovered && !selection.includes(hovered)) {
        outline(hovered, color(0.4, 0.75, 1, 0.7), 1);
      }
    }
    const accent = color(0.2, 0.6, 1);
    for (const element of selection) {
      outline(element, accent, 2);
    }
    const [single] = selection;
    if (selection.length === 1 && single.slot instanceof UICanvasSlot && single.parent) {
      this.drawCanvasHandles(drawList, single, mouse, accent);
    }
    for (const { from, to } of this._guides) {
      drawList.AddLine(
        vec(this.toWindow(from.x, from.y)),
        vec(this.toWindow(to.x, to.y)),
        color(1, 0.35, 0.7),
        1
      );
    }
    const drag = this._drag;
    if (drag?.kind === 'order') {
      this.drawInsertion(drawList, drag.stack, drag.index);
    }
    if (drag?.kind === 'move' || drag?.kind === 'resize') {
      const { rect } = (drag.kind === 'move' ? drag.moved[0] : drag.moved).element;
      const at = ImGui.GetMousePos();
      const text =
        drag.kind === 'move'
          ? `${Math.round(rect.x)}, ${Math.round(rect.y)}`
          : `${Math.round(rect.width)} x ${Math.round(rect.height)}`;
      const size = ImGui.CalcTextSize(text);
      const min = { x: at.x + 14, y: at.y + 14 };
      drawList.AddRectFilled(
        vec(min),
        new ImGui.ImVec2(min.x + size.x + 8, min.y + size.y + 4),
        color(0, 0, 0, 0.75),
        3
      );
      drawList.AddText(new ImGui.ImVec2(min.x + 4, min.y + 2), color(1, 1, 1), text);
    }
  }
  private drawCanvasHandles(
    drawList: ImGui.DrawList,
    element: UIElement,
    mouse: Nullable<Point>,
    accent: number
  ) {
    const points = this.getAnchorPoints(element);
    const overAnchor = !!mouse && !!this.findAnchor(element, mouse);
    const petal = overAnchor || this._drag?.kind === 'anchor' ? color(1, 0.85, 0.3) : color(1, 0.7, 0.1);
    for (const { x, y, at } of points) {
      const sx = x === 'min' ? -1 : 1;
      const sy = y === 'min' ? -1 : 1;
      const shape = [
        at,
        { x: at.x + sx * 5, y: at.y + sy * 12 },
        { x: at.x + sx * 12, y: at.y + sy * 12 },
        { x: at.x + sx * 12, y: at.y + sy * 5 }
      ].map(vec);
      drawList.AddQuadFilled(shape[0], shape[1], shape[2], shape[3], petal);
      drawList.AddQuad(shape[0], shape[1], shape[2], shape[3], color(0, 0, 0, 0.6), 1);
    }
    const { actualWidth, actualHeight, documentTransform } = element;
    for (const { x, y } of HANDLES) {
      const point = documentTransform.transformPoint(x * actualWidth, y * actualHeight);
      const at = this.toWindow(point.x, point.y);
      const min = new ImGui.ImVec2(at.x - HANDLE_SIZE, at.y - HANDLE_SIZE);
      const max = new ImGui.ImVec2(at.x + HANDLE_SIZE, at.y + HANDLE_SIZE);
      drawList.AddRectFilled(min, max, color(1, 1, 1));
      drawList.AddRect(min, max, accent);
    }
    const handle =
      this._drag?.kind === 'resize'
        ? HANDLES.find(({ edges }) => edges === (this._drag as Drag & { kind: 'resize' }).edges)
        : mouse && !overAnchor
          ? this.findHandle(element, mouse)
          : null;
    if (handle) {
      ImGui.SetMouseCursor(handle.cursor);
    }
  }
  private drawInsertion(drawList: ImGui.DrawList, stack: UIStack, index: number) {
    const horizontal = !stack.vertical;
    const before = stack.children[index - 1]?.rect;
    const after = stack.children[index]?.rect;
    const { actualWidth, actualHeight, documentTransform } = stack;
    let at: number;
    if (horizontal) {
      at =
        before && after ? (before.x + before.width + after.x) / 2 : after ? after.x : before.x + before.width;
    } else {
      at =
        before && after
          ? (before.y + before.height + after.y) / 2
          : after
            ? after.y
            : before.y + before.height;
    }
    const from = documentTransform.transformPoint(horizontal ? at : 0, horizontal ? 0 : at);
    const to = documentTransform.transformPoint(
      horizontal ? at : actualWidth,
      horizontal ? actualHeight : at
    );
    drawList.AddLine(
      vec(this.toWindow(from.x, from.y)),
      vec(this.toWindow(to.x, to.y)),
      color(1, 0.85, 0.3),
      3
    );
  }
}

function startMoving(element: UIElement): Moved {
  const slot = element.slot as UICanvasSlot;
  const offsets = Array.from(slot.offsets);
  if (slot.autoSize) {
    offsets[2] = element.actualWidth;
    offsets[3] = element.actualHeight;
  }
  return { element, slot, offsets, rect: { ...element.rect } };
}

function getBounds(moved: readonly Moved[]): Rect {
  const x = Math.min(...moved.map(({ rect }) => rect.x));
  const y = Math.min(...moved.map(({ rect }) => rect.y));
  return {
    x,
    y,
    width: Math.max(...moved.map(({ rect }) => rect.x + rect.width)) - x,
    height: Math.max(...moved.map(({ rect }) => rect.y + rect.height)) - y
  };
}

/** Whether an element is another one or in it */
function isIn(element: UIElement, other: UIElement) {
  for (let e: Nullable<UIElement> = element; e; e = e.parent) {
    if (e === other) {
      return true;
    }
  }
  return false;
}

function isShown(element: UIElement) {
  for (let e: Nullable<UIElement> = element; e; e = e.parent) {
    if (!e.visible) {
      return false;
    }
  }
  return true;
}
