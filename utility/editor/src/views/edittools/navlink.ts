/**
 * Edit tool of a NavLink: puts its ends where the user clicks.
 *
 * The first click moves the node there with the start of the link in it, the next one sets the end.
 */
import { Disposable, DRef, Vector3 } from '@zephyr3d/base';
import type { Nullable } from '@zephyr3d/base';
import type { NavLink, PropertyValue } from '@zephyr3d/scene';
import { getEngine } from '@zephyr3d/scene';
import { ImGui } from '@zephyr3d/imgui';
import type { EditTool, EditToolContext } from './edittool';
import type { MenuItemOptions } from '../../components/menubar';
import type { ToolBarItem } from '../../components/toolbar';
import { NodeTransformCommand, PropertyEditCommand } from '../../commands/scenecommands';
import { CompositeCommand } from '../../core/command';
import { NavMeshService } from '../../core/services/navmeshes';
import { describeNavLink } from '../../helpers/navmeshbuild';

const toValue = ({ x, y, z }: Vector3): Required<PropertyValue> => ({
  num: [x, y, z, 0],
  str: [''],
  bool: [false],
  object: []
});

export class NavLinkEditTool extends Disposable implements EditTool {
  private readonly _link: DRef<NavLink>;
  private readonly _ctx: EditToolContext;
  /** Which end the next click sets */
  private _next: 'start' | 'end';
  constructor(link: NavLink, ctx: EditToolContext) {
    super();
    this._link = new DRef(link);
    this._ctx = ctx;
    this._next = 'start';
  }
  getTarget() {
    return this._link.get();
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
    const link = this._link.get();
    if (!link || evt.type !== 'pointerdown' || evt.button !== 0) {
      return false;
    }
    if (hitPos) {
      if (this._next === 'start') {
        this.moveStart(link, hitPos);
        this._next = 'end';
      } else {
        this.run([this.edit(link, 'End', link.end, link.worldToThis(hitPos))], 'Set end of link');
        this._next = 'start';
      }
    }
    // The clicks are the tool's, so that they do not select something else
    return true;
  }
  update(_dt: number) {}
  render() {
    const link = this._link.get();
    if (!link) {
      return;
    }
    if (ImGui.Begin('Nav Link', null, ImGui.WindowFlags.AlwaysAutoResize | ImGui.WindowFlags.NoResize)) {
      ImGui.Dummy(new ImGui.ImVec2(300, 0));
      const status = describeNavLink(link);
      if (NavMeshService.getLinkState(link) === 'apart') {
        ImGui.PushStyleColor(ImGui.Col.Text, new ImGui.ImVec4(1, 0.45, 0.35, 1));
        ImGui.TextWrapped(status);
        ImGui.PopStyleColor();
      } else {
        ImGui.TextWrapped(status);
      }
      ImGui.Separator();
      ImGui.TextDisabled(
        this._next === 'start' ? 'Click the ground where it starts' : 'Now click where it ends'
      );
    }
    ImGui.End();
  }
  /** Moves the node to a place, with the start of the link in it, while the end stays */
  private moveStart(link: NavLink, place: Vector3) {
    const position = link.parent!.worldToThis(place);
    const end = link.thisToWorld(link.end);
    const origin = link.getWorldPosition();
    // Where the end is seen from the new place: moving the node does not turn or scale it
    const newEnd = link.worldToThis(Vector3.add(end, Vector3.sub(origin, place)));
    const { rotation, scale } = link;
    this.run(
      [
        new NodeTransformCommand(
          link,
          { position: link.position, rotation, scale },
          { position, rotation, scale },
          'Move link'
        ),
        this.edit(link, 'Start', link.start, Vector3.zero()),
        this.edit(link, 'End', link.end, newEnd)
      ],
      'Set start of link'
    );
  }
  private edit(link: NavLink, name: 'Start' | 'End', from: Vector3, to: Vector3) {
    const property = getEngine().resourceManager.getPropertyByName(`/NavLink/${name}`)!;
    return new PropertyEditCommand(link, property, toValue(from), toValue(to));
  }
  private run(commands: (NodeTransformCommand | PropertyEditCommand)[], desc: string) {
    void this._ctx.executeCommand(new CompositeCommand(desc, commands)).then(() => {
      this._ctx.notifySceneChanged();
      this._ctx.refreshProperties();
    });
  }
  protected onDispose() {
    super.onDispose();
    this._link.dispose();
  }
}
