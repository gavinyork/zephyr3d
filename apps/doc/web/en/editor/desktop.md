# Desktop Editor

Zephyr3d Editor is available as a browser application and as an Electron desktop runtime. The desktop editor uses the same UI and project workflow, but adds local file-system integration, system plugin directories, an MCP service, and built-in LLM chat.

Use the browser build for quick access and lightweight editing. Use the desktop build for real project work, automation, and AI-assisted editing.

## Running It

Desktop installers can be downloaded from [GitHub Releases](https://github.com/gavinyork/zephyr3d/releases).

### From source (developers)

This needs the full repository. Build the editor first (`npm run build --prefix utility/editor`), then start the desktop editor:

```sh
npm run electron:start --prefix utility/editor
```

Build a packaged desktop app:

```sh
npm run electron:dist --prefix utility/editor
```

On Windows, a development desktop shortcut can be installed with:

```sh
npm run electron:dev:install-shortcut --prefix utility/editor
```

The desktop runtime exposes a constrained preload bridge at `window.zephyrEditorDesktop`. Renderer code still uses the editor VFS abstraction, so editor features do not need direct Node.js access.

## Local Projects and Plugins

In the browser build, project and editor data are primarily stored in IndexedDB. In the desktop build, editor metadata, system plugins, and project data are stored in `editor-storage` under the Electron user data directory (`app.getPath('userData')/editor-storage`). A packaged Windows zip build run from a writable unpacked folder uses `<exe-dir>/userdata` instead.

The desktop runtime supports:

- Creating or opening projects from local directories.
- Revealing assets in the system file manager from the content browser.
- Using the local file system as the project VFS.
- Linking local system plugin directories for plugin development and debugging.

This makes the desktop editor a better fit for source repositories, asset folders, build scripts, and version-control workflows.

## MCP Service

The desktop editor embeds an MCP service. After the app starts, the Electron main process manages an MCP worker and exposes it to external MCP clients through a local HTTP service.

Default MCP URL:

```text
http://127.0.0.1:47231/mcp?token=<token>
```

The MCP service binds only to `127.0.0.1` and requires an **access token**: each installation generates one, and requests must carry it as the `?token=<token>` query parameter or an `Authorization: Bearer <token>` header, or they are rejected.

The MCP Service section of `Help > Editor Settings...` (desktop only) enables or disables the service, changes the port, shows whether it is running, and **Copy MCP URL** copies the full URL with the token. **Paste that URL when configuring external clients**; replace `<token>` in the examples below with the actual token. Enablement, port and token are persisted under Electron user data.

For automation (headless runs, CI agents), set the `ZEPHYR_EDITOR_MCP_TOKEN` environment variable to pin the token.

`tools/list` publishes only seven tools: `editor_wait_ready`, `editor_status`, `editor_screenshot` and four tool-search tools. The other editor tools are grouped into toolsets and reached through the tool-search tools:

- `list_toolsets` lists the toolsets, what each covers and the names of its tools.
- `search_tools` finds tools by English keywords.
- `describe_toolset` returns the descriptions, input schemas and output schemas of a toolset, or of the tools named in `tool_names`. The output schema lists the fields of a tool's structured result; tools that answer in text, such as the guide and skill readers, have none.
- `call_tool` runs a tool by name, for example `{ "tool_name": "node_create", "arguments": { ... } }`.

The published list never changes, so tools added or changed in a later editor version are found without reconnecting the client. `tools/call` still accepts every tool name directly. A renamed tool keeps answering to its former name, for example `shape_create_node` (now `mesh_create_shape`), `asset_create_material` and `asset_clone_material` (now `material_create` and `material_clone`), and `editor_create_scene`, `editor_open_scene` and `editor_save_scene` (now `scene_create`, `scene_open` and `scene_save`). Start the editor with the environment variable `EDITOR_MCP_TOOL_SEARCH=0` to publish every tool in `tools/list` instead.

Editor plugins can add toolsets and skills of their own, which agents list, search and run with the editor's while the plugin is enabled; see [Editor Plugins](en/editor/plugins.md).

Recommended startup order for external agents:

1. `initialize`
2. `tools/list`
3. call `editor_wait_ready`
4. call `editor_status`
5. find tools with `search_tools` or `list_toolsets`, read their input schemas with `describe_toolset`, then run them with `call_tool`

The raw-bridge tools `editor_call` and `editor_eval` are disabled, through `tools/call` and `call_tool` alike, unless the editor is started with the environment variable `EDITOR_MCP_ENABLE_UNSAFE_TOOLS=1`.

If a client calls editor tools before the editor window has connected to the MCP bridge, early calls may fail. Automation clients should wait for `editor_wait_ready` first.

### Guides, Skills and Scene Overview

An agent connected over MCP has neither the engine source nor the project files, so the editor brings what it needs to work without them:

- **Guides**: `docs_list_guides`, `docs_search_guides` and `docs_read_guide` search and read the English guides of this site, editor and engine alike, bundled with the editor. `docs_search_types` and the other declaration tools look up the API itself.
- **Skills**: Markdown instructions for kinds of tasks, which an agent reads before starting one. `skills_list` lists them and `skills_get` reads them. The editor ships skills for writing and play testing runtime scripts, assembling scenes, lighting and the look of a scene, outdoor worlds, physics, and models and animation. `skills_save` adds a skill to the project, with its conventions or the assets to use, kept in the project's `/skills` folder, which is not built into the game; a project skill with the name of a shipped one takes its place for that project. Agents are told to save skills only when the user asks. Every skill is also an MCP prompt, which clients such as Claude Code offer as a slash command: it starts a conversation with the skill's instructions and, when given, the task.
- **Scene overview**: `scene_outline` returns the whole node tree in one call, one line per node with its class, local transform, world bounds, material and attached scripts, and `node_find` finds nodes by name, class, script or material. Large scenes are capped by depth and node count; a subtree can be outlined on its own.
- **Property lists**: the `node_`, `scene_` and `material_get_property_list` tools take a group, names or keywords to return only part of a long list, and `compact` drops the descriptions; every result lists the property groups there are. Each property comes with its current value, or is marked inactive when it does not apply as things are, such as the shadow settings of a light that casts no shadow.
- **Assets**: `asset_search` finds project assets by words in their paths, by type (texture, prefab, material, model to import and so on) and by what they reference, such as the scenes and prefabs that use a texture. `asset_info` describes one: a texture's size and format, a mesh's vertex and triangle counts and LODs, a prefab's node count, triangle count, size and animations, and the assets a scene, prefab or material references, with the missing ones marked. `texture_generate` writes a PNG computed by a script for each pixel, such as noise masks, patterns and seamless detail textures, or the normal map of a height field, and returns a preview of it.
- **Moving and deleting assets**: `asset_move` moves or renames several assets at once, all of them or none; their old paths keep working until `asset_sync_references` writes the current ones into the files. `asset_copy` copies assets, and `asset_delete` refuses to delete an asset still in use, listing what references it, unless forced. `asset_check_links` finds broken references. See [Asset Management](en/editor/content-browser.md).
- **Scene renders**: `scene_capture_view` renders the scene alone, without panels, gizmos, the grid or the light and camera helpers, from the editor view or from given positions and targets, several views per call, without moving the editor camera. `editor_screenshot` still captures the whole editor window.

### Undo, Batches and Checkpoints

Edits an agent makes through editor tools go into the same undo history as edits made by hand, so **Edit > Undo** reverts them too:

- `editor_undo` and `editor_redo` step through that history. By default they stop before a step the user made in the editor, so an agent rolls back only its own work; `editor_history` lists the steps, with who made each one.
- `batch` runs several tool calls in order as one undo step. When a call fails, the calls before it are undone, so a batch either applies completely or leaves the scene as it was.
- `editor_run_script` runs a JavaScript program that calls editor tools through `tools.call`, with loops, conditions and arguments computed from earlier results, without a round trip per call: a row of lamps at equal spacing along a line, for example. The whole script is one undo step, and when it fails or runs out of time, everything it changed is undone. It runs in a separate worker that can only call tools, not touch engine objects, and a script stuck in a loop is stopped at its time limit without freezing the editor.
- `node_duplicate` copies a node a number of times with an offset, as one undo step. `editor_select` selects nodes in the hierarchy and `editor_focus` flies the editor camera to them, so you can follow what the agent is working on.
- File writes (scripts, materials, imports, saving the scene) are not steps of the undo history. `scene_checkpoint` covers them: after a checkpoint, the first change to each project file keeps a copy of what it held, and `scene_restore` brings back the scene and the project files as they were at the checkpoint, changes made by hand included, and discards the checkpoints taken after it.

### Running the Game from MCP

The `play` toolset runs a scene the way [Live Preview](./preview.md) does, in a play window that the agent controls, so it can check what its scripts actually do:

- `play_start` opens the play window on a scene: the current scene by default, saved first when it has unsaved changes. In `step` mode, the default, nothing moves until `play_step` advances frames on a fixed clock, so a run is reproducible. `realtime` mode runs on its own, for a person to watch. Before the window opens, the editor waits until its viewport has finished compiling the shaders of a scene just opened or changed, at most `settle_timeout_ms` (30 s by default); the result reports the wait in `settle`.
- `play_step` advances a number of frames or seconds and can return the last frame as an image. `dt_ms` runs a step at another frame rate, to check that a script does not depend on it.
- `play_input` sends keyboard and pointer events to the game's canvas, where scripts read them through `getInput()`. A key pressed with `key_down` stays down across steps until `key_up`.
- `play_walk_to` walks a character around obstacles to a place or a node. It brings the player to the door, trigger or enemy that is to be tested, without steering with keys. The scene needs a [nav mesh](en/editor/navigation.md).
- `play_query` reads the transforms and properties of the running nodes, `play_logs` the game's console output and errors with their stacks, `play_screenshot` the canvas, and `play_status` the state of the session.
- `play_stop` closes the window.

The `runtime-scripts` skill walks an agent through writing a script and checking it this way.

The play window connects to the MCP service with a token issued for its session and can only answer play requests: the editor's own token is never given to a page that runs project scripts. In a headless editor the play window stays hidden.

### Templates, Project Settings and Builds

An agent can start a game and take it as far as a build without the user opening a dialog:

- `project_create` takes a `template`: `third_person`, `first_person` or `showroom` start the project as the playable templates of the [Create Project dialog](en/editor/getting-started.md#starting-from-a-template), with their scene open and set as the startup scene, ready for `play_start`; `empty`, the default, starts it empty.
- `project_get_settings` and `project_set_settings` read and change the settings of **Project > Project Settings...**: the startup scene and script, page title, splash screen, rendering backends, render scale and the default build options. Only the settings given change, and nothing changes when one of them is invalid, such as a startup scene that does not exist.
- `project_build` builds the project into its `dist` folder as **Project > Build Project** does, saving the open scene first when it has unsaved changes. Publishing the build is left to the user.

After building, `project_build` checks the build: it loads it in a hidden window, in a browser session of its own, until its startup scene has been drawn, and reports the errors and warnings the page logged and the files it asked for and did not find. The engine logs a script or scene it cannot load and keeps going, so a page that starts can still be broken; the check counts as passed only when the page started without errors or missing files. The check runs in the desktop editor only; while it runs, the editor stops drawing its viewport, as it does for a preview window.

### Codex Example

```toml
[mcp_servers.zephyr-editor]
url = "http://127.0.0.1:47231/mcp?token=<token>"
```

Equivalent CLI command:

```sh
codex mcp add zephyr-editor --url http://127.0.0.1:47231/mcp?token=<token>
```

### Claude Desktop Example

```json
{
  "mcpServers": {
    "zephyr-editor": {
      "url": "http://127.0.0.1:47231/mcp?token=<token>"
    }
  }
}
```

If the port is changed in editor settings, update the external MCP client configuration as well. When connections are refused, first check that the URL carries the token.

## LLM Chat

The desktop build includes an `Assistant` tab in the bottom panel for project-aware LLM chat. This feature is available only in the desktop runtime; the browser build does not provide the local LLM chat bridge.

LLM settings are available under `Help > Editor Settings...`:

| Setting | Meaning |
| --- | --- |
| `Provider` | `OpenAI`, `Anthropic`, or `Custom` (any OpenAI-compatible service) |
| `Base URL` | LLM endpoint. OpenAI-compatible services usually use the `/v1` root, or a direct `/chat/completions` URL |
| `Model` | Model name. The `Fetch` button next to it lists the models the service offers |
| `Temperature` | Response randomness |
| `Max Output Tokens` | Maximum output length per response |
| `Enable Tool Calling` | Allow the model to call editor tools |
| `Require Tool Approval` | Require user approval before tool calls execute |
| `Unlimited Tool Steps` / `Max Tool Steps` | How many tool calls the model may make in a row within one exchange |
| `API Key` | Store the API key for the selected provider; `Clear Stored API Key` removes the stored key |

API keys are stored by the Electron main process and are not written into project files. When the system offers no secret encryption, the dialog warns that keys will be stored in plaintext.

`Default RHI` in the same dialog selects the rendering backend the editor starts with; it takes effect at the next start. When tool calling is enabled, the Assistant can operate on the current project context, such as querying project state, reading assets, creating nodes, editing materials, or running supported generation tasks. When `Require Tool Approval` is enabled, tool calls appear in the Assistant timeline and wait for user approval or rejection.

## Guidance

- Use the Web build for quick browsing, demos, and documentation workflows.
- Use the desktop build for real project work, local directory access, plugin development, and automation.
- Before connecting an external agent, confirm that the MCP service is Running in desktop editor settings.
- Keep tool approval enabled when using LLM chat to modify a project, especially before bulk asset creation, deletion, or overwrite operations.
