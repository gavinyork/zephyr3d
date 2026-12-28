/**
 * scene_capture_view of the editor MCP bridge: the scene rendered into an image from the editor
 * camera or from given poses, without the editor panels, gizmos and grid or the helpers drawn for
 * lights and cameras, and without moving the editor camera.
 *
 * Each view gets a camera of its own with the settings of the editor camera, which renders into an
 * offscreen target for a few frames along with the editor so that temporal effects settle (a new
 * camera starts its auto exposure fully adapted) and is read back after the last.
 */
import type { Nullable } from '@zephyr3d/base';
import {
  Matrix4x4,
  Quaternion,
  Vector3,
  degree2radian,
  radian2degree,
  releaseObject,
  retainObject
} from '@zephyr3d/base';
import type { FrameBuffer, Texture2D } from '@zephyr3d/device';
import type { Camera, Scene } from '@zephyr3d/scene';
import { OrthoCamera, PerspectiveCamera, SceneNode, getDevice, getEngine } from '@zephyr3d/scene';
import { createPropertyValueBuffer } from './mcppropertyupdates';
import { isEditorProxyNode } from './proxy';

/** Registers a function the scene view calls once per frame after drawing the scene until it returns true */
export type FrameRenderHookRegistrar = (hook: () => boolean) => void;

type CaptureView = {
  position: Vector3;
  rotation: Quaternion;
  fovY: Nullable<number>;
};

type CapturedView = {
  position: number[];
  forward: number[];
  fov: Nullable<number>;
  width: number;
  height: number;
  data_url: string;
};

const MAX_SIZE = 2048;
const MAX_VIEWS = 8;
const DEFAULT_WARMUP_FRAMES = 8;

function readVec3(value: unknown, name: string): { value: Nullable<Vector3>; err: Nullable<string> } {
  if (value === undefined || value === null) {
    return { value: null, err: null };
  }
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    value.some((v) => typeof v !== 'number' || !isFinite(v))
  ) {
    return { value: null, err: `${name} must be an array of 3 finite numbers` };
  }
  return { value: new Vector3(value[0], value[1], value[2]), err: null };
}

/** The pose of one view: the editor camera's, with position, target and fov overriding parts of it */
function resolveView(
  raw: any,
  editorCamera: Camera,
  index: number
): { view: Nullable<CaptureView>; err: Nullable<string> } {
  const label = index >= 0 ? `views[${index}]` : 'view';
  const position = readVec3(raw?.position, `${label}.position`);
  const target = readVec3(raw?.target, `${label}.target`);
  const up = readVec3(raw?.up, `${label}.up`);
  const err = position.err ?? target.err ?? up.err;
  if (err) {
    return { view: null, err };
  }
  const worldScale = new Vector3();
  const worldRotation = new Quaternion();
  const worldPosition = new Vector3();
  editorCamera.worldMatrix.decompose(worldScale, worldRotation, worldPosition);
  const eye = position.value ?? worldPosition;
  let rotation = worldRotation;
  if (target.value) {
    const upVector = up.value ?? new Vector3(0, 1, 0);
    const dir = Vector3.sub(target.value, eye, new Vector3());
    if (dir.magnitude < 1e-6) {
      return { view: null, err: `${label}.target must differ from the camera position` };
    }
    if (Vector3.cross(dir, upVector, new Vector3()).magnitude < 1e-6 * dir.magnitude) {
      return { view: null, err: `${label}: the view direction is parallel to up; pass another up` };
    }
    const scale = new Vector3();
    rotation = new Quaternion();
    Matrix4x4.lookAt(eye, target.value, upVector).decompose(scale, rotation, new Vector3());
  }
  let fovY: Nullable<number> = null;
  if (raw?.fov !== undefined && raw?.fov !== null) {
    const fov = Number(raw.fov);
    if (!(fov > 1 && fov < 179)) {
      return {
        view: null,
        err: `${label}.fov must be a vertical field of view in degrees between 1 and 179`
      };
    }
    fovY = degree2radian(fov);
  }
  return { view: { position: new Vector3(eye), rotation, fovY }, err: null };
}

/**
 * A camera of the editor camera's class with its settings: every property its class adds over a
 * plain node (projection, exposure, post effects), detached from the scene graph.
 */
function createCaptureCamera(scene: Scene, editorCamera: Camera): Camera {
  const camera: Camera =
    editorCamera instanceof OrthoCamera ? new OrthoCamera(scene) : new PerspectiveCamera(scene);
  // Rendered without being part of the scene, like the cameras of shadow maps. A node is held by its
  // parent: held here instead, or taking it out would dispose of it with the next frame
  retainObject(camera);
  camera.parent = null;
  const manager = getEngine().resourceManager;
  const nodeProps = new Set(
    manager.getAllPropertiesByClass(manager.getClassByConstructor(SceneNode)!).map((prop) => prop.name)
  );
  const props = manager
    .getAllPropertiesByClass(manager.getClassByObject(editorCamera)!)
    .filter((prop) => !nodeProps.has(prop.name) && prop.get && prop.set && prop.type !== 'object_array')
    .sort((a, b) => (a.phase ?? 0) - (b.phase ?? 0));
  for (const prop of props) {
    try {
      const value = createPropertyValueBuffer();
      prop.get!.call(editorCamera, value);
      void prop.set!.call(camera, value);
    } catch {
      // A setting the capture camera cannot take keeps its default
    }
  }
  return camera;
}

/** One view rendered for `warmup` frames and read back after the last */
class ViewCaptureJob {
  private readonly _camera: Camera;
  private readonly _framebuffer: FrameBuffer;
  private readonly _color: Texture2D;
  private readonly _depth: Texture2D;
  private _frames = 0;
  private _readback: Nullable<Promise<Uint8Array>> = null;
  constructor(
    private readonly _scene: Scene,
    editorCamera: Camera,
    readonly view: CaptureView,
    readonly width: number,
    readonly height: number,
    private readonly _warmup: number
  ) {
    const device = getDevice();
    this._camera = createCaptureCamera(_scene, editorCamera);
    this._camera.position.set(view.position);
    this._camera.rotation.set(view.rotation);
    this._camera.scale.setXYZ(1, 1, 1);
    if (this._camera instanceof PerspectiveCamera) {
      this._camera.autoAspect = false;
      this._camera.aspect = width / height;
      if (view.fovY !== null) {
        this._camera.fovY = view.fovY;
      }
    }
    // The whole target, not the letterboxed part that screen settings would fit the design size in
    this._camera.adapted = false;
    this._camera.viewport = null;
    this._camera.scissor = null;
    // Writes of the linear output into an sRGB target come out encoded as the screen shows them
    this._color = device.createTexture2D('rgba8unorm-srgb', width, height, { mipmapping: false })!;
    this._depth = device.createTexture2D('d24s8', width, height)!;
    this._framebuffer = device.createFrameBuffer([this._color], this._depth);
  }
  get frames() {
    return this._frames;
  }
  get fovDegrees() {
    return this._camera instanceof PerspectiveCamera ? radian2degree(this._camera.fovY) : null;
  }
  get readback() {
    return this._readback;
  }
  /** Draws the view once; after the last frame starts the readback. Returns true when done */
  renderFrame(): boolean {
    const device = getDevice();
    // The helpers the editor draws for lights and cameras are scene nodes: hidden for this draw
    const proxies: { node: SceneNode; state: SceneNode['showState'] }[] = [];
    this._scene.rootNode.iterate((node) => {
      if (isEditorProxyNode(node) && node.showState !== 'hidden') {
        proxies.push({ node, state: node.showState });
        node.showState = 'hidden';
      }
      return false;
    });
    try {
      device.pushDeviceStates();
      device.setFramebuffer(this._framebuffer);
      this._camera.render(this._scene);
    } finally {
      device.popDeviceStates();
      for (const { node, state } of proxies) {
        node.showState = state;
      }
    }
    this._frames++;
    if (this._frames <= this._warmup) {
      return false;
    }
    const pixels = new Uint8Array(this.width * this.height * 4);
    this._readback = this._color.readPixels(0, 0, this.width, this.height, 0, 0, pixels).then(() => pixels);
    return true;
  }
  dispose() {
    this._framebuffer.dispose();
    this._color.dispose();
    this._depth.dispose();
    releaseObject(this._camera);
  }
}

/** A canvas with the pixels read from a render target */
export function pixelsToCanvas(pixels: Uint8Array, width: number, height: number) {
  const rows = new Uint8ClampedArray(width * height * 4);
  // Render targets hold the image bottom row first on every backend (WebGPU draws them flipped to
  // match WebGL), and images go top row first
  const stride = width * 4;
  for (let y = 0; y < height; y++) {
    const src = (height - 1 - y) * stride;
    rows.set(pixels.subarray(src, src + stride), y * stride);
  }
  for (let i = 3; i < rows.length; i += 4) {
    rows[i] = 255;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d')!.putImageData(new ImageData(rows, width, height), 0, 0);
  return canvas;
}

function encodeImage(pixels: Uint8Array, width: number, height: number, mimeType: string, quality?: number) {
  return pixelsToCanvas(pixels, width, height).toDataURL(mimeType, quality);
}

function round(value: number) {
  return Math.round(value * 1000) / 1000;
}

/**
 * Renders the views of a scene_capture_view call one after another, each for its warm-up frames,
 * and resolves to their images.
 */
export async function captureSceneViews(
  scene: Nullable<Scene>,
  editorCamera: Nullable<Camera>,
  addFrameRenderHook: Nullable<FrameRenderHookRegistrar>,
  params: any
): Promise<{ views: Nullable<CapturedView[]>; err: Nullable<string> }> {
  if (!scene || !editorCamera || !addFrameRenderHook) {
    return {
      views: null,
      err: 'No scene is currently opened in the scene editor; create or open a scene first'
    };
  }
  const rawViews: any[] =
    Array.isArray(params?.views) && params.views.length > 0 ? params.views : [params ?? {}];
  if (rawViews.length > MAX_VIEWS) {
    return { views: null, err: `At most ${MAX_VIEWS} views per call` };
  }
  const views: CaptureView[] = [];
  for (let i = 0; i < rawViews.length; i++) {
    const resolved = resolveView(rawViews[i], editorCamera, Array.isArray(params?.views) ? i : -1);
    if (resolved.err) {
      return { views: null, err: resolved.err };
    }
    views.push(resolved.view!);
  }
  const device = getDevice();
  const viewport = editorCamera.viewport;
  let width = Number(params?.width);
  let height = Number(params?.height);
  if (!(width > 0) || !(height > 0)) {
    const vw = viewport ? device.screenXToDevice(viewport[2]) : device.getDrawingBufferWidth();
    const vh = viewport ? device.screenYToDevice(viewport[3]) : device.getDrawingBufferHeight();
    const aspect = vw > 0 && vh > 0 ? vw / vh : 16 / 9;
    if (width > 0) {
      height = width / aspect;
    } else if (height > 0) {
      width = height * aspect;
    } else {
      width = vw > 0 ? vw : 1280;
      height = vh > 0 ? vh : 720;
    }
  }
  const fit = Math.min(1, MAX_SIZE / width, MAX_SIZE / height);
  width = Math.max(16, Math.round(width * fit));
  height = Math.max(16, Math.round(height * fit));
  const warmupValue = Number(params?.warmup_frames);
  const warmup = Number.isFinite(warmupValue)
    ? Math.min(120, Math.max(0, Math.floor(warmupValue)))
    : DEFAULT_WARMUP_FRAMES;
  const mimeType = params?.mime_type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
  const quality = typeof params?.quality === 'number' ? params.quality : undefined;
  const timeoutValue = Number(params?.timeout_ms);
  const deadline = performance.now() + (timeoutValue > 0 ? timeoutValue : 60000);
  const results: CapturedView[] = [];
  for (const view of views) {
    const job = new ViewCaptureJob(scene, editorCamera, view, width, height, warmup);
    let finished = false;
    let timer = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = window.setTimeout(
          () =>
            reject(
              new Error(
                `the view was not rendered within the time limit (${job.frames} of ${warmup + 1} frames drawn); the scene editor draws views only while it is the active module`
              )
            ),
          Math.max(0, deadline - performance.now())
        );
        addFrameRenderHook(() => {
          if (finished) {
            return true;
          }
          try {
            if (job.renderFrame()) {
              resolve();
              return true;
            }
            return false;
          } catch (err) {
            reject(err);
            return true;
          }
        });
      });
      const pixels = await job.readback!;
      const forward = view.rotation.transform(new Vector3(0, 0, -1));
      results.push({
        position: [view.position.x, view.position.y, view.position.z].map(round),
        forward: [forward.x, forward.y, forward.z].map(round),
        fov: job.fovDegrees === null ? null : round(job.fovDegrees),
        width,
        height,
        data_url: encodeImage(pixels, width, height, mimeType, quality)
      });
    } catch (err) {
      return { views: null, err: `Capture failed: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      finished = true;
      window.clearTimeout(timer);
      job.dispose();
    }
  }
  return { views: results, err: null };
}
