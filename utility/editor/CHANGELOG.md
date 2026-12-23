# Change Log - @zephyr3d/editor

This log was last generated on Wed, 23 Dec 2026 11:45:36 GMT and should not be manually modified.

## 0.8.0
Wed, 23 Dec 2026 11:45:36 GMT

### Minor changes

- New Exposure Assistant in the View menu for setting the camera exposure by measurement instead of by eye: it meters the view or a grey ball placed in the scene, shows the luminance histogram with the clipped and crushed shares, and applies the result to the camera's EV100, ISO, shutter time or aperture. It can also fix the exposure auto exposure has settled at as a manual one. The same measurement is available over MCP as camera_exposure_meter.

## 0.7.0
Tue, 22 Dec 2026 17:25:49 GMT

### Minor changes

- Record Pipelines can stand in for another browser: import that browser's WebGPU device profile (its features and limits, read by a script run in its console), and the preview takes that browser's paths and records its pipelines in the same cache as this browser's.
- Build Project on the desktop opens the dist folder when done instead of downloading the build as a zip, which Build Options can turn off; builds kept in memory (read-only and remote projects, the browser editor) are still downloaded.
- The property panel shows a property's description as a tooltip on object and object-array headers and on inline array element rows too, and on script parameters declared with a description; the new script template has examples.
- Add the ?gpumarkers URL parameter to the editor, its previews and published pages, naming the GPU commands by render graph pass, profile scope and shadow cascade in frame captures (WebGPU only).
- The editor_frame_timing MCP tool can time each render graph pass (passes: true), and the new scene_visibility_stats tool reports how many of the drawables and triangles the active camera draws show in the image.
- Add rivers: Add > River places a River on the terrain, and the River panel adds tributaries and edits courses and points on the terrain (drag to move, Alt+drag to raise, Ctrl+click to insert). Trace adds a course running down the drainage from a click, and Sketch one along a stroke. Fit profile sets the water levels to the ground, and Fit terrain carves the channels into the terrain, keeping the original ground so Restore terrain can put it back and Commit terrain keeps the result.
- Add MCP tools for rivers (river_create, river_update, river_get_info, river_fit_profile, river_apply_terrain, river_trace) and terrain_find_depressions, which lists where water would pool with the level it spills over at. MCP tool results return arrays of up to 10000 items instead of 1000.
- Add MCP animation tools: node_animation_list, node_animation_set (creates or replaces a keyframe clip, optionally playing whenever the scene loads), node_animation_delete and node_animation_preview.
- MCP property updates (node_set_properties, scene_set_properties, material_set_properties) can set fields of the elements an object array already holds, such as the JointDynamics of a character, and are checked in full before any is applied, with the values already set put back if one fails. Material edits over MCP reach the other loaded copies of the material asset the scene draws.
- The model import dialog gains Skip Unweighted Spring Chains, on by default, which leaves out spring chains whose bones move no vertex; asset_import_model over MCP takes skip_unused_joint_dynamics likewise.
- Scene Hierarchy rows gain buttons to cycle a node between visible, hidden and inherit, to delete it, and to start and stop editing terrains, foliage, roads and rivers. Undoing a deletion or a reparent puts the nodes back at their place among their siblings, and the desktop app proposes Documents/Zephyr3dProjects for new projects.
- Add Debug overlay on key to the Build Options: pressing the chosen key (F2, F4, F8 or F9) in the built project shows and hides the debug overlay with the frame rate, CPU and GPU times and the slowest render passes. Off by default.
- Add Shadow Cache to the View menu, tinting the view by how the shadow of a directional light caching it was drawn this frame, and the shadow_cache_stats MCP tool. ShadowCaching now also shows for lights with a single cascade.

### Patches

- Place the grid labels of the scene view by the output size, so they stay in place when the camera renders at a reduced resolution.
- Opening or creating a scene with reset_view false, or restoring a scene checkpoint, over MCP no longer leaves the Scene Hierarchy empty and the Inspector on the previous scene; reset_view false now keeps the current camera pose.
- MCP gives nodes inside prefab instances ids unique in the scene, so tools reach the node of every instance rather than only the first, and scene_checkpoint keeps its own copies of the scene's embedded files, so taking a checkpoint no longer overwrites the saved terrain and foliage with unsaved edits.
- Rebaking an impostor of an asset that no longer lets light through deletes the subsurface atlas left by an earlier bake.
- Selecting a node with a large hierarchy, such as a foliage system, no longer costs much CPU every frame: the selection box takes the bounds of batch groups as they are instead of walking their meshes, and is computed once a frame.
- Impostor baking records how far forward each baked view reaches, so foliage impostors no longer show through buildings in front of them; existing impostors are baked again once.

## 0.6.2
Thu, 03 Dec 2026 16:52:40 GMT

### Patches

- Write the asset manifest with every build, listing the baked mesh fields it ships, so the built player no longer requests the field of each unbaked mesh.

## 0.6.1
Thu, 03 Dec 2026 15:09:15 GMT

### Patches

- Show the editor's own version in the About dialog, which read 0.5.0 in 0.6.0.

## 0.6.0
Thu, 03 Dec 2026 11:33:36 GMT

### Minor changes

- Add built-in plugins, among them Publish to Cloudflare R2: Project > Build and Upload to R2 builds the project and uploads only the changed files to an R2 bucket (desktop app).
- Ask for build options before Build Project, kept per project, with Minify JavaScript, which minifies the build's ES modules with terser and caches the results in the project.
- Keep the secret settings of plugins encrypted by the system like the LLM API keys, showing only whether each is set.

### Patches

- Fix the MCP property list overflowing the stack on every node, keep MCP scene checkpoints restorable after the editor page reloads, and leave the checkpoints out of builds.
- Stop shipping the retired @zephyr3d/runtime module in builds, and fail a build whose engine modules are missing from the editor instead of shipping a broken one.

## 0.5.0
Wed, 02 Dec 2026 17:36:49 GMT

### Minor changes

- Add a road edit tool and road MCP tools.
- Bake foliage impostors from the asset browser and expose impostor settings through foliage MCP tools.
- Add Mark and Diff to the device information window, and read and set embedded object properties through MCP.

### Patches

- Fix MCP physics collider fitting, road terrain commit and plugin message issues.

## 0.4.0
Fri, 06 Nov 2026 12:12:00 GMT

### Minor changes

- Drop the WebGL1 target; projects targeting WebGL now use WebGL2.
- Opt-in asset compression: per-texture .zmeta settings, KTX2 textures and meshopt meshes built in a background derived data cache and shipped through an asset manifest.
- Generate mesh levels of detail by minimum triangle count at import; add wireframe and LOD coloration views to the View menu.
- Builds show an HTML loading screen until the startup scene is drawn.
- Add rigid body physics: Add Physics presets with undo, outlines of colliders, joints and wheels, scene physics settings with a collision layer editor, simulation in Play and Preview, and builds that ship the physics engine only when a project uses it.
- Extend the MCP tools to terrain (height sampling, scripted height/splat/grass generation, detail and grass layers), node_create for every Add menu class, foliage, physics presets, SDF bake and queries, water interaction, GI probe and voxel queries, the pipeline recorder, frame timing and preview console logs.
- Add foliage editing: a layer list, a density mask painting brush and deterministic regeneration.
- Add WebGPU compute erosion brushes with persistent hydraulic flow and wind sediment transport. Collider outlines are now hidden by default behind View > Show Colliders.
- Add the Bake SDF dialog (Mesh Settings > Bake SDF) and the Distance Field view.
- Record the pipelines a project preview uses into pipeline-cache.json, ship it with builds and compile it on the loading screen before the startup scene starts.
- Show a default loading screen with the engine logo and progress in builds and previews, and preload the assets each scene requests.
- Add Create Example Scene (Cornell Box, Buildings, Terrain).

### Patches

- Add serializable GPU cloth component.

## 0.3.16
Mon, 14 Sep 2026 20:07:40 GMT

### Patches

- Support retarget reference pose configuration for skeletons; fix humanoid retargeting of root and pelvis position; fix external retarget pose bone namespace matching.
- Fix the plugin menu not refreshing when a project is first opened.
- Improve resource service handling and import option dialogs

## 0.3.15
Tue, 01 Sep 2026 07:54:12 GMT

### Patches

- Material workflow: switch a material instance's parent material, clone materials, material preview toggle, resizable instance property panel, HDR color parameter editing, and instance sync after parent material hot reload.
- Add editor support for the eye and hair materials.
- Assets: drag scene nodes into the asset window to create prefabs, drag .zmsh geometry into the scene, export default zmsh primitives to GLB, clone primitives, and a unified import source-reference toggle with FBX reference mode.
- Project settings: morph target limit and active morph upload limit, skin influence limit (with runtime downgrade notice).
- A batch of UI/interaction fixes: asset tree expansion state and occasional jump back to root, first-click focus in property panel text fields, script panel conditional visibility and duplicate array entries, Shift to batch expand/collapse, Ctrl+D duplicate, AABB editing, hidden dev-server child process window, and plugin unload lifecycle.

## 0.3.14
Thu, 06 Aug 2026 08:52:56 GMT

### Patches

- Store terrain grass as density maps instead of per-instance data

## 0.3.13
Tue, 04 Aug 2026 10:43:23 GMT

### Patches

- Improve LLM/MCP

## 0.3.12
Sun, 19 Jul 2026 16:11:50 GMT

### Patches

- Add profiler window for render graph GPU timings

## 0.3.11
Thu, 16 Jul 2026 11:10:12 GMT

### Patches

- Upgrade engine version

## 0.3.10
Sat, 11 Jul 2026 13:49:41 GMT

### Patches

- Adjust camera when editing primitive

## 0.3.9
Fri, 10 Jul 2026 09:44:15 GMT

### Patches

- Add primitive editor
- Fix PCSS for point light

## 0.3.8
Mon, 06 Jul 2026 06:18:13 GMT

### Patches

- Add graph profiler

## 0.3.7
Thu, 02 Jul 2026 20:22:25 GMT

### Patches

- Add icon for macOS version of editor

## 0.3.6
Thu, 02 Jul 2026 18:25:31 GMT

### Patches

- Update electron builder configurations.

## 0.3.5
Thu, 25 Jun 2026 08:26:57 GMT

### Patches

- Fix external library not working

## 0.3.4
Tue, 23 Jun 2026 16:50:23 GMT

### Patches

- Improve editor workflow

## 0.3.3
Thu, 04 Jun 2026 07:58:17 GMT

### Patches

- Integrate new loader API
- Fix project compilation error

## 0.3.2
Tue, 19 May 2026 07:41:46 GMT

### Patches

- Fix custom input doesnot correctly handle double-click
- Add text node support

## 0.3.1
Tue, 12 May 2026 11:06:29 GMT

### Patches

- Add README.md

## 0.3.0
Tue, 12 May 2026 03:53:58 GMT

### Minor changes

- Add standalone version by electron

### Patches

- Add in-editor LLM support

## 0.2.0
Wed, 29 Apr 2026 18:55:40 GMT

### Minor changes

- Add plugin system

## 0.1.1
Mon, 04 Nov 2024 16:19:45 GMT

_Initial release_

