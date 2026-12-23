import { ImGui } from '@zephyr3d/imgui';
import type { Nullable, RequireOptionals } from '@zephyr3d/base';
import { DRef, Vector3, Vector4 } from '@zephyr3d/base';
import type { Camera, ExposureMeterReading, PropertyValue, Scene, ToneMapOperator } from '@zephyr3d/scene';
import {
  getEngine,
  Mesh,
  PBRMetallicRoughnessMaterial,
  SphereShape,
  tonemapDisplayGrey
} from '@zephyr3d/scene';
import type { Command } from '../core/command';
import { CompositeCommand } from '../core/command';
import { PropertyEditCommand } from '../commands/scenecommands';

/** What the exposure brings middle grey to, at the input of the tone mapping curve */
const MIDDLE_GREY = 0.18;
const LOG2_MIDDLE_GREY = Math.log2(MIDDLE_GREY);
/**
 * log2 of the luminance (cd/m²) EV100 0 shows as middle grey, with the calibration of physical
 * cameras: exposure = 1 / (1.2 * 2^EV100)
 */
const LOG2_GREY_AT_EV0 = Math.log2(MIDDLE_GREY * 1.2);
/** How often the open window measures the view */
const METER_INTERVAL_MS = 250;
/** Histogram range in stops from middle grey, and its bins per stop */
const HIST_MIN = -10;
const HIST_MAX = 8;
const HIST_BINS_PER_STOP = 4;
/** Display values counted as clipped white and crushed black */
const WHITE_DISPLAY = 251 / 255;
const BLACK_DISPLAY = 4 / 255;
/** Range of the log2 luminance auto exposure meters, which the scene average is clamped to */
const METER_MIN_LOG2 = -10;
const METER_MAX_LOG2 = 20;
/** Within this many stops of the target the exposure counts as on target */
const ON_TARGET = 1 / 3;
/** Radius of the grey ball as a share of the view height at its distance */
const BALL_VIEW_SIZE = 0.06;
/** Below this radius in pixels the 3x3 spot is too close to the edge of the ball */
const BALL_MIN_PIXELS = 4;
const BALL_NAME = '__ExposureGreyBall__';
/** Typical EV100 of views, for orientation */
const EV_REFERENCES: readonly [number, string][] = [
  [-4, 'Moonlight'],
  [3, 'Floodlit at night'],
  [6, 'Home interior'],
  [8, 'Office'],
  [12, 'Overcast'],
  [15, 'Sunny']
];
/** EV100 range of the scale */
const SCALE_MIN = -6;
const SCALE_MAX = 18;

type PropValue = RequireOptionals<PropertyValue>;
/** Camera property the match buttons write in the physical camera mode */
type Dial = 'ISO' | 'ShutterSpeed' | 'Aperture';
const DIALS: readonly Dial[] = ['ISO', 'ShutterSpeed', 'Aperture'];
const DIAL_LABELS = ['ISO', 'Shutter', 'Aperture'];

/** What a measurement says about the exposure, see {@link analyzeExposure} */
export interface ExposureAnalysis {
  physical: boolean;
  autoExposure: boolean;
  localExposure: boolean;
  operator: ToneMapOperator;
  /** log2 of the exposure the frame was shown at, null when unknown (auto exposure not read back yet, or legacy) */
  exposureLog2: Nullable<number>;
  /** EV100 the frame was shown at, physical lighting only */
  ev100InUse: Nullable<number>;
  /**
   * Mean log2 luminance of the view as auto exposure meters it: centre-weighted, between the low
   * and high percentiles of the camera
   */
  sceneLog2: number;
  /** The percentiles the scene average is taken between */
  lowPercent: number;
  highPercent: number;
  /** log2 of the exposure that brings the scene average to middle grey */
  sceneExposureLog2: number;
  /** EV100 that does, physical lighting only */
  sceneEV100: Nullable<number>;
  /** log2 luminance of the grey ball facing the camera, null without one in view */
  ballLog2: Nullable<number>;
  /** log2 of the exposure that brings the grey ball to middle grey */
  ballExposureLog2: Nullable<number>;
  /** EV100 that does, physical lighting only */
  ballEV100: Nullable<number>;
  /** Share of samples per bin, from HIST_MIN stops around middle grey at the exposure in use */
  histogram: Nullable<Float32Array<ArrayBuffer>>;
  /** Share of samples with a channel at display white */
  clipped: Nullable<number>;
  /** Share of samples at display black */
  crushed: Nullable<number>;
  /** Stops from middle grey at which the tone mapping reaches white and black */
  whiteStops: number;
  blackStops: number;
}

/** log2 of the exposed grey the operator shows at `display` @internal */
function exposedForDisplay(op: ToneMapOperator, display: number) {
  let lo = -24;
  let hi = 12;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) * 0.5;
    if (tonemapDisplayGrey(op, Math.pow(2, mid)) < display) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) * 0.5;
}

/**
 * Mean log2 luminance of the view as auto exposure meters it: each sample weighted for where it is
 * (the middle of the view counts about twice as much as its sides), the weight below the low and
 * above the high percentile left out.
 */
function meteredAverage(reading: ExposureMeterReading, lowPercent: number, highPercent: number) {
  const w = reading.width;
  const h = reading.height;
  const n = w * h;
  const aspect = w / Math.max(1, h);
  const logs = new Float32Array(n);
  const weights = new Float32Array(n);
  let total = 0;
  for (let y = 0; y < h; y++) {
    const dy = (y + 0.5) / h - 0.5;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const dx = ((x + 0.5) / w - 0.5) * aspect;
      weights[i] = Math.exp(-(dx * dx + dy * dy));
      total += weights[i];
      logs[i] = Math.min(Math.max(reading.logLuminance[i], METER_MIN_LOG2), METER_MAX_LOG2);
    }
  }
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    order[i] = i;
  }
  order.sort((a, b) => logs[a] - logs[b]);
  let low = (Math.min(lowPercent, highPercent) / 100) * total;
  let high = (Math.max(lowPercent, highPercent) / 100) * total;
  if (high - low < 1e-3 * total) {
    low = Math.min(low, total * (1 - 1e-3));
    high = low + 1e-3 * total;
  }
  let below = 0;
  let sum = 0;
  let taken = 0;
  for (let k = 0; k < n; k++) {
    const i = order[k];
    const take = Math.max(0, Math.min(below + weights[i], high) - Math.max(below, low));
    below += weights[i];
    sum += take * logs[i];
    taken += take;
  }
  return taken > 0 ? sum / taken : logs[order[n >> 1]];
}

/**
 * Reduces a measurement to what judges the exposure: the exposure that brings the scene average
 * (metered as auto exposure meters it, between `lowPercent` and `highPercent`) and the grey ball
 * to middle grey, and the histogram around middle grey at the exposure in use.
 */
export function analyzeExposure(
  reading: ExposureMeterReading,
  lowPercent = 10,
  highPercent = 90
): ExposureAnalysis {
  const n = reading.width * reading.height;
  const sceneLog2 = meteredAverage(reading, lowPercent, highPercent);
  const whiteLog2 = exposedForDisplay(reading.operator, WHITE_DISPLAY);
  const blackLog2 = exposedForDisplay(reading.operator, BLACK_DISPLAY);
  const e = reading.exposureLog2;
  let histogram: Nullable<Float32Array<ArrayBuffer>> = null;
  let clipped: Nullable<number> = null;
  let crushed: Nullable<number> = null;
  if (e !== null) {
    const bins = (HIST_MAX - HIST_MIN) * HIST_BINS_PER_STOP;
    histogram = new Float32Array(bins);
    let clipCount = 0;
    let crushCount = 0;
    for (let i = 0; i < n; i++) {
      const exposed = reading.logLuminance[i] + e;
      const bin = Math.floor((exposed - LOG2_MIDDLE_GREY - HIST_MIN) * HIST_BINS_PER_STOP);
      histogram[Math.min(Math.max(bin, 0), bins - 1)] += 1 / n;
      if (reading.logMaxChannel[i] + e >= whiteLog2) {
        clipCount++;
      }
      if (exposed <= blackLog2) {
        crushCount++;
      }
    }
    clipped = clipCount / n;
    crushed = crushCount / n;
  }
  const ball = reading.spotLogLuminance;
  const physical = reading.physical;
  return {
    physical,
    autoExposure: reading.autoExposure,
    localExposure: reading.localExposure,
    operator: reading.operator,
    exposureLog2: e,
    ev100InUse: physical && e !== null ? -Math.log2(1.2) - e : null,
    sceneLog2,
    lowPercent,
    highPercent,
    sceneExposureLog2: LOG2_MIDDLE_GREY - sceneLog2,
    sceneEV100: physical ? sceneLog2 - LOG2_GREY_AT_EV0 : null,
    ballLog2: ball,
    ballExposureLog2: ball !== null ? LOG2_MIDDLE_GREY - ball : null,
    ballEV100: physical && ball !== null ? ball - LOG2_GREY_AT_EV0 : null,
    histogram,
    clipped,
    crushed,
    whiteStops: whiteLog2 - LOG2_MIDDLE_GREY,
    blackStops: blackLog2 - LOG2_MIDDLE_GREY
  };
}

/** What the exposure assistant needs of the scene view */
export interface ExposureAssistantHost {
  getScene(): Nullable<Scene>;
  getCamera(): Nullable<Camera>;
  executeCommand(command: Command<any>): Promise<void>;
}

/**
 * Helps set a manual exposure by measuring the view: places a grey ball (18% diffuse, facing the
 * camera at its middle, like an incident light meter turned to the camera) and reads the scene's
 * luminance, then tells how far the camera's exposure is from bringing either to middle grey and
 * sets it there on request.
 */
export class ExposureAssistant {
  private readonly _host: ExposureAssistantHost;
  private _open: boolean;
  private _placing: boolean;
  private readonly _ball: DRef<Mesh>;
  private _analysis: Nullable<ExposureAnalysis>;
  private _pending: boolean;
  private _lastRequest: number;
  private _dial: Dial;
  constructor(host: ExposureAssistantHost) {
    this._host = host;
    this._open = false;
    this._placing = false;
    this._ball = new DRef();
    this._analysis = null;
    this._pending = false;
    this._lastRequest = 0;
    this._dial = 'ISO';
  }
  get open() {
    return this._open;
  }
  set open(val: boolean) {
    this._open = !!val;
    if (!this._open) {
      // The ball is a measuring aid; it goes with the window
      this.removeBall();
    }
  }
  /** Whether the next click in the view places the grey ball */
  get placing() {
    return this._placing;
  }
  set placing(val: boolean) {
    this._placing = !!val;
  }
  /** The grey ball, null without one in the current scene */
  get ball(): Nullable<Mesh> {
    const ball = this._ball.get();
    const scene = this._host.getScene();
    return ball && !ball.disposed && scene && ball.scene === scene && ball.parent ? ball : null;
  }
  /** Measures the view now unless a measurement is pending, and keeps what it found */
  async measure(): Promise<Nullable<ExposureAnalysis>> {
    const camera = this._host.getCamera();
    if (!camera) {
      return null;
    }
    this._pending = true;
    this._lastRequest = performance.now();
    try {
      const ball = this.ball;
      const reading = await camera.meterExposureAsync({ spot: ball ? ball.getWorldPosition() : null });
      this._analysis = reading
        ? analyzeExposure(reading, camera.autoExposureLowPercent, camera.autoExposureHighPercent)
        : null;
      return this._analysis;
    } finally {
      this._pending = false;
    }
  }
  /** Called every frame; measures the view a few times a second while the window is open */
  update() {
    if (this._open && !this._pending && performance.now() - this._lastRequest >= METER_INTERVAL_MS) {
      void this.measure();
    }
  }
  /**
   * Places the grey ball on a surface, sized to a few percent of the view: it rests on `point`,
   * above it
   */
  placeBall(point: Vector3) {
    const scene = this._host.getScene();
    const camera = this._host.getCamera();
    if (!scene || !camera) {
      return null;
    }
    let ball = this.ball;
    if (!ball) {
      this._ball.dispose();
      const material = new PBRMetallicRoughnessMaterial();
      material.albedoColor = new Vector4(MIDDLE_GREY, MIDDLE_GREY, MIDDLE_GREY, 1);
      material.metallic = 0;
      material.roughness = 1;
      // A grey card is a diffuse reflector; no specular to add the sky's reflection to it
      material.specularFactor = new Vector4(1, 1, 1, 0);
      ball = new Mesh(
        scene,
        new SphereShape({ radius: 1, horizonalDetail: 32, verticalDetail: 32 }),
        material
      );
      ball.name = BALL_NAME;
      // Not saved, not listed, not picked, and kept out of the shadows and the distance field
      ball.sealed = true;
      ball.gpuPickable = false;
      ball.castShadow = false;
      ball.sdfMode = 'none';
      ball.parent = scene.rootNode;
      this._ball.set(ball);
    }
    const distance = Vector3.distance(camera.getWorldPosition(), point);
    const tanHalf = camera.isPerspective() ? camera.getTanHalfFovy() : 1;
    const radius = Math.max(distance * tanHalf * BALL_VIEW_SIZE, 1e-3);
    ball.scale.setXYZ(radius, radius, radius);
    ball.position.setXYZ(point.x, point.y + radius * 1.02, point.z);
    this._placing = false;
    this._lastRequest = 0;
    return ball;
  }
  removeBall() {
    const ball = this._ball.get();
    if (ball && !ball.disposed) {
      ball.parent = null;
    }
    this._ball.dispose();
    this._placing = false;
  }
  /** For a scene closed or switched */
  reset() {
    this._ball.dispose();
    this._analysis = null;
    this._placing = false;
  }
  dispose() {
    this.removeBall();
  }
  /** Radius of the grey ball in pixels of the view, 0 without one */
  ballPixelRadius() {
    const ball = this.ball;
    const camera = this._host.getCamera();
    if (!ball || !camera?.isPerspective()) {
      return 0;
    }
    const distance = Vector3.distance(camera.getWorldPosition(), ball.getWorldPosition());
    const height = camera.viewport?.[3] ?? 1080;
    return distance > 0 ? ((ball.scale.x / (distance * camera.getTanHalfFovy())) * height) / 2 : 0;
  }
  /**
   * Sets the camera's exposure so that the grey ball or the scene average shows as middle grey,
   * leaving the compensation on top. Through the undo stack.
   */
  async match(target: 'ball' | 'scene') {
    const camera = this._host.getCamera();
    const a = this._analysis;
    if (!camera || !a || a.autoExposure) {
      return;
    }
    const desc = target === 'ball' ? 'Match exposure to grey ball' : 'Match exposure to scene';
    if (!a.physical) {
      const log2 = target === 'ball' ? a.ballExposureLog2 : a.sceneExposureLog2;
      if (log2 !== null) {
        await this._edit(camera, [['ToneMapExposure', 'num', Math.pow(2, log2)]], desc);
      }
      return;
    }
    const ev = target === 'ball' ? a.ballEV100 : a.sceneEV100;
    if (ev === null) {
      return;
    }
    if (camera.exposureMode === 'ev100') {
      await this._edit(camera, [['ExposureEV100', 'num', Math.round(ev * 10) / 10]], desc);
      return;
    }
    // Stops to brighten by, in thirds as cameras step
    const stops = Math.round((camera.EV100 - ev) * 3) / 3;
    if (this._dial === 'ISO') {
      await this._edit(camera, [['ISO', 'num', camera.ISO * Math.pow(2, stops)]], desc);
    } else if (this._dial === 'ShutterSpeed') {
      await this._edit(camera, [['ShutterSpeed', 'num', camera.shutterSpeed * Math.pow(2, stops)]], desc);
    } else {
      await this._edit(camera, [['Aperture', 'num', camera.aperture * Math.pow(2, -stops / 2)]], desc);
    }
  }
  /** Turns auto exposure off, keeping the exposure it has adapted to as the EV100 */
  async fixAutoExposure() {
    const camera = this._host.getCamera();
    const ev = this._analysis?.ev100InUse ?? null;
    if (!camera || ev === null) {
      return;
    }
    await this._edit(
      camera,
      [
        ['ExposureMode', 'str', 'ev100'],
        ['ExposureEV100', 'num', Math.round((ev + camera.exposureCompensation) * 10) / 10],
        ['AutoExposure', 'bool', false]
      ],
      'Fix auto exposure'
    );
  }
  /** Switches the camera to the EV100 mode at the EV100 of its aperture, shutter time and ISO */
  async switchToEV100() {
    const camera = this._host.getCamera();
    if (!camera) {
      return;
    }
    await this._edit(
      camera,
      [
        ['ExposureEV100', 'num', Math.round(camera.EV100 * 10) / 10],
        ['ExposureMode', 'str', 'ev100']
      ],
      'Switch exposure to EV100'
    );
  }
  render() {
    if (!this._open) {
      return;
    }
    const open = [true] as [boolean];
    if (ImGui.Begin('Exposure Assistant', open, ImGui.WindowFlags.AlwaysAutoResize)) {
      ImGui.Dummy(new ImGui.ImVec2(360, 0));
      this._renderContent();
    }
    ImGui.End();
    if (!open[0]) {
      this.open = false;
    }
  }
  private _renderContent() {
    const scene = this._host.getScene();
    const camera = this._host.getCamera();
    if (!scene || !camera) {
      ImGui.TextDisabled('No scene is open.');
      return;
    }
    if (!camera.toneMap) {
      ImGui.TextColored(WARN, 'Tone mapping is off on this camera; turn it on to measure.');
      return;
    }
    const physical = scene.lightingMode === 'physical';
    const a = this._analysis;
    // The camera
    ImGui.Text(
      `${physical ? 'Physical' : 'Legacy'} lighting, ${camera.autoExposure ? 'auto' : 'manual'} exposure`
    );
    if (physical) {
      if (camera.exposureMode === 'ev100') {
        ImGui.Text(`Camera EV100 ${fmt(camera.EV100)}`);
      } else {
        ImGui.Text(
          `Camera EV100 ${fmt(camera.EV100)}  (f/${fmt(camera.aperture)}, ${fmtShutter(camera.shutterSpeed)}, ISO ${Math.round(camera.ISO)})`
        );
      }
      if (camera.exposureCompensation !== 0) {
        ImGui.TextDisabled(
          `Compensation ${fmtSigned(camera.exposureCompensation)} on top: the view shows at EV100 ${fmt(camera.EV100 - camera.exposureCompensation)}`
        );
      }
    } else {
      ImGui.Text(`Tone map exposure ${camera.toneMapExposure.toPrecision(3)}`);
    }
    if (camera.autoExposure) {
      if (a?.ev100InUse !== null && a?.ev100InUse !== undefined) {
        ImGui.Text(`Auto exposure is at EV100 ${fmt(a.ev100InUse)}`);
        if (ImGui.Button('Fix at this exposure')) {
          void this.fixAutoExposure();
        }
        tooltip('Turns auto exposure off and keeps what it adapted to, as an EV100');
      } else {
        ImGui.TextDisabled('Auto exposure is on; the readings below follow what it adapted to.');
      }
    }
    ImGui.Separator();
    // Grey ball
    ImGui.Text('Grey ball (incident)');
    if (this._placing) {
      ImGui.TextColored(ACCENT, 'Click a surface in the view to place it. Esc cancels.');
    } else if (ImGui.Button(this.ball ? 'Move grey ball' : 'Place grey ball')) {
      this._placing = true;
    }
    tooltip(
      'An 18% grey diffuse ball lit by the scene, read at the point facing the camera: what an incident light meter turned to the camera reads there. It is not saved with the scene'
    );
    if (this.ball) {
      ImGui.SameLine();
      if (ImGui.Button('Remove')) {
        this.removeBall();
      }
    }
    if (this.ball && a) {
      if (a.ballLog2 === null) {
        ImGui.TextColored(WARN, 'The grey ball is out of view.');
      } else {
        if (this.ballPixelRadius() < BALL_MIN_PIXELS) {
          ImGui.TextColored(WARN, 'The grey ball is too small in the view; place it again closer.');
        }
        this._renderTarget(camera, a, 'ball');
      }
    } else if (!this.ball) {
      ImGui.TextDisabled('Place it where the subject is, in the light that matters.');
    }
    ImGui.Separator();
    // Scene average
    ImGui.Text(
      a
        ? `Scene average (reflected, centre-weighted, ${Number(a.lowPercent.toFixed(1))}%-${Number(a.highPercent.toFixed(1))}%)`
        : 'Scene average'
    );
    tooltip(
      "Metered as auto exposure meters the view: the middle counts about twice as much as the sides, and the darkest and brightest parts are left out, as set by the camera's Low and High Percent"
    );
    if (a) {
      this._renderTarget(camera, a, 'scene');
    } else {
      ImGui.TextDisabled('Measuring...');
    }
    if (physical && !camera.autoExposure) {
      if (camera.exposureMode === 'ev100') {
        ImGui.TextDisabled('Match writes EV100.');
      } else {
        const dial = [DIALS.indexOf(this._dial)] as [number];
        ImGui.SetNextItemWidth(120);
        if (ImGui.Combo('Match writes', dial, DIAL_LABELS)) {
          this._dial = DIALS[dial[0]];
        }
        ImGui.SameLine();
        if (ImGui.Button('Use EV100 mode')) {
          void this.switchToEV100();
        }
        tooltip(
          'Sets the exposure as one EV100 instead of aperture, shutter and ISO, keeping its brightness. Recommended: nothing else reads them'
        );
      }
    }
    if (a) {
      ImGui.Separator();
      this._renderHistogram(a);
      if (physical) {
        ImGui.Separator();
        this._renderScale(camera, a);
      }
      if (a.localExposure) {
        ImGui.TextDisabled('Local exposure then reshapes large bright and dark areas,');
        ImGui.TextDisabled('which this histogram is measured before.');
      }
    }
  }
  /** Line of the EV100 (or exposure) that brings the ball or the scene to middle grey, with the match button */
  private _renderTarget(camera: Camera, a: ExposureAnalysis, target: 'ball' | 'scene') {
    // Stops the frame is brighter than the target asks for
    const exposureLog2 = target === 'ball' ? a.ballExposureLog2 : a.sceneExposureLog2;
    if (exposureLog2 === null) {
      return;
    }
    let over: Nullable<number> = null;
    if (a.physical && !camera.autoExposure) {
      const ev = target === 'ball' ? a.ballEV100! : a.sceneEV100!;
      // Against the camera's own EV100, the compensation being a deliberate offset on top
      over = ev - camera.EV100;
      ImGui.Text(`Needs EV100 ${fmt(ev)}`);
    } else if (a.exposureLog2 !== null) {
      over = a.exposureLog2 - exposureLog2;
      if (a.physical) {
        ImGui.Text(`Needs EV100 ${fmt(target === 'ball' ? a.ballEV100! : a.sceneEV100!)}`);
      } else {
        ImGui.Text(`Needs tone map exposure ${Math.pow(2, exposureLog2).toPrecision(3)}`);
      }
    }
    if (over !== null) {
      ImGui.SameLine();
      ImGui.TextColored(verdictColor(over), verdict(over));
    }
    if (!camera.autoExposure) {
      ImGui.SameLine();
      if (ImGui.Button(`Match##${target}`)) {
        void this.match(target);
      }
      tooltip(
        a.physical
          ? 'Sets the camera so that this shows as middle grey; the compensation stays on top'
          : 'Sets the tone map exposure so that this shows as middle grey'
      );
    }
  }
  private _renderHistogram(a: ExposureAnalysis) {
    if (!a.histogram) {
      ImGui.TextDisabled('Histogram: waiting for the exposure in use.');
      return;
    }
    ImGui.Text('Histogram, stops from middle grey at the exposure in use');
    const C = colors();
    const width = 360;
    const height = 80;
    const origin = ImGui.GetCursorScreenPos();
    const drawList = ImGui.GetWindowDrawList();
    const x0 = origin.x;
    const y0 = origin.y;
    drawList.AddRectFilled(new ImGui.ImVec2(x0, y0), new ImGui.ImVec2(x0 + width, y0 + height), C.BG);
    const bins = a.histogram.length;
    let peak = 0;
    for (let i = 0; i < bins; i++) {
      peak = Math.max(peak, a.histogram[i]);
    }
    const toX = (stops: number) => x0 + ((stops - HIST_MIN) / (HIST_MAX - HIST_MIN)) * width;
    const barWidth = width / bins;
    for (let i = 0; i < bins; i++) {
      if (a.histogram[i] <= 0 || peak <= 0) {
        continue;
      }
      // Square root so that small bins stay visible next to a dominant one
      const h = Math.sqrt(a.histogram[i] / peak) * (height - 2);
      const stops = HIST_MIN + i / HIST_BINS_PER_STOP;
      const color = stops >= a.whiteStops ? C.CLIP : stops < a.blackStops ? C.CRUSH : C.BAR;
      drawList.AddRectFilled(
        new ImGui.ImVec2(x0 + i * barWidth, y0 + height - h),
        new ImGui.ImVec2(x0 + (i + 1) * barWidth - 1, y0 + height),
        color
      );
    }
    const line = (stops: number, color: number) => {
      const x = toX(Math.min(Math.max(stops, HIST_MIN), HIST_MAX));
      drawList.AddLine(new ImGui.ImVec2(x, y0), new ImGui.ImVec2(x, y0 + height), color, 1.5);
    };
    line(0, C.GREY);
    line(a.whiteStops, C.CLIP);
    line(a.blackStops, C.CRUSH);
    if (a.ballExposureLog2 !== null && a.exposureLog2 !== null) {
      line(a.exposureLog2 - a.ballExposureLog2, C.BALL);
    }
    for (let s = HIST_MIN + 2; s < HIST_MAX; s += 2) {
      const label = s > 0 ? `+${s}` : `${s}`;
      drawList.AddText(new ImGui.ImVec2(toX(s) - 6, y0 + height + 1), C.LABEL, label);
    }
    ImGui.Dummy(new ImGui.ImVec2(width, height + ImGui.GetTextLineHeight() + 2));
    ImGui.TextColored(
      (a.clipped ?? 0) > 0.02 ? WARN : TEXT_DIM,
      `Clipped ${fmtPercent(a.clipped ?? 0)} (white from ${fmtSigned(a.whiteStops)})`
    );
    ImGui.SameLine();
    ImGui.TextColored(
      (a.crushed ?? 0) > 0.05 ? WARN : TEXT_DIM,
      `Crushed ${fmtPercent(a.crushed ?? 0)} (black below ${fmtSigned(a.blackStops)})`
    );
    ImGui.TextDisabled('Grey line: middle grey; yellow: the grey ball.');
  }
  /** EV100 scale with the camera, the grey ball, the scene average and typical views on it */
  private _renderScale(camera: Camera, a: ExposureAnalysis) {
    ImGui.Text('EV100');
    const C = colors();
    const width = 360;
    const height = 34;
    const origin = ImGui.GetCursorScreenPos();
    const drawList = ImGui.GetWindowDrawList();
    const x0 = origin.x;
    const y = origin.y + 14;
    const toX = (ev: number) =>
      x0 + ((Math.min(Math.max(ev, SCALE_MIN), SCALE_MAX) - SCALE_MIN) / (SCALE_MAX - SCALE_MIN)) * width;
    drawList.AddLine(new ImGui.ImVec2(x0, y), new ImGui.ImVec2(x0 + width, y), C.LABEL, 1);
    for (let ev = SCALE_MIN; ev <= SCALE_MAX; ev += 2) {
      const x = toX(ev);
      drawList.AddLine(new ImGui.ImVec2(x, y - 3), new ImGui.ImVec2(x, y + 3), C.LABEL, 1);
      drawList.AddText(new ImGui.ImVec2(x - 6, y + 5), C.LABEL, `${ev}`);
    }
    for (const [ev] of EV_REFERENCES) {
      const x = toX(ev);
      drawList.AddLine(new ImGui.ImVec2(x, y - 6), new ImGui.ImVec2(x, y), C.REF, 2);
    }
    const marker = (ev: Nullable<number>, color: number, above: boolean) => {
      if (ev === null) {
        return;
      }
      const x = toX(ev);
      const tip = above ? y - 2 : y + 2;
      const base = above ? y - 11 : y + 11;
      drawList.AddTriangleFilled(
        new ImGui.ImVec2(x - 5, base),
        new ImGui.ImVec2(x + 5, base),
        new ImGui.ImVec2(x, tip),
        color
      );
    };
    marker(a.sceneEV100, C.SCENE, true);
    marker(a.ballEV100, C.BALL, true);
    marker(camera.autoExposure ? a.ev100InUse : camera.EV100, C.CAMERA, true);
    ImGui.Dummy(new ImGui.ImVec2(width, height));
    ImGui.TextColored(CAMERA_COLOR_V, 'camera');
    ImGui.SameLine();
    ImGui.TextColored(BALL_COLOR_V, 'grey ball');
    ImGui.SameLine();
    ImGui.TextColored(SCENE_COLOR_V, 'scene average');
    ImGui.TextDisabled(EV_REFERENCES.map(([ev, name]) => `${name} ${ev}`).join(', '));
  }
  /** Edits camera properties through the undo stack */
  private async _edit(camera: Camera, changes: [string, 'num' | 'str' | 'bool', unknown][], desc: string) {
    const resourceManager = getEngine().resourceManager;
    const commands: PropertyEditCommand[] = [];
    for (const [name, lane, value] of changes) {
      const prop = resourceManager.getPropertyByName(`/Camera/${name}`);
      if (!prop?.get || !prop.set) {
        continue;
      }
      const oldValue: PropValue = { num: [0, 0, 0, 0], str: [''], bool: [false], object: [] };
      prop.get.call(camera, oldValue);
      const newValue: PropValue = {
        num: [...oldValue.num],
        str: [...oldValue.str],
        bool: [...oldValue.bool],
        object: [...oldValue.object]
      };
      (newValue[lane] as unknown[])[0] = value;
      commands.push(new PropertyEditCommand(camera, prop, oldValue, newValue, desc));
    }
    if (commands.length === 1) {
      await this._host.executeCommand(commands[0]);
    } else if (commands.length > 1) {
      await this._host.executeCommand(new CompositeCommand(desc, commands));
    }
    // Measure again at once rather than show the old reading against the new exposure
    this._analysis = null;
    this._lastRequest = 0;
  }
}

const WARN = new ImGui.ImVec4(1, 0.7, 0.3, 1);
const ACCENT = new ImGui.ImVec4(0.5, 0.8, 1, 1);
const TEXT_DIM = new ImGui.ImVec4(0.7, 0.7, 0.7, 1);
const GOOD = new ImGui.ImVec4(0.45, 0.85, 0.45, 1);
const BAD = new ImGui.ImVec4(1, 0.45, 0.4, 1);
const CAMERA_COLOR_V = new ImGui.ImVec4(1, 1, 1, 1);
const BALL_COLOR_V = new ImGui.ImVec4(1, 0.85, 0.2, 1);
const SCENE_COLOR_V = new ImGui.ImVec4(0.3, 0.85, 1, 1);
const u32 = (r: number, g: number, b: number, a = 1) => ImGui.GetColorU32(new ImGui.ImVec4(r, g, b, a));
/** Colours of the drawings, made once ImGui runs */
let drawColors: Nullable<
  Record<'BG' | 'BAR' | 'CLIP' | 'CRUSH' | 'GREY' | 'LABEL' | 'REF' | 'CAMERA' | 'BALL' | 'SCENE', number>
> = null;
function colors() {
  drawColors ??= {
    BG: u32(0.1, 0.1, 0.1),
    BAR: u32(0.62, 0.62, 0.62),
    CLIP: u32(1, 0.35, 0.3),
    CRUSH: u32(0.35, 0.5, 1),
    GREY: u32(0.45, 0.85, 0.45),
    LABEL: u32(0.6, 0.6, 0.6),
    REF: u32(0.45, 0.45, 0.45),
    CAMERA: u32(1, 1, 1),
    BALL: u32(1, 0.85, 0.2),
    SCENE: u32(0.3, 0.85, 1)
  };
  return drawColors;
}

function fmt(v: number) {
  return v.toFixed(1);
}
function fmtSigned(v: number) {
  return `${v >= 0 ? '+' : ''}${v.toFixed(1)}`;
}
function fmtPercent(v: number) {
  return `${(v * 100).toFixed(1)}%`;
}
function fmtShutter(seconds: number) {
  return seconds >= 0.5 ? `${seconds.toPrecision(3)} s` : `1/${Math.round(1 / seconds)} s`;
}
/** Words for how many stops brighter than the target the view shows */
function verdict(over: number) {
  if (Math.abs(over) < ON_TARGET) {
    return 'on target';
  }
  return over > 0 ? `${fmt(over)} stops too bright` : `${fmt(-over)} stops too dark`;
}
function verdictColor(over: number) {
  const a = Math.abs(over);
  return a < ON_TARGET ? GOOD : a < 1 ? WARN : BAD;
}
function tooltip(text: string) {
  if (ImGui.IsItemHovered()) {
    ImGui.SetTooltip(text);
  }
}
