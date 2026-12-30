import type { NavAgentForward, NavAvoidance } from '../../../navigation/nav_agent';
import { NavAgent } from '../../../navigation/nav_agent';
import { defineProps, type SerializableClass } from '../types';

/** The capsule of a character controller on the same node counts instead of its own size */
function hasCharacter(this: NavAgent) {
  return !!this.node?.physics?.character;
}

/** @internal */
export function getNavAgentClass(): SerializableClass {
  return {
    ctor: NavAgent,
    name: 'NavAgent',
    getProps() {
      return defineProps([
        {
          name: 'Enabled',
          description:
            'Whether it walks when a script sends it somewhere. Turned off, the character stands still and others walk through it',
          type: 'bool',
          default: true,
          get(this: NavAgent, value) {
            value.bool[0] = this.enabled;
          },
          set(this: NavAgent, value) {
            this.enabled = value.bool[0];
          }
        },
        {
          name: 'Speed',
          description: 'How fast the character walks, in world units per second',
          type: 'float',
          default: 3.5,
          options: { minValue: 0, maxValue: 20, speed: 0.05 },
          get(this: NavAgent, value) {
            value.num[0] = this.speed;
          },
          set(this: NavAgent, value) {
            this.speed = value.num[0];
          }
        },
        {
          name: 'Acceleration',
          description:
            'How quickly it gets to its speed and changes direction. Low values make it start slowly and swing wide around corners, high ones make it turn on the spot',
          type: 'float',
          default: 8,
          options: { minValue: 0, maxValue: 100, speed: 0.1 },
          get(this: NavAgent, value) {
            value.num[0] = this.acceleration;
          },
          set(this: NavAgent, value) {
            this.acceleration = value.num[0];
          }
        },
        {
          name: 'TurnSpeed',
          description:
            'How quickly it turns to face where it walks, in degrees per second. 0 leaves its rotation to scripts',
          type: 'float',
          default: 360,
          options: { minValue: 0, maxValue: 1440, speed: 1 },
          get(this: NavAgent, value) {
            value.num[0] = this.turnSpeed;
          },
          set(this: NavAgent, value) {
            this.turnSpeed = value.num[0];
          }
        },
        {
          name: 'Forward',
          description:
            'Which side of the model is its front. Change it if the character walks sideways or backwards',
          type: 'string',
          default: '+z',
          options: { enum: { labels: ['+Z', '-Z', '+X', '-X'], values: ['+z', '-z', '+x', '-x'] } },
          get(this: NavAgent, value) {
            value.str[0] = this.forward;
          },
          set(this: NavAgent, value) {
            this.forward = value.str[0] as NavAgentForward;
          }
        },
        {
          name: 'StopDistance',
          description:
            'How far from its goal it stops, in world units. Going after another character, this is the gap left between the two',
          type: 'float',
          default: 0.1,
          options: { minValue: 0, maxValue: 50, speed: 0.01 },
          get(this: NavAgent, value) {
            value.num[0] = this.stopDistance;
          },
          set(this: NavAgent, value) {
            this.stopDistance = value.num[0];
          }
        },
        {
          name: 'Avoidance',
          description:
            'How well it walks around other characters. None: straight on, pushing against them. Higher levels find smoother ways through crowds and take longer to work out',
          type: 'string',
          default: 'good',
          options: {
            enum: {
              labels: ['None', 'Low', 'Medium', 'Good', 'High'],
              values: ['none', 'low', 'medium', 'good', 'high']
            }
          },
          get(this: NavAgent, value) {
            value.str[0] = this.avoidance;
          },
          set(this: NavAgent, value) {
            this.avoidance = value.str[0] as NavAvoidance;
          }
        },
        {
          name: 'Radius',
          description:
            'Room the character needs to its sides. Others keep this far away, and it uses the nav mesh made for characters of this size',
          type: 'float',
          default: 0.3,
          options: { minValue: 0.001, maxValue: 10, speed: 0.01 },
          isHidden: hasCharacter,
          get(this: NavAgent, value) {
            value.num[0] = this.radius;
          },
          set(this: NavAgent, value) {
            this.radius = value.num[0];
          }
        },
        {
          name: 'Height',
          description: 'How tall the character is; those on a floor above or below are not walked around',
          type: 'float',
          default: 1.8,
          options: { minValue: 0.001, maxValue: 20, speed: 0.01 },
          isHidden: hasCharacter,
          get(this: NavAgent, value) {
            value.num[0] = this.height;
          },
          set(this: NavAgent, value) {
            this.height = value.num[0];
          }
        },
        {
          name: 'MovesNode',
          description:
            'Turn off for a character that a script moves, such as the player, so that others walk around it',
          type: 'bool',
          default: true,
          get(this: NavAgent, value) {
            value.bool[0] = this.movesNode;
          },
          set(this: NavAgent, value) {
            this.movesNode = value.bool[0];
          }
        }
      ]);
    }
  };
}
