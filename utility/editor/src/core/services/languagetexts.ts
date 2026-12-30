import type { UIElement } from '@zephyr3d/scene';
import { MessageFormat, UIText, UITextInput } from '@zephyr3d/scene';
import type { LanguageTable } from './languagesession';

// Texts of interfaces that are kept in the languages of the project

type KeyedProperty = { text: 'text' | 'placeholder'; key: 'textKey' | 'placeholderKey' };

/** What an element shows that can come from the languages, null if there is nothing */
export function getKeyedProperty(element: UIElement): KeyedProperty | null {
  return element instanceof UIText
    ? { text: 'text', key: 'textKey' }
    : element instanceof UITextInput
      ? { text: 'placeholder', key: 'placeholderKey' }
      : null;
}

/** The key of the text an element shows, empty if it has none, or null if the element shows no text */
export function getTextKey(element: UIElement): string | null {
  const property = getKeyedProperty(element);
  return property && ((element as UIElement & Record<string, unknown>)[property.key] as string);
}

const hasLetters = (text: string) => /\p{L}/u.test(text);

/** Writes text that is shown as it is the way it has to be in a language file */
function toMessage(text: string) {
  return /[{}]|''/.test(text) ? text.replace(/'/g, "''").replace(/[{}]+/g, "'$&'") : text;
}

/**
 * The sentence an element has itself, as it would be in a language file. That is the one it is bound to if it
 * has values of the data in it.
 *
 * @returns Empty if there is nothing to translate, as in a number or in a name that is in the data
 */
export function getOwnMessage(element: UIElement): string {
  const property = getKeyedProperty(element);
  if (!property || getTextKey(element)) {
    return '';
  }
  const { bindings } = element;
  if (bindings.some((binding) => binding.property === property.key)) {
    return '';
  }
  const bound = bindings.find((binding) => binding.property === property.text);
  if (!bound) {
    const text = (element as UIElement & Record<string, unknown>)[property.text] as string;
    return hasLetters(text) ? toMessage(text) : '';
  }
  try {
    new MessageFormat(bound.source);
  } catch {
    return '';
  }
  const withoutValues = bound.source.replace(/\{[^{},]*(,\s*number[^{}]*)?\}/g, '');
  return hasLetters(withoutValues) ? bound.source : '';
}

const toKeyPart = (name: string) =>
  name
    .replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1_$2')
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();

/** Makes up a key for the text of an element, such as `menu.start` for that in the button `start` */
export function suggestTextKey(element: UIElement, path: string, table: LanguageTable): string {
  let named: UIElement | null = element;
  while (named && !named.name) {
    named = named.parent;
  }
  const file = path.slice(path.lastIndexOf('/') + 1).replace(/\.\w+$/, '');
  const base = [toKeyPart(file), toKeyPart(named?.name ?? '') || 'text'].filter((part) => !!part).join('.');
  const used = new Set(table.rows.map(({ key }) => key));
  let key = base;
  for (let i = 2; used.has(key); i++) {
    key = `${base}_${i}`;
  }
  return key;
}
