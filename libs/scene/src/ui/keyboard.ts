import type { Nullable } from '@zephyr3d/base';
import { getApp } from '../app/api';
import type { GamepadState } from '../app/gamepad';
import { UIDocument } from './document';
import { UICanvas, UIGrid, UIVBox } from './panels';
import { UITextInput } from './text_input';
import { UIBox, UIButton, UIText } from './widgets';

type Page = 'letters' | 'symbols' | 'numbers';

/** Ten characters in each row, but nine in the last one, which begins with the shift key */
const CHARACTERS: Record<Exclude<Page, 'numbers'>, readonly string[]> = {
  letters: ['1234567890', 'qwertyuiop', "asdfghjkl'", 'zxcvbnm,.'],
  symbols: ['1234567890', '@#$%&*-+()', '!"\':;/?=_\\', '~`|<>{}[]']
};
const KEY_WIDTH = 88;
const KEY_HEIGHT = 72;
const SPACING = 8;
const KEY_COLOR = '#2c3a4f';
const SPECIAL_COLOR = '#1f2937';
const ACCENT_COLOR = '#2980db';
/** Seconds a gamepad button is held until it repeats, and between repetitions */
const REPEAT_DELAY = 0.45;
const REPEAT_TIME = 0.07;

/**
 * Makes a keyboard to type into a text field with a gamepad.
 *
 * X deletes, Y types a space, the shoulder buttons move the text cursor, and the Start button is the key
 * for being done. B closes the keyboard and keeps the text. Elements have names, so that a project can
 * change how they look: `panel`, `preview`, and the keys, such as `key-q`, `shift` or `done`.
 *
 * Used by {@link UIManager.keyboard}.
 *
 * @param input - The field, which is edited already
 *
 * @public
 */
export function createUIKeyboard(input: UITextInput): UIDocument {
  const document = new UIKeyboardDocument(new UIKeyboard(input));
  document.modal = true;
  document.zOrder = 10000;
  document.defaultFocus = isNumeric(input) ? 'key-5' : 'key-g';
  document.on('cancel', () => document.close());
  return document;
}

/** Colors its keys itself, which would not go with the images of a theme */
class UIKeyboardDocument extends UIDocument {
  override _getThemeStyles() {
    return { samples: [], named: 0 };
  }
}

class UIKeyboard extends UICanvas {
  private readonly _input: UITextInput;
  private readonly _preview: UITextInput;
  private readonly _characters: { button: UIButton; label: UIText; row: number; column: number }[] = [];
  private _shiftKey: Nullable<UIButton> = null;
  private _pageLabel: Nullable<UIText> = null;
  private _page: Page = 'letters';
  /** For the next letter, or until it is pressed again */
  private _shift: 'off' | 'once' | 'locked' = 'off';
  private _repeatTime = 0;
  private readonly _refresh = () => this.refreshPreview();
  constructor(input: UITextInput) {
    super();
    this._input = input;
    this.name = 'keyboard';
    // Clicking beside the keyboard closes it
    const shade = this.addChild(new UIBox(), { anchorMin: 0, anchorMax: 1, offsets: 0 });
    shade.set({ name: 'shade', color: 'rgba(0, 0, 0, 0.4)', interactive: true });
    shade.on('click', () => this.document?.close());
    const panel = this.addChild(new UIBox(), {
      anchor: [0.5, 1],
      alignment: [0.5, 1],
      position: [0, -40],
      autoSize: true
    });
    panel.set({ name: 'panel', color: 'rgba(12, 17, 26, 0.96)', cornerRadius: 16, interactive: true });
    const column = panel.addChild(new UIVBox(), { padding: 20 });
    column.spacing = 14;
    this._preview = column.addChild(new UITextInput());
    this._preview.set({ name: 'preview', interactive: false, focusable: false, fontSize: 30 });
    const grid = column.addChild(new UIGrid(), { hAlign: 'center' });
    grid.set({ name: 'keys', columnSpacing: SPACING, rowSpacing: SPACING, focusEdge: 'wrap' });
    if (isNumeric(input)) {
      this._page = 'numbers';
      this.addNumberKeys(grid);
    } else {
      this.addLetterKeys(grid);
    }
    this.refreshPreview();
  }
  onKey(ev: KeyboardEvent): boolean {
    // Someone may have a real one as well
    const types = ev.key.length === 1 && ev.key !== ' ' && !ev.ctrlKey && !ev.metaKey && !ev.altKey;
    if (!types && ev.code !== 'Backspace') {
      return false;
    }
    if (ev.type === 'keydown') {
      ev.preventDefault();
      if (types) {
        this._input.insertText(ev.key);
      } else {
        this._input.deleteBackward();
      }
      this.refreshPreview();
    }
    return true;
  }
  update(deltaTime: number): boolean {
    const pad = getApp()?.inputManager._uiGamepad;
    if (pad?.connected) {
      this.pollGamepad(pad, deltaTime);
    }
    return !this.disposed;
  }
  protected onAttached(): void {
    super.onAttached();
    this._input.on('change', this._refresh);
    this.requestUpdate();
  }
  protected onDetached(): void {
    this._input.off('change', this._refresh);
    super.onDetached();
  }
  private pollGamepad(pad: GamepadState, deltaTime: number) {
    if (pad.pressed('X')) {
      this._repeatTime = REPEAT_DELAY;
      this.deleteBackward();
    } else if (pad.isDown('X')) {
      this._repeatTime -= deltaTime;
      if (this._repeatTime <= 0) {
        this._repeatTime = REPEAT_TIME;
        this.deleteBackward();
      }
    }
    if (pad.pressed('Y')) {
      this.type(' ');
    }
    if (pad.pressed('LB') || pad.pressed('RB')) {
      this._input.moveCursorBy(pad.pressed('LB') ? -1 : 1);
      this.refreshPreview();
    }
    if (pad.pressed('Start')) {
      this._input.submit();
    }
  }
  private addLetterKeys(grid: UIGrid) {
    grid.columns = 10;
    const { letters } = CHARACTERS;
    for (let row = 0; row < letters.length; row++) {
      if (row === letters.length - 1) {
        this._shiftKey = this.addKey(grid, 'shift', '⇧', 1, () => this.pressShift(), SPECIAL_COLOR);
      }
      for (let column = 0; column < letters[row].length; column++) {
        this.addCharacter(grid, letters[row][column], 1, row, column);
      }
    }
    const { multiline } = this._input;
    const pageKey = this.addKey(grid, 'page', '#+=', 2, () => this.switchPage(), SPECIAL_COLOR);
    this._pageLabel = pageKey.children[0] as UIText;
    this.addKey(grid, 'space', '␣', multiline ? 3 : 4, () => this.type(' '));
    if (multiline) {
      this.addKey(grid, 'enter', '↵', 1, () => this.type('\n'), SPECIAL_COLOR);
    }
    this.addKey(grid, 'backspace', '⌫', 2, () => this.deleteBackward(), SPECIAL_COLOR);
    this.addKey(grid, 'done', '✓', 2, () => this._input.submit(), ACCENT_COLOR);
  }
  private addNumberKeys(grid: UIGrid) {
    grid.columns = 4;
    const add = (characters: string) => {
      for (const character of characters) {
        this.addCharacter(grid, character, 1, -1, -1);
      }
    };
    const isDecimal = this._input.kind === 'decimal';
    add('123');
    this.addKey(grid, 'backspace', '⌫', 1, () => this.deleteBackward(), SPECIAL_COLOR);
    add('456-789');
    if (isDecimal) {
      add('.0');
    } else {
      this.addCharacter(grid, '0', 1, -1, -1);
    }
    this.addKey(grid, 'done', '✓', isDecimal ? 3 : 4, () => this._input.submit(), ACCENT_COLOR);
  }
  private addCharacter(grid: UIGrid, character: string, span: number, row: number, column: number) {
    const key = this.addKey(grid, `key-${character}`, character, span, () => this.type(label.text));
    const label = key.children[0] as UIText;
    this._characters.push({ button: key, label, row, column });
  }
  private addKey(
    grid: UIGrid,
    name: string,
    text: string,
    span: number,
    press: () => void,
    color = KEY_COLOR
  ) {
    const key = grid.addChild(new UIButton(), { columnSpan: span });
    key.set({ name, color, width: KEY_WIDTH * span + SPACING * (span - 1), height: KEY_HEIGHT });
    key.addChild(new UIText(), { padding: 0 }).set({ text, fontSize: 32 });
    key.on('click', press);
    return key;
  }
  private type(text: string) {
    this._input.insertText(text);
    if (this._shift === 'once') {
      this._shift = 'off';
      this.refreshKeys();
    }
    this.refreshPreview();
  }
  private deleteBackward() {
    this._input.deleteBackward();
    this.refreshPreview();
  }
  private pressShift() {
    this._shift = this._shift === 'off' ? 'once' : this._shift === 'once' ? 'locked' : 'off';
    this.refreshKeys();
  }
  private switchPage() {
    this._page = this._page === 'letters' ? 'symbols' : 'letters';
    this._shift = 'off';
    this.refreshKeys();
  }
  private refreshKeys() {
    const page = this._page;
    if (page === 'numbers') {
      return;
    }
    for (const { label, row, column } of this._characters) {
      const character = CHARACTERS[page][row][column];
      label.text = this._shift === 'off' ? character : character.toUpperCase();
    }
    this._pageLabel!.text = page === 'letters' ? '#+=' : 'abc';
    this._shiftKey!.enabled = page === 'letters';
    this._shiftKey!.color =
      this._shift === 'locked' ? ACCENT_COLOR : this._shift === 'once' ? '#4a6a94' : SPECIAL_COLOR;
  }
  private refreshPreview() {
    this._preview._mirror(this._input);
  }
}

function isNumeric({ kind }: UITextInput) {
  return kind === 'number' || kind === 'decimal';
}
