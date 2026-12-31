// Output schemas of the play, performance, docs and skills tools. docs_list_guides,
// docs_search_guides, docs_read_guide, skills_list and skills_get answer in text and have none.

import { any, arr, bool, enumOf, image, int, map, num, obj, result, str, vec } from './schema.mjs';

// Play session

const PLAY_ERROR = obj(
  {
    message: str('Error text'),
    count: int('Times the same error was logged in a row'),
    stack: str('Stack trace naming the script and line, or null')
  },
  'An error the game logged'
);

/** The status of a play session, as the play page reports it */
const PLAY_STATUS = {
  mode: enumOf(
    ['step', 'realtime'],
    'step: frames advance only on play_step; realtime: the game runs on its own'
  ),
  scene: str('VFS path of the scene being played'),
  device: str('Rendering backend of the play window, webgpu or webgl2'),
  started: bool('Whether the scene has finished starting'),
  startup_error: str('Why the scene failed to start, null if it started'),
  frame: int('Frames played so far'),
  time: num('Simulated time played so far, in seconds'),
  fixed_dt_ms: num('Frame time of step mode in milliseconds; null in realtime mode'),
  canvas: obj({ width: int('Width in pixels'), height: int('Height in pixels') }, 'Size of the game canvas'),
  error_count: int('Errors logged since the session started'),
  warning_count: int('Warnings logged since the session started'),
  held_keys: arr(str('Key code, such as KeyW'), 'Keys held down by play_input'),
  held_pointer_buttons: arr(
    int('Button: 0 primary, 1 middle, 2 secondary'),
    'Pointer buttons held down by play_input'
  )
};

// Performance

const TIME_STATS = (what) =>
  obj(
    {
      mean: num('Mean, in milliseconds'),
      median: num('Median, in milliseconds'),
      p90: num('90th percentile, in milliseconds'),
      min: num('Shortest, in milliseconds'),
      max: num('Longest, in milliseconds')
    },
    what
  );

const PIPELINE_STATS = obj(
  {
    precompiled: int('Pipelines compiled ahead of time'),
    precompiled_used: int('Pipelines compiled ahead of time that draws or dispatches have used'),
    on_demand: int('Pipelines a draw or dispatch had to compile when issued, stalling it'),
    on_demand_programs: arr(
      str('Program name'),
      'Programs of the latest pipelines compiled on demand, oldest first'
    )
  },
  'How the pipelines of the editor page were made'
);

const PRECOMPILE_COUNTS = {
  total: int('Pipelines in the job'),
  completed: int('Pipelines compiled'),
  failed: int('Pipelines that failed to compile'),
  skipped: int(
    'Pipelines not compiled: already compiled, unreadable, unsupported here, or left when cancelled'
  ),
  cancelled: bool('Whether the job was cancelled before it compiled everything'),
  elapsed_ms: num('Time the job took, in milliseconds')
};

// Docs

const TYPE_ENTRY = obj(
  {
    id: str('Entry id, for docs_get_type_symbol'),
    package: str('Package the declaration belongs to, such as scene or base'),
    path: str('Declaration file path, for docs_read_type_file'),
    symbol: str('Full symbol name, such as SceneNode or RuntimeScript.onStart'),
    container_symbol: str('Class, interface or enum holding the declaration; empty for top-level ones'),
    kind: str('function, class, constructor, member, interface, type, enum, enum_member or variable'),
    signature: str('Start of the declaration source'),
    docs: str('Documentation comment as plain text; empty when it has none'),
    js_doc: str('Raw documentation comment with its tags; empty when it has none'),
    start_line: int('First line of the declaration in its file, 1-based'),
    end_line: int('Last line of the declaration in its file, 1-based'),
    score: num('How well the entry matches the query; absent outside search results')
  },
  'A declaration of the bundled type index'
);

const TYPE_FILE_EXCERPT = {
  package: str('Package of the declaration file'),
  path: str('Declaration file path, as asked for'),
  file_path: str('Absolute path of the file on disk'),
  total_lines: int('Lines in the file'),
  start_line: num('First line of the excerpt, 1-based'),
  end_line: num('Last line of the excerpt, 1-based'),
  truncated: bool('Whether the excerpt stops short of the line range asked for'),
  content: str('Source text of the excerpt')
};

export default {
  play_start: result({
    running: bool('Whether the session is running'),
    ...PLAY_STATUS,
    errors: arr(PLAY_ERROR, 'Errors logged while the scene started, at most 5'),
    saved_scene: bool('Whether the scene had unsaved changes and was saved before playing'),
    settle: obj(
      {
        settled: bool('Whether the editor viewport finished compiling shaders before the play window opened'),
        waited_ms: int('How long the editor waited for it'),
        frames: int('Viewport frames drawn while waiting'),
        pipelines_compiled: int('Pipelines the viewport compiled while waiting')
      },
      'The wait for the editor viewport to finish compiling shaders before the play window opened'
    )
  }),
  play_stop: result({
    stopped: bool('Whether a session was running or its window was closed')
  }),
  play_status: result({
    running: bool('Whether a session is running'),
    ended: str('When no session is running: why the last one ended unexpectedly, or null'),
    ...PLAY_STATUS
  }),
  play_step: image({
    ...PLAY_STATUS,
    stepped_frames: int('Frames advanced by this call'),
    new_errors: arr(PLAY_ERROR, 'Errors logged during the step, at most 5'),
    width: int('Width of the screenshot in pixels; only with screenshot'),
    height: int('Height of the screenshot in pixels; only with screenshot')
  }),
  play_input: result({
    held_keys: arr(str('Key code, such as KeyW'), 'Keys held down after the events'),
    held_pointer_buttons: arr(
      int('Button: 0 primary, 1 middle, 2 secondary'),
      'Pointer buttons held down after the events'
    ),
    fingers: arr(int('Number of the finger'), 'Fingers on the screen after the events'),
    pointer: obj(
      { x: num('Canvas pixels from the left'), y: num('Canvas pixels from the top') },
      'Pointer position'
    ),
    frame: int('Frames played so far')
  }),
  play_walk_to: image({
    ...PLAY_STATUS,
    result: enumOf(
      ['reached', 'unreachable', 'blocked', 'interrupted', 'timeout'],
      'How the walk ended; unreachable: it went as near as it can'
    ),
    note: str('Why it did not get there, null if it did'),
    seconds: num('How long it walked, in seconds of the game'),
    stepped_frames: int('Frames the game went on meanwhile'),
    position: vec('World position where it stands now [x, y, z]'),
    distance_left: num('Straight distance from there to `to`; null when the node it went after is gone'),
    new_errors: arr(PLAY_ERROR, 'Errors logged on the way, at most 5'),
    width: int('Width of the screenshot in pixels; only with screenshot'),
    height: int('Height of the screenshot in pixels; only with screenshot')
  }),
  play_query: result({
    frame: int('Frames played so far'),
    time: num('Simulated time played so far, in seconds'),
    nodes: arr(
      obj({
        query: str('The id or name asked for that this node matched; only when nodes was given'),
        id: str('Persistent id of the node'),
        name: str('Node name'),
        node_class: str('Node class name'),
        position: vec('Local position [x, y, z]'),
        rotation: vec('Local rotation quaternion [x, y, z, w]'),
        scale: vec('Local scale [x, y, z]'),
        world_position: vec('World position [x, y, z]'),
        world_rotation: vec('World rotation quaternion [x, y, z, w]'),
        world_forward: vec('World direction the node faces (its -Z axis) [x, y, z]'),
        hidden: bool('Whether the node is hidden'),
        parent_id: str('Persistent id of the parent node; null under the scene root'),
        properties: map(
          any('Property value, of the type of the property; { err } when it cannot be read'),
          'Values of the asked properties, by property name'
        )
      }),
      'The nodes found, at most 200'
    ),
    missing: arr(str('Id or name'), 'Ids or names asked for that matched no node'),
    ui: arr(
      obj({
        path: str('File of the user interface, empty for one made by a script'),
        modal: bool('Whether it keeps input from the game'),
        elements: arr(
          obj({
            name: str('Name of the element'),
            path: str('Path of the element in the document, such as /0/2'),
            instance: str(
              'Name of the instance of another interface it is in; slot_3/count means the element count in slot_3, and slots[2]/count that in the entry 2 of the list slots'
            ),
            class: str('Class of the element'),
            rect: vec('[x, y, width, height] in canvas pixels, as play_input takes them'),
            shown: bool('Whether it and all it is in are visible'),
            text: str('The text it shows'),
            text_key: str('Key of that text in the languages of the project'),
            value: any('How full a bar or slider is, the text in a text field, or whether a toggle is on'),
            enabled: bool('Whether it can be clicked or dragged, or something can be dropped on it'),
            bindings: arr(
              obj({
                property: str('Name of the property'),
                source: str('What it shows, with names in braces'),
                two_way: bool('Whether changes of the player are written to the data'),
                values: map(any('Value, null when there is none'), 'What the data have for these names'),
                error: str('What is wrong, such as a name the data do not have')
              }),
              'What its properties follow in the data of the document'
            ),
            focused: bool('Whether it is chosen with keys or a gamepad')
          }),
          'Elements that have a name or show text, or those asked for'
        ),
        truncated: bool('Whether there are more than were returned')
      }),
      'The open user interfaces, the topmost last; only with ui'
    ),
    ui_language: str('The language it is shown in, if the project has any; only with ui'),
    ui_missing: arr(str('Name or path'), 'Elements asked for in ui that no open user interface has'),
    ui_drag: obj(
      {
        source: str('Name or path of the element that is dragged'),
        target: str('Name or path of the drop target under the pointer, null when there is none'),
        over_ui: bool('Whether the pointer is over an element, and not over the scene')
      },
      'What is being dragged; only with ui, while something is'
    ),
    truncated: bool('Whether more nodes matched than were returned')
  }),
  play_screenshot: image({
    ...PLAY_STATUS,
    advanced_frames: int('Frames rendered to take the screenshot: 1 in step mode, 0 in realtime mode'),
    width: int('Width of the screenshot in pixels'),
    height: int('Height of the screenshot in pixels')
  }),
  play_logs: result({
    entries: arr(
      obj({
        seq: int('Sequence number of the entry'),
        level: enumOf(['log', 'info', 'warn', 'error'], 'Console level'),
        message: str('Logged text'),
        stack: str('Stack trace of a logged error, naming the script and line; null otherwise'),
        count: int('Times the same message was logged in a row'),
        frame: int('Frame of the last time it was logged')
      }),
      'Log entries after since, oldest first'
    ),
    truncated: bool('Whether more entries matched than limit'),
    last_seq: int('Sequence number of the latest entry, to pass as since next time'),
    error_count: int('Errors logged since the session started'),
    warning_count: int('Warnings logged since the session started')
  }),
  play_audio_state: result({
    frame: int('Frames played so far'),
    time: num('Simulated time played so far, in seconds'),
    state: str('Audio output: running, locked (waits for the player to click), suspended, interrupted or unavailable'),
    held_back: bool('Whether sounds are kept silent because the output does not run'),
    playing_count: int('Sounds using a voice'),
    max_voices: int('Most sounds that use a voice at once'),
    listener: obj(
      {
        position: vec('Where it hears directions from [x, y, z]'),
        forward: vec('Direction it faces [x, y, z]'),
        hearing_position: vec('Where distances are measured from [x, y, z]'),
        target: obj({ id: str('Persistent id'), name: str('Name') }, 'Node it follows, null for the camera'),
        hearing_target: obj({ id: str('Persistent id'), name: str('Name') }, 'Node distances are measured from')
      },
      'The listener'
    ),
    sounds: arr(
      obj({
        id: int('Number of the sound, in the order sounds were asked to play'),
        source: str('Audio file or sound bank asked to play'),
        cue: str('Cue of the sound bank, null for files'),
        music: bool('Whether it is the music of the music player'),
        state: str('pending (loading or waiting for the output), playing, paused or stopping'),
        bus: str('Bus it plays through'),
        volume: num('Its volume'),
        heard_volume: num('Its volume where the listener is, distance and direction included, before buses'),
        loop: bool('Whether it repeats'),
        time: num('Seconds played within the part it plays'),
        duration: num('Length of the part it plays in seconds, 0 until known'),
        streaming: bool('Whether it is streamed from its file'),
        spatial: bool('Whether it is a 3D sound'),
        virtual: bool('Whether a repeating 3D sound plays on unheard, out of range or crowded out'),
        position: vec('Where a 3D sound is [x, y, z]'),
        distance: num('Meters from where the listener hears, 3D sounds'),
        node: obj({ id: str('Persistent id'), name: str('Name') }, 'Node a 3D sound follows')
      }),
      'Sounds that have not ended, oldest first'
    ),
    sound_count: int('Sounds that have not ended'),
    truncated: bool('Whether there are more sounds than were listed'),
    buses: arr(
      obj({
        name: str('Name'),
        parent: str('Bus it plays into, null for Master'),
        volume: num('Its volume'),
        effective_volume: num('Its volume right now, muting and the buses it plays into included'),
        muted: bool('Whether it is muted')
      }),
      'All buses, Master first'
    )
  }),

  editor_frame_timing: result({
    frames: int('Frames measured'),
    gpu_ms: TIME_STATS('GPU time per frame; 0 without WebGPU timestamp queries'),
    cpu_ms: TIME_STATS('Main thread time per frame, averaged by the device over each second'),
    frame_ms: TIME_STATS('Time between frames'),
    fps: int('Frames per second over the last second'),
    passes: arr(
      obj({
        name: str('Render pass name'),
        mean_ms: num('Mean GPU time per frame, in milliseconds'),
        max_ms: num('Longest GPU time in a frame, in milliseconds'),
        children: arr(
          obj({ name: str('Sub-scope name'), mean_ms: num('Mean GPU time per frame, in milliseconds') }),
          'Timed scopes inside the pass, slowest first'
        )
      }),
      'Render graph passes, slowest first; only with passes'
    ),
    profiles: int('Frames whose pass timings resolved; only with passes')
  }),
  scene_visibility_stats: result({
    width: int('Width of the measured view in pixels, the camera render size'),
    height: int('Height of the measured view in pixels'),
    drawn_drawables: int('Drawables that passed culling and were drawn'),
    drawn_triangles: int('Triangles of the drawn drawables'),
    visible_drawables: int('Drawn drawables showing at least one pixel'),
    visible_triangles: int('Triangles of the visible drawables'),
    hidden: arr(
      obj({
        node: str('Node name, or its class name when unnamed'),
        triangles: int('Triangles of its hidden drawables'),
        drawables: int('Its drawables that were drawn but hidden')
      }),
      'Nodes with the most hidden triangles, at most 20'
    )
  }),
  shadow_cache_stats: result({
    frames: int('Frames measured; 0 when nothing was measured'),
    lights: arr(
      obj({
        node_id: str('Node id of the directional light'),
        name: str('Light name'),
        shadow_type: str('Shadow mode of the light, such as hard, pcf, vsm or pcss'),
        cascades: arr(
          obj({
            last_mode: enumOf(
              ['kept', 'scrolled', 'updated', 'rebuilt'],
              'How the cascade was drawn the last time'
            ),
            last_rebuild_reason: enumOf(
              ['new', 'projection', 'depth', 'move', 'changes', 'history'],
              'Why the cascade was last drawn whole; null if it was not'
            ),
            frames: obj(
              {
                kept: int('Frames drawing only the moving objects'),
                scrolled: int('Frames drawing only where the cascade moved to'),
                updated: int('Frames drawing only around changed objects'),
                rebuilt: int('Frames drawing the whole cascade')
              },
              'Frames measured, by how the cascade was drawn'
            ),
            rebuilds: obj(
              {
                new: int('Nothing was cached yet'),
                projection: int('The light turned or the cascade changed size'),
                depth: int('The view moved far toward or away from the light'),
                move: int('The view jumped or turned too far at once'),
                changes: int('Cached objects changed over most of the cascade'),
                history: int('The cascade went undrawn too long')
              },
              'Frames the cascade was drawn whole, by why'
            )
          }),
          'Per cascade; null when the light keeps no cache for the camera'
        ),
        why_uncached: str('Why the light keeps no cache for the camera; null when it does')
      }),
      'Directional lights of the scene'
    )
  }),
  pipeline_recorder: result({
    available: bool('Whether the device can record pipelines'),
    recording: bool('Whether pipelines are being recorded'),
    count: int('Distinct pipelines recorded, over all tags'),
    tags: arr(
      str('Tag, or null for pipelines used with no tag'),
      'Tags holding at least one recorded pipeline'
    ),
    data: obj(
      {
        format: str('Always zephyr3d-pso'),
        version: num('Format version'),
        backend: str('Device type that recorded the pipelines, such as webgpu'),
        tag: str('Tag of the exported pipelines, null for the untagged ones'),
        profile: any('Device properties the recorded pipelines depend on'),
        profiles: any('Device profiles the pipelines were recorded under, by id'),
        sources: map(str('Shader source'), 'Shader sources by content hash'),
        layouts: map(any('Bind group layout'), 'Bind group layouts by content hash'),
        render: arr(any('Render pipeline'), 'Render pipelines'),
        compute: arr(any('Compute pipeline'), 'Compute pipelines')
      },
      'Pipeline cache JSON of the tag; only with action export'
    )
  }),
  pipeline_cache: result({
    stats: PIPELINE_STATS,
    state: enumOf(
      ['idle', 'loading', 'compiling', 'done', 'cancelled'],
      'State of the compile task when it returned; only with action compile'
    ),
    result: obj(
      {
        ...PRECOMPILE_COUNTS,
        missing: arr(str('VFS path'), 'Pipeline cache files that could not be read; only with action compile')
      },
      'Outcome of compiling; only with actions precompile and compile'
    )
  }),

  docs_search_types: result({
    query: str('The query searched for'),
    package: str('Package the search was limited to, or null'),
    total_entries: int('Declarations in the index'),
    matches: arr(TYPE_ENTRY, 'Best matching declarations, best first')
  }),
  docs_get_type_symbol: result({
    symbol: str('Symbol name of the declaration, or what was asked for when not found'),
    entry: TYPE_ENTRY,
    excerpt: obj(TYPE_FILE_EXCERPT, 'Source of the declaration'),
    related_symbols: arr(
      obj({
        id: str('Entry id, for docs_get_type_symbol'),
        symbol: str('Full symbol name'),
        kind: str('Declaration kind, such as member or constructor'),
        start_line: int('First line in the declaration file, 1-based'),
        end_line: int('Last line in the declaration file, 1-based'),
        signature: str('Start of the declaration source')
      }),
      'Members declared inside it, at most 64'
    ),
    excerpt_truncated: bool('Whether the excerpt stops before the end of the declaration')
  }),
  docs_read_type_file: result(TYPE_FILE_EXCERPT),

  skills_save: result({
    path: str('Project VFS path of the skill file'),
    created: bool('Whether the skill is new rather than replacing one')
  }),
  skills_delete: result({
    deleted: bool('Whether the skill was deleted')
  })
};
