import { Matrix4x4, Quaternion, Vector3 } from '@zephyr3d/base';
import type { AnimationRootMotionMode, AnimationSet, SceneNode } from '@zephyr3d/scene';
import { HumanoidBodyRig, NodeRotationTrack, NodeTranslationTrack } from '@zephyr3d/scene';

/** The joints of a humanoid model */
export type HumanoidBody = Record<HumanoidBodyRig, SceneNode>;

/** The joints of the humanoid model's first skeleton; throws when it has none */
export function humanoidBody(model: SceneNode): HumanoidBody {
  const body = model.animationSet.rigs[0]?.get()?.humanoidJointMapping?.body;
  if (!body) {
    throw new Error('The character has no humanoid joints');
  }
  return body;
}

export interface Arm {
  upper: SceneNode;
  lower: SceneNode;
  hand: SceneNode;
}

export function arms(body: HumanoidBody): { left: Arm; right: Arm } {
  return {
    left: {
      upper: body[HumanoidBodyRig.LeftUpperArm],
      lower: body[HumanoidBodyRig.LeftLowerArm],
      hand: body[HumanoidBodyRig.LeftHand]
    },
    right: {
      upper: body[HumanoidBodyRig.RightUpperArm],
      lower: body[HumanoidBodyRig.RightLowerArm],
      hand: body[HumanoidBodyRig.RightHand]
    }
  };
}

/** Lengths of a humanoid's leg, back from hips to shoulders, upper arm and forearm */
export interface LimbLengths {
  leg: number;
  back: number;
  upperArm: number;
  forearm: number;
}

export function limbLengths(body: HumanoidBody): LimbLengths {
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

/** Joint positions in the space of `frame`, at `time` of a clip played with the root motion given */
export function sampleJoints(
  animations: AnimationSet,
  frame: SceneNode,
  name: string,
  time: number,
  mode: AnimationRootMotionMode,
  joints: SceneNode[]
) {
  const playback = animations.play(name, { repeat: 1, rootMotion: mode });
  playback.seek(time, { apply: true });
  const result = joints.map((joint) =>
    frame.invWorldMatrix.transformPointAffine(joint.getWorldPosition(), new Vector3())
  );
  playback.stop();
  return result;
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

/**
 * Turns a clip a whole number of quarter turns about the vertical, so the character faces -z in it
 * as the character node `frame` does, and moves it across the ground, so the hips start above the
 * node's origin.
 *
 * @remarks
 * Clips are made facing different ways and starting off to a side; with root motion holding the
 * hips where a clip starts them, either shows as the model turned or out of place. The change goes
 * into the keys of the hips, in the space of their parent.
 */
export function squareClip(
  animations: AnimationSet,
  frame: SceneNode,
  body: HumanoidBody,
  name: string
): ClipSquaring {
  const clip = animations.getAnimationClip(name)!;
  const duration = clip.timeDuration;
  const hips = body[HumanoidBodyRig.Hips];
  const legs = [body[HumanoidBodyRig.LeftUpperLeg], body[HumanoidBodyRig.RightUpperLeg]];
  // Facing across the whole clip: on one frame the pelvis may be turned with a stride
  const right = new Vector3(0, 0, 0);
  const steps = 16;
  for (let i = 0; i < steps; i++) {
    const [l, r] = sampleJoints(animations, frame, name, (duration * i) / steps, 'none', legs);
    right.addBy(Vector3.sub(r, l, new Vector3()));
  }
  // Facing -z, the right of the character is +x; a turn by yaw takes +x to (cos, 0, -sin)
  const yaw = Math.atan2(-right.z, right.x);
  const turn = -Math.round(yaw / (Math.PI / 2)) * (Math.PI / 2);
  const [start] = sampleJoints(animations, frame, name, 0, 'none', [hips]);
  const parentToNode = Matrix4x4.multiplyAffine(
    frame.invWorldMatrix,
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
}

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
  /** How the clip came, before it was squared to the character */
  squared: ClipSquaring;
}

/** Measures a clip on the character whose node is `frame`; `squared` is how it was squared. */
export function measureClip(
  animations: AnimationSet,
  frame: SceneNode,
  body: HumanoidBody,
  name: string,
  squared: ClipSquaring
): ClipFacts {
  const { left, right } = arms(body);
  const feet = [body[HumanoidBodyRig.LeftFoot], body[HumanoidBodyRig.RightFoot]];
  const duration = animations.getAnimationClip(name)!.timeDuration;
  const total = frame.invWorldMatrix.transformVectorAffine(
    animations.extractRootMotion(name, 0, duration),
    new Vector3()
  );
  const [l, r, ls, rs] = sampleJoints(animations, frame, name, 0, 'none', [left.hand, right.hand, ...feet]);
  const [lf, rf] = sampleJoints(animations, frame, name, duration, 'none', feet);
  return {
    duration,
    total,
    hands: [l, r],
    feetStart: middle(ls, rs),
    feetEnd: middle(lf, rf),
    squared
  };
}

export function middle(a: Vector3, b: Vector3) {
  return Vector3.add(a, b, new Vector3()).scaleBy(0.5);
}

/** The ankles of the character playing a clip, their middle's height, in the space of `frame` */
export function ankleHeight(
  animations: AnimationSet,
  frame: SceneNode,
  body: HumanoidBody,
  name: string,
  time: number,
  mode: AnimationRootMotionMode
) {
  const [l, r] = sampleJoints(animations, frame, name, time, mode, [
    body[HumanoidBodyRig.LeftFoot],
    body[HumanoidBodyRig.RightFoot]
  ]);
  return (l.y + r.y) / 2;
}
