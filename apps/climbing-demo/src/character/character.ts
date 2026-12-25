import { Matrix4x4, Quaternion, Vector3 } from '@zephyr3d/base';
import type { AnimationRootMotionMode, DirectionalLight, Scene, SceneNode } from '@zephyr3d/scene';
import { getEngine, HumanoidBodyRig, NodeRotationTrack, NodeTranslationTrack } from '@zephyr3d/scene';
import { FBXImporter, GLTFImporter } from '@zephyr3d/loaders';

/** The character model, a Mixamo X Bot */
const MODEL_URL = 'https://cdn.zephyr3d.org/misc/xbot.glb';
/** An idle that stays in place */
const IDLE_URL = 'https://cdn.zephyr3d.org/misc/idle.glb';

/**
 * Clips by the name the demo plays them by: climbing from Mixamo, jumping from Kevin Iglesias'
 * Human Basic Motions FREE (in place, masculine)
 */
export const CLIP_FILES = {
  walk: 'walking.fbx',
  hang: 'hanging_idle.fbx',
  shimmy: 'braced_hang_shimmy.fbx',
  ladder: 'climbing_ladder.fbx',
  climb: 'braced_hang_to_crouch.fbx',
  jump: 'jump_begin.fbx',
  fall: 'fall.fbx',
  land: 'jump_land.fbx'
} as const;

export type ClipName = keyof typeof CLIP_FILES | 'idle';

/** Times a clip is looked at for where its feet leave or reach the ground */
const SOLE_STEPS = 30;
/** Feet this far above where they stand have left the ground */
const LIFT = 0.04;
/** Times the climb clip is looked at for where it can start */
const CLIMB_START_STEPS = 40;
/** The hands are taken as still on the ledge while they keep this near where they start, back to front */
const HOLD_TOLERANCE = 0.08;

/** What a clip does, measured on the character, in the character's space: x right, y up, -z forward. */
export interface ClipFacts {
  duration: number;
  /** Root motion over the whole clip */
  total: Vector3;
  /** The wrists at the start, left and right */
  hands: [Vector3, Vector3];
  /** Middle of the ankles at the start */
  feetStart: Vector3;
  /** Middle of the ankles at the end, playing the clip without root motion */
  feetEnd: Vector3;
  /** How the clip came, before {@link loadCharacter} squared it to the character */
  squared: ClipSquaring;
}

/** A clip as made, and the turn that set it facing as the character node does */
export interface ClipSquaring {
  /** Its facing about the vertical, radians from -z, counterclockwise seen from above */
  yaw: number;
  /** The turn given to it, a whole number of quarter turns */
  turn: number;
  /** The hips at the start, which it was moved to put above the node's origin */
  hips: Vector3;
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

/** Lengths of a humanoid's leg, back from hips to shoulders, upper arm and forearm */
export interface LimbLengths {
  leg: number;
  back: number;
  upperArm: number;
  forearm: number;
}

function limbLengths(body: Record<HumanoidBodyRig, SceneNode>): LimbLengths {
  const at = (joint: HumanoidBodyRig) => body[joint].getWorldPosition();
  const between = (a: HumanoidBodyRig, b: HumanoidBodyRig) => Vector3.distance(at(a), at(b));
  const shoulders = Vector3.add(
    at(HumanoidBodyRig.LeftUpperArm),
    at(HumanoidBodyRig.RightUpperArm),
    new Vector3()
  ).scaleBy(0.5);
  return {
    leg:
      between(HumanoidBodyRig.LeftUpperLeg, HumanoidBodyRig.LeftLowerLeg) +
      between(HumanoidBodyRig.LeftLowerLeg, HumanoidBodyRig.LeftFoot),
    back: Vector3.distance(at(HumanoidBodyRig.Hips), shoulders),
    upperArm: between(HumanoidBodyRig.LeftUpperArm, HumanoidBodyRig.LeftLowerArm),
    forearm: between(HumanoidBodyRig.LeftLowerArm, HumanoidBodyRig.LeftHand)
  };
}

/** A time the climb clip can start at, its hands still on the ledge */
export interface ClimbStart {
  time: number;
  /** Height of the wrists above the lowest the soles go from that time on */
  reach: number;
  /** The wrists, with the hips held where the clip starts them, as it plays with root motion */
  hands: [Vector3, Vector3];
}

export interface Arm {
  upper: SceneNode;
  lower: SceneNode;
  hand: SceneNode;
}

export interface LoadedCharacter {
  /** The model, a child of the character node */
  model: SceneNode;
  /** Its turn about the vertical, from facing +z to facing -z as the character node does */
  baseRotation: Quaternion;
  clips: Record<ClipName, ClipFacts>;
  /** Height of the ankles above the soles, standing */
  ankleHeight: number;
  /** Time in the jump clip the feet leave the ground at */
  takeoff: number;
  /** Time in the landing clip the feet reach the ground at */
  touchdown: number;
  /**
   * Height of the middle of the ankles where the jump and the fall start, the hips held where each
   * clip starts them, as they play in the air
   */
  airFeet: { jump: number; fall: number };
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
 * Loads the character model and its clips, puts the model under `node`, and measures the clips.
 *
 * @param baseUrl - Where the Mixamo clips are, ending with a slash.
 */
export async function loadCharacter(
  scene: Scene,
  node: SceneNode,
  sun: DirectionalLight,
  baseUrl: string,
  progress: (text: string) => void
): Promise<LoadedCharacter> {
  const resources = getEngine().resourceManager;
  resources.setModelLoader('model/gltf-binary', new GLTFImporter());
  resources.setModelLoader('model/fbx', new FBXImporter());

  progress('loading the character…');
  const model = await resources.fetchModel(MODEL_URL, scene);
  model.parent = node;
  // Mixamo characters face +z; the character node faces -z
  const baseRotation = Quaternion.fromAxisAngle(Vector3.axisPY(), Math.PI);
  model.rotation = baseRotation;
  model.iterate((child) => {
    if (child.isMesh()) {
      child.castShadow = true;
      sun.shadow.shadowRegion.addDynamicCaster(child);
    }
  });
  const animationSet = model.animationSet;
  const sources: [ClipName, string][] = [
    ['idle', IDLE_URL],
    ...Object.entries(CLIP_FILES).map(
      ([name, file]) =>
        [name as ClipName, new URL(file, new URL(baseUrl, location.href)).href] as [ClipName, string]
    )
  ];
  let climbSource: { model: SceneNode; clip: string } | null = null;
  for (const [name, url] of sources) {
    progress(`loading ${name}…`);
    const source = await resources.fetchModel(url, scene);
    source.showState = 'hidden';
    const sourceName = source.animationSet.getAnimationNames()[0];
    if (!sourceName) {
      throw new Error(`${url} has no animation`);
    }
    if (name === 'climb') {
      climbSource = { model: source, clip: sourceName };
    }
    if (
      !animationSet.copyHumanoidAnimationFrom(source.animationSet, sourceName, name, { rootMotion: 'scaled' })
    ) {
      throw new Error(`${url} could not be retargeted to the character`);
    }
  }

  const rig = animationSet.rigs[0]?.get();
  const body = rig?.humanoidJointMapping?.body;
  if (!body) {
    throw new Error('The character has no humanoid joints');
  }
  const left: Arm = {
    upper: body[HumanoidBodyRig.LeftUpperArm],
    lower: body[HumanoidBodyRig.LeftLowerArm],
    hand: body[HumanoidBodyRig.LeftHand]
  };
  const right: Arm = {
    upper: body[HumanoidBodyRig.RightUpperArm],
    lower: body[HumanoidBodyRig.RightLowerArm],
    hand: body[HumanoidBodyRig.RightHand]
  };
  const feet = [body[HumanoidBodyRig.LeftFoot], body[HumanoidBodyRig.RightFoot]];

  /** Joint positions in the character's space at a time of a clip */
  const sample = (name: ClipName, time: number, mode: AnimationRootMotionMode, joints: SceneNode[]) => {
    const playback = animationSet.play(name, { repeat: 1, rootMotion: mode });
    playback.seek(time, { apply: true });
    const result = joints.map((joint) =>
      node.invWorldMatrix.transformPointAffine(joint.getWorldPosition(), new Vector3())
    );
    playback.stop();
    return result;
  };
  const hips = body[HumanoidBodyRig.Hips];
  const legs = [body[HumanoidBodyRig.LeftUpperLeg], body[HumanoidBodyRig.RightUpperLeg]];
  /**
   * Turns a clip a whole number of quarter turns about the vertical, so the character faces -z in
   * it as the node does, and moves it across the ground, so the hips start above the node's
   * origin. Clips are made facing different ways and starting off to a side; with root motion
   * holding the hips where a clip starts them, either shows as the model turned or out of place.
   * The change goes into the keys of the hips, in the space of their parent.
   */
  const square = (name: ClipName): ClipSquaring => {
    const clip = animationSet.getAnimationClip(name)!;
    const duration = clip.timeDuration;
    // Facing across the whole clip: on one frame the pelvis may be turned with a stride
    const right = new Vector3(0, 0, 0);
    const steps = 16;
    for (let i = 0; i < steps; i++) {
      const [l, r] = sample(name, (duration * i) / steps, 'none', legs);
      right.addBy(Vector3.sub(r, l, new Vector3()));
    }
    // Facing -z, the right of the character is +x; a turn by yaw takes +x to (cos, 0, -sin)
    const yaw = Math.atan2(-right.z, right.x);
    const turn = -Math.round(yaw / (Math.PI / 2)) * (Math.PI / 2);
    const [start] = sample(name, 0, 'none', [hips]);
    const parentToNode = Matrix4x4.multiplyAffine(
      node.invWorldMatrix,
      hips.parent!.worldMatrix,
      new Matrix4x4()
    );
    const change = Matrix4x4.invertAffine(parentToNode)
      .multiplyRightAffine(Matrix4x4.rotationY(turn))
      .multiplyRightAffine(Matrix4x4.translationXYZ(-start.x, 0, -start.z))
      .multiplyRightAffine(parentToNode);
    const spin = new Quaternion();
    change.decompose(null, spin, null);
    const v = new Vector3();
    const q = new Quaternion();
    for (const track of clip.tracks.get(hips) ?? []) {
      if (track instanceof NodeTranslationTrack) {
        const interpolator = track.interpolator;
        const values = new Float32Array(interpolator.outputs);
        // Cubic spline keys hold an in tangent, the value and an out tangent; tangents only turn
        const cubic = values.length === interpolator.inputs.length * 9;
        for (let i = 0; i < values.length; i += 3) {
          v.setXYZ(values[i], values[i + 1], values[i + 2]);
          if (!cubic || (i / 3) % 3 === 1) {
            change.transformPointAffine(v, v);
          } else {
            change.transformVectorAffine(v, v);
          }
          values.set(v, i);
        }
        interpolator.outputs = values;
      } else if (track instanceof NodeRotationTrack) {
        const interpolator = track.interpolator;
        const values = new Float32Array(interpolator.outputs);
        for (let i = 0; i < values.length; i += 4) {
          q.setXYZW(values[i], values[i + 1], values[i + 2], values[i + 3]);
          values.set(Quaternion.multiply(spin, q, q), i);
        }
        interpolator.outputs = values;
      }
    }
    return { yaw, turn, hips: start };
  };
  const middle = (a: Vector3, b: Vector3) => Vector3.add(a, b, new Vector3()).scaleBy(0.5);
  const clips = {} as Record<ClipName, ClipFacts>;
  for (const [name] of sources) {
    const squared = square(name);
    const duration = animationSet.getAnimationClip(name)!.timeDuration;
    const total = node.invWorldMatrix.transformVectorAffine(
      animationSet.extractRootMotion(name, 0, duration),
      new Vector3()
    );
    const [l, r, ls, rs] = sample(name, 0, 'none', [left.hand, right.hand, ...feet]);
    const [lf, rf] = sample(name, duration, 'none', feet);
    clips[name] = {
      duration,
      total,
      hands: [l, r],
      feetStart: middle(ls, rs),
      feetEnd: middle(lf, rf),
      squared
    };
  }
  const [leftAnkle, rightAnkle] = sample('idle', 0, 'none', feet);
  const ankleHeight = (leftAnkle.y + rightAnkle.y) / 2;
  // Climbing onto a lower ledge starts the clip later, where the feet are nearer the hands, as
  // ALS-Community's mantle maps the height of the ledge to a start position in its montage
  // The climb clip as downloaded, on its own skeleton, to set beside it as retargeted
  const sourceBody = climbSource?.model.animationSet.rigs[0]?.get()?.humanoidJointMapping?.body ?? null;
  const sampleSource = (time: number) => {
    if (!climbSource || !sourceBody) {
      return null;
    }
    const playback = climbSource.model.animationSet.play(climbSource.clip, { repeat: 1 });
    playback.seek(time, { apply: true });
    const [l, r, lf, rf] = [
      HumanoidBodyRig.LeftHand,
      HumanoidBodyRig.RightHand,
      HumanoidBodyRig.LeftFoot,
      HumanoidBodyRig.RightFoot
    ].map((joint) =>
      climbSource!.model.invWorldMatrix.transformPointAffine(
        sourceBody[joint].getWorldPosition(),
        new Vector3()
      )
    );
    playback.stop();
    return { hands: (l.y + r.y) / 2, ankle: Math.min(lf.y, rf.y) };
  };
  const climbSamples: ClimbSample[] = [];
  for (let i = 0; i <= CLIMB_START_STEPS; i++) {
    const time = (clips.climb.duration * i) / CLIMB_START_STEPS;
    const [l, r, lf, rf] = sample('climb', time, 'none', [left.hand, right.hand, ...feet]);
    climbSamples.push({
      time,
      hands: [l, r],
      sole: Math.min(lf.y, rf.y) - ankleHeight,
      source: sampleSource(time)
    });
  }
  const limbs = { target: limbLengths(body), source: sourceBody ? limbLengths(sourceBody) : null };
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
    const [lx, rx] = sample('climb', time, 'xyz', [left.hand, right.hand]);
    climbStarts.push({ time, reach: (hands[0].y + hands[1].y) / 2 - lowestSole[index], hands: [lx, rx] });
  }
  // The jump plays from where the feet leave the ground, as the capsule leaves it when the jump
  // is taken; the landing from where the feet reach it
  const soles = (name: ClipName) =>
    Array.from({ length: SOLE_STEPS + 1 }, (_, i) => {
      const time = (clips[name].duration * i) / SOLE_STEPS;
      const [lf, rf] = sample(name, time, 'none', feet);
      return { time, sole: Math.min(lf.y, rf.y) };
    });
  const jumpSoles = soles('jump');
  const takeoff = jumpSoles.find((s) => s.sole > jumpSoles[0].sole + LIFT)?.time ?? 0;
  const landSoles = soles('land');
  const ground = Math.min(...landSoles.map((s) => s.sole));
  const touchdown = landSoles.find((s) => s.sole <= ground + LIFT)?.time ?? 0;
  const ankles = (name: ClipName, time: number) => {
    const [lf, rf] = sample(name, time, 'xyz', feet);
    return (lf.y + rf.y) / 2;
  };
  const airFeet = { jump: ankles('jump', takeoff), fall: ankles('fall', 0) };
  animationSet.consumeRootMotion();
  return {
    model,
    baseRotation,
    clips,
    ankleHeight,
    takeoff,
    touchdown,
    airFeet,
    climbSamples,
    climbStarts,
    limbs,
    left,
    right
  };
}
