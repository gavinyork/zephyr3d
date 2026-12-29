import type { Texture2D } from '@zephyr3d/device';
import { ImGui } from '@zephyr3d/imgui';
import type { ImageAtlasRegion } from '@zephyr3d/scene';

type Rect = { x: number; y: number; width: number; height: number };

const CHECK_SIZE = 8;

/** The pattern that stands for transparency */
export function drawCheckerboard(drawList: ImGui.DrawList, { x, y, width, height }: Rect, size = CHECK_SIZE) {
  const [dark, light] = [0.16, 0.22].map((value) =>
    ImGui.GetColorU32(new ImGui.ImVec4(value, value, value, 1))
  );
  drawList.AddRectFilled(new ImGui.ImVec2(x, y), new ImGui.ImVec2(x + width, y + height), dark);
  for (let row = 0; row * size < height; row++) {
    for (let column = row % 2; column * size < width; column += 2) {
      const left = x + column * size;
      const top = y + row * size;
      drawList.AddRectFilled(
        new ImGui.ImVec2(left, top),
        new ImGui.ImVec2(Math.min(left + size, x + width), Math.min(top + size, y + height)),
        light
      );
    }
  }
}

/** Draws a region of an atlas as large as it fits, but not larger than `maxScale` times its size */
export function drawRegion(
  drawList: ImGui.DrawList,
  texture: Texture2D,
  region: ImageAtlasRegion,
  { x, y, width, height }: Rect,
  maxScale = Infinity
) {
  const scale = Math.min(width / region.width, height / region.height, maxScale);
  const w = region.width * scale;
  const h = region.height * scale;
  drawPart(
    drawList,
    texture,
    region,
    { x: x + (width - w) / 2, y: y + (height - h) / 2, width: w, height: h },
    region.uv
  );
}

/** Draws a region the way the slice mode does: its borders keep their size */
export function drawNineSlice(
  drawList: ImGui.DrawList,
  texture: Texture2D,
  region: ImageAtlasRegion,
  { x, y, width, height }: Rect
) {
  const [left, top, right, bottom] = region.border;
  const [u0, v0, u1, v1] = region.uv;
  const shrink = Math.min(1, width / Math.max(1, left + right), height / Math.max(1, top + bottom));
  const split = (from: number, size: number, before: number, after: number) => [
    from,
    from + before * shrink,
    from + size - after * shrink,
    from + size
  ];
  const splitUV = (from: number, to: number, size: number, before: number, after: number) => [
    from,
    from + ((to - from) * before) / size,
    to - ((to - from) * after) / size,
    to
  ];
  const xs = split(x, width, left, right);
  const ys = split(y, height, top, bottom);
  const us = splitUV(u0, u1, region.width, left, right);
  const vs = splitUV(v0, v1, region.height, top, bottom);
  for (let row = 0; row < 3; row++) {
    for (let column = 0; column < 3; column++) {
      const part = {
        x: xs[column],
        y: ys[row],
        width: xs[column + 1] - xs[column],
        height: ys[row + 1] - ys[row]
      };
      if (part.width > 0 && part.height > 0) {
        drawPart(drawList, texture, region, part, [us[column], vs[row], us[column + 1], vs[row + 1]]);
      }
    }
  }
}

/** Draws a part of the image, without what is not in the region */
function drawPart(
  drawList: ImGui.DrawList,
  texture: Texture2D,
  region: ImageAtlasRegion,
  { x, y, width, height }: Rect,
  [u0, v0, u1, v1]: ArrayLike<number> & Iterable<number>
) {
  const [left, top, right, bottom] = region.uvBounds;
  const [cu0, cv0] = [Math.max(u0, left), Math.max(v0, top)];
  const [cu1, cv1] = [Math.min(u1, right), Math.min(v1, bottom)];
  if (cu1 <= cu0 || cv1 <= cv0) {
    return;
  }
  const toX = (u: number) => x + ((u - u0) / (u1 - u0)) * width;
  const toY = (v: number) => y + ((v - v0) / (v1 - v0)) * height;
  drawList.AddImage(
    texture,
    new ImGui.ImVec2(toX(cu0), toY(cv0)),
    new ImGui.ImVec2(toX(cu1), toY(cv1)),
    new ImGui.ImVec2(cu0, cv0),
    new ImGui.ImVec2(cu1, cv1)
  );
}
