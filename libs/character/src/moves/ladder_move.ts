import { Vector3 } from '@zephyr3d/base';
import type { CharacterMove, MoveContext, PathLeg } from '../core';
import { castBody, fits, isWalkable, isWayClear, levelDirection, offsetBy, PathFollower } from '../core';
import type { Ladder } from './ladder';
import { getLadders } from './ladder';

const DOWN = new Vector3(0, -1, 0);

/**
 * Settings of {@link LadderMove}; lengths are for a character about 1.8 high.
 *
 * @public
 */
export interface LadderMoveOptions {
  /** How fast it climbs, per second. Default 1.5. */
  speed?: number;
  /** How far below the top the feet stop: where the hands are then, above the feet. Default 0.9. */
  top?: number;
  /** How near it has to be to get onto it. Default 0.4. */
  reach?: number;
  /** Seconds it takes to get onto it from below, and from above. Default 0.15 and 0.7. */
  grabTime?: number;
  climbDownTime?: number;
  /** How fast it jumps off backwards, and up, per second. Default 3 and 3.5. */
  jumpBack?: number;
  jumpUp?: number;
  /** What else it starts from: names of other moves. */
  from?: readonly string[];
}

/** What {@link LadderMove} has found: a ladder, from which side, how far up it, and the way there. @public */
export interface LadderAttempt {
  ladder: Ladder;
  side: 1 | -1;
  /** How far up the ladder the feet are. */
  along: number;
  legs: PathLeg[];
}

/**
 * Climbs a {@link Ladder}.
 *
 * @remarks
 * Gets onto it when made to go towards it, and from its top when asked to drop there. Jumps off
 * backwards. Getting off at the top is up to other moves, such as {@link ObstacleMove}.
 *
 * @public
 */
export class LadderMove implements CharacterMove<LadderAttempt> {
  readonly name: string = 'ladder';
  readonly from: readonly (string | null)[];
  readonly options: Required<LadderMoveOptions>;
  private _attempt: LadderAttempt | null;
  private _path: PathFollower | null;
  private _speed: number;
  /** The one it let itself drop from: not taken hold of again on the way down */
  private _dropped: Ladder | null;
  constructor(options: LadderMoveOptions = {}) {
    this.options = {
      speed: 1.5,
      top: 0.9,
      reach: 0.4,
      grabTime: 0.15,
      climbDownTime: 0.7,
      jumpBack: 3,
      jumpUp: 3.5,
      from: [],
      ...options
    };
    this.from = [null, ...this.options.from];
    this._attempt = null;
    this._path = null;
    this._speed = 0;
    this._dropped = null;
  }
  /** What it is on, or null. */
  get ladder(): Ladder | null {
    return this._attempt?.ladder ?? null;
  }
  /** How fast it goes up the ladder, per second. */
  get speed() {
    return this._speed;
  }
  find(context: MoveContext): LadderAttempt | null {
    const asked = levelDirection(context.intent.direction);
    const isDown = context.grounded && context.intent.drop;
    if (context.grounded) {
      this._dropped = null;
    }
    if (asked.magnitudeSq === 0 && !isDown) {
      return null;
    }
    for (const ladder of getLadders(context.node)) {
      const found = isDown ? this.findFromTop(context, ladder) : this.findFromFoot(context, ladder, asked);
      if (found && ladder !== this._dropped) {
        return found;
      }
    }
    return null;
  }
  start(context: MoveContext, found: LadderAttempt) {
    this._attempt = found;
    this._path = new PathFollower(context.feet, found.legs);
    context.hold(found.ladder.node!.physics?.colliders.find((collider) => !collider.isTrigger) ?? null);
  }
  step(context: MoveContext, dt: number): 'running' | 'done' {
    const attempt = this._attempt!;
    const { ladder, side } = attempt;
    this._speed = 0;
    if (!ladder.isThere) {
      return 'done';
    }
    const { up: axis, face } = ladder.getFrame(side);
    const back = levelDirection(face);
    context.facing.set(Vector3.scale(back, -1));
    if (!this._path!.done) {
      context.moveBy(context.turnWithGrip(this._path!.advance(dt)));
      return 'running';
    }
    const { up, jump, drop } = context.intent;
    if (jump || drop) {
      context.rest = 0.4;
      context.velocity.set(context.controller.groundVelocity);
      if (jump) {
        context.velocity.addBy(Vector3.scale(back, this.options.jumpBack));
        context.velocity.y += this.options.jumpUp;
      } else {
        this._dropped = ladder;
      }
      return 'done';
    }
    if (Math.abs(up) <= 0.3) {
      return 'running';
    }
    const { speed } = this.options;
    const next = Math.max(0, Math.min(this.getStop(context, ladder, side), attempt.along + up * speed * dt));
    const way = next - attempt.along;
    if (up < 0) {
      const { body, feet } = context;
      // Onto the ground, or off a ladder that ends above it
      const ground = castBody(body, feet, DOWN, -way + 3 * body.skinWidth, 0.01);
      if ((ground && !ground.object.character && isWalkable(body, ground.normal)) || next <= 0) {
        context.land();
        context.rest = 0.4;
        return 'done';
      }
    }
    // Not into who is on it further up or down
    if (way !== 0 && fits(context.body, offsetBy(context.feet, axis, way))) {
      context.moveBy(Vector3.scale(axis, way));
      attempt.along = next;
      this._speed = way / dt;
    }
    return 'running';
  }
  canEnd() {
    return this._path!.done;
  }
  stop() {
    this._attempt = null;
    this._path = null;
    this._speed = 0;
  }
  /** Getting onto a ladder in front of the character, not above where the feet stop on it. */
  protected findFromFoot(context: MoveContext, ladder: Ladder, asked: Vector3): LadderAttempt | null {
    const { feet, body } = context;
    const side = this.getSide(ladder, feet);
    const { foot, up, face } = ladder.getFrame(side);
    if (Vector3.dot(asked, levelDirection(face)) > -0.5) {
      return null;
    }
    const along = Vector3.dot(Vector3.sub(feet, foot, new Vector3()), up);
    const stop = this.getStop(context, ladder, side);
    if (along > stop + 0.1 || along < -0.5) {
      return null;
    }
    const at = Math.max(0, Math.min(stop, along));
    const to = this.getFeet(context, ladder, side, at);
    const gap = Vector3.sub(feet, to, new Vector3());
    const away = Vector3.dot(gap, levelDirection(face));
    const beside = Math.abs(Vector3.dot(gap, Vector3.cross(up, face, new Vector3())));
    if (away > this.options.reach || away < -body.radius || beside > ladder.width / 2 + 0.15) {
      return null;
    }
    return isWayClear(body, [feet, to]) && fits(body, to)
      ? { ladder, side, along: at, legs: [{ to, seconds: this.options.grabTime }] }
      : null;
  }
  /** Climbing down a ladder from its top. */
  protected findFromTop(context: MoveContext, ladder: Ladder): LadderAttempt | null {
    const { feet, body } = context;
    // Around the ladder, where it goes on up above the ground at its top
    const { physics } = ladder.node!;
    const past = physics ? { ...body, exclude: [...body.exclude, physics] } : body;
    for (const side of ladder.twoSided ? ([1, -1] as const) : ([1] as const)) {
      const { foot, up, length } = ladder.getFrame(side);
      const level = Vector3.dot(Vector3.sub(feet, foot, new Vector3()), up);
      const stop = this.getStop(context, ladder, side);
      const at = offsetBy(foot, up, Math.min(level, length));
      if (level < stop - 0.4 || level > length + 0.4 || Math.hypot(feet.x - at.x, feet.z - at.z) > 1) {
        continue;
      }
      const along = Math.min(stop, Math.max(0, level));
      const to = this.getFeet(context, ladder, side, along);
      const out = new Vector3(to.x, feet.y, to.z);
      if (isWayClear(past, [feet, out, to]) && fits(body, to)) {
        const seconds = this.options.climbDownTime / 2;
        const legs = [out, to].map((point) => ({ to: point, seconds, eased: true }));
        return { ladder, side, along, legs };
      }
    }
    return null;
  }
  /** Where the feet are some way up a ladder: in front of it, so that the upright capsule clears it. */
  protected getFeet(context: MoveContext, ladder: Ladder, side: 1 | -1, along: number) {
    const { foot, up, face } = ladder.getFrame(side);
    return offsetBy(offsetBy(foot, up, along), face, this.getStandOff(context, ladder, face.y));
  }
  /** How far up a ladder the feet get. */
  protected getStop(context: MoveContext, ladder: Ladder, side: 1 | -1) {
    const { up, face, length } = ladder.getFrame(side);
    const below = this.options.top + face.y * this.getStandOff(context, ladder, face.y);
    return Math.max(0, length - below / Math.max(up.y, 0.1));
  }
  private getStandOff({ body }: MoveContext, ladder: Ladder, lean: number) {
    const { radius, height, skinWidth } = body;
    // One that leans over touches the capsule at its top, one that leans away at its foot
    return ladder.thickness / 2 + skinWidth + radius - Math.min(radius * lean, (height - radius) * lean);
  }
  private getSide(ladder: Ladder, point: Vector3): 1 | -1 {
    const { foot, face } = ladder.getFrame();
    return ladder.twoSided && Vector3.dot(Vector3.sub(point, foot, new Vector3()), face) < 0 ? -1 : 1;
  }
}
