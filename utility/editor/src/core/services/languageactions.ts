import type { UIElement } from '@zephyr3d/scene';
import { LanguageSessions } from './languagesessions';
import { getKeyedProperty, getOwnMessage } from './languagetexts';
import type { UIEditSession } from './uieditsession';
import { findElementByPath, getElementPath } from './uielements';

/**
 * Moves the text of the selected element into the languages of the project, as that of the first one. The
 * element gets its key.
 *
 * @returns Whether the languages were saved, which they are unless they had changes that are not saved
 * @throws If there is another text with that key, or no language
 */
export async function moveTextToLanguages(session: UIEditSession, key: string): Promise<boolean> {
  const [element] = session.selection;
  key = key.trim();
  if (session.selection.length !== 1) {
    throw new Error('Select one element');
  }
  const message = getOwnMessage(element);
  const property = getKeyedProperty(element);
  if (!message || !property) {
    throw new Error('This element has no text to translate');
  }
  if (!key) {
    throw new Error('The text needs a key, such as menu.start');
  }
  const languages = await LanguageSessions.open();
  const known = languages.findRow(key)?.texts[languages.table.languages[0]?.language];
  if (known !== undefined && known !== message) {
    throw new Error(`There is the text '${key}' already: ${known}`);
  }
  const isSaved = known !== undefined || (await LanguageSessions.setText(key, message));
  // Before the element asks for the text
  await LanguageSessions.settle();
  const path = getElementPath(element);
  await session.edit('Move Text to Languages', 'user', (document) => {
    const element = findElementByPath(document, path) as (UIElement & Record<string, unknown>) | null;
    if (!element) {
      throw new Error(`The element at ${path} is gone`);
    }
    element.bindings = element.bindings.filter((binding) => binding.property !== property.text);
    element[property.key] = key;
  });
  return isSaved;
}
