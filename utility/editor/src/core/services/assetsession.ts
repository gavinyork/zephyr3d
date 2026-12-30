import { Observable } from '@zephyr3d/base';
import { getEngine } from '@zephyr3d/scene';
import type { CommandOrigin } from '../command';
import { formatAsset, updateAssetPaths } from './assetreferences';

/** What a session needs of the file it edits, see AssetFile */
export interface SessionFile {
  readonly path: string;
  readText(): Promise<string>;
  write(text: string): Promise<void>;
  dispose(): void;
}

export type SessionSnapshot = {
  /** What the file holds, as JSON */
  text: string;
  /** What was done to get here */
  desc: string;
  origin: CommandOrigin;
  /** Names of what was selected */
  selection: string[];
};

export type SessionHistoryEntry = { desc: string; origin: CommandOrigin; done: boolean };

export type PathUpdate = (text: string) => string;

const HISTORY_LIMIT = 200;

/** What names old paths of moved assets, with the current ones */
export const toCurrentPaths: PathUpdate = (text) => updateAssetPaths(text, getEngine().VFS.redirects);

/**
 * A file of the project being edited. Its editor window and the tools of assistants work on the same
 * session of a file, so that each sees and can undo what the other did.
 *
 * What is edited may be changed directly, while dragging something for example. {@link AssetSession.commit}
 * then makes one step of the undo history of it. Each step is all of the content as data, so there is
 * nothing an edit could forget to undo.
 */
export abstract class AssetSession extends Observable<{
  /** The history, whether there is something to save, or the path changed */
  changed: [];
  /** What is edited was replaced by something else, as after undoing */
  replaced: [];
  selection_changed: [];
  closed: [];
}> {
  readonly file: SessionFile;
  private readonly _snapshots: SessionSnapshot[];
  private _index = 0;
  /** The content as it was saved or loaded */
  private _savedText: string;
  /** The file as it was read or written last */
  private _fileText: string;
  private _conflict = false;
  private _closed = false;
  /** The moves of assets the history knows of */
  private _moves = '';
  private _task: Promise<unknown> = Promise.resolve();
  protected constructor(file: SessionFile, text: string, fileText: string) {
    super();
    this.file = file;
    this._snapshots = [{ text, desc: '', origin: 'user', selection: [] }];
    this._savedText = text;
    this._fileText = fileText;
  }
  get path() {
    return this.file.path;
  }
  get closed() {
    return this._closed;
  }
  /** Whether there is something to save */
  get dirty() {
    return this.current.text !== this._savedText;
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
  get history(): SessionHistoryEntry[] {
    return this._snapshots
      .slice(1)
      .map(({ desc, origin }, i) => ({ desc, origin, done: i + 1 <= this._index }));
  }
  /** The content as JSON, as of the last step */
  getData(): string {
    return this.current.text;
  }
  /**
   * Makes an undo step of what was changed since the last one.
   * @returns false if nothing was
   */
  commit(desc: string, origin: CommandOrigin = 'user'): Promise<boolean> {
    return this.exclusive(() => this.record(desc, origin));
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
      const selection = direction < 0 ? this.current.selection : snapshot.selection;
      await this.show(snapshot.text, selection);
      this._index += direction;
      this.dispatchEvent('changed');
      return true;
    });
  }
  /** Writes the file */
  save(): Promise<void> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      const { text } = this.current;
      const content = JSON.parse(text);
      const fileText = this.toFileText(content);
      const old = this._fileText;
      // Before it is written, so that the change of the file is known to be this one
      this._fileText = fileText;
      try {
        await this.beforeSave(content);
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
   * save: then {@link AssetSession.conflict} is set, to be resolved by saving or by
   * {@link AssetSession.reload}.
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
      this._fileText = formatAsset(this.path, JSON.parse(fileText));
    }
    return this.exclusive(async () => {
      await this.record('Edit', 'user', update);
      const { text } = this.current;
      if ((await this.getText()) !== text) {
        await this.show(text, this.getSelectedNames());
      }
    });
  }
  close() {
    if (!this._closed) {
      this._closed = true;
      this.dispatchEvent('closed');
      this.release();
      this.file.dispose();
    }
  }

  /** What is edited, as JSON */
  protected abstract getText(): Promise<string> | string;
  /** The text of the file for some content */
  protected abstract toFileText(data: object): string;
  /**
   * The content of a file as {@link AssetSession.getText} gives it
   * @throws If it is no file of this kind
   */
  protected abstract fromFileText(fileText: string): Promise<string> | string;
  /** Puts some content in place of what is edited, and selects what has these names in it */
  protected abstract show(text: string, selection: string[]): Promise<void>;
  protected abstract getSelectedNames(): string[];
  /** Writes other files that belong to it */
  protected async beforeSave(_content: object): Promise<void> {}
  /** Called when the session was closed */
  protected release() {}

  protected get current(): SessionSnapshot {
    return this._snapshots[this._index];
  }
  /** Runs one operation after another */
  protected exclusive<T>(run: () => Promise<T>): Promise<T> {
    const task = this._task.then(() => {
      if (this._closed) {
        throw new Error(`${this.path} is not being edited any more`);
      }
      return run();
    });
    this._task = task.catch(() => {});
    return task;
  }
  /** Changes something as one undo step, or nothing at all if it fails. For {@link AssetSession.exclusive}. */
  protected async change<T>(desc: string, origin: CommandOrigin, run: () => Promise<T> | T): Promise<T> {
    let result: T;
    try {
      result = await run();
      await this.record(desc, origin);
    } catch (err) {
      const { text } = this.current;
      let now = '';
      try {
        now = toCurrentPaths(await this.getText());
      } catch {
        // It is broken, and replaced
      }
      if (now !== text) {
        await this.show(text, this.getSelectedNames());
      }
      throw err;
    }
    return result;
  }
  protected async record(desc: string, origin: CommandOrigin, update = toCurrentPaths): Promise<boolean> {
    const moves = JSON.stringify(getEngine().VFS.redirects?.entries() ?? []);
    if (moves !== this._moves) {
      // That an asset was moved is no change of the content
      this._moves = moves;
      this.updateHistory(update);
    }
    const text = update(await this.getText());
    if (text === this.current.text) {
      return false;
    }
    this.push({ text, desc, origin, selection: this.getSelectedNames() });
    this.dispatchEvent('changed');
    return true;
  }
  private push(snapshot: SessionSnapshot) {
    this._snapshots.splice(this._index + 1);
    this._snapshots.push(snapshot);
    if (this._snapshots.length > HISTORY_LIMIT) {
      this._snapshots.shift();
    }
    this._index = this._snapshots.length - 1;
  }
  private updateHistory(update: PathUpdate) {
    this._snapshots.forEach((snapshot) => (snapshot.text = update(snapshot.text)));
    this._savedText = update(this._savedText);
  }
  private async takeFile(fileText: string) {
    const text = toCurrentPaths(await this.fromFileText(fileText));
    this._fileText = fileText;
    this._savedText = text;
    this._conflict = false;
    if (text !== this.current.text) {
      const selection = this.getSelectedNames();
      await this.show(text, selection);
      this.push({ text, desc: 'File changed', origin: 'user', selection });
    }
    this.dispatchEvent('changed');
  }
}
