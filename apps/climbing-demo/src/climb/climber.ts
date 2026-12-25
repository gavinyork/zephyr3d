import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { CharacterController, SceneNode } from '@zephyr3d/scene';
import type { ClimbBody, Ledge, LedgeProbe, ProbePoints } from './probe';
import { findLedge, fits, hangPose, probeShimmy } from './probe';
import type { Ladder } from './ladder';
import { ladderAlong, ladderFeet, ladderFrame, ladderOfTrigger } from './ladder';
import { LAYER_LADDER, settings as s } from './settings';

export type ClimbState = 'locomotion' | 'climbup' | 'hang' | 'ladder';

/** Input of one fixed step. */
export interface ClimbInput {
  /** Movement input, -1 to 1: right, and forward */
  moveX: number;
  moveY: number;
  /** Level world direction the movement input points in, as seen from the camera; zero without input */
  wish: Vector3;
  /** Jump pressed since the last step */
  jump: boolean;
}

/** Desired against actual movement, for the hypotheses the demo checks. */
export interface MoveReading {
  wanted: number;
  moved: number;
}

const IDENTITY = Quaternion.identity();
const GRAVITY = 9.81;
/** Feet stop this far below the top of a ladder */
const LADDER_TOP_MARGIN = 0.9;
/** Within this of the top of a ladder, climbing on looks for something to climb onto */
const LADDER_TOP_REACH = 1.4;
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
 * Climbing for a capsule character: walking and jumping, climbing onto ledges, hanging from them
 * and shimmying along them, and ladders.
 */
export class Climber {
  readonly node: SceneNode;
  readonly controller: CharacterController;
  readonly body: ClimbBody;
  state: ClimbState;
  /** Level direction the character faces */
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
  private _vy: number;
  private readonly _launch: Vector3;
  private _regrab: number;
  private _ledge: Ledge | null;
  private _hangDrop: number;
  private _ladder: Ladder | null;
  private readonly _climbFrom: Vector3;
  private readonly _climbTargetLocal: Vector3;
  private _climbNode: SceneNode | null;
  private _climbTime: number;
  /** Hanging: the forward/back input was let go of since the ledge was grabbed */
  private _hangArmed: boolean;

  constructor(node: SceneNode, controller: CharacterController, body: ClimbBody) {
    this.node = node;
    this.controller = controller;
    this.body = body;
    this.state = 'locomotion';
    this.facing = new Vector3(0, 0, -1);
    this.history = [];
    this.points = {};
    this.ladderRise = { wanted: 0, moved: 0 };
    this.shimmyAlong = { wanted: 0, moved: 0 };
    this.climbDrift = 0;
    this._vy = 0;
    this._launch = new Vector3();
    this._regrab = 0;
    this._ledge = null;
    this._hangDrop = 0;
    this._ladder = null;
    this._climbFrom = new Vector3();
    this._climbTargetLocal = new Vector3();
    this._climbNode = null;
    this._climbTime = 0;
    this._hangArmed = false;
  }
  /** The ledge hung from, or climbed onto */
  get ledge() {
    return this._ledge;
  }
  get ladder() {
    return this._ladder;
  }
  feet() {
    return this.node.getWorldPosition();
  }
  /** Puts the character at `feet` at once, as from a respawn. */
  teleport(feet: Vector3) {
    this.place(feet);
    this.state = 'locomotion';
    this._vy = 0;
    this._launch.setXYZ(0, 0, 0);
    this._ledge = null;
    this._ladder = null;
  }
  fixedUpdate(dt: number, input: ClimbInput) {
    this._regrab = Math.max(0, this._regrab - dt);
    switch (this.state) {
      case 'locomotion':
        this.locomotion(dt, input);
        break;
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
    this.node.rotation = Quaternion.fromAxisAngle(
      Vector3.axisPY(),
      Math.atan2(-this.facing.x, -this.facing.z)
    );
  }

  private locomotion(dt: number, input: ClimbInput) {
    const feet = this.feet();
    const hasInput = input.wish.magnitudeSq > 0.01;
    if (hasInput) {
      this.facing.set(level(input.wish));
    }
    if (hasInput && this._regrab <= 0) {
      const ladder = this.ladderAhead(feet, input.wish);
      if (ladder) {
        this.enterLadder(ladder);
        return;
      }
    }
    if (this.controller.isGrounded) {
      this._launch.setXYZ(0, 0, 0);
      this._vy = -1;
      if (input.jump) {
        // Jumping toward a ledge climbs onto it or grabs it; otherwise it is a jump
        if (hasInput && this.tryLedgeFromGround(feet)) {
          return;
        }
        this._vy = s.jumpSpeed;
      }
    } else {
      this._vy -= GRAVITY * dt;
      if (hasInput && this._regrab <= 0) {
        const probe = findLedge(
          this.body,
          feet,
          this.facing,
          s.hangDrop + s.catchMin,
          s.hangDrop + s.catchMax,
          s
        );
        // Misses are reported only when a wall was there, not every step in the air
        if (probe.ledge || probe.points.wall) {
          this.report(probe);
        }
        if (probe.ledge && this.startHang(probe.ledge, s.hangDrop)) {
          return;
        }
      }
    }
    this.controller.move(
      new Vector3(
        (input.wish.x * s.walkSpeed + this._launch.x) * dt,
        this._vy * dt,
        (input.wish.z * s.walkSpeed + this._launch.z) * dt
      )
    );
  }
  private tryLedgeFromGround(feet: Vector3) {
    const probe = findLedge(this.body, feet, this.facing, s.mantleMin, s.hangMax, s);
    this.report(probe);
    const ledge = probe.ledge;
    if (!ledge) {
      return false;
    }
    if (ledge.height <= s.mantleMax) {
      if (ledge.hasRoom) {
        this.startClimbUp(ledge);
        return true;
      }
      this.note('3: no room to stand on top');
      return false;
    }
    // Too high to climb onto: grab it, the feet staying on the ground below a low one
    return this.startHang(ledge, Math.min(s.hangDrop, ledge.height));
  }

  private startClimbUp(ledge: Ledge) {
    this.state = 'climbup';
    this._ledge = ledge;
    this._climbFrom.set(this.feet());
    // Kept in the wall's space, so a wall that moves takes the target along
    this._climbNode = ledge.node;
    ledge.node.invWorldMatrix.transformPointAffine(ledge.stand, this._climbTargetLocal);
    this._climbTime = 0;
    this.facing.set(level(Vector3.scale(ledge.wallNormal, -1)));
    this._vy = 0;
  }
  /** Up to the top, then onto it, each eased in and out; set in place, colliding with nothing. */
  private climbUp(dt: number) {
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
      this.state = 'locomotion';
      this._ledge = null;
      this._vy = -1;
      // Onto the ground
      this.controller.move(new Vector3(0, -0.01, 0));
    }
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
    this._vy = 0;
    this._launch.setXYZ(0, 0, 0);
    this.facing.set(level(Vector3.scale(ledge.wallNormal, -1)));
    this.shimmyAlong.wanted = this.shimmyAlong.moved = 0;
    this.climbDrift = 0;
    this.place(feet);
    return true;
  }
  private hang(dt: number, input: ClimbInput) {
    const ledge = this._ledge!;
    // The forward input held to grab the ledge must be let go of before it climbs up
    if (Math.abs(input.moveY) <= 0.5) {
      this._hangArmed = true;
    }
    if (input.jump || (this._hangArmed && input.moveY > 0.5)) {
      if (fits(this.body, ledge.stand)) {
        this.startClimbUp(ledge);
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
  }

  private ladderAhead(feet: Vector3, wish: Vector3) {
    const center = new Vector3(feet.x, feet.y + this.body.height / 2, feet.z);
    const triggers = this.body.world.overlap(
      { type: 'capsule', radius: this.body.radius, height: this.body.height },
      center,
      IDENTITY,
      { layerMask: 1 << LAYER_LADDER, includeTriggers: true, exclude: this.body.self }
    );
    const way = level(wish);
    for (const trigger of triggers) {
      const ladder = ladderOfTrigger(trigger);
      // Only from below its top: the trigger reaches the platform a ladder leads up to, where
      // walking on would otherwise take the character back onto the ladder
      if (
        ladder &&
        ladderAlong(ladder, feet) <= ladder.length - LADDER_TOP_MARGIN &&
        Vector3.dot(way, level(ladderFrame(ladder).face)) < -0.5
      ) {
        return ladder;
      }
    }
    return null;
  }
  /**
   * How far in front of the ladder's axis the feet stand, so that the upright capsule keeps the
   * skin width from a ladder leaning either way.
   */
  private ladderStandOff(ladder: Ladder) {
    const lean = ladderFrame(ladder).face.y;
    const { radius, height, skinWidth } = this.body;
    return ladder.halfThickness + skinWidth + radius - Math.min(radius * lean, (height - radius) * lean);
  }
  private enterLadder(ladder: Ladder) {
    this.state = 'ladder';
    this._ladder = ladder;
    this._vy = 0;
    this._launch.setXYZ(0, 0, 0);
    this.facing.set(level(Vector3.scale(ladderFrame(ladder).face, -1)));
    this.ladderRise.wanted = this.ladderRise.moved = 0;
    this.climbDrift = 0;
    const along = Math.max(0, Math.min(ladder.length - LADDER_TOP_MARGIN, ladderAlong(ladder, this.feet())));
    this.place(ladderFeet(ladder, along, this.ladderStandOff(ladder)));
  }
  private onLadder(dt: number, input: ClimbInput) {
    const ladder = this._ladder!;
    const { face } = ladderFrame(ladder);
    const feet = this.feet();
    const along = ladderAlong(ladder, feet);
    if (input.jump) {
      // Off backward
      this.letGo();
      this._launch.set(Vector3.scale(level(face), 3));
      this._vy = 3.5;
      return;
    }
    if (input.moveY > 0.3 && along >= ladder.length - LADDER_TOP_REACH) {
      const probe = findLedge(this.body, feet, level(Vector3.scale(face, -1)), s.mantleMin, s.mantleMax, s);
      this.report(probe);
      if (probe.ledge?.hasRoom) {
        this._ladder = null;
        this.startClimbUp(probe.ledge);
        return;
      }
    }
    if (input.moveY < -0.3 && (along <= 0.01 || this.controller.isGrounded)) {
      this.letGo();
      return;
    }
    const next = Math.max(
      0,
      Math.min(ladder.length - LADDER_TOP_MARGIN, along + input.moveY * s.ladderSpeed * dt)
    );
    const target = ladderFeet(ladder, next, this.ladderStandOff(ladder));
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

  private letGo() {
    this.state = 'locomotion';
    this._ledge = null;
    this._ladder = null;
    this._vy = 0;
    this._regrab = s.regrabDelay;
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
