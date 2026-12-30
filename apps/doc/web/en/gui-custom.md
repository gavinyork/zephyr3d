# Custom Elements

For round gauges, ring menus, minimaps and other things there is no control for, write a class of your own. It is on a par with the built-in ones: it takes part in the layout, works with gamepads, and can be used in a `.zui`.

The dial below and the buttons around it are one such class each. Drag the dial, or use the arrow keys:

<div class="showcase" case="tut-101"></div>

**First make sure that you need one.** For other colors, images or looks of the states, the properties of the controls or a [theme](en/gui-controls.md) will do. A fixed combination of controls can be a `.zui` of its own, shown with `UIInstance`. A class is for shapes, interaction or arrangements that none of the existing ones has.

---

## An Element That Draws Itself

Derive from `UIElement`, and override what you need. The dial of the example uses all the common methods:

<<< @/../src/tut-101/main.js#dial

| Method | Answers | Without it |
| --- | --- | --- |
| `measure()` | How large does it want to be? | 0, the size has to come from its place |
| `paint(painter)` | What does it look like? | Draws nothing |
| `hitTest(x, y)` | Where can it be clicked? | In its whole rectangle |
| `onPointer(ev)` | What do the mouse and fingers do? | Only sends the events |
| `navigate(ev)` | What do the arrow keys and sticks do? | They move the focus |
| `onStateChanged()` | What happens when it is focused, hovered or pressed? | Nothing |

Coordinates start at the upper left corner of the element and are in units of the document. `actualWidth` and `actualHeight` are its size after the layout.

What to keep in mind:

- **`paint` is not called in every frame.** The engine keeps what was drawn. After changing something that affects the look, call `invalidatePaint()`; when it affects the size, call `invalidateLayout()`. If you forget to, the old look stays.
- `interactive` lets the element receive the mouse and touch, and `focusable` lets keys and gamepads choose it. Both are off by default.
- Draw the outline for the focus yourself, when `this.focused && this.document.focusVisible` is true. Then it is not there while a mouse is used.
- After a press on the element, it gets all moves until the release, also when the pointer leaves it. Dragging needs nothing else.
- `navigate` returns `true` when it used the direction. The dial uses left and right, while up and down still move the focus. If it used all four, a player with a gamepad could not get away from it.

The `painter` draws rectangles and images (`drawBox`, with rounded corners, borders and slices), rings and sectors (`drawArc`), text (`drawText`) and any triangles (`drawMesh`). It can also move, rotate, scale and clip.

---

## A Container That Arranges Its Children

Derive from `UIPanel` and override `measure` and `arrange`. The first asks each child how large it wants to be and returns the size of the container; the second puts them in their places.

<<< @/../src/tut-101/main.js#ring

You do not have to take care of the focus: the engine looks for the nearest child by where they really are on the screen, so arrow keys work in a ring too.

Use it like any built-in class:

<<< @/../src/tut-101/main.js#use

---

## Animation

For something that changes in every frame, call `requestUpdate()` in `onAttached`. From then on `update(deltaTime)` is called in every frame, with the time in seconds, until it returns `false`:

```js
update(deltaTime) {
  this.angle += deltaTime * 90;
  this.invalidatePaint();
  return this.spinning;
}
```

An element that has stopped costs nothing per frame, so do return `false` when the animation is over.

---

## Using It in the Editor

In a project made with the editor, the class is the default export of a script. Declare the fields to be edited in the property panel with `@scriptProp`:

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
    const r = this.actualWidth / 2;
    painter.drawArc(r, r, {
      innerRadius: r * 0.7,
      outerRadius: r,
      startAngle: -120,
      endAngle: -120 + 240 * this.value,
      color: this.color
    });
  }
}
```

Once it is saved, it is listed under **Project** at the left of the interface window, and can be dragged onto the canvas like any other element. The canvas follows when the script is changed.

The editor shows elements at rest and calls neither `onAttached` nor `update`. Do not set up in `onAttached` what decides how the element looks.

---

## Limits and Pitfalls

- `paint` may draw outside of the element, but by default only its rectangle can be clicked. Override `hitTest` if the rest should be too.
- Similar things are drawn together. Changing images in between breaks this up, so put many icons into one [atlas](en/editor/gui-theme-atlas.md).
- When another script sets a plain field of your element, the interface does not know. Make it a `set` accessor that calls `invalidatePaint()`, as `value` in the example.
