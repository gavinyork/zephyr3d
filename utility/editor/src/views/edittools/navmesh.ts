/**
 * Edit tool of a NavMeshVolume: builds its nav mesh and tries ways on it.
 *
 * A click on the ground sets where the way starts, the next one where it leads; in between it
 * follows the mouse. Points are looked up on the nav mesh as the game does it.
 */
import { Disposable, DRef, Vector3 } from '@zephyr3d/base';
import type { Nullable, Vector4 } from '@zephyr3d/base';
import type { NavMeshVolume, NavPath } from '@zephyr3d/scene';
import { ImGui } from '@zephyr3d/imgui';
import type { EditTool, EditToolContext } from './edittool';
import type { MenuItemOptions } from '../../components/menubar';
import type { ToolBarItem } from '../../components/toolbar';
import { getNavLinkLine } from '@zephyr3d/navigation';
import { NavMeshService } from '../../core/services/navmeshes';
import { buildNavMeshes, describeNavMesh } from '../../helpers/navmeshbuild';

/** Least clip space w of what is drawn, in front of the camera */
const NEAR_W = 1e-3;

type ScreenPoint = [number, number];

export class NavMeshEditTool extends Disposable implements EditTool {
  private readonly _volume: DRef<NavMeshVolume>;
  private readonly _ctx: EditToolContext;
  /** Where the user clicked, and where the mouse is until the second click */
  private _start: Nullable<Vector3>;
  private _end: Nullable<Vector3>;
  private _endFixed: boolean;
  private _path: Nullable<NavPath>;
  private _message: string;
  /** What the way was looked for with, to look again only once that has changed */
  private _pathKey: unknown[];
  constructor(volume: NavMeshVolume, ctx: EditToolContext) {
    super();
    this._volume = new DRef(volume);
    this._ctx = ctx;
    this._start = null;
    this._end = null;
    this._endFixed = false;
    this._path = null;
    this._message = '';
    this._pathKey = [];
  }
  getTarget() {
    return this._volume.get();
  }
  getSubMenuItems(): MenuItemOptions[] {
    return [];
  }
  getToolBarItems(): ToolBarItem[] {
    return [];
  }
  handleKeyboardEvent(_evt: KeyboardEvent): boolean {
    return false;
  }
  handlePointerEvent(evt: PointerEvent, _hitObject: unknown, hitPos: Nullable<Vector3>): boolean {
    if (!this._volume.get()?.navMesh) {
      return false;
    }
    if (evt.type === 'pointermove') {
      if (this._start && !this._endFixed) {
        this._end = hitPos && new Vector3(hitPos);
      }
      return false;
    }
    if (evt.type !== 'pointerdown' || evt.button !== 0) {
      return false;
    }
    if (hitPos) {
      if (this._start && !this._endFixed) {
        this._end = new Vector3(hitPos);
        this._endFixed = true;
      } else {
        this._start = new Vector3(hitPos);
        this._end = null;
        this._endFixed = false;
      }
    }
    // The clicks are the tool's, so that they do not select something else
    return true;
  }
  update(_dt: number) {
    const volume = this._volume.get();
    const linkKeys = (volume?.scene?.navLinks ?? []).map(
      (link) =>
        `${NavMeshService.getLinkState(link)} ${link.twoWay} ${link.cost} ${getNavLinkLine(link).join(' ')}`
    );
    const key = [volume?.navMesh, this._start, this._end, linkKeys.join()];
    if (key.every((value, i) => value === this._pathKey[i]) && this._pathKey.length > 0) {
      return;
    }
    this._pathKey = key;
    this._path = null;
    this._message = '';
    const navigation = volume?.scene?.navigation;
    if (!volume?.navMesh || !this._start) {
      return;
    }
    if (!navigation) {
      this._message = 'Navigation could not be loaded, see the log';
      return;
    }
    if (!navigation.findNearestPoint(this._start, { volume })) {
      this._message = 'No nav mesh at the start';
      return;
    }
    if (!this._end) {
      return;
    }
    this._path = navigation.findPath(this._start, this._end, { volume });
    if (!this._path) {
      this._message = 'No nav mesh at the end';
      return;
    }
    const { points, links, length, complete } = this._path;
    const corners = points.length - 2 - links.length * 2;
    const over = links.length > 0 ? `, over ${links.length} link${links.length === 1 ? '' : 's'}` : '';
    this._message = complete
      ? `${length.toFixed(1)} long, ${corners > 0 ? `${corners} corner${corners === 1 ? '' : 's'}` : 'straight'}${over}`
      : `No way there: it ends ${Vector3.distance(points[points.length - 1], this._end).toFixed(1)} away`;
  }
  render() {
    const volume = this._volume.get();
    if (volume) {
      this.renderOverlay(volume);
      this.renderPanel(volume);
    }
  }
  private renderPanel(volume: NavMeshVolume) {
    if (ImGui.Begin('Nav Mesh', null, ImGui.WindowFlags.AlwaysAutoResize | ImGui.WindowFlags.NoResize)) {
      ImGui.Dummy(new ImGui.ImVec2(300, 0));
      const status = describeNavMesh(volume);
      if (NavMeshService.getState(volume) === 'outdated') {
        ImGui.TextColored(new ImGui.ImVec4(1, 0.6, 0.25, 1), status);
      } else {
        ImGui.Text(status);
      }
      if (ImGui.Button(volume.navMesh ? 'Rebuild' : 'Build') && !NavMeshService.building) {
        void buildNavMeshes([volume]);
      }
      if (volume.navMesh) {
        ImGui.Separator();
        ImGui.TextDisabled('Click the ground where a way starts, then where it leads');
        ImGui.TextWrapped(this._message || (this._start ? 'Now where it leads' : 'No way tried yet'));
        if (this._start && ImGui.Button('Clear')) {
          this._start = null;
          this._end = null;
          this._endFixed = false;
        }
      }
    }
    ImGui.End();
  }
  private renderOverlay(volume: NavMeshVolume) {
    if (!volume.navMesh || !this._start) {
      return;
    }
    const drawList = ImGui.GetBackgroundDrawList();
    const color = (r: number, g: number, b: number, a = 1) => ImGui.GetColorU32(new ImGui.ImVec4(r, g, b, a));
    const line = (a: Vector3, b: Vector3, col: number, width: number) => {
      const segment = this.projectSegment(a, b);
      if (segment) {
        drawList.AddLine(
          new ImGui.ImVec2(segment[0][0], segment[0][1]),
          new ImGui.ImVec2(segment[1][0], segment[1][1]),
          col,
          width
        );
      }
    };
    const dot = (p: Vector3, col: number) => {
      const at = this.toScreen(this.toClip(p));
      if (at) {
        const center = new ImGui.ImVec2(at[0], at[1]);
        drawList.AddCircleFilled(center, 6, col, 16);
        drawList.AddCircle(center, 7, color(0, 0, 0, 0.7), 16, 1.5);
      }
    };
    const points = this._path?.points;
    if (points) {
      const shadow = color(0, 0, 0, 0.6);
      const way = this._path!.complete ? color(1, 0.9, 0.2) : color(1, 0.4, 0.25);
      const overLink = color(0.2, 0.85, 1);
      for (const [col, width] of [
        [shadow, 5],
        [way, 3]
      ]) {
        for (let i = 1; i < points.length; i++) {
          const link = this._path!.links.find(({ index }) => index === i - 1);
          line(points[i - 1], points[i], link && col === way ? overLink : col, width);
        }
      }
      if (!this._path!.complete) {
        line(points[points.length - 1], this._end!, color(1, 0.4, 0.25, 0.45), 1.5);
      }
    }
    dot(points?.[0] ?? this._start, color(0.3, 0.9, 0.4));
    if (this._end && points) {
      dot(points[points.length - 1], this._path!.complete ? color(0.3, 0.6, 1) : color(1, 0.4, 0.25));
    }
  }
  private toClip(p: Vector3) {
    return this._ctx.getCamera()?.viewProjectionMatrix.transformPoint(p) ?? null;
  }
  /** Where a point in clip space is on the canvas, null behind the camera */
  private toScreen(c: Nullable<Vector4>): Nullable<ScreenPoint> {
    const rect = this._ctx.getViewportRect();
    if (!c || !rect || c.w < NEAR_W) {
      return null;
    }
    return [rect[0] + ((c.x / c.w) * 0.5 + 0.5) * rect[2], rect[1] + (0.5 - (c.y / c.w) * 0.5) * rect[3]];
  }
  /** The part of a line in front of the camera, on the canvas */
  private projectSegment(a: Vector3, b: Vector3): Nullable<[ScreenPoint, ScreenPoint]> {
    const from = this.toClip(a);
    const to = this.toClip(b);
    if (!from || !to || (from.w < NEAR_W && to.w < NEAR_W)) {
      return null;
    }
    // Cut where it passes the camera
    const cut = (outside: Vector4, inside: Vector4) => {
      const t = (NEAR_W * 1.001 - outside.w) / (inside.w - outside.w);
      outside.x += (inside.x - outside.x) * t;
      outside.y += (inside.y - outside.y) * t;
      outside.w = NEAR_W * 1.001;
    };
    if (from.w < NEAR_W) {
      cut(from, to);
    } else if (to.w < NEAR_W) {
      cut(to, from);
    }
    const p = this.toScreen(from);
    const q = this.toScreen(to);
    return p && q && [p, q];
  }
  protected onDispose() {
    super.onDispose();
    this._volume.dispose();
  }
}
