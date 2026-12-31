interface Face {
  a: number;
  b: number;
  c: number;
  /** Outward normal and distance of its plane */
  nx: number;
  ny: number;
  nz: number;
  d: number;
  /** Points in front of the plane that no other face has taken */
  outside: number[];
  alive: boolean;
}

/**
 * The convex hull of points, as triangles counterclockwise seen from outside.
 *
 * @remarks
 * Quickhull (Barber, Dobkin, Huhdanpaa, "The Quickhull Algorithm for Convex Hulls", ACM TOMS 1996):
 * starts from a tetrahedron, and replaces the faces that the point farthest outside of one of them
 * can see by a fan from the edge of what it sees, until no point is outside.
 *
 * @param points - xyz per point.
 * @returns Nine floats per triangle, or null if all points are in one plane.
 *
 * @internal
 */
export function convexHull(points: Float32Array): Float32Array<ArrayBuffer> | null {
  const count = points.length / 3;
  let extent = 0;
  for (let i = 0; i < points.length; i++) {
    extent = Math.max(extent, Math.abs(points[i]));
  }
  const eps = extent * 1e-6;
  const px = (i: number) => points[i * 3];
  const py = (i: number) => points[i * 3 + 1];
  const pz = (i: number) => points[i * 3 + 2];
  const height = (f: Face, i: number) => f.nx * px(i) + f.ny * py(i) + f.nz * pz(i) - f.d;
  const makeFace = (a: number, b: number, c: number): Face => {
    const ux = px(b) - px(a);
    const uy = py(b) - py(a);
    const uz = pz(b) - pz(a);
    const vx = px(c) - px(a);
    const vy = py(c) - py(a);
    const vz = pz(c) - pz(a);
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const length = Math.hypot(nx, ny, nz) || 1;
    nx /= length;
    ny /= length;
    nz /= length;
    const d = nx * px(a) + ny * py(a) + nz * pz(a);
    return { a, b, c, nx, ny, nz, d, outside: [], alive: true };
  };
  const farthest = (measure: (i: number) => number) => {
    let best = -1;
    let most = eps;
    for (let i = 0; i < count; i++) {
      const value = measure(i);
      if (value > most) {
        most = value;
        best = i;
      }
    }
    return best;
  };

  // The first tetrahedron: far apart points, so that its planes are well defined
  const p0 = 0;
  const p1 = farthest((i) => Math.hypot(px(i) - px(p0), py(i) - py(p0), pz(i) - pz(p0)));
  if (count < 4 || p1 < 0) {
    return null;
  }
  const lx = px(p1) - px(p0);
  const ly = py(p1) - py(p0);
  const lz = pz(p1) - pz(p0);
  const line = Math.hypot(lx, ly, lz);
  const p2 = farthest((i) => {
    const vx = px(i) - px(p0);
    const vy = py(i) - py(p0);
    const vz = pz(i) - pz(p0);
    return Math.hypot(ly * vz - lz * vy, lz * vx - lx * vz, lx * vy - ly * vx) / line;
  });
  if (p2 < 0) {
    return null;
  }
  const base = makeFace(p0, p1, p2);
  const p3 = farthest((i) => Math.abs(height(base, i)));
  if (p3 < 0) {
    return null;
  }
  const [q1, q2] = height(base, p3) > 0 ? [p2, p1] : [p1, p2];
  let faces = [makeFace(p0, q1, q2), makeFace(p0, p3, q1), makeFace(q1, p3, q2), makeFace(q2, p3, p0)];
  /** The face on the left of each edge, by its ends */
  const edges = new Map<number, Face>();
  const key = (from: number, to: number) => from * count + to;
  const link = (f: Face) => {
    edges.set(key(f.a, f.b), f);
    edges.set(key(f.b, f.c), f);
    edges.set(key(f.c, f.a), f);
  };
  const share = (candidates: readonly number[], among: readonly Face[]) => {
    for (const i of candidates) {
      let best: Face | null = null;
      let most = eps;
      for (const f of among) {
        const h = height(f, i);
        if (h > most) {
          most = h;
          best = f;
        }
      }
      best?.outside.push(i);
    }
  };
  faces.forEach(link);
  share(
    Array.from({ length: count }, (_, i) => i),
    faces
  );

  const open = faces.filter((f) => f.outside.length > 0);
  while (open.length > 0) {
    const face = open.pop()!;
    if (!face.alive || face.outside.length === 0) {
      continue;
    }
    let apex = face.outside[0];
    for (const i of face.outside) {
      if (height(face, i) > height(face, apex)) {
        apex = i;
      }
    }
    // Everything the point can see, walking from face to face, and the edge around it
    const seen: Face[] = [face];
    const rim: [number, number][] = [];
    face.alive = false;
    for (let at = 0; at < seen.length; at++) {
      const f = seen[at];
      for (const [from, to] of [
        [f.a, f.b],
        [f.b, f.c],
        [f.c, f.a]
      ]) {
        const next = edges.get(key(to, from))!;
        if (!next.alive) {
          continue;
        }
        if (height(next, apex) > eps) {
          next.alive = false;
          seen.push(next);
        } else {
          rim.push([from, to]);
        }
      }
    }
    const fan = rim.map(([from, to]) => makeFace(from, to, apex));
    fan.forEach(link);
    for (const f of seen) {
      share(
        f.outside.filter((i) => i !== apex),
        fan
      );
    }
    faces.push(...fan);
    open.push(...fan.filter((f) => f.outside.length > 0));
  }
  faces = faces.filter((f) => f.alive);
  const out = new Float32Array(faces.length * 9);
  faces.forEach((f, n) => {
    [f.a, f.b, f.c].forEach((i, corner) => {
      out[n * 9 + corner * 3] = px(i);
      out[n * 9 + corner * 3 + 1] = py(i);
      out[n * 9 + corner * 3 + 2] = pz(i);
    });
  });
  return out;
}
