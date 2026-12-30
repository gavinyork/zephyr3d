import type { Immutable, Nullable } from '@zephyr3d/base';
import { Vector4 } from '@zephyr3d/base';
import { getApp } from '../app/api';
import type { Locale } from '../text/locale';
import { findWord, splitGraphemes } from '../text/runtime/line_break';
import type { ParagraphLayout, ParagraphLine } from '../text/runtime/paragraph';
import { layoutParagraph } from '../text/runtime/paragraph';
import type { UIDocument } from './document';
import type { DOMTextState } from './dom_text_input';
import { DOMTextInput } from './dom_text_input';
import type { UIPointerEvent } from './events';
import { UIKeyedText } from './keyed_text';
import type { UIKeyboardFactory } from './manager';
import type { UIPainter } from './painter';
import type { UIColorSource, UIMarginSource, UIRect, UISize } from './types';
import { parseUIColor, parseUIMargin } from './types';
import type { UIControlState } from './widgets';
import { UIControl } from './widgets';

/**
 * What is typed into a text field. Phones show a keyboard that suits it.
 *
 * - `password`: shows dots instead of the characters.
 * - `number`: only takes digits and the minus sign.
 * - `decimal`: only takes digits, the minus sign and the decimal point.
 *
 * @public
 */
export type UITextInputKind = 'text' | 'password' | 'number' | 'decimal' | 'email' | 'url' | 'tel' | 'search';

const FIELD_COLOR: Immutable<Vector4> = new Vector4(0.05, 0.07, 0.1, 0.85);
const BORDER_COLOR: Immutable<Vector4> = new Vector4(1, 1, 1, 0.25);
const FOCUS_COLOR: Immutable<Vector4> = new Vector4(0.25, 0.65, 0.95, 1);
const WHITE: Immutable<Vector4> = new Vector4(1, 1, 1, 1);
const PLACEHOLDER_COLOR: Immutable<Vector4> = new Vector4(1, 1, 1, 0.4);
const SELECTION_COLOR: Immutable<Vector4> = new Vector4(0.2, 0.5, 0.9, 0.6);
const TEXT_PADDING: Immutable<Vector4> = new Vector4(14, 10, 14, 10);
/** Seconds the text cursor is shown, and then is not */
const BLINK_TIME = 0.53;
/** Longest time between the clicks of a double click, in seconds, and distance in CSS pixels */
const MULTI_CLICK_TIME = 0.5;
const MULTI_CLICK_DISTANCE = 6;

/**
 * A field to type text into.
 *
 * It is edited after a click, or when Enter or the A button is pressed while it has the focus, until Enter
 * is pressed or something else gets the focus. Escape and the B button bring back what was there before.
 * Dispatches `change` with everything that is typed, `commit` when the user is done and the text is
 * another one, and `submit` for Enter. For a chat line, listen to `submit`.
 *
 * With a gamepad, {@link UIManager.keyboard} opens a keyboard on the screen.
 *
 * @public
 */
export class UITextInput extends UIControl {
  private _value = '';
  private _placeholder = '';
  private _placeholderKeyed: Nullable<UIKeyedText> = null;
  private _kind: UITextInputKind = 'text';
  private _multiline = false;
  private _maxLength = 0;
  private _editing = false;
  /** What is shown while it is edited: the value, and what an input method is putting together */
  private _text = '';
  private _composition: DOMTextState['composition'] = null;
  private _start = 0;
  private _end = 0;
  private _backward = false;
  private _valueBefore = '';
  /** Whether this only shows what another field does */
  private _isMirror = false;
  /** Whether the field had the focus before it was edited, and keeps it */
  private _keepsFocus = false;
  private _field: Nullable<DOMTextInput> = null;
  private _keyboard: Nullable<UIDocument> = null;
  private _layout: Nullable<ParagraphLayout> = null;
  private _scrollX = 0;
  private _scrollY = 0;
  private _blinkTime = 0;
  /** Where the text cursor was last, in CSS pixels */
  private _cursorPlace = '';
  /** Where it goes with the up and down keys, which may pass lines that are shorter */
  private _columnX: Nullable<number> = null;
  /** What was selected when the pointer was pressed, for dragging */
  private _anchor: Nullable<{ start: number; end: number; words: boolean }> = null;
  private _clicks = { count: 0, time: 0, x: 0, y: 0 };
  constructor() {
    super();
    this.cursor = 'text';
  }
  /** The text. While an input method is putting characters together, these are not in it yet. */
  get value() {
    return this._value;
  }
  set value(value: string) {
    value = String(value ?? '');
    if (value !== this._value) {
      this._value = this._text = value;
      this._composition = null;
      this.textChanged();
      this.moveSelection(this._start, this._end, this._backward);
      this._field?.set(this.getFieldState());
    }
  }
  /** Shown while there is no text */
  get placeholder() {
    return this._placeholder;
  }
  set placeholder(value: string) {
    this.placeholderKey = '';
    this.setPlaceholder(String(value ?? ''));
  }
  /** Key of the {@link UITextInput.placeholder} in the language files, see {@link UIText.textKey} */
  get placeholderKey() {
    return this._placeholderKeyed?.key ?? '';
  }
  set placeholderKey(value: string) {
    value ??= '';
    if (value !== this.placeholderKey) {
      this._placeholderKeyed = value ? new UIKeyedText(value) : null;
      if (!value) {
        this.setPlaceholder('');
      }
      this.document?._bindingsChanged();
    }
  }
  /** What is typed into the field */
  get kind() {
    return this._kind;
  }
  set kind(value: UITextInputKind) {
    this._kind = value;
    this.textChanged();
  }
  /** Whether the text can have several lines. It breaks at the side of the field, and Enter starts a line. */
  get multiline() {
    return this._multiline;
  }
  set multiline(value: boolean) {
    this._multiline = !!value;
    this.invalidateLayout();
  }
  /** Largest number of characters that can be typed, 0 for no limit */
  get maxLength() {
    return this._maxLength;
  }
  set maxLength(value: number) {
    this._maxLength = Math.max(0, Math.floor(value || 0));
  }
  get color(): Immutable<Vector4> {
    return this.getFillColor(this.image ? WHITE : FIELD_COLOR);
  }
  set color(value: UIColorSource) {
    super.color = value;
  }
  get borderColor(): Immutable<Vector4> {
    return this.getStyle('borderColor', BORDER_COLOR);
  }
  set borderColor(value: UIColorSource) {
    super.borderColor = value;
  }
  get borderWidth() {
    return this.getStyle('borderWidth', 2);
  }
  set borderWidth(value: number) {
    super.borderWidth = value;
  }
  /** Border color while the field has the focus or is edited */
  get focusedBorderColor(): Immutable<Vector4> {
    return this.getStyle('focusedBorderColor', FOCUS_COLOR);
  }
  set focusedBorderColor(value: UIColorSource) {
    super.focusedBorderColor = value;
  }
  /** Color while the field has the focus or is edited, the normal one by default */
  get focusedColor(): Immutable<Vector4> {
    return this.getStateVariant('focused') ?? this.color;
  }
  set focusedColor(value: UIColorSource) {
    super.focusedColor = value;
  }
  /** Font file. When empty, that of the document or the project, or the system font. */
  get font() {
    return this.getStyle('font', '');
  }
  set font(value: string) {
    this.setStyle('font', value ?? '', 'layout');
  }
  /** CSS font family among the fonts of the system, for characters the font file does not have */
  get fontFamily() {
    return this.getStyle('fontFamily', '');
  }
  set fontFamily(value: string) {
    this.setStyle('fontFamily', value ?? '', 'layout');
  }
  /** Weight of the system font, 400 is regular and 700 is bold */
  get fontWeight() {
    return this.getStyle('fontWeight', 400);
  }
  set fontWeight(value: number) {
    this.setStyle('fontWeight', value, 'layout');
  }
  get fontSize() {
    return this.getStyle('fontSize', 24);
  }
  set fontSize(value: number) {
    this.setStyle('fontSize', value, 'layout');
  }
  /** Place of the text in the field */
  get align() {
    return this.getStyle<'left' | 'center' | 'right'>('align', 'left');
  }
  set align(value: 'left' | 'center' | 'right') {
    this.setStyle('align', value, 'layout');
  }
  get textColor(): Immutable<Vector4> {
    return this.getStyle('textColor', WHITE);
  }
  set textColor(value: UIColorSource) {
    this.setStyle('textColor', parseUIColor(value));
  }
  get placeholderColor(): Immutable<Vector4> {
    return this.getStyle('placeholderColor', PLACEHOLDER_COLOR);
  }
  set placeholderColor(value: UIColorSource) {
    this.setStyle('placeholderColor', parseUIColor(value));
  }
  /** Color behind the characters that are selected */
  get selectionColor(): Immutable<Vector4> {
    return this.getStyle('selectionColor', SELECTION_COLOR);
  }
  set selectionColor(value: UIColorSource) {
    this.setStyle('selectionColor', parseUIColor(value));
  }
  /** Color of the text cursor, that of the text by default */
  get caretColor(): Immutable<Vector4> {
    return this.getPartStyle('caretColor', ['textColor'], this.textColor);
  }
  set caretColor(value: UIColorSource) {
    this.setStyle('caretColor', parseUIColor(value));
  }
  get caretWidth() {
    return this.getStyle('caretWidth', 2);
  }
  set caretWidth(value: number) {
    this.setStyle('caretWidth', value);
  }
  /** Space between the sides of the field and the text */
  get textPadding(): Immutable<Vector4> {
    return this.getStyle('textPadding', TEXT_PADDING);
  }
  set textPadding(value: UIMarginSource) {
    this.setStyle('textPadding', parseUIMargin(value), 'layout');
  }
  get state(): UIControlState {
    // Whether the mouse still is over the field does not matter while typing
    return this._editing && this.enabledInTree ? 'focused' : super.state;
  }
  /** Whether the user is typing into the field */
  get editing() {
    return this._editing;
  }
  /** The part of the text that is selected, or the place of the text cursor where both are the same */
  get selection(): { start: number; end: number } {
    return { start: this._start, end: this._end };
  }

  // Editing

  /**
   * Starts typing into the field, as a click on it does.
   * @param selectAll - Whether what is typed replaces the text, by default if it has one line
   */
  beginEdit(selectAll = !this._multiline) {
    const { length } = this._value;
    this.begin(selectAll ? 0 : length, length);
  }
  private begin(start: number, end: number) {
    const document = this.document;
    if (this._editing || !document || document.designMode || !this.enabledInTree) {
      return;
    }
    const keepsFocus = this.focused;
    this.focus();
    if (!this.focused) {
      return;
    }
    this._keepsFocus = keepsFocus || document.modal;
    this._editing = true;
    this._text = this._valueBefore = this._value;
    this._cursorPlace = '';
    this.moveSelection(start, end);
    const manager = document._uiManager ?? getApp()?.engine?.ui;
    if (manager?.usesGamepad && manager.keyboard) {
      void this.openKeyboard(manager.keyboard);
    } else {
      this.openField();
    }
    this.onStateChanged();
    this.requestUpdate();
  }
  /** Stops typing and keeps the text */
  endEdit() {
    this.finish(false);
  }
  /** Stops typing and brings back the text from before */
  cancelEdit() {
    this.finish(true);
  }
  /** Stops typing as Enter does: keeps the text and dispatches `submit` */
  submit() {
    this.finish(false);
    this.dispatchEvent('submit');
  }
  /** Selects a part of the text, or moves the text cursor when no end is given */
  select(start: number, end = start) {
    this.moveSelection(Math.min(start, end), Math.max(start, end), end < start);
    this._field?.set(this.getFieldState());
  }
  /**
   * Moves the text cursor by characters. When some are selected, it goes to their start or end instead.
   * @param count - Below 0 to go back
   */
  moveCursorBy(count: number) {
    let position = count < 0 ? this._start : this._end;
    if (this._start === this._end) {
      const characters = splitGraphemes(
        count < 0 ? this._text.slice(0, position) : this._text.slice(position)
      );
      const passed = count < 0 ? characters.slice(count) : characters.slice(0, count);
      position += passed.join('').length * Math.sign(count);
    }
    this.select(position);
  }
  /** Types a text in place of what is selected, as far as the field takes it. Only while it is edited. */
  insertText(text: string) {
    if (!this._editing) {
      return;
    }
    const before = this._text.slice(0, this._start);
    const after = this._text.slice(this._end);
    text = this.filter(text);
    if (this._maxLength > 0) {
      text = text.slice(0, Math.max(0, this._maxLength - before.length - after.length));
    }
    const position = before.length + text.length;
    this.enter({ text: before + text + after, start: position, end: position });
  }
  /** Deletes what is selected, or the character before the text cursor. Only while the field is edited. */
  deleteBackward() {
    if (!this._editing) {
      return;
    }
    let start = this._start;
    if (start === this._end) {
      const characters = splitGraphemes(this._text.slice(0, start));
      start -= characters[characters.length - 1]?.length ?? 0;
    }
    this.enter({ text: this._text.slice(0, start) + this._text.slice(this._end), start, end: start });
  }

  /**
   * Makes this field show what is typed into another one, with its text cursor.
   * @internal
   */
  _mirror(source: UITextInput) {
    this._isMirror = true;
    this.kind = source._kind;
    this.multiline = source._multiline;
    this.placeholder = source._placeholder;
    this._value = this._text = source._text;
    this.textChanged();
    this.moveSelection(source._start, source._end, source._backward);
  }

  // Overrides

  onStateChanged(): void {
    super.onStateChanged();
    if (this._editing && (!this.focused || !this.enabledInTree)) {
      this.endEdit();
    }
  }
  onTabFocus(): void {
    this.beginEdit();
  }
  onKey(ev: KeyboardEvent): boolean {
    // Characters go into the field that has the focus of the page after this
    const types = ev.key.length === 1 && ev.key !== ' ' && !ev.ctrlKey && !ev.metaKey && !ev.altKey;
    const pastes = ev.code === 'KeyV' && (ev.ctrlKey || ev.metaKey);
    if (ev.type === 'keydown' && this.focused && !this._editing && (types || pastes)) {
      this.beginEdit();
      return this._editing;
    }
    return false;
  }
  onCancel(): boolean {
    if (this._editing) {
      this.cancelEdit();
      return true;
    }
    return false;
  }
  onPointer(ev: UIPointerEvent): void {
    const { x, y } = ev.getLocalPosition(this);
    switch (ev.type) {
      case 'pointerdown':
        if (ev.pointerType === 'mouse' && ev.button === 0) {
          this.press(x, y);
        }
        // Pressing the canvas took it away
        this._field?.focus();
        break;
      case 'pointermove':
        if (this._anchor) {
          this.dragSelection(x, y);
          ev.stopPropagation();
        }
        break;
      case 'pointerup':
      case 'pointercancel':
        this._anchor = null;
        break;
      case 'click':
        if (ev.pointerType === 'navigation') {
          if (this._editing) {
            this.endEdit();
          } else {
            this.beginEdit();
          }
        } else if (ev.pointerType !== 'mouse') {
          // Not when it was put down, for the finger might have scrolled
          this.press(x, y);
          this._anchor = null;
        }
        break;
      case 'wheel': {
        const old = this._scrollY;
        this._scrollY += this._multiline ? ev.deltaY : 0;
        this.limitScroll();
        if (this._scrollY !== old) {
          this.invalidatePaint();
          ev.stopPropagation();
        }
        break;
      }
    }
  }
  measure(availableWidth: number, availableHeight: number): UISize {
    const size = super.measure(availableWidth, availableHeight);
    const { x, y, z, w } = this.textPadding;
    let width = 260;
    if (this._multiline) {
      width = availableWidth === Infinity ? 400 : Math.min(400, availableWidth);
    }
    const layout = this.layoutText(this._multiline ? width - x - z : 0);
    const lines = this._multiline ? Math.max(3, layout.lines.length) : 1;
    const height = lines * layout.lineHeight + y + w;
    return { width: Math.max(size.width, width), height: Math.max(size.height, height) };
  }
  arrange(width: number, height: number): void {
    super.arrange(width, height);
    this._layout = null;
    if (this._editing || this._isMirror) {
      this.revealCursor();
    } else {
      this.limitScroll();
    }
  }
  update(deltaTime: number): boolean {
    const isBlending = super.update(deltaTime);
    if (!this._editing) {
      return isBlending;
    }
    const wasShown = this.isCursorShown;
    this._blinkTime += deltaTime;
    if (this.isCursorShown !== wasShown) {
      this.invalidatePaint();
    }
    this.placeField();
    return true;
  }
  paint(painter: UIPainter): void {
    super.paint(painter);
    const { x, y, width, height } = this.getTextRect();
    if (width <= 0 || height <= 0) {
      return;
    }
    const layout = this.getLayout();
    painter.save().clip(x, y, width, height);
    painter.translate(x - this._scrollX, y - this._scrollY);
    if ((this._editing || this._isMirror) && this._start < this._end) {
      this.paintRange(painter, layout, this._start, this._end, (left, line, length) =>
        painter.drawBox(left, line.top, length, layout.lineHeight, { color: this.selectionColor })
      );
    }
    painter.drawParagraph(layout, 0, 0, { color: this._text ? this.textColor : this.placeholderColor });
    if (this._composition) {
      const thickness = Math.max(1, this.fontSize / 16);
      const { start, end } = this._composition;
      this.paintRange(painter, layout, start, end, (left, line, length) =>
        painter.drawBox(left, line.baseline + thickness * 2, length, thickness, { color: this.textColor })
      );
    }
    if (this.isCursorShown) {
      const place = this.getCursorRect();
      painter.drawBox(place.x, place.y, place.width, place.height, { color: this.caretColor });
    }
    painter.restore();
  }
  protected onDetached(): void {
    // Without telling anyone, for the element may be gone
    this._editing = false;
    this.closeInput();
    super.onDetached();
  }

  // Input from the browser and the keyboard on the screen

  private openField() {
    const canvas = getApp()?.options.canvas;
    if (!canvas) {
      return;
    }
    const modes: Partial<Record<UITextInputKind, string>> = {
      number: 'numeric',
      password: 'text'
    };
    this._field = new DOMTextInput(canvas, {
      multiline: this._multiline,
      password: this._kind === 'password',
      inputMode: modes[this._kind] ?? this._kind,
      maxLength: this._maxLength,
      onChange: (state) => this.enter(state),
      onKey: (ev) => this.handleFieldKey(ev),
      onLeave: () => this.endEdit()
    });
    this._field.set(this.getFieldState());
    // Phones move the page to where the field is
    this.placeField();
    this._field.focus();
  }
  private async openKeyboard(create: UIKeyboardFactory) {
    const keyboard = await create(this);
    if (!keyboard) {
      if (this._editing && !this._field) {
        this.openField();
      }
      return;
    }
    if (!this._editing || this._field || this._keyboard) {
      keyboard.close();
      return;
    }
    this._keyboard = keyboard;
    // However it was closed
    keyboard.on('close', () => {
      if (this._keyboard === keyboard) {
        this._keyboard = null;
        this.endEdit();
      }
    });
    const manager = this.document?._uiManager ?? getApp()?.engine?.ui;
    await manager?.open(keyboard);
  }
  private closeInput() {
    const field = this._field;
    const keyboard = this._keyboard;
    this._field = null;
    this._keyboard = null;
    field?.close();
    keyboard?.close();
  }
  private finish(revert: boolean) {
    if (!this._editing) {
      return;
    }
    const before = this._valueBefore;
    const changed = this._value !== before;
    this._editing = false;
    this._anchor = null;
    this._composition = null;
    if (revert) {
      this._value = before;
    }
    this._text = this._value;
    this._start = this._end = 0;
    this._scrollX = 0;
    this.closeInput();
    this.textChanged();
    this.onStateChanged();
    if (!this._keepsFocus && this.focused) {
      // The keys belong to the game again
      this.document!.focusedElement = null;
    }
    if (changed) {
      this.dispatchEvent(revert ? 'change' : 'commit');
    }
  }
  private getFieldState() {
    return { text: this._text, start: this._start, end: this._end, backward: this._backward };
  }
  /** Takes over what was typed */
  private enter(state: Pick<DOMTextState, 'text' | 'start' | 'end'> & Partial<DOMTextState>) {
    const { composition = null, backward = false } = state;
    let { text, start, end } = state;
    if (!composition) {
      const filtered = this.filter(text);
      if (filtered !== text) {
        start = this.filter(text.slice(0, start)).length;
        end = this.filter(text.slice(0, end)).length;
        text = filtered;
      }
    }
    const textChanged = text !== this._text;
    const compositionChanged =
      composition?.start !== this._composition?.start || composition?.end !== this._composition?.end;
    const valueChanged = !composition && text !== this._value;
    this._text = text;
    this._composition = composition;
    if (valueChanged) {
      this._value = text;
    }
    if (textChanged) {
      this.textChanged();
    }
    if (
      textChanged ||
      compositionChanged ||
      start !== this._start ||
      end !== this._end ||
      backward !== this._backward
    ) {
      this.moveSelection(start, end, backward);
    }
    if (!composition) {
      this._field?.set(this.getFieldState());
    }
    if (valueChanged) {
      this.dispatchEvent('change');
    }
  }
  private handleFieldKey(ev: KeyboardEvent) {
    const isCommand = ev.ctrlKey || ev.metaKey || ev.altKey;
    if ((ev.code === 'Enter' || ev.code === 'NumpadEnter') && (!this._multiline || isCommand)) {
      ev.preventDefault();
      this.submit();
    } else if (ev.code === 'Escape') {
      ev.preventDefault();
      this.cancelEdit();
    } else if (ev.code === 'Tab' && !isCommand) {
      ev.preventDefault();
      this.document?.focusNext(ev.shiftKey);
    } else if (this._multiline && !isCommand && this.moveCursor(ev.code, ev.shiftKey)) {
      ev.preventDefault();
    }
  }
  /** Moves the text cursor by the lines that are shown, which the browser does not know */
  private moveCursor(code: string, extend: boolean) {
    const layout = this.getLayout();
    const position = this._backward ? this._start : this._end;
    const line = findLine(layout, position);
    const page = Math.max(1, Math.floor(this.getTextRect().height / layout.lineHeight) - 1);
    const steps: Partial<Record<string, number>> = {
      ArrowUp: -1,
      ArrowDown: 1,
      PageUp: -page,
      PageDown: page
    };
    const step = steps[code];
    const last = layout.lines.length - 1;
    if (step !== undefined) {
      const x = this._columnX ?? getStopX(layout.lines[line], position);
      const target = Math.min(Math.max(line + step, 0), last);
      const end = step < 0 ? 0 : this._text.length;
      this.moveTo(target === line ? end : findStop(layout.lines[target], x), extend);
      this._columnX = x;
    } else if (code === 'Home' || code === 'End') {
      const stops = layout.lines[line].stops!;
      this.moveTo(stops[code === 'Home' ? 0 : stops.length - 1]?.textIndex ?? position, extend);
    } else {
      return false;
    }
    return true;
  }
  private moveTo(position: number, extend: boolean) {
    const anchor = this._backward ? this._end : this._start;
    this.select(extend ? anchor : position, position);
  }
  /** Removes what does not go into this kind of field */
  private filter(text: string) {
    if (!this._multiline) {
      text = text.replace(/[\r\n]+/g, ' ');
    }
    return this._kind === 'number'
      ? text.replace(/[^0-9-]/g, '')
      : this._kind === 'decimal'
        ? text.replace(/[^0-9.-]/g, '')
        : text;
  }

  // Selecting with a pointer

  private press(x: number, y: number) {
    const clicks = this._clicks;
    const time = performance.now() / 1000;
    const distance = Math.hypot(x - clicks.x, y - clicks.y) / (this.document?.cssPixel ?? 1);
    const isRepeated = time - clicks.time < MULTI_CLICK_TIME && distance < MULTI_CLICK_DISTANCE;
    const count = isRepeated ? (clicks.count % 3) + 1 : 1;
    this._clicks = { count, time, x, y };
    const index = this.findIndex(x, y);
    this.begin(index, index);
    if (!this._editing) {
      return;
    }
    let range = { start: index, end: index };
    if (count === 2) {
      range = this.getWord(index);
    } else if (count === 3) {
      const text = this._text;
      const next = text.indexOf('\n', index);
      range = { start: text.lastIndexOf('\n', index - 1) + 1, end: next < 0 ? text.length : next };
    }
    this._anchor = { ...range, words: count === 2 };
    this.select(range.start, range.end);
  }
  private dragSelection(x: number, y: number) {
    const anchor = this._anchor!;
    const index = this.findIndex(x, y);
    const range = anchor.words ? this.getWord(index) : { start: index, end: index };
    if (index < anchor.start) {
      this.select(anchor.end, range.start);
    } else {
      this.select(anchor.start, Math.max(anchor.end, range.end));
    }
  }
  private getWord(index: number) {
    // The words of a password are not to be known
    return this._kind === 'password' ? { start: 0, end: this._text.length } : findWord(this._text, index);
  }
  /** The place between two characters that is nearest to a position in the field */
  private findIndex(x: number, y: number) {
    const rect = this.getTextRect();
    const layout = this.getLayout();
    const { lines, lineHeight } = layout;
    const index = Math.floor((y - rect.y + this._scrollY) / lineHeight);
    const line = lines[Math.min(Math.max(index, 0), lines.length - 1)];
    // The placeholder is not text
    return this._text ? findStop(line, x - rect.x + this._scrollX) : 0;
  }
  private moveSelection(start: number, end: number, backward = false) {
    const length = this._text.length;
    this._start = Math.min(Math.max(start, 0), length);
    this._end = Math.min(Math.max(end, this._start), length);
    this._backward = backward && start !== end;
    this._columnX = null;
    this._blinkTime = 0;
    if (this._editing || this._isMirror) {
      this.revealCursor();
      this.invalidatePaint();
    }
  }

  // Layout

  /** @internal */
  override get _usesData() {
    return super._usesData || !!this._placeholderKeyed;
  }
  /** @internal */
  override _updateTexts(locale: Locale, isEdited: boolean) {
    const text = this._placeholderKeyed?.update(this, null, locale, isEdited);
    if (typeof text === 'string') {
      this.setPlaceholder(text);
    }
  }
  private setPlaceholder(text: string) {
    if (text !== this._placeholder) {
      this._placeholder = text;
      this.textChanged();
    }
  }
  private textChanged() {
    this._layout = null;
    if (this._multiline) {
      this.invalidateLayout();
    } else {
      this.invalidatePaint();
    }
  }
  private get isCursorShown() {
    // On a keyboard on the screen the player looks somewhere else, and finds it more easily
    const isBlinking = !!this._field && Math.floor(this._blinkTime / BLINK_TIME) % 2 === 1;
    return (this._editing || this._isMirror) && this._start === this._end && !isBlinking;
  }
  /** Where the text is seen. A single line is in the middle of the field. */
  private getTextRect(): UIRect {
    const { x, y, z, w } = this.textPadding;
    const width = this.actualWidth - x - z;
    const height = this.actualHeight - y - w;
    if (this._multiline) {
      return { x, y, width, height };
    }
    const lineHeight = this.getLayout().lineHeight;
    return { x, y: y + (height - lineHeight) / 2, width, height: lineHeight };
  }
  private getLayout() {
    if (!this._layout) {
      const { x, z } = this.textPadding;
      this._layout = this.layoutText(this.actualWidth - x - z);
    }
    return this._layout;
  }
  private layoutText(width: number) {
    const text =
      this._text === '' && !this._composition
        ? this._placeholder
        : this._kind === 'password'
          ? '•'.repeat(this._text.length)
          : this._text;
    const options = {
      fonts: this.getFonts(this.font, this.fontFamily, this.fontWeight),
      fontSize: this.fontSize,
      maxWidth: Math.max(width, 0),
      wrap: this._multiline,
      align: this.align,
      stops: true,
      language: this.document?.currentLocale.language
    };
    const layout = layoutParagraph(text, options);
    // Text that does not fit is scrolled, and starts at the left side
    return !this._multiline && width > 0 && layout.width > width && this.align !== 'left'
      ? layoutParagraph(text, { ...options, align: 'left' })
      : layout;
  }
  /** The text cursor, in the units of the text */
  private getCursorRect(): UIRect {
    const layout = this.getLayout();
    const position = this._backward ? this._start : this._end;
    const line = layout.lines[this._text ? findLine(layout, position) : 0];
    const x = this._text ? getStopX(line, position) : line.x;
    const width = this.caretWidth;
    // At the right side it would be cut off
    const room = this.getTextRect().width - width;
    return {
      x: this.align !== 'left' && x > room && x <= room + width ? room : x,
      y: line.top,
      width,
      height: layout.lineHeight
    };
  }
  private revealCursor() {
    const { width, height } = this.getTextRect();
    const cursor = this.getCursorRect();
    this._scrollX = Math.max(Math.min(this._scrollX, cursor.x), cursor.x + cursor.width - width);
    this._scrollY = Math.max(Math.min(this._scrollY, cursor.y), cursor.y + cursor.height - height);
    this.limitScroll();
  }
  private limitScroll() {
    const { width, height } = this.getTextRect();
    const layout = this.getLayout();
    const right = this._text
      ? layout.lines.reduce((max, { stops }) => Math.max(max, stops?.[stops.length - 1]?.x ?? 0), 0)
      : 0;
    const maxX = this._multiline ? 0 : Math.max(0, right + this.caretWidth - width);
    this._scrollX = Math.min(Math.max(this._scrollX, 0), maxX);
    this._scrollY = Math.min(
      Math.max(this._scrollY, 0),
      this._multiline ? Math.max(0, layout.height - height) : 0
    );
  }
  /** Keeps the field of the page at the text cursor */
  private placeField() {
    const document = this.document;
    if (this._field && document) {
      document.updateLayout();
      const rect = this.getTextRect();
      const cursor = this.getCursorRect();
      const { x, y, height } = this.documentTransform.getBounds(
        rect.x + cursor.x - this._scrollX,
        rect.y + cursor.y - this._scrollY,
        cursor.width,
        cursor.height
      );
      const pixel = document.cssPixel;
      const place = [x / pixel, y / pixel, height / pixel] as const;
      if (place.join() !== this._cursorPlace) {
        this._cursorPlace = place.join();
        this._field.place(...place);
      }
    }
  }
  /** Goes over the parts of a range of the text on each line */
  private paintRange(
    painter: UIPainter,
    { lines }: ParagraphLayout,
    start: number,
    end: number,
    paint: (x: number, line: ParagraphLine, width: number) => void
  ) {
    for (const line of lines) {
      const from = Math.max(start, line.textStart);
      const to = Math.min(end, line.textEnd);
      if (from < to) {
        const x = getStopX(line, from);
        const isWhole = to === line.textEnd && to < this._text.length;
        // Shows that the line feed is selected as well
        const right = isWhole
          ? Math.max(line.x + line.width, getStopX(line, to)) + this.fontSize * 0.2
          : getStopX(line, to);
        paint(x, line, right - x);
      }
    }
  }
}

/** The last line that starts at or before a position in the text */
function findLine({ lines }: ParagraphLayout, textIndex: number) {
  let index = lines.length - 1;
  while (index > 0 && lines[index].textStart > textIndex) {
    index--;
  }
  return index;
}

function getStopX(line: ParagraphLine, textIndex: number) {
  let x = line.stops?.[0]?.x ?? line.x;
  for (const stop of line.stops ?? []) {
    if (stop.textIndex <= textIndex) {
      x = stop.x;
    }
  }
  return x;
}

/** Position in the text of the stop on a line that is nearest */
function findStop(line: ParagraphLine, x: number) {
  let best = line.textStart;
  let distance = Infinity;
  for (const stop of line.stops ?? []) {
    if (Math.abs(stop.x - x) < distance) {
      distance = Math.abs(stop.x - x);
      best = stop.textIndex;
    }
  }
  return best;
}
