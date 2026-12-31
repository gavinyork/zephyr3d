import { Vector3 } from '@zephyr3d/base';
import type { PhysicsQueryHit } from '@zephyr3d/scene';
import type { CharacterMove, Ledge, MoveContext, PathLeg } from '../core';
import {
  getHangDrop,
  getHangPose,
  isWayClear,
  levelDirection,
  offsetBy,
  PathFollower,
  scanLedge,
  scanLedgeBelow
} from '../core';

/**
 * Settings of {@link HangMove}; lengths are for a character about 1.8 high.
 *
 * @public
 */
export interface HangMoveOptions {
  /** How far below the ledge the feet are: where the hands are, above the feet. Default 2.2. */
  drop?: number;
  /** Lowest and highest ledge it jumps up to from the ground. Default `[1.3, 2.3]`. */
  ground?: readonly [number, number];
  /** How far below and above its hands a ledge may be for it to be caught in the air. Default `[0.15, 0.25]`. */
  catch?: readonly [number, number];
  /** How deep it has to go down behind an edge for it to climb down there. Default 1.2. */
  minDrop?: number;
  /** How fast it goes along the ledge, per second. Default 1; 0 for not at all. */
  speed?: number;
  /** How much higher or lower, nearer or further back the ledge may go on. Default 0.15. */
  maxStep?: number;
  /** How far the wall may turn from one place to the next, in degrees. Default 30. */
  maxTurn?: number;
  /** Widest gap in the ledge that it gets across. Default 0.2. */
  maxGap?: number;
  /** Seconds it takes to get to the ledge, and to climb down to it from above. Default 0.12 and 0.6. */
  grabTime?: number;
  climbDownTime?: number;
  /** Seconds it hangs there at least before it climbs on, so that there is time to let go of the key. Default 0.2. */
  settleTime?: number;
  /** What else it starts from: names of other moves, from which it is reached by going up. */
  from?: readonly string[];
}

/** What {@link HangMove} has found: a ledge, how far below it the feet will be, and the way there. @public */
export interface HangAttempt {
  ledge: Ledge;
  drop: number;
  legs: PathLeg[];
}

/**
 * Hangs from ledges by the hands, and goes along them.
 *
 * @remarks
 * Grabs a ledge when jumping up to it or flying past, and climbs down from an edge when asked to drop.
 * Asked to drop while hanging, or to go down, it lets go. Going up from there is up to other moves, such
 * as {@link ObstacleMove}.
 *
 * @public
 */
export class HangMove implements CharacterMove<HangAttempt> {
  readonly name: string = 'hang';
  readonly from: readonly (string | null)[];
  readonly options: Required<HangMoveOptions>;
  private _attempt: HangAttempt | null;
  private _path: PathFollower | null;
  private _speed: number;
  /** How far the feet are from the face of the wall */
  private _away: number;
  /** For how long it has been there */
  private _settled: number;
  /** Whether going down has not been asked for since it took hold: only then does that let go */
  private _isArmed: boolean;
  /** Where in the world it was last asked to go while going along, zero when it was not */
  private readonly _heading: Vector3;
  constructor(options: HangMoveOptions = {}) {
    this.options = {
      drop: 2.2,
      ground: [1.3, 2.3],
      catch: [0.15, 0.25],
      minDrop: 1.2,
      speed: 1,
      maxStep: 0.15,
      maxTurn: 30,
      maxGap: 0.2,
      grabTime: 0.12,
      climbDownTime: 0.6,
      settleTime: 0.2,
      from: [],
      ...options
    };
    this.from = [null, ...this.options.from];
    this._attempt = null;
    this._path = null;
    this._speed = 0;
    this._away = 0;
    this._settled = 0;
    this._isArmed = false;
    this._heading = new Vector3();
  }
  /** What it hangs from, or null. */
  get ledge(): Ledge | null {
    return this._attempt?.ledge ?? null;
  }
  /** How fast it goes along the ledge, to the right, per second. */
  get speed() {
    return this._speed;
  }
  find(context: MoveContext): HangAttempt | null {
    const { grounded, intent, body } = context;
    const { drop, ground } = this.options;
    if (grounded && intent.drop) {
      return this.findBelow(context);
    }
    if (!context.isAsked([grounded ? 'jump' : context.active ? 'up' : 'touch'])) {
      return null;
    }
    const [below, above] = this.options.catch;
    const [min, max] = grounded ? ground : [drop - below, drop + above];
    const ledge = context.scanAhead(min, max).found;
    if (!ledge) {
      return null;
    }
    // Standing, or falling past with ground right below, the feet are on that
    const far = grounded ? Math.min(drop, ledge.height) : getHangDrop(body, ledge, drop);
    const feet = getHangPose(body, ledge, far);
    if (!feet || !isWayClear(body, [context.feet, feet])) {
      return null;
    }
    return { ledge, drop: far, legs: [{ to: feet, seconds: this.options.grabTime }] };
  }
  start(context: MoveContext, found: HangAttempt) {
    this._attempt = found;
    this._path = new PathFollower(context.feet, found.legs);
    this._isArmed = false;
    this._heading.setXYZ(0, 0, 0);
    this._settled = 0;
    const { front, normal } = found.ledge;
    this._away = Vector3.dot(Vector3.sub(found.legs[found.legs.length - 1].to, front, new Vector3()), normal);
    context.hold(found.ledge.collider);
  }
  step(context: MoveContext, dt: number): 'running' | 'done' {
    const attempt = this._attempt!;
    const path = this._path!;
    const { side, up, drop } = context.intent;
    this._speed = 0;
    context.facing.set(context.turnWithGrip(Vector3.scale(attempt.ledge.normal, -1)));
    this._isArmed ||= up > -0.5;
    if (!path.done) {
      context.moveBy(context.turnWithGrip(path.advance(dt)));
      return 'running';
    }
    this._settled += dt;
    const { feet, facing } = context;
    const right = new Vector3(-facing.z, 0, facing.x);
    // Around a corner the way it goes along turns into one away from the wall: that is no wish to let go
    const heading = Vector3.combine(facing, right, up, side, new Vector3());
    const isSame = Vector3.dot(heading, this._heading) > 0.86 * heading.magnitude * this._heading.magnitude;
    if (drop || (this._isArmed && up < -0.5 && !isSame)) {
      return this.letGo(context);
    }
    if (up >= -0.5) {
      this._heading.set(Math.abs(side) > 0.3 ? heading : Vector3.zero());
    }
    // Along the ledge, but only to where it can hold on
    const way = Math.abs(side) > 0.3 ? side * this.options.speed : 0;
    const next = way !== 0 ? this.look(context, feet, facing, Vector3.scale(right, way * dt)) : null;
    const ahead = next && Vector3.scale(next.ledge.normal, -1);
    if (ahead && this.look(context, next.feet, ahead)) {
      this._speed = way;
      attempt.ledge = next.ledge;
      context.hold(next.ledge.collider);
      facing.set(ahead);
      context.moveTo(next.feet);
    } else if (!this.look(context, feet, facing)) {
      return this.letGo(context);
    }
    return 'running';
  }
  canEnd() {
    return this._settled >= this.options.settleTime;
  }
  stop() {
    this._attempt = null;
    this._path = null;
    this._speed = 0;
  }
  /** The edge the character stands at, and the way down to hang from it. */
  protected findBelow(context: MoveContext): HangAttempt | null {
    const { body, feet, intent, velocity } = context;
    const asked = levelDirection(intent.direction);
    const way = asked.magnitudeSq > 0 ? asked : levelDirection(velocity);
    if (way.magnitudeSq === 0) {
      return null;
    }
    const { minDrop, climbDownTime } = this.options;
    const ledge = scanLedgeBelow(body, feet, way, {
      minDrop,
      climbable: (hit) => context.isClimbable(hit)
    }).found;
    if (!ledge) {
      return null;
    }
    const drop = getHangDrop(body, ledge, this.options.drop);
    const to = getHangPose(body, ledge, drop);
    if (!to) {
      return null;
    }
    const out = new Vector3(to.x, feet.y, to.z);
    if (!isWayClear(body, [feet, out, to])) {
      return null;
    }
    return {
      ledge,
      drop,
      legs: [
        { to: out, seconds: climbDownTime * 0.4, eased: true },
        { to, seconds: climbDownTime * 0.6, eased: true }
      ]
    };
  }
  /**
   * The ledge in front of a place, or where a step takes it, and where the feet are there.
   *
   * @param step - Where it is to go, or nothing to hold on where it is. It holds on a bit further than it
   *   goes, so that it is not lost where it just got to.
   */
  protected look(context: MoveContext, from: Vector3, facing: Vector3, step?: Vector3) {
    const { body } = context;
    const feet = step ? Vector3.add(from, step, new Vector3()) : from;
    const { drop } = this._attempt!;
    const { maxStep, maxTurn, maxGap } = this.options;
    const band = maxStep + (step ? 0 : 0.05);
    const facingIt = Math.cos(((maxTurn + (step ? 0 : 10)) * Math.PI) / 180);
    const options = {
      minHeight: drop - band,
      maxHeight: drop + band,
      // Where the fingers are, on the top of a thin wall too
      inset: 0.04,
      climbable: (hit: PhysicsQueryHit) => context.isClimbable(hit)
    };
    // Around what sticks out a bit, but not around a pillar, or somebody else
    const maxAway = this._away - body.radius - body.skinWidth + maxStep;
    // Right ahead, or as far beside as gets it across a gap, and beyond the end of a wall
    for (const radius of [0.03, maxGap / 2 + (step ? 0 : 0.02)]) {
      const { found } = scanLedge({ ...body, radius }, feet, facing, options);
      if (!found || Vector3.dot(found.normal, facing) > -facingIt) {
        continue;
      }
      // What was met may be the end of the wall, a bit to a side: only nearer or further, not back there
      const off = Vector3.sub(feet, found.front, new Vector3());
      if (!step) {
        return { ledge: found, feet };
      }
      if (Vector3.dot(off, levelDirection(step)) > maxGap / 2 - 0.02) {
        continue;
      }
      const along = new Vector3(-found.normal.z, 0, found.normal.x);
      const front = offsetBy(found.front, along, Vector3.dot(off, along));
      const to = getHangPose(body, { ...found, front }, drop, maxAway);
      if (to) {
        return { ledge: found, feet: to };
      }
    }
    return null;
  }
  private letGo(context: MoveContext): 'done' {
    context.rest = 0.4;
    // With the speed of the wall
    context.velocity.set(context.controller.groundVelocity);
    return 'done';
  }
}
