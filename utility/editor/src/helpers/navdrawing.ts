/**
 * What the ground and the links of the navigation look like in the scene view.
 */
import { Vector3, Vector4 } from '@zephyr3d/base';
import type { NavLink } from '@zephyr3d/scene';
import { getNavLinkLine } from '@zephyr3d/navigation';
import type { NavLinkState } from '../core/services/navmeshes';

const DEAR = new Vector3(0.68, 0.4, 1);
const CHEAP = new Vector3(0.25, 0.65, 1);
const FORBIDDEN = new Vector3(1, 0.3, 0.25);

/** Color of ground that costs more or less than the ordinary, or, with null, may not be walked on. */
export function getGroundColor(cost: number | null): Vector3 {
  return cost === null ? FORBIDDEN : cost < 1 ? CHEAP : DEAR;
}

export const NAV_LINK_COLORS: Record<NavLinkState, Vector4> = {
  off: new Vector4(0.45, 0.45, 0.45, 1),
  unknown: new Vector4(0.85, 0.85, 0.85, 1),
  connected: new Vector4(0.1, 0.6, 1, 1),
  apart: new Vector4(1, 0.3, 0.25, 1)
};

/** Size of the marks at the ends of a link and of its arrows, in world units */
const MARK_SIZE = 0.15;
const ARROW_SIZE = 0.25;

const drawings: WeakMap<NavLink, { key: string; drawing: readonly Vector3[] }> = new WeakMap();

/**
 * The lines to draw for a link: the way agents get over it, with marks at its ends and an arrow
 * wherever one can go.
 *
 * @returns Pairs of points in world space, the same array for as long as nothing has changed.
 */
export function drawNavLink(link: NavLink): readonly Vector3[] {
  const { worldMatrix, start, end, motion, jumpHeight, twoWay } = link;
  const key = [...worldMatrix, ...start, ...end, motion, jumpHeight, twoWay].join();
  const last = drawings.get(link);
  if (last?.key === key) {
    return last.drawing;
  }
  const line = getNavLinkLine(link);
  const drawing: Vector3[] = [];
  const draw = (...corners: Vector3[]) => {
    for (let i = 1; i < corners.length; i++) {
      drawing.push(corners[i - 1], corners[i]);
    }
  };
  const arrow = (from: Vector3, tip: Vector3) => {
    const back = Vector3.sub(from, tip).inplaceNormalize();
    // Level, unless it points up or down
    const isUpright = Math.abs(back.y) > 0.99;
    const side = isUpright ? new Vector3(1, 0, 0) : new Vector3(-back.z, 0, back.x).inplaceNormalize();
    for (const sign of [-1, 1]) {
      const barb = Vector3.add(back, Vector3.scale(side, sign * 0.5));
      draw(tip, Vector3.add(tip, Vector3.scale(barb, ARROW_SIZE)));
    }
  };
  draw(...line);
  for (const { x, y, z } of [line[0], line[line.length - 1]]) {
    const marks = [
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
      [1, 0]
    ];
    draw(...marks.map(([alongX, alongZ]) => new Vector3(x + alongX * MARK_SIZE, y, z + alongZ * MARK_SIZE)));
  }
  arrow(line[line.length - 2], line[line.length - 1]);
  if (twoWay) {
    arrow(line[1], line[0]);
  }
  drawings.set(link, { key, drawing });
  return drawing;
}
