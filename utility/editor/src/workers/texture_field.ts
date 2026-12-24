/**
 * Worker evaluating a user script once per pixel of a texture, for the texture_generate MCP tool.
 *
 * The script defines `pixel(p, api, input)`, called for every pixel with `p` describing it:
 * - `x`, `y`: pixel column and row, row 0 at the top; `u`, `v`: the pixel centre in 0..1
 * - `width`, `height`: texture size in pixels
 *
 * It returns a number (grey), [r, g, b] or [r, g, b, a], each 0..1. With the `normal` output it
 * returns a height instead, and the texture becomes the tangent space normal map of that height
 * field. `p` is reused between calls, so the script must not keep references to it.
 * `api` is the procedural script API (math, noise, rng, vec3, curve, assert, check).
 */
import UPNG from 'upng-js';
import { checkDeadline, cloneJsonValue, compileSandboxedScript, createScriptApi } from './procedural_core';
import type { JsonValue } from './procedural_core';

export type TextureFieldMessage = {
  type: 'texture';
  source: string;
  entry: string;
  input: JsonValue;
  width: number;
  height: number;
  /** color: the script returns colors; normal: it returns heights, written as a normal map */
  output: 'color' | 'normal';
  /** Normal output: how deep the full height range 0..1 is, as a fraction of the texture width */
  normalDepth: number;
  /** Normal output: whether the height field wraps around at the edges */
  tileable: boolean;
  /** Longest side of the preview image, 0 for none */
  previewSize: number;
  deadlineAt: number;
};

export type TextureFieldResult = {
  type: 'success';
  png: ArrayBuffer;
  preview: ArrayBuffer | null;
  previewWidth: number;
  previewHeight: number;
  /** Per channel minimum and maximum of what the script returned, 0..1 */
  min: number[];
  max: number[];
};

function toUnit(value: unknown, x: number, y: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`pixel() returned ${JSON.stringify(value)} at pixel (${x}, ${y}); expected numbers 0..1`);
  }
  return Math.min(1, Math.max(0, n));
}

function evaluate(msg: TextureFieldMessage): TextureFieldResult {
  const { width, height } = msg;
  if (!(width >= 1 && height >= 1)) {
    throw new Error('Invalid texture size');
  }
  const api = createScriptApi(msg.deadlineAt);
  const fn = compileSandboxedScript(msg.source, msg.entry, api);
  const input = cloneJsonValue(msg.input ?? null);
  const p = { x: 0, y: 0, u: 0, v: 0, width, height };
  const rgba = new Uint8Array(width * height * 4);
  const heights = msg.output === 'normal' ? new Float32Array(width * height) : null;
  const min = [Infinity, Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity, -Infinity];
  const channels = [0, 0, 0, 1];
  let lastProgress = Date.now();
  for (let y = 0; y < height; y++) {
    checkDeadline(msg.deadlineAt);
    const now = Date.now();
    if (now - lastProgress > 200) {
      lastProgress = now;
      postMessage({ type: 'progress', progress: y / height });
    }
    for (let x = 0; x < width; x++) {
      p.x = x;
      p.y = y;
      p.u = (x + 0.5) / width;
      p.v = (y + 0.5) / height;
      const out = fn(p, api, input);
      const index = y * width + x;
      if (heights) {
        heights[index] = toUnit(out, x, y);
        min[0] = Math.min(min[0], heights[index]);
        max[0] = Math.max(max[0], heights[index]);
        continue;
      }
      if (Array.isArray(out)) {
        if (out.length < 3) {
          throw new Error(
            `pixel() returned ${JSON.stringify(out)} at pixel (${x}, ${y}); expected [r, g, b] or [r, g, b, a]`
          );
        }
        channels[0] = toUnit(out[0], x, y);
        channels[1] = toUnit(out[1], x, y);
        channels[2] = toUnit(out[2], x, y);
        channels[3] = out.length > 3 ? toUnit(out[3], x, y) : 1;
      } else {
        channels[0] = channels[1] = channels[2] = toUnit(out, x, y);
        channels[3] = 1;
      }
      for (let c = 0; c < 4; c++) {
        rgba[index * 4 + c] = Math.round(channels[c] * 255);
        min[c] = Math.min(min[c], channels[c]);
        max[c] = Math.max(max[c], channels[c]);
      }
    }
  }
  if (heights) {
    writeNormals(heights, width, height, msg.normalDepth, msg.tileable, rgba);
    min.length = max.length = 1;
  }
  const png = UPNG.encode([rgba.buffer], width, height, 0);
  let preview: ArrayBuffer | null = null;
  let previewWidth = 0;
  let previewHeight = 0;
  if (msg.previewSize > 0) {
    const scale = Math.min(1, msg.previewSize / Math.max(width, height));
    previewWidth = Math.max(1, Math.round(width * scale));
    previewHeight = Math.max(1, Math.round(height * scale));
    preview =
      scale < 1
        ? UPNG.encode(
            [downsample(rgba, width, height, previewWidth, previewHeight).buffer],
            previewWidth,
            previewHeight,
            0
          )
        : png;
  }
  return { type: 'success', png, preview, previewWidth, previewHeight, min, max };
}

/**
 * Tangent space normals of a height field by central differences, +X right and +Y up the image
 * (the glTF convention), stored as n * 0.5 + 0.5
 */
function writeNormals(
  heights: Float32Array,
  width: number,
  height: number,
  depth: number,
  tileable: boolean,
  rgba: Uint8Array
) {
  const at = (x: number, y: number) => {
    if (tileable) {
      x = (x + width) % width;
      y = (y + height) % height;
    } else {
      x = Math.min(width - 1, Math.max(0, x));
      y = Math.min(height - 1, Math.max(0, y));
    }
    return heights[y * width + x];
  };
  // Slope over one pixel: the full height range is depth texture widths deep, and a pixel is
  // 1 / width of the texture wide (pixels are square)
  const scale = depth * width * 0.5;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * scale;
      // Rows run down the image, +Y runs up it
      const dy = (at(x, y - 1) - at(x, y + 1)) * scale;
      let nx = -dx;
      let ny = -dy;
      let nz = 1;
      const len = Math.hypot(nx, ny, nz);
      nx /= len;
      ny /= len;
      nz /= len;
      const index = (y * width + x) * 4;
      rgba[index] = Math.round((nx * 0.5 + 0.5) * 255);
      rgba[index + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      rgba[index + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      rgba[index + 3] = 255;
    }
  }
}

/** Box filtered copy of an RGBA image at a smaller size */
function downsample(rgba: Uint8Array, width: number, height: number, w: number, h: number) {
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / w));
      const sum = [0, 0, 0, 0];
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * width + sx) * 4;
          sum[0] += rgba[i];
          sum[1] += rgba[i + 1];
          sum[2] += rgba[i + 2];
          sum[3] += rgba[i + 3];
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * w + x) * 4;
      for (let c = 0; c < 4; c++) {
        out[o + c] = Math.round(sum[c] / n);
      }
    }
  }
  return out;
}

self.onmessage = (event: MessageEvent<TextureFieldMessage>) => {
  const message = event.data;
  if (message?.type !== 'texture') {
    return;
  }
  try {
    const result = evaluate(message);
    const transfer = [result.png];
    if (result.preview && result.preview !== result.png) {
      transfer.push(result.preview);
    }
    (self as unknown as Worker).postMessage(result, transfer);
  } catch (err) {
    postMessage({ type: 'error', error: err instanceof Error ? err.message : String(err) });
  }
};
