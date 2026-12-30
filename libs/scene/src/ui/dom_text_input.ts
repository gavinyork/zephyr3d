import type { Nullable } from '@zephyr3d/base';

/** @internal */
export type DOMTextState = {
  text: string;
  /** The selection, or the text cursor where both are the same */
  start: number;
  end: number;
  /** Whether the text cursor is at the start of the selection */
  backward: boolean;
  /** What an input method is putting together, null when it is not */
  composition: Nullable<{ start: number; end: number }>;
};

/** @internal */
export type DOMTextInputOptions = {
  multiline: boolean;
  password: boolean;
  /** Which on-screen keyboard phones show, a value of the `inputmode` attribute of HTML */
  inputMode: string;
  /** 0 for no limit */
  maxLength: number;
  /** The text or the selection changed */
  onChange: (state: DOMTextState) => void;
  /** A key was pressed that is not part of what an input method does */
  onKey: (ev: KeyboardEvent) => void;
  /** Something else in the page got the focus */
  onLeave: () => void;
};

/**
 * An invisible text field of the page that takes what the user types: it brings input methods, the
 * clipboard, shortcuts and the on-screen keyboards of phones with it. What it holds is drawn by the user
 * interface of the game.
 *
 * @internal
 */
export class DOMTextInput {
  private readonly _canvas: HTMLElement;
  private readonly _field: HTMLInputElement | HTMLTextAreaElement;
  private readonly _options: DOMTextInputOptions;
  private _composition: DOMTextState['composition'] = null;
  private _closed = false;
  constructor(canvas: HTMLElement, options: DOMTextInputOptions) {
    this._canvas = canvas;
    this._options = options;
    const field = document.createElement(options.multiline ? 'textarea' : 'input');
    this._field = field;
    if (field instanceof HTMLInputElement) {
      // As a password, browsers neither learn nor suggest it
      field.type = options.password ? 'password' : 'text';
    }
    field.inputMode = options.inputMode;
    field.autocomplete = 'off';
    field.spellcheck = false;
    field.setAttribute('autocapitalize', 'off');
    field.setAttribute('autocorrect', 'off');
    field.setAttribute('aria-hidden', 'true');
    if (options.maxLength > 0) {
      field.maxLength = options.maxLength;
    }
    Object.assign(field.style, {
      position: 'fixed',
      left: '0px',
      top: '0px',
      width: '2px',
      height: '20px',
      padding: '0',
      border: '0',
      outline: 'none',
      opacity: '0',
      pointerEvents: 'none',
      // Smaller ones make phones zoom in
      fontSize: '16px',
      whiteSpace: 'pre'
    });
    (canvas.parentElement ?? document.body).appendChild(field);
    field.addEventListener('input', this.handleInput);
    field.addEventListener('keydown', this.handleKey as EventListener);
    field.addEventListener('keyup', this.handleKey as EventListener);
    field.addEventListener('compositionstart', this.handleComposition as EventListener);
    field.addEventListener('compositionupdate', this.handleComposition as EventListener);
    field.addEventListener('compositionend', this.handleComposition as EventListener);
    field.addEventListener('blur', this.handleBlur);
    document.addEventListener('selectionchange', this.handleSelection);
    canvas.addEventListener('mousedown', this.handleMouseDown);
  }
  /** Brings the state of the field in line with what the game made of it */
  set({ text, start, end, backward }: Omit<DOMTextState, 'composition'>) {
    const field = this._field;
    if (text !== field.value) {
      field.value = text;
    }
    if (
      start !== field.selectionStart ||
      end !== field.selectionEnd ||
      (start !== end && backward !== (field.selectionDirection === 'backward'))
    ) {
      field.setSelectionRange(start, end, backward ? 'backward' : 'forward');
    }
  }
  /** Gives the field the focus of the page, for the canvas takes it when it is clicked */
  focus() {
    if (document.activeElement !== this._field) {
      this._field.focus({ preventScroll: true });
    }
  }
  /**
   * Puts the field where the text cursor is seen, for input methods open their windows there.
   * @param x - In CSS pixels from the left side of the canvas
   */
  place(x: number, y: number, height: number) {
    const { left, top } = this._canvas.getBoundingClientRect();
    this._field.style.left = `${Math.round(left + x)}px`;
    this._field.style.top = `${Math.round(top + y)}px`;
    this._field.style.height = `${Math.max(1, Math.round(height))}px`;
  }
  close() {
    if (this._closed) {
      return;
    }
    this._closed = true;
    document.removeEventListener('selectionchange', this.handleSelection);
    this._canvas.removeEventListener('mousedown', this.handleMouseDown);
    const hadFocus = document.activeElement === this._field;
    this._field.remove();
    if (hadFocus) {
      this._canvas.focus({ preventScroll: true });
    }
  }
  private report() {
    if (!this._closed) {
      const { value, selectionStart, selectionEnd, selectionDirection } = this._field;
      this._options.onChange({
        text: value,
        start: selectionStart ?? value.length,
        end: selectionEnd ?? value.length,
        backward: selectionDirection === 'backward',
        composition: this._composition
      });
    }
  }
  private readonly handleInput = () => this.report();
  private readonly handleSelection = () => {
    if (document.activeElement === this._field) {
      this.report();
    }
  };
  private readonly handleKey = (ev: KeyboardEvent) => {
    // The page may have shortcuts of its own
    ev.stopPropagation();
    if (ev.type === 'keyup') {
      // Not all browsers tell when the text cursor moved
      this.report();
    } else if (!ev.isComposing && !this._composition) {
      this._options.onKey(ev);
    }
  };
  private readonly handleComposition = (ev: CompositionEvent) => {
    ev.stopPropagation();
    if (ev.type === 'compositionstart') {
      const start = this._field.selectionStart ?? 0;
      this._composition = { start, end: start };
    } else if (ev.type === 'compositionupdate') {
      const start = this._composition?.start ?? 0;
      this._composition = { start, end: start + ev.data.length };
    } else {
      this._composition = null;
      this.report();
    }
  };
  private readonly handleBlur = () => {
    // A click on the canvas first takes the focus away, and the text field that was clicked takes it back
    setTimeout(() => {
      if (!this._closed && document.activeElement !== this._field) {
        this._options.onLeave();
      }
    }, 0);
  };
  /** The canvas takes the focus itself when it is pressed. Here the browser would do it again, later. */
  private readonly handleMouseDown = (ev: Event) => ev.preventDefault();
}
