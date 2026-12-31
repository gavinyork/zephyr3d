# Languages

A game in several languages can not have its sentences written on the elements. Instead each sentence gets a name, its key, and elements only say the key. For every language there is a `.zlang` file with the sentence for each key. When the language changes, all interfaces follow at once.

Type a name in this example, load some crates, and choose another language. The order of the words, the plurals and the way numbers are written all differ, and the script has no code for any of it:

<div class="showcase" case="tut-105"></div>

---

## Working in the Editor

1. Open **Project → Languages...** and click the plus sign beside **Languages**. Add the language you write the game in first, then the others. **The first one is the default language**, which is shown wherever another language has no translation.
2. Make interfaces as usual, with the text on the elements. Then select a text, click **Translate this text...** on the right, check the key it suggests, such as `menu.start`, and click **Move**. The sentence is now in the default language, and the element has a **TextKey** instead.
3. Write the translations in the languages window. Each line is a key, each column a language. A `-` is a text that is not translated yet. Yellow means that something is wrong with the sentence; hover over it to see what. Check **Untranslated** to list only what is left to do.
4. Click the language button in the toolbar of the interface window, such as **en**, to see the interface in each language. German and Russian are often a third longer than English, so make sure that everything fits. Once you have chosen a language here, the game run from the editor uses it too; until then it goes by the settings of the browser, as for players.

Language files are in `/assets/languages` unless you put them elsewhere. They are saved separately from interfaces and have an undo history of their own.

A key can be changed at any time: edit it at the top right of the languages window and press Enter. Saving also changes it in the interfaces that use it. Keys in scripts are not changed; the window lists the scripts that have the old one.

---

## Using It in Scripts

Elements have a `textKey`, and a text field has a `placeholderKey`:

<<< @/../src/tut-105/main.js#texts

Values in braces are taken from the [data of the interface](en/gui-data.md) by their names, and the sentence follows when they change. In an interface without data, a script gives them:

```js
hud.get('found', UIText).set({ textKey: 'loot.found', textArgs: { item: 'Pearl', n: 3 } });
```

Names of items and titles of quests need translation too. Keep the key in the data of the item, and bind `textKey` in the entry:

```js
const items = [{ nameKey: 'item.sword', price: 120 }];
label.bind('textKey', '{nameKey}');
```

The same goes for names in the properties of a script, such as the name above each enemy. Enter the key in the property, and have the script pass it to `textKey`:

```ts
@scriptProp({ type: 'string', label: 'Title', description: 'Key of the name in the language files', default: 'enemy.guard' })
title = 'enemy.guard';

// The health bar is an instance of a .zui with a text called title
bar.get('title', UIText).textKey = this.title;
```

> Setting `text` removes the `textKey` of an element. From then on it no longer changes with the language. If a `textKey` you set in the interface has no effect, look for a script that sets `text`.

### Text outside of Interfaces

Text in the scene, the title of the page and spoken lines do not change by themselves. Listen to the `change` event for them:

<<< @/../src/tut-105/main.js#change

`locale.text(key, values)` returns the finished sentence. The values are given as for `textArgs`.

---

## Sentences That Can Be Translated

Sentences are written as in [data binding](en/gui-data.md#writing-texts). Two habits save translators a lot of trouble:

- **Make each sentence one key**. Do not put it together from pieces: the order of words in `Hello {name}!` is another one in other languages, and pieces can not be reordered.
- **Use `plural` for amounts**. Languages have different numbers of plural forms, and each sentence brings its own:

| Language | Sentence |
| --- | --- |
| English | `{n, plural, one {# crate} other {# crates}}` |
| Chinese | `{n} 个箱子` |
| Russian | `{n, plural, one {# ящик} few {# ящика} many {# ящиков} other {# ящика}}` |

Numbers are written the way of the language: 1280 is `1,280` in English and `1.280` in German.

### Working with Translators

**Export CSV...** in the languages window makes a table with the keys in the first column and one column for each language. Spreadsheet programs and translation services can open it. Bring it back with **Import CSV...**. Empty cells do not remove texts you already have, and the whole import is one step to undo.

---

## Which Language Players See

When the game starts for the first time, it looks for the language of the project that is closest to the settings of the browser, and uses the default language if there is none. Only languages written the same way count as close: players from Hong Kong get `zh-TW`, not `zh-CN`.

Let players choose in the settings as well. `locale.languages` lists the languages of the project. Each `name` is written in the language itself, so that players find theirs even if they can not read the current one:

<<< @/../src/tut-105/main.js#choose

With `true` as the second argument of `setLanguage`, the engine keeps the choice in the browser and starts with it the next time.

A project made with the editor already knows its languages. In a project of your own, name them once before opening interfaces, either by the paths of `.zlang` files or with their content as in this example:

<<< @/../src/tut-105/main.js#start

---

## Images and Fonts

Click a language on the left of the languages window to see its settings on the right:

- **Other files**: the file on the left is replaced by the one on the right. Use it for images with writing on them, such as a title. Atlases, fonts, [sounds of controls](en/gui-controls.md#sounds) and whole `.zui` files can be replaced too. A sound bank needs cues of the same names as the one it stands in for.
- **Font**: a font file for characters that the fonts of the interface do not have.
- **Font Family**: the system fonts to use for them if there is no font file, such as `Yu Gothic, Hiragino Sans`. **Set it for Japanese**: some characters are drawn differently in Chinese and Japanese fonts, and without it players may see the Chinese form.

---

## Limits and Notes

- Text written from right to left (Arabic, Hebrew) and scripts whose letters change their shape (Hindi and others) are not displayed correctly yet.
- For a key that does not exist, the interface shows the key itself, and the console warns once.
- Texts change at once with the language. Images and fonts follow when they have been loaded.
- A build contains all language files. Players only download their own language, similar ones and the default one.
- Names of languages are written as `en`, `pt-BR` and `zh-CN`, with a hyphen and not an underscore.
