// Output schemas of the editor tools, by tool name. Tools that answer in text (the tool-search
// tools, docs_list_guides, docs_search_guides, docs_read_guide, skills_list, skills_get and
// scene_outline) have none.

import audio from './audio.mjs';
import core from './core.mjs';
import nodes from './nodes.mjs';
import runtime from './runtime.mjs';
import scene from './scene.mjs';
import ui from './ui.mjs';
import world from './world.mjs';

export const TOOL_OUTPUT_SCHEMAS = { ...core, ...scene, ...nodes, ...world, ...runtime, ...ui, ...audio };

export { validateInput, validateOutput } from './schema.mjs';
