import { MemoryFS } from '@zephyr3d/base';
import { setApp } from '../../../libs/scene/src/app/api';
import type { UICanvasSlot, UIHBox, UIPanel } from '@zephyr3d/scene';
import { Locale, ResourceManager, UIBox, UICanvas, UIDocument } from '@zephyr3d/scene';
import {
  addElement,
  createElement,
  describeElementClass,
  findElementByPath,
  getElementPath,
  getElementSpec,
  listElements,
  requireElement,
  setDocumentProperties,
  setElementProperties,
  setSlotProperties,
  showOnScreen
} from '../../../utility/editor/src/core/services/uielements';
import type { UIScreenInsets } from '../../../utility/editor/src/core/services/uielements';
import {
  getContentRect,
  getSnapLines,
  getStackIndex,
  moveOffsets,
  pickContainer,
  pickElement,
  resizeOffsets,
  setAlignment,
  setAnchors,
  snap
} from '../../../utility/editor/src/core/services/uicanvas';
import { checkUIDocument } from '../../../utility/editor/src/core/services/uicheck';
import type { SessionFile } from '../../../utility/editor/src/core/services/assetsession';
import { UIEditSession, formatUIFile } from '../../../utility/editor/src/core/services/uieditsession';
import {
  addNewElement,
  alignSelected,
  copySelected,
  deleteSelected,
  duplicateSelected,
  moveElements,
  pasteElements,
  reorderSelected,
  wrapSelected
} from '../../../utility/editor/src/core/services/uieditactions';

const VFS = new MemoryFS();
const resourceManager = new ResourceManager(VFS);
setApp({ engine: { VFS, resourceManager } } as any);

class TestFile implements SessionFile {
  path = '/assets/test.zui';
  disposed = false;
  constructor(public text: string) {}
  async readText() {
    return this.text;
  }
  async write(text: string) {
    this.text = text;
  }
  dispose() {
    this.disposed = true;
  }
}

/**
 * A canvas of 1000 x 500 with a box at 100, 100 of 200 x 100, one at the right bottom, and a row with
 * three boxes of 50 x 50
 */
async function openSession() {
  const document = new UIDocument();
  setDocumentProperties(document, { designWidth: 1000, designHeight: 500 });
  await addElement(document.root, {
    class: 'Box',
    name: 'left',
    slot: { offsets: [100, 100, 200, 100] }
  });
  await addElement(document.root, {
    class: 'box',
    name: 'corner',
    slot: { anchor: 'bottom right', position: [-10, -20], size: [80, 40] }
  });
  await addElement(document.root, {
    class: 'UIHBox',
    name: 'row',
    properties: { spacing: 10 },
    slot: { position: [0, 300], size: [400, 60] },
    children: ['a', 'b', 'c'].map((name) => ({
      class: 'UIBox',
      name,
      properties: { width: 50, height: 50 }
    }))
  });
  const file = new TestFile(formatUIFile(await resourceManager.serializeObject(document)));
  document.dispose();
  const session = await UIEditSession.load(file);
  return {
    file,
    session,
    get: (name: string) => (session.document.root as UIPanel) && session.document.get(name)
  };
}

const rectOf = (session: UIEditSession, name: string) => {
  session.document.updateLayout();
  const { x, y, width, height } = session.document.get(name).documentBounds;
  return [x, y, width, height].map(Math.round);
};
const namesOf = (panel: unknown) => (panel as UIPanel).children.map(({ name }) => name);

describe('elements by description', () => {
  test('names of classes and properties may be written in several ways', async () => {
    const element = (await createElement({
      class: 'vbox',
      name: 'list',
      properties: { spacing: 4, min_size: [10, 20] },
      children: [{ class: 'Image', properties: { Color: '#ff8000', slice: 8 }, slot: { h_align: 'CENTER' } }]
    })) as UIPanel;
    const spec = getElementSpec(element);
    expect(spec).toMatchObject({
      class: 'UIVBox',
      name: 'list',
      properties: { spacing: 4, minSize: [10, 20] },
      children: [
        {
          class: 'UIImage',
          properties: { color: '#ff8000', slice: [8, 8, 8, 8] },
          slot: { hAlign: 'center' }
        }
      ]
    });
    // What is described can be made again
    expect(getElementSpec(await createElement(spec))).toEqual(spec);
  });

  test('mistakes are told apart and change nothing', async () => {
    const box = new UIBox();
    box.width = 7;
    expect(() => setElementProperties(box, { width: 9, colour: 'red' })).toThrow(
      /no property 'colour'.*color/
    );
    expect(() => setElementProperties(box, { width: 'wide' })).toThrow(/width takes a number/);
    expect(() => setElementProperties(box, { opacity: 2 })).toThrow(/from 0 up to 1/);
    expect(() => setElementProperties(box, { visibility: 'gone' })).toThrow(/one of visible/);
    expect(box.width).toBe(7);
    await expect(createElement({ class: 'Slidebar' })).rejects.toThrow(/no element class 'Slidebar'/);
    await expect(createElement({ class: 'Box', color: 'red' } as any)).rejects.toThrow(/into properties/);
    await expect(
      createElement({ class: 'HBox', name: 'bar', children: [{ class: 'Text', properties: { size: 3 } }] })
    ).rejects.toThrow(/\[bar > Text\] Text has no property 'size'/);
    await expect(
      addElement((await createElement({ class: 'Text' })) as any, { class: 'Box' })
    ).rejects.toThrow(/can not have children/);
  });

  test('anchors in a canvas have margins or a size, whichever they need', async () => {
    const canvas = new UICanvas();
    const document = new UIDocument(canvas);
    document.setTargetSize(1920, 1080);
    const box = await addElement(canvas, { class: 'Box', slot: { anchor: 'fill' } });
    const rect = () => {
      document.updateLayout();
      const { x, y, width, height } = box.documentBounds;
      return [x, y, width, height];
    };
    expect(rect()).toEqual([0, 0, 1920, 1080]);
    setSlotProperties(box.slot, { anchor: 'fill', offsets: [10, 20, 30, 40] });
    expect(rect()).toEqual([10, 20, 1880, 1020]);
    setSlotProperties(box.slot, { anchor: 'stretch_bottom', offsets: [0, 0, 0, 80] });
    expect(rect()).toEqual([0, 1000, 1920, 80]);
    setSlotProperties(box.slot, { anchor: 'top_right' });
    expect(rect()).toEqual([0, 0, 1920, 80]);
    setSlotProperties(box.slot, { anchor: 'center', size: [100, 50] });
    expect(rect()).toEqual([910, 515, 100, 50]);
    expect(() => setSlotProperties(box.slot, { anchor: 'stretch_top', size: [1920, 80] })).toThrow(
      /offsets \[left, y, right, height\]/
    );
    expect(rect()).toEqual([910, 515, 100, 50]);
    document.dispose();
  });

  test('null returns a property to its default', () => {
    const box = new UIBox();
    setElementProperties(box, { color: '#ff0000', opacity: 0.5 });
    setElementProperties(box, { color: null, opacity: null });
    expect(box.isStyleSet('color')).toBe(false);
    expect(box.opacity).toBe(1);
    expect(getElementSpec(box).properties).toBeUndefined();
  });

  test('classes are described with their slots', async () => {
    const info = await describeElementClass('canvas');
    expect(info.container).toBe(true);
    expect(info.slot!.map(({ name }) => name)).toContain('anchorMin');
    const text = await describeElementClass('Text');
    expect(text.properties.find(({ name }) => name === 'align')).toMatchObject({
      values: ['left', 'center', 'right'],
      resettable: true
    });
  });
});

describe('the canvas', () => {
  test('finds what is under the mouse', async () => {
    const { session } = await openSession();
    const { document } = session;
    expect(pickElement(document, 150, 150)!.name).toBe('left');
    expect(pickElement(document, 5, 305)!.name).toBe('a');
    // Between two boxes there is only the row
    expect(pickElement(document, 55, 305)!.name).toBe('row');
    expect(pickElement(document, 600, 50)).toBeNull();
    expect(pickContainer(document, 600, 50) === document.root).toBe(true);
    expect(pickContainer(document, 55, 305).name).toBe('row');
  });

  test('moves and resizes elements by any edge, whatever they are attached to', async () => {
    const { session, get } = await openSession();
    const corner = get('corner').slot as UICanvasSlot;
    expect(rectOf(session, 'corner')).toEqual([910, 440, 80, 40]);
    moveOffsets(corner, corner.offsets, -10, 5);
    expect(rectOf(session, 'corner')).toEqual([900, 445, 80, 40]);
    resizeOffsets(corner, corner.offsets, { width: 80, height: 40 }, { left: true, bottom: true }, -20, 10);
    expect(rectOf(session, 'corner')).toEqual([880, 445, 100, 50]);
    // Not smaller than nothing
    resizeOffsets(corner, corner.offsets, { width: 100, height: 50 }, { right: true }, -500, 0);
    expect(rectOf(session, 'corner')).toEqual([880, 445, 1, 50]);
  });

  test('anchors and alignment change without moving the element', async () => {
    const { session, get } = await openSession();
    const slot = get('left').slot as UICanvasSlot;
    const canvas = getContentRect(session.document.root as UIPanel);
    setAnchors(slot, canvas, get('left').rect, [0, 1], [1, 1]);
    expect(rectOf(session, 'left')).toEqual([100, 100, 200, 100]);
    expect(Array.from(slot.offsets)).toEqual([100, -400, 700, 100]);
    setAlignment(slot, { width: 200, height: 100 }, [0, 1]);
    expect(rectOf(session, 'left')).toEqual([100, 100, 200, 100]);
    expect(slot.offsets.y).toBe(-300);
    resizeOffsets(slot, slot.offsets, { width: 200, height: 100 }, { left: true, right: true }, 0, 0);
    moveOffsets(slot, slot.offsets, 50, 0);
    expect(rectOf(session, 'left')).toEqual([150, 100, 200, 100]);
  });

  test('snaps to the nearest line', async () => {
    const { session, get } = await openSession();
    const lines = getSnapLines(session.document.root as UIPanel, [get('left')]);
    expect(lines.x).toEqual(expect.arrayContaining([0, 500, 1000, 910, 950, 990]));
    expect(lines.x).not.toContain(100);
    expect(snap([496, 596], lines.x, 6)).toEqual({ offset: 4, line: 500 });
    expect(snap([480], lines.x, 6)).toBeNull();
  });
});

describe('an edit session', () => {
  test('undoes and redoes, and knows what is to be saved', async () => {
    const { session, file, get } = await openSession();
    expect([session.dirty, session.canUndo, session.canRedo]).toEqual([false, false, false]);
    session.select([get('left')]);
    setElementProperties(get('left'), { opacity: 0.5 });
    await session.commit('Fade');
    expect(await session.commit('Nothing')).toBe(false);
    expect(session.dirty).toBe(true);
    await session.edit('Rename', 'agent', () => setElementProperties(get('left'), { name: 'west' }));
    expect(session.history).toEqual([
      { desc: 'Fade', origin: 'user', done: true },
      { desc: 'Rename', origin: 'agent', done: true }
    ]);
    expect(session.dirtyByAgentOnly).toBe(false);
    await session.undo();
    expect(get('left').opacity).toBe(0.5);
    // The selection follows the elements made anew
    expect(session.selection.map(({ name }) => name)).toEqual(['left']);
    await session.save();
    expect([session.dirty, JSON.parse(file.text).type]).toEqual([false, 'UIDocument']);
    await session.undo();
    expect([get('left').opacity, session.dirty]).toEqual([1, true]);
    await session.redo();
    await session.redo();
    expect(get('west').opacity).toBe(0.5);
    expect(session.dirtyByAgentOnly).toBe(true);
    expect(await session.redo()).toBe(false);
  });

  test('an edit that fails leaves everything as it was', async () => {
    const { session, get } = await openSession();
    await expect(
      session.edit('Bad', 'agent', async (document) => {
        get('left').dispose();
        await addElement(document.root, { class: 'Nothing' });
      })
    ).rejects.toThrow(/Nothing/);
    expect(namesOf(session.document.root)).toEqual(['left', 'corner', 'row']);
    expect([session.dirty, session.canUndo]).toEqual([false, false]);
  });

  test('takes over changes of the file, unless there is something to save', async () => {
    const { session, file, get } = await openSession();
    const other = file.text.replace('"left"', '"other"');
    file.text = other;
    await session.fileChanged();
    expect([namesOf(session.document.root)[0], session.dirty]).toEqual(['other', false]);
    setElementProperties(get('row'), { spacing: 20 });
    file.text = other.replace('"corner"', '"edge"');
    await session.fileChanged();
    expect([session.conflict, namesOf(session.document.root)[1]]).toEqual([true, 'corner']);
    await session.reload();
    expect([session.conflict, session.dirty, namesOf(session.document.root)[1]]).toEqual([
      false,
      false,
      'edge'
    ]);
    // What was not saved is not lost
    await session.undo();
    expect((get('row') as UIHBox).spacing).toBe(20);
    session.close();
    expect(file.disposed).toBe(true);
    await expect(session.save()).rejects.toThrow(/not being edited/);
  });
});

test('paths of moved assets are changed in the history too', async () => {
  const { session, file, get } = await openSession();
  await session.edit('Set Image', 'user', () =>
    setElementProperties(get('corner'), { image: '/assets/old.png' })
  );
  await session.save();
  await session.edit('Set Color', 'user', () => setElementProperties(get('corner'), { color: '#ff0000' }));
  session.select([get('corner')]);
  const update = (text: string) => text.split('/assets/old.png').join('/assets/new.png');
  file.text = update(file.text);
  await session.updatePaths(update);
  await session.fileChanged();
  expect([session.conflict, session.dirty]).toEqual([false, true]);
  expect(session.selection[0] === get('corner')).toBe(true);
  const imageOf = () => (get('corner') as UIBox).image;
  expect(imageOf()).toBe('/assets/new.png');
  await session.undo();
  expect([imageOf(), session.dirty]).toEqual(['/assets/new.png', false]);
  expect(session.history.map(({ desc }) => desc)).toEqual(['Set Image', 'Set Color']);
  await session.undo();
  expect(imageOf()).toBeNull();
});

describe('what is done with the selected elements', () => {
  test('delete, copy, paste and duplicate', async () => {
    const { session, get } = await openSession();
    session.select([get('row'), get('b'), get('left')]);
    const copies = copySelected(session);
    // b comes with the row it is in
    expect(copies.map(({ name }) => name)).toEqual(['left', 'row']);
    await deleteSelected(session);
    expect(namesOf(session.document.root)).toEqual(['corner']);
    await session.undo();
    await pasteElements(session, copies, session.document.root as UIPanel);
    expect(namesOf(session.document.root)).toEqual(['left', 'corner', 'row', 'left_2', 'row_2']);
    expect(namesOf(get('row_2'))).toEqual(['a_2', 'b_2', 'c_2']);
    expect(rectOf(session, 'left_2')).toEqual([120, 120, 200, 100]);
    session.select([get('b')]);
    await duplicateSelected(session);
    expect(namesOf(get('row'))).toEqual(['a', 'b', 'b_3', 'c']);
    expect(session.selection.map(getElementPath)).toEqual(['/2/2']);
  });

  test('into other containers', async () => {
    const { session, get } = await openSession();
    session.select([get('c')]);
    await moveElements(session, getElementPath(get('c')), get('row') as UIPanel, 0);
    expect(namesOf(get('row'))).toEqual(['c', 'a', 'b']);
    await moveElements(session, getElementPath(get('left')), get('row') as UIPanel, 1);
    expect(namesOf(get('row'))).toEqual(['c', 'left', 'a', 'b']);
    // Its size came from the canvas, an empty box would be gone. The row stretches it to its height.
    expect(rectOf(session, 'left').slice(2)).toEqual([200, 60]);
    const before = rectOf(session, 'a');
    await moveElements(session, getElementPath(get('a')), session.document.root as UIPanel, 0);
    expect(namesOf(session.document.root)).toEqual(['a', 'corner', 'row']);
    expect(rectOf(session, 'a')).toEqual(before);
    await expect(moveElements(session, '/2', get('row') as UIPanel, 0)).rejects.toThrow(/into itself/);
    expect(namesOf(session.document.root)).toEqual(['a', 'corner', 'row']);
  });

  test('wrap, order and line up', async () => {
    const { session, get } = await openSession();
    const before = ['left', 'corner'].map((name) => rectOf(session, name));
    session.select([get('left'), get('corner')]);
    await wrapSelected(session, 'UICanvas');
    expect(namesOf(session.document.root)).toEqual(['canvas', 'row']);
    expect(rectOf(session, 'canvas')).toEqual([100, 100, 890, 380]);
    expect(['left', 'corner'].map((name) => rectOf(session, name))).toEqual(before);
    session.select([get('left'), get('corner')]);
    await alignSelected(session, 'right');
    expect(rectOf(session, 'left')[0] + 200).toBe(990);
    await reorderSelected(session, -1);
    expect(namesOf(get('canvas'))).toEqual(['left', 'corner']);
    session.select([get('left')]);
    await reorderSelected(session, 1);
    expect(namesOf(get('canvas'))).toEqual(['corner', 'left']);
    session.select([get('canvas')]);
    await alignSelected(session, 'left');
    expect(rectOf(session, 'canvas')[0]).toBe(0);
  });

  test('add at a point or in the middle', async () => {
    const { session, get } = await openSession();
    const root = session.document.root as UIPanel;
    await addNewElement(session, 'UIBox', root, undefined, { x: 500, y: 250 });
    expect(rectOf(session, 'box')).toEqual([300, 100, 400, 300]);
    await addNewElement(session, 'UIBox', session.document.root as UIPanel);
    expect(rectOf(session, 'box_2')).toEqual([300, 100, 400, 300]);
    expect((get('box_2').slot as UICanvasSlot).anchorMin.x).toBe(0.5);
    await addNewElement(session, 'UIImage', get('row') as UIPanel, 1);
    expect(namesOf(get('row'))).toEqual(['a', 'image', 'b', 'c']);
    expect(rectOf(session, 'image').slice(2)).toEqual([200, 60]);
  });

  test('elements of a safe area are placed relative to what is left of the screen', async () => {
    const { session, get } = await openSession();
    await addNewElement(session, 'UISafeArea', session.document.root as UIPanel);
    showOnScreen(session.document, 1000, 500, { left: 100, top: 0, right: 50, bottom: 40 });
    const area = get('safeArea') as UIPanel;
    expect(rectOf(session, 'safeArea')).toEqual([0, 0, 1000, 500]);
    expect(getContentRect(area)).toEqual({ x: 100, y: 0, width: 850, height: 460 });
    // Dropped there: what is empty of it takes elements
    expect(pickContainer(session.document, 600, 400)).toBe(area);
    await addNewElement(session, 'UIBox', area, undefined, { x: 500, y: 250 });
    // The edit has made another document
    const show = () =>
      showOnScreen(session.document, 1000, 500, { left: 100, top: 0, right: 50, bottom: 40 });
    show();
    expect(rectOf(session, 'box')).toEqual([300, 100, 400, 300]);
    const slot = get('box').slot as UICanvasSlot;
    expect(slot.offsets.x).toBe(200);
    setAnchors(slot, getContentRect(get('safeArea') as UIPanel), get('box').rect, [1, 1], [1, 1]);
    expect(rectOf(session, 'box')).toEqual([300, 100, 400, 300]);
    showOnScreen(session.document);
    expect(rectOf(session, 'box')).toEqual([350, 140, 400, 300]);
  });

  test('what is dropped does not go into a layer over the whole screen', async () => {
    const { session, get } = await openSession();
    await addNewElement(session, 'UINodeLayer', session.document.root as UIPanel);
    expect(rectOf(session, 'nodeLayer')).toEqual([0, 0, 1000, 500]);
    expect(pickContainer(session.document, 600, 200)).toBe(session.document.root);
    await addNewElement(session, 'UIProgressBar', get('nodeLayer') as UIPanel);
    // There is no scene here, so it is shown in the middle
    expect(rectOf(session, 'progress')).toEqual([420, 242, 160, 16]);
  });

  test('the place in a row a dragged element goes to', async () => {
    const { session, get } = await openSession();
    session.document.updateLayout();
    const row = get('row') as UIHBox;
    const index = (x: number) => getStackIndex(row, get('a'), x, 10);
    expect([index(5), index(80), index(90), index(300)]).toEqual([0, 0, 2, 3]);
  });
});

test('layout problems are found on the screens they happen on', async () => {
  await VFS.writeFile('/assets/there.png', 'x', { encoding: 'utf8', create: true });
  const button = (name: string, slot: Record<string, unknown>) => ({ class: 'Button', name, slot });
  const document = new UIDocument(
    (await createElement({
      class: 'Canvas',
      children: [
        button('left', { anchor: 'top_left', position: [0, 0], size: [700, 60] }),
        button('right', { anchor: 'top_right', position: [0, 0], size: [700, 60] }),
        button('corner', { anchor: 'bottom_right', position: [20, 0], size: [200, 60] }),
        button('gone', { anchor: 'center', size: [0, 60] }),
        { class: 'Image', name: 'a', properties: { image: '/assets/there.png' } },
        { class: 'Image', name: 'b', slot: { position: [0, 200] }, properties: { image: '/assets/lost.png' } }
      ]
    })) as UIPanel
  );
  const issues = await checkUIDocument(
    document,
    [
      [1920, 1080],
      [1080, 1080],
      [480, 270]
    ],
    VFS
  );
  const found = issues.map(({ kind, name, sizes }) => `${kind} ${name} ${sizes.map(([w]) => w).join()}`);
  expect(found.sort()).toEqual([
    'empty gone 1920,1080,480',
    'missing_asset b ',
    'outside corner 1920,1080,480',
    'small corner 480',
    'small left 480',
    'small right 480'
  ]);
  document.updateLayout();
  expect(document.size).toEqual({ width: 1920, height: 1080 });
  document.dispose();
});

test('sounds that are not in their sound bank are found, also in the bank another language has', async () => {
  const bank = (...names: string[]) =>
    JSON.stringify({
      type: 'SoundBank',
      data: {
        source: '/assets/voice.wav',
        cues: Object.fromEntries(names.map((name, i) => [name, { start: i, end: i + 1 }]))
      }
    });
  await VFS.writeFile('/assets/voice.zsnd', bank('ok', 'cancel'), { encoding: 'utf8', create: true });
  await VFS.writeFile('/assets/voice_zh.zsnd', bank('ok'), { encoding: 'utf8', create: true });
  const button = (name: string, y: number, properties: Record<string, unknown>) => ({
    class: 'Button',
    name,
    slot: { position: [0, y], size: [200, 60] },
    properties: { clickSound: '/assets/voice.zsnd', ...properties }
  });
  const document = new UIDocument(
    (await createElement({
      class: 'Canvas',
      children: [
        button('fine', 0, { clickSoundCue: 'ok' }),
        button('typo', 100, { clickSoundCue: 'okay' }),
        button('whole', 200, {}),
        button('german', 300, { clickSoundCue: 'cancel' }),
        button('lost', 400, { clickSound: '/assets/lost.wav' })
      ]
    })) as UIPanel
  );
  const check = async (languages?: Parameters<typeof checkUIDocument>[4]) =>
    (await checkUIDocument(document, [[1920, 1080]], VFS, undefined, languages))
      .filter(({ kind }) => kind.startsWith('missing'))
      .map(({ kind, name, message }) => `${kind} ${name}: ${message.replace(/^.*?(uses|plays)/, '$1')}`);
  const always = [
    'missing_asset lost: uses /assets/lost.wav as clickSound, which does not exist',
    "missing_cue typo: plays 'okay' of /assets/voice.zsnd as clickSound, which is not in the bank",
    'missing_cue whole: plays all of /assets/voice.zsnd as clickSound, set clickSoundCue to one of its sounds'
  ];
  expect((await check()).sort()).toEqual(always);
  const zh = new Locale([
    {
      language: 'zh-CN',
      name: '',
      font: '',
      fontFamily: '',
      texts: {},
      assets: { '/assets/voice.zsnd': '/assets/voice_zh.zsnd' }
    }
  ]);
  const found = await check({ locales: [zh], table: { languages: [], rows: [] } as any });
  expect(found).toContain(
    "missing_cue german: plays 'cancel' of /assets/voice_zh.zsnd as clickSound, which is not in the bank"
  );
  expect(found.some((text) => text.startsWith('missing_cue fine'))).toBe(false);
  document.dispose();
});

test('tells what sticks out of its container, and what is under a notch', async () => {
  const box = (name: string, height: number, slot = {}) => ({
    class: 'Box',
    name,
    slot,
    properties: { width: 100, height }
  });
  const document = new UIDocument(
    (await createElement({
      class: 'Canvas',
      children: [
        {
          class: 'Box',
          name: 'panel',
          slot: { position: [100, 100], size: [300, 200] },
          children: [{ class: 'VBox', name: 'list', children: [box('a', 150), box('b', 90)] }]
        },
        {
          class: 'HBox',
          name: 'fits',
          slot: { position: [500, 100], size: [300, 200] },
          // Meant to be moved over the edge
          children: [box('c', 50), box('d', 50, { padding: [0, -20, 0, 0] })]
        },
        {
          class: 'ScrollView',
          name: 'scroll',
          slot: { position: [900, 100], size: [300, 200] },
          children: [box('e', 150), box('f', 150)]
        },
        { class: 'Image', name: 'background', slot: { anchor: 'fill', offsets: [0, 0, 0, 0] } },
        { class: 'Button', name: 'menu', slot: { position: [20, 500], size: [100, 60] } },
        {
          class: 'SafeArea',
          slot: { anchor: 'fill', offsets: [0, 0, 0, 0] },
          children: [{ class: 'Button', name: 'safe', slot: { position: [0, 700], size: [100, 60] } }]
        }
      ]
    })) as UIPanel
  );
  const check = async (insets?: UIScreenInsets) =>
    (await checkUIDocument(document, [[1920, 1080]], VFS, insets)).map(
      ({ kind, name, message }) => `${kind} ${name}: ${message}`
    );
  const overflow = 'overflow list: list is too small, what is in it sticks out by 40 units at the bottom';
  expect(await check()).toEqual([overflow]);
  expect(await check({ left: 50, top: 0, right: 50, bottom: 30 })).toEqual([
    overflow,
    'unsafe menu: menu is under the notch or the rounded corners by 30 units at the left'
  ]);
  expect(document.safeInsets.left).toBe(0);
  document.dispose();
});

test('what is scrolled out of view is no problem, but focus that goes nowhere is', async () => {
  const row = (name: string, properties: Record<string, unknown> = {}) => ({
    class: 'Slider',
    name,
    properties: { height: 50, ...properties }
  });
  const document = new UIDocument(
    (await createElement({
      class: 'Canvas',
      children: [
        {
          class: 'ScrollView',
          slot: { anchor: 'top_left', position: [0, 0], size: [400, 130] },
          children: [row('a', { focusUp: 'b' }), row('b'), row('c', { focusDown: 'lost' }), row('d')]
        },
        {
          class: 'Grid',
          properties: { columns: 2, columnFill: [0, 1] },
          slot: { anchor: 'top_right', position: [0, 0], size: [600, 300] },
          children: [row('e'), row('f', { focusLeft: 'e' })]
        }
      ]
    })) as UIPanel
  );
  document.defaultFocus = 'nothing';
  const issues = await checkUIDocument(document, [[1920, 1080]], VFS);
  expect(issues.map(({ kind, name, message }) => `${kind} ${name} ${/'(\w+)'/.exec(message)?.[1]}`)).toEqual([
    'missing_element  nothing',
    'missing_element c lost'
  ]);
  document.dispose();
});

test('selecting an element scrolls to it', async () => {
  const { session, get } = await openSession();
  const view = (await createElement({
    class: 'ScrollView',
    name: 'view',
    children: Array.from({ length: 10 }, (_, i) => ({
      class: 'Button',
      name: `r${i}`,
      properties: { height: 50 }
    }))
  })) as UIPanel;
  (session.document.root as UICanvas).addChild(view, { size: [100, 200] });
  session.select([get('r7')]);
  expect((view as unknown as { scrollOffset: number }).scrollOffset).toBe(200);
  // The button that is at the top of the view now
  const { x, y } = view.documentBounds;
  expect(pickElement(session.document, x + 5, y + 5)?.name).toBe('r4');
});

test('elements are found by name or path', async () => {
  const { session, get } = await openSession();
  const { document } = session;
  expect(listElements(document).map(getElementPath)).toEqual(['/', '/0', '/1', '/2', '/2/0', '/2/1', '/2/2']);
  expect(requireElement(document, 'b') === findElementByPath(document, '/2/1')).toBe(true);
  expect(requireElement(document, '/').constructor).toBe(UICanvas);
  setSlotProperties(get('a').slot, { fill: 2 });
  get('a').name = 'b';
  expect(() => requireElement(document, 'b')).toThrow(/2 elements are named 'b'.*\/2\/0, \/2\/1/);
  expect(() => requireElement(document, '/5')).toThrow(/no element at/);
});
