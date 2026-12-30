# Data Binding

The gold changes, so a text has to change. The health changes, so a bar has to. Something moves in the inventory, so the slots have to be drawn again. The more interfaces a game has, the easier it is to forget one of these updates. Data binding takes care of them: each element says which data its properties follow, and scripts only change the data.

Buy a few things, drag them to other slots of the bag, and click a slot to sell what is in it. There is not a single line in this example that updates the interface:

<div class="showcase" case="tut-104"></div>

---

## Data and Sources

The data are ordinary objects. They extend no class and send no notifications. What has to be calculated is a getter:

<<< @/../src/tut-104/main.js#data

Give them to the document, once:

<<< @/../src/tut-104/main.js#open

Then bind the elements. The first argument is the name of a property, the second is its **source**:

<<< @/../src/tut-104/main.js#bind

In the interface window of the editor this is the **Bindings** panel on the right: click the plus sign, choose a property, type the source. The sample text stays in the property of the element. It is what you see while you work on the layout, and the data take its place in the game.

| Source | What the property gets |
| --- | --- |
| `{gold}` | The value of `gold` in the data as it is: a number, a boolean, a color, an array |
| `{player.name}` | A value further inside. Nothing is shown while `player` is null |
| `{!alive}` | The opposite of a boolean, mostly for `visible` and `enabled` |
| `Gold: {gold}` | A text, see [Writing Texts](#writing-texts) |

Every property can be bound, those of your own [custom elements](en/gui-custom.md) too. The usual ones are `text`, `value`, `visible`, `enabled`, `color` and `image`.

A source **can not calculate anything**. Put decisions such as `canBuy` into a getter of the data. Then the interface and the rules of the game can never disagree about what can be bought.

---

## Lists

A bag, a shop and a leaderboard all show as many entries as there are items in an array. A container has two properties for that. `itemSource` says what an entry looks like, and `items` is the array:

<<< @/../src/tut-104/main.js#wares

Any container will do: `UIVBox` for a list, `UIGrid` for a bag, `UIScrollView` for a long list that scrolls. Sources in an entry name what is in **its item**, and there are some more names:

| Name | Meaning |
| --- | --- |
| `{$index}` | The position in the array, from 0 |
| `{$item}` | The item itself, for arrays such as `['Easy', 'Hard']` |
| `{$root.gold}` | `gold` in the data of the whole interface |

- The interface follows when items are added, removed or moved. Just use `push` and `splice`.
- `null` in the array is an empty place. Its entry is there with nothing in it, which is what an empty slot of a bag needs.
- Children you add yourself, such as a header, stay before the entries.

In the editor, `itemSource` is another `.zui` file, in the **Data** group of the container. Make the entry as a file of its own and set `designWidth` and `designHeight` to its size. The canvas shows a few empty entries, as many as `PreviewItems` says. In code, `itemSource` can also be a function that makes an element, as in the example.

### Which Entry It Was

`item` and `itemIndex` of an element tell which entry it belongs to. The events of clicks and drags go up to the container, so one listener there is enough:

<<< @/../src/tut-104/main.js#bag

There is more about dragging in [Drag and Drop](en/gui-drag.md).

---

## Writing Back What the Player Changes

The sliders, switches and text fields of a settings page show data and change them too. Pass `true` as the third argument of `bind`; in the editor it is the check box to the right of the source:

<<< @/../src/tut-104/main.js#slider

- The data are written while the slider is dragged, and before the `change` event, so listeners of `change` find the new value there.
- The data may disagree. When a setter limits 90 to 50, the slider goes to 50.
- A text field that is bound to a number writes a number. While what is typed is not a number yet, nothing is written.
- It only makes sense for what the player can change: the `value` of these three controls, and properties of custom elements.

---

## Writing Texts

A source with anything around the braces becomes a text. It is written in a part of ICU MessageFormat, which translation tools know:

| Source | Example |
| --- | --- |
| `{gold}` | `1,250`, with separators and at most three decimals |
| `{hp, number, integer}` | `33` |
| `{rate, number, percent}` | `75%` |
| `{time, number, ::.00}` | `12.50`, always two decimals |
| `{id, number, ::000}` | `007` |
| `{year, number, ::,_}` | `2026`, without separators |
| `{n, plural, =0 {none} one {# coin} other {# coins}}` | `1 coin`, `5 coins` |
| `{who, select, male {his} female {her} other {their}}` | One of several texts |
| `'{'` | A brace |

The `text` of an element itself is always shown as it is, braces and all, so a player can be called `{gold}` without doing any harm.

For interfaces in several languages the sentences are in language files, see [Languages](en/gui-language.md). Scripts can use the same format for texts of their own:

```js
import { MessageFormat } from '@zephyr3d/scene';

const loot = new MessageFormat('{name} found {n, plural, one {# coin} other {# coins}}');
toast.text = loot.format({ name: 'Alex', n: 12 });
```

---

## Trying It and Finding Mistakes

- **While there are no data yet**, bound texts are empty and other properties have the value that is set on the element, so sample texts never flash up. If there are still none after two seconds, the console says so once.
- **A misspelled name** is reported in the console once, together with the names the data do have.
- Mistakes in the source itself, such as a brace that is not closed or a property that does not exist, are shown in red in the **Bindings** panel.
- Trying an interface in its window runs no scripts. There are no data, so you see the sample texts.

---

## Limits and Notes

- The engine compares bound values once per frame and touches an element only when something changed. A few dozen bindings cost next to nothing. Getters run every frame, though, so do not sort large arrays or make new objects in them. Take care with getters that return an array, such as `get weapons() { return this.bag.filter(...) }`: keep the result, and make it again when the bag changes.
- When a script sets a bound property itself, that stays until the data change the next time. Use `element.unbind('text')` when the binding is no longer wanted.
- Entries are reused by position. When another item becomes the first, the first entry is still the same element and shows the new item. Keep state in the data, not on the elements of an entry.
- A list makes elements for every item. A few hundred are fine; split a few thousand into pages.
