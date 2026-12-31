import type { VFS } from '@zephyr3d/base';
import type { Locale, PropertyValue, UIDocument, UIElement } from '@zephyr3d/scene';
import {
  UIButton,
  UIGrid,
  UIInstance,
  UIOverlay,
  UIOverlaySlot,
  UIPanel,
  UIScrollView,
  UIStack,
  UIText,
  UITheme,
  UIVirtualStick,
  findSimilarLanguages,
  getEngine,
  isImageAtlasPath,
  isSoundBankPath
} from '@zephyr3d/scene';
import type { LanguageTable } from './languagesession';
import { findLanguageIssues } from './languagesession';
import { getTextKey } from './languagetexts';
import { readSoundBank } from './soundbanksession';
import { whenDocumentReady } from './uieditsession';
import type { UIScreenInsets } from './uielements';
import {
  NO_INSETS,
  canPlayerChange,
  getElementClass,
  getElementClassLabel,
  getElementPath,
  isListEntry,
  listElements,
  listInstances,
  showOnScreen
} from './uielements';

export type UIIssueKind =
  /** Sticks out of the screen */
  | 'outside'
  /** Text is cut off */
  | 'truncated'
  /** Text sticks out of its element, or elements out of the container they are in */
  | 'overflow'
  /** Text, or something to click, is where the notch or the rounded corners of the screen are */
  | 'unsafe'
  /** Two elements that can be clicked are on top of one another */
  | 'overlap'
  /** Has no size, so that it can not be seen */
  | 'empty'
  /** Hard to read or to hit on that screen */
  | 'small'
  /** Uses a file that is not there */
  | 'missing_asset'
  /** Uses a region that is not in the image atlas */
  | 'missing_region'
  /** Makes a sound that is not in the sound bank, or does not say which one of it */
  | 'missing_cue'
  | 'missing_element'
  /** Has a style name the theme has nothing for */
  | 'missing_style'
  /** A sample of a theme that is not used, because there is another one before it for the same */
  | 'duplicate_style'
  /** Is to show another interface and can not */
  | 'not_loaded'
  /** Is the same stick or button of a gamepad as another element, so that one lets go what the other holds */
  | 'duplicate_pad'
  /** Is bound to data in a way that can not work */
  | 'bad_binding'
  /** Shows a text that is not in the languages of the project */
  | 'missing_text'
  /** Shows texts that some languages do not have */
  | 'untranslated'
  /** Shows a text whose sentence can not be read in a language, or has other values than in the first one */
  | 'bad_text';

export type UIIssue = {
  kind: UIIssueKind;
  /** Path of the element */
  element: string;
  name: string;
  message: string;
  /** The screens it happens on, as [width, height] */
  sizes: [number, number][];
  /** The languages it happens in, empty if it has nothing to do with them */
  languages: string[];
};

/** The languages to look at an interface in */
export type UICheckLanguages = {
  /** One for each language, see LocaleManager.load */
  locales: readonly Locale[];
  /** All texts of the project */
  table: LanguageTable;
};

/** Sizes in pixels of the screen, below which something is called small */
const MIN_FONT_SIZE = 10;
const MIN_TARGET_SIZE = 24;
/** Differences up to this are not seen, in units of the document */
const TOLERANCE = 1.5;
const MAX_LISTED_KEYS = 10;

type Bounds = { x: number; y: number; width: number; height: number };

function isShown(element: UIElement) {
  for (let e: UIElement | null = element; e; e = e.parent) {
    if (!e.visible || e.opacity === 0) {
      return false;
    }
  }
  return true;
}

/**
 * The part of an element that is not cut off by the containers it is in
 * @param scrolled - Do not count what can be scrolled into view as cut off
 */
function getVisibleBounds(element: UIElement, scrolled = false): Bounds {
  let { x, y, width, height } = element.documentBounds;
  for (let parent = element.parent; parent; parent = parent.parent) {
    if (parent.clipping && !(scrolled && parent.scrollable)) {
      const rect = parent.clipRect;
      const clip = parent.documentTransform.getBounds(rect.x, rect.y, rect.width, rect.height);
      const right = Math.min(x + width, clip.x + clip.width);
      const bottom = Math.min(y + height, clip.y + clip.height);
      x = Math.max(x, clip.x);
      y = Math.max(y, clip.y);
      width = Math.max(0, right - x);
      height = Math.max(0, bottom - y);
    }
  }
  return { x, y, width, height };
}

function getOverlap(a: Bounds, b: Bounds) {
  return Math.min(
    Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
    Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  );
}

function isIn(element: UIElement, other: UIElement) {
  for (let e: UIElement | null = element; e; e = e.parent) {
    if (e === other) {
      return true;
    }
  }
  return false;
}

/**
 * What shows an element that is not part of the document itself: the instance it is in, the outermost one, or
 * the container with the list it is an entry of
 */
function getShownBy(element: UIElement): UIElement | null {
  let result: UIElement | null = null;
  for (let e: UIElement | null = element; e; e = e.parent) {
    result = isListEntry(e) ? e.parent : e !== element && e instanceof UIInstance ? e : result;
  }
  return result;
}

const label = (element: UIElement) =>
  element.name || (element.parent ? getElementPath(element) : 'The interface');

/** All elements that are drawn, those shown by instances too */
function listAllElements(document: UIDocument) {
  const result: UIElement[] = [];
  const visit = (element: UIElement) => {
    result.push(element);
    if (element instanceof UIPanel) {
      element.children.forEach(visit);
    }
  };
  visit(document.root);
  return result;
}

/** Tells by how much something sticks out at which sides, empty if it does not */
function describeSides(sides: Record<'left' | 'top' | 'right' | 'bottom', number>) {
  return Object.entries(sides)
    .filter(([, by]) => by > TOLERANCE)
    .map(([side, by]) => `${format(by)} units at the ${side}`)
    .join(' and ');
}

/** How far what is in a container sticks out of it. Those of the project may mean it to. */
function getOverflow(element: UIElement) {
  const isKnown =
    element instanceof UIOverlay ||
    element instanceof UIGrid ||
    (element instanceof UIStack && !(element instanceof UIScrollView));
  const sides = { left: 0, top: 0, right: 0, bottom: 0 };
  if (!isKnown || getElementClass(element).name.startsWith('/')) {
    return sides;
  }
  for (const { rect, slot } of element.layoutChildren) {
    const padding = slot instanceof UIOverlaySlot ? Array.from(slot.padding) : [];
    const isSeen = rect.width > TOLERANCE && rect.height > TOLERANCE;
    if (isSeen && !padding.some((side) => side < 0)) {
      sides.left = Math.max(sides.left, -rect.x);
      sides.top = Math.max(sides.top, -rect.y);
      sides.right = Math.max(sides.right, rect.x + rect.width - element.actualWidth);
      sides.bottom = Math.max(sides.bottom, rect.y + rect.height - element.actualHeight);
    }
  }
  return sides;
}

function takesPointers(element: UIElement) {
  return element.interactive || element.draggable || element.dropTarget;
}

function checkSize(document: UIDocument, report: (kind: UIIssueKind, e: UIElement, message: string) => void) {
  const { width, height } = document.size;
  const { scale } = document;
  const shown = listAllElements(document).filter((element) => element.parent && isShown(element));
  for (const element of shown) {
    const bounds = element.documentBounds;
    if (bounds.width < TOLERANCE || bounds.height < TOLERANCE) {
      const isBlank =
        element instanceof UIText ? !element.text : element instanceof UIPanel && !takesPointers(element);
      if (!isBlank) {
        report(
          'empty',
          element,
          `is ${format(bounds.width)} x ${format(bounds.height)} units, so it is not seen`
        );
      }
      continue;
    }
    // A container that only places others is not seen itself
    if (!(element instanceof UIPanel) || takesPointers(element)) {
      const visible = getVisibleBounds(element);
      const isSeen = visible.width > 0 && visible.height > 0;
      const measure = ({ left, top, right, bottom }: UIScreenInsets) =>
        describeSides({
          left: left - visible.x,
          top: top - visible.y,
          right: visible.x + visible.width - width + right,
          bottom: visible.y + visible.height - height + bottom
        });
      const outside = measure(NO_INSETS);
      if (isSeen && outside) {
        report('outside', element, `sticks out of the screen by ${outside}`);
      } else if (isSeen && (element.focusable || (element instanceof UIText && element.text))) {
        const unsafe = measure(document.safeInsets);
        if (unsafe) {
          report('unsafe', element, `is under the notch or the rounded corners by ${unsafe}`);
        }
      }
    }
    const overflow = describeSides(getOverflow(element));
    if (overflow) {
      report('overflow', element, `is too small, what is in it sticks out by ${overflow}`);
    }
    if (element instanceof UIText && element.text) {
      const { paragraph } = element;
      if (paragraph?.truncated) {
        report('truncated', element, `has no room for all of its text '${shorten(element.text)}'`);
      } else if (paragraph) {
        const byX = paragraph.width - element.actualWidth;
        const byY = paragraph.height - element.actualHeight;
        if (byX > TOLERANCE || byY > TOLERANCE) {
          const parts = [
            byX > TOLERANCE ? `${format(byX)} units too narrow` : '',
            byY > TOLERANCE ? `${format(byY)} units too low` : ''
          ].filter((part) => !!part);
          report('overflow', element, `is ${parts.join(' and ')} for its text '${shorten(element.text)}'`);
        }
      }
      if (element.fontSize * scale < MIN_FONT_SIZE) {
        report('small', element, `has text only ${format(element.fontSize * scale)} pixels high`);
      }
    }
  }
  const targets = shown.filter((element) => element.draggable || (element.interactive && element.focusable));
  targets.forEach((element, i) => {
    const bounds = getVisibleBounds(element);
    const whole = getVisibleBounds(element, true);
    const size = Math.min(whole.width, whole.height) * scale;
    if (size > 0 && size < MIN_TARGET_SIZE) {
      report('small', element, `is only ${format(size)} pixels to click`);
    }
    for (const other of targets.slice(i + 1)) {
      if (
        !isIn(other, element) &&
        !isIn(element, other) &&
        getOverlap(bounds, getVisibleBounds(other)) > TOLERANCE
      ) {
        const by = getShownBy(other);
        const what = by ? `${describeInner(other)} in ${label(by)}` : label(other);
        report('overlap', element, `overlaps ${what}, both can be clicked`);
      }
    }
  });
}

/** Tells an element of another file apart, whose path means nothing in this one */
const describeInner = (element: UIElement) =>
  isListEntry(element)
    ? `an entry`
    : element.name
      ? `'${element.name}'`
      : `a ${getElementClassLabel(element)}`;
const format = (value: number) => `${Math.round(value)}`;
const shorten = (text: string) => (text.length > 40 ? `${text.slice(0, 40)}...` : text).replace(/\s+/g, ' ');

/** Paths of the files an element uses, by the name of the property */
export function getUsedAssets(element: UIElement | UIDocument): { property: string; path: string }[] {
  const manager = getEngine().resourceManager;
  const result: { property: string; path: string }[] = [];
  for (const prop of manager.getAllPropertiesByClass(manager.getClassByObject(element))) {
    if (prop.options?.mimeTypes) {
      const value: Required<PropertyValue> = { num: [], str: [''], bool: [], object: [] };
      prop.get.call(element, value);
      if (value.str[0]) {
        result.push({ property: prop.name[0].toLowerCase() + prop.name.slice(1), path: value.str[0] });
      }
    }
  }
  return result;
}

/** Regions of image atlases an element uses, by the name of the property */
export function getUsedRegions(element: UIElement): { property: string; atlas: string; region: string }[] {
  const manager = getEngine().resourceManager;
  const result: { property: string; atlas: string; region: string }[] = [];
  for (const prop of manager.getAllPropertiesByClass(manager.getClassByObject(element))) {
    const atlas = prop.options?.imageAtlas?.(element);
    if (atlas) {
      const value: Required<PropertyValue> = { num: [], str: [''], bool: [], object: [] };
      prop.get.call(element, value);
      if (value.str[0] && (!prop.isSet || prop.isSet.call(element))) {
        result.push({
          property: prop.name[0].toLowerCase() + prop.name.slice(1),
          atlas,
          region: value.str[0]
        });
      }
    }
  }
  return result;
}

function getInnerInstances(instance: UIInstance): UIInstance[] {
  const visit = (element: UIElement): UIInstance[] => [
    ...(element instanceof UIInstance ? [element] : []),
    ...(element instanceof UIPanel ? element.children.flatMap(visit) : [])
  ];
  return instance.children.flatMap(visit);
}

function checkStyles(
  document: UIDocument,
  report: (kind: UIIssueKind, e: UIElement, message: string) => void
) {
  if (document instanceof UITheme) {
    const found = new Map<string, UIElement>();
    for (const sample of document.samples) {
      const key = `${getElementClassLabel(sample)} '${sample.styleName}'`;
      const first = found.get(key);
      if (first) {
        const what = sample.styleName ? `the style '${sample.styleName}'` : 'the style without a name';
        const cls = getElementClassLabel(sample);
        report('duplicate_style', sample, `is not used, ${label(first)} is ${what} of ${cls} already`);
      } else {
        found.set(key, sample);
      }
    }
    return;
  }
  const theme = document.currentTheme;
  for (const element of listElements(document)) {
    const { styleName } = element;
    if (styleName && !theme?.getStyleNames(element).includes(styleName)) {
      report(
        'missing_style',
        element,
        theme
          ? `has the style name '${styleName}', which the theme has no ${getElementClassLabel(element)} for`
          : `has the style name '${styleName}', but there is no theme`
      );
    }
  }
}

function checkPad(document: UIDocument, report: (kind: UIIssueKind, e: UIElement, message: string) => void) {
  const found = new Map<string, UIElement>();
  for (const element of listElements(document)) {
    const name =
      element instanceof UIVirtualStick
        ? `stick ${element.stick}`
        : element instanceof UIButton && element.padButton
          ? `button ${element.padButton}`
          : '';
    const first = found.get(name);
    if (name && first) {
      report('duplicate_pad', element, `is the ${name} of the gamepad, and so is ${label(first)}`);
    } else if (name) {
      found.set(name, element);
    }
  }
}

function checkBindings(
  document: UIDocument,
  report: (kind: UIIssueKind, e: UIElement, message: string) => void
) {
  for (const element of listAllElements(document)) {
    const found = new Set<string>();
    for (const { property, source, twoWay, error } of element.bindings) {
      const what = `has ${property || 'nothing'} bound to '${source}'`;
      if (error) {
        report('bad_binding', element, `${what}: ${error}`);
      } else if (getShownBy(element)) {
        // The rest is told where that file is checked
        continue;
      } else if (found.has(property)) {
        report('bad_binding', element, `${what}, and to something else as well`);
      } else if (property === 'items' && element instanceof UIPanel && !element.itemSource) {
        report('bad_binding', element, `${what}, and no itemSource to show each of them with`);
      } else if (twoWay && !canPlayerChange(element, property)) {
        const cls = getElementClassLabel(element);
        report(
          'bad_binding',
          element,
          `${what} with twoWay, but the player can not change the ${property} of a ${cls}`
        );
      }
      found.add(property);
    }
  }
}

/** Finds texts that are not there, not translated, or can not be shown */
function checkTexts(
  document: UIDocument,
  { locales, table }: UICheckLanguages,
  report: (kind: UIIssueKind, e: UIElement, message: string, language?: string) => void
) {
  const users: Map<string, UIElement> = new Map();
  for (const element of listAllElements(document)) {
    const key = getTextKey(element);
    if (key && !users.has(key)) {
      users.set(key, element);
    }
  }
  const [first] = locales;
  const known = [...users.keys()].filter((key) => first.has(key));
  for (const [key, element] of users) {
    if (!first.has(key)) {
      report('missing_text', element, `shows the text '${key}', which is in none of the languages`);
    }
  }
  for (const locale of locales) {
    const missing = known.filter((key) => {
      const { language } = locale.getMessage(key)!;
      return findSimilarLanguages(locale.language, [language]).length === 0;
    });
    if (missing.length > 0) {
      const names = missing.slice(0, MAX_LISTED_KEYS).join(', ');
      const more = missing.length > MAX_LISTED_KEYS ? ', ...' : '';
      const what = missing.length > 1 ? `${missing.length} texts that are` : 'a text that is';
      const text = `shows ${what} not translated to ${locale.language}: ${names}${more}`;
      report('untranslated', document.root, text, locale.language);
    }
  }
  const languages = new Set(locales.map(({ language }) => language));
  for (const { key, language, message } of findLanguageIssues(table, new Set(known))) {
    if (languages.has(language)) {
      const text = `shows '${key}', which can go wrong in ${language}: ${message}`;
      report('bad_text', users.get(key)!, text, language);
    }
  }
}

/** The instances to look at: those of the document, and one for the entries of each list */
function listShownInstances(document: UIDocument): UIInstance[] {
  const entries = listElements(document).flatMap((element) =>
    element instanceof UIPanel ? element.entries.slice(0, 1) : []
  );
  return [...listInstances(document), ...entries];
}

/** The sound banks an element plays something of, by the name of the property */
function getUsedCues(element: UIElement): { property: string; bank: string; cue: string }[] {
  return getUsedAssets(element)
    .filter(({ path }) => isSoundBankPath(path))
    .map(({ property, path }) => ({
      property,
      bank: path,
      cue: (element as unknown as Record<string, string>)[`${property}Cue`] ?? ''
    }));
}

/** Names of the cues of a sound bank, null if it can not be read */
async function getCueNames(vfs: VFS, path: string) {
  try {
    const { cues } = readSoundBank((await vfs.readFile(path, { encoding: 'utf8' })) as string);
    return cues.map(({ name }) => name);
  } catch {
    return null;
  }
}

/** Looks for sounds that are not in their sound bank. In another language that may be another bank. */
async function checkCues(
  document: UIDocument,
  vfs: VFS,
  locales: readonly Locale[],
  report: (kind: UIIssueKind, e: UIElement, message: string) => void
) {
  const banks = new Map<string, Awaited<ReturnType<typeof getCueNames>>>();
  for (const element of listElements(document)) {
    for (const { property, bank, cue } of getUsedCues(element)) {
      for (const path of new Set([bank, ...locales.map((locale) => locale.asset(bank))])) {
        if (!banks.has(path)) {
          banks.set(path, await getCueNames(vfs, path));
        }
        const names = banks.get(path);
        if (names && cue && !names.includes(cue)) {
          report(
            'missing_cue',
            element,
            `plays '${cue}' of ${path} as ${property}, which is not in the bank`
          );
        } else if (names && !cue && names.length > 1) {
          report(
            'missing_cue',
            element,
            `plays all of ${path} as ${property}, set ${property}Cue to one of its sounds`
          );
        }
      }
    }
  }
}

/** Names of the regions of an atlas, null if it can not be loaded */
async function getRegionNames(path: string) {
  try {
    const atlas = await getEngine().resourceManager.fetchImageAtlas(path);
    return atlas && new Set(atlas.regions.map(({ name }) => name));
  } catch {
    return null;
  }
}

/**
 * Looks for what is likely to be wrong with an interface on screens of several sizes. Afterwards the
 * document has the size it is designed for.
 *
 * @param sizes - Screens as [width, height] in pixels
 * @param insets - What a notch or rounded corners take of all of these screens
 * @param languages - Those to look at it in, only that it is shown in when omitted
 */
export async function checkUIDocument(
  document: UIDocument,
  sizes: readonly (readonly [number, number])[],
  vfs: VFS,
  insets?: UIScreenInsets,
  languages?: UICheckLanguages
): Promise<UIIssue[]> {
  const issues: Map<string, UIIssue> = new Map();
  const addTo =
    (size: readonly [number, number] | null, shownIn = '') =>
    (kind: UIIssueKind, inner: UIElement, text: string, language = shownIn) => {
      const by = getShownBy(inner);
      const e = by ?? inner;
      const element = getElementPath(e);
      text = by ? `shows ${describeInner(inner)}, which ${text}` : text;
      // The amount differs between screens, the first one is told
      const isSame = !by && !['overlap', 'bad_binding'].includes(kind) && !kind.startsWith('missing');
      const key = `${kind} ${element} ${isSame ? '' : by ? describeInner(inner) : text}`;
      const issue: UIIssue = issues.get(key) ?? {
        kind,
        element,
        name: e.name,
        message: `${label(e)} ${text}`,
        sizes: [],
        languages: []
      };
      if (language && !issue.languages.includes(language)) {
        issue.languages.push(language);
      }
      // Several entries of a list may have the same problem
      if (size && !issue.sizes.some(([width, height]) => width === size[0] && height === size[1])) {
        issue.sizes.push([size[0], size[1]]);
      }
      issues.set(key, issue);
    };
  const { locale: shown } = document;
  for (const locale of languages?.locales ?? [shown]) {
    if (locale !== document.locale) {
      document.locale = locale;
      // Its fonts and images may be others
      await whenDocumentReady(document);
    }
    for (const size of sizes) {
      showOnScreen(document, size[0], size[1], insets);
      checkSize(document, addTo(size, locale?.language));
    }
  }
  if (document.locale !== shown) {
    document.locale = shown;
    await whenDocumentReady(document);
  }
  showOnScreen(document);
  const report = addTo(null);
  if (languages && languages.locales.length > 0) {
    checkTexts(document, languages, report);
  }
  if (document.defaultFocus && !document.find(document.defaultFocus)) {
    const name = document.defaultFocus;
    report('missing_element', document.root, `is to focus '${name}' first, which does not exist`);
  }
  for (const { property, path } of getUsedAssets(document)) {
    if (!(await vfs.exists(path))) {
      report(
        'missing_asset',
        document.root,
        `is in a document with ${path} as ${property}, which does not exist`
      );
    }
  }
  checkStyles(document, report);
  checkPad(document, report);
  checkBindings(document, report);
  for (const instance of listShownInstances(document)) {
    if (!instance.source) {
      report('not_loaded', instance, 'shows nothing, set its source');
    } else if (await vfs.exists(instance.source)) {
      const broken = [instance, ...getInnerInstances(instance)].find(({ error }) => !!error);
      if (broken) {
        report('not_loaded', instance, `is not complete. ${broken.error}`);
      }
    }
  }
  const atlases = new Map<string, Awaited<ReturnType<typeof getRegionNames>>>();
  for (const element of listElements(document)) {
    for (const direction of ['up', 'down', 'left', 'right'] as const) {
      const name = element.getFocusTarget(direction);
      if (name && !document.find(name)) {
        report('missing_element', element, `moves the focus ${direction} to '${name}', which does not exist`);
      }
    }
    for (const { property, path } of getUsedAssets(element)) {
      if (!(await vfs.exists(path))) {
        report('missing_asset', element, `uses ${path} as ${property}, which does not exist`);
      } else if (isImageAtlasPath(path) && !atlases.has(path)) {
        atlases.set(path, await getRegionNames(path));
      }
    }
    for (const { property, atlas, region } of getUsedRegions(element)) {
      const names = atlases.get(atlas);
      if (names && !names.has(region)) {
        report(
          'missing_region',
          element,
          `shows '${region}' of ${atlas} as ${property}, which is not in the atlas`
        );
      }
    }
  }
  await checkCues(document, vfs, languages?.locales ?? [], report);
  return [...issues.values()];
}
