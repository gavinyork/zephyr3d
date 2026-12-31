import type { Nullable } from '@zephyr3d/base';
import { Disposable, DWeakRef, makeObservable, Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '../scene/scene_node';
import type { Scene } from '../scene/scene';
import type { NavLinkCrossing } from './nav_link';
import type { NavPath } from './world';
import { postTask } from '../utility/post_task';

/**
 * How a move of a {@link NavAgent} ended:
 *
 * - `reached`: it is where it was sent.
 * - `unreachable`: no way leads there, or there is no nav mesh at either end. It has gone as near as
 *   one can walk, unless it was told not to.
 * - `blocked`: it did not get ahead for some seconds, such as in a crowd around the same goal, or
 *   behind something the nav mesh knows nothing of.
 * - `interrupted`: it was sent elsewhere or stopped, or it or what it went after is gone.
 *
 * @public
 */
export type NavMoveResult = 'reached' | 'unreachable' | 'blocked' | 'interrupted';

/**
 * How well a {@link NavAgent} avoids others, from not at all to looking at the most ways past them.
 *
 * @public
 */
export type NavAvoidance = 'none' | 'low' | 'medium' | 'good' | 'high';

/**
 * Which way the front of a character faces, in its node's space.
 *
 * @public
 */
export type NavAgentForward = '+z' | '-z' | '+x' | '-x';

/**
 * Options of {@link NavAgent.moveTo}.
 *
 * @public
 */
export interface NavMoveOptions {
  /** How near is near enough, instead of {@link NavAgent.stopDistance}. */
  stopDistance?: number;
  /** Whether to go as near as possible where no way leads to the goal. Default: true. */
  partial?: boolean;
}

/**
 * Events of a {@link NavAgent}.
 *
 * @public
 */
export type NavAgentEventMap = {
  /** A move has ended, and how. After `interrupted` the agent may be on its next move already. */
  moveend: [result: NavMoveResult];
  /**
   * It is at one end of a link and about to cross. Now is the time to have it wait, or to take over,
   * see {@link NavLinkCrossing}.
   */
  linkstart: [crossing: NavLinkCrossing];
  /** It has crossed a link, or broken off, see {@link NavLinkCrossing.completed}. */
  linkend: [crossing: NavLinkCrossing];
};

/** Where an agent is sent, as an implementation of navigation takes it. @public */
export interface NavMoveRequest {
  /** A place, or a node to go after. */
  readonly goal: Vector3 | DWeakRef<SceneNode>;
  readonly stopDistance: number;
  readonly partial: boolean;
}

interface NavMove extends NavMoveRequest {
  readonly promise: Promise<NavMoveResult>;
  readonly resolve: (result: NavMoveResult) => void;
}

/**
 * Walks a character through the scene: finds the way on the nav meshes, follows it, keeps clear of
 * other agents, and turns to where it goes. Set as {@link SceneNode.navAgent}.
 *
 * ```ts
 * const agent = new NavAgent();
 * agent.speed = 2;
 * enemy.navAgent = agent;
 * const result = await agent.moveTo(player);
 * if (result === 'reached') {
 *   attack();
 * }
 * ```
 *
 * @remarks
 * Needs a nav mesh, see {@link NavMeshVolume}, and `@zephyr3d/navigation`.
 *
 * On a node with a {@link CharacterController} it moves the controller, which collides with things and
 * climbs steps, and it applies gravity, also while it stands. A script must not move the controller
 * as well; set {@link NavAgent.enabled} to false to take over for a while, as for a jump. Without a
 * controller the node is moved along the nav mesh, which lies on the ground to within the size of its
 * voxels. The origin of the node is at the feet either way.
 *
 * Agents that stand still are walked around, not pushed. For others to keep clear of a character that
 * a script moves, such as the player, give it an agent whose {@link NavAgent.movesNode} is false.
 *
 * Where its way leads over a {@link NavLink}, it crosses as that says, see {@link NavAgent.crossing}.
 * Stopped or sent elsewhere on the way across, it gets to the other end first.
 *
 * @public
 */
export class NavAgent extends makeObservable(Disposable)<NavAgentEventMap>() {
  private _node: Nullable<SceneNode>;
  private _scene: Nullable<Scene>;
  private _enabled: boolean;
  private _movesNode: boolean;
  private _radius: number;
  private _height: number;
  private _speed: number;
  private _acceleration: number;
  private _turnSpeed: number;
  private _forward: NavAgentForward;
  private _stopDistance: number;
  private _avoidance: NavAvoidance;
  private _areaCosts: Readonly<Record<string, number>>;
  private _crossing: Nullable<NavLinkCrossing>;
  private _move: Nullable<NavMove>;
  private _path: Nullable<NavPath>;
  private readonly _velocity: Vector3;
  constructor() {
    super();
    this._node = null;
    this._scene = null;
    this._enabled = true;
    this._movesNode = true;
    this._radius = 0.3;
    this._height = 1.8;
    this._speed = 3.5;
    this._acceleration = 8;
    this._turnSpeed = 360;
    this._forward = '+z';
    this._stopDistance = 0.1;
    this._avoidance = 'good';
    this._areaCosts = {};
    this._crossing = null;
    this._move = null;
    this._path = null;
    this._velocity = new Vector3(0, 0, 0);
  }
  /** The node it walks. */
  get node(): Nullable<SceneNode> {
    return this._node;
  }
  /**
   * Whether it takes part. While it is off, the agent does nothing and others walk through it; a move
   * goes on when it is turned on again. Default true.
   */
  get enabled() {
    return this._enabled;
  }
  set enabled(value: boolean) {
    this._enabled = !!value;
    if (!this._enabled) {
      this._velocity.setXYZ(0, 0, 0);
    }
  }
  /**
   * Whether it moves and turns the node. Turned off, a script does so, along {@link NavAgent.velocity}
   * where the agent is to go somewhere. Default true.
   */
  get movesNode() {
    return this._movesNode;
  }
  set movesNode(value: boolean) {
    this._movesNode = !!value;
  }
  /**
   * Radius it needs, with which the nav mesh is chosen too. With a {@link CharacterController}, that of
   * the controller counts instead. Default 0.3.
   */
  get radius() {
    return this._radius;
  }
  set radius(value: number) {
    this._radius = Math.max(0.001, value);
  }
  /** Height it needs. With a {@link CharacterController}, that of the controller counts instead. Default 1.8. */
  get height() {
    return this._height;
  }
  set height(value: number) {
    this._height = Math.max(0.001, value);
  }
  /** How fast it goes, in world units per second. Default 3.5. */
  get speed() {
    return this._speed;
  }
  set speed(value: number) {
    this._speed = Math.max(0, value);
  }
  /** How fast it gets to its speed and changes direction, in world units per second squared. Default 8. */
  get acceleration() {
    return this._acceleration;
  }
  set acceleration(value: number) {
    this._acceleration = Math.max(0, value);
  }
  /** How fast it turns to where it goes, in degrees per second; 0 leaves its rotation alone. Default 360. */
  get turnSpeed() {
    return this._turnSpeed;
  }
  set turnSpeed(value: number) {
    this._turnSpeed = Math.max(0, value);
  }
  /** Which way its front faces in the node's space. Default `'+z'`. */
  get forward() {
    return this._forward;
  }
  set forward(value: NavAgentForward) {
    this._forward = value;
  }
  /**
   * How near to its goal is near enough, in world units. Between the origins, or, going after a node
   * with an agent or a character, between the outsides of the two. Default 0.1.
   */
  get stopDistance() {
    return this._stopDistance;
  }
  set stopDistance(value: number) {
    this._stopDistance = Math.max(0, value);
  }
  /** How well it keeps clear of others while it walks. Better takes longer to work out. Default `'good'`. */
  get avoidance() {
    return this._avoidance;
  }
  set avoidance(value: NavAvoidance) {
    this._avoidance = value;
  }
  /**
   * What kinds of ground and links cost it, by their name, instead of what they are set to:
   * `{ water: 1, lava: Infinity }` for one that swims as well as it walks and never enters lava. See
   * {@link NavAreaVolume.area} and {@link NavLink.area}. To change it, set another object. Default
   * none.
   */
  get areaCosts(): Readonly<Record<string, number>> {
    return this._areaCosts;
  }
  set areaCosts(value: Readonly<Record<string, number>>) {
    this._areaCosts = Object.freeze({ ...value });
  }
  /** Whether it is on its way. */
  get isMoving() {
    return !!this._move;
  }
  /** Which way and how fast it goes, along the ground plane; for animations. Not to be changed. */
  get velocity(): Readonly<Vector3> {
    return this._velocity;
  }
  /**
   * The way it follows, or null while it has none. It is as it was when it was last looked for; to keep
   * clear of others, the agent leaves it.
   */
  get path(): Nullable<NavPath> {
    return this._path;
  }
  /** The link it is crossing, or null; for animations of jumps and climbs. */
  get crossing(): Nullable<NavLinkCrossing> {
    return this._crossing;
  }
  /**
   * Sends it to a place, or after a node for as long as that takes, instead of where it goes now.
   *
   * @remarks
   * Starts with the current frame. Sent again to where it is going already, it just goes on, so this
   * may be called every frame.
   *
   * @param goal - A position in world space, or a node, which may move.
   * @returns How the move has ended, once it has. Never rejects.
   */
  moveTo(goal: Vector3 | SceneNode, options?: NavMoveOptions): Promise<NavMoveResult> {
    const stopDistance = Math.max(0, options?.stopDistance ?? this._stopDistance);
    const partial = options?.partial ?? true;
    const last = this._move;
    if (
      last &&
      last.stopDistance === stopDistance &&
      last.partial === partial &&
      isSameGoal(last.goal, goal)
    ) {
      return last.promise;
    }
    let resolve!: (result: NavMoveResult) => void;
    const promise = new Promise<NavMoveResult>((settle) => (resolve = settle));
    const move: NavMove = {
      goal: goal instanceof Vector3 ? goal.clone() : new DWeakRef(goal),
      stopDistance,
      partial,
      promise,
      resolve
    };
    this._move = move;
    if (last) {
      this._settleLater(last, 'interrupted');
    }
    if (!this._scene) {
      this._breakOff('interrupted');
    } else if (!this._scene.navigation) {
      console.error('NavAgent: navigation is not loaded; await initNavigation() of @zephyr3d/navigation');
      this._breakOff('unreachable');
    }
    return promise;
  }
  /** Stops it where it is. */
  stop() {
    this._breakOff('interrupted');
  }

  /** Whether it takes part now: enabled, on a node in a scene, and that or something below it is shown. */
  get _isActive(): boolean {
    return this._enabled && !!this._scene && this._node!._isAnyShown();
  }
  /** Where it is to go, for implementations of navigation. Another object for each move. */
  get _request(): Nullable<NavMoveRequest> {
    return this._move;
  }
  /** Tells what link it is crossing, for implementations of navigation. */
  _setCrossing(crossing: Nullable<NavLinkCrossing>) {
    this._crossing = crossing;
  }
  /** Tells how it goes, for implementations of navigation. */
  _setMotion(velocityX: number, velocityZ: number, path: Nullable<NavPath>) {
    this._velocity.setXYZ(velocityX, 0, velocityZ);
    this._path = path;
  }
  /** Ends its move, if it has one, for implementations of navigation. */
  _endMove(result: NavMoveResult) {
    const move = this._takeMove();
    if (move) {
      this._settle(move, result);
    }
  }
  private _breakOff(result: NavMoveResult) {
    const move = this._takeMove();
    if (move) {
      this._settleLater(move, result);
    }
  }
  private _takeMove() {
    const move = this._move;
    if (move) {
      this._move = null;
      this._velocity.setXYZ(0, 0, 0);
      this._path = null;
    }
    return move;
  }
  /** Not at once: who sends it on whenever a move ends, in a loop, would else hold up the page for good */
  private _settleLater(move: NavMove, result: NavMoveResult) {
    postTask(() => this._settle(move, result));
  }
  private _settle(move: NavMove, result: NavMoveResult) {
    if (move.goal instanceof DWeakRef) {
      move.goal.dispose();
    }
    move.resolve(result);
    this.dispatchEvent('moveend', result);
  }
  /** Puts it on a node, or takes it off with null. Called by {@link SceneNode.navAgent}. */
  _setNode(node: Nullable<SceneNode>) {
    if (node === this._node) {
      return;
    }
    if (node && this._node) {
      throw new Error('Nav agent already belongs to another node.');
    }
    this._hostDetached();
    this._node = node;
    if (node?.attached) {
      this._hostAttached();
    }
  }
  /** The node entered a scene. */
  _hostAttached() {
    const scene = this._node?.scene ?? null;
    if (scene && !this._scene) {
      this._scene = scene;
      scene._addNavAgent(this);
    }
  }
  /** The node left its scene. */
  _hostDetached() {
    const scene = this._scene;
    if (scene) {
      this._scene = null;
      scene._removeNavAgent(this);
      this._breakOff('interrupted');
    }
  }
  protected onDispose() {
    super.onDispose();
    this._hostDetached();
    this._node = null;
  }
}

function isSameGoal(goal: Vector3 | DWeakRef<SceneNode>, other: Vector3 | SceneNode) {
  return goal instanceof Vector3
    ? other instanceof Vector3 && goal.equalsTo(other)
    : !(other instanceof Vector3) && goal.get() === other;
}
