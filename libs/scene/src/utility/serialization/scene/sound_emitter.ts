import type { Nullable, VFS } from '@zephyr3d/base';
import { Interpolator as InterpolatorClass, mimeTypeOf } from '@zephyr3d/base';
import type { SceneNode } from '../../../scene';
import { GraphNode } from '../../../scene';
import { SoundEmitter } from '../../../scene/sound_emitter';
import { getEngine } from '../../../app/api';
import { parseSoundBank } from '../../../audio/sound_bank';
import type {
  AttenuationModel,
  AttenuationSettings,
  AttenuationShape,
  NaturalSoundFalloff
} from '../../../audio/attenuation';
import type { PanningModel, SoundWhenLocked, VirtualizationMode } from '../../../audio/types';
import { defineProps, type PropertyAccessor, type SerializableClass } from '../types';

const AUDIO_MIME_TYPES = [
  '.wav',
  '.mp3',
  '.ogg',
  '.oga',
  '.opus',
  '.m4a',
  '.aac',
  '.flac',
  '.weba',
  '.zsnd'
].map((ext) => mimeTypeOf(ext));

/** Keys a non-linear curve is sampled at, as attenuation curves are linear between keys */
const CURVE_SAMPLES = 32;

/**
 * The custom attenuation curve of each emitter as an interpolator, kept while the curve is the same,
 * so an editor changing it in place goes on editing the one the emitter has
 */
const customCurves = new WeakMap<
  SoundEmitter,
  { points: readonly (readonly [number, number])[]; curve: InterpolatorClass }
>();

function getCustomCurve(node: SoundEmitter): Nullable<InterpolatorClass> {
  const points = node.attenuation.curve;
  if (!points || points.length === 0) {
    return null;
  }
  const cached = customCurves.get(node);
  if (cached?.points === points) {
    return cached.curve;
  }
  const curve = new InterpolatorClass(
    'linear',
    'number',
    new Float32Array(points.map((p) => p[0])),
    new Float32Array(points.map((p) => p[1]))
  );
  customCurves.set(node, { points, curve });
  return curve;
}

function setCustomCurve(node: SoundEmitter, curve: Nullable<InterpolatorClass>) {
  const points: [number, number][] = [];
  if (curve && curve.inputs.length > 0) {
    const inputs = curve.inputs;
    const outputs = curve.outputs;
    if (curve.mode === 'linear' || inputs.length === 1) {
      for (let i = 0; i < inputs.length; i++) {
        points.push([inputs[i], outputs[i * curve.stride]]);
      }
    } else {
      const t0 = inputs[0];
      const t1 = inputs[inputs.length - 1];
      const value = new Float32Array(curve.stride);
      for (let i = 0; i <= CURVE_SAMPLES; i++) {
        const t = t0 + ((t1 - t0) * i) / CURVE_SAMPLES;
        curve.interpolate(t, value);
        points.push([t, value[0]]);
      }
    }
  }
  node.setAttenuation({ curve: points });
  if (curve && points.length > 0) {
    // The same object stays the emitter's curve
    customCurves.set(node, { points: node.attenuation.curve!, curve });
  }
}

const BANK_PATH = /\.zsnd$/i;

/**
 * Cue names of sound banks, read from their files without decoding their audio, to be offered for
 * the Cue property. Read again when the file system reports a change.
 */
const bankCueNames = new Map<string, { names: readonly string[]; stale: boolean; loading: boolean }>();
let bankCueVFS: Nullable<VFS> = null;

function onBankVFSChanged() {
  // Files are moved as directories as well, so any change may be that of a bank
  for (const entry of bankCueNames.values()) {
    entry.stale = true;
  }
}

async function loadBankCueNames(
  vfs: VFS,
  path: string,
  entry: { names: readonly string[]; loading: boolean }
) {
  entry.loading = true;
  try {
    const text = (await vfs.readFile(path, { encoding: 'utf8' })) as string;
    entry.names = parseSoundBank(JSON.parse(text), path)?.cueNames.sort() ?? [];
  } catch {
    entry.names = [];
  } finally {
    entry.loading = false;
  }
}

function getBankCueNames(node: SoundEmitter): readonly string[] {
  const path = node.sound;
  if (!BANK_PATH.test(path)) {
    return [];
  }
  const vfs = getEngine().VFS;
  if (vfs !== bankCueVFS) {
    bankCueVFS?.off('changed', onBankVFSChanged);
    bankCueVFS = vfs;
    vfs.on('changed', onBankVFSChanged);
    bankCueNames.clear();
  }
  let entry = bankCueNames.get(path);
  if (!entry) {
    entry = { names: [], stale: true, loading: false };
    bankCueNames.set(path, entry);
  }
  if (entry.stale && !entry.loading) {
    entry.stale = false;
    void loadBankCueNames(vfs, path, entry);
  }
  return entry.names;
}

/** A float setting of the attenuation */
function attenuationFloat(
  name: string,
  key: keyof AttenuationSettings,
  defaultValue: number,
  description: string,
  options: { minValue?: number; maxValue?: number; label?: string },
  isHidden?: (this: SoundEmitter) => boolean
): PropertyAccessor<SoundEmitter, 'DUMMY'> {
  return {
    name,
    description,
    type: 'float',
    default: defaultValue,
    options: { group: 'Attenuation', ...options },
    isHidden,
    get(this: SoundEmitter, value) {
      value.num[0] = (this.attenuation[key] as number | undefined) ?? defaultValue;
    },
    set(this: SoundEmitter, value) {
      this.setAttenuation({ [key]: value.num[0] });
    }
  };
}

function shapeIs(this: SoundEmitter, ...shapes: AttenuationShape[]) {
  return shapes.includes(this.attenuation.shape ?? 'sphere');
}

/** @internal */
export function getSoundEmitterClass(): SerializableClass {
  return {
    ctor: SoundEmitter,
    name: 'SoundEmitter',
    parent: GraphNode,
    createFunc(ctx: SceneNode) {
      const node = new SoundEmitter(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      const notSpatial = function (this: SoundEmitter) {
        return !this.spatial;
      };
      const notAttenuating = function (this: SoundEmitter) {
        return !this.spatial || this.attenuation.enabled === false;
      };
      return defineProps([
        {
          name: 'Preview',
          description: 'Plays the sound from the emitter, heard from the viewport camera, or stops it',
          type: 'command',
          options: { group: 'Playback' },
          get(value) {
            value.str = ['Play', 'Stop'];
          },
          command(this: SoundEmitter, index) {
            if (index === 0) {
              this.play();
            } else {
              this.stop();
            }
            return false;
          }
        },
        {
          name: 'Sound',
          description:
            'Audio file played, or a sound bank (.zsnd) holding many sounds, one of which is picked by its cue name',
          type: 'string',
          default: '',
          options: { group: 'Playback', mimeTypes: AUDIO_MIME_TYPES },
          get(this: SoundEmitter, value) {
            value.str[0] = this.sound;
          },
          set(this: SoundEmitter, value) {
            this.sound = value.str[0] ?? '';
          }
        },
        {
          name: 'Cue',
          description: 'Name of the sound played from the sound bank',
          type: 'string',
          default: '',
          options: { group: 'Playback', suggestions: getBankCueNames },
          isHidden(this: SoundEmitter) {
            return !BANK_PATH.test(this.sound);
          },
          get(this: SoundEmitter, value) {
            value.str[0] = this.cue;
          },
          set(this: SoundEmitter, value) {
            this.cue = value.str[0] ?? '';
          }
        },
        {
          name: 'AutoPlay',
          description:
            'Starts the sound by itself when the game starts, or when the emitter appears in the scene',
          type: 'bool',
          default: true,
          options: { group: 'Playback' },
          get(this: SoundEmitter, value) {
            value.bool[0] = this.autoPlay;
          },
          set(this: SoundEmitter, value) {
            this.autoPlay = value.bool[0];
          }
        },
        {
          name: 'Loop',
          description: 'Repeats the sound without end instead of playing it once',
          type: 'bool',
          default: false,
          options: { group: 'Playback' },
          get(this: SoundEmitter, value) {
            value.bool[0] = this.loop;
          },
          set(this: SoundEmitter, value) {
            this.loop = value.bool[0];
          }
        },
        {
          name: 'Volume',
          description: 'How loud the sound is; 1 plays it as recorded',
          type: 'float',
          default: 1,
          options: { group: 'Playback', minValue: 0, maxValue: 4 },
          get(this: SoundEmitter, value) {
            value.num[0] = this.volume;
          },
          set(this: SoundEmitter, value) {
            this.volume = value.num[0];
          }
        },
        {
          name: 'Pitch',
          description: 'Plays the sound faster and higher, or slower and lower; 2 is an octave up',
          type: 'float',
          default: 1,
          options: { group: 'Playback', minValue: 0.1, maxValue: 4 },
          get(this: SoundEmitter, value) {
            value.num[0] = this.pitch;
          },
          set(this: SoundEmitter, value) {
            this.pitch = value.num[0];
          }
        },
        {
          name: 'VolumeRange',
          description:
            'Each time the sound plays its volume is scaled by a random amount between these two, so that repeated sounds do not all sound the same',
          type: 'vec2',
          default: [1, 1],
          options: { group: 'Playback', label: 'Random Volume', minValue: 0, maxValue: 2 },
          get(this: SoundEmitter, value) {
            value.num[0] = this.volumeRange[0];
            value.num[1] = this.volumeRange[1];
          },
          set(this: SoundEmitter, value) {
            this.volumeRange = [value.num[0], value.num[1]];
          }
        },
        {
          name: 'PitchRange',
          description:
            'Each time the sound plays its pitch is scaled by a random amount between these two, so that repeated sounds do not all sound the same',
          type: 'vec2',
          default: [1, 1],
          options: { group: 'Playback', label: 'Random Pitch', minValue: 0.25, maxValue: 4 },
          get(this: SoundEmitter, value) {
            value.num[0] = this.pitchRange[0];
            value.num[1] = this.pitchRange[1];
          },
          set(this: SoundEmitter, value) {
            this.pitchRange = [value.num[0], value.num[1]];
          }
        },
        {
          name: 'Bus',
          description:
            'Mixing bus the sound plays through, whose volume slider in the game turns it up or down with others of its kind',
          type: 'string',
          default: 'SFX',
          options: {
            group: 'Playback',
            enum: {
              labels: ['SFX', 'Ambient', 'Music', 'Voice', 'UI'],
              values: ['SFX', 'Ambient', 'Music', 'Voice', 'UI']
            }
          },
          get(this: SoundEmitter, value) {
            value.str[0] = this.bus;
          },
          set(this: SoundEmitter, value) {
            this.bus = value.str[0];
          }
        },
        {
          name: 'FadeIn',
          description: 'Seconds the sound takes to rise from silence when it starts',
          type: 'float',
          default: 0,
          options: { group: 'Playback', minValue: 0, maxValue: 10 },
          get(this: SoundEmitter, value) {
            value.num[0] = this.fadeIn;
          },
          set(this: SoundEmitter, value) {
            this.fadeIn = value.num[0];
          }
        },
        {
          name: 'StartTime',
          description: 'Starts the sound this many seconds in, skipping its beginning',
          type: 'float',
          default: 0,
          options: { group: 'Playback', minValue: 0, maxValue: 600 },
          get(this: SoundEmitter, value) {
            value.num[0] = this.startTime;
          },
          set(this: SoundEmitter, value) {
            this.startTime = value.num[0];
          }
        },
        {
          name: 'Stream',
          description:
            'Plays a long sound while it downloads instead of loading it all first, taking much less memory; it may leave a short gap where it repeats',
          type: 'bool',
          default: false,
          options: { group: 'Playback' },
          get(this: SoundEmitter, value) {
            value.bool[0] = this.stream;
          },
          set(this: SoundEmitter, value) {
            this.stream = value.bool[0];
          }
        },
        {
          name: 'WhenLocked',
          description:
            'Browsers keep a page silent until the user clicks or presses a key. Wait plays the sound then; Skip drops it; Auto waits for repeating sounds and skips others',
          type: 'string',
          default: 'auto',
          options: {
            group: 'Playback',
            enum: { labels: ['Auto', 'Wait', 'Skip'], values: ['auto', 'defer', 'drop'] }
          },
          get(this: SoundEmitter, value) {
            value.str[0] = this.whenLocked ?? 'auto';
          },
          set(this: SoundEmitter, value) {
            const v = value.str[0];
            this.whenLocked = v === 'defer' || v === 'drop' ? (v as SoundWhenLocked) : null;
          }
        },
        {
          name: 'Spatial',
          description:
            'Makes the sound come from where the emitter is, louder up close and fading with distance. Off, it sounds the same everywhere, as music does',
          type: 'bool',
          default: true,
          options: { group: 'Spatialization', label: '3D Sound' },
          get(this: SoundEmitter, value) {
            value.bool[0] = this.spatial;
          },
          set(this: SoundEmitter, value) {
            this.spatial = value.bool[0];
          }
        },
        {
          name: 'Panning',
          description:
            'Equal Power places the sound between left and right only. HRTF also lets you hear whether it is ahead, behind, above or below, best on headphones, at a higher cost',
          type: 'string',
          default: 'equalpower',
          options: {
            group: 'Spatialization',
            enum: { labels: ['Equal Power', 'HRTF'], values: ['equalpower', 'hrtf'] }
          },
          isHidden: notSpatial,
          get(this: SoundEmitter, value) {
            value.str[0] = this.panning;
          },
          set(this: SoundEmitter, value) {
            this.panning = value.str[0] as PanningModel;
          }
        },
        {
          name: 'NonSpatializedRadiusStart',
          description:
            'Within this many meters the sound starts to lose its direction and seems to come from all round, so that a large source you stand in does not jump from ear to ear. 0 keeps its direction',
          type: 'float',
          default: 0,
          options: { group: 'Spatialization', label: 'All Round Within', minValue: 0, maxValue: 100 },
          isHidden: notSpatial,
          get(this: SoundEmitter, value) {
            value.num[0] = this.attenuation.nonSpatializedRadiusStart ?? 0;
          },
          set(this: SoundEmitter, value) {
            this.setAttenuation({ nonSpatializedRadiusStart: value.num[0] });
          }
        },
        {
          name: 'NonSpatializedRadiusEnd',
          description:
            'Within this many meters the sound has no direction at all. 0 lets it lose its direction gradually all the way in',
          type: 'float',
          default: 0,
          options: { group: 'Spatialization', label: 'Fully All Round Within', minValue: 0, maxValue: 100 },
          isHidden(this: SoundEmitter) {
            return !this.spatial || !(this.attenuation.nonSpatializedRadiusStart! > 0);
          },
          get(this: SoundEmitter, value) {
            value.num[0] = this.attenuation.nonSpatializedRadiusEnd ?? 0;
          },
          set(this: SoundEmitter, value) {
            this.setAttenuation({ nonSpatializedRadiusEnd: value.num[0] });
          }
        },
        {
          name: 'Attenuate',
          description: 'Makes the sound quieter with distance. Off, it is as loud from anywhere in the scene',
          type: 'bool',
          default: true,
          options: { group: 'Attenuation' },
          isHidden: notSpatial,
          get(this: SoundEmitter, value) {
            value.bool[0] = this.attenuation.enabled ?? true;
          },
          set(this: SoundEmitter, value) {
            this.setAttenuation({ enabled: value.bool[0] });
          }
        },
        {
          name: 'DistanceModel',
          description:
            'How the volume drops with distance. Linear drops evenly; Logarithmic stays loud then drops quickly; Inverse drops quickly near the sound then slowly; Log Reverse stays loud most of the way then drops steeply; Natural Sound drops like sound in the open air; Custom follows the curve',
          type: 'string',
          default: 'linear',
          options: {
            group: 'Attenuation',
            enum: {
              labels: ['Linear', 'Logarithmic', 'Inverse', 'Log Reverse', 'Natural Sound', 'Custom'],
              values: ['linear', 'logarithmic', 'inverse', 'logReverse', 'naturalSound', 'custom']
            }
          },
          isHidden: notAttenuating,
          get(this: SoundEmitter, value) {
            value.str[0] = this.attenuation.model ?? 'linear';
          },
          set(this: SoundEmitter, value) {
            this.setAttenuation({ model: value.str[0] as AttenuationModel });
          }
        },
        {
          name: 'Curve',
          description:
            'Volume against distance for the Custom model: across from full volume on the left to the falloff distance on the right, and from silent at the bottom to full volume at the top. Without a curve the sound is as loud at any distance',
          type: 'object',
          default: null,
          options: { group: 'Attenuation', objectTypes: [InterpolatorClass], edit: 'curve1f' },
          isHidden(this: SoundEmitter) {
            return notAttenuating.call(this) || this.attenuation.model !== 'custom';
          },
          isNullable() {
            return true;
          },
          create() {
            return new InterpolatorClass(
              'linear',
              'number',
              new Float32Array([0, 1]),
              new Float32Array([1, 0])
            );
          },
          get(this: SoundEmitter, value) {
            value.object[0] = getCustomCurve(this);
          },
          set(this: SoundEmitter, value) {
            const curve = value.object[0];
            setCustomCurve(this, curve instanceof InterpolatorClass ? curve : null);
          }
        },
        {
          name: 'Shape',
          description:
            'Shape of the area heard at full volume, which the sound fades out from: a sphere, a box, a capsule along the emitter (for a river or a road) or a cone in front of it (for a loudspeaker)',
          type: 'string',
          default: 'sphere',
          options: {
            group: 'Attenuation',
            enum: {
              labels: ['Sphere', 'Box', 'Capsule', 'Cone'],
              values: ['sphere', 'box', 'capsule', 'cone']
            }
          },
          isHidden: notAttenuating,
          get(this: SoundEmitter, value) {
            value.str[0] = this.attenuation.shape ?? 'sphere';
          },
          set(this: SoundEmitter, value) {
            this.setAttenuation({ shape: value.str[0] as AttenuationShape });
          }
        },
        attenuationFloat(
          'Radius',
          'radius',
          4,
          'Meters around the emitter within which the sound plays at full volume',
          { minValue: 0, maxValue: 200 },
          function (this: SoundEmitter) {
            return notAttenuating.call(this) || !shapeIs.call(this, 'sphere', 'cone');
          }
        ),
        {
          name: 'BoxExtents',
          description:
            'Half the size of the box heard at full volume along each axis of the emitter, in meters',
          type: 'vec3',
          default: [4, 4, 4],
          options: { group: 'Attenuation', minValue: 0, maxValue: 200 },
          isHidden(this: SoundEmitter) {
            return notAttenuating.call(this) || !shapeIs.call(this, 'box');
          },
          get(this: SoundEmitter, value) {
            const e = this.attenuation.boxExtents ?? [4, 4, 4];
            value.num[0] = e[0];
            value.num[1] = e[1];
            value.num[2] = e[2];
          },
          set(this: SoundEmitter, value) {
            this.setAttenuation({ boxExtents: [value.num[0], value.num[1], value.num[2]] });
          }
        },
        attenuationFloat(
          'CapsuleHalfHeight',
          'capsuleHalfHeight',
          4,
          'Half the length of the capsule heard at full volume along the up axis of the emitter, in meters',
          { minValue: 0, maxValue: 500 },
          function (this: SoundEmitter) {
            return notAttenuating.call(this) || !shapeIs.call(this, 'capsule');
          }
        ),
        attenuationFloat(
          'CapsuleRadius',
          'capsuleRadius',
          0,
          'Radius of the capsule heard at full volume, in meters',
          { minValue: 0, maxValue: 200 },
          function (this: SoundEmitter) {
            return notAttenuating.call(this) || !shapeIs.call(this, 'capsule');
          }
        ),
        attenuationFloat(
          'ConeAngle',
          'coneAngle',
          30,
          'Degrees from straight ahead within which the sound plays at full volume; behind the cone it is silent',
          { minValue: 0, maxValue: 180 },
          function (this: SoundEmitter) {
            return notAttenuating.call(this) || !shapeIs.call(this, 'cone');
          }
        ),
        attenuationFloat(
          'ConeFalloffAngle',
          'coneFalloffAngle',
          30,
          'Degrees beyond the cone over which the sound fades out to silence',
          { minValue: 0, maxValue: 180 },
          function (this: SoundEmitter) {
            return notAttenuating.call(this) || !shapeIs.call(this, 'cone');
          }
        ),
        attenuationFloat(
          'ConeOffset',
          'coneOffset',
          0,
          'Moves the tip of the cone this many meters behind the emitter, widening the area covered up close',
          { minValue: 0, maxValue: 100 },
          function (this: SoundEmitter) {
            return notAttenuating.call(this) || !shapeIs.call(this, 'cone');
          }
        ),
        attenuationFloat(
          'ConeSphereRadius',
          'coneSphereRadius',
          0,
          'Meters around the tip of the cone within which the sound is heard at full volume in any direction, as right next to a loudspeaker',
          { minValue: 0, maxValue: 100 },
          function (this: SoundEmitter) {
            return notAttenuating.call(this) || !shapeIs.call(this, 'cone');
          }
        ),
        attenuationFloat(
          'ConeSphereFalloff',
          'coneSphereFalloff',
          0,
          'Meters over which the sound around the tip of the cone fades out',
          { minValue: 0, maxValue: 200 },
          function (this: SoundEmitter) {
            return notAttenuating.call(this) || !shapeIs.call(this, 'cone');
          }
        ),
        attenuationFloat(
          'FalloffDistance',
          'falloffDistance',
          36,
          'Meters beyond the full volume area over which the sound fades out; larger values carry it farther',
          { minValue: 0, maxValue: 2000 },
          notAttenuating
        ),
        attenuationFloat(
          'DbAtMax',
          'dbAtMax',
          -60,
          'How much quieter, in decibels, the Natural Sound model is at the falloff distance; closer to 0 carries it farther',
          { label: 'dB At Falloff', minValue: -120, maxValue: 0 },
          function (this: SoundEmitter) {
            return notAttenuating.call(this) || this.attenuation.model !== 'naturalSound';
          }
        ),
        {
          name: 'NaturalSoundFalloff',
          description:
            'What the Natural Sound model does beyond the falloff distance: keep fading at the same rate, hold its volume there, or go silent',
          type: 'string',
          default: 'continues',
          options: {
            group: 'Attenuation',
            enum: { labels: ['Continues', 'Hold', 'Silent'], values: ['continues', 'hold', 'silent'] }
          },
          isHidden(this: SoundEmitter) {
            return notAttenuating.call(this) || this.attenuation.model !== 'naturalSound';
          },
          get(this: SoundEmitter, value) {
            value.str[0] = this.attenuation.naturalSoundFalloff ?? 'continues';
          },
          set(this: SoundEmitter, value) {
            this.setAttenuation({ naturalSoundFalloff: value.str[0] as NaturalSoundFalloff });
          }
        },
        {
          name: 'AirAbsorption',
          description:
            'Muffles the sound with distance as well, as air soaks up high pitches far away. Lower the far frequency for it to take effect',
          type: 'bool',
          default: false,
          options: { group: 'Air Absorption' },
          isHidden: notSpatial,
          get(this: SoundEmitter, value) {
            value.bool[0] = this.attenuation.airAbsorption ?? false;
          },
          set(this: SoundEmitter, value) {
            this.setAttenuation({ airAbsorption: value.bool[0] });
          }
        },
        ...(
          [
            [
              'AirAbsorptionDistanceMin',
              'airAbsorptionDistanceMin',
              30,
              'Near Distance',
              'Meters up to which the sound is muffled only as much as the near frequency allows',
              0,
              2000
            ],
            [
              'AirAbsorptionDistanceMax',
              'airAbsorptionDistanceMax',
              60,
              'Far Distance',
              'Meters from which the sound is muffled as much as the far frequency allows',
              0,
              2000
            ],
            [
              'AirAbsorptionFrequencyMin',
              'airAbsorptionFrequencyMin',
              20000,
              'Near Frequency',
              'Highest pitch heard near the sound, in hertz; 20000 keeps it clear',
              20,
              20000
            ],
            [
              'AirAbsorptionFrequencyMax',
              'airAbsorptionFrequencyMax',
              20000,
              'Far Frequency',
              'Highest pitch heard far from the sound, in hertz; a few thousand makes distant sounds dull and muffled',
              20,
              20000
            ]
          ] as const
        ).map(([name, key, def, label, description, minValue, maxValue]) => ({
          name,
          description,
          type: 'float' as const,
          default: def,
          options: { group: 'Air Absorption', label, minValue, maxValue },
          isHidden(this: SoundEmitter) {
            return !this.spatial || !this.attenuation.airAbsorption;
          },
          get(this: SoundEmitter, value: { num: number[] }) {
            value.num[0] = (this.attenuation[key] as number | undefined) ?? def;
          },
          set(this: SoundEmitter, value: { num: number[] }) {
            this.setAttenuation({ [key]: value.num[0] });
          }
        })),
        {
          name: 'AirAbsorptionLogScale',
          description:
            'Changes the muffling evenly to the ear between the two distances, instead of evenly in hertz',
          type: 'bool',
          default: false,
          options: { group: 'Air Absorption', label: 'Even To The Ear' },
          isHidden(this: SoundEmitter) {
            return !this.spatial || !this.attenuation.airAbsorption;
          },
          get(this: SoundEmitter, value) {
            value.bool[0] = this.attenuation.airAbsorptionLogScale ?? false;
          },
          set(this: SoundEmitter, value) {
            this.setAttenuation({ airAbsorptionLogScale: value.bool[0] });
          }
        },
        {
          name: 'Directional',
          description:
            'Makes the sound louder in front of the emitter (its -Z axis) than behind, like a loudspeaker or a person talking',
          type: 'bool',
          default: false,
          options: { group: 'Directivity' },
          isHidden: notSpatial,
          get(this: SoundEmitter, value) {
            value.bool[0] = this.directional;
          },
          set(this: SoundEmitter, value) {
            this.directional = value.bool[0];
          }
        },
        ...(
          [
            [
              'InnerAngle',
              'innerAngle',
              360,
              'Opening in degrees of the cone in front heard at full volume',
              0,
              360
            ],
            [
              'OuterAngle',
              'outerAngle',
              360,
              'Opening in degrees of the cone outside which the sound is at its outer volume; in between it fades',
              0,
              360
            ],
            [
              'OuterVolume',
              'outerVolume',
              0,
              'Volume behind the emitter, outside the outer cone, from 0 (silent) to 1 (as loud as in front)',
              0,
              1
            ],
            [
              'OuterLowpass',
              'outerLowpass',
              20000,
              'Highest pitch heard behind the emitter, in hertz; lower values make it muffled from behind as well as quieter',
              20,
              20000
            ]
          ] as const
        ).map(([name, key, def, description, minValue, maxValue]) => ({
          name,
          description,
          type: 'float' as const,
          default: def,
          options: { group: 'Directivity', minValue, maxValue },
          isHidden(this: SoundEmitter) {
            return !this.spatial || !this.directional;
          },
          get(this: SoundEmitter, value: { num: number[] }) {
            value.num[0] = this.directivity[key] ?? def;
          },
          set(this: SoundEmitter, value: { num: number[] }) {
            this.setDirectivity({ [key]: value.num[0] });
          }
        })),
        {
          name: 'Priority',
          description:
            'When too many sounds play at once, the less important ones are cut first; higher is more important',
          type: 'float',
          default: 1,
          options: { group: 'Scheduling', minValue: 0, maxValue: 100 },
          get(this: SoundEmitter, value) {
            value.num[0] = this.priority;
          },
          set(this: SoundEmitter, value) {
            this.priority = value.num[0];
          }
        },
        {
          name: 'ConcurrencyGroup',
          description:
            'Name of a group limiting how many sounds of its kind play at once, as defined by the game; empty for none',
          type: 'string',
          default: '',
          options: { group: 'Scheduling' },
          get(this: SoundEmitter, value) {
            value.str[0] = this.concurrency;
          },
          set(this: SoundEmitter, value) {
            this.concurrency = value.str[0] ?? '';
          }
        },
        {
          name: 'Virtualization',
          description:
            'What a repeating sound does while out of earshot. Restart stops it and starts it over once back in range; Seek Restart picks it up where it would have been; Play When Silent keeps it playing unheard; Disabled always keeps it playing',
          type: 'string',
          default: 'restart',
          options: {
            group: 'Scheduling',
            enum: {
              labels: ['Restart', 'Seek Restart', 'Play When Silent', 'Disabled'],
              values: ['restart', 'seekRestart', 'playWhenSilent', 'disabled']
            }
          },
          isHidden: notSpatial,
          get(this: SoundEmitter, value) {
            value.str[0] = this.virtualization;
          },
          set(this: SoundEmitter, value) {
            this.virtualization = value.str[0] as VirtualizationMode;
          }
        },
        {
          name: 'Doppler',
          description:
            'Bends the pitch up as the emitter and the listener close in on each other and down as they part, like a passing siren; 0 for none, 1 for as strong as in reality',
          type: 'float',
          default: 0,
          options: { group: 'Doppler', minValue: 0, maxValue: 5 },
          isHidden: notSpatial,
          get(this: SoundEmitter, value) {
            value.num[0] = this.doppler;
          },
          set(this: SoundEmitter, value) {
            this.doppler = value.num[0];
          }
        },
        {
          name: 'DopplerSmoothing',
          description:
            'How quickly the bent pitch follows changes of speed; lower values smooth out jittery movement, 0 follows at once',
          type: 'float',
          default: 5,
          options: { group: 'Doppler', minValue: 0, maxValue: 30 },
          isHidden(this: SoundEmitter) {
            return !this.spatial || !(this.doppler > 0);
          },
          get(this: SoundEmitter, value) {
            value.num[0] = this.dopplerSmoothing;
          },
          set(this: SoundEmitter, value) {
            this.dopplerSmoothing = value.num[0];
          }
        }
      ]);
    }
  };
}
