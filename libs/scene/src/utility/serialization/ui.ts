import type { GenericConstructor, Nullable } from '@zephyr3d/base';
import { mimeTypeOf } from '@zephyr3d/base';
import { getEngine } from '../../app/api';
import { GamepadButtons } from '../../app/gamepad';
import { getRuntimeScriptProperties } from '../../app/runtimescript';
import { IMAGE_ATLAS_EXTENSION, isImageAtlasPath } from '../../asset/image_atlas';
import { isSoundBankPath } from '../../audio/sound_bank';
import { ScriptAttachment } from '../../scene/script_attachment';
import { UIBinding } from '../../ui/binding';
import { UIDocument } from '../../ui/document';
import { UIElement, UIPanel } from '../../ui/element';
import { UIInstance } from '../../ui/instance';
import { UISlider, UIToggle } from '../../ui/controls';
import { UINodeLayer } from '../../ui/node_layer';
import { UICanvas, UIGrid, UIHBox, UIOverlay, UIStack, UIVBox } from '../../ui/panels';
import { UISafeArea } from '../../ui/safe_area';
import { UIScrollView } from '../../ui/scroll_view';
import {
  UICanvasSlot,
  UIGridSlot,
  UINodeSlot,
  UIOverlaySlot,
  UIScriptSlot,
  UISlot,
  UIStackSlot
} from '../../ui/slot';
import { UITextInput } from '../../ui/text_input';
import { UITheme, UI_THEME_EXTENSION } from '../../ui/theme';
import { UITouchControls, UIVirtualStick } from '../../ui/touch_controls';
import { UIBox, UIButton, UIControl, UIImage, UIProgressBar, UIText } from '../../ui/widgets';
import { JSONData } from './json';
import { SOUND_MIME_TYPES, getSoundCueNames } from './sounds';
import type { PropertyAccessor, PropertyAccessorOptions, SerializableClass } from './types';

type ScalarType = 'bool' | 'int' | 'float' | 'string' | 'vec2' | 'vec3' | 'vec4' | 'rgba' | 'asset';

type AnyAccessor = PropertyAccessor<any, 'DUMMY'>;

type PropOptions = PropertyAccessorOptions & {
  /** The property is a style property, see {@link UIElement.getStyle} */
  style?: boolean;
  values?: readonly string[];
};

const SIZES: Partial<Record<ScalarType, number>> = { vec2: 2, vec3: 3, vec4: 4, rgba: 4 };
const IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/tga',
  'image/x-dds',
  'image/webp',
  'image/ktx2',
  mimeTypeOf(IMAGE_ATLAS_EXTENSION)
];
const FONT_TYPES = ['font/ttf', 'font/otf'];
const ALIGNMENTS = ['start', 'center', 'end', 'fill'];
const IMAGE_MODES = ['stretch', 'slice', 'tile', 'contain', 'cover'];

const newObjects = new WeakMap<object, Record<string, any>>();

/**
 * An object as its constructor makes it. Classes set some properties differently from the ones they
 * derive from, buttons can be clicked for example, and files that do not mention a property mean that value.
 */
function getNewObject(obj: object) {
  const ctor = obj.constructor as GenericConstructor;
  let made = newObjects.get(ctor);
  if (!made) {
    made = new ctor() as Record<string, any>;
    newObjects.set(ctor, made);
  }
  return made;
}

/** Describes a property that is a member of the object under the same name in camel case */
function prop(name: string, type: ScalarType, description: string, options: PropOptions = {}) {
  const { style, values, ...rest } = options;
  const key = name[0].toLowerCase() + name.slice(1);
  const size = SIZES[type];
  // Vectors are stored with single precision; keep that noise out of files
  const toNumbers = (vector: ArrayLike<number>) =>
    Array.from(vector, (component) => Number(component.toPrecision(7)));
  const accessor: AnyAccessor = {
    name,
    type: type === 'asset' ? 'object' : type,
    description,
    options: {
      ...rest,
      enum: values && {
        labels: values.map((v) => (v ? v[0].toUpperCase() + v.slice(1) : 'None')),
        values: [...values]
      }
    },
    get(value) {
      const current = this[key];
      if (type === 'bool') {
        value.bool[0] = current;
      } else if (type === 'asset') {
        value.str[0] = typeof current === 'string' ? current : '';
      } else if (type === 'string') {
        value.str[0] = current;
      } else if (size) {
        toNumbers(current).forEach((component, i) => (value.num[i] = component));
      } else {
        value.num[0] = current;
      }
    },
    set(value) {
      if (!value) {
        // An asset that was taken away. When the theme has one, that is not to be used either.
        const element = this as unknown as UIElement;
        if (style) {
          element.resetStyle(key);
        }
        if (!style || element.getStyle(key, '')) {
          this[key] = '';
        }
        return;
      }
      this[key] =
        type === 'bool'
          ? value.bool[0]
          : type === 'asset' || type === 'string'
            ? (value.str[0] ?? '')
            : size
              ? value.num.slice(0, size)
              : value.num[0];
    }
  };
  if (type === 'asset') {
    accessor.isNullable = () => true;
  }
  if (style) {
    accessor.isSet = function (this: UIElement) {
      // Textures made by code have no path and can not be saved
      const { [key]: current } = this as unknown as Record<string, unknown>;
      return this.isStyleSet(key) && !(type === 'asset' && current && typeof current !== 'string');
    };
    accessor.unset = function (this: UIElement) {
      this.resetStyle(key);
    };
  } else if (type === 'asset') {
    accessor.default = '';
  } else {
    accessor.getDefaultValue = function (this: object) {
      const value = getNewObject(this)[key];
      return size ? toNumbers(value) : value;
    };
  }
  return accessor as PropertyAccessor<any>;
}

/** A text that comes from the language files when the element has a key for it, and is not saved then */
function unlessKeyed(accessor: PropertyAccessor<any>, key: string) {
  accessor.isPersistent = function (this: Record<string, unknown>) {
    return !this[key];
  };
  return accessor;
}

const getTextKeys = () => [...getEngine().locale.current.keys];

/** @param test - Whether an object has no use for the property */
function hiddenIf(accessor: PropertyAccessor<any>, test: (obj: any) => boolean) {
  accessor.isHidden = function () {
    return test(this);
  };
  return accessor;
}

function style(name: string, type: ScalarType, description: string, options: PropOptions = {}) {
  return prop(name, type, description, { ...options, style: true });
}

/**
 * The name of a region, when the image property before it is an image atlas
 *
 * @param image - Name of that property. Where it is not set, the region is one of the image of the element.
 */
function imageRegion(image: string, description: string, group = 'Image') {
  const key = image[0].toLowerCase() + image.slice(1);
  const getAtlas = (element: UIElement) => {
    const { [key]: own, image: main } = element as unknown as Record<string, unknown>;
    const path = own || main;
    return typeof path === 'string' && isImageAtlasPath(path) ? path : '';
  };
  const accessor = style(`${image}Region`, 'string', description, { group, imageAtlas: getAtlas });
  accessor.isHidden = function (this: UIElement) {
    return !getAtlas(this) && !this.isStyleSet(`${key}Region`);
  };
  return accessor;
}

/** A sound a control makes, and the part of it to play when that is a sound bank */
function sound(name: string, description: string) {
  const group = 'Sounds';
  const key = `${name[0].toLowerCase()}${name.slice(1)}Sound`;
  const getSound = (element: object) => (element as Record<string, string>)[key];
  const cue = style(`${name}SoundCue`, 'string', 'Name of the sound to play from the sound bank.', {
    group,
    suggestions: (element: UIElement) => getSoundCueNames(getSound(element))
  });
  cue.isHidden = function (this: UIElement) {
    return !isSoundBankPath(getSound(this)) && !this.isStyleSet(`${key}Cue`);
  };
  return [
    style(`${name}Sound`, 'asset', description, { group, mimeTypes: SOUND_MIME_TYPES }),
    cue
  ] satisfies PropertyAccessor<any>[];
}
const hoverSound = () =>
  sound('Hover', 'Heard when the mouse comes to it, or when it is chosen with keys or a gamepad.');

/** A list of numbers, written as text such as `1, 0, 2` */
function numberList(name: string, description: string, options: PropertyAccessorOptions = {}) {
  const key = name[0].toLowerCase() + name.slice(1);
  return {
    name,
    type: 'string',
    description,
    default: '',
    options,
    get(this: Record<string, readonly number[]>, value) {
      value.str[0] = this[key].join(', ');
    },
    set(this: Record<string, readonly number[]>, value) {
      const parts = (value.str[0] ?? '').split(/[\s,;]+/).filter((part) => part !== '');
      this[key] = parts.map(Number);
    }
  } satisfies AnyAccessor as PropertyAccessor<any>;
}

function scriptSlotConfig(slot: UISlot) {
  const config: Record<string, unknown> = {};
  for (const { name } of getRuntimeScriptProperties(slot.constructor as GenericConstructor)) {
    const value = (slot as unknown as Record<string, unknown>)[name];
    config[name] = ArrayBuffer.isView(value) ? Array.from(value as Float32Array) : value;
  }
  return config;
}

function getElementProps(): PropertyAccessor[] {
  const layout = { group: 'Layout' };
  const transform = { group: 'Transform' };
  const transition = { group: 'Transition' };
  return [
    prop('Name', 'string', 'Name that scripts find the element by.'),
    prop(
      'StyleName',
      'string',
      'The style of the theme this element gets, such as title or danger. In a theme, the name of the style the sample stands for. When empty, the style for all elements of the class.',
      { suggestions: (element: UIElement) => element.document?.currentTheme?.getStyleNames(element) ?? [] }
    ),
    {
      name: 'Slot',
      description:
        'How the container places the element: anchors in a canvas, alignment and padding in other containers.',
      type: 'object',
      default: null,
      options: { objectTypes: [UICanvasSlot, UIOverlaySlot, UIStackSlot, UIGridSlot, UINodeSlot] },
      // Edited through the properties of the slot, for the container determines the class
      isHidden: () => true,
      get(this: UIElement, value) {
        const slot = this.slot;
        value.object[0] =
          slot.constructor === UISlot
            ? null
            : SLOT_CLASSES.has(slot.constructor) || slot instanceof UIScriptSlot
              ? slot
              : new UIScriptSlot(scriptSlotConfig(slot));
      },
      set(this: UIElement, value) {
        const slot = value.object[0];
        if (slot instanceof UISlot) {
          this.slot = slot;
        }
      }
    } satisfies AnyAccessor as PropertyAccessor<any>,
    {
      name: 'Bindings',
      description:
        'Properties that follow the data a script gives to the interface, so that no script has to set them.',
      type: 'object_array',
      options: { objectTypes: [UIBinding] },
      // The editor has a panel for them
      isHidden: () => true,
      get(this: UIElement, value) {
        value.object = [...this.bindings];
      },
      set(this: UIElement, value) {
        this.bindings = (value.object as UIBinding[]) ?? [];
      }
    } satisfies AnyAccessor as PropertyAccessor<any>,
    prop(
      'Visibility',
      'string',
      'Collapsed takes no space. Hidden leaves an empty space. The two HitTestInvisible values are drawn, but pointers go through the element, with or without what is in it.',
      {
        values: ['visible', 'collapsed', 'hidden', 'hitTestInvisible', 'selfHitTestInvisible']
      }
    ),
    prop('Opacity', 'float', 'Fades the element and everything in it, 0 makes them invisible.', {
      minValue: 0,
      maxValue: 1,
      animatable: true
    }),
    prop('Enabled', 'bool', 'Turn off to gray out buttons in the element and ignore clicks on them.', {
      group: 'Input'
    }),
    prop(
      'Interactive',
      'bool',
      'Pointers stop at the element and it can be clicked. When off, clicks go through it to what is behind, such as the game.',
      { group: 'Input' }
    ),
    prop(
      'Draggable',
      'bool',
      'The element can be picked up with the mouse or a finger and dropped on elements with Drop Target. The script says what happens then.',
      { group: 'Input' }
    ),
    prop(
      'DropTarget',
      'bool',
      'Elements that are dragged can be dropped here. Clicks still go through the element unless it is Interactive.',
      { group: 'Input' }
    ),
    prop('Focusable', 'bool', 'The element can be chosen with the arrow keys and gamepads.', {
      group: 'Input'
    }),
    prop('Cursor', 'string', 'CSS mouse cursor over the element, such as pointer.', { group: 'Input' }),
    ...Object.entries({ Up: 'up', Down: 'down', Left: 'to the left', Right: 'to the right' }).map(
      ([direction, way]) =>
        prop(
          `Focus${direction}`,
          'string',
          `Name of the element that keys and gamepads choose when going ${way} from here. The nearest one there when empty.`,
          { group: 'Input' }
        )
    ),
    prop(
      'Width',
      'float',
      'Width the element asks for, 0 to fit the content. Containers that stretch it ignore this.',
      {
        ...layout,
        minValue: 0
      }
    ),
    prop(
      'Height',
      'float',
      'Height the element asks for, 0 to fit the content. Containers that stretch it ignore this.',
      {
        ...layout,
        minValue: 0
      }
    ),
    prop('MinSize', 'vec2', 'The element asks for at least this width and height.', {
      ...layout
    }),
    prop('MaxSize', 'vec2', 'The element asks for at most this width and height, 0 for no limit.', {
      ...layout
    }),
    prop('Translation', 'vec2', 'Moves the element from its place, without pushing others away.', {
      ...transform,
      animatable: true
    }),
    prop('Rotation', 'float', 'Turns the element clockwise, in degrees.', {
      ...transform,
      animatable: true
    }),
    prop('Scale', 'vec2', 'Enlarges or shrinks the element, without pushing others away.', {
      ...transform,
      animatable: true
    }),
    prop(
      'Pivot',
      'vec2',
      'Point that stays in place when the element is turned or scaled: 0, 0 is the top left corner, 1, 1 the bottom right one.',
      {
        ...transform
      }
    ),
    style(
      'ShowEffect',
      'string',
      'How the element appears and goes away with all that is in it, when the interface opens and closes or a script shows and hides it. Fade stays in its place, the From values slide it in from that side, Zoom lets it grow. All of them fade it as well.',
      { ...transition, values: ['none', 'fade', 'fromLeft', 'fromRight', 'fromTop', 'fromBottom', 'zoom'] }
    ),
    style('ShowDuration', 'float', 'Seconds the element takes to appear, and to go away.', {
      ...transition,
      minValue: 0
    }),
    style(
      'ShowDelay',
      'float',
      'Seconds before the element begins to appear. Give the entries of a menu rising ones to bring them in one by one.',
      { ...transition, minValue: 0 }
    ),
    style('ShowDistance', 'float', 'How far the element slides with the From effects.', {
      ...transition,
      minValue: 0
    })
  ];
}

function getContainerProps(): PropertyAccessor[] {
  return [
    prop('Clipping', 'bool', 'Cuts off what sticks out of the element.', { group: 'Layout' }),
    prop(
      'FocusEdge',
      'string',
      'Where keys and gamepads go at the last element: Leave goes on to what is outside, Stop stays, Wrap starts again on the other side.',
      { group: 'Input', values: ['leave', 'stop', 'wrap'] }
    )
  ];
}

function getBindingProps(): PropertyAccessor[] {
  return [
    prop('Property', 'string', 'The property of the element, such as text, value, visible or enabled.'),
    prop(
      'Source',
      'string',
      'Name in the data between braces, such as {hp}, {player.name}, or {!alive} for the opposite. With text around it the property gets the whole text: Gold: {gold}.'
    ),
    prop(
      'TwoWay',
      'bool',
      'What the player changes is written to the data as well, for the value of sliders, toggles and text fields.'
    )
  ];
}

function getInstanceProps(): PropertyAccessor[] {
  return [
    prop(
      'Source',
      'asset',
      'The interface to show here, a .zui file. Change that file to change all places it is shown at.',
      { mimeTypes: [mimeTypeOf('.zui')] }
    ),
    prop(
      'FitContent',
      'bool',
      'As large as what is in it, instead of the size of the screen the interface is made for.',
      { group: 'Layout' }
    ),
    ...getContainerProps()
  ];
}

function getPanelProps(): PropertyAccessor[] {
  return [
    ...getContainerProps(),
    hiddenIf(
      prop(
        'ItemSource',
        'asset',
        'Shows a list with this interface, a .zui file, for each item. The list comes from the data: bind items to it.',
        { group: 'Data', mimeTypes: [mimeTypeOf('.zui')] }
      ),
      // In these the entries would cover one another
      (panel: UIPanel) => (panel instanceof UIOverlay || panel instanceof UICanvas) && !panel.itemSource
    ),
    hiddenIf(
      prop('PreviewItems', 'int', 'How many empty entries of the list are shown in the editor.', {
        group: 'Data',
        minValue: 0,
        maxValue: 100
      }),
      (panel: UIPanel) => !panel.itemSource
    ),
    {
      name: 'Children',
      description: 'Elements in this one, drawn in this order.',
      type: 'object_array',
      phase: 1,
      options: { objectTypes: [UIElement] },
      isHidden: () => true,
      get(this: UIPanel, value) {
        value.object = this.children.filter(({ _itemIndex }) => _itemIndex < 0);
      },
      set(this: UIPanel, value) {
        const children = value.object.filter((child): child is UIElement => child instanceof UIElement);
        for (const child of [...this.children]) {
          if (!children.includes(child) && child._itemIndex < 0) {
            child.dispose();
          }
        }
        children.forEach((child, i) => {
          if (this.children[i] !== child) {
            this.insertChild(child, i);
          }
        });
      }
    } satisfies AnyAccessor as PropertyAccessor<any>
  ];
}

const imageProps = () => [
  style(
    'ImageMode',
    'string',
    'Stretch deforms the image to the size of the element. Slice keeps its borders and corners in shape, and is what images with borders in an atlas do when this is not set. Tile repeats it. Contain fits all of it in, Cover fills the element and cuts the rest.',
    {
      group: 'Image',
      values: IMAGE_MODES
    }
  ),
  style(
    'Slice',
    'vec4',
    'Borders of the image that keep their width in the Slice mode, in pixels of the image: left, top, right, bottom. Those given in the image atlas when not set.',
    {
      group: 'Image',
      minValue: 0
    }
  ),
  style(
    'ImageScale',
    'float',
    'Size of the image pixels in the Slice and Tile modes. Lower it to use a sharper image at the same size.',
    {
      group: 'Image',
      minValue: 0.01
    }
  ),
  style('CornerRadius', 'vec4', 'Rounds the corners: top left, top right, bottom right, bottom left.', {
    minValue: 0
  })
];

function getBoxProps(): PropertyAccessor[] {
  return [
    style('Color', 'rgba', 'Color of the rectangle, or tint of its image: white leaves it as it is.', {
      animatable: true
    }),
    style('Image', 'asset', 'Image that fills the rectangle, or an image atlas it is in.', {
      group: 'Image',
      mimeTypes: IMAGE_TYPES
    }),
    imageRegion('Image', 'The image of the atlas to show. All of the atlas when empty.'),
    ...imageProps(),
    style('BorderWidth', 'float', 'Width of the line around the rectangle, drawn inside of it.', {
      minValue: 0
    }),
    style('BorderColor', 'rgba', 'Color of the line around the rectangle.')
  ];
}

function getControlProps(): PropertyAccessor[] {
  const states = { group: 'States' };
  const image = { ...states, mimeTypes: IMAGE_TYPES };
  const stateRegion = (name: string) =>
    imageRegion(name, 'The image of the atlas to show in this state. The normal one when not set.', 'States');
  return [
    style(
      'HoverColor',
      'rgba',
      'Color under the mouse. When not set, a little lighter than the normal one, unless there is an image for this state.',
      states
    ),
    style(
      'PressedColor',
      'rgba',
      'Color while pressed. When not set, darker than the normal one, unless there is an image for this state.',
      states
    ),
    style(
      'FocusedColor',
      'rgba',
      'Color while chosen with keys or a gamepad. The hover color when not set.',
      states
    ),
    style('DisabledColor', 'rgba', 'Color while not enabled. The normal one when not set.', states),
    style('HoverImage', 'asset', 'Image under the mouse. The normal one when not set.', image),
    stateRegion('HoverImage'),
    style('PressedImage', 'asset', 'Image while pressed. The normal one when not set.', image),
    stateRegion('PressedImage'),
    style(
      'FocusedImage',
      'asset',
      'Image while chosen with keys or a gamepad. The normal one when not set.',
      image
    ),
    stateRegion('FocusedImage'),
    style('DisabledImage', 'asset', 'Image while not enabled. The normal one when not set.', image),
    stateRegion('DisabledImage'),
    style(
      'FocusedBorderColor',
      'rgba',
      'Color of the line around the element while chosen with keys or a gamepad.',
      states
    ),
    style(
      'FocusedBorderWidth',
      'float',
      'Width of the line around the element while chosen with keys or a gamepad.',
      {
        ...states,
        minValue: 0
      }
    ),
    style('DisabledOpacity', 'float', 'How visible the element with its content is while not enabled.', {
      ...states,
      minValue: 0,
      maxValue: 1
    }),
    style(
      'TransitionTime',
      'float',
      'Seconds the colors take to blend when the state changes, 0 to switch at once.',
      {
        ...states,
        minValue: 0
      }
    ),
    ...hoverSound(),
    ...sound('Pressed', 'Heard as soon as it is pressed, also when it is not clicked in the end.')
  ];
}

function getImageProps(): PropertyAccessor[] {
  return [
    style(
      'Image',
      'asset',
      'The image, or an image atlas it is in. Without one, a plain rectangle is shown.',
      {
        group: 'Image',
        mimeTypes: IMAGE_TYPES
      }
    ),
    imageRegion('Image', 'The image of the atlas to show. All of the atlas when empty.'),
    style('Color', 'rgba', 'Tint of the image, white leaves it as it is.', { animatable: true }),
    ...imageProps(),
    prop('UvRect', 'vec4', 'Part of the image to show: left, top, right, bottom, from 0 to 1.', {
      group: 'Image'
    }),
    prop('FillAmount', 'float', 'How much of the image is uncovered, for bars and cooldowns.', {
      group: 'Fill',
      minValue: 0,
      maxValue: 1,
      animatable: true
    }),
    prop(
      'FillDirection',
      'string',
      'The way the image is uncovered. Radial goes around clockwise from the top.',
      {
        group: 'Fill',
        values: ['right', 'left', 'down', 'up', 'radial']
      }
    )
  ];
}

function getTextProps(): PropertyAccessor[] {
  const font = { group: 'Font' };
  const paragraph = { group: 'Paragraph' };
  const effects = { group: 'Effects' };
  return [
    unlessKeyed(prop('Text', 'string', 'The text to show.', { multiline: true }), 'textKey'),
    prop(
      'TextKey',
      'string',
      'Name of the text in the language files, for a text that is different in each language.',
      { suggestions: getTextKeys }
    ),
    style('Color', 'rgba', 'Color of the text.', { animatable: true }),
    style('FontSize', 'float', 'Height of a line of text, about.', { ...font, minValue: 1 }),
    style(
      'Font',
      'asset',
      'Font file. The font of the document or the project, or that of the system, when not set.',
      {
        ...font,
        mimeTypes: FONT_TYPES
      }
    ),
    style(
      'FontFamily',
      'string',
      'System font to use, as in CSS, where there is no font file or it lacks a character.',
      font
    ),
    style('FontWeight', 'int', 'Thickness of the system font: 400 is regular, 700 is bold.', {
      ...font,
      minValue: 100,
      maxValue: 900
    }),
    style('Italic', 'bool', 'Slants the system font.', font),
    style('Align', 'string', 'Puts the lines at the left, in the middle or at the right.', {
      ...paragraph,
      values: ['left', 'center', 'right']
    }),
    style('VerticalAlign', 'string', 'Puts the text at the top, in the middle or at the bottom.', {
      ...paragraph,
      values: ['top', 'center', 'bottom']
    }),
    style('Wrap', 'bool', 'Starts a new line where the text gets too wide.', paragraph),
    style(
      'Overflow',
      'string',
      'Text that does not fit sticks out, ends with an ellipsis, or is made smaller.',
      {
        ...paragraph,
        values: ['visible', 'ellipsis', 'shrink']
      }
    ),
    style('MinFontSize', 'float', 'Text that shrinks to fit gets no smaller than this.', {
      ...paragraph,
      minValue: 1
    }),
    style('MaxLines', 'int', 'Cuts the text after this many lines, 0 for no limit.', {
      ...paragraph,
      minValue: 0
    }),
    style('LineHeight', 'float', 'Distance between lines, 1 is that of the font.', {
      ...paragraph,
      minValue: 0.1
    }),
    style('LetterSpacing', 'float', 'Moves the characters apart, or together when negative.', paragraph),
    style(
      'OutlineWidth',
      'float',
      'Width of the outline around the characters, up to an eighth of the font size.',
      {
        ...effects,
        minValue: 0
      }
    ),
    style('OutlineColor', 'rgba', 'Color of the outline around the characters.', effects),
    style('ShadowColor', 'rgba', 'Color of the shadow, none when fully transparent.', effects),
    style('ShadowOffset', 'vec2', 'How far the shadow falls to the right and down.', effects)
  ];
}

function getProgressBarProps(): PropertyAccessor[] {
  const fill = { group: 'Fill' };
  return [
    prop('Value', 'float', 'How full the bar is, between Min and Max.', { ...fill, animatable: true }),
    prop('Min', 'float', 'The value at which the bar is empty.', fill),
    prop('Max', 'float', 'The value at which the bar is full.', fill),
    prop('Direction', 'string', 'The way the bar fills up.', {
      ...fill,
      values: ['right', 'left', 'down', 'up']
    }),
    style('FillColor', 'rgba', 'Color of the full part, or tint of its image.', {
      ...fill,
      animatable: true
    }),
    style('FillImage', 'asset', 'Image of the full part, uncovered as the bar fills up.', {
      ...fill,
      mimeTypes: IMAGE_TYPES
    }),
    imageRegion(
      'FillImage',
      'The image of the atlas for the full part. The atlas can be that of Image.',
      'Fill'
    ),
    style('FillPadding', 'vec4', 'Gap between the bar and the full part: left, top, right, bottom.', fill)
  ];
}

function getVirtualStickProps(): PropertyAccessor[] {
  const thumb = { group: 'Thumb' };
  return [
    prop('Stick', 'string', 'The stick of a gamepad it stands for: LS is the left one, RS the right one.', {
      values: ['LS', 'RS']
    }),
    prop(
      'Floating',
      'bool',
      'The stick comes to where the finger is put down in the element. When off, it stays in its place.'
    ),
    prop(
      'RestPosition',
      'vec2',
      'Where in the element the stick is while nobody uses it: 0, 0 is the upper left corner, 1, 1 the lower right one.',
      { minValue: 0, maxValue: 1 }
    ),
    style('BaseSize', 'float', 'Diameter of the circle the thumb moves in.', { minValue: 0 }),
    style(
      'IdleOpacity',
      'float',
      'How much of the stick is seen while nobody uses it. It is fully there under a finger.',
      { minValue: 0, maxValue: 1 }
    ),
    style('ThumbSize', 'float', 'Diameter of the thumb.', { ...thumb, minValue: 0 }),
    style('ThumbColor', 'rgba', 'Color of the thumb, or tint of its image.', thumb),
    style('ThumbImage', 'asset', 'Image of the thumb.', { ...thumb, mimeTypes: IMAGE_TYPES }),
    imageRegion(
      'ThumbImage',
      'The image of the atlas for the thumb. The atlas can be that of Image.',
      'Thumb'
    ),
    style('ThumbRadius', 'vec4', 'Rounds the corners of the thumb, which is a circle when not set.', {
      ...thumb,
      minValue: 0
    })
  ];
}

function getToggleProps(): PropertyAccessor[] {
  const mark = { group: 'Mark' };
  return [
    prop('Value', 'bool', 'Whether it is on.'),
    prop(
      'Kind',
      'string',
      'Checkbox has a check mark, Radio a dot, Switch a knob that slides to the other side. Button stays down, for tabs.',
      { values: ['checkbox', 'radio', 'switch', 'button'] }
    ),
    prop('Group', 'string', 'Of all toggles with the same group, only one is on. For one choice of several.'),
    style('OnColor', 'rgba', 'Color while it is on.', { group: 'States' }),
    style('OnImage', 'asset', 'Image while it is on. That of the other states when not set.', {
      group: 'States',
      mimeTypes: IMAGE_TYPES
    }),
    imageRegion(
      'OnImage',
      'The image of the atlas while it is on. The atlas can be that of Image.',
      'States'
    ),
    style('MarkColor', 'rgba', 'Color of the check mark, the dot or the knob.', mark),
    style('MarkImage', 'asset', 'Image in place of the check mark, the dot or the knob.', {
      ...mark,
      mimeTypes: IMAGE_TYPES
    }),
    imageRegion('MarkImage', 'The image of the atlas for the mark. The atlas can be that of Image.', 'Mark'),
    style('MarkSize', 'vec2', 'Width and height of the box, the circle or the switch.', {
      ...mark,
      minValue: 0
    }),
    style('MarkSpacing', 'float', 'Gap between the box and the text beside it.', { ...mark, minValue: 0 }),
    ...sound('On', 'Heard when the player switches it on.'),
    ...sound('Off', 'Heard when the player switches it off.')
  ];
}

function getSliderProps(): PropertyAccessor[] {
  const thumb = { group: 'Thumb' };
  const states = { group: 'States' };
  return [
    prop('Step', 'float', 'The thumb jumps between values this far apart, 0 to stop anywhere.', {
      group: 'Fill',
      minValue: 0
    }),
    prop(
      'KeyStep',
      'float',
      'How far one press of a key or push of the stick goes. 0 for the step, or a 20th of the bar without one.',
      { group: 'Fill', minValue: 0 }
    ),
    style('BarThickness', 'float', 'Thickness of the bar behind the thumb, 0 to fill the element.', {
      minValue: 0
    }),
    style('ThumbSize', 'vec2', 'Width and height of the thumb.', { ...thumb, minValue: 0 }),
    style('ThumbColor', 'rgba', 'Color of the thumb, or tint of its image.', thumb),
    style(
      'ThumbHoverColor',
      'rgba',
      'Color of the thumb under the mouse. A little lighter when not set.',
      thumb
    ),
    style('ThumbPressedColor', 'rgba', 'Color of the thumb while dragged. Darker when not set.', thumb),
    style('ThumbImage', 'asset', 'Image of the thumb.', { ...thumb, mimeTypes: IMAGE_TYPES }),
    imageRegion(
      'ThumbImage',
      'The image of the atlas for the thumb. The atlas can be that of Image.',
      'Thumb'
    ),
    style('ThumbRadius', 'vec4', 'Rounds the corners of the thumb, which is a circle when not set.', {
      ...thumb,
      minValue: 0
    }),
    style(
      'FocusedBorderColor',
      'rgba',
      'Color of the line around the thumb while chosen with keys or a gamepad.',
      states
    ),
    style(
      'FocusedBorderWidth',
      'float',
      'Width of the line around the thumb while chosen with keys or a gamepad.',
      { ...states, minValue: 0 }
    ),
    style('DisabledOpacity', 'float', 'How visible the slider is while not enabled.', {
      ...states,
      minValue: 0,
      maxValue: 1
    }),
    ...hoverSound(),
    ...sound(
      'Change',
      'Heard once when the player lets go of the thumb at another value, and with each step made with keys.'
    )
  ];
}

function getTextInputProps(): PropertyAccessor[] {
  const font = { group: 'Font' };
  const text = { group: 'Text' };
  return [
    prop('Value', 'string', 'The text in the field.'),
    unlessKeyed(
      prop('Placeholder', 'string', 'Faint text that is shown while the field is empty.'),
      'placeholderKey'
    ),
    prop(
      'PlaceholderKey',
      'string',
      'Name of that text in the language files, when it is different in each language.',
      { suggestions: getTextKeys }
    ),
    prop(
      'Kind',
      'string',
      'What is typed. Password shows dots, Number and Decimal only take digits, and phones show a keyboard that suits it.',
      { values: ['text', 'password', 'number', 'decimal', 'email', 'url', 'tel', 'search'] }
    ),
    prop('Multiline', 'bool', 'The text can have several lines, and Enter starts a new one.'),
    prop('MaxLength', 'int', 'No more characters than this can be typed, 0 for no limit.', { minValue: 0 }),
    style('TextColor', 'rgba', 'Color of the text.', text),
    style('PlaceholderColor', 'rgba', 'Color of the text shown while the field is empty.', text),
    style('SelectionColor', 'rgba', 'Color behind the characters that are selected.', text),
    style('CaretColor', 'rgba', 'Color of the text cursor. That of the text when not set.', text),
    style('CaretWidth', 'float', 'Width of the text cursor.', { ...text, minValue: 0.5 }),
    style('TextPadding', 'vec4', 'Free space around the text: left, top, right, bottom.', text),
    style('Align', 'string', 'Puts the text at the left, in the middle or at the right.', {
      ...text,
      values: ['left', 'center', 'right']
    }),
    style('FontSize', 'float', 'Height of a line of text, about.', { ...font, minValue: 1 }),
    style(
      'Font',
      'asset',
      'Font file. The font of the document or the project, or that of the system, when not set.',
      { ...font, mimeTypes: FONT_TYPES }
    ),
    style(
      'FontFamily',
      'string',
      'System font to use, as in CSS, where there is no font file or it lacks a character.',
      font
    ),
    style('FontWeight', 'int', 'Thickness of the system font: 400 is regular, 700 is bold.', {
      ...font,
      minValue: 100,
      maxValue: 900
    })
  ];
}

function getScrollViewProps(): PropertyAccessor[] {
  const bar = { group: 'Scroll Bar' };
  return [
    prop('Horizontal', 'bool', 'The content is side by side and moves sideways, instead of up and down.', {
      group: 'Layout'
    }),
    prop('TouchScrolling', 'bool', 'The content can be dragged with a finger, and glides on when let go.', {
      group: 'Input'
    }),
    prop('Bar', 'string', 'Auto shows the scroll bar when there is more than fits in the view.', {
      ...bar,
      values: ['auto', 'always', 'never']
    }),
    style('BarThickness', 'float', 'Width of the scroll bar.', { ...bar, minValue: 0 }),
    style('BarSpacing', 'float', 'Gap between the content and the scroll bar.', { ...bar, minValue: 0 }),
    style('BarColor', 'rgba', 'Color of the part that moves.', bar),
    style('TrackColor', 'rgba', 'Color behind the part that moves.', bar),
    style('BarRadius', 'vec4', 'Rounds the corners of the scroll bar.', { ...bar, minValue: 0 })
  ];
}

function getGridProps(): PropertyAccessor[] {
  const layout = { group: 'Layout' };
  return [
    prop('Columns', 'int', 'Elements go from left to right and start a new row after this many.', {
      ...layout,
      minValue: 0
    }),
    numberList(
      'ColumnFill',
      'Shares of the width left over, one for each column, such as 0, 1. 0 is as narrow as the content, and a single 1 makes all columns equally wide.',
      layout
    ),
    numberList(
      'RowFill',
      'Shares of the height left over, one for each row. 0 is as low as the content, and a single 1 makes all rows equally high.',
      layout
    ),
    prop('ColumnSpacing', 'float', 'Free space between the columns.', layout),
    prop('RowSpacing', 'float', 'Free space between the rows.', layout)
  ];
}

function getSafeAreaProps(): PropertyAccessor[] {
  const layout = { group: 'Layout' };
  return [
    prop('PadLeft', 'bool', 'Keeps clear of a notch or rounded corners at the left edge.', layout),
    prop('PadTop', 'bool', 'Keeps clear of a notch or rounded corners at the upper edge.', layout),
    prop('PadRight', 'bool', 'Keeps clear of a notch or rounded corners at the right edge.', layout),
    prop('PadBottom', 'bool', 'Keeps clear of the bar or rounded corners at the lower edge.', layout)
  ];
}

function getNodeSlotProps(): PropertyAccessor[] {
  return [
    {
      name: 'Node',
      type: 'string',
      description:
        'Name of the node of the scene that the element follows on the screen. It is only seen in the game, while there is such a node. Scripts can set the node itself.',
      default: '',
      get(this: UINodeSlot, value) {
        value.str[0] = typeof this.node === 'string' ? this.node : this.node.name;
      },
      set(this: UINodeSlot, value) {
        this.node = value.str[0];
      }
    } satisfies AnyAccessor as PropertyAccessor<any>,
    prop(
      'Offset',
      'vec3',
      'Distance from the node to the place of the element, in units of the world: 0, 2, 0 is above the head of a character.'
    ),
    prop(
      'Alignment',
      'vec2',
      'Point of the element that is put there: 0.5, 1 is the middle of its lower side, 0.5, 0.5 its center.'
    ),
    prop('MaxDistance', 'float', 'Farther from the camera than this it is not seen, 0 for no limit.', {
      minValue: 0
    })
  ];
}

function getCanvasSlotProps(): PropertyAccessor[] {
  return [
    prop(
      'AnchorMin',
      'vec2',
      'Point of the canvas the left and top sides follow: 0, 0 is the top left corner, 1, 1 the bottom right one.',
      {}
    ),
    prop(
      'AnchorMax',
      'vec2',
      'Point the right and bottom sides follow. The element stretches with the canvas where it differs from AnchorMin.',
      {}
    ),
    prop(
      'Offsets',
      'vec4',
      'X, Y, width and height. Where the anchors differ, distances from them to the left, top, right and bottom sides instead.',
      {}
    ),
    prop('Alignment', 'vec2', 'Point of the element that is put at X, Y: 0.5, 0.5 is its center.', {}),
    prop('AutoSize', 'bool', 'As large as the content, instead of the width and height given.'),
    prop('ZOrder', 'int', 'Elements with a higher value cover those with a lower one.')
  ];
}

function getOverlaySlotProps(): PropertyAccessor[] {
  return [
    prop('Padding', 'vec4', 'Free space around the element: left, top, right, bottom.'),
    prop('HAlign', 'string', 'Place from left to right in the space there is. Fill takes all of it.', {
      values: ALIGNMENTS
    }),
    prop('VAlign', 'string', 'Place from top to bottom in the space there is. Fill takes all of it.', {
      values: ALIGNMENTS
    })
  ];
}

function getDocumentProps(): PropertyAccessor[] {
  const screen = { group: 'Screen' };
  return [
    prop('DesignWidth', 'int', 'Screen width the interface is made for. It is scaled for other screens.', {
      ...screen,
      minValue: 1
    }),
    prop('DesignHeight', 'int', 'Screen height the interface is made for. It is scaled for other screens.', {
      ...screen,
      minValue: 1
    }),
    prop(
      'ScaleMode',
      'string',
      'What the size follows. ScaleToFit always keeps the design area on the screen, None keeps the size in pixels.',
      {
        ...screen,
        values: ['scaleToFit', 'shortestSide', 'longestSide', 'horizontal', 'vertical', 'none']
      }
    ),
    prop('Modal', 'bool', 'While it is open, the game and what is below get no input. For menus.'),
    prop('ZOrder', 'int', 'Documents with a higher value cover those with a lower one.'),
    prop('DefaultFocus', 'string', 'Name of the element that keys and gamepads choose first.'),
    prop(
      'Theme',
      'asset',
      'How elements look where they do not set it themselves, a .ztheme file. That of the project when not set.',
      { mimeTypes: [mimeTypeOf(UI_THEME_EXTENSION)] }
    ),
    prop('Font', 'asset', 'Font file for text that has none of its own.', { mimeTypes: FONT_TYPES }),
    prop('FontFamily', 'string', 'System font for text that has none of its own, as in CSS.'),
    {
      name: 'Scripts',
      description: 'Scripts attached to the document when it is opened.',
      type: 'object_array',
      options: { objectTypes: [ScriptAttachment], elementLabel: 'Script' },
      isNullable: () => false,
      get(this: UIDocument, value) {
        value.object = [...this.scripts];
      },
      set(this: UIDocument, value) {
        this.scripts = (value.object as ScriptAttachment[]) ?? [];
      },
      create: () => new ScriptAttachment(),
      add(this: UIDocument, value, index) {
        const scripts = [...this.scripts];
        scripts.splice(
          index ?? scripts.length,
          0,
          (value.object?.[0] as ScriptAttachment) ?? new ScriptAttachment()
        );
        this.scripts = scripts;
      },
      delete(this: UIDocument, index) {
        this.scripts = this.scripts.filter((_, i) => i !== index);
      }
    } satisfies AnyAccessor as PropertyAccessor<any>,
    {
      name: 'Root',
      description: 'The element everything is in. It covers the whole screen.',
      type: 'object',
      phase: 1,
      options: { objectTypes: [UIElement] },
      isHidden: () => true,
      get(this: UIDocument, value) {
        value.object[0] = this.root;
      },
      set(this: UIDocument, value) {
        const root = value.object[0] as Nullable<object>;
        if (root instanceof UIElement) {
          this.root = root;
        }
      }
    } satisfies AnyAccessor as PropertyAccessor<any>
  ];
}

/** A theme has the properties of a document that say something about how it looks, and its samples */
function getThemeProps(): PropertyAccessor[] {
  const names = ['DesignWidth', 'DesignHeight', 'Font', 'FontFamily', 'Root'];
  return getDocumentProps().filter(({ name }) => names.includes(name));
}

/** What documents are made with */
type UIDocumentContext = {
  /** See {@link UIDocument.designMode} */
  designMode?: boolean;
  /** The file it is in, which has to be known before what is in it is loaded */
  path?: string;
};

function setPath<T extends UIDocument>(document: T, ctx?: UIDocumentContext) {
  if (ctx?.path) {
    getEngine().resourceManager.setAssetId(document, ctx.path);
  }
  return document;
}

const SLOT_CLASSES = new Set<unknown>([UICanvasSlot, UIOverlaySlot, UIStackSlot, UIGridSlot, UINodeSlot]);

/** @internal */
export function getUIClasses(): SerializableClass[] {
  const define = (
    ctor: unknown,
    name: string,
    parent: unknown,
    getProps: () => PropertyAccessor[] = () => []
  ): SerializableClass => ({
    ctor: ctor as GenericConstructor,
    name,
    parent: (parent ?? undefined) as GenericConstructor | undefined,
    // Shown under the name of the container
    noTitle: SLOT_CLASSES.has(ctor),
    getProps
  });
  return [
    {
      ...define(UIDocument, 'UIDocument', null, getDocumentProps),
      createFunc: (ctx?: UIDocumentContext) => ({
        obj: setPath(new UIDocument(null, !!ctx?.designMode), ctx)
      })
    },
    {
      ...define(UITheme, 'UITheme', null, getThemeProps),
      createFunc: (ctx?: UIDocumentContext) => ({
        obj: setPath(new UITheme(null, ctx?.designMode ?? true), ctx)
      })
    },
    define(UIBinding, 'UIBinding', null, getBindingProps),
    define(UIElement, 'UIElement', null, getElementProps),
    define(UIPanel, 'UIPanel', UIElement, getPanelProps),
    // What is in it belongs to the other file
    define(UIInstance, 'UIInstance', UIElement, getInstanceProps),
    define(UICanvas, 'UICanvas', UIPanel),
    define(UISafeArea, 'UISafeArea', UICanvas, getSafeAreaProps),
    define(UITouchControls, 'UITouchControls', UISafeArea),
    define(UINodeLayer, 'UINodeLayer', UIPanel),
    define(UIOverlay, 'UIOverlay', UIPanel),
    define(UIStack, 'UIStack', UIPanel, () => [
      prop('Spacing', 'float', 'Free space between the elements.', { group: 'Layout' })
    ]),
    define(UIHBox, 'UIHBox', UIStack),
    define(UIVBox, 'UIVBox', UIStack),
    define(UIScrollView, 'UIScrollView', UIStack, getScrollViewProps),
    define(UIGrid, 'UIGrid', UIPanel, getGridProps),
    define(UIBox, 'UIBox', UIOverlay, getBoxProps),
    define(UIControl, 'UIControl', UIBox, getControlProps),
    define(UIButton, 'UIButton', UIControl, () => [
      prop(
        'PadButton',
        'string',
        'Button of a gamepad that is held while a finger is on this one, for playing on a touch screen: whatever the game does with that button works with this one.',
        { group: 'Input', values: ['', ...Object.keys(GamepadButtons)] }
      ),
      ...sound('Click', 'Heard when it is clicked.')
    ]),
    define(UIVirtualStick, 'UIVirtualStick', UIBox, getVirtualStickProps),
    define(UIToggle, 'UIToggle', UIControl, getToggleProps),
    define(UITextInput, 'UITextInput', UIControl, getTextInputProps),
    define(UIProgressBar, 'UIProgressBar', UIBox, getProgressBarProps),
    define(UISlider, 'UISlider', UIProgressBar, getSliderProps),
    define(UIImage, 'UIImage', UIElement, getImageProps),
    define(UIText, 'UIText', UIElement, getTextProps),
    define(UICanvasSlot, 'UICanvasSlot', null, getCanvasSlotProps),
    define(UINodeSlot, 'UINodeSlot', null, getNodeSlotProps),
    define(UIOverlaySlot, 'UIOverlaySlot', null, getOverlaySlotProps),
    define(UIStackSlot, 'UIStackSlot', UIOverlaySlot, () => [
      prop(
        'Fill',
        'float',
        'Share of the space left over that the element takes, relative to the others. 0 keeps it as small as its content.',
        {
          minValue: 0
        }
      )
    ]),
    define(UIGridSlot, 'UIGridSlot', UIOverlaySlot, () => [
      prop('Column', 'int', 'Column the element is in, counted from 0. -1 for the next free one.', {
        minValue: -1
      }),
      prop('Row', 'int', 'Row the element is in, counted from 0. -1 for the next free one.', {
        minValue: -1
      }),
      prop('ColumnSpan', 'int', 'Number of columns the element covers.', { minValue: 1 }),
      prop('RowSpan', 'int', 'Number of rows the element covers.', { minValue: 1 })
    ]),
    define(UIScriptSlot, 'UIScriptSlot', null, () => [
      {
        name: 'Config',
        description: 'Values of the properties the container has for the element.',
        type: 'object',
        default: null,
        options: { objectTypes: [JSONData] },
        get(this: UIScriptSlot, value) {
          value.object[0] = new JSONData(null, this.config);
        },
        set(this: UIScriptSlot, value) {
          const data = value.object[0];
          this.config = ((data instanceof JSONData ? data.data : data) ?? {}) as Record<string, unknown>;
        }
      } satisfies AnyAccessor as PropertyAccessor<any>
    ])
  ];
}
