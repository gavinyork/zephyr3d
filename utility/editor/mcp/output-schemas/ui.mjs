// Output schemas of the user interface tools.

import { any, arr, bool, enumOf, image, int, map, obj, result, str, vec } from './schema.mjs';

const ISSUES = {
  issues: arr(
    obj({
      kind: enumOf(
        [
          'outside',
          'truncated',
          'overflow',
          'unsafe',
          'overlap',
          'empty',
          'small',
          'missing_asset',
          'missing_region',
          'missing_cue',
          'missing_element',
          'missing_style',
          'duplicate_style',
          'not_loaded',
          'duplicate_pad',
          'bad_binding',
          'missing_text',
          'untranslated',
          'bad_text'
        ],
        'What kind of problem it is'
      ),
      element: str('Path of the element'),
      name: str('Name of the element'),
      message: str('What is wrong, in units of the document unless it says pixels'),
      sizes: arr(vec('[width, height] in pixels'), 'Screens it happens on'),
      languages: arr(str('Language'), 'Languages it happens in')
    }),
    'What is likely to be wrong with the layout'
  ),
  issues_total: int('All issues, when more were found than are listed')
};

const STYLES = {
  styles: arr(
    obj({
      class: str('Class name'),
      names: arr(str('Style name'), 'Style names, empty for the look of all elements of the class')
    }),
    'What a theme has a look for, by class'
  )
};

const SAVED = {
  saved: bool('Whether the file was written. Not when the user has changes of their own that are not saved.'),
  note: str('Why the file was not written')
};

const property = obj({
  name: str('Name of the property'),
  type: str('Type of the value; asset is the path of a file'),
  description: str('What it does'),
  default: any('Value when it is not set'),
  values: arr(any('Value'), 'The values it can have'),
  min: any('Smallest value'),
  max: any('Largest value'),
  resettable: bool('Whether null returns it to its default')
});

const ELEMENT = {
  path: str('Path of the element in the tree, such as /0/2: the indices from the root'),
  class: str('Class of the element, the path of the script for those of the project'),
  name: str('Name of the element'),
  properties: map(any('Value'), 'Properties that are not at their defaults'),
  bindings: map(
    any('The source, or { source, twoWay } if changes of the player are written back'),
    'What its properties are bound to'
  ),
  slot: map(any('Value'), 'How the container places it, where not at the defaults'),
  rect: vec('[x, y, width, height] on the design screen, in units of the document'),
  children: arr(any('An element like this one'), 'What is in it'),
  child_count: int('Elements in it, when depth left them out')
};

const ATLAS = {
  path: str('Path of the .zatlas file'),
  image: str('Path of the image the regions are in'),
  image_size: vec('[width, height] of the image in pixels'),
  region_count: int('How many regions there are'),
  pack: obj(
    {
      sources: arr(str('Path of an image or a directory')),
      padding: int('Free pixels between the pictures'),
      trim: bool('Whether transparent edges were cut off'),
      max_size: int('Largest width and height of the image')
    },
    'How the image was packed, if it was'
  ),
  sources_changed: bool('Whether images were changed since they were packed, as far as it is known'),
  regions: arr(
    obj({
      name: str('Name of the region'),
      rect: vec('[x, y, width, height] in the image, in pixels'),
      size: vec('[width, height] of the picture with the edges that were cut off'),
      border: vec('[left, top, right, bottom] in pixels that keep their size when it is stretched'),
      pivot: vec('[x, y] as a fraction of the size'),
      trim: vec('[left, top, right, bottom] of the edges that were cut off, in pixels')
    }),
    'Regions: all, those asked for, or those the edits were about'
  ),
  regions_listed: int('How many are listed, when there are more')
};

const LANGUAGES = {
  languages: arr(
    obj({
      language: str('Such as en or zh-CN'),
      name: str('What those who speak it call it'),
      file: str('Path of its .zlang file'),
      default: bool('Whether it is shown where another one has no text'),
      untranslated: int('Texts it does not have'),
      font: str('Font file for characters the fonts of the interfaces do not have'),
      font_family: str('Fonts of the system for them'),
      assets: map(str('File to use instead'), 'Files that are different in this language, by path')
    }),
    'The languages of the project, the default one first'
  ),
  text_count: int('Texts of the project')
};

const LANGUAGE_ISSUES = {
  issues: arr(
    obj({ key: str('Key of the text'), language: str('Language'), message: str('What is wrong') }),
    'Sentences that can not be read, or that have other values than in the default language'
  ),
  issues_total: int('All issues, when more were found than are listed')
};

export default {
  ui_create: result({
    path: str('Path of the file'),
    replaced: bool('Whether there was a file before'),
    element_count: int('Elements in the document, the root included'),
    next: str('How to show it'),
    ...STYLES,
    ...ISSUES
  }),
  ui_get_tree: result({
    path: str('Path of the file'),
    document: map(any('Value'), 'Properties of the document'),
    theme: str('The theme it has, its own or that of the project'),
    ...STYLES,
    root: obj(ELEMENT, 'The element asked for with what is in it, the root by default'),
    unsaved_changes: bool('Whether the document has changes that are not in the file yet'),
    selected: arr(str('Path of an element'), 'Elements the user has selected in the editor window')
  }),
  ui_edit: result({
    path: str('Path of the file'),
    applied: int('Edits made'),
    elements: arr(
      obj({ name: ELEMENT.name, path: ELEMENT.path, class: ELEMENT.class, rect: ELEMENT.rect }),
      'Elements that were added, set or moved, with where they are now'
    ),
    ...SAVED,
    ...ISSUES
  }),
  ui_undo: result({
    path: str('Path of the file'),
    undone: arr(
      obj({ desc: str('What was done'), origin: str('user or agent') }),
      'Steps undone, the latest first'
    ),
    redone: arr(
      obj({ desc: str('What was done'), origin: str('user or agent') }),
      'Steps redone, the earliest first'
    ),
    can_undo: bool('Whether there is more to undo'),
    can_redo: bool('Whether there is something to redo'),
    ...SAVED
  }),
  ui_get_classes: result({
    classes: arr(
      obj({
        name: str('Class name'),
        description: str('What it is for, in the list of all classes'),
        container: bool('Whether it can hold other elements'),
        script: str('Script that defines it'),
        properties: arr(property, 'Its properties'),
        slot: arr(property, 'What it has for each element in it')
      }),
      'The classes'
    ),
    project_classes: arr(
      obj({ name: str('Path of the script, used as the class'), err: str('Why it can not be used') }),
      'Classes defined by scripts of the project'
    ),
    anchors: arr(str('Name'), 'Names the anchor of a slot in a Canvas takes')
  }),
  ui_screenshot: image({
    path: str('Path of the file'),
    screen: vec('[width, height] of the screen shown, in pixels'),
    width: int('Width of the image in pixels'),
    height: int('Height of the image in pixels')
  }),
  ui_check: result({
    path: str('Path of the file'),
    sizes: arr(vec('[width, height] in pixels'), 'The screens that were checked'),
    languages: arr(str('Language'), 'The languages that were checked, if the project has any'),
    ok: bool('Whether nothing was found'),
    ...ISSUES
  }),
  atlas_create: result({
    ...ATLAS,
    replaced: bool('Whether there was a file before'),
    next: str('What to do with it')
  }),
  atlas_get: image({
    ...ATLAS,
    unsaved_changes: bool('Whether it has changes that are not in the file yet'),
    selected: arr(str('Name of a region'), 'Regions the user has selected in the editor window'),
    picture_size: vec('[width, height] of the picture in pixels'),
    picture_area: vec('[x, y, width, height] of the part of the image it shows')
  }),
  atlas_edit: result({ ...ATLAS, applied: int('Edits made'), ...SAVED }),
  language_get: result({
    ...LANGUAGES,
    texts: arr(
      obj({ key: str('Key of the text'), texts: map(str('Text'), 'By language, without those that are missing') }),
      'The texts asked for'
    ),
    texts_found: int('How many were found, when more than are listed'),
    missing: arr(str('Key'), 'Keys asked for that there are no texts for'),
    ...LANGUAGE_ISSUES,
    unsaved_changes: bool('Whether there are changes that are not in the files yet')
  }),
  language_edit: result({
    applied: int('Edits made'),
    ...LANGUAGES,
    ...LANGUAGE_ISSUES,
    rewritten: arr(str('Path'), 'Interfaces that use the new keys now'),
    scripts_with_old_keys: arr(str('Path'), 'Scripts that have an old key in quotes and were not changed'),
    ...SAVED
  })
};
