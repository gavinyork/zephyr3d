import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { AnimationPlayback, AnimationRootMotionMode, SceneNode } from '@zephyr3d/scene';
import { RootMotionWarp } from '@zephyr3d/scene';
import type { ClimbAnimator, ClimbFrom, Climber } from './climber';
import type { Ledge } from './probe';
import { ladderFrame } from './ladder';
import type { ClimbClipSlot, ClimbClips } from './climb_clips';
import type { ClipChannel } from './clip_channel';
import type { ClipFacts, LimbLengths } from './clip_tools';
import type { GripGoal } from './grip_ik';
import { GripIK } from './grip_ik';

/** How the character is fitted to what it holds */
export interface ClimbFit {
  /** Wrists above the top of a ledge they grip */
  wristAbove: number;
  /** Wrists out from the face of the wall */
  wristOut: number;
  /** Least distance from the model's origin, the middle of its hips, to a wall or ladder in front */
  bodyClear: number;
  /** Cross fade between looping clips, seconds */
  fade: number;
  /** Cross fade into and out of climbing up, seconds */
  climbFade: number;
}

export function createClimbFit(overrides: Partial<ClimbFit> = {}): ClimbFit {
  return { wristAbove: 0.04, wristOut: 0.04, bodyClear: 0.18, fade: 0.2, climbFade: 0.15, ...overrides };
}

/** Picks the clips while the character is not climbing, and where its model sits then. */
export interface FootAnimator {
  /**
   * Called each frame the climbing clips leave the model to it: `onFoot` when the character moves
   * on its own, otherwise it hangs or is on a ladder and nothing is to be played.
   */
  update(dt: number, onFoot: boolean): void;
  /** Offset of the model from the character node, in the node's space, wanted on foot */
  readonly offset: Vector3;
}

/** Where a climb up starts in the climb clip */
interface ClimbStartAt {
  time: number;
  /** The wrists then, with the hips held where the clip starts them */
  hands: [Vector3, Vector3];
}

/** Time constant the model's offset and lean follow their goals with, seconds */
const FOLLOW_TIME = 0.1;
/** Time constant the model's offset moves to where a climb up starts with, seconds */
const CLIMB_FIT_TIME = 0.05;
/** Time constant the grips fade in and out with, seconds */
const GRIP_TIME = 0.08;
/** Keeps the shimmy clip on this long after the last step along the ledge, seconds */
const SHIMMY_HOLD = 0.25;
const DOWN = new Vector3(0, -1, 0);

interface Climb {
  from: ClimbFrom;
  start: ClimbStartAt;
  playback: AnimationPlayback;
  warp: RootMotionWarp;
  /** Where the capsule stands at the end */
  stand: Vector3;
  /** The clip played to its end */
  done: boolean;
}

function forwardOf(hands: [Vector3, Vector3]) {
  return -(hands[0].z + hands[1].z) / 2;
}
function heightOf(hands: [Vector3, Vector3]) {
  return (hands[0].y + hands[1].y) / 2;
}
function vec(v: Vector3) {
  return `(${v.x.toFixed(2)}, ${v.y.toFixed(2)}, ${v.z.toFixed(2)})`;
}

/** A line of what was measured of a clip, for the screen */
export function clipFactsText(name: string, f: ClipFacts) {
  const deg = (radians: number) => `${Math.round((radians * 180) / Math.PI)}°`;
  return `${name.padEnd(12)}${f.duration.toFixed(2)}s  moves ${vec(f.total)}  hands up ${heightOf(f.hands).toFixed(2)} fwd ${forwardOf(f.hands).toFixed(2)}  ankles ${vec(f.feetStart)} → ${vec(f.feetEnd)}  made facing ${deg(f.squared.yaw)} hips at ${vec(f.squared.hips)}, turned ${deg(f.squared.turn)}`;
}

/**
 * Plays the climbing clips for what the climber does: loops for hanging, shimmying and ladders,
 * sped to the climber's speed, and the clip for climbing up, whose root motion, warped to where the
 * capsule stands at the end, moves the character. Fits the hands to what they hold with IK, and
 * the model to the ledge or ladder.
 *
 * @remarks
 * The model is turned by `baseRotation` to face -z as the character node does, and moved and
 * leaned by this; the node is turned by its owner to face where the climber faces. Clips on foot
 * are left to {@link ClimbAnimation.foot}, sharing the channel so that either fades from the other.
 * {@link ClimbAnimation.update} is to be called once a frame after physics has stepped.
 */
export class ClimbAnimation implements ClimbAnimator {
  readonly clips: ClimbClips;
  readonly channel: ClipChannel;
  readonly fit: ClimbFit;
  /** The model's turn about the vertical, from how it was made to facing -z as the node does */
  readonly baseRotation: Quaternion;
  /** Picks the clips on foot, and where the model sits then */
  foot: FootAnimator | null;
  /** Speeds of the clips' own movement: m/s right, and up */
  readonly shimmySpeed: number;
  readonly ladderSpeed: number;
  private readonly _climber: Climber;
  private readonly _node: SceneNode;
  private readonly _grips: [GripIK, GripIK];
  private readonly _motion: Vector3;
  /** Offset of the model from the character node, in the node's space */
  private readonly _offset: Vector3;
  /** The offset a climb up plays with: the clip's wrists on the ledge at its start */
  private readonly _climbOffset: Vector3;
  /** Lean of the model toward a ladder, radians */
  private _tilt: number;
  /** Height of the top of the ladder climbed last, which the hands go no higher than */
  private _ladderTop: number;
  private _enabled: boolean;
  private _pending: { from: ClimbFrom; start: ClimbStartAt; ledge: Ledge; stand: Vector3 } | null;
  private _climb: Climb | null;
  private _climbUpDone: boolean;
  private _shimmyHold: number;

  constructor(
    climber: Climber,
    clips: ClimbClips,
    channel: ClipChannel,
    baseRotation: Quaternion,
    fit: ClimbFit = createClimbFit()
  ) {
    this.clips = clips;
    this.channel = channel;
    this.fit = fit;
    this.baseRotation = baseRotation.clone();
    this.foot = null;
    this._climber = climber;
    this._node = climber.node;
    this._motion = new Vector3();
    this._offset = new Vector3();
    this._climbOffset = new Vector3();
    this._tilt = 0;
    this._ladderTop = 0;
    this._enabled = false;
    this._pending = null;
    this._climb = null;
    this._climbUpDone = true;
    this._shimmyHold = 0;
    const facts = clips.clips;
    const rate = (f: ClipFacts, distance: number, fallback: number) =>
      Math.abs(distance) > 1e-3 && f.duration > 0 ? distance / f.duration : fallback;
    this.shimmySpeed = rate(facts.shimmy, facts.shimmy.total.x, 0.3);
    this.ladderSpeed = rate(facts.ladder, facts.ladder.total.y, 0.5);
    this._grips = [
      new GripIK(clips.left.upper, clips.left.lower, clips.left.hand),
      new GripIK(clips.right.upper, clips.right.lower, clips.right.hand)
    ];
    this._grips[0].goal = (wrist, shoulder, elbow) => this.gripGoal(wrist, shoulder, elbow, -1);
    this._grips[1].goal = (wrist, shoulder, elbow) => this.gripGoal(wrist, shoulder, elbow, 1);
    clips.model.animationSet.rigs[0].get()!.modifiers.push(...this._grips);
  }
  /** Feet below the top of a ledge when hanging from it, for the wrists to be on it */
  get hangDrop() {
    return heightOf(this.clips.clips.hang.hands) - this.fit.wristAbove;
  }
  /**
   * Feet below the top of a ladder where they stop on it: the climb clip starts off its top with
   * the wrists on the top, this far above the feet.
   */
  get ladderTop() {
    return heightOf(this.clips.clips.climb.hands) - this.fit.wristAbove;
  }
  /**
   * The lowest ledge the climb clip climbs from the ground: the latest it can start at has the feet
   * this far below the hands on the ledge.
   */
  get lowestClimb() {
    return Math.min(...this.clips.climbStarts.map((start) => start.reach)) - this.fit.wristAbove;
  }
  /**
   * Where the climb clip starts climbing from the ground onto a ledge `height` above the feet: at
   * the start for a ledge as high as the clip's or higher, later for a lower one, when the feet in
   * the clip come as near the hands as the ground is to the ledge. Null for a ledge lower than the
   * clip climbs from.
   */
  climbStart(height: number): ClimbStartAt | null {
    const starts = this.clips.climbStarts;
    const ledgeOf = (i: number) => starts[i].reach - this.fit.wristAbove;
    if (starts.length === 0 || ledgeOf(0) <= height) {
      return starts.length > 0 ? starts[0] : null;
    }
    for (let i = 1; i < starts.length; i++) {
      const above = ledgeOf(i - 1);
      const below = ledgeOf(i);
      if (below <= height) {
        const t = (above - height) / (above - below);
        const lerp = (a: Vector3, b: Vector3) => Vector3.add(Vector3.scale(a, 1 - t), Vector3.scale(b, t));
        const [a, b] = [starts[i - 1], starts[i]];
        return {
          time: a.time + (b.time - a.time) * t,
          hands: [lerp(a.hands[0], b.hands[0]), lerp(a.hands[1], b.hands[1])]
        };
      }
    }
    return null;
  }
  /** Whether it animates the climber; while not, climbing up moves the capsule along fixed curves */
  get enabled() {
    return this._enabled;
  }
  set enabled(value: boolean) {
    if (this._enabled === value) {
      return;
    }
    this._enabled = value;
    this._climber.animator = value ? this : null;
    if (!value) {
      if (this._climb) {
        this._node.position.set(this._climb.stand);
        this._climb = null;
      }
      this._pending = null;
      this._climbUpDone = true;
      this.channel.stop();
      for (const grip of this._grips) {
        grip.weight = 0;
      }
    }
  }
  get climbUpDone() {
    return this._climbUpDone;
  }
  startClimbUp(from: ClimbFrom, ledge: Ledge, stand: Vector3) {
    if (!this._enabled) {
      return false;
    }
    const start =
      from === 'ground' || from === 'air' ? this.climbStart(ledge.height) : this.clips.climbStarts[0];
    // Lower ledges have no clip yet: the climber moves the capsule, the model riding along
    if (!start) {
      return false;
    }
    this._pending = { from, start, ledge, stand: stand.clone() };
    this._climbUpDone = false;
    return true;
  }
  /** Clip time the climb clip lets go of the ledge at */
  get holdEnd() {
    const starts = this.clips.climbStarts;
    return starts.length > 0 ? starts[starts.length - 1].time : 0;
  }
  /** Stops animating, and takes the grips off the skeleton. */
  dispose() {
    this.enabled = false;
    const rig = this.clips.model.animationSet.rigs[0]?.get();
    if (rig) {
      for (const grip of this._grips) {
        const index = rig.modifiers.indexOf(grip);
        if (index >= 0) {
          rig.modifiers.splice(index, 1);
        }
      }
    }
  }
  /** Lines for the screen */
  debugText() {
    const current = this.channel.current;
    const lines = [
      `clip         ${current ? `${current.name} ×${current.playback.speedRatio.toFixed(2)} ${current.playback.state}` : '-'}`,
      `playing      ${this.clips.model.animationSet
        .getPlaybacks()
        .map((p) => `${p.clip.name}:${p.state}`)
        .join(' ')}`,
      `model offset ${vec(this._offset)}  lean ${((this._tilt * 180) / Math.PI).toFixed(0)}°`,
      `grip         ${this._grips[0].weight.toFixed(2)}`
    ];
    if (this._climb) {
      lines.push(
        `warp         ${this._climb.warp.state} t=${this._climb.playback.time.toFixed(2)} from ${this._climb.start.time.toFixed(2)}`
      );
    }
    return lines.join('\n');
  }
  /**
   * The climb clip over its length: each wrist's height and forward, the lower sole, and while the
   * hands are on the ledge, the ledge the clip climbs from the ground started there
   */
  climbText() {
    const { climbSamples, climbStarts, limbs } = this.clips;
    const n = (v: number) => v.toFixed(2).padStart(5);
    const lengths = (l: LimbLengths | null) =>
      l ? `leg ${n(l.leg)} back ${n(l.back)} upper arm ${n(l.upperArm)} forearm ${n(l.forearm)}` : '-';
    const lines = [
      `character  ${lengths(limbs.target)}`,
      `clip came  ${lengths(limbs.source)}`,
      '   t   wrist L y/fwd   wrist R y/fwd   sole  start for ledge   as made: wrists  ankle'
    ];
    for (const [i, { time, hands, sole, source }] of climbSamples.entries()) {
      const [l, r] = hands;
      const start = climbStarts[i];
      lines.push(
        `${n(time)}  ${n(l.y)} ${n(-l.z)}    ${n(r.y)} ${n(-r.z)}   ${n(sole)}  ${start ? n(start.reach - this.fit.wristAbove) : '    -'}                ${source ? `${n(source.hands)}  ${n(source.ankle)}` : ''}`
      );
    }
    return lines.join('\n');
  }
  /** What was measured of the climbing clips */
  factsText() {
    const { clips, ankleHeight, climbStarts } = this.clips;
    const lines = (Object.keys(clips) as ClimbClipSlot[]).map((slot) => clipFactsText(slot, clips[slot]));
    lines.push(
      `ankles ${ankleHeight.toFixed(2)}  shimmy ${this.shimmySpeed.toFixed(2)} m/s  ladder ${this.ladderSpeed.toFixed(2)} m/s  climb clip from the ground ≥ ${this.lowestClimb.toFixed(2)} m`,
      `climb starts (time: ledge) ${climbStarts
        .filter((_, i) => i % 4 === 0 || i === climbStarts.length - 1)
        .map((start) => `${start.time.toFixed(2)}: ${(start.reach - this.fit.wristAbove).toFixed(2)}`)
        .join('  ')}`
    );
    return lines.join('\n');
  }

  /** Plays the clips for what the climber does, and fits the model; once a frame, after physics. */
  update(dt: number) {
    const motion = this.clips.model.animationSet.consumeRootMotion(this._motion);
    if (!this._enabled) {
      return;
    }
    const climber = this._climber;
    if (this._climb && climber.state !== 'climbup') {
      // Ended by something else, such as a respawn
      this._climb = null;
      this._climbUpDone = true;
    }
    if (this._pending) {
      this.beginClimb();
    } else if (this._climb) {
      this.stepClimb(motion);
    }
    if (!this._climb && climber.state !== 'climbup') {
      this.pickLoop(dt);
    }
    this.follow(dt);
  }

  private beginClimb() {
    const { from, start, ledge, stand } = this._pending!;
    this._pending = null;
    const facts = this.clips.clips.climb;
    const playback = this.channel.play(
      this.clips.names.climb,
      { repeat: 1, rootMotion: 'xyz', completionFadeOut: this.fit.climbFade, range: { start: start.time } },
      this.fit.climbFade
    );
    // The model moves to where the clip's wrists start on the ledge: as high as the top, as far
    // as the wall
    const feet = this._node.position;
    const wall = -Vector3.dot(Vector3.sub(ledge.wallPoint, feet, new Vector3()), ledge.wallNormal);
    this._climbOffset.setXYZ(
      0,
      ledge.top.y + this.fit.wristAbove - feet.y - heightOf(start.hands),
      -this.fitForward(wall, start.hands, this.fit.wristOut)
    );
    // The clip's root motion moves the hips, which stay put in the pose; at its end, where the
    // soles are against the node is the soles of the last pose against the hips' path. The node
    // has to end where that puts the soles on the top.
    const soles = Vector3.sub(facts.feetEnd, facts.total, new Vector3());
    soles.y -= this.clips.ankleHeight;
    soles.addBy(this._climbOffset);
    const solesWorld = this._node.worldMatrix.transformVectorAffine(soles, new Vector3());
    const target = Vector3.sub(stand, solesWorld, new Vector3());
    target.y -= 2 * this._climber.body.skinWidth;
    const warp = new RootMotionWarp(playback, start.time, facts.duration, target);
    warp.ignoreVertical = false;
    const climb: Climb = { from, start, playback, warp, stand, done: false };
    playback.on('complete', () => {
      climb.done = true;
    });
    this._climb = climb;
  }
  private stepClimb(motion: Vector3) {
    const climb = this._climb!;
    const position = this._node.position.clone();
    climb.warp.process(motion, position);
    this._node.position.set(position.addBy(motion));
    if (climb.done) {
      // The capsule goes where it stands; the model stays where it is, and settles onto it
      const delta = Vector3.sub(this._node.position, climb.stand, new Vector3());
      this._offset.addBy(this._node.invWorldMatrix.transformVectorAffine(delta, new Vector3()));
      this._node.position.set(climb.stand);
      this._climb = null;
      this._climbUpDone = true;
    }
  }

  private pickLoop(dt: number) {
    const climber = this._climber;
    this.foot?.update(dt, climber.state === 'none');
    switch (climber.state) {
      case 'hang':
        this._shimmyHold = climber.shimmyRate !== 0 ? SHIMMY_HOLD : this._shimmyHold - dt;
        if (this._shimmyHold > 0) {
          this.loop('shimmy', 'xyz', climber.shimmyRate / this.shimmySpeed);
        } else {
          this.loop('hang', 'none', 1);
        }
        break;
      case 'ladder':
        this.loop('ladder', 'xyz', climber.ladderRate / this.ladderSpeed);
        break;
    }
  }
  private loop(slot: ClimbClipSlot, rootMotion: AnimationRootMotionMode, speedRatio: number) {
    const name = this.clips.names[slot];
    if (this.channel.isPlaying(name)) {
      this.channel.current!.playback.speedRatio = speedRatio;
      return;
    }
    this.channel.play(name, { repeat: 0, rootMotion, speedRatio }, this.fit.fade);
  }
  /**
   * How far forward to move a model playing a clip, for its wrists `hands` to reach a wall `wall` in
   * front of the character node, without its body going nearer the wall than the clearance.
   */
  private fitForward(wall: number, hands: [Vector3, Vector3], wristOut: number) {
    return Math.min(wall - wristOut - forwardOf(hands), wall - this.fit.bodyClear);
  }

  /** Moves the model's offset, lean and grips toward what the climber's state asks for. */
  private follow(dt: number) {
    const climber = this._climber;
    const { clips } = this.clips;
    const { radius, skinWidth } = climber.body;
    let grip = 0;
    let tilt = 0;
    if (this._climb) {
      // The hands stay on the edge for as long as the clip holds it
      if (this._climb.playback.time <= this.holdEnd) {
        grip = 1;
      }
      // To where the clip starts on the ledge, quickly; then kept, as the warp counts on it
      this._offset.addBy(
        Vector3.sub(this._climbOffset, this._offset, new Vector3()).scaleBy(
          1 - Math.exp(-dt / CLIMB_FIT_TIME)
        )
      );
    } else {
      const goal = new Vector3();
      if (climber.state === 'hang') {
        // The capsule's axis is radius and skin away from the wall
        const facts = this._shimmyHold > 0 ? clips.shimmy : clips.hang;
        goal.z = -this.fitForward(radius + skinWidth, facts.hands, this.fit.wristOut);
        goal.y = heightOf(clips.hang.hands) - heightOf(facts.hands);
        grip = 1;
      } else if (climber.state === 'none') {
        if (this.foot) {
          goal.set(this.foot.offset);
        }
      } else if (climber.state === 'ladder' && climber.ladder) {
        // Hands on the rungs, which are on the ladder's axis
        goal.z = -this.fitForward(
          climber.ladderStandOff(climber.ladder, climber.ladderSide),
          clips.ladder.hands,
          0
        );
        const { origin, axis, face } = ladderFrame(climber.ladder, climber.ladderSide);
        tilt = Math.asin(Math.max(-1, Math.min(1, face.y)));
        this._ladderTop = origin.y + axis.y * climber.ladder.length;
        grip = 1;
      }
      const k = 1 - Math.exp(-dt / FOLLOW_TIME);
      this._offset.addBy(Vector3.sub(goal, this._offset, goal).scaleBy(k));
    }
    this._tilt += (tilt - this._tilt) * (1 - Math.exp(-dt / FOLLOW_TIME));
    const g = 1 - Math.exp(-dt / GRIP_TIME);
    for (const ik of this._grips) {
      ik.weight += (grip - ik.weight) * g;
      if (ik.weight < 1e-3 && grip === 0) {
        ik.weight = 0;
      }
    }
    const model = this.clips.model;
    model.position.set(this._offset);
    model.rotation = Quaternion.multiply(
      Quaternion.fromAxisAngle(Vector3.axisPX(), -this._tilt),
      this.baseRotation,
      new Quaternion()
    );
  }

  private gripGoal(wrist: Vector3, shoulder: Vector3, elbow: Vector3, side: number) {
    const climber = this._climber;
    if (climber.state === 'hang' || this._climb) {
      return this.ledgeGrip(wrist, shoulder, side);
    }
    if (climber.state === 'ladder') {
      return this.ladderGrip(wrist, elbow, side);
    }
    return null;
  }
  /**
   * A wrist the animation takes above the top of the ladder: held down on the top, where the hand
   * has the edge or the rails, the arm bending as the animation bends it.
   */
  private ladderGrip(wrist: Vector3, elbow: Vector3, side: number): GripGoal | null {
    const top = this._ladderTop + this.fit.wristAbove;
    if (wrist.y <= top) {
      return null;
    }
    // The animated elbow, a little out to the side and back, as a reaching arm is nearly straight
    const m = this._node.worldMatrix;
    const right = m.transformVectorAffine(Vector3.axisPX(), new Vector3()).inplaceNormalize();
    const back = m.transformVectorAffine(Vector3.axisPZ(), new Vector3()).inplaceNormalize();
    const pole = elbow
      .clone()
      .addBy(right.scaleBy(side * 0.1))
      .addBy(back.scaleBy(0.1));
    return { target: new Vector3(wrist.x, top, wrist.z), pole };
  }
  /** A wrist on the edge of the ledge hung from: along the edge where the animation put it. */
  private ledgeGrip(wrist: Vector3, shoulder: Vector3, side: number): GripGoal | null {
    const climber = this._climber;
    const ledge = climber.ledge;
    if (!ledge || (climber.state !== 'hang' && !this._climb)) {
      return null;
    }
    const n = ledge.wallNormal;
    const right = new Vector3(n.z, 0, -n.x);
    const along = Vector3.dot(Vector3.sub(wrist, ledge.wallPoint, new Vector3()), right);
    const x = ledge.wallPoint.x + right.x * along + n.x * this.fit.wristOut;
    const z = ledge.wallPoint.z + right.z * along + n.z * this.fit.wristOut;
    // The top under the hand, which on a round or turned ledge is not the top under the body
    const hit = climber.body.world.raycast(
      new Vector3(x - n.x * 0.08, ledge.top.y + 0.5, z - n.z * 0.08),
      DOWN,
      1,
      { layerMask: climber.settings.climbableMask }
    );
    const target = new Vector3(x, (hit ? hit.point.y : ledge.top.y) + this.fit.wristAbove, z);
    // Elbows out to the side and away from the wall
    const pole = Vector3.add(shoulder, target, new Vector3()).scaleBy(0.5);
    pole.x += right.x * side * 0.35 + n.x * 0.3;
    pole.z += right.z * side * 0.35 + n.z * 0.3;
    pole.y -= 0.1;
    return { target, pole };
  }
}
