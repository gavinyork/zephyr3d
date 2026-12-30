import { UIDocument } from '../../../../libs/scene/src/ui/document';
import { UIElement, UIPanel } from '../../../../libs/scene/src/ui/element';
import { UICanvas, UIGrid, UIHBox, UIOverlay, UIVBox } from '../../../../libs/scene/src/ui/panels';
import { UIBox, UIButton, UIText } from '../../../../libs/scene/src/ui/widgets';
import type { GlyphFont } from '../../../../libs/scene/src/text/runtime/glyph_font';

/** Every character is half as wide as the font size, lines are as high as it */
const MONO: GlyphFont = {
  metrics: { unitsPerEm: 100, ascent: 80, descent: -20, lineGap: 0 },
  findGlyph: (grapheme) => grapheme.codePointAt(0)!,
  getAdvance: () => 50,
  getKerning: () => 0
};

class MonoText extends UIText {
  measureCount = 0;
  constructor(text: string, props: Partial<Pick<UIText, 'wrap' | 'overflow' | 'fontSize'>> = {}) {
    super();
    Object.assign(this, { text, fontSize: 20, ...props });
  }
  measure(availableWidth: number) {
    this.measureCount++;
    return super.measure(availableWidth);
  }
  protected getFonts() {
    return [MONO];
  }
}

function sized(width: number, height: number) {
  return new UIElement().set({ width, height });
}

function layout(root: UIElement, width = 1000, height = 500) {
  const document = new UIDocument(root);
  document.designWidth = 1000;
  document.designHeight = 500;
  document.setTargetSize(width, height);
  document.updateLayout();
  return document;
}

const rectOf = ({ rect }: UIElement) => [rect.x, rect.y, rect.width, rect.height];

describe('UICanvas', () => {
  test('keeps size and distance where both anchors are the same point', () => {
    const canvas = new UICanvas();
    const corner = canvas.addChild(new UIElement(), { offsets: [10, 20, 100, 50] });
    const center = canvas.addChild(new UIElement(), {
      anchor: 0.5,
      alignment: 0.5,
      offsets: [30, -40, 200, 100]
    });
    const bottomRight = canvas.addChild(new UIElement(), {
      anchor: 1,
      alignment: 1,
      offsets: [-10, -20, 100, 50]
    });
    const document = layout(canvas);
    expect(rectOf(corner)).toEqual([10, 20, 100, 50]);
    expect(rectOf(center)).toEqual([500 + 30 - 100, 250 - 40 - 50, 200, 100]);
    expect(rectOf(bottomRight)).toEqual([890, 430, 100, 50]);
    // Twice as wide as the design: the scale stays, what is anchored right follows the edge
    document.setTargetSize(2000, 500);
    document.updateLayout();
    expect(document.scale).toBe(1);
    expect(rectOf(bottomRight)).toEqual([1890, 430, 100, 50]);
  });

  test('stretches along the axes where the anchors differ', () => {
    const canvas = new UICanvas();
    const bar = canvas.addChild(new UIElement(), {
      anchorMin: [0, 1],
      anchorMax: [1, 1],
      offsets: [20, -60, 30, 40]
    });
    const half = canvas.addChild(new UIElement(), {
      anchorMin: [0.5, 0],
      anchorMax: [1, 1],
      // The alignment only counts where the size is given
      alignment: 1,
      offsets: [5, 6, 7, 8]
    });
    layout(canvas);
    expect(rectOf(bar)).toEqual([20, 440, 950, 40]);
    expect(rectOf(half)).toEqual([505, 6, 488, 486]);
  });

  test('takes the size from the content and draws by z order', () => {
    const canvas = new UICanvas();
    const text = canvas.addChild(new MonoText('hello'), {
      anchor: [1, 0],
      alignment: [1, 0],
      autoSize: true,
      offsets: 0
    });
    const top = canvas.insertChild(new UIElement(), 0, { zOrder: 2 });
    const bottom = canvas.addChild(new UIElement(), { zOrder: -1 });
    layout(canvas);
    expect(rectOf(text)).toEqual([950, 0, 50, 20]);
    expect(canvas.paintOrder).toEqual([bottom, text, top]);
  });
});

describe('UIHBox and UIVBox', () => {
  test('share what is left over by the fill factors', () => {
    const box = new UIHBox().set({ spacing: 10 });
    const fixed = box.addChild(sized(100, 40), { vAlign: 'center' });
    const one = box.addChild(new UIElement(), { fill: 1 });
    const gone = box.addChild(sized(500, 500));
    const three = box.addChild(sized(20, 30), {
      fill: 3,
      padding: [5, 0, 15, 0],
      hAlign: 'end',
      vAlign: 'end'
    });
    gone.visibility = 'collapsed';
    layout(box);
    // 1000 - 100 - two gaps = 880
    expect(rectOf(fixed)).toEqual([0, 230, 100, 40]);
    expect(rectOf(one)).toEqual([110, 0, 220, 500]);
    expect(rectOf(three)).toEqual([340 + 660 - 15 - 20, 470, 20, 30]);
  });

  test('wrapped text pushes down what is below it in the same layout', () => {
    const root = new UICanvas();
    const column = root.addChild(new UIVBox().set({ spacing: 4 }), {
      offsets: [0, 0, 100, 0],
      autoSize: false
    });
    // 10 units per character: ten fit
    const text = column.addChild(new MonoText('one two three fourth', { wrap: true }));
    const below = column.addChild(sized(10, 10));
    layout(root);
    expect(text.paragraph!.lines.length).toBe(3);
    expect(rectOf(text)).toEqual([0, 0, 100, 60]);
    expect(below.rect.y).toBe(64);
    text.text = 'one';
    text.document!.updateLayout();
    expect(below.rect.y).toBe(24);
  });

  test('text in a row gets what the ones before it left over', () => {
    const root = new UICanvas();
    const row = root.addChild(new UIHBox(), { offsets: [0, 0, 100, 100] });
    row.addChild(sized(40, 10));
    const text = row.addChild(new MonoText('one two', { wrap: true }));
    layout(root);
    expect(text.paragraph!.lines.length).toBe(2);
    expect(text.rect.width).toBe(30);
  });

  test('a size that comes out of a sum does not make text wrap', () => {
    const root = new UICanvas();
    const row = root.addChild(new UIHBox().set({ spacing: 0.1 }), { autoSize: true });
    row.addChild(sized(0.3, 1));
    row.addChild(sized(0.7, 1));
    const text = row.addChild(new MonoText('one two', { wrap: true, fontSize: 13.3 }), { padding: 0.7 });
    layout(root);
    expect(text.paragraph!.lines.length).toBe(1);
  });
});

describe('UIGrid', () => {
  const rects = (grid: UIGrid) =>
    grid.children.map(({ rect: { x, y, width, height } }) => [x, y, width, height]);

  test('fills the cells row by row, as large as what is in them', () => {
    const grid = new UIGrid().set({ columns: 3, columnSpacing: 10, rowSpacing: 5 });
    for (const [width, height] of [
      [20, 20],
      [40, 30],
      [10, 10],
      [30, 10]
    ]) {
      grid.addChild(sized(width, height));
    }
    const root = new UICanvas();
    root.addChild(grid, { autoSize: true });
    layout(root);
    expect([grid.actualWidth, grid.actualHeight]).toEqual([100, 45]);
    expect(rects(grid)).toEqual([
      [0, 0, 30, 30],
      [40, 0, 40, 30],
      [90, 0, 10, 30],
      [0, 35, 30, 10]
    ]);
  });

  test('shares what is left over', () => {
    const grid = new UIGrid().set({ columns: 3, columnFill: [0, 1, 3], rowFill: [1] });
    grid.addChild(sized(100, 20), { hAlign: 'start', vAlign: 'end' });
    grid.addChild(sized(500, 20));
    grid.addChild(sized(10, 20));
    layout(grid);
    expect(rects(grid)).toEqual([
      [0, 480, 100, 20],
      [100, 0, 225, 500],
      [325, 0, 675, 500]
    ]);
  });

  test('children can cover several cells, and go to given ones', () => {
    const grid = new UIGrid().set({ columns: 4, columnFill: [1], rowFill: [1] });
    const add = (slot: object) => grid.addChild(sized(10, 10), slot);
    add({ columnSpan: 3 });
    add({ rowSpan: 2 });
    add({ row: 1, column: 1 });
    add({});
    add({});
    add({});
    layout(grid, 1000, 500);
    const cell = ([x, y, width, height]: number[]) => [x / 250, y / 250, width / 250, height / 250];
    expect(rects(grid).map(cell)).toEqual(
      [
        [0, 0, 3, 1],
        [3, 0, 1, 2],
        [1, 1, 1, 1],
        [0, 1, 1, 1],
        [2, 1, 1, 1],
        [0, 2, 1, 1]
      ].map(([x, y, w, h]) => [x, (y * 2) / 3, w, (h * 2) / 3].map((v) => expect.closeTo(v, 5)))
    );
  });
});

describe('UIOverlay and UIBox', () => {
  test('align each child in the padded space', () => {
    const overlay = new UIOverlay();
    const filled = overlay.addChild(sized(10, 10), { padding: [1, 2, 3, 4] });
    const end = overlay.addChild(sized(100, 50), {
      hAlign: 'end',
      vAlign: 'center',
      padding: [0, 0, 20, 10]
    });
    layout(overlay);
    expect(rectOf(filled)).toEqual([1, 2, 996, 494]);
    expect(rectOf(end)).toEqual([880, 220, 100, 50]);
  });

  test('a button is as large as its text with some space around', () => {
    const root = new UICanvas();
    const button = root.addChild(new UIButton(), { autoSize: true });
    const text = button.addChild(new MonoText('OK'));
    layout(root);
    expect(rectOf(button)).toEqual([0, 0, 20 + 40, 20 + 20]);
    expect(rectOf(text)).toEqual([20, 10, 20, 20]);
  });
});

describe('UIElement', () => {
  test('size properties override the content', () => {
    const root = new UICanvas();
    const a = root.addChild(new UIBox().set({ minSize: [50, 0], maxSize: [0, 30] }), { autoSize: true });
    a.addChild(sized(20, 80));
    layout(root);
    expect(rectOf(a)).toEqual([0, 0, 50, 30]);
    a.width = 70;
    root.document!.updateLayout();
    expect(rectOf(a)).toEqual([0, 0, 70, 30]);
  });

  test('measures again only what changed', () => {
    const root = new UIVBox();
    const first = root.addChild(new MonoText('first'));
    const second = root.addChild(new MonoText('second'));
    layout(root);
    const [a, b] = [first.measureCount, second.measureCount];
    first.text = 'changed';
    root.document!.updateLayout();
    expect(first.measureCount).toBeGreaterThan(a);
    expect(second.measureCount).toBeLessThanOrEqual(b + 1);
  });

  test('render transforms move pixels and hits, not the layout', () => {
    const root = new UIHBox();
    const turned = root.addChild(sized(100, 100), { vAlign: 'start' });
    const next = root.addChild(sized(10, 10));
    turned.set({ rotation: 90, translation: [5, 0], pivot: 0, scale: 2 });
    layout(root);
    expect(next.rect.x).toBe(100);
    // The x axis points down now, the y axis to the left
    const p = turned.documentTransform.transformPoint(10, 20);
    expect(p.x).toBeCloseTo(5 - 40);
    expect(p.y).toBeCloseTo(20);
    const back = turned.documentToLocal(p.x, p.y);
    expect(back.x).toBeCloseTo(10);
    expect(back.y).toBeCloseTo(20);
  });

  test('can not be put into itself, and moves between containers', () => {
    const a = new UICanvas();
    const b = a.addChild(new UIHBox());
    const c = b.addChild(new UIElement(), { padding: 3, vAlign: 'end' });
    expect(() => b.addChild(a)).toThrow();
    const overlay = a.addChild(new UIOverlay());
    overlay.addChild(c);
    expect(b.children).toEqual([]);
    expect(c.slot.constructor.name).toBe('UIOverlaySlot');
    expect((c.slot as any).vAlign).toBe('end');
    const document = layout(a);
    expect(c.document).toBe(document);
    c.remove();
    expect(c.document).toBeNull();
  });
});

describe('scale modes', () => {
  test.each([
    ['scaleToFit', 2000, 700, 1.4],
    ['shortestSide', 2000, 700, 1.4],
    ['longestSide', 2000, 700, 2],
    ['horizontal', 1500, 700, 1.5],
    ['vertical', 1500, 700, 1.4],
    ['none', 1500, 700, 1]
  ] as const)('%s', (mode, width, height, scale) => {
    const root = new UICanvas();
    const document = layout(root);
    document.scaleMode = mode;
    document.setTargetSize(width, height);
    document.updateLayout();
    expect(document.scale).toBeCloseTo(scale);
    // No bars at the sides: the root covers all of the screen
    expect(root.rect.width * document.scale).toBeCloseTo(width);
    expect(root.rect.height * document.scale).toBeCloseTo(height);
  });
});

describe('containers made by users', () => {
  test('place children anywhere, in any size and at any angle', () => {
    class Circle extends UIPanel {
      measure(availableWidth: number, availableHeight: number) {
        this.children.forEach((child) => this.measureChild(child, availableWidth, availableHeight));
        return { width: 200, height: 200 };
      }
      arrange(width: number, height: number) {
        this.children.forEach((child, i) => {
          const angle = (i / this.children.length) * 360;
          const { width: w, height: h } = child.desiredSize;
          const x = width / 2 + Math.sin((angle * Math.PI) / 180) * 80;
          const y = height / 2 - Math.cos((angle * Math.PI) / 180) * 80;
          this.arrangeChild(child, x - w / 2, y - h / 2, w, h, angle);
        });
      }
    }
    const root = new UICanvas();
    const circle = root.addChild(new Circle(), { autoSize: true });
    const items = [0, 1, 2, 3].map(() => circle.addChild(sized(20, 10)));
    layout(root);
    expect(rectOf(circle)).toEqual([0, 0, 200, 200]);
    const { x, y, width, height } = items[1].documentBounds;
    // Turned by a quarter at the right side
    expect([x, y, width, height].map((v) => Math.round(v))).toEqual([175, 90, 10, 20]);
  });
});
