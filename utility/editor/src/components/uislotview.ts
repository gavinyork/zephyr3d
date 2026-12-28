import { ImGui } from '@zephyr3d/imgui';
import type { UIElement } from '@zephyr3d/scene';
import { UICanvasSlot, getEngine, getUISlotProperties } from '@zephyr3d/scene';
import type { UIEditSession } from '../core/services/uieditsession';
import { getElementClass, getElementClassLabel, UI_ANCHORS } from '../core/services/uielements';
import { isPointAnchor, setAlignment, setAnchors } from '../core/services/uicanvas';
import { PropertyEditor } from './grid';

/** Anchors in the order of the popup: rows from top to bottom, then stretched, columns likewise */
const ANCHOR_ROWS = [
  ['top_left', 'top', 'top_right', 'stretch_top'],
  ['left', 'center', 'right', 'stretch_middle'],
  ['bottom_left', 'bottom', 'bottom_right', 'stretch_bottom'],
  ['stretch_left', 'stretch_center', 'stretch_right', 'fill']
];

const rgb = (r: number, g: number, b: number, a = 1) => ImGui.GetColorU32(new ImGui.ImVec4(r, g, b, a));

/** Edits how the container of an element places it */
export class UISlotView {
  private readonly _session: UIEditSession;
  private readonly _onChange: (desc: string) => void;
  private readonly _editor: PropertyEditor;
  private _element: UIElement | null = null;
  /**
   * @param onChange - Something was changed that is to become an undo step
   */
  constructor(session: UIEditSession, onChange: (desc: string) => void) {
    this._session = session;
    this._onChange = onChange;
    this._editor = new PropertyEditor(0.4);
    this._editor.showLeadingColumn = false;
    this._editor.setExtraPropertiesProvider('script-slot', (slot) =>
      getEngine().resourceManager.getClassByObject(slot)
        ? []
        : getUISlotProperties(slot, getEngine().resourceManager)
    );
    this._editor.on('object_property_changed', () => this._onChange('Change placement'));
  }
  dispose() {
    this._editor.clear();
  }
  render(element: UIElement) {
    const { parent, slot } = element;
    if (!parent) {
      return;
    }
    if (!(slot instanceof UICanvasSlot)) {
      if (this._element !== element || this._editor.object !== slot) {
        this._element = element;
        this._editor.object = slot;
      }
      if (getUISlotProperties(slot, getEngine().resourceManager).length === 0) {
        return;
      }
    }
    ImGui.TextDisabled(`In ${getElementClassLabel(parent)}`);
    if (slot instanceof UICanvasSlot) {
      this.renderCanvasSlot(element, slot);
    } else {
      // A scroll area of its own, for the table takes care of that by itself
      const height = Math.max(this._editor.contentHeight, ImGui.GetFrameHeight()) + 4;
      if (ImGui.BeginChild(`##Slot${getElementClass(parent).name}`, new ImGui.ImVec2(0, height), false)) {
        this._editor.render();
      }
      ImGui.EndChild();
    }
    ImGui.Separator();
  }

  private renderCanvasSlot(element: UIElement, slot: UICanvasSlot) {
    this._session.document.updateLayout();
    const lineHeight = ImGui.GetFrameHeightWithSpacing();
    const start = ImGui.GetCursorPos();
    const size = lineHeight * 2 - ImGui.GetStyle().ItemSpacing.y;
    const [minX, minY, maxX, maxY] = [slot.anchorMin.x, slot.anchorMin.y, slot.anchorMax.x, slot.anchorMax.y];
    if (this.anchorButton('##anchor', size, [minX, minY, maxX, maxY], false)) {
      ImGui.OpenPopup('##UIAnchors');
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('The point or the sides of the canvas that the element follows');
    }
    this.renderAnchorPopup(element, slot);

    const pointX = isPointAnchor(slot, 'x');
    const pointY = isPointAnchor(slot, 'y');
    const left = start.x + size + ImGui.GetStyle().ItemSpacing.x;
    const width = (start.x + ImGui.GetContentRegionAvail().x - left) / 2;
    const offsets = Array.from(slot.offsets);
    const labels = [
      pointX ? 'X' : 'Left',
      pointY ? 'Y' : 'Top',
      pointX ? 'W' : 'Right',
      pointY ? 'H' : 'Bottom'
    ];
    const tooltips = [
      pointX ? 'Distance from the anchor to the right' : 'Distance from the left anchor to the left side',
      pointY ? 'Distance from the anchor downwards' : 'Distance from the top anchor to the top side',
      pointX ? 'Width' : 'Distance from the right side to the right anchor',
      pointY ? 'Height' : 'Distance from the bottom side to the bottom anchor'
    ];
    for (let i = 0; i < 4; i++) {
      const isAuto = slot.autoSize && ((i === 2 && pointX) || (i === 3 && pointY));
      const x = left + (i % 2) * width;
      ImGui.SetCursorPos(new ImGui.ImVec2(x, start.y + (i >> 1) * lineHeight));
      const value: [number] = [
        isAuto ? (i === 2 ? element.actualWidth : element.actualHeight) : Math.round(offsets[i] * 10) / 10
      ];
      if (this.drag(labels[i], value, width, tooltips[i], isAuto)) {
        offsets[i] = (i === 2 && pointX) || (i === 3 && pointY) ? Math.max(0, value[0]) : value[0];
        slot.offsets = offsets;
        this._onChange(i < 2 ? 'Move' : 'Resize');
      }
    }

    ImGui.SetCursorPos(new ImGui.ImVec2(start.x, start.y + lineHeight * 2));
    const available = ImGui.GetContentRegionAvail().x;
    const third = available / 3;
    const alignment: [number, number] = [slot.alignment.x, slot.alignment.y];
    ImGui.AlignTextToFramePadding();
    ImGui.Text('Align');
    ImGui.SameLine();
    ImGui.SetNextItemWidth(Math.max(40, third * 1.6 - ImGui.CalcTextSize('Align').x));
    if (ImGui.DragFloat2('##alignment', alignment, 0.01, 0, 1, '%.2f')) {
      setAlignment(slot, { width: element.actualWidth, height: element.actualHeight }, alignment);
      this._onChange('Change alignment');
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('Point of the element that is put at X, Y: 0.5, 0.5 is its center');
    }
    ImGui.SameLine();
    const order: [number] = [slot.zOrder];
    if (
      this.drag(
        'Order',
        order,
        third * 1.2,
        'Elements with a higher value cover those with a lower one',
        false
      )
    ) {
      slot.zOrder = Math.round(order[0]);
      this._onChange('Change order');
    }
    const autoSize: [boolean] = [slot.autoSize];
    if (ImGui.Checkbox('Fit content', autoSize)) {
      const { actualWidth, actualHeight } = element;
      slot.autoSize = autoSize[0];
      if (!autoSize[0]) {
        // Keeps the size it had
        const current = Array.from(slot.offsets);
        slot.offsets = [
          current[0],
          current[1],
          pointX ? Math.round(actualWidth) : current[2],
          pointY ? Math.round(actualHeight) : current[3]
        ];
      }
      this._onChange('Change size');
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip('As large as the content, instead of the width and height given');
    }
  }
  private drag(label: string, value: [number], width: number, tooltip: string, disabled: boolean) {
    const labelWidth = Math.max(ImGui.CalcTextSize(label).x, ImGui.CalcTextSize('H').x) + 4;
    ImGui.AlignTextToFramePadding();
    if (disabled) {
      ImGui.TextDisabled(label);
    } else {
      ImGui.Text(label);
    }
    const hovered = ImGui.IsItemHovered();
    ImGui.SameLine(0, Math.max(2, labelWidth - ImGui.CalcTextSize(label).x));
    ImGui.SetNextItemWidth(Math.max(24, width - labelWidth - ImGui.GetStyle().ItemSpacing.x));
    const changed = ImGui.DragFloat(`##${label}`, value, disabled ? 0 : 1, 0, 0, '%.1f') && !disabled;
    if (hovered || ImGui.IsItemHovered()) {
      ImGui.SetTooltip(tooltip);
    }
    return changed;
  }

  private renderAnchorPopup(element: UIElement, slot: UICanvasSlot) {
    if (!ImGui.BeginPopup('##UIAnchors')) {
      return;
    }
    ImGui.TextDisabled('Hold Ctrl to move the element there too');
    const size = 38;
    for (const row of ANCHOR_ROWS) {
      row.forEach((name, i) => {
        if (i > 0) {
          ImGui.SameLine();
        }
        const anchors = UI_ANCHORS[name];
        const selected =
          slot.anchorMin.x === anchors[0] &&
          slot.anchorMin.y === anchors[1] &&
          slot.anchorMax.x === anchors[2] &&
          slot.anchorMax.y === anchors[3];
        if (this.anchorButton(`##${name}`, size, anchors, selected)) {
          this.applyAnchors(element, slot, anchors, ImGui.GetIO().KeyCtrl);
        }
        if (ImGui.IsItemHovered()) {
          const text = name.replace(/_/g, ' ');
          ImGui.SetTooltip(text[0].toUpperCase() + text.slice(1));
        }
      });
    }
    ImGui.EndPopup();
  }
  private applyAnchors(
    element: UIElement,
    slot: UICanvasSlot,
    [minX, minY, maxX, maxY]: readonly [number, number, number, number],
    move: boolean
  ) {
    const canvas = element.parent!;
    const size = { width: element.actualWidth, height: element.actualHeight };
    setAnchors(
      slot,
      { width: canvas.actualWidth, height: canvas.actualHeight },
      element.rect,
      [minX, minY],
      [maxX, maxY]
    );
    // Attached with the same point of the element, for X and Y to be distances from that side
    setAlignment(slot, size, [
      minX === maxX ? minX : slot.alignment.x,
      minY === maxY ? minY : slot.alignment.y
    ]);
    if (move) {
      slot.offsets = [
        0,
        0,
        isPointAnchor(slot, 'x') ? Math.round(size.width) : 0,
        isPointAnchor(slot, 'y') ? Math.round(size.height) : 0
      ];
    }
    this._onChange('Change anchors');
  }
  /** A button with a small canvas, an element in it and what it is attached to */
  private anchorButton(
    id: string,
    size: number,
    [minX, minY, maxX, maxY]: readonly [number, number, number, number],
    selected: boolean
  ) {
    const position = ImGui.GetCursorScreenPos();
    const clicked = ImGui.InvisibleButton(id, new ImGui.ImVec2(size, size));
    const hovered = ImGui.IsItemHovered();
    const drawList = ImGui.GetWindowDrawList();
    const padding = Math.round(size * 0.16);
    const inner = size - padding * 2;
    const at = (x: number, y: number) =>
      new ImGui.ImVec2(position.x + padding + x * inner, position.y + padding + y * inner);
    drawList.AddRectFilled(
      new ImGui.ImVec2(position.x, position.y),
      new ImGui.ImVec2(position.x + size, position.y + size),
      ImGui.GetColorU32(
        selected ? ImGui.Col.ButtonActive : hovered ? ImGui.Col.ButtonHovered : ImGui.Col.Button
      ),
      3
    );
    drawList.AddRect(at(0, 0), at(1, 1), rgb(0.75, 0.75, 0.78, 0.7));
    // The element: at the anchor, or as far as it stretches
    const length = 0.45;
    const place = (min: number, max: number) =>
      min === max ? [min - min * length, min - min * length + length] : [min + 0.08, max - 0.08];
    const [x0, x1] = place(minX, maxX);
    const [y0, y1] = place(minY, maxY);
    drawList.AddRectFilled(at(x0, y0), at(x1, y1), rgb(0.35, 0.65, 1, 0.55));
    const accent = rgb(1, 0.75, 0.2);
    if (minX !== maxX || minY !== maxY) {
      drawList.AddRect(at(minX, minY), at(maxX, maxY), accent, 0, 0, 1.5);
    }
    for (const x of [minX, maxX]) {
      for (const y of [minY, maxY]) {
        drawList.AddCircleFilled(at(x, y), Math.max(2, size * 0.06), accent);
      }
    }
    return clicked;
  }
}
