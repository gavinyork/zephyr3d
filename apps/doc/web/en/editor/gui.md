# Making an Interface

HUDs, menus and settings pages can be laid out with the mouse in the editor and saved as `.zui` files, while scripts decide what the buttons do. This page first makes a main menu that works, then goes through the interface window. For elements and layout in general, see the chapter on [Game Interfaces](en/gui-intro.md).

---

## A Main Menu

The goal: when the game starts, there is a title with two buttons. **Start** closes the menu, and **Full Screen** makes the game fill the screen.

### 1. Create the File

In the asset view, make a directory `ui` under `/assets`. In it, right click, choose **Create New → User Interface...** and enter `menu` as the name. The interface window opens. The frame in the middle is the screen, 1920×1080 by default. Later, double click `menu.zui` to open it again.

### 2. A Color over the Whole Screen

1. Drag **Box** from the list at the upper left onto the canvas.
2. The name of the element is at the top of the panel at the right. Change it to `shade`.
3. Click the anchor button below the name (the square one with a small frame in it), and **hold Ctrl** while you click **Fill** at the lower right. The box covers the whole screen, also one of another shape. Without Ctrl only the anchors change and the element stays where it is.
4. In the properties below, set **Color** to a transparent black and **CornerRadius** to 0.

### 3. A Column

1. With `shade` still selected, **double click** **Column (VBox)** in the list. A double click puts the new element into the selected container.
2. Under **In Box**, set both **HAlign** and **VAlign** to **Center**, to have the column in the middle of the screen.
3. Set **Width** to 420 and **Spacing** to 24. There is nothing in the column yet, so its height is 0 and the canvas only shows a line.

### 4. Title and Buttons

1. With `column` still selected, double click **Text**. Set **Text** to the name of your game, **FontSize** to 72 and **Align** to **Center**.
2. Double click **Button**. The title is not a container, so the button is added after it, in the same column. Change its name to `start` and set **Height** to 72.
3. Press `Ctrl+D` for a copy, and change its name to `fullscreen`. Do not double click **Button** again here: a button is a container itself, and the new one would go into it.
4. The label of a button is a Text in it. In the tree at the lower left, select the Text below each button and change them to `Start` and `Full Screen`.

**The names of the elements matter**, since scripts find them by name.

### 5. What the Menu Does

Click on an empty place outside of the frame to select nothing. The panel at the right then shows the properties of the document:

- Check **Modal**: the game gets no input while the menu is open.
- Enter `start` for **DefaultFocus**, which is chosen first when keys or a gamepad are used.

Create a script `menu.ts` in `/assets/ui` (**Create New → Typescript...**):

```ts
import type { UIDocument } from '@zephyr3d/scene';
import { RuntimeScript, UIButton } from '@zephyr3d/scene';

export default class extends RuntimeScript<UIDocument> {
  onAttached(menu: UIDocument) {
    menu.get('start', UIButton).on('click', () => menu.close());
    menu.get('fullscreen', UIButton).on('click', () => document.documentElement.requestFullscreen());
  }
}
```

Back in the interface window, click the plus sign of **\<Add Script\>** at the end of the document properties, expand the **Scripts[0]** that appears, and drag `menu.ts` from the asset view into its file field. Save with `Ctrl+S`.

### 6. Show It with the Scene

Select the root of the scene in the hierarchy. In the **User Interface** group of its properties, click the plus sign of **\<Add UI File\>**, and drag `menu.zui` into the file field. Save the scene and press the run button on the toolbar: the menu is over the game. It also works with the arrow keys and Enter.

---

## Opening It from a Script

An interface that is not there from the start is opened by a script. For a pause menu that opens with Escape, attach this to the scene:

```ts
import type { Scene } from '@zephyr3d/scene';
import { getEngine, getInput, RuntimeScript } from '@zephyr3d/scene';

const MENU = '/assets/ui/pause.zui';

export default class extends RuntimeScript<Scene> {
  onUpdate() {
    if (getInput().keyPressed('Escape')) {
      getEngine().ui.open(MENU);
    }
  }
}
```

The menu is modal, so the script gets no keys while it is open and does not open it twice. The script of the menu listens to `cancel` to close it when Escape is pressed again: `menu.on('cancel', () => menu.close())`.

> While a first-person game has captured the mouse, the browser uses Escape to release it, and scripts do not get that key press. Use another key in such games, such as `KeyP` or `Tab`.

---

## The Interface Window

**At the left**, the upper list has the elements you can add. Drag them onto the canvas or the tree, or double click them to add them to the selected container. Element classes made by your project are listed under **Project**. Below is the tree of elements. Drag them there to change the order and what they are in; those further down are drawn on top.

**In the middle** is the canvas. The wheel zooms, the middle mouse button or Space with a drag moves the view, and `F` shows the whole screen.

| To do this | Use |
| --- | --- |
| Move or resize | Drag the element or its handles. Shift keeps to one direction, Alt turns off snapping for the moment |
| Move a little | Arrow keys for 1, Shift and arrow keys for 10 |
| Select several | Click with Ctrl or Shift. Changes of properties apply to all of them |
| Select the container | Escape |
| Copy, paste, duplicate, delete | `Ctrl+C`, `Ctrl+V`, `Ctrl+D`, `Delete`. Pasting works across files |
| Line up | Left, Center, Right, Top, Middle and Bottom on the toolbar: one element with the canvas, several with one another |
| Put into a container | Right click → **Wrap In** |
| Add images | Drag an image, an atlas or another `.zui` from the asset view onto the canvas |

**At the right** are the name, the style, the place in the container, the [bindings to data](en/gui-data.md), and the properties of the element. A property with a chain beside its name is bound, and what you see is only a sample. Elements that a container arranges (in a column, a row or a grid) have no X and Y. Dragging them changes their order.

The toolbar also has:

- **The size of the screen**: click it to choose 21:9, 4:3, a phone in landscape or portrait and others, and see whether the layout still works. For phones, the areas taken by the notch and the bar at the bottom are shaded. Put what is at the edges into a **Safe Area** to keep clear of them.
- **The language**: the one to show the interface in, for a project with [several languages](en/gui-language.md).
- **The button with a dashed frame** shows the outlines of all elements, which helps to find one that is missing.
- **The play button** lets you try the interface in the window. Buttons, sliders and text fields react, **but scripts do not run**. Escape goes back. To see everything it does, run the game.

---

## Limits and Pitfalls

- Changes in the interface window are saved apart from the scene, and have a history of their own to undo.
- Text on the canvas uses the fonts of your system by default. On other computers looks and widths differ a little, see [Fonts](en/gui-controls.md#fonts).
- Files are read when the game starts. Run it again after changing a `.zui`.
- After a `.zui` was moved or renamed, scenes and other interfaces still find it. For paths written in scripts, see [Content Browser](en/editor/content-browser.md).

---

## What Next

- One look for several interfaces, and images for buttons and windows: [Themes, Atlases and Reuse](en/editor/gui-theme-atlas.md).
- Events of sliders, text fields and tabs: [Controls and Appearance](en/gui-controls.md).
- Gold, health and bags that follow the data by themselves: [Data Binding](en/gui-data.md).
- Interfaces in several languages: [Languages](en/gui-language.md).
- Moving things between slots: [Drag and Drop](en/gui-drag.md); sticks on a phone: [Playing on a Touch Screen](en/gui-touch.md).
- Health bars and name tags: [Following Objects in the Scene](en/gui-scene.md).
