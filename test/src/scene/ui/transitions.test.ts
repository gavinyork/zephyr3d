import { UIDocument } from '../../../../libs/scene/src/ui/document';
import { UIElement } from '../../../../libs/scene/src/ui/element';
import { UICanvas, UIVBox } from '../../../../libs/scene/src/ui/panels';
import { UIBox, UIButton } from '../../../../libs/scene/src/ui/widgets';

/** Runs for some time in steps of 25 milliseconds */
function run(document: UIDocument, seconds: number) {
  for (let i = Math.round(seconds / 0.025); i > 0; i--) {
    document.update(0.025);
  }
}

function make(designMode = false) {
  const root = new UICanvas();
  const document = new UIDocument(root, designMode);
  document.setTargetSize(1920, 1080);
  const panel = root.addChild(new UIBox(), { offsets: [100, 100, 200, 100] });
  panel.showEffect = 'fade';
  return { root, document, panel };
}

describe('effects elements appear with', () => {
  test('play when the document is first shown, and not before', () => {
    const { document, panel } = make();
    panel.visible = false;
    panel.visible = true;
    expect(panel._showOpacity).toBe(1);
    document.update(0);
    expect(panel._showOpacity).toBe(0);
    run(document, 0.1);
    expect(panel._showOpacity).toBeCloseTo(0.5);
    run(document, 0.1);
    expect(panel._showOpacity).toBe(1);
  });
  test('are left out while the document is edited', () => {
    const { document, panel } = make(true);
    document.update(0);
    expect(panel._showOpacity).toBe(1);
    panel.visible = false;
    expect(panel._isDrawn).toBe(false);
  });
  test('a frame that takes long does not skip them', () => {
    const { document, panel } = make();
    document.update(2);
    expect(panel._presence).toBeCloseTo(0.25);
  });
  test('slide in from a side, and grow', () => {
    const { document, panel } = make();
    panel.set({ showEffect: 'fromLeft', showDistance: 80 });
    document.update(0);
    document.updateLayout();
    expect(panel.documentBounds).toMatchObject({ x: 20, y: 100, width: 200 });
    panel.showEffect = 'fromBottom';
    panel.invalidateLayout();
    document.updateLayout();
    expect(panel.documentBounds).toMatchObject({ x: 100, y: 180 });
    panel.showEffect = 'zoom';
    panel.invalidateLayout();
    document.updateLayout();
    expect(panel.documentBounds).toEqual({ x: 125, y: 112.5, width: 150, height: 75 });
    run(document, 0.2);
    document.updateLayout();
    expect(panel.documentBounds).toEqual({ x: 100, y: 100, width: 200, height: 100 });
  });
  test('begin after a delay, but end at once', () => {
    const { document, panel } = make();
    panel.showDelay = 0.1;
    document.update(0);
    run(document, 0.1);
    expect(panel._presence).toBe(0);
    run(document, 0.2);
    expect(panel._presence).toBe(1);
    panel.visible = false;
    run(document, 0.1);
    expect(panel._presence).toBeCloseTo(0.5);
  });
  test('an element keeps its space until it is gone, and gets no input meanwhile', async () => {
    const list = new UIVBox();
    const document = new UIDocument(list);
    document.setTargetSize(1920, 1080);
    const first = list.addChild(new UIButton());
    const second = list.addChild(new UIButton());
    first.set({ height: 50, showEffect: 'fade' });
    second.height = 50;
    document.update(0);
    run(document, 0.2);
    first.focus();
    document.updateLayout();
    expect(document.hitTest(10, 10)).toBe(first);
    let gone = false;
    const hidden = first.hide().then(() => (gone = true));
    expect(first.visible).toBe(false);
    expect(document.focusedElement).toBeNull();
    document.updateLayout();
    expect(second.rect.y).toBe(50);
    expect(document.hitTest(10, 10)).toBeNull();
    run(document, 0.1);
    await Promise.resolve();
    expect(gone).toBe(false);
    expect(first._showOpacity).toBeCloseTo(0.5);
    run(document, 0.1);
    await hidden;
    document.updateLayout();
    expect(first._isDrawn).toBe(false);
    expect(second.rect.y).toBe(0);
  });
  test('come back from where they are when an element is shown again', async () => {
    const { document, panel } = make();
    document.update(0);
    run(document, 0.2);
    void panel.hide();
    run(document, 0.1);
    const shown = panel.show();
    expect(panel._presence).toBeCloseTo(0.5);
    run(document, 0.1);
    await shown;
    expect(panel._presence).toBe(1);
    expect(panel._isDrawn).toBe(true);
  });
  test('of what is in an element play when that is shown and hidden', () => {
    const { document, root } = make();
    const menu = root.addChild(new UIVBox());
    const first = menu.addChild(new UIBox());
    const second = menu.addChild(new UIBox());
    const hidden = menu.addChild(new UIBox());
    first.showEffect = second.showEffect = hidden.showEffect = 'fade';
    hidden.visible = false;
    second.showDuration = 0.4;
    menu.visible = false;
    document.update(0);
    menu.visible = true;
    expect([first._presence, second._presence, hidden._isDrawn]).toEqual([0, 0, false]);
    run(document, 0.4);
    expect([first._presence, second._presence]).toEqual([1, 1]);
    menu.visible = false;
    run(document, 0.2);
    // It waits for the last one, and the first one does not come back meanwhile
    expect([menu._isDrawn, first._presence]).toEqual([true, 0]);
    run(document, 0.2);
    expect(menu._isDrawn).toBe(false);
    menu.visible = true;
    expect([first._presence, second._presence]).toEqual([0, 0]);
  });
  test('play for elements put into a document, not for those moved in it', () => {
    const { document, root } = make();
    document.update(0);
    const toast = new UIBox();
    toast.showEffect = 'fromTop';
    root.addChild(toast);
    expect(toast._presence).toBe(0);
    run(document, 0.2);
    root.insertChild(toast, 0);
    expect(toast._presence).toBe(1);
  });
  test('end when an element is taken out', async () => {
    const { document, panel, root } = make();
    document.update(0);
    const hidden = panel.hide();
    panel.remove();
    expect([panel._presence, panel._isDrawn]).toEqual([1, false]);
    document.update(0.01);
    await hidden;
    const other = root.addChild(new UIElement());
    other.showEffect = 'fade';
    const shown = other.show();
    document.dispose();
    await shown;
  });
  test('an element without one is there and gone at once', async () => {
    const { document, root } = make();
    const plain = root.addChild(new UIBox());
    document.update(0);
    await plain.hide();
    expect(plain._isDrawn).toBe(false);
    await plain.show();
    expect([plain._isDrawn, plain._showOpacity]).toEqual([true, 1]);
  });
});
