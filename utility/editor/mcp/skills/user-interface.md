---
name: user-interface
description: Make in-game user interfaces (HUDs, menus, dialogs) as .zui files with a common theme, let them follow the data of the game by bindings, show lists such as inventories and shops, translate them to other languages, reuse parts such as item slots, keep them clear of the notch of phones, let them fade and slide in, put health bars over nodes of the scene, drag things between slots and into the scene, add sticks and buttons for touch screens, check them on several screens, connect them to scripts, write element classes of your own, and test clicks and keys in a play session; read before adding any UI to a game.
---

# User interfaces of the game

A user interface is a `.zui` asset: a document with a tree of elements, drawn over the game by the engine. Make it with the `ui` toolset (run with `call_tool`), not with HTML, which gamepads, `play_input` and the editor know nothing of, nor with scene nodes.

## Workflow
1. `ui_get_classes` for the elements, then `ui_get_classes { classes: ["Button", "Text", "document"] }` for the properties of those you use.
2. More than one interface, or more than a few buttons: make a theme first (below), so that they look alike.
3. `ui_create { path: "/assets/ui/hud.zui", children: [...] }`. One file for each thing that opens and closes on its own: a HUD, a pause menu, a dialog.
4. `ui_screenshot`, with `outlines: true` when something is not where you expect it. Repeat with a narrow and a wide screen (`width`, `height`).
5. `ui_check`. If the game runs on phones, also with `{ sizes: [[844, 390]], safe_insets: [47, 0, 47, 21] }`. Fix what it lists.
6. `ui_edit` to change it: many edits in one call are one undo step. `ui_undo` takes them back; `editor_undo` is for the scene only.
7. Show it (below), then test it with `play_start`.

The user sees your changes at once if they have the file open. While they have unsaved changes of their own the file is not written (`saved: false`): tell them.

## Layout
- Units are those of the design screen, 1920 x 1080 unless the document says otherwise (`designWidth`, `designHeight`). The whole is scaled to the real screen; a screen of other proportions gets more room on one side, so nothing may rely on the canvas being 1920 wide.
- `Canvas` attaches each child to a point of it: `slot: { anchor: "bottom_right", position: [-32, -32], size: [240, 80] }`. Position goes right and down from the anchor, so it is negative for the right and bottom ones. Attach each part to the corner or side it belongs to. This is what keeps a HUD right on every screen.
- With `stretch_top`, `stretch_bottom`, `stretch_left`, `stretch_right` or `fill` there is no position and size but `offsets`, without which it covers the side: for `fill` the margins `[left, top, right, bottom]`, for `stretch_top` `[left, y, right, height]`.
- `HBox` and `VBox` put children in a row or column with `spacing`; `Overlay` puts them on top of one another; `Box` is an overlay with a background. Slot there: `padding: [left, top, right, bottom]`, `hAlign`, `vAlign` (`start`, `center`, `end`, `fill`), and in a row or column `fill`, the share of the free space.
- `Grid` puts children in cells, row by row: `columns: 4`, `columnFill: [1]` for equally wide columns or `[0, 1]` for a narrow and a wide one (a form with labels), `columnSpacing`, `rowSpacing`. Slot: `columnSpan`, `rowSpan`, and `column`, `row` for a certain cell.
- `ScrollView` is a column, or a row with `horizontal: true`, that is scrolled when it is longer than its slot. The wheel, a finger, the scroll bar, the right stick of a gamepad and the focus move it. For a long text without buttons in it, set `focusable: true`, so that keys reach it.
- To let the content decide the size, give the slot in the canvas `autoSize: true`.
- `SafeArea` is a Canvas that keeps clear of the notch, the rounded corners and the bar of a phone; elsewhere it is like any Canvas. For a game that runs on phones, put it into the root with `anchor: "fill"` and what is at the edges of the screen into it. Backgrounds that cover the screen stay outside of it.
- Later children cover earlier ones. Of several files, `zOrder` of the document decides, then the order of opening.

A label in the middle of a button: `{ class: "Button", name: "start", children: [{ class: "Text", properties: { text: "Start", fontSize: 32 }, slot: { hAlign: "center", vAlign: "center" } }] }`.

## Controls
- `Toggle` is on or off (`value`). `kind`: `checkbox`, `switch`, `radio` for one choice of several (give those the same `group`), or `button`, which stays down, for tabs. Its label is a Text in it, which appears beside the mark and can be clicked too.
- `Slider`: `value` from `min` to `max`, `step`, and `keyStep` for the distance a key goes. `direction: "up"` makes it vertical.
- `TextInput`: `value`, `placeholder`, `maxLength`, `multiline`, `kind` (`text`, `password`, `number`, `decimal`, `email`, `url`, `tel`, `search`).
- They dispatch `change` while the user changes the value, `commit` when that is done, and a text field `submit` for Enter. Setting `value` in a script dispatches nothing.
- Everything works with a mouse, fingers, keys and gamepads without further work: arrows and sticks move the focus to the nearest control, Tab goes through all of them, A or Enter presses, and a text field opens a keyboard on the screen for gamepads. Where the nearest is the wrong one, name it in `focusUp`, `focusDown`, `focusLeft` or `focusRight`. `focusEdge` of a container decides what happens at its last element: `leave`, `stop` or `wrap`.

## Look
- Use a few colors and two or three font sizes throughout. Text below 20 units is hard to read on a phone.
- `Button` and the other controls shade their `color` when the pointer is over it, when it is pressed and when it is disabled; `hoverColor`, `pressedColor` and `disabledColor` replace that. What keys have chosen gets an outline (`focusedBorderColor`). The knob of a Slider has `thumb` properties, the mark of a Toggle `onColor` and `mark` ones.
- Images are ordinary textures of the project: `image` of a Box, Button or Image. For a frame set `imageMode: "slice"` and `slice: [left, top, right, bottom]`, the borders that keep their size, in pixels of the image. Find some with `asset_search`, import them, or make simple ones with `texture_generate`.
- Several pictures that belong together, such as the frames of a button and icons, go into an image atlas (below).
- Text uses the fonts of the system unless `font` names a font asset. System fonts differ between devices: leave some room, or set a font.

## Sounds
Controls make sounds when the player uses them. They are properties like the look, so set them on the samples of the theme and all interfaces have them:

- Every control: `hoverSound` (the mouse comes to it, or it is chosen with keys or a gamepad) and `pressedSound`. Button: `clickSound`. Toggle: `onSound`, `offSound`. Slider: `hoverSound` and `changeSound`, heard once when the thumb is let go of.
- Each takes an audio file, or a sound bank with the cue beside it: `{ clickSound: "/assets/sounds/ui.zsnd", clickSoundCue: "click" }`. One bank for all of them loads as one file; make it with `audio_pack_bank`, see the `audio` skill. A sample with a `styleName` can set the cue alone: `clickSoundCue: "confirm"`.
- `clickSound` is enough for most games, with a short and quiet `hoverSound` at most. `clickSound: ""` keeps a control silent where the theme has a sound.
- Only what the player does is heard, not values set by a script or a binding. They play on the `UI` bus, for which a settings menu can have a slider: `getEngine().audio.bus('UI').volume`. How loud one is compared to the others is the `volume` of its cue.
- Opening a menu, typing and the like make no sound by themselves: `getEngine().audio.play('/assets/sounds/ui.zsnd', { cue: 'open', bus: 'UI' })` in a script.
- `ui_check` reports `missing_asset` for a file and `missing_cue` for a cue that does not exist. In play, `play_audio_state` lists them for as long as they last.

## Themes
A theme says once how the elements of all interfaces look: a `.ztheme` file with sample elements. The look set on a sample (`color`, `image`, `cornerRadius`, `fontSize`, `hoverColor` and the like) is that of all elements of its class where they do not set it themselves.

1. `ui_create { path: "/assets/ui/game.ztheme" }` makes one with a sample of each class to start from; or give your own: `children: [{ class: "Button", properties: { color: "#2b3240", cornerRadius: 10 }, children: [{ class: "Text", properties: { text: "Button" } }] }]`.
2. For more than one look of a class, samples with a `styleName`: `{ class: "Button", properties: { styleName: "danger", color: "#dc2626" } }`. An element with the same `styleName` gets that look, and what the sample does not set from the one without a name.
3. Use it: for the whole project `project_set_settings { ui_theme: "/assets/ui/game.ztheme" }`, or for one interface `theme` in its `document`.
4. In the interfaces set no colors or fonts of the kind the theme has, only `styleName` where it differs. What is set on an element wins over the theme.
5. `ui_edit`, `ui_screenshot` and `ui_check` work on the theme as on an interface. All that use it change at once.

- Only what is set on a sample itself counts. Its size, its text and what is in it are there to look at. Samples stand in a VBox, HBox, Grid or Canvas; what is in a Box is no sample.
- A `Text` in a button is a Text like any other: a sample of Text without a name changes it too.
- An element with an image of its own does not get the region, the borders or the images for the states that the theme has, which belong to the image of the theme.
- `image: ""` says that there is no image where the theme has one, on an element or on a sample with a `styleName`, such as a flat button in a theme with a frame for buttons. For the image of a state it means the normal one. `null` returns to what the theme says.
- `getEngine().ui.theme = '/assets/ui/dark.ztheme'` changes the look of the whole interface while the game runs; `menu.theme` that of one document.
- `ui_check` reports `missing_style` for a style name the theme does not have.

## Values of the game: bindings
Properties follow data by themselves. The data are ordinary objects; changing them is all a script has to do.

1. Bind elements, with the names in the data between braces: `{ class: "Text", name: "gold", properties: { text: "Gold: 100" }, bindings: { text: "Gold: {gold}" } }`, `{ class: "ProgressBar", bindings: { value: "{player.hp}", max: "{player.maxHp}" } }`, `{ class: "Button", bindings: { enabled: "{canBuy}", visible: "{!sold}" } }`. `properties.text` is the sample the editor shows.
2. Give the data once, in the script of the document: `hud.data = shop;`. After `shop.gold -= 10` the text has changed in the next frame.
3. Look at it with data, without playing: `ui_screenshot { path, data: { gold: 1250, player: { hp: 30, maxHp: 100 } } }`. `ui_check` with `data` finds names the data do not have and texts that do not fit: give long names and large numbers.

- A source that is only `{name}` gives the value as it is: a number, boolean, color, image path or array. `{!name}` is the opposite. With anything around it, it is a text.
- Nothing can be calculated in a source: write a getter, `get canBuy() { return this.gold >= this.price; }`. Getters run every frame, so keep them cheap and do not make new arrays in them.
- Texts are ICU MessageFormat: `{gold}` is 1,250, `{hp, number, integer}`, `{rate, number, percent}`, `{time, number, ::.00}`, `{id, number, ::000}`, `{year, number, ::,_}` without separators, `{n, plural, =0 {none} one {# coin} other {# coins}}`, `{who, select, male {his} other {their}}`.
- `twoWay: true` writes what the player does to the data: `value` of a Slider, Toggle or TextInput. That is done before `change`.
- A name that does not exist is reported once in `play_logs` with the names there are, and as `error` in `play_query`.

### Lists
An inventory, a shop, a leaderboard: a container makes an entry for each item of an array.

1. Make the entry as a `.zui` of its own, `designWidth` and `designHeight` as large as one: `{ class: "Text", bindings: { text: "{name}" } }`. Names are those of its item; `{$index}` is its position, `{$item}` the item itself, `{$root.gold}` is in the data of the document.
2. `{ class: "Grid", name: "slots", properties: { columns: 5, itemSource: "/assets/ui/item_slot.zui" }, bindings: { items: "{inventory}" } }`. VBox and ScrollView do as well. The editor and `ui_screenshot` without data show empty entries, `previewItems` of them.
3. Push to the array, splice it, swap items: the interface follows. `null` is an empty slot.
4. Events of the entries arrive at the container: `hud.get('slots').on('click', (ev) => use(ev.target.item, ev.target.itemIndex))`. Drags too: make the root of the entry `draggable` and `dropTarget`, then `slots.on('dragstart', (ev) => ev.target.item ? (ev.data = ev.target.itemIndex) : ev.cancel())` and `slots.on('drop', (ev) => { swap(ev.data, ev.target.itemIndex); ev.accept(); })`.

- Entries are used again for other items: keep state in the item, not on elements of the entry.
- `play_query { ui: ["slots[2]/count"] }` and `play_input` with `element: "slots[2]/use"` reach what is in an entry.

## Several languages
Do this when the user wants the game in more than one language, or says it will be translated. Otherwise write texts on the elements.

1. `language_edit { edits: [{ op: "language", language: "en", name: "English" }, { op: "language", language: "zh-CN", name: "简体中文" }, { op: "set", texts: { "menu.start": { "en": "Start", "zh-CN": "开始游戏" } } }] }`. The first language is the default: it is shown where another one has no text.
2. Elements have a key instead of a text: `{ class: "Text", properties: { textKey: "menu.start" } }`, and `placeholderKey` for a TextInput. Everything follows when the language changes.
3. Values are part of the sentence: `"hud.gold": { "en": "{gold, plural, one {# coin} other {# coins}}", "zh-CN": "{gold} 枚金币" }`. They come from the data of the document by their names, without a binding, or from a script: `text.set({ textKey: 'loot.found', textArgs: { item, n } })`.
4. `ui_check` looks at all languages at once: `truncated` with the languages it does not fit in, `missing_text`, `untranslated`. `ui_screenshot { path, language: "de" }` shows one. `language_get { untranslated: "de" }` lists what is left to translate.
5. `play_start { language: "de" }` starts the game in it. Without it the language is the one saved in an earlier session or that of the computer, so name one when you compare texts.

- One key for a whole sentence, never pieces put together: the order of words differs. Plural forms differ too: Chinese has one, Russian `one`, `few`, `many` and `other`.
- Names of items: keep the key in the data, `{ nameKey: "item.sword" }`, and bind it, `bindings: { textKey: "{nameKey}" }`.
- A name in a property of a script, such as that above an enemy: keep the key in the property and set `bar.get('title', UIText).textKey = this.title`.
- In scripts: `const { locale } = getEngine(); locale.text('shop.bought', { item, n: 2 })`, and `locale.on('change', ...)` for texts that are not in an interface. Setting `text` of an element takes its key away.
- Players get the language of their browser. For a choice in the settings list `locale.languages`, by `name`, and call `await locale.setLanguage(language, true)`. With `true` the game starts in it the next time; do not save it yourself, or it hides the `language` of `play_start`.
- `op: "rename"` gives a text another key, also in the interfaces. `scripts_with_old_keys` in the result are for you to change.
- An image with writing on it: `{ op: "language", language: "de", assets: { "/assets/ui/logo.png": "/assets/ui/logo_de.png" } }`. The same goes for sounds of controls that are spoken, such as an "OK" for a button; a sound bank is replaced by one with cues of the same names. A script gets the file with `getEngine().locale.asset(path)`. For Japanese set `font_family: "Yu Gothic, Hiragino Sans"`, or some characters look Chinese.
- Text from right to left, such as Arabic, is not supported.

## Parts used many times
An `Instance` shows another `.zui` as a part of this one: a health bar with its icon, a button with a price. For the entries of a list let bindings make them, see above.

1. Make the part as a file of its own, with `designWidth` and `designHeight` as large as the part: `ui_create { path: "/assets/ui/item_slot.zui", document: { designWidth: 96, designHeight: 96 }, children: [...] }`. Let what is in it follow the size: `anchor: "fill"` for the background, corners for the rest.
2. Put it where it is needed: `{ class: "Instance", name: "slot_1", properties: { source: "/assets/ui/item_slot.zui" } }`. It asks for the design size of the file, or with `fitContent: true` for the size of its content.
3. Its names are its own. `hud.get('count')` does not find what is in an instance:

```ts
const slot = hud.get('slot_1', UIInstance);
slot.get('count', UIText).text = '3';
```

- Any number of them from a script: `const slot = await UIInstance.create('/assets/ui/item_slot.zui'); hud.get('inventory', UIGrid).addChild(slot);`. Remove one with `slot.dispose()`.
- A script of the part gets the instance it is attached to as its host: `RuntimeScript<UIInstance>`, once for each instance. It has the same `get`, `find` and `on`. Tell the outside with `slot.dispatchEvent('change')`, or let the outside listen to the button in it.
- The theme is that of the document it is in, and so is the font.
- To let instances differ, bind what is in them, and give each `data` of its own: `{ class: "Instance", bindings: { data: "{player.weapon}" } }`. The file with the instance keeps no values of what is in it.
- `play_query { ui: ["slot_3/count"] }` and `play_input` with `element: "slot_3/use"` reach what is in one of several.

## Image atlases
A `.zatlas` file names the pictures, called regions, in one image. An element shows one with two properties: `image: "/assets/ui/kit.zatlas"` and `imageRegion: "panel"`. One image for many pictures loads and draws faster, and the borders for `imageMode: "slice"` are kept with the region, so elements need no `slice` of their own.

1. Make it with `atlas_create`:
   - single images: `{ path: "/assets/ui/kit.zatlas", from: ["/assets/ui/src"] }` packs all PNG, JPEG and WebP files of the directory into `/assets/ui/kit.png`. The region of `src/button/hover.png` is named `button/hover`.
   - a sheet with transparent space between its pictures: `{ path, from: "/assets/ui/sheet.png", edits: [{ op: "auto" }] }`.
   - a sheet of equal cells: `edits: [{ op: "grid", cell: [32, 32], prefix: "icon_" }]`.
   - a JSON file of TexturePacker, beside its image: `from: "/assets/ui/sheet.json"`.
2. `atlas_get { path, picture: true }` shows the regions with their names. After slicing, name those you use: `atlas_edit { edits: [{ op: "set", region: "region_0", name: "panel", border: [12, 12, 12, 12] }] }`. For a closer look at a border: `atlas_get { regions: ["panel"], picture: true }`.
3. After single images were changed, `atlas_edit { edits: [{ op: "pack" }] }` packs them again with the names and borders there were.

The states of a button: `{ class: "Button", properties: { image: "/assets/ui/kit.zatlas", imageRegion: "button/normal", hoverImageRegion: "button/hover", pressedImageRegion: "button/pressed", imageMode: "slice" } }`. Names are what interfaces refer to: `ui_check` reports `missing_region` for one the atlas no longer has. To give all buttons this frame, set these properties on the sample of a theme.

## Show it
- With a scene, without code: `scene_set_properties { properties: [{ property_name: "UIFiles", value: [{ class: "SceneUIFile", properties: { File: "/assets/ui/hud.zui" } }] }] }`. It is there while the scene is shown. The list replaces the former one.
- From a script: `const menu = await getEngine().ui.open('/assets/ui/menu.zui')`, and `menu.close()`.
- `modal: true` in the document makes it a menu: the game behind it gets no input. A HUD is not modal, and only what is interactive in it, such as buttons, takes the pointer.

## Appear and go away
`showEffect` of an element lets it come and go with everything in it: `fade`, `fromLeft`, `fromRight`, `fromTop`, `fromBottom` or `zoom`. It plays when the document opens and closes, when `visible` changes, and when the element is added to an open document. `showDuration` is 0.2 seconds, `showDistance` how far it slides; rising values of `showDelay` bring the entries of a menu in one by one.

- For a menu, give the darkened background `fade` and the window `zoom`. In a theme, set them on the sample that all windows use.
- `menu.close()` takes the input away at once; the document is seen until its effects are over. It returns a promise for that, as do `element.show()` and `element.hide()`: `await toast.hide(); toast.dispose();`. `dispose()` and `remove()` take an element away at once.
- An element that goes away has `visible` false already, but keeps its space until it is gone.
- The editor window, `ui_screenshot` and `ui_check` show elements as they are when they are there. In a play session step the game to see an effect: 0.2 seconds are 12 frames.

## Over things in the scene
A `NodeLayer` puts each of its children where a node of the scene is on the screen, for health bars, names and markers. Put one into the root of a HUD with `anchor: "fill"`, first, so that the rest of the HUD covers it.

- For a node that is always there: `{ class: "Text", properties: { text: "Smith" }, slot: { node: "Blacksmith", offset: [0, 2.2, 0] } }`. `node` is its name, `offset` is in the world, `alignment` the point of the element that is put there (`[0.5, 1]`, the middle of its lower side), `maxDistance` hides it from afar.
- For enemies that come and go, a script gives each node an element, which goes away with the node:

```ts
const layer = hud.get('markers', UINodeLayer);
const bar = layer.addChild(new UIProgressBar(), { node: enemy, offset: [0, 2, 0], maxDistance: 40 });
bar.set({ width: 120, height: 12, showEffect: 'fade' });
```

- More than a bar: make it a `.zui` of its own and add an instance, `layer.addChild(await UIInstance.create('/assets/ui/enemy_bar.zui'), { node: enemy })`.
- Children have the same size at any distance. They are seen through walls; hide them with `visible` where that matters.
- Without the game, in the editor window and in `ui_screenshot`, they stand side by side in the middle. `play_query` tells where they are, and `shown: false` for those behind the camera.
- For a position in the scene without a node: `hud.project(point, scene.mainCamera)` returns `{ x, y, distance }` in units of the document, null behind the camera.

## Drag and drop
For inventories, equipment, shops. `draggable: true` lets an element be picked up with the mouse or a finger, `dropTarget: true` lets others be dropped on it; a slot has both. What happens then is up to the script, here with slots that are Instances (for slots made from data, listen to the container, see Lists):

```ts
slots.forEach((slot, i) => {
  slot.on('dragstart', (ev) => {
    if (!items[i]) {
      ev.cancel();
      return;
    }
    ev.data = i;
    // A picture of the icon follows the pointer instead of one of the slot; hide the icon after this
    ev.visual = slot.get('icon');
  });
  slot.on('drop', (ev) => {
    [items[ev.data], items[i]] = [items[i], items[ev.data]];
    ev.accept();
    show();
  });
});
```

- `dragenter` and `dragleave` of a target highlight it; `dragleave` comes after a drop too. `drop` goes on to the elements around it until one calls `ev.accept()`, at once and not after an `await`.
- `dragmove` and `dragend` go to the dragged element. For dropping into the scene: in `dragend`, `!ev.accepted && !ev.overUI`, then `camera.constructRay(ev.canvasX, ev.canvasY)`. A cancelled drag ends with `accepted` false too: clean up in `dragend`.
- `ev.visual` can also be a new element, shown itself and disposed at the end, or null for none.
- In a ScrollView a finger scrolls, and drags after it rested for 0.5 seconds. The mouse drags at once.
- Between two files it works the same: agree on what is in `ev.data`.
- A window in front has to be `interactive`, or things fall through it. A Box is not by itself.
- Gamepads can not drag: offer choosing one and then the other with `click` as well.

## Sticks and buttons for touch screens
A game that is played on phones needs them; the project templates for a third and first person player have them. To the game they are a gamepad, so a script with `{ pad: 'LS' }` and `{ pad: 'A' }` in its action map needs no change.

- `{ class: "TouchControls", name: "touch", slot: { anchor: "fill" }, children: [...] }` in the HUD holds them. It keeps clear of the notch, and is only shown to players who touch the screen; `project_set_settings { touch_controls: "always" }` shows it with a mouse too.
- `{ class: "VirtualStick", name: "stick", properties: { stick: "LS" }, slot: { anchorMin: [0, 0.4], anchorMax: [0.4, 1], offsets: [0, 0, 0, 0] } }`: its slot is the area for the thumb, much larger than the stick, which comes to the finger.
- `padButton: "A"` of a Button makes it that button of the gamepad; it stays pressed while the finger slides off it.
- A finger beside them is `{ pointer: 'delta' }`, which turns the camera, and two are `{ pointer: 'pinch' }`. Lock the pointer only for `ev.pointerType === 'mouse'`.
- `getInput().lastDevice` is `keyboardMouse`, `gamepad` or `touch`, for the hints on the screen.
- Two of them with the same stick or button: `ui_check` reports `duplicate_pad`.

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
- What shows values of the game (gold, health, a list) is bound to data, see above. Set properties of elements (`text`, `visible`, `opacity`) from the script for the rest.
- Set `defaultFocus` of a menu to the name of its first button, so that keys and gamepads work from the start.
- A settings slider is bound two-way: `{ value: { source: "{volume}", twoWay: true } }` and `menu.data = settings`, where `volume` is a setter that applies it. Save on `commit`.
- A chat line: open it with `input.beginEdit()`, and send on `input.on('submit', () => { send(input.value); input.value = ''; })`. The game gets the keys back after that.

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
- `play_query { ui: true }` returns the open user interfaces from the bottom to the top and their elements: text, value, bindings with what the data have for them, rect in canvas pixels, whether they are shown, enabled or focused. `ui: ["score", "health"]` returns only these; names that are not there come back in `ui_missing`.
- `play_input { events: [{ type: "click", element: "start" }] }` clicks the middle of an element by name. It fails when the element is hidden or covered, as it would for the player.
- `{ type: "set_value", element: "player_name", value: "Alex" }` fills a text field, `submit: true` presses Enter in it too; a number moves a slider, and `true` or `false` switches a toggle. Scripts get the same events as from the player. Keys sent with `play_input` do not type into text fields.
- Input takes effect in the next `play_step`; opening a file takes a few frames more. Step 5 or so before looking.
- The arrow keys, `Enter` or `Space`, and `Escape` move, press and cancel as they do for players: `{ type: "key_tap", code: "ArrowDown" }`.
- Fingers: `{ type: "click", finger: 1, x, y }` and a step show the touch controls. `{ type: "set_value", element: "stick", value: [0, 1] }` pushes the stick up until `[0, 0]`; `{ type: "pointer_down", finger: 2, element: "jump" }` holds a button.
- A drag: `{ type: "pointer_down", element: "slot_1" }, { type: "pointer_move", element: "slot_2" }`, a step, `{ type: "pointer_up", element: "slot_2" }`. In between, `play_query { ui: true }` has `ui_drag` with the source and the target under the pointer.
- `play_screenshot` shows the interface over the game.
