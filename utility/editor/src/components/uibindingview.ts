import { ImGui } from '@zephyr3d/imgui';
import type { UIBinding, UIElement } from '@zephyr3d/scene';
import { UIPanel, getUIBindableProperties } from '@zephyr3d/scene';
import { canPlayerChange } from '../core/services/uielements';
import { FontGlyph } from '../core/fontglyph';
import { renderEditableCombo } from './editablecombo';
import { customTextInput } from './textinput';

/** What a new binding is for, the first of these the element has and that is not bound yet */
const USUAL_PROPERTIES = ['text', 'value', 'items', 'data', 'visible'];

const HINT =
  'Properties that follow the data a script gives to the interface, such as document.data = player. Then no script has to set them.';
const SOURCE_HINT =
  'A name in the data between braces: {hp}, {player.name}, or {!alive} for the opposite. With text around it: Gold: {gold}';
const TWO_WAY_HINT = 'Write what the player changes to the data as well';

/** Edits which properties of an element follow the data */
export class UIBindingView {
  private readonly _onChange: (desc: string, typing?: boolean) => void;
  /**
   * @param onChange - Something was changed that is to become an undo step
   */
  constructor(onChange: (desc: string, typing?: boolean) => void) {
    this._onChange = onChange;
  }
  render(element: UIElement) {
    const size = ImGui.GetFrameHeight();
    ImGui.AlignTextToFramePadding();
    ImGui.TextDisabled('Bindings');
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(HINT);
    }
    ImGui.SameLine(ImGui.GetContentRegionAvail().x - size + ImGui.GetCursorPosX());
    if (this.button('plus', 'Bind a property to the data')) {
      element.bindings = [...element.bindings, { property: getFreeProperty(element), source: '' }];
      this._onChange('Add Binding');
    }
    element.bindings.forEach((binding, i) => {
      ImGui.PushID(i);
      this.renderBinding(element, binding);
      ImGui.PopID();
    });
    ImGui.Separator();
  }
  private renderBinding(element: UIElement, binding: UIBinding) {
    const size = ImGui.GetFrameHeight();
    const spacing = ImGui.GetStyle().ItemSpacing.x;
    const hasTwoWay = binding.twoWay || canPlayerChange(element, binding.property);
    const available = ImGui.GetContentRegionAvail().x - (size + spacing) * (hasTwoWay ? 2 : 1);
    const width = Math.floor(available * 0.38);
    const property: [string] = [binding.property];
    if (
      renderEditableCombo('##property', property, getUIBindableProperties(element), width, false, 'Property')
    ) {
      binding.property = property[0];
      this._onChange('Change Binding', true);
    }
    ImGui.SameLine();
    const source: [string] = [binding.source];
    if (customTextInput('##source', source, '{name}', 0, available - width - spacing)) {
      binding.source = source[0];
      this._onChange('Change Binding', true);
    }
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(SOURCE_HINT);
    }
    if (hasTwoWay) {
      ImGui.SameLine();
      const twoWay: [boolean] = [binding.twoWay];
      if (ImGui.Checkbox('##twoWay', twoWay)) {
        binding.twoWay = twoWay[0];
        this._onChange('Change Binding');
      }
      if (ImGui.IsItemHovered()) {
        ImGui.SetTooltip(TWO_WAY_HINT);
      }
    }
    ImGui.SameLine();
    if (this.button('cancel', 'Remove the binding')) {
      element.bindings = element.bindings.filter((other) => other !== binding);
      this._onChange('Remove Binding');
    }
    // One that was just added is not wrong yet
    const error = binding.source && binding.error;
    if (error) {
      ImGui.PushStyleColor(ImGui.Col.Text, new ImGui.ImVec4(1, 0.5, 0.4, 1));
      ImGui.TextWrapped(error);
      ImGui.PopStyleColor();
    }
  }
  private button(glyph: string, tooltip: string) {
    const size = ImGui.GetFrameHeight();
    const clicked = ImGui.Button(`${FontGlyph.glyphs[glyph]}##${glyph}`, new ImGui.ImVec2(size, 0));
    if (ImGui.IsItemHovered()) {
      ImGui.SetTooltip(tooltip);
    }
    return clicked;
  }
}

function getFreeProperty(element: UIElement) {
  // Bars and buttons are containers too, but only few of these show a list
  const hasList = element instanceof UIPanel && !!element.itemSource;
  const names = getUIBindableProperties(element).filter((name) => name !== 'items' || hasList);
  return (
    USUAL_PROPERTIES.find(
      (name) => names.includes(name) && !element.bindings.some(({ property }) => property === name)
    ) ?? ''
  );
}
