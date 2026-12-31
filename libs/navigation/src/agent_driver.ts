import type { Nullable } from '@zephyr3d/base';
import { DRef, Quaternion, Vector3 } from '@zephyr3d/base';
import type {
  CharacterController,
  NavAgent,
  NavAgentForward,
  NavLink,
  NavMoveRequest,
  NavMoveResult,
  NavQueryOptions,
  PhysicsWorld,
  Scene,
  SceneNode
} from '@zephyr3d/scene';
import { NavLinkCrossing } from '@zephyr3d/scene';
import type { LinkMotion } from './link_motion';
import { getHeading, planCrossing } from './link_motion';
import type { LoadedNavMesh, NavConnection, NavCrossing, NavLeg, NavRoute } from './loaded_nav_mesh';
import type { CrowdMember, CrowdNeeds } from './nav_crowd';

/** Longest time agents move on at once, in seconds; what a frame takes beyond is dropped */
const MAX_TIME_STEP = 0.1;

/**
 * A way is given to the crowd in parts of this many polygons. It looks for the way through a part by
 * itself, but only a little way ahead, and could take a wrong turn on a long one.
 */
const PART_POLYGONS = 15;
/** The next part starts this many radii before the end of the last one */
const PART_MARGIN = 4;

/** An agent heads straight for the start of a link from this many radii away, clear of the others there */
const LINK_RADII = 2.25;
/** How much longer than it should take it may take to get there before it starts from where it is */
const LINK_PATIENCE = 2;
const LINK_GRACE = 0.5;
/** How much farther from a link with no room the next one stops for each who stands in line already, in radii */
const LINE_RADII = 2.25;

/** How far what an agent goes after may move before the way is looked for again, in world units */
const GOAL_TETHER = 1;
/** How far it may move before the agent heads for the new place on the last part of the way */
const GOAL_TRACKING = 0.05;
/** Seconds until a way is looked for again that could not be found */
const RETRY_INTERVAL = 0.5;
/** Ways looked for in one frame; the others wait for the next */
const SEARCHES_PER_FRAME = 10;

/**
 * An agent is blocked when it was all this many times within this distance of the middle of them. Or
 * when it was not once this much nearer to a goal that stands still: around one that is taken, the
 * others go on shuffling for ever.
 */
const BLOCKED_SAMPLES = 10;
const BLOCKED_INTERVAL = 0.5;
const BLOCKED_DISTANCE = 0.1;

/** Radii an agent may be off where the crowd has it before it is taken for somewhere else */
const DISPLACED_RADII = 2;
/** Share of the height within which something counts as on the same floor */
const HEIGHT_REACH = 1.05;
/** Speed below which an agent does not turn to where it goes */
const TURNING_SPEED = 0.05;
/** Speed downwards that keeps a character on the ground */
const GROUND_SPEED = 1;

/** Where to look for ways, see `RecastNavigation`. */
export interface RouteFinder {
  /** @param avoided - Links the way is not to lead over. */
  findRoute(
    start: Vector3,
    end: Vector3,
    options: NavQueryOptions,
    avoided: ReadonlySet<NavLink>
  ): NavRoute | null;
  /** The nav meshes of the scene as they are now. */
  readonly loadedMeshes: LoadedNavMesh[];
}

/** What is known of an agent from frame to frame. */
interface AgentState {
  agent: NavAgent;
  /** Where it was last seen, or put */
  position: Vector3;
  velocityX: number;
  velocityZ: number;
  /** Speed at which a character falls */
  fall: number;
  /** Time the physics has gone on since the last frame, null if it moves without */
  stepped: number | null;
  /** The move it is on, null before its way was looked for */
  course: Course | null;
  /** The link it is on, or about to get on, by itself or carried by a script */
  crossing: Crossing | null;
  /** Its turn on a link that has not room for everyone */
  turn: Turn | null;
  /** Until when it leaves links aside that it did not get across. They are only told apart, not used. */
  avoided: WeakMap<NavLink, number>;
  /** When to look for the ground again on nav meshes it was not on */
  absent: Map<LoadedNavMesh, number>;
}

/** A place on a link, or in the line for one. */
interface Turn {
  link: NavLink;
  /** Lower for those who came first */
  number: number;
  /** Whether it is its turn: it has a place on the link, and goes to its start */
  hasCome: boolean;
}

/** A link being crossed. */
interface Crossing {
  /** What others see of it, once it is at the start */
  shown: NavLinkCrossing;
  connection: NavConnection;
  /** Keeps the link while it is needed, also when it is taken out of the scene */
  held: DRef<NavLink>;
  mesh: LoadedNavMesh;
  /** Seconds left to get to its start, null once there. Until then it can still turn around. */
  approach: number | null;
  /** How it is crossed, once it is */
  motion: LinkMotion | null;
  /** For how long it has been, or what was left of the frame in which it got to the start */
  time: number;
}

/** A way being followed. */
interface Course {
  request: NavMoveRequest;
  route: NavRoute;
  /** Which of its versions the nav mesh had when the way was last found to be open */
  revision: number;
  /** Which part between two links it is on */
  leg: number;
  /** What the ground cost when the way was looked for */
  areaCosts: NavAgent['areaCosts'];
  /** Where the goal was when the way was looked for */
  goal: Vector3;
  /** Where the end of the way is now: what is gone after may have moved on a little */
  end: Vector3;
  /** Where the leg enters its polygons; not needed for a short one */
  crossings: NavCrossing[];
  /** Polygon of the leg the part it is on ends with */
  partEnd: number;
  /** Where the part ends */
  partTarget: Vector3;
  /** From there to the end */
  partLeft: number;
  /** Seconds until looking for the way again, null while there is no need to */
  searchIn: number | null;
  samples: Vector3[];
  sampleIn: number;
  /** The nearest it got to the goal, along the way, and how many samples ago; where the goal was then */
  nearest: { left: number; age: number; goal: Vector3 } | null;
  failures: number;
}

const tmpRotation = new Quaternion();
const tmpTurn = new Quaternion();
const tmpFront = new Vector3();

const FRONTS: Record<NavAgentForward, readonly [number, number]> = {
  '+z': [0, 1],
  '-z': [0, -1],
  '+x': [1, 0],
  '-x': [-1, 0]
};

function flatDistance(a: { x: number; z: number }, b: { x: number; z: number }) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/** The parts of a way between links that are still ahead. */
function legsAhead({ route, leg }: Course): NavLeg[] {
  return route.legs.slice(leg);
}

/**
 * Whether the ground a way leads over is not what it was when the way was found, or there may be ground
 * now that it could not get any further without.
 */
function isOutdated(course: Course) {
  const { mesh, path } = course.route;
  if (course.revision === mesh.revision) {
    return false;
  }
  course.revision = mesh.revision;
  return !path.complete || legsAhead(course).some((leg) => !leg.polygons.every((id) => mesh.isValid(id)));
}

/** The link an agent is on, or that its way leads over next. */
function getNextLink({ agent, crossing, course }: AgentState): NavLink | null {
  if (crossing) {
    return crossing.shown.link;
  }
  const next = course && course.request === agent._request ? course.route.legs[course.leg].next : null;
  return next?.connection.placement.link ?? null;
}

/** The character controller that carries the agent, or null while it is not simulated. */
function getCharacter(node: SceneNode): CharacterController | null {
  const character = node.physics?.character;
  return character?.world ? character : null;
}

function getNeeds(agent: NavAgent): CrowdNeeds {
  const size = agent.node!.physics?.character ?? agent;
  return {
    radius: Math.max(0.001, size.radius),
    height: Math.max(0.001, size.height),
    speed: agent.speed,
    acceleration: agent.acceleration,
    avoidance: agent.avoidance,
    areaCosts: agent.areaCosts
  };
}

/**
 * Walks the agents of a scene: looks for their ways, lets the crowd of the nav mesh steer them past each
 * other, and moves their nodes or character controllers.
 */
export class AgentDriver {
  private readonly _scene: Scene;
  private readonly _finder: RouteFinder;
  private readonly _states: Map<NavAgent, AgentState>;
  /** The physics whose steps move the characters */
  private _physics: PhysicsWorld | null;
  private _time: number;
  /** Who is the first to have its way looked for, so that all have their turn */
  private _turn: number;
  /** How many have stood in line for links */
  private _lineCount: number;
  /** Moves that are over, told once everyone has moved, as whoever hears of it may change anything */
  private _ended: { agent: NavAgent; request: NavMoveRequest; result: NavMoveResult }[];
  /** Links on which someone has started or ended, told likewise */
  private _crossed: { type: 'linkstart' | 'linkend'; state: AgentState; crossing: Crossing }[];
  constructor(scene: Scene, finder: RouteFinder) {
    this._scene = scene;
    this._finder = finder;
    this._states = new Map();
    this._physics = null;
    this._time = 0;
    this._turn = 0;
    this._lineCount = 0;
    this._ended = [];
    this._crossed = [];
  }
  dispose() {
    this.followPhysics(null);
    this._states.forEach((state) => this.breakOff(state));
    this._crossed.forEach(({ type, crossing }) => type === 'linkend' && crossing.held.dispose());
    this._crossed = [];
    this._states.clear();
  }

  /** Moves everyone on by a frame. */
  update(frameTime: number) {
    const dt = Math.min(frameTime, MAX_TIME_STEP);
    const agents = this._scene.navAgents.filter((agent) => agent._isActive);
    if (agents.length === 0 && this._states.size === 0) {
      return;
    }
    this._time += dt;
    const physics = agents.map(({ node }) => getCharacter(node!)?.world).find((world) => !!world);
    this.followPhysics(physics ?? null);
    const present = new Set(agents);
    for (const agent of this._states.keys()) {
      if (!present.has(agent)) {
        this.forget(agent);
      }
    }
    const moving = new Set<LoadedNavMesh>();
    const everyone = agents.map((agent) => this.observe(agent, dt));
    const crossing = everyone.filter((state) => state.crossing);
    const waiting = crossing.filter((state) => state.crossing!.shown._order === 'wait');
    const states = everyone.filter((state) => !state.crossing);
    this.search(states, dt);
    const halted = new Set(states.filter((state) => this.hasToWait(state)));
    for (const { agent, course } of states) {
      if (agent._request && course && !course.route.mesh.destroyed) {
        moving.add(course.route.mesh);
      }
    }
    for (const mesh of moving) {
      const crowd = mesh.getCrowd();
      for (const state of [...states, ...waiting]) {
        const member = this.join(state, mesh);
        if (member) {
          if (
            state.course?.route.mesh !== mesh ||
            !state.agent._request ||
            state.crossing ||
            halted.has(state)
          ) {
            crowd.clearTarget(member);
          }
          member.place(state.position, state.velocityX, state.velocityZ);
          crowd.configure(member, getNeeds(state.agent), dt);
        }
      }
      crowd.update(dt);
    }
    for (const state of states) {
      this.leaveIfDisplaced(state, moving, dt);
      if (state.agent._request && state.course) {
        this.follow(state, state.course, dt, halted.has(state));
      }
    }
    for (const state of crossing) {
      this.cross(state, state.crossing!, dt);
    }
    while (this._crossed.length > 0) {
      const { type, state, crossing } = this._crossed.shift()!;
      const { shown, held, time } = crossing;
      shown.agent.dispatchEvent(type, shown);
      shown.link.dispatchEvent(type, shown);
      if (type === 'linkend') {
        held.dispose();
      } else if (time > 0 && state.crossing === crossing && state.agent._isActive && shown._order === 'go') {
        crossing.time = 0;
        this.cross(state, crossing, time);
      }
    }
    for (const { agent, request, result } of this._ended.splice(0)) {
      if (agent._request === request) {
        agent._endMove(result);
      }
    }
  }

  /** Moves the characters by one step of the physics. */
  private step(dt: number) {
    for (const agent of [...this._scene.navAgents]) {
      const { node } = agent;
      const character = node && agent.enabled && agent.movesNode ? getCharacter(node) : null;
      if (!character || character.world !== this._physics) {
        continue;
      }
      let state = this._states.get(agent);
      if (!state) {
        state = this.observe(agent, dt);
      }
      const { crossing } = state;
      if (crossing && crossing.approach === null && crossing.shown._order !== 'wait') {
        // In the air, on a ladder, or in the hands of a script
        continue;
      }
      const falling = this._physics!.gravity.y;
      state.fall = character.isGrounded ? Math.sign(falling) * GROUND_SPEED : state.fall + falling * dt;
      const { velocityX, velocityZ } = state;
      const moved = character.move(new Vector3(velocityX * dt, state.fall * dt, velocityZ * dt));
      state.position.set(node!.getWorldPosition());
      state.stepped = (state.stepped ?? 0) + dt;
      // Slopes and steps do not slow it down, as it is pushed on from where it gets, but walls do
      const steepest = Math.cos((character.slopeLimit * Math.PI) / 180);
      if (moved.collisions.some(({ normal }) => normal.y < steepest)) {
        const speed = Math.hypot(velocityX, velocityZ);
        const got = Math.hypot(moved.movement.x, moved.movement.z) / dt;
        const share = got > speed ? speed / got : 1;
        state.velocityX = (moved.movement.x / dt) * share;
        state.velocityZ = (moved.movement.z / dt) * share;
      }
    }
  }
  private followPhysics(world: PhysicsWorld | null) {
    if (world !== this._physics) {
      this._physics?.off('fixedupdate', this.step, this);
      this._physics = world;
      this._physics?.on('fixedupdate', this.step, this);
    }
  }

  /** What is known of an agent, with where it is now. */
  private observe(agent: NavAgent, dt: number): AgentState {
    const node = agent.node!;
    const position = node.getWorldPosition();
    let state = this._states.get(agent);
    if (!state) {
      state = {
        agent,
        position,
        velocityX: 0,
        velocityZ: 0,
        fall: 0,
        stepped: null,
        course: null,
        crossing: null,
        turn: null,
        avoided: new WeakMap(),
        absent: new Map()
      };
      this._states.set(agent, state);
    }
    const character = getCharacter(node);
    if (!character) {
      state.stepped = null;
    } else {
      state.stepped ??= 0;
    }
    const last = state.position;
    const { radius } = getNeeds(agent);
    const isDisplaced = Vector3.distance(position, last) > radius;
    if (state.crossing && !this.canCross(state, state.crossing, position, isDisplaced)) {
      this.breakOff(state);
      if (state.course) {
        state.course.searchIn = 0;
      }
    }
    if (!agent.movesNode) {
      // Moved by a script: it is as fast as it has gone
      state.velocityX = (position.x - last.x) / dt;
      state.velocityZ = (position.z - last.z) / dt;
      state.position = position;
    } else {
      if (!agent._request && !state.crossing) {
        state.velocityX = 0;
        state.velocityZ = 0;
      }
      // The node of a character shows a place between two steps of the physics, not where it is
      if (!character || isDisplaced) {
        state.position = position;
      }
    }
    return state;
  }
  /** Whether an agent whose node is at some place now goes on with a link. */
  private canCross(
    { agent, course }: AgentState,
    crossing: Crossing,
    position: Vector3,
    isDisplaced: boolean
  ) {
    const { shown, mesh, connection, approach } = crossing;
    if (approach === null) {
      return !agent.movesNode || !isDisplaced || ['leave', 'finish', 'fail'].includes(shown._order);
    }
    return (
      agent._request &&
      agent._request === course?.request &&
      !mesh.destroyed &&
      mesh.hasConnection(connection) &&
      flatDistance(position, shown.start) <= getNeeds(agent).radius * (LINK_RADII + 1)
    );
  }
  private forget(agent: NavAgent) {
    this.breakOff(this._states.get(agent)!);
    this._states.delete(agent);
    this.leaveCrowds(agent);
  }
  private leaveCrowds(agent: NavAgent) {
    for (const mesh of this._finder.loadedMeshes) {
      mesh.crowd?.remove(agent);
    }
  }

  /** Looks for the ways of those that have none, or whose goal has moved. */
  private search(states: AgentState[], dt: number) {
    let searches = 0;
    const first = this._turn < states.length ? this._turn : 0;
    for (let i = 0; i < states.length; i++) {
      const index = (first + i) % states.length;
      const state = states[index];
      const request = state.agent._request;
      if (!request) {
        state.course = null;
        continue;
      }
      const goal = getGoal(request, this._scene);
      if (!goal) {
        this.end(state, 'interrupted');
        continue;
      }
      let course = state.course;
      if (course?.request !== request) {
        // On its way elsewhere until its turn comes
        course = null;
      } else if (course.route.mesh.destroyed) {
        course.searchIn = 0;
      } else if (course.searchIn !== null) {
        course.searchIn -= dt;
      } else if (
        Vector3.distance(goal, course.goal) > GOAL_TETHER ||
        course.areaCosts !== state.agent.areaCosts ||
        isOutdated(course) ||
        legsAhead(course).some(({ next }) => next && !course!.route.mesh.hasConnection(next.connection))
      ) {
        course.searchIn = 0;
      }
      if (course && (course.searchIn === null || course.searchIn > 0)) {
        continue;
      }
      if (searches >= SEARCHES_PER_FRAME) {
        continue;
      }
      searches++;
      this._turn = index + 1;
      const { radius: agentRadius, areaCosts } = getNeeds(state.agent);
      const avoided = new Set(this._scene.navLinks.filter((link) => this.avoids(state, link)));
      const route = this._finder.findRoute(state.position, goal, { agentRadius, areaCosts }, avoided);
      if (route && (route.path.complete || request.partial)) {
        this.begin(state, request, route, goal);
      } else if (course && !(request.goal instanceof Vector3) && !course.route.mesh.destroyed) {
        // What it goes after may be in the air or on something for a moment
        course.searchIn = RETRY_INTERVAL;
      } else {
        this.end(state, 'unreachable');
      }
    }
  }
  private begin(state: AgentState, request: NavMoveRequest, route: NavRoute, goal: Vector3) {
    const last = state.course?.request === request ? state.course : null;
    const { points } = route.path;
    const course: Course = {
      request,
      route,
      revision: route.mesh.revision,
      leg: 0,
      areaCosts: state.agent.areaCosts,
      goal,
      end: points[points.length - 1],
      crossings: [],
      partEnd: 0,
      partTarget: points[0],
      partLeft: 0,
      searchIn: null,
      samples: last?.samples ?? [],
      sampleIn: last?.sampleIn ?? 0,
      nearest: last?.nearest ?? null,
      failures: last?.failures ?? 0
    };
    if (state.course && state.course.route.mesh !== route.mesh) {
      state.course.route.mesh.crowd?.remove(state.agent);
    }
    state.course = course;
    this.join(state, route.mesh, true);
    this.startLeg(state, course, 0);
  }
  /** Sends an agent on the way up to the next link, or to the end. */
  private startLeg(state: AgentState, course: Course, index: number) {
    const leg = course.route.legs[index];
    course.leg = index;
    course.crossings = leg.polygons.length - 1 > PART_POLYGONS ? course.route.mesh.crossings(leg) : [];
    course.partEnd = 0;
    this.startPart(state, course);
  }
  /** Sends an agent on the next part of its way. */
  private startPart(state: AgentState, course: Course) {
    const { route, crossings } = course;
    const { polygons, points, next, left } = route.legs[course.leg];
    const last = polygons.length - 1;
    let end = course.partEnd + PART_POLYGONS;
    // The way may touch several polygons in one point, of which only the last one is known
    while (end < last && !crossings[end - 1]) {
      end++;
    }
    course.partEnd = Math.min(end, last);
    if (end < last) {
      course.partTarget = crossings[end - 1].point;
      course.partLeft = crossings[end - 1].left + left;
    } else {
      course.partTarget = next ? points[points.length - 1] : course.end;
      course.partLeft = left;
    }
    const crowd = route.mesh.getCrowd();
    crowd.setTarget(crowd.members.get(state.agent)!, polygons[course.partEnd], course.partTarget);
  }

  /** Takes an agent into the crowd of a nav mesh, if it is on that. */
  private join(state: AgentState, mesh: LoadedNavMesh, now = false): CrowdMember | null {
    const { agent, position } = state;
    const crowd = mesh.getCrowd();
    const needs = getNeeds(agent);
    let member = crowd.members.get(agent);
    if (member?.isLost) {
      // What it stood on is gone
      crowd.remove(agent);
      member = undefined;
    }
    if (member && !(now && flatDistance(member, position) > needs.radius * DISPLACED_RADII)) {
      return member;
    }
    if (!now && this._time < (state.absent.get(mesh) ?? 0)) {
      return null;
    }
    const at = mesh.locate(position);
    if (!at) {
      state.absent.set(mesh, this._time + RETRY_INTERVAL);
      return null;
    }
    state.absent.delete(mesh);
    return crowd.add(agent, at.point, needs);
  }
  /** Takes an agent out of the crowds that could not follow it to where it is. */
  private leaveIfDisplaced(state: AgentState, meshes: Set<LoadedNavMesh>, dt: number) {
    const { agent, position, course } = state;
    const { radius, height, speed } = getNeeds(agent);
    const reach = radius * DISPLACED_RADII + speed * dt;
    for (const mesh of meshes) {
      const member = mesh.crowd?.members.get(agent);
      if (
        member &&
        (flatDistance(member, position) > reach || Math.abs(member.y - position.y) > height * 1.5)
      ) {
        mesh.crowd!.remove(agent);
        if (course?.route.mesh === mesh) {
          course.searchIn = 0;
        }
      }
    }
  }

  /**
   * Moves an agent the way the crowd steers it, and ends the move where it is over.
   *
   * @param isHalted - Whether it only stands on its way.
   */
  private follow(state: AgentState, course: Course, dt: number, isHalted: boolean) {
    const { agent, position } = state;
    const { route } = course;
    const node = agent.node!;
    const member = route.mesh.crowd?.members.get(agent);
    if (!member) {
      return;
    }
    const isCurrent = course.request === agent._request;
    if (member.isLost) {
      course.searchIn = 0;
      return;
    }
    if (member.failed) {
      if (course.failures++ > 1 && isCurrent) {
        this.end(state, 'unreachable');
      } else {
        course.searchIn = 0;
      }
      return;
    }
    const { velocityX, velocityZ } = member;
    state.velocityX = velocityX;
    state.velocityZ = velocityZ;
    agent._setMotion(velocityX, velocityZ, route.path);
    if (agent.movesNode) {
      if (!getCharacter(node)) {
        position.setXYZ(member.x, member.y, member.z);
      }
      this.pose(state, dt);
    }
    if (isHalted) {
      // Which does not count for being blocked
      course.samples = [];
      course.nearest = null;
      return;
    }
    if (!isCurrent) {
      // Sent elsewhere, and the way there is still to be looked for
      return;
    }
    const needs = getNeeds(agent);
    const result = this.arrival(state, course, member, needs) ?? this.blocked(state, course, member, dt);
    if (result) {
      this.end(state, result);
      return;
    }
    const { polygons, next } = route.legs[course.leg];
    const isLast = course.partEnd === polygons.length - 1;
    const isWithin = (radii: number) =>
      flatDistance(position, course.partTarget) < needs.radius * radii &&
      Math.abs(position.y - course.partTarget.y) < needs.height * HEIGHT_REACH;
    if (!isLast) {
      if (isWithin(PART_MARGIN)) {
        this.startPart(state, course);
      }
    } else if (next) {
      if (isWithin(LINK_RADII) && route.mesh.hasConnection(next.connection)) {
        this.startCrossing(state, course, next);
      }
    } else if (route.path.complete && !(course.request.goal instanceof Vector3)) {
      this.track(state, course, member);
    }
  }
  /** Whether an agent leaves a link aside for now, as it did not get across. */
  private avoids({ avoided }: AgentState, link: NavLink) {
    return (avoided.get(link) ?? 0) > this._time;
  }
  /** Whether an agent has to stand where it is before the link its way leads over next. */
  private hasToWait(state: AgentState) {
    const { agent, position, course } = state;
    const link = getNextLink(state);
    if (state.turn?.link !== link) {
      state.turn = null;
    }
    if (!link || !agent.movesNode) {
      return false;
    }
    if (this.avoids(state, link)) {
      // There is no way but this one, which it takes again later
      return true;
    }
    if (link.capacity === 0) {
      state.turn = null;
      return false;
    }
    const others = [...this._states.values()].filter((other) => other !== state && other.turn?.link === link);
    if (!state.turn) {
      const { route, leg } = course!;
      const { points } = route.legs[leg];
      const { radius, height, acceleration } = getNeeds(agent);
      const start = points[points.length - 1];
      const inLine = others.filter(({ turn }) => !turn!.hasCome).length;
      const braking = (state.velocityX ** 2 + state.velocityZ ** 2) / (2 * Math.max(acceleration, 1));
      if (
        flatDistance(position, start) >= radius * (LINK_RADII + LINE_RADII * inLine) + braking ||
        Math.abs(position.y - start.y) >= height * HEIGHT_REACH
      ) {
        return false;
      }
      state.turn = { link, number: this._lineCount++, hasCome: false };
    }
    const { turn } = state;
    if (!turn.hasCome) {
      const users = [...this._states.values()].filter(
        (other) => other.crossing?.shown.link === link || (other.turn?.link === link && other.turn.hasCome)
      );
      const isFirst = others.every((other) => other.turn!.hasCome || other.turn!.number > turn.number);
      if (!isFirst || users.length >= link.capacity) {
        return true;
      }
      turn.hasCome = true;
      if (course!.route.mesh.crowd?.members.has(agent)) {
        // The crowd had it stand
        this.startPart(state, course!);
      } else {
        course!.searchIn = 0;
      }
    }
    return false;
  }
  /** Has an agent walk up to a link and cross it. */
  private startCrossing(
    state: AgentState,
    course: Course,
    { connection, landing }: NonNullable<NavLeg['next']>
  ) {
    const { agent, position } = state;
    const { link } = connection.placement;
    const start = landing === connection.end ? connection.start : connection.end;
    const time = flatDistance(position, start) / agent.speed;
    this.leaveCrowds(agent);
    state.crossing = {
      shown: new NavLinkCrossing(agent, link, start, landing),
      connection,
      held: new DRef(link),
      mesh: course.route.mesh,
      approach: time * LINK_PATIENCE + LINK_GRACE,
      motion: null,
      time: 0
    };
  }
  /** Moves an agent on towards a link, or across it. */
  private cross(state: AgentState, crossing: Crossing, dt: number) {
    const { agent, position } = state;
    const { shown } = crossing;
    const node = agent.node!;
    const character = getCharacter(node);
    const { radius, height } = getNeeds(agent);
    const near = agent.movesNode ? radius * 0.1 : radius;
    const isHalted = agent.movesNode && agent.speed === 0;
    if (crossing.approach !== null) {
      if (isHalted) {
        this.head(state, 0, 0);
        return;
      }
      const left = flatDistance(position, shown.start);
      const step = agent.speed * dt;
      crossing.approach -= dt;
      if (left > near && crossing.approach > 0 && (character || !agent.movesNode || step < left)) {
        const speed = Math.min(agent.speed, left / Math.max(dt, character?.world?.fixedTimeStep ?? 0)) / left;
        this.head(state, (shown.start.x - position.x) * speed, (shown.start.z - position.z) * speed);
        if (agent.movesNode) {
          if (!character) {
            position.set(Vector3.lerp(position, shown.start, step / left));
          }
          this.pose(state, dt);
        }
        return;
      }
      crossing.approach = null;
      crossing.time = agent.movesNode ? dt : 0;
      if (!character && agent.movesNode && left <= Math.max(step, near)) {
        crossing.time *= 1 - Math.min(1, left / step);
        position.set(shown.start);
        this.pose(state, dt);
      }
      agent._setCrossing(shown);
      this._crossed.push({ type: 'linkstart', state, crossing });
      return;
    }
    // On its way by itself it gets to the end
    const order = shown._order === 'fail' && crossing.motion ? 'go' : shown._order;
    if (order === 'fail') {
      position.set(node.getWorldPosition());
      this.failCrossing(state, shown);
      return;
    }
    const heading = getHeading(shown.link, shown.start, shown.end);
    if (order === 'wait' || (order === 'go' && isHalted && !crossing.motion)) {
      crossing.time = 0;
      this.head(state, 0, 0);
      if (agent.movesNode) {
        this.pose(state, dt, heading);
      }
      return;
    }
    // While it waited it was in the way of others
    this.leaveCrowds(agent);
    const last = position.clone();
    if (order === 'go' && agent.movesNode) {
      // A character is let down onto the ground at the end, which may be a little off the nav mesh
      const lift = character ? crossing.mesh.data.settings.voxelHeight + character.skinWidth * 2 : 0;
      const end = new Vector3(shown.end.x, shown.end.y + lift, shown.end.z);
      // From where it is seen, which for a character is a little behind where it is
      crossing.motion ??= planCrossing(
        shown.link,
        node.getWorldPosition(),
        end,
        agent.speed,
        character?.world?.gravity.y ?? 0
      );
      const taken = Math.min(dt, crossing.motion.duration - crossing.time);
      crossing.time += dt;
      position.set(crossing.motion.at(crossing.time));
      if (taken > 0) {
        this.head(state, (position.x - last.x) / taken, (position.z - last.z) / taken);
      }
      node.setWorldPose(position, this.turn(state, dt, heading));
      if (crossing.time >= crossing.motion.duration) {
        if (character) {
          character.move(new Vector3(0, -lift * 2, 0));
          position.set(node.getWorldPosition());
          state.fall = 0;
        }
        this.endCrossing(state, crossing);
      }
      return;
    }
    // Carried by a script
    position.set(node.getWorldPosition());
    if (agent.movesNode) {
      this.head(state, (position.x - last.x) / dt, (position.z - last.z) / dt);
    } else {
      const left = flatDistance(position, shown.end);
      const speed = left > 0 ? agent.speed / left : 0;
      this.head(state, (shown.end.x - position.x) * speed, (shown.end.z - position.z) * speed);
    }
    const isThere =
      order === 'go' &&
      flatDistance(position, shown.end) <= near &&
      Math.abs(position.y - shown.end.y) < height * HEIGHT_REACH;
    if (order === 'finish' || isThere) {
      this.endCrossing(state, crossing);
    }
  }
  /** Tells an agent that crosses a link how fast it goes. */
  private head(state: AgentState, velocityX: number, velocityZ: number) {
    if (state.agent.movesNode) {
      state.velocityX = velocityX;
      state.velocityZ = velocityZ;
    }
    const course = state.course?.request === state.agent._request ? state.course : null;
    state.agent._setMotion(velocityX, velocityZ, course?.route.path ?? null);
  }
  /** Sends an agent on that has crossed a link. */
  private endCrossing(state: AgentState, crossing: Crossing) {
    const { agent, position, course } = state;
    const { shown, mesh } = crossing;
    this.closeCrossing(state, true);
    const speed = Math.hypot(state.velocityX, state.velocityZ);
    if (speed > agent.speed && agent.movesNode) {
      state.velocityX *= agent.speed / speed;
      state.velocityZ *= agent.speed / speed;
    }
    if (!agent._request) {
      state.course = null;
      agent._setMotion(0, 0, null);
      return;
    }
    if (!course || course.request !== agent._request || mesh.destroyed) {
      return;
    }
    course.samples = [];
    course.nearest = null;
    const { radius, height } = getNeeds(agent);
    if (
      flatDistance(position, shown.end) <= radius * DISPLACED_RADII &&
      Math.abs(position.y - shown.end.y) < height * HEIGHT_REACH &&
      this.join(state, mesh, true)
    ) {
      this.startLeg(state, course, course.leg + 1);
      if (!(course.request.goal instanceof Vector3)) {
        // What it goes after has moved on in the meantime
        course.searchIn = 0;
      }
    } else {
      // Set down somewhere else
      course.searchIn = 0;
    }
  }
  /** Sends an agent on that did not get across a link. */
  private failCrossing(state: AgentState, shown: NavLinkCrossing) {
    const { agent, course } = state;
    this.closeCrossing(state, false);
    state.avoided.set(shown.link, this._time + shown._avoidTime);
    state.fall = 0;
    this.leaveCrowds(agent);
    this.head(state, 0, 0);
    if (course && course.request === agent._request) {
      course.searchIn = 0;
    }
  }
  private breakOff(state: AgentState) {
    const { crossing } = state;
    if (crossing?.approach === null) {
      this.closeCrossing(state, false);
    } else {
      state.crossing = null;
      crossing?.held.dispose();
    }
  }
  private closeCrossing(state: AgentState, completed: boolean) {
    const crossing = state.crossing!;
    state.crossing = null;
    state.turn = null;
    crossing.shown._end(completed);
    state.agent._setCrossing(null);
    this._crossed.push({ type: 'linkend', state, crossing });
  }
  /** Heads for where what is gone after is now, near the end of the way. */
  private track(state: AgentState, course: Course, member: CrowdMember) {
    const goal = getGoal(course.request, this._scene);
    if (goal && Vector3.distance(goal, course.end) > GOAL_TRACKING) {
      const at = course.route.mesh.locate(goal);
      if (at && Vector3.distance(at.point, course.end) > GOAL_TRACKING) {
        course.end = at.point;
        course.partTarget = at.point;
        course.route.mesh.getCrowd().setTarget(member, at.polygon, at.point);
      }
    }
  }
  private arrival(
    { position, agent }: AgentState,
    course: Course,
    member: CrowdMember,
    { radius, height }: CrowdNeeds
  ): NavMoveResult | null {
    const { request, end, route } = course;
    const onFloor = (y: number) => Math.abs(position.y - y) <= height * HEIGHT_REACH;
    const least = radius * 0.1;
    const near = Math.max(request.stopDistance, least);
    // Along the way, as the straight way may lead through a wall
    const left = member.distanceLeft(position) + course.partLeft;
    const goal = getGoal(request, this._scene);
    if (goal && route.path.complete) {
      const reach = near + getGap(agent, request);
      if (onFloor(goal.y) && flatDistance(position, goal) <= reach) {
        if (left - flatDistance(end, goal) <= reach) {
          return 'reached';
        }
      }
    }
    if (isOnLink(request)) {
      // The way ends next to the link it is on, but it will come down somewhere else
      return null;
    }
    // With the last corner reached, there is none left to measure to
    if (left <= near || (flatDistance(position, end) <= least && onFloor(end.y))) {
      return route.path.complete ? 'reached' : 'unreachable';
    }
    return null;
  }
  private blocked(state: AgentState, course: Course, member: CrowdMember, dt: number): NavMoveResult | null {
    // The time of the physics counts for what it moves: paused, nobody gets ahead
    course.sampleIn -= state.stepped ?? dt;
    if (state.stepped !== null) {
      state.stepped = 0;
    }
    if (course.sampleIn > 0) {
      return null;
    }
    course.sampleIn = BLOCKED_INTERVAL;
    const goal = getGoal(course.request, this._scene);
    const left = member.distanceLeft(state.position) + course.partLeft;
    const { samples, nearest } = course;
    if (!goal || !Number.isFinite(left)) {
      course.nearest = null;
    } else if (
      !nearest ||
      left < nearest.left - BLOCKED_DISTANCE ||
      Vector3.distance(goal, nearest.goal) > BLOCKED_DISTANCE
    ) {
      course.nearest = { left, age: 0, goal };
    } else if (++nearest.age >= BLOCKED_SAMPLES) {
      return 'blocked';
    }
    samples.push(state.position.clone());
    if (samples.length > BLOCKED_SAMPLES) {
      samples.shift();
    }
    if (samples.length < BLOCKED_SAMPLES) {
      return null;
    }
    const middle = new Vector3(0, 0, 0);
    samples.forEach((sample) => middle.addBy(sample));
    middle.scaleBy(1 / samples.length);
    return samples.every((sample) => Vector3.distance(sample, middle) <= BLOCKED_DISTANCE) ? 'blocked' : null;
  }
  /** Puts the node of an agent where it is, turned towards where it goes or another way. */
  private pose(state: AgentState, dt: number, heading?: readonly [number, number]) {
    const node = state.agent.node!;
    node.setWorldPose(getCharacter(node) ? null : state.position, this.turn(state, dt, heading));
  }
  /** The rotation of an agent that turns for some time, null if it does not. */
  private turn(
    { agent, velocityX, velocityZ }: AgentState,
    dt: number,
    heading?: readonly [number, number]
  ): Nullable<Quaternion> {
    const node = agent.node!;
    const [towardsX, towardsZ] = heading ?? [velocityX, velocityZ];
    if (agent.turnSpeed === 0 || Math.hypot(towardsX, towardsZ) <= TURNING_SPEED) {
      return null;
    }
    const [x, z] = FRONTS[agent.forward];
    const front = node.worldMatrix.transformVectorAffine(tmpFront.setXYZ(x, 0, z), tmpFront);
    let turn = Math.atan2(towardsX, towardsZ) - Math.atan2(front.x, front.z);
    turn = Math.atan2(Math.sin(turn), Math.cos(turn));
    const most = ((agent.turnSpeed * Math.PI) / 180) * dt;
    Quaternion.fromAxisAngle(Vector3.axisPY(), Math.max(-most, Math.min(most, turn)), tmpTurn);
    node.worldMatrix.decompose(null, tmpRotation, null);
    return Quaternion.multiply(tmpTurn, tmpRotation);
  }
  private end(state: AgentState, result: NavMoveResult) {
    const { agent, course } = state;
    state.course = null;
    state.velocityX = 0;
    state.velocityZ = 0;
    const crowd = course?.route.mesh.crowd;
    const member = crowd?.members.get(agent);
    if (member) {
      crowd!.clearTarget(member);
    }
    this._ended.push({ agent, request: agent._request!, result });
  }
}

/** Where an agent is to go now, or null if what it goes after is gone. */
function getGoal({ goal }: NavMoveRequest, scene: Scene): Vector3 | null {
  if (goal instanceof Vector3) {
    return goal;
  }
  const node = goal.get();
  return node && node.attached && node.scene === scene ? node.getWorldPosition() : null;
}

/** Whether what an agent goes after is getting over a link right now. */
function isOnLink({ goal }: NavMoveRequest) {
  return !(goal instanceof Vector3) && !!goal.get()?.navAgent?.crossing;
}

/** How far apart the origins are when an agent touches the character it goes after. */
function getGap(agent: NavAgent, { goal }: NavMoveRequest) {
  const node = goal instanceof Vector3 ? null : goal.get();
  const size = node && (node.physics?.character ?? node.navAgent);
  return size ? size.radius + getNeeds(agent).radius : 0;
}
