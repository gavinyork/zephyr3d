---
name: user-interface
description: Make in-game user interfaces (HUDs, menus, dialogs) as .zui files, check them on several screens, connect them to scripts, write element classes of your own, and test clicks and keys in a play session; read before adding any UI to a game.
---

# User interfaces of the game

A user interface is a `.zui` asset: a document with a tree of elements, drawn over the game by the engine. Make it with the `ui` toolset (run with `call_tool`), not with HTML, which gamepads, `play_input` and the editor know nothing of, nor with scene nodes.

## Workflow
1. `ui_get_classes` for the elements, then `ui_get_classes { classes: ["Button", "Text", "document"] }` for the properties of those you use.
2. `ui_create { path: "/assets/ui/hud.zui", children: [...] }`. One file for each thing that opens and closes on its own: a HUD, a pause menu, a dialog.
3. `ui_screenshot`, with `outlines: true` when something is not where you expect it. Repeat with a narrow and a wide screen (`width`, `height`).
4. `ui_check`, with the phone sizes if the game runs there. Fix what it lists.
5. `ui_edit` to change it: many edits in one call are one undo step. `ui_undo` takes them back; `editor_undo` is for the scene only.
6. Show it (below), then test it with `play_start`.

The user sees your changes at once if they have the file open. While they have unsaved changes of their own the file is not written (`saved: false`): tell them.

## Layout
- Units are those of the design screen, 1920 x 1080 unless the document says otherwise (`designWidth`, `designHeight`). The whole is scaled to the real screen; a screen of other proportions gets more room on one side, so nothing may rely on the canvas being 1920 wide.
- `Canvas` attaches each child to a point of it: `slot: { anchor: "bottom_right", position: [-32, -32], size: [240, 80] }`. Position goes right and down from the anchor, so it is negative for the right and bottom ones. Attach each part to the corner or side it belongs to. This is what keeps a HUD right on every screen.
- With `stretch_top`, `stretch_bottom`, `stretch_left`, `stretch_right` or `fill` there is no position and size but `offsets`, without which it covers the side: for `fill` the margins `[left, top, right, bottom]`, for `stretch_top` `[left, y, right, height]`.
- `HBox` and `VBox` put children in a row or column with `spacing`; `Overlay` puts them on top of one another; `Box` is an overlay with a background. Slot there: `padding: [left, top, right, bottom]`, `hAlign`, `vAlign` (`start`, `center`, `end`, `fill`), and in a row or column `fill`, the share of the free space.
- To let the content decide the size, give the slot in the canvas `autoSize: true`.
- Later children cover earlier ones. Of several files, `zOrder` of the document decides, then the order of opening.

A label in the middle of a button: `{ class: "Button", name: "start", children: [{ class: "Text", properties: { text: "Start", fontSize: 32 }, slot: { hAlign: "center", vAlign: "center" } }] }`.

## Look
- Use a few colors and two or three font sizes throughout. Text below 20 units is hard to read on a phone.
- `Button` shades its `color` when the pointer is over it, when it is pressed and when it is disabled; `hoverColor`, `pressedColor` and `disabledColor` replace that. What keys have chosen gets an outline.
- Images are ordinary textures of the project: `image` of a Box, Button or Image. For a frame set `imageMode: "slice"` and `slice: [left, top, right, bottom]`, the borders that keep their size, in pixels of the image. Find some with `asset_search`, import them, or make simple ones with `texture_generate`.
- Text uses the fonts of the system unless `font` names a font asset. System fonts differ between devices: leave some room, or set a font.

## Show it
- With a scene, without code: `scene_set_properties { properties: [{ property_name: "UIFiles", value: [{ class: "SceneUIFile", properties: { File: "/assets/ui/hud.zui" } }] }] }`. It is there while the scene is shown. The list replaces the former one.
- From a script: `const menu = await getEngine().ui.open('/assets/ui/menu.zui')`, and `menu.close()`.
- `modal: true` in the document makes it a menu: the game behind it gets no input. A HUD is not modal, and only what is interactive in it, such as buttons, takes the pointer.

## Scripts
A script attached to the document keeps its logic with it. It gets the document as its host:

```ts
import type { UIDocument } from '@zephyr3d/scene';
import { RuntimeScript, UIButton, UIText } from '@zephyr3d/scene';

export default class PauseMenu extends RuntimeScript<UIDocument> {
  onAttached(menu: UIDocument) {
    menu.get('resume', UIButton).on('click', () => menu.close());
    // Escape, or B on a gamepad
    menu.on('cancel', () => menu.close());
    menu.get('title', UIText).text = 'Paused';
  }
}
```

Attach it with `ui_edit { edits: [{ op: "document", properties: { scripts: [{ script: "/assets/ui/pause_menu.ts" }] } }] }`, or with `document.scripts` in `ui_create`.

- `get(name, Class)` throws when there is no such element; `find(name)` returns null.
- A script of a node or the scene finds a user interface that is open with `getEngine().ui.find('/assets/ui/hud.zui')`. One the scene lists is loaded together with it, so it may not be there yet in `onAttached`: look it up when it is needed.
- Change what is shown by setting properties of elements (`text`, `value`, `visible`, `opacity`) when the value changes.
- Set `defaultFocus` of a menu to the name of its first button, so that keys and gamepads work from the start.

## Elements of your own
Where the built-in ones do not do, such as ring menus, gauges or minimaps, a script defines a class: its default export extends `UIElement`, or `UIPanel` when it has children. The class name in a `.zui` is the path of the script, and `ui_get_classes` lists it with its properties.

```ts
import type { UIPainter } from '@zephyr3d/scene';
import { scriptProp, UIElement } from '@zephyr3d/scene';

export default class Gauge extends UIElement {
  @scriptProp({ type: 'float', default: 0.5, minValue: 0, maxValue: 1 })
  value = 0.5;
  @scriptProp({ type: 'rgba', default: [0.2, 0.8, 0.4, 1] })
  color: ArrayLike<number> = [0.2, 0.8, 0.4, 1];

  measure() {
    return { width: 120, height: 120 };
  }
  paint(painter: UIPainter) {
    const r = Math.min(this.actualWidth, this.actualHeight) / 2;
    // Degrees, clockwise from the top
    painter.drawArc(this.actualWidth / 2, this.actualHeight / 2, {
      innerRadius: r * 0.7,
      outerRadius: r,
      startAngle: -120,
      endAngle: -120 + 240 * this.value,
      color: this.color
    });
  }
}
```

Start animations in `onAttached` with `requestUpdate()`; `update(dt)` then runs every frame until it returns false. The editor window, `ui_screenshot` and `ui_check` call neither: they show the element as it is set up. After setting a field of it from another script call `invalidatePaint()`, or `invalidateLayout()` when its size depends on it. A panel also overrides `arrange(width, height)` and places each child with `arrangeChild`. `docs_get_type_symbol` has `UIElement`, `UIPanel` and `UIPainter`.

## Test it in play
- `play_query { ui: true }` returns the open user interfaces from the bottom to the top and their elements: text, value, rect in canvas pixels, whether they are shown, enabled or focused. `ui: ["score", "health"]` returns only these; names that are not there come back in `ui_missing`.
- `play_input { events: [{ type: "click", element: "start" }] }` clicks the middle of an element by name. It fails when the element is hidden or covered, as it would for the player.
- Input takes effect in the next `play_step`; opening a file takes a few frames more. Step 5 or so before looking.
- The arrow keys, `Enter` or `Space`, and `Escape` move, press and cancel as they do for players: `{ type: "key_tap", code: "ArrowDown" }`.
- `play_screenshot` shows the interface over the game.
