# Themes, Atlases and Reuse

When there are more than a few interfaces, three kinds of files keep them alike and easy to change: **themes** for a common look, **atlases** for the images, and **instances** for parts that are used many times. None of them is required; with one or two interfaces you can skip this page.

---

## Themes

A theme is a `.ztheme` file with **samples** of the elements. All elements of a class look like its sample, where they do not say otherwise themselves.

### Making One

1. Right click in the asset view → **Create New → UI Theme...**. A new theme has a sample of each control, and opens in the same window as interfaces do.
2. Select the sample of the button, and change its colors, corners, images and font size.
3. Let the interfaces use it:
   - for the whole project: **Project Settings → UI Theme**, double click to choose the file;
   - for one interface: **Theme** in the properties of the document, or drag the `.ztheme` onto the canvas.

When the theme is saved, open interface windows follow at once.

Only properties that were **set** on a sample count. Its size, its text and what is in the button are there to look at, and do not affect other interfaces.

### Several Looks for the Same Control

Say you want red buttons for deleting, and flat ones for what is less important. Make a copy of the button sample in the theme, enter a name such as `danger` under **Style**, and change its look. In the interfaces, choose `danger` in the same field of a button. What is not set for `danger` comes from the sample without a name.

### Starting from an Interface

You do not have to begin with a theme. Work on one interface until you like it, then select a button and press the export button beside **Style** (or right click → **Save Style to Theme...**). Its look moves into the theme and is no longer set on the element. With a name it becomes that style; without one, it is the look of all elements of the class.

### What Wins

What is set on the element > the sample with the same style name > the sample without a name > the defaults of the engine. The arrow beside the name of a property means that it is set on this element; click it to go back to the value of the theme. This is the first thing to check when a theme seems to have no effect.

---

## Atlases

An atlas (`.zatlas`) divides one image into **regions** with names. Elements have the atlas as their **Image** and one of its regions as their **ImageRegion**. Many small images in one load faster, and can be drawn together.

### Making One

| What you have | What to do |
| --- | --- |
| Many single images | Select them, or their directory, and right click → **Create Image Atlas**. The editor puts them together into one image, with regions named by the files |
| One image with several pictures in it | Select it, right click → **Create Image Atlas**, and divide it under **Slice** in the window |
| An image and a JSON file made with TexturePacker | Select the JSON file and right click → **Import As Image Atlas** |

**Slice** has three methods:

- **By transparent space** finds each picture by itself when there is transparent space between them. If you get too many small pieces, raise **Min. size**; if there are faint pixels at the edges, raise **Alpha**.
- **By cell size** and **By number of cells** are for pictures in a regular grid. Enter **Margin** and **Spacing** if there are any.

You can also drag a region directly on the image. After slicing, give names to the regions you are going to use, since interfaces refer to them by name. **After renaming one, you have to change the interfaces that use the old name**, so settle on names early.

### Borders That Do Not Stretch

Select a region and enter the widths of its left, top, right and bottom border under **Borders**. The preview below shows it stretched. On boxes and buttons, a region with borders is sliced by itself, without setting **ImageMode**.

### After Changing the Small Images

An atlas made of single images remembers where they came from. When one of them changes, the window says so at the top. **Pack again** puts them together anew, and names and borders stay as they are. Do not edit the packed image by hand: it is overwritten the next time.

### Using It

Drag the atlas onto the canvas and choose a region from the list, or drag a region from the atlas window into the interface window. For the states of a button, set **ImageRegion**, **HoverImageRegion**, **PressedImageRegion** and so on. If all buttons use these images, set them on the sample of the theme.

---

## Instances

The slots of a bag, the rows of a ranking, a health bar for each enemy: the same part is needed many times. Make it a `.zui` of its own, and put **instances** of it into other interfaces. When you change the file, all instances change.

- **From what is there**: select the container of the part and right click → **Extract to File...**. It is saved as a new file, with an instance in its old place.
- **Place it**: drag the `.zui` from the asset view onto the canvas. It is as large as the design size of the file, or as its content if you check **FitContent**.
- **Open its file**: double click the instance, or right click → **Open**.

When you create the file of a part yourself, first set **DesignWidth** and **DesignHeight** of the document to the size of the part, such as 96×96.

A script fills in what differs from one instance to another. Names in an instance are its own, so get the instance first, and the element from it:

```ts
const slot = hud.get('slot_1', UIInstance);
slot.get('count', UIText).text = '3';
```

When the number is not known in advance, a script creates them:

```ts
const slot = await UIInstance.create('/assets/ui/item_slot.zui');
hud.get('inventory', UIGrid).addChild(slot);
```

A part can have scripts of its own, which run once for each instance, with a `UIInstance` as their host. To tell the outside about something, use `slot.dispatchEvent('change')`.

---

## Limits and Pitfalls

- Themes only change how things look. Sizes, spacing and texts are still set in each interface.
- Elements in a box or a button are not samples. Samples stand directly in a canvas, a row, a column or a grid.
- A sample of **Text** without a style name changes all text, also that in buttons.
- Keep the image of an atlas at 4096 pixels or less; phones may not load larger ones. If there is more, use an atlas for each group of interfaces.
- An instance has the theme and the font of the interface it is in. The **Theme** set in its own file is not used there.
