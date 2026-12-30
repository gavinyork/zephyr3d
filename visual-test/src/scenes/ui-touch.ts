import type { UIElement } from '@zephyr3d/scene';
import { UIBox, UICanvas, UIDocument, UIOverlay, UIScrollView, UIVirtualStick } from '@zephyr3d/scene';
import type { VisualScene } from '../types';
import { bareScene } from './common';

let document: UIDocument | null = null;

/** Sticks for the touch screen, and elements while they are dragged */
export const uiTouch: VisualScene = {
  name: 'ui-touch',
  description:
    'Above: a stick that is not used, faint, and one that is held at the upper right of its base, which came to the finger. Below: a list on the left whose third row is dragged by a finger over the target on the right, which lights up. The row is seen again there, see-through, with its round badge cut off at the row as in the list, and not cut off by the list.',
  setup({ scene, size }) {
    bareScene(scene);
    document?.dispose();
    document = new UIDocument(new UICanvas());
    document.scaleMode = 'none';
    document.setTargetSize(size, size);
    const root = document.root as UICanvas;
    root.addChild(new UIBox().set({ color: '#28323f' }), { anchorMax: 1, offsets: 0 });
    const place = <T extends UIElement>(element: T, x: number, y: number, width: number, height: number) =>
      root.addChild(element, { offsets: [x, y, width, height] });

    const area = { interactive: true };
    place(new UIBox().set({ color: '#ffffff10' }), 16, 16, 232, 232);
    place(new UIVirtualStick().set({ ...area, baseSize: 160, thumbSize: 70 }), 16, 16, 232, 232);
    place(new UIBox().set({ color: '#ffffff10' }), 264, 16, 232, 232);
    place(
      new UIVirtualStick().set({
        ...{ baseSize: 140, thumbSize: 64, thumbRadius: 16, stick: 'RS' },
        ...{ color: '#1b4a7a', borderColor: '#ffd98a', borderWidth: 6, thumbColor: '#ffd98a' }
      }),
      264,
      16,
      232,
      232
    );

    const list = place(new UIScrollView().set({ spacing: 8, bar: 'never' }), 16, 270, 200, 150);
    ['#4a90d9', '#50c878', '#d9a441', '#8a5fd0'].forEach((color) => {
      const row = list.addChild(new UIBox().set({ color, cornerRadius: 10, height: 48, draggable: true }));
      const content = row.addChild(new UIOverlay().set({ clipping: true }), { padding: 6 });
      const badge = new UIBox().set({ color: '#ffffff', cornerRadius: 100, width: 60, height: 60 });
      content.addChild(badge.set({ translation: [16, -12] }), { hAlign: 'start', vAlign: 'start' });
    });
    const target = place(
      new UIBox().set({ color: '#182028', borderWidth: 3, borderColor: '#607080', dropTarget: true }),
      ...([280, 300, 216, 150] as const)
    );
    target.on('dragenter', () => void (target.borderColor = '#ffd98a'));

    const finger = (type: 'pointerdown' | 'pointermove', x: number, y: number, pointerId: number) =>
      document!.dispatchPointer({ type, x, y, pointerId, pointerType: 'touch' });
    document.update(0.05);
    finger('pointerdown', 350, 160, 1);
    finger('pointermove', 420, 90, 1);
    // Across the list, which would scroll otherwise
    finger('pointerdown', 60, 400, 2);
    finger('pointermove', 80, 400, 2);
    finger('pointermove', 340, 370, 2);
    for (let i = 0; i < 20; i++) {
      document.update(0.05);
    }
  },
  overlay: (target) => document!.render(target)
};
