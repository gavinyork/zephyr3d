// Output schemas of the node, mesh, physics and animation tools.

import { any, arr, bool, int, num, obj, result, str, vec, wrapped } from './schema.mjs';

/** A local transform as the transform tools report it */
const transform = (description) =>
  obj(
    {
      position: vec('Position relative to the parent [x, y, z]'),
      scale: vec('Scale relative to the parent [x, y, z]'),
      rotation: vec('Rotation relative to the parent as a quaternion [x, y, z, w]')
    },
    description
  );

/** A property of an embedded object's class, as listed under object_type_properties */
const embeddedProperty = obj({
  name: str('Property name'),
  type: str('Property type, such as float, vec3, rgb, bool, string, object or object_array'),
  description: str('What changing the property does'),
  enum: arr(any('An allowed value'), 'Allowed values, when the property takes one of a fixed set'),
  min: num('Smallest allowed value'),
  max: num('Largest allowed value'),
  node_reference: bool('True when the value is a scene node id'),
  object_types: arr(str('Class name'), 'Classes of the objects the property embeds'),
  object_type_properties: arr(
    obj({
      class: str('Class name'),
      properties: arr(any('A property of the class, possibly abbreviated'), 'Properties of the class')
    }),
    'Properties of each class an embedded array can hold'
  ),
  note: str('How to read and set the property')
});

/** An entry of a property list */
const propertyEntry = obj({
  name: str('Property name, as passed to the get and set property tools'),
  type: str('Property type, such as float, int, vec3, rgb, rgba, bool, string, object or object_array'),
  value: any(
    'Current value: a number, string, boolean, number array, null, or for an embedded object { class, properties }'
  ),
  inactive: bool('True when the property does not apply to the node as it is now'),
  description: str('What changing the property does'),
  readonly: bool('True when the property cannot be set'),
  enum: arr(any('An allowed value'), 'Allowed values, when the property takes one of a fixed set'),
  enum_labels: arr(str('Label'), 'Display labels of the allowed values, in the same order'),
  min: num('Smallest allowed value'),
  max: num('Largest allowed value'),
  mime_types: arr(str('MIME type'), 'Asset types the property accepts'),
  node_reference: bool("True when the value is a scene node id ('' for none)"),
  group: str('Group the property belongs to, with subgroups separated by /'),
  object_types: arr(str('Class name'), 'Classes of the objects the property embeds'),
  object_type_properties: arr(
    obj({
      class: str('Class name'),
      properties: arr(embeddedProperty, 'Properties of the class')
    }),
    'Properties of each class in object_types'
  ),
  note: str('How to read and set the property')
});

/** A track of an animation clip */
const track = obj({
  type: str(
    'Track type: translation, rotation, euler_rotation, scale, property, or another track class name'
  ),
  name: str('Track name'),
  interpolation: str('Interpolation between keyframes, such as linear, step or cubicspline'),
  keyframe_count: int('Number of keyframes'),
  duration: num('Track length in seconds'),
  property: str('Animated property, for property tracks'),
  object_path: str('Path from the clip node to the object whose property is animated, for property tracks'),
  target_class: str('Class of the object whose property is animated, for property tracks'),
  target_id: str('Id of the animated node, for node tracks'),
  target_name: str('Name of the animated node, for node tracks'),
  keyframes: arr(
    obj({
      time: num('Keyframe time in seconds'),
      value: vec('Keyframe value; Euler rotations in degrees, colors with alpha last')
    }),
    'Keyframes, when asked for'
  )
});

/** An animation clip on a node */
const clip = (description) =>
  obj(
    {
      name: str('Clip name'),
      duration: num('Clip length in seconds'),
      weight: num('Blend weight of the clip'),
      auto_play: bool('Whether the clip starts looping when the scene is loaded'),
      playing: bool('Whether the clip is playing now'),
      embedded: bool('Whether the clip came with an imported model'),
      skeletons: int('Number of skeletons the clip animates'),
      tracks: arr(track, 'Tracks of the clip')
    },
    description
  );

export default {
  // node
  node_get_classes: wrapped(arr(str('Node class name'), 'Node classes the editor reports')),
  node_get_class: result({
    node_class: str(
      'Class of the node: SceneNode, Mesh, Water, LocalFogVolume, NavMeshVolume, NavAreaVolume, NavLink, SoundEmitter, BatchGroup, ClipmapTerrain, FoliageSystem, Camera, PerspectiveCamera, OrthoCamera, DirectionalLight, PointLight, SpotLight, RectLight, ParticleSystem or ParticleEmitter'
    )
  }),
  node_create: result({
    node_id: str('Id of the new node'),
    name: str('Name of the new node')
  }),
  node_remove: result({}),
  node_get_property_list: result({
    property_list: arr(propertyEntry, 'Properties selected by the filters'),
    total: int('Number of properties of the node before filtering'),
    groups: arr(str('Group name'), 'Property groups of the node'),
    unknown_names: arr(str('Property name'), 'Requested names the node has no property for')
  }),
  node_get_properties: result({
    values: arr(
      any(
        'Property value: a number, string, boolean, number array, null, or for an embedded object { class, properties }'
      ),
      'Values of the requested properties, in the order asked'
    )
  }),
  node_set_properties: result({}),
  node_get_local_transform: result({
    transform: transform('Local transform of the node')
  }),
  node_set_local_transform: result({
    transform: transform('Local transform of the node after the change')
  }),
  node_get_world_bounds: result({
    bounds: obj(
      {
        min: vec('Lowest corner [x, y, z] in world units'),
        max: vec('Highest corner [x, y, z] in world units'),
        center: vec('Center [x, y, z] in world units'),
        size: vec('Extent along x, y and z in world units')
      },
      'World-space axis-aligned bounding box'
    )
  }),
  node_get_parent: result({
    parent_node: str('Id of the parent node; null for the scene root')
  }),
  node_set_parent: result({}),
  node_get_children: result({
    sub_nodes: arr(
      obj({
        id: str('Node id'),
        name: str('Node name')
      }),
      'Direct children of the node'
    )
  }),
  node_find: result({
    nodes: arr(
      obj({
        id: str('Node id'),
        name: str('Node name'),
        class: str('Node class'),
        path: str('Node names from the scene root, separated by /'),
        parent_id: str('Id of the parent node')
      }),
      'Matching nodes, up to the limit'
    ),
    total: int('Number of matching nodes, including those past the limit'),
    truncated: bool('True when more nodes matched than were returned')
  }),
  node_save_prefab: result({
    prefab_path: str('Path of the saved .zprefab asset')
  }),

  // mesh
  mesh_create_shape: result({
    node: obj(
      {
        id: str('Node id'),
        name: str('Node name'),
        node_class: str('Node class, always Mesh')
      },
      'The new mesh node'
    ),
    transform: transform('Local transform of the new node')
  }),
  mesh_load_from_asset: result({
    node_id: str('Id of the node made from the prefab')
  }),
  mesh_create: result({
    mesh_id: str('Id of the new mesh node')
  }),
  mesh_get_material: result({
    material_path: str('Path of the material asset; null when the material is not an asset')
  }),
  mesh_set_material: result({}),
  mesh_get_primitive: result({
    primitive_path: str('Path of the mesh geometry asset; null when the geometry is not an asset')
  }),
  mesh_set_primitive: result({}),

  // physics
  physics_list_presets: result({
    presets: arr(
      obj({
        preset: str('Preset key, passed to node_set_physics'),
        label: str('Preset name as the Add Physics menu shows it'),
        description: str('What the preset sets up')
      }),
      'Physics presets'
    )
  }),
  node_set_physics: result({
    preset: str('Key of the applied preset'),
    components: obj(
      {
        body: str('Motion type of the rigid body (dynamic, kinematic or static); null when there is none'),
        colliders: int('Number of colliders'),
        character: bool('Whether the node has a character controller'),
        vehicle: bool('Whether the node is a vehicle chassis'),
        wheel: bool('Whether the node is a vehicle wheel'),
        joint: bool('Whether the node has a joint')
      },
      'Physics components the node has now'
    ),
    error: str('Why colliders could not be built, empty when they all were')
  }),
  node_get_physics: result({
    physics: obj(
      {
        components: arr(
          str('Component: body, collider, character, vehicle, wheel or joint'),
          'Physics components the node has'
        ),
        body_motion_type: str(
          'Motion type of the rigid body (dynamic, kinematic or static); null when there is none'
        ),
        error: str('Why colliders could not be built, empty when they all were'),
        data: any('Serialized physics data of the node')
      },
      'Physics of the node; null when it has none'
    )
  }),
  node_remove_physics: result({}),

  // animation
  node_animation_list: result({
    node_id: str('Id of the node holding the clips'),
    clips: arr(clip(), 'Animation clips of the node')
  }),
  node_animation_set: result({
    clip: clip('The clip as created, without keyframes'),
    replaced: bool('True when a clip of the same name was replaced')
  }),
  node_animation_delete: result({}),
  node_animation_preview: result({
    playing: bool('Whether the clip is playing after the call')
  })
};
