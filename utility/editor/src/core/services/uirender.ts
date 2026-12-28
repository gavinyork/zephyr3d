import { Vector4 } from '@zephyr3d/base';
import type { FrameBuffer, Texture2D } from '@zephyr3d/device';
import type { UIDocument } from '@zephyr3d/scene';
import { getDevice } from '@zephyr3d/scene';

/** What is behind a user interface in the editor, where there is no game: dark, so that light text shows */
const BACKGROUND = new Vector4(0.24, 0.25, 0.27, 1);

/**
 * Draws a document into a framebuffer with a texture of the format rgba8unorm, as it looks on a screen
 * of that size. The image has the bottom row first, like all that is drawn into textures.
 *
 * @param pixelRatio - Pixels for each CSS pixel of that screen
 */
export function drawUIDocument(document: UIDocument, framebuffer: FrameBuffer, pixelRatio = 1) {
  const device = getDevice();
  device.pushDeviceStates();
  try {
    device.setFramebuffer(framebuffer);
    device.setViewport(null);
    device.setScissor(null);
    device.clearFrameBuffer(BACKGROUND, null, null);
    document.render(framebuffer, pixelRatio);
  } finally {
    device.popDeviceStates();
  }
}

/** Draws a document into a new texture, see {@link drawUIDocument} */
export function renderUIDocument(
  document: UIDocument,
  width: number,
  height: number,
  pixelRatio = 1
): Texture2D {
  const device = getDevice();
  const texture = device.createTexture2D('rgba8unorm', width, height, { mipmapping: false })!;
  const framebuffer = device.createFrameBuffer([texture], null);
  try {
    drawUIDocument(document, framebuffer, pixelRatio);
  } finally {
    framebuffer.dispose();
  }
  return texture;
}
