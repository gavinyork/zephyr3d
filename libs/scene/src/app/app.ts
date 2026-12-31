import type { Nullable, RequireOptionals, VFS } from '@zephyr3d/base';
import { Observable, flushPendingDisposals } from '@zephyr3d/base';
import type { AbstractDevice, DeviceBackend, DeviceProfile } from '@zephyr3d/device';
import { InputManager } from './inputmgr';
import { Engine } from './engine';
import { getApp, setApp } from './api';
import { DebugOverlay } from './debugoverlay';
import type { ScreenConfig } from './screen';
import type { AudioOptions } from '../audio/types';

type appEventMap = {
  /**
   * Emitted when the drawing surface (canvas/device) is resized.
   *
   * @param width - New drawable width in device pixels.
   * @param height - New drawable height in device pixels.
   */
  resize: [width: number, height: number];
  /**
   * Emitted every frame with timing information.
   *
   * @param deltaTimeMs - Elapsed time since last frame in milliseconds.
   * @param elapsedTimeMs - Elapsed time since app start in milliseconds.
   */
  tick: [deltaTimeMs: number, elapsedTimeMs: number];
  /** Pointer/mouse and keyboard input events forwarded by the Application. */
  click: [evt: PointerEvent];
  dblclick: [evt: PointerEvent];
  pointerdown: [evt: PointerEvent];
  pointerup: [evt: PointerEvent];
  pointermove: [evt: PointerEvent];
  pointercancel: [evt: PointerEvent];
  pointerenter: [evt: PointerEvent];
  pointerleave: [evt: PointerEvent];
  pointerover: [evt: PointerEvent];
  pointerout: [evt: PointerEvent];
  wheel: [evt: WheelEvent];
  keydown: [evt: KeyboardEvent];
  keyup: [evt: KeyboardEvent];
  keypress: [evt: KeyboardEvent];
  drag: [evt: DragEvent];
  dragenter: [evt: DragEvent];
  dragleave: [evt: DragEvent];
  dragover: [evt: DragEvent];
  dragstart: [evt: DragEvent];
  dragend: [evt: DragEvent];
  drop: [evt: DragEvent];
};

/**
 * Application editor/runtime mode.
 *
 * @public
 */
export type EditorMode = 'editor' | 'editor-preview' | 'none';

/**
 * Options for Application.
 *
 * @public
 */
export interface AppOptions {
  /**
   * Target canvas element to attach the rendering device to.
   */
  canvas: HTMLCanvasElement;
  /**
   * Device backend implementation to use for GPU creation (e.g., WebGL/WebGPU backend).
   */
  backend: DeviceBackend;
  /**
   * Whether to enable multi-sample anti-aliasing (MSAA) if supported by the backend.
   * Defaults to false.
   */
  enableMSAA?: boolean;
  /**
   * Device pixel ratio used when creating the device. Defaults to `window.devicePixelRatio` or `1`.
   */
  pixelRatio?: number;
  /**
   * Restricts the device to the features and limits of another device, so the engine takes the
   * paths it takes there, e.g. to record the pipelines of another browser. None by default.
   */
  deviceProfile?: Nullable<DeviceProfile>;
}

/**
 * Creation options for Application.
 *
 * Provides the canvas, device backend, and optional runtime and device configuration.
 * @public
 */
export interface AppCreationOptions extends AppOptions {
  /**
   * Options for the runtime scripting system.
   */
  runtimeOptions?: {
    /**
     * Virtual file system used to load scripts. Defaults to HttpFS at '.' if not provided.
     */
    VFS?: VFS;
    /**
     * Root directory for script files. Defaults to '/'.
     */
    scriptsRoot?: string;
    /**
     * Whether the application is running in editor mode. Should be true for user applications.
     */
    editorMode?: EditorMode;
    /**
     * Whether the runtime scripting system is enabled. Should be true for user applications.
     */
    enabled?: boolean;
    /**
     * Screen configuration
     */
    screen?: ScreenConfig;
    /**
     * Hotkey for toggling the debug overlay.
     */
    debugOverlayHotkey?: string;
    /**
     * Settings of the audio output, see {@link Engine.audio}.
     */
    audio?: AudioOptions;
  };
}

/**
 * Log severity levels.
 * @public
 */
export type LogMode = 'info' | 'warn' | 'error' | 'debug';

/**
 * Application
 *
 * Entry-point and lifecycle coordinator for the engine. Responsible for:
 * - Creating and owning the rendering device from a chosen backend.
 * - Managing the per-frame loop, including timing and viewport setup.
 * - Forwarding device/DOM input events via an observable event map.
 * - Hosting the runtime scripting system and input manager.
 *
 * Singleton:
 * - Only one instance may exist at a time. Access via `{@link getApp}`.
 *
 * Events:
 * - See `appEventMap` for all emitted events (resize, tick, pointer/keyboard/drag).
 *
 * Usage:
 * - Construct with `AppOptions`, await `ready()`, then call `run()` to start the loop.
 *
 * @public
 */
export class Application extends Observable<appEventMap> {
  private readonly _options: RequireOptionals<AppOptions>;
  private _device: Nullable<AbstractDevice>;
  private _debugOverlay: Nullable<DebugOverlay>;
  private _debugOverlayHotkey: string | null;
  private readonly _inputManager: InputManager;
  private readonly _engine: Engine;
  private readonly _editorMode: EditorMode;
  private _ready: boolean;
  private _frameWaiters: (() => void)[];
  /**
   * Construct the Application singleton with the provided options.
   *
   * Throws if an instance already exists.
   *
   * @param opt - Application creation options (canvas, backend, and optional runtime/device settings).
   */
  constructor(opt: AppCreationOptions) {
    super();
    if (getApp()) {
      throw new Error('It is not allowed to have multiple Application instances');
    }
    setApp(this);

    this._options = {
      backend: opt.backend,
      enableMSAA: opt.enableMSAA ?? false,
      pixelRatio: opt.pixelRatio ?? window.devicePixelRatio ?? 1,
      canvas: opt.canvas,
      deviceProfile: opt.deviceProfile ?? null
    };
    this._inputManager = new InputManager(this);
    this._engine = new Engine(
      opt.runtimeOptions?.VFS,
      opt.runtimeOptions?.scriptsRoot,
      opt.runtimeOptions?.enabled
    );
    if (opt.runtimeOptions?.screen) {
      this._engine.screen.config = opt.runtimeOptions.screen;
    }
    this._editorMode = opt.runtimeOptions?.editorMode ?? 'none';
    // The editor starts its audio output only once something plays
    this._engine.audio._configure(opt.runtimeOptions?.audio, this._editorMode === 'editor');
    this._device = null;
    this._ready = false;
    this._frameWaiters = [];
    this._debugOverlay = null;
    this._debugOverlayHotkey =
      opt.runtimeOptions?.debugOverlayHotkey ?? this.getCmdLine('debugOverlayHotkey');
  }
  /**
   * Editor mode
   */
  get editorMode() {
    return this._editorMode;
  }
  /**
   * The input manager instance handling pointer/keyboard event routing.
   */
  get inputManager() {
    return this._inputManager;
  }
  /**
   * Get the instanceof {@link Engine}.
   */
  get engine() {
    return this._engine;
  }
  /**
   * The (sanitized) options used to create this application.
   *
   * Note: Defaults are applied for `enableMSAA` and `pixelRatio` if omitted.
   */
  get options() {
    return this._options;
  }
  /**
   * The initialized rendering device.
   *
   * Available after `await ready()`.
   */
  get device() {
    return this._device!;
  }
  /**
   * Convenience accessor for the device type name provided by the backend.
   */
  get deviceType() {
    return this._options.backend.typeName();
  }
  /**
   * Get a command line parameter from the URL query string.
   *
   * @remarks
   * Returns the value of the first occurrence of the parameter with the given name,
   * or null if not present. Use this to configure runtime behavior via URL parameters.
   * @param name - The name of the query parameter to retrieve.
   * @returns The value of the query parameter, or null if not present.
   */
  getCmdLine(name: string): string | null {
    return new URL(window.location.toString()).searchParams.get(name);
  }
  /**
   * Set keyboard focus to the device's canvas element.
   */
  focus() {
    this._device!.canvas.focus();
  }
  /**
   * Initialize the rendering device and start input processing.
   *
   * @throws If device creation fails.
   */
  async ready() {
    if (!this._ready) {
      this._device = await this._options.backend.createDevice(this._options.canvas, {
        dpr: this._options.pixelRatio,
        msaa: !!this._options.enableMSAA,
        profile: this._options.deviceProfile ?? undefined
      });
      if (!this._device) {
        throw new Error('App.init(): create device failed');
      }
      this._device.canvas.focus();
      await this._engine.init();
      this._inputManager.start();
      this._device.on('resize', (width, height) => {
        this._engine.screen.resolveViewport();
        this.dispatchEvent('resize', width, height);
      });
      if (this._debugOverlayHotkey) {
        this.on('keyup', (evt) => {
          if (evt.key === this._debugOverlayHotkey) {
            if (!this._debugOverlay) {
              this._debugOverlay = new DebugOverlay(this._device!.canvas);
            }
            this._debugOverlay!.visible = !this._debugOverlay!.visible;
          }
        });
      }
      this._ready = true;
    }
  }
  /**
   * Render a single frame.
   *
   * Steps:
   * - Flushes pending disposals from the previous frame.
   * - Clears device state (framebuffer, viewport, scissor).
   * - Queries frame timing from the device (`elapsedFrame`, `elapsedOverall`).
   * - Starts a new input frame: input state, gamepads and action maps.
   * - Updates the runtime manager (scripting/behaviors).
   * - Emits `tick` with delta/elapsed times.
   *
   * Safe to call manually; also used by the run loop.
   */
  frame() {
    // Processes all pending disposals from the previous frame.
    flushPendingDisposals();
    if (this._ready) {
      this.device.setFramebuffer(null);
      this.device.setViewport(null);
      this.device.setScissor(null);
      const dt = this.device.frameInfo.elapsedFrame;
      const elapsed = this.device.frameInfo.elapsedOverall;
      this._inputManager._beginFrame(dt * 0.001);
      this.dispatchEvent('tick', dt, elapsed);
      this._engine.update(dt * 0.001, elapsed * 0.001);
      this._debugOverlay?.update(dt * 0.001);
      this._engine.render();
      this._engine.audio._update(dt * 0.001);
      if (this._frameWaiters.length > 0) {
        // Resolution callbacks run as microtasks, after the caller's endFrame()
        const waiters = this._frameWaiters;
        this._frameWaiters = [];
        waiters.forEach((resolve) => resolve());
      }
    }
  }
  /**
   * Waits for the next frame to be rendered.
   *
   * @remarks
   * Resolves once the next call to {@link Application.frame} has rendered every
   * active layer and the frame has been ended, so what was set up before calling
   * this is on screen when the promise settles. Use it to hide a loading overlay
   * only after the first frame of a scene has been drawn.
   *
   * Never resolves while no frame is rendered (run loop not started, or the
   * device skips frames because the rendering context is lost).
   */
  nextFrame(): Promise<void> {
    return new Promise((resolve) => {
      this._frameWaiters.push(resolve);
    });
  }
  /**
   * Advances exactly one frame outside the run loop.
   *
   * @remarks
   * Uses the same `beginFrame()`/`frame()`/`endFrame()` sequence as the run
   * loop, so per-frame non-idempotent state (history buffer ping-pong, frame
   * counter, motion vector matrices) advances exactly once. Must not be called
   * while the run loop started by {@link Application.run} is active.
   *
   * @returns true if the frame was rendered; false if the device skipped it
   * (e.g. the rendering context is lost).
   */
  stepFrame(): boolean {
    if (this.device.isRendering) {
      console.error('Application.stepFrame(): can not be called while the run loop is active');
      return false;
    }
    if (this.device.beginFrame()) {
      this.frame();
      this.device.endFrame();
      return true;
    }
    return false;
  }
  /**
   * Start the application's render loop.
   *
   * Uses the device's internal scheduling (`device.runLoop`) to repeatedly call `frame()`.
   */
  run() {
    this.device.runLoop(() => {
      this.frame();
    });
  }
  /**
   * Stop the application's render loop.
   *
   * Uses `device.exitLoop()` to end the scheduling started by `run()`.
   */
  stop() {
    this.device.exitLoop();
  }
}
