import type { EditorPlugin } from '../core/pluginapi';
import type { Editor } from '../core/editor';
import { createR2PublishPlugin } from './r2publish';

/**
 * Plugins shipped with the editor. They are registered and activated at startup, listed in the
 * Plugin Manager with their settings, and cannot be removed or replaced by an installed plugin.
 * @param editor - The editor, which built-in plugins may use beyond the plugin API
 */
export function createBuiltinPlugins(editor: Editor): EditorPlugin[] {
  return [createR2PublishPlugin(editor)];
}
