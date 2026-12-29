import { ImGui } from '@zephyr3d/imgui';
import type { AtlasPreview } from '../core/services/atlaspreview';
import { AtlasPreviews } from '../core/services/atlaspreview';
import { FontGlyph } from '../core/fontglyph';
import { drawCheckerboard, drawRegion } from './atlasdraw';
import { requestCustomTextInputFocus, customTextInput } from './textinput';

/** A region dragged from the atlas editor: { path, name } */
export const ATLAS_REGION_PAYLOAD = 'ATLAS_REGION';

const TILE_SIZE = 64;
const COLUMNS = 5;
const filter: [string] = [''];

/**
 * Shows the regions of an atlas as pictures, in a popup for example. They can be filtered by name.
 *
 * @returns The name of the one that is clicked, or null
 */
export function renderRegionGrid(atlasPath: string, selected: string): string | null {
  const preview = AtlasPreviews.get(atlasPath);
  if (!preview) {
    ImGui.TextDisabled(AtlasPreviews.getError(atlasPath) || 'Loading...');
    return null;
  }
  const { regions } = preview.atlas;
  if (regions.length === 0) {
    ImGui.TextDisabled('The atlas has no regions. Double click it to make some.');
    return null;
  }
  const spacing = ImGui.GetStyle().ItemSpacing.x;
  const width = COLUMNS * (TILE_SIZE + spacing) + ImGui.GetStyle().ScrollbarSize;
  if (ImGui.IsWindowAppearing()) {
    filter[0] = '';
    requestCustomTextInputFocus('##RegionFilter');
  }
  customTextInput('##RegionFilter', filter, 'Filter', 0, width);
  const words = filter[0].toLowerCase().split(/\s+/);
  const shown = regions.filter(({ name }) => words.every((word) => name.toLowerCase().includes(word)));
  const rowHeight = TILE_SIZE + ImGui.GetTextLineHeightWithSpacing();
  const rows = Math.ceil(shown.length / COLUMNS);
  const height = Math.min(Math.max(1, rows), 5) * rowHeight + 4;
  let picked: string | null = null;
  if (ImGui.BeginChild('##Regions', new ImGui.ImVec2(width, height), false)) {
    // Only the rows that are seen
    const first = Math.floor(ImGui.GetScrollY() / rowHeight);
    const last = Math.min(rows, first + Math.ceil(height / rowHeight) + 1);
    const start = ImGui.GetCursorPos();
    for (let i = first * COLUMNS; i < Math.min(last * COLUMNS, shown.length); i++) {
      const { name } = shown[i];
      const x = start.x + (i % COLUMNS) * (TILE_SIZE + spacing);
      const y = start.y + Math.floor(i / COLUMNS) * rowHeight;
      ImGui.SetCursorPos(new ImGui.ImVec2(x, y));
      if (renderTile(preview, name, name === selected)) {
        picked = name;
      }
      ImGui.SetCursorPos(new ImGui.ImVec2(x, y + TILE_SIZE));
      ImGui.Text(shorten(name, TILE_SIZE));
    }
    ImGui.SetCursorPos(new ImGui.ImVec2(start.x, start.y + rows * rowHeight));
    ImGui.Dummy(new ImGui.ImVec2(1, 1));
  }
  ImGui.EndChild();
  return picked;
}

function renderTile({ atlas, texture }: AtlasPreview, name: string, selected: boolean) {
  const region = atlas.getRegion(name)!;
  const clicked = ImGui.InvisibleButton(`##${name}`, new ImGui.ImVec2(TILE_SIZE, TILE_SIZE));
  const hovered = ImGui.IsItemHovered();
  const min = ImGui.GetItemRectMin();
  const max = ImGui.GetItemRectMax();
  const drawList = ImGui.GetWindowDrawList();
  drawCheckerboard(drawList, { x: min.x, y: min.y, width: TILE_SIZE, height: TILE_SIZE });
  drawRegion(
    drawList,
    texture,
    region,
    { x: min.x + 2, y: min.y + 2, width: TILE_SIZE - 4, height: TILE_SIZE - 4 },
    2
  );
  if (selected || hovered) {
    drawList.AddRect(min, max, ImGui.GetColorU32(new ImGui.ImVec4(0.2, 0.6, 1, selected ? 1 : 0.6)), 0, 0, 2);
  }
  if (hovered) {
    ImGui.SetTooltip(
      `${name}\n${region.width} x ${region.height}${region.hasBorder ? ', with borders' : ''}`
    );
  }
  return clicked;
}

/** The end of a name is what differs between names in the same directory */
function shorten(text: string, width: number) {
  if (ImGui.CalcTextSize(text).x <= width) {
    return text;
  }
  let start = 1;
  while (start < text.length && ImGui.CalcTextSize(`..${text.slice(start)}`).x > width) {
    start++;
  }
  return `..${text.slice(start)}`;
}

/**
 * A field that shows the name of a region with its picture, and lets another one be chosen
 *
 * @returns The name that was chosen, or null
 */
export function renderRegionField(atlasPath: string, value: string, readonly: boolean): string | null {
  const preview = AtlasPreviews.get(atlasPath);
  const region = value ? preview?.atlas.getRegion(value) : null;
  const size = ImGui.GetFrameHeight();
  const width = ImGui.GetContentRegionAvail().x - (value && !readonly ? size : 0);
  const isMissing = !!value && !!preview && !region;
  ImGui.PushStyleVar(ImGui.StyleVar.ButtonTextAlign, new ImGui.ImVec2(0, 0.5));
  ImGui.PushStyleColor(ImGui.Col.Button, ImGui.GetStyle().Colors[ImGui.Col.FrameBg]);
  if (isMissing) {
    ImGui.PushStyleColor(ImGui.Col.Text, new ImGui.ImVec4(1, 0.5, 0.4, 1));
  }
  const indent = region ? ' '.repeat(Math.ceil((size + 2) / ImGui.CalcTextSize(' ').x)) : '';
  const label = value ? `${indent}${value}${isMissing ? ' (missing)' : ''}` : 'Whole image';
  const clicked = ImGui.Button(`${label}##region`, new ImGui.ImVec2(width, 0));
  if (isMissing) {
    ImGui.PopStyleColor();
  }
  ImGui.PopStyleColor();
  ImGui.PopStyleVar();
  if (region && preview) {
    const min = ImGui.GetItemRectMin();
    drawRegion(ImGui.GetWindowDrawList(), preview.texture, region, {
      x: min.x + 3,
      y: min.y + 2,
      width: size - 4,
      height: size - 4
    });
  }
  if (ImGui.IsItemHovered()) {
    ImGui.SetTooltip(
      isMissing ? `${atlasPath} has no region of this name` : `Choose a region of ${atlasPath}`
    );
  }
  if (clicked && !readonly) {
    ImGui.OpenPopup('##RegionPicker');
  }
  let result: string | null = null;
  if (value && !readonly) {
    ImGui.SameLine(0, 0);
    if (ImGui.Button(`${FontGlyph.glyphs['cancel']}##clearRegion`, new ImGui.ImVec2(size, 0))) {
      result = '';
    }
  }
  if (ImGui.BeginPopup('##RegionPicker')) {
    const picked = renderRegionGrid(atlasPath, value);
    if (picked !== null) {
      result = picked;
      ImGui.CloseCurrentPopup();
    }
    ImGui.EndPopup();
  }
  return result;
}
