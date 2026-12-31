// Output schemas of the editor, project, asset and material tools.

import {
  any,
  arr,
  bool,
  enumOf,
  image,
  int,
  map,
  num,
  obj,
  result,
  str,
  vec,
  wrapped
} from './schema.mjs';

const bounds = (description) =>
  obj(
    {
      min: vec('Minimum corner [x, y, z] in meters'),
      max: vec('Maximum corner [x, y, z] in meters'),
      size: vec('Extent [x, y, z] in meters')
    },
    description
  );

const projectInfo = (description) =>
  obj(
    {
      name: str('Project name'),
      id: str('Project id, used to open it'),
      path: str('Directory of the project on disk, or null when it has none')
    },
    description
  );

const projectSettings = obj(
  {
    title: str("Page title of the build; '' for the project name"),
    favicon: str("Icon of the build page; '' for none"),
    startup_scene: str("Scene the build opens; '' for none"),
    startup_script: str("Script the build runs before loading the startup scene; '' for none"),
    ui_theme: str("Theme of the user interfaces that have none of their own; '' for none"),
    touch_controls: str('When touch controls are shown: auto, always or never'),
    languages: arr(str('Path of a .zlang file'), 'Its languages, the default one first; see language_edit'),
    default_splash: bool('Whether the build shows the engine splash screen while starting'),
    splash_background: str("Splash screen color as #rrggbb; '' for the default"),
    audio_unlock_prompt: str('When the build asks the player to click before it starts: auto, always or never'),
    preferred_rhi: arr(
      str('WebGPU or WebGL2'),
      'Rendering backends the build may use, in order of preference'
    ),
    enable_msaa: bool('Whether the canvas uses multisample antialiasing'),
    render_scale: num('Canvas pixels per CSS pixel; 0 follows the device pixel ratio'),
    precompile_pipelines: bool('Whether the pipelines of the startup scene are compiled before it starts'),
    morph_target_limit: int('Most morph targets a mesh may have, or null for the default'),
    active_morph_target_limit: int('Most morph targets active at once, or null for the default'),
    skin_influence_limit: int('Most joints influencing a vertex, or null for the default'),
    build: obj(
      {
        minify: bool('Whether builds minify their JavaScript'),
        debug_overlay_hotkey: str("Key that shows the frame time overlay in the build; '' for none")
      },
      'Default options of project_build'
    ),
    dependencies: arr(
      obj({ name: str('Package name'), version: str('Package version') }),
      'Packages installed in the project'
    )
  },
  'All settings of the project'
);

const buildMessage = obj({
  message: str('What was logged'),
  source: str('Script that logged it, or null'),
  line: int('Line in the script, or null')
});

const propertyInfo = obj({
  name: str('Property name, used to read and set it'),
  type: str('Value type, such as float, vec3, rgb, bool, string or object'),
  description: str('What the property does'),
  value: any('Current value; a number, boolean, string, array of numbers or object depending on type'),
  inactive: bool('True when the property does not apply to the material as it is'),
  readonly: bool('True when the property cannot be set'),
  enum: arr(any('An allowed value'), 'Allowed values'),
  enum_labels: arr(str('Label of the allowed value at the same index'), 'Labels of the allowed values'),
  min: num('Smallest allowed value'),
  max: num('Largest allowed value'),
  mime_types: arr(str('MIME type'), 'File types the property takes'),
  node_reference: bool('True when the value is a scene node id'),
  group: str('Group the property belongs to'),
  note: str('How to read and set the property'),
  object_types: arr(str('Class name'), 'Classes of the embedded objects it may hold'),
  object_type_properties: arr(
    obj({
      class: str('Class name'),
      properties: any('Properties of the class, each described like the entries of property_list')
    }),
    'Properties of each class of object_types'
  )
});

const directoryEntry = obj({
  name: str('File or directory name'),
  path: str('VFS path'),
  size: num('Size in bytes'),
  type: enumOf(['file', 'directory'], 'Whether it is a file or a directory'),
  created: any('When it was created; may arrive as an empty object'),
  modified: any('When it was last modified; may arrive as an empty object')
});

export default {
  editor_wait_ready: result({
    port: int('Port of the editor bridge'),
    token: str('Token the editor page connects with'),
    connected: bool('Whether an editor window is connected'),
    client: obj(
      {
        href: str('URL of the connected editor page'),
        user_agent: str('User agent of the connected editor page'),
        connected_at: str('When the page connected, as an ISO 8601 time')
      },
      'The connected editor page'
    )
  }),
  editor_status: result({
    ready: bool('Whether the editor answers'),
    href: str('URL of the editor page'),
    title: str('Title of the editor page'),
    project: obj(
      {
        uuid: str('Project id'),
        name: str('Project name'),
        last_edit_scene: str('Scene last edited in the project, or null')
      },
      'The open project, or null when none is open'
    ),
    current_module: str('Editor module shown, such as Scene, or null'),
    scene_changed: bool('Whether the open scene has unsaved changes'),
    scene: obj(
      {
        node_count: int('Nodes in the scene'),
        mesh_count: int('Meshes in the scene'),
        light_count: int('Lights in the scene'),
        sun_light_node_id: str('Node id of the sun light, or null'),
        main_camera_node_id: str('Node id of the main camera, or null'),
        env_light_type: str('Type of the environment lighting, or null')
      },
      'The open scene, or null when none is open'
    ),
    canvas: obj(
      { width: int('Width in pixels'), height: int('Height in pixels') },
      'Size of the editor canvas, or null'
    ),
    device: obj(
      {
        type: str('Rendering backend, such as webgpu or webgl2'),
        drawing_buffer_width: int('Width of the drawing buffer in pixels'),
        drawing_buffer_height: int('Height of the drawing buffer in pixels'),
        frame_counter: int('Frames rendered so far')
      },
      'The rendering device'
    )
  }),
  editor_screenshot: image({
    width: int('Width of the image in pixels'),
    height: int('Height of the image in pixels')
  }),
  scene_capture_view: result({
    views: arr(
      obj({
        position: vec('Camera position [x, y, z]'),
        forward: vec('Camera view direction [x, y, z]'),
        fov: num('Vertical field of view in degrees, or null for an orthographic camera'),
        width: int('Width of the image in pixels'),
        height: int('Height of the image in pixels'),
        mime_type: str('MIME type of the image content block of this view')
      }),
      'The captured views, in the order asked; each image is a content block of its own'
    )
  }),
  editor_console_logs: wrapped(
    arr(
      obj({
        level: str('log, info, warn or error'),
        message: str('What was logged'),
        time: num('When it was logged, in milliseconds since 1970')
      }),
      'Latest console messages of the editor, oldest first'
    )
  ),

  project_list: result({
    projects: arr(projectInfo(), 'Editor projects')
  }),
  project_get_current: result({
    project_info: projectInfo('The open project, or null when none is open')
  }),
  project_create: result({
    id: str('Id of the new project, or null when it was not created'),
    template: str('Template the project started from, or empty'),
    startup_scene: str('Startup scene of the project, or null'),
    scene_path: str('Scene open after creating the project, or null')
  }),
  project_open: result({
    id: str('Id of the opened project, or null when none was opened')
  }),
  project_close: result({}),
  project_export: result({
    filename: str('Name of the exported zip file'),
    bytes: int('Size of the zip file in bytes')
  }),
  project_delete: result({}),
  project_get_settings: result({
    settings: projectSettings
  }),
  project_set_settings: result({
    settings: projectSettings,
    changed: arr(str('Setting name, such as title or build.minify'), 'Settings that were changed')
  }),
  project_build: result({
    dist: str('VFS directory of the build'),
    dist_path: str('Directory of the build on disk, or null'),
    startup_scene: str('Scene the build opens, or null'),
    startup_script: str('Script the build runs first, or null'),
    saved_scene: str('Scene saved before building, or null when none needed saving'),
    files: int('Files in the build'),
    bytes: int('Total size of the build in bytes'),
    build_ms: int('How long building took, in milliseconds'),
    minified: bool('Whether the JavaScript was minified'),
    asset_summary: str('Summary of the textures and meshes compressed for the build, or null'),
    script_summary: str('Summary of the JavaScript minification, or null'),
    scripts_not_minified: arr(
      obj({ path: str('Script path'), error: str('Why it could not be minified') }),
      'Scripts that failed to minify and were shipped as they were'
    ),
    check: obj(
      {
        ok: bool('True when the build started without errors or missing files'),
        status: enumOf(['started', 'failed', 'crashed', 'timeout'], 'How starting the build ended'),
        started_ms: int('Milliseconds from loading the page to the startup scene drawn, or null'),
        elapsed_ms: int('How long the check ran, in milliseconds'),
        startup_message: str('What the splash screen showed when starting failed, or null'),
        crash_reason: str('Why the page crashed, or null'),
        load_failure: str('Why the page failed to load, or null'),
        error_count: int('Errors the build logged'),
        warning_count: int('Warnings the build logged'),
        errors: arr(buildMessage, 'Errors the build logged (the first ones)'),
        warnings: arr(buildMessage, 'Warnings the build logged (the first ones)'),
        missing_files: arr(str('VFS path'), 'Files the build asked for and did not find')
      },
      'Result of running the build, or null when it was not checked'
    ),
    check_skipped: str('Why the build was not checked, or null')
  }),

  asset_search: result({
    total: int('Assets that match, including those past the limit'),
    assets: arr(
      obj({
        path: str('VFS path of the asset'),
        type: str('Asset type, such as texture, model, prefab, mesh, material or scene'),
        bytes: int('Size in bytes'),
        modified: str('When it was last modified, as an ISO 8601 time, or null')
      }),
      'Matching assets, best matches first'
    )
  }),
  asset_info: result({
    info: obj(
      {
        path: str('VFS path of the asset'),
        type: str('Asset type, such as texture, model, prefab, mesh, material or scene'),
        bytes: int('Size in bytes'),
        modified: str('When it was last modified, as an ISO 8601 time, or null'),
        width: int('Texture width in pixels'),
        height: int('Texture height in pixels'),
        cube: bool('True for a cube map texture'),
        layers: int('Layers of an array texture'),
        format: str('Texture pixel format'),
        mip_levels: int('Mip levels of the texture'),
        import_settings: any('Import settings of the texture or audio file, as an object'),
        vertex_count: int('Vertices of the mesh'),
        triangle_count: int(
          'Triangles of the mesh or of all meshes of the prefab; null when not a triangle list'
        ),
        primitive_type: str('Primitive topology of the mesh, such as triangle-list'),
        lods: arr(
          obj({
            triangle_count: int('Triangles of the level of detail, or null'),
            screen_size: num('Screen size below which the level is used')
          }),
          'Levels of detail of the mesh'
        ),
        bounds: bounds('Bounding box of the mesh, or of the prefab before any scaling'),
        class: str('Material class'),
        node_count: int('Nodes in the prefab'),
        node_classes: map(int('Nodes of the class'), 'Nodes of the prefab by class name'),
        mesh_count: int('Meshes in the prefab'),
        material_count: int('Distinct materials of the prefab'),
        animations: arr(str('Animation name'), 'Animations of the prefab'),
        lines: int('Lines of the script or data file'),
        note: str('How to use the asset'),
        dependencies: arr(
          obj({
            path: str('Referenced asset path'),
            type: str('Asset type of the referenced asset'),
            exists: bool('False when the referenced asset is missing')
          }),
          'Assets this one references'
        ),
        dependencies_total: int('All references, when more than are listed'),
        missing_dependencies: int('Referenced assets that are missing'),
        referencers: arr(str('Asset path'), 'Assets that reference this one, when asked for')
      },
      'Description of the asset; the fields present depend on its type'
    )
  }),
  texture_generate: image({
    path: str('VFS path of the written texture'),
    width: int('Width in pixels'),
    height: int('Height in pixels'),
    output: enumOf(['color', 'normal'], 'Whether a color texture or a normal map was written'),
    bytes: int('Size of the PNG file in bytes'),
    replaced: bool('Whether an existing file was replaced'),
    value_range: arr(vec('[min, max]'), 'Range of what pixel returned, per channel'),
    preview_size: vec('[width, height] of the preview image in pixels')
  }),
  asset_get_root: result({
    root: str('Asset root directory, or null')
  }),
  asset_get_builtin_primitives: result({
    primitive_list: arr(
      obj({ path: str('VFS path of the primitive'), type: str('Shape, such as box or sphere') }),
      'Built-in primitives'
    )
  }),
  asset_get_builtin_materials: result({
    material_list: arr(
      obj({
        path: str('VFS path of the material'),
        type: str('Material kind, such as unlit or pbr_metallic_roughness'),
        immutable: bool('Always true: built-in materials cannot be changed')
      }),
      'Built-in materials'
    )
  }),
  asset_read_directory: result({
    result: arr(directoryEntry, 'Entries of the directory, or null on failure')
  }),
  asset_read_file: result({
    result: str('File content: UTF-8 text, or base64 for binary reads; null on failure')
  }),
  asset_write_file: result({}),
  asset_move: result({
    moved: arr(obj({ from: str('Old path'), to: str('New path') }), 'Files and directories moved'),
    rewritten_scripts: arr(str('VFS path'), 'Scripts whose import statements were updated'),
    warnings: arr(str(), 'What did not follow the assets, such as baked data to bake again'),
    code: str('EREDIRECT when a path is the old path of a moved asset, EEXIST when a target exists')
  }),
  asset_copy: result({
    copied: arr(str('VFS path'), 'Files written'),
    code: str('EREDIRECT when a path is the old path of a moved asset, EEXIST when a target exists')
  }),
  asset_delete: result({
    deleted: arr(str('VFS path'), 'Files and directories deleted'),
    referencers: arr(
      obj({ path: str('File naming the asset'), asset: str('The asset it names') }),
      'Files using the assets'
    ),
    code: str('EREDIRECT when a path is the old path of a moved asset')
  }),
  asset_get_redirects: result({
    redirects: arr(obj({ from: str('Old path'), to: str('Where the asset is now') }), 'Ordered by old path')
  }),
  asset_sync_references: result({
    rewritten: arr(str('VFS path'), 'Files updated, or to be updated in a dry run'),
    released: arr(str('VFS path'), 'Old paths whose redirects were removed'),
    kept: arr(
      obj({
        from: str('Old path'),
        to: str('Where the asset is now'),
        used_by: arr(str('VFS path'), 'Files that still need the redirect')
      }),
      'Redirects left in place'
    ),
    failed: arr(obj({ path: str('File'), err: str('Why it could not be updated') }), 'Files not updated')
  }),
  asset_check_links: result({
    broken: arr(
      obj({
        path: str('Missing asset'),
        referencers: arr(str('VFS path'), 'Files naming it'),
        candidates: arr(str('VFS path'), 'Assets of the same name')
      }),
      'References to missing assets'
    ),
    dead_redirects: arr(obj({ from: str('Old path'), to: str('Missing asset') }), 'Redirects to missing assets'),
    hidden_files: arr(
      obj({ path: str('File'), redirects_to: str('Asset read instead') }),
      'Files hidden by a redirect'
    ),
    unreadable: arr(obj({ path: str('File'), err: str('Why') }), 'Files that could not be checked')
  }),
  asset_import_from_url: result({
    path: str('VFS path the file was written to, or null'),
    bytes: int('Size of the downloaded file in bytes'),
    content_type: str('Content type the server reported, or null')
  }),
  asset_import_model: result({
    prefab_path: str('VFS path of the prefab made from the model, or null'),
    meshes: arr(str('VFS path'), 'Meshes written for the model'),
    num_textures: int('Textures of the model'),
    num_animations: int('Animations of the model')
  }),
  primitive_export_glb: result({
    path: str('VFS path of the written GLB file, or null'),
    bytes: int('Size of the GLB file in bytes')
  }),

  material_get_classes: wrapped(arr(str('Material class name'), 'Material classes material_create takes')),
  material_create: result({
    path: str('VFS path of the new material, or null')
  }),
  material_clone: result({
    path: str('Null when cloning failed')
  }),
  material_get_property_list: result({
    property_list: arr(propertyInfo, 'Properties of the material that the filters select'),
    total: int('Properties of the material before filtering'),
    groups: arr(str('Group name'), 'Property groups of the material'),
    unknown_names: arr(str('Property name'), 'Names asked for that the material does not have')
  }),
  material_get_properties: result({
    values: arr(
      any('Value: a number, boolean, string or array of numbers; null when it does not apply'),
      'Values of the properties, in the order asked'
    )
  }),
  material_set_properties: result({})
};
