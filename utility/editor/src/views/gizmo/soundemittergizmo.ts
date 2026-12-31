import type { Camera, Scene, SceneNode, SoundEmitterRange } from '@zephyr3d/scene';
import { SoundEmitter } from '@zephyr3d/scene';
import type { Nullable } from '@zephyr3d/base';
import { Vector3, Vector4 } from '@zephyr3d/base';
import type { Primitive } from '@zephyr3d/scene';
import type { AALineBatch, PostGizmoRenderer } from './postgizmo';
import { PostGizmoRenderer as Renderer } from './postgizmo';
import { getSoundEmitterIconSegments, SOUND_EMITTER_PROXY_COLOR } from '../../helpers/proxy';

/** Area heard at full volume */
const COLOR_INNER = new Vector4(1, 0.82, 0.25, 1);
/** Where the sound has faded out */
const COLOR_OUTER = new Vector4(1, 0.45, 0.15, 1);
/** Directivity cones and the radii within which the sound loses its direction */
const COLOR_DETAIL = new Vector4(0.35, 0.8, 1, 1);
const LINE_WIDTH = 1.5;
/** Width in pixels of the loudspeaker, wider than the one pixel its proxy mesh is drawn with */
const ICON_LINE_WIDTH = 2.5;
/** Loudspeakers farther than this from the camera, in world units, keep only their thin lines */
const ICON_MAX_DISTANCE = 300;
/** Segments of a whole circle */
const SEGMENTS = 48;
/** Length of the directivity cones, in meters, when the shape gives none */
const DEFAULT_CONE_LENGTH = 2;

type Layer = 'inner' | 'outer' | 'detail';
const LAYERS: readonly Layer[] = ['inner', 'outer', 'detail'];
const LAYER_COLORS: Record<Layer, Vector4> = { inner: COLOR_INNER, outer: COLOR_OUTER, detail: COLOR_DETAIL };

type Entry = {
  /** What the lines were made of */
  key: string;
  batches: Record<Layer, Nullable<AALineBatch>>;
};

/** Segments, two points of three floats each, in meters along the axes of the emitter */
type Segments = number[];

/**
 * Draws where the selected sound emitters can be heard: the area of full volume, where the sound
 * has faded out, the directivity cones and the radii within which it loses its direction.
 */
export class SoundEmitterGizmo {
  private readonly _renderer: PostGizmoRenderer;
  private readonly _entries: Map<SoundEmitter, Entry>;
  /** Loudspeakers drawn with wide lines over the thin ones of their proxies */
  private readonly _icons: Map<SceneNode, AALineBatch>;
  private _iconPrimitive: Nullable<Primitive>;
  private _iconCount: number;
  constructor(renderer: PostGizmoRenderer) {
    this._renderer = renderer;
    this._entries = new Map();
    this._icons = new Map();
    this._iconPrimitive = null;
    this._iconCount = 0;
  }
  /** Whether anything is drawn, so the gizmo renderer has to run. */
  get active() {
    for (const icon of this._icons.values()) {
      if (icon.enabled) {
        return true;
      }
    }
    for (const entry of this._entries.values()) {
      if (LAYERS.some((layer) => entry.batches[layer]?.enabled)) {
        return true;
      }
    }
    return false;
  }
  /**
   * @param scene - The scene edited, null to draw nothing
   * @param selected - Nodes selected; emitters among them and under them are drawn
   * @param camera - Camera of the viewport, null to draw nothing
   * @param icons - Emitters with their proxies, whose loudspeakers are drawn wider while shown
   */
  update(
    scene: Nullable<Scene>,
    selected: SceneNode[],
    camera: Nullable<Camera>,
    icons: readonly { emitter: SceneNode; proxy: SceneNode }[] = []
  ) {
    this.updateIcons(scene && camera ? icons : [], camera);
    const emitters = new Set<SoundEmitter>();
    if (scene && camera) {
      for (const node of selected) {
        if (node.scene === scene) {
          node.iterate((child) => {
            if (child instanceof SoundEmitter) {
              emitters.add(child);
            }
            return false;
          });
        }
      }
    }
    for (const [emitter, entry] of this._entries) {
      if (!emitters.has(emitter)) {
        this.release(entry);
        this._entries.delete(emitter);
      }
    }
    for (const emitter of emitters) {
      const range = emitter.getAudibleRange();
      const metersPerUnit = scene!.metersPerUnit || 1;
      // Infinity is written as null, which no finite setting is
      const key = range ? `${metersPerUnit}:${JSON.stringify(range)}` : '';
      let entry = this._entries.get(emitter);
      if (!entry) {
        entry = { key: '\0', batches: { inner: null, outer: null, detail: null } };
        this._entries.set(emitter, entry);
      }
      if (entry.key !== key) {
        this.release(entry);
        entry.key = key;
        if (range) {
          const lines = buildRangeLines(range);
          for (const layer of LAYERS) {
            if (lines[layer].length > 0) {
              const batch: AALineBatch = {
                primitive: Renderer.createAALineBatch(new Float32Array(lines[layer])),
                count: lines[layer].length / 6,
                worldMatrix: emitter.worldMatrix.clone(),
                width: LINE_WIDTH,
                color: LAYER_COLORS[layer],
                enabled: true
              };
              this._renderer.addAALineBatch(batch);
              entry.batches[layer] = batch;
            }
          }
        }
      }
      for (const layer of LAYERS) {
        const batch = entry.batches[layer];
        if (batch) {
          setPoseMatrix(batch.worldMatrix, emitter.worldMatrix, 1 / metersPerUnit);
        }
      }
    }
  }
  dispose() {
    for (const entry of this._entries.values()) {
      this.release(entry);
    }
    this._entries.clear();
    this.updateIcons([], null);
    this._iconPrimitive?.dispose();
    this._iconPrimitive = null;
  }
  private updateIcons(icons: readonly { emitter: SceneNode; proxy: SceneNode }[], camera: Nullable<Camera>) {
    const shown = new Set<SceneNode>();
    const eye = camera?.getWorldPosition() ?? null;
    for (const { emitter, proxy } of icons) {
      if (proxy.hidden || !eye) {
        continue;
      }
      const m = emitter.worldMatrix;
      if (Vector3.distance(eye, new Vector3(m[12], m[13], m[14])) > ICON_MAX_DISTANCE) {
        continue;
      }
      shown.add(emitter);
      let icon = this._icons.get(emitter);
      if (!icon) {
        if (!this._iconPrimitive) {
          const segments = getSoundEmitterIconSegments();
          this._iconPrimitive = Renderer.createAALineBatch(segments);
          this._iconCount = segments.length / 6;
        }
        // All share the primitive, each with the matrix of its emitter
        icon = {
          primitive: this._iconPrimitive,
          count: this._iconCount,
          worldMatrix: proxy.worldMatrix.clone(),
          width: ICON_LINE_WIDTH,
          color: SOUND_EMITTER_PROXY_COLOR,
          enabled: true
        };
        this._renderer.addAALineBatch(icon);
        this._icons.set(emitter, icon);
      }
      icon.worldMatrix.set(proxy.worldMatrix);
    }
    for (const [emitter, icon] of this._icons) {
      if (!shown.has(emitter)) {
        this._renderer.removeAALineBatch(icon);
        this._icons.delete(emitter);
      }
    }
  }
  private release(entry: Entry) {
    for (const layer of LAYERS) {
      const batch = entry.batches[layer];
      if (batch) {
        this._renderer.removeAALineBatch(batch);
        batch.primitive.dispose();
        entry.batches[layer] = null;
      }
    }
  }
}

/**
 * The emitter's position and axes, scale left out as distances of sounds do not scale with the
 * node, the -Z axis kept as it faces along it; lines in meters are scaled to world units.
 */
function setPoseMatrix(out: Float32Array, m: Float32Array, scale: number) {
  let bx = m[8];
  let by = m[9];
  let bz = m[10];
  let len = Math.hypot(bx, by, bz);
  if (len < 1e-12) {
    bx = 0;
    by = 0;
    bz = 1;
  } else {
    bx /= len;
    by /= len;
    bz /= len;
  }
  const d = m[4] * bx + m[5] * by + m[6] * bz;
  let ux = m[4] - bx * d;
  let uy = m[5] - by * d;
  let uz = m[6] - bz * d;
  len = Math.hypot(ux, uy, uz);
  if (len < 1e-12) {
    // Up along back: any square axis
    const ax = Math.abs(bx) < 0.9 ? 1 : 0;
    const ay = 1 - ax;
    ux = ax - bx * (ax * bx + ay * by);
    uy = ay - by * (ax * bx + ay * by);
    uz = -bz * (ax * bx + ay * by);
    len = Math.hypot(ux, uy, uz);
  }
  ux /= len;
  uy /= len;
  uz /= len;
  // Right = up x back
  const rx = uy * bz - uz * by;
  const ry = uz * bx - ux * bz;
  const rz = ux * by - uy * bx;
  out[0] = rx * scale;
  out[1] = ry * scale;
  out[2] = rz * scale;
  out[3] = 0;
  out[4] = ux * scale;
  out[5] = uy * scale;
  out[6] = uz * scale;
  out[7] = 0;
  out[8] = bx * scale;
  out[9] = by * scale;
  out[10] = bz * scale;
  out[11] = 0;
  out[12] = m[12];
  out[13] = m[13];
  out[14] = m[14];
  out[15] = 1;
}

/**
 * Lines showing a range, in meters along the axes of the emitter (X right, Y up, Z back; the sound
 * faces -Z).
 * @internal
 */
export function buildRangeLines(range: SoundEmitterRange): Record<Layer, Segments> {
  const inner: Segments = [];
  const outer: Segments = [];
  const detail: Segments = [];
  const [e0, e1, e2] = range.extents;
  const falloff = range.falloff;
  const fades = Number.isFinite(falloff) && falloff > 0;
  switch (range.shape) {
    case 'sphere':
      sphere(inner, [0, 0, 0], e0);
      if (fades) {
        sphere(outer, [0, 0, 0], e0 + falloff);
      }
      break;
    case 'box':
      roundedBox(inner, e0, e1, e2, 0);
      if (fades) {
        roundedBox(outer, e0, e1, e2, falloff);
      }
      break;
    case 'capsule':
      capsule(inner, e0, e1);
      if (fades) {
        // The distance is from the segment less the radius: the same segment, a larger radius
        const segment = Math.max(e0 - e1, 0);
        capsule(outer, segment + e1 + falloff, e1 + falloff);
      }
      break;
    case 'cone': {
      // The tip is behind the emitter by the offset
      const tip: Vec3 = [0, 0, range.coneOffset];
      const sphereRadius = range.coneSphereRadius;
      if (sphereRadius < e0) {
        cone(inner, tip, e0, e1);
        if (fades) {
          cone(outer, tip, e0 + falloff, e1 + e2);
        }
      }
      if (sphereRadius > 0) {
        sphere(inner, tip, sphereRadius);
        if (range.coneSphereFalloff > 0) {
          sphere(outer, tip, sphereRadius + range.coneSphereFalloff);
        }
      }
      break;
    }
    default:
      break;
  }
  if (range.directivity) {
    let length = DEFAULT_CONE_LENGTH;
    if (range.shape === 'sphere' || range.shape === 'cone') {
      length = e0 > 0 ? e0 : length;
    } else if (range.shape === 'box') {
      length = Math.max(e0, e1, e2) || length;
    } else if (range.shape === 'capsule') {
      length = e1 > 0 ? e1 : length;
    }
    // Whole openings: the cone reaches half of it from straight ahead
    directivityCone(detail, length, range.directivity.innerAngle * 0.5, 8);
    directivityCone(detail, length, range.directivity.outerAngle * 0.5, 4);
  }
  for (const radius of range.nonSpatializedRadius) {
    if (radius > 0) {
      circle(detail, [0, 0, 0], [1, 0, 0], [0, 0, 1], radius, 0, Math.PI * 2);
    }
  }
  return { inner, outer, detail };
}

type Vec3 = [number, number, number];

/** An arc about a center in the plane of two unit axes, from one angle to another */
function circle(out: Segments, center: Vec3, u: Vec3, v: Vec3, radius: number, a0: number, a1: number) {
  const n = Math.max(2, Math.ceil((SEGMENTS * Math.abs(a1 - a0)) / (Math.PI * 2)));
  let px = 0;
  let py = 0;
  let pz = 0;
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    const c = Math.cos(a) * radius;
    const s = Math.sin(a) * radius;
    const x = center[0] + u[0] * c + v[0] * s;
    const y = center[1] + u[1] * c + v[1] * s;
    const z = center[2] + u[2] * c + v[2] * s;
    if (i > 0) {
      out.push(px, py, pz, x, y, z);
    }
    px = x;
    py = y;
    pz = z;
  }
}

function line(out: Segments, a: Vec3, b: Vec3) {
  out.push(a[0], a[1], a[2], b[0], b[1], b[2]);
}

/** Three great circles, one about each axis */
function sphere(out: Segments, center: Vec3, radius: number) {
  if (radius <= 0) {
    return;
  }
  circle(out, center, [0, 1, 0], [0, 0, 1], radius, 0, Math.PI * 2);
  circle(out, center, [1, 0, 0], [0, 0, 1], radius, 0, Math.PI * 2);
  circle(out, center, [1, 0, 0], [0, 1, 0], radius, 0, Math.PI * 2);
}

/**
 * A box grown by a distance in every direction, as the sound fades from the box: its outline in
 * each of the three planes through its center, with round corners; a plain box without growth.
 */
function roundedBox(out: Segments, ex: number, ey: number, ez: number, grow: number) {
  if (grow <= 0) {
    const corners: Vec3[] = [];
    for (const z of [-ez, ez]) {
      corners.push([-ex, -ey, z], [ex, -ey, z], [ex, ey, z], [-ex, ey, z]);
    }
    for (let i = 0; i < 4; i++) {
      line(out, corners[i], corners[(i + 1) % 4]);
      line(out, corners[i + 4], corners[((i + 1) % 4) + 4]);
      line(out, corners[i], corners[i + 4]);
    }
    return;
  }
  const planes: [Vec3, Vec3, number, number][] = [
    [[1, 0, 0], [0, 1, 0], ex, ey],
    [[1, 0, 0], [0, 0, 1], ex, ez],
    [[0, 1, 0], [0, 0, 1], ey, ez]
  ];
  for (const [u, v, hu, hv] of planes) {
    const at = (a: number, b: number): Vec3 => [
      u[0] * a + v[0] * b,
      u[1] * a + v[1] * b,
      u[2] * a + v[2] * b
    ];
    // Straight edges pushed out, then quarter circles round the corners
    line(out, at(-hu, -hv - grow), at(hu, -hv - grow));
    line(out, at(hu + grow, -hv), at(hu + grow, hv));
    line(out, at(hu, hv + grow), at(-hu, hv + grow));
    line(out, at(-hu - grow, hv), at(-hu - grow, -hv));
    const corners: [number, number, number][] = [
      [hu, hv, 0],
      [-hu, hv, Math.PI * 0.5],
      [-hu, -hv, Math.PI],
      [hu, -hv, Math.PI * 1.5]
    ];
    for (const [cu, cv, a0] of corners) {
      circle(out, at(cu, cv), u, v, grow, a0, a0 + Math.PI * 0.5);
    }
  }
}

/** A capsule along Y, its whole length twice the half height, caps included */
function capsule(out: Segments, halfHeight: number, radius: number) {
  if (halfHeight <= radius) {
    sphere(out, [0, 0, 0], radius);
    return;
  }
  if (radius <= 0) {
    line(out, [0, -halfHeight, 0], [0, halfHeight, 0]);
    return;
  }
  const h = halfHeight - radius;
  circle(out, [0, h, 0], [1, 0, 0], [0, 0, 1], radius, 0, Math.PI * 2);
  circle(out, [0, -h, 0], [1, 0, 0], [0, 0, 1], radius, 0, Math.PI * 2);
  for (const [x, z] of [
    [radius, 0],
    [-radius, 0],
    [0, radius],
    [0, -radius]
  ]) {
    line(out, [x, -h, z], [x, h, z]);
  }
  for (const u of [
    [1, 0, 0],
    [0, 0, 1]
  ] as Vec3[]) {
    circle(out, [0, h, 0], u, [0, 1, 0], radius, 0, Math.PI);
    circle(out, [0, -h, 0], u, [0, 1, 0], radius, Math.PI, Math.PI * 2);
  }
}

/**
 * The area of a cone shape: within a radius of its tip and an angle from straight ahead (-Z), in
 * degrees; the whole sphere from 180.
 */
function cone(out: Segments, tip: Vec3, radius: number, angle: number) {
  if (radius <= 0) {
    return;
  }
  if (angle >= 180) {
    sphere(out, tip, radius);
    return;
  }
  const a = (Math.max(angle, 0) * Math.PI) / 180;
  const ahead = radius * Math.cos(a);
  const rim = radius * Math.sin(a);
  const rimCenter: Vec3 = [tip[0], tip[1], tip[2] - ahead];
  circle(out, rimCenter, [1, 0, 0], [0, 1, 0], rim, 0, Math.PI * 2);
  for (const [x, y] of [
    [rim, 0],
    [-rim, 0],
    [0, rim],
    [0, -rim]
  ]) {
    line(out, tip, [rimCenter[0] + x, rimCenter[1] + y, rimCenter[2]]);
  }
  // The round front, across in two planes; angles from -Z
  const back: Vec3 = [0, 0, -1];
  circle(out, tip, back, [1, 0, 0], radius, -a, a);
  circle(out, tip, back, [0, 1, 0], radius, -a, a);
}

/** A directivity cone from the emitter, half an opening in degrees from straight ahead (-Z) */
function directivityCone(out: Segments, length: number, halfAngle: number, spokes: number) {
  if (halfAngle >= 180 || length <= 0) {
    return;
  }
  const a = (Math.max(halfAngle, 0) * Math.PI) / 180;
  const ahead = length * Math.cos(a);
  const rim = length * Math.sin(a);
  const center: Vec3 = [0, 0, -ahead];
  circle(out, center, [1, 0, 0], [0, 1, 0], rim, 0, Math.PI * 2);
  for (let i = 0; i < spokes; i++) {
    const t = (i / spokes) * Math.PI * 2;
    line(out, [0, 0, 0], [Math.cos(t) * rim, Math.sin(t) * rim, -ahead]);
  }
}
