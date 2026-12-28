---
name: models-and-animation
description: Importing 3D models from a URL or a project file into prefabs, placing, sizing and re-materialing them, procedural meshes and saving prefabs, then playing a model's skeletal clips and making keyframe clips; read before bringing models into a scene or animating anything.
---

# Models and Animation

## Tools
- Toolsets (run with call_tool): `asset` (asset_search, asset_info, asset_import_model, asset_import_from_url, asset_read_directory), `mesh` (mesh_load_from_asset, mesh_get_material, mesh_set_material), `node` (node_find, node_get_world_bounds, node_set_local_transform, node_set_properties, node_create, node_set_parent, node_save_prefab), `material` (material_clone, material_create, material_set_properties), `modeling` (model_generate_begin/status/cancel), `animation` (node_animation_list/set/delete/preview), `play`, `script`.
- Read exact schemas first: `describe_toolset { tool_names: [...] }`. Every result carries `err`; check it.
- Guides (docs_read_guide): `editor/content-browser.md`, `editor/asset-compression.md`, `mesh-lod.md`, `animation-skeleton.md`, `animation-keyframe.md`, `editor/edit-animation.md`.

## Find what the project has
- `asset_search { query?, type?, referencing? }` before importing: `type: "prefab"` lists placeable objects, `"model"` source files still to import. `asset_info { path }` gives a prefab's `bounds.size` in meters (scale it from that), its triangle count and animation names, and the assets it uses.
- Reorganize with `asset_move { moves: [{ from, to }] }` (also renames) and `asset_copy`, not by writing files again. Old paths keep working in every reference but cannot be written to (`code: "EREDIRECT"`) until `asset_sync_references`, which wants the open scene saved. `asset_delete` refuses assets in use and lists the `referencers`; `asset_check_links` finds broken references.

## Import a model
- `asset_import_model { dest_dir, url | src_path, ... }`. `dest_dir` is required, under /assets and outside /assets/@builtins. `url` must be http(s); `src_path` is a model file already in the project.
- Formats: `.gltf`, `.glb`, `.vrm`, `.fbx`, `.obj`. Others fail with "No valid loader found".
- A `.gltf` url also downloads the buffers and images it references, relative to the url; `dependency_urls` maps a uri written in the gltf to a download URL hosted elsewhere. No other format fetches companion files. For an .obj with its .mtl and textures, or an .fbx with external textures, download every file into one project folder with `asset_import_from_url { url, path }` (same relative layout), then import with `src_path`.
- Limits: 256 MB in total per url import, 64 MB per asset_import_from_url file. `timeout_ms` defaults to 600000.
- Options:
  - `generate_lods` defaults to true here (the editor dialog defaults to off). `lod_reduction`: fraction of triangles each level keeps, used only when strictly between 0 and 1 (engine default 0.5). `lod_min_triangles`: integer >= 1 (default 100).
  - `compress_textures`, `compress_vertices` default false; they only mark assets for compressed shipping.
  - `import_animations`, `import_skeletons` default true. `import_skeletons: false` also drops the skeletal clips.
  - `skip_unused_joint_dynamics` default true: leaves out VRM spring bones that no drawn vertex uses.
  - `name`: prefab name, defaults to the model file name.
- Returns `{ prefab_path, meshes, num_textures, num_animations, err }`; `meshes` lists the .zmsh paths.

## What an import writes
- Flat into `dest_dir`: `<name>.zprefab`, one `.zmsh` per mesh, one `.zmtl` per material, the textures. Names come from the source, with `_1`, `_2`... on clashes.
- Re-importing into the same folder reuses those paths and rebuilds the prefab and its materials, overwriting edits made to the imported .zmtl files. Existing mesh/texture settings (.zmeta) are kept.
- Use one folder per model, e.g. `/assets/models/<name>`.

## Place, size and orient
1. `mesh_load_from_asset { path: prefab_path }` -> `{ node_id }`, the instance root. It is created under the scene root at the origin, unrotated, scale 1 (a prefab never stores its root transform). Raise `timeout_ms` (default 10000) for big models.
2. `node_get_world_bounds { id: node_id }` -> `bounds { min, max, center, size }` in metres. Measure here; never guess a model's size.
3. Scale uniformly with `node_set_local_transform { id, scale: [s, s, s] }`, then measure again.
4. Place with `node_set_local_transform { id, position }` so the bottom (`bounds.min[1]`) sits on the ground; on a terrain read the ground with `terrain_sample_height`.
5. Rotate with `node_set_properties { id, properties: [{ property_name: "Rotation", value: [x, y, z] }] }` (Euler degrees, ZYX). `node_set_local_transform.rotation` takes a quaternion [x, y, z, w].
- Conventions after import:
  - glTF/GLB/VRM: kept as authored, no rescale and no axis change (glTF convention: metres, Y up, front facing +Z).
  - FBX: converted to metres from the file's unit scale and rotated to Y up, front +Z. Left-handed files are imported unconverted with a console warning (`editor_console_logs`).
  - OBJ: no unit conversion; the file is assumed Z up and rotated to Y up. A Y-up OBJ comes in lying on its side: rotate the instance 90 degrees about X and check that `size[1]` is now the height.
- Models face +Z, but `play_query` reports a node's world forward as its -Z axis. A script moving a character along that forward needs the model turned 180 degrees about Y: put the instance under a group node (`node_create`, `node_set_parent`), rotate the instance, move the group.
- `scene_outline { root: node_id }` shows the instance subtree with bounds, `prefab=`, and each mesh's `material=` and `primitive=`. Skinned models have many joint nodes: use `detail: "compact"`, `depth` or `max_nodes`.

## Swap materials of an imported model
- Mesh nodes of an instance: `node_find { under: node_id, class: ["Mesh"] }`; current material: `mesh_get_material { mesh_id }`.
- All instances: `material_set_properties { path, properties }` on the imported .zmtl (lost if the model is re-imported into the same folder).
- One instance: `material_clone { src_path, dst_path }` to a path outside the import folder (or `material_create`), edit it, then `mesh_set_material { mesh_id, material_path }`. Changes inside a prefab instance are saved with the scene as overrides of that instance.

## Procedural meshes
- `model_generate_begin { spec: { nodes: [...] }, dest_path: "/assets/generated/x.zmsh", name?, create_node? }` -> `{ jobId }`. `create_node` defaults to true (a Mesh node under the scene root).
- Poll `model_generate_status { job_id }` until `job.status` is `completed` (or `failed`, `cancelled`, `timed_out`; reason in `job.error`). `job.result` holds `primitivePath`, `node { id, name }`, `boxMin`, `boxMax`.
- All spec nodes merge into one mesh with one material. The new node gets the read-only built-in PBR material: make your own and assign it with `mesh_set_material`. For several materials, generate several meshes under one group node.
- The spec schema and its examples: `describe_toolset { tool_names: ["model_generate_begin"] }`.

## Save a hierarchy as a prefab
- `node_save_prefab { node_id, path: "/assets/prefabs/x.zprefab" }` -> `{ prefab_path }`: the node and its descendants, root transform not stored. Terrains are refused.
- The scene node stays a plain node, not linked to the new prefab. For a linked instance, `mesh_load_from_asset` the prefab and remove the original (`node_remove`).

## Skeletal clips that came with a model
- Clips are on the instance root. `node_animation_list { node_id }` -> `clips[]` with `name`, `duration`, `weight`, `auto_play`, `playing`, `embedded`, `skeletons`, `tracks`. Imported clips have `auto_play: false`.
- Look at one in the editor: `node_animation_preview { node_id, clip }` loops it; `action: "stop"` restores the pose. A preview saves nothing.
- Start one in the game from a script on the instance root (`script_write_source`, then `node_attach_script { node_id, script_path }`):
```ts
import type { SceneNode } from '@zephyr3d/scene';
import { RuntimeScript } from '@zephyr3d/scene';

export default class extends RuntimeScript<SceneNode> {
  onAttached(host: SceneNode) {
    host.animationSet.playAnimation('Idle', { repeat: 0, fadeIn: 0.2 });
  }
}
```
- `node.animationSet`: `getAnimationNames()`, `playAnimation(name, { repeat, speedRatio, fadeIn, weight })` (`repeat` 0 = loop forever, the default), `stopAnimation(name, { fadeOut })`, `isPlayingAnimation(name)`. Cross-fade: `stopAnimation(old, { fadeOut: 0.3 })` then `playAnimation(next, { fadeIn: 0.3 })`.
- Never give a keyframe clip the name of an imported clip: `node_animation_set` replaces it.
- Many copies of one animated character: set the node property `GPUAnimation` to true on each instance root.

## Keyframe clips
- `node_animation_set { node_id, clip, tracks, auto_play?, duration?, weight? }` -> `{ clip, replaced }`. Undoable; replaces a clip of the same name on that node.
- Track: `{ type, keyframes: [{ time, value }], target_id?, interpolation?, property?, object_path?, name? }`; times in seconds, strictly increasing; `interpolation` is `linear` (default), `step` or `cubicspline-natural`.
  - `translation`, `scale`: [x, y, z]. `euler_rotation`: [x, y, z] in degrees (ZYX, like Rotation). `rotation`: quaternion [x, y, z, w].
  - `target_id` defaults to the clip node and must be the clip node or below it (inside a prefab instance, any node of the instance).
  - `property`: an animatable property of the clip node (names from `node_get_property_list`), or of the object reached along `object_path`; 1, 2, 3 or 4 numbers per key by property type. Non-animatable properties are rejected.
  - One track per value per target: `rotation` and `euler_rotation` on the same node conflict.
- Tracks set the whole local value: a translation track overrides where the node was placed, a rotation track its whole rotation. Put the moving part under a pivot (`node_create` a SceneNode at the placement or at the rotation axis, `node_set_parent` the part under it) and animate the pivot.
- Spinning: `euler_rotation` from `[0, 0, 0]` at 0 to `[0, 360, 0]` at the period loops seamlessly.
- `duration` defaults to the last keyframe time; looping uses it as the period.
- `auto_play: true` starts the clip looping whenever the scene is loaded, in the editor too, but a clip made now only starts with the next load: watch it with `node_animation_preview`. `scene_save` to keep clips.
- Example, a pivot turning once every 4 s:
  `{ node_id: pivot, clip: "Spin", auto_play: true, tracks: [{ type: "euler_rotation", keyframes: [{ time: 0, value: [0, 0, 0] }, { time: 4, value: [0, 360, 0] }] }] }`

## Check it in a play session
- `play_start` loads the scene file (it saves the current scene first when it has unsaved changes) and starts auto_play clips and scripts. Default mode is `step`.
- `play_step { seconds: 1, screenshot: true }` to see motion; `play_query { nodes: [id] }` to read the animated position/rotation at that frame; `play_logs { level: "error" }` for script errors with stacks. `play_stop` when done.
