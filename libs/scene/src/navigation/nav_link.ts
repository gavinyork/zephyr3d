import { castObservable, Vector3 } from '@zephyr3d/base';
import { GraphNode } from '../scene/graph_node';
import type { Scene } from '../scene/scene';
import { BoundingBox } from '../utility/bounding_volume';
import type { NavAgent } from './nav_agent';

/** Least cost of a link */
const MIN_COST = 0.01;
/** Seconds an agent leaves a link aside that it did not get across */
const AVOID_TIME = 5;

/**
 * How a {@link NavAgent} gets from one end of a {@link NavLink} to the other by itself:
 *
 * - `walk`: straight, as through a door.
 * - `jump`: in the arc of a jump, up, down or across.
 * - `climb`: straight up and then onto the ledge, or the other way around, as on a ladder.
 *
 * @public
 */
export type NavLinkMotion = 'walk' | 'jump' | 'climb';

/**
 * Events of a {@link NavLink}, which its agents have too, see {@link NavAgentEventMap}.
 *
 * @public
 */
export type NavLinkEventMap = {
  /** An agent is at one end and about to cross. Now is the time to have it wait, or to take over. */
  linkstart: [crossing: NavLinkCrossing];
  /** An agent has crossed, or broken off, see {@link NavLinkCrossing.completed}. */
  linkend: [crossing: NavLinkCrossing];
};

const NavLinkBase = castObservable(GraphNode)<NavLinkEventMap>();

/**
 * Joins two places of a nav mesh between which characters can not walk: a jump over a gap, a ladder,
 * a door.
 *
 * ```ts
 * const jump = new NavLink(scene);
 * jump.start = new Vector3(0, 0, 0);
 * jump.end = new Vector3(0, -2, 3);
 * jump.motion = 'jump';
 * jump.twoWay = false;
 * ```
 *
 * @remarks
 * Works at once and without building the nav mesh again, also when it is moved, turned on or off,
 * or added while the game runs. Hidden, it can not be used.
 *
 * Both ends are looked up on the nav mesh, a little way around where they are put, see {@link
 * NavigationWorld.isLinkConnected}. They may be about as far apart as a tile of the nav mesh is wide,
 * 128 times {@link NavMeshVolume.voxelSize}.
 *
 * Agents cross it as {@link NavLink.motion} says, colliding with nothing. To open a door first, or to
 * play the animation of a climb, listen to `linkstart`, on the link or on the agent:
 *
 * ```ts
 * doorLink.on('linkstart', (crossing) => crossing.waitFor(door.open()));
 * ```
 *
 * @public
 */
export class NavLink extends NavLinkBase {
  /** @internal */
  private readonly _start: Vector3;
  /** @internal */
  private readonly _end: Vector3;
  /** @internal */
  private _enabled: boolean;
  /** @internal */
  private _twoWay: boolean;
  /** @internal */
  private _motion: NavLinkMotion;
  /** @internal */
  private _speed: number;
  /** @internal */
  private _jumpHeight: number;
  /** @internal */
  private _cost: number;
  /** @internal */
  private _area: string;
  /** @internal */
  private _capacity: number;
  /**
   * Creates a link
   * @param scene - The scene to which the link belongs
   */
  constructor(scene: Scene) {
    super(scene);
    this._start = new Vector3(0, 0, 0);
    this._end = new Vector3(0, 0, 2);
    this._enabled = true;
    this._twoWay = true;
    this._motion = 'walk';
    this._speed = 0;
    this._jumpHeight = 0.5;
    this._cost = 1;
    this._area = '';
    this._capacity = 0;
    this.invalidateBoundingVolume();
  }
  /** One end, on the ground, in local units. Default (0, 0, 0). */
  get start(): Vector3 {
    return this._start;
  }
  set start(val: Vector3) {
    this._start.set(val);
    this.invalidateBoundingVolume();
  }
  /** The other end, on the ground, in local units. Default (0, 0, 2). */
  get end(): Vector3 {
    return this._end;
  }
  set end(val: Vector3) {
    this._end.set(val);
    this.invalidateBoundingVolume();
  }
  /**
   * Whether it can be used, as a door that may be locked. Agents on their way to one that is turned
   * off look for another way; who is on it gets to the end. Default true.
   */
  get enabled() {
    return this._enabled;
  }
  set enabled(val: boolean) {
    this._enabled = !!val;
  }
  /** Whether it leads from the end to the start too. Default true. */
  get twoWay() {
    return this._twoWay;
  }
  set twoWay(val: boolean) {
    this._twoWay = !!val;
  }
  /** How agents get across. Default `'walk'`. */
  get motion() {
    return this._motion;
  }
  set motion(val: NavLinkMotion) {
    this._motion = val;
  }
  /**
   * How fast agents walk or climb across, in world units per second; 0 takes {@link NavAgent.speed}.
   * How long a jump takes is up to its height. Default 0.
   */
  get speed() {
    return this._speed;
  }
  set speed(val: number) {
    this._speed = Math.max(0, val);
  }
  /** How far a jump rises above the higher end, in world units. Default 0.5. */
  get jumpHeight() {
    return this._jumpHeight;
  }
  set jumpHeight(val: number) {
    this._jumpHeight = Math.max(0, val);
  }
  /**
   * How many times its length it counts when ways are compared. Higher, it is taken only if the way
   * around is that much longer. Default 1.
   */
  get cost() {
    return this._cost;
  }
  set cost(val: number) {
    this._cost = Math.max(MIN_COST, val);
  }
  /**
   * What kind of link it is, such as `ladder`: a name by which {@link NavAgent.areaCosts} and {@link
   * NavQueryOptions.areaCosts} give single characters another cost, or keep them off it. Default none.
   */
  get area() {
    return this._area;
  }
  set area(val: string) {
    this._area = val?.trim() ?? '';
  }
  /**
   * How many agents may be on it at once, whichever way they go: 1 for a ladder. More stand in line a
   * little way off its ends, and go on in the order they came. 0 lets any number on it. Default 0.
   *
   * Those that a script moves, see {@link NavAgent.movesNode}, are counted but do not wait.
   */
  get capacity() {
    return this._capacity;
  }
  set capacity(val: number) {
    this._capacity = Math.max(0, Math.floor(val));
  }
  /**
   * {@inheritDoc SceneNode.isNavLink}
   * @override
   */
  isNavLink(): this is NavLink {
    return true;
  }
  /** @internal */
  computeBoundingVolume() {
    return new BoundingBox(
      Vector3.min(this._start, this._end, new Vector3()),
      Vector3.max(this._start, this._end, new Vector3())
    );
  }
  /** @internal */
  protected _onAttached() {
    super._onAttached();
    this.scene!._addNavLink(this);
  }
  /** @internal */
  protected _onDetached() {
    super._onDetached();
    this.scene?._removeNavLink(this);
  }
}

/**
 * An agent on its way over a {@link NavLink}.
 *
 * @remarks
 * Comes with `linkstart`, sent once the agent stands at one end. Unless a listener has it wait or
 * takes over then, it goes across by itself.
 *
 * @public
 */
export class NavLinkCrossing {
  /** Who crosses. */
  readonly agent: NavAgent;
  /** What is crossed. */
  readonly link: NavLink;
  /** Where it leaves the nav mesh, in world space. */
  readonly start: Readonly<Vector3>;
  /** Where it comes back to it, in world space. */
  readonly end: Readonly<Vector3>;
  private _waits: number;
  private _takenOver: boolean;
  private _finished: boolean;
  private _failed: boolean;
  private _avoidFor: number;
  private _state: 'open' | 'completed' | 'brokenOff';
  constructor(agent: NavAgent, link: NavLink, start: Vector3, end: Vector3) {
    this.agent = agent;
    this.link = link;
    this.start = start.clone();
    this.end = end.clone();
    this._waits = 0;
    this._takenOver = false;
    this._finished = false;
    this._failed = false;
    this._avoidFor = 0;
    this._state = 'open';
  }
  /** Whether it is over, one way or the other. */
  get ended() {
    return this._state !== 'open';
  }
  /**
   * Whether the agent has got across. False while it is on its way, if it failed, and if it was turned
   * off or removed.
   */
  get completed() {
    return this._state === 'completed';
  }
  /** Has the agent stand where it is until something is done, such as a door opening, before it goes on. */
  waitFor(task: Promise<unknown>) {
    this._waits++;
    const done = () => {
      this._waits--;
    };
    task.then(done, (err) => {
      console.error(`NavLink: the agent goes on, as what it waited for has failed: ${err}`);
      done();
    });
  }
  /**
   * Leaves it to a script to get the character across, which moves its node, or its character
   * controller, and then calls {@link NavLinkCrossing.finish}, or {@link NavLinkCrossing.fail} when it
   * did not get there.
   */
  takeOver() {
    this._takenOver = true;
  }
  /** Sends the agent on from where its node is now, after {@link NavLinkCrossing.takeOver}. */
  finish() {
    this._finished = true;
  }
  /**
   * Tells that the agent does not get across, as the door is locked or something is in the way of the
   * climb. It looks for another way from where its node is now; without one, its move ends as it does
   * when there is none. An agent that is on its way across by itself gets to the end.
   *
   * @param avoidFor - For how many seconds the agent, and no other, leaves the link aside. Default 5.
   */
  fail(avoidFor = AVOID_TIME) {
    this._failed = true;
    this._avoidFor = Math.max(0, avoidFor);
  }
  /** What the agent is to do, for implementations of navigation. */
  get _order(): 'go' | 'wait' | 'leave' | 'finish' | 'fail' {
    return this._failed
      ? 'fail'
      : this._finished
        ? 'finish'
        : this._takenOver
          ? 'leave'
          : this._waits > 0
            ? 'wait'
            : 'go';
  }
  /** Seconds for which the agent is to leave the link aside, for implementations of navigation. */
  get _avoidTime() {
    return this._avoidFor;
  }
  /** Tells that it is over, for implementations of navigation. */
  _end(completed: boolean) {
    this._state = completed ? 'completed' : 'brokenOff';
  }
}
