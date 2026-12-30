import type { PropertyAccessor, PropertyValue, UIElement, UIInstance, UIPanel } from '@zephyr3d/scene';
import { UICanvasSlot, UIDocument, UITheme, getEngine } from '@zephyr3d/scene';
import { getInitialSpec } from './uicanvas';
import { giveSize } from './uieditactions';
import type { UIEditSession } from './uieditsession';
import { whenDocumentReady } from './uieditsession';
import type { UIElementSpec } from './uielements';
import {
  addElement,
  createElement,
  findElementByPath,
  getClassLabel,
  getElementClass,
  getElementPath,
  getElementSpec,
  getSlotValues,
  isContainer
} from './uielements';
import { UISessions } from './uisessions';

// Themes and interfaces used in others: what is moved out of an interface to be used in several places

const ACCENT = '#3b82f6';
const CONTROL = '#2b3240';
const PANEL = '#1b2029f0';
const LINE = '#3d4657';
const TEXT = '#e6eaf2';

const label = (text: string): UIElementSpec => ({
  class: 'UIText',
  properties: { text, align: 'center', verticalAlign: 'center', fontSize: 28 },
  slot: { padding: [24, 8, 24, 8] }
});
const button = (text: string, properties: Record<string, unknown>): UIElementSpec => ({
  class: 'UIButton',
  name: text.toLowerCase(),
  properties,
  children: [label(text)],
  slot: { fill: 1 }
});
const row = (...children: UIElementSpec[]): UIElementSpec => ({
  class: 'UIHBox',
  properties: { spacing: 24 },
  children
});

/** What a new theme starts with: a sample of each class that shows something */
const STARTER: UIElementSpec = {
  class: 'UIVBox',
  properties: { spacing: 24 },
  children: [
    {
      class: 'UIText',
      name: 'title',
      properties: { text: 'Title', styleName: 'title', fontSize: 56, fontWeight: 700, color: '#ffffff' },
      slot: { padding: [40, 32, 40, 0] }
    },
    {
      class: 'UIText',
      name: 'text',
      properties: { text: 'Text of the interface', fontSize: 28, color: TEXT },
      slot: { padding: [40, 0, 40, 0] }
    },
    {
      ...row(
        button('Button', { color: CONTROL, cornerRadius: 10, borderWidth: 2, borderColor: LINE }),
        button('Primary', { styleName: 'primary', color: ACCENT, borderColor: ACCENT }),
        button('Danger', { styleName: 'danger', color: '#dc2626', borderColor: '#dc2626' })
      ),
      slot: { padding: [40, 0, 40, 0] }
    },
    {
      ...row(
        {
          class: 'UIToggle',
          name: 'toggle',
          properties: {
            value: true,
            color: CONTROL,
            borderWidth: 2,
            borderColor: LINE,
            cornerRadius: 6,
            onColor: ACCENT
          },
          children: [{ class: 'UIText', properties: { text: 'Toggle', fontSize: 28 } }],
          slot: { fill: 1, vAlign: 'center' }
        },
        {
          class: 'UISlider',
          name: 'slider',
          properties: { value: 0.6, height: 40, color: CONTROL, fillColor: ACCENT },
          slot: { fill: 2, vAlign: 'center' }
        }
      ),
      slot: { padding: [40, 0, 40, 0] }
    },
    {
      ...row(
        {
          class: 'UITextInput',
          name: 'input',
          properties: {
            placeholder: 'Type here',
            height: 60,
            fontSize: 28,
            color: '#10141b',
            borderWidth: 2,
            borderColor: LINE,
            cornerRadius: 10,
            textColor: TEXT
          },
          slot: { fill: 1 }
        },
        {
          class: 'UIProgressBar',
          name: 'progress',
          properties: { value: 0.6, height: 24, color: CONTROL, fillColor: ACCENT, cornerRadius: 12 },
          slot: { fill: 1, vAlign: 'center' }
        }
      ),
      slot: { padding: [40, 0, 40, 0] }
    },
    {
      class: 'UIBox',
      name: 'panel',
      properties: {
        styleName: 'panel',
        color: PANEL,
        cornerRadius: 16,
        borderWidth: 2,
        borderColor: LINE
      },
      children: [
        {
          class: 'UIText',
          properties: { text: 'A box with the style name panel', fontSize: 24 },
          slot: { hAlign: 'center', vAlign: 'center' }
        }
      ],
      slot: { fill: 1, padding: [40, 0, 40, 40] }
    }
  ]
};

/** Makes a theme with a sample of each class to start from */
export async function createStarterTheme(): Promise<UITheme> {
  const theme = new UITheme(await createElement(STARTER));
  theme.designWidth = 960;
  theme.designHeight = 720;
  return theme;
}

/** The theme a document has, its own or that of the project; empty if there is none */
export function getThemePath(document: UIDocument) {
  return document instanceof UITheme ? '' : document.theme || getEngine().ui.theme;
}

function getStyleProperties(element: UIElement): PropertyAccessor<any>[] {
  return listStyleProperties(element).filter((prop) => prop.isSet!.call(element));
}

/** Those a theme can have, whether they are set or not */
function listStyleProperties(element: UIElement): PropertyAccessor<any>[] {
  const manager = getEngine().resourceManager;
  return manager
    .getAllPropertiesByClass(manager.getClassByObject(element))
    .filter((prop) => !!prop.unset && !!prop.isSet);
}

/** Whether a theme can say something about how an element looks */
export function canHaveStyle(element: UIElement) {
  return listStyleProperties(element).length > 0;
}

/** Whether an element says something itself about how it looks */
export function hasOwnStyle(element: UIElement) {
  return getStyleProperties(element).length > 0;
}

function copyStyle(from: UIElement, to: UIElement) {
  const manager = getEngine().resourceManager;
  const known = manager.getAllPropertiesByClass(manager.getClassByObject(to));
  for (const prop of getStyleProperties(from)) {
    const value: Required<PropertyValue> = { num: [0, 0, 0, 0], str: [''], bool: [false], object: [] };
    prop.get.call(from, value);
    void known.find(({ name }) => name === prop.name)?.set?.call(to, value);
  }
}

/** Puts a sample for a class and a style name into a theme, beside those of the same class */
async function addSample(theme: UITheme, className: string, styleName: string) {
  const isSame = (sample: UIElement) => getElementClass(sample).name === className;
  const container = theme.samples.find(isSame)?.parent ?? (theme.root as UIPanel);
  const { size, children, properties } = getInitialSpec(className);
  const text = styleName || getClassLabel(className);
  // Only what says what is in it, the look comes from the element
  const { text: _, value, placeholder } = { text, ...properties } as Record<string, unknown>;
  const sample = await addElement(container, {
    class: className,
    name: styleName,
    properties: {
      styleName,
      ...(className === 'UIText' ? { text } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(placeholder !== undefined ? { placeholder } : {})
    },
    ...(children ? { children: [label(text)] } : {})
  });
  if (sample.slot instanceof UICanvasSlot) {
    theme.updateLayout();
    const bottom = Math.max(
      0,
      ...container.children.filter((e) => e !== sample).map(({ rect }) => rect.y + rect.height)
    );
    sample.slot.offsets = [40, Math.round(bottom + 24), size[0], size[1]];
  } else if (className !== 'UIText') {
    giveSize(sample, size[0], size[1]);
  }
  return sample;
}

/**
 * Moves what the selected element says about how it looks into the theme, and gives it the name of the
 * style. It looks as before then, and so do all others with that name.
 *
 * @param styleName - Empty for all elements of the class
 * @throws If there is no theme, or if it is being edited
 */
export async function saveStyleToTheme(session: UIEditSession, styleName: string): Promise<void> {
  const [element] = session.selection;
  if (session.selection.length !== 1) {
    throw new Error('Select one element');
  }
  const themePath = getThemePath(session.document);
  if (!themePath) {
    throw new Error('Neither the document nor the project has a theme');
  }
  if (!hasOwnStyle(element)) {
    throw new Error('Nothing about the look of this element is set, it all comes from the theme already');
  }
  await UISessions.settle();
  const theme = await UISessions.open(themePath);
  if (theme.dirty) {
    throw new Error(`${themePath} has changes that are not saved. Save it first.`);
  }
  const { name: className } = getElementClass(element);
  const what = `${getClassLabel(className)}${styleName ? ` '${styleName}'` : ''}`;
  await theme.edit(`Save Style of ${what}`, 'user', async (document) => {
    if (!(document instanceof UITheme)) {
      throw new Error(`${themePath} is not a theme`);
    }
    const { samples, named } = document.getStyles(element);
    const sample =
      document.samples.find(
        (sample) => getElementClass(sample).name === className && sample.styleName === styleName
      ) ?? (await addSample(document, className, styleName));
    if (styleName !== element.styleName) {
      // What it had by its former name
      samples
        .slice(0, named)
        .reverse()
        .forEach((former) => copyStyle(former, sample));
    }
    copyStyle(element, sample);
  });
  await theme.save();
  const path = getElementPath(element);
  await session.edit(`Save Style of ${what}`, 'user', async (document) => {
    // The change of the file is noticed a while later only
    document.reloadAsset(themePath);
    await whenDocumentReady(document);
    const element = findElementByPath(document, path);
    if (element) {
      element.styleName = styleName;
      getStyleProperties(element).forEach((prop) => prop.unset!.call(element));
    }
  });
}

/**
 * Moves the selected element with everything in it into a user interface file of its own, which is shown in
 * its place
 *
 * @throws If the file exists already
 */
export async function extractSelected(session: UIEditSession, path: string): Promise<void> {
  const [element] = session.selection;
  if (session.selection.length !== 1 || !element.parent) {
    throw new Error('Select one element other than the root');
  }
  const { document } = session;
  if (await getEngine().VFS.exists(path)) {
    throw new Error(`${path} exists already`);
  }
  document.updateLayout();
  const { slot: _, ...spec } = getElementSpec(element);
  const root = await createElement(
    isContainer(element)
      ? spec
      : { class: 'UIOverlay', children: [{ ...spec, slot: { hAlign: 'fill', vAlign: 'fill' } }] }
  );
  const extracted = new UIDocument(root, true);
  extracted.designWidth = Math.max(1, Math.round(element.actualWidth));
  extracted.designHeight = Math.max(1, Math.round(element.actualHeight));
  extracted.theme = document.theme;
  extracted.font = document.font;
  extracted.fontFamily = document.fontFamily;
  await UISessions.create(path, extracted);
  const elementPath = getElementPath(element);
  await session.edit('Extract to File', 'user', async (document) => {
    const element = findElementByPath(document, elementPath);
    const container = element?.parent;
    if (!container) {
      throw new Error(`The element at ${elementPath} is gone`);
    }
    const index = container.children.indexOf(element);
    const instance = await addElement(
      container,
      {
        class: 'UIInstance',
        name: element.name || path.slice(path.lastIndexOf('/') + 1).replace(/\.\w+$/, ''),
        properties: { source: path },
        slot: getSlotValues(element.slot)
      },
      index
    );
    element.dispose();
    await (instance as UIInstance).load();
    session.select([instance]);
  });
}
