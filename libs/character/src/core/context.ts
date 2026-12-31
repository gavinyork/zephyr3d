import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { CharacterController, Collider, PhysicsQueryHit, SceneNode } from '@zephyr3d/scene';
import type { CharacterBody } from './body';
import { levelDirection } from './body';
import type { ObstacleScanOptions, ScanResult } from './scan';
import { scanObstacle } from './scan';

/**
 * What a character is asked to do, by a player or by the script of an enemy.
 *
 * @public
 */
export interface MoveIntent {
  /** Where to, level, in world space; up to 1 long. */
  direction: Vector3;
  /** On a wall: to the right along it, -1 to 1. */
  side: number;
  /** On a wall: up it, -1 to 1. */
  up: number;
  /** Whether a jump was asked for since the last step. */
  jump: boolean;
  /** Whether it is to climb down or to let go, asked for since the last step. */
  drop: boolean;
}

/**
 * What can start a move: `'jump'` when a jump is asked for, `'touch'` when the character is made to go
 * towards the wall, and `'up'` when it is made to go up while it is climbing.
 *
 * @public
 */
export type MoveTrigger = 'jump' | 'touch' | 'up';

/**
 * How far to look for a wall, and for what is behind it.
 *
 * @public
 */
export interface AheadOptions extends Pick<ObstacleScanOptions, 'reach' | 'inset' | 'maxDepth' | 'maxDrop'> {
  /** Whether to look past what the character holds on to, as at the top of a ladder. Default false. */
  pastGrip?: boolean;
}

/** What {@link CharacterMoves} tells its context. @internal */
export interface ContextRules {
  climbable: (hit: PhysicsQueryHit) => boolean;
  /** Cosine of how far off the direction asked for a wall may face */
  facing: number;
  reach: number;
}

const NO_INTENT: MoveIntent = { direction: Vector3.zero(), side: 0, up: 0, jump: false, drop: false };

/**
 * What a {@link CharacterMove} knows about the character, and how it moves it.
 *
 * @public
 */
export class MoveContext {
  /** The node of the character, whose origin is at its feet. */
  readonly node: SceneNode;
  readonly controller: CharacterController;
  /** Its size and the world it is in. */
  body: CharacterBody;
  /** What it is asked to do. */
  intent: Readonly<MoveIntent>;
  /** Where its feet are in the simulation. */
  readonly feet: Vector3;
  /** Which way it looks, level: set by a move, for the script that turns the character. */
  readonly facing: Vector3;
  /**
   * How fast it goes. When a move is looked for, that is as its script had it go. A move that ends
   * leaves the speed here that the character goes on with; it is zero otherwise.
   */
  readonly velocity: Vector3;
  /** Name of the move that is under way, or null. */
  active: string | null;
  /** Whether it stands on the ground. */
  grounded: boolean;
  /** Whether a jump was asked for lately and not taken yet. */
  jump: boolean;
  /** Seconds for which the character takes hold of nothing after a move ends, unless it jumps. */
  rest: number;
  /** @internal */
  _lastScan: ScanResult | null;
  private readonly _rules: ContextRules;
  private readonly _scans: Map<string, ScanResult>;
  /** Which way what it holds on to was turned when it took hold of it */
  private readonly _gripFrom: Quaternion;
  constructor(node: SceneNode, controller: CharacterController, body: CharacterBody, rules: ContextRules) {
    this.node = node;
    this.controller = controller;
    this.body = body;
    this.intent = NO_INTENT;
    this.feet = new Vector3();
    this.facing = new Vector3(0, 0, 1);
    this.velocity = new Vector3();
    this.active = null;
    this.grounded = false;
    this.jump = false;
    this.rest = 0;
    this._lastScan = null;
    this._rules = rules;
    this._scans = new Map();
    this._gripFrom = new Quaternion();
  }
  /** `'ground'` or `'air'`, or the name of the move under way. */
  get situation(): string {
    return this.active ?? (this.grounded ? 'ground' : 'air');
  }
  /** Whether one of these is asked for. */
  isAsked(triggers: readonly MoveTrigger[]) {
    const { direction, up } = this.intent;
    return triggers.some((trigger) =>
      trigger === 'jump' ? this.jump : trigger === 'up' ? up > 0.5 : direction.magnitudeSq > 0.01
    );
  }
  /** Whether something may be climbed, by the rules of the game. */
  isClimbable(hit: PhysicsQueryHit) {
    return hit.collider === this.controller.grip || this._rules.climbable(hit);
  }
  /**
   * Looks for a wall whose top is between two heights above the feet: where the character is asked to go
   * and where it is going, or in front of it while it is climbing.
   *
   * @remarks
   * Looks once in each step, however many moves ask for the same.
   */
  scanAhead(minHeight: number, maxHeight: number, options: AheadOptions = {}): ScanResult {
    const { reach = this._rules.reach, inset, maxDepth, maxDrop, pastGrip } = options;
    const key = [minHeight, maxHeight, reach, inset, maxDepth, maxDrop, pastGrip].join();
    let result = this._scans.get(key);
    if (!result) {
      const climbable = (hit: PhysicsQueryHit) => this.isClimbable(hit);
      result = this._scan(pastGrip ? this.getBodyPastGrip() : this.body, {
        minHeight,
        maxHeight,
        reach,
        inset,
        maxDepth,
        maxDrop,
        climbable
      });
      this._scans.set(key, result);
      if (result.found || result.at || !this._lastScan) {
        this._lastScan = result;
      }
    }
    return result;
  }
  /** The body of the character, for which what it holds on to is not there. */
  getBodyPastGrip(): CharacterBody {
    const grip = this.controller.grip?.node?.physics;
    return grip ? { ...this.body, exclude: [...this.body.exclude, grip] } : this.body;
  }
  /**
   * Has the character hold on to something, and go along with it when it moves, or null to stand on its
   * own feet.
   */
  hold(collider: Collider | null) {
    this.controller.grip = collider;
    if (collider) {
      this._gripFrom.set(this._gripRotation());
    }
  }
  /** Turns a vector as far as what the character holds on to has turned since it took hold of it. */
  turnWithGrip(v: Vector3): Vector3 {
    if (!this.controller.grip?.node) {
      return v.clone();
    }
    const turn = Quaternion.multiply(
      this._gripRotation(),
      Quaternion.conjugate(this._gripFrom, new Quaternion()),
      new Quaternion()
    );
    // It stays upright
    const angle = 2 * Math.atan2(turn.y, turn.w);
    return Quaternion.fromAxisAngle(Vector3.axisPY(), angle).transform(v, new Vector3());
  }
  /** Moves the character, through whatever is in the way: the move has made sure that nothing is. */
  moveBy(displacement: Vector3) {
    this.controller.moveThrough(displacement);
    this.feet.addBy(displacement);
  }
  /** Moves the feet somewhere, through whatever is in the way. */
  moveTo(feet: Vector3) {
    this.moveBy(Vector3.sub(feet, this.feet, new Vector3()));
  }
  /** Has the character let go and stand on the ground right below it, if there is any. */
  land() {
    this.controller.grip = null;
    this.controller.move(new Vector3(0, -0.01, 0));
    this.controller.getPosition(this.feet);
  }
  /** Before each step. @internal */
  _begin(body: CharacterBody, intent: Readonly<MoveIntent>) {
    this.body = body;
    this.intent = intent;
    this.controller.getPosition(this.feet);
    this.grounded = !this.active && this.controller.isGrounded;
    this._scans.clear();
    this._lastScan = null;
  }
  private _scan(body: CharacterBody, options: ObstacleScanOptions): ScanResult {
    if (this.active) {
      return scanObstacle(body, this.feet, this.facing, options);
    }
    const asked = levelDirection(this.intent.direction);
    let first: ScanResult | null = null;
    if (asked.magnitudeSq > 0) {
      const tried: Vector3[] = [];
      for (const way of [asked, levelDirection(this.velocity)]) {
        if (way.magnitudeSq === 0 || tried.some((other) => Vector3.dot(other, way) > 0.99)) {
          continue;
        }
        tried.push(way);
        const result = scanObstacle(body, this.feet, way, options);
        if (result.found && -Vector3.dot(result.found.normal, asked) >= this._rules.facing) {
          return result;
        }
        first ??= result.found ? { found: null, failure: 'nothing', at: result.found.front } : result;
      }
    }
    return first ?? { found: null, failure: 'nothing', at: null };
  }
  private _gripRotation() {
    const rotation = new Quaternion();
    this.controller.grip?.node?.worldMatrix.decompose(new Vector3(), rotation, new Vector3());
    return rotation;
  }
}
