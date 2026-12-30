import type { Nullable } from '@zephyr3d/base';
import { Quaternion, Vector3 } from '@zephyr3d/base';
import type {
  CharacterController,
  NavAgent,
  NavAgentForward,
  NavMoveRequest,
  NavMoveResult,
  PhysicsWorld,
  Scene,
  SceneNode
} from '@zephyr3d/scene';
import type { LoadedNavMesh, NavCrossing, NavRoute } from './loaded_nav_mesh';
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
  findRoute(start: Vector3, end: Vector3, agentRadius: number): NavRoute | null;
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
  /** When to look for the ground again on nav meshes it was not on */
  absent: Map<LoadedNavMesh, number>;
}

/** A way being followed. */
interface Course {
  request: NavMoveRequest;
  route: NavRoute;
  /** Where the goal was when the way was looked for */
  goal: Vector3;
  /** Where the end of the way is now: what is gone after may have moved on a little */
  end: Vector3;
  crossings: NavCrossing[];
  /** Polygon of the way the part it is on ends with */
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
    avoidance: agent.avoidance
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
  /** Moves that are over, told once everyone has moved, as whoever hears of it may change anything */
  private _ended: { agent: NavAgent; request: NavMoveRequest; result: NavMoveResult }[];
  constructor(scene: Scene, finder: RouteFinder) {
    this._scene = scene;
    this._finder = finder;
    this._states = new Map();
    this._physics = null;
    this._time = 0;
    this._turn = 0;
    this._ended = [];
  }
  dispose() {
    this.followPhysics(null);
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
    const states = agents.map((agent) => this.observe(agent, dt));
    this.search(states, dt);
    for (const { agent, course } of states) {
      if (agent._request && course && !course.route.mesh.destroyed) {
        moving.add(course.route.mesh);
      }
    }
    for (const mesh of moving) {
      const crowd = mesh.getCrowd();
      for (const state of states) {
        const member = this.join(state, mesh);
        if (member) {
          if (state.course?.route.mesh !== mesh || !state.agent._request) {
            crowd.clearTarget(member);
          }
          member.place(state.position, state.velocityX, state.velocityZ);
          member.configure(getNeeds(state.agent), dt);
        }
      }
      crowd.update(dt);
    }
    for (const state of states) {
      this.leaveIfDisplaced(state, moving, dt);
      if (state.agent._request && state.course) {
        this.follow(state, state.course, dt);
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
    if (!agent.movesNode) {
      // Moved by a script: it is as fast as it has gone
      state.velocityX = (position.x - last.x) / dt;
      state.velocityZ = (position.z - last.z) / dt;
      state.position = position;
    } else {
      if (!agent._request) {
        state.velocityX = 0;
        state.velocityZ = 0;
      }
      // The node of a character shows a place between two steps of the physics, not where it is
      if (!character || Vector3.distance(position, last) > getNeeds(agent).radius) {
        state.position = position;
      }
    }
    return state;
  }
  private forget(agent: NavAgent) {
    this._states.delete(agent);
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
      } else if (Vector3.distance(goal, course.goal) > GOAL_TETHER) {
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
      const route = this._finder.findRoute(state.position, goal, getNeeds(state.agent).radius);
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
    const lastPolygon = route.polygons.length - 1;
    const course: Course = {
      request,
      route,
      goal,
      end: points[points.length - 1],
      crossings: lastPolygon > PART_POLYGONS ? route.mesh.crossings(route) : [],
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
    this.startPart(state, course);
  }
  /** Sends an agent on the next part of its way. */
  private startPart(state: AgentState, course: Course) {
    const { route, crossings } = course;
    const last = route.polygons.length - 1;
    let end = course.partEnd + PART_POLYGONS;
    // The way may touch several polygons in one point, of which only the last one is known
    while (end < last && !crossings[end - 1]) {
      end++;
    }
    course.partEnd = Math.min(end, last);
    if (end < last) {
      course.partTarget = crossings[end - 1].point;
      course.partLeft = crossings[end - 1].left;
    } else {
      course.partTarget = course.end;
      course.partLeft = 0;
    }
    const crowd = route.mesh.getCrowd();
    crowd.setTarget(crowd.members.get(state.agent)!, route.polygons[course.partEnd], course.partTarget);
  }

  /** Takes an agent into the crowd of a nav mesh, if it is on that. */
  private join(state: AgentState, mesh: LoadedNavMesh, now = false): CrowdMember | null {
    const { agent, position } = state;
    const crowd = mesh.getCrowd();
    const needs = getNeeds(agent);
    const member = crowd.members.get(agent);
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

  /** Moves an agent the way the crowd steers it, and ends the move where it is over. */
  private follow(state: AgentState, course: Course, dt: number) {
    const { agent, position } = state;
    const { route } = course;
    const node = agent.node!;
    const member = route.mesh.crowd?.members.get(agent);
    if (!member) {
      return;
    }
    const isCurrent = course.request === agent._request;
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
    const isLast = course.partEnd === route.polygons.length - 1;
    if (!isLast) {
      if (
        flatDistance(position, course.partTarget) < needs.radius * PART_MARGIN &&
        Math.abs(position.y - course.partTarget.y) < needs.height * HEIGHT_REACH
      ) {
        this.startPart(state, course);
      }
    } else if (route.path.complete && !(course.request.goal instanceof Vector3)) {
      this.track(state, course, member);
    }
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
  /** Puts the node of an agent where it is, turned towards where it goes. */
  private pose({ agent, position, velocityX, velocityZ }: AgentState, dt: number) {
    const node = agent.node!;
    let rotation: Nullable<Quaternion> = null;
    if (agent.turnSpeed > 0 && Math.hypot(velocityX, velocityZ) > TURNING_SPEED) {
      const [x, z] = FRONTS[agent.forward];
      const front = node.worldMatrix.transformVectorAffine(tmpFront.setXYZ(x, 0, z), tmpFront);
      let turn = Math.atan2(velocityX, velocityZ) - Math.atan2(front.x, front.z);
      turn = Math.atan2(Math.sin(turn), Math.cos(turn));
      const most = ((agent.turnSpeed * Math.PI) / 180) * dt;
      Quaternion.fromAxisAngle(Vector3.axisPY(), Math.max(-most, Math.min(most, turn)), tmpTurn);
      node.worldMatrix.decompose(null, tmpRotation, null);
      rotation = Quaternion.multiply(tmpTurn, tmpRotation);
    }
    node.setWorldPose(getCharacter(node) ? null : position, rotation);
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

/** How far apart the origins are when an agent touches the character it goes after. */
function getGap(agent: NavAgent, { goal }: NavMoveRequest) {
  const node = goal instanceof Vector3 ? null : goal.get();
  const size = node && (node.physics?.character ?? node.navAgent);
  return size ? size.radius + getNeeds(agent).radius : 0;
}
