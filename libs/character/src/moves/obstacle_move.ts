import { Vector3 } from '@zephyr3d/base';
import type { CharacterMove, MoveContext, MoveTrigger, Obstacle, PathLeg } from '../core';
import { fits, isWayClear, offsetBy, PathFollower } from '../core';

const MAX_DROP = 1.6;
/** How tall the character is on its way, for each unit of its height: it bends its back and its knees */
const BENT = 0.55;
/** How far behind the face there is room to stand, tried in turn, where a ladder goes on up above the top */
const PAST_GRIP = [0.15, 0.35, 0.55];

/**
 * A way of getting onto or over an obstacle: what it is for, and how long it takes.
 *
 * @public
 */
export interface ObstacleAction {
  name: string;
  /** What it starts from: `'ground'`, `'air'`, or the name of another move, such as `'hang'`. */
  from: readonly string[];
  /** What has to be asked for; any of these will do. */
  trigger: readonly MoveTrigger[];
  /** Lowest and highest obstacle, above the feet. */
  height: readonly [number, number];
  /** Thinnest and thickest obstacle. Default: any. */
  depth?: readonly [number, number];
  /** Whether it is about what is behind the thing it holds on to, as at the top of a ladder. Default false. */
  pastGrip?: boolean;
  /** How fast the character has to go towards it at least, per second. Default 0. */
  minSpeed?: number;
  /** Where it ends: standing on `'top'`, or over the ground behind it, onto which the character then drops. */
  to: 'top' | 'beyond';
  /** How far below the top the ground behind it may be. Default 1.6. */
  maxDrop?: number;
  /** Seconds it takes to get up. */
  rise: number;
  /** Seconds it then takes to get onto the top, or over it at most: less if it was faster before. */
  across: number;
}

/** What {@link ObstacleMove} has found: what to do, about what, and the way it goes. @public */
export interface ObstacleAttempt {
  action: ObstacleAction;
  obstacle: Obstacle;
  legs: PathLeg[];
}

/**
 * The ways of getting onto and over obstacles that {@link ObstacleMove} knows by itself. The first that
 * fits is taken.
 *
 * @public
 */
export function getDefaultObstacleActions(): ObstacleAction[] {
  const low = [0.4, 1.3] as const;
  // Below what the hands take hold of
  const flying = [0.4, 2.05] as const;
  const hanging = [0.4, 2.5] as const;
  return [
    {
      // In the air as well, for a jump that came a bit early
      name: 'vault',
      from: ['ground', 'air'],
      trigger: ['jump'],
      height: low,
      depth: [0, 0.7],
      minSpeed: 2,
      to: 'beyond',
      rise: 0.25,
      across: 0.3
    },
    {
      // Too thin to stand on
      name: 'climb over',
      from: ['ground'],
      trigger: ['jump'],
      height: low,
      depth: [0, 0.15],
      to: 'beyond',
      rise: 0.45,
      across: 0.45
    },
    {
      name: 'climb over',
      from: ['air'],
      trigger: ['jump'],
      height: flying,
      depth: [0, 0.15],
      to: 'beyond',
      maxDrop: 3,
      rise: 0.5,
      across: 0.45
    },
    {
      name: 'climb over',
      from: ['hang'],
      trigger: ['jump', 'up'],
      height: hanging,
      depth: [0, 0.15],
      to: 'beyond',
      maxDrop: 3,
      rise: 0.5,
      across: 0.45
    },
    { name: 'climb', from: ['ground'], trigger: ['jump'], height: low, to: 'top', rise: 0.5, across: 0.3 },
    {
      name: 'climb',
      from: ['air'],
      trigger: ['touch'],
      height: flying,
      depth: [0.15, Infinity],
      to: 'top',
      rise: 0.5,
      across: 0.3
    },
    {
      name: 'climb',
      from: ['hang'],
      trigger: ['jump', 'up'],
      height: hanging,
      depth: [0.15, Infinity],
      to: 'top',
      rise: 0.5,
      across: 0.3
    },
    {
      name: 'climb',
      from: ['ladder'],
      trigger: ['up'],
      height: [0.3, 1.1],
      depth: [0.15, Infinity],
      pastGrip: true,
      to: 'top',
      rise: 0.4,
      across: 0.35
    }
  ];
}

/**
 * Gets a character onto or over what is in front of it: climbing onto a crate, vaulting over a fence,
 * pulling itself up from a ledge, getting off the top of a ladder.
 *
 * @remarks
 * What it does is a list of {@link ObstacleAction}. Another way of vaulting is another entry, not
 * another class. Without animations the character goes up, then over, along straight lines.
 *
 * @public
 */
export class ObstacleMove implements CharacterMove<ObstacleAttempt> {
  readonly name: string = 'obstacle';
  readonly from: readonly (string | null)[];
  /** What it can do. The first that fits is taken. */
  readonly actions: readonly ObstacleAction[];
  /** How thick obstacles are measured, and how far below them the ground behind is looked for */
  private readonly _maxDepth: number;
  private readonly _maxDrop: number;
  private _attempt: ObstacleAttempt | null;
  private _path: PathFollower | null;
  constructor(actions: readonly ObstacleAction[] = getDefaultObstacleActions()) {
    this.actions = actions;
    const from = new Set(actions.flatMap((action) => action.from));
    this.from = [...from].map((name) => (name === 'ground' || name === 'air' ? null : name));
    this._maxDepth = Math.max(0.2, ...actions.map(({ depth }) => depth?.[1] ?? 0).filter(Number.isFinite));
    this._maxDrop = Math.max(...actions.map(({ maxDrop }) => maxDrop ?? MAX_DROP));
    this._attempt = null;
    this._path = null;
  }
  /** What it is doing, or null. */
  get current(): ObstacleAttempt | null {
    return this._attempt;
  }
  find(context: MoveContext): ObstacleAttempt | null {
    for (const action of this.actions) {
      if (action.from.includes(context.situation) && context.isAsked(action.trigger)) {
        const { pastGrip, height } = action;
        for (const inset of pastGrip ? PAST_GRIP : [undefined]) {
          const options = { maxDepth: this._maxDepth, maxDrop: this._maxDrop, pastGrip, inset };
          const obstacle = context.scanAhead(height[0], height[1], options).found;
          const legs = obstacle && this.plan(context, action, obstacle);
          if (legs) {
            return { action, obstacle, legs };
          }
        }
      }
    }
    return null;
  }
  start(context: MoveContext, found: ObstacleAttempt) {
    this._attempt = found;
    this._path = new PathFollower(context.feet, found.legs);
    context.hold(found.obstacle.collider);
  }
  step(context: MoveContext, dt: number): 'running' | 'done' {
    const { action, obstacle, legs } = this._attempt!;
    const path = this._path!;
    const ahead = context.turnWithGrip(Vector3.scale(obstacle.normal, -1));
    context.facing.set(ahead);
    context.moveBy(context.turnWithGrip(path.advance(dt)));
    if (!path.done) {
      return 'running';
    }
    if (action.to === 'top') {
      context.land();
    } else {
      // On with the speed it went over with
      const { to, seconds } = legs[1];
      const speed = Math.hypot(to.x - legs[0].to.x, to.z - legs[0].to.z) / Math.max(seconds, 1e-3);
      context.velocity.set(Vector3.scale(ahead, speed));
    }
    return 'done';
  }
  stop() {
    this._attempt = null;
    this._path = null;
  }
  /**
   * The way an action goes about an obstacle, or null if it is not for it or something is in the way: up
   * to the height of the top, then across.
   */
  protected plan(context: MoveContext, action: ObstacleAction, obstacle: Obstacle): PathLeg[] | null {
    const { feet, velocity } = context;
    const body = action.pastGrip ? context.getBodyPastGrip() : context.body;
    const [thinnest, thickest] = action.depth ?? [0, Infinity];
    const depth = obstacle.depth ?? Infinity;
    const speed = -Vector3.dot(velocity, obstacle.normal);
    if (depth < thinnest || depth > thickest || speed < (action.minSpeed ?? 0)) {
      return null;
    }
    const isOver = action.to === 'beyond';
    const to = isOver ? obstacle.beyond : obstacle.stand;
    if (!to || (isOver && to.y - obstacle.landing!.y > (action.maxDrop ?? MAX_DROP))) {
      return null;
    }
    // Going over at a run, it comes nearer while it gets up. It never backs off for that.
    const up = new Vector3(feet.x, to.y, feet.z);
    if (isOver) {
      const gap = Vector3.dot(Vector3.sub(feet, obstacle.front, new Vector3()), obstacle.normal);
      const near = Math.min(0, body.radius + body.skinWidth - gap);
      up.set(offsetBy(up, obstacle.normal, near));
    }
    const bent = { ...body, height: Math.max(2 * body.radius, BENT * body.height) };
    if (!isWayClear(bent, [feet, up, to]) || !fits(context.body, to)) {
      return null;
    }
    const length = Math.hypot(to.x - up.x, to.z - up.z);
    return [
      { to: up, seconds: action.rise, eased: !isOver },
      {
        to,
        seconds: isOver ? Math.min(action.across, length / Math.max(speed, 0.1)) : action.across,
        eased: !isOver
      }
    ];
  }
}
