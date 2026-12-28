import type { Vector3 } from '@zephyr3d/base';

/**
 * How a sound gets quieter with distance, over {@link AttenuationSettings.falloffDistance}:
 *
 * - `linear`: evenly down to silence.
 * - `logarithmic`: loud for a while, then quickly quieter, silent at the end.
 * - `inverse`: very quickly quieter near the sound, then slowly, never quite silent.
 * - `logReverse`: stays loud for most of the way, then drops off steeply near the end.
 * - `naturalSound`: like sound in the open, the same number of decibels quieter for each meter,
 *   reaching {@link AttenuationSettings.dbAtMax} at the end.
 * - `custom`: follows {@link AttenuationSettings.curve}.
 *
 * @public
 */
export type AttenuationModel =
  | 'linear'
  | 'logarithmic'
  | 'inverse'
  | 'logReverse'
  | 'naturalSound'
  | 'custom';

/**
 * Shape of the area a sound plays at full volume in, which it fades out from:
 *
 * - `sphere`: a ball of {@link AttenuationSettings.radius} around the sound.
 * - `box`: a box of {@link AttenuationSettings.boxExtents}, turned with the sound.
 * - `capsule`: a rounded rod along the up axis of the sound, as for a river or a road.
 * - `cone`: heard in front of the sound only, as for a loudspeaker over a stage.
 *
 * @public
 */
export type AttenuationShape = 'sphere' | 'box' | 'capsule' | 'cone';

/**
 * What a `naturalSound` attenuation does beyond its falloff distance:
 *
 * - `continues`: keeps getting quieter at the same rate.
 * - `hold`: stays at {@link AttenuationSettings.dbAtMax}.
 * - `silent`: is silent.
 *
 * @public
 */
export type NaturalSoundFalloff = 'continues' | 'hold' | 'silent';

/**
 * How a 3D sound fades out with distance, in meters.
 * @public
 */
export interface AttenuationSettings {
  /** Whether the sound gets quieter with distance at all. Default true. */
  enabled?: boolean;
  /** How the volume falls off with distance. Default `linear`. */
  model?: AttenuationModel;
  /** Shape of the area heard at full volume. Default `sphere`. */
  shape?: AttenuationShape;
  /** Radius of the sphere, or of the round end of the cone, heard at full volume. Default 4. */
  radius?: number;
  /** Half the size of the box heard at full volume along each axis of the sound. Default 4, 4, 4. */
  boxExtents?: readonly [number, number, number];
  /** Half the length of the capsule, round ends included. Default 4. */
  capsuleHalfHeight?: number;
  /** Radius of the capsule. Default 0. */
  capsuleRadius?: number;
  /** Half the opening of the cone heard at full volume, in degrees. Default 30. */
  coneAngle?: number;
  /** Degrees beyond the cone over which it fades out. Default 30. */
  coneFalloffAngle?: number;
  /** How far behind the sound the tip of the cone is. Default 0. */
  coneOffset?: number;
  /** Radius of a ball around the tip of the cone also heard at full volume, as behind a speaker. Default 0. */
  coneSphereRadius?: number;
  /** Distance over which that ball fades out. Default 0. */
  coneSphereFalloff?: number;
  /** Distance beyond the area heard at full volume over which the sound fades out. Default 36. */
  falloffDistance?: number;
  /** Volume in decibels at the falloff distance, for the `naturalSound` model. Default -60. */
  dbAtMax?: number;
  /** What the `naturalSound` model does beyond the falloff distance. Default `continues`. */
  naturalSoundFalloff?: NaturalSoundFalloff;
  /**
   * Volume against distance for the `custom` model: pairs of the distance as a fraction of the
   * falloff distance and the volume from 0 to 1, joined by straight lines.
   */
  curve?: ReadonlyArray<readonly [number, number]>;
  /** Whether distant sounds also get muffled, as air soaks up high pitches. Default false. */
  airAbsorption?: boolean;
  /** Distance up to which the sound is muffled by `airAbsorptionFrequencyMin` only. Default 30. */
  airAbsorptionDistanceMin?: number;
  /** Distance from which the sound is muffled by `airAbsorptionFrequencyMax`. Default 60. */
  airAbsorptionDistanceMax?: number;
  /** Highest pitch heard up to the near distance, in hertz. Default 20000, nothing removed. */
  airAbsorptionFrequencyMin?: number;
  /**
   * Highest pitch heard from the far distance, in hertz; lower it, to a few thousand, for distant
   * sounds to be muffled. Default 20000, nothing removed.
   */
  airAbsorptionFrequencyMax?: number;
  /** Whether the muffling changes evenly to the ear between the two distances. Default false. */
  airAbsorptionLogScale?: boolean;
  /**
   * Distance within which the sound starts to lose its direction, coming from all round rather
   * than from where it is. 0 keeps its direction. Default 0.
   */
  nonSpatializedRadiusStart?: number;
  /**
   * Distance within which the sound has no direction at all; 0 fades it in all the way to the
   * sound. Default 0.
   */
  nonSpatializedRadiusEnd?: number;
}

/**
 * How a sound is louder in front of it than behind, as a loudspeaker or a person talking.
 *
 * @remarks
 * The sound faces along the -Z axis of what it is attached to. Within the inner cone it plays at
 * full volume, outside the outer cone at {@link DirectivitySettings.outerVolume}, and in between
 * it fades from one to the other. This adds to the attenuation and works with any of its shapes.
 *
 * @public
 */
export interface DirectivitySettings {
  /** Opening of the cone heard at full volume, in degrees. Default 360, all round. */
  innerAngle?: number;
  /** Opening of the cone beyond which the sound is at its outer volume, in degrees. Default 360. */
  outerAngle?: number;
  /** Volume outside the outer cone, 0 to 1. Default 0. */
  outerVolume?: number;
  /**
   * Highest pitch heard outside the outer cone, in hertz, for the sound to be muffled behind as
   * well as quieter. Default 20000, nothing removed.
   */
  outerLowpass?: number;
}

/** Distances a sound counts as heard at any distance from, in meters */
export const MAX_WORLD_DISTANCE = 20971.52;
/** Range of filter cutoffs, in hertz */
export const MIN_FILTER_FREQUENCY = 20;
export const MAX_FILTER_FREQUENCY = 20000;
/** Volume counted as silent at the end of a custom curve */
const MIN_ATTENUATION_VALUE = 1e-3;
/** Decibels a `naturalSound` attenuation reaches its end at, when it continues */
const MIN_ATTENUATION_DB = -60;
/** Shortest falloff distance in meters, and the matching shortest distance */
const MIN_FALLOFF = 0.01;
/** Shortest falloff of the cone angle in degrees */
const MIN_ANGLE_FALLOFF = 1;

/**
 * Attenuation with all its settings filled in; extents as one vector the way each shape reads it:
 * the radius for a sphere, the half sizes for a box, the half height and radius for a capsule, the
 * radius, angle and falloff angle for a cone.
 * @internal
 */
export interface ResolvedAttenuation {
  enabled: boolean;
  model: AttenuationModel;
  shape: AttenuationShape;
  extents: [number, number, number];
  coneOffset: number;
  coneSphereRadius: number;
  coneSphereFalloff: number;
  falloffDistance: number;
  dbAtMax: number;
  naturalSoundFalloff: NaturalSoundFalloff;
  curve: [number, number][];
  airAbsorption: boolean;
  airAbsorptionDistanceMin: number;
  airAbsorptionDistanceMax: number;
  airAbsorptionFrequencyMin: number;
  airAbsorptionFrequencyMax: number;
  airAbsorptionLogScale: boolean;
  nonSpatializedRadiusStart: number;
  nonSpatializedRadiusEnd: number;
}

/**
 * Directivity with its settings filled in.
 * @internal
 */
export interface ResolvedDirectivity {
  innerAngle: number;
  outerAngle: number;
  outerVolume: number;
  outerLowpass: number;
}

/** @internal */
export function resolveAttenuation(s?: AttenuationSettings): ResolvedAttenuation {
  const o = s ?? {};
  const shape = o.shape ?? 'sphere';
  const nonNegative = (v: number | undefined, d: number) => Math.max(0, finite(v, d));
  let extents: [number, number, number];
  switch (shape) {
    case 'box': {
      const e = o.boxExtents ?? [4, 4, 4];
      extents = [nonNegative(e[0], 4), nonNegative(e[1], 4), nonNegative(e[2], 4)];
      break;
    }
    case 'capsule':
      extents = [nonNegative(o.capsuleHalfHeight, 4), nonNegative(o.capsuleRadius, 0), 0];
      break;
    case 'cone':
      extents = [
        nonNegative(o.radius, 4),
        Math.min(nonNegative(o.coneAngle, 30), 180),
        nonNegative(o.coneFalloffAngle, 30)
      ];
      break;
    default:
      extents = [nonNegative(o.radius, 4), 0, 0];
      break;
  }
  const curve = (o.curve ?? [])
    .filter((k) => Number.isFinite(k[0]) && Number.isFinite(k[1]))
    .map((k) => [k[0], k[1]] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  return {
    enabled: o.enabled ?? true,
    model: o.model ?? 'linear',
    shape,
    extents,
    coneOffset: finite(o.coneOffset, 0),
    coneSphereRadius: nonNegative(o.coneSphereRadius, 0),
    coneSphereFalloff: nonNegative(o.coneSphereFalloff, 0),
    falloffDistance: nonNegative(o.falloffDistance, 36),
    dbAtMax: Math.min(0, finite(o.dbAtMax, MIN_ATTENUATION_DB)),
    naturalSoundFalloff: o.naturalSoundFalloff ?? 'continues',
    curve,
    airAbsorption: !!o.airAbsorption,
    airAbsorptionDistanceMin: nonNegative(o.airAbsorptionDistanceMin, 30),
    airAbsorptionDistanceMax: nonNegative(o.airAbsorptionDistanceMax, 60),
    airAbsorptionFrequencyMin: clampFrequency(finite(o.airAbsorptionFrequencyMin, MAX_FILTER_FREQUENCY)),
    airAbsorptionFrequencyMax: clampFrequency(finite(o.airAbsorptionFrequencyMax, MAX_FILTER_FREQUENCY)),
    airAbsorptionLogScale: !!o.airAbsorptionLogScale,
    nonSpatializedRadiusStart: nonNegative(o.nonSpatializedRadiusStart, 0),
    nonSpatializedRadiusEnd: nonNegative(o.nonSpatializedRadiusEnd, 0)
  };
}

/** @internal */
export function resolveDirectivity(s?: DirectivitySettings): ResolvedDirectivity {
  const o = s ?? {};
  return {
    innerAngle: Math.min(Math.max(finite(o.innerAngle, 360), 0), 360),
    outerAngle: Math.min(Math.max(finite(o.outerAngle, 360), 0), 360),
    outerVolume: Math.min(Math.max(finite(o.outerVolume, 0), 0), 1),
    outerLowpass: clampFrequency(finite(o.outerLowpass, MAX_FILTER_FREQUENCY))
  };
}

/** @internal Whether the directivity changes anything */
export function hasDirectivity(d: ResolvedDirectivity) {
  return d.innerAngle < 360 || d.outerAngle < 360;
}

/**
 * Volume at a distance along the falloff, 0 to 1.
 *
 * @remarks
 * The distance is measured from the edge of the area heard at full volume. Within it the model is
 * read at a zero distance, beyond the falloff at the falloff distance or past it, so a model may
 * give a volume above 0 there; the result is clamped to 0..1.
 *
 * @param s - The attenuation
 * @param distance - Distance in meters, or degrees for the angle of a cone
 * @param falloff - Falloff distance, or angle
 * @param distanceScale - Scales the distance
 * @param minFalloff - Shortest falloff, also scaling the shortest distance the logarithmic models
 *   read
 *
 * @internal
 */
export function attenuationEval(
  s: ResolvedAttenuation,
  distance: number,
  falloff: number,
  distanceScale = 1,
  minFalloff = MIN_FALLOFF
) {
  const f = Math.max(falloff, minFalloff);
  let d = distance * distanceScale;
  const epsilon = minFalloff * 1e-4;
  let result = 0;
  switch (s.model) {
    case 'linear':
      result = 1 - d / f;
      break;
    case 'logarithmic':
      d = Math.max(d, epsilon);
      result = 0.5 * -Math.log(d / f);
      break;
    case 'inverse':
      d = Math.max(d, epsilon);
      result = 0.02 / (d / f);
      break;
    case 'logReverse':
      if (d > f) {
        result = 0;
      } else {
        result = 1 + 0.5 * Math.log(Math.max(1 - d / f, 1e-4));
      }
      break;
    case 'naturalSound': {
      let alpha = d / f;
      if (s.naturalSoundFalloff === 'hold') {
        alpha = Math.min(Math.max(alpha, 0), 1);
        result = dbToGain(alpha * s.dbAtMax);
      } else if (s.naturalSoundFalloff === 'silent') {
        alpha = Math.min(Math.max(alpha, 0), 1);
        result = alpha < 1 ? dbToGain(alpha * s.dbAtMax) : 0;
      } else {
        result = dbToGain(alpha * s.dbAtMax);
      }
      break;
    }
    case 'custom':
      result = evalCurve(s.curve, d / f);
      break;
  }
  return Math.min(Math.max(result, 0), 1);
}

/**
 * A place and the axes of what a sound is attached to, scale removed, in meters.
 * @internal
 */
export interface SpatialPose {
  /** Position */
  position: Vector3;
  /** Unit X axis */
  right: Vector3;
  /** Unit Y axis */
  up: Vector3;
  /** Unit Z axis; the sound faces the other way */
  back: Vector3;
}

/**
 * Volume of a sound at a place, 0 to 1, from its distance to the shape of the attenuation.
 *
 * @param s - The attenuation
 * @param pose - Where the sound is and how it is turned
 * @param listener - Place it is heard from
 * @param distanceScale - Scales distances
 *
 * @internal
 */
export function evaluateAttenuation(
  s: ResolvedAttenuation,
  pose: SpatialPose,
  listener: Vector3,
  distanceScale = 1
) {
  if (!s.enabled) {
    return 1;
  }
  const p = pose.position;
  const dx = listener.x - p.x;
  const dy = listener.y - p.y;
  const dz = listener.z - p.z;
  switch (s.shape) {
    case 'box': {
      // Distance to the box in its own space, ignoring scale
      const lx = dx * pose.right.x + dy * pose.right.y + dz * pose.right.z;
      const ly = dx * pose.up.x + dy * pose.up.y + dz * pose.up.z;
      const lz = dx * pose.back.x + dy * pose.back.y + dz * pose.back.z;
      const ox = Math.max(Math.abs(lx) - s.extents[0], 0);
      const oy = Math.max(Math.abs(ly) - s.extents[1], 0);
      const oz = Math.max(Math.abs(lz) - s.extents[2], 0);
      const distanceSq = ox * ox + oy * oy + oz * oz;
      if (distanceSq < 1e-8 || distanceSq < s.falloffDistance * s.falloffDistance) {
        return attenuationEval(s, Math.sqrt(distanceSq), s.falloffDistance, distanceScale);
      }
      return 0;
    }
    case 'capsule': {
      const halfHeight = s.extents[0];
      const radius = s.extents[1];
      let distance: number;
      if (halfHeight <= radius) {
        distance = Math.max(Math.hypot(dx, dy, dz) - radius, 0);
      } else {
        // Distance to the segment along the up axis, less the radius
        const h = halfHeight - radius;
        const t = Math.min(Math.max(dx * pose.up.x + dy * pose.up.y + dz * pose.up.z, -h), h);
        distance = Math.hypot(dx - pose.up.x * t, dy - pose.up.y * t, dz - pose.up.z * t) - radius;
      }
      return attenuationEval(s, distance, s.falloffDistance, distanceScale);
    }
    case 'cone': {
      // The cone faces forward, its tip behind the sound by the offset
      const fx = -pose.back.x;
      const fy = -pose.back.y;
      const fz = -pose.back.z;
      const cx = dx + fx * s.coneOffset;
      const cy = dy + fy * s.coneOffset;
      const cz = dz + fz * s.coneOffset;
      const toListener = Math.hypot(cx, cy, cz);
      let sphere = 0;
      if (Math.abs(s.coneSphereRadius) > 1e-8) {
        sphere = attenuationEval(
          s,
          Math.max(toListener - s.coneSphereRadius, 0),
          s.coneSphereFalloff,
          distanceScale
        );
      }
      if (s.coneSphereRadius >= s.extents[0]) {
        return sphere;
      }
      let gain = attenuationEval(s, Math.max(toListener - s.extents[0], 0), s.falloffDistance, distanceScale);
      if (gain > 0) {
        const cos = toListener > 1e-8 ? (fx * cx + fy * cy + fz * cz) / toListener : 1;
        const theta = (Math.acos(Math.min(Math.max(cos, -1), 1)) * 180) / Math.PI;
        gain *= attenuationEval(s, theta - s.extents[1], s.extents[2], 1, MIN_ANGLE_FALLOFF);
      }
      return Math.max(gain, sphere);
    }
    default:
      return attenuationEval(
        s,
        Math.max(Math.hypot(dx, dy, dz) - s.extents[0], 0),
        s.falloffDistance,
        distanceScale
      );
  }
}

/**
 * Longest falloff distance of an attenuation: where it reaches silence, or the largest distance
 * when it never does.
 * @internal
 */
export function maxFalloffDistance(s: ResolvedAttenuation) {
  if (s.falloffDistance > MAX_WORLD_DISTANCE) {
    return MAX_WORLD_DISTANCE;
  }
  let distance = s.falloffDistance;
  switch (s.model) {
    case 'custom': {
      if (s.curve.length === 0) {
        // No curve: full volume at any distance
        distance = MAX_WORLD_DISTANCE;
        break;
      }
      let lastTime = 0;
      let lastValue: number | null = null;
      for (const [t, v] of s.curve) {
        if (t > lastTime) {
          lastTime = t;
          lastValue = v;
        }
      }
      const value = lastValue === null ? 0 : Math.max(lastValue, 0);
      distance = value <= MIN_ATTENUATION_VALUE ? distance * lastTime : MAX_WORLD_DISTANCE;
      break;
    }
    case 'naturalSound':
      if (s.naturalSoundFalloff === 'hold') {
        distance = MAX_WORLD_DISTANCE;
      } else if (s.naturalSoundFalloff === 'continues') {
        distance = (distance * MIN_ATTENUATION_DB) / Math.min(s.dbAtMax, -1e-4);
      }
      break;
    default:
      break;
  }
  return distance;
}

/**
 * Distance beyond which a sound cannot be heard: the size of its shape plus its longest falloff,
 * a box counting by its corners.
 * @internal
 */
export function maxAudibleDistance(s: ResolvedAttenuation) {
  let d = maxFalloffDistance(s);
  switch (s.shape) {
    case 'box':
      d += Math.max(s.extents[0], s.extents[1], s.extents[2]);
      break;
    case 'capsule':
      d += Math.max(s.extents[0], s.extents[1]);
      break;
    default:
      d += s.extents[0];
      break;
  }
  d = Math.min(Math.max(d, 0), MAX_WORLD_DISTANCE);
  return s.shape === 'box' ? d * Math.SQRT2 : d;
}

/**
 * Cutoff of the air absorption filter at a distance from the edge of a sphere of the
 * attenuation's radius.
 * @internal
 */
export function airAbsorptionFrequency(s: ResolvedAttenuation, distance: number) {
  const f0 = s.airAbsorptionFrequencyMin;
  const f1 = s.airAbsorptionFrequencyMax;
  const d0 = s.airAbsorptionDistanceMin;
  const d1 = s.airAbsorptionDistanceMax;
  let frequency: number;
  if (f0 === f1) {
    frequency = f0;
  } else if (d0 === d1) {
    frequency = distance > d0 ? f1 : f0;
  } else if (s.airAbsorptionLogScale) {
    frequency = logFrequency(distance, d0, d1, f0, f1);
  } else {
    const t = Math.min(Math.max((distance - d0) / (d1 - d0), 0), 1);
    frequency = f0 + (f1 - f0) * t;
  }
  return clampFrequency(frequency);
}

/**
 * Maps a value within a range onto frequencies evenly on a logarithmic scale, the ends held.
 * @internal
 */
export function logFrequency(value: number, d0: number, d1: number, f0: number, f1: number) {
  if (value <= d0 || Number.isNaN(value)) {
    return f0;
  }
  if (value >= d1) {
    return f1;
  }
  const l0 = Math.max(Math.log(f0), 1e-8);
  const l1 = Math.log(f1);
  return Math.exp(l0 + ((value - d0) / (d1 - d0)) * (l1 - l0));
}

/**
 * How much a sound has lost its direction at a distance from the listener, 0 to 1.
 * @param start - Distance it starts to lose it within
 * @param end - Distance within which it has none; 0 to fade all the way in
 * @param distance - Distance of the sound
 * @internal
 */
export function nonSpatializedAmount(start: number, end: number, distance: number) {
  if (!(start > 0) || !(distance > 0)) {
    return start > 0 ? 1 : 0;
  }
  const e = Math.min(start, end);
  if (e > 0) {
    return distance < start ? Math.min(Math.max((start - distance) / Math.max(start - e, 1e-2), 0), 1) : 0;
  }
  const normalized = Math.min(start / distance, 1e6);
  return normalized > 1 ? 1 - 1 / (normalized * normalized) : 0;
}

/**
 * Volume and filter cutoff of a directive sound heard at an angle from where it faces.
 * @param d - The directivity
 * @param cosAngle - Cosine of the angle between where the sound faces and the listener
 * @param out - Receives the volume, 0 to 1, and the cutoff in hertz
 * @internal
 */
export function evaluateDirectivity(
  d: ResolvedDirectivity,
  cosAngle: number,
  out: { gain: number; frequency: number }
) {
  out.gain = 1;
  out.frequency = MAX_FILTER_FREQUENCY;
  if (!hasDirectivity(d)) {
    return out;
  }
  const angle = (Math.acos(Math.min(Math.max(cosAngle, -1), 1)) * 180) / Math.PI;
  const inner = d.innerAngle / 2;
  const outer = d.outerAngle / 2;
  let x: number;
  if (angle <= inner) {
    x = 0;
  } else if (angle >= outer) {
    x = 1;
  } else {
    x = (angle - inner) / (outer - inner);
  }
  out.gain = 1 - x + d.outerVolume * x;
  if (d.outerLowpass < MAX_FILTER_FREQUENCY) {
    out.frequency = clampFrequency(logFrequency(x, 0, 1, MAX_FILTER_FREQUENCY, d.outerLowpass));
  }
  return out;
}

function evalCurve(curve: [number, number][], x: number) {
  if (curve.length === 0) {
    return 1;
  }
  if (x <= curve[0][0]) {
    return curve[0][1];
  }
  for (let i = 1; i < curve.length; i++) {
    const [x1, y1] = curve[i];
    if (x <= x1) {
      const [x0, y0] = curve[i - 1];
      return x1 > x0 ? y0 + ((y1 - y0) * (x - x0)) / (x1 - x0) : y1;
    }
  }
  return curve[curve.length - 1][1];
}

function dbToGain(db: number) {
  return Math.pow(10, db / 20);
}

function clampFrequency(f: number) {
  return Math.min(Math.max(f, MIN_FILTER_FREQUENCY), MAX_FILTER_FREQUENCY);
}

function finite(v: number | undefined, d: number) {
  return v !== undefined && Number.isFinite(v) ? v : d;
}
