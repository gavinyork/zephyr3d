/**
 * Play session: a preview page run under the control of MCP tools.
 *
 * The page is a regular preview (same bundle, `?project=&scene=`) started with `play=<mode>`. It
 * connects to the MCP worker's bridge in the `play` role with a token issued for this session, and
 * serves the play_* tools: frame stepping on a fixed clock, synthetic input, queries of the running
 * scene, screenshots and the page's log. It only answers requests, it cannot issue editor calls.
 *
 * In `step` mode the run loop never starts: every frame is rendered by a step request, so a run is
 * reproducible. In `realtime` mode the loop runs on its own, for a person to watch.
 */
import type { Nullable } from '@zephyr3d/base';
import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { Application, NavMoveResult, SceneNode } from '@zephyr3d/scene';
import { getDevice, getEngine, NavAgent, Scene } from '@zephyr3d/scene';
import { canvasToDataUrl, captureOnNextFrame, flushPendingCaptures } from './capture';
import { encodeBridgeResult, getNodeClassName, serializeEditablePropertyValue } from './mcpbridge';
import { findMcpNode, mcpNodeId } from './mcpnodeid';
import { getObjectEditableProperties } from './mcppropertyupdates';
import { whileHolding } from './misc';
import { describeAudioState } from './playaudio';
import { findStickPoints, findUIPoint, queryUI, setUIValue } from './playui';

export type PlayMode = 'step' | 'realtime';

export interface PlaySessionOptions {
  mode: PlayMode;
  /** Bridge port of the MCP worker */
  port: string;
  /** Token of this play session */
  token: string;
  /** Frame time of step mode, in milliseconds */
  fixedDt: number;
  /** Pace the realtime loop with timers: rAF barely runs in a window that is never shown */
  timers: boolean;
}

const MAX_LOG_ENTRIES = 1000;
const MAX_STACK_LINES = 12;
const MAX_STEP_FRAMES = 3600;
const MAX_QUERY_NODES = 200;
const MAX_INPUT_EVENTS = 200;
const MAX_FINGERS = 10;
/** Longest walk of play_walk_to, in seconds of the game, unless it asks for another */
const DEFAULT_WALK_SECONDS = 30;
/** Seconds a walk that is over may take to get off a link */
const LONGEST_CROSSING = 10;
/** Longest wait for the GPU to take another frame, or to finish the frame to capture */
const MAX_STALL_MS = 30000;
/** Longest wait for nav meshes that follow the scene before a character sets out */
const MAX_BUILD_MS = 10000;

/** Reads the play options from the page URL, or null when the page is not a play session */
export function readPlaySessionOptions(searchParams: URLSearchParams): Nullable<PlaySessionOptions> {
  const mode = searchParams.get('play');
  if (mode !== 'step' && mode !== 'realtime') {
    return null;
  }
  const port = searchParams.get('playPort');
  const token = searchParams.get('playToken');
  if (!port || !token) {
    return null;
  }
  const fixedDt = Number(searchParams.get('fixedDt'));
  return {
    mode,
    port,
    token,
    fixedDt: Number.isFinite(fixedDt) && fixedDt > 0 ? fixedDt : 1000 / 60,
    timers: searchParams.get('timers') === '1'
  };
}

/**
 * Sends a pointer event to an element, at a point of the page. The browser gives events made by a
 * script an `offsetX` and `offsetY` that are off where the screen is scaled, such as to 125%, so they
 * get the right ones here.
 */
function dispatchPointerEvent(
  target: HTMLElement,
  type: 'pointerdown' | 'pointerup' | 'pointermove',
  init: PointerEventInit & { clientX: number; clientY: number }
) {
  const rect = target.getBoundingClientRect();
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperties(event, {
    offsetX: { value: init.clientX - rect.left },
    offsetY: { value: init.clientY - rect.top }
  });
  target.dispatchEvent(event);
}

interface PlayLogEntry {
  seq: number;
  level: string;
  message: string;
  stack: Nullable<string>;
  /** Times the same message was logged in a row */
  count: number;
  /** Play frame of the last occurrence */
  frame: number;
}

interface BridgeRequest {
  id: number | string;
  method: string;
  params?: any;
}

/** Waits for one macrotask, posted through a message channel, which background throttling spares */
function yieldTask() {
  return new Promise<void>((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/** Keyboard `key` values for the `code` values that have a fixed one */
function keyForCode(code: string): string {
  if (/^Key[A-Z]$/.test(code)) {
    return code.slice(3).toLowerCase();
  }
  if (/^Digit[0-9]$/.test(code)) {
    return code.slice(5);
  }
  if (/^Numpad[0-9]$/.test(code)) {
    return code.slice(6);
  }
  const named: Record<string, string> = {
    Space: ' ',
    ShiftLeft: 'Shift',
    ShiftRight: 'Shift',
    ControlLeft: 'Control',
    ControlRight: 'Control',
    AltLeft: 'Alt',
    AltRight: 'Alt',
    MetaLeft: 'Meta',
    MetaRight: 'Meta',
    Minus: '-',
    Equal: '=',
    Comma: ',',
    Period: '.',
    Slash: '/',
    Semicolon: ';',
    Quote: "'",
    BracketLeft: '[',
    BracketRight: ']',
    Backslash: '\\',
    Backquote: '`'
  };
  return named[code] ?? code;
}

/** Keyboard `code` for a `key` value, for callers that name keys by what they type */
function codeForKey(key: string): string {
  if (/^[a-z]$/i.test(key)) {
    return `Key${key.toUpperCase()}`;
  }
  if (/^[0-9]$/.test(key)) {
    return `Digit${key}`;
  }
  const named: Record<string, string> = {
    ' ': 'Space',
    Spacebar: 'Space',
    Shift: 'ShiftLeft',
    Control: 'ControlLeft',
    Ctrl: 'ControlLeft',
    Alt: 'AltLeft',
    Meta: 'MetaLeft',
    Esc: 'Escape',
    Up: 'ArrowUp',
    Down: 'ArrowDown',
    Left: 'ArrowLeft',
    Right: 'ArrowRight'
  };
  return named[key] ?? key;
}

class PlaySession {
  private readonly _app: Application;
  private readonly _options: PlaySessionOptions;
  private readonly _scene: string;
  private readonly _startupScript: string;
  private readonly _logs: PlayLogEntry[] = [];
  private _logSeq = 0;
  private _errorCount = 0;
  private _warningCount = 0;
  private _frame = 0;
  private _time = 0;
  private _started: Promise<void>;
  private _startupError: Nullable<string> = null;
  private _startupDone = false;
  private _busy = false;
  private readonly _heldKeys = new Map<string, string>();
  private readonly _heldButtons = new Set<number>();
  private _pointer = { x: 0, y: 0 };
  /** Where the fingers are that are on the screen */
  private readonly _fingers = new Map<number, { x: number; y: number }>();

  constructor(app: Application, options: PlaySessionOptions, scene: string, startupScript: string) {
    this._app = app;
    this._options = options;
    this._scene = scene;
    this._startupScript = startupScript;
    this.installLogCapture();
    this.installPointerCaptureGuard();
    this._started = this.start();
  }

  private installLogCapture() {
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      const original = console[level].bind(console);
      console[level] = (...args: unknown[]) => {
        this.pushLog(level, args);
        original(...args);
      };
    }
    window.addEventListener('error', (ev) => {
      this.pushLog('error', [ev.error ?? ev.message]);
    });
    window.addEventListener('unhandledrejection', (ev) => {
      this.pushLog('error', ['Unhandled promise rejection:', ev.reason]);
    });
  }

  /**
   * Synthetic pointers are not tracked by the browser, so capturing one throws; the input
   * manager captures the mouse on every press.
   */
  private installPointerCaptureGuard() {
    const canvas = this._app.options.canvas;
    const setCapture = canvas.setPointerCapture.bind(canvas);
    const releaseCapture = canvas.releasePointerCapture.bind(canvas);
    canvas.setPointerCapture = (pointerId: number) => {
      try {
        setCapture(pointerId);
      } catch {
        /* synthetic pointer */
      }
    };
    canvas.releasePointerCapture = (pointerId: number) => {
      try {
        releaseCapture(pointerId);
      } catch {
        /* synthetic pointer */
      }
    };
  }

  private pushLog(level: string, args: unknown[]) {
    let stack: Nullable<string> = null;
    const parts: string[] = [];
    for (const arg of args) {
      if (arg instanceof Error) {
        parts.push(`${arg.name}: ${arg.message}`);
        stack ??= arg.stack
          ? arg.stack
              .split('\n')
              .slice(1, MAX_STACK_LINES + 1)
              .join('\n')
          : null;
      } else if (typeof arg === 'string') {
        parts.push(arg);
      } else {
        try {
          parts.push(JSON.stringify(arg));
        } catch {
          parts.push(String(arg));
        }
      }
    }
    const message = parts.join(' ');
    if (level === 'error') {
      this._errorCount++;
    } else if (level === 'warn') {
      this._warningCount++;
    }
    const last = this._logs[this._logs.length - 1];
    if (last && last.level === level && last.message === message) {
      last.count++;
      last.frame = this._frame;
      return;
    }
    this._logs.push({ seq: ++this._logSeq, level, message, stack, count: 1, frame: this._frame });
    if (this._logs.length > MAX_LOG_ENTRIES) {
      this._logs.splice(0, this._logs.length - MAX_LOG_ENTRIES);
    }
  }

  private async start() {
    const device = getDevice();
    // Frames are submitted as fast as they are stepped: without a bound they queue up on the GPU,
    // and a screenshot waits for all of them. A frame over the bound is skipped and stepped again.
    if (device.maxFramesInFlight === 0) {
      device.maxFramesInFlight = 2;
    }
    if (this._options.mode === 'step') {
      device.setFixedFrameTime(this._options.fixedDt);
    }
    try {
      await getEngine().startup(this._scene || null, this._startupScript || null);
    } catch (err) {
      this._startupError = err instanceof Error ? (err.stack ?? err.message) : String(err);
      this.pushLog('error', ['Startup failed:', err]);
    }
    if (this._options.mode === 'step') {
      // The first frame shows the scene as it starts
      await this.stepFrames(1, this._options.fixedDt, false);
    } else {
      this._app.on('tick', () => {
        this._frame++;
        this._time += device.frameInfo.elapsedFrame / 1000;
        flushPendingCaptures(device.canvas as HTMLCanvasElement);
      });
      if (this._options.timers) {
        const loop = () => {
          this._app.stepFrame();
          window.setTimeout(loop, 1000 / 60);
        };
        loop();
      } else {
        this._app.run();
      }
      await this._app.nextFrame();
    }
    this._startupDone = true;
  }

  /** Renders frames on the fixed clock; with `capture`, reads the canvas of the last one */
  private async stepFrames(frames: number, dt: number, capture: boolean) {
    const device = getDevice();
    if (device.fixedFrameTime !== dt) {
      device.setFixedFrameTime(dt);
    }
    let stalledSince = 0;
    let rendered = 0;
    let image: Nullable<Promise<{ width: number; height: number; dataUrl: string }>> = null;
    while (rendered < frames) {
      // A macrotask between frames lets asset loads and promise chains settle. Not rAF: the
      // window may never be shown; not a timer: timers of a background window are throttled
      await yieldTask();
      if (!this._app.stepFrame()) {
        // Skipped while the GPU finishes earlier frames, or refused for good (context lost)
        const now = performance.now();
        stalledSince ||= now;
        if (now - stalledSince > MAX_STALL_MS) {
          throw new Error(
            `No frame could be rendered for ${MAX_STALL_MS / 1000} s (GPU hung or rendering context lost)`
          );
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
        continue;
      }
      stalledSince = 0;
      rendered++;
      this._frame++;
      this._time += dt / 1000;
      if (capture && rendered === frames) {
        // Read in the same task as the draw: a WebGPU canvas is not readable afterwards
        const canvas = device.canvas as HTMLCanvasElement;
        image = canvasToDataUrl(canvas, 'image/png', undefined, MAX_STALL_MS).then((dataUrl) => ({
          width: canvas.width,
          height: canvas.height,
          dataUrl
        }));
      }
    }
    return image ? await image : null;
  }

  status() {
    const canvas = getDevice().canvas as HTMLCanvasElement;
    const heldKeys = [...this._heldKeys.keys()];
    return {
      mode: this._options.mode,
      scene: this._scene || null,
      device: getDevice().type,
      started: this._startupDone,
      startupError: this._startupError,
      frame: this._frame,
      time: Number(this._time.toFixed(6)),
      fixedDtMs: this._options.mode === 'step' ? this._options.fixedDt : null,
      canvas: { width: canvas.width, height: canvas.height },
      errorCount: this._errorCount,
      warningCount: this._warningCount,
      heldKeys,
      heldPointerButtons: [...this._heldButtons]
    };
  }

  private errorsSince(seq: number) {
    return this._logs
      .filter((entry) => entry.seq > seq && entry.level === 'error')
      .slice(0, 5)
      .map((entry) => ({ message: entry.message, count: entry.count, stack: entry.stack }));
  }

  /** Requests are served one at a time: a step must not interleave with another step or input */
  async handle(method: string, params: any): Promise<unknown> {
    if (method === 'play_status') {
      return this.status();
    }
    if (method === 'play_logs') {
      return this.logs(params);
    }
    if (this._busy) {
      return { err: `Another play request is still running; wait for it before calling ${method}` };
    }
    this._busy = true;
    try {
      switch (method) {
        case 'play_wait_started':
          await this._started;
          return { ...this.status(), errors: this.errorsSince(0), err: null };
        case 'play_step':
          return await this.step(params);
        case 'play_screenshot':
          return await this.screenshot();
        case 'play_input':
          return this.input(params);
        case 'play_walk_to':
          return await this.walkTo(params);
        case 'play_query':
          return this.query(params);
        case 'play_audio_state':
          return {
            frame: this._frame,
            time: Number(this._time.toFixed(6)),
            ...describeAudioState(params),
            err: null
          };
        default:
          return { err: `Unknown play request ${method}` };
      }
    } finally {
      this._busy = false;
    }
  }

  private async step(params: any) {
    await this._started;
    if (this._options.mode !== 'step') {
      return { err: 'This session runs in realtime mode; start one with mode "step" to step frames' };
    }
    const dt = Number(params.dt_ms) > 0 ? Number(params.dt_ms) : this._options.fixedDt;
    let frames = Number(params.frames);
    if (!(frames > 0) && Number(params.seconds) > 0) {
      frames = Math.round((Number(params.seconds) * 1000) / dt);
    }
    frames = Math.floor(frames > 0 ? frames : 1);
    if (frames > MAX_STEP_FRAMES) {
      return { err: `At most ${MAX_STEP_FRAMES} frames per step; split longer runs into several steps` };
    }
    const seq = this._logSeq;
    const image = await this.stepFrames(frames, dt, !!params.screenshot);
    return {
      ...this.status(),
      steppedFrames: frames,
      newErrors: this.errorsSince(seq),
      ...(image ? { width: image.width, height: image.height, dataUrl: image.dataUrl } : {}),
      err: null
    };
  }

  private async screenshot() {
    await this._started;
    if (this._options.mode === 'step') {
      // A canvas is readable only in the task that drew it: draw one more frame
      const image = await this.stepFrames(1, this._options.fixedDt, true);
      return { ...this.status(), advancedFrames: 1, ...image, err: null };
    }
    const image = await captureOnNextFrame('image/png', undefined, MAX_STALL_MS);
    return { ...this.status(), advancedFrames: 0, ...image, err: null };
  }

  private logs(params: any) {
    const since = Number(params.since) || 0;
    const level = typeof params.level === 'string' ? params.level : 'all';
    const limit = Math.max(1, Math.min(500, Number(params.limit) || 100));
    const accepted =
      level === 'error'
        ? ['error']
        : level === 'warning'
          ? ['error', 'warn']
          : ['log', 'info', 'warn', 'error'];
    const entries = this._logs.filter((entry) => entry.seq > since && accepted.includes(entry.level));
    return {
      entries: entries.slice(-limit),
      truncated: entries.length > limit,
      lastSeq: this._logSeq,
      errorCount: this._errorCount,
      warningCount: this._warningCount,
      err: null
    };
  }

  private input(params: any) {
    const events = Array.isArray(params.events) ? params.events : [];
    if (events.length === 0) {
      return { err: 'play_input requires `events`, a non-empty array of input events' };
    }
    if (events.length > MAX_INPUT_EVENTS) {
      return { err: `At most ${MAX_INPUT_EVENTS} input events per call` };
    }
    const canvas = this._app.options.canvas;
    const rect = canvas.getBoundingClientRect();
    for (let i = 0; i < events.length; i++) {
      const ev = events[i] ?? {};
      const type = String(ev.type ?? '');
      if (type === 'key_down' || type === 'key_up' || type === 'key_tap') {
        const code =
          typeof ev.code === 'string' && ev.code
            ? ev.code
            : typeof ev.key === 'string'
              ? codeForKey(ev.key)
              : '';
        if (!code) {
          return {
            err: `events[${i}]: a key event needs \`code\` (such as KeyW, Space, ArrowUp) or \`key\``
          };
        }
        const key = typeof ev.key === 'string' && ev.key ? ev.key : keyForCode(code);
        if (type !== 'key_up') {
          this._heldKeys.set(code, key);
          this.dispatchKey(canvas, 'keydown', code, key);
        }
        if (type !== 'key_down') {
          this._heldKeys.delete(code);
          this.dispatchKey(canvas, 'keyup', code, key);
        }
        continue;
      }
      if (type === 'pointer_down' || type === 'pointer_up' || type === 'pointer_move' || type === 'click') {
        const finger = ev.finger === undefined ? 0 : Number(ev.finger);
        if (finger !== 0 && !(Number.isInteger(finger) && finger > 0 && finger <= MAX_FINGERS)) {
          return { err: `events[${i}]: finger must be a number from 1 to ${MAX_FINGERS}` };
        }
        const last = this._fingers.get(finger) ?? this._pointer;
        let x = Number.isFinite(Number(ev.x)) ? Number(ev.x) : last.x;
        let y = Number.isFinite(Number(ev.y)) ? Number(ev.y) : last.y;
        if (ev.element !== undefined) {
          // Something may be dragged there
          const target = findUIPoint(ev.element, type === 'pointer_move' || type === 'pointer_up');
          if (typeof target === 'string') {
            return { err: `events[${i}]: ${target}` };
          }
          ({ x, y } = target);
        }
        if (finger) {
          if ((type === 'pointer_up' || type === 'pointer_move') && !this._fingers.has(finger)) {
            return { err: `events[${i}]: finger ${finger} is not on the screen, use pointer_down first` };
          }
          if (type === 'pointer_down' || type === 'click') {
            this.dispatchFinger(canvas, 'pointerdown', finger, { x, y });
          } else {
            this.dispatchFinger(canvas, 'pointermove', finger, { x, y });
          }
          if (type === 'pointer_up' || type === 'click') {
            this.dispatchFinger(canvas, 'pointerup', finger, { x, y });
          }
          continue;
        }
        const button = Number.isInteger(ev.button) ? Number(ev.button) : 0;
        const movement = { x: x - this._pointer.x, y: y - this._pointer.y };
        this._pointer = { x, y };
        const point = { clientX: rect.left + x, clientY: rect.top + y };
        if (type === 'pointer_move') {
          this.dispatchPointer(canvas, 'pointermove', point, -1, movement);
          continue;
        }
        if (type !== 'pointer_up') {
          this._heldButtons.add(button);
          this.dispatchPointer(canvas, 'pointerdown', point, button, movement);
        }
        if (type !== 'pointer_down') {
          this._heldButtons.delete(button);
          this.dispatchPointer(canvas, 'pointerup', point, button, { x: 0, y: 0 });
        }
        continue;
      }
      if (type === 'set_value') {
        const push = findStickPoints(ev.element, ev.value);
        if (typeof push === 'string') {
          return { err: `events[${i}]: ${push}` };
        }
        if (push) {
          // Beyond the fingers of the other events
          const finger = MAX_FINGERS + (push.stick === 'LS' ? 1 : 2);
          const isHeld = this._fingers.has(finger);
          if (push.from.x === push.to.x && push.from.y === push.to.y) {
            if (isHeld) {
              this.dispatchFinger(canvas, 'pointerup', finger, push.to);
            }
            continue;
          }
          if (!isHeld) {
            this.dispatchFinger(canvas, 'pointerdown', finger, push.from);
          }
          this.dispatchFinger(canvas, 'pointermove', finger, push.to);
          continue;
        }
        const err = setUIValue(ev.element, ev.value, !!ev.submit);
        if (err) {
          return { err: `events[${i}]: ${err}` };
        }
        continue;
      }
      if (type === 'wheel') {
        let x = Number.isFinite(Number(ev.x)) ? Number(ev.x) : this._pointer.x;
        let y = Number.isFinite(Number(ev.y)) ? Number(ev.y) : this._pointer.y;
        if (ev.element !== undefined) {
          const target = findUIPoint(ev.element);
          if (typeof target === 'string') {
            return { err: `events[${i}]: ${target}` };
          }
          ({ x, y } = target);
        }
        canvas.dispatchEvent(
          new WheelEvent('wheel', {
            clientX: rect.left + x,
            clientY: rect.top + y,
            deltaX: Number(ev.delta_x) || 0,
            deltaY: Number(ev.delta_y) || 0,
            deltaMode: WheelEvent.DOM_DELTA_PIXEL,
            bubbles: true,
            cancelable: true
          })
        );
        continue;
      }
      return {
        err: `events[${i}]: unknown type "${type}"; use key_down, key_up, key_tap, pointer_down, pointer_up, pointer_move, click, wheel or set_value`
      };
    }
    return {
      heldKeys: [...this._heldKeys.keys()],
      heldPointerButtons: [...this._heldButtons],
      fingers: [...this._fingers.keys()].filter((finger) => finger > 0 && finger <= MAX_FINGERS),
      pointer: this._pointer,
      frame: this._frame,
      err: null
    };
  }

  private modifiers() {
    const held = (prefix: string) =>
      this._heldKeys.has(`${prefix}Left`) || this._heldKeys.has(`${prefix}Right`);
    return { shiftKey: held('Shift'), ctrlKey: held('Control'), altKey: held('Alt'), metaKey: held('Meta') };
  }

  private dispatchKey(target: HTMLElement, type: 'keydown' | 'keyup', code: string, key: string) {
    target.dispatchEvent(
      new KeyboardEvent(type, { code, key, bubbles: true, cancelable: true, ...this.modifiers() })
    );
  }

  /** Puts a finger on the screen, moves it or lifts it. Fingers are numbered from 1. */
  private dispatchFinger(
    target: HTMLElement,
    type: 'pointerdown' | 'pointerup' | 'pointermove',
    finger: number,
    { x, y }: { x: number; y: number }
  ) {
    const rect = target.getBoundingClientRect();
    if (type === 'pointerup') {
      this._fingers.delete(finger);
    } else {
      this._fingers.set(finger, { x, y });
    }
    dispatchPointerEvent(target, type, {
      clientX: rect.left + x,
      clientY: rect.top + y,
      button: type === 'pointermove' ? -1 : 0,
      buttons: type === 'pointerup' ? 0 : 1,
      // Far from the mouse, which is 1
      pointerId: 100 + finger,
      pointerType: 'touch',
      isPrimary: this._fingers.size < 2,
      ...this.modifiers()
    });
  }

  private dispatchPointer(
    target: HTMLElement,
    type: 'pointerdown' | 'pointerup' | 'pointermove',
    point: { clientX: number; clientY: number },
    button: number,
    movement: { x: number; y: number }
  ) {
    let buttons = 0;
    for (const held of this._heldButtons) {
      // MouseEvent.buttons bits: primary 1, secondary 2, auxiliary (middle) 4
      buttons |= held === 0 ? 1 : held === 1 ? 4 : held === 2 ? 2 : 1 << held;
    }
    dispatchPointerEvent(target, type, {
      ...point,
      button,
      buttons,
      movementX: movement.x,
      movementY: movement.y,
      // The mouse is pointer 1 in Chromium
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      ...this.modifiers()
    });
  }

  /** Walks a node to a place or another node with its nav agent, or with one it gets for that long */
  private async walkTo(params: any) {
    await this._started;
    const walker = this.findOneNode(params.node, 'node');
    if (typeof walker === 'string') {
      return { err: walker };
    }
    let goal: Vector3 | SceneNode;
    if (Array.isArray(params.to)) {
      const [x, y, z] = params.to.map(Number);
      if (params.to.length !== 3 || ![x, y, z].every(Number.isFinite)) {
        return { err: '`to` must be a position [x, y, z], or the id or name of a node' };
      }
      goal = new Vector3(x, y, z);
    } else {
      const target = this.findOneNode(params.to, 'to');
      if (typeof target === 'string') {
        return { err: target };
      }
      goal = target;
    }
    if (this._options.mode === 'step') {
      const longest = (MAX_STEP_FRAMES * this._options.fixedDt) / 1000;
      if (Number(params.max_seconds) > longest) {
        return { err: `At most ${longest} seconds per walk; walk a longer way in several calls` };
      }
    }
    return await whileHolding(goal instanceof Vector3 ? [walker] : [walker, goal], () =>
      this.walkHeldTo(walker, goal, params)
    );
  }

  private async walkHeldTo(walker: SceneNode, goal: Vector3 | SceneNode, params: any) {
    const scene = walker.scene;
    const navigation = scene?.navigation;
    if (!navigation || !scene.navMeshVolumes.some((volume) => volume.dynamic || !!volume.navMesh)) {
      return { err: 'The scene has no nav mesh: nav_build, scene_save, then play_start again' };
    }
    const temporary = walker.navAgent ? null : new NavAgent();
    if (temporary) {
      // Which side is its front is not known
      temporary.turnSpeed = 0;
      walker.navAgent = temporary;
    }
    const agent = walker.navAgent!;
    const seq = this._logSeq;
    const startFrame = this._frame;
    const startTime = this._time;
    const maxSeconds = Number(params.max_seconds) > 0 ? Number(params.max_seconds) : DEFAULT_WALK_SECONDS;
    const goalPosition = () => (goal instanceof Vector3 ? goal : goal.getWorldPosition());
    let isStartOn = false;
    let isGoalOn = false;
    const { movesNode } = agent;
    let result: Nullable<NavMoveResult | 'timeout'> = null;
    try {
      if (!agent._isActive) {
        return {
          err: `"${walker.name}" cannot walk: ${agent.enabled ? 'it is hidden' : 'its NavAgent is off'}`
        };
      }
      // What was changed a moment ago may be on the way
      const buildEnd = performance.now() + MAX_BUILD_MS;
      while (navigation.isBuilding && performance.now() < buildEnd) {
        if (this._options.mode === 'step') {
          await this.stepFrames(1, this._options.fixedDt, false);
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      // Asked before it sets out, which is when the way is looked for
      isStartOn = !!navigation.findNearestPoint(walker.getWorldPosition());
      isGoalOn = !!navigation.findNearestPoint(goalPosition());
      agent.movesNode = true;
      const stopDistance = Number(params.stop_distance ?? NaN);
      void agent.moveTo(goal, stopDistance >= 0 ? { stopDistance } : undefined).then((how) => (result = how));
      await yieldTask();
      const waitFor = async (isDone: () => boolean, seconds: number) => {
        const end = this._time + seconds - 1e-6;
        while (!isDone() && this._time < end) {
          if (this._options.mode === 'step') {
            await this.stepFrames(1, this._options.fixedDt, false);
          } else {
            await new Promise<void>((resolve) => setTimeout(resolve, 20));
          }
        }
      };
      await waitFor(() => !!result, maxSeconds);
      if (!result) {
        result = 'timeout';
        agent.stop();
      }
      // Not left hanging on a ladder or in the air
      await waitFor(() => !agent.crossing, LONGEST_CROSSING);
    } finally {
      if (temporary) {
        if (walker.navAgent === temporary) {
          walker.navAgent = null;
        }
      } else {
        agent.movesNode = movesNode;
      }
    }
    const seconds = Number((this._time - startTime).toFixed(3));
    const steppedFrames = this._frame - startFrame;
    const image = params.screenshot ? await this.screenshot() : null;
    const position = walker.getWorldPosition();
    const isGoalLeft = goal instanceof Vector3 || goal.attached;
    let note: Nullable<string> = null;
    if (result === 'timeout') {
      note = `Still on its way after ${maxSeconds} seconds, and stopped there; call again to go on`;
    } else if (result === 'interrupted') {
      note = isGoalLeft
        ? 'A script stopped it or sent it elsewhere on the way'
        : 'What it went after was removed';
    } else if (result === 'blocked') {
      note =
        'It did not get ahead for some seconds: something the nav mesh knows nothing of is in the way, such as an object that moves, or one added later while Dynamic of the volume is off, or the goal is taken';
    } else if (result === 'unreachable') {
      note = !isStartOn
        ? 'It did not stand on a nav mesh when it set out'
        : !isGoalOn
          ? '`to` is not on a nav mesh: off the walkable ground, or too close to a wall or ledge'
          : 'No way leads there; it went as near as it can. nav_query shows where the way ends';
    }
    return {
      ...this.status(),
      result,
      note,
      seconds,
      steppedFrames,
      position: [position.x, position.y, position.z].map((v) => Number(v.toFixed(3))),
      distanceLeft: isGoalLeft ? Number(Vector3.distance(position, goalPosition()).toFixed(3)) : null,
      newErrors: this.errorsSince(seq),
      ...(image ? { width: image.width, height: image.height, dataUrl: image.dataUrl } : {}),
      err: null
    };
  }

  private scenes(): Scene[] {
    const engine = getEngine();
    const scenes: Scene[] = [];
    for (const layer of engine.renderLayers) {
      const renderable = engine.getRenderable(layer);
      if (renderable instanceof Scene && !scenes.includes(renderable)) {
        scenes.push(renderable);
      }
    }
    return scenes;
  }

  /** The nodes of the running scenes with an id or a name */
  private findNodes(ref: string): SceneNode[] {
    const found: SceneNode[] = [];
    for (const scene of this.scenes()) {
      const byId = findMcpNode(scene, ref);
      if (byId) {
        found.push(byId);
        continue;
      }
      scene.rootNode.iterate((node) => {
        if (node.name === ref) {
          found.push(node);
        }
        return false;
      });
    }
    return found;
  }

  /** The only node with an id or a name, or what is wrong with it */
  private findOneNode(ref: unknown, param: string): SceneNode | string {
    if (typeof ref !== 'string' || !ref) {
      return `play_walk_to requires \`${param}\`, the id or name of a node${param === 'to' ? ', or a position [x, y, z]' : ''}`;
    }
    const found = this.findNodes(ref);
    return found.length === 1
      ? found[0]
      : found.length === 0
        ? `The running scene has no node "${ref}"`
        : `${found.length} nodes are named "${ref}"; use the id of one of them, which play_query lists`;
  }

  private describeNode(node: SceneNode, propertyNames: string[]) {
    const world = node.worldMatrix;
    const worldScale = new Vector3();
    const worldRotation = new Quaternion();
    const worldPosition = new Vector3();
    world.decompose(worldScale, worldRotation, worldPosition);
    // Nodes face -Z
    const forward = worldRotation.transform(new Vector3(0, 0, -1));
    const round = (v: number) => Number(v.toFixed(5));
    const info: Record<string, unknown> = {
      id: mcpNodeId(node),
      name: node.name,
      nodeClass: getNodeClassName(node),
      position: [node.position.x, node.position.y, node.position.z].map(round),
      rotation: [node.rotation.x, node.rotation.y, node.rotation.z, node.rotation.w].map(round),
      scale: [node.scale.x, node.scale.y, node.scale.z].map(round),
      worldPosition: [worldPosition.x, worldPosition.y, worldPosition.z].map(round),
      worldRotation: [worldRotation.x, worldRotation.y, worldRotation.z, worldRotation.w].map(round),
      worldForward: [forward.x, forward.y, forward.z].map(round),
      hidden: node.hidden,
      parentId: node.parent && node.parent.parent ? mcpNodeId(node.parent) : null
    };
    if (propertyNames.length > 0) {
      const props = getObjectEditableProperties(node);
      const values: Record<string, unknown> = {};
      for (const name of propertyNames) {
        const prop = props.find((item: any) => item.name === name);
        if (!prop) {
          values[name] = { err: `Unknown property "${name}"; node_get_property_list lists them` };
          continue;
        }
        const serialized = serializeEditablePropertyValue(prop, node);
        values[name] = serialized.err ? { err: serialized.err } : serialized.value;
      }
      info.properties = values;
    }
    return info;
  }

  private query(params: any) {
    const ui = queryUI(params.ui);
    const scenes = this.scenes();
    const onlyUI = !!ui && params.nodes === undefined;
    if (scenes.length === 0 || onlyUI) {
      return {
        nodes: [],
        frame: this._frame,
        time: Number(this._time.toFixed(6)),
        ...ui,
        err: onlyUI ? null : 'No scene is running'
      };
    }
    const propertyNames: string[] = Array.isArray(params.properties)
      ? params.properties.filter((name: unknown) => typeof name === 'string')
      : [];
    const wanted: string[] = Array.isArray(params.nodes)
      ? params.nodes.filter((item: unknown) => typeof item === 'string' && item)
      : [];
    const nodes: Record<string, unknown>[] = [];
    const missing: string[] = [];
    let truncated = false;
    if (wanted.length === 0) {
      // Every named node, as an overview of what runs
      for (const scene of scenes) {
        scene.rootNode.iterate((node) => {
          if (node !== scene.rootNode && node.name) {
            if (nodes.length >= MAX_QUERY_NODES) {
              truncated = true;
              return true;
            }
            nodes.push(this.describeNode(node, propertyNames));
          }
          return false;
        });
      }
    } else {
      for (const item of wanted) {
        const found = this.findNodes(item);
        if (found.length === 0) {
          missing.push(item);
        }
        for (const node of found) {
          if (nodes.length >= MAX_QUERY_NODES) {
            truncated = true;
            break;
          }
          nodes.push({ query: item, ...this.describeNode(node, propertyNames) });
        }
      }
    }
    return {
      frame: this._frame,
      time: Number(this._time.toFixed(6)),
      nodes,
      missing,
      truncated,
      ...ui,
      err: null
    };
  }
}

/**
 * Starts the play session of this page: runs the startup scene and serves the play tools over the
 * bridge until the window closes.
 */
export function runPlaySession(
  app: Application,
  options: PlaySessionOptions,
  scene: string,
  startupScript: string
) {
  const session = new PlaySession(app, options, scene, startupScript);
  let ws: Nullable<WebSocket> = null;
  let closed = false;
  const connect = () => {
    if (closed) {
      return;
    }
    ws = new WebSocket(`ws://127.0.0.1:${options.port}/editor-mcp`);
    ws.addEventListener('open', () => {
      ws?.send(
        JSON.stringify({ type: 'hello', role: 'play', token: options.token, href: window.location.href })
      );
    });
    ws.addEventListener('message', (event) => {
      const socket = ws;
      let req: BridgeRequest;
      try {
        req = JSON.parse(String(event.data));
      } catch {
        return;
      }
      session.handle(req.method, req.params ?? {}).then(
        (result) => socket?.send(JSON.stringify({ id: req.id, result: encodeBridgeResult(result) })),
        (err) =>
          socket?.send(
            JSON.stringify({
              id: req.id,
              error: { message: err instanceof Error ? err.message : String(err) }
            })
          )
      );
    });
    ws.addEventListener('close', () => {
      ws = null;
      window.setTimeout(connect, 1000);
    });
  };
  window.addEventListener('beforeunload', () => {
    closed = true;
    ws?.close();
  });
  connect();
}
