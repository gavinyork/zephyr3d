/**
 * The ui_* tools of the editor MCP bridge: in-game user interfaces kept in .zui files and their themes in
 * .ztheme files. They work on the same edit sessions as the editor window, so that the user sees what an
 * assistant does and can undo it.
 */
import type { Texture2D } from '@zephyr3d/device';
import type { UIElement, UIPanel } from '@zephyr3d/scene';
import {
  UIDocument,
  UITheme,
  UI_THEME_EXTENSION,
  getEngine,
  isImageAtlasPath,
  isUIThemePath
} from '@zephyr3d/scene';
import { ProjectService } from '../core/services/project';
import { LanguageSessions } from '../core/services/languagesessions';
import type { UICheckLanguages, UIIssue } from '../core/services/uicheck';
import { checkUIDocument } from '../core/services/uicheck';
import { giveSize } from '../core/services/uieditactions';
import type { UIEditSession } from '../core/services/uieditsession';
import { whenDocumentReady } from '../core/services/uieditsession';
import type { UIBindingSpec, UIElementSpec, UIScreenInsets } from '../core/services/uielements';
import {
  NO_INSETS,
  UI_ANCHORS,
  UI_CLASS_NAMES,
  addElement,
  createElement,
  describeDocument,
  describeElementClass,
  describeTheme,
  findScriptElements,
  getChildElements,
  getDocumentValues,
  getElementClass,
  getElementPath,
  getOwnSpec,
  getSlotValues,
  isContainer,
  listElements,
  requireElement,
  setDocumentProperties,
  setElementBindings,
  setElementProperties,
  setSlotProperties,
  showOnScreen
} from '../core/services/uielements';
import { moveToContainer } from '../core/services/uicanvas';
import { renderUIDocument } from '../core/services/uirender';
import { UISessions } from '../core/services/uisessions';
import { createStarterTheme, getThemePath } from '../core/services/uithemes';
import { ATLAS_TOOLS, openAtlas } from './mcpatlas';
import { pixelsToCanvas } from './mcpcapture';
import { LANGUAGE_TOOLS, isLanguagesPath } from './mcplanguage';
import {
  checkNewPath,
  getDescription,
  maySave,
  message,
  requireAssetPath,
  saveIfAllowed,
  undoSteps
} from './mcpsessions';

const MAX_EDITS = 200;
const MAX_ISSUES = 40;
const MAX_IMAGE_SIZE = 2560;
const DEFAULT_IMAGE_SIZE = 1280;

const CLASS_DESCRIPTIONS: Record<string, string> = {
  UICanvas: 'Container: each child is attached to a point or the sides of it, with an offset. For HUDs.',
  UISafeArea:
    'A Canvas that keeps clear of the notch and the rounded corners of phones. It has to cover the screen (anchor fill); put what is at the edges into it, but not backgrounds.',
  UINodeLayer:
    'Container: puts each child where a node of the scene is on the screen, for health bars, names and markers: slot { node: name of the node, offset: [0, 2, 0] in the world }. Scripts add a child for each enemy. It has to cover the screen (anchor fill). Here, without the game, its children stand side by side.',
  UIOverlay: 'Container: puts children on top of one another, aligned in it. To center something.',
  UIHBox: 'Container: puts children in a row.',
  UIVBox: 'Container: puts children in a column.',
  UIGrid:
    'Container: puts children in the cells of a table, row by row. For inventories and forms. Give columns; columnFill [1] makes them equally wide.',
  UIScrollView:
    'Container: a column, or a row when horizontal, that is scrolled when it is longer than the view. For lists. Its slot needs a size.',
  UIBox: 'Container that draws a rectangle behind its children: color, image, border, rounded corners.',
  UIButton: 'A box that can be clicked and chosen with keys or a gamepad. Its label is a Text in it.',
  UIToggle:
    'On or off: kind checkbox, radio (with group, for one choice of several), switch or button (for tabs). Its label is a Text in it, placed beside the mark.',
  UISlider: 'A bar with a thumb to choose a value from min to max, in steps if step is set.',
  UITextInput:
    'A field to type text into, with kind password, number and others, or multiline. With a gamepad it opens a keyboard on the screen.',
  UIText:
    'Text of one or more lines: text, or textKey for one that is in the languages of the project, see language_edit.',
  UIImage: 'An image, also nine-slice, tiled or uncovered in part.',
  UIProgressBar: 'A bar that is filled as far as its value, for health and loading.',
  UITouchControls:
    'A SafeArea for the sticks and buttons of a game that is played by touch. The game shows it only to who touches the screen, see touch_controls of project_set_settings. It has to cover the screen (anchor fill).',
  UIVirtualStick:
    'A thumbstick for the touch screen. It moves stick LS or RS of the gamepad, so input actions with { pad: "LS" } work with it. The element is the area where the thumb can be put, usually the lower left part of the screen, with restPosition [0, 1]. Buttons beside it are UIButton with padButton, such as "A".',
  UIInstance:
    'Shows another .zui file, its source, as a part of this one: for what is used many times. For the entries of a list bind items of a container instead, which makes one of these for each. As large as the design screen of that file, or as its content with fitContent.'
};

type Edit = {
  op?: string;
  element?: unknown;
  parent?: unknown;
  index?: unknown;
  spec?: UIElementSpec;
  name?: string;
  properties?: Record<string, unknown>;
  bindings?: Record<string, UIBindingSpec | null>;
  slot?: Record<string, unknown>;
};

const requirePath = (params: any, isNew = false) =>
  requireAssetPath(params, ['.zui', UI_THEME_EXTENSION], '/assets/ui/hud.zui', isNew);

async function openSession(params: any) {
  const path = requirePath(params);
  await UISessions.settle();
  if (!(await ProjectService.VFS.exists(path))) {
    throw new Error(`${path} does not exist; make it with ui_create`);
  }
  return UISessions.open(path);
}

/** An element as ui_create takes it, with where it is on the design screen */
function describe(element: UIElement, depth: number): Record<string, unknown> {
  const { x, y, width, height } = element.documentBounds;
  const children = getChildElements(element);
  return {
    path: getElementPath(element),
    ...getOwnSpec(element),
    rect: [x, y, width, height].map((value) => Math.round(value * 10) / 10),
    ...(children.length === 0
      ? {}
      : depth > 0
        ? { children: children.map((child) => describe(child, depth - 1)) }
        : { child_count: children.length })
  };
}

function toDesignSize({ document }: UIEditSession) {
  showOnScreen(document);
}

function limitIssues(issues: readonly UIIssue[]) {
  return {
    issues: issues.slice(0, MAX_ISSUES).map(({ sizes, languages, ...issue }) => ({
      ...issue,
      ...(sizes.length > 0 ? { sizes } : {}),
      ...(languages.length > 0 ? { languages } : {})
    })),
    ...(issues.length > MAX_ISSUES ? { issues_total: issues.length } : {})
  };
}

async function checkDesignSize(session: UIEditSession) {
  const { document } = session;
  await whenDocumentReady(document);
  const { designWidth, designHeight } = document;
  return limitIssues(await checkUIDocument(document, [[designWidth, designHeight]], ProjectService.VFS));
}

async function makeDocument({ root: spec, children }: any, isTheme: boolean): Promise<UIDocument> {
  if (isTheme && !spec && !children) {
    return createStarterTheme();
  }
  // Samples follow one another, so that nobody has to place them
  const container: UIElementSpec = isTheme
    ? { class: 'UIVBox', properties: { spacing: 24 } }
    : { class: 'UICanvas' };
  const root = await createElement(spec ?? { ...container, children: children ?? [] });
  if (!isContainer(root)) {
    root.dispose();
    throw new Error('The root must be a container, such as a Canvas');
  }
  return isTheme ? new UITheme(root) : new UIDocument(root, true);
}

async function create(params: any) {
  const path = requirePath(params, true);
  const existed = await checkNewPath(path, params.overwrite === true, 'ui_edit');
  if (params.root !== undefined && params.children !== undefined) {
    throw new Error('Give either root, or children for a Canvas as the root');
  }
  const document = await makeDocument(params, isUIThemePath(path));
  try {
    if (params.document !== undefined) {
      setDocumentProperties(document, params.document);
    }
  } catch (err) {
    document.dispose();
    throw err;
  }
  if (existed) {
    // Replacing it can be undone like any other edit
    const data = (await getEngine().resourceManager.serializeObject(document)) as Record<string, unknown>;
    document.dispose();
    const session = await UISessions.open(path);
    await session.replaceData('Replace', 'agent', data);
    await session.save();
  } else {
    await UISessions.create(path, document);
  }
  const session = await UISessions.open(path);
  toDesignSize(session);
  return {
    path,
    replaced: existed,
    element_count: listElements(session.document).length,
    ...(await checkDesignSize(session)),
    ...(session.document instanceof UITheme ? { styles: getStyles(session.document) } : {}),
    next: session.isTheme
      ? `Look at it with ui_screenshot. It is used by documents with { theme: '${path}' }, and by all others when it is the ui_theme of the project (project_set_settings).`
      : `Look at it with ui_screenshot. It is shown when a script opens it, getEngine().ui.open('${path}'), or with a scene that lists it: scene_set_properties UIFiles.`
  };
}

/** What a theme has a look for: the names of the styles by class, '' for all elements of the class */
function getStyles(theme: UITheme) {
  const styles = new Map<string, Set<string>>();
  for (const sample of theme.samples) {
    const { name } = getElementClass(sample);
    styles.set(name, (styles.get(name) ?? new Set()).add(sample.styleName));
  }
  return [...styles].map(([name, names]) => ({ class: name, names: [...names] }));
}

async function getTree(params: any) {
  const session = await openSession(params);
  await session.commit('Edit');
  toDesignSize(session);
  const { document } = session;
  const element =
    params.element === undefined || params.element === null
      ? document.root
      : requireElement(document, params.element);
  const depth = Number.isInteger(params.depth) && params.depth >= 0 ? params.depth : 32;
  const theme = getThemePath(document);
  return {
    path: session.path,
    document: getDocumentValues(document),
    ...(theme ? { theme } : {}),
    ...(document instanceof UITheme ? { styles: getStyles(document) } : {}),
    root: describe(element, depth),
    unsaved_changes: session.dirty,
    selected: session.selection.map(getElementPath)
  };
}

/** Applies one edit. Returns the element it is about. */
async function applyEdit(document: UIDocument, edit: Edit): Promise<UIElement | null> {
  const requireContainer = (ref: unknown): UIPanel => {
    const container = ref === undefined ? document.root : requireElement(document, ref);
    if (!isContainer(container)) {
      throw new Error(
        `${String(ref)} is no container; put it into a Canvas, an Overlay, an HBox or the like`
      );
    }
    return container;
  };
  const index = edit.index === undefined ? undefined : Number(edit.index);
  if (index !== undefined && (!Number.isInteger(index) || index < 0)) {
    throw new Error('index must be a whole number from 0');
  }
  switch (edit.op) {
    case 'add': {
      if (!edit.spec) {
        throw new Error('add takes spec: { class, name, properties, bindings, slot, children }');
      }
      return addElement(requireContainer(edit.parent), edit.spec, index);
    }
    case 'set': {
      const element = requireElement(document, edit.element);
      if (edit.name === undefined && !edit.properties && !edit.bindings && !edit.slot) {
        throw new Error('set takes name, properties, bindings or slot');
      }
      if (edit.properties) {
        setElementProperties(element, edit.properties);
      }
      if (edit.bindings) {
        setElementBindings(element, edit.bindings);
      }
      if (edit.slot) {
        if (!element.parent) {
          throw new Error('The root element has no slot, it covers the screen');
        }
        setSlotProperties(element.slot, edit.slot);
      }
      if (edit.name !== undefined) {
        element.name = String(edit.name);
      }
      return element;
    }
    case 'remove': {
      const element = requireElement(document, edit.element);
      if (!element.parent) {
        throw new Error('The root element can not be removed; remove what is in it');
      }
      element.dispose();
      return null;
    }
    case 'move': {
      const element = requireElement(document, edit.element);
      if (!element.parent) {
        throw new Error('The root element can not be moved');
      }
      const container = edit.parent === undefined ? element.parent : requireContainer(edit.parent);
      document.updateLayout();
      if (container === element.parent) {
        const others = container.children.filter((child) => child !== element);
        const before = others[index ?? others.length];
        container.insertChild(
          element,
          before ? container.children.indexOf(before) : container.children.length
        );
      } else {
        const { actualWidth, actualHeight } = element;
        moveToContainer(element, container, index ?? container.children.length);
        giveSize(element, actualWidth, actualHeight);
      }
      if (edit.slot) {
        setSlotProperties(element.slot, edit.slot);
      }
      return element;
    }
    case 'replace': {
      const element = requireElement(document, edit.element);
      if (!edit.spec) {
        throw new Error('replace takes spec: { class, name, properties, bindings, slot, children }');
      }
      const { parent } = element;
      if (!parent) {
        const root = await createElement(edit.spec);
        if (!isContainer(root)) {
          throw new Error('The root must be a container, such as a Canvas');
        }
        document.root = root;
        return root;
      }
      const at = parent.children.indexOf(element);
      const slot = getSlotValues(element.slot);
      const created = await addElement(parent, { ...edit.spec, slot: { ...slot, ...edit.spec.slot } }, at);
      element.dispose();
      return created;
    }
    case 'document':
      setDocumentProperties(document, edit.properties ?? {});
      return null;
    default:
      throw new Error(`Unknown op '${edit.op}'; use add, set, move, remove, replace or document`);
  }
}

async function edit(params: any) {
  const edits: Edit[] = Array.isArray(params.edits) ? params.edits : [];
  if (edits.length === 0 || edits.length > MAX_EDITS) {
    throw new Error(`\`edits\` takes 1 to ${MAX_EDITS} edits`);
  }
  const session = await openSession(params);
  const allowed = await maySave(session);
  const touched = await session.edit(getDescription(params, edits.length), 'agent', async (document) => {
    const elements: UIElement[] = [];
    for (const [i, item] of edits.entries()) {
      try {
        const element = await applyEdit(document, item ?? {});
        if (element && !elements.includes(element)) {
          elements.push(element);
        }
      } catch (err) {
        throw new Error(`edits[${i}] (${item?.op}): ${message(err)}. Nothing was changed.`);
      }
    }
    return elements;
  });
  const saved = await saveIfAllowed(session, allowed);
  const issues = await checkDesignSize(session);
  toDesignSize(session);
  return {
    path: session.path,
    applied: edits.length,
    elements: touched
      .filter((element) => element.document === session.document)
      .slice(0, 50)
      .map((element) => ({ name: element.name, ...pick(describe(element, 0), ['path', 'class', 'rect']) })),
    ...saved,
    ...issues
  };
}

function pick(value: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

async function undo(params: any) {
  if (typeof params?.path === 'string' && isImageAtlasPath(params.path.trim())) {
    return undoSteps(await openAtlas(params), params);
  }
  if (isLanguagesPath(params?.path)) {
    await LanguageSessions.settle();
    return undoSteps(await LanguageSessions.open(), params);
  }
  return undoSteps(await openSession(params), params);
}

async function getClasses(params: any) {
  const names: unknown[] = Array.isArray(params?.classes) ? params.classes : [];
  if (names.length === 0) {
    const scripts = await findScriptElements();
    return {
      classes: UI_CLASS_NAMES.map((name) => ({ name, description: CLASS_DESCRIPTIONS[name] })),
      project_classes: scripts.map(({ path, err }) => ({ name: path, ...(err ? { err } : {}) })),
      anchors: Object.keys(UI_ANCHORS)
    };
  }
  const classes: unknown[] = [];
  for (const name of names.slice(0, 20)) {
    const wanted = String(name).toLowerCase().replace(/^ui/, '');
    if (wanted === 'document') {
      classes.push({ name: 'UIDocument', properties: describeDocument() });
    } else if (wanted === 'theme') {
      classes.push({ name: 'UITheme', properties: describeTheme() });
    } else {
      classes.push(await describeElementClass(name as string));
    }
  }
  return { classes };
}

function getSize(params: any, document: UIDocument): [number, number] {
  const size = (value: unknown, initial: number, name: string) => {
    const number = value === undefined || value === null ? initial : Number(value);
    if (!Number.isInteger(number) || number < 16 || number > 8192) {
      throw new Error(`\`${name}\` must be a whole number from 16 to 8192`);
    }
    return number;
  };
  return [
    size(params.width, document.designWidth, 'width'),
    size(params.height, document.designHeight, 'height')
  ];
}

function getInsets(params: any): UIScreenInsets | undefined {
  const { safe_insets: insets } = params;
  if (insets === undefined || insets === null) {
    return undefined;
  }
  if (
    !Array.isArray(insets) ||
    insets.length !== 4 ||
    !insets.every((inset) => typeof inset === 'number' && inset >= 0 && isFinite(inset))
  ) {
    throw new Error('`safe_insets` takes [left, top, right, bottom] in pixels');
  }
  const [left, top, right, bottom] = insets;
  return { left, top, right, bottom };
}

/** @throws If the project does not have the language */
function requireLanguage(language: unknown) {
  const { locale } = getEngine();
  const names = locale.languages.map(({ language }) => language);
  if (typeof language !== 'string' || !names.includes(language)) {
    const known =
      names.length > 0 ? `it has ${names.join(', ')}` : 'it has none, add them with language_edit';
    throw new Error(`The project does not have the language '${language}'; ${known}`);
  }
  return locale.load(language);
}

/**
 * Shows a document to a function, with the data a tool gave for its bindings if any. Then it is a copy, so that
 * these do not get into the file.
 */
async function withData<T>(
  session: UIEditSession,
  { data, language }: { data?: unknown; language?: unknown },
  show: (document: UIDocument) => Promise<T>
): Promise<T> {
  await session.commit('Edit');
  if (data !== undefined && data !== null && (typeof data !== 'object' || Array.isArray(data))) {
    throw new Error('`data` takes an object with what the bindings name, such as { gold: 120, items: [] }');
  }
  await LanguageSessions.settle();
  const locale = language === undefined || language === null ? null : await requireLanguage(language);
  const document = data || locale ? await session.copyDocument() : session.document;
  try {
    if (data) {
      document.data = data;
    }
    document.locale = locale;
    await whenDocumentReady(document);
    return await show(document);
  } finally {
    if (document !== session.document) {
      document.dispose();
    } else {
      toDesignSize(session);
    }
  }
}

async function screenshot(params: any) {
  const session = await openSession(params);
  return withData(session, params, async (document) => ({
    path: session.path,
    ...(await takePicture(document, params))
  }));
}

async function takePicture(document: UIDocument, params: any) {
  const [width, height] = getSize(params, document);
  const limit = Math.min(Math.max(Number(params.max_size) || DEFAULT_IMAGE_SIZE, 64), MAX_IMAGE_SIZE);
  const ratio = Math.min(1, limit / Math.max(width, height));
  const imageWidth = Math.max(1, Math.round(width * ratio));
  const imageHeight = Math.max(1, Math.round(height * ratio));
  const { left, top, right, bottom } = getInsets(params) ?? NO_INSETS;
  document.setSafeInsets({
    left: left * ratio,
    top: top * ratio,
    right: right * ratio,
    bottom: bottom * ratio
  });
  const texture: Texture2D = renderUIDocument(document, imageWidth, imageHeight, ratio);
  const { scale } = document;
  const outlines =
    params.outlines === true
      ? listElements(document)
          .filter((element) => element.parent && element.visible)
          .map((element) => ({
            bounds: element.documentBounds,
            label: element.name || getElementPath(element),
            isContainer: isContainer(element)
          }))
      : [];
  const pixels = new Uint8Array(imageWidth * imageHeight * 4);
  try {
    await texture.readPixels(0, 0, imageWidth, imageHeight, 0, 0, pixels);
  } finally {
    texture.dispose();
  }
  const canvas = pixelsToCanvas(pixels, imageWidth, imageHeight);
  const context = canvas.getContext('2d')!;
  context.font = '11px sans-serif';
  context.textBaseline = 'top';
  if (left + top + right + bottom > 0) {
    context.strokeStyle = '#ff6050';
    context.setLineDash([6, 4]);
    context.strokeRect(
      left * ratio + 0.5,
      top * ratio + 0.5,
      (width - left - right) * ratio - 1,
      (height - top - bottom) * ratio - 1
    );
    context.setLineDash([]);
  }
  for (const { bounds, label, isContainer } of outlines) {
    const [x, y, w, h] = [bounds.x, bounds.y, bounds.width, bounds.height].map((value) => value * scale);
    context.strokeStyle = context.fillStyle = isContainer ? '#ffb020' : '#40c0ff';
    context.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    context.fillText(label, x + 2, isContainer ? y + 2 : y + h - 12);
  }
  return {
    screen: [width, height],
    width: imageWidth,
    height: imageHeight,
    data_url: canvas.toDataURL('image/png')
  };
}

async function check(params: any) {
  const session = await openSession(params);
  const { languages } = params;
  if (languages !== undefined && languages !== null && !Array.isArray(languages)) {
    throw new Error('`languages` takes a list such as ["en", "de"]');
  }
  return withData(session, { data: params.data }, async (document) => ({
    path: session.path,
    ...(await checkDocument(document, params))
  }));
}

/** Those a tool names, or else all of the project */
async function getCheckedLanguages({ languages }: any): Promise<UICheckLanguages | undefined> {
  const names = languages ?? getEngine().locale.languages.map(({ language }) => language);
  if (names.length === 0) {
    return undefined;
  }
  const { table } = await LanguageSessions.open();
  return { locales: await Promise.all(names.map(requireLanguage)), table };
}

async function checkDocument(document: UIDocument, params: any) {
  let sizes: [number, number][] = [
    [document.designWidth, document.designHeight],
    [1280, 720],
    [2560, 1080],
    [1024, 768]
  ];
  if (params.sizes !== undefined) {
    if (!Array.isArray(params.sizes) || params.sizes.length === 0 || params.sizes.length > 20) {
      throw new Error('`sizes` takes 1 to 20 screens as [width, height]');
    }
    sizes = params.sizes.map((size: unknown) => {
      const [width, height] = Array.isArray(size) ? size : [];
      return getSize({ width: width ?? NaN, height: height ?? NaN }, document);
    });
  }
  const languages = await getCheckedLanguages(params);
  const issues = await checkUIDocument(document, sizes, ProjectService.VFS, getInsets(params), languages);
  return {
    sizes,
    ...(languages ? { languages: languages.locales.map(({ language }) => language) } : {}),
    ok: issues.length === 0,
    ...limitIssues(issues)
  };
}

const TOOLS: Record<string, (params: any) => Promise<Record<string, unknown>>> = {
  ui_create: create,
  ui_get_tree: getTree,
  ui_edit: edit,
  ui_undo: undo,
  ui_get_classes: getClasses,
  ui_screenshot: screenshot,
  ui_check: check,
  ...ATLAS_TOOLS,
  ...LANGUAGE_TOOLS
};

export async function callUITool(method: string, params: any): Promise<Record<string, unknown>> {
  if (!(await ProjectService.getCurrentProjectInfo())) {
    return { err: 'No project is currently opened; create or open a project first' };
  }
  try {
    return { ...(await TOOLS[method](params ?? {})), err: null };
  } catch (err) {
    return { err: message(err) };
  }
}

/** What asset_info tells about a user interface file */
export async function getUIInfo(path: string) {
  await UISessions.settle();
  const { document } = await UISessions.open(path);
  const classes: Record<string, number> = {};
  for (const element of listElements(document)) {
    const { name } = getElementClass(element);
    classes[name] = (classes[name] ?? 0) + 1;
  }
  if (document instanceof UITheme) {
    return {
      styles: getStyles(document),
      note: 'styles are the style names it has for each class, an empty one for all elements of the class. Look at it with ui_screenshot, change it with ui_edit'
    };
  }
  return {
    design_size: [document.designWidth, document.designHeight],
    element_classes: classes,
    element_names: listElements(document)
      .map(({ name }) => name)
      .filter((name) => !!name)
      .slice(0, 100),
    note: 'Look at it with ui_screenshot, change it with ui_edit'
  };
}
