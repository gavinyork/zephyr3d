import type { PerspectiveCamera, Scene } from '@zephyr3d/scene';
import type { FrameBuffer, TimestampQueryStatus } from '@zephyr3d/device';

/** Backends the harness can drive. Extend alongside playwright.config.ts. */
export type BackendId = 'webgl2' | 'webgpu';

/** What a scene is handed to build itself into. */
export interface SceneContext {
  scene: Scene;
  camera: PerspectiveCamera;
  /** Edge length of the offscreen capture framebuffer, in pixels. */
  size: number;
  backend: BackendId;
}

/** Per-scene comparison tolerance. Omitted fields fall back to the defaults in tests/compare.ts. */
export interface Tolerance {
  /**
   * Per-pixel perceptual tolerance handed to pixelmatch (0..1). Lower is
   * stricter. Raise only for scenes with genuine rasterisation noise.
   */
  threshold?: number;
  /** Fraction of pixels allowed to differ before the scene fails (0..1). */
  maxDiffPixelRatio?: number;
}

/**
 * One regression scene.
 *
 * Scenes must be pure functions of their setup: no wall-clock time, no
 * `Math.random()`, no unawaited asset loads. The harness enforces a fixed
 * timestep and a fixed frame count, but it cannot enforce these.
 */
export interface VisualScene {
  /** Stable identifier. Doubles as the baseline filename, so renaming orphans a baseline. */
  name: string;
  /** One-line note on what regressing this scene would mean. */
  description: string;
  /**
   * Frames to step before capturing. Keep at 1 unless the feature under test
   * accumulates across frames (TAA, SSR/SSGI history, motion vectors), in which
   * case the count is part of what is being pinned.
   */
  frames?: number;
  /** Return false to skip this scene on a backend that cannot run it. */
  supports?: (backend: BackendId) => boolean;
  /** Build the scene. Must await every asset it needs. */
  setup: (ctx: SceneContext) => void | Promise<void>;
  /**
   * Called before each of the `frames` steps, with the zero-based frame index.
   *
   * For features whose whole point is that the view changes between frames -
   * reprojection of any kind - a scene that only builds itself once cannot tell
   * a working implementation from one that silently falls back to the current
   * frame. Moving the camera here is what puts those paths under the baseline.
   *
   * Must be a pure function of the frame index, for the same reason `setup` must
   * be pure: the harness replays scenes in arbitrary order.
   */
  onFrame?: (ctx: SceneContext, frame: number) => void;
  /**
   * Called after each frame was rendered, to draw over it into the capture framebuffer. The engine
   * draws user interfaces to the screen, which is not captured.
   */
  overlay?: (target: FrameBuffer) => void;
  tolerance?: Tolerance;
  /**
   * Set to false for a scene whose output is known to vary from run to run.
   *
   * Such a scene can never be pinned by an exact pixel digest, so a digest miss
   * is expected rather than suspicious: it is compared against its reference
   * image by tolerance on every run and reported separately. Requires a comment
   * in the scene saying why, and is not a substitute for fixing the
   * nondeterminism.
   */
  deterministic?: boolean;
}

/** Result of a single scene capture, as handed back to the Playwright runner. */
export interface CaptureResult {
  name: string;
  width: number;
  height: number;
  /** Base64 RGBA8, row 0 = top. Base64 rather than an array to keep the CDP payload small. */
  rgbaBase64: string;
  frames: number;
  tolerance?: Tolerance;
  deterministic?: boolean;
  /** Per-frame GPU scene render duration, available only with the profile=1 query flag. */
  gpuTimingMs?: { frame: number; status: TimestampQueryStatus; durationMs: number }[];
  /** Device texture/buffer memory usage in bytes after the capture, when profiling. */
  videoMemoryUsage?: number;
}
