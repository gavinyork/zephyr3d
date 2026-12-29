import { MemoryFS, PathRedirects } from '@zephyr3d/base';
import { scriptProp } from '../../../../libs/scene/src/app/runtimescript';
import { ScriptAttachment } from '../../../../libs/scene/src/scene/script_attachment';
import { UIDocument } from '../../../../libs/scene/src/ui/document';
import { UIPanel } from '../../../../libs/scene/src/ui/element';
import { UISlider, UIToggle } from '../../../../libs/scene/src/ui/controls';
import { UICanvas, UIGrid, UIHBox } from '../../../../libs/scene/src/ui/panels';
import { registerScriptElements } from '../../../../libs/scene/src/ui/script_element';
import { UIScrollView } from '../../../../libs/scene/src/ui/scroll_view';
import { UINodeLayer } from '../../../../libs/scene/src/ui/node_layer';
import { UISafeArea } from '../../../../libs/scene/src/ui/safe_area';
import type { UINodeSlot } from '../../../../libs/scene/src/ui/slot';
import { UISlot } from '../../../../libs/scene/src/ui/slot';
import { UITextInput } from '../../../../libs/scene/src/ui/text_input';
import { UIButton, UIImage, UIProgressBar, UIText } from '../../../../libs/scene/src/ui/widgets';
import { ResourceManager } from '../../../../libs/scene/src/utility/serialization/manager';

class RadialSlot extends UISlot {
  @scriptProp({ type: 'float', default: 0 })
  angle = 0;
}

class RadialMenu extends UIPanel<RadialSlot> {
  @scriptProp({ type: 'float', default: 100 })
  radius = 100;
  @scriptProp({ type: 'rgba', default: [1, 1, 1, 1] })
  tint = [1, 1, 1, 1];
  @scriptProp({ type: 'asset', default: '' })
  icon = '';
  get slotClass() {
    return RadialSlot;
  }
}

const manager = new ResourceManager(new MemoryFS());

async function roundTrip(document: UIDocument) {
  const json = JSON.parse(JSON.stringify(await manager.serializeObject(document)));
  return { json, copy: (await manager.deserializeObject<UIDocument>(null, json))! };
}

describe('.zui data', () => {
  test('keeps the tree, the slots and what was set', async () => {
    const root = new UICanvas();
    const document = new UIDocument(root);
    document.modal = true;
    document.scripts = [new ScriptAttachment('/assets/menu.ts', { speed: 2 })];
    const row = root.addChild(new UIHBox().set({ name: 'row', spacing: 12 }), {
      anchorMin: [0, 1],
      anchorMax: 1,
      offsets: [10, -100, 10, 80]
    });
    const button = row.addChild(new UIButton().set({ name: 'play', color: '#336699' }), { fill: 2 });
    button.addChild(new UIText().set({ text: '开始', fontSize: 30, wrap: true }));
    row.addChild(new UIProgressBar().set({ value: 0.25, direction: 'left' }));
    row.addChild(new UIImage().set({ image: '/assets/icon.png', rotation: 45, scale: [1, 2] }));

    const { json, copy } = await roundTrip(document);
    expect(copy.modal).toBe(true);
    expect(copy.scripts).toEqual([new ScriptAttachment('/assets/menu.ts', { speed: 2 })]);
    const rowCopy = copy.get('row', UIHBox);
    expect(rowCopy.spacing).toBe(12);
    expect(Array.from((rowCopy.slot as any).offsets)).toEqual([10, -100, 10, 80]);
    expect(Array.from((rowCopy.slot as any).anchorMax)).toEqual([1, 1]);
    const [play, bar, image] = rowCopy.children as [UIButton, UIProgressBar, UIImage];
    expect((play.slot as any).fill).toBe(2);
    expect(Array.from(play.color).map((c) => Math.round(c * 255))).toEqual([0x33, 0x66, 0x99, 255]);
    const text = play.children[0] as UIText;
    expect([text.text, text.fontSize, text.wrap]).toEqual(['开始', 30, true]);
    expect((text.slot as any).hAlign).toBe('center');
    expect([bar.value, bar.direction]).toEqual([0.25, 'left']);
    expect([image.image, image.rotation, image.scale.y]).toEqual(['/assets/icon.png', 45, 2]);
    // Saving again gives the same file
    expect((await roundTrip(copy)).json).toEqual(json);
  });

  test('keeps controls, containers and where the focus goes', async () => {
    const root = new UICanvas();
    const view = root.addChild(new UIScrollView().set({ name: 'view', bar: 'always', spacing: 4 }));
    const grid = view.addChild(
      new UIGrid().set({ name: 'grid', columns: 2, columnFill: [0, 1.5], focusEdge: 'wrap', rowSpacing: 8 })
    );
    grid.addChild(
      new UIToggle().set({ name: 'toggle', kind: 'radio', group: 'g', value: true, focusUp: 'x' }),
      {
        column: 1,
        rowSpan: 2,
        padding: 3
      }
    );
    grid.addChild(new UISlider().set({ name: 'slider', min: 10, max: 20, value: 15, step: 5, thumbSize: 9 }));
    grid.addChild(
      new UITextInput().set({ name: 'input', kind: 'password', maxLength: 8, value: 'a', caretWidth: 3 })
    );
    const { json, copy } = await roundTrip(new UIDocument(root));
    const read = <T extends object>(object: T, ...keys: (keyof T)[]) => keys.map((key) => object[key]);
    expect(read(copy.get('view', UIScrollView), 'bar', 'spacing', 'clipping')).toEqual(['always', 4, true]);
    expect(read(copy.get('grid', UIGrid), 'columns', 'columnFill', 'focusEdge', 'rowSpacing')).toEqual([
      2,
      [0, 1.5],
      'wrap',
      8
    ]);
    const toggle = copy.get('toggle', UIToggle);
    expect(read(toggle, 'kind', 'group', 'value', 'focusUp')).toEqual(['radio', 'g', true, 'x']);
    expect(toggle.slot).toMatchObject({ column: 1, row: -1, rowSpan: 2 });
    const slider = copy.get('slider', UISlider);
    expect(read(slider, 'min', 'max', 'value', 'step')).toEqual([10, 20, 15, 5]);
    expect(Array.from(slider.thumbSize)).toEqual([9, 9]);
    const input = copy.get('input', UITextInput);
    expect(read(input, 'kind', 'maxLength', 'value', 'caretWidth')).toEqual(['password', 8, 'a', 3]);
    expect((await roundTrip(copy)).json).toEqual(json);
  });

  test('keeps effects, safe areas and what elements follow', async () => {
    const root = new UISafeArea().set({ padBottom: false, showEffect: 'fade', showDuration: 0.5 });
    const layer = root.addChild(new UINodeLayer());
    layer.addChild(new UIProgressBar().set({ name: 'bar' }), {
      node: 'enemy',
      offset: [0, 2.5, 0],
      alignment: 0.5,
      maxDistance: 40
    });
    const { json, copy } = await roundTrip(new UIDocument(root));
    const area = copy.root as UISafeArea;
    expect([area.padTop, area.padBottom]).toEqual([true, false]);
    expect([area.showEffect, area.showDuration, area.showDelay]).toEqual(['fade', 0.5, 0]);
    const { node, offset, alignment, maxDistance } = copy.get('bar').slot as UINodeSlot;
    expect([node, Array.from(offset), Array.from(alignment), maxDistance]).toEqual([
      'enemy',
      [0, 2.5, 0],
      [0.5, 0.5],
      40
    ]);
    expect((await roundTrip(copy)).json).toEqual(json);
  });

  test('style properties are saved only if set, even to their default', async () => {
    const root = new UICanvas();
    root.addChild(new UIText().set({ name: 'a', text: 'a' }));
    root.addChild(new UIText().set({ name: 'b', text: 'b', fontSize: 24, color: '#fff' }));
    const { json, copy } = await roundTrip(new UIDocument(root));
    const [a, b] = json.Object.Root.Object.Children;
    expect(Object.keys(a.Object)).toEqual(expect.not.arrayContaining(['FontSize', 'Color']));
    expect([b.Object.FontSize, b.Object.Color]).toEqual([24, [1, 1, 1, 1]]);
    expect(copy.get('a').isStyleSet('fontSize')).toBe(false);
    expect(copy.get('b').isStyleSet('fontSize')).toBe(true);
    copy.get('b').resetStyle('fontSize');
    expect(copy.get('b').isStyleSet('fontSize')).toBe(false);
  });

  test('what a file does not mention is as in a new object', async () => {
    const data = {
      ClassName: 'UIDocument',
      Object: {
        Root: {
          ClassName: 'UICanvas',
          Object: { Children: [{ ClassName: 'UIButton', Object: { Name: 'ok' } }] }
        }
      }
    };
    const document = (await manager.deserializeObject<UIDocument>(null, data))!;
    const button = document.get('ok', UIButton);
    expect([button.interactive, button.focusable, button.cursor]).toEqual([true, true, 'pointer']);
    expect([document.designWidth, document.scaleMode, button.opacity]).toEqual([1920, 'scaleToFit', 1]);
    const { json, copy } = await roundTrip(document);
    expect(Object.keys(json.Object.Root.Object.Children[0].Object)).toEqual(['Name', 'Slot']);
    button.interactive = false;
    expect((await roundTrip(document)).copy.get('ok').interactive).toBe(false);
    expect(copy.get('ok').interactive).toBe(true);
  });

  test('elements from scripts are saved with the path of the script', async () => {
    const module = '/assets/ui/radial_menu';
    const engine = {
      resourceManager: manager,
      VFS: manager.VFS,
      loadRuntimeScriptClass: async () => ({ url: module, cls: RadialMenu })
    } as any;
    const data = {
      ClassName: 'UIDocument',
      Object: {
        Root: {
          ClassName: module,
          Object: {
            Name: 'menu',
            radius: 150,
            icon: '/assets/a.png',
            Children: [
              {
                ClassName: 'UIButton',
                Object: { Slot: { ClassName: 'UIScriptSlot', Object: { Config: { angle: 45 } } } }
              }
            ]
          }
        }
      }
    };
    await registerScriptElements(data, engine);
    // Loading another document with the same script changes nothing
    await registerScriptElements(data, engine);
    const document = (await manager.deserializeObject<UIDocument>(null, data))!;
    const menu = document.get('menu', RadialMenu);
    expect([menu.radius, menu.icon, Array.from(menu.tint)]).toEqual([150, '/assets/a.png', [1, 1, 1, 1]]);
    expect(menu.children[0].slot).toBeInstanceOf(RadialSlot);
    expect((menu.children[0].slot as RadialSlot).angle).toBe(45);
    const { json } = await roundTrip(document);
    expect(json.Object.Root.ClassName).toBe(module);
    expect(json.Object.Root.Object.radius).toBe(150);
    expect(json.Object.Root.Object.tint).toBeUndefined();
    const again = (await roundTrip(document)).copy.get('menu', RadialMenu);
    expect(again.radius).toBe(150);
    expect((again.children[0].slot as RadialSlot).angle).toBe(45);
  });

  test('elements are not animated while a document is edited', async () => {
    const calls: string[] = [];
    class Animated extends UIPanel {
      protected onAttached() {
        calls.push('attached');
        this.opacity = 0;
      }
      protected onDetached() {
        calls.push('detached');
      }
    }
    const data = {
      ClassName: 'UIDocument',
      Object: { Root: { ClassName: '/assets/animated', Object: { Name: 'root' } } }
    };
    await registerScriptElements(data, {
      resourceManager: manager,
      VFS: manager.VFS,
      loadRuntimeScriptClass: async () => ({ url: '', cls: Animated })
    } as any);
    const edited = (await manager.deserializeObject<UIDocument>({ designMode: true }, data))!;
    expect([edited.designMode, edited.root.opacity]).toEqual([true, 1]);
    edited.dispose();
    expect(calls).toEqual([]);
    const shown = (await manager.deserializeObject<UIDocument>(null, data))!;
    expect([shown.designMode, shown.root.opacity]).toEqual([false, 0]);
    shown.dispose();
    expect(calls).toEqual(['attached', 'detached']);
  });

  test('a script that was moved is found by its old and its new path', async () => {
    const vfs = new MemoryFS();
    vfs.redirects = new PathRedirects();
    class Moved extends UIPanel {}
    const make = async (module: string) => {
      const data = { ClassName: module, Object: {} };
      await registerScriptElements(data, {
        resourceManager: manager,
        VFS: vfs,
        loadRuntimeScriptClass: async () => ({ url: module, cls: Moved })
      } as any);
      return (await manager.deserializeObject<Moved>(null, data))!;
    };
    const nameOf = async (element: object) => ((await manager.serializeObject(element)) as any).ClassName;
    const before = await make('/assets/ui/moved');
    expect(await nameOf(before)).toBe('/assets/ui/moved');
    await vfs.redirects.addMoves([['/assets/ui/moved.ts', '/assets/code/moved.ts']]);
    for (const module of ['/assets/ui/moved', '/assets/code/moved', '/assets/ui/moved']) {
      const element = await make(module);
      expect(element).toBeInstanceOf(Moved);
      expect(await nameOf(element)).toBe('/assets/code/moved');
    }
    expect(await nameOf(before)).toBe('/assets/code/moved');
  });

  test('a script that is built again replaces its class', async () => {
    const module = '/assets/ui/other';
    const load = (cls: unknown) =>
      registerScriptElements({ ClassName: module }, {
        resourceManager: manager,
        VFS: manager.VFS,
        loadRuntimeScriptClass: async () => ({ url: module, cls })
      } as any);
    class First extends UIPanel {}
    class Second extends UIPanel {}
    await load(First);
    await load(Second);
    const element = await manager.deserializeObject(null, { ClassName: module, Object: {} });
    expect(element).toBeInstanceOf(Second);
    await expect(load(class {})).rejects.toThrow('does not export');
  });
});
