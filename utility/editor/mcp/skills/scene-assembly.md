---
name: scene-assembly
description: Build and arrange a scene through MCP (projects and scene files, built-in shapes, groups, lights, cameras, prefab instances, materials, transforms and hierarchy) and check the result with outlines, bounds and clean renders; read before creating or rearranging scene content.
---

# Scene assembly

Tools are in the `project`, `scene`, `node`, `mesh`, `material`, `camera` and `editor` toolsets; run them with `call_tool`, and read an exact schema with `describe_toolset { tool_names: [...] }`. Node tools take the persistent id string returned by the tool that created the node. Editor guide: `docs_read_guide { path: "editor/scene-editor.md" }`; hierarchy and world transforms: `scene-graph.md`.

## Session start
1. `editor_wait_ready`, then `editor_status` (project, `currentModule`, `sceneChanged`, scene stats).
2. `project_get_current` / `project_list`, then `project_open { id }` or `project_create { name }`. Project tools refuse while the open scene has unsaved changes unless you pass `save_scene_changes` (needs a scene path) or `discard_scene_changes`. For a new game, `project_create { name, template }` with `third_person`, `first_person` or `showroom` starts from a playable scene (see the `runtime-scripts` skill) instead of an empty one.
3. `editor_create_scene { path: "/assets/scenes/main.zscn" }` or `editor_open_scene { path }`. Always create with a `path`: the scene is saved at once, and `editor_save_scene` only saves to an existing path.
4. Both scene tools replace the open scene without asking: save it first if it matters.
5. A new scene already holds a DirectionalLight and a PerspectiveCamera (the scene camera, at (0, 8, 18) looking at the origin). Run `scene_outline` before adding lights or cameras.

## Building something
1. `scene_outline { detail: "compact" }` to see what exists, then `scene_checkpoint { label }`.
2. `node_create { name: "House" }` for the group, then its parts with `shape_create_node { shape, parent_id, position, scale }`.
3. One material per look: `asset_create_material`, `material_set_properties` (`Metallic` 0 for non-metals), `mesh_set_material` on each part.
4. Check the numbers with `scene_outline { root: <group id> }` or `node_get_world_bounds`, then look with `scene_capture_view { views: [...] }` from two or three sides.
5. `editor_save_scene`.

## Saving
- `play_start` plays the scene file from disk; reopening a scene reads the file too. Save with `editor_save_scene`.
- `play_start` saves the current scene first when it has unsaved changes (`sceneChanged` in `editor_status`). Save explicitly before opening or creating another scene, which replaces the open one without asking.
- `material_set_properties` writes the material file immediately; which material a mesh uses is saved with the scene.

## Coordinates and rotations
- Right-handed, +Y up, 1 unit = 1 meter (gravity is (0, -9.81, 0); scene property `MetersPerUnit`, default 1).
- Cameras, DirectionalLight, SpotLight and RectLight face their local -Z. `scene_outline` prints their world facing as `dir=`.
- `node_set_local_transform` and `shape_create_node` take `rotation` as a quaternion `[x, y, z, w]` (identity `[0, 0, 0, 1]`); omitted `position`/`scale`/`rotation` keep their values. 90° about +Y: `[0, 0.7071, 0, 0.7071]`; -90° about X: `[-0.7071, 0, 0, 0.7071]`.
- The node property `Rotation` (`node_set_properties`) is Euler degrees `[x, y, z]`, ZYX order: q = qZ·qY·qX, so X applies first, then Y, then Z, about the parent axes. For lights and cameras use `[pitch, yaw, 0]`: negative pitch tilts the facing down, yaw 0 faces -Z, yaw 90 faces -X, `[-90, 0, 0]` points straight down.
- `node_get_properties` reads `Rotation` rounded to whole degrees (`scene_outline` to 0.1°); `node_get_local_transform` gives the exact quaternion.
- `camera_look_at { position, target, up? }` aims a camera (the active scene camera without `camera_id`). It accepts camera nodes only; aim lights with `Rotation`.

## Built-in shapes
`shape_create_node { shape, parent_id?, name?, position?, scale?, rotation? }` (local transform) returns `{ node: { id, name, nodeClass }, transform, err }`. shape is `box`, `sphere`, `plane`, `cylinder`, `torus` or `tetrahedron`. The primitives are shared read-only assets with fixed dimensions, so size them with `scale`:

| shape | default size | pivot |
|---|---|---|
| box | 1 x 1 x 1 | center |
| sphere | radius 1 | center |
| plane | 1 x 1 in XZ, normal +Y, one-sided | center |
| cylinder | radius 1, height 1, axis Y | bottom center (y 0..1) |
| torus | ring radius 1, tube radius 0.3, in XZ | center |
| tetrahedron | square pyramid: base x, z in -1..1 at y 0, apex y 1 | base center |

- Box W x H x D resting on y = 0: `scale [W, H, D]`, `position [x, H/2, z]`. Cylinder of radius r, height h: `scale [r, h, r]`, position y = 0. Sphere of radius r: `scale [r, r, r]`.
- The plane is seen from above only (materials cull back faces by default). A 20 m ground: `scale [20, 1, 20]`.
- A capsule (radius 1, total height 3, centered) exists only as `mesh_create { primitive_path: "/assets/@builtins/primitives/capsule.zmsh", material_path, parent_id? }`.
- For exact dimensions without scale, or anything more detailed, generate a mesh with `model_generate_begin` (`modeling` toolset).

## Groups, lights, cameras, prefabs
- `node_create { class, name?, parent_id?, position? }` returns `{ node_id, name, err }`. `class` defaults to `SceneNode`, an empty group; also `DirectionalLight`, `PointLight`, `SpotLight`, `RectLight`, `PerspectiveCamera`, `OrthoCamera` and others. Configure with `node_get_property_list { id, compact: true }` and `node_set_properties` (lights: `Color`, `Intensity`, `CastShadow`).
- Create parts directly under their group (`parent_id`) with positions local to it. Keep groups at scale 1 and put scale on leaf meshes: a parent's scale stretches every child.
- `node_set_parent { id, parent_id, transform_mode }`: `preserve_world` (default) keeps the node where it is in the world and rewrites its local transform; `preserve_local` keeps the local values, so the node moves with its new parent.
- `mesh_load_from_asset { path: "....zprefab" }` instantiates a prefab under the scene root and returns `{ node_id }`; place it with `node_set_parent` and `node_set_local_transform`. Models from `asset_import_model` may come in at any scale: measure with `node_get_world_bounds` first.
- `node_save_prefab { node_id, path }` saves a node and its descendants; the node's own transform is not stored.

## Materials
- `shape_create_node` meshes use the shared built-in `/assets/@builtins/materials/pbr_metallic_roughness.zmtl`, which `material_set_properties` refuses to edit.
- `asset_create_material { directory: "/assets/materials", class: "PBRMetallicRoughnessMaterial", name: "red_paint" }` returns `{ path }`; then `material_set_properties { path, properties: [{ property_name, value }] }` and `mesh_set_material { mesh_id, material_path }`.
- PBR defaults are `Metallic` 1, `Roughness` 1, `AlbedoColor` `[1, 1, 1, 1]`. A metal has no diffuse colour, so new materials (and shapes left on the built-in one) look dark grey, or mirror-like once roughness is lowered. For non-metals set `Metallic` 0 and a `Roughness` around 0.3-0.9.
- Every mesh using a material path changes when that material is edited: create one material per look.
- `material_get_property_list { path, compact: true }` or `{ path, query: "emissive" }` lists properties. Texture slots are named like `AlbedoTexture` and `NormalTexture`; `CullMode` `"none"` makes a surface two-sided.

## Reading what is there
- `scene_outline` returns the whole tree in one call: local pos/rot/scale (left out at defaults), world bounds of each subtree, light and camera `dir`, mesh material and primitive. Options: `detail` (`compact`/`standard`/`full`), `root` for a subtree, `depth`/`max_nodes`/`max_children` for large scenes, `format: "json"`.
- `node_find { name?, class?, material?, script?, under? }`: class such as `["Mesh"]`, `["Light"]`, `["Camera"]`; a name with `*` or `?` must match the whole name.
- `node_get_world_bounds { id }` returns `{ min, max, center, size }` over the subtree. Use it to check that parts touch, line up or rest on the ground. The subtree includes editor gizmos: pass `include_children: false` for a light's own bounds.
- Property list tools (node, scene, material) filter with `names`, `group`, `query` and `compact`. Read the list compact, then the few properties you need in full by `names`.

## Seeing the result
- `scene_capture_view` renders the scene alone (no panels, gizmos, grid or light and camera helpers) with the editor camera's settings, and leaves the editor camera where it is. Pass `{ position, target, up?, fov? }`, or `views: [...]` (up to 8) for several angles in one call; `width`/`height` up to 2048; `warmup_frames` default 8.
- With the default up `[0, 1, 0]`, a view straight down or up fails: pass another `up`, e.g. `[0, 0, -1]`. Do the same with `camera_look_at`.
- Caches (GI probes, terrain detail, sky lighting) follow the editor camera. For a pose far away, move the editor camera there with `camera_look_at` first.
- `scene_capture_view` needs the scene editor to be the active module. `editor_screenshot` captures the editor itself, panels and gizmos included: use it for editor state, not for judging the scene.

## Safe experiments
- Every scene edit made with editor tools is a step of the editor undo history: `editor_undo { steps? }` reverts your last steps and `editor_redo` brings them back. Undo stops before a step the user made in the editor; leave those alone unless asked. `editor_history` lists the steps.
- `batch { calls: [{ tool_name, arguments }], label? }` runs related edits as one undo step, and undoes them all if one fails. Use it for a set of changes that only make sense together (build an object from parts, rearrange a group).
- `editor_run_script { source, input?, label? }` runs `async function run(tools, api, input)` as one undo step: `await tools.call(name, args)` returns a tool's result or throws when it fails. Use it instead of many separate calls when edits repeat or depend on earlier results (a row of lamps, one object per terrain sample, renaming by pattern). An uncaught error or the time limit undoes everything it did; `error_line` points at the failing line. It can only call tools; `api.log(...)` output comes back in `logs`.
- File writes (scripts, materials, imports, saves) are not undo steps. `scene_checkpoint { label? }` before a risky series of edits; `scene_restore { id? }` brings back the scene and the project files as they were at the checkpoint (the latest when no id is given) and discards the checkpoints after it. Only the 3 newest checkpoints are kept, and a checkpoint restores only into the scene it was taken of.
- The restored scene is unsaved: call `editor_save_scene` to keep it.
- `node_duplicate { id, count?, offset? }` copies a node with its children, scripts and physics; `editor_select { ids }` and `editor_focus { ids? }` show the user what you are working on.
