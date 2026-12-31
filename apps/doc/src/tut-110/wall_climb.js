import { Quaternion, Vector3 } from '@zephyr3d/base';
import { castBody, isWalkable, isWayClear, levelDirection, offsetBy } from '@zephyr3d/character';

const UP = new Vector3(0, 1, 0);
const DOWN = new Vector3(0, -1, 0);
const HAND = { type: 'sphere', radius: 0.12 };

// #region move
/**
 * Climbs any wall for as long as there is stamina. This is a move of the game: it uses what the package
 * exports, and nothing in the package knows of it.
 */
export class WallClimbMove {
  name = 'wall climb';
  // On foot, in the air, and down from a ledge
  from = [null, 'hang'];
  maxStamina = 8;
  stamina = 8;
  speed = 1.4;
  find(context) {
    const isAsked = context.active ? context.intent.up < -0.5 : context.isAsked(['jump', 'touch']);
    if (!isAsked || this.stamina <= 0 || (context.grounded && !context.jump)) {
      return null;
    }
    const ahead = context.active ? context.facing : levelDirection(context.intent.direction);
    return ahead.magnitudeSq > 0 ? this.reach(context, context.feet, ahead) : null;
  }
  start(context, found) {
    this.holdOn(context, found);
  }
  step(context, dt) {
    const { side, up, jump, drop } = context.intent;
    if (jump || drop) {
      context.rest = 0.3;
      if (jump) {
        context.velocity.set(Vector3.scale(context.facing, -3));
        context.velocity.y = 3;
      }
      return 'done';
    }
    const { body, feet, facing } = context;
    const way = new Vector3(-facing.z * side, up, facing.x * side).scaleBy(this.speed * dt);
    if (up < 0) {
      const ground = castBody(body, feet, DOWN, 0.05 - way.y, 0.01);
      if (ground && isWalkable(body, ground.normal)) {
        context.land();
        return 'done';
      }
    }
    const isMoving = way.magnitudeSq > 0;
    const next = isMoving ? this.reach(context, Vector3.add(feet, way, new Vector3()), facing) : null;
    const at = next ?? this.reach(context, feet, facing);
    this.stamina -= next ? way.magnitude : 0.2 * dt;
    if (!at || this.stamina <= 0) {
      context.rest = 0.5;
      return 'done';
    }
    this.holdOn(context, at);
    return 'running';
  }
  // Goes along with what it holds on to when that moves
  holdOn(context, { hit, feet }) {
    context.hold(hit.collider);
    context.facing.set(Vector3.scale(levelDirection(hit.normal), -1));
    context.moveTo(feet);
  }
  // The wall in front of the chest, and where the feet are there
  reach(context, feet, ahead) {
    const { body } = context;
    const chest = offsetBy(feet, UP, body.height * 0.7);
    const hit = body.world.shapeCast(HAND, chest, Quaternion.identity(), ahead, body.radius + 0.4, {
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
// #endregion move
