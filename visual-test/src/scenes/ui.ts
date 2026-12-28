import type { Texture2D } from '@zephyr3d/device';
import type { FontAsset, GlyphContour, GlyphData, GlyphFont, UIPainter, UIProps } from '@zephyr3d/scene';
import {
  getDevice,
  UIBox,
  UIButton,
  UICanvas,
  UIDocument,
  UIElement,
  UIGrid,
  UIHBox,
  UIImage,
  UIOverlay,
  UIProgressBar,
  UIScrollView,
  UIShader,
  UISlider,
  UIText,
  UITextInput,
  UIToggle,
  UIVBox
} from '@zephyr3d/scene';
import type { VisualScene } from '../types';
import { bareScene } from './common';

/** A document in units of pixels, on a plain background */
function createDocument(size: number) {
  const document = new UIDocument();
  document.scaleMode = 'none';
  document.setTargetSize(size, size);
  const root = document.root as UICanvas;
  root.addChild(new UIBox().set({ color: '#28323f' }), { anchorMax: 1, offsets: 0 });
  const place = <T extends UIElement>(element: T, x: number, y: number, width: number, height: number) =>
    root.addChild(element, { offsets: [x, y, width, height] });
  return { document, root, place };
}

/** 24 x 24: a red frame of 8 texels with yellow corners around a grid, so that every distortion shows */
function createFrameTexture(): Texture2D {
  const size = 24;
  const texels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const edgeX = x < 8 || x >= 16;
      const edgeY = y < 8 || y >= 16;
      const color =
        edgeX && edgeY
          ? [250, 200, 60]
          : edgeX || edgeY
            ? [190, 60, 50]
            : (x + y) % 2
              ? [60, 110, 170]
              : [90, 150, 220];
      // Top left texel of the image, to tell its sides apart
      texels.set(x < 4 && y < 4 ? [255, 255, 255, 255] : [...color, 255], (y * size + x) * 4);
    }
  }
  const texture = getDevice().createTexture2D('rgba8unorm', size, size, { mipmapping: false })!;
  texture.update(texels, 0, 0, size, size);
  return texture;
}

class Emblem extends UIElement {
  paint(painter: UIPainter) {
    const r = this.actualWidth / 2;
    painter.translate(r, r);
    painter.drawArc(0, 0, {
      innerRadius: r * 0.6,
      outerRadius: r,
      startAngle: 30,
      endAngle: 300,
      color: [0.3, 0.7, 0.9, 1],
      borderWidth: 2,
      borderColor: [1, 1, 1, 1]
    });
    painter.drawArc(0, 0, { outerRadius: r * 0.5, startAngle: -45, endAngle: 45, color: [0.9, 0.5, 0.2, 1] });
    painter.drawMesh({
      positions: [-10, 10, 10, 10, 0, 26],
      colors: [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]
    });
  }
}

let shapes: UIDocument | null = null;
let text: UIDocument | null = null;

export const uiShapes: VisualScene = {
  name: 'ui-shapes',
  description:
    'User interface without text: rounded boxes, image modes, arcs, clipping, transforms, layout containers, button states, a custom shader.',
  setup({ scene, size }) {
    bareScene(scene);
    shapes?.dispose();
    const { document, place } = createDocument(size);
    shapes = document;
    const image = createFrameTexture();

    place(
      new UIBox().set({
        color: '#4a90d9',
        cornerRadius: [4, 12, 20, 32],
        borderWidth: 3,
        borderColor: 'white'
      }),
      16,
      16,
      100,
      70
    );
    place(
      new UIBox().set({ color: '#ffffff20', cornerRadius: 1000, borderWidth: 1, borderColor: '#ffffff' }),
      128,
      16,
      60,
      70
    );
    place(new Emblem(), 200, 12, 80, 80);
    // Clipped by a rounded container, turned, half transparent
    const window = place(new UICanvas().set({ clipping: true }), 296, 16, 90, 70);
    window.addChild(new UIBox().set({ color: '#d9a441', rotation: 30, opacity: 0.6 }), {
      offsets: [10, 10, 120, 40]
    });
    window.addChild(new UIBox().set({ image, imageScale: 2, rotation: -15, scale: [1.5, 0.75] }), {
      offsets: [30, 24, 40, 40]
    });
    const shader = new UIShader({
      name: 'VisualTest',
      uniforms: { amount: 'float', tint: 'vec3' },
      color(scope, { color, uv, position }) {
        const pb = scope.$builder;
        scope.$l.stripe = pb.step(0.5, pb.fract(pb.div(position.x, 16)));
        scope.$l.mixed = pb.mix(color.rgb, scope.tint, pb.mul(uv.y, scope.amount));
        return pb.vec4(pb.mul(scope.mixed, pb.add(0.6, pb.mul(scope.stripe, 0.4))), color.a);
      }
    });
    shader.set('amount', 0.9).set('tint', new Float32Array([0.9, 0.2, 0.5]) as never);
    place(new UIBox().set({ color: '#50c878', cornerRadius: 16, shader }), 402, 16, 94, 70);

    const modes = ['stretch', 'slice', 'tile', 'contain', 'cover'] as const;
    modes.forEach((imageMode, i) => {
      const props: UIProps<UIBox> = { color: 'white', image, imageMode, slice: 8 };
      place(new UIBox().set({ ...props, imageScale: 1.5 }), 16 + i * 98, 104, 88, 60);
    });
    // Too small for its borders
    place(new UIBox().set({ image, imageMode: 'slice', slice: 8 }), 16, 176, 12, 40);

    (['right', 'left', 'down', 'up', 'radial'] as const).forEach((fillDirection, i) => {
      place(new UIImage().set({ image, fillDirection, fillAmount: 0.65 }), 44 + i * 58, 176, 48, 40);
      if (fillDirection !== 'radial') {
        const bar = new UIProgressBar().set({
          value: 0.35,
          direction: fillDirection,
          cornerRadius: 8,
          fillPadding: 3
        });
        place(bar, 340 + (i % 2) * 80, 176 + (i >> 1) * 22, 72, 18);
      }
    });

    // Layout: fixed, filled and aligned children
    const row = place(new UIHBox().set({ spacing: 8 }), 16, 232, 480, 90);
    row.addChild(new UIBox().set({ width: 60, height: 30, color: '#7a5ccf' }), { vAlign: 'end' });
    row.addChild(new UIBox().set({ color: '#cf5c8a', cornerRadius: 8 }), { fill: 1 });
    const column = row.addChild(new UIVBox().set({ spacing: 6 }), { fill: 2, padding: [0, 10] });
    column.addChild(new UIBox().set({ height: 20, width: 90, color: '#5ccfb0' }), { hAlign: 'center' });
    column.addChild(new UIBox().set({ color: '#cfc45c' }), { fill: 1 });
    const overlay = row.addChild(new UIOverlay(), { fill: 1 });
    overlay.addChild(new UIBox().set({ color: '#ffffff30' }));
    overlay.addChild(new UIBox().set({ width: 40, height: 40, color: '#ffffff', cornerRadius: 20 }), {
      hAlign: 'end',
      vAlign: 'center',
      padding: 6
    });

    // Buttons: normal, hovered, pressed, focused, disabled
    const buttons = [0, 1, 2, 3, 4].map((i) => {
      const button = place(new UIButton().set({ transitionTime: 0 }), 16 + i * 98, 338, 88, 44);
      button.addChild(new UIImage().set({ image, color: '#ffffffc0' }));
      return button;
    });
    buttons[4].enabled = false;
    const point = (type: 'pointermove' | 'pointerdown', i: number, pointerId: number) =>
      document.dispatchPointer({ type, x: 60 + i * 98, y: 360, pointerId });
    point('pointermove', 1, 1);
    point('pointerdown', 2, 2);
    buttons[3].focus();
    document.navigate(0, 1, false);

    // Overlapping translucent boxes at odd positions: edges stay on whole pixels
    for (let i = 0; i < 6; i++) {
      place(new UIBox().set({ color: [1, 0.4 + i * 0.1, 0.2, 0.5] }), 16.4 + i * 27.3, 398.7, 40.2, 40.2);
      place(
        new UIBox().set({ color: [0.3, 0.6, 1, 0.5], rotation: i * 9, cornerRadius: 6 }),
        240 + i * 42,
        402,
        34,
        34
      );
    }
  },
  overlay: (target) => shapes!.render(target)
};

// ---- Text, in a font made here: images of system fonts would differ from machine to machine

const polygon = (points: [number, number][]): GlyphContour =>
  points.map(([x, y]) => ({ x, y, onCurve: true }));

/** An ellipse of quadratic curves */
function ellipse(cx: number, cy: number, rx: number, ry: number, clockwise: boolean): GlyphContour {
  const count = 8;
  const k = 1 / Math.cos(Math.PI / count);
  return Array.from({ length: count * 2 }, (_, i) => {
    const angle = ((clockwise ? -1 : 1) * i * Math.PI) / count;
    const r = i % 2 ? k : 1;
    return {
      x: Math.round(cx + rx * r * Math.cos(angle)),
      y: Math.round(cy + ry * r * Math.sin(angle)),
      onCurve: i % 2 === 0
    };
  });
}

const GLYPHS: Record<string, GlyphContour[]> = {
  E: [
    polygon([
      [80, 0],
      [80, 700],
      [520, 700],
      [520, 610],
      [180, 610],
      [180, 400],
      [470, 400],
      [470, 310],
      [180, 310],
      [180, 90],
      [530, 90],
      [530, 0]
    ])
  ],
  O: [ellipse(400, 350, 330, 360, true), ellipse(400, 350, 220, 260, false)],
  L: [
    polygon([
      [80, 0],
      [80, 700],
      [180, 700],
      [180, 90],
      [480, 90],
      [480, 0]
    ])
  ],
  V: [
    polygon([
      [20, 700],
      [130, 700],
      [320, 140],
      [510, 700],
      [620, 700],
      [370, 0],
      [270, 0]
    ])
  ],
  i: [
    polygon([
      [80, 0],
      [80, 500],
      [170, 500],
      [170, 0]
    ]),
    ellipse(125, 630, 62, 62, true)
  ],
  '…': [ellipse(120, 60, 60, 60, true), ellipse(360, 60, 60, 60, true), ellipse(600, 60, 60, 60, true)],
  ' ': []
};
const CHARACTERS = Object.keys(GLYPHS);

const font = {
  metrics: { unitsPerEm: 1000, ascent: 800, descent: -200, lineGap: 100 },
  msdfGlyphSize: 64,
  msdfAtlasPageSize: 512,
  findGlyph: (grapheme: string) => CHARACTERS.indexOf(grapheme) + 1,
  getAdvance: (index: number) => font.getGlyph(index)!.advanceWidth,
  getKerning: () => 0,
  getGlyph(index: number): GlyphData | null {
    const contours = GLYPHS[CHARACTERS[index - 1]];
    if (!contours) {
      return null;
    }
    const points = contours.flat();
    const xs = points.length > 0 ? points.map(({ x }) => x) : [0];
    const ys = points.length > 0 ? points.map(({ y }) => y) : [0];
    const xMax = Math.max(...xs);
    return {
      glyphIndex: index,
      advanceWidth: points.length > 0 ? xMax + 60 : 300,
      leftSideBearing: Math.min(...xs),
      xMin: Math.min(...xs),
      yMin: Math.min(...ys),
      xMax,
      yMax: Math.max(...ys),
      contours
    };
  }
};

class TestText extends UIText {
  protected getFonts(): GlyphFont[] {
    return [font as unknown as FontAsset];
  }
}

export const uiText: VisualScene = {
  name: 'ui-text',
  description:
    'User interface text in a built-in test font: sizes, light on dark and the reverse, outlines, shadows, wrapping, alignment, ellipsis, shrinking, rotation.',
  async setup({ scene, size }) {
    bareScene(scene);
    text?.dispose();
    const { document, place } = createDocument(size);
    text = document;
    const add = (props: UIProps<UIText>, x: number, y: number, width: number, height: number) =>
      place(new TestText().set(props as UIProps<TestText>), x, y, width, height);
    const white = { color: 'white' };

    [12, 16, 22, 34, 60].forEach((fontSize, i) => {
      add({ text: 'LOVE iO', fontSize, ...white }, 16, 12 + [0, 18, 42, 72, 116][i], 240, 70);
    });
    place(new UIBox().set({ color: '#f0ead8' }), 262, 12, 234, 160);
    [12, 16, 22, 34, 60].forEach((fontSize, i) => {
      add({ text: 'LOVE iO', fontSize, color: '#1c2026' }, 270, 12 + [0, 18, 42, 68, 100][i], 226, 70);
    });

    add(
      { text: 'VOLE', fontSize: 56, color: '#ffd98a', outlineWidth: 4, outlineColor: '#5a2a00' },
      16,
      184,
      200,
      70
    );
    // Wider than the distance field reaches
    add({ text: 'VOLE', fontSize: 22, ...white, outlineWidth: 12 }, 190, 200, 80, 30);
    add(
      { text: 'VOLE', fontSize: 56, ...white, shadowColor: '#000000c0', shadowOffset: [4, 4] },
      270,
      184,
      200,
      70
    );
    add({ text: 'VOLE', fontSize: 40, color: '#8fd0ff', letterSpacing: 10, rotation: -8 }, 340, 236, 160, 50);

    const paragraph = { text: 'LOVE OLE VEiL OVE LiVE EVE OiL', fontSize: 24, wrap: true, ...white };
    (['left', 'center', 'right'] as const).forEach((align, i) => {
      place(new UIBox().set({ color: '#00000040' }), 16 + i * 164, 290, 152, 120);
      add(
        { ...paragraph, align, verticalAlign: (['top', 'center', 'bottom'] as const)[i] },
        16 + i * 164,
        290,
        152,
        120
      );
    });
    place(new UIBox().set({ color: '#00000040' }), 16, 424, 230, 32);
    add({ text: paragraph.text, fontSize: 26, overflow: 'ellipsis', ...white }, 16, 424, 230, 32);
    place(new UIBox().set({ color: '#00000040' }), 266, 424, 230, 32);
    add(
      { text: paragraph.text, fontSize: 26, overflow: 'shrink', minFontSize: 8, ...white },
      266,
      424,
      230,
      32
    );
    add({ ...paragraph, fontSize: 18, maxLines: 2, overflow: 'ellipsis' }, 16, 464, 200, 44);
    await document.whenReady();
  },
  overlay: (target) => text!.render(target)
};

class TestInput extends UITextInput {
  protected getFonts(): GlyphFont[] {
    return [font as unknown as FontAsset];
  }
}

let controls: UIDocument | null = null;

export const uiControls: VisualScene = {
  name: 'ui-controls',
  description:
    'User interface controls: toggles of all kinds, sliders, text fields, a grid with cells of several columns and rows, scroll views with their bars.',
  async setup({ scene, size }) {
    bareScene(scene);
    controls?.dispose();
    const { document, place } = createDocument(size);
    controls = document;
    const image = createFrameTexture();
    const label = (text: string) => new TestText().set({ text, fontSize: 22 } as UIProps<TestText>);

    (['checkbox', 'radio', 'switch', 'button'] as const).forEach((kind, row) => {
      [false, true].forEach((value, column) => {
        const toggle = new UIToggle().set({ kind, value, enabled: row !== 1 || !value });
        toggle.addChild(label(value ? 'EL' : 'VO'));
        place(toggle, 16 + column * 118, 12 + row * 44, 108, 38);
      });
    });
    place(
      new UIToggle().set({ value: true, markSize: 44, markColor: '#ffd98a', cornerRadius: 22 }),
      16,
      190,
      44,
      44
    );
    place(
      new UIToggle().set({ value: true, markSize: 44, markImage: image, onColor: '#702828' }),
      76,
      190,
      44,
      44
    );

    [0, 0.3, 1].forEach((value, i) => {
      place(new UISlider().set({ value }), 262, 8 + i * 36, 236, 32);
    });
    place(
      new UISlider().set({
        ...{
          min: -10,
          max: 10,
          value: 4,
          barThickness: 0,
          thumbSize: [14, 28],
          thumbRadius: 4,
          cornerRadius: 6
        },
        ...{ thumbColor: '#ffd98a', direction: 'left' }
      }),
      262,
      120,
      236,
      28
    );
    place(new UISlider().set({ value: 0.7, direction: 'up' }), 150, 186, 32, 100);
    place(new UISlider().set({ value: 0.7, direction: 'down', enabled: false }), 200, 186, 32, 100);

    const field = (props: UIProps<UITextInput>, x: number, y: number, width: number, height: number) =>
      place(new TestInput().set(props as UIProps<TestInput>), x, y, width, height);
    field({ placeholder: 'LOVE' }, 262, 160, 112, 40);
    field({ value: 'OLE', align: 'right', textColor: '#ffd98a' }, 386, 160, 112, 40);
    // Starts at the left when it is too long
    field({ value: 'LOVE VOLE OLE OiL', align: 'center' }, 262, 208, 112, 40);
    field(
      { value: 'LOVE OLE VEiL OVE LiVE', multiline: true, fontSize: 18, enabled: false },
      386,
      208,
      112,
      72
    );

    const grid = place(new UIGrid(), 16, 300, 230, 196);
    grid.set({ columns: 4, columnFill: [0, 1, 1, 2], rowFill: [1, 1, 0], columnSpacing: 6, rowSpacing: 6 });
    const cell = (slot: object, color: string) =>
      grid.addChild(new UIBox().set({ color, cornerRadius: 6, minSize: 30 }), slot);
    cell({ columnSpan: 2 }, '#4a90d9');
    cell({ rowSpan: 2, column: 2, row: 0 }, '#d9a441');
    for (let i = 0; i < 6; i++) {
      cell(i === 3 ? { hAlign: 'center', vAlign: 'end', padding: 4 } : {}, i % 2 ? '#50c878' : '#8a5fd0');
    }

    const fill = (view: UIScrollView, count: number) => {
      for (let i = 0; i < count; i++) {
        view.addChild(new UIButton().set({ width: 84, height: 40, color: '#24476f' })).addChild(label('OVE'));
      }
      return view.set({ spacing: 6 });
    };
    const down = fill(place(new UIScrollView(), 262, 300, 112, 196), 8);
    const right = fill(place(new UIScrollView(), 386, 300, 112, 70), 5);
    right.set({ horizontal: true, barThickness: 6, barColor: '#ffd98a' });
    const fits = fill(place(new UIScrollView(), 386, 386, 112, 110), 2);
    fits.bar = 'always';
    await document.whenReady();
    down.scrollTo(90);
    right.scrollTo(Infinity);
  },
  overlay: (target) => controls!.render(target)
};
