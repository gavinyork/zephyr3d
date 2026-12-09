import type { Nullable } from '@zephyr3d/base';
import { DEPTH_CLEAR_VALUE, Matrix4x4, Vector3, Vector4 } from '@zephyr3d/base';
import type { DrawContext } from './drawable';
import type { RenderQueue } from './render_queue';
import { type ObjectVisibilityStats, type PickResult, Camera } from '../camera';
import type { Drawable } from './drawable';
import { ObjectColorPass } from './objectcolorpass';

const _pickCamera = new Camera(null);
const _objectColorPass = new ObjectColorPass();

/**
 * Drawables of a render queue with the level of detail each was culled at, batched instances one
 * by one
 */
function collectQueueDrawables(renderQueue: RenderQueue) {
  const drawn = new Map<Drawable, number>();
  const items = renderQueue.itemList;
  if (!items) {
    return drawn;
  }
  for (const bundle of [items.opaque, items.transmission, items.transparent, items.transmission_trans]) {
    // Bundles of kinds the queue holds nothing of are absent
    if (!bundle) {
      continue;
    }
    for (const info of [...bundle.lit, ...bundle.unlit]) {
      for (const list of [info.itemList, info.skinItemList, info.morphItemList, info.skinAndMorphItemList]) {
        for (const item of list) {
          drawn.set(item.drawable, item.lod ?? 0);
        }
      }
      for (const key in info.instanceList) {
        for (const drawable of info.instanceList[key]) {
          drawn.set(drawable, info.instanceLods[key] ?? 0);
        }
      }
    }
  }
  return drawn;
}

/** Triangles of a drawable at a level of detail, 0 for other than triangle lists */
function countTriangles(drawable: Drawable, lod: number) {
  const primitive = drawable.getPrimitive();
  if (!primitive || primitive.primitiveType !== 'triangle-list') {
    return 0;
  }
  return Math.floor(primitive.getLodRange(lod)[1] / 3);
}

/**
 * Draws the object ids of what the camera culls at its render size and reads them back, for
 * {@link Camera.measureVisibilityAsync}.
 * @internal
 */
export function renderObjectVisibility(
  ctx: DrawContext,
  resolve: (result: Nullable<ObjectVisibilityStats>) => void
): void {
  const camera = ctx.camera;
  const width = ctx.renderWidth;
  const height = ctx.renderHeight;
  ctx.renderPass = _objectColorPass;
  ctx.device.pushDeviceStates();
  const fb = ctx.device.pool.fetchTemporalFramebuffer(
    false,
    width,
    height,
    ['rgba8unorm', 'rgba32f'],
    ctx.depthFormat,
    false
  );
  let drawn: Map<Drawable, number>;
  let getDrawableByColor: (c: Uint8Array<ArrayBuffer>) => Nullable<Drawable>;
  try {
    ctx.device.setFramebuffer(fb);
    ctx.device.setViewport(null);
    ctx.device.setScissor(null);
    _objectColorPass.clearColor = Vector4.zero();
    _objectColorPass.clearDepth = DEPTH_CLEAR_VALUE;
    // Culled while the measurement is still pending, so the queue registers the object colors
    const rq = _objectColorPass.cullScene(ctx, camera);
    camera.markVisibilityIssued();
    _objectColorPass.render(ctx, camera, null, rq);
    drawn = collectQueueDrawables(rq);
    getDrawableByColor = rq.createObjectColorLookupSnapshot();
    rq.dispose();
  } catch (err) {
    // A measurement that failed is reported, not left pending
    console.error('Camera.measureVisibilityAsync():', err);
    camera.markVisibilityIssued();
    ctx.device.popDeviceStates();
    ctx.device.pool.releaseFrameBuffer(fb);
    resolve(null);
    return;
  }
  ctx.device.popDeviceStates();
  const pixels = new Uint8Array(width * height * 4);
  const device = ctx.device;
  fb.getColorAttachments()[0]
    .readPixels(0, 0, width, height, 0, 0, pixels)
    .then(() => {
      // Distinct ids first: the lookup is a map search per call
      const ids = new Set<number>();
      const view = new DataView(pixels.buffer);
      for (let i = 0; i < pixels.length; i += 4) {
        const id = view.getUint32(i, false);
        if (id !== 0) {
          ids.add(id);
        }
      }
      const visible = new Set<Drawable>();
      const color = new Uint8Array(4);
      for (const id of ids) {
        new DataView(color.buffer).setUint32(0, id, false);
        const drawable = getDrawableByColor(color);
        if (drawable) {
          visible.add(drawable);
        }
      }
      let drawnTriangles = 0;
      let visibleDrawables = 0;
      let visibleTriangles = 0;
      const hiddenByNode = new Map<string, { triangles: number; drawables: number }>();
      for (const [drawable, lod] of drawn) {
        const triangles = countTriangles(drawable, lod);
        drawnTriangles += triangles;
        if (visible.has(drawable)) {
          visibleDrawables++;
          visibleTriangles += triangles;
        } else {
          const node = drawable.getPickTarget()?.node;
          const name = node ? node.name || node.constructor.name : '(unknown)';
          const entry = hiddenByNode.get(name) ?? { triangles: 0, drawables: 0 };
          entry.triangles += triangles;
          entry.drawables++;
          hiddenByNode.set(name, entry);
        }
      }
      resolve({
        width,
        height,
        drawnDrawables: drawn.size,
        drawnTriangles,
        visibleDrawables,
        visibleTriangles,
        hidden: [...hiddenByNode.entries()]
          .map(([node, entry]) => ({ node, ...entry }))
          .sort((a, b) => b.triangles - a.triangles)
          .slice(0, 20)
      });
    })
    .catch((err) => {
      console.error('Camera.measureVisibilityAsync():', err);
      resolve(null);
    })
    .finally(() => {
      device.pool.releaseFrameBuffer(fb);
    });
}

/**
 * Perform GPU-based object picking by rendering object IDs to a 1x1 framebuffer.
 * @internal
 */
export function renderObjectColors(
  ctx: DrawContext,
  pickResolveFunc: (result: Nullable<PickResult>) => void,
  renderQueue: RenderQueue
): void {
  const camera = ctx.camera;
  // Drawn once per pick: the next frames wait for its readback instead of drawing it again
  camera.markPickIssued();
  ctx.renderPass = _objectColorPass;
  ctx.device.pushDeviceStates();
  const fb = ctx.device.pool.fetchTemporalFramebuffer(
    false,
    1,
    1,
    ['rgba8unorm', 'rgba32f'],
    ctx.depthFormat,
    false
  );
  ctx.device.setViewport(camera.viewport);
  const vp = ctx.device.getViewport();
  const windowX = camera.getPickPosX() / vp.width;
  const windowY = (vp.height - camera.getPickPosY() - 1) / vp.height;
  const windowW = 1 / vp.width;
  const windowH = 1 / vp.height;
  const pickCamera = _pickCamera;
  camera.worldMatrix.decompose(pickCamera.scale, pickCamera.rotation, pickCamera.position);
  let left = camera.getProjectionMatrix().getLeftPlane();
  let right = camera.getProjectionMatrix().getRightPlane();
  let bottom = camera.getProjectionMatrix().getBottomPlane();
  let top = camera.getProjectionMatrix().getTopPlane();
  const near = camera.getProjectionMatrix().getNearPlane();
  const far = camera.getProjectionMatrix().getFarPlane();
  const width = right - left;
  const height = top - bottom;
  left += width * windowX;
  bottom += height * windowY;
  right = left + width * windowW;
  top = bottom + height * windowH;
  pickCamera.setProjectionMatrix(
    camera.isPerspective()
      ? Matrix4x4.frustum(left, right, bottom, top, near, far)
      : Matrix4x4.ortho(left, right, bottom, top, near, far)
  );
  ctx.device.setFramebuffer(fb);
  _objectColorPass.clearColor = Vector4.zero();
  _objectColorPass.clearDepth = DEPTH_CLEAR_VALUE;
  const rq = _objectColorPass.cullScene(ctx, pickCamera);
  _objectColorPass.render(ctx, pickCamera, null, rq);
  rq.dispose();
  ctx.device.popDeviceStates();
  const colorTex = fb.getColorAttachments()[0];
  const distanceTex = fb.getColorAttachments()[1];
  const colorPixels = new Uint8Array(4);
  const distancePixels = new Float32Array(4);
  const device = ctx.device;
  // RenderGraph releases the frame RenderQueue before the asynchronous GPU readback completes.
  const getDrawableByColor = renderQueue.createObjectColorLookupSnapshot();
  Promise.all([
    colorTex.readPixels(0, 0, 1, 1, 0, 0, colorPixels),
    distanceTex.readPixels(0, 0, 1, 1, 0, 0, distancePixels)
  ])
    .then(() => {
      const drawable = getDrawableByColor(colorPixels);
      // The object color pass writes vec4(worldPos, distance to the camera).
      const d = distancePixels[3];
      const intersectedPoint = new Vector3(distancePixels[0], distancePixels[1], distancePixels[2]);
      pickResolveFunc(
        drawable
          ? {
              distance: d,
              intersectedPoint,
              drawable,
              target: drawable.getPickTarget()
            }
          : null
      );
    })
    .catch((_err) => {
      pickResolveFunc(null);
    })
    .finally(() => {
      device.pool.releaseFrameBuffer(fb);
    });
}
