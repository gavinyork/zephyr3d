import { Vector3 } from '@zephyr3d/base';
import { NavAreaVolume } from '../../../navigation/nav_area_volume';
import type { Scene, SceneNode } from '../../../scene';
import { GraphNode } from '../../../scene';
import { defineProps, type SerializableClass } from '../types';

/** Names of kinds of ground and links the scene has already, to choose from. */
export function getAreaNames(scene: Scene | null | undefined): string[] {
  const names = [...(scene?.navAreaVolumes ?? []), ...(scene?.navLinks ?? [])].map(({ area }) => area);
  return [...new Set(names)].filter((name) => name !== '').sort();
}

/** @internal */
export function getNavAreaVolumeClass(): SerializableClass {
  return {
    ctor: NavAreaVolume,
    name: 'NavAreaVolume',
    parent: GraphNode,
    createFunc(ctx: SceneNode) {
      const node = new NavAreaVolume(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'Size',
          description:
            'Size of the box, centred on the node; it turns with the node. It has to reach the ground it is for. Build the nav mesh again after a change',
          type: 'vec3',
          default: [4, 2, 4],
          options: { minValue: 0 },
          get(this: NavAreaVolume, value) {
            value.num[0] = this.size.x;
            value.num[1] = this.size.y;
            value.num[2] = this.size.z;
          },
          set(this: NavAreaVolume, value) {
            this.size = new Vector3(value.num[0], value.num[1], value.num[2]);
          }
        },
        {
          name: 'Walkable',
          description:
            'Whether characters may walk in the box. Turned off, they never enter it: it becomes a hole in the nav mesh',
          type: 'bool',
          default: true,
          get(this: NavAreaVolume, value) {
            value.bool[0] = this.walkable;
          },
          set(this: NavAreaVolume, value) {
            this.walkable = value.bool[0];
          }
        },
        {
          name: 'Cost',
          description:
            'How much characters dislike walking here. 3: they take a way around that is up to three times as long. Below 1 they like it better than other ground, as a road, and go out of their way to use it',
          type: 'float',
          default: 3,
          options: { minValue: 0.01, maxValue: 100, speed: 0.05 },
          isHidden(this: NavAreaVolume) {
            return !this.walkable;
          },
          get(this: NavAreaVolume, value) {
            value.num[0] = this.cost;
          },
          set(this: NavAreaVolume, value) {
            this.cost = value.num[0];
          }
        },
        {
          name: 'Area',
          description:
            'A name for this kind of ground, such as water, for characters that take it differently than others: see AreaCosts of a NavAgent. Leave it empty if it is the same for all',
          type: 'string',
          default: '',
          options: { suggestions: (volume: NavAreaVolume) => getAreaNames(volume.scene) },
          isHidden(this: NavAreaVolume) {
            return !this.walkable;
          },
          get(this: NavAreaVolume, value) {
            value.str[0] = this.area;
          },
          set(this: NavAreaVolume, value) {
            this.area = value.str[0];
          }
        }
      ]);
    }
  };
}
