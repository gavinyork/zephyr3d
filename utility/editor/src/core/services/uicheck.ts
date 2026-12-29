import type { VFS } from '@zephyr3d/base';
import type { PropertyValue, UIDocument, UIElement } from '@zephyr3d/scene';
import { UIPanel, UIText, getEngine, isImageAtlasPath } from '@zephyr3d/scene';
import { getElementPath, listElements } from './uielements';

export type UIIssueKind =
  /** Sticks out of the screen */
  | 'outside'
  /** Text is cut off */
  | 'truncated'
  /** Text sticks out of its element */
  | 'overflow'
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
  | 'missing_element';

export type UIIssue = {
  kind: UIIssueKind;
  /** Path of the element */
  element: string;
  name: string;
  message: string;
  /** The screens it happens on, as [width, height] */
  sizes: [number, number][];
};

/** Sizes in pixels of the screen, below which something is called small */
const MIN_FONT_SIZE = 10;
const MIN_TARGET_SIZE = 24;
/** Differences up to this are not seen, in units of the document */
const TOLERANCE = 1.5;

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

const label = (element: UIElement) => element.name || getElementPath(element);

function checkSize(document: UIDocument, report: (kind: UIIssueKind, e: UIElement, message: string) => void) {
  document.updateLayout();
  const { width, height } = document.size;
  const { scale } = document;
  const shown = listElements(document).filter((element) => element.parent && isShown(element));
  for (const element of shown) {
    const bounds = element.documentBounds;
    if (bounds.width < TOLERANCE || bounds.height < TOLERANCE) {
      const isBlank =
        element instanceof UIText ? !element.text : element instanceof UIPanel && !element.interactive;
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
    if (!(element instanceof UIPanel) || element.interactive) {
      const visible = getVisibleBounds(element);
      const sides = [
        ['left', -visible.x],
        ['top', -visible.y],
        ['right', visible.x + visible.width - width],
        ['bottom', visible.y + visible.height - height]
      ].filter((side): side is [string, number] => (side[1] as number) > TOLERANCE);
      if (visible.width > 0 && visible.height > 0 && sides.length > 0) {
        const parts = sides.map(([side, by]) => `${format(by)} units at the ${side}`);
        report('outside', element, `sticks out of the screen by ${parts.join(' and ')}`);
      }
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
  const targets = shown.filter((element) => element.interactive && element.focusable);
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
        report('overlap', element, `overlaps ${label(other)}, both can be clicked`);
      }
    }
  });
}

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
 */
export async function checkUIDocument(
  document: UIDocument,
  sizes: readonly (readonly [number, number])[],
  vfs: VFS
): Promise<UIIssue[]> {
  const issues: Map<string, UIIssue> = new Map();
  const addTo =
    (size: readonly [number, number] | null) => (kind: UIIssueKind, e: UIElement, text: string) => {
      const element = getElementPath(e);
      // The amount differs between screens, the first one is told
      const key = `${kind} ${element} ${kind === 'overlap' || kind.startsWith('missing') ? text : ''}`;
      const issue: UIIssue = issues.get(key) ?? {
        kind,
        element,
        name: e.name,
        message: `${label(e)} ${text}`,
        sizes: []
      };
      if (size) {
        issue.sizes.push([size[0], size[1]]);
      }
      issues.set(key, issue);
    };
  for (const size of sizes) {
    document.setTargetSize(size[0], size[1]);
    checkSize(document, addTo(size));
  }
  document.setTargetSize(document.designWidth, document.designHeight);
  const report = addTo(null);
  if (document.defaultFocus && !document.find(document.defaultFocus)) {
    const name = document.defaultFocus;
    report('missing_element', document.root, `is to focus '${name}' first, which does not exist`);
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
  return [...issues.values()];
}
