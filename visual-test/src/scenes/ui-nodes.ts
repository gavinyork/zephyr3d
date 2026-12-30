import { Vector3, Vector4 } from '@zephyr3d/base';
import type { UIElement, UIShowEffect } from '@zephyr3d/scene';
import {
  BoxShape,
  Mesh,
  UIBox,
  UICanvas,
  UIDocument,
  UINodeLayer,
  UIOverlay,
  UIProgressBar,
  UISafeArea
} from '@zephyr3d/scene';
import type { VisualScene } from '../types';
import { bareScene, keyLight, pbr, placeCamera } from './common';

let document: UIDocument | null = null;

/** Elements that follow nodes, that are on their way to their place, and that keep clear of the edges */
export const uiNodes: VisualScene = {
  name: 'ui-nodes',
  description:
    'Bars over four boxes of the scene, those of nearer ones in front; a fifth box is too far away to have one. A frame keeps clear of strips of 40, 20, 10 and 30 pixels at the left, top, right and bottom. Below, one below the other, elements that are 40 percent there: faded, from the left, from the bottom and growing, each over the outline of its place.',
  setup({ scene, camera, size }) {
    bareScene(scene);
    keyLight(scene);
    placeCamera(camera, new Vector3(0, 3, 10), new Vector3(0, 0, 0));
    document?.dispose();
    document = new UIDocument(new UICanvas());
    document.scaleMode = 'none';
    document.setTargetSize(size, size);
    document.setSafeInsets({ left: 40, top: 20, right: 10, bottom: 30 });
    const root = document.root as UICanvas;
    const fill = { anchorMax: 1, offsets: 0 };

    const layer = root.addChild(new UINodeLayer(), fill);
    (
      [
        [-2.6, 0, 1],
        [0.3, 0, 3],
        [0.9, 0, 0],
        [2.8, 0, -4],
        [-2.2, 0, -12]
      ] as const
    ).forEach(([x, y, z], i) => {
      const node = new Mesh(scene, new BoxShape({ size: 1 }), pbr(new Vector4(0.3, 0.45, 0.6, 1), 0, 0.7));
      node.position.setXYZ(x, y, z);
      const bar = new UIProgressBar();
      bar.set({ width: 96, height: 16, value: 0.9 - i * 0.2, borderWidth: 2, borderColor: '#ffffff' });
      layer.addChild(bar, { node, offset: [0, 0.8, 0], maxDistance: 18 });
    });

    const area = root.addChild(new UISafeArea(), fill);
    area.addChild(new UIBox().set({ color: '#00000000', borderWidth: 2, borderColor: '#ff6050' }), fill);

    const effects: UIShowEffect[] = ['fade', 'fromLeft', 'fromBottom', 'zoom'];
    effects.forEach((showEffect, i) => {
      const place = root.addChild(new UIOverlay(), {
        anchorMin: [0, 1],
        anchorMax: [0, 1],
        offsets: [70 + i * 108, -150, 90, 60]
      });
      place.addChild(new UIBox().set({ color: '#00000000', borderWidth: 1, borderColor: '#ffffff' }));
      const box: UIElement = new UIBox().set({ color: '#ffc34d', cornerRadius: 10 });
      place.addChild(box.set({ showEffect, showDuration: 0.25, showDistance: 40 }));
    });
    // Two steps of 0.05 seconds
    document.update(0.05);
    document.update(0.05);
  },
  overlay: (target) => document!.render(target)
};
