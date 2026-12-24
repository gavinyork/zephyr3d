---
name: outdoor-world
description: Outdoor environments through MCP: ClipmapTerrain (size, heights, texture layers, grass), lakes and sea (Water), rivers, roads and foliage, the order that keeps them consistent, and how to check the result; read before building or editing a terrain-based scene.
---

# Outdoor worlds

## Basics
- 1 unit = 1 metre, Y up. Tool positions are world space; `[x, z]` pairs are ground positions.
- Toolsets: `terrain`, `water` (rivers, water interaction), `road`, `foliage`, plus `node`, `scene` and `editor` for nodes, properties and captures. Read schemas with `describe_toolset` before the first call.
- Guides (docs_read_guide): `editor/terrain-tools.md`, `terrain-runtime.md`, `editor/road-tools.md`, `editor/foliage-tools.md`, `foliage.md`, `water.md`, `sky.md`.
- `scene_checkpoint` before big steps (keeps the last 3); `editor_save_scene` after each finished stage.

## Build order
1. Terrain: size, then heights, then detail layers + splat, then grass layers + grass density.
2. Standing water (lakes, sea): `river_trace` stops at level Water nodes, and `terrain_find_depressions` counts the ground under them as drained.
3. Roads and rivers: create, fit profile, apply terrain. Applying carves the ground, clears grass along them, removes foliage there and can paint cut/fill or bed/bank detail layers.
4. Foliage: set layers, then scatter or paint, kept off roads and water.
5. Verify (last section) and save.

Why this order:
- `terrain_generate` replaces a whole map. Run after `road_apply_terrain` / `river_apply_terrain`, it wipes their carving, grass clearing and paint, and the original ground they keep goes stale. To regenerate later: `{ action: "restore" }` on every road and river, regenerate, then apply again.
- Nothing avoids roads or rivers by itself: grass density and foliage made after an apply grow on them.
- Changing the terrain `Resolution` or adding a grass layer after an apply makes later apply and restore fail ("maps changed size"). Restore first, or `{ action: "commit" }` to make the current ground the new original.
- Foliage removed by an apply is not kept: restore does not bring it back (undo does).

## Terrain: size
- `node_create { class: "ClipmapTerrain" }` gives 256 x 256 m with 1 m cells.
- It starts at its Position and extends along +X and +Z: the Position is a corner, not the centre. To centre a W-metre terrain on the origin, set Position `[-W/2, 0, -W/2]`.
- `node_set_properties`: `Resolution` `[nx, nz]` = height map texels (1-4096 per side); `Scale` `[c, 1, c]` = metres per texel. World size = Resolution x Scale: `[1024, 1024]` with `[2, 1, 2]` covers about 2 km.
- Scale y multiplies heights, Position y raises them all, rotation is ignored. Set the size before generating anything.
- `terrain_get_info { node_id }`: `world_region` (min/max [x, z]), `cell_size`, `height_range`, detail and grass layers. Read it before `terrain_generate`.

## Terrain: heights
- `terrain_generate { node_id, target: "height", source }`; `source` defines `function sample(p, api, input)` returning the world height of one texel.
- `p`: `x, z` (world), `u, v` (0..1 over the terrain), `i, j`, `width, depth`, `height` (current, world), `normal`, `slope` (degrees).
- `api.noise.fbm2(x, z, seed, octaves, lacunarity, gain)` and `api.noise.value2(x, z, seed)` return 0..1; `api.math` has `clamp`, `lerp`, `smoothstep`, `remap`. Island:
  `function sample(p, api) { const d = Math.hypot(p.u - 0.5, p.v - 0.5) * 2; const n = api.noise.fbm2(p.x * 0.01, p.z * 0.01, 7, 5); return (1 - api.math.smoothstep(0.5, 1, d + n * 0.3)) * 30 - 2; }`
- There is no sculpt brush over MCP. Raise, lower or flatten an area by returning `p.height` plus a masked offset (e.g. a smoothstep of the distance to a centre). A script sees one texel, not its neighbours: build smoothness into the function.
- Heights are stored as half floats: the step is about 1/1000 of the stored value (6 cm at 100 m, 0.5 m above 512 m). Keep heights moderate around the terrain's Position y.
- The script runs once per texel in a worker: for 2048+ texels a side raise `timeout_ms` (default 120000, at most 600000).

## Terrain: texture layers
- Import textures first (`asset_import_from_url`), or make them with `texture_generate` (seamless: `tileable: true` and noise with a period, see its description; normal maps with `output: "normal"`), then `terrain_set_detail_layers { node_id, layers: [{ albedo, normal?, uv_scale, roughness }] }`: at most 8, replacing all layers.
- `uv_scale` is repeats across the whole terrain (default 100): terrain size / texture tile size in metres.
- Then `terrain_generate { target: "splat" }` returning an array of weights, one per layer (normalized), or one layer index; choose from `p.height` and `p.slope` (rock on steep slopes, sand near the water line).
- `rvt: true` (WebGPU only) blends the layers once into a virtual texture: cheaper shading, required for `hex_tiling`, and lets road shoulders blend into the ground. Same as the terrain property `RuntimeVirtualTexture`.

## Terrain: grass
- `terrain_set_grass_layers { node_id, layers }`: `kind: "blade"` is procedural geometry, no texture, WebGPU only; `kind: "card"` needs a texture with alpha and works everywhere. `draw_distance` default 150 m.
- Existing layers are updated in order and cannot change kind: pass them first. Unknown `settings` keys are rejected. `terrain_remove_grass_layer { node_id, layer }` removes one; the layers after it move down one index.
- Then `terrain_generate { target: "grass", grass_layer, source }` returning density 0..1 (0 on steep slopes, under water, on rock).
- The density map has one texel per Resolution unit; `cells_per_texel` (at most 32 with GPU placement, 8 otherwise) caps blades per texel at its square.

## Lakes and sea (Water)
- `node_create { class: "Water" }` at the scene root (no `parent_id`). Its extent is Position +/- Scale x and z (half sizes: the default Scale 1 is only 2 x 2 m). Position y is the water level; the terrain hides the water where the ground is higher.
- Lake: `terrain_find_depressions { terrain_id }` lists basins with `spill_level` and `bounds` [minX, minZ, maxX, maxZ] (it changes nothing). Put the Water at the bounds centre, y a little below `spill_level`, Scale = half the bounds plus a margin.
- Sea: Position y = sea level, `Infinite: true`; terrain below that level is the sea floor.
- Waves: property `WaveGenerator`, value `{ class, properties }`, class `FBMWaveGenerator` (default, general), `FFTWaveGenerator` (open ocean, 2D `Wind` vector, costs more GPU) or `GerstnerWaveGenerator` (short waves for pools a few metres across).
- `ShoreWaveHeight` > 0 adds breaking shore waves (WebGPU; reads the first terrain). List the other properties with `node_get_property_list`.

## Rivers
- `river_create { terrain_id, courses }` makes a River under the terrain. A course is `{ points: [[x, z], ...] from the source downstream, source_flow (m3/s, default 0.5), outlet? }`. `courses: []` is allowed, to add courses with `river_trace`.
- A River is a Water node: set its look (colour, waves, foam) with `node_set_properties`.
- Width = `width_coefficient` (default 3) x sqrt(flow): 0.5 m3/s is about 2 m wide, 10 m3/s about 9.5 m.
- `river_trace { node_id, source: [x, z] }` follows the ground downhill; `sketch: [[x, z], ...]` routes near a rough path. It ends at another course (becoming a tributary), standing water, the terrain edge or a pit (`ends_at`). `dry_run: true` returns the path only.
- Then `river_fit_profile { node_id }` (levels never rise downstream), then `river_apply_terrain { node_id, bed_layer?, bank_layer? }`.
- Check `river_get_info` warnings: water above the ground beside the river, falls steeper than `max_slope_percent`.

## Roads
- `road_create { terrain_id, points: [[x, z], ...], width, shoulder_width, material? }` makes a RoadSpline under the terrain (width 6 m and shoulders 1 m by default).
- The road follows its point heights, not the ground: with `y_mode: "terrain"` the points start on the ground, but the curve between them can float or dig in.
- `road_get_info`: tightest bend, steepest grade, cut/fill against the ground, warnings (bends too tight for the width, points off the terrain).
- `road_fit_profile { node_id }` (`window_m` 30, `max_grade_percent` 12) smooths the point heights; then `road_apply_terrain { node_id, cut_layer?, fill_layer? }` builds a bench under the road with cut and fill slopes, clears grass and removes foliage along it.
- At most 2000 points per road or river course. Turn on the terrain runtime virtual texture (WebGPU) so the shoulders blend into the ground.

## Foliage
- Source assets: a `.zprefab` or a model (`.glb`, `.gltf`). `asset_import_model { url | src_path, dest_dir }` returns `prefab_path` and generates LODs by default, which large scanned trees and rocks need. Meshes made with `model_generate_begin` can be grouped and saved with `node_save_prefab`.
- `node_create { class: "FoliageSystem", parent_id: <terrain id> }`: it must be under the terrain; instances stand on it and follow it when it is reshaped.
- `foliage_set_layers { node_id, layers: [{ asset, cull_distance, impostor, impostor_distance, collision, generation }] }` (cull 300 m, impostors from 80 m by default).
  - The array replaces the whole layer list: always pass every layer. A layer whose asset changes loses its instances.
  - `impostor: true` for forests; `collision` with a trunk `radius` for trees that vehicles must hit.
- `foliage_scatter { node_id, layer, spacing, source }`: `function place(p, api, input)` over the terrain (or `region`) returns false, true, a keep probability 0..1, or `{ probability, scale, rotation, y_offset }`. `p` has `x, z, u, v, height, normal, slope, random`. `mode: "add"` keeps existing instances; `avoid_layers` keeps clear of other layers (trees vs rocks).
- `foliage_paint { node_id, layer, strokes: [{ center, radius }], density }` grows instances from the layer `generation` (`spacing` 4, `slope_range`, `height_range`, `scale_range`).
- Keep foliage out of water with `p.height` (or `height_range`) above the water level plus a margin.
- Keep it off roads and rivers, one of:
  - pass their centre points (from `road_get_info` / `river_get_info`) as `input` and reject candidates near them;
  - `foliage_erase { node_id, center, radius }` along them afterwards;
  - run the `*_apply_terrain` tools again with the same arguments: same earthworks, and the foliage in the corridor is removed. Safe only if no terrain map was regenerated since the first apply.
- Dense forests are expensive: scatter in batches, save between them, check `foliage_get_info` counts and `editor_frame_timing`.

## Lighting
- An outdoor scene needs a sun: `node_create { class: "DirectionalLight" }` becomes the sun light when there is none; aim it with its `Rotation` property. The scene sky (`SkyType`) defaults to `scatter`; see `sky.md`.

## Verify
- `scene_outline` (standard detail) gives the world bounds of every node and its subtree: terrain extent and height range, water, roads, rivers, foliage.
- `terrain_sample_height { points: [[x, z], ...] }` (up to 10000): height, normal, slope, `inside`. Use it to place cameras and props a little above the ground.
- `road_get_info`, `river_get_info`, `foliage_get_info` for warnings and counts.
- `scene_capture_view { views: [...] }` (up to 8 poses with `position` and `target`): an aerial view looking down over the whole terrain, then ground-level views with the eye about 1.7 m above a sampled height.
- Caches (terrain detail, GI, sky) stay centred on the editor camera: for a sharp close-up far from it, first move it with `camera_look_at { position, target }`.
