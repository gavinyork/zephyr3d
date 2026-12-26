import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { Climber } from './climb/climber';

const GRAVITY = 9.81;
/** A jump pressed up to this long before the character lands is taken when it does, seconds */
const JUMP_BUFFER = 0.2;

/** Walking and jumping, tunable from the panel; lengths in meters, times in seconds */
export const walkSettings = {
  walkSpeed: 4,
  jumpSpeed: 4
};

export type WalkSettings = typeof walkSettings;

/** Input of one fixed step. */
export interface WalkInput {
  /** Movement input, -1 to 1: right, and forward */
  moveX: number;
  moveY: number;
  /** Level world direction the movement input points in, as seen from the camera; zero without input */
  wish: Vector3;
  /** Jump pressed since the last step */
  jump: boolean;
}

function level(v: Vector3) {
  const out = new Vector3(v.x, 0, v.z);
  return out.magnitudeSq > 1e-8 ? out.inplaceNormalize() : out;
}

/**
 * Moves the character on foot: walks where the input points, jumps and falls; and on the way asks
 * the climber whether to start climbing, which then moves the character until it lets go.
 */
export class Walker {
  readonly climber: Climber;
  readonly settings: WalkSettings;
  /** Level direction the character faces */
  readonly facing: Vector3;
  /** Walking speed asked for in the last step, m/s */
  walkRate: number;
  /** Jumps taken from the ground so far; a change tells a jump has started */
  jumps: number;
  private _vy: number;
  /** Time left for a jump pressed in the air to be taken on landing */
  private _jumpBuffer: number;
  private readonly _launch: Vector3;
  private readonly _exit: Vector3;

  constructor(climber: Climber, settings: WalkSettings = walkSettings) {
    this.climber = climber;
    this.settings = settings;
    this.facing = new Vector3(0, 0, -1);
    this.walkRate = 0;
    this.jumps = 0;
    this._vy = 0;
    this._jumpBuffer = 0;
    this._launch = new Vector3();
    this._exit = new Vector3();
  }
  /** Vertical speed the character is moved with, walking or in the air, m/s */
  get verticalSpeed() {
    return this._vy;
  }
  /** Puts the character at `feet` at once, as from a respawn. */
  teleport(feet: Vector3) {
    this.climber.reset();
    this.climber.node.position.set(feet);
    this._vy = 0;
    this._jumpBuffer = 0;
    this._launch.setXYZ(0, 0, 0);
  }
  fixedUpdate(dt: number, input: WalkInput) {
    const climber = this.climber;
    this.walkRate = 0;
    if (input.jump) {
      this._jumpBuffer = JUMP_BUFFER;
    }
    // Climbing takes only a jump pressed now: an earlier one would jump straight off a ladder
    const climbing = climber.fixedUpdate(dt, input);
    if (climbing) {
      this._jumpBuffer = 0;
    } else {
      this.walk(dt, input);
    }
    if (climbing || climber.active) {
      this.facing.set(climber.facing);
    }
    climber.node.rotation = Quaternion.fromAxisAngle(
      Vector3.axisPY(),
      Math.atan2(-this.facing.x, -this.facing.z)
    );
  }

  private walk(dt: number, input: WalkInput) {
    const s = this.settings;
    const climber = this.climber;
    const controller = climber.controller;
    if (climber.takeExit(this._exit)) {
      this._launch.setXYZ(this._exit.x, 0, this._exit.z);
      this._vy = this._exit.y;
    }
    const feet = climber.feet();
    const hasInput = input.wish.magnitudeSq > 0.01;
    if (hasInput) {
      this.facing.set(level(input.wish));
      if (climber.tryLadder(feet, input.wish)) {
        return;
      }
    }
    if (controller.isGrounded) {
      this._launch.setXYZ(0, 0, 0);
      this._vy = -1;
      this.walkRate = Math.min(1, input.wish.magnitude) * s.walkSpeed;
      if (this._jumpBuffer > 0) {
        this._jumpBuffer = 0;
        // Jumping toward a ledge climbs onto it or grabs it; otherwise it is a jump
        if (hasInput && climber.tryFromGround(feet, this.facing)) {
          return;
        }
        this._vy = s.jumpSpeed;
        this.jumps++;
      }
    } else {
      this._vy -= GRAVITY * dt;
      this._jumpBuffer = Math.max(0, this._jumpBuffer - dt);
      // A ledge in front of the hands is grabbed, a lower one climbed onto
      if (hasInput && climber.tryCatch(feet, this.facing)) {
        return;
      }
    }
    controller.move(
      new Vector3(
        (input.wish.x * s.walkSpeed + this._launch.x) * dt,
        this._vy * dt,
        (input.wish.z * s.walkSpeed + this._launch.z) * dt
      )
    );
  }
}
