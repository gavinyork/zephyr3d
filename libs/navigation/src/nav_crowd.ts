import type { Vector3 } from '@zephyr3d/base';
import type { NavAgent, NavAvoidance } from '@zephyr3d/scene';
import type { NavMesh } from './recast_bundle';
import { Crowd, Raw } from './recast_bundle';

/** Agents there is room for at first; twice as many whenever there are more */
const FIRST_CAPACITY = 32;

// What agents do, bits of dtCrowdAgentParams::updateFlags
const AVOID_OBSTACLES = 2;
const OPTIMIZE_VISIBILITY = 8;
const OPTIMIZE_TOPOLOGY = 16;

/** Seconds between two attempts of an agent to shorten its way by looking ahead */
const OPTIMIZATION_INTERVAL = 0.5;

/** How many velocities are tried to get past others: directions, rings and refinements */
const AVOIDANCE: Record<
  Exclude<NavAvoidance, 'none'>,
  { index: number; divs: number; rings: number; depth: number }
> = {
  low: { index: 0, divs: 5, rings: 2, depth: 1 },
  medium: { index: 1, divs: 5, rings: 2, depth: 2 },
  good: { index: 2, divs: 7, rings: 2, depth: 3 },
  high: { index: 3, divs: 7, rings: 3, depth: 3 }
};
/** The velocities tried lie around this share of the wanted one */
const VELOCITY_BIAS = 0.5;

// dtCrowdAgent::targetState of an agent whose target can not be used, and of one that knows the way there
const TARGET_FAILED = 1;
const TARGET_VALID = 2;
/** `dtStraightPathFlags` of the last corner of a way */
const PATH_END = 2;

/** What an agent wants of a crowd. */
export interface CrowdNeeds {
  radius: number;
  height: number;
  speed: number;
  acceleration: number;
  avoidance: NavAvoidance;
}

/** An agent in a crowd. */
export class CrowdMember {
  index: number;
  raw: InstanceType<typeof Raw.Module.dtCrowdAgent>;
  /** Where it is to go, on which polygon */
  target: { polygon: number; point: Vector3 } | null;
  private _optimizeIn: number;
  constructor(index: number, raw: InstanceType<typeof Raw.Module.dtCrowdAgent>) {
    this.index = index;
    this.raw = raw;
    this.target = null;
    this._optimizeIn = 0;
  }
  get x() {
    return this.raw.get_npos(0);
  }
  get y() {
    return this.raw.get_npos(1);
  }
  get z() {
    return this.raw.get_npos(2);
  }
  get velocityX() {
    return this.raw.get_vel(0);
  }
  get velocityZ() {
    return this.raw.get_vel(2);
  }
  /** Whether its target can not be used, such as when it is no longer on the nav mesh. */
  get failed() {
    return this.raw.targetState === TARGET_FAILED;
  }
  /** Tells where it is and how it moves, as others see it. */
  place(position: Vector3, velocityX: number, velocityZ: number) {
    const { raw } = this;
    raw.set_npos(0, position.x);
    raw.set_npos(1, position.y);
    raw.set_npos(2, position.z);
    raw.set_vel(0, velocityX);
    raw.set_vel(1, 0);
    raw.set_vel(2, velocityZ);
  }
  /** Takes over what the agent needs, for the next update after some seconds. */
  configure(needs: CrowdNeeds, dt: number) {
    const params = this.raw.params;
    params.radius = needs.radius;
    params.height = needs.height;
    params.maxSpeed = needs.speed;
    params.maxAcceleration = needs.acceleration;
    params.collisionQueryRange = needs.radius * 12;
    params.pathOptimizationRange = needs.radius * 30;
    let flags = 0;
    // Who stands still gets out of nobody's way
    if (this.target) {
      flags = OPTIMIZE_TOPOLOGY;
      this._optimizeIn -= dt;
      if (this._optimizeIn <= 0) {
        this._optimizeIn = OPTIMIZATION_INTERVAL;
        flags |= OPTIMIZE_VISIBILITY;
      }
      if (needs.avoidance !== 'none') {
        flags |= AVOID_OBSTACLES;
        params.obstacleAvoidanceType = AVOIDANCE[needs.avoidance].index;
      }
    }
    params.updateFlags = flags;
  }
  /** How far it is to its target along the way from a position, or infinite if that is not known yet. */
  distanceLeft(position: Vector3) {
    const { raw } = this;
    const count = raw.ncorners;
    if (count === 0 || raw.targetState !== TARGET_VALID || !(raw.get_cornerFlags(count - 1) & PATH_END)) {
      return Infinity;
    }
    let { x, z } = position;
    let left = 0;
    for (let i = 0; i < count; i++) {
      const cornerX = raw.get_cornerVerts(i * 3);
      const cornerZ = raw.get_cornerVerts(i * 3 + 2);
      left += Math.hypot(cornerX - x, cornerZ - z);
      x = cornerX;
      z = cornerZ;
    }
    return left;
  }
}

/**
 * The agents on a nav mesh, which keep clear of each other. A Detour crowd that grows with them.
 */
export class NavCrowd {
  /** Everyone in it: those that walk on the nav mesh, and others they have to walk around */
  readonly members: Map<NavAgent, CrowdMember>;
  private readonly _navMesh: NavMesh;
  private _crowd: Crowd | null;
  private _capacity: number;
  /** Largest radius the crowd was made for */
  private _radius: number;
  private _destroyed: boolean;
  constructor(navMesh: NavMesh) {
    this.members = new Map();
    this._navMesh = navMesh;
    this._crowd = null;
    this._capacity = 0;
    this._radius = 0;
    this._destroyed = false;
  }
  get destroyed() {
    return this._destroyed;
  }
  destroy() {
    this._destroyed = true;
    this.members.clear();
    this._crowd?.destroy();
    this._crowd = null;
  }
  /** Takes an agent in at a point of the nav mesh, or again if it is in already. */
  add(agent: NavAgent, point: Vector3, needs: CrowdNeeds): CrowdMember {
    this.remove(agent);
    if (!this._crowd || this.members.size >= this._capacity || needs.radius > this._radius) {
      this.remake(needs.radius);
    }
    const member = this.insert(this._crowd!, point, needs);
    this.members.set(agent, member);
    return member;
  }
  remove(agent: NavAgent) {
    const member = this.members.get(agent);
    if (member) {
      this._crowd!.raw.removeAgent(member.index);
      this.members.delete(agent);
    }
  }
  /** Sends a member to a point on a polygon. */
  setTarget(member: CrowdMember, polygon: number, point: Vector3) {
    member.target = { polygon, point };
    this._crowd!.raw.requestMoveTarget(member.index, polygon, [point.x, point.y, point.z]);
  }
  clearTarget(member: CrowdMember) {
    if (member.target) {
      member.target = null;
      this._crowd!.raw.resetMoveTarget(member.index);
    }
  }
  update(dt: number) {
    this._crowd?.update(dt);
  }
  private insert(crowd: Crowd, point: Vector3, needs: CrowdNeeds) {
    const params = new Raw.Module.dtCrowdAgentParams();
    params.radius = needs.radius;
    params.height = needs.height;
    params.maxSpeed = needs.speed;
    params.maxAcceleration = needs.acceleration;
    params.collisionQueryRange = needs.radius * 12;
    params.pathOptimizationRange = needs.radius * 30;
    params.separationWeight = 0;
    params.updateFlags = 0;
    params.obstacleAvoidanceType = 0;
    params.queryFilterType = 0;
    params.userData = 0;
    const index = crowd.raw.addAgent([point.x, point.y, point.z], params);
    Raw.destroy(params);
    return new CrowdMember(index, crowd.raw.getEditableAgent(index));
  }
  /** Makes a crowd with room for more or larger agents, as one can not grow, and moves everyone there. */
  private remake(radius: number) {
    const last = this._crowd;
    if (this.members.size >= this._capacity) {
      this._capacity = Math.max(FIRST_CAPACITY, this._capacity * 2);
    }
    this._radius = Math.max(this._radius, radius);
    const crowd = new Crowd(this._navMesh, { maxAgents: this._capacity, maxAgentRadius: this._radius });
    // The last one is the first of the crowd itself, which the others are made from
    for (const { index, divs, rings, depth } of Object.values(AVOIDANCE).reverse()) {
      const params = crowd.raw.getObstacleAvoidanceParams(0);
      params.velBias = VELOCITY_BIAS;
      params.adaptiveDivs = divs;
      params.adaptiveRings = rings;
      params.adaptiveDepth = depth;
      crowd.raw.setObstacleAvoidanceParams(index, params);
    }
    this._crowd = crowd;
    for (const member of this.members.values()) {
      const { raw } = member;
      const position = { x: member.x, y: member.y, z: member.z } as Vector3;
      const velocity = [member.velocityX, member.velocityZ];
      const moved = this.insert(crowd, position, {
        radius: raw.params.radius,
        height: raw.params.height,
        speed: raw.params.maxSpeed,
        acceleration: raw.params.maxAcceleration,
        avoidance: 'none'
      });
      member.index = moved.index;
      member.raw = moved.raw;
      member.place(position, velocity[0], velocity[1]);
      if (member.target) {
        this.setTarget(member, member.target.polygon, member.target.point);
      }
    }
    last?.destroy();
  }
}
