/** What play_audio_state tells of the sound of a running game */
import type { Nullable } from '@zephyr3d/base';
import type { SceneNode } from '@zephyr3d/scene';
import { getEngine } from '@zephyr3d/scene';
import { mcpNodeId } from './mcpnodeid';

const DEFAULT_SOUNDS = 50;
const MAX_SOUNDS = 200;

const round = (value: number) => (Number.isFinite(value) ? Number(value.toFixed(4)) : null);
const vector = (v: Nullable<{ x: number; y: number; z: number }>) =>
  v ? [round(v.x), round(v.y), round(v.z)] : null;
const nodeOf = (node: Nullable<SceneNode>) => (node ? { id: mcpNodeId(node), name: node.name } : null);

/**
 * The audio output, the listener, the sounds that have not ended and the buses of the running game
 * @param params - `limit`, the most sounds to list
 */
export function describeAudioState(params: any) {
  const audio = getEngine().audio;
  const limit = Math.max(1, Math.min(MAX_SOUNDS, Math.round(Number(params?.limit)) || DEFAULT_SOUNDS));
  const listener = audio.listener;
  const music = audio.music.current;
  const sounds = audio.sounds;
  return {
    state: audio.state,
    heldBack: audio.heldBack,
    playingCount: audio.playingCount,
    maxVoices: audio.maxVoices,
    listener: {
      position: vector(listener.position),
      forward: vector(listener.forward),
      hearingPosition: vector(listener.attenuationPosition),
      target: nodeOf(listener.target),
      hearingTarget: nodeOf(listener.attenuationTarget)
    },
    sounds: sounds.slice(0, limit).map((sound) => ({
      id: sound.id,
      source: sound.source,
      cue: sound.cue,
      music: sound === music,
      state: sound.state,
      bus: sound.bus.name,
      volume: round(sound.volume),
      heardVolume: round(sound.heardVolume),
      loop: sound.loop,
      time: round(sound.time),
      duration: round(sound.duration),
      streaming: sound.streaming,
      spatial: sound.spatial,
      virtual: sound.virtual,
      position: vector(sound.position),
      distance: sound.distance === null ? null : round(sound.distance),
      node: nodeOf(sound.attachedTo)
    })),
    soundCount: sounds.length,
    truncated: sounds.length > limit,
    buses: audio.buses.map((bus) => ({
      name: bus.name,
      parent: bus.parent?.name ?? null,
      volume: round(bus.volume),
      effectiveVolume: round(bus.effectiveVolume),
      muted: bus.muted
    }))
  };
}
