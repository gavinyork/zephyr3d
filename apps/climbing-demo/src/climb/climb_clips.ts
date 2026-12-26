import type { Vector3 } from '@zephyr3d/base';
import type { CopyHumanoidAnimationOptions, SceneNode } from '@zephyr3d/scene';
import { HumanoidBodyRig, NodeTranslationTrack } from '@zephyr3d/scene';
import type { Arm, ClipFacts, LimbLengths } from './clip_tools';
import {
  ankleHeight,
  arms,
  humanoidBody,
  keys,
  limbLengths,
  measureClip,
  sampleJoints,
  separateRoot,
  squareClip
} from './clip_tools';

/** The clips climbing plays: hanging, shimmying, a ladder, and climbing up from a hang */
export type ClimbClipSlot = 'hang' | 'shimmy' | 'ladder' | 'climb';

export const CLIMB_CLIP_SLOTS: readonly ClimbClipSlot[] = ['hang', 'shimmy', 'ladder', 'climb'];

/** Times the climb clip is looked at for where it can start */
const CLIMB_START_STEPS = 40;
/** The hands are taken as still on the ledge while they keep this near where they start, back to front */
const HOLD_TOLERANCE = 0.08;

/** A model holding a clip, with a humanoid skeleton */
export interface ClipSource {
  model: SceneNode;
  /** The clip's name in the model's animations; the first when omitted */
  clip?: string;
}

export interface ClimbClipOptions {
  /** The character node: stands on its origin and faces -z */
  node: SceneNode;
  /** The humanoid model the clips are copied onto: a child of the node, turned to face -z */
  model: SceneNode;
  /**
   * A clip already on the model that stands still, which the height of the ankles standing is taken
   * from. When the skeleton has a root joint above the hips, it and the other clips on foot have to
   * key that joint, which the climbing clips move.
   */
  standClip: string;
  /** Loads the model holding the clip for a slot, into the scene and hidden */
  load(slot: ClimbClipSlot): Promise<ClipSource>;
  /** Called with each model `load` gave, once its clip is copied and measured */
  release?(source: ClipSource): void;
  /** How the clips are copied onto the model; root motion scaled to it by default */
  copyOptions?: CopyHumanoidAnimationOptions;
  /** Put before the name of each slot for the name of its clip on the model; nothing by default */
  prefix?: string;
  progress?(text: string): void;
}

/** The climb clip at a time, playing as made: no root motion */
export interface ClimbSample {
  time: number;
  /** The wrists, left and right */
  hands: [Vector3, Vector3];
  /** Height of the sole of the lower foot */
  sole: number;
  /** The clip on the skeleton it came with: height of the middle of the wrists, and of the lower ankle */
  source: { hands: number; ankle: number } | null;
}

/** A time the climb clip can start at, its hands still on the ledge */
export interface ClimbStart {
  time: number;
  /** Height of the wrists above the lowest the soles go from that time on */
  reach: number;
  /** The wrists, with the hips held where the clip starts them, as it plays with root motion */
  hands: [Vector3, Vector3];
}

/** The climbing clips on a character, and what was measured of them */
export interface ClimbClips {
  model: SceneNode;
  /** Names of the clips on the model */
  names: Record<ClimbClipSlot, string>;
  clips: Record<ClimbClipSlot, ClipFacts>;
  /** Height of the ankles above the soles, standing */
  ankleHeight: number;
  /** The climb clip over its length, for the screen */
  climbSamples: ClimbSample[];
  /** Limbs of the character, and of the skeleton the climb clip came with */
  limbs: { target: LimbLengths; source: LimbLengths | null };
  /**
   * Times the climb clip can start at, from its start, while its hands are on the ledge; later
   * ones have the feet nearer the hands, for lower ledges
   */
  climbStarts: ClimbStart[];
  left: Arm;
  right: Arm;
}

/**
 * Copies the climbing clips onto the character's model, squares them to the character node, and
 * measures them.
 */
export async function loadClimbClips(options: ClimbClipOptions): Promise<ClimbClips> {
  const { node, model } = options;
  const animations = model.animationSet;
  const body = humanoidBody(model);
  const { left, right } = arms(body);
  const feet = [body[HumanoidBodyRig.LeftFoot], body[HumanoidBodyRig.RightFoot]];
  const prefix = options.prefix ?? '';
  const copyOptions = options.copyOptions ?? { rootMotion: 'scaled' };
  const names = {} as Record<ClimbClipSlot, string>;
  // The climb clip as it came, on its own skeleton, to set beside it as copied
  let sourceLimbs: LimbLengths | null = null;
  let sourceSamples: ClimbSample['source'][] = [];
  for (const slot of CLIMB_CLIP_SLOTS) {
    const name = `${prefix}${slot}`;
    names[slot] = name;
    if (animations.getAnimationClip(name)) {
      continue;
    }
    options.progress?.(`loading ${slot}…`);
    const source = await options.load(slot);
    try {
      const sourceName = source.clip ?? source.model.animationSet.getAnimationNames()[0];
      if (!sourceName) {
        throw new Error(`The ${slot} clip has no animation`);
      }
      if (!animations.copyHumanoidAnimationFrom(source.model.animationSet, sourceName, name, copyOptions)) {
        throw new Error(`The ${slot} clip could not be retargeted to the character`);
      }
      if (slot === 'climb') {
        const duration = animations.getAnimationClip(name)!.timeDuration;
        const sourceBody = source.model.animationSet.rigs[0]?.get()?.humanoidJointMapping?.body ?? null;
        if (sourceBody) {
          const joints = [
            HumanoidBodyRig.LeftHand,
            HumanoidBodyRig.RightHand,
            HumanoidBodyRig.LeftFoot,
            HumanoidBodyRig.RightFoot
          ].map((joint) => sourceBody[joint]);
          sourceSamples = Array.from({ length: CLIMB_START_STEPS + 1 }, (_, i) => {
            const [l, r, lf, rf] = sampleJoints(
              source.model.animationSet,
              source.model,
              sourceName,
              (duration * i) / CLIMB_START_STEPS,
              'none',
              joints
            );
            return { hands: (l.y + r.y) / 2, ankle: Math.min(lf.y, rf.y) };
          });
          sourceLimbs = limbLengths(sourceBody);
        }
      }
    } finally {
      options.release?.(source);
    }
  }

  const root = separateRoot(animations, body);
  if (
    root &&
    CLIMB_CLIP_SLOTS.some((slot) => keys(animations, names[slot], root, NodeTranslationTrack)) &&
    !keys(animations, options.standClip, root, NodeTranslationTrack)
  ) {
    console.warn(
      `loadClimbClips: ${options.standClip} leaves the root joint ${root.name} where it is, and the climbing clips move it: the clips on foot have to key it, such as copied with rootMotion 'locked', or the character stands where climbing left it`
    );
  }
  const clips = {} as Record<ClimbClipSlot, ClipFacts>;
  for (const slot of CLIMB_CLIP_SLOTS) {
    const squared = squareClip(animations, node, body, names[slot]);
    clips[slot] = measureClip(animations, node, body, names[slot], squared);
  }
  const standing = ankleHeight(animations, node, body, options.standClip, 0, 'none');
  const climb = names.climb;
  const climbSamples: ClimbSample[] = [];
  for (let i = 0; i <= CLIMB_START_STEPS; i++) {
    const time = (clips.climb.duration * i) / CLIMB_START_STEPS;
    const [l, r, lf, rf] = sampleJoints(animations, node, climb, time, 'none', [
      left.hand,
      right.hand,
      ...feet
    ]);
    climbSamples.push({
      time,
      hands: [l, r],
      sole: Math.min(lf.y, rf.y) - standing,
      source: sourceSamples[i] ?? null
    });
  }
  // Climbing onto a lower ledge starts the clip later, where the feet are nearer the hands, as
  // ALS-Community's mantle maps the height of the ledge to a start position in its montage.
  // The lowest the soles go from each time on: started there, the clip must not take the feet
  // below the ground, as its feet first drop before they climb
  const lowestSole = climbSamples.map((sample) => sample.sole);
  for (let i = lowestSole.length - 2; i >= 0; i--) {
    lowestSole[i] = Math.min(lowestSole[i], lowestSole[i + 1]);
  }
  // From the start, while the hands keep at the face of the wall, holding the ledge. Not by their
  // height: retargeted to the character, the hands of a clip made on another figure rise and
  // fall against the ledge as the arms bend
  const [first] = climbSamples;
  const climbStarts: ClimbStart[] = [];
  for (const [index, { time, hands }] of climbSamples.entries()) {
    if (hands.some((hand, i) => Math.abs(hand.z - first.hands[i].z) > HOLD_TOLERANCE)) {
      break;
    }
    const [lx, rx] = sampleJoints(animations, node, climb, time, 'xyz', [left.hand, right.hand]);
    climbStarts.push({ time, reach: (hands[0].y + hands[1].y) / 2 - lowestSole[index], hands: [lx, rx] });
  }
  animations.consumeRootMotion();
  return {
    model,
    names,
    clips,
    ankleHeight: standing,
    climbSamples,
    limbs: { target: limbLengths(body), source: sourceLimbs },
    climbStarts,
    left,
    right
  };
}
