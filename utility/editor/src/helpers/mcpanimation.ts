/**
 * Animation tools of the editor MCP bridge: listing the keyframe animation clips a node holds,
 * creating or replacing a clip from keyframes, deleting one, and previewing one in the editor.
 *
 * A clip lives on a node and its tracks animate that node, nodes below it (or, inside a prefab
 * instance, any node of the instance), or animatable properties of the node and the objects it
 * owns. Clips set to auto play start looping whenever the scene is loaded, in the editor too.
 */
import type { AnimationTrack, PropertyAccessor, Scene, AnimationClip } from '@zephyr3d/scene';
import {
  NodeEulerRotationTrack,
  NodeRotationTrack,
  NodeScaleTrack,
  NodeTranslationTrack,
  PropertyTrack,
  SceneNode,
  getEngine
} from '@zephyr3d/scene';
import type { InterpolationMode, InterpolationTarget, Nullable } from '@zephyr3d/base';
import { Interpolator, Quaternion, Vector3 } from '@zephyr3d/base';
import type { SceneController } from '../controllers/scenecontroller';
import { Command } from '../core/command';
import { eventBus } from '../core/eventbus';
import { findMcpNode, mcpNodeId } from './mcpnodeid';

const TRACK_TYPES = ['translation', 'rotation', 'euler_rotation', 'scale', 'property'] as const;
type TrackType = (typeof TRACK_TYPES)[number];

const INTERPOLATIONS: InterpolationMode[] = ['linear', 'step', 'cubicspline-natural'];

/** Values per keyframe of each animatable property type */
const PROPERTY_SIZES: Record<string, number> = { float: 1, vec2: 2, vec3: 3, rgb: 3, vec4: 4, rgba: 4 };

const INTERPOLATOR_TARGETS: Record<number, InterpolationTarget> = {
  1: 'number',
  2: 'vec2',
  3: 'vec3',
  4: 'vec4'
};

/** A track checked against the scene, ready to be made as often as the command runs */
interface TrackPlan {
  /** The node or object the track animates */
  target: object;
  make(): AnimationTrack;
}

function findNode(controller: SceneController | null, id: unknown) {
  const scene = controller?.model?.scene ?? null;
  if (!scene) {
    return { node: null, err: 'No scene is currently opened' };
  }
  const nodeId = typeof id === 'string' ? id.trim() : '';
  if (!nodeId) {
    return { node: null, err: 'Pass `node_id`, the id of a scene node' };
  }
  const node = findMcpNode(scene, nodeId);
  if (!node) {
    return { node: null, err: `Node not found in current scene: ${nodeId}` };
  }
  return { node, err: null };
}

function clipName(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function hasClip(node: SceneNode, name: string) {
  return !!node.animationSet.getAnimationClip(name);
}

/** Keyframe times and values, flattened; `size` numbers per key */
function readKeyframes(spec: any, size: number, label: string) {
  const keyframes = spec.keyframes;
  if (!Array.isArray(keyframes) || keyframes.length === 0) {
    return { err: `${label}: \`keyframes\` must be a non-empty array of { time, value }` };
  }
  const times = new Float32Array(keyframes.length);
  const values = new Float32Array(keyframes.length * size);
  for (let i = 0; i < keyframes.length; i++) {
    const key = keyframes[i];
    const time = Number(key?.time);
    if (!Number.isFinite(time) || time < 0) {
      return { err: `${label}: keyframe ${i} has no valid \`time\` (seconds, >= 0)` };
    }
    if (i > 0 && time <= times[i - 1]) {
      return { err: `${label}: keyframe times must increase, keyframe ${i} is at ${time}` };
    }
    times[i] = time;
    const value = typeof key.value === 'number' && size === 1 ? [key.value] : key.value;
    if (
      !Array.isArray(value) ||
      value.length !== size ||
      value.some((v: unknown) => typeof v !== 'number' || !Number.isFinite(v))
    ) {
      return { err: `${label}: keyframe ${i} needs \`value\` as ${size} number(s)` };
    }
    values.set(value, i * size);
  }
  return { times, values, err: null };
}

/** Checks one track description against the scene and says how to make the track */
function planTrack(
  clipNode: SceneNode,
  scene: Scene,
  spec: any,
  index: number
): { plan: TrackPlan | null; err: string | null } {
  const label = `tracks[${index}]`;
  if (!spec || typeof spec !== 'object') {
    return { plan: null, err: `${label} must be an object` };
  }
  const type = String(spec.type ?? '') as TrackType;
  if (!TRACK_TYPES.includes(type)) {
    return { plan: null, err: `${label}: \`type\` must be one of ${TRACK_TYPES.join(', ')}` };
  }
  const mode = (spec.interpolation ?? 'linear') as InterpolationMode;
  if (!INTERPOLATIONS.includes(mode)) {
    return { plan: null, err: `${label}: \`interpolation\` must be one of ${INTERPOLATIONS.join(', ')}` };
  }
  const name = typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim() : type;
  if (type === 'property') {
    return planPropertyTrack(clipNode, spec, mode, name, label);
  }
  // Node tracks name their node by persistent id, looked up again when the scene is loaded within
  // the prefab instance the clip node belongs to, or else below the clip node
  let target: Nullable<SceneNode> = clipNode;
  if (spec.target_id !== undefined && spec.target_id !== null && spec.target_id !== '') {
    target = findMcpNode(scene, String(spec.target_id).trim());
    if (!target) {
      return { plan: null, err: `${label}: target node not found: ${spec.target_id}` };
    }
  }
  const scope = clipNode.getPrefabNode() ?? clipNode;
  if (scope.findNodeById(target.persistentId) !== target) {
    return {
      plan: null,
      err: `${label}: the target must be the clip node or a node below it (inside a prefab instance, any node of the instance), and the only one there with its id`
    };
  }
  const size = type === 'rotation' ? 4 : 3;
  const keys = readKeyframes(spec, size, label);
  if (keys.err) {
    return { plan: null, err: keys.err };
  }
  const { times, values } = keys;
  if (type === 'rotation') {
    for (let i = 0; i < times.length; i++) {
      const q = new Quaternion(values[i * 4], values[i * 4 + 1], values[i * 4 + 2], values[i * 4 + 3]);
      if (q.magnitude < 1e-6) {
        return { plan: null, err: `${label}: keyframe ${i} is not a rotation quaternion` };
      }
      q.inplaceNormalize();
      values.set([q.x, q.y, q.z, q.w], i * 4);
    }
  } else if (type === 'euler_rotation') {
    // Given in degrees like the editor shows rotations, kept in radians like the track wants
    for (let i = 0; i < values.length; i++) {
      values[i] = (values[i] * Math.PI) / 180;
    }
  }
  const make = (): AnimationTrack => {
    const inputs = times.slice();
    const outputs = values.slice();
    let track: AnimationTrack;
    switch (type) {
      case 'translation':
        track = new NodeTranslationTrack(new Interpolator(mode, 'vec3', inputs, outputs));
        break;
      case 'scale':
        track = new NodeScaleTrack(new Interpolator(mode, 'vec3', inputs, outputs));
        break;
      case 'rotation':
        track = new NodeRotationTrack(new Interpolator(mode, 'quat', inputs, outputs));
        break;
      default:
        track = new NodeEulerRotationTrack(new Interpolator(mode, 'vec3', inputs, outputs));
        break;
    }
    track.name = name;
    track.target = target.persistentId;
    return track;
  };
  return { plan: { target, make }, err: null };
}

function planPropertyTrack(
  clipNode: SceneNode,
  spec: any,
  mode: InterpolationMode,
  name: string,
  label: string
): { plan: TrackPlan | null; err: string | null } {
  const propName = typeof spec.property === 'string' ? spec.property.trim() : '';
  if (!propName) {
    return { plan: null, err: `${label}: property tracks need \`property\`, the property name` };
  }
  const objectPath = typeof spec.object_path === 'string' ? spec.object_path.trim() : '';
  const rm = getEngine().resourceManager;
  // Found the way loading finds it, from the clip node along the object properties of the path
  const target = rm.findAnimationTarget(clipNode, { target: objectPath } as PropertyTrack);
  if (!target) {
    return { plan: null, err: `${label}: no object at object_path "${objectPath}" from the clip node` };
  }
  const prop = rm.getAllPropertiesByClass(rm.getClassByObject(target)).find((p) => p.name === propName) as
    | PropertyAccessor
    | undefined;
  if (!prop) {
    return { plan: null, err: `${label}: ${target.constructor.name} has no property "${propName}"` };
  }
  const size = PROPERTY_SIZES[prop.type];
  if (!prop.options?.animatable || !prop.set || !size) {
    return { plan: null, err: `${label}: property "${propName}" cannot be animated` };
  }
  const keys = readKeyframes(spec, size, label);
  if (keys.err) {
    return { plan: null, err: keys.err };
  }
  const { times, values } = keys;
  const make = (): AnimationTrack => {
    const first = Array.from(values.subarray(0, size));
    const track = new PropertyTrack(prop, first);
    if (prop.type === 'rgba') {
      // Colour and alpha are interpolated separately
      const rgb = new Float32Array(times.length * 3);
      const alpha = new Float32Array(times.length);
      for (let i = 0; i < times.length; i++) {
        rgb.set(values.subarray(i * 4, i * 4 + 3), i * 3);
        alpha[i] = values[i * 4 + 3];
      }
      track.interpolator = new Interpolator(mode, 'vec3', times.slice(), rgb);
      track.interpolatorAlpha = new Interpolator(mode, 'number', times.slice(), alpha);
    } else {
      track.interpolator = new Interpolator(mode, INTERPOLATOR_TARGETS[size], times.slice(), values.slice());
    }
    track.name = name;
    track.target = objectPath;
    return track;
  };
  return { plan: { target, make }, err: null };
}

/**
 * Puts a clip on a node, replacing any clip of that name, or takes it off (`build` null). The
 * replaced clip is kept serialized for undo.
 */
class SetAnimationClipCommand extends Command<Nullable<AnimationClip>> {
  private readonly _scene: Scene;
  private readonly _nodeId: string;
  private readonly _name: string;
  private readonly _build: Nullable<(node: SceneNode) => AnimationClip>;
  private _saved: Nullable<Record<string, unknown>>;
  constructor(
    desc: string,
    scene: Scene,
    nodeId: string,
    name: string,
    build: Nullable<(node: SceneNode) => AnimationClip>
  ) {
    super(desc);
    this._scene = scene;
    this._nodeId = nodeId;
    this._name = name;
    this._build = build;
    this._saved = null;
  }
  async execute() {
    const node = findMcpNode(this._scene, this._nodeId);
    if (!node) {
      return null;
    }
    const old = node.animationSet.getAnimationClip(this._name);
    this._saved = old
      ? ((await getEngine().resourceManager.serializeObject(old)) as Record<string, unknown>)
      : null;
    if (old) {
      stopPreview(node, old);
      node.animationSet.deleteAnimation(this._name);
    }
    return this._build ? this._build(node) : null;
  }
  async undo() {
    const node = findMcpNode(this._scene, this._nodeId);
    if (!node) {
      return;
    }
    const current = node.animationSet.getAnimationClip(this._name);
    if (current) {
      stopPreview(node, current);
      node.animationSet.deleteAnimation(this._name);
    }
    if (this._saved) {
      await getEngine().resourceManager.deserializeObject<AnimationClip>(node, this._saved);
    }
  }
}

function trackType(track: AnimationTrack) {
  if (track instanceof NodeTranslationTrack) {
    return 'translation';
  } else if (track instanceof NodeRotationTrack) {
    return 'rotation';
  } else if (track instanceof NodeEulerRotationTrack) {
    return 'euler_rotation';
  } else if (track instanceof NodeScaleTrack) {
    return 'scale';
  } else if (track instanceof PropertyTrack) {
    return 'property';
  }
  return track.constructor.name;
}

function trackInterpolators(track: AnimationTrack): Nullable<Interpolator>[] {
  if (track instanceof PropertyTrack) {
    return [track.interpolator, track.interpolatorAlpha];
  }
  const interpolator = (track as unknown as { interpolator?: Interpolator }).interpolator;
  return [interpolator instanceof Interpolator ? interpolator : null];
}

/** Keyframes as given to node_animation_set: Euler rotations in degrees, RGBA joined back up */
function trackKeyframes(track: AnimationTrack) {
  const [main, alpha] = trackInterpolators(track);
  if (!main) {
    return null;
  }
  const valueAt = (interpolator: Interpolator, i: number) => {
    const stride = interpolator.stride;
    // Cubic spline keys carry in-tangent, value, out-tangent
    const offset = interpolator.mode === 'cubicspline' ? (i * 3 + 1) * stride : i * stride;
    return Array.from(interpolator.outputs.slice(offset, offset + stride));
  };
  const toDegrees = track instanceof NodeEulerRotationTrack;
  const keyframes: { time: number; value: number[] }[] = [];
  for (let i = 0; i < main.inputs.length; i++) {
    let value = valueAt(main, i);
    if (toDegrees) {
      value = value.map((v) => (v * 180) / Math.PI);
    }
    if (alpha) {
      value.push(...alpha.interpolate(main.inputs[i], [0]));
    }
    keyframes.push({ time: main.inputs[i], value });
  }
  return keyframes;
}

function describeClip(node: SceneNode, clip: AnimationClip, withKeyframes: boolean) {
  const tracks: Record<string, unknown>[] = [];
  for (const [target, list] of clip.tracks) {
    for (const track of list) {
      const [interpolator] = trackInterpolators(track);
      const info: Record<string, unknown> = {
        type: trackType(track),
        name: track.name,
        interpolation: interpolator?.mode ?? null,
        keyframe_count: interpolator?.inputs.length ?? null,
        duration: track.getDuration() ?? 0
      };
      if (track instanceof PropertyTrack) {
        info.property = track.getProp().name;
        info.object_path = track.target ?? '';
        info.target_class = target.constructor.name;
      } else if (target instanceof SceneNode) {
        info.target_id = mcpNodeId(target);
        info.target_name = target.name;
      }
      if (withKeyframes) {
        info.keyframes = trackKeyframes(track);
      }
      tracks.push(info);
    }
  }
  return {
    name: clip.name,
    duration: clip.timeDuration,
    weight: clip.weight,
    auto_play: clip.autoPlay,
    playing: node.animationSet.isPlayingAnimation(clip.name),
    embedded: clip.embedded,
    skeletons: clip.skeletons?.size ?? 0,
    tracks
  };
}

export function listNodeAnimations(controller: SceneController | null, params: any) {
  const { node, err } = findNode(controller, params.node_id);
  if (!node) {
    return { clips: null, err };
  }
  const withKeyframes = !!params.include_keyframes;
  const animationSet = node.animationSet;
  return {
    node_id: mcpNodeId(node),
    clips: animationSet
      .getAnimationNames()
      .map((name) => animationSet.getAnimationClip(name))
      .filter((clip): clip is AnimationClip => !!clip)
      .map((clip) => describeClip(node, clip, withKeyframes)),
    err: null
  };
}

export async function setNodeAnimation(controller: SceneController | null, params: any) {
  const { node, err } = findNode(controller, params.node_id);
  if (!node || !controller) {
    return { clip: null, err };
  }
  const scene = controller.model.scene!;
  const name = clipName(params.clip);
  if (!name) {
    return { clip: null, err: 'Pass `clip`, the animation clip name' };
  }
  if (!Array.isArray(params.tracks) || params.tracks.length === 0) {
    return { clip: null, err: 'Pass `tracks`, a non-empty array of track descriptions' };
  }
  const plans: TrackPlan[] = [];
  const animated = new Map<object, Set<unknown>>();
  for (let i = 0; i < params.tracks.length; i++) {
    const { plan, err } = planTrack(node, scene, params.tracks[i], i);
    if (!plan) {
      return { clip: null, err };
    }
    // One track per animated value of an object, as the clip allows
    const blendId = plan.make().getBlendId();
    const ids = animated.get(plan.target) ?? new Set();
    if (ids.has(blendId)) {
      return {
        clip: null,
        err: `tracks[${i}] animates the same value of the same target as an earlier track`
      };
    }
    ids.add(blendId);
    animated.set(plan.target, ids);
    plans.push(plan);
  }
  const duration = params.duration === undefined || params.duration === null ? null : Number(params.duration);
  if (duration !== null && (!Number.isFinite(duration) || duration <= 0)) {
    return { clip: null, err: '`duration` must be a positive number of seconds' };
  }
  const weight = params.weight === undefined || params.weight === null ? null : Number(params.weight);
  if (weight !== null && !Number.isFinite(weight)) {
    return { clip: null, err: '`weight` must be a number' };
  }
  const autoPlay = !!params.auto_play;
  const nodeId = mcpNodeId(node);
  const replaced = hasClip(node, name);
  const build = (target: SceneNode) => {
    const clip = target.animationSet.createAnimation(name, false)!;
    for (const plan of plans) {
      clip.addTrack(plan.target, plan.make());
    }
    if (duration !== null) {
      clip.timeDuration = duration;
    }
    if (weight !== null) {
      clip.weight = weight;
    }
    clip.autoPlay = autoPlay;
    return clip;
  };
  const clip = await controller.view.cmdManager.execute(
    new SetAnimationClipCommand(`Set animation: ${name}`, scene, nodeId, name, build)
  );
  eventBus.dispatchEvent('scene_changed');
  eventBus.dispatchEvent('refresh_properties');
  if (!clip) {
    return { clip: null, err: 'The node went away before the clip could be made' };
  }
  return { clip: describeClip(node, clip, false), replaced, err: null };
}

export async function deleteNodeAnimation(controller: SceneController | null, params: any) {
  const { node, err } = findNode(controller, params.node_id);
  if (!node || !controller) {
    return { err };
  }
  const name = clipName(params.clip);
  if (!name || !hasClip(node, name)) {
    return { err: `The node has no animation clip named "${params.clip ?? ''}"` };
  }
  await controller.view.cmdManager.execute(
    new SetAnimationClipCommand(
      `Delete animation: ${name}`,
      controller.model.scene!,
      mcpNodeId(node),
      name,
      null
    )
  );
  eventBus.dispatchEvent('scene_changed');
  eventBus.dispatchEvent('refresh_properties');
  return { err: null };
}

/** What the targets of a clip being previewed looked like before it started */
const previewRestore = new WeakMap<AnimationClip, () => void>();

function capturePose(clip: AnimationClip) {
  const restores: (() => void)[] = [];
  for (const [target, tracks] of clip.tracks) {
    for (const track of tracks) {
      if (track instanceof PropertyTrack) {
        const prop = track.getProp();
        const value = { num: [0, 0, 0, 0], str: [''], bool: [false], object: [] };
        prop.get.call(target, value);
        restores.push(() => prop.set!.call(target, value));
      } else if (target instanceof SceneNode) {
        const position = new Vector3(target.position);
        const rotation = new Quaternion(target.rotation);
        const scale = new Vector3(target.scale);
        restores.push(() => {
          target.position.set(position);
          target.rotation.set(rotation);
          target.scale.set(scale);
        });
      }
    }
  }
  return () => restores.forEach((restore) => restore());
}

function stopPreview(node: SceneNode, clip: AnimationClip) {
  if (node.animationSet.isPlayingAnimation(clip.name)) {
    node.animationSet.stopAnimation(clip.name);
  }
  previewRestore.get(clip)?.();
  previewRestore.delete(clip);
}

/**
 * Plays a clip in the editor to look at it, or stops it and puts its targets back where they were,
 * so that the preview leaves nothing behind to be saved.
 */
export function previewNodeAnimation(controller: SceneController | null, params: any) {
  const { node, err } = findNode(controller, params.node_id);
  if (!node) {
    return { playing: null, err };
  }
  const name = clipName(params.clip);
  const clip = name ? node.animationSet.getAnimationClip(name) : null;
  if (!clip) {
    return { playing: null, err: `The node has no animation clip named "${params.clip ?? ''}"` };
  }
  const action = String(params.action ?? 'play');
  if (action === 'stop') {
    stopPreview(node, clip);
  } else if (action === 'play') {
    if (!node.animationSet.isPlayingAnimation(name)) {
      if (!previewRestore.has(clip)) {
        previewRestore.set(clip, capturePose(clip));
      }
      node.animationSet.playAnimation(name, { repeat: 0 });
    }
  } else {
    return { playing: null, err: '`action` must be "play" or "stop"' };
  }
  return { playing: node.animationSet.isPlayingAnimation(name), err: null };
}
