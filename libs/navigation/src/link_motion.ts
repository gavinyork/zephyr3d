import { Vector3 } from '@zephyr3d/base';
import type { NavLink } from '@zephyr3d/scene';

const EARTH_GRAVITY = 9.81;
/** Shortest time a jump takes, in seconds; one without height would take none */
const LEAST_JUMP_TIME = 0.05;
/** Lines an arc is drawn with */
const ARC_LINES = 24;

/** How someone gets over a link. */
export interface LinkMotion {
  /** Seconds it takes */
  duration: number;
  /** Where they are after some of them */
  at(time: number): Vector3;
  /** Corners of the line they follow */
  readonly line: readonly Vector3[];
}

/** Along straight lines from corner to corner, at one speed. */
function alongCorners(corners: readonly Vector3[], speed: number): LinkMotion {
  const lengths = corners.slice(1).map((corner, i) => Vector3.distance(corners[i], corner));
  const length = lengths.reduce((sum, value) => sum + value, 0);
  return {
    line: corners,
    duration: length === 0 ? 0 : length / speed,
    at(time) {
      let left = Math.min(time * speed, length);
      for (let i = 0; i < lengths.length; i++) {
        if (left <= lengths[i] && lengths[i] > 0) {
          return Vector3.lerp(corners[i], corners[i + 1], left / lengths[i]);
        }
        left -= lengths[i];
      }
      return corners[corners.length - 1].clone();
    }
  };
}

/** The way of something thrown so that it rises to some height above the higher end, and lands on the other. */
function alongArc(from: Vector3, to: Vector3, height: number, gravity: number): LinkMotion {
  const top = Math.max(from.y, to.y) + height;
  const rise = Math.sqrt((2 * (top - from.y)) / gravity);
  const duration = rise + Math.sqrt((2 * (top - to.y)) / gravity);
  const at = (time: number) => {
    const t = Math.min(time, duration);
    const point = Vector3.lerp(from, to, t / duration);
    point.y = top - (gravity / 2) * (t - rise) ** 2;
    return point;
  };
  return {
    duration,
    at,
    get line() {
      return Array.from({ length: ARC_LINES + 1 }, (_, i) => at((duration * i) / ARC_LINES));
    }
  };
}

/**
 * How an agent crosses a link from where it stands.
 *
 * @param speed - How fast it walks elsewhere.
 * @param gravity - Of the world it is in, 0 if that has none.
 */
export function planCrossing(
  link: NavLink,
  from: Vector3,
  to: Vector3,
  speed: number,
  gravity: number
): LinkMotion {
  from = from.clone();
  const pace = link.speed || speed;
  if (link.motion === 'climb') {
    // Over the edge at the top, whichever way it goes
    const edge = to.y > from.y ? new Vector3(from.x, to.y, from.z) : new Vector3(to.x, from.y, to.z);
    return alongCorners([from, edge, to], pace);
  }
  if (link.motion === 'jump') {
    const arc = alongArc(from, to, link.jumpHeight, Math.abs(gravity) || EARTH_GRAVITY);
    if (arc.duration > LEAST_JUMP_TIME) {
      return arc;
    }
  }
  return alongCorners([from, to], pace);
}

/**
 * The line along which agents get over a link by themselves, in world space, for drawing it.
 *
 * @returns Its corners, from the start to the end of the link.
 *
 * @public
 */
export function getNavLinkLine(link: NavLink): Vector3[] {
  const [start, end] = [link.start, link.end].map((point) =>
    link.worldMatrix.transformPointAffine(point, new Vector3())
  );
  return [...planCrossing(link, start, end, 1, 0).line];
}

/** Which way someone crossing faces, seen from above: ahead, but towards the ladder on a climb down. */
export function getHeading(link: NavLink, from: Vector3, to: Vector3): readonly [number, number] {
  const back = link.motion === 'climb' && to.y < from.y;
  return back ? [from.x - to.x, from.z - to.z] : [to.x - from.x, to.z - from.z];
}
