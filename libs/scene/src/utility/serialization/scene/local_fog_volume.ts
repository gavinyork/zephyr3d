import { Vector3 } from '@zephyr3d/base';
import type { SceneNode } from '../../../scene';
import { GraphNode } from '../../../scene';
import type { LocalFogVolumeClearShape, LocalFogVolumeMode } from '../../../scene/local_fog_volume';
import { LocalFogVolume } from '../../../scene/local_fog_volume';
import { defineProps, type SerializableClass } from '../types';

/** @internal */
export function getLocalFogVolumeClass(): SerializableClass {
  return {
    ctor: LocalFogVolume,
    name: 'LocalFogVolume',
    parent: GraphNode,
    createFunc(ctx: SceneNode) {
      const node = new LocalFogVolume(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'Mode',
          description:
            'Add Fog puts a sphere of fog into the scene. Clear Fog takes fog away instead, such as from a room the fog outside should not reach into',
          type: 'string',
          default: 'add',
          options: { enum: { labels: ['Add Fog', 'Clear Fog'], values: ['add', 'clear'] } },
          get(this: LocalFogVolume, value) {
            value.str[0] = this.mode;
          },
          set(this: LocalFogVolume, value) {
            this.mode = value.str[0] as LocalFogVolumeMode;
          }
        },
        {
          name: 'ClearAmount',
          description:
            'How much of the fog is taken away inside the volume: 1 leaves the air clear, lower values leave a thin haze. Local fog volumes with a higher sort priority keep their fog',
          type: 'float',
          default: 1,
          options: { animatable: true, minValue: 0, maxValue: 1 },
          isValid(this: LocalFogVolume) {
            return this.mode === 'clear';
          },
          get(this: LocalFogVolume, value) {
            value.num[0] = this.clearAmount;
          },
          set(this: LocalFogVolume, value) {
            this.clearAmount = value.num[0];
          }
        },
        {
          name: 'ClearShape',
          description:
            'Shape of the cleared space. A box follows the scale of the node along each axis and fits rooms; a sphere keeps the same radius all round',
          type: 'string',
          default: 'box',
          options: { enum: { labels: ['Box', 'Sphere'], values: ['box', 'sphere'] } },
          isValid(this: LocalFogVolume) {
            return this.mode === 'clear';
          },
          get(this: LocalFogVolume, value) {
            value.str[0] = this.clearShape;
          },
          set(this: LocalFogVolume, value) {
            this.clearShape = value.str[0] as LocalFogVolumeClearShape;
          }
        },
        {
          name: 'ClearFade',
          description:
            'Distance from the edge of the volume inwards, in world units, over which the fog thins out. Small values keep the transition hidden inside walls; larger ones hide the edge where the volume ends in the open',
          type: 'float',
          default: 0.2,
          options: { animatable: true, minValue: 0 },
          isValid(this: LocalFogVolume) {
            return this.mode === 'clear';
          },
          get(this: LocalFogVolume, value) {
            value.num[0] = this.clearFade;
          },
          set(this: LocalFogVolume, value) {
            this.clearFade = value.num[0];
          }
        },
        {
          name: 'RadialFogDensity',
          description:
            'Thickness of the fog that fills the sphere, densest at its centre and fading out towards its edge. Higher values hide more of what lies behind it. The volume only shows while this and the height fog density are both above 0',
          type: 'float',
          default: 1,
          options: { animatable: true, minValue: 0, maxValue: 2 },
          isValid(this: LocalFogVolume) {
            return this.mode === 'add';
          },
          get(this: LocalFogVolume, value) {
            value.num[0] = this.radialFogExtinction;
          },
          set(this: LocalFogVolume, value) {
            this.radialFogExtinction = value.num[0];
          }
        },
        {
          name: 'HeightFogDensity',
          description:
            'Thickness of the fog that pools low in the sphere and thins out upwards. Higher values hide more of what lies behind it. The volume only shows while this and the radial fog density are both above 0',
          type: 'float',
          default: 1,
          options: { animatable: true, minValue: 0, maxValue: 2 },
          isValid(this: LocalFogVolume) {
            return this.mode === 'add';
          },
          get(this: LocalFogVolume, value) {
            value.num[0] = this.heightFogExtinction;
          },
          set(this: LocalFogVolume, value) {
            this.heightFogExtinction = value.num[0];
          }
        },
        {
          name: 'HeightFogFalloff',
          description:
            'How quickly the height fog thins out upwards: high values give a flat layer with a sharp top, low values a soft fog that reaches higher up the sphere',
          type: 'float',
          default: 1000,
          options: { animatable: true, minValue: 1, maxValue: 5000 },
          isValid(this: LocalFogVolume) {
            return this.mode === 'add' && this.heightFogExtinction > 0;
          },
          get(this: LocalFogVolume, value) {
            value.num[0] = this.heightFogFalloff;
          },
          set(this: LocalFogVolume, value) {
            this.heightFogFalloff = value.num[0];
          }
        },
        {
          name: 'HeightFogOffset',
          description:
            'Moves the height fog up or down within the sphere: -1 puts its layer at the bottom of the sphere, 0 at the centre, 1 at the top. Rotating the volume tilts the layer',
          type: 'float',
          default: 0,
          options: { animatable: true, minValue: -2, maxValue: 2 },
          isValid(this: LocalFogVolume) {
            return this.mode === 'add' && this.heightFogExtinction > 0;
          },
          get(this: LocalFogVolume, value) {
            value.num[0] = this.heightFogOffset;
          },
          set(this: LocalFogVolume, value) {
            this.heightFogOffset = value.num[0];
          }
        },
        {
          name: 'ScatteringDistribution',
          description:
            'Higher values make the fog glow brighter looking towards the sun and dimmer looking away; 0 lights it evenly all round',
          type: 'float',
          default: 0.2,
          options: { animatable: true, minValue: 0, maxValue: 0.999 },
          isValid(this: LocalFogVolume) {
            return this.mode === 'add';
          },
          get(this: LocalFogVolume, value) {
            value.num[0] = this.fogPhaseG;
          },
          set(this: LocalFogVolume, value) {
            this.fogPhaseG = value.num[0];
          }
        },
        {
          name: 'Albedo',
          description:
            'Color the fog takes on under light. Darker colors make it dim and murky without making it thinner',
          type: 'rgb',
          default: [1, 1, 1],
          options: { animatable: true, minValue: 0, maxValue: 1 },
          isValid(this: LocalFogVolume) {
            return this.mode === 'add';
          },
          get(this: LocalFogVolume, value) {
            const c = this.fogAlbedo;
            value.num[0] = c.x;
            value.num[1] = c.y;
            value.num[2] = c.z;
          },
          set(this: LocalFogVolume, value) {
            this.fogAlbedo = new Vector3(value.num[0], value.num[1], value.num[2]);
          }
        },
        {
          name: 'Emissive',
          description:
            'Light the fog gives off by itself, visible in the dark too, stronger where the fog is thicker',
          type: 'rgb',
          default: [0, 0, 0],
          options: { animatable: true, minValue: 0 },
          isValid(this: LocalFogVolume) {
            return this.mode === 'add';
          },
          get(this: LocalFogVolume, value) {
            const c = this.fogEmissive;
            value.num[0] = c.x;
            value.num[1] = c.y;
            value.num[2] = c.z;
          },
          set(this: LocalFogVolume, value) {
            this.fogEmissive = new Vector3(value.num[0], value.num[1], value.num[2]);
          }
        },
        {
          name: 'StartDistance',
          description:
            'Distance from the camera, in world units, within which this volume is left out, so it shows from afar but clears as the camera comes close',
          type: 'float',
          default: 0,
          options: { animatable: true, minValue: 0 },
          isValid(this: LocalFogVolume) {
            return this.mode === 'add';
          },
          get(this: LocalFogVolume, value) {
            value.num[0] = this.fogStartDistance;
          },
          set(this: LocalFogVolume, value) {
            this.fogStartDistance = value.num[0];
          }
        },
        {
          name: 'SortPriority',
          description:
            'Where volumes overlap, decides which is drawn in front regardless of their distance: higher values are drawn in front of lower ones. A volume that clears fog leaves those with a higher value alone, so smoke can stay in a cleared room',
          type: 'int',
          default: 0,
          options: { minValue: -127, maxValue: 127 },
          get(this: LocalFogVolume, value) {
            value.num[0] = this.fogSortPriority;
          },
          set(this: LocalFogVolume, value) {
            this.fogSortPriority = value.num[0];
          }
        }
      ]);
    }
  };
}
