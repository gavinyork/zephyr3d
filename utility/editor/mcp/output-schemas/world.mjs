// Output schemas of the terrain, foliage, road, water, navigation and gi tools.

import { any, arr, bool, enumOf, int, map, num, obj, result, str, vec } from './schema.mjs';

// ---------------------------------------------------------------------------------------------
// Shared pieces

/** The ground kept with a road or river by its apply-terrain tool */
const TERRAIN_BASE = obj(
  {
    tiles: int('Number of height, splat and grass map tiles kept'),
    bytes: int('Size of the kept ground in bytes'),
    readable: bool('Whether the kept ground is in a format the editor can read')
  },
  'Ground kept by the apply-terrain tool so it can be put back; null when the terrain was not fitted or the fit was committed'
);

/** A world box as { min, max } */
const BOUNDS3 = (description) =>
  obj(
    { min: vec('World [x, y, z] of the lower corner'), max: vec('World [x, y, z] of the upper corner') },
    description
  );

/** A place along a road */
const ROAD_AT = (description) =>
  obj(
    {
      s: num('Distance along the center line in meters'),
      position: vec('World [x, z] of the place')
    },
    description
  );

const ROAD_INFO = obj(
  {
    node_id: str('Persistent id of the RoadSpline node'),
    name: str('Node name'),
    terrain_id: str('Persistent id of the terrain the road is on, null when it is on none'),
    closed: bool('Whether the road is a loop'),
    width: num('Road width in meters'),
    shoulder_width: num('Shoulder width on each side in meters'),
    surface_tag: str('Kind of surface, for game code'),
    material: str('Asset path of the road material, empty for the default'),
    shoulder_material: str('Asset path of the shoulder material, empty for the default'),
    uv_tile_length: num('Meters along the road per texture repeat'),
    uv_tile_width: num('Meters across the road per texture repeat'),
    sample_spacing: num('Meters between mesh cross sections'),
    chunk_length: num('Meters per drawn and culled stretch'),
    collision: bool('Whether the road has colliders'),
    friction: num('Friction of the road surface'),
    terrain_base: TERRAIN_BASE,
    length: num('Length of the center line in meters'),
    num_points: int('Number of control points'),
    num_chunks: int('Number of drawn stretches'),
    bounds: BOUNDS3('World bounds of the road and its shoulders, null when it has no length'),
    min_radius: num('Tightest bend radius of the center line in meters, null when it has no bend'),
    min_radius_at: ROAD_AT('Where the tightest bend is, null when it has no bend'),
    max_grade_percent: num('Steepest grade in percent'),
    max_grade_at: ROAD_AT('Where the steepest grade is'),
    max_bank: num('Largest bank in degrees'),
    profile: obj(
      {
        max_above_ground: num('Farthest the center line runs above the ground (fill) in meters'),
        max_above_ground_at: ROAD_AT('Where the center line runs farthest above the ground'),
        max_below_ground: num('Farthest the center line runs below the ground (cut) in meters'),
        max_below_ground_at: ROAD_AT('Where the center line runs farthest below the ground')
      },
      'How far the center line leaves the current ground; null when the road is on no terrain'
    ),
    points: arr(
      obj({
        index: int('Index of the control point'),
        position: vec('World [x, y, z]'),
        s: num('Distance along the center line in meters'),
        width: num('Road width at the point in meters'),
        bank: num('Bank in degrees, positive raises the right edge'),
        handle_mode: enumOf(['auto', 'aligned', 'free'], 'How the curve handles of the point are set'),
        ground_height: num('Terrain height under the point, null off the terrain'),
        above_ground: num('Height of the point above the terrain, negative below; null off the terrain')
      }),
      'The control points in order of travel'
    ),
    warnings: arr(
      str(),
      'Problems found: points off the terrain, bends too tight for the width, too few points'
    )
  },
  'The road and how drivable it is'
);

/** The water at a place along a river course */
const FLOW_FIELDS = {
  flow: num('Flow in cubic meters per second'),
  width: num('Water width bank to bank in meters'),
  depth: num('Mean water depth in meters'),
  speed: num('Mean water speed in meters per second'),
  froude: num('Froude number; above 1 the water runs supercritical (rapids)'),
  slope_percent: num('Fall of the water surface in percent')
};

const RIVER_COURSE = obj({
  node_id: str('Persistent id of the RiverSpline course node'),
  name: str('Course name'),
  source_flow: num('Flow at the source in cubic meters per second'),
  outlet_id: str('Persistent id of the course it flows into, null for none'),
  num_points: int('Number of control points'),
  junction: obj(
    {
      outlet_id: str('Persistent id of the course it joins'),
      s_on_outlet: num('Distance along the outlet where it joins, in meters'),
      distance: num('Distance in meters from its last point to the center line of the outlet')
    },
    'Where it joins its outlet; absent when it joins none'
  ),
  length: num('Length in meters; absent for a course with fewer than 2 points'),
  end_flow: num('Flow at the end in cubic meters per second'),
  fall: num('Drop of the water level from source to end in meters'),
  max_froude: num('Largest Froude number along the course'),
  points: arr(
    obj({
      index: int('Index of the control point'),
      position: vec('World [x, y, z], y the water level'),
      s: num('Distance from the source in meters'),
      set: obj(
        {
          width: num('Width set at the point in meters'),
          depth: num('Depth set at the point in meters'),
          speed: num('Speed set at the point in meters per second')
        },
        'Values set at the point; only those set are present'
      ),
      ...FLOW_FIELDS,
      ground_height: num('Terrain height under the point, null off the terrain'),
      water_above_ground: num('Water level above the terrain in meters, negative below; null off the terrain')
    }),
    'The control points from the source downstream'
  ),
  profile: arr(
    any(
      'A sample of the course: { s (meters from the source), position (world [x, y, z], y the water level), flow, width, depth, speed, froude, slope_percent, ground_height (null off the terrain) }; a string note if the list was cut short'
    ),
    'The water sampled every profile_spacing meters from the source'
  )
});

const RIVER_INFO = obj(
  {
    node_id: str('Persistent id of the River node'),
    name: str('Node name'),
    terrain_id: str('Persistent id of the terrain the river is on, null when it is on none'),
    width_coefficient: num('Width in meters of a course carrying 1 cubic meter per second'),
    roughness: num("Manning's roughness of the bed"),
    max_slope_percent: num('Steepest fall of the water surface the profile fit keeps to, in percent'),
    mesh_spacing: num('Meters between the surface mesh vertices'),
    bank_overlap: num('Meters the surface reaches past the width on each side'),
    terrain_base: TERRAIN_BASE,
    bounds: BOUNDS3('World bounds of the river, null when it has no surface'),
    courses: arr(RIVER_COURSE, 'The courses of the river'),
    warnings: arr(
      str(),
      'Problems found: steep falls, the level rising downstream, rapids, water above the ground beside it, tributaries off their outlet, points off the terrain, too few points'
    )
  },
  'The river and the water along its courses'
);

/** What an apply-terrain call did */
const TERRAIN_FIT_FIELDS = {
  action: enumOf(['apply', 'restore', 'commit'], 'What was done'),
  texels_changed: int('Height map texels changed (apply)'),
  max_cut: num('Deepest cut into the ground in meters (apply)'),
  max_fill: num('Highest fill above the ground in meters (apply)'),
  cut_volume_m3: num('Volume of ground cut away in cubic meters (apply)'),
  fill_volume_m3: num('Volume of ground filled in cubic meters (apply)'),
  grass_texels_changed: int('Grass density texels changed (apply)'),
  foliage_removed: int('Foliage instances removed (apply)'),
  bounds: vec('World [minX, minZ, maxX, maxZ] of the changed ground, null when nothing changed (apply)'),
  tiles_restored: int('Kept ground tiles put back (restore)'),
  kept_tiles_dropped: int('Kept ground tiles dropped (commit)'),
  kept_tiles: int('Ground tiles kept after the call')
};

const FOLIAGE_COUNTS = {
  layer: int('Layer index'),
  painted: int('Painted instances of the layer, grown from its density mask'),
  placed: int('Placed instances of the layer, scattered or placed directly'),
  layer_count: int('All instances of the layer')
};

const VOXEL_STATE = enumOf(
  ['unsupported', 'unknown', 'pending', 'ready', 'failed'],
  'How the voxel scene holds the material: unsupported (cannot be voxelized), unknown (not wanted yet), pending, ready or failed; null while GI is off'
);

const SDF_FIELD_STATE = enumOf(
  ['loading', 'ready', 'missing', 'failed', 'no_asset'],
  'State of the baked field: loading, ready, missing (not baked), failed, or no_asset for a mesh without a mesh asset'
);

const GLOBAL_SDF_STATS = obj(
  {
    levels: int('Clipmap levels'),
    resolution: int('Voxels per axis of a level'),
    voxel_sizes: vec('Voxel size of each level in meters'),
    origins: arr(vec(), 'World [x, y, z] of the lower corner of each level'),
    dirty_bricks: int('Bricks waiting to be rebuilt'),
    last_bricks: int('Bricks rebuilt by the last update'),
    total_bricks: int('Bricks rebuilt so far'),
    terrain: bool('Whether the terrain is in the field'),
    waterline_rebuilds: int('Waterline grids built so far')
  },
  'State of the global clipmap field around the camera; null without WebGPU'
);

// ---------------------------------------------------------------------------------------------

export default {
  // Terrain

  terrain_get_info: result({
    info: obj(
      {
        resolution: vec('Terrain resolution [x, z]'),
        height_map_size: vec('Height map [width, depth] in texels'),
        height_map_format: str('Texture format of the height map'),
        world_region: obj(
          { min: vec('World [x, z] of the lower corner'), max: vec('World [x, z] of the upper corner') },
          'World area the terrain covers'
        ),
        cell_size: vec('World size [x, z] of a height map texel in meters'),
        height_scale: num('Vertical scale of the height map'),
        base_height: num('World height of height 0'),
        height_range: vec('Lowest and highest terrain height [min, max] in world units'),
        splat_map_size: vec('Splat map [width, depth] in texels'),
        max_detail_layers: int('Most detail layers the splat map can blend'),
        rvt_enabled: bool('Whether the runtime virtual texture is on'),
        detail_layers: arr(
          obj({
            albedo: str('Asset path of the albedo texture, empty for none'),
            normal: str('Asset path of the normal map, empty for none'),
            uv_scale: num('Texture repeats over the whole terrain'),
            roughness: num('Roughness of the layer'),
            hex_tiling: bool('Whether hex tiling breaks up the texture repetition'),
            hex_params: vec('Hex tiling [rotation, scale, contrast]')
          }),
          'Texture layers the splat map blends'
        ),
        grass_layers: arr(
          obj({
            kind: enumOf(['card', 'blade'], 'card: textured crossed cards; blade: procedural blades'),
            seed: num('Placement seed of the layer'),
            texture: str('Asset path of the grass texture, empty for none'),
            blade_width: num('Blade or card width in meters'),
            blade_height: num('Blade or card height in meters'),
            draw_distance: num('Distance in meters beyond which the grass is not drawn'),
            far_density: num('Density kept at the draw distance, 0 to 1'),
            density_map_size: vec('Density map [width, depth] in texels'),
            cells_per_texel: num('Grass cells per density map texel'),
            ground_occlusion: num('How much the ground darkens under full-density grass, 0 to 1'),
            cast_shadow: bool('Whether the blades cast sun shadows; blade layers only'),
            self_shadow: num('How much the blades keep direct light off their lower parts; blade layers only')
          }),
          'Grass layers'
        )
      },
      'The terrain; null when it was not found'
    )
  }),

  terrain_sample_height: result({
    terrain_id: str('Persistent id of the terrain sampled'),
    samples: arr(
      obj({
        x: num('World x'),
        z: num('World z'),
        height: num('Terrain height in world units, null off the terrain'),
        normal: vec('Unit normal [x, y, z]; absent off the terrain'),
        slope: num('Slope in degrees from horizontal; absent off the terrain'),
        inside: bool('Whether the point is on the terrain')
      }),
      'One sample per point, in order'
    )
  }),

  terrain_find_depressions: result({
    depressions: arr(
      obj({
        lowest: vec('World [x, y, z] of the lowest ground'),
        spill_level: num('Water level at which it spills over, world height'),
        max_depth: num('Deepest water when full, in meters'),
        area_m2: num('Water area when full in square meters'),
        volume_m3: num('Water volume when full in cubic meters'),
        bounds: vec('World [minX, minZ, maxX, maxZ]'),
        pour_point: vec('World [x, y, z] where it spills over')
      }),
      'Depressions, largest volume first'
    ),
    total: int('Number of depressions found, before max_results'),
    standing_water_bodies: int('Level Water nodes taken as places where water leaves the terrain'),
    ms: int('Time taken in milliseconds')
  }),

  terrain_generate: result({
    result: obj(
      {
        target: enumOf(['height', 'splat', 'grass'], 'Map generated'),
        grid_size: vec('[width, depth] of the generated map in texels'),
        value_range: vec('Smallest and largest value returned [min, max]; null for a splat map')
      },
      'What was generated'
    )
  }),

  terrain_set_detail_layers: result({}),

  terrain_set_grass_layers: result({
    num_layers: int('Number of grass layers now')
  }),

  terrain_remove_grass_layer: result({
    num_layers: int('Number of grass layers now')
  }),

  // Foliage

  foliage_get_info: result({
    info: obj(
      {
        terrain_id: str('Persistent id of the terrain the foliage stands on, null for none'),
        world_offset: vec('World [x, y, z] of the foliage system; foliage space is world space minus this'),
        chunk_size: num('Edge of the square draw and cull chunks in meters'),
        mask_cell_size: num('Edge of a density mask cell in meters'),
        num_instances: int('Instances over all layers'),
        layers: arr(
          obj({
            asset: str('Asset path the layer scatters'),
            count: int('All instances of the layer'),
            generation: obj(
              {
                spacing: num('Candidate grid cell in meters'),
                scale_range: vec('Uniform scale range [min, max]'),
                slope_range: vec('Slope range in degrees [min, max]'),
                height_range: vec('World height range [min, max], null for no limit'),
                y_offset: num('Height above the surface in meters'),
                random_yaw: bool('Whether instances turn randomly about Y'),
                seed: num('Seed of the candidate grid'),
                surface: enumOf(['terrain', 'any'], 'What painted instances stand on'),
                place_script: str('Script deciding each candidate, empty for none')
              },
              'How painted instances grow'
            ),
            generated_count: int('Painted instances, grown from the density mask'),
            placed_count: int('Placed instances, scattered or placed directly'),
            mask_tiles: int('Painted tiles of the density mask'),
            mask_bounds: vec(
              'Foliage-space [minX, minZ, maxX, maxZ] of the painted mask, null when nothing is painted'
            ),
            cast_shadow: bool('Whether instances cast shadows'),
            cull_distance: num('Distance in meters beyond which instances are hidden'),
            align_to_normal: num('0 keeps instances upright, 1 tilts them with the ground'),
            impostor: bool('Whether far instances are drawn as impostors'),
            impostor_distance: num('Distance in meters beyond which instances are impostors'),
            impostor_lod: int('Mesh level of detail the impostor is baked from'),
            fade_distance: num('Width in meters of the bands instances dither over'),
            collision: obj(
              {
                shape: enumOf(['box', 'sphere', 'capsule', 'cylinder', 'asset'], 'Collider shape'),
                radius: num('Sphere, capsule or cylinder radius'),
                height: num('Total capsule or cylinder height'),
                size: vec('Full box size [x, y, z]'),
                offset: vec('Shape centre [x, y, z]'),
                friction: num('Friction'),
                restitution: num('Bounciness'),
                layer: num('Collision layer')
              },
              'Colliders of the instances, null for none'
            ),
            local_bounds: obj(
              {
                min: vec('Foliage-space [x, z] of the lower corner'),
                max: vec('Foliage-space [x, z] of the upper corner')
              },
              'Bounds of the instances in foliage space, null when there are none'
            )
          }),
          'The layers'
        )
      },
      'The foliage system; null when it was not found'
    )
  }),

  foliage_set_layers: result({
    num_layers: int('Number of layers now')
  }),

  foliage_scatter: result({
    result: obj(
      {
        layer: int('Layer index'),
        candidates: int('Candidate points the script was asked about'),
        placed: int('Instances placed'),
        layer_count: int('All instances of the layer now')
      },
      'What was scattered'
    )
  }),

  foliage_erase: result({
    removed: int('Instances removed')
  }),

  foliage_paint: result({
    result: obj(
      { ...FOLIAGE_COUNTS, mask_tiles: int('Painted tiles of the density mask of the layer') },
      'The layer after painting'
    )
  }),

  foliage_regenerate: result({
    result: obj({ layers: arr(obj(FOLIAGE_COUNTS), 'Each layer regrown') }, 'The layers after regrowing')
  }),

  // Roads

  road_create: result({
    node_id: str('Persistent id of the new RoadSpline node'),
    info: ROAD_INFO
  }),

  road_update: result({
    info: ROAD_INFO
  }),

  road_get_info: result({
    info: ROAD_INFO
  }),

  road_fit_profile: result({
    info: ROAD_INFO
  }),

  road_apply_terrain: result({
    result: obj(
      TERRAIN_FIT_FIELDS,
      'What was done; fields marked apply, restore or commit come with that action'
    )
  }),

  // Rivers and water

  river_create: result({
    node_id: str('Persistent id of the new River node'),
    course_ids: arr(str(), 'Persistent ids of the new courses, in the order given'),
    info: RIVER_INFO
  }),

  river_update: result({
    info: RIVER_INFO
  }),

  river_get_info: result({
    info: RIVER_INFO,
    flow: arr(
      obj({
        position: vec('World [x, z] asked about'),
        velocity: vec('Water velocity [x, z] in meters per second'),
        speed: num('Water speed in meters per second')
      }),
      'The current at the flow_at points; present only when flow_at was given'
    )
  }),

  river_trace: result({
    course_id: str('Persistent id of the new course, null for a dry run'),
    ends_at: enumOf(['course', 'outlet', 'depression', 'sketch_end', 'max_length'], 'Why the path ends'),
    outlet_id: str('Persistent id of the course it flows into, null for none'),
    length: num('Length of the path in meters'),
    points: arr(
      any('World [x, y, z] of a control point; a string note if the list was cut short'),
      'Control points of the path from the source'
    ),
    info: RIVER_INFO
  }),

  river_fit_profile: result({
    info: RIVER_INFO,
    fit: arr(
      obj({
        node_id: str('Persistent id of the course'),
        name: str('Course name'),
        pinned_to_outlet: bool('Whether its end was held to the level of its outlet'),
        max_deviation: num(
          'Largest gap in meters between the fitted profile and the level through the points'
        ),
        max_above_target: num('Most the water stands above the ground less bank_height, in meters'),
        max_above_target_s: num('Where that is, in meters from the source'),
        max_below_target: num('Most the water lies below the ground less bank_height, in meters'),
        max_below_target_s: num('Where that is, in meters from the source'),
        at_max_slope: arr(vec(), 'Stretches [s0, s1] falling at the max slope, where falls belong'),
        samples_off_terrain: int('Ground samples that fell off the terrain')
      }),
      'How each course was fitted'
    )
  }),

  river_apply_terrain: result({
    result: obj(
      { courses: int('Courses shaped (apply)'), ...TERRAIN_FIT_FIELDS },
      'What was done; fields marked apply, restore or commit come with that action'
    )
  }),

  water_interaction: result({
    interaction: obj(
      {
        resolution: int('Texels along each side of the field window'),
        window_size: num('World size of the field window in meters'),
        wave_speed: num('Wave speed in meters per second'),
        damping: num('Rate the field loses energy at, per second'),
        max_amplitude: num('Height in meters the field is clamped to either side of the rest level'),
        foam_amount: num('Foam made per second where the water is churned to the full'),
        foam_decay: num('Rate the foam fades at, per second'),
        foam_min_speed: num('Speed in meters per second at which the water starts to trap air'),
        foam_max_speed: num('Speed in meters per second at which the water traps air to the full'),
        breaking_acceleration: num('Share of gravity at which crests break'),
        foam_diffusion: num('How fast foam spreads, in square meters per second'),
        sponge_width: num('Width of the absorbing band inside the window edge, as a fraction of the window'),
        shallow_depth: num('Depth in meters below which waves slow down and grow, 0 to ignore the depth'),
        shore_absorb_depth: num('Depth in meters over which the beach absorbs the waves reaching it'),
        follow_mode: enumOf(['camera', 'node', 'fixed'], 'What the field window follows'),
        origin: vec('World [x, z] of the lower corner of the field window')
      },
      'The interaction field, null when the water has none'
    ),
    row: obj(
      {
        z: num('World z of the row read'),
        x: vec('World x of each sample'),
        h: vec('Field height at each sample in meters')
      },
      'A row of the field when read_row was given, null otherwise'
    )
  }),

  // Navigation

  nav_build: result({
    results: arr(
      obj({
        node_id: str('Persistent id of the NavMeshVolume'),
        name: str('Name of the volume'),
        path: str('The .znav file of its nav mesh, null for none'),
        skipped: bool('Whether it was up to date already'),
        polygons: int('Polygons of the nav mesh; 0 when there is no ground to walk on'),
        tiles: int('Tiles of the nav mesh'),
        bytes: int('Size of the nav mesh in bytes'),
        area: num('Ground that can be walked on in square units, seen from above'),
        milliseconds: int('Time to build it, 0 when skipped'),
        warnings: arr(str(), 'What was left out, and other things to look at'),
        err: str('Why the nav mesh of this volume was not built')
      }),
      'One result per volume'
    ),
    unconnected_links: arr(
      obj({ node_id: str('Persistent id of the NavLink'), name: str('Name of the link') }),
      'Links that can not be used: an end is not near the nav mesh, or the ends are too far apart'
    )
  }),

  nav_query: result({
    start: vec('World [x, y, z] on the nav mesh nearest to from, null when there is none around it'),
    end: vec('World [x, y, z] on the nav mesh nearest to to, null when there is none around it'),
    path: obj(
      {
        complete: bool('Whether it leads to the end; otherwise it ends as near to it as one can get'),
        length: num('Length of the path in units'),
        points: arr(vec(), 'World [x, y, z] of its corners, the start and the end included'),
        links: arr(
          obj({
            node_id: str('Persistent id of the NavLink'),
            name: str('Name of the link'),
            index: int('Which of the points is on this side of it; the next one is on the other side')
          }),
          'The links it leads over, in order'
        ),
        left_over: num('Straight distance from where it ends to the end, 0 when complete')
      },
      'The shortest way from from to to, null when either is off the nav mesh'
    ),
    direct: obj(
      {
        clear: bool('Whether one can walk straight to the end'),
        point: vec('World [x, y, z] one gets to walking straight')
      },
      'The straight way, null when from is off the nav mesh'
    ),
    random_points: arr(vec(), 'World [x, y, z] of random places that can be reached, when radius was given'),
    outdated_volumes: arr(str(), 'Ids of the volumes whose nav mesh does not fit the scene any more'),
    notes: arr(str(), 'What went wrong or needs attention, in words')
  }),

  // Distance fields and GI

  sdf_bake: result({
    results: arr(
      obj({
        path: str('Mesh asset path'),
        sdf_path: str('Path of its .zsdf field'),
        skipped: bool('Whether an up-to-date field was already there'),
        resolution: vec('Voxels per axis [x, y, z]'),
        voxel_size: num('Voxel edge in mesh units'),
        triangles: int('Triangles of the mesh'),
        milliseconds: int('Bake time in milliseconds'),
        err: str('Why baking this mesh failed')
      }),
      'One result per mesh'
    )
  }),

  sdf_stats: result({
    enabled: bool('Whether the scene SDF is on'),
    stats: obj(
      {
        instances: int('Meshes taking part'),
        static_instances: int('Static meshes taking part'),
        dynamic_instances: int('Dynamic meshes taking part'),
        ready_instances: int('Meshes whose field is in the atlas and uploaded'),
        assets: int('Fields known'),
        assets_loading: int('Fields loading'),
        assets_missing: int('Fields not baked'),
        assets_failed: int('Fields that failed to load'),
        assets_resident: int('Fields in the atlas'),
        atlas_size: vec('Atlas size in voxels [x, y, z]'),
        atlas_occupancy: num('Share of the atlas in use, 0 to 1'),
        pending_uploads: int('Fields waiting to be uploaded'),
        atlas_full: int('Times a wanted field did not fit'),
        updates: int('Updates since it was enabled'),
        loads_in_flight: int('Field files being read'),
        camera: vec('Camera world [x, y, z] at the last update')
      },
      'Counters of the scene SDF'
    ),
    global: GLOBAL_SDF_STATS,
    program_errors: map(str(), 'Shader errors of the SDF programs by program label; empty when all built'),
    instances: arr(
      obj({
        node_id: str('Persistent id of the mesh node'),
        mode: enumOf(['static', 'dynamic'], 'How the mesh takes part'),
        mesh: str('Mesh asset path, null for none'),
        state: SDF_FIELD_STATE,
        ready: bool('Whether its field is in the atlas and uploaded'),
        slot: obj(
          {
            offset: vec('Voxel offset [x, y, z] in the atlas'),
            resolution: vec('Voxels of the field [x, y, z]')
          },
          'Where its field is in the atlas, null when it is not there'
        ),
        bounds: arr(vec(), 'World bounds [[minX, minY, minZ], [maxX, maxY, maxZ]]')
      }),
      'The meshes taking part'
    )
  }),

  sdf_sample: result({
    distances: vec('Signed distance at each point in meters, negative inside'),
    global: GLOBAL_SDF_STATS
  }),

  sdf_query: result({
    sdf_path: str('Path of the baked field read'),
    resolution: vec('Voxels per axis [x, y, z]'),
    voxel_size: num('Voxel edge in world units'),
    distances: vec('Signed distance from each point to the surface in world units, negative inside')
  }),

  sdf_debug_slice: result({
    node_id: str('Persistent id of the slice plane, null when it was removed')
  }),

  sdf_debug_view: result({
    mode: enumOf(
      ['none', 'distance', 'albedo', 'emissive', 'radiance', 'skyVisibility', 'irradiance'],
      'Debug view drawn now'
    ),
    exposure: num('Exposure scaling the radiance and irradiance views')
  }),

  gi_stats: result({
    enabled: bool('Whether GI is on'),
    stats: obj(
      {
        enabled: bool('Whether GI is on'),
        supported: bool('Whether the device can build it (not on WebGL2)'),
        voxels: obj(
          {
            entries: int('Mesh and material pairs known'),
            ready: int('Pairs voxelized'),
            pending: int('Pairs waiting to be voxelized'),
            failed: int('Pairs that failed to voxelize'),
            atlas_resident: int('Pairs in the material atlas'),
            atlas_occupancy: num('Share of the material atlas in use, 0 to 1'),
            atlas_full: int('Times a wanted mesh did not fit'),
            voxelizations: int('Voxelizations so far'),
            last_voxelizations: int('Voxelizations by the last update'),
            lighting_passes: int('Lighting passes so far')
          },
          'Counters of the voxel scene, null before it is built'
        ),
        probes: obj(
          {
            levels: int('Probe levels'),
            probes: int('Probes over all levels'),
            uninitialized: int('Probes never updated since entering their window'),
            last_updated: int('Probes updated by the last frame'),
            wanted: int('Probes some surface may read'),
            updates: int('Probe updates so far'),
            lighting_change: obj(
              {
                stops: num('Change of the lighting in stops, signed and smoothed'),
                hysteresis: num('Hysteresis the updates take from it'),
                probes: num('Probes it was summed over')
              },
              'The volume-wide lighting change as last read back'
            ),
            level_info: arr(
              obj({
                grid: vec('Probes per axis [x, y, z]'),
                spacing: num('Distance between probes in meters'),
                origin: vec('World grid index [x, y, z] of the first probe of the window')
              }),
              'Per level'
            )
          },
          'Counters of the probe volume, null before it is built'
        )
      },
      'GI counters'
    ),
    instances: arr(
      obj({
        node_id: str('Persistent id of the mesh node'),
        node_name: str('Node name'),
        mesh: str('Mesh asset path, null for none'),
        material: str('Material class name, null for none'),
        field: SDF_FIELD_STATE,
        voxel_state: VOXEL_STATE,
        voxel_slot: vec('Material atlas resolution [x, y, z] it was voxelized at, null while it has none')
      }),
      'Static meshes of the scene SDF and how the voxel scene holds their material'
    )
  }),

  gi_probe_query: result({
    level: int('Probe level read'),
    spacing: num('Distance between probes of the level in meters'),
    origin: vec('World grid index [x, y, z] of the first probe of the level window'),
    grid: vec('Probes per axis [x, y, z] of the level'),
    probes: arr(
      obj({
        world: vec('World grid index [x, y, z]'),
        position: vec('World [x, y, z]: grid point plus relocation offset'),
        offset: vec('Relocation offset [x, y, z] in meters'),
        updated: bool('Whether it has been updated'),
        inactive: bool('Whether it is classified as buried in geometry and skipped by surfaces'),
        irradiance: vec('Mean irradiance [r, g, b] at the GI cache exposure'),
        irradiance_axes: arr(vec(), 'Irradiance [r, g, b] towards +x, -x, +y, -y, +z and -z'),
        sky: num('Sky visibility, 0 to 1'),
        hit_min: num('Nearest hit distance of its visibility map in meters, near 0 when buried in geometry'),
        hit_mean: num('Mean hit distance of its visibility map in meters'),
        wanted: bool('Whether a surface may read it this frame'),
        frames_since_update: int('Frames since its last update, -1 for never'),
        sdf: num(
          'Scene SDF at the position, negative inside geometry; absent when the global SDF is unavailable'
        )
      }),
      'Probes in the box, nearest the box centre first'
    )
  }),

  gi_voxel_query: result({
    samples: arr(
      obj({
        level: int('Clipmap level of the material voxel holding the point, -1 where none does'),
        albedo: vec(
          'Albedo [r, g, b, a]; a is 1 where a surface material was composited, 0 for an empty voxel'
        ),
        emissive: vec('Emissive [r, g, b]'),
        radiance: vec('Lit outgoing radiance [r, g, b] summed over the voxel faces, at the GI cache exposure')
      }),
      'One sample per point, in order'
    )
  })
};
