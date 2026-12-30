import type { UIElement } from '@zephyr3d/scene';
import { UIDocument, UIPanel, UITheme, getEngine, registerScriptElements } from '@zephyr3d/scene';
import type { CommandOrigin } from '../command';
import type { SessionFile } from './assetsession';
import { AssetSession, toCurrentPaths } from './assetsession';
import { findElementByPath, getElementPath, listElements, listInstances } from './uielements';

/** How long to wait for images and glyphs before a document is shown without them */
const READY_TIMEOUT = 2000;

/** Data of a file with a user interface or a theme */
export function parseUIFile(text: string): Record<string, unknown> {
  const content = JSON.parse(text);
  if (!['UIDocument', 'UITheme'].includes(content?.type) || !content.data) {
    throw new Error('This is not a user interface');
  }
  return content.data;
}

/** @param data - A serialized document or theme */
export function formatUIFile(data: object) {
  const { ClassName: type } = data as { ClassName: string };
  return JSON.stringify({ type, data }, null, 2);
}

/**
 * Makes a document from its data, with the element classes of the project it uses
 *
 * @param path - The file it is in
 * @param designMode - Whether it is for editing, where elements are not animated
 */
export async function createDocument(
  data: Record<string, unknown>,
  path: string,
  designMode = true
): Promise<UIDocument> {
  await registerScriptElements(data, getEngine());
  const context = { designMode, path };
  const document = await getEngine().resourceManager.deserializeObject<UIDocument>(context, data);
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

/**
 * A user interface or a theme being edited. Undoing makes a new document of it: hold on to elements through
 * the selection or by path.
 */
export class UIEditSession extends AssetSession {
  private _document: UIDocument;
  private _selection: UIElement[] = [];
  private constructor(file: SessionFile, document: UIDocument, text: string, fileText: string) {
    super(file, text, fileText);
    this._document = document;
  }
  /** @throws If the file can not be read, is no user interface, or uses an element that can not be loaded */
  static async load(file: SessionFile): Promise<UIEditSession> {
    const fileText = await file.readText();
    const document = await createDocument(parseUIFile(fileText), file.path);
    document.setTargetSize(document.designWidth, document.designHeight);
    await whenDocumentReady(document);
    return new UIEditSession(file, document, toCurrentPaths(await serialize(document)), fileText);
  }
  get document() {
    return this._document;
  }
  /** Whether it is a theme, which holds samples instead of an interface */
  get isTheme() {
    return this._document instanceof UITheme;
  }
  get selection(): readonly UIElement[] {
    return this._selection;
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
   * Changes the document as one undo step. If that fails, nothing is changed.
   *
   * @param change - Gets the document, which may not be the one there was before the call
   */
  edit<T>(desc: string, origin: CommandOrigin, change: (document: UIDocument) => Promise<T> | T): Promise<T> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      // The change may load newer versions of the scripts than the elements there are made with
      await this.updateClasses();
      const result = await this.change(desc, origin, async () => {
        const result = await change(this._document);
        this._document.updateLayout();
        return result;
      });
      this.select(this._selection);
      return result;
    });
  }
  /** Puts another document in place of this one, as one undo step */
  replaceData(desc: string, origin: CommandOrigin, data: Record<string, unknown>): Promise<void> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      await this.show(JSON.stringify(data), []);
      await this.record(desc, origin);
    });
  }
  /** Makes a document like this one, which is not edited. Dispose it. */
  async copyDocument(): Promise<UIDocument> {
    const document = await createDocument(JSON.parse(await serialize(this._document)), this.path);
    document.setTargetSize(document.designWidth, document.designHeight);
    return document;
  }
  /** To call when scripts of the project were changed */
  scriptsChanged(): Promise<void> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      await this.updateClasses();
      // What is in other files is made anew by loading those again
      const manager = getEngine().resourceManager;
      for (const instance of listInstances(this._document)) {
        const isScripted = instance.children.some(function check(element: UIElement): boolean {
          const name = manager.getClassByObject(element)?.name;
          return (
            !name || name.startsWith('/') || (element instanceof UIPanel && element.children.some(check))
          );
        });
        if (isScripted) {
          this._document.reloadAsset(instance.source);
        }
      }
    });
  }

  protected override getText() {
    return serialize(this._document);
  }
  protected override toFileText(data: object) {
    return formatUIFile(data);
  }
  protected override async fromFileText(fileText: string) {
    const document = await createDocument(parseUIFile(fileText), this.path);
    try {
      return await serialize(document);
    } finally {
      document.dispose();
    }
  }
  protected override getSelectedNames() {
    return this._selection.map(getElementPath);
  }
  protected override async show(text: string, selection: string[]) {
    const document = await createDocument(JSON.parse(text), this.path);
    document.setTargetSize(document.designWidth, document.designHeight);
    // The old one stays until this one can be shown completely
    await whenDocumentReady(document);
    if (this.closed) {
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
  protected override release() {
    this._selection = [];
    this._document.dispose();
  }
  /** Puts new instances in place of elements whose script was changed */
  private async updateClasses() {
    const { text } = this.current;
    await registerScriptElements(JSON.parse(text), getEngine());
    const manager = getEngine().resourceManager;
    if (listElements(this._document).some((element) => !manager.getClassByObject(element))) {
      await this.show(text, this.getSelectedNames());
    }
  }
}

async function serialize(document: UIDocument): Promise<string> {
  return JSON.stringify(await getEngine().resourceManager.serializeObject(document));
}
