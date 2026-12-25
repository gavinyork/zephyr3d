import { Quaternion, Vector3 } from '@zephyr3d/base';
import type {
  AnimationPlayback,
  AnimationRootMotionMode,
  PlayAnimationOptions,
  Scene,
  SceneNode
} from '@zephyr3d/scene';
import { getDevice, RootMotionWarp } from '@zephyr3d/scene';
import type { ClimbAnimator, ClimbFrom, Climber } from '../climb/climber';
import type { Ledge } from '../climb/probe';
import { ladderFrame } from '../climb/ladder';
import { LAYER_CLIMBABLE } from '../climb/settings';
import type { ClipFacts, ClipName, LimbLengths, LoadedCharacter } from './character';

/** Where a climb up starts in the climb clip */
interface ClimbStartAt {
  time: number;
  /** The wrists then, with the hips held where the clip starts them */
  hands: [Vector3, Vector3];
}
import type { GripGoal } from './grip_ik';
import { GripIK } from './grip_ik';

/** How the character is fitted to what it holds; tunable from the panel */
export const look = {
  /** Wrists above the top of a ledge they grip */
  wristAbove: 0.04,
  /** Wrists out from the face of the wall */
  wristOut: 0.04,
  /** Least distance from the model's origin, the middle of its hips, to a wall or ladder in front */
  bodyClear: 0.18,
  /** Cross fade between looping clips, seconds */
  fade: 0.2,
  /** Cross fade into and out of climbing up, seconds */
  climbFade: 0.15
};

/** Time constant the model's offset and lean follow their goals with, seconds */
const FOLLOW_TIME = 0.1;
/** Time constant the model's offset moves to where a climb up starts with, seconds */
const CLIMB_FIT_TIME = 0.05;
/** Time constant the grips fade in and out with, seconds */
const GRIP_TIME = 0.08;
/** Keeps the shimmy clip on this long after the last step along the ledge, seconds */
const SHIMMY_HOLD = 0.25;
/** Off the ground without a jump, longer than this is a fall rather than a step down, seconds */
const AIR_GRACE = 0.15;
/** A jump stays a jump this long even if the capsule has not left the ground, seconds */
const MIN_AIR = 0.1;
/** Landing faster than this plays the landing clip, m/s */
const LAND_SPEED = 2;
/** Cross fade into the landing clip, seconds */
const LAND_FADE = 0.08;
/** Walking on, the landing clip plays this long before walking takes over, seconds */
const LAND_MOVING_HOLD = 0.15;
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
/**
 * How far forward to move a model playing a clip, for its wrists `hands` to reach a wall `wall` in
 * front of the character node, without its body going nearer the wall than the clearance.
 */
function fitForward(wall: number, hands: [Vector3, Vector3], wristOut: number) {
  return Math.min(wall - wristOut - forwardOf(hands), wall - look.bodyClear);
}

/**
 * Plays the character's clips for what the climber does: loops for walking, hanging, shimmying and
 * ladders, sped to the climber's speed, and the clips for climbing up, whose root motion, warped to
 * where the capsule stands at the end, moves the character.
 */
export class CharacterAnimator implements ClimbAnimator {
  readonly character: LoadedCharacter;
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
  private _current: { name: ClipName; playback: AnimationPlayback } | null;
  private _pending: { from: ClimbFrom; start: ClimbStartAt; ledge: Ledge; stand: Vector3 } | null;
  private _climb: Climb | null;
  private _climbUpDone: boolean;
  private _walking: boolean;
  private _shimmyHold: number;
  /** Jumps seen of the climber's count */
  private _jumps: number;
  /** Jumping or falling */
  private _inAir: boolean;
  /** Time off the ground, seconds */
  private _airTime: number;
  /** Downward speed on the last step in the air, m/s */
  private _fallSpeed: number;
  /** Time the landing clip has played, seconds */
  private _landTime: number;
  /** Speeds of the clips' own movement: m/s forward, right, and up */
  readonly walkSpeed: number;
  readonly shimmySpeed: number;
  readonly ladderSpeed: number;

  constructor(scene: Scene, climber: Climber, character: LoadedCharacter) {
    this.character = character;
    this._climber = climber;
    this._node = climber.node;
    this._motion = new Vector3();
    this._offset = new Vector3();
    this._climbOffset = new Vector3();
    this._tilt = 0;
    this._ladderTop = 0;
    this._enabled = false;
    this._current = null;
    this._pending = null;
    this._climb = null;
    this._climbUpDone = true;
    this._walking = false;
    this._shimmyHold = 0;
    this._jumps = climber.jumps;
    this._inAir = false;
    this._airTime = 0;
    this._fallSpeed = 0;
    this._landTime = 0;
    const { clips } = character;
    const rate = (facts: ClipFacts, distance: number, fallback: number) =>
      Math.abs(distance) > 1e-3 && facts.duration > 0 ? distance / facts.duration : fallback;
    this.walkSpeed = rate(clips.walk, Math.hypot(clips.walk.total.x, clips.walk.total.z), 1.5);
    this.shimmySpeed = rate(clips.shimmy, clips.shimmy.total.x, 0.3);
    this.ladderSpeed = rate(clips.ladder, clips.ladder.total.y, 0.5);
    this._grips = [
      new GripIK(character.left.upper, character.left.lower, character.left.hand),
      new GripIK(character.right.upper, character.right.lower, character.right.hand)
    ];
    this._grips[0].goal = (wrist, shoulder, elbow) => this.gripGoal(wrist, shoulder, elbow, -1);
    this._grips[1].goal = (wrist, shoulder, elbow) => this.gripGoal(wrist, shoulder, elbow, 1);
    character.model.animationSet.rigs[0].get()!.modifiers.push(...this._grips);
    character.model.showState = 'hidden';
    scene.on('afterupdate', this.update, this);
  }
  /** Feet below the top of a ledge when hanging from it, for the wrists to be on it */
  get hangDrop() {
    return heightOf(this.character.clips.hang.hands) - look.wristAbove;
  }
  /**
   * Feet below the top of a ladder where they stop on it: the climb clip starts off its top with
   * the wrists on the top, this far above the feet.
   */
  get ladderTop() {
    return heightOf(this.character.clips.climb.hands) - look.wristAbove;
  }
  /**
   * The lowest ledge the climb clip climbs from the ground: the latest it can start at has the feet
   * this far below the hands on the ledge.
   */
  get lowestClimb() {
    return Math.min(...this.character.climbStarts.map((start) => start.reach)) - look.wristAbove;
  }
  /**
   * Where the climb clip starts climbing from the ground onto a ledge `height` above the feet: at
   * the start for a ledge as high as the clip's or higher, later for a lower one, when the feet in
   * the clip come as near the hands as the ground is to the ledge. Null for a ledge lower than the
   * clip climbs from.
   */
  climbStart(height: number): ClimbStartAt | null {
    const starts = this.character.climbStarts;
    const ledgeOf = (i: number) => starts[i].reach - look.wristAbove;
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
  get enabled() {
    return this._enabled;
  }
  set enabled(value: boolean) {
    if (this._enabled === value) {
      return;
    }
    this._enabled = value;
    this.character.model.showState = value ? 'inherit' : 'hidden';
    this._climber.animator = value ? this : null;
    if (!value) {
      if (this._climb) {
        this._node.position.set(this._climb.stand);
        this._climb = null;
      }
      this._pending = null;
      this._climbUpDone = true;
      this._current?.playback.stop();
      this._current = null;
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
    const start = from === 'ground' ? this.climbStart(ledge.height) : this.character.climbStarts[0];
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
    const starts = this.character.climbStarts;
    return starts.length > 0 ? starts[starts.length - 1].time : 0;
  }
  /** Lines for the screen */
  debugText() {
    const current = this._current;
    const lines = [
      `clip         ${current ? `${current.name} ×${current.playback.speedRatio.toFixed(2)} ${current.playback.state}` : '-'}`,
      `playing      ${this.character.model.animationSet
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
    const { climbSamples, climbStarts, limbs } = this.character;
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
        `${n(time)}  ${n(l.y)} ${n(-l.z)}    ${n(r.y)} ${n(-r.z)}   ${n(sole)}  ${start ? n(start.reach - look.wristAbove) : '    -'}                ${source ? `${n(source.hands)}  ${n(source.ankle)}` : ''}`
      );
    }
    return lines.join('\n');
  }
  /** What was measured of the clips */
  factsText() {
    const { clips, ankleHeight, climbStarts } = this.character;
    const deg = (radians: number) => `${Math.round((radians * 180) / Math.PI)}°`;
    const lines = Object.entries(clips).map(
      ([name, f]) =>
        `${name.padEnd(12)}${f.duration.toFixed(2)}s  moves ${vec(f.total)}  hands up ${heightOf(f.hands).toFixed(2)} fwd ${forwardOf(f.hands).toFixed(2)}  ankles ${vec(f.feetStart)} → ${vec(f.feetEnd)}  made facing ${deg(f.squared.yaw)} hips at ${vec(f.squared.hips)}, turned ${deg(f.squared.turn)}`
    );
    lines.push(
      `ankles ${ankleHeight.toFixed(2)}  walk ${this.walkSpeed.toFixed(2)} m/s  shimmy ${this.shimmySpeed.toFixed(2)} m/s  ladder ${this.ladderSpeed.toFixed(2)} m/s  climb clip from the ground ≥ ${this.lowestClimb.toFixed(2)} m`,
      `jump leaves the ground at ${this.character.takeoff.toFixed(2)} of ${clips.jump.duration.toFixed(2)} s, landing reaches it at ${this.character.touchdown.toFixed(2)} of ${clips.land.duration.toFixed(2)} s; ankles in the air: jump ${this.character.airFeet.jump.toFixed(2)} fall ${this.character.airFeet.fall.toFixed(2)}`,
      `climb starts (time: ledge) ${climbStarts
        .filter((_, i) => i % 4 === 0 || i === climbStarts.length - 1)
        .map((start) => `${start.time.toFixed(2)}: ${(start.reach - look.wristAbove).toFixed(2)}`)
        .join('  ')}`
    );
    return lines.join('\n');
  }

  private update() {
    const motion = this.character.model.animationSet.consumeRootMotion(this._motion);
    if (!this._enabled) {
      return;
    }
    const dt = getDevice().frameInfo.elapsedFrame * 0.001;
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
    const facts = this.character.clips.climb;
    const playback = this.play(
      'climb',
      { repeat: 1, rootMotion: 'xyz', completionFadeOut: look.climbFade, range: { start: start.time } },
      look.climbFade
    );
    // The model moves to where the clip's wrists start on the ledge: as high as the top, as far
    // as the wall
    const feet = this._node.position;
    const wall = -Vector3.dot(Vector3.sub(ledge.wallPoint, feet, new Vector3()), ledge.wallNormal);
    this._climbOffset.setXYZ(
      0,
      ledge.top.y + look.wristAbove - feet.y - heightOf(start.hands),
      -fitForward(wall, start.hands, look.wristOut)
    );
    // The clip's root motion moves the hips, which stay put in the pose; at its end, where the
    // soles are against the node is the soles of the last pose against the hips' path. The node
    // has to end where that puts the soles on the top.
    const soles = Vector3.sub(facts.feetEnd, facts.total, new Vector3());
    soles.y -= this.character.ankleHeight;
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
    const jumped = climber.jumps !== this._jumps;
    this._jumps = climber.jumps;
    if (climber.state !== 'locomotion') {
      this._inAir = false;
      this._airTime = 0;
    }
    switch (climber.state) {
      case 'locomotion':
        this.pickOnFoot(dt, jumped);
        break;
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
  /** On foot: walking or standing, and jumping, falling and landing */
  private pickOnFoot(dt: number, jumped: boolean) {
    const climber = this._climber;
    const { clips, takeoff, touchdown } = this.character;
    const current = this._current;
    const playing = (name: ClipName) => current?.name === name && current.playback.state === 'playing';
    // A clip played once cross fades out this long before its end
    const ending = (name: ClipName) => current!.playback.time >= clips[name].duration - look.fade;
    if (jumped) {
      // From where its feet leave the ground, as the capsule has just left it
      this._inAir = true;
      this._airTime = 0;
      this._walking = false;
      this.play('jump', { repeat: 1, rootMotion: 'xyz', range: { start: takeoff } }, look.fade);
      return;
    }
    if (!climber.controller.isGrounded) {
      this._airTime += dt;
      this._fallSpeed = Math.max(0, -climber.verticalSpeed);
      this._walking = false;
      // Off an edge rather than down a step
      if (this._airTime > AIR_GRACE) {
        this._inAir = true;
      }
      if (this._inAir && !(playing('jump') && !ending('jump'))) {
        this.loop('fall', 'xyz', 1);
      }
      return;
    }
    if (this._inAir && this._airTime < MIN_AIR) {
      // Jumped, but the capsule is yet to leave the ground
      this._airTime += dt;
      return;
    }
    if (this._inAir) {
      this._inAir = false;
      if (this._fallSpeed > LAND_SPEED) {
        this.play('land', { repeat: 1, rootMotion: 'none', range: { start: touchdown } }, LAND_FADE);
        this._landTime = 0;
      }
    }
    this._airTime = 0;
    this._fallSpeed = 0;
    if (this._walking ? climber.walkRate < 0.2 : climber.walkRate > 0.4) {
      this._walking = !this._walking;
    }
    if (playing('land')) {
      this._landTime += dt;
      if (!ending('land') && !(this._walking && this._landTime > LAND_MOVING_HOLD)) {
        return;
      }
    }
    if (this._walking) {
      this.loop('walk', 'xz', Math.max(0.3, Math.min(3, climber.walkRate / this.walkSpeed)));
    } else {
      this.loop('idle', 'none', 1);
    }
  }
  private loop(name: ClipName, rootMotion: AnimationRootMotionMode, speedRatio: number) {
    if (this._current?.name === name && this._current.playback.state === 'playing') {
      this._current.playback.speedRatio = speedRatio;
      return;
    }
    this.play(name, { repeat: 0, rootMotion, speedRatio }, look.fade);
  }
  private play(name: ClipName, options: PlayAnimationOptions, fade: number) {
    const current = this._current?.playback;
    const playback =
      current && current.state !== 'stopped'
        ? current.crossFadeTo(name, { ...options, duration: fade })
        : this.character.model.animationSet.play(name, options);
    this._current = { name, playback };
    return playback;
  }

  /** Moves the model's offset, lean and grips toward what the climber's state asks for. */
  private follow(dt: number) {
    const climber = this._climber;
    const { clips } = this.character;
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
        goal.z = -fitForward(radius + skinWidth, facts.hands, look.wristOut);
        goal.y = heightOf(clips.hang.hands) - heightOf(facts.hands);
        grip = 1;
      } else if (climber.state === 'locomotion' && this._inAir) {
        // The feet of the jump or the fall where the capsule's bottom is
        const { ankleHeight, airFeet } = this.character;
        goal.y = ankleHeight - (this._current?.name === 'jump' ? airFeet.jump : airFeet.fall);
      } else if (climber.state === 'ladder' && climber.ladder) {
        // Hands on the rungs, which are on the ladder's axis
        goal.z = -fitForward(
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
    const model = this.character.model;
    model.position.set(this._offset);
    model.rotation = Quaternion.multiply(
      Quaternion.fromAxisAngle(Vector3.axisPX(), -this._tilt),
      this.character.baseRotation,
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
    const top = this._ladderTop + look.wristAbove;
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
    const x = ledge.wallPoint.x + right.x * along + n.x * look.wristOut;
    const z = ledge.wallPoint.z + right.z * along + n.z * look.wristOut;
    // The top under the hand, which on a round or turned ledge is not the top under the body
    const hit = climber.body.world.raycast(
      new Vector3(x - n.x * 0.08, ledge.top.y + 0.5, z - n.z * 0.08),
      DOWN,
      1,
      { layerMask: 1 << LAYER_CLIMBABLE }
    );
    const target = new Vector3(x, (hit ? hit.point.y : ledge.top.y) + look.wristAbove, z);
    // Elbows out to the side and away from the wall
    const pole = Vector3.add(shoulder, target, new Vector3()).scaleBy(0.5);
    pole.x += right.x * side * 0.35 + n.x * 0.3;
    pole.z += right.z * side * 0.35 + n.z * 0.3;
    pole.y -= 0.1;
    return { target, pole };
  }
}
