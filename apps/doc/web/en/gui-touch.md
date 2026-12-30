# Playing on a Touch Screen

Buttons, sliders and lists work with fingers as they are. Walking, looking around and jumping need sticks and buttons on the screen. To the game, those of the engine **are a gamepad**: a character script that supports gamepads can be played on a phone once the interface is there.

On a computer push the stick with the mouse; on a phone use both hands at once:

<div class="showcase" case="tut-103"></div>

---

## Sticks and Buttons

The game only reads actions. Whether they come from the keyboard, a gamepad or the screen makes no difference:

<<< @/../src/tut-103/main.js#actions

Put a `UITouchControls` into the HUD, and the stick and the buttons into that:

<<< @/../src/tut-103/main.js#hud

- `UIVirtualStick` is a stick of the gamepad, `stick` says which one: left (`LS`) or right (`RS`). The rectangle of the element is where the finger can be put down. It should be **much larger than the stick**, usually a big part of the left half of the screen. The stick appears where the finger is; with `floating = false` it stays in its place.
- Any `UIButton` with a `padButton` is that button of the gamepad. It stays pressed when the finger slides off, as is right for firing or running.
- Where only a value is needed, there is no need for the gamepad: read `stick.value`, or listen to its `change` event.

Sticks and buttons are released when a modal menu opens.

---

## Looking Around

A finger that is not on a control comes in as `{ pointer: 'delta' }`, like movement of the mouse. So the right hand turns the camera by swiping where nothing is, while the left one holds the stick. Two fingers that move apart or together are `{ pointer: 'pinch' }`, positive when they move apart.

First person games usually lock the mouse after a click. That does not work with touch and is not needed, so look at the type of the pointer:

```js
myApp.on('pointerdown', (ev) => {
  if (ev.pointerType === 'mouse') {
    getInput().requestPointerLock();
  }
});
```

---

## When They Are Shown

What is in a `UITouchControls` is only there when it is needed. `getEngine().ui.touchControls` decides, in the editor **Project Settings → Touch Controls**:

| Value | Shown |
| --- | --- |
| `auto` (default) | From the beginning on phones and tablets. After that it follows the player: it appears when the screen is touched, and goes away when a key, the mouse or a gamepad is used |
| `always` | Always, to try the layout on a computer |
| `never` | Never |

The hints for keys should change as well. `getInput().lastDevice` is what the player used last: `keyboardMouse`, `gamepad` or `touch`:

<<< @/../src/tut-103/main.js#device

`UITouchControls` is a [safe area](en/gui-layout.md#notches-and-rounded-corners) too, so that the controls keep clear of the notch and the rounded corners.

---

## Appearance

| Property | What it does | Default |
| --- | --- | --- |
| `baseSize`, `thumbSize` | Diameter of the base and of the thumb | 220, 100 |
| `idleOpacity` | Opacity while it is not used | 0.5 |
| `restPosition` | Where in the area the base is while it is not used, from `[0, 0]`, the upper left corner, to `[1, 1]`, the lower right one | `[0.5, 0.5]` |
| `color`, `image`, `borderColor` and others | The base, as for any other box | A see-through circle |
| `thumbColor`, `thumbImage` | The thumb | A white circle |

All of these can be set in a [theme](en/editor/gui-theme-atlas.md#themes) as well.

---

## Project Templates

The third person and first person templates of the editor come with these controls. Set **Touch Controls** to **Always** to try them with the mouse, or build the project and open it on a phone. The HUD is `/assets/ui/hud.zui`, which you can change.

---

## Limits and Pitfalls

- The canvas needs the CSS `touch-action: none`, or the browser scrolls and zooms the page with the fingers. Add `user-select: none` and `-webkit-user-select: none`, or a finger that rests on it selects text. Pages made by the editor have all of these.
- Do not give two controls the same stick or button. When one is released, the other has no effect any more.
- The gamepad on the screen does not move the focus of the interface. Menus are used with the finger.
- A finger is thicker than a mouse pointer. Make buttons at least 44 pixels large on a phone, and check that with the phone sizes in the interface window.
- Nothing hovers on a touch screen. What only shows when the mouse is over something needs another way to get to it.
