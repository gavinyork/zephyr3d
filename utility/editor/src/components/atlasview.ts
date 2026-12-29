import { DRef } from '@zephyr3d/base';
import type { Texture2D } from '@zephyr3d/device';
import { ImGui } from '@zephyr3d/imgui';
import type { ImageAtlasMargins, ImageAtlasRegionData } from '@zephyr3d/scene';
import { getDevice } from '@zephyr3d/scene';
import type { AtlasPixels, AtlasRect } from '../core/services/atlasregions';
import {
  findRegion,
  getRegionSize,
  limitBorder,
  limitRect,
  pickRegion,
  uniqueRegionName
} from '../core/services/atlasregions';
import type { AtlasEditSession } from '../core/services/atlassession';
import { drawCheckerboard } from './atlasdraw';
import type { Point } from './viewport2d';
import { Viewport2D } from './viewport2d';

type Edges = { left?: boolean; right?: boolean; top?: boolean; bottom?: boolean };

/** Left, top, right, bottom */
type Side = 0 | 1 | 2 | 3;

type Drag =
  /** Pressed on a region, or on nothing if the name is empty. `pick` is selected if it is not moved. */
  | { kind: 'press'; from: Point; name: string; pick: boolean; create: boolean }
  | { kind: 'move'; from: Point; moved: { region: ImageAtlasRegionData; rect: AtlasRect }[] }
  | { kind: 'resize'; from: Point; region: ImageAtlasRegionData; rect: AtlasRect; edges: Edges }
  | { kind: 'border'; region: ImageAtlasRegionData; side: Side; border?: ImageAtlasMargins }
  | { kind: 'create'; from: Point; rect: AtlasRect };

/** How far to move the mouse before something is dragged, in pixels of the window */
const DRAG_THRESHOLD = 4;
const HANDLE_SIZE = 4;
const MAX_ZOOM = 32;
/** The handles of borders are at this part of the side, where no other handles are */
const BORDER_HANDLE = 0.25;

const color = (r: number, g: number, b: number, a = 1) => ImGui.GetColorU32(new ImGui.ImVec4(r, g, b, a));
const vec = ({ x, y }: Point) => new ImGui.ImVec2(x, y);

const HANDLES: { x: number; y: number; edges: Edges; cursor: ImGui.MouseCursor }[] = [
  { x: 0, y: 0, edges: { left: true, top: true }, cursor: ImGui.MouseCursor.ResizeNWSE },
  { x: 1, y: 0, edges: { right: true, top: true }, cursor: ImGui.MouseCursor.ResizeNESW },
  { x: 0, y: 1, edges: { left: true, bottom: true }, cursor: ImGui.MouseCursor.ResizeNESW },
  { x: 1, y: 1, edges: { right: true, bottom: true }, cursor: ImGui.MouseCursor.ResizeNWSE },
  { x: 0.5, y: 0, edges: { top: true }, cursor: ImGui.MouseCursor.ResizeNS },
  { x: 0.5, y: 1, edges: { bottom: true }, cursor: ImGui.MouseCursor.ResizeNS },
  { x: 0, y: 0.5, edges: { left: true }, cursor: ImGui.MouseCursor.ResizeEW },
  { x: 1, y: 0.5, edges: { right: true }, cursor: ImGui.MouseCursor.ResizeEW }
];

/** Shows the image of an atlas with its regions, and lets the mouse change them */
export class AtlasView {
  /** Rectangles to show that are not regions yet */
  preview: readonly AtlasRect[] = [];
  private readonly _session: AtlasEditSession;
  private readonly _onDropAssets: (paths: string[]) => void;
  private readonly _viewport = new Viewport2D(MAX_ZOOM);
  private readonly _texture: DRef<Texture2D> = new DRef();
  private _pixels: AtlasPixels | null = null;
  private _key = '';
  private _error = '';
  private _drag: Drag | null = null;
  /** Pixel under the mouse, null when it is not over the image */
  private _hovered: Point | null = null;
  constructor(session: AtlasEditSession, onDropAssets: (paths: string[]) => void) {
    this._session = session;
    this._onDropAssets = onDropAssets;
    session.on('replaced', this.forgetDrag, this);
  }
  dispose() {
    this._session.off('replaced', this.forgetDrag, this);
    this._texture.dispose();
    this._pixels = null;
  }
  get zoom() {
    return this._viewport.zoom;
  }
  set zoom(value: number) {
    this._viewport.zoom = value;
  }
  fit() {
    this._viewport.fit();
  }
  /** Moves a region to the center */
  reveal(name: string) {
    const rect = findRegion(this._session.data, name)?.rect;
    if (rect) {
      this._viewport.center(rect[0] + rect[2] / 2, rect[1] + rect[3] / 2);
    }
  }
  get texture() {
    return this._texture.get();
  }
  /** The image as it is loaded, null while it is not */
  get pixels() {
    return this._pixels;
  }
  /** Why there is no image */
  get error() {
    return this._error;
  }
  get hoveredPixel() {
    return this._hovered;
  }
  /** Whether regions can be placed freely: not where they were packed */
  get locked() {
    return !!this._session.data.pack;
  }
  /** Puts back what is being dragged. Returns whether there was something. */
  cancelDrag() {
    const drag = this._drag;
    this._drag = null;
    if (drag?.kind === 'move') {
      drag.moved.forEach(({ region, rect }) => (region.rect = [...rect]));
    } else if (drag?.kind === 'resize') {
      drag.region.rect = [...drag.rect];
    } else if (drag?.kind === 'border') {
      drag.region.border = drag.border;
    }
    return !!drag;
  }
  /** Moves the selected regions by whole pixels. Returns false if there are none. */
  nudge(dx: number, dy: number) {
    const moved = this.getSelected();
    if (this.locked || moved.length === 0) {
      return false;
    }
    this.moveRegions(
      moved.map((region) => ({ region, rect: region.rect })),
      dx,
      dy
    );
    return true;
  }
  private getSelected() {
    const selected = new Set(this._session.selection);
    return this._session.data.regions.filter(({ name }) => selected.has(name));
  }
  private forgetDrag() {
    this._drag = null;
  }

  /** Loads the image when it is another one. The old one is shown until then. */
  update() {
    const session = this._session;
    const key = session.imageKey;
    if (key === this._key) {
      return;
    }
    this._key = key;
    if (!session.data.image) {
      this._pixels = null;
      this._error = '';
      this._texture.dispose();
      return;
    }
    session.getPixels().then(
      (pixels) => {
        if (this._key === key && !session.closed) {
          const { width, height, data } = pixels;
          const texture = getDevice().createTexture2D('rgba8unorm', width, height, {
            mipmapping: false,
            samplerOptions: { magFilter: 'nearest', minFilter: 'linear', mipFilter: 'none' }
          })!;
          texture.update(data as Uint8Array<ArrayBuffer>, 0, 0, width, height);
          this._texture.set(texture);
          this._pixels = pixels;
          this._error = '';
        }
      },
      (err) => {
        if (this._key === key) {
          this._pixels = null;
          this._texture.dispose();
          this._error = err instanceof Error ? err.message : `${err}`;
        }
      }
    );
  }

  /** Draws the view into the rest of the current ImGui window */
  render() {
    const size = ImGui.GetContentRegionAvail();
    if (size.x < 16 || size.y < 16) {
      return;
    }
    const position = ImGui.GetCursorScreenPos();
    const [imageWidth, imageHeight] = this._session.data.size;
    this._viewport.layout(position, size, imageWidth, imageHeight);
    ImGui.InvisibleButton(
      '##AtlasView',
      size,
      ImGui.ButtonFlags.MouseButtonLeft | ImGui.ButtonFlags.MouseButtonMiddle
    );
    const hovered = ImGui.IsItemHovered();
    this.handleDrop();
    const drawList = ImGui.GetWindowDrawList();
    const end = new ImGui.ImVec2(position.x + size.x, position.y + size.y);
    drawList.PushClipRect(position, end, true);
    drawList.AddRectFilled(position, end, color(0.11, 0.11, 0.12));
    const mouse = ImGui.GetMousePos();
    if (hovered || this._drag || this._viewport.panning) {
      this.handleMouse(mouse, hovered);
    }
    const { origin, zoom } = this._viewport;
    const { x, y } = this.toImage(mouse);
    this._hovered =
      hovered && x >= 0 && y >= 0 && x < imageWidth && y < imageHeight
        ? { x: Math.floor(x), y: Math.floor(y) }
        : null;
    if (imageWidth > 0) {
      this.drawImage(drawList, position, end);
      drawList.AddRect(
        new ImGui.ImVec2(origin.x - 1, origin.y - 1),
        new ImGui.ImVec2(origin.x + imageWidth * zoom + 1, origin.y + imageHeight * zoom + 1),
        color(0.45, 0.45, 0.5)
      );
      this.drawRegions(drawList, hovered && !this._drag ? mouse : null);
    }
    drawList.PopClipRect();
  }

  private toWindow(x: number, y: number): Point {
    const { origin, zoom } = this._viewport;
    return { x: origin.x + x * zoom, y: origin.y + y * zoom };
  }
  private toImage({ x, y }: Point): Point {
    const { origin, zoom } = this._viewport;
    return { x: (x - origin.x) / zoom, y: (y - origin.y) / zoom };
  }
  private handleDrop() {
    if (ImGui.BeginDragDropTarget()) {
      const data = ImGui.AcceptDragDropPayload('ASSET')?.Data;
      if (Array.isArray(data)) {
        this._onDropAssets((data as { path: string }[]).map(({ path }) => path));
      }
      ImGui.EndDragDropTarget();
    }
  }

  private handleMouse(mouse: Point, hovered: boolean) {
    if (this._viewport.handleMouse(mouse, hovered, true, !this._drag)) {
      return;
    }
    const drag = this._drag;
    if (!drag && hovered && ImGui.IsMouseClicked(ImGui.MouseButton.Left)) {
      this.press(mouse);
    } else if (drag && ImGui.GetIO().MouseDown[0]) {
      this.moveDrag(drag, mouse);
    } else if (drag) {
      this.release(drag);
    }
  }
  private press(mouse: Point) {
    const session = this._session;
    const from = { ...mouse };
    const io = ImGui.GetIO();
    const [single, ...others] = this.getSelected();
    if (single && others.length === 0) {
      const side = this.findBorder(single, mouse);
      if (side !== null) {
        this._drag = { kind: 'border', region: single, side, border: single.border };
        return;
      }
      const handle = this.locked ? null : this.findHandle(single, mouse);
      if (handle) {
        this._drag = { kind: 'resize', from, region: single, rect: [...single.rect], edges: handle.edges };
        return;
      }
    }
    const { x, y } = this.toImage(mouse);
    const name = pickRegion(session.data, x, y)?.name ?? '';
    if (io.KeyCtrl) {
      if (name) {
        const { selection } = session;
        session.select(
          selection.includes(name) ? selection.filter((other) => other !== name) : [...selection, name]
        );
      }
      return;
    }
    const isSelected = session.selection.includes(name);
    if (!isSelected && !io.KeyShift) {
      session.select(name ? [name] : []);
    }
    this._drag = { kind: 'press', from, name, pick: isSelected, create: !name || io.KeyShift };
  }
  private moveDrag(drag: Drag, mouse: Point) {
    const { data } = this._session;
    const now = this.toImage(mouse);
    if (drag.kind === 'press') {
      if (
        this.locked ||
        !this._pixels ||
        Math.hypot(mouse.x - drag.from.x, mouse.y - drag.from.y) <= DRAG_THRESHOLD
      ) {
        return;
      }
      if (drag.create) {
        this._drag = { kind: 'create', from: this.toImage(drag.from), rect: [0, 0, 1, 1] };
      } else {
        const moved = this.getSelected().map((region) => ({ region, rect: [...region.rect] as AtlasRect }));
        this._drag = { kind: 'move', from: drag.from, moved };
      }
      this.moveDrag(this._drag, mouse);
      return;
    }
    if (drag.kind === 'create') {
      const left = Math.floor(Math.min(drag.from.x, now.x));
      const top = Math.floor(Math.min(drag.from.y, now.y));
      const right = Math.ceil(Math.max(drag.from.x, now.x));
      const bottom = Math.ceil(Math.max(drag.from.y, now.y));
      drag.rect = cutRect([left, top, right, bottom], data.size);
      return;
    }
    if (drag.kind === 'border') {
      this.dragBorder(drag.region, drag.side, now);
      return;
    }
    const from = this.toImage(drag.from);
    let dx = Math.round(now.x - from.x);
    let dy = Math.round(now.y - from.y);
    if (drag.kind === 'move') {
      if (ImGui.GetIO().KeyShift) {
        // Along one axis
        if (Math.abs(dx) > Math.abs(dy)) {
          dy = 0;
        } else {
          dx = 0;
        }
      }
      this.moveRegions(drag.moved, dx, dy);
      return;
    }
    const { edges, region } = drag;
    const [x, y, width, height] = drag.rect;
    const box = [x, y, x + width, y + height];
    if (edges.left) {
      box[0] = Math.min(x + dx, box[2] - 1);
    } else if (edges.right) {
      box[2] = Math.max(box[2] + dx, x + 1);
    }
    if (edges.top) {
      box[1] = Math.min(y + dy, box[3] - 1);
    } else if (edges.bottom) {
      box[3] = Math.max(box[3] + dy, y + 1);
    }
    region.rect = cutRect(box, data.size);
  }
  private moveRegions(moved: { region: ImageAtlasRegionData; rect: AtlasRect }[], dx: number, dy: number) {
    const [width, height] = this._session.data.size;
    // All of them stay in the image, and at the same distances
    dx = Math.max(dx, -Math.min(...moved.map(({ rect }) => rect[0])));
    dy = Math.max(dy, -Math.min(...moved.map(({ rect }) => rect[1])));
    dx = Math.min(dx, width - Math.max(...moved.map(({ rect }) => rect[0] + rect[2])));
    dy = Math.min(dy, height - Math.max(...moved.map(({ rect }) => rect[1] + rect[3])));
    for (const { region, rect } of moved) {
      region.rect = [rect[0] + dx, rect[1] + dy, rect[2], rect[3]];
    }
  }
  private dragBorder(region: ImageAtlasRegionData, side: Side, { x, y }: Point) {
    const [left, top] = getOuterCorner(region);
    const [width, height] = getRegionSize(region);
    const border: ImageAtlasMargins = [...(region.border ?? ([0, 0, 0, 0] as ImageAtlasMargins))];
    const inner = side % 2 === 0 ? x - left : y - top;
    const length = side % 2 === 0 ? width : height;
    const opposite = border[(side + 2) % 4];
    const value = Math.round(side < 2 ? inner : length - inner);
    border[side] = Math.min(Math.max(value, 0), length - opposite);
    if (ImGui.GetIO().KeyShift) {
      // All of the borders alike
      const all = Math.min(border[side], Math.floor(width / 2), Math.floor(height / 2));
      border.fill(all);
    }
    region.border = border;
  }
  private release(drag: Drag) {
    const session = this._session;
    this._drag = null;
    switch (drag.kind) {
      case 'press':
        if (drag.pick || drag.create) {
          session.select(drag.name ? [drag.name] : []);
        }
        break;
      case 'create': {
        const prefix = 'region';
        void session.edit('Add Region', 'user', (data) => {
          const name = uniqueRegionName(data, prefix);
          data.regions.push({ name, rect: limitRect(data, drag.rect) });
          session.select([name]);
        });
        break;
      }
      case 'move':
        void session.commit(drag.moved.length > 1 ? 'Move Regions' : 'Move Region');
        break;
      case 'resize':
        limitBorder(drag.region);
        void session.commit('Resize Region');
        break;
      case 'border':
        limitBorder(drag.region);
        void session.commit('Change Borders');
        break;
    }
  }

  // Handles

  private findHandle({ rect }: ImageAtlasRegionData, mouse: Point) {
    return HANDLES.find(({ x, y }) => {
      const at = this.toWindow(rect[0] + rect[2] * x, rect[1] + rect[3] * y);
      return Math.max(Math.abs(at.x - mouse.x), Math.abs(at.y - mouse.y)) <= HANDLE_SIZE + 2;
    });
  }
  /** The lines between the borders and the middle, in the window, each with its handle */
  private getBorderLines(region: ImageAtlasRegionData) {
    const [left, top] = getOuterCorner(region);
    const [width, height] = getRegionSize(region);
    const border = region.border ?? [0, 0, 0, 0];
    return ([0, 1, 2, 3] as Side[]).map((side) => {
      const vertical = side % 2 === 0;
      const inner = side < 2 ? border[side] : (vertical ? width : height) - border[side];
      const at = (t: number) =>
        vertical
          ? this.toWindow(left + inner, top + height * t)
          : this.toWindow(left + width * t, top + inner);
      return { side, vertical, from: at(0), to: at(1), handle: at(BORDER_HANDLE), isSet: border[side] > 0 };
    });
  }
  private findBorder(region: ImageAtlasRegionData, mouse: Point): Side | null {
    const lines = this.getBorderLines(region);
    const reach = HANDLE_SIZE + 2;
    const onHandle = lines.find(
      ({ handle }) => Math.max(Math.abs(handle.x - mouse.x), Math.abs(handle.y - mouse.y)) <= reach
    );
    const onLine = lines.find(
      ({ from, to, vertical, isSet }) =>
        isSet &&
        (vertical
          ? Math.abs(mouse.x - from.x) <= 3 && mouse.y > from.y + reach && mouse.y < to.y - reach
          : Math.abs(mouse.y - from.y) <= 3 && mouse.x > from.x + reach && mouse.x < to.x - reach)
    );
    return (onHandle ?? onLine)?.side ?? null;
  }

  // Drawing

  private drawImage(drawList: ImGui.DrawList, min: Point, max: Point) {
    const [width, height] = this._session.data.size;
    const { origin, zoom } = this._viewport;
    const texture = this._texture.get();
    // Only the part that is seen, the pattern would be large otherwise
    const left = Math.max(min.x, origin.x);
    const top = Math.max(min.y, origin.y);
    const right = Math.min(max.x, origin.x + width * zoom);
    const bottom = Math.min(max.y, origin.y + height * zoom);
    if (right > left && bottom > top) {
      drawCheckerboard(drawList, { x: left, y: top, width: right - left, height: bottom - top }, 12);
    }
    if (texture) {
      drawList.AddImage(texture, vec(origin), vec(this.toWindow(width, height)));
    }
  }
  private drawRegions(drawList: ImGui.DrawList, mouse: Point | null) {
    const { data, selection } = this._session;
    const outline = ([x, y, width, height]: Readonly<AtlasRect>, tint: number, thickness = 1) =>
      drawList.AddRect(
        vec(this.toWindow(x, y)),
        vec(this.toWindow(x + width, y + height)),
        tint,
        0,
        0,
        thickness
      );
    const selected = new Set(selection);
    const under = mouse && this.toImage(mouse);
    const hovered = under && pickRegion(data, under.x, under.y);
    const normal = color(1, 1, 1, 0.45);
    for (const region of data.regions) {
      if (!selected.has(region.name)) {
        outline(region.rect, region === hovered ? color(0.4, 0.75, 1) : normal);
      }
    }
    const accent = color(0.2, 0.6, 1);
    const chosen = this.getSelected();
    chosen.forEach((region) => outline(region.rect, accent, 2));
    if (chosen.length === 1) {
      this.drawHandles(drawList, chosen[0], mouse, accent);
    }
    for (const rect of this.preview) {
      outline(rect, color(1, 0.75, 0.2, 0.9));
    }
    const drag = this._drag;
    if (drag?.kind === 'create') {
      outline(drag.rect, accent, 2);
    }
    if (drag && drag.kind !== 'press') {
      this.drawLabel(drawList, drag);
    } else if (hovered) {
      ImGui.SetTooltip(`${hovered.name}\n${getRegionSize(hovered).join(' x ')}`);
    }
  }
  private drawHandles(
    drawList: ImGui.DrawList,
    region: ImageAtlasRegionData,
    mouse: Point | null,
    accent: number
  ) {
    const green = color(0.3, 0.9, 0.4);
    const square = ({ x, y }: Point, fill: number, line: number) => {
      const min = new ImGui.ImVec2(x - HANDLE_SIZE, y - HANDLE_SIZE);
      const max = new ImGui.ImVec2(x + HANDLE_SIZE, y + HANDLE_SIZE);
      drawList.AddRectFilled(min, max, fill);
      drawList.AddRect(min, max, line);
    };
    for (const { from, to, handle, isSet } of this.getBorderLines(region)) {
      if (isSet) {
        drawList.AddLine(vec(from), vec(to), green, 1);
      }
      square(handle, green, color(0, 0, 0, 0.6));
    }
    const { rect } = region;
    if (!this.locked) {
      for (const { x, y } of HANDLES) {
        square(this.toWindow(rect[0] + rect[2] * x, rect[1] + rect[3] * y), color(1, 1, 1), accent);
      }
    }
    const drag = this._drag;
    const side = drag?.kind === 'border' ? drag.side : mouse ? this.findBorder(region, mouse) : null;
    if (side !== null) {
      ImGui.SetMouseCursor(side % 2 === 0 ? ImGui.MouseCursor.ResizeEW : ImGui.MouseCursor.ResizeNS);
      return;
    }
    const handle =
      drag?.kind === 'resize'
        ? HANDLES.find(({ edges }) => edges === drag.edges)
        : mouse && !this.locked
          ? this.findHandle(region, mouse)
          : null;
    if (handle) {
      ImGui.SetMouseCursor(handle.cursor);
    }
  }
  /** Tells beside the mouse what is changed by dragging */
  private drawLabel(drawList: ImGui.DrawList, drag: Exclude<Drag, { kind: 'press' }>) {
    const rect =
      drag.kind === 'create' ? drag.rect : (drag.kind === 'move' ? drag.moved[0].region : drag.region).rect;
    const text =
      drag.kind === 'border'
        ? `${drag.region.border?.[drag.side] ?? 0}`
        : drag.kind === 'move'
          ? `${rect[0]}, ${rect[1]}`
          : `${rect[2]} x ${rect[3]}`;
    const at = ImGui.GetMousePos();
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

/** Where the picture begins, with the edges that were cut off */
function getOuterCorner({ rect, trim }: ImageAtlasRegionData): [number, number] {
  return [rect[0] - (trim?.[0] ?? 0), rect[1] - (trim?.[1] ?? 0)];
}

/** The part of a box, given by its sides, that is in an image, at least one pixel large */
function cutRect([left, top, right, bottom]: readonly number[], size: readonly [number, number]): AtlasRect {
  const cut = (from: number, to: number, length: number) => {
    const start = Math.min(Math.max(from, 0), length - 1);
    return [start, Math.min(Math.max(to, start + 1), length) - start];
  };
  const [x, width] = cut(left, right, size[0]);
  const [y, height] = cut(top, bottom, size[1]);
  return [x, y, width, height];
}
