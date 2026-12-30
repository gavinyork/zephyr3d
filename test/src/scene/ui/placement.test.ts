import { Matrix4x4, Vector3 } from '@zephyr3d/base';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import type { UIElement } from '../../../../libs/scene/src/ui/element';
import { UINodeLayer } from '../../../../libs/scene/src/ui/node_layer';
import { UISafeArea } from '../../../../libs/scene/src/ui/safe_area';
import type { UINodeSlot } from '../../../../libs/scene/src/ui/slot';
import { UIBox, UIButton } from '../../../../libs/scene/src/ui/widgets';

/** A camera at (0, 0, 10) that looks along -z and sees 20 x 10 units at the origin */
function makeCamera(viewport: number[] | null = null) {
  const eye = new Vector3(0, 0, 10);
  const viewMatrix = Matrix4x4.translation(new Vector3(0, 0, -10));
  const projection = Matrix4x4.perspective(2 * Math.atan(0.5), 2, 1, 100);
  return {
    viewport,
    viewMatrix,
    viewProjectionMatrix: Matrix4x4.multiply(projection, viewMatrix),
    getWorldPosition: () => eye
  };
}

function makeNode(x: number, y: number, z: number, camera = makeCamera()) {
  const position = new Vector3(x, y, z);
  return {
    name: 'node',
    hidden: false,
    attached: true,
    disposed: false,
    position,
    scene: { mainCamera: camera },
    getWorldPosition: (out: Vector3) => out.setXYZ(position.x, position.y, position.z)
  };
}

function setup(manager: any = null) {
  const layer = new UINodeLayer();
  const document = new UIDocument(layer);
  document.scaleMode = 'none';
  document.setTargetSize(2000, 1000);
  if (manager) {
    document._setManager({ _elementsMoved() {}, _removeDocument() {}, theme: '', ...manager });
  }
  const follow = () => {
    document.update(0.05);
    document.updateLayout();
    layer._follow();
    document.updateLayout();
  };
  const add = (node: any, slot: object = {}, name = '') => {
    const child = layer.addChild(new UIButton(), { node, ...slot });
    child.name = name;
    child.set({ width: 100, height: 20 });
    return child;
  };
  return { document, layer, follow, add };
}

/** What is compared is told by name, for elements are large to print */
const order = (layer: UINodeLayer) => layer.paintOrder.map(({ name }) => name).join(' ');
const corner = ({ documentBounds: { x, y } }: UIElement) => [x, y];

describe('UINodeLayer', () => {
  test('puts children at their nodes, the nearest in front', () => {
    const { layer, follow, add } = setup();
    const near = makeNode(0, 0, 0);
    const far = makeNode(-20, 10, -10);
    const first = add(near, { offset: [0, 1, 0] }, 'near');
    const second = add(far, {}, 'far');
    follow();
    // 100 pixels for each unit at the origin
    expect(corner(first)).toEqual([950, 380]);
    expect(corner(second)).toEqual([-50, -20]);
    expect(order(layer)).toBe('far near');
    near.position.setXYZ(0.004, 1, 0);
    follow();
    // On whole pixels
    expect(corner(first)).toEqual([950, 280]);
    near.position.setXYZ(0, 0, -30);
    follow();
    expect(order(layer)).toBe('near far');
  });
  test('hides children whose node is not seen', () => {
    const { document, layer, follow, add } = setup();
    const node = makeNode(0, 0, 0);
    const child = add(node, { maxDistance: 15 });
    const isSeen = () => {
      follow();
      const { x, y } = child.documentBounds;
      const isHit = document.hitTest(x + 1, y + 1) === child;
      expect(child.visibleInTree).toBe(isHit);
      expect(layer.paintOrder.includes(child)).toBe(isHit);
      return isHit;
    };
    expect(isSeen()).toBe(true);
    node.position.setXYZ(0, 0, 11);
    expect(isSeen()).toBe(false);
    node.position.setXYZ(0, 0, -6);
    expect(isSeen()).toBe(false);
    node.position.setXYZ(0, 0, 0);
    expect(isSeen()).toBe(true);
    node.hidden = true;
    expect(isSeen()).toBe(false);
    node.hidden = false;
    node.attached = false;
    expect(isSeen()).toBe(false);
  });
  test('children go with the node they were given', async () => {
    const { layer, follow, add } = setup();
    const node = makeNode(0, 0, 0);
    const plain = add(node, {}, 'plain');
    const fading = add(node, {}, 'fading');
    fading.showEffect = 'fade';
    follow();
    follow();
    node.disposed = true;
    follow();
    await Promise.resolve();
    await Promise.resolve();
    expect(plain.disposed).toBe(true);
    expect(order(layer)).toBe('fading');
    for (let i = 0; i < 5; i++) {
      follow();
      await Promise.resolve();
    }
    expect(layer.children.length).toBe(0);
  });
  test('finds nodes by name, and uses the part of the screen the camera covers', () => {
    // The right half, with 200 pixels free above it
    const node = makeNode(0, 0, 0, makeCamera([1000, 0, 1000, 800]));
    let found: unknown = null;
    const find = jest.fn(() => found);
    const { follow, add } = setup({ _findNode: find });
    const child = add('enemy');
    follow();
    follow();
    expect(child.visibleInTree).toBe(false);
    // It does not search in every frame
    expect(find).toHaveBeenCalledTimes(1);
    found = node;
    const now = jest.spyOn(performance, 'now').mockReturnValue(performance.now() + 1000);
    follow();
    now.mockRestore();
    expect(child.visibleInTree).toBe(true);
    expect(corner(child)).toEqual([1450, 580]);
    follow();
    expect(find).toHaveBeenCalledTimes(2);
  });
  test('children stand side by side while there is no scene', () => {
    const { document, add } = setup();
    const first = add('a');
    const second = add('');
    document.updateLayout();
    expect(corner(first)).toEqual([888, 490]);
    expect(corner(second)).toEqual([1012, 490]);
    expect((second.slot as UINodeSlot).node).toBe('');
    expect(second.visibleInTree).toBe(true);
  });
});

describe('UISafeArea', () => {
  test('keeps clear of the edges that are not safe', () => {
    const area = new UISafeArea();
    const document = new UIDocument(area);
    document.setTargetSize(960, 540);
    const child = area.addChild(new UIBox(), { anchorMin: [0, 0], anchorMax: [1, 1], offsets: [0, 0, 0, 0] });
    document.updateLayout();
    expect(child.documentBounds).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
    document.setSafeInsets({ left: 50, top: 0, right: 40, bottom: 20 });
    document.updateLayout();
    expect(document.safeInsets).toEqual({ left: 100, top: 0, right: 80, bottom: 40 });
    expect(child.documentBounds).toEqual({ x: 100, y: 0, width: 1740, height: 1040 });
    area.padLeft = false;
    document.updateLayout();
    expect(child.documentBounds).toEqual({ x: 0, y: 0, width: 1840, height: 1040 });
    // The screen has as many units as before, but the strips cover more of them
    document.setTargetSize(480, 270);
    document.updateLayout();
    expect(child.documentBounds).toEqual({ x: 0, y: 0, width: 1760, height: 1000 });
  });
});
