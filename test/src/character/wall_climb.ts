import { Quaternion, Vector3 } from '@zephyr3d/base';
import type { PhysicsQueryHit } from '@zephyr3d/scene';
import type { CharacterMove, MoveContext } from '@zephyr3d/character';
import { castBody, isWalkable, isWayClear, levelDirection, offsetBy } from '@zephyr3d/character';

const UPRIGHT = Quaternion.identity();
const HAND = 0.12;

interface Hold {
  hit: PhysicsQueryHit;
  feet: Vector3;
}

/**
 * Climbs any wall for as long as there is stamina: a move as a game would write it, by what the package
 * exports. It takes over from walking and from jumping, and leaves getting onto the top to the obstacle
 * move.
 */
export class WallClimbMove implements CharacterMove<Hold> {
  readonly name: string = 'wall climb';
  readonly from = [null, 'hang'];
  stamina: number;
  /** How far it can go, up or sideways, in all */
  constructor(
    public maxStamina = 10,
    public speed = 1.2
  ) {
    this.stamina = maxStamina;
  }
  find(context: MoveContext): Hold | null {
    if (context.grounded) {
      this.stamina = this.maxStamina;
    }
    const isAsked = context.active ? context.intent.up < -0.5 : context.isAsked(['jump', 'touch']);
    if (!isAsked || this.stamina <= 0 || (context.grounded && !context.jump)) {
      return null;
    }
    const ahead = context.active ? context.facing : levelDirection(context.intent.direction);
    return ahead.magnitudeSq > 0 ? this.reach(context, context.feet, ahead) : null;
  }
  start(context: MoveContext, found: Hold) {
    this.hold(context, found);
  }
  step(context: MoveContext, dt: number) {
    const { side, up, jump, drop } = context.intent;
    if (jump || drop) {
      context.rest = 0.3;
      if (jump) {
        context.velocity.set(Vector3.scale(context.facing, -3));
        context.velocity.y = 3;
      }
      return 'done';
    }
    const right = new Vector3(-context.facing.z, 0, context.facing.x);
    const way = Vector3.scale(right, side * this.speed * dt);
    way.y = up * this.speed * dt;
    const { body, feet } = context;
    if (up < 0) {
      const ground = castBody(body, feet, new Vector3(0, -1, 0), 0.05 - way.y, 0.01);
      if (ground && isWalkable(body, ground.normal)) {
        context.land();
        return 'done';
      }
    }
    const next =
      way.magnitudeSq > 0 ? this.reach(context, Vector3.add(feet, way, new Vector3()), context.facing) : null;
    const at = next ?? this.reach(context, feet, context.facing);
    if (!at) {
      return 'done';
    }
    if (next) {
      this.stamina -= way.magnitude;
      if (this.stamina <= 0) {
        context.rest = 0.5;
        return 'done';
      }
    }
    this.hold(context, at);
    return 'running';
  }
  private hold(context: MoveContext, { hit, feet }: Hold) {
    context.hold(hit.collider);
    context.facing.set(Vector3.scale(levelDirection(hit.normal), -1));
    context.moveTo(feet);
  }
  /** The wall in front of the chest, and where the feet are there */
  private reach(context: MoveContext, feet: Vector3, ahead: Vector3): Hold | null {
    const { body } = context;
    const chest = offsetBy(feet, new Vector3(0, 1, 0), body.height * 0.7);
    const shape = { type: 'sphere', radius: HAND } as const;
    const hit = body.world.shapeCast(shape, chest, UPRIGHT, ahead, body.radius + 0.4, {
      exclude: body.exclude
    });
    if (!hit || hit.distance <= 0 || !context.isClimbable(hit)) {
      return null;
    }
    const normal = levelDirection(hit.normal);
    if (normal.magnitudeSq === 0 || isWalkable(body, hit.normal) || hit.normal.y < -0.3) {
      return null;
    }
    // As near as the body gets
    const wall = castBody(body, offsetBy(feet, normal, 0.3), Vector3.scale(normal, -1), 0.9);
    if (!wall || wall.distance <= body.skinWidth) {
      return null;
    }
    const to = offsetBy(feet, normal, 0.3 - wall.distance + body.skinWidth);
    return isWayClear(body, [context.feet, to]) ? { hit, feet: to } : null;
  }
}
