import { Observable, Vector3 } from '@zephyr3d/base';
import type { CharacterController, PhysicsQueryHit, SceneNode } from '@zephyr3d/scene';
import { getCharacterBody } from './body';
import type { MoveIntent } from './context';
import { MoveContext } from './context';
import type { ScanResult } from './scan';

/**
 * Something that takes a character over for a while, such as climbing onto a wall.
 *
 * @remarks
 * Moves know nothing of each other. One takes over from another by naming it in {@link
 * CharacterMove.from}: climbing onto a wall does so from hanging, and a move of a game does so from
 * those that come with the package.
 *
 * @typeParam T - What a move finds when it looks whether it can start.
 *
 * @public
 */
export interface CharacterMove<T = any> {
  /** Unlike that of any other move of the character. */
  readonly name: string;
  /**
   * What it can start from: names of other moves, and null for a character on its feet or in the air.
   * Default: `[null]`.
   */
  readonly from?: readonly (string | null)[];
  /**
   * Looks whether it can start now, and changes nothing. Called in every step in which it might.
   *
   * @returns What {@link CharacterMove.start} needs, or null.
   */
  find(context: MoveContext): T | null;
  /** Starts, with what was just found. The first step follows at once, with the jump that started it used up. */
  start(context: MoveContext, found: T): void;
  /**
   * Moves the character for a step of the simulation.
   *
   * @returns `'done'` when this was the last one. The character goes on with the speed that is left in
   *   {@link MoveContext.velocity}, zero if nothing is.
   */
  step(context: MoveContext, dt: number): 'running' | 'done';
  /**
   * Whether another move may take over yet, such as not before the hands have got hold of a ledge.
   * Default: at any time.
   */
  canEnd?(context: MoveContext): boolean;
  /** After the last step, and when it is broken off or another move takes over. */
  stop?(context: MoveContext): void;
}

/**
 * Settings of {@link CharacterMoves}.
 *
 * @public
 */
export interface CharacterMovesOptions {
  /** What the character can do. Of those that can start, the first one does. */
  moves: readonly CharacterMove[];
  /**
   * Collision layers of what can be climbed, bit `1 << layer` set for each. Default: all. Bodies moved
   * by the physics and other characters are never climbed.
   */
  climbableLayers?: number;
  /** Has the last word on whether something can be climbed, such as only walls that are marked. */
  climbable?: (hit: PhysicsQueryHit) => boolean;
  /**
   * Has the last word on whether a move starts, such as not without stamina or not with a heavy load.
   *
   * @param found - What the move has found, see {@link CharacterMove.find}.
   */
  allow?: (move: CharacterMove, found: any, context: MoveContext) => boolean;
  /** How far in front of the character walls are reached for. Default 0.45. */
  reach?: number;
  /** How far off the direction the character is asked to go a wall may face, in degrees. Default 45. */
  maxAngle?: number;
  /** For how many seconds a jump asked for too early is remembered. Default 0.2. */
  jumpMemory?: number;
}

/**
 * Events of {@link CharacterMoves}: a move starts, or ends, also when another one takes over.
 *
 * @public
 */
export type CharacterMovesEventMap = {
  start: [move: CharacterMove];
  end: [move: CharacterMove];
};

/**
 * Lets moves such as climbing take a character over, one at a time.
 *
 * @remarks
 * Walking, running and jumping are left to the script of the game, which asks in every step whether a
 * move has the character now:
 *
 * ```ts
 * const moves = new CharacterMoves(node, {
 *   moves: [new ObstacleMove(), new HangMove(), new LadderMove()]
 * });
 *
 * onFixedUpdate(dt: number) {
 *   if (moves.update(dt, { direction, side, up, jump, drop }, this.velocity)) {
 *     return;
 *   }
 *   // Walk, run and jump, from this.velocity on
 * }
 * ```
 *
 * The node needs a {@link @zephyr3d/scene!CharacterController}. It is moved but not turned: a script
 * does that, by {@link CharacterMoves.facing} while a move is under way.
 *
 * @public
 */
export class CharacterMoves extends Observable<CharacterMovesEventMap> {
  readonly node: SceneNode;
  /** What the character can do. Of those that can start, the first one does. */
  moves: readonly CharacterMove[];
  /** Has the last word on whether a move starts, see {@link CharacterMovesOptions.allow}. */
  allow: CharacterMovesOptions['allow'];
  private readonly _controller: CharacterController;
  private readonly _context: MoveContext;
  private readonly _jumpMemory: number;
  private _active: CharacterMove | null;
  private _jumpLeft: number;
  private _restLeft: number;
  constructor(node: SceneNode, options: CharacterMovesOptions) {
    super();
    const controller = node.physics?.character;
    const body = getCharacterBody(node);
    if (!controller || !body) {
      throw new Error('CharacterMoves: the node needs a character controller, a scene and physics');
    }
    const { climbableLayers = 0xffff, climbable, maxAngle = 45, reach = 0.45 } = options;
    this.node = node;
    this.moves = options.moves;
    this.allow = options.allow;
    this._controller = controller;
    this._jumpMemory = options.jumpMemory ?? 0.2;
    this._context = new MoveContext(node, controller, body, {
      climbable: (hit) =>
        hit.body?.motionType !== 'dynamic' &&
        !hit.object.character &&
        ((1 << hit.collider.layer) & climbableLayers) !== 0 &&
        (climbable?.(hit) ?? true),
      facing: Math.cos((maxAngle * Math.PI) / 180),
      reach
    });
    this._active = null;
    this._jumpLeft = 0;
    this._restLeft = 0;
  }
  /** The move that has the character now, or null. */
  get active(): CharacterMove | null {
    return this._active;
  }
  /** Which way the character looks while a move has it: level, a unit vector. */
  get facing(): Readonly<Vector3> {
    return this._context.facing;
  }
  /** What was found in front of the character in the last step, or why nothing was: for tools. */
  get lastScan(): ScanResult | null {
    return this._context._lastScan;
  }
  /**
   * Lets a move have the character for this step, if one has it already or can start. To be called in
   * every step of the simulation, before the character is moved otherwise.
   *
   * @param dt - Length of the step in seconds.
   * @param intent - What the character is asked to do; what is left out is not asked for.
   * @param velocity - How fast it goes, per second. When a move ends, it is set to what the character
   *   goes on with; it is zero before that.
   * @returns Whether a move had the character, which is then not to be moved otherwise in this step.
   */
  update(dt: number, intent: Partial<MoveIntent>, velocity: Vector3): boolean {
    const context = this._context;
    if (!this._begin(intent)) {
      return false;
    }
    this._jumpLeft = context.intent.jump ? this._jumpMemory : Math.max(0, this._jumpLeft - dt);
    this._restLeft = Math.max(0, this._restLeft - dt);
    const next = this._find(velocity);
    if (next) {
      this._end();
      // What started it is used up: a jump does not make it jump off at once
      this._jumpLeft = 0;
      context.jump = false;
      context.intent = { ...context.intent, jump: false, drop: false };
      this._active = next.move;
      context.active = next.move.name;
      next.move.start(context, next.found);
      this.dispatchEvent('start', next.move);
    }
    const active = this._active;
    if (!active) {
      return false;
    }
    context.velocity.setXYZ(0, 0, 0);
    context.rest = 0;
    if (active.step(context, dt) === 'done') {
      velocity.set(context.velocity);
      this._restLeft = context.rest;
      this._jumpLeft = 0;
      this._end();
    } else {
      velocity.setXYZ(0, 0, 0);
    }
    return true;
  }
  /**
   * Which move would start, without starting it, such as to show that there is something to climb.
   *
   * @param intent - What the character would be asked to do.
   * @param velocity - How fast it goes, per second.
   */
  preview(intent: Partial<MoveIntent>, velocity: Vector3): { move: CharacterMove; found: unknown } | null {
    if (!this._begin(intent)) {
      return null;
    }
    const jumpLeft = this._jumpLeft;
    this._jumpLeft = intent.jump ? this._jumpMemory : jumpLeft;
    const next = this._find(velocity);
    this._jumpLeft = jumpLeft;
    return next;
  }
  /**
   * Breaks off the move that is under way, such as when the character is hit or put elsewhere. It is
   * left where it is, and falls if its script has it fall.
   *
   * @param rest - Seconds for which it takes hold of nothing after that.
   */
  stop(rest = 0.4) {
    if (this._active) {
      this._end();
      this._restLeft = rest;
    }
  }
  private _begin(intent: Partial<MoveIntent>) {
    const body = getCharacterBody(this.node);
    if (!body || this.node.physics!.character !== this._controller) {
      // Taken out of the scene
      this._end();
      return false;
    }
    this._context._begin(body, {
      direction: intent.direction ?? Vector3.zero(),
      side: intent.side ?? 0,
      up: intent.up ?? 0,
      jump: !!intent.jump,
      drop: !!intent.drop
    });
    return true;
  }
  private _find(velocity: Vector3): { move: CharacterMove; found: unknown } | null {
    const context = this._context;
    context.velocity.set(velocity);
    context.jump = this._jumpLeft > 0;
    if (!this._active && this._restLeft > 0 && !(context.jump && context.grounded)) {
      return null;
    }
    if (this._active?.canEnd?.(context) === false) {
      return null;
    }
    const from = this._active?.name ?? null;
    for (const move of this.moves) {
      if (move === this._active || !(move.from ? move.from.includes(from) : from === null)) {
        continue;
      }
      const found = move.find(context);
      if (found !== null && (this.allow?.(move, found, context) ?? true)) {
        return { move, found };
      }
    }
    return null;
  }
  private _end() {
    const move = this._active;
    if (move) {
      this._active = null;
      this._context.active = null;
      move.stop?.(this._context);
      this._controller.grip = null;
      this.dispatchEvent('end', move);
    }
  }
}
