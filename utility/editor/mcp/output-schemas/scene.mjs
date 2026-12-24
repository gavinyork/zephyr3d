// Output schemas of the script, scene, edit, camera and modeling tools. scene_outline answers in
// text and has none.

import { any, arr, bool, enumOf, int, map, num, obj, result, str, vec } from './schema.mjs';

const LANGUAGE = enumOf(['typescript', 'javascript'], 'Language of the script, from its file extension');

const SCRIPT_HOST = obj(
  {
    type: enumOf(['scene', 'node'], 'Whether the scripts are attached to the scene or to a node'),
    name: str('Name of the scene or node'),
    scene_path: str('Scene file path, for a scene host; null when the scene is not saved yet'),
    root_node_id: str('Id of the scene root node, for a scene host'),
    node_id: str('Id of the node, for a node host'),
    node_class: str('Class of the node, for a node host'),
    is_root: bool('Whether the node is the scene root, for a node host')
  },
  'The scene or node the scripts are attached to; null when none was resolved'
);

const SCRIPT_ATTACHMENTS = arr(
  obj({
    index: int('Zero-based position of the attachment on its host'),
    script_path: str('Path of the attached script asset'),
    language: LANGUAGE,
    config: any('Values given to the script properties of this attachment, as stored; null for none')
  }),
  'Scripts attached to the host, in order; null when no host was resolved'
);

const SELECTED_SCRIPT_NODES = arr(
  obj({
    id: str('Node id'),
    name: str('Node name'),
    node_class: str('Node class'),
    is_root: bool('Whether the node is the scene root')
  }),
  'Nodes selected in the editor'
);

const EDITOR_STATUS = {
  ready: bool('Whether the editor is ready'),
  href: str('URL of the editor page'),
  title: str('Title of the editor page'),
  project: obj(
    {
      uuid: str('Project id'),
      name: str('Project name'),
      last_edit_scene: str('Path of the scene last edited in the project')
    },
    'The open project; null when none is open'
  ),
  current_module: str('Editor module shown, such as Scene'),
  scene_changed: bool('Whether the open scene has unsaved changes'),
  scene: obj(
    {
      node_count: int('Number of nodes in the scene'),
      mesh_count: int('Number of meshes in the scene'),
      light_count: int('Number of lights in the scene'),
      sun_light_node_id: str('Id of the directional light acting as the sun; null for none'),
      main_camera_node_id: str('Id of the active camera; null for none'),
      env_light_type: str('Type of the environment light, such as ibl or none')
    },
    'Counts of the open scene; null when no scene is open'
  ),
  canvas: obj(
    { width: int('Width in pixels'), height: int('Height in pixels') },
    'Size of the render canvas; null when there is none'
  ),
  device: obj(
    {
      type: str('Graphics backend, webgpu or webgl2'),
      drawing_buffer_width: int('Width of the drawing buffer in pixels'),
      drawing_buffer_height: int('Height of the drawing buffer in pixels'),
      frame_counter: int('Frames rendered so far')
    },
    'The graphics device'
  )
};

const CHECKPOINT = obj({
  id: str('Checkpoint id, to pass to scene_restore'),
  path: str('Path of the snapshot file'),
  scene_path: str('Path of the scene the checkpoint was taken of; empty when unknown'),
  label: str('Label given when the checkpoint was taken; empty for none'),
  created_at: str('When the checkpoint was taken, as an ISO 8601 date; empty when unknown')
});

const HISTORY_ENTRY = obj(
  {
    desc: str('What the step did'),
    origin: enumOf(['user', 'agent'], 'Who made the step: the user in the editor UI or an agent over MCP')
  },
  'The step that would be undone or redone next; null for none'
);

const HISTORY_STEP_RESULT = result({
  done: arr(str(), 'Descriptions of the steps undone or redone, in order'),
  stopped_at: obj(
    {
      desc: str('What the step did'),
      origin: enumOf(['user', 'agent'], 'Who made the step'),
      reason: str('Why the tool stopped before it')
    },
    'The step it stopped before because the user made it; null when it did not stop for that'
  ),
  next_undo: HISTORY_ENTRY,
  next_redo: HISTORY_ENTRY
});

const CAMERA_STATE = {
  camera: obj(
    {
      id: str('Camera node id'),
      name: str('Camera name'),
      node_class: str('Camera node class'),
      is_active: bool('Whether it is the active scene camera')
    },
    'The camera; null when the call failed'
  ),
  transform: obj(
    {
      position: vec('World position [x, y, z]'),
      rotation: vec('World rotation quaternion [x, y, z, w]'),
      scale: vec('World scale [x, y, z]')
    },
    'World transform of the camera; null when the call failed'
  ),
  direction: obj(
    {
      forward: vec('Unit vector the camera looks along, in world space'),
      up: vec('Unit up vector of the camera, in world space'),
      right: vec('Unit right vector of the camera, in world space')
    },
    'Direction vectors of the camera; null when the call failed'
  ),
  view_center: vec('World point the editor camera orbits around; null when it has none')
};

const GENERATION_STATUS = enumOf(
  ['running', 'writing', 'creating_node', 'completed', 'failed', 'cancelled', 'timed_out'],
  'State of the job'
);

const PROPERTY_ENTRY_FIELDS = {
  name: str('Property name'),
  type: str('Property type, such as float, vec3, rgb, string, object or object_array'),
  description: str('What the property does'),
  enum: arr(any('An allowed value'), 'Allowed values'),
  min: num('Smallest allowed value'),
  max: num('Largest allowed value'),
  node_reference: bool('True when the value is a node id (empty for none)'),
  object_types: arr(str(), 'Classes an embedded object or array element can be'),
  note: str('How the property is read and set')
};

const PROPERTY_LIST_ENTRY = obj({
  ...PROPERTY_ENTRY_FIELDS,
  value: any('Current value, as scene_get_properties reads it'),
  inactive: bool('True when the property does not apply as things are now'),
  readonly: bool('True when the property cannot be set'),
  enum_labels: arr(str(), 'Display labels of the allowed values, in the same order'),
  mime_types: arr(str(), 'File types an asset path property accepts'),
  group: str('Group of the property, with subgroups separated by /'),
  object_type_properties: arr(
    obj({
      class: str('Class name'),
      properties: arr(
        obj({
          ...PROPERTY_ENTRY_FIELDS,
          object_type_properties: any('Fields of the classes its elements can be, as for the property')
        }),
        'Properties of the class'
      )
    }),
    'Properties of each class in object_types'
  )
});

export default {
  script_get_context: result({
    project: obj(
      { id: str('Project id'), name: str('Project name'), path: str('Project path; null for none') },
      'The open project; null when none is open'
    ),
    scene: obj(
      {
        name: str('Scene name'),
        path: str('Scene file path; null when the scene is not saved yet'),
        root_node_id: str('Id of the scene root node')
      },
      'The open scene; null when none is open'
    ),
    selected_nodes: SELECTED_SCRIPT_NODES,
    host: SCRIPT_HOST,
    attachments: SCRIPT_ATTACHMENTS,
    recommended_script_directory: str('Directory new scripts should go in'),
    lifecycle: arr(str(), 'Lifecycle methods a script class can define, in the order they run'),
    script_base_class: str('Class scripts extend'),
    script_prop_decorator: str('Decorator that exposes a script field as an editable property'),
    script_template_source: str('Source of a starter script'),
    preferred_imports: arr(str(), 'Packages scripts import from')
  }),

  script_list_attachments: result({
    host: SCRIPT_HOST,
    attachments: SCRIPT_ATTACHMENTS,
    selected_nodes: SELECTED_SCRIPT_NODES
  }),

  script_read_source: result({
    path: str('Normalized script path'),
    language: LANGUAGE,
    content: str('Source text of the script; null when it could not be read')
  }),

  script_write_source: result({
    path: str('Normalized script path'),
    language: LANGUAGE,
    created: bool('True when the file was new, false when an existing file was overwritten'),
    bytes: int('Size of the written file in bytes')
  }),

  script_diagnostics: result({
    path: str('Normalized script path'),
    language: str('Language the script was checked as: typescript or javascript'),
    diagnostics: arr(
      obj({
        code: int('TypeScript diagnostic code'),
        severity: enumOf(['error', 'warning', 'suggestion', 'message'], 'How severe the problem is'),
        message: str('What is wrong'),
        start_line_number: int('Line the problem starts on, from 1'),
        start_column: int('Column the problem starts at, from 1'),
        end_line_number: int('Line the problem ends on, from 1'),
        end_column: int('Column the problem ends at, from 1')
      }),
      'Problems found, in source order; null when the check could not run'
    ),
    summary: obj(
      {
        error_count: int('Number of errors'),
        warning_count: int('Number of warnings'),
        info_count: int('Number of messages'),
        hint_count: int('Number of suggestions')
      },
      'Counts by severity; null when the check could not run'
    )
  }),

  node_attach_script: result({ host: SCRIPT_HOST, attachments: SCRIPT_ATTACHMENTS }),

  scene_attach_script: result({ host: SCRIPT_HOST, attachments: SCRIPT_ATTACHMENTS }),

  script_detach: result({
    host: SCRIPT_HOST,
    attachments: SCRIPT_ATTACHMENTS,
    removed_count: int('Number of attachments removed')
  }),

  scene_create: result(EDITOR_STATUS),

  scene_open: result(EDITOR_STATUS),

  scene_save: result(EDITOR_STATUS),

  scene_get_property_list: result({
    property_list: arr(PROPERTY_LIST_ENTRY, 'Scene properties the filters select'),
    total: int('Number of scene properties before filtering'),
    groups: arr(str(), 'Property groups of the scene'),
    unknown_names: arr(str(), 'Requested names that are not scene properties')
  }),

  scene_get_properties: result({
    values: arr(
      any('Value of the property: a number, string, boolean, array or embedded object, by property'),
      'Values of the requested properties, in the order requested'
    )
  }),

  scene_set_properties: result({}),

  scene_get_root_node: result({
    node: obj({ id: str('Node id'), name: str('Node name') }, 'The scene root node')
  }),

  scene_get_selected_nodes: result({
    nodes: arr(str(), 'Ids of the selected nodes')
  }),

  scene_checkpoint: result({
    checkpoint: CHECKPOINT,
    checkpoints: arr(CHECKPOINT, 'Checkpoints kept, oldest first')
  }),

  scene_restore: result({
    restored: CHECKPOINT,
    files_restored: arr(str(), 'Project files put back as they were when the checkpoint was taken'),
    discarded_checkpoints: arr(str(), 'Ids of the later checkpoints deleted by the restore')
  }),

  editor_undo: HISTORY_STEP_RESULT,

  editor_redo: HISTORY_STEP_RESULT,

  editor_history: result({
    total: int('Number of steps in the history'),
    undoable: int('Number of steps in effect'),
    redoable: int('Number of steps undone'),
    entries: arr(
      obj({
        index: int('Position of the step in the history, oldest 0'),
        desc: str('What the step did'),
        origin: enumOf(['user', 'agent'], 'Who made the step'),
        done: bool('True when the step is in effect, false when it is undone')
      }),
      'Steps, newest first'
    ),
    batch_running: str('Label of the batch or script still running; null for none')
  }),

  batch: result({
    ok: bool('Whether every call succeeded and the batch was kept'),
    results: arr(
      obj({
        tool_name: str('Name of the tool called'),
        ok: bool('Whether the call succeeded'),
        result: any('Result of the call: its structured result, or its text')
      }),
      'Results of the calls run, in order, up to the one that failed'
    ),
    failed_index: int('Index of the call that failed; null when none did'),
    rolled_back: bool('Whether the calls were undone'),
    not_undone: arr(str(), 'Tools called whose effects are outside the undo history and stay')
  }),

  editor_run_script: result({
    ok: bool('Whether the script finished and its changes were kept'),
    result: any('What the script function returned'),
    logs: arr(str(), 'Lines the script logged'),
    tool_calls: int('Number of tool calls the script made'),
    calls_by_tool: map(int(), 'Number of calls by tool name'),
    rolled_back: bool('Whether the calls were undone'),
    not_undone: arr(str(), 'Tools called whose effects are outside the undo history and stay'),
    error_line: int('Line of the script the error was thrown at; present only when known')
  }),

  node_duplicate: result({
    nodes: arr(obj({ id: str('Node id'), name: str('Node name') }), 'The copies made')
  }),

  editor_select: result({
    selected: arr(str(), 'Ids of the nodes selected now')
  }),

  editor_focus: result({
    focused: arr(str(), 'Ids of the nodes framed'),
    ...CAMERA_STATE
  }),

  camera_get_active: result(CAMERA_STATE),

  camera_set_active: result(CAMERA_STATE),

  camera_look_at: result({
    ...CAMERA_STATE,
    look_target: vec('World point [x, y, z] the camera now looks at')
  }),

  camera_exposure_meter: result({
    lighting: enumOf(['physical', 'legacy'], 'Lighting units of the scene'),
    auto_exposure: bool('Whether the camera uses auto exposure'),
    local_exposure: bool('Whether the camera uses local exposure'),
    operator: str('Tone mapping operator, such as aces, agx or neutral'),
    camera: obj(
      {
        exposure_mode: enumOf(['physicalCamera', 'ev100'], 'How the exposure is set, in physical lighting'),
        ev100: num('EV100 of the camera before compensation, in physical lighting'),
        compensation: num('Exposure compensation in stops, in physical lighting'),
        aperture: num('Aperture f-number, in physical lighting'),
        shutter_speed: num('Shutter speed in seconds, in physical lighting'),
        iso: num('ISO sensitivity, in physical lighting'),
        tone_map_exposure: num('Exposure multiplier, in legacy lighting')
      },
      'Exposure settings of the camera'
    ),
    ev100_in_use: num('EV100 the view is exposed at, in physical lighting; null when unknown'),
    exposure_in_use: num('Exposure multiplier the view is exposed at; null when unknown'),
    grey_ball: obj(
      {
        position: vec('World point [x, y, z] the ball rests on'),
        radius: num('Radius of the ball in world units'),
        radius_pixels: num('Radius of the ball on screen in pixels'),
        in_view: bool('Whether the ball is in view'),
        luminance: num('Luminance of the ball, in scene units; null when out of view'),
        ev100: num('EV100 that brings the ball to middle grey, in physical lighting; null otherwise'),
        exposure: num('Exposure multiplier that brings the ball to middle grey; null when out of view'),
        over_stops: num(
          'Stops the ball shows brighter than middle grey (negative: darker); null when unknown'
        )
      },
      'Reading of the 18% grey ball; null when no ball is placed'
    ),
    scene_average: obj(
      {
        percentiles: vec('Low and high percentiles of the samples averaged'),
        luminance: num('Centre-weighted mean log luminance, in scene units'),
        ev100: num('EV100 that brings it to middle grey, in physical lighting; null otherwise'),
        exposure: num('Exposure multiplier that brings it to middle grey'),
        over_stops: num(
          'Stops the view shows brighter than middle grey (negative: darker); null when unknown'
        )
      },
      'Reading of the whole view as auto exposure meters it'
    ),
    clipped: num('Share of samples at display white, from 0 to 1; null when the exposure in use is unknown'),
    crushed: num('Share of samples at display black, from 0 to 1; null when the exposure in use is unknown'),
    white_stops: num('Stops from middle grey where display white starts'),
    black_stops: num('Stops from middle grey where display black starts'),
    histogram: arr(
      vec('[stops from middle grey, share of samples]'),
      'Quarter-stop bins holding at least 0.05% of the samples'
    )
  }),

  model_generate_begin: result({
    job_id: str('Id of the generation job, to pass to model_generate_status; null when it did not start'),
    status: GENERATION_STATUS
  }),

  model_generate_status: result({
    job: obj(
      {
        id: str('Job id'),
        status: GENERATION_STATUS,
        progress: num('Progress from 0 to 1'),
        created_at: num('When the job started, in milliseconds since 1970'),
        updated_at: num('When the job last changed, in milliseconds since 1970'),
        timeout_ms: num('Time limit of the job in milliseconds'),
        dest_path: str('Path of the .zmsh mesh asset written'),
        error: str('Why the job failed, was cancelled or timed out; null otherwise'),
        result: obj(
          {
            primitive_path: str('Path of the .zmsh mesh asset written'),
            node: obj(
              { id: str('Node id'), name: str('Node name'), node_class: str('Node class, Mesh') },
              'Mesh node created in the scene; null when none was asked for'
            ),
            vertex_count: int('Number of vertices'),
            index_count: int('Number of indices'),
            box_min: vec('Minimum corner [x, y, z] of the mesh bounding box'),
            box_max: vec('Maximum corner [x, y, z] of the mesh bounding box'),
            uv_min: vec('Smallest texture coordinates [u, v]'),
            uv_max: vec('Largest texture coordinates [u, v]'),
            has_tangents: bool('Whether the mesh has tangents')
          },
          'What the job made; null until it completes'
        )
      },
      'The job; null when not found'
    )
  }),

  model_generate_cancel: result({
    job_id: str('Id of the job; null when not found'),
    status: GENERATION_STATUS
  })
};
