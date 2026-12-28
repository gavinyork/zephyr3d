import type { Nullable } from '@zephyr3d/base';
import { Observable } from '@zephyr3d/base';
import type { UIElement } from '@zephyr3d/scene';
import { UIDocument, getEngine, registerScriptElements } from '@zephyr3d/scene';
import type { CommandOrigin } from '../command';
import { updateAssetPaths } from './assetreferences';
import { findElementByPath, getElementPath, listElements } from './uielements';

/** What a session needs of the file it edits, see AssetFile */
export interface UISessionFile {
  readonly path: string;
  readText(): Promise<string>;
  write(text: string): Promise<void>;
  dispose(): void;
}

type Snapshot = {
  /** Data of the document */
  text: string;
  /** What was done to get here */
  desc: string;
  origin: CommandOrigin;
  /** Paths of the elements that were selected */
  selection: string[];
};

export type UIEditHistoryEntry = { desc: string; origin: CommandOrigin; done: boolean };

const HISTORY_LIMIT = 200;
/** How long to wait for images and glyphs before a document is shown without them */
const READY_TIMEOUT = 2000;

/** Data of a user interface file */
export function parseUIFile(text: string): Record<string, unknown> {
  const content = JSON.parse(text);
  if (content?.type !== 'UIDocument' || !content.data) {
    throw new Error('This is not a user interface');
  }
  return content.data;
}

export function formatUIFile(data: unknown) {
  return JSON.stringify({ type: 'UIDocument', data }, null, 2);
}

/**
 * Makes a document from its data, with the element classes of the project it uses
 *
 * @param designMode - Whether it is for editing, where elements are not animated
 */
export async function createDocument(data: Record<string, unknown>, designMode = true): Promise<UIDocument> {
  await registerScriptElements(data, getEngine());
  const document = await getEngine().resourceManager.deserializeObject<UIDocument>({ designMode }, data);
  if (!(document instanceof UIDocument)) {
    throw new Error('This is not a user interface');
  }
  return document;
}

/** Waits for what a document shows, but not for ever */
export async function whenDocumentReady(document: UIDocument, timeout = READY_TIMEOUT) {
  let timer: ReturnType<typeof setTimeout>;
  await Promise.race([
    document.whenReady(),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, timeout)))
  ]).finally(() => clearTimeout(timer));
}

type PathUpdate = (text: string) => string;

/** What names old paths of moved assets, with the current ones */
const toCurrentPaths: PathUpdate = (text) => updateAssetPaths(text, getEngine().VFS.redirects);

/**
 * A user interface file being edited. The editor window and the tools of assistants work on the same
 * session of a file, so that each sees and can undo what the other did.
 *
 * The document may be changed directly, while dragging something for example. {@link UIEditSession.commit}
 * then makes one step of the undo history of it. Each step is the whole document as data, so there is
 * nothing an edit could forget to undo. Undoing makes a new document of it: hold on to elements through
 * the selection or by path.
 */
export class UIEditSession extends Observable<{
  /** The history, whether there is something to save, or the path changed */
  changed: [];
  /** There is a new document with new elements */
  replaced: [];
  selection_changed: [];
  closed: [];
}> {
  readonly file: UISessionFile;
  private _document: UIDocument;
  private _snapshots: Snapshot[];
  private _index = 0;
  private _selection: UIElement[] = [];
  /** The document as it was saved or loaded */
  private _savedText: string;
  /** The file as it was read or written last */
  private _fileText: string;
  private _conflict = false;
  private _closed = false;
  /** The moves of assets the history knows of */
  private _moves = '';
  private _task: Promise<unknown> = Promise.resolve();
  private constructor(file: UISessionFile, document: UIDocument, text: string, fileText: string) {
    super();
    this.file = file;
    this._document = document;
    this._snapshots = [{ text, desc: '', origin: 'user', selection: [] }];
    this._savedText = text;
    this._fileText = fileText;
  }
  /** @throws If the file can not be read, is no user interface, or uses an element that can not be loaded */
  static async load(file: UISessionFile): Promise<UIEditSession> {
    const fileText = await file.readText();
    const document = await createDocument(parseUIFile(fileText));
    document.setTargetSize(document.designWidth, document.designHeight);
    await whenDocumentReady(document);
    return new UIEditSession(file, document, toCurrentPaths(await serialize(document)), fileText);
  }
  get document() {
    return this._document;
  }
  get path() {
    return this.file.path;
  }
  get closed() {
    return this._closed;
  }
  /** Whether there is something to save */
  get dirty() {
    return this._snapshots[this._index].text !== this._savedText;
  }
  /** Whether the file was changed by something else while there was something to save */
  get conflict() {
    return this._conflict;
  }
  /** Whether everything there is to save was done by an assistant */
  get dirtyByAgentOnly() {
    for (let i = this._index; i >= 0; i--) {
      if (this._snapshots[i].text === this._savedText) {
        return true;
      }
      if (this._snapshots[i].origin !== 'agent') {
        return false;
      }
    }
    return false;
  }
  get canUndo() {
    return this._index > 0;
  }
  get canRedo() {
    return this._index < this._snapshots.length - 1;
  }
  /** The steps done so far and those that can be redone, the oldest first */
  get history(): UIEditHistoryEntry[] {
    return this._snapshots
      .slice(1)
      .map(({ desc, origin }, i) => ({ desc, origin, done: i + 1 <= this._index }));
  }
  get selection(): readonly UIElement[] {
    return this._selection;
  }
  /** The document as data, as of the last step */
  getData(): string {
    return this._snapshots[this._index].text;
  }
  select(elements: readonly UIElement[]) {
    const next = [...new Set(elements)].filter((element) => element.document === this._document);
    if (next.length !== this._selection.length || next.some((element, i) => element !== this._selection[i])) {
      this._selection = next;
      if (next.length > 0) {
        this.reveal(next[next.length - 1]);
      }
      this.dispatchEvent('selection_changed');
    }
  }
  /** Moves the content of scroll views so that an element is seen */
  private reveal(element: UIElement) {
    this._document.updateLayout();
    for (let panel = element.parent; panel; panel = panel.parent) {
      if (panel.scrollable) {
        panel.reveal(element);
        this._document.updateLayout();
      }
    }
  }
  /**
   * Makes an undo step of what was changed in the document since the last one.
   * @returns false if nothing was
   */
  commit(desc: string, origin: CommandOrigin = 'user'): Promise<boolean> {
    return this.exclusive(() => this.record(desc, origin));
  }
  /**
   * Changes the document as one undo step. If that fails, nothing is changed.
   *
   * @param change - Gets the document, which may not be the one there was before the call
   */
  edit<T>(desc: string, origin: CommandOrigin, change: (document: UIDocument) => Promise<T> | T): Promise<T> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      // The change may load newer versions of the scripts than the elements there are made with
      await this.updateClasses();
      let result: T;
      try {
        result = await change(this._document);
        this._document.updateLayout();
        await this.record(desc, origin);
      } catch (err) {
        const current = this._snapshots[this._index];
        const text = await serialize(this._document).then(toCurrentPaths, () => '');
        if (text !== current.text) {
          await this.replace(current, this._selection.map(getElementPath));
        }
        throw err;
      }
      this.select(this._selection);
      return result;
    });
  }
  /** Puts another document in place of this one, as one undo step */
  replaceData(desc: string, origin: CommandOrigin, data: Record<string, unknown>): Promise<void> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      await this.replace({ text: JSON.stringify(data), desc, origin, selection: [] });
      await this.record(desc, origin);
    });
  }
  undo(): Promise<boolean> {
    return this.step(-1);
  }
  redo(): Promise<boolean> {
    return this.step(1);
  }
  private step(direction: 1 | -1) {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      const snapshot = this._snapshots[this._index + direction];
      if (!snapshot) {
        return false;
      }
      // What was selected when the step was made shows best what is undone
      const selection = direction < 0 ? this._snapshots[this._index].selection : snapshot.selection;
      await this.replace(snapshot, selection);
      this._index += direction;
      this.dispatchEvent('changed');
      return true;
    });
  }
  /** Writes the file */
  save(): Promise<void> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      const { text } = this._snapshots[this._index];
      const fileText = formatUIFile(JSON.parse(text));
      const old = this._fileText;
      // Before it is written, so that the change of the file is known to be this one
      this._fileText = fileText;
      try {
        await this.file.write(fileText);
      } catch (err) {
        this._fileText = old;
        throw err;
      }
      this._savedText = text;
      this._conflict = false;
      this.dispatchEvent('changed');
    });
  }
  /**
   * To call when the file may have been changed. The change is taken over, unless there is something to
   * save: then {@link UIEditSession.conflict} is set, to be resolved by saving or by
   * {@link UIEditSession.reload}.
   */
  fileChanged(): Promise<void> {
    return this.exclusive(async () => {
      const text = await this.file.readText();
      if (text === this._fileText) {
        return;
      }
      await this.record('Edit', 'user');
      if (this.dirty) {
        this._conflict = true;
        this.dispatchEvent('changed');
      } else {
        await this.takeFile(text);
      }
    });
  }
  /** Reads the file again. What was not saved can be got back by undoing it. */
  reload(): Promise<void> {
    return this.exclusive(async () => this.takeFile(await this.file.readText()));
  }
  /**
   * To call when the current paths of moved assets are about to be written into the file, after which
   * the old ones lead nowhere
   *
   * @param update - Does it for the text of a file
   */
  updatePaths(update: PathUpdate): Promise<void> {
    // At once, what is done meanwhile may need a step of the history
    this.updateHistory(update);
    const fileText = update(this._fileText);
    if (fileText !== this._fileText) {
      this._fileText = JSON.stringify(JSON.parse(fileText), null, 2);
    }
    return this.exclusive(async () => {
      await this.record('Edit', 'user', update);
      const current = this._snapshots[this._index];
      if ((await serialize(this._document)) !== current.text) {
        await this.replace(current, this._selection.map(getElementPath));
      }
    });
  }
  /** To call when scripts of the project were changed */
  scriptsChanged(): Promise<void> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      await this.updateClasses();
    });
  }
  close() {
    if (!this._closed) {
      this._closed = true;
      this._selection = [];
      this.dispatchEvent('closed');
      this._document.dispose();
      this.file.dispose();
    }
  }

  /** Runs one operation after another */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const task = this._task.then(() => {
      if (this._closed) {
        throw new Error(`${this.path} is not being edited any more`);
      }
      return run();
    });
    this._task = task.catch(() => {});
    return task;
  }
  private updateHistory(update: PathUpdate) {
    this._snapshots.forEach((snapshot) => (snapshot.text = update(snapshot.text)));
    this._savedText = update(this._savedText);
  }
  private async record(desc: string, origin: CommandOrigin, update = toCurrentPaths): Promise<boolean> {
    const moves = JSON.stringify(getEngine().VFS.redirects?.entries() ?? []);
    if (moves !== this._moves) {
      // That an asset was moved is no change of the document
      this._moves = moves;
      this.updateHistory(update);
    }
    const text = update(await serialize(this._document));
    if (text === this._snapshots[this._index].text) {
      return false;
    }
    this._snapshots.splice(this._index + 1);
    this._snapshots.push({ text, desc, origin, selection: this._selection.map(getElementPath) });
    if (this._snapshots.length > HISTORY_LIMIT) {
      this._snapshots.shift();
    }
    this._index = this._snapshots.length - 1;
    this.dispatchEvent('changed');
    return true;
  }
  private async takeFile(text: string) {
    const data = parseUIFile(text);
    const document = await createDocument(data);
    const snapshotText = toCurrentPaths(await serialize(document));
    document.dispose();
    this._fileText = text;
    this._savedText = snapshotText;
    this._conflict = false;
    if (snapshotText !== this._snapshots[this._index].text) {
      const selection = this._selection.map(getElementPath);
      const snapshot: Snapshot = {
        text: snapshotText,
        desc: 'File changed',
        origin: 'user',
        selection
      };
      await this.replace(snapshot, selection);
      this._snapshots.splice(this._index + 1);
      this._snapshots.push(snapshot);
      this._index++;
    }
    this.dispatchEvent('changed');
  }
  /** Puts new instances in place of elements whose script was changed */
  private async updateClasses() {
    const snapshot = this._snapshots[this._index];
    await registerScriptElements(JSON.parse(snapshot.text), getEngine());
    const manager = getEngine().resourceManager;
    if (listElements(this._document).some((element) => !manager.getClassByObject(element))) {
      await this.replace(snapshot, this._selection.map(getElementPath));
    }
  }
  private async replace(snapshot: Snapshot, selection = snapshot.selection) {
    const document = await createDocument(JSON.parse(snapshot.text));
    document.setTargetSize(document.designWidth, document.designHeight);
    // The old one stays until this one can be shown completely
    await whenDocumentReady(document);
    if (this._closed) {
      document.dispose();
      return;
    }
    const old = this._document;
    this._document = document;
    this._selection = selection
      .map((path) => findElementByPath(document, path))
      .filter((element): element is UIElement => !!element);
    this.dispatchEvent('replaced');
    this.dispatchEvent('selection_changed');
    old.dispose();
  }
}

async function serialize(document: UIDocument): Promise<string> {
  const data: Nullable<object> = await getEngine().resourceManager.serializeObject(document);
  return JSON.stringify(data);
}
