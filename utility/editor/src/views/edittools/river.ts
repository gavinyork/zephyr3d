/**
 * Edit tool of a River: drag the control points of its courses over the terrain, add, insert and
 * delete points, add and remove courses, set the flow of a course and the course it flows into,
 * set the width, depth and speed at a point, and fit the water levels and the terrain to the river.
 *
 * The tool edits one course at a time, the active one; clicking a point of another course makes it
 * active. Points are picked on the screen, within a few pixels of where they are drawn. A dragged
 * point keeps its water level above the ground; Alt+drag moves it up and down instead. In Add mode
 * a click on the ground appends a point downstream; Ctrl+click inserts one where the course passes
 * nearest. Delete removes the selected point. In Trace mode a click on the ground adds a course
 * running down the drainage from there; in Sketch mode a stroke over the ground adds one along it,
 * the way water would take near it (see riverdrainage.ts). Every change is one undoable command.
 */
import { Disposable, DRef, Quaternion, Vector3, randomUUID } from '@zephyr3d/base';
import type { Nullable } from '@zephyr3d/base';
import { River, RiverControlPoint, RiverSpline, createRoadFrame } from '@zephyr3d/scene';
import type { SceneNode } from '@zephyr3d/scene';
import { ImGui } from '@zephyr3d/imgui';
import type { EditTool, EditToolContext } from './edittool';
import type { MenuItemOptions } from '../../components/menubar';
import type { ToolBarItem } from '../../components/toolbar';
import { CustomCommand } from '../../commands/scenecommands';
import type { Command } from '../../core/command';
import { eventBus } from '../../core/eventbus';
import { captureRiverState, fitRiverProfileOf, restoreRiverState } from '../../helpers/mcpriver';
import type { RiverState } from '../../helpers/mcpriver';
import { fitTerrainToRiver } from '../../helpers/riverterrain';
import { traceRiverOf } from '../../helpers/riverdrainage';
import { summarizeTerrainBase } from '../../helpers/roadbase';

/** Screen distance in pixels within which a control point is picked */
const PICK_RADIUS = 10;
/** Most samples of a drawn center line */
const MAX_LINE_SAMPLES = 600;
/** Least distance in meters between the points of a sketch */
const SKETCH_STEP = 1;

/** What a click on the ground does */
type Mode = 'edit' | 'add' | 'trace' | 'sketch';

type Drag = {
  courseId: string;
  index: number;
  before: RiverState;
  /** Water level of the point above the ground when the drag started, kept while it moves */
  aboveGround: number;
  /** Alt+drag: up and down instead of over the ground */
  vertical: boolean;
  startMouseY: number;
  startY: number;
  moved: boolean;
};

export class RiverEditTool extends Disposable implements EditTool {
  private readonly _target: DRef<SceneNode>;
  private readonly _riverId: string;
  private readonly _ctx: EditToolContext;
  /** Persistent id of the active course */
  private _courseId: string;
  private _mode: Mode;
  /** World points of the sketch being drawn */
  private _sketch: Nullable<Vector3[]>;
  private _selected: number;
  private _hover: Nullable<[string, number]>;
  /** Mouse position on the canvas, CSS pixels */
  private _mouse: Nullable<[number, number]>;
  private _drag: Nullable<Drag>;
  /** The river before an edit made in the panel, until the widget lets go */
  private _panelEdit: Nullable<RiverState>;
  private _busy: boolean;
  private _message: string;
  private readonly _onKeyDown: (evt: KeyboardEvent) => void;
  /**
   * @param target - The River, or a course of it to start editing
   */
  constructor(target: River | RiverSpline, ctx: EditToolContext) {
    super();
    const river = target instanceof River ? target : target.river!;
    this._target = new DRef(target as SceneNode);
    this._riverId = river.persistentId;
    this._ctx = ctx;
    const first = target instanceof RiverSpline ? target : (river.courses[0] ?? null);
    this._courseId = first?.persistentId ?? '';
    this._mode = !first || first.numPoints < 2 ? 'add' : 'edit';
    this._sketch = null;
    this._selected = -1;
    this._hover = null;
    this._mouse = null;
    this._drag = null;
    this._panelEdit = null;
    this._busy = false;
    this._message = '';
    // Edit tools are not sent keyboard events
    this._onKeyDown = (evt: KeyboardEvent) => {
      const el = evt.target as Nullable<HTMLElement>;
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
      if (typing || ImGui.GetIO().WantTextInput) {
        return;
      }
      if ((evt.key === 'Delete' || evt.key === 'Backspace') && this._selected >= 0 && !this._drag) {
        this.deletePoint(this._selected);
        evt.preventDefault();
      } else if (evt.key === 'Escape') {
        this._selected = -1;
        this._sketch = null;
        this._mode = 'edit';
      }
    };
    window.addEventListener('keydown', this._onKeyDown);
  }
  /** The river, found by id so the tool outlives undo and redo */
  private get river(): Nullable<River> {
    const scene = this._target.get()?.scene;
    const node = scene?.findNodeById(this._riverId);
    return node instanceof River ? node : null;
  }
  /** The active course */
  private get course(): Nullable<RiverSpline> {
    return this.river?.courses.find((c) => c.persistentId === this._courseId) ?? null;
  }
  getTarget() {
    return this._target.get();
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
  handlePointerEvent(evt: PointerEvent, _hitObject: any, _hitPos: Vector3): boolean {
    const river = this.river;
    if (!river) {
      return false;
    }
    this._mouse = [evt.offsetX, evt.offsetY];
    if (this._sketch) {
      return this.sketchEvent(evt);
    }
    if (evt.type === 'pointermove') {
      if (this._drag) {
        this.dragTo(evt);
        return true;
      }
      this._hover = this.pickPoint();
      return false;
    }
    if (evt.type === 'pointerup') {
      if (this._drag) {
        this.endDrag();
        return true;
      }
      return false;
    }
    if (evt.type !== 'pointerdown' || evt.button !== 0) {
      return false;
    }
    if (this._mode === 'trace' || this._mode === 'sketch') {
      const ground = this.groundUnderMouse();
      if (ground && !this._busy) {
        if (this._mode === 'trace') {
          this.trace({ source: [ground.x, ground.z] }, 'Trace');
        } else {
          this._sketch = [ground];
        }
      }
      return true;
    }
    const picked = this.pickPoint();
    if (picked) {
      this._courseId = picked[0];
      this._selected = picked[1];
      this.beginDrag(picked[1], evt);
      return true;
    }
    if (this._mode === 'add' || evt.ctrlKey) {
      const ground = this.groundUnderMouse();
      if (ground) {
        const course = this.course;
        if (evt.ctrlKey && course && course.numPoints >= 2) {
          this.insertPoint(ground);
        } else {
          this.appendPoint(ground);
        }
      }
      return true;
    }
    // A click away from the points only drops the selection; the tool keeps the clicks so they
    // do not select something else under the river
    this._selected = -1;
    return true;
  }
  update(_dt: number) {
    const course = this.course;
    if (!course) {
      this._selected = -1;
    } else if (this._selected >= course.numPoints) {
      this._selected = course.numPoints - 1;
    }
  }
  render() {
    const river = this.river;
    if (!river) {
      return;
    }
    this.renderOverlay(river);
    this.renderPanel(river);
  }

  // -------------------------------------------------------------------------------------------
  // Changes

  /**
   * Records a change of the river as a command
   * @param applied - Whether the change is made already (a drag); otherwise the command makes it
   */
  private commit(before: RiverState, after: RiverState, desc: string, applied: boolean) {
    let skip = applied;
    const set = (state: RiverState) => {
      const river = this.river;
      if (river) {
        restoreRiverState(river, state);
        eventBus.dispatchEvent('scene_changed');
        eventBus.dispatchEvent('refresh_properties');
      }
    };
    void this._ctx.executeCommand(
      new CustomCommand(
        () => {
          if (skip) {
            skip = false;
            eventBus.dispatchEvent('scene_changed');
            return;
          }
          set(after);
        },
        () => set(before)
      ).setDesc(desc)
    );
  }
  /** Changes the points of the active course as a command */
  private editPoints(desc: string, edit: (points: RiverControlPoint[]) => void) {
    const river = this.river;
    if (!river) {
      return;
    }
    const before = captureRiverState(river);
    const after = captureRiverState(river);
    const cs = after.courses.find((c) => c.id === this._courseId);
    if (!cs) {
      return;
    }
    edit(cs.points);
    this.commit(before, after, desc, false);
  }
  /**
   * Adds a course and makes it the active one; it flows into the active course when there is one
   * @param first - Its first point, in the space of the river, where the new course is placed
   */
  private addCourse(first?: RiverControlPoint) {
    const river = this.river;
    if (!river) {
      return;
    }
    const before = captureRiverState(river);
    const id = randomUUID();
    const after: RiverState = {
      ...before,
      courses: [
        ...before.courses,
        {
          id,
          name: `Course ${river.courses.length + 1}`,
          position: new Vector3(),
          rotation: new Quaternion(),
          scale: new Vector3(1, 1, 1),
          points: first ? [first] : [],
          sourceFlow: 0.5,
          outletId: this.course?.persistentId ?? ''
        }
      ]
    };
    this._courseId = id;
    this._selected = first ? 0 : -1;
    this._mode = 'add';
    this.commit(before, after, 'Add river course', false);
  }
  private removeCourse() {
    const river = this.river;
    const course = this.course;
    if (!river || !course) {
      return;
    }
    const before = captureRiverState(river);
    const after: RiverState = {
      ...before,
      courses: before.courses
        .filter((c) => c.id !== course.persistentId)
        .map((c) => (c.outletId === course.persistentId ? { ...c, outletId: '' } : c))
    };
    this._courseId = after.courses[0]?.id ?? '';
    this._selected = -1;
    this.commit(before, after, 'Remove river course', false);
  }
  /** Draws the sketch while the button is down, then lays a course along it */
  private sketchEvent(evt: PointerEvent) {
    const sketch = this._sketch!;
    if (evt.type === 'pointermove') {
      const ground = this.groundUnderMouse();
      const last = sketch[sketch.length - 1];
      if (ground && Math.hypot(ground.x - last.x, ground.z - last.z) >= SKETCH_STEP) {
        sketch.push(ground);
      }
    } else if (evt.type === 'pointerup') {
      this._sketch = null;
      if (sketch.length >= 2) {
        this.trace({ sketch: sketch.map((p) => [p.x, p.z]) }, 'Sketch');
      }
    }
    return true;
  }
  /** Adds a course down the drainage or along a sketch, see {@link traceRiverOf} */
  private trace(params: Record<string, unknown>, label: string) {
    const river = this.river;
    if (!river || this._busy) {
      return;
    }
    this._busy = true;
    this._message = `${label}...`;
    traceRiverOf(river, params, (command: Command<void>) => this._ctx.executeCommand(command))
      .then((r) => {
        if (r.err || !r.course_id) {
          this._message = `${label} failed: ${r.err}`;
          return;
        }
        this._courseId = r.course_id;
        this._selected = -1;
        const ends = (r as { ends_at?: string }).ends_at;
        const into =
          ends === 'depression'
            ? 'ends in a depression, where it would pool'
            : ends === 'course'
              ? 'flows into a course'
              : ends === 'max_length'
                ? 'stopped at the length limit'
                : 'leaves the terrain or reaches standing water';
        this._message = `${label}: ${(r as { length?: number }).length} m, ${into}. Fit profile next`;
      })
      .catch((err) => {
        this._message = `${label} failed: ${err instanceof Error ? err.message : err}`;
      })
      .finally(() => {
        this._busy = false;
      });
  }
  private pointWorld(course: RiverSpline, index: number) {
    return course.worldMatrix.transformPointAffine(course.getPoint(index)!.position, new Vector3());
  }
  private toLocal(world: Vector3) {
    const node = this.course ?? this.river!;
    return node.invWorldMatrix.transformPointAffine(world, new Vector3());
  }
  private groundAt(x: number, z: number) {
    return this.river?.terrain?.getHeightAt(x, z) ?? null;
  }
  /** Appends a point downstream, at the level of the last one or a little below the ground */
  private appendPoint(ground: Vector3) {
    const course = this.course;
    if (!course) {
      // A new course sits at the origin of the river
      const river = this.river!;
      const world = new Vector3(ground.x, ground.y - 0.3, ground.z);
      this.addCourse(new RiverControlPoint(river.invWorldMatrix.transformPointAffine(world, new Vector3())));
      return;
    }
    let y = ground.y - 0.3;
    if (course.numPoints > 0) {
      y = Math.min(y, this.pointWorld(course, course.numPoints - 1).y);
    }
    const local = this.toLocal(new Vector3(ground.x, y, ground.z));
    this.editPoints('Add river point', (points) => {
      points.push(new RiverControlPoint(local));
      this._selected = points.length - 1;
    });
  }
  /** Inserts a point at a ground position, between the points around where the course passes nearest */
  private insertPoint(ground: Vector3) {
    const course = this.course!;
    const local = course.invWorldMatrix.transformPointAffine(ground, new Vector3());
    const projection = course.curve.project(local.x, local.z, {
      s: 0,
      lateral: 0,
      distance: 0,
      position: new Vector3()
    });
    if (!projection) {
      this.appendPoint(ground);
      return;
    }
    let index = 0;
    while (index < course.numPoints && course.curve.getPointS(index) <= projection.s) {
      index++;
    }
    index = Math.min(Math.max(index, 1), course.numPoints - 1);
    // At the water level there, so the profile does not jump
    const position = new Vector3(local.x, course.levelAt(projection.s), local.z);
    this.editPoints('Insert river point', (points) => {
      points.splice(index, 0, new RiverControlPoint(position));
      this._selected = index;
    });
  }
  private deletePoint(index: number) {
    const course = this.course;
    if (!course || index < 0 || index >= course.numPoints) {
      return;
    }
    this.editPoints('Delete river point', (points) => {
      points.splice(index, 1);
      this._selected = Math.min(index, points.length - 1);
    });
  }
  private beginDrag(index: number, evt: PointerEvent) {
    const course = this.course!;
    const world = this.pointWorld(course, index);
    const ground = this.groundAt(world.x, world.z);
    this._drag = {
      courseId: course.persistentId,
      index,
      before: captureRiverState(this.river!),
      aboveGround: ground === null ? 0 : world.y - ground,
      vertical: evt.altKey,
      startMouseY: evt.offsetY,
      startY: world.y,
      moved: false
    };
  }
  private dragTo(evt: PointerEvent) {
    const drag = this._drag!;
    const course = this.course;
    const point = course?.persistentId === drag.courseId ? course.getPoint(drag.index) : null;
    if (!course || !point) {
      this._drag = null;
      return;
    }
    const world = this.pointWorld(course, drag.index);
    if (drag.vertical) {
      const camera = this._ctx.getCamera();
      const rect = this._ctx.getViewportRect();
      if (!camera || !rect) {
        return;
      }
      // Meters per pixel at the distance of the point
      const distance = Vector3.distance(camera.getWorldPosition(), world);
      const perPixel = (2 * distance * camera.getTanHalfFovy()) / rect[3];
      world.y = drag.startY + (drag.startMouseY - evt.offsetY) * perPixel;
    } else {
      const ground = this.groundUnderMouse();
      if (!ground) {
        return;
      }
      world.setXYZ(ground.x, ground.y + drag.aboveGround, ground.z);
    }
    point.position = course.invWorldMatrix.transformPointAffine(world, new Vector3());
    drag.moved = true;
  }
  private endDrag() {
    const drag = this._drag!;
    this._drag = null;
    const river = this.river;
    if (drag.moved && river) {
      this.commit(drag.before, captureRiverState(river), 'Move river point', true);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Picking

  /** Screen position of a world point in canvas pixels, null behind the camera */
  private project(p: Vector3): Nullable<[number, number]> {
    const camera = this._ctx.getCamera();
    const rect = this._ctx.getViewportRect();
    if (!camera || !rect) {
      return null;
    }
    const c = camera.viewProjectionMatrix.transformPoint(p);
    if (c.w <= 0) {
      return null;
    }
    return [rect[0] + ((c.x / c.w) * 0.5 + 0.5) * rect[2], rect[1] + (0.5 - (c.y / c.w) * 0.5) * rect[3]];
  }
  /** The control point drawn under the mouse as [course id, index], those of the active course first */
  private pickPoint(): Nullable<[string, number]> {
    const river = this.river;
    const mouse = this._mouse;
    if (!river || !mouse) {
      return null;
    }
    let best: Nullable<[string, number]> = null;
    let bestD = PICK_RADIUS;
    const courses = river.courses.sort(
      (a, b) => Number(b.persistentId === this._courseId) - Number(a.persistentId === this._courseId)
    );
    for (const course of courses) {
      for (let i = 0; i < course.numPoints; i++) {
        const s = this.project(this.pointWorld(course, i));
        if (s) {
          const d = Math.hypot(s[0] - mouse[0], s[1] - mouse[1]);
          if (d < bestD) {
            best = [course.persistentId, i];
            bestD = d;
          }
        }
      }
    }
    return best;
  }
  /**
   * Where the mouse ray meets the terrain, marched on the CPU heights so a drag follows the mouse
   * without waiting for the GPU pick; on the plane of the river without a terrain
   */
  private groundUnderMouse(): Nullable<Vector3> {
    const camera = this._ctx.getCamera();
    const rect = this._ctx.getViewportRect();
    const mouse = this._mouse;
    const river = this.river;
    if (!camera || !rect || !mouse || !river) {
      return null;
    }
    const ray = camera.constructRay(mouse[0] - rect[0], mouse[1] - rect[1]);
    const o = ray.origin;
    const d = ray.direction;
    const terrain = river.terrain;
    if (!terrain) {
      const y = river.worldMatrix.m13;
      const t = Math.abs(d.y) > 1e-6 ? (y - o.y) / d.y : -1;
      return t > 0 ? new Vector3(o.x + d.x * t, y, o.z + d.z * t) : null;
    }
    const above = (t: number) => {
      const g = terrain.getHeightAt(o.x + d.x * t, o.z + d.z * t);
      return g === null ? null : o.y + d.y * t - g;
    };
    const far = Math.min(camera.getFarPlane(), 5000);
    let t0 = 0;
    let a0 = above(0);
    for (let t = 0.25; t < far; t += Math.max(0.25, t * 0.01)) {
      const a = above(t);
      if (a !== null && a <= 0 && a0 !== null && a0 > 0) {
        let lo = t0;
        let hi = t;
        for (let i = 0; i < 24; i++) {
          const mid = (lo + hi) * 0.5;
          const m = above(mid);
          if (m !== null && m > 0) {
            lo = mid;
          } else {
            hi = mid;
          }
        }
        const x = o.x + d.x * hi;
        const z = o.z + d.z * hi;
        return new Vector3(x, terrain.getHeightAt(x, z) ?? o.y + d.y * hi, z);
      }
      t0 = t;
      a0 = a;
    }
    return null;
  }

  // -------------------------------------------------------------------------------------------
  // Drawing

  /**
   * The courses: banks at the water level, the center line in warning color where the water falls
   * faster than the max slope, and the control points
   */
  private renderOverlay(river: River) {
    const drawList = ImGui.GetBackgroundDrawList();
    const white = ImGui.GetColorU32(new ImGui.ImVec4(1, 1, 1, 0.85));
    const dim = ImGui.GetColorU32(new ImGui.ImVec4(1, 1, 1, 0.4));
    const bank = ImGui.GetColorU32(new ImGui.ImVec4(0.3, 0.8, 1, 0.8));
    const bankDim = ImGui.GetColorU32(new ImGui.ImVec4(0.3, 0.8, 1, 0.35));
    const warn = ImGui.GetColorU32(new ImGui.ImVec4(1, 0.3, 0.25, 1));
    const frame = createRoadFrame();
    const p = new Vector3();
    const line = (a: Nullable<[number, number]>, b: Nullable<[number, number]>, col: number, w: number) => {
      if (a && b) {
        drawList.AddLine(new ImGui.ImVec2(a[0], a[1]), new ImGui.ImVec2(b[0], b[1]), col, w);
      }
    };
    if (this._sketch) {
      const col = ImGui.GetColorU32(new ImGui.ImVec4(1, 0.8, 0.2, 0.9));
      for (let i = 1; i < this._sketch.length; i++) {
        line(this.project(this._sketch[i - 1]), this.project(this._sketch[i]), col, 2);
      }
    }
    for (const course of river.courses) {
      const active = course.persistentId === this._courseId;
      const m = course.worldMatrix;
      if (course.numPoints >= 2 && course.length > 0) {
        const state = course.state;
        const curve = course.curve;
        const count = Math.min(MAX_LINE_SAMPLES, Math.max(2, Math.ceil(course.length / 2)));
        let prev: Nullable<
          [Nullable<[number, number]>, Nullable<[number, number]>, Nullable<[number, number]>]
        > = null;
        for (let k = 0; k <= count; k++) {
          const s = (course.length * k) / count;
          curve.sample(s, frame);
          const half = state.sample(state.width, s) * 0.5;
          const y = state.sample(state.level, s);
          const c = frame.position;
          const r = frame.right;
          const at = (l: number) =>
            this.project(m.transformPointAffine(p.setXYZ(c.x + r.x * l, y, c.z + r.z * l), p));
          const left = at(-half);
          const right = at(half);
          const center = at(0);
          const steep = -state.profile.slopeAt(s) > river.maxSlope * 1.001;
          if (prev) {
            line(prev[0], left, active ? bank : bankDim, active ? 1.5 : 1);
            line(prev[2], right, active ? bank : bankDim, active ? 1.5 : 1);
            line(prev[1], center, steep ? warn : active ? white : dim, steep ? 2.5 : 1);
          }
          prev = [left, center, right];
        }
      }
      for (let i = 0; i < course.numPoints; i++) {
        const s = this.project(this.pointWorld(course, i));
        if (!s) {
          continue;
        }
        const at = new ImGui.ImVec2(s[0], s[1]);
        const selected = active && i === this._selected;
        const fill = selected
          ? ImGui.GetColorU32(new ImGui.ImVec4(1, 0.55, 0.1, 1))
          : active
            ? ImGui.GetColorU32(new ImGui.ImVec4(0.2, 0.75, 1, 1))
            : ImGui.GetColorU32(new ImGui.ImVec4(0.5, 0.6, 0.7, 0.8));
        drawList.AddCircleFilled(at, selected ? 7 : active ? 5 : 4, fill, 16);
        const hover = this._hover && this._hover[0] === course.persistentId && this._hover[1] === i;
        if (hover || selected) {
          drawList.AddCircle(at, selected ? 9 : 8, white, 16, 1.5);
        }
      }
    }
  }
  private renderPanel(river: River) {
    if (ImGui.Begin('River', null, ImGui.WindowFlags.AlwaysAutoResize | ImGui.WindowFlags.NoResize)) {
      ImGui.Dummy(new ImGui.ImVec2(320, 0));
      this.renderCourses(river);
      const modes: [Mode, string][] = [
        ['edit', 'Edit'],
        ['add', 'Add points'],
        ['trace', 'Trace'],
        ['sketch', 'Sketch']
      ];
      modes.forEach(([mode, label], i) => {
        if (i > 0) {
          ImGui.SameLine();
        }
        if (ImGui.RadioButton(label, this._mode === mode)) {
          this._mode = mode;
          this._sketch = null;
        }
      });
      if (this._mode === 'trace') {
        ImGui.TextDisabled('Click the ground: a new course down the drainage from there,');
        ImGui.TextDisabled('flowing into the first course it reaches');
      } else if (this._mode === 'sketch') {
        ImGui.TextDisabled('Drag over the ground from the source: a new course the way');
        ImGui.TextDisabled('water would take near the stroke');
      } else {
        ImGui.TextDisabled('Drag a point to move it, Alt+drag to raise it');
        ImGui.TextDisabled('Add points: click the ground to append downstream');
        ImGui.TextDisabled('Ctrl+click: insert where the course passes nearest');
        ImGui.TextDisabled('Delete: remove the selected point');
      }
      ImGui.Separator();
      this.renderPointEditor();
      ImGui.Separator();
      this.renderFitting(river);
    }
    ImGui.End();
  }
  /** The active course, its flow and outlet */
  private renderCourses(river: River) {
    const courses = river.courses;
    const course = this.course;
    if (ImGui.BeginCombo('Course', course?.name || '(none)')) {
      for (const c of courses) {
        if (ImGui.Selectable(`${c.name || '(noname)'}##${c.persistentId}`, c === course)) {
          this._courseId = c.persistentId;
          this._selected = -1;
        }
      }
      ImGui.EndCombo();
    }
    if (ImGui.Button(course ? 'Add tributary' : 'Add course')) {
      this.addCourse();
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(
        'A new course flowing into this one: click the ground to lay it from its source, ending on this course'
      );
    }
    if (course) {
      ImGui.SameLine();
      if (ImGui.Button('Remove course')) {
        this.removeCourse();
        return;
      }
      const state = course.numPoints >= 2 ? course.state : null;
      ImGui.Text(`Length ${course.length.toFixed(1)} m, ${course.numPoints} points`);
      if (state) {
        const n = state.count;
        let maxFr = 0;
        for (let k = 0; k < n; k++) {
          maxFr = Math.max(maxFr, state.froudeAt(k * state.step));
        }
        ImGui.Text(
          `Fall ${(state.level[0] - state.level[n - 1]).toFixed(2)} m, flow ${state.flow[n - 1].toFixed(2)} m3/s at the end`
        );
        ImGui.Text(
          `Width ${state.width[0].toFixed(2)}..${state.width[n - 1].toFixed(2)} m, max Froude ${maxFr.toFixed(2)}`
        );
      }
      const flow = [course.sourceFlow] as [number];
      if (ImGui.DragFloat('Source flow', flow, 0.01, 0.001, 10000, '%.3f m3/s')) {
        course.sourceFlow = Math.max(0.001, flow[0]);
      }
      this.track('Edit river source flow');
      const outlet = course.outlet;
      if (ImGui.BeginCombo('Flows into', outlet?.name || '(none)')) {
        const pick = (id: string) => {
          const before = captureRiverState(river);
          const after = captureRiverState(river);
          const cs = after.courses.find((c) => c.id === course.persistentId);
          if (cs && cs.outletId !== id) {
            cs.outletId = id;
            this.commit(before, after, 'Set river outlet', false);
          }
        };
        if (ImGui.Selectable('(none)', !outlet)) {
          pick('');
        }
        for (const c of courses) {
          if (c !== course && ImGui.Selectable(`${c.name || '(noname)'}##${c.persistentId}`, c === outlet)) {
            pick(c.persistentId);
          }
        }
        ImGui.EndCombo();
      }
      const junction = course.junction;
      if (outlet && !junction) {
        ImGui.TextColored(new ImGui.ImVec4(1, 0.5, 0.4, 1), 'Flows into a loop of courses: joins none');
      } else if (junction && junction.distance > junction.outlet.widthAt(junction.s) * 0.5) {
        ImGui.TextColored(
          new ImGui.ImVec4(1, 0.5, 0.4, 1),
          `Ends ${junction.distance.toFixed(1)} m off its outlet: move the last point onto it`
        );
      }
    }
    ImGui.Separator();
  }
  /** Records a widget edit as a command once the widget lets go */
  private track(desc: string) {
    const river = this.river;
    if (!river) {
      return;
    }
    if (ImGui.IsItemActivated()) {
      this._panelEdit = captureRiverState(river);
    }
    if (ImGui.IsItemDeactivatedAfterEdit() && this._panelEdit) {
      this.commit(this._panelEdit, captureRiverState(river), desc, true);
      this._panelEdit = null;
    }
  }
  /** Level, width, depth and speed of the selected point; each widget edit is one command */
  private renderPointEditor() {
    const course = this.course;
    const index = this._selected;
    const point = course && index >= 0 ? course.getPoint(index) : null;
    if (!course || !point) {
      ImGui.TextDisabled('Click a point to edit it');
      return;
    }
    const world = this.pointWorld(course, index);
    ImGui.Text(`Point ${index}: (${world.x.toFixed(1)}, ${world.y.toFixed(2)}, ${world.z.toFixed(1)})`);
    if (course.numPoints >= 2) {
      const s = course.curve.getPointS(index);
      const state = course.state;
      ImGui.TextDisabled(
        `Flow ${state.sample(state.flow, s).toFixed(2)} m3/s, width ${state.sample(state.width, s).toFixed(2)} m, depth ${state.sample(state.depth, s).toFixed(2)} m`
      );
      ImGui.TextDisabled(
        `Speed ${state.sample(state.speed, s).toFixed(2)} m/s, Froude ${state.froudeAt(s).toFixed(2)}, slope ${(state.sample(state.slope, s) * 100).toFixed(1)}%`
      );
    }
    const ground = this.groundAt(world.x, world.z);
    if (ground !== null) {
      const height = [world.y - ground] as [number];
      if (ImGui.DragFloat('Water above ground', height, 0.01, -50, 50, '%.2f m')) {
        world.y = ground + height[0];
        point.position = course.invWorldMatrix.transformPointAffine(world, new Vector3());
      }
      this.track('Edit river point level');
    }
    const width = [point.width] as [number];
    if (ImGui.DragFloat('Width', width, 0.05, 0, 500, point.width > 0 ? '%.2f m' : 'of the flow')) {
      point.width = Math.max(0, width[0]);
    }
    this.track('Edit river point width');
    const depth = [point.depth] as [number];
    if (ImGui.DragFloat('Depth', depth, 0.01, 0, 50, point.depth > 0 ? '%.2f m' : 'of the flow')) {
      point.depth = Math.max(0, depth[0]);
    }
    this.track('Edit river point depth');
    const speed = [point.speed] as [number];
    if (ImGui.DragFloat('Speed', speed, 0.01, 0, 20, point.speed > 0 ? '%.2f m/s' : 'of the flow')) {
      point.speed = Math.max(0, speed[0]);
    }
    this.track('Edit river point speed');
    if (ImGui.Button('Delete point')) {
      this.deletePoint(index);
    }
  }
  /** Profile and terrain fitting, run as commands */
  private renderFitting(river: River) {
    if (!river.terrain) {
      ImGui.TextDisabled('Put the river under a terrain to fit it');
      return;
    }
    const run = (command: Command<void>) => this._ctx.executeCommand(command);
    const go = (label: string, tip: string, action: () => Promise<{ err: Nullable<string> } & object>) => {
      if (ImGui.Button(label) && !this._busy) {
        this._busy = true;
        this._message = `${label}...`;
        action()
          .then((r) => {
            this._message = r.err ? `${label} failed: ${r.err}` : `${label}: done`;
            const result = (r as { result?: Record<string, unknown> }).result;
            if (!r.err && result && typeof result.texels_changed === 'number') {
              this._message = `${label}: ${result.texels_changed} texels, cut ${result.max_cut} m, fill ${result.max_fill} m`;
            }
          })
          .catch((err) => {
            this._message = `${label} failed: ${err instanceof Error ? err.message : err}`;
          })
          .finally(() => {
            this._busy = false;
          });
      }
      if (ImGui.IsItemHovered()) {
        ImGui.SetTooltip(tip);
      }
    };
    go(
      'Fit profile',
      `Set the water levels to the lowest ground across each course less 0.3 m, never rising downstream and falling at most ${(river.maxSlope * 100).toFixed(0)}%`,
      () => fitRiverProfileOf(river, {}, run)
    );
    ImGui.SameLine();
    go(
      'Fit terrain',
      'Carve the channels into the terrain: a bed as deep as the flow, banks up to the ground and levees where it is low, grass and foliage cleared. Starts again from the original ground each time',
      () => fitTerrainToRiver(river, { action: 'apply' }, run)
    );
    const base = summarizeTerrainBase(river.terrainBase);
    if (base?.tiles) {
      ImGui.TextDisabled(`Original ground kept: ${base.tiles} tiles`);
      go(
        'Restore terrain',
        'Put the original ground back and forget it (removed foliage stays removed)',
        () => fitTerrainToRiver(river, { action: 'restore' }, run)
      );
      ImGui.SameLine();
      go(
        'Commit terrain',
        'Forget the original ground: the terrain as it is becomes the ground the next fit starts from',
        () => fitTerrainToRiver(river, { action: 'commit' }, run)
      );
    }
    if (this._message) {
      ImGui.TextWrapped(this._message);
    }
  }
  protected onDispose() {
    super.onDispose();
    window.removeEventListener('keydown', this._onKeyDown);
    if (this._drag) {
      this.endDrag();
    }
    this._target.dispose();
  }
}
