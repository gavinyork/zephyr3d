import { ImGui } from '@zephyr3d/imgui';
import type { AudioClip } from '@zephyr3d/scene';

/** Samples of each entry of the finest table of peaks */
const BLOCK = 256;
/** Pixels from an edge within which it is taken */
const EDGE_GRAB = 5;
const RULER_HEIGHT = 18;
/** Pixels the mouse is moved before a click becomes a drag */
const DRAG_THRESHOLD = 3;
/** Pixels a sample is wide at most */
const MAX_SAMPLE_WIDTH = 24;
const TICK_STEPS = [
  0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600
];

/** A part of the audio drawn over the waveform. Times are seconds from the start of the file. */
export interface WaveformRegion {
  key: string;
  label: string;
  start: number;
  end: number;
  /** The repeated section, if it is not the whole region */
  loopStart?: number;
  loopEnd?: number;
  markers?: readonly { name: string; time: number }[];
  selected?: boolean;
  /** Drawn as wrong */
  invalid?: boolean;
}

/** What of a region is dragged; 'move' moves all of it */
export type WaveformEdge = 'start' | 'end' | 'loopStart' | 'loopEnd' | 'move';

/** What the owner of the view is told; it changes its regions itself */
export interface WaveformHandler {
  /** A region was clicked, or empty space (null) */
  select?(key: string | null, additive: boolean): void;
  /**
   * A part of a region is dragged to a time; for 'move', the time the region is to start at. Times are
   * within the clip.
   */
  drag?(key: string, edge: WaveformEdge, time: number): void;
  /** Dragging a part of a region ended */
  dragEnd?(): void;
  /** A new region was dragged out where there was none */
  create?(start: number, end: number): void;
  /** Clicked where there is no region, to play from there */
  seek?(time: number): void;
}

type Lane = { channels: Float32Array[]; levels: Float32Array[] };
type Peaks = { lanes: Lane[]; sampleRate: number; length: number };

type Hit = { key: string; edge: WaveformEdge };
type Drag =
  | { kind: 'edge'; key: string; edge: WaveformEdge; grab: number; moved: boolean }
  | { kind: 'empty'; from: number; moved: boolean }
  | { kind: 'pan' };

const peakCache = new WeakMap<AudioBuffer, Peaks>();

/**
 * Tables of the lowest and highest sample of blocks of samples, each table of blocks twice as long as the
 * one before, for the waveform to be drawn at any zoom without going through all of the samples
 */
function getPeaks(buffer: AudioBuffer): Peaks {
  let peaks = peakCache.get(buffer);
  if (!peaks) {
    const all = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    // Stereo is drawn as two lanes, anything else as one
    const groups = all.length === 2 ? [[all[0]], [all[1]]] : [all];
    const lanes = groups.map((channels): Lane => {
      const count = Math.ceil(buffer.length / BLOCK);
      let level = new Float32Array(count * 2);
      for (let b = 0; b < count; b++) {
        let lo = 0;
        let hi = 0;
        const end = Math.min(buffer.length, (b + 1) * BLOCK);
        for (const data of channels) {
          for (let s = b * BLOCK; s < end; s++) {
            const v = data[s];
            lo = v < lo ? v : lo;
            hi = v > hi ? v : hi;
          }
        }
        level[b * 2] = lo;
        level[b * 2 + 1] = hi;
      }
      const levels = [level];
      while (level.length > 2) {
        const next = new Float32Array(Math.ceil(level.length / 4) * 2);
        for (let i = 0; i < next.length; i += 2) {
          const a = i * 2;
          const b = a + 2 < level.length ? a + 2 : a;
          next[i] = Math.min(level[a], level[b]);
          next[i + 1] = Math.max(level[a + 1], level[b + 1]);
        }
        levels.push(next);
        level = next;
      }
      return { channels, levels };
    });
    peaks = { lanes, sampleRate: buffer.sampleRate, length: buffer.length };
    peakCache.set(buffer, peaks);
  }
  return peaks;
}

/** The lowest and the highest sample of a lane between two samples */
function getPeakRange(peaks: Peaks, lane: number, from: number, to: number, out: [number, number]) {
  const s0 = Math.max(0, Math.floor(from));
  const s1 = Math.min(peaks.length, Math.ceil(to));
  let lo = 0;
  let hi = 0;
  const { channels, levels } = peaks.lanes[lane];
  if (s1 - s0 < BLOCK * 2) {
    for (const data of channels) {
      for (let s = s0; s < s1; s++) {
        lo = data[s] < lo ? data[s] : lo;
        hi = data[s] > hi ? data[s] : hi;
      }
    }
  } else {
    // A table with at least two entries in the range
    const k = Math.min(levels.length - 1, Math.max(0, Math.floor(Math.log2((s1 - s0) / BLOCK)) - 1));
    const block = BLOCK << k;
    const table = levels[k];
    for (let b = Math.floor(s0 / block), end = Math.ceil(s1 / block); b < end && b * 2 < table.length; b++) {
      lo = table[b * 2] < lo ? table[b * 2] : lo;
      hi = table[b * 2 + 1] > hi ? table[b * 2 + 1] : hi;
    }
  }
  out[0] = lo;
  out[1] = hi;
}

function color(r: number, g: number, b: number, a = 1) {
  return ImGui.GetColorU32(new ImGui.ImVec4(r, g, b, a));
}

/** Text of a time for steps of the ruler that are this long */
export function formatTime(seconds: number, step = 0.001) {
  const sign = seconds < 0 ? '-' : '';
  seconds = Math.abs(seconds);
  const digits = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3;
  const minutes = Math.floor(seconds / 60);
  const rest = (seconds - minutes * 60).toFixed(digits);
  // 59.9996 rounds to 60.000
  const [whole, fraction] = rest.split('.');
  const secondsText = `${Number(whole) >= 60 ? 59 : whole}`.padStart(2, '0');
  return `${sign}${minutes}:${secondsText}${fraction ? `.${fraction}` : ''}`;
}

/**
 * Draws the waveform of a clip with a ruler, regions over it that can be selected, dragged and dragged
 * out, and where it plays. The mouse wheel zooms at the mouse, the middle button or Shift with the wheel
 * scrolls.
 */
export class WaveformView {
  /** What is drawn; set before each frame */
  clip: AudioClip | null = null;
  regions: readonly WaveformRegion[] = [];
  /** Where it plays in the file, null when it does not */
  playhead: number | null = null;
  /** Scrolls on with the playhead */
  follow = true;
  private readonly _handler: WaveformHandler;
  /** Time at the left edge */
  private _start = 0;
  /** Seconds a pixel is wide, 0 to show all of the clip */
  private _scale = 0;
  private _width = 1;
  private _drag: Drag | null = null;
  private _hoveredTime: number | null = null;
  private _reveal: { start: number; end: number } | null = null;

  constructor(handler: WaveformHandler = {}) {
    this._handler = handler;
  }
  get duration() {
    return this.clip?.duration ?? 0;
  }
  /** The time under the mouse, null if it is not over the waveform */
  get hoveredTime() {
    return this._hoveredTime;
  }
  /** Whether something is dragged */
  get dragging() {
    return !!this._drag && this._drag.kind !== 'pan';
  }
  /** How much it is enlarged, 1 when all of the clip is seen */
  get zoom() {
    const fit = this.fitScale;
    return this._scale > 0 && fit > 0 ? fit / this._scale : 1;
  }
  set zoom(zoom: number) {
    const center = this._start + (this._width * this.scale) / 2;
    this.setScale(this.fitScale / Math.max(zoom, 1e-6), center, this._width / 2);
  }
  /** Shows all of the clip */
  fit() {
    this._scale = 0;
    this._start = 0;
  }
  /** Scrolls, and zooms out if needed, for a part to be seen */
  reveal(start: number, end: number) {
    this._reveal = { start, end };
  }
  /** Draws it in a box of this height, the rest of the window if 0, as wide as the window */
  render(height = 0) {
    const available = ImGui.GetContentRegionAvail();
    const size = new ImGui.ImVec2(available.x, height > 0 ? height : available.y);
    if (size.x < 16 || size.y < RULER_HEIGHT + 16) {
      return;
    }
    const position = ImGui.GetCursorScreenPos();
    this._width = size.x;
    ImGui.InvisibleButton(
      '##Waveform',
      size,
      ImGui.ButtonFlags.MouseButtonLeft | ImGui.ButtonFlags.MouseButtonMiddle
    );
    const hovered = ImGui.IsItemHovered();
    this.applyReveal();
    this.clampView();
    const mouse = ImGui.GetMousePos();
    const mouseTime = this.toTime(mouse.x - position.x);
    this._hoveredTime = hovered && this.clip ? Math.min(Math.max(mouseTime, 0), this.duration) : null;
    if (this.clip && (hovered || this._drag)) {
      this.handleMouse(mouse.x - position.x, mouse.y - position.y, size.y, hovered);
    }
    this.followPlayhead();
    const drawList = ImGui.GetWindowDrawList();
    const end = new ImGui.ImVec2(position.x + size.x, position.y + size.y);
    drawList.PushClipRect(position, end, true);
    drawList.AddRectFilled(position, end, color(0.1, 0.1, 0.11));
    if (this.clip) {
      this.drawRuler(drawList, position);
      const top = position.y + RULER_HEIGHT;
      this.drawRegions(drawList, position.x, top, end.y, false);
      this.drawWaveform(drawList, position.x, top, end.y);
      this.drawRegions(drawList, position.x, top, end.y, true);
      this.drawPlayhead(drawList, position.x, top, end.y);
    }
    drawList.PopClipRect();
  }

  private get fitScale() {
    return this.duration > 0 ? this.duration / this._width : 0;
  }
  private get scale() {
    return this._scale > 0 ? this._scale : this.fitScale || 1;
  }
  private toTime(x: number) {
    return this._start + x * this.scale;
  }
  private toX(time: number) {
    return (time - this._start) / this.scale;
  }
  /** Zooms keeping a time at a pixel */
  private setScale(scale: number, time: number, x: number) {
    const fit = this.fitScale;
    const finest = this.clip ? 1 / (this.clip.sampleRate * MAX_SAMPLE_WIDTH) : 1e-6;
    scale = Math.min(Math.max(scale, finest), fit || scale);
    this._scale = scale >= fit ? 0 : scale;
    this._start = time - x * this.scale;
    this.clampView();
  }
  private clampView() {
    const visible = this._width * this.scale;
    this._start = Math.min(Math.max(this._start, 0), Math.max(0, this.duration - visible));
  }
  private applyReveal() {
    if (this._reveal && this.duration > 0) {
      const { start, end } = this._reveal;
      const length = Math.max(end - start, 0.001);
      if (length > this._width * this.scale * 0.9) {
        this.setScale((length * 1.2) / this._width, start - length * 0.1, 0);
      } else if (start < this._start || end > this._start + this._width * this.scale) {
        this._start = (start + end) / 2 - (this._width * this.scale) / 2;
      }
      this._reveal = null;
    }
  }
  private followPlayhead() {
    const time = this.playhead;
    if (time === null || !this.follow || this._drag) {
      return;
    }
    const visible = this._width * this.scale;
    if (time > this._start + visible || time < this._start) {
      this._start = time - visible * 0.05;
      this.clampView();
    }
  }

  // Mouse

  private hitTest(x: number, y: number): Hit | null {
    if (y < RULER_HEIGHT) {
      return null;
    }
    const near = (time: number | undefined) =>
      time !== undefined && Math.abs(this.toX(time) - x) <= EDGE_GRAB;
    // The loop points of selected regions are on top, then the edges, then the bodies
    for (const region of this.regions) {
      if (region.selected) {
        if (near(region.loopStart)) {
          return { key: region.key, edge: 'loopStart' };
        }
        if (near(region.loopEnd)) {
          return { key: region.key, edge: 'loopEnd' };
        }
      }
    }
    let best: Hit | null = null;
    let bestDistance = EDGE_GRAB + 1;
    for (const region of this.regions) {
      for (const edge of ['start', 'end'] as const) {
        const distance = Math.abs(this.toX(region[edge]) - x);
        if (distance < bestDistance || (distance === bestDistance && region.selected)) {
          best = { key: region.key, edge };
          bestDistance = distance;
        }
      }
    }
    if (best) {
      return best;
    }
    const time = this.toTime(x);
    // The shortest one is the one on top
    const inside = this.regions
      .filter((region) => time >= region.start && time <= region.end)
      .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    return inside ? { key: inside.key, edge: 'move' } : null;
  }
  private handleMouse(x: number, y: number, height: number, hovered: boolean) {
    const io = ImGui.GetIO();
    const handler = this._handler;
    const time = Math.min(Math.max(this.toTime(x), 0), this.duration);
    if (hovered && io.MouseWheel !== 0) {
      if (io.KeyShift) {
        this._start -= io.MouseWheel * this._width * this.scale * 0.1;
        this.clampView();
      } else {
        this.setScale(this.scale / Math.pow(1.25, io.MouseWheel), this.toTime(x), x);
      }
    }
    if (hovered && ImGui.IsMouseClicked(ImGui.MouseButton.Middle)) {
      this._drag = { kind: 'pan' };
    }
    if (hovered && ImGui.IsMouseClicked(ImGui.MouseButton.Left) && y <= height) {
      const hit = this.hitTest(x, y);
      if (hit) {
        const region = this.regions.find(({ key }) => key === hit.key)!;
        if (!region.selected || io.KeyCtrl) {
          handler.select?.(hit.key, io.KeyCtrl);
        }
        this._drag = { kind: 'edge', ...hit, grab: time - region.start, moved: false };
      } else {
        this._drag = { kind: 'empty', from: time, moved: false };
      }
    }
    const hit = this._drag ? null : hovered ? this.hitTest(x, y) : null;
    if (hit && hit.edge !== 'move') {
      ImGui.SetMouseCursor(ImGui.MouseCursor.ResizeEW);
    }
    const drag = this._drag;
    if (!drag) {
      return;
    }
    if (drag.kind === 'pan') {
      if (ImGui.IsMouseDown(ImGui.MouseButton.Middle)) {
        this._start -= io.MouseDelta.x * this.scale;
        this.clampView();
      } else {
        this._drag = null;
      }
      return;
    }
    const down = ImGui.IsMouseDown(ImGui.MouseButton.Left);
    if (down && !drag.moved && ImGui.IsMouseDragging(ImGui.MouseButton.Left, DRAG_THRESHOLD)) {
      drag.moved = true;
    }
    if (drag.kind === 'edge') {
      if (drag.edge !== 'move') {
        ImGui.SetMouseCursor(ImGui.MouseCursor.ResizeEW);
      }
      if (down && drag.moved) {
        const to = drag.edge === 'move' ? this.toTime(x) - drag.grab : time;
        handler.drag?.(drag.key, drag.edge, to);
      } else if (!down) {
        if (drag.moved) {
          handler.dragEnd?.();
        } else if (drag.edge === 'move' && !io.KeyCtrl) {
          // A click on one of several selected ones selects it alone
          handler.select?.(drag.key, false);
        }
        this._drag = null;
      }
    } else if (!down) {
      const [from, to] = [Math.min(drag.from, time), Math.max(drag.from, time)];
      if (drag.moved && Math.abs(this.toX(to) - this.toX(from)) >= DRAG_THRESHOLD) {
        handler.create?.(from, to);
      } else {
        handler.select?.(null, false);
        handler.seek?.(drag.from);
      }
      this._drag = null;
    }
  }

  // Drawing

  private drawRuler(drawList: ImGui.ImDrawList, position: ImGui.ImVec2) {
    const width = this._width;
    const label = ImGui.CalcTextSize('0:00.000').x + 16;
    const step = TICK_STEPS.find((step) => step / this.scale >= label) ?? TICK_STEPS[TICK_STEPS.length - 1];
    const textColor = color(0.7, 0.7, 0.72);
    const tickColor = color(0.45, 0.45, 0.48);
    const y = position.y + RULER_HEIGHT;
    drawList.AddRectFilled(position, new ImGui.ImVec2(position.x + width, y), color(0.15, 0.15, 0.16));
    const last = this._start + width * this.scale;
    for (let i = Math.floor(this._start / step); i * step <= last; i++) {
      const time = i * step;
      const x = position.x + this.toX(time);
      drawList.AddLine(new ImGui.ImVec2(x, y - 6), new ImGui.ImVec2(x, y), tickColor);
      drawList.AddText(new ImGui.ImVec2(x + 3, position.y + 1), textColor, formatTime(time, step));
      const half = position.x + this.toX(time + step / 2);
      drawList.AddLine(new ImGui.ImVec2(half, y - 3), new ImGui.ImVec2(half, y), tickColor);
    }
  }
  private drawWaveform(drawList: ImGui.ImDrawList, left: number, top: number, bottom: number) {
    const peaks = getPeaks(this.clip!.buffer);
    const lanes = peaks.lanes.length;
    const laneHeight = (bottom - top) / lanes;
    const waveColor = color(0.45, 0.75, 0.95);
    const axisColor = color(0.3, 0.3, 0.33);
    const rate = peaks.sampleRate;
    const range: [number, number] = [0, 0];
    for (let lane = 0; lane < lanes; lane++) {
      const center = top + laneHeight * (lane + 0.5);
      const amplitude = laneHeight * 0.46;
      drawList.AddLine(
        new ImGui.ImVec2(left, center),
        new ImGui.ImVec2(left + this._width, center),
        axisColor
      );
      if (lane > 0) {
        const y = top + laneHeight * lane;
        drawList.AddLine(new ImGui.ImVec2(left, y), new ImGui.ImVec2(left + this._width, y), axisColor);
      }
      const samplesPerPixel = this.scale * rate;
      const visibleEnd = Math.min(this.duration, this._start + this._width * this.scale);
      if (samplesPerPixel < 1) {
        // Each sample can be seen: a line through them
        const data = peaks.lanes[lane].channels;
        const first = Math.max(0, Math.floor(this._start * rate));
        const last = Math.min(peaks.length - 1, Math.ceil(visibleEnd * rate));
        let previous: ImGui.ImVec2 | null = null;
        for (let s = first; s <= last; s++) {
          let v = 0;
          for (const channel of data) {
            v += channel[s];
          }
          v /= data.length;
          const point = new ImGui.ImVec2(left + this.toX(s / rate), center - v * amplitude);
          if (previous) {
            drawList.AddLine(previous, point, waveColor, 1.5);
          }
          if (samplesPerPixel < 0.15) {
            drawList.AddCircleFilled(point, 2, waveColor);
          }
          previous = point;
        }
        continue;
      }
      const columns = Math.min(this._width, Math.ceil(this.toX(visibleEnd)));
      for (let x = 0; x < columns; x++) {
        const t = this._start + x * this.scale;
        getPeakRange(peaks, lane, t * rate, (t + this.scale) * rate, range);
        const y0 = center - range[1] * amplitude;
        // At least a pixel, for silence to show
        const y1 = Math.max(center - range[0] * amplitude, y0 + 1);
        drawList.AddLine(
          new ImGui.ImVec2(left + x + 0.5, y0),
          new ImGui.ImVec2(left + x + 0.5, y1),
          waveColor
        );
      }
    }
  }
  /** Bodies under the waveform, edges, names and markers over it */
  private drawRegions(drawList: ImGui.ImDrawList, left: number, top: number, bottom: number, over: boolean) {
    const ordered = [...this.regions].sort((a, b) => Number(!!a.selected) - Number(!!b.selected));
    for (const region of ordered) {
      const x0 = left + this.toX(region.start);
      const x1 = left + this.toX(region.end);
      if (x1 < left - EDGE_GRAB || x0 > left + this._width + EDGE_GRAB) {
        continue;
      }
      const [r, g, b] = region.invalid ? [1, 0.35, 0.3] : region.selected ? [1, 0.8, 0.3] : [0.55, 0.6, 0.7];
      if (!over) {
        drawList.AddRectFilled(
          new ImGui.ImVec2(x0, top),
          new ImGui.ImVec2(x1, bottom),
          color(r, g, b, region.selected ? 0.16 : 0.08)
        );
        if (region.loopStart !== undefined || region.loopEnd !== undefined) {
          const l0 = left + this.toX(region.loopStart ?? region.start);
          const l1 = left + this.toX(region.loopEnd ?? region.end);
          drawList.AddRectFilled(
            new ImGui.ImVec2(l0, bottom - 6),
            new ImGui.ImVec2(l1, bottom),
            color(0.4, 0.9, 0.55, region.selected ? 0.6 : 0.3)
          );
        }
        continue;
      }
      const edgeColor = color(r, g, b, region.selected ? 1 : 0.7);
      const thickness = region.selected ? 2 : 1;
      drawList.AddLine(new ImGui.ImVec2(x0, top), new ImGui.ImVec2(x0, bottom), edgeColor, thickness);
      drawList.AddLine(new ImGui.ImVec2(x1, top), new ImGui.ImVec2(x1, bottom), edgeColor, thickness);
      const labelWidth = Math.max(0, x1 - x0 - 6);
      if (labelWidth > 12) {
        drawList.PushClipRect(
          new ImGui.ImVec2(x0 + 3, top),
          new ImGui.ImVec2(x0 + 3 + labelWidth, bottom),
          true
        );
        drawList.AddText(new ImGui.ImVec2(x0 + 4, top + 2), edgeColor, region.label);
        drawList.PopClipRect();
      }
      if (region.selected) {
        const loopColor = color(0.4, 0.9, 0.55);
        for (const time of [region.loopStart, region.loopEnd]) {
          if (time !== undefined) {
            const x = left + this.toX(time);
            drawList.AddLine(new ImGui.ImVec2(x, top), new ImGui.ImVec2(x, bottom), loopColor, 1.5);
            drawList.AddTriangleFilled(
              new ImGui.ImVec2(x - 5, bottom),
              new ImGui.ImVec2(x + 5, bottom),
              new ImGui.ImVec2(x, bottom - 8),
              loopColor
            );
          }
        }
      }
      for (const marker of region.markers ?? []) {
        const x = left + this.toX(marker.time);
        const markerColor = color(0.85, 0.55, 1, region.selected ? 1 : 0.6);
        drawList.AddLine(new ImGui.ImVec2(x, top + 16), new ImGui.ImVec2(x, bottom), markerColor);
        drawList.AddTriangleFilled(
          new ImGui.ImVec2(x, top + 16),
          new ImGui.ImVec2(x + 7, top + 20),
          new ImGui.ImVec2(x, top + 24),
          markerColor
        );
        if (region.selected) {
          drawList.AddText(new ImGui.ImVec2(x + 9, top + 14), markerColor, marker.name);
        }
      }
    }
  }
  private drawPlayhead(drawList: ImGui.ImDrawList, left: number, top: number, bottom: number) {
    if (this.playhead !== null) {
      const x = left + this.toX(this.playhead);
      drawList.AddLine(
        new ImGui.ImVec2(x, top - RULER_HEIGHT),
        new ImGui.ImVec2(x, bottom),
        color(1, 1, 1),
        1.5
      );
    }
    if (this._hoveredTime !== null && !this._drag) {
      const x = left + this.toX(this._hoveredTime);
      drawList.AddLine(new ImGui.ImVec2(x, top), new ImGui.ImVec2(x, bottom), color(1, 1, 1, 0.25));
    }
  }
}
