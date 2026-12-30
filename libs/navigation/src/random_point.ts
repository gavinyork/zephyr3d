/** Points of the outline a circle is taken as; they are on it, so nothing is further away than its radius */
const CIRCLE_POINTS = 32;

/** An outline seen from above: x and z of its corners in turn. @internal */
export type Outline = number[];

/** Its area; the sign tells which way around the corners go. */
function signedArea(outline: Outline) {
  let sum = 0;
  for (let i = 0; i < outline.length; i += 2) {
    const j = (i + 2) % outline.length;
    sum += outline[i] * outline[j + 1] - outline[j] * outline[i + 1];
  }
  return sum / 2;
}

/**
 * The part of a convex outline that is within a circle, by cutting an outline of the circle along
 * each of its edges (Sutherland, Hodgman, "Reentrant Polygon Clipping", CACM 1974).
 *
 * @internal
 */
export function clipToCircle(outline: Outline, x: number, z: number, radius: number): Outline {
  let out: Outline = [];
  for (let i = 0; i < CIRCLE_POINTS; i++) {
    const angle = (i / CIRCLE_POINTS) * Math.PI * 2;
    out.push(x + Math.cos(angle) * radius, z + Math.sin(angle) * radius);
  }
  const turn = Math.sign(signedArea(outline));
  for (let i = 0; i < outline.length && out.length > 0; i += 2) {
    const ax = outline[i];
    const az = outline[i + 1];
    const ex = outline[(i + 2) % outline.length] - ax;
    const ez = outline[(i + 3) % outline.length] - az;
    /** Above zero on the inner side of the edge */
    const side = (px: number, pz: number) => turn * (ex * (pz - az) - ez * (px - ax));
    const kept: Outline = [];
    for (let j = 0; j < out.length; j += 2) {
      const px = out[j];
      const pz = out[j + 1];
      const qx = out[(j + 2) % out.length];
      const qz = out[(j + 3) % out.length];
      const p = side(px, pz);
      const q = side(qx, qz);
      if (p >= 0) {
        kept.push(px, pz);
      }
      if ((p > 0 && q < 0) || (p < 0 && q > 0)) {
        const t = p / (p - q);
        kept.push(px + (qx - px) * t, pz + (qz - pz) * t);
      }
    }
    out = kept;
  }
  return out;
}

/**
 * Picks a point anywhere on convex outlines, each part of them as likely as any other.
 *
 * @remarks
 * Goes through them once: each takes the place of the one picked before with the chance that its
 * area is of the area so far. This is how Detour picks a polygon around a circle; cutting the
 * polygons to the circle first is what recast4j does to keep the point within it.
 *
 * @returns Which outline, and where on it, or null if none has any area.
 *
 * @internal
 */
export function pickPoint(outlines: Iterable<Outline>, random: () => number = Math.random) {
  let picked: { index: number; outline: Outline } | null = null;
  let total = 0;
  let index = 0;
  for (const outline of outlines) {
    const area = Math.abs(signedArea(outline));
    total += area;
    if (area > 0 && random() * total < area) {
      picked = { index, outline };
    }
    index++;
  }
  if (!picked) {
    return null;
  }
  // The same for the triangles of the outline
  const { outline } = picked;
  const [x, z] = outline;
  let corner = 2;
  total = 0;
  for (let i = 2; i + 3 < outline.length; i += 2) {
    const area = Math.abs(signedArea([x, z, outline[i], outline[i + 1], outline[i + 2], outline[i + 3]]));
    total += area;
    if (area > 0 && random() * total < area) {
      corner = i;
    }
  }
  const across = Math.sqrt(random());
  const along = random();
  const b = across * (1 - along);
  const c = across * along;
  return {
    index: picked.index,
    x: x + (outline[corner] - x) * b + (outline[corner + 2] - x) * c,
    z: z + (outline[corner + 1] - z) * b + (outline[corner + 3] - z) * c
  };
}
