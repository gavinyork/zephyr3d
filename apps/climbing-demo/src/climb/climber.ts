import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { CharacterController, SceneNode } from '@zephyr3d/scene';
import type { ClimbBody, Ledge, LedgeProbe, ProbePoints } from './probe';
import { findLedge, fits, hangDropOver, hangPose, probeShimmy } from './probe';
import type { Ladder, LadderSide } from './ladder';
import { ladderAlong, ladderFeet, ladderFrame, ladderOfTrigger, ladderSideOf } from './ladder';
import type { ClimbSettings } from './settings';

/** What the climber does: nothing, the character moving on its own, or climbing */
export type ClimbState = 'none' | 'climbup' | 'hang' | 'ladder';

/** Where a climb up starts from: standing, in the air, hanging or on a ladder. */
export type ClimbFrom = 'ground' | 'air' | 'hang' | 'ladder';

/**
 * Animates the climber. Without one, the climber moves the capsule along fixed curves when climbing
 * up; with one, the animation moves the character instead.
 */
export interface ClimbAnimator {
  /**
   * A climb up starts: from now on the animator moves the character node, and ends with its feet at
   * `stand`. Returns false to leave the climb up to the climber.
   */
  startClimbUp(from: ClimbFrom, ledge: Ledge, stand: Vector3): boolean;
  /** Whether the climb up the animator took on has ended */
  readonly climbUpDone: boolean;
}

/** Input of one fixed step while climbing. */
export interface ClimbInput {
  /** Movement input, -1 to 1: right, and forward */
  moveX: number;
  moveY: number;
  /** Jump pressed since the last step */
  jump: boolean;
}

/** Desired against actual movement, for the hypotheses the demo checks. */
export interface MoveReading {
  wanted: number;
  moved: number;
}

const IDENTITY = Quaternion.identity();
/** Feet are taken onto a ladder from no higher than this below its top */
const LADDER_TOP_MARGIN = 0.9;
/** Feet are taken onto a ladder from no higher than this above where they stop on it */
const LADDER_ENTRY_SLACK = 0.1;
/** Within this below where the feet stop on a ladder, climbing on looks for something to climb onto */
const LADDER_TOP_REACH = 0.5;
/** The ladder's foot can be farther from the wall than a ledge in front of standing feet is */
const LADDER_EXTRA_REACH = 0.3;
/** Jumping off a ladder backward: speed away from it, and up, m/s */
const LADDER_JUMP_BACK = 3;
const LADDER_JUMP_UP = 3.5;
/** Probe results kept for the screen */
const HISTORY_LENGTH = 4;

function smoothstep(t: number) {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

function level(v: Vector3) {
  const out = new Vector3(v.x, 0, v.z);
  return out.magnitudeSq > 1e-8 ? out.inplaceNormalize() : out;
}

/**
 * Climbing for a capsule character: climbing onto ledges, hanging from them and shimmying along
 * them, and ladders.
 *
 * @remarks
 * The character's own movement, walking and jumping, is left to its owner, which asks the climber
 * on the way whether to start climbing: {@link Climber.tryFromGround} when jumping toward a ledge,
 * {@link Climber.tryCatch} in the air, {@link Climber.tryLadder} when moving into a ladder. While
 * climbing, {@link Climber.fixedUpdate} moves the character; when it lets go, the owner takes the
 * velocity it leaves with from {@link Climber.takeExit}. The climber sets where the character
 * faces while climbing, in {@link Climber.facing}, but never turns its node.
 */
export class Climber {
  readonly node: SceneNode;
  readonly controller: CharacterController;
  readonly body: ClimbBody;
  readonly settings: ClimbSettings;
  state: ClimbState;
  /** Level direction the character faces, set while climbing */
  readonly facing: Vector3;
  /** What the last ledge probes found, or why they found nothing; newest first, repeats once */
  readonly history: string[];
  /** Points the last ledge probe touched */
  points: ProbePoints;
  /** H1: rise asked of the character controller on a ladder, and made */
  readonly ladderRise: MoveReading;
  /** H2: movement along the wall asked of the character controller shimmying, and made */
  readonly shimmyAlong: MoveReading;
  /** H3: feet height against where they should be, hanging or on a ladder, in move mode */
  climbDrift: number;
  /** Animates climbing up, or null to move the capsule along fixed curves */
  animator: ClimbAnimator | null;
  /** Where the current or last climb up started from */
  climbFrom: ClimbFrom;
  /** Hanging: speed along the wall in the last step, m/s, positive to the right facing the wall */
  shimmyRate: number;
  /** On a ladder: speed up the ladder in the last step, m/s */
  ladderRate: number;
  private readonly _exitVelocity: Vector3;
  private _exited: boolean;
  private _regrab: number;
  private _ledge: Ledge | null;
  private _hangDrop: number;
  private _ladder: Ladder | null;
  private _ladderSide: LadderSide;
  private readonly _climbFrom: Vector3;
  private readonly _climbTargetLocal: Vector3;
  private _climbNode: SceneNode | null;
  private _climbTime: number;
  /** Hanging: the forward/back input was let go of since the ledge was grabbed */
  private _hangArmed: boolean;
  /** The current climb up is moved by the animator */
  private _animatedClimb: boolean;

  constructor(node: SceneNode, controller: CharacterController, body: ClimbBody, settings: ClimbSettings) {
    this.node = node;
    this.controller = controller;
    this.body = body;
    this.settings = settings;
    this.state = 'none';
    this.facing = new Vector3(0, 0, -1);
    this.history = [];
    this.points = {};
    this.ladderRise = { wanted: 0, moved: 0 };
    this.shimmyAlong = { wanted: 0, moved: 0 };
    this.climbDrift = 0;
    this.animator = null;
    this.climbFrom = 'ground';
    this.shimmyRate = 0;
    this.ladderRate = 0;
    this._exitVelocity = new Vector3();
    this._exited = false;
    this._regrab = 0;
    this._ledge = null;
    this._hangDrop = 0;
    this._ladder = null;
    this._ladderSide = 1;
    this._climbFrom = new Vector3();
    this._climbTargetLocal = new Vector3();
    this._climbNode = null;
    this._climbTime = 0;
    this._hangArmed = false;
    this._animatedClimb = false;
  }
  /** Whether the character is climbing, and so moved by the climber */
  get active() {
    return this.state !== 'none';
  }
  /** Whether a ledge or ladder can be grabbed: not for a while after letting go of one */
  get canGrab() {
    return this._regrab <= 0;
  }
  /** The ledge hung from, or climbed onto */
  get ledge() {
    return this._ledge;
  }
  get ladder() {
    return this._ladder;
  }
  /** The side of the ladder climbed it is climbed from */
  get ladderSide() {
    return this._ladderSide;
  }
  feet() {
    return this.node.getWorldPosition();
  }
  /** Stops climbing at once, as for a respawn, leaving the character where it is. */
  reset() {
    this.state = 'none';
    this._ledge = null;
    this._ladder = null;
    this._animatedClimb = false;
    this._exited = false;
    this._exitVelocity.setXYZ(0, 0, 0);
  }
  /**
   * Takes the velocity the character left climbing with, m/s, once after it stops climbing.
   * Returns false when it has not stopped since the last call.
   */
  takeExit(out: Vector3) {
    if (!this._exited) {
      return false;
    }
    this._exited = false;
    out.set(this._exitVelocity);
    return true;
  }
  /**
   * Advances a fixed step: counts down the time after letting go and, while climbing, moves the
   * character. Returns whether the character was climbing, and so was moved by the climber.
   */
  fixedUpdate(dt: number, input: ClimbInput) {
    this._regrab = Math.max(0, this._regrab - dt);
    this.shimmyRate = 0;
    this.ladderRate = 0;
    switch (this.state) {
      case 'none':
        return false;
      case 'climbup':
        this.climbUp(dt);
        break;
      case 'hang':
        this.hang(dt, input);
        break;
      case 'ladder':
        this.onLadder(dt, input);
        break;
    }
    return true;
  }

  /**
   * Jumping from the ground toward a ledge ahead: climbs onto it, or grabs it, the feet staying on
   * the ground below a low one. Looks where the movement input points, level `wish`, then along each
   * of the level `alternatives` (where the character faces, where it moves) until it finds a ledge,
   * taking only walls the input points into within the set angle. Returns whether it did.
   */
  tryFromGround(feet: Vector3, wish: Vector3, alternatives: Vector3[] = []) {
    const s = this.settings;
    const probe = this.probeAround(feet, wish, alternatives, s.mantleMin, s.hangMax);
    this.report(probe);
    const ledge = probe.ledge;
    if (!ledge) {
      return false;
    }
    if (ledge.height <= s.mantleMax) {
      if (ledge.hasRoom) {
        this.startClimbUp(ledge, 'ground');
        return true;
      }
      this.note('3: no room to stand on top');
      return false;
    }
    // Too high to climb onto: grab it, the feet staying on the ground below a low one
    return this.startHang(ledge, Math.min(s.hangDrop, ledge.height));
  }
  /**
   * In the air, moving toward a ledge ahead: grabs it when it is in front of the hands, and climbs
   * onto a lower one. Looks as {@link Climber.tryFromGround} does. Returns whether it did.
   */
  tryCatch(feet: Vector3, wish: Vector3, alternatives: Vector3[] = []) {
    if (!this.canGrab) {
      return false;
    }
    const s = this.settings;
    const probe = this.probeAround(feet, wish, alternatives, s.mantleMin, s.hangDrop + s.catchMax);
    // Misses are reported only when a wall was there, not every step in the air
    if (probe.ledge || probe.points.wall) {
      this.report(probe);
    }
    const ledge = probe.ledge;
    if (!ledge) {
      return false;
    }
    if (ledge.height < s.hangDrop + s.catchMin) {
      // Below the hands: onto it from the air
      if (ledge.hasRoom) {
        this.startClimbUp(ledge, 'air');
        return true;
      }
      this.note('3: no room to stand on top');
      return false;
    }
    // Hanging, the feet on ground that comes up nearer below
    return this.startHang(ledge, hangDropOver(this.body, ledge, s.hangDrop));
  }
  /**
   * Moving level `wish` into a ladder the character is at, toward its face: gets onto it. Returns
   * whether it did.
   */
  tryLadder(feet: Vector3, wish: Vector3) {
    if (!this.canGrab) {
      return false;
    }
    const ahead = this.ladderAhead(feet, wish);
    if (!ahead) {
      return false;
    }
    this.enterLadder(ahead.ladder, ahead.side);
    return true;
  }

  /**
   * The ledge probe where the movement input points, then along each of `alternatives` while it
   * finds nothing; a ledge counts only on a wall the input points into within the set angle.
   */
  private probeAround(
    feet: Vector3,
    wish: Vector3,
    alternatives: Vector3[],
    minHeight: number,
    maxHeight: number
  ) {
    const s = this.settings;
    const input = level(wish);
    const least = Math.cos((s.inputAngle * Math.PI) / 180);
    const tried: Vector3[] = [];
    let first: LedgeProbe | null = null;
    for (const way of [input, ...alternatives.map(level)]) {
      // Each direction once, nearly the same ones too
      if (way.magnitudeSq < 0.5 || tried.some((d) => Vector3.dot(d, way) > 0.99)) {
        continue;
      }
      tried.push(way);
      let probe = findLedge(this.body, feet, way, minHeight, maxHeight, s);
      if (probe.ledge) {
        const into = -Vector3.dot(probe.ledge.wallNormal, input);
        if (into < least) {
          const angle = (Math.acos(Math.max(-1, Math.min(1, into))) * 180) / Math.PI;
          probe = { ledge: null, reason: `1: wall ${angle.toFixed(0)}° off the input`, points: probe.points };
        }
      }
      if (probe.ledge) {
        return probe;
      }
      // What looking where the input points found, for the report
      first ??= probe;
    }
    return first ?? { ledge: null, reason: '1: no movement input', points: {} };
  }

  private startClimbUp(ledge: Ledge, from: ClimbFrom) {
    this.state = 'climbup';
    this.climbFrom = from;
    this._ledge = ledge;
    this._climbFrom.set(this.feet());
    // Kept in the wall's space, so a wall that moves takes the target along
    this._climbNode = ledge.node;
    ledge.node.invWorldMatrix.transformPointAffine(ledge.stand, this._climbTargetLocal);
    this._climbTime = 0;
    this.facing.set(level(Vector3.scale(ledge.wallNormal, -1)));
    this._animatedClimb = this.animator?.startClimbUp(from, ledge, ledge.stand) ?? false;
  }
  /** Up to the top, then onto it, each eased in and out; set in place, colliding with nothing. */
  private climbUp(dt: number) {
    if (this._animatedClimb) {
      if (this.animator?.climbUpDone ?? true) {
        this.endClimbUp();
      }
      return;
    }
    const s = this.settings;
    this._climbTime += dt;
    const target = this._climbNode!.worldMatrix.transformPointAffine(this._climbTargetLocal, new Vector3());
    const rise = smoothstep(this._climbTime / s.climbUpRise);
    const forward = smoothstep((this._climbTime - s.climbUpRise) / s.climbUpForward);
    const from = this._climbFrom;
    this.place(
      new Vector3(
        from.x + (target.x - from.x) * forward,
        from.y + (target.y - from.y) * rise,
        from.z + (target.z - from.z) * forward
      )
    );
    if (this._climbTime >= s.climbUpRise + s.climbUpForward) {
      this.endClimbUp();
    }
  }
  private endClimbUp() {
    this._animatedClimb = false;
    this.exit(0, -1, 0);
    // Onto the ground
    this.controller.move(new Vector3(0, -0.01, 0));
  }

  private startHang(ledge: Ledge, drop: number) {
    const feet = hangPose(this.body, ledge, drop);
    if (!feet) {
      this.note('hang: capsule starts inside something');
      return false;
    }
    if (!fits(this.body, feet)) {
      this.note('hang: no room to hang there');
      return false;
    }
    this.state = 'hang';
    this._ledge = ledge;
    this._hangDrop = drop;
    this._hangArmed = false;
    this.facing.set(level(Vector3.scale(ledge.wallNormal, -1)));
    this.shimmyAlong.wanted = this.shimmyAlong.moved = 0;
    this.climbDrift = 0;
    this.place(feet);
    return true;
  }
  private hang(dt: number, input: ClimbInput) {
    const ledge = this._ledge!;
    // The forward input held to grab the ledge must be let go of before backward lets go
    if (Math.abs(input.moveY) <= 0.5) {
      this._hangArmed = true;
    }
    // Forward, more than sideways, climbs up, also when held since grabbing
    if (input.jump || (input.moveY > 0.5 && input.moveY > Math.abs(input.moveX))) {
      if (fits(this.body, ledge.stand)) {
        this.startClimbUp(ledge, 'hang');
        return;
      }
      this.note('climb up: no room to stand on top');
    } else if (this._hangArmed && input.moveY < -0.5) {
      this.letGo();
      return;
    }
    if (Math.abs(input.moveX) > 0.3) {
      this.shimmy(dt, Math.sign(input.moveX));
    }
  }
  private shimmy(dt: number, dir: number) {
    const s = this.settings;
    const ledge = this._ledge!;
    const n = ledge.wallNormal;
    // Right, facing the wall
    const right = new Vector3(n.z, 0, -n.x);
    const feet = this.feet();
    const step = s.shimmySpeed * dt;
    const ahead = new Vector3(feet.x + right.x * step * dir, feet.y, feet.z + right.z * step * dir);
    const probe = probeShimmy(this.body, ledge, ahead, s);
    this.report(probe);
    const next = probe.ledge;
    if (!next) {
      return;
    }
    const target = hangPose(this.body, next, this._hangDrop);
    if (!target) {
      this.note('shimmy: capsule starts inside something');
      return;
    }
    if (s.moveMode === 'place') {
      if (!fits(this.body, target)) {
        this.note('shimmy: blocked');
        return;
      }
      this.place(target);
      this.shimmyAlong.wanted += step;
      this.shimmyAlong.moved += step;
    } else {
      const d = Vector3.sub(target, feet, new Vector3()).subBy(Vector3.scale(next.wallNormal, s.wallPush));
      const result = this.controller.move(d);
      this.shimmyAlong.wanted += step;
      this.shimmyAlong.moved += Vector3.dot(result.movement, right) * dir;
      this.climbDrift = feet.y + result.movement.y - target.y;
    }
    this._ledge = next;
    this.facing.set(level(Vector3.scale(next.wallNormal, -1)));
    this.shimmyRate = dir * s.shimmySpeed;
  }

  private ladderAhead(feet: Vector3, wish: Vector3) {
    const center = new Vector3(feet.x, feet.y + this.body.height / 2, feet.z);
    const triggers = this.body.world.overlap(
      { type: 'capsule', radius: this.body.radius, height: this.body.height },
      center,
      IDENTITY,
      { layerMask: this.settings.ladderMask, includeTriggers: true, exclude: this.body.self }
    );
    const way = level(wish);
    for (const trigger of triggers) {
      const ladder = ladderOfTrigger(trigger);
      if (!ladder) {
        continue;
      }
      const side = ladderSideOf(ladder, feet);
      // Only from below its top: the trigger reaches the platform a ladder leads up to, where
      // walking on would otherwise take the character back onto the ladder
      if (
        ladderAlong(ladder, feet) <=
          Math.min(this.ladderStop(ladder, side), ladder.length - LADDER_TOP_MARGIN) + LADDER_ENTRY_SLACK &&
        Vector3.dot(way, level(ladderFrame(ladder, side).face)) < -0.5
      ) {
        return { ladder, side };
      }
    }
    return null;
  }
  /**
   * How far in front of the ladder's axis the feet stand, so that the upright capsule keeps the
   * skin width from a ladder leaning either way.
   */
  ladderStandOff(ladder: Ladder, side: LadderSide) {
    const lean = ladderFrame(ladder, side).face.y;
    const { radius, height, skinWidth } = this.body;
    return ladder.halfThickness + skinWidth + radius - Math.min(radius * lean, (height - radius) * lean);
  }
  /** How far up a ladder the feet stop: where its top is the set height above them. */
  ladderStop(ladder: Ladder, side: LadderSide) {
    const { axis, face } = ladderFrame(ladder, side);
    // The top is above the feet by axis.y * (length - along) - face.y * standOff
    const below =
      (this.settings.ladderTop + face.y * this.ladderStandOff(ladder, side)) / Math.max(axis.y, 0.1);
    return Math.max(0, ladder.length - below);
  }
  private enterLadder(ladder: Ladder, side: LadderSide) {
    this.state = 'ladder';
    this._ladder = ladder;
    this._ladderSide = side;
    this.facing.set(level(Vector3.scale(ladderFrame(ladder, side).face, -1)));
    this.ladderRise.wanted = this.ladderRise.moved = 0;
    this.climbDrift = 0;
    const along = Math.max(0, Math.min(this.ladderStop(ladder, side), ladderAlong(ladder, this.feet())));
    this.place(ladderFeet(ladder, along, this.ladderStandOff(ladder, side), side));
  }
  private onLadder(dt: number, input: ClimbInput) {
    const s = this.settings;
    const ladder = this._ladder!;
    const side = this._ladderSide;
    const { face } = ladderFrame(ladder, side);
    const feet = this.feet();
    const along = ladderAlong(ladder, feet);
    if (input.jump) {
      // Off backward
      const back = level(face);
      this.letGo(back.x * LADDER_JUMP_BACK, LADDER_JUMP_UP, back.z * LADDER_JUMP_BACK);
      return;
    }
    const stop = this.ladderStop(ladder, side);
    if (input.moveY > 0.3 && along >= stop - LADDER_TOP_REACH) {
      const probe = findLedge(
        this.body,
        feet,
        level(Vector3.scale(face, -1)),
        s.mantleMin,
        Math.max(s.mantleMax, s.ladderTop + LADDER_TOP_REACH + 0.1),
        { ...s, forwardReach: s.forwardReach + LADDER_EXTRA_REACH }
      );
      this.report(probe);
      if (probe.ledge?.hasRoom) {
        this._ladder = null;
        this.startClimbUp(probe.ledge, 'ladder');
        return;
      }
    }
    if (input.moveY < -0.3 && (along <= 0.01 || this.controller.isGrounded)) {
      this.letGo();
      return;
    }
    const next = Math.max(0, Math.min(stop, along + input.moveY * s.ladderSpeed * dt));
    const target = ladderFeet(ladder, next, this.ladderStandOff(ladder, side), side);
    this.ladderRate = (next - along) / dt;
    if (s.moveMode === 'place') {
      this.place(target);
      return;
    }
    const d = Vector3.sub(target, feet, new Vector3()).subBy(Vector3.scale(face, s.wallPush));
    const result = this.controller.move(d);
    if (Math.abs(d.y) > 1e-5) {
      this.ladderRise.wanted += d.y;
      this.ladderRise.moved += result.movement.y;
    }
    this.climbDrift = feet.y + result.movement.y - target.y;
  }

  /** Lets go of the ledge or ladder, leaving with the velocity given; nothing is grabbed for a while */
  private letGo(vx = 0, vy = 0, vz = 0) {
    this._regrab = this.settings.regrabDelay;
    this.exit(vx, vy, vz);
  }
  private exit(vx: number, vy: number, vz: number) {
    this.state = 'none';
    this._ledge = null;
    this._ladder = null;
    this._exitVelocity.setXYZ(vx, vy, vz);
    this._exited = true;
  }
  private place(feet: Vector3) {
    this.node.position.set(feet);
  }
  private report(probe: LedgeProbe) {
    this.points = probe.points;
    this.note(
      probe.ledge
        ? `ledge ${probe.ledge.height.toFixed(2)} m above the feet${probe.ledge.hasRoom ? '' : ', no room on top'}`
        : probe.reason
    );
  }
  private note(reason: string) {
    if (this.history[0] !== reason) {
      this.history.unshift(reason);
      this.history.length = Math.min(this.history.length, HISTORY_LENGTH);
    }
  }
}
