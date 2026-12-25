# Editor Plugins

## Overview

Editor plugins extend the Zephyr3d Editor itself. A plugin can add:

- Main menu items and context menu items
- Toolbar buttons
- Custom edit tools
- Custom property accessors
- Tools and skills for agents that work in the editor over MCP
- Plugin settings and persistent state

The current UI entry is `Project -> Plugin Manager...`. Despite the name, this panel manages externally installed editor plugins stored in the editor's global database and shared by all local projects in the same browser profile.

---

## Installing Plugins

Open `Project -> Plugin Manager...`, then use one of the following actions:

- `Install...` to install a packaged plugin from a `.zip` file
- `Install Folder...` to install an unpacked plugin folder
- `Link...` to link a plugin root folder directly into the editor for development (desktop editor only)
- `New Template...` to generate a starter plugin package inside the editor

After a plugin is installed you can:

- Enable or disable it with the checkbox in the plugin list
- Open `Browse Files...` to inspect or edit plugin files
- Open `Install Package...` to add a third-party npm dependency
- Open `Settings...` if the plugin exposes a settings schema
- Remove the plugin from the editor

Notes:

- `Install...` and `Install Folder...` are intended for regular installation and distribution
- `Link...` is for the desktop development workflow only and is not available in the browser editor
- `Link...` links the plugin root folder, not `src/` and not `dist/`

### Built-in Plugins

The **Built-in** section of the Plugin Manager lists the plugins that ship with the editor. They are always on and cannot be disabled or removed; those with settings have a **Settings...** button. There is currently **Publish to Cloudflare R2**, which adds **Upload to R2...** to the **Project** menu to upload a build of the project, the project folder or any folder (desktop app only); see [Build & Deployment](en/editor/build-deploy.md) for how to use it.

---

## Package Layout

The recommended format is a multi-file plugin package with a `plugin.json` manifest at the package root:

```text
my-editor-plugin/
  plugin.json
  index.ts
  icons/
    tool.svg
  utils/
    commands.ts
```

Example `plugin.json`:

```json
{
  "id": "com.example.demo-plugin",
  "name": "Demo Plugin",
  "version": "0.1.0",
  "description": "Example editor plugin for Zephyr3d.",
  "entry": "index.ts"
}
```

Manifest fields:

- `id`: required and must be unique
- `entry`: required, relative path to the plugin entry module
- `name`, `version`, `description`: optional but recommended
- `dependencies`: optional third-party packages used by the plugin

---

## Desktop Development Mode

In the desktop editor, development mode lets the editor load plugin sources directly, without building `dist` and reinstalling after each change.

Recommended folder layout:

```text
my-editor-plugin/
  plugin.dev.json
  plugin.json
  src/
    index.ts
  libs/
    deps.lock.json
    deps/
  dist/
    index.js
    plugin.json
```

Where:

- `plugin.dev.json`: development manifest, used by the desktop `Link...` action
- `plugin.json`: release manifest, used by installable packages or the `dist` output
- `src/`: plugin source entry
- `libs/deps/`: third-party dependencies cached by the editor for linked plugins
- `dist/`: built release output

Example development manifest `plugin.dev.json`:

```json
{
  "id": "com.example.demo-plugin",
  "name": "Demo Plugin",
  "version": "0.1.0",
  "description": "Example editor plugin for Zephyr3d.",
  "entry": "src/index.ts",
  "dependencies": {
    "nanoid": "^5.0.0"
  }
}
```

Development workflow:

1. Start the desktop editor development environment
2. Open `Project -> Plugin Manager...`
3. Click `Link...`
4. Select the plugin root folder
5. After changing the sources, click `Refresh` manually

Development mode characteristics:

- The editor loads sources under `src` directly; running `npm install` first is not required
- If `plugin.dev.json` declares third-party packages in `dependencies`, the editor downloads and caches them into `libs/deps/` on first use
- Subsequent refreshes reuse the local `libs/deps` cache and `libs/deps.lock.json`
- A development-mode `Refresh` only revalidates `plugin.dev.json` and the entry dependency graph; it does not rescan the whole plugin folder

Caveats:

- Third-party packages used in development mode must be declared in `plugin.dev.json.dependencies`
- Source changes are not hot-reloaded after `Link...`; click `Refresh` manually
- If the first dependency download happens offline and there is no local `libs/deps` cache, plugin loading fails

---

## Release Mode

For distribution, use the regular package/build output workflow.

Release workflow:

1. Install the plugin build dependencies
2. Run the build to produce `dist/`
3. Verify that `dist/plugin.json`, `dist/index.js` and other outputs are complete
4. Install the `.zip` package with `Install...`, or install the release folder with `Install Folder...`

Release mode characteristics:

- Uses built JavaScript output, which usually loads faster than development-mode sources
- Better suited for distributing to other users or delivering stable versions
- `plugin.json` should describe the release entry, for example `dist/index.js` or the entry file inside the release folder

---

## Minimal Plugin

Import plugin types from `@zephyr3d/editor/editor-plugin` and export a default plugin definition:

```ts
import type { EditorPluginDefinition } from '@zephyr3d/editor/editor-plugin';
import { SceneNode } from '@zephyr3d/scene';

const plugin: EditorPluginDefinition = {
  activate(ctx) {
    ctx.registerMenuItems({
      location: 'main',
      items: [
        {
          id: 'com.example.demo-plugin.menu',
          label: 'Demo Plugin',
          subMenus: [
            {
              id: 'com.example.demo-plugin.about',
              label: 'About...',
              action: async () => {
                await ctx.ui.message('Demo Plugin', 'The plugin is active.');
              }
            }
          ]
        }
      ]
    });

    ctx.registerMenuItems({
      location: 'scene-hierarchy',
      items: (menuCtx) => [
        {
          id: 'com.example.demo-plugin.add-empty-child',
          label: 'Add Empty Child',
          visible: () => menuCtx.target instanceof SceneNode,
          action: async () => {
            if (!(menuCtx.target instanceof SceneNode) || !menuCtx.scene) {
              return;
            }
            await menuCtx.scene.commands.addChildNode(menuCtx.target, SceneNode);
            menuCtx.scene.refreshProperties();
            menuCtx.scene.notifySceneChanged();
          }
        }
      ]
    });
  }
};

export default plugin;
```

---

## Plugin API

`EditorPluginContext` is the main entry point passed to `activate(ctx)`.

Common capabilities:

- `ctx.project`: read and write project files, create directories, open code files
- `ctx.system`: save plugin-global state and settings
- `ctx.ui`: show messages, confirmations, and project file/folder pickers
- `ctx.registerMenuItems(...)`: contribute menu items
- `ctx.registerToolbarItem(...)`: contribute toolbar buttons
- `ctx.registerEditTool(...)`: register custom scene edit tools
- `ctx.registerPropertyAccessors(...)`: extend the property panel
- `ctx.registerToolset(...)` and `ctx.registerSkill(...)`: give agents tools and instructions over MCP, see [Tools for Agents](#tools-for-agents)
- `ctx.on(...)`: listen to editor events such as scene open, selection change, and node updates
- `ctx.log(...)`: write plugin logs

Menu contributions receive an `EditorMenuContext` with:

- `scene`: available in scene-related menus
- `assets`: available in asset browser menus
- `target`: the clicked node, file, or other target object

When you mutate scene data directly, call:

- `ctx.refreshProperties()`
- `ctx.notifySceneChanged()`

---

## Scene Commands

Scene-related operations should go through `EditorSceneContext.commands`.

Available helpers include:

- `addChildNode()`
- `addShapeNode()`
- `instantiatePrefab()`
- `deleteNode()`
- `reparentNode()`
- `cloneNode()`
- `executeCommand()`
- `executeUserCallback()`

This API is available from scene-aware contexts such as `menuCtx.scene` and `editCtx.scene`.

Example:

```ts
await menuCtx.scene.commands.executeCommand(new MyCustomCommand(...));
```

For quick undoable operations without a dedicated command class:

```ts
await menuCtx.scene.commands.executeUserCallback(
  async () => {
    target.visible = false;
  },
  async () => {
    target.visible = true;
  }
);
```

---

## Tools for Agents

Agents such as Claude Code and Codex work in the desktop editor through its [MCP service](en/editor/desktop.md). A plugin can give them tools of its own with `ctx.registerToolset(...)`. While the plugin is active, its toolset is listed by `list_toolsets`, found by `search_tools` and described by `describe_toolset` with the editor's own, and its tools run through `call_tool`, `batch` and `editor_run_script` like theirs.

```ts
import type { EditorPluginDefinition } from '@zephyr3d/editor/editor-plugin';
import { Vector3 } from '@zephyr3d/base';
import type { Scene } from '@zephyr3d/scene';

const plugin: EditorPluginDefinition = {
  activate(ctx) {
    ctx.registerToolset({
      name: 'city',
      description: 'Lay out city blocks: rows of box buildings on a grid.',
      tools: [
        {
          name: 'city_add_block',
          description:
            'Add a block of rows x columns box buildings 12 m apart, starting at origin. Returns the ids of the buildings.',
          inputSchema: {
            type: 'object',
            required: ['rows', 'columns'],
            properties: {
              rows: { type: 'integer', minimum: 1, maximum: 10 },
              columns: { type: 'integer', minimum: 1, maximum: 10 },
              origin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 }
            },
            additionalProperties: false
          },
          outputSchema: {
            type: 'object',
            properties: { ids: { type: 'array', items: { type: 'string' } } }
          },
          async handler(args, toolCtx) {
            const scene = toolCtx.scene;
            if (!scene?.scene) {
              throw new Error('Open a scene first');
            }
            const [x, y, z] = args.origin ?? [0, 0, 0];
            const ids: string[] = [];
            for (let row = 0; row < args.rows; row++) {
              for (let column = 0; column < args.columns; column++) {
                const position = new Vector3(x + column * 12, y, z + row * 12);
                const box = await scene.commands.addShapeNode(scene.scene as Scene, 'box', position);
                ids.push(box.persistentId);
              }
            }
            return { ids };
          }
        }
      ]
    });
  }
};

export default plugin;
```

- **Names**: a toolset name is up to 32 lowercase letters, digits and underscores, starting with a letter, and each tool name starts with the toolset name and an underscore, as `city_add_block` in `city`. A toolset with the name of one of the editor's toolsets, or with a tool named as one of the editor's tools, is left out, and the editor console says why.
- **Descriptions**: agents choose and call tools from the toolset and tool descriptions alone, so say what a tool does, what it needs and what it returns.
- **Arguments**: `inputSchema` is the JSON Schema of an object. The editor checks the arguments against it before running the handler and sends the agent the problems instead, covering `type`, `enum`, `const`, `required`, `properties`, `additionalProperties`, `items`, `minItems`, `maxItems`, `minimum`, `maximum`, `minLength`, `maxLength`, `anyOf` and `oneOf`. A tool without one is described as taking no arguments.
- **Results**: the handler returns a value that can be stored as JSON, which the agent receives as it is; a value other than an object reaches it as `{ result }`. `outputSchema`, also the schema of an object, tells agents what the result holds. To fail, throw an error or return an object with `err`; the agent receives the message.
- **Undo**: the edits a handler makes through the editor commands (`toolCtx.scene.commands`, including `executeCommand` and `executeUserCallback`) are one step of the undo history, marked as the agent's, so `editor_undo` or **Edit > Undo** reverts the whole call. When the handler fails, they are undone. Inside `batch` or `editor_run_script` they join the step of the batch or script. Changes made to scene objects directly are not in the undo history; call `toolCtx.scene.notifySceneChanged()` after them so the scene is saved.
- **Read-only tools**: set `readOnly: true` on tools that change nothing, which the embedded assistant then runs without asking.
- **Images**: set `image: true` and return an object with a data URL in `dataUrl`, for example from `canvas.toDataURL()`. The agent sees the image, and the other fields with `mime_type` as the result. Inside a batch or a script only the fields are kept.
- **Time limit**: a call may run for `timeoutMs`, 60 seconds by default and up to 600.
- `toolCtx.scene` is the open scene with its commands, or `null` when no scene is open.

`ctx.registerSkill(...)` adds a skill: instructions in Markdown that agents read before a kind of task, such as when to use the plugin's tools and in what order.

```ts
ctx.registerSkill({
  name: 'city-layout',
  description: 'Laying out a city with the city tools',
  instructions: 'Block out the streets first, then fill each block with city_add_block...'
});
```

The skill is listed by `skills_list`, read with `skills_get` and offered as an MCP prompt like the skills shipped with the editor. Its name is 1-64 lowercase letters, digits and hyphens. A plugin skill with the name of a shipped skill takes its place, and a skill saved in the project's `/skills` folder takes the place of either.

Toolsets and skills go away when the plugin is disabled or removed. With tool search, the default, agents find a newly registered toolset at once. When the editor is started with `EDITOR_MCP_TOOL_SEARCH=0`, `tools/list` includes the plugin tools, but a client that has already listed the tools sees new ones only after reconnecting.

---

## Settings And State

Plugins can declare a settings schema on the definition:

```ts
const plugin: EditorPluginDefinition = {
  settings: {
    endpoint: {
      type: 'string',
      label: 'API Endpoint',
      description: 'Base URL used by the plugin.'
    },
    autoSync: {
      type: 'boolean',
      label: 'Auto Sync',
      default: true
    },
    apiKey: {
      type: 'string',
      label: 'API Key',
      secret: true
    }
  },
  activate(ctx) {
    // ...
  }
};
```

At runtime:

- `ctx.system.getSettings()` / `ctx.system.saveSettings()` store plugin-global settings
- `ctx.system.getState()` / `ctx.system.saveState()` store plugin-global state data
- `ctx.project.getSettings()` / `ctx.project.saveSettings()` store project-specific data

Use system settings for values shared across projects, and project settings for values that belong to the current project.

Mark string settings such as keys and tokens with `secret: true`. In the desktop app these are kept encrypted by the system, like the LLM API keys, and never written to the plugin's settings file in plain text; the browser editor has no separate encrypted store and keeps them in the settings file. `ctx.system.getSettings()` returns them decrypted, so a plugin reads them like any other setting.

---

## Third-Party Packages

If a plugin needs an npm package:

1. Open `Project -> Plugin Manager...`
2. Select the plugin
3. Click `Install Package...`
4. Enter a package spec such as `nanoid` or `nanoid@5`

After installation you can import the package directly:

```ts
import { nanoid } from 'nanoid';
```

Installed package versions are tracked in `plugin.json` under `dependencies`.

For desktop development-mode (linked) plugins:

- Declare `dependencies` in `plugin.dev.json` instead
- When you click `Refresh`, the editor automatically syncs missing dependencies into `libs/deps/`
- Running `npm install` manually is generally not needed

