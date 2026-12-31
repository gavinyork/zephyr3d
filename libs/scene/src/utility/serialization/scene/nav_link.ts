import { Vector3 } from '@zephyr3d/base';
import type { NavLinkMotion } from '../../../navigation/nav_link';
import { NavLink } from '../../../navigation/nav_link';
import type { SceneNode } from '../../../scene';
import { GraphNode } from '../../../scene';
import { defineProps, type SerializableClass } from '../types';
import { getAreaNames } from './nav_area_volume';

/** @internal */
export function getNavLinkClass(): SerializableClass {
  return {
    ctor: NavLink,
    name: 'NavLink',
    parent: GraphNode,
    createFunc(ctx: SceneNode) {
      const node = new NavLink(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'Enabled',
          description:
            'Whether characters may use the link. Turn it off for a locked door; they look for another way at once',
          type: 'bool',
          default: true,
          get(this: NavLink, value) {
            value.bool[0] = this.enabled;
          },
          set(this: NavLink, value) {
            this.enabled = value.bool[0];
          }
        },
        {
          name: 'Start',
          description: 'One end of the link, on the ground, seen from the node',
          type: 'vec3',
          default: [0, 0, 0],
          options: { speed: 0.02 },
          get(this: NavLink, value) {
            value.num[0] = this.start.x;
            value.num[1] = this.start.y;
            value.num[2] = this.start.z;
          },
          set(this: NavLink, value) {
            this.start = new Vector3(value.num[0], value.num[1], value.num[2]);
          }
        },
        {
          name: 'End',
          description: 'The other end of the link, on the ground, seen from the node',
          type: 'vec3',
          default: [0, 0, 2],
          options: { speed: 0.02 },
          get(this: NavLink, value) {
            value.num[0] = this.end.x;
            value.num[1] = this.end.y;
            value.num[2] = this.end.z;
          },
          set(this: NavLink, value) {
            this.end = new Vector3(value.num[0], value.num[1], value.num[2]);
          }
        },
        {
          name: 'TwoWay',
          description:
            'Whether characters may go from the end to the start too. Turn it off for a jump down from which there is no way back up',
          type: 'bool',
          default: true,
          get(this: NavLink, value) {
            value.bool[0] = this.twoWay;
          },
          set(this: NavLink, value) {
            this.twoWay = value.bool[0];
          }
        },
        {
          name: 'Motion',
          description:
            'How characters get across, unless a script does it. Walk: straight, as through a door. Jump: in an arc. Climb: straight up and then onto the ledge, and the other way around, as on a ladder',
          type: 'string',
          default: 'walk',
          options: { enum: { labels: ['Walk', 'Jump', 'Climb'], values: ['walk', 'jump', 'climb'] } },
          get(this: NavLink, value) {
            value.str[0] = this.motion;
          },
          set(this: NavLink, value) {
            this.motion = value.str[0] as NavLinkMotion;
          }
        },
        {
          name: 'Speed',
          description:
            'How fast characters walk or climb across, in world units per second. 0: as fast as they walk elsewhere',
          type: 'float',
          default: 0,
          options: { minValue: 0, maxValue: 20, speed: 0.05 },
          isHidden(this: NavLink) {
            return this.motion === 'jump';
          },
          get(this: NavLink, value) {
            value.num[0] = this.speed;
          },
          set(this: NavLink, value) {
            this.speed = value.num[0];
          }
        },
        {
          name: 'JumpHeight',
          description:
            'How far the jump rises above the higher end, in world units. Higher jumps also take longer',
          type: 'float',
          default: 0.5,
          options: { minValue: 0, maxValue: 10, speed: 0.01 },
          isHidden(this: NavLink) {
            return this.motion !== 'jump';
          },
          get(this: NavLink, value) {
            value.num[0] = this.jumpHeight;
          },
          set(this: NavLink, value) {
            this.jumpHeight = value.num[0];
          }
        },
        {
          name: 'Cost',
          description:
            'How much characters dislike using the link. 1: they take it whenever that is shorter. 5: only if the way around is five times as long',
          type: 'float',
          default: 1,
          options: { minValue: 0.01, maxValue: 100, speed: 0.05 },
          get(this: NavLink, value) {
            value.num[0] = this.cost;
          },
          set(this: NavLink, value) {
            this.cost = value.num[0];
          }
        },
        {
          name: 'Area',
          description:
            'A name for this kind of link, such as ladder, for characters that take it differently than others or can not use it: see AreaCosts of a NavAgent. Leave it empty if it is the same for all',
          type: 'string',
          default: '',
          options: { suggestions: (link: NavLink) => getAreaNames(link.scene) },
          get(this: NavLink, value) {
            value.str[0] = this.area;
          },
          set(this: NavLink, value) {
            this.area = value.str[0];
          }
        },
        {
          name: 'Capacity',
          description:
            'How many characters may be on the link at once, whichever way they go. Others stand in line a little way off until it is their turn. 1 is right for a ladder; 0 lets any number on it',
          type: 'int',
          default: 0,
          options: { minValue: 0, maxValue: 100 },
          get(this: NavLink, value) {
            value.num[0] = this.capacity;
          },
          set(this: NavLink, value) {
            this.capacity = value.num[0];
          }
        }
      ]);
    }
  };
}
