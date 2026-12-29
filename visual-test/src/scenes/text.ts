import { Quaternion, Vector3 } from '@zephyr3d/base';
import { getEngine, MSDFText, MSDFTextSprite } from '@zephyr3d/scene';
import type { VisualScene } from '../types';
import { bareScene, placeCamera } from './common';
import { createTestFont } from './test-font';

const font = createTestFont();
const WHITE = [1, 1, 1];

/**
 * Text in the scene. At the depth of the origin one unit is one pixel, so the sizes and the widths of the
 * outlines are those to find in the picture, and the edges of the letters are to be a pixel wide.
 */
export const text3d: VisualScene = {
  name: 'text-3d',
  description:
    'Text nodes in a built-in test font: small to huge, rolled, seen from the side, with outlines of 4 units and wider than the distance field reaches, and one that faces the camera.',
  async setup({ scene, camera, size }) {
    bareScene(scene);
    const distance = 1000;
    camera.fovY = 2 * Math.atan(size / 2 / distance);
    camera.near = 10;
    camera.far = 3000;
    placeCamera(camera, new Vector3(0, 0, distance));
    type Options = { color?: number[]; outline?: number; outlineColor?: number[] };
    const add = <T extends MSDFText | MSDFTextSprite>(
      node: T,
      text: string,
      fontSize: number,
      x: number,
      y: number,
      { color = WHITE, outline = 0, outlineColor = [0.8, 0.2, 0.1] }: Options = {}
    ) => {
      node.fontAsset = font;
      node.text = text;
      node.fontSize = fontSize;
      node.textColor = new Vector3(...(color as [number, number, number]));
      node.outlineWidth = outline;
      node.outlineColor = new Vector3(...(outlineColor as [number, number, number]));
      node.position.setXYZ(x - size / 2, size / 2 - y, 0);
      node.update();
      return node;
    };
    [12, 18, 28, 48].forEach((fontSize, i) => {
      add(new MSDFText(scene), 'LOVE iO', fontSize, 110, [20, 42, 72, 116][i]);
    });
    const rolled = add(new MSDFText(scene), 'LOVE iO', 40, 370, 90, { color: [0.6, 0.85, 1] });
    rolled.rotation = Quaternion.fromEulerAngle(0, 0, Math.PI / 6);

    add(new MSDFText(scene), 'VOLE', 72, 130, 210, { color: [1, 0.85, 0.5], outline: 4 });
    // Wider than the distance field reaches
    add(new MSDFText(scene), 'VOLE', 30, 300, 210, { outline: 12 });
    const turned = add(new MSDFText(scene), 'VOLE', 72, 420, 220, { outline: 4 });
    turned.rotation = Quaternion.fromEulerAngle(0, Math.PI / 3, 0);

    const sprite = add(new MSDFTextSprite(scene), 'OLE', 60, 110, 330, { outline: 3 });
    sprite.rotation = Quaternion.fromEulerAngle(0, 0, 0.35);
    sprite.update();
    // Many pixels for each texel of the glyph
    add(new MSDFText(scene), 'O', 1400, 700, 640, { color: [0.5, 0.9, 0.6] });
    await getEngine().msdfTextAtlasManager.whenReady();
  }
};
