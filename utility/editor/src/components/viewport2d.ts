import { ImGui } from '@zephyr3d/imgui';

export type Point = { x: number; y: number };

const FIT_MARGIN = 24;
const MIN_ZOOM = 0.05;

/**
 * Shows something flat that can be enlarged with the mouse wheel, and moved with the middle mouse button
 * or the space key
 */
export class Viewport2D {
  /** Top left corner of the content in the window */
  origin: Point = { x: 0, y: 0 };
  private readonly _maxZoom: number;
  private _zoom = 1;
  private _pan: Point = { x: 0, y: 0 };
  private _fit = true;
  private _size = { width: 0, height: 0 };
  private _drag: { from: Point; pan: Point } | null = null;
  constructor(maxZoom: number) {
    this._maxZoom = maxZoom;
  }
  /** Pixels of the window for each unit of the content */
  get zoom() {
    return this._zoom;
  }
  /** Enlarges the view around its center */
  set zoom(value: number) {
    this.zoomAt(value, { x: this._size.width / 2, y: this._size.height / 2 });
  }
  /** Whether the content is being moved with the mouse */
  get panning() {
    return !!this._drag;
  }
  /** Shows all of the content, also when the size of the view changes */
  fit() {
    this._fit = true;
  }
  /** Moves a point of the content to the center */
  center(x: number, y: number) {
    this._fit = false;
    this._pan = { x: this._size.width / 2 - x * this._zoom, y: this._size.height / 2 - y * this._zoom };
  }
  /** To call before anything is drawn, with where the view is and how large the content */
  layout(position: Point, size: { x: number; y: number }, width: number, height: number) {
    this._size = { width: size.x, height: size.y };
    if (this._fit) {
      this._zoom = Math.min(
        Math.max(16, size.x - FIT_MARGIN * 2) / Math.max(1, width),
        Math.max(16, size.y - FIT_MARGIN * 2) / Math.max(1, height),
        this._maxZoom
      );
      this._pan = {
        x: Math.round((size.x - width * this._zoom) / 2),
        y: Math.round((size.y - height * this._zoom) / 2)
      };
    }
    this.origin = { x: position.x + this._pan.x, y: position.y + this._pan.y };
  }
  /**
   * Moves and enlarges the content. To call after the invisible button that takes the mouse.
   *
   * @param wheel - Whether the wheel is for the view
   * @param canPan - Whether moving it may start now
   * @returns Whether the mouse is used for that
   */
  handleMouse(mouse: Point, hovered: boolean, wheel = true, canPan = true): boolean {
    const io = ImGui.GetIO();
    const position = ImGui.GetItemRectMin();
    if (hovered && wheel && io.MouseWheel !== 0) {
      this.zoomAt(this._zoom * Math.pow(1.15, io.MouseWheel), {
        x: mouse.x - position.x,
        y: mouse.y - position.y
      });
    }
    const space = !io.WantTextInput && ImGui.IsKeyDown(ImGui.GetKeyIndex(ImGui.Key.Space));
    if (space && hovered) {
      ImGui.SetMouseCursor(ImGui.MouseCursor.Hand);
    }
    if (
      !this._drag &&
      canPan &&
      hovered &&
      (ImGui.IsMouseClicked(ImGui.MouseButton.Middle) ||
        (space && ImGui.IsMouseClicked(ImGui.MouseButton.Left)))
    ) {
      this._drag = { from: { ...mouse }, pan: { ...this._pan } };
      return true;
    }
    if (this._drag) {
      if (io.MouseDown[0] || io.MouseDown[2]) {
        const { from, pan } = this._drag;
        this._pan = { x: pan.x + mouse.x - from.x, y: pan.y + mouse.y - from.y };
        this._fit = false;
      } else {
        this._drag = null;
      }
      return true;
    }
    return false;
  }
  private zoomAt(zoom: number, center: Point) {
    zoom = Math.min(Math.max(zoom, MIN_ZOOM), this._maxZoom);
    this._pan = {
      x: center.x - ((center.x - this._pan.x) * zoom) / this._zoom,
      y: center.y - ((center.y - this._pan.y) * zoom) / this._zoom
    };
    this._zoom = zoom;
    this._fit = false;
  }
}
