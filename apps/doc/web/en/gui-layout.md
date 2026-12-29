# Layout and Screen Sizes

The same interface has to work on a 16:9 monitor, an ultrawide one, a tablet, and a phone held upright. Two things take care of it: **scaling** makes the size right, and **containers and anchors** put everything where it belongs.

In the example a frame stands for the screen. Choose another shape with the buttons and see where each part goes:

<div class="showcase" case="tut-98"></div>

---

## Design Size and Scaling

All positions and sizes are in units of the design size of the document (`designWidth` × `designHeight`, 1920×1080 by default). When the real screen has another size, `scaleMode` decides how the whole document is scaled:

| `scaleMode` | Follows | Good for |
| --- | --- | --- |
| `scaleToFit` (default) | The design area fits on the screen as a whole | Games that are only played in landscape |
| `shortestSide` | The shorter side of the screen | Games for both landscape and portrait |
| `longestSide` | The longer side of the screen | Rarely used alone |
| `horizontal`, `vertical` | The width or the height alone | Bars and lists that take the full width |
| `none` | No scaling, a unit is a CSS pixel | Tools |

**On a screen of other proportions, the interface gets the extra space, not black bars.** The canvas is therefore not always 1920 wide. Do not put things at the right with coordinates such as `x = 1920 - 200`; attach them to an anchor on that side.

On a phone held upright, `scaleToFit` makes everything tiny: a design 1920 units wide on 390 pixels leaves about 4 pixels for text of size 20. For games that support portrait, use `shortestSide`, and see to it that the content fits on a narrow screen.

`scaleFactor` is multiplied on top of that. It can be connected directly to an "interface size" setting.

---

## Canvas and Anchors

`UICanvas` is the outermost container and the one used most. Each child is attached to a point of it.

<<< @/../src/tut-98/main.js#corners

- `anchor` is the point of the canvas: `[0, 0]` is the upper left corner, `[1, 1]` the lower right one, `0.5` the middle.
- `alignment` is the point of the element that is put there, in the same notation. It is usually the same as `anchor`: what is attached to the upper right corner is placed by its own upper right corner.
- `position` goes right and down from the anchor, so it is negative for things at the right or at the bottom.
- `size` sets the size, or `autoSize: true` lets the content decide.

With two different anchors the element **stretches** between them, and `offsets` become the distances to them:

<<< @/../src/tut-98/main.js#stretch

The most common case is a background that covers the whole canvas: `{ anchorMax: 1, offsets: 0 }`.

---

## Containers That Arrange Their Content

A canvas is for parts that have nothing to do with each other. Leave what is inside of a part to a container that arranges it, and there are no coordinates to work out again when a text gets longer or the screen narrower.

| Container | Arranges its content | What a child can set |
| --- | --- | --- |
| `UIVBox`, `UIHBox` | In a column or a row, `spacing` apart | `padding`, `hAlign`, `vAlign`, `fill` |
| `UIGrid` | In a table with `columns` columns, row by row | The same, and `column`, `row`, `columnSpan`, `rowSpan` |
| `UIOverlay` | On top of one another | `padding`, `hAlign`, `vAlign` |
| `UIBox` | Like `UIOverlay`, with a color, a border or an image | The same |
| `UIScrollView` | In a column (a row when `horizontal` is true) that is scrolled when it does not fit | As in a `UIVBox` |

<<< @/../src/tut-98/main.js#containers

There are two kinds of "fill", which are easily mixed up:

- `hAlign` and `vAlign` decide where an element is in **the space it was given**. The default is `fill`, to take all of it. When the text in a button is not in the middle, `hAlign: 'center', vAlign: 'center'` is usually what is missing.
- `fill` decides who gets **the space left over** in a row or column. The default is 0, to be as large as the content. In the example, `fill: 1` gives the list all the height the title leaves. Two elements with 1 and 2 share it 1:2.

The columns of a grid work the same way. `columnFill` gives the share of each, and the last number goes for all further ones: `[1]` makes all columns equally wide, and `[0, 1]` makes the first as wide as its content and gives the rest to the second, which suits forms with labels and controls.

A scroll view moves with the wheel, a finger, its scroll bar and the right stick of a gamepad, and follows the focus. Its own size has to come from outside (anchors, `size` or `fill`). Otherwise it is as long as its content, and there is nothing to scroll.

---

## Notches and Rounded Corners

Cameras, rounded corners and the bar at the bottom cover parts of the edges of a phone screen. `UISafeArea` is a canvas that keeps clear of them, and like any other canvas elsewhere:

```js
hud.root.addChild(background, { anchorMax: 1, offsets: 0 });
const edges = hud.root.addChild(new UISafeArea(), { anchorMax: 1, offsets: 0 });
edges.addChild(score, { anchor: [0, 0], position: [32, 28], autoSize: true });
```

Backgrounds that cover the screen stay outside of the safe area; what is at the edges goes into it.

Browsers only tell how much is covered when the page asks for it with `viewport-fit=cover`. Pages exported by the editor do. In a page of your own, add it:

```html
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
```

To try it on a computer, set `getEngine().ui.safeInsets`, in CSS pixels. `null` goes back to what the browser says:

```js
getEngine().ui.safeInsets = { left: 47, top: 0, right: 47, bottom: 21 };
```

---

## Limits and Pitfalls

- By default, what sticks out of a container is drawn all the same. Set `clipping` of the container to cut it off. Scroll views always do.
- A hidden element (`visible = false`) takes no space, and what comes after it moves up. To keep its place, use `visibility = 'hidden'`.
- Children added later are drawn on top. In a canvas, `zOrder` can change that.
- To get from pixels of the screen to units of the document, use `document.cssPixel`: `ev.offsetX * hud.cssPixel`.
- One layout can not always look good on both an upright phone and a wide screen. When they differ too much, two `.zui` files, one of which is opened depending on the shape of the screen, are often less work than one complicated layout.
