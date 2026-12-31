import { mimeTypeOf, Vector3 } from '@zephyr3d/base';
import { getEngine } from '../../../app/api';
import type { NavMeshSource } from '../../../navigation/navmesh_volume';
import { NavMeshVolume } from '../../../navigation/navmesh_volume';
import type { SceneNode } from '../../../scene';
import { GraphNode } from '../../../scene';
import { defineProps, type SerializableClass } from '../types';

/** @internal */
export function getNavMeshVolumeClass(): SerializableClass {
  return {
    ctor: NavMeshVolume,
    name: 'NavMeshVolume',
    parent: GraphNode,
    createFunc(ctx: SceneNode) {
      const node = new NavMeshVolume(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'Size',
          description:
            'Size of the box characters find their way in, centred on the node. It has to reach below the lowest floor and above the highest one they walk on. Turning the node does not turn the box, it only makes it larger',
          type: 'vec3',
          default: [50, 10, 50],
          options: { minValue: 0 },
          get(this: NavMeshVolume, value) {
            value.num[0] = this.size.x;
            value.num[1] = this.size.y;
            value.num[2] = this.size.z;
          },
          set(this: NavMeshVolume, value) {
            this.size = new Vector3(value.num[0], value.num[1], value.num[2]);
          }
        },
        {
          name: 'Source',
          description:
            'What the ground is taken from. Colliders: the collision shapes that do not move, which is what characters stand on and bump into. Meshes: everything visible, for scenes without physics',
          type: 'string',
          default: 'colliders',
          options: { enum: { labels: ['Colliders', 'Meshes'], values: ['colliders', 'meshes'] } },
          get(this: NavMeshVolume, value) {
            value.str[0] = this.source;
          },
          set(this: NavMeshVolume, value) {
            this.source = value.str[0] as NavMeshSource;
          }
        },
        {
          name: 'Dynamic',
          description:
            'While the game runs, characters find their way around what is built, torn down or moved: walls, bridges, and objects whose Walkability is Obstacle once they lie still. Turned off, they walk as if everything was where it was when the nav mesh was built. Without a nav mesh, one is made when the game starts',
          type: 'bool',
          default: false,
          get(this: NavMeshVolume, value) {
            value.bool[0] = this.dynamic;
          },
          set(this: NavMeshVolume, value) {
            this.dynamic = value.bool[0];
          }
        },
        {
          name: 'AgentRadius',
          description:
            'Radius of the characters, in world units. They keep this far from walls and ledges, and take no passage narrower than twice as much',
          type: 'float',
          default: 0.3,
          options: { minValue: 0, maxValue: 5, speed: 0.01 },
          get(this: NavMeshVolume, value) {
            value.num[0] = this.agentRadius;
          },
          set(this: NavMeshVolume, value) {
            this.agentRadius = value.num[0];
          }
        },
        {
          name: 'AgentHeight',
          description:
            'Height of the characters, in world units. They do not go where there is less room between floor and ceiling',
          type: 'float',
          default: 1.8,
          options: { minValue: 0, maxValue: 10, speed: 0.01 },
          get(this: NavMeshVolume, value) {
            value.num[0] = this.agentHeight;
          },
          set(this: NavMeshVolume, value) {
            this.agentHeight = value.num[0];
          }
        },
        {
          name: 'MaxSlope',
          description:
            'Steepest ground the characters walk on, in degrees. 0 is flat ground only; higher values let them take steeper hills',
          type: 'float',
          default: 45,
          options: { minValue: 0, maxValue: 89 },
          get(this: NavMeshVolume, value) {
            value.num[0] = this.maxSlope;
          },
          set(this: NavMeshVolume, value) {
            this.maxSlope = value.num[0];
          }
        },
        {
          name: 'StepHeight',
          description:
            'Highest step the characters take up or down, in world units. Stairs with higher steps, and crates higher than this, are in their way',
          type: 'float',
          default: 0.3,
          options: { minValue: 0, maxValue: 5, speed: 0.01 },
          get(this: NavMeshVolume, value) {
            value.num[0] = this.stepHeight;
          },
          set(this: NavMeshVolume, value) {
            this.stepHeight = value.num[0];
          }
        },
        {
          name: 'VoxelSize',
          description:
            'How finely the ground is measured, in world units. Smaller values follow walls more closely and open narrow passages, but take longer to build: half the size takes about four times as long. 0 chooses it from the radius',
          type: 'float',
          default: 0,
          options: { minValue: 0, maxValue: 2, speed: 0.01 },
          get(this: NavMeshVolume, value) {
            value.num[0] = this.voxelSize;
          },
          set(this: NavMeshVolume, value) {
            this.voxelSize = value.num[0];
          }
        },
        {
          name: 'NavMesh',
          description:
            'File with the ground the characters can walk on, as built for this volume. Without one they find no way in it',
          type: 'object',
          options: { mimeTypes: [mimeTypeOf('.znav')] },
          isNullable() {
            return true;
          },
          get(this: NavMeshVolume, value) {
            value.str[0] = (this.navMesh && getEngine().resourceManager.getAssetId(this.navMesh)) ?? '';
          },
          async set(this: NavMeshVolume, value) {
            const path = value?.str?.[0];
            if (!path) {
              this.navMesh = null;
              return;
            }
            try {
              this.navMesh = await getEngine().resourceManager.fetchNavMesh(path);
            } catch (err) {
              console.error(`Could not load nav mesh ${path}: ${err}`);
              this.navMesh = null;
            }
          }
        }
      ]);
    }
  };
}
