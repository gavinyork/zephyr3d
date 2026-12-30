# Game Interfaces

Health bars, pause menus, settings pages: whatever is drawn over the picture of the game is made with the user interface system of the engine. It draws to the same canvas as the scene, works with a mouse, fingers, keys and gamepads, and scales one design to screens of any size.

An interface is a tree of **elements** in a **document** (`UIDocument`). Use one document for each thing that opens and closes on its own: a HUD, a pause menu, a settings page. Documents come from one of two places, and work the same afterwards:

- **`.zui` files** are laid out in the [interface window of the editor](en/editor/gui.md), and scripts only hold the logic. This is the way to go for projects made with the editor, since changing the layout needs no code.
- **Code**, when you do not use the editor, or when data decides what is shown. The examples on this page and the following ones are made this way, so that you can read all of them.

The example has a HUD that counts, and a pause menu. Click on the picture to count, open the menu with Pause, and try the arrow keys, Enter and Escape:

<div class="showcase" case="tut-97"></div>

> This is about interfaces for players. `@zephyr3d/imgui` is for debug panels, which help to tune things while you develop; it is not meant for the interface of a game.

---

## A First Interface

Create a document, add things to its root element, and open it with `getEngine().ui.open()`:

<<< @/../src/tut-97/main.js#hud

Some things are the same in all interfaces:

- **Units are those of the design, not pixels.** `designWidth` and `designHeight` tell what size of screen the interface was designed for (1920×1080 by default). The engine scales it to the real one.
- **The root element is a canvas** (`UICanvas`), and each child is attached to a point of it: the score to the upper left corner, the button to the upper right one. On a wider screen they are still in their corners.
- **The second argument of `addChild(element, place)` belongs to the container**, not to the element. Other containers take other values, see [Layout and Screen Sizes](en/gui-layout.md).
- **`set({ ... })` sets several properties** and returns the element. It does the same as setting them one by one.
- **Colors are given as they are seen**: `'#24476f'`, `'#24476fd0'` with transparency, or `[r, g, b, a]`. They are not linear values as the colors of materials are.

A button is a container, and you decide what is in it. Usually that is a text:

<<< @/../src/tut-97/main.js#button

---

## Menus: Modal Documents

One property makes the difference between a HUD and a menu: `modal`.

<<< @/../src/tut-97/main.js#menu

| | HUD (`modal` is false) | Menu (`modal` is true) |
| --- | --- | --- |
| Mouse and touch | Only interactive elements such as buttons take them, the rest goes to the game | All stay in the menu |
| Keyboard and gamepad | Go to the game, unless an element of the document has the focus | Go to the menu |
| Pointer lock (first-person views) | Not affected | Released when the menu opens, restored when it closes |

Some details of the menu:

- `defaultFocus` is the name of the element that is chosen first when keys or a gamepad are used. Without it, that is the first control.
- The `cancel` event comes with Escape or the B button of a gamepad. The engine does not close the menu itself, for some have to ask first.
- **Opening a menu does not pause the game.** The menu only takes the input; the scene goes on. Whether it should stop is up to the game, as with `paused` in the example.
- `close()` disposes the document. To open it again, make it or load it again.

When several documents are open, the one opened last is on top. Set `zOrder` of the documents where the order has to be fixed.

---

## When Input Does Not Reach the Game

The interface gets input first, and the game does not get what it used. This holds for **input that goes through the engine**: `myApp.on('pointerdown', ...)`, `myApp.inputManager`, and camera controllers. The engine can not hold back events you listen to with `window.addEventListener`; there, a click on a button gets to the game as well.

Camera controllers and character scripts need nothing special: while a modal menu is open, they get no input.

---

## Keyboard and Gamepads

They need no code of their own. Arrow keys and sticks move the focus to the nearest control in that direction, Tab goes through all controls, and Enter, Space or the A button presses the current one. The outline of the focus is only there while keys or a gamepad are used, not with a mouse.

Where the nearest one is not the right one, name it on the control:

```js
play.set({ focusDown: 'settings', focusUp: 'quit' });
```

`focusEdge` of a container decides what happens at its last element: `leave` (go on outside of it, the default), `stop`, or `wrap` (go on at the other end).

---

## Using `.zui` Files

The same method opens files and documents made by code. Get the elements by their names:

```js
const { ui } = getEngine();
const hud = await ui.open('/assets/ui/hud.zui');
hud.get('score', UIText).text = '100';
hud.get('pause', UIButton).on('click', () => ui.open('/assets/ui/pause.zui'));
```

- `get(name, Class)` throws when there is no such element or when it is of another class. Where it may be missing, use `find(name)`, which returns `null`.
- `open` resolves when the file with its images and fonts is loaded, so that an interface does not appear piece by piece. To load it ahead of time, use `await ui.load(path)` and `open` the document it returns later.
- To get an interface that is open from somewhere else: `ui.find('/assets/ui/hud.zui')`.

A scene can also bring its interfaces along: list the paths in `scene.uiFiles` (in the editor, the **User Interface → Files** property of the scene). They are there while the scene is shown, and go away with it.

---

## Appearing and Going Away

`showEffect` lets an element fade, slide or zoom in with everything in it, and go away the same way: `fade`, `fromLeft`, `fromRight`, `fromTop`, `fromBottom` or `zoom`. It plays when the document opens and closes, when `visible` changes, and when the element is added to an open document. The menu of the example uses `fade` for the background and `zoom` for the window.

`showDuration` is how long it takes (0.2 seconds by default) and `showDelay` how long it waits. With rising values, the entries of a menu come in one after the other.

`menu.close()` gives the input back at once, while the menu is seen until its effects are over. To wait for that, use `await menu.close()`; for a single element, `await element.hide()` and `await element.show()`.

---

## Limits and Pitfalls

- The interface is drawn after tonemapping and the other post effects. Exposure, bloom and TAA do not change it, and objects in the scene never cover it. For text that has to be covered, use the scene nodes of [Text Rendering](en/text-rendering.md).
- Screen readers can not read text in a canvas. Where accessibility is required, as for a login form, HTML is still the better choice.
- Setting `value` of a control in a script does not cause a `change` event, only the player does, see [Controls and Appearance](en/gui-controls.md).
- The layout follows changes of the size or the pixel ratio of the canvas. You do not have to listen for them.

---

## What Next

| To do this | Read |
| --- | --- |
| Put things in the right place on all screens, clear of the notch of a phone | [Layout and Screen Sizes](en/gui-layout.md) |
| Settings, text fields, sliders, images with borders, fonts | [Controls and Appearance](en/gui-controls.md) |
| Let texts, bars, shops and bags follow the data by themselves | [Data Binding](en/gui-data.md) |
| Show interfaces in several languages, which players can choose | [Languages](en/gui-language.md) |
| Move things between slots, drag them into the scene | [Drag and Drop](en/gui-drag.md) |
| Sticks and buttons on a phone | [Playing on a Touch Screen](en/gui-touch.md) |
| Health bars over enemies, damage numbers, markers | [Following Objects in the Scene](en/gui-scene.md) |
| Round gauges, ring menus and other things there is no control for | [Custom Elements](en/gui-custom.md) |
| Make interfaces with the mouse in the editor | [Making an Interface](en/editor/gui.md) |
