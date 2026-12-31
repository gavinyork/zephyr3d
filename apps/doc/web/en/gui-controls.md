# Controls and Appearance

The interface comes with buttons, toggles, sliders, text fields, scroll views and progress bars, which work with gamepads and touch as well. This page is about getting values from them, and about giving them the style of your game.

The settings in the example change the object in the scene. All of them can be used with the keyboard alone:

<div class="showcase" case="tut-99"></div>

---

## The Controls

| Control | For | Value |
| --- | --- | --- |
| `UIButton` | Doing something when clicked | None, listen to `click` |
| `UIToggle` | On or off. `kind` decides how it looks: `checkbox`, `switch`, `radio` (one of several) or `button` (stays down, for tabs) | `value`: boolean |
| `UISlider` | Choosing a number, with `min`, `max` and `step` | `value`: number |
| `UITextInput` | Typing text. `kind` can be `text`, `password`, `number` and others | `value`: string |
| `UIProgressBar` | Only shows something, such as health or loading | `value` from `min` to `max`, 0 to 1 by default |
| `UIText`, `UIImage` | Text and images | `text`, `image` |

A form is a grid of two columns: labels are as wide as their text, and controls take the rest.

<<< @/../src/tut-99/main.js#form

---

## Getting What the Player Enters

Controls with a value send three events. Choose the one that suits:

| Event | When | Good for |
| --- | --- | --- |
| `change` | With every change, again and again while a slider is dragged | Settings whose effect is seen or heard at once, such as volume or color |
| `commit` | When the change is done: the slider is released, Enter is pressed in a text field, or the field is left | Saving settings, sending them to a server |
| `submit` | When Enter is pressed in a text field | Sending a chat message, confirming a name |

<<< @/../src/tut-99/main.js#textinput

Of the toggles with the same `group` only one is on, and the one that was switched on sends `change`:

<<< @/../src/tut-99/main.js#radio

The example holds its shapes with `DRef`s. Otherwise the engine would destroy the one that was replaced, and there would be no way back to it, see [Memory Management](en/lifetime.md).

A control with `enabled = false` is dimmed and can not be used, and so is everything in it:

<<< @/../src/tut-99/main.js#slider

**Setting `value` in a script sends no event.** That way a handler of `change` can write values back without going round in circles. When you restore defaults, however, you have to update what depends on them:

<<< @/../src/tut-99/main.js#reset

### Text Input

Text fields support the input methods of the system, so Chinese and Japanese can be typed, and phones show their keyboard. For gamepads the engine shows a keyboard of its own on the screen, with Latin letters, digits and symbols. To use another one, set `getEngine().ui.keyboard` to a function that returns a `UIDocument`, or to `null` to have none.

While a field is edited it has the keyboard. Enter, or a click somewhere else, gives it back to the game. For a chat line, start editing with `input.beginEdit()` and send the message on `submit`.

---

## Changing the Appearance

Every box and control can have a color, rounded corners, a border and an image. You do not have to describe a control for each of its states: what is not set is derived from the normal one.

| State | When nothing is set | Set it with |
| --- | --- | --- |
| Mouse over it | A little lighter than `color` | `hoverColor`, `hoverImage` |
| Pressed | A little darker than `color` | `pressedColor`, `pressedImage` |
| Chosen with keys or a gamepad | As with the mouse over it, with a white outline | `focusedColor`, `focusedImage`, `focusedBorderColor` |
| Not enabled | Half transparent | `disabledColor`, `disabledImage`, `disabledOpacity` |

So if you only use colors, `color` is all there is to set.

### Images with Borders

Decorated buttons and windows use an image. With `imageMode: 'slice'` its borders keep their width, and only the middle is stretched:

```js
panel.set({ image: '/assets/ui/panel.png', imageMode: 'slice', slice: [24, 24, 24, 24] });
```

`slice` holds the widths of the left, top, right and bottom border in pixels of the image. If the image has a high resolution and its borders come out too thick, make them smaller with `imageScale`.

The other values of `imageMode`: `stretch` just stretches it, `contain` shows all of it in its proportions, `cover` fills the space in its proportions and cuts off the rest, and `tile` repeats it at its own size.

With many icons, or images for each state of a button, put them together in an image atlas and choose one of them with `imageRegion`. It loads faster, takes fewer draw calls, and keeps the widths of the borders, so that not every control has to give them:

```js
button.set({ image: '/assets/ui/kit.zatlas', imageRegion: 'button/normal', hoverImageRegion: 'button/hover' });
```

Atlases are made in the editor, see [Themes, Atlases and Reuse](en/editor/gui-theme-atlas.md).

### Cooldowns

`fillAmount` of a `UIImage` shows only a part of the image, and `fillDirection: 'radial'` uncovers it clockwise from the top. A half transparent image on top of a skill makes a cooldown.

---

## Sounds

Controls can be heard when the player uses them. Set the path of an audio file:

```js
button.set({ hoverSound: '/assets/sounds/hover.wav', clickSound: '/assets/sounds/click.wav' });
```

| Control | Property | Heard when |
| --- | --- | --- |
| All of them | `hoverSound` | The mouse comes to it, or it is chosen with keys or a gamepad |
| All but the slider | `pressedSound` | It is pressed, also when that does not become a click |
| `UIButton` | `clickSound` | It is clicked |
| `UIToggle` | `onSound`, `offSound` | The player switches it on or off |
| `UISlider` | `changeSound` | The player lets go of the thumb at another value, or changes it with keys |

- Like colors and images, sounds can come from a [theme](en/gui-controls.md#themes-the-look-in-one-place), so that you set them once for all buttons. An empty text keeps a control silent where the theme has a sound.
- With a sound bank (`.zsnd`), which holds many short sounds in one file, the property with `Cue` at the end says which one to play: `clickSound: '/assets/sounds/ui.zsnd', clickSoundCue: 'click'`.
- Only what the player does is heard. Values set by a script or a binding are not, nor are controls that are not enabled.
- They play on the `UI` bus. `getEngine().audio.bus('UI').volume = 0.5` makes all of them quieter.
- A language can have sounds of its own, such as a spoken "OK", see [Languages](en/gui-language.md#images-and-fonts).

For anything else, such as opening a menu, play a sound in the script: `getEngine().audio.play('/assets/sounds/open.wav', { bus: 'UI' })`.

---

## Text

By default a `UIText` is a single line that does not break and is drawn even where it does not fit. When you do not know how long the text will be, choose what should happen:

- `wrap: true` breaks lines, and `maxLines` limits how many there are. Chinese and Japanese break by their own rules.
- `overflow: 'ellipsis'` ends the text with an ellipsis, which suits names in a list.
- `overflow: 'shrink'` makes the text smaller until it fits, down to `minFontSize`, which suits buttons that are translated into several languages.

Over a busy picture, keep text readable with an outline (`outlineWidth`) or a shadow (`shadowColor` with `shadowOffset`).

### Fonts

Without a font, text uses those of the player's system. There is nothing to download, and any language can be shown, but looks and widths differ a little from one computer to another. Leave some room in the layout.

To have the same look everywhere, set `font` to a font file, for one element, for a document (`document.font`) or for all interfaces (`getEngine().ui.font`). Characters the font does not have are taken from the system fonts, so a small Latin font for the titles alone is possible.

- Only `.ttf` and `.otf` files work. Convert `.woff` and `.woff2` first.
- Fonts with Chinese characters are usually several megabytes large. Reduce them to the characters you use before you publish, or use system fonts.
- Emoji are shown as shapes in a single color. Use images for icons in color.
- Each language can have a font of its own, see [Languages](en/gui-language.md#images-and-fonts).

---

## Themes: The Look in One Place

With more than a few interfaces, setting colors control by control becomes hard to maintain. A theme (a `.ztheme` file) says once what a button looks like, and the interfaces only say where they differ:

```js
getEngine().ui.theme = '/assets/ui/game.ztheme';
```

All interfaces change at once. This also works while the game runs, for example to switch between dark and light. Where a control needs more than one look, `styleName` tells them apart, as in `button.styleName = 'danger'`. What is set on an element itself wins over the theme.

Themes are made in the editor, see [Themes, Atlases and Reuse](en/editor/gui-theme-atlas.md#themes).

---

## Limits and Pitfalls

- For parts that are there many times, such as slots of a bag or rows of a ranking, show another `.zui` with `UIInstance` instead of copying the controls.
- A list with hundreds of entries creates all of them, which takes memory and time to lay out again when something changes. There is no list that reuses its rows. Show such lists page by page.
- Images in the interface are always filtered smoothly, so small pixel art gets blurry when it is enlarged. For sharp pixels, enlarge it by a whole number in an image editor before you import it.
