# Drag and Drop

Moving things between the slots of an inventory, putting armor on a character, dragging a building out of a shop onto the ground: all of it is the same drag and drop. It works with the mouse and with fingers, and you do not have to tell them apart.

Drag the things below to other slots, onto the ground, or into the bin:

<div class="showcase" case="tut-102"></div>

---

## Moving Things Between Slots

An element has two properties for it. In the editor they are check boxes in the **Input** group:

- `draggable`: it can be picked up.
- `dropTarget`: others can be dropped on it. It does not get in the way of clicks otherwise, only while something is dragged.

The slots of an inventory need both:

<<< @/../src/tut-102/main.js#slots

The engine takes care of the dragging. **What happens to the things is up to the script**:

<<< @/../src/tut-102/main.js#move

- `dragstart` goes to the element that is dragged. Put any value into `ev.data`; targets read it in the events that follow. For an empty slot call `ev.cancel()`, and the press can still become a click.
- `drop` goes to the target. A target that takes it has to call `ev.accept()`. If it does not, the element around it is asked next, such as the window of the inventory behind the slot. Call `accept()` right in the handler; after an `await` it is too late.
- Like clicks, these events go on to the containers around, with the slot as `ev.target`. When the slots are made by [data binding](en/gui-data.md), one listener on the container is enough. `dragenter` and `dragleave` only go to the target itself.

An element can be both clicked and dragged. A drag begins when the mouse has moved more than 5 pixels, or a finger more than 10, and there is no `click` after that.

---

## Highlighting Targets

`dragenter` and `dragleave` always come in pairs. `dragleave` comes after a drop too, so one place is enough to bring the old look back:

<<< @/../src/tut-102/main.js#highlight

To show another color when something does not fit, look at `ev.data` in `dragenter`. Where the position in the target matters, such as to show where in a list something would go, use `dragover` and `ev.getLocalPosition()`.

---

## What Follows the Pointer

By default that is a see-through picture of the element. `ev.visual` can be something else:

| Value of `ev.visual` | What is shown |
| --- | --- |
| An element of the interface, such as the icon in the slot | A picture of how it looks at this moment. Dim or hide the icon after setting it; the picture stays as it is |
| A new element that is not part of an interface | The element itself, with its center at the pointer. It is disposed when the drag is over |
| `null` | Nothing. Good together with a preview in the scene |

A finger covers a part of the picture. Give a new element `translation: [0, -80]` to show it above the finger.

---

## Dropping into the Scene

`dragmove` and `dragend` go to the dragged element wherever the pointer is. `ev.overUI` tells whether there is an interface under it; if not, there is the scene. `ev.canvasX` and `ev.canvasY` are what `camera.constructRay()` takes:

<<< @/../src/tut-102/main.js#scene

`ev.accepted` in `dragend` tells whether a target took it. It is also `false` when the drag was cancelled.

---

## In Lists That Scroll

In a scroll view, a finger that moves along the list scrolls it. It picks an element up when it **rests on it for half a second**, or moves across. The mouse has a wheel and always drags at once. None of this needs code. In a long list, the wheel also works during a drag.

Sliders, scroll bars and text fields inside of the element work as usual. Dragging on them does not take the element along.

---

## Between Interfaces

Something can be dragged from one `.zui` to another. Targets are looked for from the topmost interface down. The scripts on both sides only share `ev.data`, so agree on what is in it, for example `{ from: 'shop', item: 'sword' }`.

To look at the current drag from a script, or to cancel it:

```js
const { drag } = getEngine().ui;
if (drag) {
  console.log(drag.source.name, drag.target?.name);
  drag.cancel();
}
```

---

## Limits and Pitfalls

- Escape, a modal menu that opens, and a touch the system takes away cancel the drag, and the dragged element gets `dragend`. Clean up there, not only in `drop`.
- A target that is covered gets nothing. The background of a window has to receive pointers (`interactive`), or things fall through it onto the slots behind.
- Only one thing can be dragged at a time. Other fingers can still press buttons meanwhile.
- Gamepads can not drag. A game that supports them needs another way, such as choosing one slot and then the other, made with `click`.
- A list does not scroll by itself when something is dragged to its edge, and files from the desktop can not be dropped.
