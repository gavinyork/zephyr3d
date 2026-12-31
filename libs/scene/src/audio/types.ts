import type { Vector3 } from '@zephyr3d/base';
import type { FadeCurve } from './fader';
import type { AudioBus } from './bus';
import type { SceneNode } from '../scene/scene_node';
import type { AttenuationSettings, DirectivitySettings } from './attenuation';

/**
 * State of the audio output.
 *
 * - `unavailable`: no Web Audio, it failed to start or it was turned off; nothing plays and
 *   nothing fails either.
 * - `locked`: the browser waits for the user to interact with the page before playing sound.
 *   The first click, tap or key press unlocks it.
 * - `running`: sounds play.
 * - `suspended`: paused while the page is hidden.
 * - `interrupted`: the system took the output away, as for a phone call; it comes back by itself
 *   or on the next interaction.
 *
 * @public
 */
export type AudioState = 'unavailable' | 'locked' | 'running' | 'suspended' | 'interrupted';

/**
 * Why a sound ended.
 *
 * - `finished`: it played to its end.
 * - `stopped`: it was stopped.
 * - `stolen`: a more important sound took its place when too many were playing.
 * - `rejected`: it did not start, too many more important sounds were playing.
 * - `blocked`: it did not start, the output was not running (see {@link PlayOptions.whenLocked}).
 * - `inaudible`: a short 3D sound did not start, too far away to be heard.
 * - `disposed`: what it belonged to went away.
 * - `error`: its clip failed to load.
 * - `unavailable`: there is no audio output.
 *
 * @public
 */
export type SoundEndReason =
  | 'finished'
  | 'stopped'
  | 'stolen'
  | 'rejected'
  | 'blocked'
  | 'inaudible'
  | 'disposed'
  | 'error'
  | 'unavailable';

/**
 * State of a sound.
 *
 * - `pending`: waiting for its clip to load, or for the output to run.
 * - `playing`: heard, or about to be at the time it was scheduled for.
 * - `paused`: paused, resumes where it stopped.
 * - `stopping`: fading out before it ends.
 * - `ended`: over; see {@link SoundHandle.ended} for why.
 *
 * @public
 */
export type SoundState = 'pending' | 'playing' | 'paused' | 'stopping' | 'ended';

/**
 * What to do with a sound asked to play while the output is not running.
 *
 * - `defer`: play it once the output runs.
 * - `drop`: do not play it; it ends as `blocked`.
 *
 * @public
 */
export type SoundWhenLocked = 'defer' | 'drop';

/**
 * How a 3D sound is placed left or right:
 *
 * - `equalpower`: by the balance between the speakers; cheap, but cannot tell ahead from behind
 *   or above from below.
 * - `hrtf`: as the head and ears shape sound, best heard on headphones; ahead, behind, above and
 *   below can be told apart, at a higher cost.
 *
 * @public
 */
export type PanningModel = 'equalpower' | 'hrtf';

/**
 * What a repeating 3D sound does while too far away to be heard:
 *
 * - `restart`: stops without using a voice, and starts over from the beginning once back in range.
 * - `seekRestart`: stops without using a voice, and plays on from where it would have been.
 * - `playWhenSilent`: keeps playing, unheard, using a voice.
 * - `disabled`: keeps playing, and is not kept for later when too many sounds play.
 *
 * Sounds that do not repeat keep playing out of range, unheard; those of a second or less do not
 * start at all when out of range.
 *
 * @public
 */
export type VirtualizationMode = 'disabled' | 'playWhenSilent' | 'restart' | 'seekRestart';

/**
 * Settings of the audio output, given when the application is created.
 * @public
 */
export interface AudioOptions {
  /** Whether to play sound at all. Default true. */
  enabled?: boolean;
  /** Most sounds playing at once; more important ones take the place of others. Default 32. */
  maxVoices?: number;
  /** Whether to pause all sound while the page is hidden. Default true. */
  muteWhenHidden?: boolean;
  /**
   * Trade-off between delay and stability of the output: `interactive` for the shortest delay,
   * `playback` for the steadiest output, or a delay in seconds. Default `interactive`.
   */
  latencyHint?: 'interactive' | 'balanced' | 'playback' | number;
  /** Sample rate of the output; by default that of the device. */
  sampleRate?: number;
  /**
   * How sound mixes with other apps on iOS and whether the mute switch silences it: `ambient`
   * mixes in and follows the switch, `playback` takes over and ignores it, `auto` leaves the
   * browser's choice. Default `auto`.
   */
  audioSession?: 'auto' | 'ambient' | 'playback';
}

/**
 * A named point in time of a sound, reported by {@link SoundEventMap.marker} when playback passes
 * it.
 * @public
 */
export interface SoundMarker {
  /** Name reported with the event */
  name: string;
  /** Seconds from the start of the played part */
  time: number;
}

/**
 * How a sound plays, for {@link AudioSystem.play}.
 * @public
 */
export interface PlayOptions {
  /** Bus to play through, by name or object. Default `SFX`. */
  bus?: string | AudioBus;
  /** Volume, 1 for as recorded. Default 1. */
  volume?: number;
  /** Playback speed, which also shifts the pitch: 2 is an octave up. Default 1. */
  pitch?: number;
  /** Whether to repeat. Default false. */
  loop?: boolean;
  /** Seconds to fade in over. Default 0. */
  fadeIn?: number;
  /** Shape of the fade in. Default `linear`. */
  fadeInCurve?: FadeCurve;
  /** Start in seconds of the part of the clip to play. Default 0. */
  offset?: number;
  /** Length in seconds of the part of the clip to play. Default up to the end of the clip. */
  duration?: number;
  /**
   * Start of the repeated section in seconds from the start of the played part; what comes
   * before it plays once, as an intro. Default 0.
   */
  loopStart?: number;
  /** End of the repeated section in seconds from the start of the played part. Default its end. */
  loopEnd?: number;
  /** Where to start in seconds from the start of the played part. Default 0. */
  startTime?: number;
  /**
   * Time to start at on the clock of {@link AudioSystem.currentTime}, to line sounds up exactly;
   * see {@link SoundHandle.endTime}. Default now.
   */
  when?: number;
  /** Importance when too many sounds play; the least important give way. Default 1. */
  priority?: number;
  /**
   * What to do if the output is not running yet, as before the user first interacts with the
   * page. Default `defer` for repeating sounds and `drop` for others.
   */
  whenLocked?: SoundWhenLocked;
  /**
   * With `whenLocked: 'defer'`, start as far into the sound as it would be had it played from
   * when it was asked to, instead of from the start. Default false.
   */
  syncToTimeline?: boolean;
  /** Points in time to report with {@link SoundEventMap.marker} when playback passes them. */
  markers?: SoundMarker[];
  /**
   * Stream the file as it plays instead of decoding it whole first: it starts without loading it
   * all and takes only its compressed size in memory, for music and long ambiences. A streamed
   * sound repeats the whole file, maybe with a short gap depending on the browser, and starts as
   * soon as it can rather than at {@link PlayOptions.when}. Sounds playing a part of a file
   * ({@link PlayOptions.offset} and the like), WebM files and clips already loaded are decoded
   * all the same. Only for sounds played by path. Default false.
   */
  stream?: boolean;
  /**
   * Name of the part of a sound bank to play, when playing a sound bank (`.zsnd`); see
   * {@link SoundBank}.
   */
  cue?: string;
  /**
   * Position in world units the sound comes from, making it a 3D sound; see
   * {@link SoundHandle.position}.
   */
  position?: Vector3;
  /**
   * Node the sound comes from and follows, facing its -Z axis, making it a 3D sound. The sound
   * stops when the node is disposed.
   */
  attachTo?: SceneNode;
  /** How a 3D sound fades out with distance. Default a sphere of 4 m fading out over 36 m. */
  attenuation?: AttenuationSettings;
  /** How a 3D sound is louder in front of it. Default the same all round. */
  directivity?: DirectivitySettings;
  /**
   * Whether a 3D sound comes from its direction; false only fades it with distance, centred.
   * Default true.
   */
  spatialize?: boolean;
  /** How a 3D sound is placed left or right. Default `equalpower`. */
  panning?: PanningModel;
  /**
   * How much the pitch of a 3D sound changes as it and the listener move towards or away from
   * each other: 0 for not at all, 1 for as in reality. Default 0.
   */
  doppler?: number;
  /**
   * How quickly the Doppler pitch follows changes of speed; higher is quicker, 0 at once. Smooths
   * the pitch when speeds are uneven from frame to frame. Default 5.
   */
  dopplerSmoothing?: number;
  /** What a repeating 3D sound does while too far away to be heard. Default `restart`. */
  virtualization?: VirtualizationMode;
  /**
   * Name of the concurrency group limiting how many sounds of its kind play at once; see
   * {@link AudioSystem.defineConcurrency}.
   */
  concurrency?: string;
}

/**
 * How to change the volume of a sound or a bus.
 * @public
 */
export interface FadeOptions {
  /** Seconds to get there in. Default 0, at once. */
  duration?: number;
  /** Shape of the fade. Default `linear`. */
  curve?: FadeCurve;
}

/**
 * How to stop a sound.
 * @public
 */
export interface StopOptions {
  /** Seconds to fade out over before it ends. Default 0. */
  fadeOut?: number;
  /** Shape of the fade out. Default `linear`. */
  curve?: FadeCurve;
}

/**
 * Events of a {@link SoundHandle}. They are reported once a frame, after the frame has rendered,
 * in the order they happened.
 * @public
 */
export type SoundEventMap = {
  /**
   * The sound can be heard as soon as the output runs: its clip is loaded, or enough of its
   * stream arrived. A streamed sound reports it again when it plays on after
   * {@link SoundEventMap.buffering}.
   */
  ready: [];
  /** A streamed sound stopped to wait for more of its file to arrive. */
  buffering: [];
  /** The sound started to play: once loaded, once the output runs, or when resumed. */
  play: [];
  /** The sound was paused. */
  pause: [];
  /** The sound resumed after a pause. */
  resume: [];
  /** A repeating sound went back to the start of its repeated section, `count` times so far. */
  loop: [count: number];
  /** Playback passed a marker given with {@link PlayOptions.markers}. */
  marker: [name: string, time: number];
  /** The sound is over. */
  ended: [reason: SoundEndReason];
};

/**
 * Events of the {@link AudioSystem}.
 * @public
 */
export type AudioSystemEventMap = {
  /** The state of the output changed. */
  statechange: [state: AudioState];
  /** The output ran for the first time, after the user first interacted with the page. */
  unlocked: [];
  /**
   * A sound was asked to play while the browser waits for the user to interact with the page;
   * reported once each time the output is locked. A game can show a hint to click.
   */
  blocked: [];
};
